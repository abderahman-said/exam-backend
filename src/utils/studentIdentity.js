// أنهي حسابات ومحاولات بتاعة نفس الطالب.
// رقم ولي الأمر مشترك بين الإخوة، والاسم بيتكرر بين طلبة مختلفين، فواحد منهم لوحده مش كفاية
const prisma = require('../prisma');
const { firstNamesDiffer, normalizeName, samePerson } = require('./subscription');
const { normalizePhone } = require('./phone');

// توليد جميع صيغ رقم الهاتف المحتملة لمطابقة تامة
function getPhoneVariants(phone) {
  if (!phone) return [];
  const raw = String(phone).trim();
  // الأرقام العربية (٠١٠…) والرقم من غير الصفر بيتوحّدوا الأول
  const standard = normalizePhone(raw).replace(/[^0-9]/g, '');
  const digits = raw.replace(/[^0-9]/g, '');
  const variants = new Set([raw, digits, standard]);
  if (standard.startsWith('0') && standard.length === 11) {
    variants.add(standard.substring(1));
    variants.add('20' + standard.substring(1));
    variants.add('+20' + standard.substring(1));
    variants.add('0020' + standard.substring(1));
  }
  return [...variants].filter(Boolean);
}

const sameTeacher = (other, student) => other.group?.teacherId === student.group?.teacherId;
const samePassword = (other, student) => Boolean(other.passwordHash) && other.passwordHash === student.passwordHash;
const isTrusted = (other, student) => sameTeacher(other, student) || samePassword(other, student);

const phonesOf = (student) => [...new Set([student.phone, student.studentPhone, student.parentPhone].flatMap(getPhoneVariants))];

/**
 * تسجيلات نفس الطالب عند كل مدرسينه: نفس الرقم ونفس الاسم الأول. student لازم يكون معاه group.
 * عند نفس المدرس لازم باقي الاسم كمان يكون زيه: حد سجّل نفسه برقم زميله واسمه الأول كان بيشوف نتايجه
 * عند مدرس تاني لازم كمان نفس هاش كلمة المرور (بيتوحّد لما الطالب يدخل بيها)، وإلا أي حد يعمل
 * حساب معلم ويسجّل طالب بنفس الرقم والاسم كان هيشوف نتايج الطالب الحقيقي
 */
async function findMemberships(student, include) {
  const phones = phonesOf(student);
  const matches = await prisma.student.findMany({
    where: { OR: [{ id: student.id }, { phone: { in: phones } }, { studentPhone: { in: phones } }, { parentPhone: { in: phones } }] },
    include
  });
  return matches.filter(s => s.id === student.id || (!firstNamesDiffer(s.name, student.name)
    && (samePassword(s, student) || (sameTeacher(s, student) && samePerson(s.name, student.name)))));
}

/**
 * محاولات الطالب، ومعاها الورق اللي اتصحّح من غير ما يتربط بحسابه.
 * memberships من findMemberships ومعاها group. attemptId: محاولة واحدة بس. unfinished: اللي ماتسلّمتش بس
 */
async function findOwnAttempts(student, memberships, { include, attemptId, unfinished } = {}) {
  const ids = memberships.map(m => m.id);
  const teacherIds = [...new Set(memberships.filter(m => m.status !== 'PENDING').map(m => m.group?.teacherId).filter(Boolean))];
  const name = student.name.trim();
  // ورقة عليها الاسم بس: بتاعته لو مفيش طالب تاني بنفس الاسم عند نفس المدرس
  const namesakes = name ? await prisma.student.findMany({
    where: {
      id: { notIn: ids }, status: { not: 'PENDING' }, group: { teacherId: { in: teacherIds } },
      OR: [{ name: { equals: name, mode: 'insensitive' } }, ...['phone', 'studentPhone', 'parentPhone'].map(f => ({ [f]: { in: phonesOf(student) } }))]
    },
    select: { name: true, group: { select: { teacherId: true } } }
  }) : [];
  const uniqueAt = teacherIds.filter(id => !namesakes.some(n => n.group.teacherId === id && n.name.trim().toLowerCase() === name.toLowerCase()));
  // ورقة من غير حساب، وطالب تاني عند نفس المدرس اسمه راكب عليها: مابتتحسبش بتاعته غير لو اسمه هو بالظبط
  const isMine = (a) => !firstNamesDiffer(a.studentName, name)
    && (normalizeName(a.studentName) === normalizeName(name)
      || !namesakes.some(n => n.group.teacherId === a.exam?.teacherId && samePerson(n.name, a.studentName)));

  const attempts = await prisma.examAttempt.findMany({
    where: {
      ...(attemptId ? { id: attemptId } : {}),
      ...(unfinished ? { isCompleted: false } : {}),
      OR: [
        { studentId: { in: ids } },
        { studentId: null, parentPhone: { in: phonesOf(student) }, exam: { teacherId: { in: teacherIds } } },
        ...(name && uniqueAt.length > 0
          ? [{ studentId: null, studentName: { equals: name, mode: 'insensitive' }, exam: { teacherId: { in: uniqueAt } } }]
          : [])
      ]
    },
    include,
    orderBy: { startedAt: 'desc' }
  });
  return attempts.filter(a => a.studentId || isMine(a));
}

module.exports = { getPhoneVariants, isTrusted, findMemberships, findOwnAttempts };
