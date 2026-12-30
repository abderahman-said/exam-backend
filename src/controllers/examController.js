const prisma = require('../prisma');
const jwt = require('jsonwebtoken');
const { JWT_SECRET, isStale } = require('../middlewares/auth');
const {
  GENERAL_CODE_NAME,
  isGeneralCode,
  generateUniqueCodes,
  ensureGeneralCode,
  generalCodeWhere
} = require('../utils/accessCodes');
const { answerSheetOf, examTag } = require('../utils/answerSheet');
const { readSheet, SheetError } = require('../services/sheetReader');
const { getSubscriptionState, countPapersThisMonth, pickByName, firstNamesDiffer } = require('../utils/subscription');
const { SHEET_PAGE_SIZE, sheetPages, MODEL_LABELS, normalizeModelCode, questionsForModel, buildExamModels } = require('../utils/examModels');
const crypto = require('crypto');
const { recognizeBubbleSheetWithVision } = require('../services/aiTutorService');
const { extractQuestions } = require('../services/questionExtractor');
const { gradePaper, preparePage } = require('../services/paperGrader');
const { gradeWithKey } = require('../services/keyedPaper');
const { loadAnswerMemory, fillKnownAnswers } = require('../services/answerMemory');
const { BONUS_NOTE } = require('../utils/bonus');
const { gradeEssays, essayNote, gradeShortAnswers, checkAnswerKey, REVIEW } = require('../services/answerGrader');
const {
  readQuestion, gradeDirectly, waitingForReview, gradeOpenAnswers, examRubrics, sumDegrees
} = require('../services/examGrading');
const { editQuestion } = require('../services/questionEdit');
const { isConfigured: isAIConfigured } = require('../services/gemini');
const { AI_KIND, trackAI, trackEssays } = require('../utils/aiUsage');
const { logPaper, logDecisions, paperAccuracy } = require('../utils/paperAccuracy');
const { getEssayQuota, getPaperBalance, reserveEssays } = require('../utils/essayQuota');
const { claimGrading, releaseGrading } = require('../utils/gradingLock');
const { NO_GRADE, hasNoGrade, canRetry, gradingState } = require('../utils/gradingState');
const { toStudentQuestion } = require('../utils/studentQuestion');
const { questionsForAttempt } = require('../utils/questionOrder');
const {
  SHOW_ANSWERS,
  ScheduleError,
  isEntryClosed,
  isSubmissionClosed,
  answersVisibility,
  minutesAllowed,
  secondsLeft,
  parseDeadline,
  parseStart,
  formatDateTime
} = require('../utils/examSchedule');
const { getPlatformConfig } = require('../utils/platformConfig');
const { getPhoneVariants } = require('../utils/studentIdentity');
const {
  fileUrl, newPaper, extractQuestionImage, getPaperPages,
  saveAnswerImage, savePaperPhotos, getAnswerImages, deleteUnusedAnswerImages, readImage, sendFileError
} = require('../utils/files');

// دالة ذكية لتحليل مفتاح الحل السريع كما في صور ClassA
// تدعم كتابة: "ب أ ب ج د" أو "1-ب 2-أ 3-ج" أو "A B C D"
function parseQuickKey(rawKey) {
  if (!rawKey) return [];
  
  const str = String(rawKey);
  const result = [];

  for (let ch of str) {
    if (/[أإآاAa]/.test(ch)) result.push('أ');
    else if (/[بBb]/.test(ch)) result.push('ب');
    else if (/[جCc]/.test(ch)) result.push('ج');
    else if (/[دDd]/.test(ch)) result.push('د');
  }

  return result;
}

// دالة تنظيف وتطبيع النصوص العربية لتصحيح أسئلة أكمل الفراغ بذكاء
function normalizeArabicText(text) {
  if (!text) return '';
  return String(text)
    .trim()
    .toLowerCase()
    .replace(/[أإآا]/g, 'ا')
    .replace(/[ة]/g, 'ه')
    .replace(/[ى]/g, 'ي')
    .replace(/[\u064B-\u065F\u0670]/g, '') // إزالة التشكيل
    .replace(/[^\w\s\u0600-\u06FF]/g, '') // إزالة علامات الترقيم
    .replace(/\s+/g, ' '); // توحيد المسافات
}

// الامتحان مرة واحدة للطالب: بعد التسليم بيشوف الإجابات الصح في التقرير،
// فلو دخل أو سلّم تاني هيبقى حلّ وهو عارفها.
// بنطابق الاسم كمان لأن الإخوة مشتركين في رقم ولي الأمر
const ALREADY_SUBMITTED = 'سلّمت الامتحان ده قبل كده، ونتيجتك محفوظة. لو محتاج تعيده كلّم مدرسك.';

async function hasFinishedExam(exam, student) {
  const phones = [...new Set([student.phone, student.studentPhone, student.parentPhone].flatMap(getPhoneVariants))];
  const finished = await prisma.examAttempt.findMany({
    where: {
      examId: exam.id,
      isCompleted: true,
      OR: [
        { studentId: student.id },
        // نفس الطالب مسجل في مجموعة تانية عند نفس المدرس
        {
          student: {
            group: { teacherId: exam.teacherId },
            OR: [
              { phone: { in: phones } },
              { studentPhone: { in: phones } },
              { parentPhone: { in: phones } }
            ]
          }
        },
        // ورقة اتصححت بالكاميرا، أو طالب اتمسح واتضاف تاني
        { studentId: null, parentPhone: { in: phones } }
      ]
    },
    select: { studentName: true }
  });
  return finished.some(a => !firstNamesDiffer(a.studentName, student.name));
}

// ترتيب أكواد الامتحان بحيث يكون الكود العام أولاً (الواجهة تعرض accessCodes[0] للمدرس)
async function withGeneralCodeFirst(exam) {
  const general = await ensureGeneralCode(exam.id, exam.accessCodes);
  const others = (exam.accessCodes || []).filter(c => c.id !== general.id);
  return { ...exam, generalCode: general.code, accessCodes: [general, ...others] };
}

// إنشاء امتحان جديد
// سؤال صح وغلط أو 3 اختيارات: الخانات الفاضية ماتظهرش للطالب كأنها اختيار
function filledOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) return options || null;
  const filled = Object.entries(options).filter(([, value]) => String(value ?? '').trim());
  return filled.length >= 2 ? Object.fromEntries(filled) : options;
}

/**
 * الصفحة بتبعت نفس الرقم لو المدرس ضغط «انشر» تاني بعد ما النت قطع، وده بيبقى رقم الامتحان نفسه،
 * فالامتحان مايتعملش مرتين
 */
const readRequestId = (value) => (/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value) ? value.toLowerCase() : undefined);
const alreadyMade = (id, teacherId, include) => (id ? prisma.exam.findFirst({ where: { id, teacherId }, include }) : null);
const isRepeated = (err) => err.code === 'P2002';

const PUBLISHED_EXAM = { questions: true, accessCodes: { where: generalCodeWhere, take: 1 } };
const sendPublished = (res, { accessCodes, ...exam }) => res.status(201).json({
  message: 'تم إنشاء الامتحان ونشر المفتاح بنجاح',
  exam: { ...exam, generalCode: accessCodes[0]?.code }
});

exports.createExam = async (req, res) => {
  const requestId = readRequestId(req.body?.requestId);
  try {
    const made = await alreadyMade(requestId, req.user.id, PUBLISHED_EXAM);
    if (made) return sendPublished(res, made);

    const {
      title,
      type = 'ANSWER_SHEET',
      groupIds = [],
      durationMins = 30,
      showAnswers = 'AFTER_DEADLINE',
      quickKey = '',
      quickDegrees = '', // درجة كل سؤال في البابل شيت بنفس ترتيب المفتاح
      questionsData = [], // في حالة الأسئلة المكتوبة يدوياً
      paperOnly = false, // مرجع لتصحيح الورق بس: مقفول على الطلبة من أوله
      startsAt,
      endsAt
    } = req.body;

    if (!title) {
      return res.status(400).json({ error: 'عنوان الامتحان مطلوب' });
    }

    // صفحات الورقة، وبعدها رسومات الأسئلة
    const files = newPaper(req.files || [], req.user.id);
    const pdfUrl = files.length > 0 ? fileUrl(files[0].id) : null;

    // تحليل questionsData في حال تم إرسالها كسلسلة نصية JSON من FormData
    let parsedQuestions = [];
    if (typeof questionsData === 'string' && questionsData.trim().length > 0) {
      try {
        parsedQuestions = JSON.parse(questionsData);
      } catch (e) {
        return res.status(400).json({ error: 'الأسئلة وصلت ناقصة. جرّب تنشر تاني.' });
      }
    } else if (Array.isArray(questionsData)) {
      parsedQuestions = questionsData;
    }

    // بناء قائمة الأسئلة
    let questionsToCreate = [];

    // إذا كانت هناك أسئلة مكتوبة يدوياً (سواء اختيار من متعدد أو أكمل أو مقالي بخطوات)
    if (parsedQuestions.length > 0) {
      const diagrams = new Map(); // كذا سؤال على نفس الرسمة: بتتخزن مرة واحدة
      questionsToCreate = parsedQuestions.map((q, index) => {
        const qType = q.type || (q.options ? 'MCQ' : (q.modelAnswer || q.steps ? 'ESSAY' : 'MCQ'));
        const questionTitle = q.text || `السؤال ${index + 1}`;

        const source = q.imageUrl || q.diagramUrl;
        if (!diagrams.has(source)) {
          const stored = extractQuestionImage(source, req.user.id);
          if (stored.file) files.push(stored.file);
          diagrams.set(source, stored);
        }
        const diagram = diagrams.get(source);

        const payloadObj = {
          type: qType,
          question: questionTitle,
          options: filledOptions(q.options),
          steps: q.steps || q.modelAnswer || '',
          modelAnswer: q.modelAnswer || q.correctAnswer || '',
          explanation: q.explanation || '',
          imageUrl: diagram.url,
          ...(q.shuffle === true ? { shuffle: true } : {})
        };

        const textPayload = JSON.stringify(payloadObj);

        return {
          questionIndex: index + 1,
          text: textPayload,
          correctAnswer: String(q.correctAnswer || q.modelAnswer || '').trim(),
          degree: parseFloat(q.degree) || 1.0,
          explanation: q.explanation || q.steps || q.modelAnswer || ''
        };
      });
      // مفتاح ناقص كان بيتحط «أ» من نفسه، والطلبة بتتصحّح عليه غلط
      const noAnswer = questionsToCreate.find(q => !q.correctAnswer && readQuestion(q).type === 'MCQ');
      if (noAnswer) return res.status(400).json({ error: `اختار الإجابة الصح لسؤال ${noAnswer.questionIndex}` });
      // من غير إجابة نموذجية، كل إجابات الطلبة على السؤال هتقف عند المدرس
      const noModel = questionsToCreate.find(q => readQuestion(q).type !== 'MCQ' && !readQuestion(q).modelAnswer);
      if (noModel) return res.status(400).json({ error: `اكتب الإجابة الصح لسؤال ${noModel.questionIndex}، علشان الطلبة يتصحّحوا عليها` });
    } else if (quickKey) {
      const keys = parseQuickKey(quickKey);
      const degrees = String(quickDegrees).split(' ').map(Number);
      if (keys.length > 0) {
        questionsToCreate = keys.map((key, index) => ({
          questionIndex: index + 1,
          correctAnswer: key,
          degree: degrees[index] > 0 && degrees[index] <= 100 ? degrees[index] : 1.0,
          text: `السؤال ${index + 1}`
        }));
      }
    }

    if (questionsToCreate.length === 0) return res.status(400).json({ error: 'اكتب الأسئلة أو مفتاح الإجابة الأول' });

    const totalDegree = questionsToCreate.reduce((sum, q) => sum + (q.degree || 1), 0);

    // المجموعات المختارة، وكود لكل طالب فيها، وكود عام للمجموعة كلها
    let groupIdsArray = [...new Set(await ownGroupIds(req.user.id, groupIds))];
    if (groupIdsArray.length === 0 && !paperOnly) {
      groupIdsArray = (await prisma.group.findMany({ where: { teacherId: req.user.id }, select: { id: true } })).map(g => g.id);
    }
    const students = await prisma.student.findMany({ where: { groupId: { in: groupIdsArray } }, select: { name: true } });
    const [generalCode, ...codes] = await generateUniqueCodes(students.length + 1);

    // الامتحان وصوره ومجموعاته وأكواده مع بعض: يا يتحفظوا كلهم، يا مايتحفظش حاجة
    const createExam = prisma.exam.create({
      data: {
        id: requestId,
        title,
        type,
        pdfUrl,
        durationMins: parseInt(durationMins) || 30,
        showAnswers,
        totalDegree,
        startsAt: parseStart(startsAt, endsAt),
        endsAt: paperOnly ? new Date(Date.now() - 60 * 60 * 1000) : parseDeadline(endsAt),
        teacherId: req.user.id,
        questions: {
          create: questionsToCreate
        },
        groups: { create: groupIdsArray.map(groupId => ({ groupId })) },
        accessCodes: {
          createMany: {
            data: [{ code: generalCode, studentName: GENERAL_CODE_NAME }, ...students.map((s, i) => ({ code: codes[i], studentName: s.name }))]
          }
        }
      },
      include: PUBLISHED_EXAM
    });
    const exam = files.length > 0
      ? (await prisma.$transaction([prisma.uploadedFile.createMany({ data: files }), createExam]))[1]
      : await createExam;

    return sendPublished(res, exam);
  } catch (err) {
    if (err instanceof ScheduleError) return res.status(400).json({ error: err.message });
    if (sendFileError(res, err)) return;
    // الطلب الأول كان لسه بيتحفظ لما التاني وصل
    if (isRepeated(err)) {
      const made = await alreadyMade(requestId, req.user.id, PUBLISHED_EXAM).catch(() => null);
      if (made) return sendPublished(res, made);
    }
    console.error('Create exam error:', err);
    return res.status(500).json({ error: 'فشل إنشاء الامتحان، تأكد من صحة البيانات والملف' });
  }
};

// حذف امتحان بكل نتايجه. صور الورقة بتفضل لأن نسخة الامتحان المتكررة ممكن تكون بتستخدمها
exports.deleteExam = async (req, res) => {
  try {
    const { count } = await prisma.exam.deleteMany({ where: { id: req.params.id, teacherId: req.user.id } });
    if (count === 0) return res.status(404).json({ error: 'الامتحان غير موجود' });
    return res.json({ message: 'الامتحان اتحذف' });
  } catch (err) {
    console.error('Delete exam error:', err);
    return res.status(500).json({ error: 'الامتحان مااتحذفش. جرّب تاني.' });
  }
};

