const jwt = require('jsonwebtoken');

const crypto = require('crypto');
const prisma = require('../prisma');
const { JWT_SECRET } = require('../utils/jwtSecret');

// بصمة كلمة المرور جوه توكن الأدمن: تغييرها بيقفل كل الجلسات القديمة
const passwordStamp = (passwordHash) => crypto.createHash('sha256').update(String(passwordHash)).digest('hex').slice(0, 16);

// توكن من قبل البصمة مابيترفضش: كان هيخرّج كل الناس مرة واحدة، وهو بينتهي لوحده في 30 يوم
const isStale = (claims, account) => Boolean(claims.stamp) && claims.stamp !== passwordStamp(account.passwordHash);

// mustChange: داخل بكلمة مرور افتراضية، فمايشوفش حاجة قبل ما يغيّرها
const requireAuth = (req, res, next) => authenticate(req, res, async () => {
  if (req.user.mustChange) {
    return res.status(403).json({ error: 'غيّر كلمة المرور الأول علشان تكمّل.', passwordChangeRequired: true });
  }
  // الأدمن بيتفحص في requireAdmin
  const model = { TEACHER: 'teacher', STUDENT: 'student' }[req.user.role];
  if (model) {
    try {
      const account = await prisma[model].findUnique({ where: { id: req.user.id }, select: { passwordHash: true } });
      if (!account) {
        return res.status(401).json({ error: model === 'student' ? 'حسابك اتشال من المجموعة. كلّم مدرسك.' : 'الحساب ده مابقاش موجود.' });
      }
      if (isStale(req.user, account)) return res.status(401).json({ error: 'كلمة المرور اتغيّرت. ادخل بالكلمة الجديدة.' });
    } catch (err) {
      return next(err);
    }
  }
  next();
});

function authenticate(req, res, next) {
  let token = null;

  // 1. فحص الهيدر Authorization: Bearer <token>
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.split(' ')[1];
  }

  // 2. فحص الـ Query Param (مهم جداً لتحميل ملفات Excel والـ PDF المباشرة عبر روابط <a>)
  if (!token && req.query && req.query.token) {
    token = req.query.token;
  }

  // 3. فحص الهيدر المخصص
  if (!token && req.headers['x-access-token']) {
    token = req.headers['x-access-token'];
  }

  if (!token) {
    return res.status(401).json({ error: 'غير مصرح، يرجى تسجيل الدخول أولاً' });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'جلسة الدخول منتهية أو غير صالحة' });
  }
}

function requireAdmin(req, res, next) {
  requireAuth(req, res, async () => {
    if (req.user.role !== 'SUPER_ADMIN') {
      return res.status(403).json({ error: 'غير مسموح. هذه الصفحة مخصصة لمدير المنصة فقط (Super Admin).' });
    }
    try {
      const admin = await prisma.admin.findUnique({ where: { id: req.user.id }, select: { passwordHash: true } });
      if (!admin || req.user.stamp !== passwordStamp(admin.passwordHash)) {
        return res.status(401).json({ error: 'جلسة الدخول منتهية، سجّل الدخول تاني' });
      }
    } catch (err) {
      return next(err);
    }
    next();
  });
}

function requireTeacher(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user.role !== 'TEACHER') {
      return res.status(403).json({ error: 'غير مسموح. هذه الصفحة مخصصة لحسابات المعلمين والسناتر فقط.' });
    }
    next();
  });
}

// فحص أن عدد طلاب المعلم داخل سعة باقته (اللي اشتراكه خلص بيرجع للباقة المجانية)
async function requireActiveTeacher(req, res, next) {
  requireTeacher(req, res, async () => {
    try {
      const { getSubscriptionState } = require('../utils/subscription');
      const state = await getSubscriptionState(req.user.id);

      if (!state) {
        return res.status(404).json({ error: 'حساب المعلم غير موجود' });
      }

      if (state.overLimit) {
        return res.status(403).json({
          error: state.trialEnded
            ? `تجربتك المجانية خلصت، وعدد طلابك (${state.activeStudents}) أكبر من الباقة المجانية (${state.studentLimit}). اختار باقة من صفحة «الاشتراك» علشان تكمّل. نتايجك محفوظة.`
            : `عدد طلابك (${state.activeStudents}) أكبر من سعة باقتك${state.isFree ? ' المجانية' : ''} (${state.studentLimit}). رقّي الباقة من صفحة «الاشتراك» للاستمرار.`,
          studentLimitExceeded: true
        });
      }

      req.subscription = state;
      next();
    } catch (err) {
      console.error('requireActiveTeacher error:', err);
      return res.status(500).json({ error: 'تعذر التحقق من حالة اشتراك المعلم، يرجى المحاولة لاحقاً' });
    }
  });
}

// أدوات الـ AI اللي مالهاش حد استخدام متاحة في الباقات المدفوعة بس
function requirePaidPlan(req, res, next) {
  requireActiveTeacher(req, res, () => {
    if (req.subscription.isFree) {
      return res.status(403).json({
        error: 'الأداة دي متاحة في الباقات المدفوعة. اختار باقتك من صفحة «الاشتراك».',
        planRequired: true
      });
    }
    next();
  });
}

function requireStudent(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user.role !== 'STUDENT') {
      return res.status(403).json({ error: 'غير مسموح. هذه الصفحة مخصصة لحسابات الطلاب فقط.' });
    }
    next();
  });
}

module.exports = {
  authenticate,
  passwordStamp,
  isStale,
  requireAuth,
  requireAdmin,
  requireTeacher,
  requireActiveTeacher,
  requirePaidPlan,
  requireStudent,
  JWT_SECRET
};
