const { AsyncLocalStorage } = require('async_hooks');
const prisma = require('../prisma');
const { isMissingTable } = require('./platformConfig');
const { startOfMonth } = require('./subscription');

const AI_KIND = { OMR: 'OMR', CHAT: 'CHAT', EXPLAIN: 'EXPLAIN', GRADE: 'GRADE', ESSAY: 'ESSAY', PACK: 'PACK', EXTRACT: 'EXTRACT', ASSIST: 'ASSIST' };
// اللي بيتخصم من رصيد المعلم: ESSAY من رصيد الشهر، وPACK من باقة ورق اشتراها
const ESSAY_KINDS = [AI_KIND.ESSAY, AI_KIND.PACK];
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

// إجابات مقالي محجوزة من رصيد المعلم واتصحّحت في نفس الطلب: fn بترجّع نتيجة لكل حجز بنفس الترتيب.
// اللي ماطلعتش بدرجة (الخدمة واقفة أو الصورة مش مقروءة) بترجع لرصيده، وتكلفتها بتفضل متسجلة
async function trackEssays(usageIds, fn) {
  const usage = { calls: 0, inputTokens: 0, outputTokens: 0, model: null };
  let results = [];
  try {
    results = await storage.run(usage, fn);
    return results;
  } finally {
    // التكلفة بتتقسم على الإجابات، والباقي من القسمة على أول واحدة
    const share = (total, i) => Math.floor(total / usageIds.length) + (i === 0 ? total % usageIds.length : 0);
    await (usage.calls === 0
      ? prisma.aiUsage.deleteMany({ where: { id: { in: usageIds } } })
      : prisma.$transaction(usageIds.map((id, i) => prisma.aiUsage.updateMany({
        where: { id },
        data: {
          model: usage.model, inputTokens: share(usage.inputTokens, i), outputTokens: share(usage.outputTokens, i),
          // اللي اتصحّح بيفضل على الرصيد اللي اتحجز منه
          ...(results[i] && results[i].graded !== false ? {} : { kind: AI_KIND.GRADE })
        }
      })))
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

module.exports = { AI_KIND, ESSAY_KINDS, trackAI, trackEssays, recordTokens, recordGemini, costEGP, remainingStudentAI };
