const prisma = require('../prisma');

// الكود العام للامتحان: كود واحد يشاركه المدرس مع المجموعة كلها، ولا يُربط باسم طالب.
// الامتحانات المنسوخة القديمة أنشأت كودها العام بدون اسم (null)، فنعاملها ككود عام أيضاً.
const GENERAL_CODE_NAME = 'عام';

const isGeneralCode = (accessCode) =>
  !!accessCode && (accessCode.studentName === GENERAL_CODE_NAME || accessCode.studentName === null);

// شرط Prisma لاختيار الكود العام فقط
const generalCodeWhere = {
  OR: [{ studentName: GENERAL_CODE_NAME }, { studentName: null }]
};

function generateShortCode(length = 6) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let result = '';
  for (let i = 0; i < length; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
}

// توليد كود غير مستخدم من قبل (الحقل code فريد في قاعدة البيانات)
async function generateUniqueCode(length = 6) {
  for (let i = 0; i < 20; i++) {
    const code = generateShortCode(length);
    const found = await prisma.accessCode.findUnique({ where: { code } });
    if (!found) return code;
  }
  return generateShortCode(length + 2);
}

async function createGeneralCode(examId) {
  const code = await generateUniqueCode(6);
  return prisma.accessCode.create({
    data: { examId, code, studentName: GENERAL_CODE_NAME }
  });
}

// يرجع الكود العام للامتحان، وينشئ واحداً جديداً لو مفقود
// (امتحانات قديمة اتربط كودها العام باسم أول طالب استخدمه قبل إصلاح الخطأ)
async function ensureGeneralCode(examId, knownCodes) {
  const codes = knownCodes || await prisma.accessCode.findMany({ where: { examId } });
  const existing = codes.find(isGeneralCode);
  if (existing) return existing;
  return createGeneralCode(examId);
}

module.exports = {
  GENERAL_CODE_NAME,
  isGeneralCode,
  generalCodeWhere,
  generateShortCode,
  generateUniqueCode,
  createGeneralCode,
  ensureGeneralCode
};
