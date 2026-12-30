const prisma = require('../prisma');
const { generalCodeWhere, ensureGeneralCode } = require('../utils/accessCodes');
const { isEntryClosed, answersVisibility, isInProgress } = require('../utils/examSchedule');
const { hasNoGrade, gradingState } = require('../utils/gradingState');
const { findMemberships, findOwnAttempts } = require('../utils/studentIdentity');
const { reviewItem } = require('../utils/answerReview');
const { 
  generateAIExplanation, 
  updateApiKeyConfig, 
  getAIConfigStatus 
} = require('../services/aiTutorService');
const { askTutor } = require('../services/studentTutor');
const { findSavedQuestion, replyFromSaved } = require('../services/studentMemory');

function cleanPhone(phone) {
  if (!phone) return '';
  let cleaned = String(phone).replace(/[^0-9]/g, '');
  if (cleaned.startsWith('20') && cleaned.length === 12) {
    cleaned = '0' + cleaned.substring(2);
  } else if (cleaned.startsWith('0020') && cleaned.length === 14) {
    cleaned = '0' + cleaned.substring(4);
  }
  return cleaned;
}

const { getPlatformConfig } = require('../utils/platformConfig');
const { AI_KIND, trackAI, remainingStudentAI } = require('../utils/aiUsage');
const { isOnFreePlan } = require('../utils/subscription');
const { feeOf } = require('../utils/studentFee');

// الخدمة ماردتش: الطالب يعرف كده بوضوح، ومايوصلوش كلام جاهز على إنه شرح لسؤاله
const TUTOR_DOWN = 'مستر كَنترول مش قادر يرد دلوقتي. جرّب تاني بعد شوية، أو اسأل مدرسك.';

// حد الشرح والشات الشهري لكل طالب، من إعدادات المنصة
async function checkStudentAI(studentId) {
  const [{ aiMonthlyLimit }, student] = await Promise.all([
    getPlatformConfig(),
    prisma.student.findUnique({
      where: { id: studentId },
      select: { group: { select: { teacher: { select: { id: true, subscriptionStatus: true, subscriptionExpiresAt: true } } } } }
    })
  ]);
  const teacher = student?.group?.teacher;
  if (aiMonthlyLimit === 0 || (teacher && isOnFreePlan(teacher))) {
    return { allowed: false, closed: true, message: 'الشرح بالذكاء الاصطناعي مش متاح دلوقتي. اسأل مدرسك عن السؤال.' };
  }
  const remaining = await remainingStudentAI(studentId, aiMonthlyLimit);
  if (remaining === 0) {
    return { allowed: false, message: `خلّصت الـ ${aiMonthlyLimit} شرح المتاحين ليك الشهر ده. هيتجددوا أول الشهر الجاي.` };
  }
  return { allowed: true, remaining, teacherId: teacher?.id || null };
}

const EXAM_OPEN = 'مستر كَنترول مقفول وإنت جوه امتحان. سلّم الامتحان وارجع اسأله.';

// الشرح والشات بيتقفلوا طول ما الطالب جوه امتحان، من أي جهاز أو تبويب
async function isInsideExam(studentId) {
  const student = await prisma.student.findUnique({ where: { id: studentId }, include: { group: true } });
  if (!student) return false;
  const open = await findOwnAttempts(student, await findMemberships(student, { group: true }), {
    unfinished: true,
    include: { exam: { select: { teacherId: true, durationMins: true, endsAt: true } } }
  });
  return open.some(attempt => isInProgress(attempt, attempt.exam));
}

// Rate limiting & quota map for student AI interactions (Tutor Chat & Explanations)
const studentAIRateLimits = new Map();