/** المجموعات المطلوبة اللي بتاعة المعلم فعلاً */
async function ownGroupIds(teacherId, groupIds) {
  const ids = (Array.isArray(groupIds) ? groupIds : [groupIds]).filter(id => typeof id === 'string' && id);
  if (ids.length === 0) return [];
  return (await prisma.group.findMany({ where: { id: { in: ids }, teacherId }, select: { id: true } })).map(g => g.id);
}

// قائمة امتحانات المدرس
exports.getTeacherExams = async (req, res) => {
  try {
    const exams = await prisma.exam.findMany({
      where: { teacherId: req.user.id },
      include: {
        groups: {
          include: { group: true }
        },
        accessCodes: { where: generalCodeWhere },
        _count: {
          select: { questions: true, attempts: { where: { isCompleted: true } }, accessCodes: true }
        }
      },
      orderBy: { createdAt: 'desc' }
    });
    // نرسل الكود العام فقط في القائمة، فلا تظهر أكواد الطلاب الشخصية بالخطأ
    const examsWithCode = await Promise.all(exams.map(async (exam) => {
      const { accessCodes, ...rest } = await withGeneralCodeFirst(exam);
      return { ...rest, accessCodes: [accessCodes[0]] };
    }));
    return res.json({ exams: examsWithCode });
  } catch (err) {
    return res.status(500).json({ error: 'فشل جلب قائمة الامتحانات' });
  }
};

/** طلبة دخلوا ولسه ماسلّموش: آخر محاولة لكل طالب، من غير اللي سلّم في محاولة تانية */
function unfinishedAttempts(attempts, exam) {
  const keyOf = (a) => a.studentId || a.studentName.trim();
  const seen = new Set(attempts.filter(a => a.isCompleted).flatMap(a => [a.studentId, a.studentName.trim()]).filter(Boolean));
  return attempts
    .filter(a => !a.isCompleted)
    .sort((a, b) => new Date(b.startedAt) - new Date(a.startedAt))
    .filter(a => {
      if (seen.has(keyOf(a)) || seen.has(a.studentName.trim())) return false;
      seen.add(keyOf(a));
      return true;
    })
    .map(a => ({ attemptId: a.id, studentName: a.studentName, startedAt: a.startedAt, secondsLeft: secondsLeft(a, exam) }));
}

// المدرس بيدّي الطالب وقته من الأول: وقته خلص قبل ما يسلّم (النت أو الموبايل فصل). إجاباته المحفوظة على جهازه بتفضل
exports.reopenAttempt = async (req, res) => {
  try {
    const exam = await prisma.exam.findFirst({ where: { id: req.params.id, teacherId: req.user.id } });
    if (!exam) return res.status(404).json({ error: 'الامتحان غير موجود' });
    if (isEntryClosed(exam)) return res.status(400).json({ error: 'موعد الامتحان خلص. مدّ آخر موعد للتسليم الأول.' });

    const { count } = await prisma.examAttempt.updateMany({
      where: { id: req.params.attemptId, examId: exam.id, isCompleted: false },
      data: { startedAt: new Date(), tabSwitchCount: 0 }
    });
    if (count === 0) return res.status(404).json({ error: 'الطالب ده سلّم خلاص. حدّث الصفحة.' });
    return res.json({ success: true });
  } catch (err) {
    console.error('Reopen attempt error:', err);
    return res.status(500).json({ error: 'الوقت ماتجددش. جرّب تاني.' });
  }
};

// تفاصيل امتحان للمدرس مع الطلاب والنتائج
exports.getExamDetails = async (req, res) => {
  try {
    const { id } = req.params;
    const exam = await prisma.exam.findFirst({
      where: { id, teacherId: req.user.id },
      include: {
        questions: { orderBy: { questionIndex: 'asc' } },
        groups: { include: { group: true } },
        accessCodes: true,
        attempts: {
          orderBy: { score: 'desc' },
          include: {
            student: { select: { parentPhone: true } },
            images: { where: { page: { not: null } }, orderBy: { page: 'asc' }, select: { id: true } }, // صور ورقته لو اتصحّحت من «ورق الفصل»
            answers: {
              include: { question: true }
            }
          }
        }
      }
    });

    if (!exam) {
      return res.status(404).json({ error: 'الامتحان غير موجود' });
    }

    // الرقم اللي الطالب كتبه وقت الدخول ممكن يكون رقمه هو، فالمسجل عند المدرس أولى
    const allAttempts = (exam.attempts || []).map(({ student, images, ...att }) => ({ ...att, paperPhotos: images.map(image => fileUrl(image.id)), parentPhone: student?.parentPhone || att.parentPhone }));
    // اللي دخل وماسلّمش مش صفر: مابيتحسبش في النتايج، وبيظهر للمدرس لوحده
    const attempts = allAttempts.filter(a => a.isCompleted);
    exam.attempts = attempts;
    const unfinished = unfinishedAttempts(allAttempts, exam);
    const totalAttempts = attempts.length;
    let avgScore = 0;
    let maxScore = 0;
    let minScore = 0;
    let passCount = 0;

    if (totalAttempts > 0) {
      const scores = attempts.map(a => a.score);
      avgScore = (scores.reduce((a, b) => a + b, 0) / totalAttempts).toFixed(1);
      maxScore = Math.max(...scores);
      minScore = Math.min(...scores);
      passCount = attempts.filter(a => a.score >= (exam.totalDegree / 2)).length;
    }

    // تحليل الأسئلة الأكثر خطأً (أهم ميزة للمدرس لمعرفة ما يحتاج إعادة شرح)
    const questionStats = exam.questions.map(q => {
      let totalAnswers = 0;
      let wrongAnswers = 0;
      attempts.forEach(att => {
        const ans = att.answers.find(a => a.questionId === q.id);
        // اللي لسه مستنية قرار مش غلط ولا صح
        if (ans && !ans.needsReview) {
          totalAnswers++;
          if (!ans.isCorrect) wrongAnswers++;
        }
      });
      return {
        id: q.id,
        index: q.questionIndex,
        correctAnswer: q.correctAnswer,
        degree: q.degree,
        wrongCount: wrongAnswers,
        gradedCount: totalAnswers,
        wrongRate: totalAnswers > 0 ? Math.round((wrongAnswers / totalAnswers) * 100) : 0
      };
    }).sort((a, b) => b.wrongRate - a.wrongRate);

    // توليد النماذج الأربعة (أ، ب، ج، د) ومفاتيح حلها تلقائياً لمنع الغش في السناتر
    const models = buildExamModels(exam.questions || []);

    // 1. رصد الشذوذ الإحصائي للأسئلة (Exam Anomaly Detection)
    const examAnomalies = questionStats
      .filter(q => q.wrongRate >= 70 && q.gradedCount >= 3)
      .map(q => ({
        questionId: q.id,
        questionIndex: q.index,
        wrongRate: q.wrongRate,
        degree: q.degree,
        title: `شذوذ إحصائي في السؤال (${q.index})`,
        description: `أكثر من ${q.wrongRate}% من الطلاب لم يوفقوا في هذا السؤال! قد يتطلب مراجعة الصياغة أو توزيع الدرجة.`
      }));

    // 2. تجميع طابور الحالات الحرجة والتظلمات التي تتطلب قرار المعلم (Triage Review Queue)
    const triageQueue = [];
    attempts.forEach(att => {
      att.answers.forEach(ans => {
        if (ans.needsReview || ans.appealStatus === 'PENDING') {
          const question = ans.question ? readQuestion(ans.question) : null;
          triageQueue.push({
            answerId: ans.id,
            attemptId: att.id,
            studentName: att.studentName,
            studentId: att.studentId,
            questionId: ans.questionId,
            questionIndex: ans.question?.questionIndex,
            questionType: question?.type || 'MCQ',
            questionText: question?.text || '',
            questionImageUrl: question?.figureUrl || null,
            correctAnswer: question?.modelAnswer || ans.question?.correctAnswer || '',
            studentAnswer: ans.answerGiven,
            answerImageUrl: ans.answerImageUrl,
            paperPhotos: att.paperPhotos,
            degreeEarned: ans.degreeEarned,
            hasSuggestion: canApprove(ans),
            maxDegree: ans.question?.degree || 1,
            aiFeedback: ans.aiFeedback,
            teacherFeedback: ans.teacherFeedback,
            reviewReason: ans.reviewReason || 'يحتاج تدقيق المعلم',
            appealStatus: ans.appealStatus,
            appealNote: ans.appealNote,
            appealRequestedAt: ans.appealRequestedAt
          });
        }
      });
    });

    // نص السؤال موجود مرة في exam.questions. تكراره مع كل إجابة كان بيكبّر الرد مع المجموعات الكبيرة
    exam.attempts = attempts.map(att => ({ ...att, answers: att.answers.map(({ question, ...ans }) => ans) }));

    // اللي زيادة عن الحد يتصحّح تلقائي لو الرصيد رجع (شهر جديد أو باقة أكبر)
    const waitingFor = (reason) => triageQueue.filter(item => item.reviewReason === reason).length;
    const overLimitCount = waitingFor(REVIEW.LIMIT);
    const essayQuota = overLimitCount > 0 ? await getEssayQuota(exam.teacherId) : null;
    const canGradeOverLimit = essayQuota?.left > 0;

    return res.json({
      exam: await withGeneralCodeFirst(exam),
      answersVisibility: answersVisibility(exam),
      models,
      sheetPageSize: SHEET_PAGE_SIZE,
      answerSheet: answerSheetOf(exam.id, exam.questions.length),
      unfinished,
      triageQueue,
      ungradedCount: waitingFor(REVIEW.UNAVAILABLE) + (canGradeOverLimit ? overLimitCount : 0),
      essaysOverLimit: canGradeOverLimit ? null : essayQuota && { count: overLimitCount, limit: essayQuota.limit, isFree: essayQuota.isFree, isTrial: essayQuota.isTrial },
      keyWarnings: exam.questions
        .map(q => ({ questionIndex: q.questionIndex, problem: readQuestion(q).details?.rubric?.modelProblem }))
        .filter(w => w.problem),
      examAnomalies,
      analytics: {
        totalAttempts,
        avgScore,
        maxScore,
        minScore,
        passRate: totalAttempts > 0 ? Math.round((passCount / totalAttempts) * 100) : 0,
        hardestQuestions: questionStats.slice(0, 5) // أهم 5 أسئلة أخطأ فيها الطلاب
      }
    });
  } catch (err) {
    console.error('Exam details error:', err);
    return res.status(500).json({ error: 'فشل جلب تفاصيل الامتحان' });
  }
};

