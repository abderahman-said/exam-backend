const { PAPER_OUTCOME, paperAccuracy } = require('../utils/paperAccuracy');
const prisma = require('../prisma');
const { temporaryPassword, hashTemporary } = require('../utils/passwords');
const { DAY_MS, daysUntil, PAYMENT_KIND, PAPERS_PERIOD, quotePaperPack, DEFAULT_STUDENT_LIMIT, paymentKind, countActiveStudents, isSubscriptionExpired, isOnFreePlan, studentLimitOf, quotePlan, hasPaidSubscription, applyPayment } = require('../utils/subscription');
const { getPlatformConfig, parseConfigPatch, savePlatformConfig, isMissingTable } = require('../utils/platformConfig');
const { describeReceipts, sendReceipt, sendPaymentError } = require('../utils/receipts');
const { getPaperBalance } = require('../utils/essayQuota');
const { AI_KIND, ESSAY_KINDS, costEGP } = require('../utils/aiUsage');

// نتابع المعلم من أسبوع قبل ميعاد الانتهاء لحد شهر بعده
const FOLLOW_UP_DAYS = { before: 7, after: 30 };

// إحصائيات المنصة لصاحب المشروع
exports.getPlatformStats = async (req, res) => {
  try {
    const [
      teacherCount,
      studentCount,
      examCount,
      attemptCount,
      approvedPayments,
      pendingPayments,
      teachers
    ] = await Promise.all([
      prisma.teacher.count(),
      prisma.student.count({ where: { status: 'APPROVED' } }),
      prisma.exam.count(),
      prisma.examAttempt.count(),
      prisma.subscriptionPayment.findMany({
        where: { status: 'APPROVED' },
        select: { amount: true, teacherId: true, approvedAt: true, periodMonths: true }
      }),
      prisma.subscriptionPayment.findMany({
        where: { status: 'PENDING' },
        select: { amount: true }
      }),
      prisma.teacher.findMany({
        select: { id: true, subscriptionStatus: true, subscriptionExpiresAt: true }
      })
    ]);

    const sum = (payments) => payments.reduce((total, p) => total + p.amount, 0);
    const monthAgo = new Date(Date.now() - 30 * DAY_MS);
    const paidIds = new Set(approvedPayments.filter(p => p.periodMonths !== PAPERS_PERIOD).map(p => p.teacherId));

    return res.json({
      stats: {
        totalTeachers: teacherCount,
        totalStudents: studentCount,
        totalExams: examCount,
        totalAttempts: attemptCount,
        payingTeachers: teachers.filter(t => paidIds.has(t.id) && !isSubscriptionExpired(t)).length,
        revenueLast30DaysEGP: sum(approvedPayments.filter(p => p.approvedAt >= monthAgo)),
        totalRevenueEGP: sum(approvedPayments),
        pendingRevenueEGP: sum(pendingPayments)
      }
    });
  } catch (err) {
    console.error('Admin stats error:', err);
    return res.status(500).json({ error: 'فشل جلب إحصائيات الأدمن' });
  }
};

