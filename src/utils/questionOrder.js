// ترتيب مختلف لكل طالب في الامتحان الأونلاين. الترتيب طالع من رقم المحاولة نفسه،
// فالطالب اللي يعمل refresh أو يرجع بعد قطع النت بيلاقي نفس ترتيبه من غير ما نخزّنه.
const crypto = require('crypto');

// سؤال مبني على اللي قبله: بيفضل وراه على طول
const FOLLOWS_PREVIOUS = /السابق|السابقة|اللي فات|اللي قبله|أعلاه|\b(?:previous|above)\b/i;
// سؤال بيشاور على سؤال تاني برقمه: أي تغيير في الترقيم هيلخبط الطالب
const NAMES_A_NUMBER = /(?:السؤال|سؤال)\s*(?:رقم)?\s*[([]?\s*[\d٠-٩]|\bquestion\s*(?:no\.?|number)?\s*\d/i;

function details(question) {
  if (!question.text?.trim().startsWith('{')) return null;
  try { return JSON.parse(question.text); } catch { return null; }
}

/** المدرس اختار ترتيب مختلف. ورقة الأسئلة المعروضة ليها ترقيم مطبوع، فالترتيب بيفضل زيها */
function isShuffled(exam) {
  return exam.type === 'CUSTOM_QUESTIONS' && !exam.pdfUrl && exam.questions.some(q => details(q)?.shuffle === true);
}

/** أسئلة الامتحان بترتيب ظهورها للمحاولة دي، وترقيمها من 1 */
function questionsForAttempt(exam, attemptId) {
  if (!isShuffled(exam)) return exam.questions;
  const parsed = exam.questions.map(q => ({ q, info: details(q) || {} }));
  if (parsed.some(({ info }) => NAMES_A_NUMBER.test(info.question || ''))) return exam.questions;

  const blocks = [];
  parsed.forEach(({ q, info }, i) => {
    const image = info.imageUrl || info.diagramUrl;
    const before = parsed[i - 1]?.info;
    const together = i > 0 && ((image && image === (before.imageUrl || before.diagramUrl)) || FOLLOWS_PREVIOUS.test(info.question || ''));
    if (together) blocks[blocks.length - 1].push(q);
    else blocks.push([q]);
  });

  const rank = (block) => crypto.createHash('sha256').update(`${attemptId}:${block[0].id}`).digest('hex');
  return blocks
    .map(block => ({ block, rank: rank(block) }))
    .sort((a, b) => (a.rank < b.rank ? -1 : 1))
    .flatMap(({ block }) => block)
    .map((q, i) => ({ ...q, questionIndex: i + 1 }));
}

module.exports = { questionsForAttempt };
