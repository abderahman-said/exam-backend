const { AsyncLocalStorage } = require('async_hooks');
const prisma = require('../prisma');
const { isMissingTable } = require('./platformConfig');
const { startOfMonth } = require('./subscription');

const AI_KIND = { OMR: 'OMR', CHAT: 'CHAT', EXPLAIN: 'EXPLAIN', GRADE: 'GRADE', ESSAY: 'ESSAY', EXTRACT: 'EXTRACT' };
const STUDENT_KINDS = [AI_KIND.CHAT, AI_KIND.EXPLAIN];

const storage = new AsyncLocalStorage();

// يشغّل fn ويسجّل سطر واحد بمجموع توكنز كل استدعاءات الـ AI جواها، حتى لو فشلت (التكلفة اتدفعت)
async function trackAI({ kind, teacherId = null, studentId = null }, fn) {
  const usage = { calls: 0, inputTokens: 0, outputTokens: 0, model: null };
  try {
    return await storage.run(usage, fn);
  } finally {
    if (usage.calls > 0) {
      const { calls: _calls, ...tokens } = usage;
      // فشل التسجيل لا يوقف التصحيح أو الشرح
      await prisma.aiUsage.create({ data: { kind, teacherId, studentId, ...tokens } })
        .catch(err => console.error('AI usage log failed:', err.message));
    }
  }
}

// إجابة مقالي محجوزة من رصيد المعلم. لو ماطلعتش بدرجة (الخدمة واقفة أو الصورة مش مقروءة)
// بترجع لرصيده، وتكلفتها بتفضل متسجلة
async function trackEssay(usageId, fn) {
  const usage = { calls: 0, inputTokens: 0, outputTokens: 0, model: null };
  let graded = false;
  try {
    const result = await storage.run(usage, fn);
    graded = result.graded !== false;
    return result;
  } finally {
    const { calls, ...tokens } = usage;
    const where = { id: usageId };
    await (calls === 0
      ? prisma.aiUsage.deleteMany({ where })
      : prisma.aiUsage.updateMany({ where, data: { ...tokens, kind: graded ? AI_KIND.ESSAY : AI_KIND.GRADE } })
    ).catch(err => console.error('Essay usage log failed:', err.message));
  }
}

function recordTokens(model, inputTokens = 0, outputTokens = 0) {
  const usage = storage.getStore();
  if (!usage) return;
  usage.calls += 1;
  usage.model = model;
  usage.inputTokens += inputTokens || 0;
  usage.outputTokens += outputTokens || 0;
}

// توكنز التفكير بتتحاسب بسعر الإخراج
function recordGemini(model, data) {
  const u = data?.usageMetadata || {};
  recordTokens(model, u.promptTokenCount, (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0));
}

function costEGP({ inputTokens, outputTokens }, config) {
  const usd = ((inputTokens || 0) * config.aiInputUsdPerM + (outputTokens || 0) * config.aiOutputUsdPerM) / 1e6;
  return usd * config.usdToEgp;
}

// المتبقي للطالب من الشرح والشات في الشهر الحالي
async function remainingStudentAI(studentId, limit) {
  try {
    const used = await prisma.aiUsage.count({
      where: { studentId, kind: { in: STUDENT_KINDS }, createdAt: { gte: startOfMonth() } }
    });
    return Math.max(0, limit - used);
  } catch (err) {
    if (!isMissingTable(err)) throw err;
    return limit;
  }
}

module.exports = { AI_KIND, trackAI, trackEssay, recordTokens, recordGemini, costEGP, remainingStudentAI };
