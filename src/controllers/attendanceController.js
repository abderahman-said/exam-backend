const prisma = require('../prisma');
const { isMissingTable } = require('../utils/platformConfig');

/*
 * حضور الحصة: المدرس بيعلّم الغايبين بس، والباقي بيتسجّل حاضر.
 * حصة واحدة للمجموعة في اليوم. اليوم متخزن "2027-01-15" بتوقيت القاهرة
 */
const RECENT = 8;
const MAX_BACK_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

const cairoDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' });
const dayOf = (date) => cairoDay.format(new Date(date));
const today = () => dayOf(Date.now());

function readDay(value) {
  const day = String(value || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) return null;
  return day;
}

function sendError(res, err, label) {
  if (isMissingTable(err)) {
    return res.status(503).json({ error: 'الحضور والغياب لسه مش متاح. جداوله ناقصة في قاعدة البيانات.', notReady: true });
  }
  console.error(`${label} error:`, err);
  return res.status(500).json({ error: 'حصلت مشكلة في السيرفر. جرّب تاني بعد شوية.' });
}

/** المجموعة لو بتاعة المدرس، ومعاها طلابها اللي كانوا مسجّلين في اليوم ده */
async function findGroup(groupId, teacherId, day) {
  const group = await prisma.group.findFirst({
    where: { id: groupId, teacherId },
    select: {
      id: true, name: true,
      students: { where: { status: { not: 'PENDING' } }, orderBy: { name: 'asc' }, select: { id: true, name: true, parentPhone: true, createdAt: true } }
    }
  });
  if (!group) return null;
  // حصة قبل ما المجموعة كلها تتسجّل على المنصة: المدرس بينقل كشفه القديم، فالكل بيظهر
  const joined = group.students.filter(s => dayOf(s.createdAt) <= day);
  return { ...group, students: joined.length > 0 ? joined : group.students };
}

const countBy = (records, status) => records.filter(r => r.status === status).length;

exports.getAttendance = async (req, res) => {
  try {
    const day = req.query.day === undefined ? today() : readDay(req.query.day);
    if (!day) return res.status(400).json({ error: 'اليوم مش مكتوب صح' });
    const group = await findGroup(req.params.groupId, req.user.id, day);
    if (!group) return res.status(404).json({ error: 'المجموعة غير موجودة' });

    const sessions = await prisma.classSession.findMany({
      where: { groupId: group.id },
      orderBy: { day: 'desc' },
      take: RECENT,
      include: { records: { select: { status: true } } }
    });
    const session = await prisma.classSession.findUnique({
      where: { groupId_day: { groupId: group.id, day } },
      include: { records: { include: { student: { select: { id: true, name: true, parentPhone: true, status: true, groupId: true } } } } }
    });

    const status = new Map((session?.records || []).map(r => [r.studentId, r.status]));
    const listed = new Set(group.students.map(s => s.id));
    // اتسجّل في الحصة دي وبعدها اتنقل لمجموعة تانية: بيظهر علشان العدد يبقى مظبوط
    const moved = (session?.records || []).filter(r => !listed.has(r.studentId)).map(r => r.student);
    return res.json({
      day,
      today: today(),
      groupName: group.name,
      saved: Boolean(session),
      students: [...group.students, ...moved].map(s => ({
        id: s.id, name: s.name, parentPhone: s.parentPhone, status: status.get(s.id) || null
      })),
      recent: sessions.map(s => ({ day: s.day, present: countBy(s.records, 'PRESENT'), absent: countBy(s.records, 'ABSENT') }))
    });
  } catch (err) {
    return sendError(res, err, 'Get attendance');
  }
};

exports.saveAttendance = async (req, res) => {
  try {
    const day = readDay(req.params.day);
    if (!day) return res.status(400).json({ error: 'اليوم مش مكتوب صح' });
    if (day > today()) return res.status(400).json({ error: 'اليوم ده لسه ماجاش' });
    if (day < dayOf(Date.now() - MAX_BACK_DAYS * DAY_MS)) return res.status(400).json({ error: `تقدر تسجّل حصص آخر ${MAX_BACK_DAYS} يوم بس` });
    const { absentIds } = req.body || {};
    if (!Array.isArray(absentIds)) return res.status(400).json({ error: 'كشف الغياب وصل ناقص. جرّب تاني.' });

    const group = await findGroup(req.params.groupId, req.user.id, day);
    if (!group) return res.status(404).json({ error: 'المجموعة غير موجودة' });

    const absent = new Set(absentIds);
    await prisma.$transaction(async (tx) => {
      // ضغطتين ورا بعض أو جهازين: واحد ورا التاني
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`attendance:${group.id}:${day}`}, 0))`;
      const session = await tx.classSession.upsert({
        where: { groupId_day: { groupId: group.id, day } },
        create: { groupId: group.id, day },
        update: {},
        include: { records: { select: { studentId: true } } }
      });
      const ids = [...new Set([...group.students.map(s => s.id), ...session.records.map(r => r.studentId)])];
      if (ids.length === 0) return;
      await tx.attendance.deleteMany({ where: { sessionId: session.id } });
      await tx.attendance.createMany({
        data: ids.map(studentId => ({ sessionId: session.id, studentId, status: absent.has(studentId) ? 'ABSENT' : 'PRESENT' }))
      });
    });
    return res.json({ message: 'الحضور اتسجّل' });
  } catch (err) {
    return sendError(res, err, 'Save attendance');
  }
};

exports.deleteAttendance = async (req, res) => {
  try {
    const { count } = await prisma.classSession.deleteMany({
      where: { day: String(req.params.day), groupId: req.params.groupId, group: { teacherId: req.user.id } }
    });
    if (count === 0) return res.status(404).json({ error: 'الحصة دي مش متسجّلة. حدّث الصفحة.' });
    return res.json({ message: 'الحصة اتمسحت' });
  } catch (err) {
    return sendError(res, err, 'Delete attendance');
  }
};

/** ملخص حضور طالب لملفه. null: مفيش حصص متسجّلة، أو الجداول لسه ماتعملتش */
exports.attendanceSummary = async (studentIds) => {
  try {
    const records = await prisma.attendance.findMany({
      where: { studentId: { in: studentIds } },
      select: { status: true, session: { select: { day: true } } },
      orderBy: { session: { day: 'desc' } }
    });
    if (records.length === 0) return null;
    const firstPresent = records.findIndex(r => r.status !== 'ABSENT');
    return {
      total: records.length,
      present: countBy(records, 'PRESENT'),
      inARow: firstPresent === -1 ? records.length : firstPresent, // غيابات ورا بعض لحد آخر حصة
      absentDays: records.filter(r => r.status === 'ABSENT').map(r => r.session.day)
    };
  } catch (err) {
    if (isMissingTable(err)) return null;
    throw err;
  }
};
