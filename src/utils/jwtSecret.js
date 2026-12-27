const crypto = require('crypto');

// مفاتيح كانت مكتوبة في الكود أو في ملف المثال، فأي حد يقدر يعمل بيها توكن
const PUBLIC_SECRETS = new Set(['smart-exam-secret-key-2026']);
const configured = process.env.JWT_SECRET?.trim();
const isPrivate = configured && !PUBLIC_SECRETS.has(configured) && !/^(replace|your|change)[-_ ]/i.test(configured);

// من غير JWT_SECRET: مفتاح مشتق من رابط قاعدة البيانات، لأنه سر موجود على السيرفر بس
function derived() {
  if (!process.env.DATABASE_URL) throw new Error('JWT_SECRET is missing');
  console.warn('JWT_SECRET is missing or public, using a key derived from DATABASE_URL');
  return crypto.createHmac('sha256', process.env.DATABASE_URL).update('kontrol-jwt').digest('hex');
}

module.exports = { JWT_SECRET: isPrivate ? configured : derived() };