// كشف المعلمين وباقاتهم، مع سعر كل باقة لكل معلم
exports.getAllTeachers = async (req, res) => {
  try {
    const config = await getPlatformConfig();
    const { plans } = config;
    const teachers = await prisma.teacher.findMany({
      include: {
        groups: {
          include: {
            _count: { select: { students: { where: { status: 'APPROVED' } } } }
          }
        },
        _count: {
          select: { exams: true }
        },
        payments: {
          orderBy: { createdAt: 'desc' },
          select: { status: true, periodMonths: true }
        }
      },
      orderBy: { createdAt: 'desc' }
    });

    const formatted = teachers.map(t => {
      const studentCount = t.groups.reduce((acc, g) => acc + (g._count.students || 0), 0);
      const hasPaid = t.payments.some(p => p.status === 'APPROVED' && p.periodMonths >= 1);
      const isFree = isOnFreePlan(t);
      const daysLeft = t.subscriptionExpiresAt ? daysUntil(t.subscriptionExpiresAt) : null;
      const quotes = plans.map(plan => ({ ...plan, ...quotePlan(t, plan, plans, hasPaid) }));
      const fits = quotes.filter(p => p.students >= studentCount);

      return {
        id: t.id,
        name: t.name,
        phone: t.phone,
        centerName: t.centerName,
        subscriptionExpiresAt: t.subscriptionExpiresAt,
        planState: isFree ? (hasPaid ? 'EXPIRED' : 'FREE') : isSubscriptionExpired(t) ? 'GRACE' : hasPaid ? 'PAID' : 'TRIAL',
        trialEnded: isFree && !hasPaid && Boolean(t.subscriptionExpiresAt),
        hasPaid,
        needsFollowUp: daysLeft !== null && daysLeft <= FOLLOW_UP_DAYS.before && daysLeft >= -FOLLOW_UP_DAYS.after,
        hasPendingPayment: t.payments.some(p => p.status === 'PENDING'),
        studentCount,
        studentLimit: studentLimitOf(t, config),
        examCount: t._count.exams,
        plans: quotes,
        // الباقة المقترحة للتجديد: باقته نفسها لو لسه مكفية طلابه، أو أصغر باقة تكفيهم
        suggestedPlan: (hasPaid && fits.find(p => p.students === t.studentLimit)) || fits[0] || null
      };
    });
    // المحتاجين متابعة الأول، والأقرب انتهاءً قبل غيره
    formatted.sort((a, b) => b.needsFollowUp - a.needsFollowUp
      || (a.needsFollowUp ? a.subscriptionExpiresAt - b.subscriptionExpiresAt : 0));

    return res.json({ teachers: formatted });
  } catch (err) {
    console.error('Admin teachers error:', err);
    return res.status(500).json({ error: 'فشل جلب قائمة المعلمين' });
  }
};

const packMessage = async (teacher, papers) =>
  `اتضاف ${papers} ورقة لرصيد ${teacher.name}. رصيد التصحيح دلوقتي: ${(await getPaperBalance(teacher.id)).left} ورقة.`;

