const prisma = require('../prisma');
const { getPlatformConfig, isMissingTable } = require('./platformConfig');

// أنواع طلبات الدفع. نميّزها بـ periodMonths حتى لا نحتاج تعديل قاعدة البيانات:
// - تجديد (periodMonths >= 1): يدفع عن كل طلابه، ويحدد السعة ويمد الاشتراك.
// - زيادة (periodMonths = 0): مقاعد إضافية للفترة الحالية فقط، بدون مد الاشتراك.
const PAYMENT_KIND = { RENEWAL: 'RENEWAL', TOPUP: 'TOPUP' };
const paymentKind = (payment) =>
  payment.periodMonths === 0 ? PAYMENT_KIND.TOPUP : PAYMENT_KIND.RENEWAL;

// هامش الأوراق الممسوحة فوق السعة، لأن قراءة اسم نفس الطالب ممكن تختلف بين مسحتين
const SCAN_TOLERANCE = 1.2;

const DEFAULT_STUDENT_LIMIT = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

// مهلة بعد ميعاد الانتهاء، لأن الدفع والتفعيل على واتساب بياخدوا وقت
const GRACE_DAYS = 3;

// آخر أسبوع في الاشتراك: الباقة الأكبر بتتحسب تجديد، مش فرق سعر على أيام قليلة
const LAST_WEEK_DAYS = 7;

const daysUntil = (date, now = new Date()) => (new Date(date) - now) / DAY_MS;

// المطلوب من المعلم عشان ياخد باقة معينة، ولحد إمتى هتفضل شغالة:
// - ترقية: باقته المدفوعة سارية والجديدة أكبر، يدفع فرق السعر عن المدة الباقية بس (بربع الشهر) والميعاد زي ما هو.
// - اشتراك أو تجديد: سعر الباقة كامل، وشهر جديد يبدأ بعد الأيام الباقية.
function quotePlan(teacher, plan, plans, hasPaid) {
  const daysLeft = teacher.subscriptionExpiresAt ? daysUntil(teacher.subscriptionExpiresAt) : 0;
  const current = hasPaid && !isSubscriptionExpired(teacher) && daysLeft > LAST_WEEK_DAYS
    ? plans.find(p => p.students === teacher.studentLimit)
    : null;
  if (current && plan.students > current.students && plan.price > current.price) {
    const quarters = Math.max(1, Math.round(daysLeft / 7.5));
    return {
      kind: PAYMENT_KIND.TOPUP,
      periodMonths: 0,
      studentCount: plan.students - current.students,
      amount: Math.round((plan.price - current.price) * quarters / 4),
      until: teacher.subscriptionExpiresAt
    };
  }
  return {
    kind: PAYMENT_KIND.RENEWAL,
    periodMonths: 1,
    studentCount: plan.students,
    amount: plan.price,
    until: renewedExpiry(teacher, 1)
  };
}

// ميعاد الانتهاء بعد التجديد. اللي يجدد بدري أو في المهلة بيكمّل من ميعاده القديم
function renewedExpiry(teacher, months) {
  const now = new Date();
  const expiry = teacher.subscriptionExpiresAt ? new Date(teacher.subscriptionExpiresAt) : null;
  const continues = expiry && daysUntil(expiry, now) > -GRACE_DAYS;
  return addMonths(continues ? expiry : now, months);
}

// هل دفع قبل كده؟ (الفترة التجريبية مش باقة مدفوعة)
async function hasPaidSubscription(teacherId, db = prisma) {
  const paid = await db.subscriptionPayment.findFirst({
    where: { teacherId, status: 'APPROVED', periodMonths: { gte: 1 } },
    select: { id: true }
  });
  return Boolean(paid);
}

// تطبيق دفعة معتمدة على حساب المعلم. تُستدعى داخل transaction
async function applyPayment(tx, payment) {
  if (paymentKind(payment) === PAYMENT_KIND.TOPUP) {
    // زيادة السعة فقط، بدون مد الاشتراك
    return tx.teacher.update({
      where: { id: payment.teacherId },
      data: { studentLimit: { increment: payment.studentCount } }
    });
  }

  // التجديد يحدد السعة بالعدد المدفوع (لا يُضاف على القديم) ويمد الاشتراك
  const current = await tx.teacher.findUnique({ where: { id: payment.teacherId } });
  return tx.teacher.update({
    where: { id: payment.teacherId },
    data: {
      studentLimit: payment.studentCount,
      subscriptionStatus: 'ACTIVE',
      subscriptionExpiresAt: renewedExpiry(current, payment.periodMonths)
    }
  });
}

// الطلاب المعتمدون فقط هم من يُحسبون على السعة (طلبات الانضمام المعلقة لا تُحسب)
function countActiveStudents(teacherId, db = prisma) {
  return db.student.count({ where: { status: 'APPROVED', group: { teacherId } } });
}

function isSubscriptionExpired(teacher, now = new Date()) {
  return teacher.subscriptionStatus === 'EXPIRED' ||
    Boolean(teacher.subscriptionExpiresAt && new Date(teacher.subscriptionExpiresAt) < now);
}

