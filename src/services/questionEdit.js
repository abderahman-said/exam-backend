// تعديل سؤال بعد نشر الامتحان، وإعادة حساب درجات اللي سلّموا.
// اللي بيتقارن مباشرة بيتصحّح هنا، واللي محتاج ذكاء اصطناعي بيرجع «لسه ماتصحّحش» والصفحة بتكمّله دفعة دفعة
const prisma = require('../prisma');
const { extractQuestionImage } = require('../utils/files');
const { hasNoGrade } = require('../utils/gradingState');
const { readQuestion, gradeDirectly, waitingForReview } = require('./examGrading');
const { isRubric, REVIEW } = require('./answerGrader');

const LETTERS = ['أ', 'ب', 'ج', 'د'];
const round = (n) => Math.round(n * 100) / 100;
const badRequest = (message) => Object.assign(new Error(message), { status: 400 });
const text = (value) => String(value ?? '').trim();

/** البيانات الجديدة للسؤال من فورم المدرس، بنفس شروط إنشاء الامتحان */
function readChanges(row, body, teacherId) {
  const question = readQuestion(row);
  const { details, type } = question;
  const degree = body.degree === undefined ? row.degree : Number(body.degree);
  if (!(degree > 0 && degree <= 100)) throw badRequest('درجة السؤال لازم تكون أكبر من صفر ولحد 100');

  const key = body.correctAnswer === undefined ? (type === 'ESSAY' ? question.modelAnswer : question.key) : text(body.correctAnswer);
  if (!key) throw badRequest('اكتب الإجابة الصح للسؤال');
  if (type === 'MCQ' && !LETTERS.includes(key)) throw badRequest('اختار الإجابة الصح للسؤال');

  // بابل شيت: السؤال رقم وإجابة بس، ونصه في الورقة
  if (!details) return { data: { correctAnswer: key, degree }, file: null, key, degree };

  const next = { ...details };
  if (body.text !== undefined) {
    next.question = text(body.text);
    if (!next.question) throw badRequest('اكتب نص السؤال');
  }
  if (type === 'MCQ' && body.options && typeof body.options === 'object') {
    const filled = LETTERS.map(l => [l, text(body.options[l])]).filter(([, value]) => value);
    if (filled.length === 1) throw badRequest('اكتب اختيارين على الأقل');
    // من غير أي اختيار مكتوب: الاختيارات في صورة الورقة
    if (filled.length > 1) {
      if (!filled.some(([l]) => l === key)) throw badRequest(`الإجابة الصح (${key}) اختيارها فاضي`);
      next.options = Object.fromEntries(filled);
    }
  }
  if (body.explanation !== undefined) next.explanation = text(body.explanation);

  let file = null;
  if (body.removeImage) {
    next.imageUrl = null;
    delete next.diagramUrl;
  } else if (typeof body.image === 'string' && body.image.startsWith('data:image/')) {
    const stored = extractQuestionImage(body.image, teacherId);
    next.imageUrl = stored.url;
    delete next.diagramUrl;
    file = stored.file;
  }

  if (type !== 'MCQ') next.modelAnswer = key;
  if (type === 'ESSAY') {
    next.steps = key;
    if (key !== question.modelAnswer) delete next.rubric;
    else if (isRubric(next.rubric, row.degree) && degree !== row.degree) next.rubric = scaleRubric(next.rubric, degree);
  }
  return {
    data: { text: JSON.stringify(next), correctAnswer: key, degree, explanation: next.explanation || (type === 'ESSAY' ? key : '') },
    file, key, degree
  };
}

/** الدرجة اتغيّرت والإجابة لأ: نفس التوزيع بنفس النسب */
function scaleRubric(rubric, degree) {
  const sum = rubric.points.reduce((n, p) => n + p.marks, 0);
  let left = degree;
  const points = rubric.points.map((p, i) => {
    const marks = i === rubric.points.length - 1 ? round(left) : round(p.marks / sum * degree);
    left -= marks;
    return { ...p, marks };
  });
  return { ...rubric, points };
}

