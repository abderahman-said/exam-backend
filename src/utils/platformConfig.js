const prisma = require('../prisma');

// إعدادات البيع والـ AI. القيم دي بتشتغل لحد ما الأدمن يحفظ إعداداته
const DEFAULT_CONFIG = {
  // WHATSAPP: المعلم يكمّل الاشتراك على واتساب والأدمن يفعّل الباقة | TRANSFER: إشعار تحويل من داخل الموقع
  paymentChannel: 'WHATSAPP',
  whatsappNumber: '',
  // رقم الدعم اللي بيظهر لأي زائر على الموقع. الأدمن يقدر يغيّره من الإعدادات، ولو سابه فاضي بيرجع لده
  supportWhatsapp: '201552323225',
  // سعر شهري ثابت، والباقة تتعرّف بسعة الطلاب. essays: إجابات مقالي بيصحّحها الذكاء الاصطناعي في الشهر
  plans: [
    { students: 50, price: 250, essays: 50 },
    { students: 100, price: 450, essays: 100 },
    { students: 200, price: 800, essays: 200 },
    { students: 400, price: 1400, essays: 400 }
  ],
  // باقة ورق زيادة لتصحيح خط الإيد، فوق رصيد الشهر. السعر صفر = مش معروضة للبيع
  paperPack: { papers: 100, price: 150 },
  // تجربة كل مميزات المدفوعة، بتبدأ مع التسجيل. بعدها الحساب بيرجع للمجانية الدايمة (0 يوم = مقفولة)
  trialDays: 14,
  trialStudents: 30,
  trialEssays: 30, // إجابات مقالي في التجربة كلها، مش في الشهر
  // الباقة المجانية الدايمة
  freeStudents: 1,
  freePapers: 3, // ورقة مقروءة بالكاميرا في الشهر
  freeEssays: 3, // إجابات مقالي في الشهر للتجربة، والزيادة المدرس يصحّحها بنفسه
  // شرح وشات مستر كَنترول: عدد المرات لكل طالب في الشهر في الباقات المدفوعة (0 = مقفول)
  aiMonthlyLimit: 60,
  // كل ورقة ممسوحة يراجعها المعلم قبل التسجيل، علشان نقيس دقة القراءة
  pilotMode: false,
  // لحساب التكلفة التقديرية: سعر Gemini 3.8 Flash من يناير 2027 لكل مليون توكن، وسعر الدولار
  aiInputUsdPerM: 1.5,
  aiOutputUsdPerM: 7.5,
  usdToEgp: 50
};

// الجداول الجديدة لسه ماتعملتش في قاعدة البيانات (prisma db push)
const isMissingTable = (err) => err?.code === 'P2021';

// الباقات المحفوظة قبل حد المقالي: إجابة لكل طالب
const withEssays = (plan) => ({ ...plan, essays: plan.essays ?? plan.students });

// الأسعار الافتراضية القديمة اتحفظت مع باقي الإعدادات من غير ما الأدمن يكتبها، وبتطلّع التكلفة أقل من الحقيقة
function withoutOldPrices(data) {
  if (data.aiInputUsdPerM !== 0.5 || data.aiOutputUsdPerM !== 3) return data;
  const { aiInputUsdPerM: _in, aiOutputUsdPerM: _out, ...rest } = data;
  return rest;
}

// حد الشات القديم (5) اتحفظ مع باقي الإعدادات قبل ما الحد يبقى 60.
// أي حفظ بعد التاريخ ده بيمشي زي ما الأدمن كتبه، حتى لو 5
const AI_LIMIT_RAISED_AT = new Date('2026-12-30T10:05:00Z');
function withoutOldAiLimit(data, savedAt) {
  if (data.aiMonthlyLimit !== 5 || savedAt >= AI_LIMIT_RAISED_AT) return data;
  const { aiMonthlyLimit: _old, ...rest } = data;
  return rest;
}

async function getPlatformConfig() {
  try {
    const row = await prisma.platformConfig.findUnique({ where: { id: 'default' } });
    const config = { ...DEFAULT_CONFIG, ...withoutOldAiLimit(withoutOldPrices(row?.data || {}), row?.updatedAt) };
    return { ...config, supportWhatsapp: config.supportWhatsapp || DEFAULT_CONFIG.supportWhatsapp, plans: config.plans.map(withEssays) };
  } catch (err) {
    if (!isMissingTable(err)) throw err;
    console.warn('PlatformConfig table is missing, run: npx prisma db push');
    return { ...DEFAULT_CONFIG };
  }
}

