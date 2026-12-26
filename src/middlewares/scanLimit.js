const prisma = require('../prisma');
const { SCAN_TOLERANCE } = require('../utils/subscription');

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

module.exports = { requireScanCapacity };