// الباقة المجانية: اللي لسه مسجّل، أو اللي شهره المجاني أو اشتراكه خلص والمهلة عدّت
function isOnFreePlan(teacher) {
  if (teacher.subscriptionStatus === 'FREE' || teacher.subscriptionStatus === 'EXPIRED') return true;
  return Boolean(teacher.subscriptionExpiresAt) && daysUntil(teacher.subscriptionExpiresAt) <= -GRACE_DAYS;
}

// السعة الفعلية. studentLimit المحفوظ بيخص الباقة المدفوعة أو الشهر المجاني القديم
function studentLimitOf(teacher, config) {
  return isOnFreePlan(teacher) ? config.freeStudents : teacher.studentLimit || DEFAULT_STUDENT_LIMIT;
}

// حد المقالي الشهري من باقة المعلم. السعة اللي مش مطابقة لباقة (شهر مجاني قديم أو سعة خاصة)
// بتاخد حد أصغر باقة تكفيها، ولو أكبر من كل الباقات بتاخد بنفس نسبة أكبر باقة
function essayLimitOf(teacher, config) {
  if (isOnFreePlan(teacher)) return config.freeEssays;
  const students = studentLimitOf(teacher, config);
  const plan = config.plans.find(p => p.students >= students);
  if (plan) return plan.essays;
  const biggest = config.plans[config.plans.length - 1];
  return Math.round((biggest.essays / biggest.students) * students);
}

async function getStudentLimit(teacher) {
  return studentLimitOf(teacher, await getPlatformConfig());
}

// ورق المعلم اللي اتقرا الشهر ده. الصور اللي مااتقرتش وأعطال الخدمة مش محسوبة عليه
async function countPapersThisMonth(teacherId) {
  try {
    return await prisma.scanReading.count({
      where: { teacherId, outcome: { notIn: ['FAILED', 'ERROR'] }, createdAt: { gte: startOfMonth() } }
    });
  } catch (err) {
    if (!isMissingTable(err)) throw err;
    return 0;
  }
}

// حالة اشتراك المعلم، أو null لو الحساب غير موجود
async function getSubscriptionState(teacherId) {
  const teacher = await prisma.teacher.findUnique({
    where: { id: teacherId },
    select: { subscriptionStatus: true, subscriptionExpiresAt: true, studentLimit: true }
  });
  if (!teacher) return null;

  const [activeStudents, config] = await Promise.all([countActiveStudents(teacherId), getPlatformConfig()]);
  const studentLimit = studentLimitOf(teacher, config);
  return {
    activeStudents,
    studentLimit,
    isFree: isOnFreePlan(teacher),
    paperLimit: isOnFreePlan(teacher) ? config.freePapers : null, // null = من غير حد
    overLimit: activeStudents > studentLimit
  };
}

function startOfMonth() {
  const date = new Date();
  date.setDate(1);
  date.setHours(0, 0, 0, 0);
  return date;
}

// إضافة شهور مع تثبيت آخر يوم في الشهر (31 يناير + شهر = 28/29 فبراير وليس 3 مارس)
function addMonths(date, months) {
  const result = new Date(date);
  const day = result.getDate();
  result.setMonth(result.getMonth() + months);
  if (result.getDate() !== day) result.setDate(0);
  return result;
}

function normalizeName(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// اسمان مقروءان من صفحتين لنفس الطالب: نقارن الاسم الأول فقط لأن قراءة خط اليد بتختلف
function firstNamesDiffer(a, b) {
  const x = normalizeName(a).split(' ')[0];
  const y = normalizeName(b).split(' ')[0];
  return Boolean(x && y && x !== y);
}

// نفس الاسم مع اختلاف الإملاء، أو أحدهما أقصر (ثنائي مقابل ثلاثي)
function namesMatch(a, b) {
  const x = normalizeName(a);
  const y = normalizeName(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [shorter, longer] = x.length < y.length ? [x, y] : [y, x];
  return shorter.includes(' ') && longer.startsWith(shorter + ' ');
}

// اختيار طالب واحد بالاسم: التطابق التام أولاً، ثم التقريبي لو لا يحتمل غير طالب واحد
function pickByName(students, name) {
  const exact = students.filter(s => normalizeName(s.name) === normalizeName(name));
  if (exact.length > 0) return exact[0];
  const similar = students.filter(s => namesMatch(s.name, name));
  return similar.length === 1 ? similar[0] : null;
}

module.exports = {
  DAY_MS,
  GRACE_DAYS,
  daysUntil,
  PAYMENT_KIND,
  SCAN_TOLERANCE,
  DEFAULT_STUDENT_LIMIT,
  paymentKind,
  quotePlan,
  hasPaidSubscription,
  applyPayment,
  countActiveStudents,
  isSubscriptionExpired,
  isOnFreePlan,
  studentLimitOf,
  essayLimitOf,
  getStudentLimit,
  countPapersThisMonth,
  getSubscriptionState,
  startOfMonth,
  addMonths,
  pickByName,
  firstNamesDiffer
};
