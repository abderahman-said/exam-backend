const prisma = require('../prisma');
const { DAY_MS, GRACE_DAYS, daysUntil, PAYMENT_KIND, countActiveStudents, isSubscriptionExpired, isOnFreePlan, studentLimitOf, countPapersThisMonth, quotePlan, hasPaidSubscription } = require('../utils/subscription');
const { getPlatformConfig } = require('../utils/platformConfig');

// الأسعار المعروضة في الصفحة الرئيسية (من غير تسجيل دخول)
exports.getPublicPlans = async (req, res) => {
  try {
    const { plans, freeStudents, freePapers, aiMonthlyLimit } = await getPlatformConfig();
    return res.json({ plans, freeStudents, freePapers, aiMonthlyLimit });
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

    const [config, hasPaid] = await Promise.all([getPlatformConfig(), hasPaidSubscription(teacher.id)]);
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

    return res.json({
      subscription: {
        teacher: { name: teacher.name, phone: teacher.phone, centerName: teacher.centerName || '' },
        paymentChannel: config.paymentChannel,
        whatsappNumber: config.whatsappNumber,
        plans,
        hasPaid,
        isFree, // على الباقة المجانية: جديد، أو شهره المجاني أو اشتراكه خلص
        freePapers: config.freePapers,
        papersUsed: isFree ? await countPapersThisMonth(teacher.id) : null,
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
        invoices: teacher.payments,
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

// إشعار تحويل سعر باقة (يدخل قيد المراجعة PENDING). متاح فقط لما طريقة الاشتراك تكون TRANSFER
exports.submitPayment = async (req, res) => {
  try {
    const { paymentMethod = 'INSTAPAY', transactionRef, planStudents } = req.body;

    const config = await getPlatformConfig();
    if (config.paymentChannel !== 'TRANSFER') {
      return res.status(409).json({ error: 'الاشتراك حالياً عن طريق واتساب. اختار الباقة وكلّمنا من صفحة «الاشتراك».' });
    }

    if (!transactionRef) {
      return res.status(400).json({ error: 'يرجى إدخال رقم المعاملة أو رقم الموبايل المحول منه' });
    }

    const teacher = await prisma.teacher.findUnique({
      where: { id: req.user.id }
    });

    if (!teacher) {
      return res.status(404).json({ error: 'المعلم غير موجود' });
    }

    const plan = config.plans.find(p => p.students === Number(planStudents));
    if (!plan) {
      return res.status(400).json({ error: 'اختار باقة من الباقات المتاحة' });
    }

    const activeStudents = await countActiveStudents(teacher.id);
    if (plan.students < activeStudents) {
      return res.status(400).json({
        error: `الباقة دي أصغر من عدد طلابك الحاليين (${activeStudents} طالب).`,
        minStudentCount: activeStudents
      });
    }

    // طلب واحد تحت المراجعة في المرة، حتى لا يلغي اعتماد التجديد زيادة اتدفعت قبله
    const pendingPayment = await prisma.subscriptionPayment.findFirst({
      where: { teacherId: teacher.id, status: 'PENDING' }
    });
    if (pendingPayment) {
      return res.status(409).json({ error: 'عندك طلب تحويل لسه تحت المراجعة. استنى اعتماده قبل ما تبعت طلب جديد.' });
    }

    const quote = quotePlan(teacher, plan, config.plans, await hasPaidSubscription(teacher.id));

    const payment = await prisma.subscriptionPayment.create({
      data: {
        teacherId: teacher.id,
        amount: quote.amount,
        studentCount: quote.studentCount,
        periodMonths: quote.periodMonths,
        paymentMethod: paymentMethod === 'VODAFONE_CASH' ? 'VODAFONE_CASH' : 'INSTAPAY',
        transactionRef: transactionRef.trim(),
        status: 'PENDING', // قيد المراجعة والاعتماد من صاحب المنصة
        approvedAt: null
      }
    });

    return res.status(201).json({
      message: `وصلنا طلب ${quote.kind === PAYMENT_KIND.TOPUP ? 'ترقية الباقة' : 'الاشتراك'} (${quote.amount} ج.م). الباقة هتتفعّل بعد مراجعة التحويل.`,
      payment,
      pending: true
    });
  } catch (err) {
    console.error('Submit payment error:', err);
    return res.status(500).json({ error: 'فشل تسجيل عملية الدفع' });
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