/** المدرس حط الدرجة دي بإيده (أو ادّاها للكل، أو رد على طلب مراجعة): قراره هو اللي يمشي */
function isTeacherGrade(answer, before) {
  if (hasNoGrade(answer) || answer.needsReview) return false;
  if (answer.teacherFeedback || answer.appealStatus === 'APPROVED') return true;
  const direct = gradeDirectly(before, answer.answerGiven, Boolean(answer.answerImageUrl));
  return Boolean(direct) && Math.abs(direct.degreeEarned - answer.degreeEarned) > 0.001;
}

/** التغيير المطلوب على إجابة طالب، أو null لو زي ما هي */
function regrade(answer, before, after) {
  // إجابة على ورق مش عندنا: مابنصحّحهاش كأنها فاضية
  if (answer.needsReview && answer.reviewReason === REVIEW.ON_PAPER) return { data: null };
  const keyChanged = before.type === 'ESSAY' ? before.modelAnswer !== after.modelAnswer : before.key !== after.key;
  const ratio = after.degree / before.degree;
  const scaled = () => (ratio === 1 ? null : { degreeEarned: Math.min(after.degree, round(answer.degreeEarned * ratio)) });

  if (isTeacherGrade(answer, before)) return { kept: keyChanged, data: scaled() };
  if (!keyChanged) return { data: hasNoGrade(answer) ? null : scaled() };

  const direct = gradeDirectly(after, answer.answerGiven, Boolean(answer.answerImageUrl));
  const grade = direct || waitingForReview();
  if (answer.appealStatus !== 'PENDING') return { data: grade, open: !direct };
  // طلب مراجعة مفتوح: لو الدرجة زادت يبقى اتقبل، غير كده بيفضل قدام المدرس
  if (!direct || direct.degreeEarned <= answer.degreeEarned * ratio + 0.001) return { data: scaled() };
  return { data: { ...grade, appealStatus: 'APPROVED', appealResolvedAt: new Date() } };
}

/**
 * بيرجّع { changed, kept, open }: كام درجة اتغيّرت، وكام درجة حطها المدرس وفضلت، وكام إجابة مستنية تصحيح تلقائي
 */
async function editQuestion({ examId, questionId, teacherId, body }) {
  return prisma.$transaction(async (tx) => {
    // تعديلين في نفس اللحظة على نفس الامتحان: واحد ورا التاني
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`edit:${examId}`}, 0))`;
    const row = await tx.question.findFirst({ where: { id: questionId, examId, exam: { teacherId } } });
    if (!row) throw Object.assign(new Error('السؤال غير موجود'), { status: 404 });

    const { data, file } = readChanges(row, body, teacherId);
    const before = readQuestion(row);
    const after = readQuestion({ ...row, ...data });
    if (file) await tx.uploadedFile.create({ data: file });
    await tx.question.update({ where: { id: row.id }, data });

    const answers = await tx.studentAnswer.findMany({ where: { questionId: row.id } });
    const updates = new Map(); // نفس التغيير لطلبة كتير بيتحفظ في طلب واحد
    const result = { changed: 0, kept: 0, open: 0 };
    for (const answer of answers) {
      const { data: change, kept, open } = regrade(answer, before, after);
      if (kept) result.kept += 1;
      if (open) result.open += 1;
      if (!change) continue;
      if (!open && Math.abs((change.degreeEarned ?? answer.degreeEarned) - answer.degreeEarned) > 0.001) result.changed += 1;
      const id = JSON.stringify({ ...change, appealResolvedAt: undefined });
      if (!updates.has(id)) updates.set(id, { change, ids: [] });
      updates.get(id).ids.push(answer.id);
    }
    for (const { change, ids } of updates.values()) {
      await tx.studentAnswer.updateMany({ where: { id: { in: ids } }, data: change });
    }

    const { _sum } = await tx.question.aggregate({ where: { examId }, _sum: { degree: true } });
    const total = round(_sum.degree || 0);
    await tx.exam.update({ where: { id: examId }, data: { totalDegree: total } });
    await tx.$executeRaw`
      UPDATE "ExamAttempt" a SET "totalDegree" = ${total}::float8,
        "score" = COALESCE((SELECT ROUND(SUM(s."degreeEarned")::numeric, 2)::float8 FROM "StudentAnswer" s WHERE s."attemptId" = a."id"), 0)
      WHERE a."examId" = ${examId}`;
    return result;
  }, { timeout: 30000, maxWait: 10000 });
}

module.exports = { editQuestion };
