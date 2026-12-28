// دالة تنظيف وتوحيد أرقام الهواتف (تحويل الأرقام العربية، إزالة الرموز الاتجاهية، المسافات، والبادئات الدولية)
function normalizePhone(input) {
  if (input === null || input === undefined) return '';
  const arabicDigits = '٠١٢٣٤٥٦٧٨٩';
  let str = String(input)
    .replace(/[٠-٩]/g, d => arabicDigits.indexOf(d))
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F]/g, '')
    .trim()
    .replace(/[\s\-\(\)]/g, '');

  if (str.startsWith('+20')) str = '0' + str.slice(3);
  else if (str.startsWith('0020')) str = '0' + str.slice(4);
  else if (str.startsWith('20') && str.length === 12) str = '0' + str.slice(2);
  else if (str.length === 10 && str.startsWith('1')) str = '0' + str;
  // «+20 010…»: كود الدولة ومعاه الصفر
  if (/^001\d{9}$/.test(str)) str = str.slice(1);

  return str;
}

module.exports = { normalizePhone };
