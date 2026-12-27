// مقارنة الإجابات القصيرة (أكمل والاختياري) من غير ذكاء اصطناعي.
// القاعدة: RIGHT أو WRONG لما نكون متأكدين بس. أي حاجة غير كده UNSURE وتتراجع بطريقة تانية
const MATCH = { RIGHT: 'RIGHT', WRONG: 'WRONG', UNSURE: 'UNSURE' };

const LETTERS = { 'ا': 'أ', 'أ': 'أ', 'إ': 'أ', 'آ': 'أ', a: 'أ', 'ب': 'ب', b: 'ب', 'ج': 'ج', c: 'ج', 'د': 'د', d: 'د' };
const SUPERSCRIPTS = { '⁰': '0', '¹': '1', '²': '2', '³': '3', '⁴': '4', '⁵': '5', '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9', '⁻': '-', '⁺': '+' };

// الوحدات المعروفة بكل طرق كتابتها. اللي مش هنا بيتقارن زي ما هو مكتوب
const UNITS = [
  ['a', 'امبير', 'ampere', 'amp'], ['v', 'فولت', 'volt'], ['ω', 'اوم', 'ohm'], ['w', 'وات', 'واط', 'watt'],
  ['j', 'جول', 'joule'], ['n', 'نيوتن', 'newton'], ['hz', 'هرتز', 'hertz'], ['m', 'م', 'متر', 'meter', 'metre'],
  ['cm', 'سم', 'سنتيمتر'], ['mm', 'مم', 'مليمتر'], ['km', 'كم', 'كيلومتر'], ['s', 'ث', 'ثانيه', 'ثواني', 'sec', 'second'],
  ['kg', 'كجم', 'كيلوجرام'], ['g', 'جم', 'جرام', 'gram'], ['m/s', 'م/ث', 'متر/ثانيه'], ['m/s^2', 'م/ث^2'],
  ['cm^2', 'سم^2', 'سم2', 'cm2'], ['m^2', 'م^2', 'م2', 'm2'], ['cm^3', 'سم^3', 'سم3', 'cm3'], ['m^3', 'م^3', 'م3', 'm3'],
  ['h', 'ساعه', 'ساعات', 'hour', 'hours'], ['min', 'دقيقه', 'دقايق', 'دقاءق', 'minute', 'minutes'], ['km/h', 'كم/س', 'كم/ساعه'], ['mg', 'مجم', 'مليجرام'],
  ['l', 'لتر', 'liter', 'litre'], ['ml', 'مل', 'مليلتر'], ['c', 'كولوم', 'coulomb'], ['pa', 'باسكال', 'pascal'],
  ['°', 'درجه', 'درجات', 'degree'], ['°c', 'درجهمييويه', 'درجهسيليزيه', 'م°', 'c°'], ['mol', 'مول', 'mole'], ['%', 'فيالميه', 'بالميه']
];
// نفس الكمية بوحدة تانية: 1 كم = 1000 م. [النوع، كام من الوحدة الأساسية]
const UNIT_SIZE = {
  km: ['L', 1000], m: ['L', 1], cm: ['L', 0.01], mm: ['L', 0.001], kg: ['M', 1000], g: ['M', 1], mg: ['M', 0.001],
  h: ['T', 3600], min: ['T', 60], s: ['T', 1], 'm/s': ['V', 1], 'km/h': ['V', 1 / 3.6], l: ['C', 1000], ml: ['C', 1],
  'm^2': ['A', 10000], 'cm^2': ['A', 1], 'm^3': ['C', 1e6], 'cm^3': ['C', 1]
};
const UNIT_NAMES = new Map(UNITS.flatMap(names => names.map(name => [name, names[0]])));

function toOptionLetter(value) {
  const text = String(value ?? '').trim().toLowerCase();
  return LETTERS[text] || '';
}

// بنوحّد شكل الكتابة، من غير ما نشيل السالب أو العلامة العشرية أو علامات الحساب لأنها بتغيّر الإجابة
const expandContractions = (text) => text
  .replace(/\bcan['’`]?t\b/gi, 'can not').replace(/\bwon['’`]?t\b/gi, 'will not').replace(/\bcannot\b/gi, 'can not')
  .replace(/\b(is|are|was|were|do|does|did|has|have|had|would|could|should|must)n['’`]?t\b/gi, '$1 not');