// دخول الطالب للامتحان عبر الكود
const ENTRY_CLOSED = 'عفواً، انتهى الموعد المحدد لاستقبال إجابات هذا الامتحان';
exports.studentJoinExam = async (req, res) => {
  try {
    // preview: نعرف هيدخل باسم مين من غير ما الوقت يبدأ. guest: الموبايل عليه حساب حد تاني، فبنمشي بالاسم والرقم المكتوبين
    const { code, studentName, parentPhone, preview, guest, confirmedName } = req.body;
    if (!code) {
      return res.status(400).json({ error: 'يرجى إدخال كود الامتحان' });
    }

    const cleanCode = code.trim().toUpperCase();
    const accessCode = await prisma.accessCode.findUnique({
      where: { code: cleanCode },
      include: {
        exam: {
          include: {
            questions: {
              select: {
                id: true,
                questionIndex: true,
                degree: true,
                text: true
                // correctAnswer مايتبعتش، و text بيتنضف من نموذج الحل في toStudentQuestion
              },
              orderBy: { questionIndex: 'asc' }
            }
          }
        }
      }
    });

    if (!accessCode) {
      return res.status(404).json({ error: 'كود الامتحان غير صالح، تأكد من كتابة الكود بشكل صحيح' });
    }

    const exam = accessCode.exam;

    // فحص موعد الامتحان
    const now = new Date();
    if (exam.startsAt && now < new Date(exam.startsAt)) {
      return res.status(400).json({ error: `الامتحان لسه مافتحش. هيفتح ${formatDateTime(exam.startsAt)}.` });
    }
    if (isSubmissionClosed(exam, now)) {
      return res.status(400).json({ error: ENTRY_CLOSED });
    }

    // اللي اشتراكه خلص وطلابه أكتر من الباقة المجانية امتحاناته بتقف لحد ما يجدد
    const subscription = await getSubscriptionState(exam.teacherId);
    if (!subscription || (subscription.isFree && subscription.overLimit)) {
      return res.status(403).json({ error: 'الامتحان غير متاح حالياً. يرجى التواصل مع مدرسك.' });
    }

    // الدخول لطلاب المعلم المعتمدين فقط، لأنهم المحسوبين على سعته المدفوعة
    const teacherStudents = { status: 'APPROVED', group: { teacherId: exam.teacherId } };
    const findByPhones = (phones) => {
      const variants = [...new Set(phones.flatMap(getPhoneVariants))];
      if (variants.length === 0) return [];
      return prisma.student.findMany({
        where: {
          ...teacherStudents,
          OR: [
            { parentPhone: { in: variants } },
            { studentPhone: { in: variants } },
            { phone: { in: variants } }
          ]
        }
      });
    };

    // 1) من توكن الدخول (لا نثق في studentId القادم من الطلب لأنه قابل للتزوير)
    let studentRecord = null;
    const authHeader = req.headers.authorization;
    if (!guest && authHeader && authHeader.startsWith('Bearer ')) {
      let decoded = null;
      try {
        decoded = jwt.verify(authHeader.split(' ')[1], JWT_SECRET);
      } catch (e) {}
      if (decoded && decoded.role === 'STUDENT') {
        studentRecord = await prisma.student.findFirst({ where: { id: decoded.id, ...teacherStudents } });
        if (!studentRecord) {
          // نفس الطالب داخل بحسابه عند مدرس آخر: نبحث عن تسجيله عند مدرس هذا الامتحان
          const account = await prisma.student.findUnique({ where: { id: decoded.id } });
          if (account && !isStale(decoded, account)) {
            const matches = await findByPhones([account.phone, account.studentPhone, account.parentPhone]);
            studentRecord = pickByName(matches, account.name) || (matches.length === 1 ? matches[0] : null);
          }
        } else if (isStale(decoded, studentRecord)) {
          studentRecord = null; // كلمة المرور اتغيّرت: بيدخل بالاسم والرقم زي أي حد من غير حساب
        }
      }
    }

    // 2) بدون حساب: رقم الهاتف مع الاسم (إخوة بنفس رقم ولي الأمر، أو حد كتب رقم طالب تاني)،
    // ولو مفيش اسم مكتوب وفيه طالب واحد بس بالرقم ده نربطه بيه
    const typedName = (studentName || '').trim();
    if (!studentRecord && parentPhone) {
      const matches = await findByPhones([parentPhone]);
      studentRecord = typedName
        ? pickByName(matches, typedName)
        : (matches.length === 1 ? matches[0] : null);
    }

    // 3) الكود الشخصي صادر باسم طالب محدد، فيكفي مع اسمه بدون رقم
    if (!studentRecord && !isGeneralCode(accessCode) && (!typedName || typedName === accessCode.studentName.trim())) {
      studentRecord = await prisma.student.findFirst({ where: { ...teacherStudents, name: accessCode.studentName } });
    }

    if (!studentRecord) {
      return res.status(403).json({
        error: 'لم نجدك ضمن طلاب هذا المدرس. اكتب اسمك ورقم الموبايل المسجلين عنده، أو سجّل دخول بحسابك. ولو لسه مش مسجل، اطلب منه يضيفك.',
        notEnrolled: true
      });
    }

    const studentId = studentRecord.id;
    const finalStudentName = studentRecord.name;
    const finalParentPhone = parentPhone || studentRecord.parentPhone;

    // 🔒 الكود الشخصي مخصص لطالب واحد باسمه، أما الكود العام فيستخدمه كل طلاب المجموعة
    const isPersonalCode = !isGeneralCode(accessCode);
    if (isPersonalCode && accessCode.studentName.trim() !== finalStudentName.trim()) {
      return res.status(403).json({
        error: `عفواً، هذا الكود شخصي ومخصص للطالب (${accessCode.studentName})! لا يمكن لطالبين استخدام نفس الكود. اطلب الكود العام للامتحان من مدرسك.`
      });
    }

    if (await hasFinishedExam(exam, studentRecord)) {
      return res.status(403).json({ error: ALREADY_SUBMITTED, alreadySubmitted: true });
    }

    if (preview) {
      const open = await prisma.examAttempt.findFirst({
        where: { examId: exam.id, studentId, isCompleted: false },
        orderBy: { startedAt: 'desc' }
      });
      if (!open && isEntryClosed(exam, now)) return res.status(400).json({ error: ENTRY_CLOSED });
      return res.json({
        preview: true,
        studentName: finalStudentName,
        resumed: Boolean(open),
        minutes: open ? Math.ceil(secondsLeft(open, exam) / 60) : minutesAllowed(exam),
        exam: { title: exam.title, questionsCount: exam.questions.length }
      });
    }
    // الحساب اتغيّر من تاب تاني بعد ما الطالب أكّد اسمه
    if (confirmedName && confirmedName !== finalStudentName) {
      return res.status(409).json({ error: 'الحساب اللي على الموبايل اتغيّر. حدّث الصفحة وأكّد اسمك تاني.' });
    }

    // الطالب عمل refresh أو النت قطع: بيرجع لنفس محاولته ووقتها بيكمّل. القفل علشان ضغطتين ورا بعض مايعملوش محاولتين
    const { attempt, resumed } = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`attempt:${exam.id}:${studentId}`}, 0))`;
      const open = await tx.examAttempt.findFirst({
        where: { examId: exam.id, studentId, isCompleted: false },
        orderBy: { startedAt: 'desc' }
      });
      if (open) return { attempt: open, resumed: true };
      if (isEntryClosed(exam, now)) return { attempt: null };
      const created = await tx.examAttempt.create({
        data: {
          examId: exam.id,
          studentId,
          studentName: finalStudentName,
          parentPhone: finalParentPhone,
          totalDegree: exam.totalDegree,
          startedAt: new Date()
        }
      });
      return { attempt: created, resumed: false };
    });
    if (!attempt) return res.status(400).json({ error: ENTRY_CLOSED });

    // تسجيل استخدام الكود الشخصي فقط. الكود العام لا يُحرق ولا يُربط باسم أول طالب،
    // وإلا سيُمنع باقي طلاب المجموعة من الدخول به
    if (isPersonalCode && !accessCode.isUsed) {
      await prisma.accessCode.update({
        where: { id: accessCode.id },
        data: { isUsed: true, usedAt: new Date() }
      });
    }

    return res.json({
      attemptId: attempt.id,
      resumed,
      // اللي دخل في آخر لحظة بياخد دقيقة، زي minutesAllowed
      secondsLeft: resumed ? secondsLeft(attempt, exam) : Math.max(60, secondsLeft(attempt, exam)),
      tabSwitchCount: attempt.tabSwitchCount,
      exam: {
        id: exam.id,
        title: exam.title,
        type: exam.type,
        pdfUrl: exam.pdfUrl,
        paperPages: await getPaperPages(exam.pdfUrl),
        durationMins: minutesAllowed(exam),
        totalDegree: exam.totalDegree,
        questions: questionsForAttempt(exam, attempt.id).map(toStudentQuestion)
      },
      studentName: finalStudentName
    });
  } catch (err) {
    console.error('Join exam error:', err);
    return res.status(500).json({ error: 'فشل الدخول للامتحان' });
  }
};

// تسجيل محاولة غش (خروج من التاب أو تصغير الشاشة)
exports.logCheatEvent = async (req, res) => {
  try {
    const { attemptId } = req.params;
    const { reason } = req.body;

    const attempt = await prisma.examAttempt.update({
      where: { id: attemptId, isCompleted: false },
      data: {
        tabSwitchCount: { increment: 1 }
      }
    });

    const shouldAutoSubmit = attempt.tabSwitchCount >= 3;

    return res.json({ 
      success: true, 
      count: attempt.tabSwitchCount,
      shouldAutoSubmit,
      warning: shouldAutoSubmit ? 'تجاوزت الحد الأقصى المسموح لمغادرة الامتحان (3 مرات)!' : null
    });
  } catch (err) {
    return res.status(500).json({ error: 'فشل تسجيل الحدث' });
  }
};

// رفع صورة ورقة الحل باليد للطالب للأسئلة المقالية
exports.uploadAnswerImage = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'لم يتم استلام أي صورة' });
    }
    // المسار ده من غير تسجيل دخول، فالصورة لازم تكون لامتحان مفتوح
    const attempt = await prisma.examAttempt.findUnique({
      where: { id: String(req.body.attemptId || '') },
      include: { exam: true }
    });
    if (!attempt) {
      return res.status(404).json({ error: 'الامتحان مش مفتوح. حدّث الصفحة وادخل بالكود تاني.' });
    }
    if (attempt.isCompleted || isSubmissionClosed(attempt.exam)) {
      return res.status(403).json({ error: 'الامتحان ده اتقفل، فمش هينفع ترفع صور.' });
    }
    return res.json({ success: true, imageUrl: await saveAnswerImage(attempt.id, req.file) });
  } catch (err) {
    if (sendFileError(res, err)) return;
    console.error('Upload answer image error:', err);
    return res.status(500).json({ error: 'فشل رفع صورة ورقة الإجابة' });
  }
};

const fullDegree = (question) => ({ degreeEarned: question.degree, isCorrect: true, needsReview: false, reviewReason: null, teacherFeedback: BONUS_NOTE });
async function bonusQuestions(questions) {
  const given = await prisma.studentAnswer.findMany({
    where: { questionId: { in: questions.map(q => q.id) }, teacherFeedback: BONUS_NOTE },
    distinct: ['questionId'],
    select: { questionId: true }
  });
  return new Set(given.map(a => a.questionId));
}

// تسليم الامتحان وتصحيحه تلقائياً فوراً
exports.submitExam = async (req, res) => {
  try {
    const { attemptId } = req.params;
    const answers = Array.isArray(req.body.answers) ? req.body.answers : []; // [{ questionId, answerGiven, answerImageUrl }]

    const attempt = await prisma.examAttempt.findUnique({
      where: { id: attemptId },
      include: {
        student: true,
        exam: {
          include: {
            questions: true
          }
        }
      }
    });

    if (!attempt) {
      return res.status(404).json({ error: 'المحاولة غير موجودة' });
    }

    if (attempt.isCompleted) {
      return sendAlreadySubmitted(res, attempt);
    }

    if (isSubmissionClosed(attempt.exam)) {
      return res.status(403).json({ error: `موعد التسليم خلص ${formatDateTime(attempt.exam.endsAt)}. سيب الصفحة دي مفتوحة، ولما مدرسك يمدّ الموعد اضغط «سلّم» تاني.`, deadlinePassed: true });
    }

    // فتح الامتحان مرتين وسلّم واحدة: التانية ماتتقبلش
    if (attempt.student && await hasFinishedExam(attempt.exam, attempt.student)) {
      return res.status(403).json({ error: ALREADY_SUBMITTED, alreadySubmitted: true });
    }

    const questions = new Map(attempt.exam.questions.map(q => [q.id, readQuestion(q)]));
    const [answerImages, bonus] = await Promise.all([
      getAnswerImages(attempt.id, answers.map(a => a?.answerImageUrl)),
      bonusQuestions(attempt.exam.questions)
    ]);

    const rows = new Map(); // إجابة واحدة لكل سؤال، حتى لو الطلب فيه السؤال مرتين
    const open = [];
    for (const ans of answers) {
      const question = questions.get(ans?.questionId);
      if (!question || rows.has(question.id)) continue;

      const answerGiven = String(ans.answerGiven ?? '').trim();
      const image = answerImages.get(ans.answerImageUrl) || null;
      const id = crypto.randomUUID();
      const direct = bonus.has(question.id) ? fullDegree(question) : gradeDirectly(question, answerGiven, Boolean(image));
      if (!direct) open.push({ id, attemptId: attempt.id, question, answerGiven, image });
      rows.set(question.id, {
        id,
        attemptId: attempt.id,
        questionId: question.id,
        answerGiven,
        answerImageUrl: image ? ans.answerImageUrl : null,
        ...(direct || waitingForReview())
      });
    }
    const saved = [...rows.values()];

    // الإجابات بتتحفظ الأول وبعدها التصحيح: لو التصحيح اتأخر أو وقف، امتحان الطالب مايضيعش
    const claimed = await prisma.$transaction(async (tx) => {
      const { count } = await tx.examAttempt.updateMany({
        where: { id: attemptId, isCompleted: false },
        data: { score: sumDegrees(saved), isCompleted: true, submittedAt: new Date() }
      });
      if (count === 0) return false;
      await tx.studentAnswer.createMany({ data: saved });
      return true;
    });
    if (!claimed) {
      return sendAlreadySubmitted(res, attempt);
    }

    await deleteUnusedAnswerImages(attempt.id, saved.map(a => a.answerImageUrl));

    if (open.length > 0) {
      await withGradingLock([attempt.id], { force: true }, async () => {
        await gradeAndSave(open, { exam: attempt.exam, studentId: attempt.studentId });
        await refreshScore(attempt.id);
      });
    }

    return res.json(await submissionResult(attempt));
  } catch (err) {
    console.error('Submit exam error:', err);
    return res.status(500).json({ error: 'حدث خطأ أثناء تسليم الامتحان' });
  }
};

// الطالب بيستنى النتيجة قدام الشاشة، فاللي مايلحقش يتصحّح في الوقت ده بيروح للمدرس
const SUBMIT_GRADING_MS = 90 * 1000;

// إجابات لسه من غير تصحيح: الخدمة كانت واقفة، أو المقالي زيادة عن حد الباقة
const UNGRADED = [REVIEW.UNAVAILABLE, REVIEW.LIMIT];

// بيحجز للمقالي من رصيد الشهر، واللي مالوش مكان بيتعلّم عليه إنه زيادة عن الحد
async function reserveEssayEntries(entries, { exam, studentId }) {
  const essays = entries.filter(e => e.question.type === 'ESSAY');
  if (essays.length === 0 || !isAIConfigured()) return;
  try {
    const usageIds = await reserveEssays(exam.teacherId, essays.length, { studentId });
    usageIds.forEach((usageId, i) => { essays[i].usageId = usageId; });
    await prisma.studentAnswer.updateMany({
      where: { id: { in: essays.slice(usageIds.length).map(e => e.id) }, needsReview: true, reviewReason: REVIEW.UNAVAILABLE },
      data: { reviewReason: REVIEW.LIMIT }
    });
  } catch (err) {
    console.error('Essay quota check failed:', err); // من غير حجز مفيش تصحيح، والإجابة بتستنى المدرس
  }
}

// إجابة مكتوبة اتصحّحت بنفس النص قبل كده بتاخد نفس الدرجة، من غير Gemini ومن غير رصيد. بيرجّع الباقي
async function gradeFromMemory(entries, exam, onGraded) {
  const typed = entries.filter(e => !e.image && e.answerGiven);
  if (typed.length === 0) return entries;
  const recall = await loadAnswerMemory(exam.teacherId, typed.map(e => e.question));
  const done = new Set();
  await Promise.all(typed.map(async ({ id, question, answerGiven }) => {
    const saved = recall(question, answerGiven);
    if (!saved) return;
    const degreeEarned = Math.round(saved.share * question.degree * 100) / 100;
    await onGraded(id, {
      degreeEarned, isCorrect: question.type === 'ESSAY' ? saved.share >= 0.5 : saved.share >= 1,
      aiFeedback: saved.note || null, needsReview: false, reviewReason: null
    });
    done.add(id);
  }));
  return entries.filter(e => !done.has(e.id));
}

async function gradeAndSave(allEntries, { exam, studentId = null }) {
  // لو المدرس صحّحها بنفسه في نفس الوقت، قراره هو اللي يمشي
  const onGraded = (id, grade) => prisma.studentAnswer.updateMany({
    where: { id, needsReview: true, reviewReason: { in: UNGRADED } },
    data: grade
  });
  const entries = await gradeFromMemory(allEntries, exam, onGraded);
  await reserveEssayEntries(entries, { exam, studentId });
  await gradeOpenAnswers(entries, {
    examId: exam.id,
    subject: exam.title,
    deadline: Date.now() + SUBMIT_GRADING_MS,
    track: (fn) => trackAI({ kind: AI_KIND.GRADE, teacherId: exam.teacherId, studentId }, fn),
    onGraded
  }).catch(err => console.error('Grading stopped:', err));
}

/** بينادي fn بالمحاولات اللي محدش بيصحّحها دلوقتي بس */
async function withGradingLock(attemptIds, { force }, fn) {
  const claimed = [];
  for (const id of attemptIds) if (await claimGrading(id, { force })) claimed.push(id);
  if (claimed.length === 0) return;
  try {
    await fn(claimed);
  } finally {
    await Promise.all(claimed.map(async (id) => {
      const left = await prisma.studentAnswer.count({ where: { attemptId: id, needsReview: true, reviewReason: REVIEW.UNAVAILABLE } }).catch(() => 1);
      await releaseGrading(id, { finished: left === 0 });
    }));
  }
}

const toEntries = (answers) => Promise.all(answers.map(async (ans) => ({
  id: ans.id, attemptId: ans.attemptId, question: readQuestion(ans.question), answerGiven: ans.answerGiven, image: await readImage(ans.answerImageUrl)
})));

// من غير رصيد، اللي زيادة عن الحد بيستنى المدرس ومابيعطّلش الباقي
const retryReasons = async (teacherId) => ((await getEssayQuota(teacherId)).left > 0 ? UNGRADED : [REVIEW.UNAVAILABLE]);

async function refreshScore(attemptId, db = prisma) {
  const answers = await db.studentAnswer.findMany({ where: { attemptId }, select: { degreeEarned: true } });
  const score = sumDegrees(answers);
  await db.examAttempt.update({ where: { id: attemptId }, data: { score } });
  return score;
}

async function submissionResult({ id, exam }) {
  const attempt = await prisma.examAttempt.findUnique({
    where: { id },
    select: { score: true, tabSwitchCount: true, submittedAt: true, answers: { select: { needsReview: true, reviewReason: true } } }
  });
  return {
    message: 'امتحانك اتسلّم',
    score: attempt.score,
    totalDegree: exam.totalDegree,
    ...gradingState(attempt, attempt.answers),
    showAnswers: exam.showAnswers,
    answersVisibility: answersVisibility(exam),
    tabSwitchCount: attempt.tabSwitchCount,
    attemptId: id,
    examId: exam.id,
    examTitle: exam.title
  };
}

// النت قطع بعد التسليم والطالب ضغط تاني: نرجّع نتيجته بدل ما يفضل واقف
async function sendAlreadySubmitted(res, attempt) {
  return res.status(400).json({ error: 'تم تسليم هذا الامتحان مسبقاً', alreadySubmitted: true, result: await submissionResult(attempt) });
}

// محاولة تصحيح تلقائية لامتحان طالب واحد. صفحة النتيجة وحساب الطالب بينادوها لوحدهم لو فيه إجابات لسه ماتصحّحتش
exports.retryAttemptGrading = async (req, res) => {
  try {
    const attempt = await prisma.examAttempt.findUnique({ where: { id: req.params.attemptId }, include: { exam: true } });
    if (!attempt || !attempt.isCompleted) return res.status(404).json({ error: 'المحاولة غير موجودة' });

    const where = { attemptId: attempt.id, needsReview: true, reviewReason: { in: await retryReasons(attempt.exam.teacherId) } };
    if (canRetry(attempt) && await prisma.studentAnswer.count({ where }) > 0) {
      await withGradingLock([attempt.id], { force: false }, async () => {
        // بنقراهم بعد القفل: ممكن يكونوا اتصحّحوا في اللحظة دي
        const answers = await prisma.studentAnswer.findMany({ where, include: { question: true }, orderBy: { id: 'asc' } });
        await gradeAndSave(await toEntries(answers), { exam: attempt.exam, studentId: attempt.studentId });
        await refreshScore(attempt.id);
      });
    }
    return res.json(await submissionResult(attempt));
  } catch (err) {
    console.error('Retry attempt grading error:', err);
    return res.status(500).json({ error: 'التصحيح ماكملش. هنحاول تاني.' });
  }
};

// إجابة ليها درجة مقترحة مستنية تأكيد المدرس. طلب مراجعة الطالب لازم المدرس يقراه بنفسه
const canApprove = (ans) => ans.needsReview && !hasNoGrade(ans) && ans.appealStatus !== 'PENDING';

// اعتماد الدرجات المقترحة مرة واحدة: للإجابات اللي ظهرت قدام المدرس بس
exports.approveSuggestedGrades = async (req, res) => {
  try {
    const answerIds = Array.isArray(req.body.answerIds) ? req.body.answerIds.filter(id => typeof id === 'string') : [];
    if (answerIds.length === 0) return res.status(400).json({ error: 'مفيش إجابات للاعتماد' });

    const exam = await prisma.exam.findFirst({ where: { id: req.params.id, teacherId: req.user.id }, select: { id: true } });
    if (!exam) return res.status(404).json({ error: 'الامتحان غير موجود' });

    // الدرجات المقترحة محسوبة في المجموع من الأول، فالاعتماد مابيغيّرش مجموع حد
    const approved = await prisma.studentAnswer.findMany({
      where: {
        id: { in: answerIds }, attempt: { examId: exam.id }, needsReview: true, appealStatus: { not: 'PENDING' },
        OR: [{ reviewReason: null }, { reviewReason: { notIn: NO_GRADE } }]
      },
      select: { id: true, attemptId: true, questionId: true, degreeEarned: true }
    });
    const { count } = await prisma.studentAnswer.updateMany({
      where: { id: { in: approved.map(a => a.id) }, needsReview: true }, data: { needsReview: false }
    });
    await logDecisions(exam.id, approved.map(a => ({ ...a, final: a.degreeEarned })));
    return res.json({ approved: count });
  } catch (err) {
    console.error('Approve suggested grades error:', err);
    return res.status(500).json({ error: 'الدرجات مااتعتمدتش. جرّب تاني.' });
  }
};

// إعادة تصحيح الإجابات اللي التصحيح التلقائي كان واقف وقتها
exports.gradePendingAnswers = async (req, res) => {
  try {
    if (!isAIConfigured()) {
      return res.status(503).json({ error: 'التصحيح التلقائي مش متفعّل على الموقع. صحّح الإجابات بنفسك.' });
    }
    const exam = await prisma.exam.findFirst({ where: { id: req.params.id, teacherId: req.user.id } });
    if (!exam) return res.status(404).json({ error: 'الامتحان غير موجود' });

    const waiting = async () => ({
      attempt: { examId: exam.id }, needsReview: true, reviewReason: { in: await retryReasons(exam.teacherId) }
    });
    const batch = await prisma.studentAnswer.findMany({ where: await waiting(), include: { question: true }, orderBy: [{ attemptId: 'asc' }, { id: 'asc' }], take: 12 });
    // auto: الصفحة بتحاول لوحدها أول ما تفتح، من غير ما المدرس يضغط
    await withGradingLock([...new Set(batch.map(ans => ans.attemptId))], { force: !req.body?.auto }, async (attemptIds) => {
      // بنقراهم تاني بعد القفل: ممكن يكونوا اتصحّحوا في اللحظة دي
      const answers = await prisma.studentAnswer.findMany({
        where: { id: { in: batch.map(ans => ans.id) }, attemptId: { in: attemptIds }, needsReview: true, reviewReason: { in: UNGRADED } },
        include: { question: true }
      });
      await gradeAndSave(await toEntries(answers), { exam });
      for (const attemptId of attemptIds) await refreshScore(attemptId);
    });

    const inBatch = { id: { in: batch.map(ans => ans.id) } };
    const left = await waiting();
    const [remaining, stuck, ungraded, overLimit] = await Promise.all([
      prisma.studentAnswer.count({ where: left }),
      prisma.studentAnswer.count({ where: { ...left, ...inBatch } }),
      prisma.studentAnswer.count({ where: { ...inBatch, needsReview: true, reviewReason: { in: UNGRADED } } }),
      prisma.studentAnswer.count({ where: { attempt: { examId: exam.id }, needsReview: true, reviewReason: REVIEW.LIMIT } })
    ]);
    // more: فيه لسه إجابات والدفعة دي اتحركت، فالصفحة تطلب اللي بعدها
    return res.json({ graded: batch.length - ungraded, remaining, overLimit, more: remaining > 0 && stuck < batch.length });
  } catch (err) {
    console.error('Grade pending answers error:', err);
    return res.status(500).json({ error: 'فشل تصحيح الإجابات. جرّب تاني.' });
  }
};

exports.updateExamSchedule = async (req, res) => {
  try {
    const { id } = req.params;
    const exam = await prisma.exam.findFirst({ where: { id, teacherId: req.user.id }, select: { id: true, startsAt: true, endsAt: true } });
    if (!exam) {
      return res.status(404).json({ error: 'الامتحان غير موجود' });
    }

    const data = {};
    if (req.body.endsAt !== undefined) data.endsAt = parseDeadline(req.body.endsAt);
    const endsAt = data.endsAt === undefined ? exam.endsAt : data.endsAt;
    if (req.body.startsAt !== undefined) {
      data.startsAt = parseStart(req.body.startsAt, endsAt);
      // طالب جوه الامتحان مايتقفلش عليه: لو عمل refresh مش هيعرف يرجع
      if (data.startsAt > new Date() && await prisma.examAttempt.count({ where: { examId: id } }) > 0) {
        return res.status(400).json({ error: 'فيه طلبة دخلوا الامتحان خلاص، فمش هينفع يتأجل.' });
      }
    } else if (data.endsAt) {
      parseStart(exam.startsAt, data.endsAt);
    }
    if (req.body.showAnswers !== undefined) {
      if (!Object.values(SHOW_ANSWERS).includes(req.body.showAnswers)) {
        return res.status(400).json({ error: 'اختيار ظهور الإجابات غير صالح' });
      }
      data.showAnswers = req.body.showAnswers;
    }

    const updated = await prisma.exam.update({
      where: { id },
      data,
      select: { id: true, startsAt: true, endsAt: true, showAnswers: true, durationMins: true }
    });
    return res.json({ exam: updated, answersVisibility: answersVisibility(updated) });
  } catch (err) {
    if (err instanceof ScheduleError) return res.status(400).json({ error: err.message });
    console.error('Update exam schedule error:', err);
    return res.status(500).json({ error: 'الموعد مااتحفظش. جرّب تاني.' });
  }
};

// تصدير النتائج إلى Excel شيك للمدرس
exports.exportToExcel = async (req, res) => {
  try {
    const { id } = req.params;
    const exam = await prisma.exam.findFirst({
      where: { id, teacherId: req.user.id },
      include: {
        attempts: {
          where: { isCompleted: true },
          orderBy: { score: 'desc' },
          include: {
            student: { select: { parentPhone: true } },
            answers: { where: { needsReview: true }, select: { needsReview: true, reviewReason: true } }
          }
        }
      }
    });

    if (!exam) {
      return res.status(404).json({ error: 'الامتحان غير موجود' });
    }

    const ExcelJS = require('exceljs'); // تقيلة، فبتتحمّل وقت الحاجة بس
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('كشف درجات الامتحان', {
      views: [{ rightToLeft: true }]
    });

    // العناوين
    sheet.columns = [
      { header: 'م', key: 'index', width: 6 },
      { header: 'اسم الطالب', key: 'name', width: 25 },
      { header: 'رقم ولي الأمر', key: 'parentPhone', width: 16 },
      { header: 'الدرجة', key: 'score', width: 12 },
      { header: 'الدرجة الكلية', key: 'total', width: 12 },
      { header: 'النسبة المئوية', key: 'percentage', width: 14 },
      { header: 'إجابات لسه ماتصحّحتش', key: 'ungraded', width: 22 },
      { header: 'مرات مغادرة الامتحان (شبهة غش)', key: 'cheat', width: 28 },
      { header: 'تاريخ ووقت التسليم', key: 'submittedAt', width: 22 }
    ];

    // تنسيق صف العناوين
    sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    sheet.getRow(1).fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF10B981' } // Emerald green
    };

    exam.attempts.forEach((att, idx) => {
      const percentage = exam.totalDegree > 0 ? Math.round((att.score / exam.totalDegree) * 100) : 0;
      sheet.addRow({
        index: idx + 1,
        name: att.studentName,
        parentPhone: att.student?.parentPhone || att.parentPhone || '-',
        score: att.score,
        total: exam.totalDegree,
        percentage: `${percentage}%`,
        ungraded: att.answers.filter(hasNoGrade).length || '-',
        cheat: att.tabSwitchCount > 0 ? `${att.tabSwitchCount} مرة` : 'التزام تام',
        submittedAt: att.submittedAt ? formatDateTime(att.submittedAt) : '-'
      });
    });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename=exam-${exam.id}-results.xlsx`);

    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    console.error('Export Excel error:', err);
    return res.status(500).json({ error: 'فشل تصدير ملف الإكسيل' });
  }
};

