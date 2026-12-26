// النماذج الأربعة لنفس الامتحان. المصدر الوحيد للترتيب: عرض المفاتيح وتصحيح الورق
// لازم يستخدموا نفس الدالة، وإلا الورقة تتصحح بمفتاح غير مفتاحها.
const MODEL_LABELS = { A: 'أ', B: 'ب', C: 'ج', D: 'د' };

// ترتيب الأسئلة في كل نموذج: رقم السؤال في الورقة (من 0) => مكانه في الامتحان الأصلي
const MODEL_ORDER = {
  A: (i) => i,
  B: (i, n) => (i + Math.floor(n / 2)) % n,
  C: (i, n) => (i % 2 === 0 ? Math.min(i + 1, n - 1) : i - 1),
  D: (i, n) => n - 1 - i
};

const LETTER_TO_MODEL = { 'أ': 'A', 'ا': 'A', 'إ': 'A', 'ب': 'B', 'ج': 'C', 'د': 'D' };

// يرجع A/B/C/D أو null لو القيمة غير معروفة
function normalizeModelCode(value) {
  const v = String(value || '').trim().toUpperCase();
  if (MODEL_ORDER[v]) return v;
  return LETTER_TO_MODEL[v] || null;
}

// أسئلة الامتحان بترتيب ظهورها في ورقة النموذج
function questionsForModel(questions, code) {
  const n = questions.length;
  return questions.map((_, i) => questions[MODEL_ORDER[code](i, n)]);
}

function buildExamModels(questions) {
  const models = {};
  for (const code of Object.keys(MODEL_ORDER)) {
    const items = questionsForModel(questions, code).map((q, i) => ({
      originalIndex: q.questionIndex,
      modelIndex: i + 1,
      answer: q.correctAnswer
    }));
    models[`model${code}`] = {
      label: `نموذج (${MODEL_LABELS[code]})`,
      code,
      key: items.map(it => it.answer).join(' '),
      items
    };
  }
  return models;
}

// عدد أسئلة كل صفحة في ورقة الإجابة المطبوعة. الواجهة تستلمه من هنا، فالطباعة والمسح متفقين دايماً
const SHEET_PAGE_SIZE = 40;

// [{ from: 1, to: 40 }, { from: 41, to: 50 }]
function sheetPages(questionsCount) {
  const pages = [];
  for (let from = 1; from <= questionsCount; from += SHEET_PAGE_SIZE) {
    pages.push({ from, to: Math.min(from + SHEET_PAGE_SIZE - 1, questionsCount) });
  }
  return pages;
}

module.exports = { SHEET_PAGE_SIZE, sheetPages, MODEL_LABELS, normalizeModelCode, questionsForModel, buildExamModels };