// تفعيل باقة لمعلم اتفق ودفع على واتساب. بتتسجل كدفعة معتمدة علشان تظهر في الدخل ونسبة التجديد
// { planStudents, amount } باقة من القائمة (amount للتأكد إن السعر ماتغيرش) | { customStudents, amount } سعر خاص لمدة شهر
// | { paperPack: true, amount } باقة ورق زيادة، من غير تغيير في الاشتراك
exports.activatePlan = async (req, res) => {
  try {
    const { planStudents, customStudents, paperPack, note } = req.body;
    const amount = Number(req.body.amount);

    const teacher = await prisma.teacher.findUnique({ where: { id: req.params.id } });
    if (!teacher) {
      return res.status(404).json({ error: 'المعلم غير موجود' });
    }

    let quote;
    const isPack = paperPack === true;
    if (isPack) {
      quote = quotePaperPack(await getPlatformConfig());
      if (!quote) return res.status(400).json({ error: 'حدد سعر باقة الورق من إعدادات الباقات الأول' });
      if (quote.amount !== amount) {
        return res.status(409).json({ error: `سعر باقة الورق بقى ${quote.amount} ج.م. حدّث الصفحة وراجع قبل التفعيل.` });
      }
    } else if (customStudents !== undefined) {
      const students = Number(customStudents);
      if (!Number.isInteger(students) || students < 1 || !Number.isFinite(amount) || amount < 0) {
        return res.status(400).json({ error: 'اكتب عدد طلاب ومبلغ صحيحين' });
      }
      quote = { periodMonths: 1, studentCount: students, amount };
    } else {
      const { plans } = await getPlatformConfig();
      const plan = plans.find(p => p.students === Number(planStudents));
      if (!plan) {
        return res.status(400).json({ error: 'اختار باقة من القائمة' });
      }
      quote = quotePlan(teacher, plan, plans, await hasPaidSubscription(teacher.id));
      if (quote.amount !== amount) {
        return res.status(409).json({ error: `المبلغ المطلوب بقى ${quote.amount} ج.م. حدّث الصفحة وراجع قبل التفعيل.` });
      }
    }

    const newLimit = quote.periodMonths === 0 ? teacher.studentLimit + quote.studentCount : quote.studentCount;
    const activeStudents = await countActiveStudents(teacher.id);
    if (!isPack && newLimit < activeStudents) {
      return res.status(400).json({ error: `المعلم عنده ${activeStudents} طالب، والباقة دي أصغر من كده.` });
    }

    const result = await prisma.$transaction(async (tx) => {
      // قفل صف المعلم، علشان ضغطتين ورا بعض ما يفعّلوش شهرين
      await tx.$queryRaw`SELECT id FROM "Teacher" WHERE id = ${teacher.id} FOR UPDATE`;

      const pending = await tx.subscriptionPayment.findFirst({ where: { teacherId: teacher.id, status: 'PENDING' } });
      if (pending) return { error: 'المعلم ده عنده تحويل منتظر المراجعة. اعتمده أو ارفضه الأول.' };

      const justActivated = await tx.subscriptionPayment.findFirst({
        where: { teacherId: teacher.id, status: 'APPROVED', approvedAt: { gte: new Date(Date.now() - 60 * 1000) }, periodMonths: isPack ? PAPERS_PERIOD : { gte: 0 } }
      });
      if (justActivated) return { error: 'الباقة لسه متفعّلة من أقل من دقيقة. حدّث الصفحة واتأكد قبل ما تفعّل تاني.' };

      const payment = await tx.subscriptionPayment.create({
        data: {
          teacherId: teacher.id,
          amount: quote.amount,
          studentCount: quote.studentCount,
          periodMonths: quote.periodMonths,
          paymentMethod: 'WHATSAPP',
          transactionRef: String(note || '').trim() || null,
          status: 'APPROVED',
          approvedAt: new Date()
        }
      });
      return { payment, teacher: await applyPayment(tx, payment) };
    });

    if (result.error) {
      return res.status(409).json({ error: result.error });
    }

    if (isPack) {
      return res.status(201).json({ message: await packMessage(teacher, quote.studentCount), payment: result.payment });
    }
    return res.status(201).json({
      message: `تم تفعيل الباقة لـ ${teacher.name}: لحد ${result.teacher.studentLimit} طالب، حتى ${result.teacher.subscriptionExpiresAt.toLocaleDateString('ar-EG', { timeZone: 'Africa/Cairo' })}.`,
      payment: result.payment
    });
  } catch (err) {
    console.error('Activate plan error:', err);
    return res.status(500).json({ error: 'فشل تفعيل الباقة' });
  }
};

// معلم نسي كلمة المرور: بيكلّم الإدارة، والكلمة الجديدة بتظهر هنا مرة واحدة
exports.resetTeacherPassword = async (req, res) => {
  try {
    const password = temporaryPassword();
    const { count } = await prisma.teacher.updateMany({ where: { id: req.params.id }, data: { passwordHash: await hashTemporary(password) } });
    if (count === 0) return res.status(404).json({ error: 'المعلم غير موجود' });
    return res.json({ password });
  } catch (err) {
    console.error('Reset teacher password error:', err);
    return res.status(500).json({ error: 'كلمة المرور مااتغيّرتش. جرّب تاني.' });
  }
};