// تقرير ولي الأمر المباشر (رابط آمن بدون تسجيل دخول)
exports.getParentReport = async (req, res) => {
  try {
    const { attemptId } = req.params;
    const attempt = await prisma.examAttempt.findUnique({
      where: { id: attemptId },
      include: {
        exam: {
          include: {
            teacher: {
              select: { name: true, centerName: true, phone: true }
            }
          }
        },
        answers: {
          include: {
            question: {
              select: {
                questionIndex: true,
                correctAnswer: true,
                degree: true,
                explanation: true,
                text: true
              }
            }
          },
          orderBy: { question: { questionIndex: 'asc' } }
        }
      }
    });

    if (!attempt || !attempt.isCompleted) {
      return res.status(404).json({ error: 'تقرير الامتحان غير متاح أو لم يتم تسليمه بعد' });
    }

    const percentage = attempt.totalDegree > 0 ? Math.round((attempt.score / attempt.totalDegree) * 100) : 0;
    const grading = gradingState(attempt, attempt.answers);
    const isHonored = percentage >= 85 && grading.ungraded === 0;

    // قبل ميعاد الظهور بنخفي تفاصيل الأسئلة كلها، حتى الصح والغلط: إجابة الطالب الصح هي نفسها الحل
    const answers = answersVisibility(attempt.exam);

    return res.json({
      report: {
        attemptId: attempt.id,
        studentName: attempt.studentName,
        examTitle: attempt.exam.title,
        teacherName: attempt.exam.teacher.name,
        centerName: attempt.exam.teacher.centerName || 'سنتر تعليمي',
        score: attempt.score,
        totalDegree: attempt.totalDegree,
        percentage,
        tabSwitchCount: attempt.tabSwitchCount,
        submittedAt: attempt.submittedAt,
        isHonored,
        wrongCount: attempt.answers.filter(ans => !ans.isCorrect && !ans.needsReview).length,
        ...grading,
        answersHidden: !answers.visible,
        answersAt: answers.at,
        answers: !answers.visible ? [] : attempt.answers.map(ans => {
          let qDetails = null;
          try {
            if (ans.question?.text && ans.question.text.startsWith('{')) {
              qDetails = JSON.parse(ans.question.text);
            }
          } catch (e) {}

          return {
            questionIndex: ans.question?.questionIndex || 1,
            questionText: qDetails?.question || ans.question?.text || `السؤال ${ans.question?.questionIndex}`,
            questionType: qDetails?.type || 'MCQ',
            options: qDetails?.options || null,
            modelSteps: qDetails?.steps || qDetails?.modelAnswer || '',
            studentAnswer: ans.answerGiven,
            hasAnswerPhoto: Boolean(ans.answerImageUrl),
            correctAnswer: ans.question?.correctAnswer,
            isCorrect: ans.isCorrect,
            needsReview: ans.needsReview,
            ungraded: hasNoGrade(ans),
            degreeEarned: ans.degreeEarned,
            maxDegree: ans.question?.degree,
            explanation: ans.question?.explanation || ''
          };
        })
      }
    });
  } catch (err) {
    console.error('Parent report error:', err);
    return res.status(500).json({ error: 'فشل جلب تقرير ولي الأمر' });
  }
};

