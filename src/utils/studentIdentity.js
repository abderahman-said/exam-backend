// أنهي حسابات ومحاولات بتاعة نفس الطالب.
// رقم ولي الأمر مشترك بين الإخوة، والاسم بيتكرر بين طلبة مختلفين، فواحد منهم لوحده مش كفاية
const prisma = require('../prisma');
const { firstNamesDiffer } = require('./subscription');

// توليد جميع صيغ رقم الهاتف المحتملة لمطابقة تامة
function getPhoneVariants(phone) {
  if (!phone) return [];
  const raw = String(phone).trim();
  const digits = raw.replace(/[^0-9]/g, '');
  let standard = digits;
  if (digits.startsWith('20') && digits.length === 12) {
    standard = '0' + digits.substring(2);
  } else if (digits.startsWith('0020') && digits.length === 14) {
    standard = '0' + digits.substring(4);
  }
  const variants = new Set([raw, digits, standard]);
  if (standard.startsWith('0') && standard.length === 11) {
    variants.add(standard.substring(1));
    variants.add('20' + standard.substring(1));
    variants.add('+20' + standard.substring(1));
    variants.add('0020' + standard.substring(1));
  }
  return [...variants].filter(Boolean);
}

const isTrusted = (other, student) => other.group?.teacherId === student.group?.teacherId
  || Boolean(other.passwordHash) && other.passwordHash === student.passwordHash;

const phonesOf = (student) => [...new Set([student.phone, student.studentPhone, student.parentPhone].flatMap(getPhoneVariants))];

/**
 * تسجيلات نفس الطالب عند كل مدرسينه: نفس الرقم ونفس الاسم الأول. student لازم يكون معاه group.
 * عند مدرس تاني لازم كمان نفس هاش كلمة المرور (بيتوحّد لما الطالب يدخل بيها)، وإلا أي حد يعمل
 * حساب معلم ويسجّل طالب بنفس الرقم والاسم كان هيشوف نتايج الطالب الحقيقي
 */
async function findMemberships(student, include) {
  const phones = phonesOf(student);
  const matches = await prisma.student.findMany({
    where: { OR: [{ id: student.id }, { phone: { in: phones } }, { studentPhone: { in: phones } }, { parentPhone: { in: phones } }] },
    include
  });
  return matches.filter(s => s.id === student.id || (!firstNamesDiffer(s.name, student.name) && isTrusted(s, student)));
}

/**
 * محاولات الطالب، ومعاها الورق اللي اتصحّح من غير ما يتربط بحسابه.
 * memberships من findMemberships ومعاها group. attemptId: محاولة واحدة بس
 */
async function findOwnAttempts(student, memberships, { include, attemptId } = {}) {
  const ids = memberships.map(m => m.id);
  const teacherIds = [...new Set(memberships.filter(m => m.status !== 'PENDING').map(m => m.group?.teacherId).filter(Boolean))];
  const name = student.name.trim();
  // ورقة عليها الاسم بس: بتاعته لو مفيش طالب تاني بنفس الاسم عند نفس المدرس
  const namesakes = name ? await prisma.student.findMany({
    where: { id: { notIn: ids }, name: { equals: name, mode: 'insensitive' }, group: { teacherId: { in: teacherIds } } },
    select: { group: { select: { teacherId: true } } }
  }) : [];
  const uniqueAt = teacherIds.filter(id => !namesakes.some(n => n.group.teacherId === id));

  const attempts = await prisma.examAttempt.findMany({
    where: {
      ...(attemptId ? { id: attemptId } : {}),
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
  return attempts.filter(a => a.studentId || !firstNamesDiffer(a.studentName, student.name));
}

module.exports = { getPhoneVariants, isTrusted, findMemberships, findOwnAttempts };
