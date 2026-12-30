// أسئلة امتحانات الطالب اللي إجاباتها ظهرت له. لو سأل عن واحد منهم، إجابته المعتمدة موجودة من غير Gemini.
// امتحانات الطالب نفسه بس: سؤال من امتحان لسه ماظهرتش إجاباته مابيتستخدمش هنا خالص
const prisma = require('../prisma');
const { findMemberships, findOwnAttempts } = require('../utils/studentIdentity');
const { answersVisibility } = require('../utils/examSchedule');
const { reviewItem } = require('../utils/answerReview');
const { normalize, compact } = require('../utils/answerMatch');

const MIN_QUESTION = 15; // حروف. «ما هو الأيون؟» قصير ومايكفيش نحكم بيه
const SAME_SHARE = 0.85;

// علامات الترقيم مابتفرقش في نص السؤال. علامات الحساب والأرقام بتفرق
const printOf = (text) => compact(normalize(text).replace(/[.!()[\]{}:|](?!\d)/g, ' '));

/** الطالب كتب السؤال زي ما هو: SAME. كتبه ومعاه كلام تاني، أو كتب معظمه: NEAR */
function matchQuestion(message, item) {
  const asked = printOf(message);
  const question = printOf(item.questionText);
  if (Math.min(asked.length, question.length) < MIN_QUESTION) return null;
  const options = Object.values(item.options || {}).map(printOf).filter(Boolean);
  if (asked.includes(question)) {
    // الاختيارات اللي نسخها مع السؤال مش كلام زيادة
    const extra = options.reduce((rest, option) => rest.replace(option, ''), asked.replace(question, ''));
    return question.length / (question.length + extra.length) >= SAME_SHARE ? 'SAME' : 'NEAR';
  }
  return question.includes(asked) && asked.length / question.length >= SAME_SHARE ? 'NEAR' : null;
}

function savedAnswer(item) {
  const choice = item.options?.[item.correctAnswer];
  return choice !== undefined && choice !== null ? `(${item.correctAnswer}) ${choice}` : item.correctAnswer;
}

/** { match, question, options, correctAnswer, explanation, hasFigure } أو null */
async function findSavedQuestion(studentId, message) {
  if (printOf(message).length < MIN_QUESTION) return null;
  const student = await prisma.student.findUnique({ where: { id: studentId }, include: { group: true } });
  if (!student) return null;
  const attempts = await findOwnAttempts(student, await findMemberships(student, { group: true }), {
    include: {
      exam: { select: { teacherId: true, endsAt: true, showAnswers: true, questions: true } }
    }
  });

  let near = null;
  for (const attempt of attempts) {
    if (!attempt.isCompleted || !answersVisibility(attempt.exam).visible) continue;
    for (const question of attempt.exam.questions) {
      const item = reviewItem(question, null, true);
      const match = matchQuestion(message, item);
      if (!match || !item.correctAnswer) continue;
      const found = {
        match, question: item.questionText, options: item.options || undefined, correctAnswer: savedAnswer(item),
        explanation: item.explanation || undefined, hasFigure: item.imageUrl ? true : undefined, type: item.questionType
      };
      if (match === 'SAME') return found;
      near ||= found;
    }
  }
  return near;
}

/** رد كامل من غير Gemini، أو null لو المحفوظ مايكفيش يفهّم الطالب */
function replyFromSaved(saved) {
  if (saved?.match !== 'SAME' || saved.hasFigure) return null;
  if (saved.type === 'ESSAY') return `السؤال ده جه في امتحان ليك، ودي إجابته النموذجية من مدرسك:\n\n${saved.correctAnswer}${saved.explanation ? `\n\n**الشرح:** ${saved.explanation}` : ''}`;
  if (!saved.explanation) return null;
  return `السؤال ده جه في امتحان ليك.\n\n**الإجابة الصح:** ${saved.correctAnswer}\n\n**ليه؟** ${saved.explanation}`;
}

module.exports = { findSavedQuestion, matchQuestion, replyFromSaved };
