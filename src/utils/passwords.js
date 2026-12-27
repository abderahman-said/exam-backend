const crypto = require('crypto');
const bcrypt = require('bcryptjs');

const DEFAULT_PASSWORD = '123456';
const WEAK = new Set([DEFAULT_PASSWORD, 'admin123', '1234567', '12345678', '123456789', '111111', '000000', '123123', '654321', 'password', 'qwerty']);
const MIN_LENGTH = 6;

const isWeak = (password) => WEAK.has(String(password).trim().toLowerCase());

/** رسالة للمستخدم لو كلمة المرور ماتنفعش، أو null */
function passwordProblem(password, phone) {
  const value = String(password ?? '').trim();
  if (value.length < MIN_LENGTH) return `كلمة المرور لازم تكون ${MIN_LENGTH} حروف أو أرقام على الأقل`;
  if (value.length > 72) return 'كلمة المرور طويلة زيادة';
  if (isWeak(value) || (phone && value === String(phone).trim())) return 'كلمة المرور دي سهلة وأي حد يخمّنها. اختار واحدة تانية';
  return null;
}

const hashPassword = (password) => bcrypt.hash(String(password).trim(), 10);

/** كلمة مرور مؤقتة لطالب، بتظهر للمعلم مرة واحدة */
function temporaryPassword() {
  let value;
  do value = String(crypto.randomInt(100000, 1000000)); while (isWeak(value));
  return value;
}
// مئات الطلبة في طلب واحد، فالتشفير هنا أخف. كلمة مرور 6 أرقام حمايتها من حد المحاولات
const hashTemporary = (password) => bcrypt.hash(password, 8);

/** أنهي هاشات منهم لسه على كلمة المرور الافتراضية. طلاب الدفعة الواحدة ليهم نفس الهاش فبيتفحص مرة */
async function defaultHashes(hashes) {
  const unique = [...new Set(hashes.filter(Boolean))];
  const checks = await Promise.all(unique.map(hash => bcrypt.compare(DEFAULT_PASSWORD, hash)));
  return new Set(unique.filter((_, i) => checks[i]));
}

module.exports = { isWeak, passwordProblem, hashPassword, temporaryPassword, hashTemporary, defaultHashes };