// رصد ورقة بابل شيت ورقية تم تصحيحها بالكاميرا أو المسح الضوئي (OMR Scanner API)
const VISION_ERRORS = {
  VISION_NOT_CONFIGURED: [503, 'خدمة قراءة الورق غير مفعّلة على الخادم. الورقة لم تُسجل.'],
  VISION_FAILED: [503, 'خدمة قراءة الورق مش متاحة دلوقتي. الورقة لم تُسجل، جرّب تاني بعد شوية.'],
  VISION_UNREADABLE: [422, 'الصورة مش واضحة كفاية لقراءة كل الأسئلة. الورقة لم تُسجل، صوّرها تاني في إضاءة كويسة والورقة كاملة في الإطار.'],
  VISION_WRONG_PAGE: [422, 'الصورة دي مش للصفحة المطلوبة. الورقة لم تُسجل، صوّر الصفحات بالترتيب.'],
  SHEET_NOT_FOUND: [422, 'مش لاقيين المربعات السودا الأربعة في الصورة. الورقة لم تُسجل، صوّرها تاني كلها من فوق. لو ورقتك مطبوعة من غير مربعات، اطبع ورقة جديدة من هنا.'],
  SHEET_CORNER_MISSING: [422, 'فيه مربع أسود من الأربعة مش ظاهر في الصورة. الورقة لم تُسجل، صوّرها تاني والأركان الأربعة باينة.'],
  SHEET_TOO_SMALL: [422, 'الورقة صغيرة في الصورة. الورقة لم تُسجل، قرّب الموبايل وصوّرها تاني.'],
  SHEET_UNREADABLE: [422, 'الصورة مهزوزة أو مش واضحة. الورقة لم تُسجل، ثبّت الموبايل وصوّرها تاني.'],
  SHEET_WRONG_EXAM: [422, 'الورقة دي بتاعة امتحان تاني. الورقة لم تُسجل، افتح امتحانها أو صوّر الورقة الصح.']
};

function parseSheetImage(image, fallbackMime) {
  const [, mime, data] = String(image).match(/^data:(.*?);base64,(.*)$/s) || [];
  return { imageBase64: data || String(image), imageMimeType: mime || fallbackMime };
}

// الورق اللي عليه المربعات السودا بيتقرا على السيرفر نفسه. القديم اللي من غيرها بيروح للذكاء الاصطناعي
async function readSheetPage(image, index, { examId, pages, fallbackMime }) {
  const { imageBase64, imageMimeType } = parseSheetImage(image, fallbackMime);
  try {
    return await readSheet(Buffer.from(imageBase64, 'base64'), ({ page, tag }) => {
      if (tag !== examTag(examId)) throw new SheetError('SHEET_WRONG_EXAM', 'sheet belongs to another exam');
      if (!pages[page - 1]) throw new SheetError('VISION_WRONG_PAGE', `page ${page} of ${pages.length}`);
      return pages[page - 1].to - pages[page - 1].from + 1;
    });
  } catch (err) {
    if (err.code !== 'SHEET_NOT_FOUND') throw err;
  }

  try {
    const { from, to } = pages[index];
    const read = await recognizeBubbleSheetWithVision({ imageBase64, imageMimeType, firstQuestion: from, lastQuestion: to });
    return { ...read, page: index + 1, model: normalizeModelCode(read.detectedModel), doubts: [], byAI: true };
  } catch (err) {
    // الأغلب إنها ورقة جديدة اتصوّرت ناقصة، فالأنفع للمعلم يصوّرها تاني
    if (err.code === 'VISION_NOT_CONFIGURED' || err.code === 'VISION_FAILED') throw new SheetError('SHEET_NOT_FOUND', err.message);
    throw err;
  }
}

// قراءة كل صفحات ورقة الطالب ودمجها كورقة واحدة
async function readSheetPages(images, { examId, questionsCount, fallbackMime }) {
  const pages = sheetPages(questionsCount);
  const reads = await Promise.all(images.map(async (image, i) => {
    try {
      return await readSheetPage(image, i, { examId, pages, fallbackMime });
    } catch (err) {
      err.page = i + 1;
      throw err;
    }
  }));

  // رقم الصفحة مطبوع في الشريط، فترتيب التصوير مش مهم. نفس الصفحة مرتين لأ
  const results = [];
  reads.forEach((read, i) => {
    if (results[read.page - 1]) {
      throw Object.assign(new SheetError('VISION_WRONG_PAGE', `page ${read.page} twice`), { page: i + 1 });
    }
    results[read.page - 1] = read;
  });

  const confidences = results.map(r => r.confidence ?? null).filter(c => c !== null);
  const digits = [...new Set(results.map(r => r.phoneDigits).filter(Boolean))];
  return {
    studentName: results.map(r => r.studentName).find(Boolean) || '',
    phone: results.map(r => r.phone).find(Boolean) || '',
    phoneDigits: digits.length === 1 ? digits[0] : '',
    nameImage: results.map(r => r.nameImage).find(Boolean) || null,
    detectedModels: [...new Set(results.map(r => r.model).filter(Boolean))],
    answers: results.flatMap(r => r.answers),
    doubts: results.flatMap((r, i) => r.doubts.map(q => pages[i].from + q - 1)),
    confidence: confidences.length > 0 ? Math.min(...confidences) : null,
    blankPages: results.flatMap((r, i) => (r.answers.every(a => !a) ? [i + 1] : [])),
    namesDiffer: digits.length > 1 || results.some(r => firstNamesDiffer(results[0].studentName, r.studentName)),
    byAI: results.some(r => r.byAI)
  };
}

// طلاب الامتحان اللي موبايلهم أو موبايل ولي أمرهم آخره الأرقام دي
async function findStudentsByDigits(exam, digits) {
  const examGroups = exam.groups.map(g => g.groupId);
  const endsWith = { endsWith: digits };
  return prisma.student.findMany({
    where: {
      status: 'APPROVED',
      group: { teacherId: exam.teacherId },
      ...(examGroups.length > 0 ? { groupId: { in: examGroups } } : {}),
      OR: [{ phone: endsWith }, { studentPhone: endsWith }, { parentPhone: endsWith }]
    },
    select: { name: true, parentPhone: true },
    orderBy: { name: 'asc' },
    take: 8
  });
}

// تسجيل نتيجة القراءة لقياس الدقة. فشل التسجيل لا يوقف التصحيح
async function logScanReading(data) {
  try {
    return (await prisma.scanReading.create({ data })).id;
  } catch (err) {
    console.error('Scan reading log failed:', err.message);
    return null;
  }
}

// المعلم راجع القراءة: نعد الإجابات اللي صلّحها
async function logScanReview({ readingId, teacherId, examId, answers }) {
  if (!readingId) return;
  try {
    const reading = await prisma.scanReading.findFirst({
      where: { id: String(readingId), teacherId, examId, outcome: 'PENDING' }
    });
    if (!reading || !Array.isArray(reading.answers)) return;
    await prisma.scanReading.update({
      where: { id: reading.id },
      data: {
        outcome: 'REVIEWED',
        correctedAnswers: reading.answers.filter((a, i) => (a || '') !== String(answers[i] || '').trim()).length
      }
    });
  } catch (err) {
    console.error('Scan review log failed:', err.message);
  }
}

/** نتايج متسجلة لنفس الطالب: نفس الاسم، ومفيش رقمين مختلفين يقولوا إنهم طالبين */
async function findSavedPapers(examId, name, phone) {
  const attempts = await prisma.examAttempt.findMany({
    where: { examId, isCompleted: true },
    select: { id: true, studentName: true, parentPhone: true, score: true, student: { select: { phone: true, studentPhone: true, parentPhone: true } } }
  });
  const mine = getPhoneVariants(phone);
  return attempts.filter(a => {
    if (normalizeArabicText(a.studentName) !== normalizeArabicText(name)) return false;
    const theirs = [a.parentPhone, a.student?.phone, a.student?.studentPhone, a.student?.parentPhone].flatMap(getPhoneVariants);
    return mine.length === 0 || theirs.length === 0 || mine.some(p => theirs.includes(p));
  });
}

/** ورقة مصحّحة لطالب. القديمة بتتشال والجديدة بتتسجل بإجاباتها مع بعض، يا كله يا بلاش */
const savePaper = (exam, { name, phone, score, answers, saved }) => prisma.$transaction(async (tx) => {
  if (saved.length > 0) await tx.examAttempt.deleteMany({ where: { id: { in: saved.map(a => a.id) } } });
  const created = await tx.examAttempt.create({
    data: {
      examId: exam.id, studentName: name, parentPhone: phone, score, totalDegree: exam.totalDegree,
      isCompleted: true, submittedAt: new Date(), tabSwitchCount: 0 // ورقي
    }
  });
  await tx.studentAnswer.createMany({ data: answers.map(a => ({ ...a, attemptId: created.id })) });
  return created;
});

// أقل من كده نطلب من المعلم يراجع القراءة قبل التسجيل
const MIN_SCAN_CONFIDENCE = 70;

exports.omrScanSubmit = async (req, res) => {
  try {
    const { id } = req.params;
    let { studentName, parentPhone, answers = [], modelCode = 'A', confirmed = false, replace = false, readingId, images, imageBase64, imageMimeType = 'image/jpeg' } = req.body;

    let paperModel = normalizeModelCode(modelCode);
    if (!paperModel) {
      return res.status(400).json({ error: 'نموذج الورقة غير صالح' });
    }

    if (req.file) {
      imageBase64 = req.file.buffer.toString('base64');
      imageMimeType = req.file.mimetype || 'image/jpeg';
    }

    const exam = await prisma.exam.findFirst({
      where: { id, teacherId: req.user.id },
      include: {
        questions: { orderBy: { questionIndex: 'asc' } },
        groups: { select: { groupId: true } }
      }
    });

    if (!exam) {
      return res.status(404).json({ error: 'الامتحان غير موجود' });
    }

    const questionsCount = exam.questions.length;
    let visionResult = null;
    let foundByDigits = false;

    // صورة لكل صفحة بالترتيب (imageBase64 للورق اللي صفحة واحدة)
    const sheetImages = Array.isArray(images) && images.length > 0 ? images : (imageBase64 ? [imageBase64] : []);
    const pagesCount = sheetPages(questionsCount).length;

    const scanLog = { teacherId: req.user.id, examId: exam.id, questionCount: questionsCount };

    // قراءة الصورة لو فيه صورة من الكاميرا
    if (sheetImages.length > 0) {
      if (sheetImages.length !== pagesCount) {
        return res.status(400).json({
          error: `ورقة الامتحان ده ${pagesCount} صفحات، ووصل ${sheetImages.length}. صوّر كل الصفحات بالترتيب. الورقة لم تُسجل.`,
          pagesCount
        });
      }

      const { paperLimit } = req.subscription;
      if (paperLimit !== null && await countPapersThisMonth(req.user.id) >= paperLimit) {
        return res.status(403).json({
          error: `خلّصت الورق المجاني بتاع الشهر ده (${paperLimit}). اختار باقة من صفحة «الاشتراك» علشان تكمّل تصحيح، أو استنى أول الشهر الجاي. الورقة لم تُسجل.`,
          paperLimitReached: true
        });
      }

      try {
        visionResult = await trackAI(
          { kind: AI_KIND.OMR, teacherId: req.user.id },
          () => readSheetPages(sheetImages, { examId: exam.id, questionsCount, fallbackMime: imageMimeType })
        );
      } catch (err) {
        const [status, error] = VISION_ERRORS[err.code] || VISION_ERRORS.VISION_FAILED;
        if (err.code !== 'VISION_NOT_CONFIGURED') {
          await logScanReading({ ...scanLog, outcome: status === 422 ? 'FAILED' : 'ERROR' });
        }
        return res.status(status).json({
          error: pagesCount > 1 && status === 422 ? `صفحة ${err.page}: ${error}` : error,
          scanFailed: true,
          failedPage: status === 422 ? err.page : null
        });
      }

      answers = visionResult.answers;
      if (!studentName || !studentName.trim()) studentName = visionResult.studentName;
      if (!parentPhone || !parentPhone.trim()) parentPhone = visionResult.phone;

      // قراءة مشكوك فيها: لا نسجل درجة قبل ما المعلم يراجعها
      const reasons = [];
      const nameReasons = []; // مالهاش علاقة بدقة قراءة الإجابات، فمابتتحسبش شك في القراءة
      let sameDigits = [];
      if (visionResult.byAI) {
        reasons.push('الورقة دي مش ظاهر فيها المربعات السودا، فقريناها بالذكاء الاصطناعي. قارن كل الإجابات بالورقة');
      } else if (visionResult.detectedModels.length === 1) {
        // النموذج مقري من الشريط المطبوع، فهو أصح من اختيار الشاشة
        [paperModel] = visionResult.detectedModels;
      }
      if (!studentName && visionResult.phoneDigits) {
        sameDigits = await findStudentsByDigits(exam, visionResult.phoneDigits);
        if (sameDigits.length === 1) {
          foundByDigits = true;
          studentName = sameDigits[0].name;
          if (!parentPhone) parentPhone = sameDigits[0].parentPhone;
          // غلطة في رقم واحد ممكن توقع على طالب تاني، وغالباً هيكون ورقته متسجلة
          if (await prisma.examAttempt.count({ where: { examId: exam.id, isCompleted: true, studentName } }) > 0) {
            nameReasons.push(`فيه نتيجة متسجلة باسم ${studentName} في الامتحان ده. اتأكد من الاسم في الصورة`);
          }
        }
      }
      if (!studentName && !visionResult.byAI) {
        nameReasons.push(sameDigits.length > 1
          ? 'فيه أكتر من طالب موبايله آخره نفس الأرقام. اختار صاحب الورقة'
          : 'مش عارفين صاحب الورقة من رقم الموبايل. اكتب اسمه من الصورة');
      }
      const detectedModel = visionResult.detectedModels.find(m => m !== paperModel);
      if (visionResult.detectedModels.length > 1) {
        reasons.push('صفحات الورقة مكتوب عليها نماذج مختلفة، اتأكد إنها لنفس الطالب');
      } else if (detectedModel) {
        reasons.push(`مكتوب على الورقة نموذج (${MODEL_LABELS[detectedModel]}) وانت مختار نموذج (${MODEL_LABELS[paperModel]})`);
      }
      if (visionResult.namesDiffer) {
        reasons.push('اسم الطالب مختلف بين الصفحات، اتأكد إنها لنفس الطالب');
      }
      if (answers.every(a => !a)) {
        reasons.push('مفيش أي تظليل مقروء في الورقة');
      } else if (visionResult.blankPages.length > 0) {
        reasons.push(`مفيش أي تظليل مقروء في صفحة ${visionResult.blankPages.join(' و')}`);
      } else if (visionResult.doubts.length > 0) {
        reasons.push(visionResult.doubts.length > 10
          ? `${visionResult.doubts.length} سؤال تظليلهم مش واضح، ومتعلّمين بالأصفر`
          : `راجع سؤال ${visionResult.doubts.join(' و')}: تظليل خفيف أو أكتر من دايرة`);
      } else if (visionResult.confidence !== null && visionResult.confidence < MIN_SCAN_CONFIDENCE) {
        reasons.push('الصورة مش واضحة كفاية');
      }
      if (studentName?.trim() && nameReasons.length === 0) {
        const [old] = await findSavedPapers(exam.id, studentName, parentPhone);
        if (old) nameReasons.push(`فيه نتيجة متسجلة باسم ${old.studentName} (${old.score} من ${exam.totalDegree}). لو دي نفس الورقة، قفل الشاشة دي وكمّل`);
      }
      const doubtful = reasons.length > 0;
      reasons.unshift(...nameReasons);
      const { pilotMode } = await getPlatformConfig();
      if (!doubtful && pilotMode) {
        reasons.push('فترة التجربة: قارن الإجابات بالورقة وصلّح أي غلط، علشان نقيس دقة القراءة');
      }
      if (reasons.length > 0) {
        return res.json({
          needsConfirmation: true,
          readingId: await logScanReading({ ...scanLog, outcome: 'PENDING', doubtful, answers }),
          reasons,
          reading: {
            studentName: studentName || '',
            parentPhone: parentPhone || '',
            modelCode: visionResult.detectedModels.length === 1 ? visionResult.detectedModels[0] : paperModel,
            answers,
            doubts: visionResult.doubts,
            nameImage: visionResult.nameImage,
            students: sameDigits.length > 1 ? sameDigits : []
          }
        });
      }
    } else if (!Array.isArray(answers) || answers.length !== questionsCount || (!confirmed && answers.every(a => !a))) {
      // بدون صورة لازم تيجي الإجابات كاملة، وإلا الورقة تتسجل صفر بالغلط
      return res.status(400).json({ error: 'صوّر ورقة الإجابة أو اختار صورتها الأول. الورقة لم تُسجل.' });
    }

    // الأسئلة بترتيب ورقة النموذج: إجابة رقم 1 في الورقة تخص أول سؤال في ترتيب النموذج
    const questions = questionsForModel(exam.questions, paperModel);
    const name = (studentName && studentName.trim()) 
      ? studentName.trim() 
      : (visionResult?.studentName || `طالب بابل شيت #${Math.floor(1000 + Math.random() * 9000)}`);
    const phone = (parentPhone && parentPhone.trim()) ? parentPhone.trim() : (visionResult?.phone || '');

    // نفس الطالب مرتين كان بيتحسب طالبين في المتوسط والكشف
    const saved = await findSavedPapers(exam.id, name, phone);
    if (saved.length > 0 && !replace) {
      return res.status(409).json({
        duplicate: true,
        error: `${saved[0].studentName} ليه نتيجة متسجلة في الامتحان ده (${saved[0].score} من ${exam.totalDegree}). الورقة لم تُسجل.`,
        studentName: saved[0].studentName,
        score: saved[0].score
      });
    }

    let score = 0;
    let onPaper = 0;
    const answersToCreate = [];
    const answersBreakdown = [];
    const bonus = await bonusQuestions(questions);

    questions.forEach((q, idx) => {
      // المقالي والأكمل إجابتهم مكتوبة على الورق، والماسح بيقرا الدواير بس: المدرس يحط درجتهم
      if (readQuestion(q).type !== 'MCQ' && bonus.has(q.id)) {
        score += q.degree;
        answersToCreate.push({ questionId: q.id, answerGiven: '', ...fullDegree(q) });
        answersBreakdown.push({
          questionIndex: idx + 1, originalIndex: q.questionIndex, studentAnswer: 'على الورقة', correctAnswer: q.correctAnswer,
          isCorrect: true, degreeEarned: q.degree, degree: q.degree
        });
        return;
      }
      if (readQuestion(q).type !== 'MCQ') {
        onPaper += 1;
        answersToCreate.push({ questionId: q.id, answerGiven: '', isCorrect: false, degreeEarned: 0, needsReview: true, reviewReason: REVIEW.ON_PAPER });
        answersBreakdown.push({ questionIndex: idx + 1, originalIndex: q.questionIndex, onPaper: true, degree: q.degree });
        return;
      }
      const studentAns = String(answers[idx] || '').trim();
      const isBonus = bonus.has(q.id);
      const normStudent = normalizeArabicText(studentAns);
      const normCorrect = normalizeArabicText(q.correctAnswer);
      const isCorrect = isBonus || Boolean(normStudent && normCorrect && (normStudent === normCorrect));
      const earned = isCorrect ? q.degree : 0;
      score += earned;

      answersToCreate.push({
        questionId: q.id,
        answerGiven: studentAns || 'فارغ',
        isCorrect,
        degreeEarned: earned,
        ...(isBonus ? { teacherFeedback: BONUS_NOTE } : {})
      });

      answersBreakdown.push({
        questionIndex: idx + 1, // رقم السؤال في ورقة الطالب
        originalIndex: q.questionIndex,
        studentAnswer: studentAns || 'فارغ',
        correctAnswer: q.correctAnswer,
        isCorrect,
        degreeEarned: earned,
        degree: q.degree
      });
    });

    score = Math.round(score * 100) / 100;

    const attempt = await savePaper(exam, { name, phone, score, answers: answersToCreate, saved });

    if (visionResult) {
      await logScanReading({ ...scanLog, outcome: 'AUTO', answers });
    } else {
      await logScanReview({ readingId, teacherId: req.user.id, examId: exam.id, answers });
    }

    const percentage = exam.totalDegree > 0 ? Math.round((score / exam.totalDegree) * 100) : 0;

    return res.status(201).json({
      message: `تم رصد وتصحيح ورقة (${name}) بنجاح! الدرجة: ${score} من ${exam.totalDegree} (${percentage}%) 🎯`,
      attempt: {
        id: attempt.id,
        studentName: name,
        parentPhone: phone,
        score,
        totalDegree: exam.totalDegree,
        percentage
      },
      answersBreakdown,
      onPaper,
      modelCode: paperModel,
      nameImage: foundByDigits ? visionResult.nameImage : null,
      isLiveAI: Boolean(visionResult?.byAI)
    });
  } catch (err) {
    console.error('OMR scan submit error:', err);
    return res.status(500).json({ error: 'فشل رصد ورقة البابل شيت' });
  }
};

