const prisma = require('../prisma');
const { DAY_MS, GRACE_DAYS, daysUntil, PAYMENT_KIND, countActiveStudents, isSubscriptionExpired, isOnFreePlan, isOnTrial, canStartTrial, startTrial, studentLimitOf, countPapersThisMonth, quotePlan, hasPaidSubscription } = require('../utils/subscription');
const { getPlatformConfig } = require('../utils/platformConfig');
const { getEssayQuota } = require('../utils/essayQuota');
const { badRequest, parseReceipt, parseMethod, cleanText, describeReceipts, sendReceipt, sendPaymentError } = require('../utils/receipts');

// الأسعار المعروضة في الصفحة الرئيسية (من غير تسجيل دخول)
exports.getPublicPlans = async (req, res) => {
  try {
    const { plans, trialDays, trialStudents, trialEssays, freeStudents, freePapers, freeEssays, aiMonthlyLimit } = await getPlatformConfig();
    return res.json({ plans, trialDays, trialStudents, trialEssays, freeStudents, freePapers, freeEssays, aiMonthlyLimit });
  } catch (err) {
    console.error('Public plans error:', err);
    return res.status(500).json({ error: 'فشل جلب الأسعار' });
  }
};

// اشتراك المعلم: باقته الحالية، والباقات المتاحة بسعر كل واحدة بالنسبة له
exports.getTeacherSubscription = async (req, res) => {
  try {
    const teacher = await prisma.teacher.findUnique({
      where: { id: req.user.id },
      include: {
        payments: {
          orderBy: { createdAt: 'desc' }
        }
      }
    });

    if (!teacher) {
      return res.status(404).json({ error: 'المعلم غير موجود' });
    }

    // الطلاب المعتمدون (نفس الحسبة المستخدمة في فحص السعة والتجديد)
    const activeStudentsCount = await countActiveStudents(teacher.id);
    
    // جلب إعدادات المنصة الرسمية (حسابات التحصيل)
    let settings = await prisma.systemSetting.findUnique({ where: { id: 'default' } });
    if (!settings) {
      settings = await prisma.systemSetting.create({
        data: {
          id: 'default',
          instapayAccount: '',
          vodafoneCashAccount: '',
          commissionRate: 10.0
        }
      });
    }

    const [config, hasPaid, essays] = await Promise.all([getPlatformConfig(), hasPaidSubscription(teacher.id), getEssayQuota(teacher.id)]);
    const isExpired = isSubscriptionExpired(teacher);
    const isFree = isOnFreePlan(teacher);
    const studentLimit = studentLimitOf(teacher, config);
    const availableStudentQuota = Math.max(0, studentLimit - activeStudentsCount);

    // تجهيز قنوات السداد الرسمية للمنصة ديناميكياً من إعدادات الأدمن
    const paymentOptions = [];
    if (settings.instapayAccount) {
      paymentOptions.push({
        method: 'INSTAPAY',
        label: 'انستاباي (InstaPay)',
        account: settings.instapayAccount,
        instructions: 'تحويل فوري بدون أي رسوم إضافية لحساب المنصة الرسمي'
      });
    }
    if (settings.vodafoneCashAccount) {
      paymentOptions.push({
        method: 'VODAFONE_CASH',
        label: 'فودافون كاش (Vodafone Cash)',
        account: settings.vodafoneCashAccount,
        instructions: 'تحويل كاش من أي محفظة إلكترونية بمصر (فودافون/أورنج/اتصالات/وي)'
      });
    }

    const plans = config.plans.map(plan => ({
      ...plan,
      ...quotePlan(teacher, plan, config.plans, hasPaid),
      isCurrent: hasPaid && !isExpired && plan.students === studentLimit,
      tooSmall: plan.students < activeStudentsCount
    }));

    const receipts = await describeReceipts('SUBSCRIPTION', teacher.payments);

    return res.json({
      subscription: {
        teacher: { name: teacher.name, phone: teacher.phone, centerName: teacher.centerName || '' },
        paymentChannel: config.paymentChannel,
        whatsappNumber: config.whatsappNumber,
        plans,
        hasPaid,
        isFree, // على الباقة المجانية: مالوش تجربة، أو تجربته أو اشتراكه خلص
        isTrial: isOnTrial(teacher),
        // تجربة يقدر يبدأها: للي سجّل قبل ما التجربة تتعمل
        trialOffer: canStartTrial(teacher, hasPaid, config) ? { days: config.trialDays, students: config.trialStudents } : null,
        freeStudents: config.freeStudents,
        freePapers: config.freePapers,
        papersUsed: isFree ? await countPapersThisMonth(teacher.id) : null,
        essays: { limit: essays.limit, used: Math.min(essays.used, essays.limit), left: essays.left }, // تصحيح المقالي الشهر ده
        aiMonthlyLimit: isFree ? 0 : config.aiMonthlyLimit,
        status: teacher.subscriptionStatus, // "FREE", "TRIAL", "ACTIVE", "EXPIRED"
        expiresAt: teacher.subscriptionExpiresAt,
        isExpired,
        daysLeft: teacher.subscriptionExpiresAt && !isFree ? Math.max(0, Math.ceil(daysUntil(teacher.subscriptionExpiresAt))) : null,
        inGrace: isExpired && !isFree, // خلص بس لسه في المهلة، وكل حاجة شغالة
        graceEndsAt: isExpired && !isFree ? new Date(teacher.subscriptionExpiresAt.getTime() + GRACE_DAYS * DAY_MS) : null,
        activeStudentsCount,
        studentLimit,
        availableStudentQuota,
        studentSubscriptionFee: teacher.pricePerStudent || 50.0, // اللي الطالب بيدفعه للمعلم
        paymentOptions,
        invoices: teacher.payments.map(p => ({ ...p, hasReceipt: receipts.get(p.id).hasReceipt })),
        // حسابات المعلم الخاصة لاستلام مصاريفه من الطلاب
        teacherCollection: {
          vodafoneCash: teacher.vodafoneCash || '',
          instapayHandle: teacher.instapayHandle || '',
          paymentInstructions: teacher.paymentInstructions || ''
        }
      }
    });
  } catch (err) {
    console.error('Subscription error:', err);
    return res.status(500).json({ error: 'فشل جلب تفاصيل الاشتراك' });
  }
};

