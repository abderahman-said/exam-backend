const prisma = require('../prisma');
const { getPlatformConfig, isMissingTable } = require('./platformConfig');

// أنواع طلبات الدفع. نميّزها بـ periodMonths حتى لا نحتاج تعديل قاعدة البيانات:
// - تجديد (periodMonths >= 1): يدفع عن كل طلابه، ويحدد السعة ويمد الاشتراك.
// - زيادة (periodMonths = 0): مقاعد إضافية للفترة الحالية فقط، بدون مد الاشتراك.
// - باقة ورق (periodMonths = -1): studentCount هنا عدد ورق، والحساب واشتراكه زي ما هم.
const PAYMENT_KIND = { RENEWAL: 'RENEWAL', TOPUP: 'TOPUP', PAPERS: 'PAPERS' };
const PAPERS_PERIOD = -1;
const paymentKind = ({ periodMonths }) => {
  if (periodMonths === PAPERS_PERIOD) return PAYMENT_KIND.PAPERS;
  return periodMonths === 0 ? PAYMENT_KIND.TOPUP : PAYMENT_KIND.RENEWAL;
};

/** باقة الورق المعروضة للبيع، أو null لو الأدمن لسه ماحددش سعرها */
const quotePaperPack = ({ paperPack }) => (paperPack?.price > 0
  ? { kind: PAYMENT_KIND.PAPERS, periodMonths: PAPERS_PERIOD, studentCount: paperPack.papers, amount: paperPack.price }
  : null);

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
  // رصيد الورق بيتحسب من الدفعات المعتمدة نفسها (utils/essayQuota.js)
  if (paymentKind(payment) === PAYMENT_KIND.PAPERS) {
    return tx.teacher.findUnique({ where: { id: payment.teacherId } });
  }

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

// الباقة المجانية: اللي مالوش تجربة ولا اشتراك، أو اللي تجربته أو اشتراكه خلص والمهلة عدّت
function isOnFreePlan(teacher) {
  if (teacher.subscriptionStatus === 'FREE' || teacher.subscriptionStatus === 'EXPIRED') return true;
  return Boolean(teacher.subscriptionExpiresAt) && daysUntil(teacher.subscriptionExpiresAt) <= -GRACE_DAYS;
}

// تجربة المميزات كاملة لمدة محدودة. السعة بتتحفظ مع المعلم، فتغيير الإعدادات مايأثرش على تجربة بدأت
function newTrial(config, now = new Date()) {
  if (config.trialDays === 0) return { subscriptionStatus: 'FREE' };
  return {
    subscriptionStatus: 'TRIAL',
    subscriptionExpiresAt: new Date(now.getTime() + config.trialDays * DAY_MS),
    studentLimit: config.trialStudents
  };
}

// المهلة بعد ميعاد الانتهاء محسوبة من التجربة
function isOnTrial(teacher) {
  return teacher.subscriptionStatus === 'TRIAL' && Boolean(teacher.subscriptionExpiresAt) && !isOnFreePlan(teacher);
}

// اللي سجّل قبل ما التجربة تتعمل: لا جرّب ولا اشترك قبل كده
const NEVER_TRIED = { subscriptionStatus: 'FREE', subscriptionExpiresAt: null };
function canStartTrial(teacher, hasPaid, config) {
  return config.trialDays > 0 && !hasPaid && teacher.subscriptionStatus === NEVER_TRIED.subscriptionStatus && !teacher.subscriptionExpiresAt;
}

/** يبدأ التجربة مرة واحدة بس للحساب، حتى لو الطلب اتبعت مرتين. بيرجّع false لو مش من حقه */
async function startTrial(teacherId, config) {
  if (config.trialDays === 0) return false;
  const { count } = await prisma.teacher.updateMany({
    where: { id: teacherId, ...NEVER_TRIED, payments: { none: { status: 'APPROVED', periodMonths: { gte: 0 } } } },
    data: newTrial(config)
  });
  return count === 1;
}

// بداية حساب حد المقالي: التجربة ليها رصيد واحد من أولها لآخرها، والباقي بيتجدد كل شهر
function essayPeriodStart(teacher, config) {
  return teacher && isOnTrial(teacher)
    ? new Date(new Date(teacher.subscriptionExpiresAt).getTime() - config.trialDays * DAY_MS)
    : startOfMonth();
}

// السعة الفعلية. studentLimit المحفوظ بيخص الباقة المدفوعة أو التجربة
function studentLimitOf(teacher, config) {
  return isOnFreePlan(teacher) ? config.freeStudents : teacher.studentLimit || DEFAULT_STUDENT_LIMIT;
}

// حد المقالي الشهري من باقة المعلم. السعة اللي مش مطابقة لباقة (شهر مجاني قديم أو سعة خاصة)
// بتاخد حد أصغر باقة تكفيها، ولو أكبر من كل الباقات بتاخد بنفس نسبة أكبر باقة
function essayLimitOf(teacher, config) {
  if (isOnFreePlan(teacher)) return config.freeEssays;
  if (isOnTrial(teacher)) return config.trialEssays;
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
      where: { teacherId, outcome: { notIn: ['FAILED', 'ERROR', 'PAPER'] }, createdAt: { gte: startOfMonth() } }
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
  const isFree = isOnFreePlan(teacher);
  return {
    activeStudents,
    studentLimit,
    isFree,
    trialEnded: isFree && teacher.subscriptionStatus === 'TRIAL',
    paperLimit: isFree ? config.freePapers : null, // null = من غير حد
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

/** ممكن يكونوا نفس الشخص: كلمات الاسمين زي بعض لحد آخر الأقصر. «احمد علي» و«احمد علي حسن» آه، و«احمد محمود» لأ */
function samePerson(a, b) {
  const words = (name) => normalizeName(name).replace(/(^| )(عبد|ابو|ام) /g, '$1$2').split(' ').filter(Boolean);
  const [x, y] = [words(a), words(b)];
  const shared = Math.min(x.length, y.length);
  return shared > 0 && x.slice(0, shared).every((word, i) => word === y[i]);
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
  PAPERS_PERIOD,
  quotePaperPack,
  SCAN_TOLERANCE,
  DEFAULT_STUDENT_LIMIT,
  paymentKind,
  quotePlan,
  hasPaidSubscription,
  applyPayment,
  countActiveStudents,
  isSubscriptionExpired,
  isOnFreePlan,
  isOnTrial,
  newTrial,
  canStartTrial,
  startTrial,
  essayPeriodStart,
  studentLimitOf,
  essayLimitOf,
  getStudentLimit,
  countPapersThisMonth,
  getSubscriptionState,
  startOfMonth,
  addMonths,
  pickByName,
  normalizeName,
  samePerson,
  firstNamesDiffer
};