// أرقام التجربة: دقة قراءة الورق، تكلفة الـ AI لكل طالب، ونسبة التجديد
exports.getPilotMetrics = async (req, res) => {
  try {
    const days = Math.min(365, Math.max(1, parseInt(req.query.days, 10) || 30));
    const createdAt = { gte: new Date(Date.now() - days * DAY_MS) };

    const [config, readings, usage, teachers, paperCheck] = await Promise.all([
      getPlatformConfig(),
      prisma.scanReading.groupBy({
        by: ['teacherId', 'outcome', 'doubtful'],
        where: { createdAt, outcome: { not: PAPER_OUTCOME } }, // ورق خط الإيد ليه عدّاد لوحده
        _count: { _all: true },
        _sum: { questionCount: true, correctedAnswers: true }
      }),
      prisma.aiUsage.groupBy({
        by: ['teacherId', 'kind'],
        where: { createdAt },
        _count: { _all: true },
        _sum: { inputTokens: true, outputTokens: true }
      }),
      prisma.teacher.findMany({
        select: {
          id: true, name: true, centerName: true, subscriptionStatus: true, subscriptionExpiresAt: true,
          payments: { where: { status: 'APPROVED', periodMonths: { gte: 1 } }, select: { id: true } },
          groups: { select: { _count: { select: { students: { where: { status: 'APPROVED' } } } } } }
        }
      }),
      paperAccuracy({ days })
    ]);

    const summarize = (readingRows, usageRows, students) => {
      const count = (match) => readingRows.filter(match).reduce((n, r) => n + r._count._all, 0);
      const reviewed = readingRows.filter(r => r.outcome === 'REVIEWED');
      const reviewedAnswers = reviewed.reduce((n, r) => n + r._sum.questionCount, 0);
      const corrected = reviewed.reduce((n, r) => n + r._sum.correctedAnswers, 0);
      const cost = (rows) => rows.reduce((n, r) => n + costEGP(r._sum, config), 0);

      // ورق وصل للقراءة فعلاً (من غير أعطال الخدمة)
      const papers = count(r => r.outcome !== 'ERROR');
      const aiCost = cost(usageRows);
      const essayRows = usageRows.filter(r => ESSAY_KINDS.includes(r.kind));
      return {
        papers,
        clearRate: papers > 0 ? count(r => r.outcome !== 'ERROR' && r.outcome !== 'FAILED' && !r.doubtful) / papers : null,
        failed: count(r => r.outcome === 'FAILED'),
        serviceErrors: count(r => r.outcome === 'ERROR'),
        reviewedPapers: count(r => r.outcome === 'REVIEWED'),
        accuracy: reviewedAnswers > 0 ? 1 - corrected / reviewedAnswers : null,
        aiCostEGP: aiCost,
        scanCostEGP: cost(usageRows.filter(r => r.kind === AI_KIND.OMR)),
        essays: essayRows.reduce((n, r) => n + r._count._all, 0),
        essayCostEGP: cost(essayRows),
        chatCostEGP: cost(usageRows.filter(r => [AI_KIND.CHAT, AI_KIND.EXPLAIN, AI_KIND.ASSIST].includes(r.kind))),
        students,
        aiCostPerStudentEGP: students > 0 ? aiCost / students : null
      };
    };

    const rows = teachers.map(t => {
      const students = t.groups.reduce((n, g) => n + g._count.students, 0);
      return {
        id: t.id,
        name: t.name,
        centerName: t.centerName,
        subscriptions: t.payments.length,
        ...summarize(readings.filter(r => r.teacherId === t.id), usage.filter(r => r.teacherId === t.id), students)
      };
    });
    const active = rows.filter(r => r.papers > 0 || r.serviceErrors > 0 || r.aiCostEGP > 0);

    // التجديد: من كل المعلمين اللي اشتركوا وجه ميعاد تجديدهم، كام واحد جدد؟ (من بداية المنصة، مش بالفترة)
    const subscribed = teachers.filter(t => t.payments.length > 0);
    const renewed = subscribed.filter(t => t.payments.length > 1);
    const dueForRenewal = subscribed.filter(t => t.payments.length > 1 || isSubscriptionExpired(t));
    // كل اللي جرّبوا مجاناً، ماعدا اللي لسه في تجربتهم
    const triedFree = teachers.filter(t => t.payments.length > 0 || isOnFreePlan(t));

    return res.json({
      days,
      pilotMode: config.pilotMode,
      paperCheck,
      // تكلفة الـ AI للطالب محسوبة على طلاب المعلمين اللي استخدموا المنصة في الفترة
      totals: summarize(readings, usage, active.reduce((n, r) => n + r.students, 0)),
      renewal: { due: dueForRenewal.length, renewed: renewed.length },
      trial: { ended: triedFree.length, subscribed: subscribed.length },
      teachers: active.sort((a, b) => b.papers - a.papers)
    });
  } catch (err) {
    if (isMissingTable(err)) {
      return res.status(503).json({ error: 'جداول القياس لسه ماتعملتش في قاعدة البيانات. شغّل: npx prisma db push' });
    }
    console.error('Pilot metrics error:', err);
    return res.status(500).json({ error: 'فشل جلب أرقام التجربة' });
  }
};