function checkAndIncrementAIQuota(identifier, maxPerDay = 30) {
  const now = Date.now();
  const todayStr = new Date().toISOString().split('T')[0];
  const record = studentAIRateLimits.get(identifier) || { count: 0, date: todayStr, lastRequest: 0 };

  if (record.date !== todayStr) {
    record.count = 0;
    record.date = todayStr;
  }

  // فحص سرعة الإرسال (حد أدنى ثانيتين بين الطلبات)
  if (now - record.lastRequest < 2000) {
    return {
      allowed: false,
      reason: 'BURST_LIMIT',
      message: 'يرجى الانتظار بضع ثوانٍ بين كل استفسار والآخر لتتمكن من القراءة والاستيعاب.',
      remaining: Math.max(0, maxPerDay - record.count)
    };
  }

  // فحص الحصة اليومية
  if (record.count >= maxPerDay) {
    return {
      allowed: false,
      reason: 'DAILY_QUOTA_EXCEEDED',
      message: `لقد استهلكت رصيدك اليومي المتاح (${maxPerDay} استفسار ذكي يومياً). يتجدد الرصيد غداً تلقائياً لضمان استقرار الخدمة لجميع زملائك.`,
      remaining: 0
    };
  }

  record.count += 1;
  record.lastRequest = now;
  studentAIRateLimits.set(identifier, record);

  return {
    allowed: true,
    remaining: maxPerDay - record.count
  };
}

// تسجيل دخول الطالب: نفس منطق /api/auth/student/login (كلمة مرور إلزامية ومنع الطلبات المعلقة)
exports.studentLogin = require('./authController').studentLogin;

const ATTEMPT_EXAM = {
  id: true, title: true, type: true, totalDegree: true, teacherId: true, endsAt: true, showAnswers: true,
  teacher: { select: { name: true, centerName: true } },
  groups: { include: { group: { select: { subject: true, name: true } } } }
};

// نتيجة امتحان واحد: كل سؤال وإجابة الطالب عليه، ومعاها التصحيح لو ميعاد ظهور الإجابات جه
exports.getMyResult = async (req, res) => {
  try {
    const student = await prisma.student.findUnique({ where: { id: req.user.id }, include: { group: true } });
    if (!student) return res.status(404).json({ error: 'الطالب غير موجود' });

    const [attempt] = await findOwnAttempts(student, await findMemberships(student, { group: true }), {
      attemptId: req.params.attemptId,
      include: {
        exam: { select: { ...ATTEMPT_EXAM, questions: { orderBy: { questionIndex: 'asc' } } } },
        answers: true
      }
    });
    if (!attempt || !attempt.isCompleted) return res.status(404).json({ error: 'النتيجة دي مش موجودة في حسابك' });

    const { visible, at } = answersVisibility(attempt.exam);
    const answers = new Map(attempt.answers.map(a => [a.questionId, a]));
    return res.json({
      result: {
        attemptId: attempt.id,
        examTitle: attempt.exam.title,
        teacherName: attempt.exam.teacher?.name || '',
        submittedAt: attempt.submittedAt,
        score: attempt.score,
        totalDegree: attempt.totalDegree,
        percentage: attempt.totalDegree > 0 ? Math.round((attempt.score / attempt.totalDegree) * 100) : 0,
        ...gradingState(attempt, attempt.answers),
        answersHidden: !visible,
        answersAt: at,
        questions: attempt.exam.questions.map(q => reviewItem(q, answers.get(q.id), visible))
      }
    });
  } catch (err) {
    console.error('Student result error:', err);
    return res.status(500).json({ error: 'النتيجة ماظهرتش. جرّب تاني.' });
  }
};