// بدء التجربة لحساب قديم على المجانية (الحسابات الجديدة بتبدأها مع التسجيل)
exports.startTrial = async (req, res) => {
  try {
    const config = await getPlatformConfig();
    if (!await startTrial(req.user.id, config)) {
      return res.status(409).json({ error: 'التجربة مرة واحدة لكل حساب، ومش متاحة لحسابك.' });
    }
    return res.json({ message: 'تجربتك بدأت' });
  } catch (err) {
    console.error('Start trial error:', err);
    return res.status(500).json({ error: 'التجربة مابدأتش. جرّب تاني.' });
  }
};

// تحويل سعر باقة بصورة الإيصال (يدخل قيد المراجعة PENDING). متاح فقط لما طريقة الاشتراك تكون TRANSFER
exports.submitPayment = async (req, res) => {
  try {
    const config = await getPlatformConfig();
    if (config.paymentChannel !== 'TRANSFER') {
      throw badRequest('الاشتراك حالياً عن طريق واتساب. اختار الباقة وكلّمنا من صفحة «الاشتراك».', 409);
    }

    const { planStudents, amount } = req.body || {};
    const paymentMethod = parseMethod(req.body?.paymentMethod);
    const { image, hash } = parseReceipt(req.body?.receipt);

    const plan = config.plans.find(p => p.students === Number(planStudents));
    if (!plan) throw badRequest('اختار باقة من الباقات المتاحة');

    const { payment, quote } = await prisma.$transaction(async (tx) => {
      // قفل صف المعلم، علشان ضغطتين ورا بعض ما يبعتوش طلبين
      await tx.$queryRaw`SELECT id FROM "Teacher" WHERE id = ${req.user.id} FOR UPDATE`;
      const teacher = await tx.teacher.findUnique({ where: { id: req.user.id } });
      if (!teacher) throw badRequest('المعلم غير موجود', 404);

      const activeStudents = await countActiveStudents(teacher.id, tx);
      if (plan.students < activeStudents) {
        throw badRequest(`الباقة دي أصغر من عدد طلابك الحاليين (${activeStudents} طالب).`);
      }

      // طلب واحد تحت المراجعة في المرة، حتى لا يلغي اعتماد التجديد زيادة اتدفعت قبله
      const pendingPayment = await tx.subscriptionPayment.findFirst({ where: { teacherId: teacher.id, status: 'PENDING' } });
      if (pendingPayment) {
        throw badRequest('عندك طلب تحويل لسه تحت المراجعة. استنى اعتماده قبل ما تبعت طلب جديد.', 409);
      }
      const today = await tx.subscriptionPayment.count({
        where: { teacherId: teacher.id, status: 'REJECTED', createdAt: { gte: new Date(Date.now() - DAY_MS) } }
      });
      if (today >= 5) throw badRequest('بعت إيصالات كتير النهارده. كلّم إدارة المنصة.', 429);

      const quote = quotePlan(teacher, plan, config.plans, await hasPaidSubscription(teacher.id, tx));
      if (Number(amount) !== quote.amount) {
        throw badRequest(`المبلغ المطلوب بقى ${quote.amount} ج.م. حدّث الصفحة وراجع قبل ما تبعت.`, 409);
      }

      const payment = await tx.subscriptionPayment.create({
        data: {
          teacherId: teacher.id,
          amount: quote.amount,
          studentCount: quote.studentCount,
          periodMonths: quote.periodMonths,
          paymentMethod,
          transactionRef: cleanText(req.body.transactionRef, 60),
          status: 'PENDING', // قيد المراجعة والاعتماد من صاحب المنصة
          receipt: { create: { image, hash } }
        }
      });
      return { payment, quote };
    });

    return res.status(201).json({
      message: `وصلنا إيصال ${quote.kind === PAYMENT_KIND.TOPUP ? 'ترقية الباقة' : 'الاشتراك'} (${quote.amount} ج.م). الباقة هتتفعّل أول ما نراجعه.`,
      payment,
      pending: true
    });
  } catch (err) {
    return sendPaymentError(res, err, 'Submit payment');
  }
};