// ==========================================================
// تصحيح الأسئلة المقالية بالذكاء الاصطناعي (AI Essay Grader & OCR)
// ==========================================================

exports.aiGradeEssay = async (req, res) => {
  try {
    if (!isAIConfigured()) {
      return res.status(503).json({ error: 'التصحيح بالذكاء الاصطناعي مش متفعّل على الموقع. صحّح الإجابة بنفسك.' });
    }
    const deadline = Date.now() + SUBMIT_GRADING_MS;
    let essay;
    let prepareRubric = async () => null;

    if (req.body.answerId) {
      // إجابة من امتحان: السؤال والإجابة والصورة من عندنا، مش من الصفحة
      const answer = await prisma.studentAnswer.findFirst({
        where: { id: String(req.body.answerId), attempt: { exam: { teacherId: req.user.id } } },
        include: { question: true, attempt: { include: { exam: true } } }
      });
      if (!answer) return res.status(404).json({ error: 'الإجابة دي مش موجودة' });

      const question = readQuestion(answer.question);
      const subject = answer.attempt.exam.title;
      if (question.type !== 'ESSAY') {
        // المقالي ليه رصيد في كل باقة، لكن مراجعة «أكمل» مالهاش حد، فهي للمدفوعة بس
        if (req.subscription.isFree) {
          return res.status(403).json({ error: 'مراجعة «أكمل» بالذكاء الاصطناعي في الباقات المدفوعة. اختار باقتك من صفحة «الاشتراك».', planRequired: true });
        }
        const figure = await readImage(question.figureUrl);
        const [graded] = await trackAI({ kind: AI_KIND.GRADE, teacherId: req.user.id }, () => gradeShortAnswers([{
          questionText: question.text, correctAnswer: question.key, studentAnswer: answer.answerGiven, figure
        }], { subject, deadline }));
        if (graded.reviewReason === REVIEW.UNAVAILABLE) return sendGradingUnavailable(res);
        const score = Math.round(graded.share * question.degree * 100) / 100;
        return res.json({ success: true, grading: toGradingReport({
          score, maxDegree: question.degree, needsReview: graded.needsReview, reviewReason: graded.reviewReason, transcription: answer.answerGiven,
          points: [{ requirement: 'الإجابة', marks: question.degree, awarded: score, note: graded.note }]
        }) });
      }
      const figure = await readImage(question.figureUrl);
      essay = {
        questionText: question.text, modelAnswer: question.modelAnswer, studentText: answer.answerGiven,
        image: await readImage(answer.answerImageUrl), figure, maxDegree: question.degree, subject, resultOnly: question.resultOnly
      };
      prepareRubric = async () => (await examRubrics(answer.attempt.exam.id, { subject, deadline }).catch(() => null))?.get(question.id);
    } else {
      const { questionText, modelAnswer, subject = 'عام', studentAnswer = '' } = req.body;
      const sheet = req.body.imageBase64 ? parseSheetImage(req.body.imageBase64, req.body.imageMimeType || 'image/jpeg') : null;
      const image = req.file
        ? { data: req.file.buffer, mimeType: req.file.mimetype || 'image/jpeg' }
        : sheet && { data: Buffer.from(sheet.imageBase64, 'base64'), mimeType: sheet.imageMimeType };
      if (!image && !String(studentAnswer || '').trim()) {
        return res.status(400).json({ error: 'اكتب إجابة الطالب أو صوّر ورقته الأول' });
      }
      essay = { questionText, modelAnswer, subject, studentText: studentAnswer, image, maxDegree: Math.max(0.25, parseFloat(req.body.maxDegree) || 5) };
    }

    const [usageId] = await reserveEssays(req.user.id, 1);
    if (!usageId) return sendEssayLimit(res, req.user.id);
    const [graded] = await trackEssays([usageId], async () => gradeEssays([{ ...essay, rubric: await prepareRubric() }], { subject: essay.subject, deadline }));
    if (graded.reviewReason === REVIEW.UNAVAILABLE) return sendGradingUnavailable(res);
    if (graded.graded === false) {
      return res.status(422).json({ error: 'الخط أو الصورة مش مقروءين كفاية، فمفيش درجة اتقترحت. صوّرها تاني في إضاءة أحسن.' });
    }
    return res.json({ success: true, grading: toGradingReport(graded) });
  } catch (err) {
    console.error('AI Essay Grading Error:', err);
    return res.status(500).json({ error: 'فشل تصحيح الإجابة. جرّب تاني.' });
  }
};

async function essayLimitMessage(teacherId) {
  const { limit, isTrial } = await getEssayQuota(teacherId);
  return isTrial
    ? `خلّصت تصحيح المقالي المتاح في التجربة (${limit}). صحّحها بنفسك، أو اختار باقة من صفحة «الاشتراك».`
    : `خلّصت حد تصحيح المقالي بتاع الشهر ده (${limit}). صحّحها بنفسك، أو اختار باقة أكبر من صفحة «الاشتراك». الحد بيتجدد أول كل شهر.`;
}

// ورقة كاملة بخط الإيد: رصيد الشهر وباقات الورق خلصوا
async function paperBalanceMessage(teacherId) {
  const { monthly } = await getPaperBalance(teacherId);
  return `رصيدك من تصحيح الورق خلص.${monthly.isTrial ? '' : ' رصيد الشهر بيتجدد أول كل شهر.'} زوّد ورق، أو اختار باقة من صفحة «الاشتراك».`;
}

const sendEssayLimit = async (res, teacherId) => res.status(403).json({ error: await essayLimitMessage(teacherId), essayLimitReached: true });

/**
 * صفحات بابل شيت مطبوعة من امتحان للمعلم ده: نفس شكل نتيجة gradePaper. null: دي مش ورقة بابل شيت من عندنا.
 * الدرجة للعرض بس. التسجيل في الامتحان من صفحته
 */
async function gradeOwnSheet(pages, teacherId) {
  const exams = await prisma.exam.findMany({
    where: { teacherId }, orderBy: { createdAt: 'desc' },
    select: { id: true, title: true, _count: { select: { questions: true } } }
  });
  let exam = null;
  const reads = [];
  for (const [i, page] of pages.entries()) {
    try {
      reads.push(await readSheet(page, ({ page: number, tag }) => {
        const found = exams.find(e => examTag(e.id) === tag && sheetPages(e._count.questions)[number - 1]);
        if (!found || (exam && exam.id !== found.id)) throw new SheetError('SHEET_WRONG_EXAM', 'sheet belongs to another exam');
        exam = found;
        const { from, to } = sheetPages(found._count.questions)[number - 1];
        return to - from + 1;
      }));
    } catch (err) {
      if (err.code === 'SHEET_NOT_FOUND' && i === 0) return null;
      throw err;
    }
  }

  const pagesCount = sheetPages(exam._count.questions).length;
  const model = reads[0].model;
  if (reads.length !== pagesCount || new Set(reads.map(r => r.page)).size !== pagesCount || reads.some(r => r.model !== model)) {
    throw Object.assign(new Error(`ورقة «${exam.title}» عدد صفحاتها ${pagesCount}. صوّر كل صفحة مرة واحدة، وكلهم من نفس النموذج.`), { status: 400 });
  }
  reads.sort((a, b) => a.page - b.page);
  const answers = reads.flatMap(r => r.answers);
  const doubts = new Set(reads.flatMap(r => r.doubts.map(q => (r.page - 1) * SHEET_PAGE_SIZE + q)));

  const rows = await prisma.question.findMany({ where: { examId: exam.id }, orderBy: { questionIndex: 'asc' } });
  const bonus = await bonusQuestions(rows);
  const items = questionsForModel(rows, model).map((row, i) => {
    const question = readQuestion(row);
    const isChoice = question.type === 'MCQ';
    const given = isChoice ? answers[i] : '';
    const named = (letter) => (question.details?.options?.[letter] ? `(${letter}) ${question.details.options[letter]}` : letter);
    const right = bonus.has(row.id) || (isChoice && Boolean(given) && normalizeArabicText(given) === normalizeArabicText(question.key));
    const reviewReason = bonus.has(row.id) ? null : !isChoice ? REVIEW.ON_PAPER : doubts.has(i + 1) ? 'تظليل خفيف أو أكتر من دايرة' : null;
    return {
      id: i + 1, questionId: row.id, answer: given || '', section: 1, sectionTitle: '', number: String(i + 1), type: question.type, text: question.text,
      studentAnswer: given && named(given), correctAnswer: isChoice ? named(question.key) : question.modelAnswer, note: '',
      degree: row.degree, awarded: right ? row.degree : 0, needsReview: Boolean(reviewReason), reviewReason
    };
  });
  const sum = (field) => Math.round(items.reduce((total, item) => total + item[field], 0) * 100) / 100;
  return {
    title: exam.title, studentName: '', items, score: sum('awarded'), maxDegree: sum('degree'), readOnce: false,
    bubbleSheet: { examId: exam.id, model: MODEL_LABELS[model] }
  };
}

