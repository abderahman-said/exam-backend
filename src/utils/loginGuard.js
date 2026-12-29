// حد لمحاولات الدخول الغلط. السيرفر على Vercel كذا نسخة، فالعدّ في قاعدة البيانات مش في الذاكرة.
// كل محاولة بتتسجل قبل فحص كلمة المرور، علشان طلبات كتير في نفس اللحظة ماتعدّيش الحد.
// السطور في AiUsage من غير توكنز، فمش محتاجة جدول جديد ومابتأثرش على التكلفة
const crypto = require('crypto');
const prisma = require('../prisma');
const { isMissingTable } = require('./platformConfig');

const KIND = 'LOGIN';
const SIGNUP = 'SIGNUP';
const WINDOW_MS = 15 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
// السنتر كله ممكن يكون على نفس النت، فحد الشبكة أكبر بكتير من حد الحساب
const LIMITS = { pair: 8, account: 30, ip: 100 };

const hash = (value) => crypto.createHash('sha256').update(value).digest('hex').slice(0, 24);
// Vercel هو اللي بيكتب العنوان ده، فمايتزوّرش من المتصفح
const ipOf = (req) => String(req.headers['x-real-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0] || req.socket?.remoteAddress || '').trim();

/** بيرجّع { blocked, succeed }. succeed بتتنادى بعد دخول صح، فالمحاولة ماتتحسبش */
async function guardLogin(req, role, account) {
  const ip = ipOf(req);
  const id = `${role}:${String(account).trim().toLowerCase()}`;
  const keys = { pair: `pair:${hash(`${id}|${ip}`)}`, account: `acc:${hash(id)}`, ip: `ip:${hash(ip)}` };
  const free = { blocked: false, succeed: async () => {} };
  try {
    const rows = Object.values(keys).map(model => ({ id: crypto.randomUUID(), kind: KIND, model }));
    await prisma.aiUsage.createMany({ data: rows });
    const counts = await prisma.aiUsage.groupBy({
      by: ['model'],
      where: { kind: KIND, model: { in: Object.values(keys) }, createdAt: { gte: new Date(Date.now() - WINDOW_MS) } },
      _count: { _all: true }
    });
    const blocked = Object.entries(keys).some(([name, key]) => (counts.find(c => c.model === key)?._count._all || 0) > LIMITS[name]);
    const mine = { id: { in: rows.map(r => r.id) } };
    // المحاولة الممنوعة مابتتحسبش، وإلا الحساب يفضل مقفول طول ما حد بيجرّب
    if (blocked) await prisma.aiUsage.deleteMany({ where: mine });
    if (crypto.randomInt(20) === 0) await prisma.aiUsage.deleteMany({ where: { kind: { in: [KIND, SIGNUP] }, createdAt: { lt: new Date(Date.now() - DAY_MS) } } });
    return {
      blocked,
      succeed: () => prisma.aiUsage.deleteMany({ where: { kind: KIND, OR: [mine, { model: keys.pair }] } }).catch(() => {})
    };
  } catch (err) {
    if (!isMissingTable(err)) console.error('Login guard failed:', err.message);
    return free;
  }
}

const sendTooMany = (res) => res.status(429).json({ error: 'محاولات دخول كتير غلط. استنى ربع ساعة وجرّب تاني، أو اطلب كلمة مرور جديدة.', tooManyAttempts: true });

/**
 * حد للتسجيل من غير حساب. limits: [{ key, max, ms }]، ومن غير key بيتحسب على الشبكة لوحدها.
 * بيرجّع true لو الطلب ده عدّى الحد. الممنوع مابيتحسبش، فالحد بيفتح لوحده
 */
async function tooManySignups(req, name, limits) {
  try {
    // سطر واحد لكل مفتاح، حتى لو عليه حد في الساعة وحد في اليوم
    const models = limits.map(({ key }) => `${name}:${hash(key || `ip:${ipOf(req)}`)}`);
    const rows = [...new Set(models)].map(model => ({ id: crypto.randomUUID(), kind: SIGNUP, model }));
    await prisma.aiUsage.createMany({ data: rows });
    // دوره بين اللي جُم قبله، مش العدد كله: طلبات كتير في نفس اللحظة مايتمنعوش كلهم
    const earlier = await Promise.all(limits.map(({ ms, max }, i) => prisma.aiUsage.findMany({
      where: { kind: SIGNUP, model: models[i], createdAt: { gte: new Date(Date.now() - ms) } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: max,
      select: { id: true }
    })));
    const blocked = earlier.some((list, i) => !list.some(row => rows.some(mine => mine.id === row.id)));
    if (blocked) await prisma.aiUsage.deleteMany({ where: { id: { in: rows.map(r => r.id) } } });
    return blocked;
  } catch (err) {
    if (!isMissingTable(err)) console.error('Signup guard failed:', err.message);
    return false;
  }
}

module.exports = { guardLogin, sendTooMany, tooManySignups, ipOf };
