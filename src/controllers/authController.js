const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const prisma = require('../prisma');
const { JWT_SECRET, passwordStamp } = require('../middlewares/auth');
const { isWeak, passwordProblem, hashPassword } = require('../utils/passwords');
const { guardLogin, sendTooMany, tooManySignups } = require('../utils/loginGuard');
const { getPhoneVariants, findMemberships } = require('../utils/studentIdentity');
const { normalizePhone } = require('../utils/phone');
const { getPlatformConfig } = require('../utils/platformConfig');
const { newTrial, firstNamesDiffer } = require('../utils/subscription');

const signToken = (claims, mustChange) => jwt.sign(mustChange ? { ...claims, mustChange: true } : claims, JWT_SECRET, { expiresIn: '30d' });
const teacherClaims = (t) => ({ id: t.id, name: t.name, phone: t.phone, role: 'TEACHER', stamp: passwordStamp(t.passwordHash) });
const adminClaims = (a) => ({ id: a.id, name: a.name, email: a.email, role: 'SUPER_ADMIN', stamp: passwordStamp(a.passwordHash) });
const studentClaims = (st) => ({ id: st.id, name: st.name, role: 'STUDENT', groupId: st.groupId, stamp: passwordStamp(st.passwordHash) });

// ==================== 1. المعلم والسنتر ====================
exports.teacherRegister = async (req, res) => {
  try {
    const rawName = req.body?.name;
    const rawPhone = req.body?.phone;
    const rawPassword = req.body?.password;
    const centerName = req.body?.centerName || '';

    if (!rawName || !rawPhone || !rawPassword) {
      return res.status(400).json({ error: 'يرجى إدخال الاسم ورقم الموبايل وكلمة المرور' });
    }

    const name = String(rawName).trim();
    const phone = normalizePhone(rawPhone);
    const password = String(rawPassword).trim();

    if (!phone || !password) {
      return res.status(400).json({ error: 'يرجى إدخال رقم هاتف وكلمة مرور صالحين' });
    }
    if (!/^01\d{9}$/.test(phone)) return res.status(400).json({ error: 'اكتب رقم موبايل مصري صحيح، 11 رقم' });
    const problem = passwordProblem(password, phone);
    if (problem) return res.status(400).json({ error: problem });

    const existing = await prisma.teacher.findFirst({
      where: {
        phone: { in: [phone, ...getPhoneVariants(phone)] }
      }
    });

    if (existing) {
      return res.status(400).json({ error: 'رقم الموبايل مسجل مسبقاً، يرجى تسجيل الدخول بدلاً من التسجيل' });
    }

    // كل حساب جديد بياخد تجربة بالذكاء الاصطناعي. شركات الموبايل بتدّي نفس العنوان لناس كتير، فالحد مش صغير
    if (await tooManySignups(req, 'teacher', [{ max: 10, ms: 60 * 60 * 1000 }, { max: 30, ms: 24 * 60 * 60 * 1000 }])) {
      return res.status(429).json({ error: 'اتعمل حسابات كتير من نفس الشبكة. استنى ساعة وجرّب تاني، أو كلّمنا على واتساب.' });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const teacher = await prisma.teacher.create({
      data: {
        name,
        phone,
        passwordHash,
        centerName: String(centerName).trim(),
        role: 'TEACHER',
        pricePerStudent: 0, // لسه ماحددش اشتراك طلابه
        ...newTrial(await getPlatformConfig()) // بعد التجربة بيرجع للمجانية لحد ما يشترك
      }
    });

    const token = signToken(teacherClaims(teacher));

    return res.status(201).json({
      message: 'تم إنشاء حساب المعلم بنجاح',
      token,
      user: { id: teacher.id, name: teacher.name, phone: teacher.phone, centerName: teacher.centerName, role: 'TEACHER' }
    });
  } catch (err) {
    console.error('Teacher register error:', err);
    return res.status(500).json({ error: 'حدث خطأ في الخادم أثناء تسجيل المعلم. جرّب تاني.' });
  }
};

exports.teacherLogin = async (req, res) => {
  try {
    const rawPhone = req.body?.phone;
    const rawPass = req.body?.password;

    if (!rawPhone || rawPass === undefined || rawPass === null || rawPass === '') {
      return res.status(400).json({ error: 'يرجى إدخال رقم الموبايل وكلمة المرور' });
    }

    const phone = normalizePhone(rawPhone);
    const password = String(rawPass).trim();

    if (!phone || !password) {
      return res.status(400).json({ error: 'يرجى إدخال رقم الموبايل وكلمة المرور بشكل صحيح' });
    }

    const guard = await guardLogin(req, 'teacher', phone);
    if (guard.blocked) return sendTooMany(res);

    const teacher = await prisma.teacher.findFirst({ where: { phone: { in: [phone, ...getPhoneVariants(phone)] } } });

    if (!teacher) {
      return res.status(400).json({ error: 'بيانات الدخول غير صحيحة، تأكد من رقم الموبايل أو أنشئ حساباً جديداً' });
    }

    if (!teacher.passwordHash) {
      return res.status(400).json({ error: 'الحساب غير مهيأ بكلمة مرور، يرجى التواصل مع الدعم الفني' });
    }

    const isMatch = await bcrypt.compare(password, String(teacher.passwordHash));
    if (!isMatch) {
      return res.status(400).json({ error: 'كلمة المرور غير صحيحة، يرجى التأكد والمحاولة مرة أخرى' });
    }

    await guard.succeed();
    // المدرس بيدخل على طول حتى لو كلمته سهلة، واللوحة بتنبّهه. الطالب والأدمن لسه لازم يغيّروها
    const token = signToken(teacherClaims(teacher));

    return res.json({
      message: 'تم تسجيل دخول المعلم بنجاح',
      token,
      user: {
        id: teacher.id,
        name: teacher.name,
        phone: teacher.phone,
        centerName: teacher.centerName,
        subscriptionStatus: teacher.subscriptionStatus,
        weakPassword: isWeak(password),
        role: 'TEACHER'
      }
    });
  } catch (err) {
    console.error('Teacher login error:', err);
    return res.status(500).json({ error: 'حدث خطأ في الخادم أثناء تسجيل دخول المعلم. جرّب تاني.' });
  }
};

// ==================== 2. مدير المنصة (Super Admin) ====================
exports.adminLogin = async (req, res) => {
  try {
    const rawEmail = req.body?.email;
    const rawPass = req.body?.password;
    if (!rawEmail || rawPass === undefined || rawPass === null || rawPass === '') {
      return res.status(400).json({ error: 'يرجى إدخال البريد الإلكتروني وكلمة المرور' });
    }

    const email = String(rawEmail).trim().toLowerCase();
    const password = String(rawPass).trim();

    const guard = await guardLogin(req, 'admin', email);
    if (guard.blocked) return sendTooMany(res);

    const admin = await prisma.admin.findUnique({ where: { email } });
    if (!admin || !admin.passwordHash) {
      return res.status(400).json({ error: 'بيانات دخول الأدمن غير صحيحة' });
    }

    const isMatch = await bcrypt.compare(password, String(admin.passwordHash));
    if (!isMatch) {
      return res.status(400).json({ error: 'بيانات دخول الأدمن غير صحيحة' });
    }

    await guard.succeed();
    const mustChange = isWeak(password);
    const token = signToken(adminClaims(admin), mustChange);

    return res.json({
      message: 'تم تسجيل دخول مدير المنصة بنجاح 👑',
      token,
      mustChangePassword: mustChange,
      user: { id: admin.id, name: admin.name, email: admin.email, role: 'SUPER_ADMIN' }
    });
  } catch (err) {
    console.error('Admin login error:', err);
    return res.status(500).json({ error: 'فشل تسجيل دخول الأدمن. جرّب تاني.' });
  }
};

// ==================== 3. حساب الطالب ====================
exports.studentLogin = async (req, res) => {
  try {
    const rawPhone = req.body?.phone;
    const rawPass = req.body?.password;
    if (!rawPhone) {
      return res.status(400).json({ error: 'يرجى إدخال رقم الهاتف المسجل' });
    }
    if (rawPass === undefined || rawPass === null || String(rawPass).trim() === '') {
      return res.status(400).json({ error: 'يرجى إدخال كلمة المرور' });
    }

    const phone = normalizePhone(rawPhone);
    // نفس الرقم بصيغ مختلفة (010… / 10… / 2010… / +2010…). البحث الجزئي فقط على آخر 10 أرقام
    // لرقم مصري كامل، حتى لا يطابق رقم ناقص (مثل "0") حسابات طلاب آخرين
    const core = /^01\d{9}$/.test(phone) ? phone.slice(1) : null;
    const variants = [phone, ...(core ? [core, '20' + core, '+20' + core, '0020' + core] : [])];
    const phoneFields = ['phone', 'studentPhone', 'parentPhone'];

    const guard = await guardLogin(req, 'student', phone);
    if (guard.blocked) return sendTooMany(res);

    const candidates = await prisma.student.findMany({
      where: {
        OR: [
          ...phoneFields.map(f => ({ [f]: { in: variants } })),
          ...(core ? phoneFields.map(f => ({ [f]: { contains: core } })) : [])
        ]
      },
      include: {
        group: {
          include: {
            teacher: { select: { name: true, centerName: true } }
          }
        }
      }
    });

    if (candidates.length === 0) {
      return res.status(404).json({ error: 'لم يتم العثور على طالب مسجل بهذا الرقم. تأكد من إضافتك بواسطة المعلم أولاً.' });
    }

    const approved = candidates.filter(s => s.status !== 'PENDING');
    if (approved.length === 0) {
      return res.status(403).json({ error: 'طلب انضمامك لسه مستني موافقة المدرس. هتقدر تدخل أول ما يوافق عليك.' });
    }

    // نفس الرقم ممكن يكون مسجل عند أكثر من مدرس (أو لإخوة)، فنختار الحساب اللي كلمة سره مطابقة
    const password = String(rawPass).trim();
    const matched = [];
    for (const s of approved) {
      if (s.passwordHash && await bcrypt.compare(password, String(s.passwordHash))) matched.push(s);
    }
    const student = matched[0] || null;

    if (!student) {
      return res.status(400).json({ error: 'كلمة المرور غير صحيحة. لو نسيتها، اطلب من مدرسك يعملك واحدة جديدة.' });
    }

    await guard.succeed();
    const mustChange = isWeak(password);
    // نفس الطالب عند كذا مدرس بنفس كلمة المرور: بنوحّد الهاش، وده اللي بيربط حساباته ببعض (studentIdentity)
    const twins = matched.filter(s => s.passwordHash !== student.passwordHash && !firstNamesDiffer(s.name, student.name));
    if (!mustChange && twins.length > 0) {
      await prisma.student.updateMany({ where: { id: { in: twins.map(s => s.id) } }, data: { passwordHash: student.passwordHash } });
    }
    const token = signToken(studentClaims(student), mustChange);

    const user = {
      id: student.id,
      name: student.name,
      role: 'STUDENT',
      parentPhone: student.parentPhone,
      phone: student.phone || student.studentPhone || student.parentPhone,
      groupName: student.group.name,
      subject: student.group.subject,
      teacherName: student.group.teacher.name,
      centerName: student.group.teacher.centerName
    };

    return res.json({
      message: 'تم تسجيل دخول الطالب بنجاح! 🎓',
      token,
      mustChangePassword: mustChange,
      user,
      student: user
    });
  } catch (err) {
    console.error('Student login error:', err);
    return res.status(500).json({ error: 'فشل تسجيل دخول الطالب' });
  }
};

// ==================== 4. فحص الجلسة الحالية ====================
exports.getMe = async (req, res) => {
  try {
    const { id, role } = req.user;

    if (role === 'SUPER_ADMIN') {
      const admin = await prisma.admin.findUnique({ where: { id }, select: { id: true, name: true, email: true, role: true } });
      return res.json({ user: admin });
    }

    if (role === 'TEACHER') {
      const teacher = await prisma.teacher.findUnique({
        where: { id },
        select: { id: true, name: true, phone: true, centerName: true, subscriptionStatus: true, role: true }
      });
      return res.json({ user: teacher });
    }

    if (role === 'STUDENT') {
      const student = await prisma.student.findUnique({
        where: { id },
        include: { group: { include: { teacher: { select: { name: true, centerName: true } } } } }
      });
      if (!student) return res.status(401).json({ error: 'الحساب ده مابقاش موجود' });
      return res.json({
        user: {
          id: student.id,
          name: student.name,
          role: 'STUDENT',
          groupName: student.group.name,
          teacherName: student.group.teacher.name,
          centerName: student.group.teacher.centerName
        }
      });
    }

    return res.status(400).json({ error: 'نوع الحساب غير معروف' });
  } catch (err) {
    return res.status(500).json({ error: 'فشل التحقق من الجلسة' });
  }
};

// ==================== 5. تغيير كلمة المرور ====================
exports.changePassword = async (req, res) => {
  try {
    const { id, role } = req.user;
    const { currentPassword, newPassword } = req.body || {};
    const model = { SUPER_ADMIN: 'admin', TEACHER: 'teacher', STUDENT: 'student' }[role];
    if (!model) return res.status(400).json({ error: 'نوع الحساب غير معروف' });

    const account = await prisma[model].findUnique({ where: { id }, ...(role === 'STUDENT' ? { include: { group: true } } : {}) });
    if (!account) return res.status(401).json({ error: 'الحساب ده مابقاش موجود' });

    const guard = await guardLogin(req, 'change', id);
    if (guard.blocked) return sendTooMany(res);
    const current = String(currentPassword ?? '').trim();
    if (!account.passwordHash || !await bcrypt.compare(current, String(account.passwordHash))) {
      return res.status(400).json({ error: 'كلمة المرور الحالية مش صح' });
    }
    await guard.succeed();
    const next = String(newPassword ?? '').trim();
    const problem = next === current ? 'اختار كلمة مرور مختلفة عن الحالية' : passwordProblem(next, account.phone);
    if (problem) return res.status(400).json({ error: problem });

    const passwordHash = await hashPassword(next);
    if (role === 'STUDENT') {
      // حساباته المربوطة عند باقي مدرسينه بتتغيّر معاه. وعند الافتراضية: كل تسجيل ليه لسه عليها
      const linked = (await findMemberships(account, { group: true })).map(m => m.id);
      if (isWeak(current)) {
        const phones = [account.phone, account.studentPhone, account.parentPhone].flatMap(getPhoneVariants);
        const same = await prisma.student.findMany({
          where: { status: { not: 'PENDING' }, OR: [{ phone: { in: phones } }, { studentPhone: { in: phones } }, { parentPhone: { in: phones } }] }
        });
        for (const s of same) {
          if (!linked.includes(s.id) && !firstNamesDiffer(s.name, account.name) && s.passwordHash && await bcrypt.compare(current, s.passwordHash)) linked.push(s.id);
        }
      }
      await prisma.student.updateMany({ where: { id: { in: linked } }, data: { passwordHash } });
    } else {
      await prisma[model].update({ where: { id }, data: { passwordHash } });
    }

    const claims = { SUPER_ADMIN: adminClaims, TEACHER: teacherClaims, STUDENT: studentClaims }[role]({ ...account, passwordHash });
    return res.json({ message: 'كلمة المرور اتغيّرت', token: signToken(claims) });
  } catch (err) {
    console.error('Change password error:', err);
    return res.status(500).json({ error: 'كلمة المرور مااتغيّرتش. جرّب تاني.' });
  }
};