// قائمة التحويلات الواردة عبر انستاباي وفودافون كاش
exports.getSubscriptionPayments = async (req, res) => {
  try {
    const payments = await prisma.subscriptionPayment.findMany({
      include: {
        teacher: {
          select: { name: true, phone: true, centerName: true }
        }
      },
      orderBy: { createdAt: 'desc' }
    });
    const receipts = await describeReceipts('SUBSCRIPTION', payments);
    return res.json({ payments: payments.map(p => ({ ...p, ...receipts.get(p.id) })) });
  } catch (err) {
    console.error('Admin payments error:', err);
    return res.status(500).json({ error: 'فشل جلب المدفوعات' });
  }
};

// صورة إيصال تحويل المعلم
exports.getPaymentReceipt = async (req, res) => {
  try {
    return await sendReceipt(res, 'SUBSCRIPTION', req.params.id);
  } catch (err) {
    return sendPaymentError(res, err, 'Admin receipt');
  }
};

// اعتماد أو رفض تحويل بنكي / محفظة لمعلم
exports.updatePaymentStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status, adminNotes } = req.body;

    const payment = await prisma.subscriptionPayment.findUnique({ where: { id } });
    if (!payment) {
      return res.status(404).json({ error: 'طلب التحويل غير موجود' });
    }

    if (!['APPROVED', 'REJECTED'].includes(status)) {
      return res.status(400).json({ error: 'حالة التحويل غير صالحة' });
    }

    if (payment.status === 'APPROVED') {
      return res.status(409).json({ error: 'التحويل ده تم اعتماده قبل كده ولا يمكن تغيير حالته' });
    }

    if (status === 'REJECTED') {
      const { count } = await prisma.subscriptionPayment.updateMany({
        where: { id, status: { not: 'APPROVED' } },
        data: { status, adminNotes: adminNotes !== undefined ? adminNotes : payment.adminNotes }
      });
      if (count === 0) {
        return res.status(409).json({ error: 'التحويل ده تم اعتماده قبل كده ولا يمكن تغيير حالته' });
      }
      return res.json({
        message: 'تم رفض طلب التحويل',
        payment: await prisma.subscriptionPayment.findUnique({ where: { id } })
      });
    }

    const isTopup = paymentKind(payment) === PAYMENT_KIND.TOPUP;

    const teacher = await prisma.$transaction(async (tx) => {
      // الشرط على الحالة يمنع التفعيل مرتين لو الأدمن ضغط اعتماد مرتين
      const { count } = await tx.subscriptionPayment.updateMany({
        where: { id, status: { not: 'APPROVED' } },
        data: { status: 'APPROVED', approvedAt: new Date(), adminNotes: adminNotes || null }
      });
      if (count === 0) return null;

      return applyPayment(tx, payment);
    });

    if (!teacher) {
      return res.status(409).json({ error: 'التحويل ده تم اعتماده قبل كده' });
    }

    if (paymentKind(payment) === PAYMENT_KIND.PAPERS) {
      return res.json({
        message: await packMessage(teacher, payment.studentCount),
        payment: await prisma.subscriptionPayment.findUnique({ where: { id } })
      });
    }

    const limit = teacher.studentLimit || DEFAULT_STUDENT_LIMIT;
    const activeStudents = await countActiveStudents(teacher.id);
    let message = isTopup
      ? `تم اعتماد زيادة ${payment.studentCount} طالب. السعة الآن: ${limit} طالب.`
      : `تم اعتماد التجديد. السعة الآن: ${limit} طالب، والاشتراك ساري حتى ${teacher.subscriptionExpiresAt.toLocaleDateString('ar-EG', { timeZone: 'Africa/Cairo' })}.`;
    if (activeStudents > limit) {
      message += ` تنبيه: عند المعلم ${activeStudents} طالب، ولازم يرقّي الباقة قبل ما يقدر ينشئ امتحانات.`;
    }

    return res.json({
      message,
      payment: await prisma.subscriptionPayment.findUnique({ where: { id } })
    });
  } catch (err) {
    console.error('Update payment status error:', err);
    return res.status(500).json({ error: 'فشل تحديث حالة التحويل' });
  }
};

