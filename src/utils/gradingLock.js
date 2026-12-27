// قفل تصحيح لكل محاولة: الطالب والمدرس ممكن يفتحوا الصفحة في نفس اللحظة، والإجابة ماتتصحّحش (وتتحسب) مرتين.
// القفل سطر في AiUsage من غير توكنز، فمابيأثرش على الرصيد ولا التكلفة، ومش محتاج جدول جديد
const prisma = require('../prisma');
const { isMissingTable } = require('./platformConfig');

const KIND = 'RETRY';
const RUNNING = 'running';
const WAITING = 'waiting';
// السيرفر وقف في نص التصحيح: القفل بيتفك لوحده بعد المدة دي
const RUN_MAX_MS = 4 * 60 * 1000;
// بعد محاولة ماكملتش بنستنى شوية قبل ما نحاول لوحدنا تاني
const COOLDOWN_MS = 60 * 1000;

const lockId = (attemptId) => `grading:${attemptId}`;

/** force: من غير انتظار بعد آخر محاولة (المدرس ضغط بنفسه). التصحيح اللي شغال دلوقتي مابيتقاطعش */
async function claimGrading(attemptId, { force = false } = {}) {
  const now = Date.now();
  const at = (ms) => new Date(ms).toISOString();
  try {
    const rows = await prisma.$queryRaw`
      INSERT INTO "AiUsage" ("id", "kind", "model", "createdAt")
      VALUES (${lockId(attemptId)}, ${KIND}, ${RUNNING}, ${at(now)}::timestamp)
      ON CONFLICT ("id") DO UPDATE SET "model" = ${RUNNING}, "createdAt" = ${at(now)}::timestamp
      WHERE ("AiUsage"."model" = ${RUNNING} AND "AiUsage"."createdAt" < ${at(now - RUN_MAX_MS)}::timestamp)
        OR ("AiUsage"."model" = ${WAITING} AND "AiUsage"."createdAt" < ${at(force ? now + 1000 : now - COOLDOWN_MS)}::timestamp)
      RETURNING "id"`;
    return rows.length > 0;
  } catch (err) {
    // P2010: استعلام مباشر فشل، و42P01 معناها الجدول لسه ماتعملش
    if (!isMissingTable(err) && err?.meta?.code !== '42P01') console.error('Grading lock failed:', err.message);
    return force; // من غير قفل: التسليم وزرار المدرس يكمّلوا، والمحاولات التلقائية تقف
  }
}

async function releaseGrading(attemptId, { finished }) {
  const where = { id: lockId(attemptId) };
  await (finished
    ? prisma.aiUsage.deleteMany({ where })
    : prisma.aiUsage.updateMany({ where, data: { model: WAITING, createdAt: new Date() } })
  ).catch(err => console.error('Grading unlock failed:', err.message));
}

module.exports = { claimGrading, releaseGrading };