// ورقة امتحان كاملة من صورتها. الورقة بتتحسب إجابة واحدة من رصيد المقالي، مهما كان عدد أسئلتها
const PAPER_MS = 150 * 1000;
const MAX_PAPER_PAGES = 4;
exports.aiGradePaper = async (req, res) => {
  try {
    if (!isAIConfigured()) {
      return res.status(503).json({ error: 'التصحيح بالذكاء الاصطناعي مش متفعّل على الموقع. صحّح الورقة بنفسك.' });
    }
    const deadline = Date.now() + PAPER_MS;
    const images = Array.isArray(req.body.images) ? req.body.images.filter(Boolean) : [];
    if (images.length === 0) return res.status(400).json({ error: 'صوّر ورقة الطالب أو ارفعها الأول' });
    if (images.length > MAX_PAPER_PAGES) return res.status(400).json({ error: `الورقة لحد ${MAX_PAPER_PAGES} صفحات في المرة.` });
    const pages = await Promise.all(images.map(image => preparePage(Buffer.from(parseSheetImage(image, 'image/jpeg').imageBase64, 'base64'))));
    // ورقة بابل شيت مطبوعة من امتحان على الموقع بتتصحّح بمفتاحه، من غير ذكاء اصطناعي
    const sheet = await gradeOwnSheet(pages, req.user.id);

    if (sheet) {
      const blocked = await countPrintedSheet(req, sheet);
      return blocked ? res.status(blocked.status).json({ error: blocked.error }) : res.json({ success: true, paper: sheet });
    }
    const [usageId] = await reserveEssays(req.user.id, 1, { usePack: true });
    if (!usageId) return res.status(403).json({ error: await paperBalanceMessage(req.user.id), balanceEmpty: true });
    const [paper] = await trackEssays([usageId], async () => {
      const graded = await gradePaper(pages, {
        teacherKey: String(req.body.modelAnswer || '').slice(0, 8000),
        defaultDegree: Math.min(100, Math.max(0.25, parseFloat(req.body.questionDegree) || 1)),
        deadline
      });
      return [{ ...graded, graded: graded.items.length > 0 }]; // false: بترجع لرصيده
    });
    if (!paper.graded) {
      return res.status(422).json({ error: 'مالقيناش أسئلة مقروءة في الصورة، فمفيش درجة اتحسبت. صوّر الورقة كاملة في إضاءة أحسن.' });
    }
    const { graded: _graded, ...data } = paper;
    return res.json({ success: true, paper: data });
  } catch (err) {
    if (sendFileError(res, err)) return undefined;
    if (err instanceof SheetError) {
      const [status, error] = VISION_ERRORS[err.code] || VISION_ERRORS.SHEET_UNREADABLE;
      return res.status(status).json({ error: error.replace('الورقة لم تُسجل، ', '').replace(' الورقة لم تُسجل.', '') });
    }
    console.error('AI Paper Grading Error:', err.message);
    return sendGradingUnavailable(res);
  }
};

// ==========================================================
// ورق فصل كامل على مرجع واحد: أسئلة الامتحان وإجاباتها المحفوظة
// ==========================================================

const paperExam = (req) => prisma.exam.findFirst({
  where: { id: req.params.id, teacherId: req.user.id },
  include: { questions: { orderBy: { questionIndex: 'asc' } }, groups: { select: { groupId: true } } }
});

const paperStudents = (exam) => {
  const examGroups = exam.groups.map(g => g.groupId);
  return prisma.student.findMany({
    where: { status: 'APPROVED', group: { teacherId: exam.teacherId }, ...(examGroups.length > 0 ? { groupId: { in: examGroups } } : {}) },
    select: { name: true, parentPhone: true }, orderBy: { name: 'asc' }
  });
};

// المرجع زي ما المدرس هيشوفه، وطلبة الامتحان علشان يختار منهم صاحب الورقة
exports.getPaperKey = async (req, res) => {
  try {
    const exam = await paperExam(req);
    if (!exam) return res.status(404).json({ error: 'الامتحان غير موجود' });
    return res.json({
      exam: { id: exam.id, title: exam.title, totalDegree: exam.totalDegree },
      resultOnly: exam.questions.map(readQuestion).some(q => q.resultOnly),
      questions: exam.questions.map(readQuestion).map(q => ({
        id: q.id, number: q.row.questionIndex, type: q.type, text: q.text, degree: q.degree,
        answer: q.type === 'MCQ' && q.details?.options?.[q.key] ? `(${q.key}) ${q.details.options[q.key]}` : q.modelAnswer
      })),
      students: await paperStudents(exam)
    });
  } catch (err) {
    console.error('Paper key error:', err);
    return res.status(500).json({ error: 'المرجع مااتفتحش. جرّب تاني.' });
  }
};

// ورق طالب أو كذا طالب على المرجع. مابيتسجلش هنا: المدرس يراجعه الأول.
// { papers: [[صور طالب]] } بيرجع لكل ورقة نتيجتها أو { error }. و{ images } ورقة واحدة
const MAX_PAPERS_TOGETHER = 4;
const paperError = (error, status = 422) => ({ error, status });

/** البابل شيت المطبوع مابيتخصمش من رصيد خط الإيد. ليه حد شهري في المجانية بس. بيرجّع خطأ لو الحد خلص */
async function countPrintedSheet(req, sheet) {
  const { paperLimit } = req.subscription;
  if (paperLimit !== null && await countPapersThisMonth(req.user.id) >= paperLimit) {
    return paperError(`خلّصت ورق البابل شيت المجاني بتاع الشهر ده (${paperLimit}). اختار باقة من صفحة «الاشتراك» علشان تكمّل تصحيح.`, 403);
  }
  await logScanReading({ teacherId: req.user.id, examId: sheet.bubbleSheet.examId, questionCount: sheet.items.length, outcome: 'AUTO', answers: sheet.items.map(item => item.answer) });
  return null;
}

/** بابل شيت مطبوع من الموقع: من غير ذكاء اصطناعي. null: ورقة عادية */
async function readPrintedSheet(pages, exam, req) {
  let sheet;
  try {
    sheet = await gradeOwnSheet(pages, req.user.id);
  } catch (err) {
    if (err.status === 400) return paperError(err.message, 400);
    if (!(err instanceof SheetError)) throw err;
    const [status, error] = VISION_ERRORS[err.code] || VISION_ERRORS.SHEET_UNREADABLE;
    return paperError(error.replace('الورقة لم تُسجل، ', '').replace(' الورقة لم تُسجل.', ''), status);
  }
  if (!sheet) return null;
  if (sheet.bubbleSheet.examId !== exam.id) return paperError(`دي ورقة امتحان «${sheet.title}»، مش الامتحان ده.`);
  const blocked = await countPrintedSheet(req, sheet);
  if (blocked) return blocked;
  return { studentName: '', match: null, items: sheet.items, weakRead: false, printed: true };
}

async function gradeHandwritten(papers, exam, { teacherId, deadline }) {
  const usageIds = await reserveEssays(teacherId, papers.length, { usePack: true });
  const covered = papers.slice(0, usageIds.length);
  let graded = [];
  if (covered.length > 0) {
    const questions = exam.questions.map(readQuestion);
    const [recall, bonus, students] = await Promise.all([loadAnswerMemory(teacherId, questions), bonusQuestions(exam.questions), paperStudents(exam)]);
    const results = await trackEssays(usageIds, async () => {
      // توزيع درجات المقالي بيتعمل مرة واحدة للامتحان ويتحفظ، علشان كل الورق بنفس الميزان
      const rubrics = questions.some(q => q.type === 'ESSAY')
        ? await examRubrics(exam.id, { subject: exam.title, deadline: Date.now() + 40 * 1000 }).catch(err => {
          console.error('Rubrics not ready:', err.message);
          return new Map();
        }) : new Map();
      const read = await gradeWithKey(covered, questions, { rubrics, recall, deadline });
      return read.map(paper => ({ ...paper, graded: Boolean(paper?.items.length) })); // false: بترجع لرصيده
    });
    graded = results.map((paper) => {
      if (!paper.items) return paperError('الورقة دي ماتقرتش. جرّب تاني.', 503);
      if (!paper.graded) return paperError('أغلب أسئلة الامتحان ده مش ظاهرة في الصورة. اتأكد إنها ورقة نفس الامتحان، وإن كل صفحاتها متصوّرة.');
      return {
        studentName: paper.studentName, match: paper.studentName ? pickByName(students, paper.studentName) : null, weakRead: paper.weakRead,
        items: paper.items.map((item, i) => ({
          id: i + 1, number: String(exam.questions[i].questionIndex), section: 1, sectionTitle: '', ...item,
          ...(bonus.has(item.questionId) ? { awarded: item.degree, needsReview: false, reviewReason: null } : {})
        }))
      };
    });
  }
  if (covered.length === papers.length) return graded;
  const limit = { ...paperError(await paperBalanceMessage(teacherId), 403), balanceEmpty: true };
  return papers.map((_, i) => graded[i] || limit);
}

exports.gradeKeyedPaper = async (req, res) => {
  try {
    const deadline = Date.now() + PAPER_MS;
    const together = Array.isArray(req.body.papers);
    const papers = (together ? req.body.papers : [req.body.images]).map(images => (Array.isArray(images) ? images.filter(Boolean) : []));
    if (papers.length === 0 || papers.some(images => images.length === 0)) return res.status(400).json({ error: 'صوّر ورقة الطالب أو ارفعها الأول' });
    if (papers.length > MAX_PAPERS_TOGETHER) return res.status(400).json({ error: `لحد ${MAX_PAPERS_TOGETHER} ورقات في الطلب.` });
    if (papers.some(images => images.length > MAX_PAPER_PAGES)) return res.status(400).json({ error: `الورقة لحد ${MAX_PAPER_PAGES} صفحات في المرة.` });
    const exam = await paperExam(req);
    if (!exam) return res.status(404).json({ error: 'الامتحان غير موجود' });

    const pages = await Promise.all(papers.map(images => Promise.all(images.map(image => preparePage(Buffer.from(parseSheetImage(image, 'image/jpeg').imageBase64, 'base64'))))));
    const results = [];
    for (const paper of pages) results.push(await readPrintedSheet(paper, exam, req)); // بالترتيب، علشان حد الورق المجاني يتحسب صح
    const written = pages.map((_, i) => i).filter(i => !results[i]);
    if (written.length > 0) {
      const graded = !isAIConfigured()
        ? written.map(() => paperError('قراءة خط الإيد مش متفعّلة على الموقع. صحّح الورقة بنفسك.', 503))
        : await gradeHandwritten(written.map(i => pages[i]), exam, { teacherId: req.user.id, deadline });
      written.forEach((i, k) => { results[i] = graded[k]; });
    }
    if (together) return res.json({ papers: results });
    const [paper] = results;
    return paper.error ? res.status(paper.status).json({ error: paper.error }) : res.json({ paper });
  } catch (err) {
    if (sendFileError(res, err)) return undefined;
    console.error('Keyed paper error:', err.message);
    return sendGradingUnavailable(res);
  }
};

// ميزان الفصل: الناتج الصح من غير خطوات ياخد الدرجة كاملة ولا درجة الناتج بس. محفوظ مع أسئلة الامتحان
exports.setGradingRule = async (req, res) => {
  try {
    if (typeof req.body.resultOnly !== 'boolean') return res.status(400).json({ error: 'اختار طريقة التصحيح الأول' });
    const exam = await paperExam(req);
    if (!exam) return res.status(404).json({ error: 'الامتحان غير موجود' });
    await prisma.$transaction(exam.questions.map(readQuestion).filter(q => q.type === 'ESSAY').map(q => prisma.question.update({
      where: { id: q.id }, data: { text: JSON.stringify({ ...q.details, resultOnly: req.body.resultOnly }) }
    })));
    return res.json({ resultOnly: req.body.resultOnly });
  } catch (err) {
    console.error('Grading rule error:', err);
    return res.status(500).json({ error: 'الاختيار مااتحفظش. جرّب تاني.' });
  }
};

exports.getPaperAccuracy = async (req, res) => {
  try {
    return res.json(await paperAccuracy({ teacherId: req.user.id }));
  } catch (err) {
    console.error('Paper accuracy error:', err);
    return res.status(500).json({ error: 'أرقام الدقة مااتحمّلتش.' });
  }
};

// تسجيل ورقة راجعها المدرس: { studentName, parentPhone, replace, answers: [{ questionId, answer, awarded, needsReview, reviewReason, note, suggested, flagged }], images }
// suggested وflagged: اقتراح التصحيح التلقائي قبل ما المدرس يعدّل، لعدّاد الدقة
exports.saveKeyedPaper = async (req, res) => {
  try {
    const { answers, replace = false } = req.body;
    const name = String(req.body.studentName || '').trim().slice(0, 120);
    const phone = String(req.body.parentPhone || '').trim().slice(0, 30);
    if (!name) return res.status(400).json({ error: 'اكتب اسم الطالب الأول' });
    const exam = await paperExam(req);
    if (!exam) return res.status(404).json({ error: 'الامتحان غير موجود' });
    const byId = new Map((Array.isArray(answers) ? answers : []).map(a => [a?.questionId, a]));
    // سؤال اتضاف أو اتغيّر بعد التصحيح: ناقص هنا، وتسجيله صفر يظلم الطالب
    if (byId.size !== exam.questions.length || exam.questions.some(q => !Number.isFinite(byId.get(q.id)?.awarded))) {
      return res.status(400).json({ error: 'الورقة ناقصها درجات أسئلة. صحّحها تاني وسجّلها.' });
    }

    const saved = await findSavedPapers(exam.id, name, phone);
    if (saved.length > 0 && !replace) {
      return res.status(409).json({ duplicate: true, error: `${saved[0].studentName} ليه نتيجة متسجلة في الامتحان ده (${saved[0].score} من ${exam.totalDegree}).` });
    }
    const rows = exam.questions.map(q => {
      const given = byId.get(q.id);
      const degreeEarned = Math.min(q.degree, Math.max(0, Math.round(given.awarded * 100) / 100));
      const needsReview = Boolean(given.needsReview);
      return {
        questionId: q.id, answerGiven: String(given.answer || '').slice(0, 8000) || 'فارغ', degreeEarned,
        isCorrect: readQuestion(q).type === 'ESSAY' ? degreeEarned >= q.degree * 0.5 : degreeEarned >= q.degree,
        needsReview, reviewReason: needsReview ? String(given.reviewReason || REVIEW.UNSURE).slice(0, 300) : null,
        aiFeedback: String(given.note || '').slice(0, 1000) || null
      };
    });
    const pages = (Array.isArray(req.body.images) ? req.body.images.filter(Boolean).slice(0, MAX_PAPER_PAGES) : [])
      .map(image => Buffer.from(parseSheetImage(image, 'image/jpeg').imageBase64, 'base64'));
    const attempt = await savePaper(exam, { name, phone, score: sumDegrees(rows), answers: rows, saved });
    // الدرجة أهم من الصورة: لو الصور ماتحفظتش الدرجة بتفضل، والمدرس بيعرف
    const photosSaved = pages.length === 0 || await savePaperPhotos(attempt.id, pages).then(() => true, err => {
      console.error('Paper photos not saved:', err.message);
      return false;
    });
    await logPaper({
      teacherId: req.user.id, examId: exam.id, attemptId: attempt.id, replaced: saved.map(old => old.id),
      items: exam.questions.map((q, i) => ({ q, given: byId.get(q.id), row: rows[i] }))
        .filter(({ given }) => Number.isFinite(given.suggested))
        .map(({ q, given, row }) => ({
          id: q.id, type: readQuestion(q).type, ai: given.suggested, final: row.degreeEarned, flagged: Boolean(given.flagged), open: row.needsReview
        }))
    });
    return res.status(201).json({ photosSaved, attempt: { id: attempt.id, studentName: name, score: attempt.score, totalDegree: exam.totalDegree } });
  } catch (err) {
    if (sendFileError(res, err)) return undefined;
    console.error('Save keyed paper error:', err);
    return res.status(500).json({ error: 'الدرجة مااتسجلتش. جرّب تاني.' });
  }
};

