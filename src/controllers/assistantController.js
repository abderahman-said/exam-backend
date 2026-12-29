const prisma = require('../prisma');
const { askAboutExam } = require('../services/examAssistant');
const { isConfigured } = require('../services/gemini');
const { AI_KIND, trackAI } = require('../utils/aiUsage');
const { isMissingTable } = require('../utils/platformConfig');

// كل رد طلب لـ Gemini بفلوس، فليه حد في اليوم لكل مدرس
const DAILY_LIMIT = { free: 5, paid: 30 };
const MAX_MESSAGE = 1000;
const MAX_HISTORY_TEXT = 2000;

function startOfCairoDay(now = new Date()) {
  const cairo = new Date(now.toLocaleString('en-US', { timeZone: 'Africa/Cairo' }));
  return new Date(now.getTime() - ((cairo.getHours() * 60 + cairo.getMinutes()) * 60 + cairo.getSeconds()) * 1000);
}

async function usedToday(teacherId) {
  try {
    return await prisma.aiUsage.count({ where: { teacherId, kind: AI_KIND.ASSIST, createdAt: { gte: startOfCairoDay() } } });
  } catch (err) {
    if (!isMissingTable(err)) throw err;
    return 0;
  }
}

const cleanHistory = (history) => (Array.isArray(history) ? history : [])
  .filter(m => ['teacher', 'assistant'].includes(m?.role) && typeof m.content === 'string' && m.content.trim())
  .map(m => ({ role: m.role, content: m.content.trim().slice(0, MAX_HISTORY_TEXT) }));

// المدرس بيسأل عن نتايج امتحانه: { message, history: [{ role: 'teacher' | 'assistant', content }], attemptId }
exports.askExamAssistant = async (req, res) => {
  try {
    const { message, history, attemptId } = req.body || {};
    const question = typeof message === 'string' ? message.trim() : '';
    if (!question) return res.status(400).json({ error: 'اكتب سؤالك الأول.' });
    if (question.length > MAX_MESSAGE) return res.status(400).json({ error: `السؤال طويل. اختصره لحد ${MAX_MESSAGE} حرف.` });
    if (!isConfigured()) return res.status(503).json({ error: 'المساعد مش متفعّل على السيرفر لسه.' });

    const exam = await prisma.exam.findFirst({
      where: { id: req.params.id, teacherId: req.user.id },
      include: {
        questions: { orderBy: { questionIndex: 'asc' } },
        groups: { include: { group: { select: { subject: true } } } },
        attempts: { where: { isCompleted: true }, orderBy: [{ score: 'desc' }, { id: 'asc' }], include: { answers: true } }
      }
    });
    if (!exam) return res.status(404).json({ error: 'الامتحان غير موجود' });
    if (exam.attempts.length === 0) return res.status(400).json({ error: 'لسه محدش سلّم الامتحان ده، فمفيش نتايج نتكلم عنها.' });
    if (attemptId && !exam.attempts.some(a => a.id === attemptId)) return res.status(404).json({ error: 'الطالب ده مش في الامتحان. حدّث الصفحة.' });

    const limit = req.subscription.isFree ? DAILY_LIMIT.free : DAILY_LIMIT.paid;
    const left = limit - await usedToday(req.user.id);
    if (left <= 0) {
      return res.status(429).json({ error: `خلّصت أسئلة النهارده (${limit}). تقدر تسأل تاني بكرة.`, remaining: 0 });
    }

    const reply = await trackAI({ kind: AI_KIND.ASSIST, teacherId: req.user.id }, () => askAboutExam({
      exam, attempts: exam.attempts, focusId: attemptId, message: question, history: cleanHistory(history)
    }));
    return res.json({ reply, remaining: left - 1 });
  } catch (err) {
    if (/^Gemini/.test(err.message)) {
      console.warn('Exam assistant:', err.message);
      return res.status(503).json({ error: 'المساعد مش قادر يرد دلوقتي. جرّب تاني بعد شوية.' });
    }
    console.error('Exam assistant error:', err);
    return res.status(500).json({ error: 'حصلت مشكلة عندنا. جرّب تاني.' });
  }
};