function normalize(text) {
  return expandContractions(String(text ?? ''))
    .replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁺]+/g, run => `^${[...run].map(c => SUPERSCRIPTS[c]).join('')}`)
    .replace(/(\d)([½¼¾])/g, '$1 $2')
    .replace(/≠/g, '!=')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\u061c\ufeff]/g, '')
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[٠-٩]/g, d => d.charCodeAt(0) - 0x660)
    .replace(/[۰-۹]/g, d => d.charCodeAt(0) - 0x6f0)
    .replace(/٫/g, '.').replace(/٬/g, '').replace(/٪/g, '%')
    .replace(/[أإآٱ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/[ؤئ]/g, 'ء')
    .replace(/[−–—‐‑]/g, '-').replace(/[×✕∗⋅·]/g, '*').replace(/[÷⁄∕]/g, '/')
    .replace(/(\d)\s*x\s*(?=10)/g, '$1*')
    .replace(/(\d),(?=\d{3}(?!\d))/g, '$1')
    .replace(/([\u0621-\u064A]) *- *(?=[\u0621-\u064A])/g, '$1 ')
    .replace(/(?<![\d.])\.(?=\d)/g, '0.')
    .replace(/(?<!\d)\.|\.(?!\d)/g, ' ')
    .replace(/(?<!\d)!(?!=)/g, ' ')
    .replace(/(\d) *e *([+-]?\d+)(?![\p{L}\d])/gu, '$1*10^$2')
    .replace(/\^\(([+-]?\d+)\)/g, '^$1')
    .replace(/((?:^|\s|\d)(?:م|سم|مم|كم|متر|سنتيمتر)) مربعه?(?!\p{L})/gu, '$1^2')
    .replace(/((?:^|\s|\d)(?:م|سم|مم|كم|متر|سنتيمتر)) مكعبه?(?!\p{L})/gu, '$1^3')
    .replace(/(?<=(?:^|[/\s\d])(?:م|سم|مم|كم|ث|m|cm|mm|km|s))([23])(?![\d\p{L}])/gu, '^$1')
    .replace(/^\s*(\d)([+-])\s*$/, '$2$1')
    .replace(/[^\p{L}\p{N}\p{Sm}\s.!\-*/^%°()[\]{},;:|]/gu, ' ')
    .replace(/[;:،]+/g, ' ')
    .replace(/\s*([+*/^=<>])\s*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

const squash = (normalized) => normalized.replace(/[,|]/g, ' ').replace(/(\d)\s+(?=\d)/g, '$1_').replace(/\s+/g, '');

// من غير مسافات ولا «ال» التعريف. المسافة بين رقمين بتفضل: «1 2» مش «12»
function compact(normalized) {
  return normalized
    .replace(/[,|]/g, ' ')
    .replace(/(^|\s)ال(?=[\u0621-\u064A]{3})/g, '$1')
    .replace(/^\((.*)\)$/, (whole, inner) => (/[()]/.test(inner) ? whole : inner))
    .replace(/(\d)\s+(?=\d)/g, '$1_')
    .replace(/\s+/g, '');
}

// «جول» هي Joule. الرمز لوحده لأ: سؤال «اكتب رمز الوحدة» إجابته الرمز مش الاسم
const sameUnitName = (a, b) => a.length > 2 && b.length > 2 && UNIT_NAMES.has(a) && UNIT_NAMES.get(a) === UNIT_NAMES.get(b);

const VARIABLE = /^([a-z\u0621-\u064A]{1,2})=(?=[^=]+$)/;
const withoutVariable = (normalized) => normalized.replace(VARIABLE, '');
const variableOf = (normalized) => VARIABLE.exec(normalized)?.[1] || null;

function parseQuantity(normalized) {
  const text = withoutVariable(normalized).replace(/\s+/g, ' ').replace(/^([+-]?)10\^(?=[+-]?\d)/, '$11*10^');
  const match = /^([+-]?) ?(\d+(?:\.\d+)?)(?: (\d+)\/(\d+)|\/(\d+(?:\.\d+)?))?(?:\*10(?:\^|\*\*)?([+-]?\d+))? ?(.*)$/.exec(text);
  if (!match) return null;
  const [, sign, base, top, bottom, divisor, power, rest] = match;
  // باقي النص لازم يكون وحدة بس، مش عملية حسابية أو رقم تاني
  if (/[+*=<>()]|^[/^-]/.test(rest) || (/\d/.test(rest) && !/^\D*[23]$/.test(rest)) || rest.split(' ').length > 2) return null;
  let value = parseFloat(base);
  if (top) value += Number(top) / Number(bottom);
  if (divisor) value /= parseFloat(divisor);
  if (power) value *= 10 ** Number(power);
  if (!Number.isFinite(value)) return null;
  const unit = rest.replace(/\s+/g, '');
  return { value: sign === '-' ? -value : value, unit: UNIT_NAMES.get(unit) || unit };
}

const near = (a, b, tolerance) => Math.abs(a - b) <= tolerance * Math.max(Math.abs(a), Math.abs(b));

const isPowerOfTen = (ratio) => Math.abs(Math.log10(ratio) - Math.round(Math.log10(ratio))) < 1e-9;

// «أوم، Ohm» إجابتين مقبولتين. لكن «1/2» و«م/ث» و«(2، 3)» و«1,000» إجابة واحدة
function acceptedAnswers(key) {
  const raw = String(key ?? '');
  const parts = [];
  let depth = 0;
  let current = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if ('([{'.includes(ch)) depth++;
    if (')]}'.includes(ch)) depth = Math.max(0, depth - 1);
    const digitsAround = /[\d٠-٩]/.test(raw[i - 1] || '') && /^[\d٠-٩]{3}(?![\d٠-٩])/.test(raw.slice(i + 1));
    const comma = ch === '،' || ch === '|' || ch === '\n' || (ch === ',' && !digitsAround);
    if (depth === 0 && comma) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts
    .flatMap(part => part.split(/\s+(?:أو|او|or)\s+/i))
    .flatMap(part => {
      // الشرطة بتفصل بين كلمتين كاملتين بس، مش كسر ولا وحدة
      const words = part.split('/');
      return words.length > 1 && words.every(w => /^\s*[a-z\u0621-\u064A ]{4,}\s*$/i.test(w)) ? words : [part];
    })
    .map(part => part.trim())
    .filter(Boolean);
}

// في الرموز العلمية حجم الحرف بيغيّر المعنى: CO غير Co، وNa مش na
const isSymbol = (text) => /^[A-Z][a-z]$/.test(text) || /^[A-Za-z0-9+\-()^]{2,14}$/.test(text) && (text.match(/[A-Z]/g) || []).length > (/\d/.test(text) ? 0 : 1);
const looksAmbiguous = (key) => /[\d٠-٩]\s*,\s*[\d٠-٩]/.test(String(key ?? ''));

/* ============ كلمات معناها عكس بعض ============ */

// في كل سطر: كلمتين من خانتين مختلفتين عمرهم ما يبقوا نفس الإجابة، والكلمات اللي في نفس الخانة معناها واحد
const EXCLUSIVE = [
  ['طردي', 'عكسي'], ['موجب', 'سالب', 'متعادل'], ['طارد', 'ماص'], ['حمضي', 'قاعدي قلوي', 'متعادل'],
  ['يزداد تزداد يزيد تزيد زياده يزدادوا', 'يقل تقل ينقص تنقص نقصان يتناقص تتناقص', 'ثابت يثبت تثبت'],
  ['اكبر', 'اصغر'], ['اعلي', 'ادني'], ['اسرع', 'ابطء'], ['مقعر', 'محدب'], ['حقيقي', 'تقديري'], ['معتدل', 'مقلوب'], ['مكبر', 'مصغر'],
  ['اول', 'ثاني ثان', 'ثالث', 'رابع', 'خامس', 'سادس'], ['احادي', 'ثناءي', 'ثلاثي', 'رباعي', 'خماسي', 'سداسي'],
  ['مرفوع', 'منصوب', 'مجرور', 'مجزوم'], ['نعم', 'لا'], ['صح صحيح', 'خطا خاطء غلط'],
  ['increases increase', 'decreases decrease'], ['positive', 'negative', 'neutral'], ['yes', 'no'], ['true', 'false'],
  ['greater larger bigger', 'smaller less'], ['directly', 'inversely'], ['exothermic', 'endothermic'], ['acidic', 'basic alkaline']
].map(groups => groups.map(words => words.split(' ')));
const NEGATIONS = new Set(['لا', 'لم', 'لن', 'ليس', 'ليست', 'غير', 'مش', 'مو', 'not']);

const stem = (word) => word.replace(/^ال(?=.{3})/, '').replace(/(?<=.{3})[اه]$/, '');
// كلمة بتتقال قبل الإجابة ومابتغيّرش معناها
const LEAD_IN = new Set(['علاقه', 'تناسب', 'هو', 'هي'].map(stem));
const EXCLUSIVE_SLOTS = new Map();
EXCLUSIVE.forEach((groups, row) => groups.forEach((words, slot) => words.forEach(w => {
  const key = stem(w);
  EXCLUSIVE_SLOTS.set(key, [...(EXCLUSIVE_SLOTS.get(key) || []), { row, slot }]);
})));

const wordsOf = (normalized) => normalized.split(/[^\p{L}\p{N}]+/u).filter(Boolean).map(w => w.replace(/^ال(?=.{3})/, ''));

/** SAME: نفس المعنى. OPPOSITE: عكس بعض. null: مالهمش علاقة في القايمة */
// «سالب» و«سالبة» واحد في القايمة بس. برّه القايمة «معلم» غير «معلمة»، و«ثلاث» غير «ثلاثة»
const slotsOf = (word) => EXCLUSIVE_SLOTS.get(stem(word)) || [];
function compareWords(a, b) {
  if (a === b) return 'SAME';
  const [left, right] = [slotsOf(a), slotsOf(b)];
  for (const x of left) {
    const y = right.find(r => r.row === x.row);
    if (y) return x.slot === y.slot ? 'SAME' : 'OPPOSITE';
  }
  return null;
}

/** إجابتين نفس الكلمات بالترتيب، والفرق بس كلمة معكوسة أو نفي. null: مش الحالة دي */
function compareMeaning(student, model) {
  // كلام بس: في الرموز والأرقام أي علامة صغيرة بتغيّر الإجابة
  if (![student, model].every(t => /^[\p{L}\s]+$/u.test(t))) return null;
  const read = (normalized) => {
    let words = wordsOf(normalized);
    while (words.length > 1 && LEAD_IN.has(stem(words[0]))) words = words.slice(1);
    const kept = words.filter(w => !NEGATIONS.has(w));
    return words.length === 1 ? { words, negative: false } : { words: kept, negative: (words.length - kept.length) % 2 === 1 };
  };
  const [a, b] = [read(student), read(model)];
  if (!a.words.length || a.words.length !== b.words.length) return null;
  const pairs = a.words.map((w, i) => compareWords(w, b.words[i]));
  if (pairs.includes(null)) return null;
  const opposites = pairs.filter(p => p === 'OPPOSITE').length;
  if (opposites === 0) return a.negative === b.negative ? MATCH.RIGHT : MATCH.WRONG;
  // «مش طردي» ممكن يقصد بيها عكسي، وممكن لأ
  return opposites === 1 && !a.negative && !b.negative ? MATCH.WRONG : null;
}

const NUMBER_WORDS = new Map([
  'صفر zero', 'واحد واحده one', 'اثنان اثنين اتنين اثنتان اثنتين two', 'ثلاثه ثلاث تلاته three', 'اربعه اربع four', 'خمسه خمس five',
  'سته ست six', 'سبعه سبع seven', 'ثمانيه ثماني ثمان تمانيه eight', 'تسعه تسع nine', 'عشره عشر ten'
].flatMap((words, value) => words.split(' ').map(w => [w, String(value)])));

// الطالب بيقول إنه مايعرفش، أو كاتب شرطة مكان الإجابة
const isNoAnswer = (normalized) => !/[\p{L}\p{N}\p{Sm}%°^*/]/u.test(normalized)
  || /^(?:(?:انا )?(?:مش|لا|ما) ?(?:عارف|عارفه|اعرف|اعلم|فاكر|فاكره|متاكد)(?: الاجابه| الحل)?|معرفش|ماعرفش|مش فاهم|لا ادري|نسيت|i don t know|i do not know|idk)$/.test(normalized);

/* ============ إجابة فيها أكتر من جزء ============ */

const expandPlusMinus = (part) => {
  const value = /^\s*(?:±|\+\s*[/\\]?\s*-)\s*(.+)$/.exec(part)?.[1];
  return value ? [value, `-${value}`] : [part];
};

// كل القيم اللي الطالب كاتبها، بأي فاصل
const splitParts = (text) => String(text ?? '').split(/[،|\n;؛]|,(?!\d{3}(?!\d))|\s+(?:و|أو|او|and|or)\s+/i).flatMap(expandPlusMinus).map(p => p.trim()).filter(Boolean);

// «الأكسجين والهيدروجين»: الواو لازقة في الكلمة التانية
const splitAttached = (text) => splitParts(String(text ?? '').replace(/\s+و(?=[\u0621-\u064A]{3})/g, ' | '));

// «{2، 3}» مجموعة حل: الترتيب مايفرقش
const withoutBraces = (text) => String(text ?? '').trim().replace(/^\{([^{}]*)\}$/, '$1');

const isLatin = (text) => /[a-z]/.test(text) && !/[\u0621-\u064A]/.test(text);
const isArabic = (text) => /[\u0621-\u064A]/.test(text) && !/[a-z]/.test(text);

// نفس الإجابة بشكل تاني: بلغة تانية، أو إملاء تاني، أو جزء منها
function sameAnswer(a, b) {
  const [x, y] = [normalize(a), normalize(b)];
  if (isLatin(x) && isArabic(y) || isArabic(x) && isLatin(y)) return true;
  if (matchOne(a, b) === MATCH.RIGHT) return true;
  const [p, q] = [parseQuantity(x), parseQuantity(y)];
  if (p || q) return Boolean(p && q) && (near(p.value, q.value, 0.02) || p.unit !== q.unit && isPowerOfTen(Math.abs(p.value / q.value)));
  if (compareMeaning(x, y) === MATCH.WRONG) return false;
  const [m, n] = [compact(x), compact(y)];
  return m.length > 2 && n.length > 2 && (m.includes(n) || n.includes(m) || looksLikeTypo(a, b));
}

/**
 * المفتاح فيه كذا إجابة وبينهم فاصلة أو واو، وممكن السؤال طالبهم كلهم: «س = 2، 3» أو «العنصران هما ...».
 * null: إجابة واحدة، أو نفس الإجابة مكتوبة بكذا شكل زي «أوم، Ohm»، أو المدرس كاتب «أو»
 */
function requiredParts(key, questionText) {
  const raw = withoutBraces(key);
  if (/[([{]/.test(raw) || /\s(?:أو|او|or)\s/i.test(raw)) return null;
  const parts = splitParts(raw);
  if (parts.length > 1) return asksForMany(questionText) || !parts.every(p => sameAnswer(p, parts[0])) ? parts : null;
  if (!asksForMany(questionText)) return null;
  const attached = splitAttached(raw);
  return attached.length > 1 ? attached : null;
}

const asksForMany = (questionText) => /(?:^|\s)و?(?:هما|هم|هن)(?=[\s:.…_-]|$)/.test(String(questionText ?? '').replace(/[\u064B-\u0652]/g, ''));
const ordered = (questionText) => /ترتيب|التوالي/.test(String(questionText ?? ''));

/** كلهم موجودين بأي ترتيب: RIGHT. أي حاجة ناقصة أو زيادة: UNSURE */
function matchAllParts(studentAnswer, parts, questionText) {
  const written = withoutBraces(studentAnswer);
  for (const given of [splitParts(written), splitAttached(written)]) {
    if (given.length !== parts.length) continue;
    const left = [...parts];
    const found = given.every((g, i) => {
      const at = ordered(questionText) ? (matchShortAnswer(g, parts[i]) === MATCH.RIGHT ? 0 : -1) : left.findIndex(p => matchShortAnswer(g, p) === MATCH.RIGHT);
      if (at < 0) return false;
      left.splice(at, 1);
      return true;
    });
    if (found) return MATCH.RIGHT;
  }
  return MATCH.UNSURE;
}

/** كام جزء من المطلوب موجود أكيد في إجابة الطالب */
function countFoundParts(studentAnswer, parts) {
  const given = splitParts(withoutBraces(studentAnswer));
  return parts.filter(p => given.some(g => matchShortAnswer(g, p) === MATCH.RIGHT)).length;
}

/* ============ المقارنة ============ */

const isYear = (q) => !q.unit && Number.isInteger(q.value) && q.value >= 1000 && q.value <= 2100;

// تقريب كسر أو رقم أدق منه: 0.67 بدل 2/3. بنقبله لوحدنا لو على الأقل رقمين بعد العلامة
function isRounded(student, model, typed) {
  const decimals = /^\s*-?\d+\.(\d+)/.exec(normalize(typed))?.[1].length;
  return decimals > 0 && decimals <= 15 && Number(model.toFixed(decimals)) === student ? decimals : 0;
}

/** قيمتين: RIGHT نفس الرقم والوحدة، WRONG بعيد عنه أكيد، UNSURE تقريب أو وحدة محتاجين رأي */
function compareQuantities(student, expected, { typed, key, questionText }) {
  const sameUnit = student.unit === expected.unit;
  if (sameUnit && near(student.value, expected.value, 1e-9)) {
    // «+2» شحنة أو تكافؤ: الإشارة جزء من الإجابة
    return /^\s*\+/.test(normalize(key)) && !/^\s*\+/.test(normalize(typed)) ? MATCH.UNSURE : MATCH.RIGHT;
  }
  const rounded = isRounded(student.value, expected.value, typed);
  if (rounded) return sameUnit && rounded > 1 && /\d\/\d/.test(normalize(key)) ? MATCH.RIGHT : MATCH.UNSURE;
  // «1.000» ممكن تكون ألف
  if (/^-?\d{1,3}\.\d{3}(?!\d)/.test(normalize(typed)) && near(student.value * 1000, expected.value, 1e-9)) return MATCH.UNSURE;
  if (sameUnit && isYear(student) && isYear(expected) && /سنة|عام|تاريخ/.test(String(questionText ?? ''))) return MATCH.WRONG;

  const [a, b] = [UNIT_SIZE[student.unit], UNIT_SIZE[expected.unit]];
  if (student.unit && expected.unit && !sameUnit) {
    // وحدتين نعرفهم من نفس النوع: نحوّل ونقارن. نفس القيمة بوحدة تانية رأي، لأن السؤال ممكن يكون محدد الوحدة
    if (a && b && a[0] === b[0]) return near(student.value * a[1], expected.value * b[1], 0.02) ? MATCH.UNSURE : MATCH.WRONG;
    return MATCH.UNSURE;
  }
  // من غير وحدة ممكن يكون حوّلها: 1000 بدل «1 كم»، و0.5 بدل «50%»
  if (expected.unit && !student.unit && student.value && expected.value && isPowerOfTen(Math.abs(expected.value / student.value))) return MATCH.UNSURE;
  if (student.unit && !expected.unit) return MATCH.UNSURE;
  return near(student.value, expected.value, 0.02) ? MATCH.UNSURE : MATCH.WRONG;
}

function matchOne(studentAnswer, answer, questionText) {
  const student = normalize(studentAnswer);
  const model = normalize(answer);
  const [mine, theirs] = [variableOf(student), variableOf(model)];
  // «ص = 5» مكان «س = 5»، أو حرف السؤال ماجابش سيرته
  const otherVariable = mine && mine !== theirs && (theirs || (questionText && !wordsOf(normalize(questionText)).includes(mine)));

  const same = compact(student) === compact(model)
    || squash(student) === squash(model)
    || sameUnitName(squash(student), squash(model))
    || compact(withoutVariable(student)) === compact(withoutVariable(model));
  if (same) {
    const typed = String(studentAnswer).normalize('NFKC').trim();
    // «رمز البوتاسيوم»: K غير k. وبرّه الرموز حرف واحد مايفرقش
    const symbol = isSymbol(answer) || /رمز|صيغ|symbol|formula/i.test(String(questionText ?? ''));
    const symbolDiffers = symbol && /[A-Za-z]/.test(typed) && typed.replace(/\s/g, '') !== answer.replace(/\s/g, '');
    return symbolDiffers || otherVariable ? MATCH.UNSURE : MATCH.RIGHT;
  }

  // «عشرة» و«10». لو الاتنين كلام، شكل الكلمة ممكن يكون هو السؤال (خمس وخمسة)
  const [a, b] = [squash(student), squash(model)];
  const spelled = /^\d+$/.test(b) ? NUMBER_WORDS.get(a) : null;
  const [givenText, keyText] = [spelled || studentAnswer, /^\d+$/.test(a) && NUMBER_WORDS.has(b) ? NUMBER_WORDS.get(b) : answer];
  const [quantity, expected] = [parseQuantity(normalize(givenText)), parseQuantity(normalize(keyText))];
  if (quantity && expected) {
    const verdict = compareQuantities(quantity, expected, { typed: givenText, key: keyText, questionText });
    return verdict === MATCH.RIGHT && otherVariable ? MATCH.UNSURE : verdict;
  }

  if (a.length > 2 && b.length > 2 && UNIT_NAMES.has(a) && UNIT_NAMES.has(b)) return MATCH.WRONG;
  return compareMeaning(student, model) || MATCH.UNSURE;
}

function matchShortAnswer(studentAnswer, key, questionText) {
  const accepted = [...new Set([String(key ?? '').trim(), ...acceptedAnswers(key)])].filter(a => normalize(a));
  const student = normalize(studentAnswer);
  // «-» ممكن تكون هي الإجابة نفسها
  if (!student || (isNoAnswer(student) && !accepted.some(a => normalize(a) === student))) return MATCH.WRONG;
  if (accepted.length === 0) return MATCH.UNSURE;

  // المفتاح كله الأول، وبعده كل بديل لوحده. المفتاح المركّب نفسه مايتحسبش «غلط» لوحده
  const verdicts = accepted.map(answer => matchOne(studentAnswer, answer, questionText));
  if (verdicts.includes(MATCH.RIGHT)) return MATCH.RIGHT;
  const judged = verdicts.slice(accepted.length > 1 ? 1 : 0);
  return !looksAmbiguous(key) && judged.every(v => v === MATCH.WRONG) ? MATCH.WRONG : MATCH.UNSURE;
}

// «عدد البروتونات ...... وعدد النيوترونات ......»: كل مجموعة نقط أو شرط فراغ
const countBlanks = (questionText) => (String(questionText ?? '').match(/(?:\.\s?){3,}|…+|_{2,}|-{4,}/g) || []).length;

/** إجابة كل فراغ لوحدها، لو السؤال فيه كذا فراغ والمفتاح فيه إجابة لكل واحد. null: فراغ واحد */
function blankKeys(key, questionText) {
  const count = countBlanks(questionText);
  if (count < 2) return null;
  const clean = (parts) => parts.map(p => p.trim()).filter(Boolean);
  const raw = String(key ?? '');
  const ways = [clean(raw.split(/[،|\n]|,(?!\d{3}(?!\d))/)), clean(raw.split(/[،|\n]|,(?!\d{3}(?!\d))|\s+و\s*(?=\S)/))];
  return ways.find(parts => parts.length === count) || null;
}

/** إجابة الطالب مقسّمة على الفراغات بنفس العدد، والفراغ اللي سابه نص فاضي. null: مش عارفين أنهي جزء لأنهي فراغ */
function studentBlanks(studentAnswer, count) {
  const raw = String(studentAnswer ?? '');
  // صفحة الطالب بتبعت كل فراغ في خانته: «11 | 12»
  if (raw.includes('|')) {
    const parts = raw.split('|').map(p => p.trim());
    return parts.length === count ? parts : null;
  }
  const clean = (separator) => raw.split(separator).map(p => p.trim()).filter(Boolean);
  const ways = [clean(/[،\n;؛]|,(?!\d{3}(?!\d))|\s+و\s+/), clean(/\s+/)];
  return ways.find((parts, i) => parts.length === count && (i === 0 || parts.every(p => /^[-+]?[\d٠-٩.٫/]+$/.test(p)))) || null;
}

/** حكم كل فراغ لوحده. null: فراغ واحد، أو إجابة الطالب مش متقسّمة على الفراغات */
function matchBlanks(studentAnswer, key, questionText) {
  const keys = blankKeys(key, questionText);
  const given = keys && studentBlanks(studentAnswer, keys.length);
  if (!given) return null;
  // نفس الإجابات بس متبدّلة: ممكن السؤال مايهموش الترتيب، فمانحكمش لوحدنا
  const verdicts = given.map((g, i) => matchShortAnswer(g, keys[i], questionText));
  const swapped = !verdicts.every(v => v === MATCH.RIGHT) && given.every(g => keys.some(k => matchShortAnswer(g, k) === MATCH.RIGHT));
  return swapped ? null : { given, keys, verdicts };
}

/** زي matchShortAnswer، بس الفاصلة بين فراغين معناها «و» مش «أو»: لازم كلهم يبقوا صح وبالترتيب */
function matchFillBlank(studentAnswer, key, questionText) {
  if (!blankKeys(key, questionText)) {
    const parts = requiredParts(key, questionText);
    if (!parts) return matchShortAnswer(studentAnswer, key, questionText);
    const all = matchAllParts(studentAnswer, parts, questionText);
    if (all === MATCH.RIGHT) return all;
    // جزء من المطلوب مش إجابة صح ولا غلط أكيد
    return matchShortAnswer(studentAnswer, key, questionText) === MATCH.WRONG ? MATCH.WRONG : MATCH.UNSURE;
  }
  if (!compact(normalize(String(studentAnswer ?? '').replace(/\|/g, ' ')))) return MATCH.WRONG;
  const blanks = matchBlanks(studentAnswer, key, questionText);
  if (!blanks) return MATCH.UNSURE;
  if (blanks.verdicts.every(v => v === MATCH.RIGHT)) return MATCH.RIGHT;
  return blanks.verdicts.every(v => v === MATCH.WRONG) ? MATCH.WRONG : MATCH.UNSURE;
}

function matchChoice(studentAnswer, key) {
  const expected = toOptionLetter(key);
  if (expected) return toOptionLetter(studentAnswer) === expected;
  const student = compact(normalize(studentAnswer));
  return Boolean(student) && student === compact(normalize(key));
}

/** كلمة في العنصر المطلوب والطالب كاتب عكسها: طردي وعكسي، يزيد ويقل */
function hasOppositeWord(required, written) {
  const [a, b] = [required, written].map(t => wordsOf(normalize(t)));
  return a.some(w => slotsOf(w).length && !b.some(x => compareWords(w, x) === 'SAME') && b.some(x => compareWords(w, x) === 'OPPOSITE'));
}

/** كلمتين قريبين في الكتابة: غلطة إملاء، أو مصطلح تاني خالص (ميتوزي وميوزي) */
function looksLikeTypo(studentAnswer, key) {
  const a = compact(normalize(studentAnswer));
  return acceptedAnswers(key).some(k => {
    const b = compact(normalize(k));
    return a !== b && Math.abs(a.length - b.length) <= 2 && editDistance(a, b) <= 2;
  });
}

function editDistance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let k = 1; k <= b.length; k++) next[k] = Math.min(row[k] + 1, next[k - 1] + 1, row[k - 1] + (a[i - 1] === b[k - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

module.exports = {
  MATCH, matchShortAnswer, matchFillBlank, matchBlanks, blankKeys, requiredParts, countFoundParts, countBlanks, matchChoice, acceptedAnswers,
  hasOppositeWord, looksLikeTypo, isNoAnswer, normalize, compact
};
