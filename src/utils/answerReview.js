// إجابة سؤال زي ما الطالب يشوفها بعد التسليم: في صفحة النتيجة وفي بنك الأخطاء
const { hasNoGrade } = require('./gradingState');
const { toStudentQuestion } = require('./studentQuestion');
const { readQuestion } = require('../services/examGrading');

const STATE = { RIGHT: 'RIGHT', PARTIAL: 'PARTIAL', WRONG: 'WRONG', UNGRADED: 'UNGRADED' };

function answerState(answer, degree) {
  if (!answer) return STATE.WRONG;
  if (hasNoGrade(answer)) return STATE.UNGRADED;
  if (answer.degreeEarned >= degree && answer.isCorrect) return STATE.RIGHT;
  if (answer.degreeEarned > 0) return STATE.PARTIAL;
  return answer.isCorrect ? STATE.RIGHT : STATE.WRONG;
}

// المدرس عدّل الدرجة بنفسه: ملاحظات التصحيح التلقائي بقت على درجة قديمة، فمابتظهرش
function feedbackOf(answer) {
  if (!answer) return null;
  if (answer.teacherFeedback) return answer.teacherFeedback;
  if (!answer.aiFeedback) return null;
  const marks = [...answer.aiFeedback.matchAll(/: ([\d.]+) من [\d.]+(?=\.|\n|$)/g)].map(m => Number(m[1]));
  const total = marks.reduce((sum, n) => sum + n, 0);
  return marks.length > 0 && Math.abs(total - answer.degreeEarned) > 0.26 ? null : answer.aiFeedback;
}

/** visible: الإجابات الصح ظهرت. قبلها بيشوف إجاباته بس، من غير أي حاجة تدل على الحل */
function reviewItem(question, answer, visible) {
  const shown = toStudentQuestion(question);
  let details = {};
  if (shown.text?.startsWith('{')) {
    try { details = JSON.parse(shown.text); } catch { /* نص عادي */ }
  }
  const item = {
    id: answer?.id || null,
    questionIndex: question.questionIndex,
    questionText: details.question || (shown.text?.startsWith('{') ? '' : shown.text) || '',
    questionType: details.type || 'MCQ',
    imageUrl: details.imageUrl || null,
    options: details.options || null,
    studentAnswer: answer?.answerGiven || '',
    hasAnswerPhoto: Boolean(answer?.answerImageUrl),
    answerImageUrl: answer?.answerImageUrl || null,
    degree: question.degree
  };
  if (!visible) return item;

  const { modelAnswer, key } = readQuestion(question);
  const correctAnswer = item.questionType === 'ESSAY' ? modelAnswer : key;
  const explanation = String(question.explanation || '').trim();
  return {
    ...item,
    state: answerState(answer, question.degree),
    correctAnswer,
    // في المقالي الشرح الافتراضي هو خطوات الحل نفسها
    explanation: explanation && !correctAnswer.includes(explanation) ? explanation : '',
    degreeEarned: answer?.degreeEarned || 0,
    needsReview: Boolean(answer?.needsReview),
    appealStatus: answer?.appealStatus || 'NONE',
    appealNote: answer?.appealNote || null,
    feedback: feedbackOf(answer)
  };
}

module.exports = { STATE, reviewItem };
