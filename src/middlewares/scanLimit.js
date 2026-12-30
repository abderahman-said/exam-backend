const prisma = require('../prisma');
const { SCAN_TOLERANCE } = require('../utils/subscription');
const { ESSAY_KINDS } = require('../utils/aiUsage');

// منع مسح أوراق طلاب أكثر من السعة المدفوعة في الامتحان الواحد.
// نعد الأسماء المختلفة، فإعادة مسح ورقة نفس الطالب لا تُحسب مرتين.
async function requireScanCapacity(req, res, next) {
  try {
    const state = req.subscription; // من requireActiveTeacher
    const names = await prisma.examAttempt.findMany({
      where: { examId: req.params.id, isCompleted: true, exam: { teacherId: req.user.id } },
      distinct: ['studentName'],
      select: { studentName: true }
    });

    const cap = Math.ceil(state.studentLimit * SCAN_TOLERANCE);
    if (names.length >= cap) {
      return res.status(403).json({
        error: `وصلت للحد الأقصى من الطلاب في هذا الامتحان (${cap}) حسب باقتك (${state.studentLimit} طالب). رقّي الباقة من صفحة «الاشتراك» لمسح أوراق أكثر.`,
        studentLimitExceeded: true
      });
    }
    next();
  } catch (err) {
    console.error('requireScanCapacity error:', err);
    return res.status(500).json({ error: 'تعذر التحقق من سعة الاشتراك، يرجى المحاولة لاحقاً' });
  }
}

// تسجيل ورق اتصحّح. اللي اتخصم من رصيد المعلم من حقه يتسجل، فبيتضاف على السعة.
// من غير كده المجانية كانت بتصحّح 3 ورقات وتسجّل أقل، وباقة الورق كانت بتقف عند سعة الطلاب
async function requirePaperCapacity(req, res, next) {
  try {
    const { studentLimit, paperLimit } = req.subscription;
    const exam = await prisma.exam.findFirst({
      where: { id: req.params.id, teacherId: req.user.id },
      select: { createdAt: true, attempts: { where: { isCompleted: true }, distinct: ['studentName'], select: { studentName: true } } }
    });
    if (!exam) return res.status(404).json({ error: 'الامتحان غير موجود' });
    const seats = Math.max(Math.ceil(studentLimit * SCAN_TOLERANCE), paperLimit || 0);
    const names = exam.attempts.map(a => a.studentName);
    if (names.length < seats || names.includes(String(req.body.studentName || '').trim())) return next();
    const charged = await prisma.aiUsage.count({
      where: { teacherId: req.user.id, kind: { in: ESSAY_KINDS }, studentId: null, model: { not: null }, createdAt: { gte: exam.createdAt } }
    });
    if (names.length < seats + charged) return next();
    return res.status(403).json({
      error: `الامتحان ده فيه نتايج ${names.length} طالب، وده آخر سعة باقتك. اختار باقة أكبر من صفحة «الاشتراك» علشان تسجّل ورق أكتر.`,
      studentLimitExceeded: true
    });
  } catch (err) {
    console.error('requirePaperCapacity error:', err);
    return res.status(500).json({ error: 'تعذر التحقق من سعة الاشتراك، يرجى المحاولة لاحقاً' });
  }
}

module.exports = { requireScanCapacity, requirePaperCapacity };
