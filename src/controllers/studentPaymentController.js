const prisma = require('../prisma');
const { feeOf } = require('../utils/studentFee');
const { isTrusted } = require('../utils/studentIdentity');
const { DAY_MS } = require('../utils/subscription');
const { badRequest, parseReceipt, parseMethod, cleanText, describeReceipts, sendReceipt, sendPaymentError } = require('../utils/receipts');

/*
 * مصاريف الطالب الشهرية للمعلم:
 * الطالب يحوّل للمعلم مباشرة ويرفع الإيصال (PENDING)، والمعلم يعتمده (APPROVED) أو يرفضه بسبب (REJECTED).
 * المعلم كمان يقدر يسجّل دفع كاش أو إعفاء من غير إيصال.
 */
const MANUAL_METHODS = ['CASH', 'EXEMPT'];
const EARLY_DAYS = 7; // الشهر الجديد بيتفتح للدفع قبل بدايته بأسبوع
const HISTORY_MONTHS = 5;
const MAX_TRIES_PER_MONTH = 5;

const monthFormat = new Intl.DateTimeFormat('en-US', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit' });
function monthOf(date) {
  const parts = Object.fromEntries(monthFormat.formatToParts(new Date(date)).map(p => [p.type, p.value]));
  return `${parts.year}-${parts.month}`;
}

function shiftMonth(month, by) {
  const [year, m] = month.split('-').map(Number);
  return new Date(Date.UTC(year, m - 1 + by, 1)).toISOString().slice(0, 7);
}

const currentMonth = () => monthOf(Date.now());
const payableMonths = () => [...new Set([currentMonth(), monthOf(Date.now() + EARLY_DAYS * DAY_MS)])];

// الشهور اللي المعلم يقدر يراجعها، الأحدث الأول
function reviewMonths(teacher) {
  const first = monthOf(teacher.createdAt);
  const past = Array.from({ length: HISTORY_MONTHS }, (_, i) => shiftMonth(currentMonth(), -i - 1));
  return [...payableMonths().reverse(), ...past.filter(m => m >= first)];
}

// payments مرتبة من الأحدث، ولطالب واحد في شهر واحد
function stateOf(payments) {
  const find = (status) => payments.find(p => p.status === status);
  const payment = find('APPROVED') || find('PENDING') || find('REJECTED') || null;
  if (!payment) return { state: 'DUE', payment };
  if (payment.status === 'APPROVED') return { state: payment.method === 'EXEMPT' ? 'EXEMPT' : 'PAID', payment };
  return { state: payment.status, payment };
}

const NO_FEE = 'حدّد اشتراك الطالب في الشهر الأول، من صفحة «مصاريف الطلاب».';

/** حالة كل شهر لطالب واحد من يوم ما سجّل، الأحدث الأول. payments بتاعته هو، مرتبة من الأحدث. fee صفر: المعلم لسه ماحددش */
exports.feeMonths = (teacher, student, payments) => ({
  fee: feeOf(teacher),
  current: currentMonth(),
  months: reviewMonths(teacher)
    // الشهر الجاي بيظهر لو اتدفع بس، علشان مايبانش متأخر قبل ميعاده
    .filter(month => payments.some(p => p.month === month) || (feeOf(teacher) > 0 && month >= monthOf(student.createdAt) && month <= currentMonth()))
    .map(month => {
      const { state, payment } = stateOf(payments.filter(p => p.month === month));
      return { month, state, amount: payment?.amount ?? null, method: payment?.method || null, note: payment?.note || null };
    })
});

// ==================== الطالب ====================

// كل تسجيلات الطالب عند معلميه (نفس المطابقة بالأرقام المستخدمة في لوحة الطالب)
async function findMemberships(studentId) {
  const student = await prisma.student.findUnique({ where: { id: studentId }, include: { group: true } });
  if (!student) throw badRequest('الطالب غير موجود', 404);
  const same = [{ id: studentId }, { parentPhone: student.parentPhone }];
  if (student.studentPhone) same.push({ studentPhone: student.studentPhone });
  if (student.phone) same.push({ phone: student.phone });
  const matches = await prisma.student.findMany({
    where: { OR: same, status: { not: 'PENDING' } },
    select: {
      id: true,
      name: true,
      createdAt: true,
      passwordHash: true,
      group: {
        select: {
          teacherId: true,
          name: true,
          subject: true,
          teacher: {
            select: {
              id: true, name: true, centerName: true, phone: true, pricePerStudent: true,
              vodafoneCash: true, instapayHandle: true, paymentInstructions: true
            }
          }
        }
      }
    },
    orderBy: { createdAt: 'asc' }
  });
  // الإخوة على نفس الرقم بيظهروا عند نفس المدرس
  return matches.filter(m => m.id === studentId || isTrusted(m, student)).map(({ passwordHash, ...m }) => m);
}

const forStudent = (p) => p && {
  id: p.id, month: p.month, amount: p.amount, method: p.method, status: p.status, note: p.note, createdAt: p.createdAt
};

exports.getMyPayments = async (req, res) => {
  try {
    const memberships = await findMemberships(req.user.id);
    const payments = await prisma.studentPayment.findMany({
      where: { studentId: { in: memberships.map(m => m.id) } },
      orderBy: { createdAt: 'desc' }
    });

    return res.json({
      memberships: memberships.map(m => {
        const mine = payments.filter(p => p.studentId === m.id);
        return {
          studentId: m.id,
          studentName: m.name,
          groupName: m.group.name,
          subject: m.group.subject,
          teacher: m.group.teacher,
          fee: feeOf(m.group.teacher),
          months: payableMonths().map(month => {
            const { state, payment } = stateOf(mine.filter(p => p.month === month));
            return { month, state, payment: forStudent(payment) };
          }),
          history: mine.slice(0, 12).map(forStudent)
        };
      })
    });
  } catch (err) {
    return sendPaymentError(res, err, 'My payments');
  }
};

exports.submitMyPayment = async (req, res) => {
  try {
    const { studentId, month, amount } = req.body || {};
    const method = parseMethod(req.body?.method);
    const { image, hash } = parseReceipt(req.body?.receipt);

    const membership = (await findMemberships(req.user.id)).find(m => m.id === studentId);
    if (!membership) throw badRequest('المجموعة دي مش في حسابك', 404);
    if (!payableMonths().includes(month)) throw badRequest('الشهر ده مش متاح للدفع. حدّث الصفحة وجرّب تاني.');

    const { teacher } = membership.group;
    if (feeOf(teacher) === 0) throw badRequest('المعلم لسه ماحددش مبلغ الاشتراك', 409);
    if (!(method === 'INSTAPAY' ? teacher.instapayHandle : teacher.vodafoneCash)) {
      throw badRequest('المعلم مش بيستقبل تحويلات بالطريقة دي');
    }
    if (Number(amount) !== feeOf(teacher)) {
      throw badRequest(`اشتراك الشهر بقى ${feeOf(teacher)} ج.م. حدّث الصفحة وراجع المبلغ.`, 409);
    }

    const payment = await prisma.$transaction(async (tx) => {
      // قفل صف الطالب، علشان ضغطتين ورا بعض ما يبعتوش إيصالين
      await tx.$queryRaw`SELECT id FROM "Student" WHERE id = ${membership.id} FOR UPDATE`;
      const sent = await tx.studentPayment.findMany({ where: { studentId: membership.id, month } });
      if (sent.some(p => p.status === 'APPROVED')) throw badRequest('الشهر ده مدفوع خلاص', 409);
      if (sent.some(p => p.status === 'PENDING')) throw badRequest('إيصالك وصل ومستني مراجعة المعلم', 409);
      if (sent.length >= MAX_TRIES_PER_MONTH) throw badRequest('بعت إيصالات كتير للشهر ده. كلّم المعلم مباشرة.', 429);
      return tx.studentPayment.create({
        data: {
          teacherId: teacher.id,
          studentId: membership.id,
          studentName: membership.name,
          groupName: membership.group.name,
          month,
          amount: feeOf(teacher),
          method,
          transactionRef: cleanText(req.body.transactionRef, 60),
          receipt: { create: { image, hash } }
        }
      });
    });

    return res.status(201).json({ message: 'الإيصال وصل للمعلم. هتلاقي الرد هنا أول ما يراجعه.', payment: forStudent(payment) });
  } catch (err) {
    return sendPaymentError(res, err, 'Submit student payment');
  }
};

exports.getMyReceipt = async (req, res) => {
  try {
    const memberships = await findMemberships(req.user.id);
    return await sendReceipt(res, 'STUDENT', req.params.id, { studentId: { in: memberships.map(m => m.id) } });
  } catch (err) {
    return sendPaymentError(res, err, 'My receipt');
  }
};

// ==================== المعلم ====================

exports.getStudentPayments = async (req, res) => {
  try {
    const teacher = await prisma.teacher.findUnique({ where: { id: req.user.id } });
    if (!teacher) throw badRequest('المعلم غير موجود', 404);
    const months = reviewMonths(teacher);
    const month = months.includes(req.query.month) ? req.query.month : currentMonth();

    const [students, payments] = await Promise.all([
      prisma.student.findMany({
        where: { status: 'APPROVED', group: { teacherId: teacher.id } },
        select: { id: true, name: true, parentPhone: true, createdAt: true, group: { select: { id: true, name: true } } },
        orderBy: [{ group: { createdAt: 'asc' } }, { name: 'asc' }]
      }),
      prisma.studentPayment.findMany({
        where: { teacherId: teacher.id, OR: [{ month }, { status: 'PENDING' }] },
        orderBy: { createdAt: 'desc' }
      })
    ]);

    const receipts = await describeReceipts('STUDENT', payments);
    const full = (p) => p && { ...p, ...receipts.get(p.id) };
    const ofMonth = payments.filter(p => p.month === month);
    const rows = students
      .filter(s => monthOf(s.createdAt) <= month || ofMonth.some(p => p.studentId === s.id))
      .map(s => {
        const { state, payment } = stateOf(ofMonth.filter(p => p.studentId === s.id));
        return { id: s.id, name: s.name, parentPhone: s.parentPhone, groupId: s.group.id, groupName: s.group.name, state, payment: full(payment) };
      });

    const count = (...states) => rows.filter(r => states.includes(r.state)).length;
    return res.json({
      month,
      months,
      fee: feeOf(teacher),
      collection: {
        vodafoneCash: teacher.vodafoneCash || '',
        instapayHandle: teacher.instapayHandle || '',
        paymentInstructions: teacher.paymentInstructions || ''
      },
      // الأقدم الأول، علشان محدش يستنى كتير
      pending: payments.filter(p => p.status === 'PENDING').map(full).reverse(),
      students: rows,
      summary: {
        collected: ofMonth.filter(p => p.status === 'APPROVED').reduce((sum, p) => sum + p.amount, 0),
        paid: count('PAID'),
        exempt: count('EXEMPT'),
        pending: count('PENDING'),
        unpaid: feeOf(teacher) > 0 ? count('DUE', 'REJECTED') : 0
      }
    });
  } catch (err) {
    return sendPaymentError(res, err, 'Student payments');
  }
};

// رقم صغير لقايمة المعلم: كام إيصال مستني
exports.getPendingCount = async (req, res) => {
  try {
    return res.json({ pending: await prisma.studentPayment.count({ where: { teacherId: req.user.id, status: 'PENDING' } }) });
  } catch (err) {
    return sendPaymentError(res, err, 'Pending count');
  }
};

exports.reviewStudentPayment = async (req, res) => {
  try {
    const { status } = req.body || {};
    if (!['APPROVED', 'REJECTED'].includes(status)) throw badRequest('الحالة غير صالحة');
    const note = status === 'REJECTED' ? cleanText(req.body.note, 300) : null;
    if (status === 'REJECTED' && !note) throw badRequest('اكتب سبب الرفض علشان الطالب يعرف يصلّحه');

    // الشرط على الحالة بيمنع مراجعة نفس الإيصال مرتين. والمعتمد بالغلط ينفع يترفض بعدها
    const { count } = await prisma.studentPayment.updateMany({
      where: {
        id: req.params.id,
        teacherId: req.user.id,
        method: { notIn: MANUAL_METHODS },
        status: status === 'APPROVED' ? 'PENDING' : { in: ['PENDING', 'APPROVED'] }
      },
      data: { status, note, reviewedAt: new Date() }
    });
    if (count === 0) throw badRequest('الإيصال ده اتراجع قبل كده. حدّث الصفحة.', 409);
    return res.json({ message: status === 'APPROVED' ? 'المصاريف اتسجلت مدفوعة' : 'الإيصال اترفض، والطالب هيشوف السبب' });
  } catch (err) {
    return sendPaymentError(res, err, 'Review student payment');
  }
};

// دفع كاش أو إعفاء، من غير إيصال
exports.markStudentPayment = async (req, res) => {
  try {
    const { studentId, month, method } = req.body || {};
    if (!MANUAL_METHODS.includes(method)) throw badRequest('الطريقة غير صالحة');
    const [teacher, student] = await Promise.all([
      prisma.teacher.findUnique({ where: { id: req.user.id } }),
      prisma.student.findFirst({
        where: { id: String(studentId || ''), status: 'APPROVED', group: { teacherId: req.user.id } },
        include: { group: { select: { name: true } } }
      })
    ]);
    if (!teacher || !student) throw badRequest('الطالب غير موجود', 404);
    if (method === 'CASH' && feeOf(teacher) === 0) throw badRequest(NO_FEE, 409);
    if (!reviewMonths(teacher).includes(month)) throw badRequest('الشهر ده مش متاح');

    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Student" WHERE id = ${student.id} FOR UPDATE`;
      const live = await tx.studentPayment.findFirst({
        where: { studentId: student.id, month, status: { in: ['APPROVED', 'PENDING'] } }
      });
      if (live) {
        throw badRequest(live.status === 'PENDING' ? 'الطالب بعت إيصال للشهر ده. راجعه الأول.' : 'الشهر ده متسجل خلاص. حدّث الصفحة.', 409);
      }
      await tx.studentPayment.create({
        data: {
          teacherId: teacher.id,
          studentId: student.id,
          studentName: student.name,
          groupName: student.group.name,
          month,
          amount: method === 'EXEMPT' ? 0 : feeOf(teacher),
          method,
          status: 'APPROVED',
          reviewedAt: new Date()
        }
      });
    });
    return res.status(201).json({ message: method === 'EXEMPT' ? 'الطالب اتسجل معفي الشهر ده' : 'الدفع الكاش اتسجل' });
  } catch (err) {
    return sendPaymentError(res, err, 'Mark student payment');
  }
};

// التراجع عن كاش أو إعفاء متسجل بالغلط
exports.unmarkStudentPayment = async (req, res) => {
  try {
    const { count } = await prisma.studentPayment.deleteMany({
      where: { id: req.params.id, teacherId: req.user.id, method: { in: MANUAL_METHODS } }
    });
    if (count === 0) throw badRequest('الدفعة دي مش موجودة. حدّث الصفحة.', 404);
    return res.json({ message: 'التسجيل اتلغى' });
  } catch (err) {
    return sendPaymentError(res, err, 'Unmark student payment');
  }
};

exports.getStudentReceipt = async (req, res) => {
  try {
    return await sendReceipt(res, 'STUDENT', req.params.id, { teacherId: req.user.id });
  } catch (err) {
    return sendPaymentError(res, err, 'Student receipt');
  }
};
