// حد لمحاولات الدخول الغلط. السيرفر على Vercel كذا نسخة، فالعدّ في قاعدة البيانات مش في الذاكرة.
// كل محاولة بتتسجل قبل فحص كلمة المرور، علشان طلبات كتير في نفس اللحظة ماتعدّيش الحد.
// السطور في AiUsage من غير توكنز، فمش محتاجة جدول جديد ومابتأثرش على التكلفة
const crypto = require('crypto');
const prisma = require('../prisma');
const { isMissingTable } = require('./platformConfig');

const KIND = 'LOGIN';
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
    if (crypto.randomInt(20) === 0) await prisma.aiUsage.deleteMany({ where: { kind: KIND, createdAt: { lt: new Date(Date.now() - DAY_MS) } } });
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

module.exports = { guardLogin, sendTooMany };