// صورة إيصال اشتراك المعلم نفسه
exports.getReceipt = async (req, res) => {
  try {
    return await sendReceipt(res, 'SUBSCRIPTION', req.params.id, { teacherId: req.user.id });
  } catch (err) {
    return sendPaymentError(res, err, 'Subscription receipt');
  }
};

// تحديث حسابات التحصيل الخاصة بالمعلم لاستلام مستحقاته من الطلاب
exports.updateTeacherCollection = async (req, res) => {
  try {
    const { vodafoneCash, instapayHandle, paymentInstructions } = req.body;

    const teacher = await prisma.teacher.update({
      where: { id: req.user.id },
      data: {
        vodafoneCash: vodafoneCash ? vodafoneCash.trim() : null,
        instapayHandle: instapayHandle ? instapayHandle.trim() : null,
        paymentInstructions: paymentInstructions ? paymentInstructions.trim() : null
      }
    });

    return res.json({
      message: 'تم حفظ بيانات استلام المدفوعات من طلابك بنجاح ✅',
      teacherCollection: {
        vodafoneCash: teacher.vodafoneCash || '',
        instapayHandle: teacher.instapayHandle || '',
        paymentInstructions: teacher.paymentInstructions || ''
      }
    });
  } catch (err) {
    console.error('Update teacher collection error:', err);
    return res.status(500).json({ error: 'فشل حفظ بيانات الدفع للمعلم' });
  }
};

// تحديث سعر اشتراك الطالب المحدد من قِبل المعلم (بحد أقصى 200 جنيه شهرياً)
exports.updateTeacherPricing = async (req, res) => {
  try {
    const { pricePerStudent } = req.body;
    const fee = parseFloat(pricePerStudent);
    if (!fee || fee < 10 || fee > 200) {
      return res.status(400).json({ error: 'يرجى إدخال اشتراك شهري للطالب بين 10 و 200 جنيه كحد أقصى' });
    }

    const teacher = await prisma.teacher.update({
      where: { id: req.user.id },
      data: { pricePerStudent: fee }
    });

    return res.json({
      message: `تم تحديث اشتراك الطالب إلى ${fee} ج.م`,
      pricePerStudent: teacher.pricePerStudent
    });
  } catch (err) {
    console.error('Update pricing error:', err);
    return res.status(500).json({ error: 'فشل تحديث سعر الاشتراك' });
  }
};
