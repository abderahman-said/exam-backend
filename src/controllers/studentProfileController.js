const prisma = require('../prisma');
const { findMemberships, findOwnAttempts } = require('../utils/studentIdentity');
const { gradingState, hasNoGrade } = require('../utils/gradingState');
const { reviewItem, STATE } = require('../utils/answerReview');
const { attendanceSummary } = require('./attendanceController');
const { feeMonths } = require('./studentPaymentController');

const MISTAKES = 8;
const percent = (score, total) => (total > 0 ? Math.round((score / total) * 100) : 0);
const average = (list) => (list.length > 0 ? Math.round(list.reduce((sum, n) => sum + n, 0) / list.length) : null);

/** متوسط كل امتحان بالنسبة المئوية. ورقة لسه فيها إجابة من غير درجة مجموعها ناقص، فمابتدخلش */
async function classAverages(examIds) {
  const attempts = await prisma.examAttempt.findMany({
    where: { examId: { in: examIds }, isCompleted: true },
    select: { examId: true, score: true, totalDegree: true, answers: { where: { needsReview: true }, select: { needsReview: true, reviewReason: true } } }
  });
  const byExam = new Map(examIds.map(id => [id, []]));
  for (const a of attempts) {
    if (!a.answers.some(hasNoGrade)) byExam.get(a.examId).push(percent(a.score, a.totalDegree));
  }
  return new Map([...byExam].map(([id, list]) => [id, { average: average(list), count: list.length }]));
}

/** كام في المية من اللي حلّوا كل سؤال جاوبوه صح */
async function questionSuccess(questionIds) {
  const rows = await prisma.studentAnswer.groupBy({
    by: ['questionId', 'isCorrect'],
    where: { questionId: { in: questionIds }, needsReview: false, attempt: { isCompleted: true } },
    _count: { _all: true }
  });
  const totals = new Map();
  for (const { questionId, isCorrect, _count } of rows) {
    const t = totals.get(questionId) || { right: 0, all: 0 };
    t.all += _count._all;
    if (isCorrect) t.right += _count._all;
    totals.set(questionId, t);
  }
  return totals;
}

// ملف الطالب عند المدرس: درجاته في كل امتحاناته، وأسئلته الغلط، ومصاريفه
exports.getStudentProfile = async (req, res) => {
  try {
    const student = await prisma.student.findFirst({
      where: { id: req.params.studentId, status: { not: 'PENDING' }, group: { teacherId: req.user.id } },
      include: { group: { include: { teacher: true } } }
    });
    if (!student) return res.status(404).json({ error: 'الطالب غير موجود' });
    const { teacher } = student.group;

    // نفس الطالب ممكن يكون في مجموعتين عند نفس المدرس. بياناته عند مدرس تاني مابتظهرش هنا
    const memberships = (await findMemberships(student, { group: true }))
      .filter(m => m.status !== 'PENDING' && m.group.teacherId === teacher.id);
    const attempts = (await findOwnAttempts(student, memberships, {
      include: {
        exam: { select: { id: true, title: true, teacherId: true } },
        answers: { include: { question: true } }
      }
    })).filter(a => a.exam.teacherId === teacher.id);
    const done = attempts.filter(a => a.isCompleted);
    const averages = await classAverages([...new Set(done.map(a => a.examId))]);

    const exams = done
      .map(a => {
        const { pendingReview, ungraded } = gradingState(a, a.answers);
        const group = averages.get(a.examId);
        return {
          attemptId: a.id,
          examId: a.examId,
          title: a.exam.title,
          submittedAt: a.submittedAt || a.startedAt,
          score: a.score,
          totalDegree: a.totalDegree,
          percentage: ungraded > 0 ? null : percent(a.score, a.totalDegree),
          // متوسط من طالب واحد هو درجته هو
          classAverage: group.count > 1 ? group.average : null,
          tabSwitchCount: a.tabSwitchCount,
          pendingReview,
          ungraded
        };
      })
      .sort((a, b) => new Date(b.submittedAt) - new Date(a.submittedAt));

    // فاته: امتحان لمجموعته اتقفل بعد ما سجّل، وزمايله حلّوه وهو لأ
    const seen = new Set(done.map(a => a.examId));
    const joinedAt = new Date(Math.min(...memberships.map(m => new Date(m.createdAt))));
    const missed = await prisma.exam.findMany({
      where: {
        teacherId: teacher.id,
        id: { notIn: [...seen] },
        createdAt: { gte: joinedAt },
        endsAt: { lt: new Date() },
        groups: { some: { groupId: { in: memberships.map(m => m.groupId) } } },
        attempts: { some: { isCompleted: true } }
      },
      select: { id: true, title: true, endsAt: true },
      orderBy: { endsAt: 'desc' }
    });

    const byType = {};
    const wrong = [];
    for (const a of done) {
      for (const answer of a.answers) {
        const item = reviewItem(answer.question, answer, true);
        if (item.state === STATE.UNGRADED) continue;
        const type = byType[item.questionType] ||= { earned: 0, total: 0, questions: 0 };
        type.earned += item.degreeEarned;
        type.total += item.degree;
        type.questions += 1;
        if (item.state === STATE.WRONG) {
          wrong.push({ ...item, questionId: answer.questionId, examId: a.examId, examTitle: a.exam.title, at: a.submittedAt || a.startedAt });
        }
      }
    }
    // سؤال أغلب زمايله جاوبوه وهو لأ: دي نقطة ضعفه هو. اللي الكل غلط فيه مشكلته في الشرح
    const success = await questionSuccess([...new Set(wrong.map(w => w.questionId))]);
    const mistakes = wrong
      .map(w => {
        const t = success.get(w.questionId);
        const others = t ? t.all - 1 : 0;
        return { ...w, classRight: others >= 2 ? Math.round((t.right / others) * 100) : null };
      })
      .sort((a, b) => (b.classRight ?? -1) - (a.classRight ?? -1) || new Date(b.at) - new Date(a.at));

    const graded = exams.filter(e => e.percentage !== null);
    const compared = graded.filter(e => e.classAverage !== null);
    const payments = await prisma.studentPayment.findMany({ where: { teacherId: teacher.id, studentId: student.id }, orderBy: { createdAt: 'desc' } });

    return res.json({
      student: {
        id: student.id, name: student.name, parentPhone: student.parentPhone, studentPhone: student.studentPhone,
        createdAt: student.createdAt, groupName: student.group.name, subject: student.group.subject
      },
      summary: {
        average: average(graded.map(e => e.percentage)),
        difference: compared.length > 0 ? average(compared.map(e => e.percentage)) - average(compared.map(e => e.classAverage)) : null,
        taken: exams.length,
        missed: missed.length,
        wrong: wrong.length
      },
      exams,
      missed,
      types: Object.entries(byType)
        .filter(([, t]) => t.total > 0)
        .map(([type, t]) => ({ type, questions: t.questions, percentage: percent(t.earned, t.total) }))
        .sort((a, b) => a.percentage - b.percentage),
      mistakes: mistakes.slice(0, MISTAKES),
      attendance: await attendanceSummary(memberships.map(m => m.id)),
      fees: feeMonths(teacher, student, payments)
    });
  } catch (err) {
    console.error('Student profile error:', err);
    return res.status(500).json({ error: 'ملف الطالب مافتحش. جرّب تاني.' });
  }
};
