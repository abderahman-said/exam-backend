const crypto = require('crypto');
const prisma = require('../prisma');
const { isMissingTable } = require('./platformConfig');

// الإيصالات بتتخزن في قاعدة البيانات: سيرفر Vercel مابيحفظش ملفات، ودي صور خاصة مالهاش رابط عام
const MAX_RECEIPT_BYTES = 1024 * 1024;

// صاحب الإيصال: دفعة اشتراك معلم، أو دفعة مصاريف طالب
const RECEIPT_OF = {
  SUBSCRIPTION: { field: 'subscriptionPaymentId', relation: 'subscriptionPayment', model: 'subscriptionPayment' },
  STUDENT: { field: 'studentPaymentId', relation: 'studentPayment', model: 'studentPayment' }
};

const PAYMENT_METHODS = ['INSTAPAY', 'VODAFONE_CASH'];

function badRequest(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// الموقع بيصغّر الصورة ويحوّلها JPEG قبل ما يبعتها
function parseReceipt(value) {
  const prefix = 'data:image/jpeg;base64,';
  if (typeof value !== 'string' || !value) throw badRequest('ارفع صورة الإيصال الأول');
  const image = value.startsWith(prefix) ? Buffer.from(value.slice(prefix.length), 'base64') : null;
  if (!image || image.length < 100 || image[0] !== 0xff || image[1] !== 0xd8 || image[2] !== 0xff) {
    throw badRequest('الملف ده مش صورة. ارفع صورة أو سكرين شوت للإيصال.');
  }
  if (image.length > MAX_RECEIPT_BYTES) throw badRequest('صورة الإيصال كبيرة. ارفع سكرين شوت بدلها.');
  return { image, hash: crypto.createHash('sha256').update(image).digest('hex') };
}

const parseMethod = (value) => {
  if (!PAYMENT_METHODS.includes(value)) throw badRequest('اختار طريقة التحويل');
  return value;
};

const cleanText = (value, max) => String(value ?? '').trim().slice(0, max) || null;

// رقم الموبايل طبيعي يتكرر كل شهر، أما رقم العملية فلأ
const isPhone = (ref) => /^(\+?2)?01[0125]\d{8}$/.test(ref.replace(/[\s-]/g, ''));

// { hasReceipt, reused } لكل دفعة. reused: نفس الصورة أو رقم العملية اتبعتوا في دفعة تانية مااترفضتش
async function describeReceipts(kind, payments) {
  const { field, relation, model } = RECEIPT_OF[kind];
  const ids = payments.map(p => p.id);
  if (ids.length === 0) return new Map();

  let receipts = [];
  try {
    receipts = await prisma.paymentReceipt.findMany({ where: { [field]: { in: ids } }, select: { [field]: true, hash: true } });
  } catch (err) {
    if (!isMissingTable(err)) throw err;
  }
  const hashOf = new Map(receipts.map(r => [r[field], r.hash]));

  const pending = payments.filter(p => p.status === 'PENDING');
  const hashes = pending.map(p => hashOf.get(p.id)).filter(Boolean);
  const refs = pending.map(p => p.transactionRef).filter(ref => ref && !isPhone(ref));
  const [sameImage, sameRef] = await Promise.all([
    hashes.length ? prisma.paymentReceipt.findMany({
      where: { hash: { in: hashes }, [relation]: { status: { not: 'REJECTED' } } },
      select: { [field]: true, hash: true }
    }) : [],
    refs.length ? prisma[model].findMany({
      where: { transactionRef: { in: refs }, status: { not: 'REJECTED' } },
      select: { id: true, transactionRef: true }
    }) : []
  ]);

  return new Map(payments.map(p => [p.id, {
    hasReceipt: hashOf.has(p.id),
    reused: p.status === 'PENDING' && (
      sameImage.some(r => r.hash === hashOf.get(p.id) && r[field] !== p.id)
      || sameRef.some(r => r.transactionRef === p.transactionRef && r.id !== p.id)
    )
  }]));
}

// الصورة بترجع جوه JSON، علشان محدش يفتحها من غير تسجيل دخول. where بيحدد مين صاحب الدفعة
async function sendReceipt(res, kind, id, where = {}) {
  const { field, relation } = RECEIPT_OF[kind];
  const receipt = await prisma.paymentReceipt.findFirst({ where: { [field]: id, [relation]: where } });
  if (!receipt) return res.status(404).json({ error: 'مفيش صورة إيصال للدفعة دي' });
  res.set('Cache-Control', 'private, no-store');
  return res.json({ image: `data:image/jpeg;base64,${Buffer.from(receipt.image).toString('base64')}` });
}

// رد موحّد لأخطاء الدفع
function sendPaymentError(res, err, label) {
  if (err.status) return res.status(err.status).json({ error: err.message });
  if (isMissingTable(err)) {
    return res.status(503).json({ error: 'الدفع بالإيصال لسه مش متاح. جداول الدفع ناقصة في قاعدة البيانات.', notReady: true });
  }
  console.error(`${label} error:`, err);
  return res.status(500).json({ error: 'حصلت مشكلة في السيرفر. جرّب تاني بعد شوية.' });
}

module.exports = { badRequest, parseReceipt, parseMethod, cleanText, describeReceipts, sendReceipt, sendPaymentError };