function configError(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

const parseEssays = (value) => parseNumber('حد المقالي', 0, 100000, true)(value);

function parsePlans(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 8) {
    throw configError('لازم تحدد من باقة واحدة لحد 8 باقات');
  }
  const plans = value
    .map(p => ({ students: Number(p?.students), price: Number(p?.price), essays: p?.essays }))
    .map(withEssays)
    .map(p => ({ ...p, essays: parseEssays(p.essays) }))
    .sort((a, b) => a.students - b.students);
  plans.forEach((p, i) => {
    if (!Number.isInteger(p.students) || p.students < 1 || !Number.isFinite(p.price) || p.price <= 0) {
      throw configError('كل باقة لازم يكون ليها عدد طلاب وسعر أكبر من صفر');
    }
    if (i > 0 && p.students === plans[i - 1].students) {
      throw configError(`فيه باقتين بنفس عدد الطلاب (${p.students})`);
    }
    if (i > 0 && p.price <= plans[i - 1].price) {
      throw configError(`باقة ${p.students} طالب لازم تكون أغلى من باقة ${plans[i - 1].students} طالب`);
    }
  });
  return plans;
}

const parseWhatsapp = (label) => (value) => {
  let digits = String(value || '').replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[^0-9]/g, '').replace(/^00/, '');
  if (!digits) return '';
  if (digits.startsWith('0')) digits = '2' + digits;
  if (!/^201[0125]\d{8}$/.test(digits)) throw configError(`${label} غير صحيح. اكتبه بالشكل 01XXXXXXXXX`);
  return digits;
};

const parseNumber = (label, min, max, integer = false) => (value) => {
  const n = Number(value);
  if (value === '' || value === null || !Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
    throw configError(`${label} لازم يكون رقم من ${min} لـ ${max}`);
  }
  return n;
};

const PARSERS = {
  paymentChannel: (v) => {
    if (!['WHATSAPP', 'TRANSFER'].includes(v)) throw configError('طريقة الاشتراك غير صالحة');
    return v;
  },
  whatsappNumber: parseWhatsapp('رقم واتساب الاشتراكات'),
  supportWhatsapp: parseWhatsapp('رقم واتساب الدعم'),
  plans: parsePlans,
  paperPack: (v) => ({
    papers: parseNumber('ورق الباقة الزيادة', 1, 10000, true)(v?.papers),
    price: parseNumber('سعر باقة الورق', 0, 100000)(v?.price)
  }),
  trialDays: parseNumber('أيام التجربة', 0, 90, true),
  trialStudents: parseNumber('طلاب التجربة', 1, 1000, true),
  trialEssays: parseNumber('مقالي التجربة', 0, 10000, true),
  freeStudents: parseNumber('طلاب الباقة المجانية', 1, 1000, true),
  freePapers: parseNumber('ورق الباقة المجانية', 1, 10000, true),
  freeEssays: parseNumber('مقالي الباقة المجانية', 0, 10000, true),
  aiMonthlyLimit: parseNumber('حد الـ AI الشهري', 0, 1000, true),
  pilotMode: (v) => v === true,
  aiInputUsdPerM: parseNumber('سعر الإدخال', 0, 1000),
  aiOutputUsdPerM: parseNumber('سعر الإخراج', 0, 1000),
  usdToEgp: parseNumber('سعر الدولار', 1, 1000)
};

// يرجع الإعدادات المعروفة فقط بعد التحقق منها، ويرمي خطأ 400 برسالة للأدمن
function parseConfigPatch(body = {}) {
  return Object.fromEntries(
    Object.entries(PARSERS)
      .filter(([key]) => body[key] !== undefined)
      .map(([key, parse]) => [key, parse(body[key])])
  );
}

async function savePlatformConfig(patch) {
  const data = { ...(await getPlatformConfig()), ...patch };
  await prisma.platformConfig.upsert({ where: { id: 'default' }, update: { data }, create: { id: 'default', data } });
  return data;
}

module.exports = { DEFAULT_CONFIG, getPlatformConfig, parseConfigPatch, savePlatformConfig, isMissingTable };