const sendGradingUnavailable = (res) => res.status(503).json({ error: 'التصحيح بالذكاء الاصطناعي مش متاح دلوقتي، ومفيش درجة اتحسبت. جرّب تاني بعد شوية.' });

function toGradingReport(graded) {
  const { score, maxDegree, points } = graded;
  const percentage = maxDegree > 0 ? Math.round((score / maxDegree) * 100) : 0;
  return {
    score, maxDegree, percentage, points,
    needsReview: graded.needsReview, reviewReason: graded.reviewReason,
    verdict: score >= maxDegree ? 'إجابة كاملة' : score > 0 ? 'إجابة ناقصة' : 'الإجابة مش صح',
    extractedText: graded.transcription || '',
    strengths: points.filter(p => p.awarded >= p.marks).map(p => `${p.requirement} (${p.awarded} من ${p.marks})`),
    missedPoints: points.filter(p => p.awarded < p.marks).map(p => `${p.requirement} (${p.awarded} من ${p.marks})${p.note ? `: ${p.note}` : ''}`),
    note: essayNote(graded)
  };
}

// مراجعة إجابات المدرس قبل النشر: مفتاح غلط بيظلم كل الطلبة مرة واحدة
const MAX_KEY_QUESTIONS = 60;
exports.aiCheckKey = async (req, res) => {
  try {
    if (!isAIConfigured()) {
      return res.status(503).json({ error: 'مراجعة الإجابات مش متفعّلة على الموقع. راجعها بنفسك.' });
    }
    const questions = Array.isArray(req.body.questions) ? req.body.questions : [];
    if (questions.length === 0) return res.status(400).json({ error: 'اكتب الأسئلة الأول' });
    if (questions.length > MAX_KEY_QUESTIONS) return res.status(400).json({ error: `المراجعة لحد ${MAX_KEY_QUESTIONS} سؤال في المرة.` });

    const prepared = await Promise.all(questions.map(async (q) => ({
      type: ['MCQ', 'FILL_BLANK', 'ESSAY'].includes(q?.type) ? q.type : 'MCQ',
      text: String(q?.text || ''), options: q?.options || null,
      correctAnswer: String(q?.correctAnswer || ''), steps: String(q?.steps || ''),
      // رسومات المدرس وهو بيكتب الامتحان بتيجي مع الطلب نفسه
      figure: String(q?.imageUrl || '').startsWith('data:image/') ? await readImage(q.imageUrl) : null
    })));
    const { issues, unsure } = await trackAI({ kind: AI_KIND.EXTRACT, teacherId: req.user.id }, () => checkAnswerKey(prepared, {
      subject: String(req.body.subject || ''), deadline: Date.now() + SUBMIT_GRADING_MS
    }));
    return res.json({ checked: prepared.length, issues, unsure });
  } catch (err) {
    console.error('Answer key check error:', err.message);
    return res.status(503).json({ error: 'مقدرناش نراجع الإجابات دلوقتي. راجعها بنفسك أو جرّب تاني.' });
  }
};

// ==========================================================
// استخراج الأسئلة ومفاتيح الحل من ورقة الامتحان بالذكاء الاصطناعي (AI Paper Digitizer)
// ==========================================================
// صفحة واحدة في كل طلب: الموقع بيبعت باقي الصفحات لوحده ويجمّعهم
const EXTRACT_MS = 150 * 1000;
exports.aiExtractQuestions = async (req, res) => {
  try {
    if (!isAIConfigured()) {
      return res.status(503).json({ error: 'قراءة الأسئلة من الصورة مش متفعّلة على الموقع. اكتب الأسئلة بإيدك.' });
    }
    const sheet = req.body.imageBase64 ? parseSheetImage(req.body.imageBase64, req.body.imageMimeType || 'image/jpeg') : null;
    const image = req.file?.buffer || (sheet && Buffer.from(sheet.imageBase64, 'base64'));
    if (!image?.length) return res.status(400).json({ error: 'صوّر ورقة الامتحان أو ارفعها الأول' });

    const data = await trackAI({ kind: AI_KIND.EXTRACT, teacherId: req.user.id }, () => extractQuestions(image, { deadline: Date.now() + EXTRACT_MS }));
    // الأسئلة اللي عند المدرس قبل كده بتاخد إجابته المعتمدة
    data.questions = await fillKnownAnswers(req.user.id, data.questions).catch(err => {
      console.error('Known answers not loaded:', err.message);
      return data.questions;
    });
    return res.json({ success: true, data });
  } catch (err) {
    console.error('AI Extract Questions Error:', err.message);
    if (/unsupported image|Input (buffer|file)|corrupt/i.test(err.message)) {
      return res.status(400).json({ error: 'مقدرناش نفتح الصورة. جرّب صورة JPG أو PNG.' });
    }
    if (/\b429\b/.test(err.message)) {
      return res.status(503).json({ error: 'قراءة الأسئلة عليها ضغط دلوقتي. استنى دقيقة وجرّب تاني.' });
    }
    return res.status(503).json({ error: 'مقدرناش نقرا الصفحة دلوقتي. جرّب تاني، أو صوّرها في إضاءة أحسن.' });
  }
};

// ==========================================================
// اعتماد وتعديل درجة إجابة الطالب وسؤاله المقالي بواسطة المعلم
// ==========================================================
exports.updateStudentAnswerGrade = async (req, res) => {
  try {
    const { attemptId, answerId } = req.params;
    const { degreeEarned, teacherFeedback, isCorrect } = req.body;

    const attempt = await prisma.examAttempt.findUnique({
      where: { id: attemptId },
      include: {
        exam: true,
        answers: { include: { question: { select: { degree: true } } } }
      }
    });

    if (!attempt) {
      return res.status(404).json({ error: 'المحاولة غير موجودة' });
    }

    if (attempt.exam.teacherId !== req.user.id && req.user.role !== 'SUPER_ADMIN') {
      return res.status(403).json({ error: 'غير مصرح بتعديل درجات هذا الامتحان' });
    }

    const targetAnswer = attempt.answers.find(a => a.id === answerId);
    if (!targetAnswer) {
      return res.status(404).json({ error: 'إجابة السؤال غير موجودة' });
    }

    const newDegree = Number(degreeEarned);
    const maxDegree = targetAnswer.question.degree;
    if (degreeEarned === null || degreeEarned === '' || !Number.isFinite(newDegree) || newDegree < 0 || newDegree > maxDegree) {
      return res.status(400).json({ error: `الدرجة لازم تكون من 0 لـ ${maxDegree}` });
    }
    const updatedIsCorrect = isCorrect !== undefined ? isCorrect : (newDegree > 0);

    const updatedAnswer = await prisma.studentAnswer.update({
      where: { id: answerId },
      data: {
        degreeEarned: newDegree,
        isCorrect: updatedIsCorrect,
        teacherFeedback: teacherFeedback !== undefined ? teacherFeedback : targetAnswer.teacherFeedback,
        needsReview: false,
        // الرد على طلب المراجعة بيتسجل لو الطالب طلب فعلاً
        ...(targetAnswer.appealStatus === 'PENDING' && {
          appealStatus: req.body.appealStatus === 'REJECTED' ? 'REJECTED' : 'APPROVED',
          appealResolvedAt: new Date()
        })
      }
    });

    const newTotalScore = await refreshScore(attemptId);
    await logDecisions(attempt.examId, [{ attemptId, questionId: targetAnswer.questionId, final: newDegree }]);

    return res.json({
      success: true,
      message: 'تم اعتماد وتحديث درجة السؤال ومجموع الامتحان بنجاح! 🎓',
      updatedAnswer,
      newTotalScore
    });
  } catch (err) {
    console.error('Update student answer grade error:', err);
    return res.status(500).json({ error: 'فشل تحديث درجة الإجابة' });
  }
};

// ==========================================================
// معالجة الشذوذ الإحصائي: منح درجة سؤال كاملة لجميع الطلاب بضغطة واحدة
// ==========================================================
// تعديل سؤال بعد النشر، والدرجات بتتحسب من جديد
exports.updateQuestion = async (req, res) => {
  try {
    const result = await editQuestion({ examId: req.params.id, questionId: req.params.questionId, teacherId: req.user.id, body: req.body || {} });
    return res.json({ success: true, ...result });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    if (sendFileError(res, err)) return;
    console.error('Update question error:', err);
    return res.status(500).json({ error: 'السؤال مااتحفظش. جرّب تاني.' });
  }
};

exports.distributeQuestionFullDegree = async (req, res) => {
  try {
    const { id, questionId } = req.params;
    const exam = await prisma.exam.findFirst({
      where: { id, teacherId: req.user.id },
      include: { attempts: true }
    });

    if (!exam) {
      return res.status(404).json({ error: 'الامتحان غير موجود' });
    }

    const question = await prisma.question.findUnique({
      where: { id: questionId }
    });

    if (!question) {
      return res.status(404).json({ error: 'السؤال غير موجود' });
    }

    // منح الدرجة كاملة لجميع إجابات الطلاب لهذا السؤال
    await prisma.studentAnswer.updateMany({
      where: {
        questionId,
        attempt: { examId: id }
      },
      data: fullDegree(question)
    });

    // تحديث المجموع الكلي لكافة محاولات الامتحان
    const attempts = await prisma.examAttempt.findMany({
      where: { examId: id },
      select: { id: true }
    });

    for (const att of attempts) {
      await refreshScore(att.id);
    }

    return res.json({
      success: true,
      message: `تم منح درجة السؤال رقم (${question.questionIndex}) كاملة لجميع الطلاب بنجاح! تم تحديث كشوف الدرجات فوراً. 🎉`
    });
  } catch (err) {
    console.error('Distribute question degree error:', err);
    return res.status(500).json({ error: 'فشل توزيع درجة السؤال' });
  }
};

// ==========================================================
// تكرار الامتحان (Duplicate / Clone Exam) وإسناده لمجموعات بمواعيد مختلفة
// ==========================================================
const COPIED_EXAM = {
  groups: { include: { group: true } },
  accessCodes: true,
  _count: { select: { questions: true, attempts: { where: { isCompleted: true } } } }
};
const sendCopied = (res, exam) => {
  const code = exam.accessCodes[0]?.code;
  return res.status(201).json({
    success: true,
    message: `تم تكرار الامتحان بنجاح بعنوان "${exam.title}" وتوليد كود دخول جديد: ${code}`,
    exam,
    code
  });
};

exports.duplicateExam = async (req, res) => {
  const requestId = readRequestId(req.body?.requestId);
  try {
    const made = await alreadyMade(requestId, req.user.id, COPIED_EXAM);
    if (made) return sendCopied(res, made);

    const { id } = req.params;
    const { title, groupIds, startsAt, endsAt, durationMins } = req.body;

    const sourceExam = await prisma.exam.findFirst({
      where: { id, teacherId: req.user.id },
      include: {
        questions: {
          orderBy: { questionIndex: 'asc' }
        },
        groups: true
      }
    });

    if (!sourceExam) {
      return res.status(404).json({ error: 'الامتحان الأصلي المراد نسخه غير موجود' });
    }

    // تحديد المجموعات المستهدفة
    let targetGroupIds = [];
    if (Array.isArray(groupIds) && groupIds.length > 0) {
      targetGroupIds = await ownGroupIds(req.user.id, groupIds);
      if (targetGroupIds.length === 0) return res.status(400).json({ error: 'اختار مجموعة من مجموعاتك' });
    } else {
      targetGroupIds = sourceExam.groups.map(g => g.groupId);
    }

    const newTitle = (title && title.trim()) ? title.trim() : `${sourceExam.title} (نسخة)`;
    const newDuration = durationMins ? parseInt(durationMins) : sourceExam.durationMins;

    // توليد كود دخول فريد جديد
    let newCode;
    let codeExists = true;
    while (codeExists) {
      newCode = 'EXAM-' + Math.floor(100000 + Math.random() * 900000);
      const found = await prisma.accessCode.findUnique({ where: { code: newCode } });
      if (!found) codeExists = false;
    }

    // إنشاء الامتحان المنسوخ
    const duplicatedExam = await prisma.exam.create({
      data: {
        id: requestId,
        teacherId: req.user.id,
        title: newTitle,
        type: sourceExam.type,
        pdfUrl: sourceExam.pdfUrl,
        durationMins: newDuration,
        // المواعيد بتتبعت من شاشة التكرار. الفاضي يعني من غير موعد، مش موعد الامتحان القديم
        startsAt: parseStart(startsAt, endsAt),
        endsAt: parseDeadline(endsAt),
        showAnswers: sourceExam.showAnswers === SHOW_ANSWERS.MANUAL_SHOWN ? SHOW_ANSWERS.MANUAL : sourceExam.showAnswers,
        totalDegree: sourceExam.totalDegree,
        passScore: sourceExam.passScore,
        groups: {
          create: targetGroupIds.map(gId => ({ groupId: gId }))
        },
        accessCodes: {
          create: [{ code: newCode, studentName: GENERAL_CODE_NAME }]
        },
        questions: {
          create: sourceExam.questions.map(q => ({
            questionIndex: q.questionIndex,
            text: q.text,
            correctAnswer: q.correctAnswer,
            degree: q.degree,
            explanation: q.explanation
          }))
        }
      },
      include: COPIED_EXAM
    });

    return sendCopied(res, duplicatedExam);
  } catch (err) {
    if (err instanceof ScheduleError) return res.status(400).json({ error: err.message });
    if (isRepeated(err)) {
      const made = await alreadyMade(requestId, req.user.id, COPIED_EXAM).catch(() => null);
      if (made) return sendCopied(res, made);
    }
    console.error('Duplicate exam error:', err);
    return res.status(500).json({ error: 'فشل تكرار الامتحان. جرّب تاني.' });
  }
};

