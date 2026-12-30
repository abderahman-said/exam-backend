// ذاكرة المدرس: أسئلته وإجاباتها المعتمدة، ودرجات إجابات اتصحّحت قبل كده.
// اللي موجود هنا مابيروحش لـ Gemini تاني. كل حاجة من امتحانات نفس المدرس بس
const prisma = require('../prisma');
const { readQuestion } = require('./examGrading');
const { BONUS_NOTE } = require('../utils/bonus');
const { normalize, compact } = require('../utils/answerMatch');

const BLANK = 'فارغ';
const MAX_ANSWERS = 5000;
const MAX_QUESTIONS = 3000;

// المسافات وشكل الأرقام بس. الإملاء والإشارة والوحدة بيفرقوا في الدرجة، فمابنوحّدهمش
const sameText = (value) => String(value ?? '').normalize('NFC')
  .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\u061c\ufeff]/g, '')
  .replace(/[٠-٩]/g, d => d.charCodeAt(0) - 0x660).replace(/[۰-۹]/g, d => d.charCodeAt(0) - 0x6f0)
  .replace(/\s+/g, ' ').trim().toLowerCase();

const readingOf = (value) => compact(normalize(value));

/** نفس السؤال بنفس إجابته المعتمدة، حتى لو في امتحان تاني */
const questionPrint = (q) => JSON.stringify([q.type, sameText(q.text), sameText(q.type === 'ESSAY' ? q.modelAnswer : q.key), q.figureUrl || '', ...(q.resultOnly ? ['resultOnly'] : [])]);

/** نسخ الأسئلة دي في كل امتحانات المدرس: Map من بصمة السؤال لأسئلته */
async function sameQuestions(teacherId, questions) {
  const rows = await prisma.question.findMany({
    where: { exam: { teacherId }, correctAnswer: { in: [...new Set(questions.map(q => q.row.correctAnswer))] } }, take: MAX_QUESTIONS
  });
  const wanted = new Set(questions.map(questionPrint));
  const found = new Map();
  for (const question of rows.map(readQuestion)) {
    const print = questionPrint(question);
    if (wanted.has(print)) found.set(print, [...(found.get(print) || []), question]);
  }
  return found;
}

/**
 * بيرجّع recall(question, answer): { share, note } لإجابة بنفس النص اتصحّحت واتقفلت قبل كده، أو null.
 * الذاكرة مساعدة بس: لو ماتحمّلتش، التصحيح بيمشي عادي
 */
async function loadAnswerMemory(teacherId, questions) {
  const open = questions.filter(q => q.type !== 'MCQ');
  if (open.length === 0) return () => null;
  try {
    const same = await sameQuestions(teacherId, open);
    const printOf = new Map([...same].flatMap(([print, list]) => list.map(q => [q.id, { print, degree: q.degree }])));
    const answers = await prisma.studentAnswer.findMany({
      where: {
        questionId: { in: [...printOf.keys()] }, needsReview: false, answerImageUrl: null, appealStatus: { not: 'PENDING' },
        answerGiven: { notIn: ['', BLANK] }, attempt: { isCompleted: true }
      },
      select: { questionId: true, answerGiven: true, degreeEarned: true, aiFeedback: true, teacherFeedback: true, appealStatus: true },
      orderBy: { attempt: { submittedAt: 'desc' } }, take: MAX_ANSWERS
    });
    // درجة السؤال كاملة للكل مش حكم على الإجابة نفسها
    // تعليق المدرس كلام لطالب بعينه، فمابيتنقلش مع الدرجة
    const known = new Map();
    for (const a of answers) {
      if (a.teacherFeedback === BONUS_NOTE) continue;
      const { print, degree } = printOf.get(a.questionId);
      if (!(degree > 0)) continue;
      const key = `${print}\n${sameText(a.answerGiven)}`;
      const byTeacher = Boolean(a.teacherFeedback) || a.appealStatus === 'APPROVED';
      const next = { share: Math.min(1, a.degreeEarned / degree), note: byTeacher ? '' : a.aiFeedback || '', byTeacher, clash: false };
      const old = known.get(key);
      if (!old || (byTeacher && !old.byTeacher)) known.set(key, next);
      // نفس الإجابة خدت درجتين: مانختارش بينهم
      else if (byTeacher === old.byTeacher && Math.abs(old.share - next.share) > 0.01) old.clash = true;
    }
    return (question, answer) => {
      const text = sameText(answer);
      const hit = text && known.get(`${questionPrint(question)}\n${text}`);
      return hit && !hit.clash ? { share: hit.share, note: hit.note } : null;
    };
  } catch (err) {
    console.error('Answer memory not loaded:', err.message);
    return () => null;
  }
}

/** أسئلة لسه مقرية من صورة: اللي المدرس حفظه قبل كده بياخد إجابته المعتمدة بدل حل الذكاء الاصطناعي */
async function fillKnownAnswers(teacherId, questions) {
  const optionsPrint = (options) => Object.values(options || {}).map(readingOf).filter(Boolean).sort().join('\n');
  const print = (type, text, options) => [type, readingOf(text), type === 'MCQ' ? optionsPrint(options) : ''].join('\n\n');
  const rows = await prisma.question.findMany({ where: { exam: { teacherId } }, orderBy: { exam: { createdAt: 'desc' } }, take: MAX_QUESTIONS });
  const known = new Map();
  for (const q of rows.map(readQuestion)) {
    // «في الشكل المقابل»: نفس الكلام ممكن يكون على رسمة تانية
    if (!q.details || q.figureUrl) continue;
    const key = print(q.type, q.text, q.details.options);
    if (!known.has(key)) known.set(key, q);
  }
  return questions.map((question) => {
    const saved = question.diagramBase64 || !question.text ? null : known.get(print(question.type, question.text, question.options));
    if (!saved || question.doubts.some(d => d.about !== 'answer')) return question;
    let answer = saved.type === 'ESSAY' ? saved.modelAnswer : saved.key;
    if (saved.type === 'MCQ') {
      // نفس الاختيارات بترتيب تاني: بناخد الاختيار نفسه مش حرفه
      const wanted = readingOf(saved.details.options?.[saved.key]);
      answer = wanted && Object.keys(question.options || {}).find(l => readingOf(question.options[l]) === wanted);
    }
    if (!answer) return question;
    const changed = saved.type === 'MCQ' && question.correctAnswer && question.correctAnswer !== answer;
    return {
      ...question, known: true, correctAnswer: answer, degree: question.degree || saved.degree,
      ...(saved.type === 'ESSAY' ? { steps: answer } : {}),
      doubts: changed ? [{ about: 'answer', message: `إجابتك المحفوظة (${answer})، والقراءة الجديدة طلعت (${question.correctAnswer}). راجعها` }] : []
    };
  });
}

module.exports = { loadAnswerMemory, fillKnownAnswers, sameQuestions, questionPrint };
