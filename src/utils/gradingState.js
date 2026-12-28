// حالة تصحيح المحاولة زي ما الطالب وولي الأمر يشوفوها
const { REVIEW } = require('../services/answerGrader');
const { isConfigured } = require('../services/gemini');

// إجابات من غير درجة خالص. غير اللي ليها درجة مقترحة مستنية المدرس يأكّدها
const NO_GRADE = [REVIEW.UNAVAILABLE, REVIEW.LIMIT, REVIEW.UNREADABLE, REVIEW.ON_PAPER];
// بعد كده مابنحاولش لوحدنا، والمدرس يقدر يصحّحها من عنده
const RETRY_DAYS = 7;

const hasNoGrade = (answer) => Boolean(answer.needsReview) && NO_GRADE.includes(answer.reviewReason);

const canRetry = (attempt) => isConfigured() && Boolean(attempt.submittedAt)
  && Date.now() - new Date(attempt.submittedAt) < RETRY_DAYS * 24 * 60 * 60 * 1000;

/** ungraded: من غير درجة، فالمجموع ناقص. autoGrading: اللي منهم بيتصحّح لوحده */
function gradingState(attempt, answers) {
  return {
    pendingReview: answers.filter(a => a.needsReview).length,
    ungraded: answers.filter(hasNoGrade).length,
    autoGrading: canRetry(attempt) ? answers.filter(a => a.needsReview && a.reviewReason === REVIEW.UNAVAILABLE).length : 0
  };
}

module.exports = { NO_GRADE, hasNoGrade, canRetry, gradingState };