// لوحة تحكم الطالب الكاملة (الامتحانات المتاحة، النتائج، وبنك الأخطاء للمراجعة)
exports.getStudentDashboard = async (req, res) => {
  try {
    const studentId = req.user.id;
    const student = await prisma.student.findUnique({ where: { id: studentId }, include: { group: true } });

    if (!student) {
      return res.status(404).json({ error: 'الطالب غير موجود' });
    }

    // نفس الطالب عند كل مدرسينه. إخواته على نفس الرقم مش منهم
    const matchingStudents = await findMemberships(student, {
      group: {
        include: {
          teacher: {
            select: {
              id: true, name: true, centerName: true, phone: true,
              vodafoneCash: true, instapayHandle: true, paymentInstructions: true, pricePerStudent: true
            }
          }
        }
      }
    });
    // طلب انضمام لسه مستني موافقة المدرس: امتحانات مجموعته مابتظهرش
    const approvedMemberships = matchingStudents.filter(ms => ms.group && ms.status !== 'PENDING');
    const ownGroup = matchingStudents.find(ms => ms.id === student.id).group;

    const [allAttempts, teacherExams] = await Promise.all([
      findOwnAttempts(student, matchingStudents, {
        include: {
          exam: { select: ATTEMPT_EXAM },
          answers: { include: { question: true } }
        }
      }),
      // امتحانات مجموعاته، والامتحانات العامة عند نفس المدرسين
      approvedMemberships.length === 0 ? [] : prisma.exam.findMany({
        where: {
          teacherId: { in: [...new Set(approvedMemberships.map(ms => ms.group.teacherId))] },
          OR: [
            { groups: { some: { groupId: { in: approvedMemberships.map(ms => ms.groupId) } } } },
            { groups: { none: {} } }
          ]
        },
        include: {
          accessCodes: { where: generalCodeWhere, take: 1 },
          groups: { select: { groupId: true } },
          _count: { select: { questions: true } }
        }
      })
    ]);

    // ورق اتصحّح قبل ما الطالب يبقى ليه حساب: بنربطه بيه
    const unlinked = allAttempts.filter(a => !a.studentId).map(a => a.id);
    if (unlinked.length > 0) {
      await prisma.examAttempt.updateMany({ where: { id: { in: unlinked }, studentId: null }, data: { studentId: student.id } });
    }

    const completedExamIds = new Set(allAttempts.filter(a => a.isCompleted).map(a => a.examId));
    
    const enrolledGroups = approvedMemberships.map(({ group }) => ({
      id: group.id,
      name: group.name,
      subject: group.subject,
      teacherName: group.teacher?.name,
      centerName: group.teacher?.centerName
    }));

    // امتحانات المجموعات الأول، وبعدها العامة. المادة والمدرس من المجموعة اللي الامتحان جاي منها
    const availableExamsMap = new Map();
    const addExam = (exam, group) => {
      if (isEntryClosed(exam) || completedExamIds.has(exam.id) || availableExamsMap.has(exam.id)) return;
      availableExamsMap.set(exam.id, {
        id: exam.id,
        title: exam.title,
        durationMins: exam.durationMins,
        startsAt: exam.startsAt,
        endsAt: exam.endsAt,
        totalDegree: exam.totalDegree,
        type: exam.type,
        questionsCount: exam._count?.questions || 0,
        code: exam.accessCodes?.[0]?.code || 'DIRECT',
        teacherName: group?.teacher?.name,
        subject: group?.subject
      });
    };
    approvedMemberships.forEach(({ group }) => {
      teacherExams.filter(ex => ex.groups.some(g => g.groupId === group.id)).forEach(ex => addExam(ex, group));
    });
    teacherExams.filter(ex => ex.groups.length === 0).forEach(ex => {
      const { group } = approvedMemberships.find(ms => ms.group.teacherId === ex.teacherId);
      addExam(ex, { ...group, subject: group.subject || 'مادة' });
    });

    // دخله ولسه ماسلّمش: يكمّل نفس المحاولة
    const started = new Set(allAttempts.filter(a => !a.isCompleted).map(a => a.examId));
    const availableExams = Array.from(availableExamsMap.values()).map(ex => ({ ...ex, inProgress: started.has(ex.id) }));

    // امتحانات قديمة فقدت كودها العام (اتربط باسم أول طالب قبل الإصلاح): ننشئ لها كوداً عاماً جديداً
    await Promise.all(availableExams.map(async (ex) => {
      if (ex.code === 'DIRECT') {
        ex.code = (await ensureGeneralCode(ex.id)).code;
      }
    }));

    // دالة مساعدة لتحديد المادة الدراسية بذكاء
    const detectSubject = (exam, teacherId) => {
      // 1. فحص اسم الامتحان أولاً إذا كان يحدد المادة بوضوح
      const titleLower = (exam?.title || '').toLowerCase();
      if (titleLower.includes('ماث') || titleLower.includes('رياض') || titleLower.includes('math')) return 'الرياضيات';
      if (titleLower.includes('فيزياء') || titleLower.includes('physics')) return 'الفيزياء';
      if (titleLower.includes('كيمياء') || titleLower.includes('chem')) return 'الكيمياء';
      if (titleLower.includes('أحياء') || titleLower.includes('bio')) return 'الأحياء';
      if (titleLower.includes('عربي') || titleLower.includes('نحو')) return 'اللغة العربية';
      if (titleLower.includes('إنجليز') || titleLower.includes('eng')) return 'اللغة الإنجليزية';
      if (titleLower.includes('فرنساوي') || titleLower.includes('french')) return 'اللغة الفرنسية';
      if (titleLower.includes('جيولوج')) return 'الجيولوجيا';

      // 2. فحص المادة المحددة في مجموعة الامتحان نفسه
      let subj = exam?.groups?.[0]?.group?.subject;
      if (subj) return subj;

      // 3. فحص المادة من المجموعة المسجل بها الطالب لدى المعلم
      const matched = matchingStudents.find(ms => ms.group?.teacherId === (teacherId || exam?.teacherId));
      if (matched?.group?.subject) return matched.group.subject;

      return 'مادة عامة';
    };

    // ملخص سجل الامتحانات المكتملة
    const completedExams = allAttempts
      .filter(a => a.isCompleted)
      .map(a => {
        const percentage = a.totalDegree > 0 ? Math.round((a.score / a.totalDegree) * 100) : 0;
        const answers = answersVisibility(a.exam || {});
        const grading = gradingState(a, a.answers || []);
        return {
          attemptId: a.id,
          examId: a.examId,
          examTitle: a.exam?.title || 'امتحان',
          subject: detectSubject(a.exam, a.exam?.teacherId),
          teacherName: a.exam?.teacher?.name || 'المعلم',
          score: a.score,
          totalDegree: a.totalDegree,
          percentage,
          tabSwitchCount: a.tabSwitchCount,
          submittedAt: a.submittedAt,
          answersHidden: !answers.visible,
          answersAt: answers.at,
          ...grading,
          isHonorRoll: percentage >= 85 && grading.ungraded === 0 // مؤهل لشهادة تقدير
        };
      });

    // بنك أخطائي الشخصي (My Error Bank) - ديناميكي لجميع المواد
    const errorBank = [];
    allAttempts.forEach(attempt => {
      // إجابات لسه ميعاد ظهورها ماجاش ماتدخلش بنك الأخطاء
      if (Array.isArray(attempt.answers) && answersVisibility(attempt.exam || {}).visible) {
        const attemptSubject = detectSubject(attempt.exam, attempt.exam?.teacherId);
        attempt.answers.forEach(ans => {
          // اللي لسه ماتصحّحتش مش غلط
          if (!ans.isCorrect && !hasNoGrade(ans) && ans.question) {
            errorBank.push({
              ...reviewItem(ans.question, ans, true),
              examId: attempt.examId,
              examTitle: attempt.exam?.title || 'امتحان',
              subject: attemptSubject,
              teacherName: attempt.exam?.teacher?.name || 'المعلم',
              submittedAt: attempt.submittedAt
            });
          }
        });
      }
    });

    // تجهيز بيانات تحصيل مصاريف المعلمين للطلاب
    const teachersPaymentMap = new Map();
    matchingStudents.forEach(ms => {
      const t = ms.group?.teacher;
      if (t && !teachersPaymentMap.has(t.id)) {
        teachersPaymentMap.set(t.id, {
          teacherId: t.id,
          teacherName: t.name,
          centerName: t.centerName,
          phone: t.phone,
          subject: ms.group?.subject || 'مادة دراسية',
          vodafoneCash: t.vodafoneCash || null,
          instapayHandle: t.instapayHandle || null,
          paymentInstructions: t.paymentInstructions || null,
          pricePerStudent: feeOf(t) || null
        });
      }
    });
    // امتحان لسه بيتصحّح درجته ناقصة، فمابيدخلش المتوسط
    const gradedExams = completedExams.filter(e => e.ungraded === 0);
    const teachersPaymentInfo = Array.from(teachersPaymentMap.values());

    return res.json({
      student: {
        id: student.id,
        name: student.name,
        groupName: ownGroup.name,
        subject: ownGroup.subject,
        teacherName: ownGroup.teacher.name,
        centerName: ownGroup.teacher.centerName,
        enrolledGroups,
        teacherPaymentInfo: teachersPaymentMap.get(ownGroup.teacherId)
      },
      teachersPaymentInfo,
      availableExams,
      completedExams,
      errorBank,
      stats: {
        totalExamsTaken: completedExams.length,
        averagePercentage: gradedExams.length > 0
          ? Math.round(gradedExams.reduce((s, e) => s + e.percentage, 0) / gradedExams.length)
          : 0,
        gradedExams: gradedExams.length, // صفر: لسه مفيش درجة كاملة، فالمتوسط مالوش معنى
        totalErrorsToRevise: errorBank.length
      }
    });
  } catch (err) {
    console.error('Student dashboard error:', err);
    return res.status(500).json({ error: 'فشل جلب لوحة تحكم الطالب' });
  }
};

