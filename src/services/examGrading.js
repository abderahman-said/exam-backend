// تصحيح إجابات امتحان كامل: اللي بيتقارن مباشرة بيتصحّح فوراً، والباقي بيروح للذكاء الاصطناعي
const prisma = require('../prisma');
const { readImage } = require('../utils/files');
const { matchChoice } = require('../utils/answerMatch');
const { buildRubrics, isRubric, gradeEssays, essayNote, sameAsModel, gradeShortAnswers, gradeShortDirectly, REVIEW } = require('./answerGrader');
const { isConfigured } = require('./gemini');
const { trackEssays } = require('../utils/aiUsage');

const AI_CONCURRENCY = 4;
const ESSAYS_PER_CALL = 6;
const RUBRICS_PER_CALL = 8;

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
    resultOnly: type === 'ESSAY' && details?.resultOnly === true, // المدرس: الناتج الصح من غير خطوات ياخد الدرجة كاملة
    figureUrl: details?.imageUrl || details?.diagramUrl || null
  };
}

const result = (degreeEarned, isCorrect, aiFeedback = null, reviewReason = null) => ({
  degreeEarned, isCorrect, aiFeedback, needsReview: Boolean(reviewReason), reviewReason
});

const shortResult = (question, g) => result(roundScore(g.share * question.degree), g.isCorrect, g.note || null, g.reviewReason);

/** التصحيح الأكيد من غير ذكاء اصطناعي. null: الإجابة دي محتاجة تصحيح تاني */
function gradeDirectly(question, answerGiven, hasImage) {
  if (question.type === 'FILL_BLANK') {
    const graded = gradeShortDirectly({ questionText: question.text, correctAnswer: question.key, studentAnswer: answerGiven });
    return graded && shortResult(question, graded);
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

const chunksOf = (items, size) => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));

async function saveRubric(question, rubric) {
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

async function loadExamRubrics(examId, { subject, deadline }) {
  const essays = (await prisma.question.findMany({ where: { examId } })).map(readQuestion).filter(q => q.type === 'ESSAY');
  const hasRubric = (q) => isRubric(q.details?.rubric, q.degree);
  const rubrics = new Map(essays.filter(hasRubric).map(q => [q.id, q.details.rubric]));
  let missing = essays.filter(q => !hasRubric(q));
  if (missing.length > 0) {
    // نفس السؤال في امتحان تاني للمدرس اتوزّعت درجاته قبل كده
    const { sameQuestions, questionPrint } = require('./answerMemory');
    const exam = await prisma.exam.findUnique({ where: { id: examId }, select: { teacherId: true } });
    const same = exam ? await sameQuestions(exam.teacherId, missing) : new Map();
    for (const q of missing) {
      const saved = (same.get(questionPrint(q)) || []).map(other => other.details?.rubric).find(rubric => isRubric(rubric, q.degree));
      if (saved) rubrics.set(q.id, await saveRubric(q, saved));
    }
    missing = missing.filter(q => !rubrics.has(q.id));
  }
  await Promise.all(chunksOf(missing, RUBRICS_PER_CALL).map(async (chunk) => {
    const built = await buildRubrics(await Promise.all(chunk.map(async q => ({
      questionText: q.text, modelAnswer: q.modelAnswer, figure: await readImage(q.figureUrl), maxDegree: q.degree
    }))), { subject, deadline });
    await Promise.all(chunk.map(async (q, i) => { if (built[i]) rubrics.set(q.id, await saveRubric(q, built[i])); }));
  }));
  return rubrics;
}

// توزيع درجات أسئلة الامتحان بيتعمل مرة واحدة ويتخزن معاها، علشان كل الطلبة يتصحّحوا بنفس الميزان.
// واللي بيسلّموا مع بعض بيستنوا نفس الطلب بدل ما كل واحد يعمل طلب
const rubricsInProgress = new Map();
function examRubrics(examId, options) {
  if (!rubricsInProgress.has(examId)) {
    rubricsInProgress.set(examId, loadExamRubrics(examId, options).finally(() => rubricsInProgress.delete(examId)));
  }
  return rubricsInProgress.get(examId);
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
 * entries: [{ id, attemptId, question, answerGiven, image }] من اللي gradeDirectly رجّعت لهم null.
 * onGraded(id, result) بتتنادى أول ما كل إجابة تخلص. track بيسجّل استهلاك الذكاء الاصطناعي.
 * المقالي بيتصحّح بس لو معاه usageId (حجز من رصيد المعلم الشهري)
 */
async function gradeOpenAnswers(entries, { examId, subject, deadline, track, onGraded }) {
  if (entries.length === 0 || !isConfigured()) return;
  const short = entries.filter(e => e.question.type === 'FILL_BLANK');
  const essays = entries.filter(e => e.question.type === 'ESSAY' && e.usageId);

  const gradeShort = async () => {
    const CHUNK = 15;
    for (let i = 0; i < short.length; i += CHUNK) {
      const chunk = short.slice(i, i + CHUNK);
      const graded = await track(async () => gradeShortAnswers(
        await Promise.all(chunk.map(async e => ({
          questionText: e.question.text, correctAnswer: e.question.key, studentAnswer: e.answerGiven, figure: await readImage(e.question.figureUrl)
        }))),
        { subject, deadline }
      ));
      await Promise.all(graded.map((g, k) => onGraded(chunk[k].id, shortResult(chunk[k].question, g))));
    }
  };

  const gradeAllEssays = async () => {
    if (essays.length === 0) return;
    // إجابات كل طالب مع بعض. طالبين مابيتبعتوش في نفس الطلب، علشان إجاباتهم ماتتخلطش
    const groups = [...new Set(essays.map(e => e.attemptId))]
      .flatMap(attemptId => chunksOf(essays.filter(e => e.attemptId === attemptId), ESSAYS_PER_CALL));
    let rubrics = null;
    await eachLimited(groups, AI_CONCURRENCY, async (group) => {
      try {
        const graded = await trackEssays(group.map(e => e.usageId), async () => {
          rubrics ||= examRubrics(examId, { subject, deadline });
          const scales = await rubrics;
          return gradeEssays(await Promise.all(group.map(async ({ question, answerGiven, image }) => ({
            questionText: question.text, modelAnswer: question.modelAnswer, rubric: scales.get(question.id), resultOnly: question.resultOnly,
            studentText: answerGiven, image, figure: await readImage(question.figureUrl), maxDegree: question.degree
          }))), { subject, deadline });
        });
        await Promise.all(graded.map((g, i) => onGraded(group[i].id,
          result(g.score, g.score >= group[i].question.degree * 0.5, essayNote(g) || null, g.reviewReason))));
      } catch (err) {
        console.error('Essay answers not graded:', err.message);
      }
    });
  };

  await Promise.all([gradeShort(), gradeAllEssays()]);
}

module.exports = { readQuestion, gradeDirectly, waitingForReview, gradeOpenAnswers, examRubrics, sumDegrees };