// جلب إعدادات المنصة الرسمية (حسابات التحصيل والباقات والـ AI)
exports.getPlatformSettings = async (req, res) => {
  try {
    let settings = await prisma.systemSetting.findUnique({ where: { id: 'default' } });
    if (!settings) {
      settings = await prisma.systemSetting.create({
        data: {
          id: 'default',
          instapayAccount: '',
          vodafoneCashAccount: '',
          commissionRate: 10.0
        }
      });
    }
    return res.json({ settings: { ...settings, ...(await getPlatformConfig()) } });
  } catch (err) {
    console.error('Admin settings error:', err);
    return res.status(500).json({ error: 'فشل جلب إعدادات المنصة' });
  }
};

// تحديث إعدادات المنصة الرسمية من لوحة تحكم صاحب المشروع
exports.updatePlatformSettings = async (req, res) => {
  try {
    const { instapayAccount, vodafoneCashAccount } = req.body;
    const patch = parseConfigPatch(req.body);
    if (patch.paymentChannel === 'TRANSFER') {
      const saved = await prisma.systemSetting.findUnique({ where: { id: 'default' } });
      const accounts = [instapayAccount ?? saved?.instapayAccount, vodafoneCashAccount ?? saved?.vodafoneCashAccount];
      if (!accounts.some(a => String(a || '').trim())) {
        return res.status(400).json({ error: 'اكتب حساب انستاباي أو رقم فودافون كاش، علشان المعلم يعرف يحوّل على إيه' });
      }
    }
    const config = await savePlatformConfig(patch);

    const settings = await prisma.systemSetting.upsert({
      where: { id: 'default' },
      update: {
        instapayAccount: instapayAccount !== undefined ? instapayAccount.trim() : undefined,
        vodafoneCashAccount: vodafoneCashAccount !== undefined ? vodafoneCashAccount.trim() : undefined
      },
      create: {
        id: 'default',
        instapayAccount: instapayAccount ? instapayAccount.trim() : '',
        vodafoneCashAccount: vodafoneCashAccount ? vodafoneCashAccount.trim() : ''
      }
    });

    return res.json({ message: 'تم حفظ الإعدادات ✅', settings: { ...settings, ...config } });
  } catch (err) {
    if (err.status === 400) {
      return res.status(400).json({ error: err.message });
    }
    if (isMissingTable(err)) {
      return res.status(503).json({ error: 'جدول الإعدادات لسه ماتعملش في قاعدة البيانات. شغّل: npx prisma db push' });
    }
    console.error('Admin update settings error:', err);
    return res.status(500).json({ error: 'فشل حفظ إعدادات المنصة' });
  }
};
