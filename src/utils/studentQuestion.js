// السؤال زي ما الطالب مسموح يشوفه وهو بيمتحن.
// نص السؤال متخزن JSON فيه نموذج الحل والخطوات والشرح جنب السؤال نفسه، فبنبعت الحقول المعروفة بس:
// أي حقل جديد يتضاف للسؤال بعد كده يفضل مخفي عن الطالب لحد ما يتكتب هنا.
const OPTION_KEYS = ['أ', 'ب', 'ج', 'د', '0', '1', '2', '3'];

function safeOptions(options) {
  if (!options || typeof options !== 'object') return null;
  const picked = OPTION_KEYS
    .filter(key => ['string', 'number'].includes(typeof options[key]))
    .map(key => [key, options[key]]);
  return picked.length > 0 ? Object.fromEntries(picked) : null;
}

function safeText(text, questionIndex) {
  if (!text || !text.trim().startsWith('{')) return text;
  try {
    const { type, question, options, imageUrl, diagramUrl } = JSON.parse(text);
    return JSON.stringify({
      type: type || 'MCQ',
      question: question || '',
      options: safeOptions(options),
      imageUrl: imageUrl || diagramUrl || null
    });
  } catch (e) {
    // نص تالف: ممكن يكون فيه الحل، فمايتبعتش
    return `السؤال ${questionIndex}`;
  }
}

function toStudentQuestion({ id, questionIndex, degree, text }) {
  return { id, questionIndex, degree, text: safeText(text, questionIndex) };
}

module.exports = { toStudentQuestion };