// شرح السؤال بالذكاء الاصطناعي (AI Tutor Explainer) - مدعوم بـ Google Gemini و OpenAI الحقيقي
exports.aiExplainQuestion = async (req, res) => {
  try {
    if (await isInsideExam(req.user.id)) return res.status(403).json({ error: EXAM_OPEN, examOpen: true });

    const quotaCheck = checkAndIncrementAIQuota(req.user?.id || req.ip, 35);
    if (!quotaCheck.allowed) {
      return res.status(429).json({ error: quotaCheck.message, remaining: quotaCheck.remaining });
    }

    const access = await checkStudentAI(req.user.id);
    if (!access.allowed) {
      return res.status(429).json({ error: access.message, remaining: 0 });
    }

    const { 
      questionIndex, 
      studentAnswer, 
      correctAnswer, 
      examTitle, 
      questionText, 
      subject: inputSubject,
      teacherExplanation,
      teacherName
    } = req.body;

    // استنتاج المادة بدقة لتوليد شرح متخصص
    let subject = inputSubject;
    const titleLower = (examTitle || '').toLowerCase();
    if (!subject || subject === 'مادة عامة' || subject === 'مادة دراسية') {
      if (titleLower.includes('فيزياء') || titleLower.includes('physics')) subject = 'الفيزياء';
      else if (titleLower.includes('ماث') || titleLower.includes('رياض') || titleLower.includes('math')) subject = 'الرياضيات';
      else if (titleLower.includes('كيمياء') || titleLower.includes('chem')) subject = 'الكيمياء';
      else if (titleLower.includes('أحياء') || titleLower.includes('bio')) subject = 'الأحياء';
      else if (titleLower.includes('عربي') || titleLower.includes('نحو')) subject = 'اللغة العربية';
      else if (titleLower.includes('إنجليز') || titleLower.includes('eng')) subject = 'اللغة الإنجليزية';
      else if (titleLower.includes('جيولوج')) subject = 'الجيولوجيا';
      else subject = 'العلوم';
    }

    const aiResult = await trackAI({ kind: AI_KIND.EXPLAIN, teacherId: access.teacherId, studentId: req.user.id }, () => generateAIExplanation({
      questionIndex,
      studentAnswer,
      correctAnswer,
      examTitle,
      questionText,
      subject,
      teacherExplanation,
      teacherName
    }));

    const explanation = {
      questionNumber: questionIndex || 1,
      exam: examTitle || 'اختبار تقييمي',
      subject: subject,
      studentChoice: studentAnswer || 'غير محدد',
      correctChoice: correctAnswer || 'أ',
      analysis: aiResult.analysis,
      steps: aiResult.steps,
      goldenRule: aiResult.goldenRule,
      examTip: aiResult.examTip,
      provider: aiResult.provider,
      isLiveAI: aiResult.isLiveAI
    };

    return res.json({ success: true, explanation });
  } catch (err) {
    if (err.tutorDown) {
      console.warn(err.message);
      return res.status(503).json({ error: TUTOR_DOWN, tutorDown: true });
    }
    console.error('AI explanation error:', err);
    return res.status(500).json({ error: 'فشل توليد شرح الذكاء الاصطناعي' });
  }
};

