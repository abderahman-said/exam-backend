const crypto = require('crypto');
const prisma = require('../prisma');
const bcrypt = require('bcryptjs');
const { extractStudentsFromPaperImage } = require('../services/aiTutorService');
const { AI_KIND, trackAI } = require('../utils/aiUsage');
const { getStudentLimit, samePerson } = require('../utils/subscription');
const { tooManySignups, ipOf } = require('../utils/loginGuard');
const { normalizePhone } = require('../utils/phone');
const { passwordProblem, temporaryPassword, hashTemporary, defaultHashes } = require('../utils/passwords');
const { readStudentSheet } = require('../utils/studentSheet');

const readPhone = (value) => normalizePhone(value).replace(/[^0-9]/g, '');
/** نفس الطالب: نفس الاسم (مهما اختلفت الهمزات والمسافات) ونفس رقم ولي الأمر */
const studentKey = ({ name, parentPhone }) => `${String(name).trim().replace(/\s+/g, ' ').replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي')}|${parentPhone}`;

/** من غير المتكرر في القايمة ولا المتضاف قبل كده في المجموعة: ضغطة مرتين أو نفس الملف مايعملوش طلاب مكررين */
async function onlyNew(groupId, students) {
  const saved = await prisma.student.findMany({ where: { groupId, status: 'APPROVED' }, select: { name: true, parentPhone: true } });
  const seen = new Set(saved.map(studentKey));
  return students.filter((s) => {
    const key = studentKey(s);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** الطلاب المقبولين عند المعلم، لمقارنة طلبات الانضمام بيهم */
const acceptedStudents = (teacherId) => prisma.student.findMany({
  where: { status: 'APPROVED', group: { teacherId } },
  select: { id: true, name: true, phone: true, studentPhone: true, parentPhone: true, groupId: true, group: { select: { name: true } } }
});
const phonesOf = (s) => [s.phone, s.studentPhone, s.parentPhone].map(readPhone).filter(Boolean);

/**
 * طلب انضمام رقمه متسجل لطالب تاني: لو اتقبل هيشوف مصاريفه، ولو الاسم زيه هيشوف نتايجه كمان.
 * الطلب جاي من رابط مفتوح، فالمعلم هو اللي يقول هما نفس الطالب أو إخوات. { listed, related: [{ name, groupName, sameGroup, same }] }
 */
function compareRequest(request, accepted) {
  const phones = phonesOf(request);
  const others = accepted.filter(s => s.id !== request.id);
  return {
    listed: others.some(s => s.groupId === request.groupId && studentKey(s) === studentKey(request)),
    related: others
      .filter(s => phonesOf(s).some(p => phones.includes(p)))
      .map(s => ({ name: s.name, groupName: s.group.name, sameGroup: s.groupId === request.groupId, same: samePerson(s.name, request.name) }))
  };
}

const requestIdOf = (groupId, student) => crypto.createHash('sha256').update(`${groupId}|${studentKey(student)}`).digest('hex')
  .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, '$1-$2-$3-$4-$5');

const ALL_ADDED = 'الطلاب دول متضافين في المجموعة من قبل كده.';
const skippedNote = (skipped) => (skipped > 0 ? ` و${skipped} كانوا متضافين من قبل.` : '');

const safeStudent = ({ passwordHash, ...student }) => student;

/** بيانات طالب من الفورم: الاسم والأرقام نضيفة، أو رسالة خطأ */
function readStudent({ name, parentPhone, studentPhone }) {
  const student = { name: String(name || '').trim(), parentPhone: readPhone(parentPhone), studentPhone: readPhone(studentPhone) };
  if (!student.name || !student.parentPhone) return { error: 'اسم الطالب ورقم ولي الأمر مطلوبان' };
  if ([student.parentPhone, student.studentPhone].some(p => p && p.length < 8)) return { error: `رقم الموبايل بتاع ${student.name} ناقص. راجعه.` };
  return { student: { ...student, phone: student.studentPhone || student.parentPhone } };
}

/** كلمة مرور مختلفة لكل طالب: { rows للحفظ, credentials للمعلم يوزّعها } */
async function withPasswords(students) {
  const credentials = students.map(s => ({ name: s.name, phone: s.phone, parentPhone: s.parentPhone, password: temporaryPassword() }));
  const hashes = await Promise.all(credentials.map(c => hashTemporary(c.password)));
  return { rows: students.map((s, i) => ({ ...s, passwordHash: hashes[i] })), credentials };
}

// جلب معلومات المجموعة العامة لصفحة تسجيل الطالب الذاتية (بدون تسجيل دخول)
exports.publicGetGroupInfo = async (req, res) => {
  try {
    const { groupId } = req.params;
    const group = await prisma.group.findUnique({
      where: { id: groupId },
      include: {
        teacher: {
          select: { name: true, centerName: true }
        }
      }
    });

    if (!group) {
      return res.status(404).json({ error: 'المجموعة غير موجودة أو تم حذفها' });
    }

    return res.json({
      group: {
        id: group.id,
        name: group.name,
        subject: group.subject
      },
      teacherName: group.teacher.name,
      centerName: group.teacher.centerName
    });
  } catch (err) {
    return res.status(500).json({ error: 'حدث خطأ أثناء جلب بيانات المجموعة' });
  }
};

// تسجيل الطالب الذاتي لنفسه عبر رابط أو QR كود المجموعة (تسجيل قيد الانتظار PENDING)
exports.studentSelfRegister = async (req, res) => {
  try {
    const { groupId } = req.params;
    const { name, parentPhone, studentPhone, password } = req.body;

    if (!name || !parentPhone) {
      return res.status(400).json({ error: 'اسم الطالب ورقم ولي الأمر (واتساب) مطلوبان' });
    }
    const chosenPassword = String(password || '').trim();
    const problem = passwordProblem(chosenPassword, readPhone(studentPhone) || readPhone(parentPhone));
    if (problem) return res.status(400).json({ error: problem });
    const { student: details, error } = readStudent({ name, parentPhone, studentPhone });
    if (error) return res.status(400).json({ error });

    const group = await prisma.group.findUnique({
      where: { id: groupId },
      include: { teacher: true }
    });

    if (!group) {
      return res.status(404).json({ error: 'المجموعة غير موجودة' });
    }

    // تنظيف أرقام الهواتف
    const { parentPhone: cleanParentPhone, studentPhone: cleanStudentPhone } = details;

    // تسجيل مسبق بنفس الاسم (مهما اختلف الإملاء) ورقم ولي الأمر في نفس المجموعة
    const findListed = async () => (await prisma.student.findMany({ where: { groupId, parentPhone: cleanParentPhone }, orderBy: { status: 'asc' } }))
      .find(s => studentKey(s) === studentKey(details));
    const existing = await findListed();

    if (existing) {
      if (existing.status === 'APPROVED') {
        return res.status(200).json({
          message: 'أنت مسجل بالفعل في هذه المجموعة وتم اعتمادك سابقاً! يمكنك تسجيل الدخول للبدء.',
          alreadyApproved: true
        });
      }
      return res.status(200).json({
        message: 'بياناتك مسجلة بالفعل وفي قائمة الانتظار، وسيتم إشعارك فور اعتماد الأستاذ.',
        alreadyPending: true
      });
    }

    // الرابط مفتوح من غير حساب. مجموعة كاملة ممكن تسجّل من نت السنتر في نفس الوقت، فالحد أكبر من أي مجموعة
    const HOUR = 60 * 60 * 1000;
    if (await prisma.student.count({ where: { groupId, status: 'PENDING' } }) >= 200
      || await tooManySignups(req, 'join', [{ key: `${groupId}|${ipOf(req)}`, max: 100, ms: HOUR }, { key: `${groupId}|${cleanParentPhone}`, max: 5, ms: 24 * HOUR }])) {
      return res.status(429).json({ error: 'طلبات الانضمام كتير دلوقتي. جرّب بعد ساعة، أو كلّم مدرسك يضيفك بنفسه.' });
    }

    const passHash = await bcrypt.hash(chosenPassword, 10);

    const create = (id) => prisma.student.create({
      data: {
        id,
        name: name.trim(),
        parentPhone: cleanParentPhone,
        studentPhone: cleanStudentPhone,
        phone: cleanStudentPhone || cleanParentPhone,
        passwordHash: passHash,
        groupId,
        status: 'PENDING'
      }
    });
    // نفس الطالب في نفس المجموعة بياخد نفس الـ id، فضغطتين ورا بعض مايعملوش طلبين
    const newStudent = await create(requestIdOf(groupId, details)).catch(async (err) => {
      if (err.code !== 'P2002') throw err;
      return await findListed() || create(); // الـ id مع طالب المعلم غيّر اسمه بعد ما سجّل
    });

    return res.status(201).json({
      message: 'تم إرسال طلب انضمامك بنجاح! في انتظار موافقة الأستاذ بضغطة زر.',
      student: { id: newStudent.id, name: newStudent.name }
    });
  } catch (err) {
    console.error('Student self-register error:', err);
    return res.status(500).json({ error: 'فشل إرسال طلب الانضمام. جرّب تاني.' });
  }
};

/** مجموعة المعلم ومعاها طلابها، المقبولين لوحدهم والمستنيين لوحدهم. من غير id: أحدث مجموعة */
async function readGroup(teacherId, id) {
  const group = await prisma.group.findFirst({
    where: { teacherId, ...(id ? { id } : {}) },
    include: { students: { orderBy: { name: 'asc' } } },
    orderBy: { createdAt: 'desc' }
  });
  if (!group) return null;
  const pendingStudents = group.students.filter(s => s.status === 'PENDING').map(safeStudent);
  return {
    ...group,
    students: group.students.filter(s => s.status !== 'PENDING').map(safeStudent),
    pendingStudents,
    pendingCount: pendingStudents.length
  };
}

// open: رقم المجموعة المفتوحة قدام المدرس (أو latest)، علشان طلابها يوصلوا في نفس الطلب
exports.getGroups = async (req, res) => {
  try {
    const { open } = req.query;
    const openId = typeof open === 'string' && open !== 'latest' ? open : null;
    const groupsQuery = prisma.group.findMany({
      where: { teacherId: req.user.id },
      include: {
        _count: {
          select: {
            students: { where: { status: { not: 'PENDING' } } },
            exams: true
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    });
    if (!open) return res.json({ groups: await groupsQuery });

    const [groups, opened] = await Promise.all([groupsQuery, readGroup(req.user.id, openId)]);
    // المجموعة اللي كانت مفتوحة اتحذفت: نفتح الأحدث
    return res.json({ groups, group: opened || (openId ? await readGroup(req.user.id) : null) });
  } catch (err) {
    return res.status(500).json({ error: 'حدث خطأ أثناء جلب المجموعات' });
  }
};

exports.createGroup = async (req, res) => {
  try {
    const { name, subject } = req.body;
    if (!name) {
      return res.status(400).json({ error: 'اسم المجموعة مطلوب' });
    }

    const group = await prisma.group.create({
      data: {
        name,
        subject: subject || '',
        teacherId: req.user.id
      }
    });

    return res.status(201).json({ group, message: 'تم إنشاء المجموعة بنجاح' });
  } catch (err) {
    return res.status(500).json({ error: 'فشل إنشاء المجموعة' });
  }
};

exports.getGroupById = async (req, res) => {
  try {
    const group = await readGroup(req.user.id, req.params.id);
    if (!group) {
      return res.status(404).json({ error: 'المجموعة غير موجودة' });
    }
    return res.json({ group });
  } catch (err) {
    return res.status(500).json({ error: 'فشل جلب تفاصيل المجموعة' });
  }
};

exports.addStudent = async (req, res) => {
  try {
    const { groupId } = req.params;
    const { student: details, error } = readStudent(req.body || {});
    if (error) return res.status(400).json({ error });

    // تأكد من أن المجموعة تخص المعلم
    const group = await prisma.group.findFirst({
      where: { id: groupId, teacherId: req.user.id }
    });
    if (!group) {
      return res.status(403).json({ error: 'غير مصرح بالإضافة لهذه المجموعة' });
    }

    // فحص رصيد سعة الطلاب المشحونة للمعلم (لضمان نسبة المنصة مقدماً)
    const teacher = await prisma.teacher.findUnique({
      where: { id: req.user.id },
      include: {
        groups: {
          include: { _count: { select: { students: { where: { status: 'APPROVED' } } } } }
        }
      }
    });

    const activeStudentsCount = teacher.groups.reduce((acc, g) => acc + (g._count.students || 0), 0);
    const studentLimit = await getStudentLimit(teacher);

    if (activeStudentsCount >= studentLimit) {
      return res.status(403).json({
        error: `وصلت لآخر سعة باقتك (${studentLimit} طالب). رقّي الباقة من صفحة «الاشتراك» علشان تضيف طلاب.`
      });
    }

    if ((await onlyNew(groupId, [details])).length === 0) {
      return res.status(409).json({ error: `${details.name} متضاف في المجموعة دي بنفس رقم ولي الأمر.` });
    }

    const { rows, credentials } = await withPasswords([details]);
    const student = await prisma.student.create({ data: { ...rows[0], groupId } });

    return res.status(201).json({ student: safeStudent(student), credentials, message: 'الطالب اتضاف' });
  } catch (err) {
    console.error('Add student error:', err);
    return res.status(500).json({ error: 'فشل إضافة الطالب' });
  }
};

// إضافة دفعة طلاب دفعة واحدة (Bulk / Excel Import)
exports.addStudentsBatch = async (req, res) => {
  try {
    const { groupId } = req.params;
    const { students = [] } = req.body;

    const group = await prisma.group.findFirst({
      where: { id: groupId, teacherId: req.user.id }
    });
    if (!group) {
      return res.status(403).json({ error: 'غير مصرح بالإضافة لهذه المجموعة' });
    }

    if (!Array.isArray(students) || students.length === 0) {
      return res.status(400).json({ error: 'يرجى إرسال قائمة طلاب صالحة' });
    }

    // فحص رصيد سعة الطلاب المشحونة للمعلم
    const teacher = await prisma.teacher.findUnique({
      where: { id: req.user.id },
      include: {
        groups: {
          include: { _count: { select: { students: { where: { status: 'APPROVED' } } } } }
        }
      }
    });

    const activeStudentsCount = teacher.groups.reduce((acc, g) => acc + (g._count.students || 0), 0);
    const studentLimit = await getStudentLimit(teacher);
    const availableSlots = Math.max(0, studentLimit - activeStudentsCount);

    const ready = [];
    for (const s of students) {
      if (!s?.name || !(s.parentPhone || s.studentPhone)) continue;
      const { student, error } = readStudent({ ...s, parentPhone: s.parentPhone || s.studentPhone });
      if (error) return res.status(400).json({ error: `${error} محدش اتضاف.` });
      ready.push(student);
    }
    if (ready.length === 0) return res.status(400).json({ error: 'يرجى إرسال قائمة طلاب صالحة' });
    const fresh = await onlyNew(groupId, ready);
    if (fresh.length === 0) return res.status(409).json({ error: ALL_ADDED });
    if (fresh.length > availableSlots) {
      return res.status(403).json({
        error: `المتبقي في باقتك (${availableSlots} طالب) أقل من عدد الطلاب المطلوب إضافتهم (${fresh.length} طالب). رقّي الباقة من صفحة «الاشتراك».`
      });
    }
    const { rows, credentials } = await withPasswords(fresh);
    const { count } = await prisma.student.createMany({ data: rows.map(s => ({ ...s, groupId })) });

    return res.status(201).json({ message: `اتضاف ${count} طالب.${skippedNote(ready.length - count)}`, count, skipped: ready.length - count, credentials });
  } catch (err) {
    console.error('Batch add students error:', err);
    return res.status(500).json({ error: 'فشل استيراد قائمة الطلاب' });
  }
};

exports.deleteGroup = async (req, res) => {
  try {
    const { id } = req.params;
    const now = new Date();
    // امتحان مجموعته الوحيدة اتحذفت كان بيبقى «عام» ويظهر لكل طلاب المدرس، فبيتقفل
    await prisma.$transaction([
      prisma.exam.updateMany({
        where: {
          teacherId: req.user.id,
          AND: [{ groups: { some: { groupId: id } } }, { groups: { every: { groupId: id } } }],
          OR: [{ endsAt: null }, { endsAt: { gt: now } }]
        },
        data: { endsAt: now }
      }),
      prisma.group.deleteMany({ where: { id, teacherId: req.user.id } })
    ]);
    return res.json({ message: 'تم حذف المجموعة بنجاح' });
  } catch (err) {
    return res.status(500).json({ error: 'فشل حذف المجموعة' });
  }
};

// جلب طلبات الانضمام المعلقة للمجموعة
exports.getPendingStudents = async (req, res) => {
  try {
    const { groupId } = req.params;
    const group = await prisma.group.findFirst({
      where: { id: groupId, teacherId: req.user.id }
    });

    if (!group) {
      return res.status(403).json({ error: 'غير مصرح بعرض طلاب هذه المجموعة' });
    }

    const pendingStudents = await prisma.student.findMany({
      where: { groupId, status: 'PENDING' },
      orderBy: { createdAt: 'desc' }
    });

    return res.json({ pendingStudents: pendingStudents.map(safeStudent) });
  } catch (err) {
    return res.status(500).json({ error: 'فشل جلب طلبات الانضمام المعلقة' });
  }
};

// موافقة المدرس على طلب انضمام. confirmed: المدرس شاف مين تاني على نفس الرقم وأكّد
exports.approveStudent = async (req, res) => {
  try {
    const { groupId, studentId } = req.params;

    // الطالب لازم يكون في مجموعة المعلم نفسه، وإلا يُحسب على سعة حساب آخر
    const request = await prisma.student.findFirst({ where: { id: studentId, groupId, group: { teacherId: req.user.id } } });
    if (!request) {
      return res.status(404).json({ error: 'الطالب غير موجود في هذه المجموعة' });
    }
    if (request.status === 'APPROVED') {
      return res.json({ message: `${request.name} مقبول خلاص`, student: safeStudent(request) });
    }

    const accepted = await acceptedStudents(req.user.id);
    const { listed, related } = compareRequest(request, accepted);
    if (listed) {
      return res.status(409).json({
        alreadyIn: true,
        error: `${request.name} متضاف في المجموعة دي من قبل بنفس الاسم والرقم. ارفض الطلب، ولو نسي كلمة المرور اعمله واحدة جديدة.`
      });
    }

    const teacher = await prisma.teacher.findUnique({ where: { id: req.user.id } });
    const studentLimit = await getStudentLimit(teacher);
    if (accepted.length >= studentLimit) {
      return res.status(403).json({
        error: `وصلت لآخر سعة باقتك (${studentLimit} طالب). رقّي الباقة من صفحة «الاشتراك» علشان تعتمد الطالب.`
      });
    }

    if (related.length > 0 && req.body?.confirmed !== true) {
      return res.status(409).json({
        needsConfirmation: true,
        related,
        error: `رقم ${request.name} متسجل عندك لـ ${related.map(r => r.name).join(' و')}. اتأكد مين اللي بعت الطلب قبل ما تقبله.`
      });
    }

    const student = await prisma.student.update({
      where: { id: studentId },
      data: { status: 'APPROVED' }
    });

    return res.json({ message: `${student.name} اتقبل`, student: safeStudent(student) });
  } catch (err) {
    console.error('Approve student error:', err);
    return res.status(500).json({ error: 'فشل قبول الطالب' });
  }
};

// قبول كل الطلبات مرة واحدة، ماعدا اللي رقمه متسجل لطالب تاني: ده المدرس يراجعه لوحده
exports.approveAllPendingStudents = async (req, res) => {
  try {
    const { groupId } = req.params;
    const group = await prisma.group.findFirst({
      where: { id: groupId, teacherId: req.user.id }
    });
    if (!group) {
      return res.status(403).json({ error: 'غير مصرح' });
    }

    const requests = await prisma.student.findMany({ where: { groupId, status: 'PENDING' }, orderBy: { createdAt: 'asc' } });
    if (requests.length === 0) {
      return res.json({ message: 'مفيش طلبات انضمام دلوقتي', count: 0 });
    }

    const accepted = await acceptedStudents(req.user.id);
    const seen = [...accepted];
    const ready = [];
    for (const request of requests) {
      const { listed, related } = compareRequest(request, seen);
      if (listed || related.length > 0) continue;
      ready.push(request.id);
      seen.push({ ...request, group }); // طلبين على نفس الرقم: التاني يتراجع لوحده
    }

    const teacher = await prisma.teacher.findUnique({ where: { id: req.user.id } });
    const studentLimit = await getStudentLimit(teacher);
    const availableSlots = Math.max(0, studentLimit - accepted.length);
    if (ready.length > availableSlots) {
      return res.status(403).json({
        error: `المتبقي في باقتك (${availableSlots} طالب) أقل من عدد الطلبات (${ready.length} طالب). رقّي الباقة من صفحة «الاشتراك».`
      });
    }

    const { count } = await prisma.student.updateMany({ where: { id: { in: ready }, status: 'PENDING' }, data: { status: 'APPROVED' } });
    const left = requests.length - ready.length;
    const leftNote = left > 0 ? `لسه ${left} رقمهم متسجل لطالب تاني عندك، راجعهم واحد واحد.` : '';
    return res.json({ message: [count > 0 && `اتقبلوا: ${count}.`, leftNote].filter(Boolean).join(' '), count, left });
  } catch (err) {
    console.error('Approve all students error:', err);
    return res.status(500).json({ error: 'فشل اعتماد جميع الطلبات' });
  }
};

// تعديل بيانات طالب، أو نقله لمجموعة تانية عند نفس المعلم
exports.updateStudent = async (req, res) => {
  try {
    const { groupId, studentId } = req.params;
    const mine = { teacherId: req.user.id };
    const current = await prisma.student.findFirst({ where: { id: studentId, groupId, group: mine } });
    if (!current) return res.status(404).json({ error: 'الطالب غير موجود في المجموعة دي' });

    const { student, error } = readStudent(req.body || {});
    if (error) return res.status(400).json({ error });
    const target = req.body.groupId || groupId;
    if (target !== groupId && !await prisma.group.findFirst({ where: { id: target, ...mine } })) {
      return res.status(404).json({ error: 'المجموعة اللي اخترتها مش موجودة' });
    }
    const updated = await prisma.student.update({ where: { id: studentId }, data: { ...student, groupId: target } });
    return res.json({ student: safeStudent(updated), message: 'البيانات اتحفظت' });
  } catch (err) {
    console.error('Update student error:', err);
    return res.status(500).json({ error: 'البيانات مااتحفظتش. جرّب تاني.' });
  }
};

// كلمات مرور جديدة: لطلبة محددين، أو لكل اللي لسه على الافتراضية في المجموعة. بترجع للمعلم مرة واحدة
exports.resetPasswords = async (req, res) => {
  try {
    const { groupId } = req.params;
    const studentIds = Array.isArray(req.body?.studentIds) ? req.body.studentIds.map(String) : null;
    const students = await prisma.student.findMany({
      where: { groupId, group: { teacherId: req.user.id }, status: { not: 'PENDING' }, ...(studentIds ? { id: { in: studentIds } } : {}) },
      orderBy: { name: 'asc' }
    });
    let chosen = students;
    if (!studentIds) {
      const weak = await defaultHashes(students.map(s => s.passwordHash));
      chosen = students.filter(s => !s.passwordHash || weak.has(s.passwordHash));
    }
    if (chosen.length === 0) {
      return studentIds ? res.status(404).json({ error: 'الطالب غير موجود في المجموعة دي' }) : res.json({ credentials: [] });
    }
    const { rows, credentials } = await withPasswords(chosen.map(s => ({ id: s.id, name: s.name, phone: s.studentPhone || s.phone || s.parentPhone, parentPhone: s.parentPhone })));
    await prisma.$transaction(rows.map(s => prisma.student.update({ where: { id: s.id }, data: { passwordHash: s.passwordHash } })));
    return res.json({ credentials });
  } catch (err) {
    console.error('Reset passwords error:', err);
    return res.status(500).json({ error: 'كلمات المرور مااتغيّرتش. جرّب تاني.' });
  }
};

// رفض طلب انضمام، أو حذف طالب من المجموعة. نتايجه في الامتحانات بتفضل عند المعلم
exports.rejectStudent = async (req, res) => {
  try {
    const { groupId, studentId } = req.params;

    const group = await prisma.group.findFirst({
      where: { id: groupId, teacherId: req.user.id }
    });

    if (!group) {
      return res.status(403).json({ error: 'غير مصرح' });
    }

    await prisma.student.deleteMany({
      where: { id: studentId, groupId }
    });

    return res.json({ message: 'تم رفض وحذف طلب الانضمام بنجاح' });
  } catch (err) {
    return res.status(500).json({ error: 'فشل رفض الطالب' });
  }
};

// استيراد الطلاب من ملف Excel
exports.importStudentsExcel = async (req, res) => {
  try {
    const { groupId } = req.params;
    if (!req.file) {
      return res.status(400).json({ error: 'يرجى رفع ملف إكسل (.xlsx أو .csv)' });
    }

    const group = await prisma.group.findFirst({
      where: { id: groupId, teacherId: req.user.id }
    });
    if (!group) {
      return res.status(403).json({ error: 'غير مصرح بالإضافة لهذه المجموعة' });
    }

    const listed = await readStudentSheet(req.file);
    const students = await onlyNew(groupId, listed);
    if (students.length === 0) return res.status(409).json({ error: ALL_ADDED });

    // فحص الرصيد المتبقي
    const teacher = await prisma.teacher.findUnique({
      where: { id: req.user.id },
      include: {
        groups: {
          include: {
            students: { where: { status: 'APPROVED' } }
          }
        }
      }
    });

    const activeStudentsCount = teacher.groups.reduce((acc, g) => acc + (g.students?.length || 0), 0);
    const studentLimit = await getStudentLimit(teacher);
    const availableSlots = Math.max(0, studentLimit - activeStudentsCount);

    if (students.length > availableSlots) {
      return res.status(403).json({
        error: `المتبقي في باقتك (${availableSlots} طالب) أقل من عدد الطلاب في ملف الإكسل (${students.length} طالب). رقّي الباقة من صفحة «الاشتراك».`
      });
    }

    const { rows, credentials } = await withPasswords(students.map(s => ({ ...s, phone: s.studentPhone || s.parentPhone })));
    // كلهم مرة واحدة: لو حصلت مشكلة مايتضافش نصهم بس
    const { count } = await prisma.student.createMany({
      data: rows.map(s => ({
        ...s,
        groupId,
        status: 'APPROVED'
      }))
    });

    return res.status(201).json({ message: `اتضاف ${count} طالب من الملف.${skippedNote(listed.length - count)}`, count, skipped: listed.length - count, credentials });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('Import excel error:', err);
    return res.status(500).json({ error: 'حصلت مشكلة والطلاب مااتضافوش. جرّب تاني بعد شوية.' });
  }
};

// تصوير كشف ورقي واستخراج قائمة الطلاب بواسطة الذكاء الاصطناعي (AI OCR)
exports.aiExtractStudents = async (req, res) => {
  try {
    const { groupId } = req.params;
    if (!req.file) {
      return res.status(400).json({ error: 'يرجى إرفاق صورة كشف الطلاب' });
    }

    const group = await prisma.group.findFirst({
      where: { id: groupId, teacherId: req.user.id }
    });
    if (!group) {
      return res.status(403).json({ error: 'غير مصرح' });
    }

    const imageBase64 = req.file.buffer.toString('base64');
    const imageMimeType = req.file.mimetype || 'image/jpeg';

    const result = await trackAI(
      { kind: AI_KIND.EXTRACT, teacherId: req.user.id },
      () => extractStudentsFromPaperImage({ imageBase64, imageMimeType })
    );

    return res.json({
      success: true,
      message: `تم استخراج ${result.detectedCount} طالب من صورة الكشف بواسطة الذكاء الاصطناعي!`,
      students: result.students,
      detectedCount: result.detectedCount
    });
  } catch (err) {
    console.error('AI Extract students error:', err);
    return res.status(500).json({ error: 'مقدرناش نقرا الكشف دلوقتي. جرّب تاني بعد شوية، أو الصق الأسماء بنفسك.' });
  }
};
