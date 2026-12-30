// ميعاد قفل الامتحان، وإمتى الطالب وولي الأمر يشوفوا الإجابات الصح.
// ده المصدر الوحيد للقرار: الدخول والتسليم والتقرير وبنك الأخطاء كلهم بيسألوا هنا.
const SHOW_ANSWERS = {
  AFTER_DEADLINE: 'AFTER_DEADLINE',
  INSTANT: 'INSTANT',
  MANUAL: 'MANUAL', // مخفية لحد ما المدرس يظهرها
  MANUAL_SHOWN: 'MANUAL_SHOWN' // المدرس أظهرها. قيمة منفصلة علشان نسخة الامتحان تبدأ مخفية
};

// اللي خلّص على آخر دقيقة والنت بطيء عنده يلحق يسلّم.
// الإجابات بتظهر بعد نفس المهلة، فمفيش وقت الإجابات ظاهرة فيه والتسليم لسه مفتوح
const SUBMIT_GRACE_MS = 5 * 60 * 1000;

const submissionsCloseAt = (exam) => (exam.endsAt ? new Date(new Date(exam.endsAt).getTime() + SUBMIT_GRACE_MS) : null);

const isEntryClosed = (exam, now = new Date()) => Boolean(exam.endsAt && now > new Date(exam.endsAt));

function isSubmissionClosed(exam, now = new Date()) {
  const closeAt = submissionsCloseAt(exam);
  return Boolean(closeAt && now >= closeAt);
}

// { visible, at }: at ميعاد الظهور لو معروف
function answersVisibility(exam, now = new Date()) {
  if (exam.showAnswers === SHOW_ANSWERS.INSTANT || exam.showAnswers === SHOW_ANSWERS.MANUAL_SHOWN) return { visible: true, at: null };
  if (exam.showAnswers === SHOW_ANSWERS.MANUAL) return { visible: false, at: null };
  // بعد الموعد. امتحان من غير موعد (زي الامتحانات القديمة) إجاباته بتظهر أول ما الطالب يسلّم
  const at = submissionsCloseAt(exam);
  return !at || now >= at ? { visible: true, at: null } : { visible: false, at };
}

// اللي دخل قبل القفل بشوية وقته بيخلص مع الموعد
function minutesAllowed(exam, now = new Date()) {
  if (!exam.endsAt) return exam.durationMins;
  const left = Math.ceil((new Date(exam.endsAt) - now) / 60000);
  return Math.max(1, Math.min(exam.durationMins, left));
}

// الباقي من وقت محاولة بدأت، بالثواني. الوقت بيتحسب من أول دخول، حتى لو الصفحة اتقفلت واتفتحت تاني
function secondsLeft(attempt, exam, now = new Date()) {
  const ends = new Date(attempt.startedAt).getTime() + exam.durationMins * 60 * 1000;
  const end = exam.endsAt ? Math.min(ends, new Date(exam.endsAt).getTime()) : ends;
  return Math.max(0, Math.floor((end - now) / 1000));
}

// الطالب جوه الامتحان دلوقتي: لسه ماسلّمش ووقته (ومهلة التسليم) ماخلصش.
// محاولة اتسابت من غير تسليم بتبطّل تتحسب لوحدها أول ما وقتها يعدّي
function isInProgress(attempt, exam, now = new Date()) {
  return !attempt.isCompleted && secondsLeft(attempt, exam, new Date(now - SUBMIT_GRACE_MS)) > 0;
}

// null = من غير موعد. بيرمي خطأ برسالة للمدرس لو الموعد غلط
function parseDeadline(value, now = new Date()) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new ScheduleError('موعد التسليم مش مكتوب صح');
  if (date <= now) throw new ScheduleError('موعد التسليم فات. اختار موعد لسه جاي.');
  return date;
}

// ميعاد فتح الامتحان. null = مفتوح من دلوقتي
function parseStart(value, endsAt) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new ScheduleError('ميعاد الفتح مش مكتوب صح');
  if (endsAt && date >= new Date(endsAt)) throw new ScheduleError('ميعاد الفتح لازم يكون قبل آخر موعد للتسليم');
  return date;
}

class ScheduleError extends Error {}

const formatDateTime = (date) => new Date(date).toLocaleString('ar-EG', { timeZone: 'Africa/Cairo', dateStyle: 'medium', timeStyle: 'short' });

module.exports = {
  SHOW_ANSWERS,
  ScheduleError,
  isEntryClosed,
  isSubmissionClosed,
  answersVisibility,
  minutesAllowed,
  secondsLeft,
  isInProgress,
  parseDeadline,
  parseStart,
  formatDateTime
};
