// عدّاد دقة ورق خط الإيد: الدرجة اللي التصحيح التلقائي اقترحها قصاد اللي المدرس اعتمدها.
// بيتسجل في ScanReading بنتيجة PAPER، سطر لكل ورقة. وفشل التسجيل مابيوقفش حفظ الدرجات
const prisma = require('../prisma');

const PAPER_OUTCOME = 'PAPER';
const DAYS = 90;

const isChanged = (item) => Math.abs(item.final - item.ai) > 0.001;
const countChanged = (items) => items.filter(item => !item.open && isChanged(item)).length;

/** items: [{ id: questionId, type, ai, final, flagged, open }]. open: لسه مستنية قرار المدرس، فمابتتحسبش */
async function logPaper({ teacherId, examId, attemptId, items, replaced = [] }) {
  try {
    // ورقة اتسجلت بدل ورقة: اللي قبلها مابتتحسبش مرتين
    for (const old of replaced) {
      await prisma.scanReading.deleteMany({ where: { examId, outcome: PAPER_OUTCOME, answers: { path: ['attemptId'], equals: old } } });
    }
    if (items.length === 0) return;
    await prisma.scanReading.create({
      data: {
        teacherId, examId, outcome: PAPER_OUTCOME, questionCount: items.length, doubtful: items.some(item => item.flagged),
        correctedAnswers: countChanged(items), answers: { attemptId, items }
      }
    });
  } catch (err) {
    console.error('Paper accuracy log failed:', err.message);
  }
}

/** المدرس قرر بعد التسجيل، من صفحة الامتحان. decisions: [{ attemptId, questionId, final }] */
async function logDecisions(examId, decisions) {
  try {
    for (const attemptId of new Set(decisions.map(d => d.attemptId))) {
      await prisma.$transaction(async (tx) => {
        // قرارين ورا بعض على نفس الورقة: من غير القفل واحد فيهم بيمسح التاني
        const [row] = await tx.$queryRaw`
          SELECT "id", "answers" FROM "ScanReading"
          WHERE "examId" = ${examId} AND "outcome" = ${PAPER_OUTCOME} AND "answers"->>'attemptId' = ${attemptId} FOR UPDATE`;
        if (!row) return;
        const finals = new Map(decisions.filter(d => d.attemptId === attemptId).map(d => [d.questionId, d.final]));
        const items = row.answers.items.map(item => (finals.has(item.id) ? { ...item, final: finals.get(item.id), open: false } : item));
        await tx.scanReading.update({ where: { id: row.id }, data: { answers: { attemptId, items }, correctedAnswers: countChanged(items) } });
      });
    }
  } catch (err) {
    console.error('Paper accuracy update failed:', err.message);
  }
}

/**
 * { days, papers, answers, changed, missed, byType: { MCQ: { answers, changed } } }.
 * changed: المدرس غيّر الدرجة. missed: غيّرها والنظام ماكانش منبّه عليها، ودي أخطر حاجة
 */
async function paperAccuracy({ teacherId, days = DAYS } = {}) {
  const rows = await prisma.scanReading.findMany({
    where: { outcome: PAPER_OUTCOME, ...(teacherId ? { teacherId } : {}), createdAt: { gte: new Date(Date.now() - days * 24 * 60 * 60 * 1000) } },
    select: { answers: true }
  });
  const total = { days, papers: rows.length, answers: 0, changed: 0, missed: 0, byType: {} };
  for (const item of rows.flatMap(row => row.answers?.items || [])) {
    if (item.open) continue;
    const type = total.byType[item.type] ||= { answers: 0, changed: 0 };
    total.answers += 1;
    type.answers += 1;
    if (!isChanged(item)) continue;
    total.changed += 1;
    type.changed += 1;
    if (!item.flagged) total.missed += 1;
  }
  return total;
}

module.exports = { PAPER_OUTCOME, logPaper, logDecisions, paperAccuracy };
