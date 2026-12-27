// تصحيح إجابات امتحان كامل: اللي بيتقارن مباشرة بيتصحّح فوراً، والباقي بيروح للذكاء الاصطناعي
const prisma = require('../prisma');
const { readImage } = require('../utils/files');
const { MATCH, matchShortAnswer, matchChoice } = require('../utils/answerMatch');
const { buildRubric, isRubric, gradeEssay, essayNote, sameAsModel, gradeShortAnswers, REVIEW } = require('./answerGrader');
const { isConfigured } = require('./gemini');
const { trackEssay } = require('../utils/aiUsage');

const AI_CONCURRENCY = 4;

const roundScore = (n) => Math.round(n * 100) / 100;
const sumDegrees = (answers) => roundScore(answers.reduce((sum, a) => sum + (a.degreeEarned || 0), 0));

function readQuestion(q) {
  let details = null;
  if (q.text?.trim().startsWith('{')) {
    try { details = JSON.parse(q.text); } catch { /* نص عادي */ }
  }
  const type = details?.type || 'MCQ';
  const key = String(q.correctAnswer || '').trim();
  let modelAnswer = key;
  if (type === 'ESSAY') {
    // الامتحانات القديمة كانت بتحط «أ» لما المدرس يسيب الإجابة النموذجية فاضية
    const parts = [details.steps, details.modelAnswer, key === 'أ' ? '' : key].map(p => String(p || '').trim()).filter(Boolean);
    modelAnswer = parts.filter((p, i) => !parts.some((other, k) => k !== i && other.includes(p) && (other !== p || k < i))).join('\n');
  }
  return {
    id: q.id, row: q, details, type, key, modelAnswer,
    text: details?.question || q.text || `السؤال ${q.questionIndex}`,
    degree: q.degree,
    figureUrl: details?.imageUrl || details?.diagramUrl || null
  };
}

const result = (degreeEarned, isCorrect, aiFeedback = null, reviewReason = null) => ({
  degreeEarned, isCorrect, aiFeedback, needsReview: Boolean(reviewReason), reviewReason
});

/** التصحيح الأكيد من غير ذكاء اصطناعي. null: الإجابة دي محتاجة تصحيح تاني */
function gradeDirectly(question, answerGiven, hasImage) {
  if (question.type === 'FILL_BLANK') {
    const match = matchShortAnswer(answerGiven, question.key);
    if (match === MATCH.UNSURE) return null;
    return match === MATCH.RIGHT ? result(question.degree, true, 'مطابقة للإجابة النموذجية') : result(0, false);
  }
  if (question.type === 'ESSAY') {
    if (!answerGiven && !hasImage) return result(0, false, 'الطالب ساب السؤال فاضي');
    return !hasImage && sameAsModel(answerGiven, question.modelAnswer) ? result(question.degree, true, 'مطابقة للإجابة النموذجية') : null;
  }
  const isCorrect = matchChoice(answerGiven, question.key);
  return result(isCorrect ? question.degree : 0, isCorrect);
}

// اللي لسه ماتصحّحش بيتسجل كده لحد ما التصحيح يخلص. ولو وقف في النص، بيفضل ظاهر للمدرس
const waitingForReview = () => result(0, false, null, REVIEW.UNAVAILABLE);

// توزيع درجات السؤال بيتعمل مرة واحدة ويتخزن معاه، علشان كل الطلبة يتصحّحوا بنفس الميزان
async function ensureRubric(question, figure, { subject, deadline }) {
  if (isRubric(question.details?.rubric, question.degree)) return question.details.rubric;
  const rubric = await buildRubric({
    questionText: question.text, modelAnswer: question.modelAnswer, figure, maxDegree: question.degree, subject, deadline
  });
  const saved = await prisma.question.updateMany({
    where: { id: question.id, text: question.row.text },
    data: { text: JSON.stringify({ ...question.details, rubric }) }
  });
  if (saved.count > 0) return rubric;
  // طالب تاني سلّم في نفس اللحظة وسبق: نمشي على توزيعه
  const fresh = await prisma.question.findUnique({ where: { id: question.id } });
  const stored = fresh ? readQuestion(fresh).details?.rubric : null;
  return isRubric(stored, question.degree) ? stored : rubric;
}

async function eachLimited(items, limit, fn) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++];
      await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/**
 * entries: [{ id, question, answerGiven, image }] من اللي gradeDirectly رجّعت لهم null.
 * onGraded(id, result) بتتنادى أول ما كل إجابة تخلص. track بيسجّل استهلاك الذكاء الاصطناعي.
 * المقالي بيتصحّح بس لو معاه usageId (حجز من رصيد المعلم الشهري)
 */
async function gradeOpenAnswers(entries, { subject, deadline, track, onGraded }) {
  if (entries.length === 0 || !isConfigured()) return;
  const short = entries.filter(e => e.question.type === 'FILL_BLANK');
  const essays = entries.filter(e => e.question.type === 'ESSAY' && e.usageId);

  const gradeShort = async () => {
    const CHUNK = 15;
    for (let i = 0; i < short.length; i += CHUNK) {
      const chunk = short.slice(i, i + CHUNK);
      const graded = await track(() => gradeShortAnswers(
        chunk.map(e => ({ questionText: e.question.text, correctAnswer: e.question.key, studentAnswer: e.answerGiven })),
        { subject, deadline }
      ));
      await Promise.all(graded.map((g, k) => onGraded(chunk[k].id,
        result(g.isCorrect ? chunk[k].question.degree : 0, g.isCorrect, g.note || null, g.reviewReason))));
    }
  };

  const gradeEssays = async () => {
    const shared = new Map();
    const prepare = (question) => {
      if (!shared.has(question.id)) {
        shared.set(question.id, (async () => {
          const figure = await readImage(question.figureUrl);
          return { figure, rubric: await ensureRubric(question, figure, { subject, deadline }) };
        })());
      }
      return shared.get(question.id);
    };
    await eachLimited(essays, AI_CONCURRENCY, async ({ id, usageId, question, answerGiven, image }) => {
      try {
        const graded = await trackEssay(usageId, async () => gradeEssay({
          ...(await prepare(question)),
          questionText: question.text, modelAnswer: question.modelAnswer, studentText: answerGiven,
          image, maxDegree: question.degree, subject, deadline
        }));
        await onGraded(id, result(graded.score, graded.score >= question.degree * 0.5, essayNote(graded) || null, graded.reviewReason));
      } catch (err) {
        console.error('Essay answer not graded:', err.message);
      }
    });
  };

  await Promise.all([gradeShort(), gradeEssays()]);
}

module.exports = { readQuestion, gradeDirectly, waitingForReview, gradeOpenAnswers, ensureRubric, sumDegrees };
