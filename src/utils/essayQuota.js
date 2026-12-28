// حد تصحيح المقالي (شهري، أو للتجربة كلها): كل إجابة بتتحجز من الرصيد قبل ما تتصحّح، علشان
// طلبة كتير لو سلّموا في نفس اللحظة مايعدّوش الحد. اللي ماتصحّحش بيرجع للرصيد
const { Prisma } = require('@prisma/client');
const prisma = require('../prisma');
const { getPlatformConfig, isMissingTable } = require('./platformConfig');
const { essayLimitOf, essayPeriodStart, isOnFreePlan, isOnTrial } = require('./subscription');
const { AI_KIND } = require('./aiUsage');

// حجز ماكملش (السيرفر وقف في النص) بيرجع للرصيد لوحده بعد المدة دي
const STALE_MS = 10 * 60 * 1000;

const countedWhere = (teacherId, since) => ({
  teacherId,
  kind: AI_KIND.ESSAY,
  createdAt: { gte: since },
  OR: [{ model: { not: null } }, { createdAt: { gte: new Date(Date.now() - STALE_MS) } }]
});

/**
 * { limit, used, left, since, isFree, isTrial } للشهر الحالي، أو للتجربة لو لسه شغالة.
 * known: { teacher, config } لو متحمّلين قبل كده
 */
async function getEssayQuota(teacherId, known) {
  const [teacher, config] = known ? [known.teacher, known.config] : await Promise.all([
    prisma.teacher.findUnique({
      where: { id: teacherId },
      select: { subscriptionStatus: true, subscriptionExpiresAt: true, studentLimit: true }
    }),
    getPlatformConfig()
  ]);
  const since = essayPeriodStart(teacher, config);
  const used = await prisma.aiUsage.count({ where: countedWhere(teacherId, since) }).catch(err => {
    if (!isMissingTable(err)) throw err;
    return 0;
  });
  const limit = teacher ? essayLimitOf(teacher, config) : 0;
  return {
    limit, used, left: Math.max(0, limit - used), since,
    isFree: teacher ? isOnFreePlan(teacher) : true,
    isTrial: Boolean(teacher && isOnTrial(teacher))
  };
}

/** يحجز لحد count إجابة، ويرجع رقم حجز لكل إجابة ليها مكان. اللي مالهاش رقم زيادة عن الحد */
async function reserveEssays(teacherId, count, studentId = null) {
  if (count < 1) return [];
  const { limit, left, since } = await getEssayQuota(teacherId);
  if (left === 0) return [];
  // القفل والعدّ خطوتين منفصلتين: العدّ لازم يشوف حجوزات اللي كان ماسك القفل قبلنا
  const [, rows] = await prisma.$transaction([
    prisma.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`essays:${teacherId}`}, 0))`,
    prisma.$queryRaw(Prisma.sql`
      INSERT INTO "AiUsage" ("id", "kind", "teacherId", "studentId", "createdAt")
      SELECT gen_random_uuid()::text, ${AI_KIND.ESSAY}, ${teacherId}, ${studentId}, now() AT TIME ZONE 'utc'
      FROM generate_series(1, LEAST(${count}::int, ${limit}::int - (
        SELECT COUNT(*)::int FROM "AiUsage"
        WHERE "teacherId" = ${teacherId} AND "kind" = ${AI_KIND.ESSAY}
          AND "createdAt" >= ${since.toISOString()}::timestamp
          AND ("model" IS NOT NULL OR "createdAt" >= ${new Date(Date.now() - STALE_MS).toISOString()}::timestamp)
      )))
      RETURNING "id"`)
  ]);
  return rows.map(r => r.id);
}

module.exports = { getEssayQuota, reserveEssays };