// حالة مزود الذكاء الاصطناعي الحالي
exports.getAIStatus = async (req, res) => {
  try {
    const status = getAIConfigStatus();
    return res.json({ success: true, status });
  } catch (err) {
    return res.status(500).json({ error: 'فشل جلب حالة الذكاء الاصطناعي' });
  }
};

// حفظ وتحديث مفاتيح الـ API للذكاء الاصطناعي الحقيقي
exports.saveAIConfig = async (req, res) => {
  try {
    // Vercel: ملفات السيرفر للقراءة بس، والمفتاح كان بيضيع
    if (process.env.VERCEL) {
      return res.status(400).json({ error: 'على Vercel المفتاح بيتحفظ من إعدادات مشروع الباك: Settings ثم Environment Variables، باسم GEMINI_API_KEY، وبعدها Redeploy.' });
    }
    const { geminiKey, openaiKey } = req.body;
    const status = updateApiKeyConfig({ geminiKey, openaiKey });
    return res.json({ success: true, message: 'تم حفظ إعدادات الذكاء الاصطناعي بنجاح', status });
  } catch (err) {
    console.error('Save AI config error:', err);
    return res.status(500).json({ error: 'فشل حفظ إعدادات الذكاء الاصطناعي' });
  }
};

// ==========================================================
// محادثة تفاعلية مباشرة مع المعلم الذكي (مستر كَنترول)
// ==========================================================
const MAX_CHAT_MESSAGE = 2000;
const CHAT_IMAGE = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/;

