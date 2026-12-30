// حد تصحيح المقالي (شهري، أو للتجربة كلها): كل إجابة بتتحجز من الرصيد قبل ما تتصحّح، علشان
// طلبة كتير لو سلّموا في نفس اللحظة مايعدّوش الحد. اللي ماتصحّحش بيرجع للرصيد
const crypto = require('crypto');
const prisma = require('../prisma');
const { getPlatformConfig, isMissingTable } = require('./platformConfig');
const { essayLimitOf, essayPeriodStart, isOnFreePlan, isOnTrial, PAPERS_PERIOD } = require('./subscription');
const { AI_KIND } = require('./aiUsage');

// حجز ماكملش (السيرفر وقف في النص) بيرجع للرصيد لوحده بعد المدة دي
const STALE_MS = 10 * 60 * 1000;

const countedWhere = (teacherId, since, kind = AI_KIND.ESSAY) => ({
  teacherId,
  kind,
  ...(since && { createdAt: { gte: since } }),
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

/** ورق باقي من الباقات اللي اشتراها. مابينتهيش بآخر الشهر */
async function getPackLeft(teacherId, db = prisma) {
  const bought = await db.subscriptionPayment.aggregate({
    where: { teacherId, status: 'APPROVED', periodMonths: PAPERS_PERIOD }, _sum: { studentCount: true }
  });
  if (!bought._sum.studentCount) return 0;
  const used = await db.aiUsage.count({ where: countedWhere(teacherId, null, AI_KIND.PACK) });
  return Math.max(0, bought._sum.studentCount - used);
}

/** رصيد تصحيح الورق: باقي رصيد الشهر، وفوقه الورق اللي اشتراه */
async function getPaperBalance(teacherId, known) {
  const [monthly, packLeft] = await Promise.all([getEssayQuota(teacherId, known), getPackLeft(teacherId)]);
  return { monthly, packLeft, left: monthly.left + packLeft };
}

/**
 * يحجز لحد count إجابة، ويرجع رقم حجز لكل إجابة ليها مكان. اللي مالهاش رقم زيادة عن الحد.
 * usePack: ورق كامل، فلما رصيد الشهر يخلص بيكمّل من باقات الورق. المقالي أونلاين مابيسحبش منها
 */
async function reserveEssays(teacherId, count, { studentId = null, usePack = false } = {}) {
  if (count < 1) return [];
  const { limit, left, since } = await getEssayQuota(teacherId);
  if (left === 0 && !(usePack && await getPackLeft(teacherId) > 0)) return [];
  // القفل والعدّ خطوتين منفصلتين: العدّ لازم يشوف حجوزات اللي كان ماسك القفل قبلنا
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`essays:${teacherId}`}, 0))`;
    const used = await tx.aiUsage.count({ where: countedWhere(teacherId, since) });
    const monthly = Math.min(count, Math.max(0, limit - used));
    const extra = usePack && monthly < count ? Math.min(count - monthly, await getPackLeft(teacherId, tx)) : 0;
    const rows = Array.from({ length: monthly + extra }, (_, i) => ({
      id: crypto.randomUUID(), kind: i < monthly ? AI_KIND.ESSAY : AI_KIND.PACK, teacherId, studentId
    }));
    if (rows.length > 0) await tx.aiUsage.createMany({ data: rows });
    return rows.map(r => r.id);
  });
}

module.exports = { getEssayQuota, getPaperBalance, reserveEssays };