// صورة المسألة اللي الطالب بعتها. مابتتحفظش عندنا
function readChatImage(value) {
  if (!value) return null;
  const [, mimeType, data] = CHAT_IMAGE.exec(String(value)) || [];
  if (!data) throw Object.assign(new Error('الصورة مش مفهومة. صوّرها تاني وابعتها.'), { status: 400 });
  return { mimeType, data: Buffer.from(data, 'base64') };
}

/**
 * { message, image, history, contextQuestion, detailed, stream }
 * stream: الرد بيوصل وهو بيتكتب، سطر JSON لكل حتة: {start} {text} {done, remainingQuota, saved} أو {error}.
 * من غيره الرد كله JSON واحد، للصفحات المفتوحة من قبل التحديث.
 * detailed: الطالب شاف الإجابة المحفوظة وعايز شرح أطول
 */
exports.aiChat = async (req, res) => {
  const { message, image, history, contextQuestion, detailed, stream } = req.body || {};
  const gone = new AbortController();
  res.on('close', () => { if (!res.writableEnded) gone.abort(); });

  const send = (event) => {
    if (gone.signal.aborted) return;
    if (!res.headersSent) {
      res.set({ 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
    }
    res.write(`${JSON.stringify(event)}\n`);
  };
  const finish = (reply, extra) => {
    if (!stream) return res.json({ success: true, reply, ...extra });
    send({ done: true, ...extra });
    return res.end();
  };

  try {
    const picture = readChatImage(image);
    const question = (typeof message === 'string' ? message.trim() : '') || (picture ? 'اشرحلي السؤال اللي في الصورة وحله.' : '');
    if (!question) return res.status(400).json({ error: 'اكتب سؤالك الأول.' });
    if (question.length > MAX_CHAT_MESSAGE) return res.status(400).json({ error: `السؤال طويل. اختصره لحد ${MAX_CHAT_MESSAGE} حرف، أو ابعت صورته.` });

    if (await isInsideExam(req.user.id)) return res.status(403).json({ error: EXAM_OPEN, examOpen: true });

    const quotaCheck = checkAndIncrementAIQuota(req.user.id, 35);
    if (!quotaCheck.allowed) {
      return res.status(429).json({ error: quotaCheck.message, remaining: quotaCheck.remaining });
    }
    const access = await checkStudentAI(req.user.id);
    if (access.closed) return res.status(429).json({ error: access.message, remaining: 0 });

    // المحفوظ مساعدة بس: لو البحث فيه وقع، السؤال بيروح لـ Gemini عادي
    const saved = picture || contextQuestion ? null : await findSavedQuestion(req.user.id, question).catch(err => {
      console.error('Saved question lookup failed:', err.message);
      return null;
    });
    const askedBefore = Array.isArray(history) && history.some(m => m?.role === 'user' && String(m.content || '').trim() === question);
    const ready = detailed || askedBefore ? null : replyFromSaved(saved);
    if (ready) {
      if (stream) send({ text: ready });
      return finish(ready, { saved: true, remainingQuota: access.allowed ? access.remaining : 0 });
    }
    if (!access.allowed) return res.status(429).json({ error: access.message, remaining: 0 });

    // اسم الطالب مابيتبعتش: الشات بيروح لشركة بره المنصة
    const { text } = await trackAI({ kind: AI_KIND.CHAT, teacherId: access.teacherId, studentId: req.user.id }, () => askTutor({
      message: question, image: picture, history, contextQuestion, signal: gone.signal,
      saved: saved && { question: saved.question, options: saved.options, correctAnswer: saved.correctAnswer, teacherExplanation: saved.explanation, hasFigure: saved.hasFigure },
      onStart: () => { if (stream && res.headersSent) send({ start: true }); },
      onText: (piece) => { if (stream) send({ text: piece }); }
    }));
    return finish(text, { remainingQuota: access.remaining - 1 });
  } catch (err) {
    // الطالب وقّف الرد أو قفل الصفحة
    if (gone.signal.aborted) return undefined;
    if (err.status === 400) return res.status(400).json({ error: err.message });
    const tutorDown = /^Gemini|^GEMINI_API_KEY/.test(err.message);
    if (tutorDown) console.warn('Student tutor:', err.message);
    else console.error('AI Chat Error:', err);
    const error = tutorDown ? TUTOR_DOWN : 'حصلت مشكلة عندنا. جرّب تاني بعد شوية.';
    if (res.headersSent) {
      send({ error });
      return res.end();
    }
    return res.status(tutorDown ? 503 : 500).json({ error, tutorDown });
  }
};

// ==========================================================
// تقديم طلب تظلم ومراجعة إجابة السؤال بواسطة المعلم
// ==========================================================
exports.submitAnswerAppeal = async (req, res) => {
  try {
    const { answerId } = req.params;
    const { appealNote } = req.body;
    const studentId = req.user.id;

    const answer = await prisma.studentAnswer.findUnique({
      where: { id: answerId },
      include: {
        attempt: {
          include: { exam: true }
        },
        question: true
      }
    });

    if (!answer) {
      return res.status(404).json({ error: 'إجابة السؤال غير موجودة' });
    }

    const student = await prisma.student.findUnique({ where: { id: studentId }, include: { group: true } });
    const own = student ? await findOwnAttempts(student, await findMemberships(student, { group: true }), { attemptId: answer.attemptId, include: { exam: { select: { teacherId: true } } } }) : [];
    if (own.length === 0) {
      return res.status(403).json({ error: 'غير مصرح بطلب تظلم لهذه الإجابة' });
    }

    // الطلب كان هيمسح علامة «لسه ماتصحّحتش»، فالإجابة ماتتصحّحش بعدها
    if (hasNoGrade(answer)) {
      return res.status(400).json({ error: 'الإجابة دي لسه بتتصحّح. استنى درجتها الأول.' });
    }

    // الدرجة والحل لسه مخفيين عن الطالب، فمفيش حاجة يطلب مراجعتها
    if (!answersVisibility(answer.attempt.exam).visible) {
      return res.status(403).json({ error: 'تقدر تطلب مراجعة الإجابة بعد ما الإجابات تظهر.' });
    }

    const updated = await prisma.studentAnswer.update({
      where: { id: answerId },
      select: { id: true, appealStatus: true, appealNote: true },
      data: {
        needsReview: true,
        reviewReason: 'طلب تظلم من الطالب',
        appealStatus: 'PENDING',
        appealNote: (appealNote || 'يرجى مراجعة إجابتي يا مستر').trim(),
        appealRequestedAt: new Date()
      }
    });

    return res.json({
      success: true,
      message: 'تم إرسال طلب المراجعة لمعلمك بنجاح! سيتم إشعارك فور اعتماد أو تعديل الدرجة 📩',
      answer: updated
    });
  } catch (err) {
    console.error('Submit answer appeal error:', err);
    return res.status(500).json({ error: 'فشل إرسال طلب المراجعة' });
  }
};

