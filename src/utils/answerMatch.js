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
  ['°', 'درجه', 'درجات', 'degree'], ['°c', 'درجهمييويه', 'درجهسيليزيه', 'م°', 'c°'], ['mol', 'مول', 'mole'], ['%', 'فيالميه', 'بالميه']
];
const UNIT_NAMES = new Map(UNITS.flatMap(names => names.map(name => [name, names[0]])));

function toOptionLetter(value) {
  const text = String(value ?? '').trim().toLowerCase();
  return LETTERS[text] || '';
}

// بنوحّد شكل الكتابة، من غير ما نشيل السالب أو العلامة العشرية أو علامات الحساب لأنها بتغيّر الإجابة
function normalize(text) {
  return String(text ?? '')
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

const withoutVariable = (normalized) => normalized.replace(/^[a-z\u0621-\u064A]{1,2}=(?=[^=]+$)/, '');

function parseQuantity(normalized) {
  const text = withoutVariable(normalized).replace(/\s+/g, ' ');
  const match = /^([+-]?) ?(\d+(?:\.\d+)?)(?: (\d+)\/(\d+)|\/(\d+(?:\.\d+)?))?(?:\*10(?:\^|\*\*)?([+-]?\d+))? ?(.*)$/.exec(text);
  if (!match) return null;
  const [, sign, base, top, bottom, divisor, power, rest] = match;
  // باقي النص لازم يكون وحدة بس، مش عملية حسابية أو رقم تاني
  if (/[+*=<>()]|^[/^-]/.test(rest) || (/\d/.test(rest) && !/\^?[23]$/.test(rest)) || rest.split(' ').length > 2) return null;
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

// في الرموز العلمية حجم الحرف بيغيّر المعنى: CO غير Co
const isSymbol = (text) => /^[A-Za-z0-9+\-()^]{2,14}$/.test(text) && (text.match(/[A-Z]/g) || []).length > (/\d/.test(text) ? 0 : 1);
const looksAmbiguous = (key) => /[\d٠-٩]\s*,\s*[\d٠-٩]/.test(String(key ?? ''));

function matchShortAnswer(studentAnswer, key) {
  const student = normalize(studentAnswer);
  if (!compact(student)) return MATCH.WRONG;
  const accepted = [...new Set([String(key ?? '').trim(), ...acceptedAnswers(key)])].filter(a => compact(normalize(a)));
  if (accepted.length === 0) return MATCH.UNSURE;

  const quantity = parseQuantity(student);
  const quantities = [];
  for (const answer of accepted) {
    const model = normalize(answer);
    const same = compact(student) === compact(model)
      || squash(student) === squash(model)
      || sameUnitName(squash(student), squash(model))
      || compact(withoutVariable(student)) === compact(withoutVariable(model));
    if (same) {
      const typed = String(studentAnswer).trim();
      return isSymbol(answer) && /[A-Za-z]/.test(typed) && typed.replace(/\s/g, '') !== answer.replace(/\s/g, '')
        ? MATCH.UNSURE
        : MATCH.RIGHT;
    }
    const expected = parseQuantity(model);
    if (quantity && expected && quantity.unit === expected.unit && near(quantity.value, expected.value, 1e-9)) return MATCH.RIGHT;
    quantities.push(expected);
  }

  // رقم بعيد عن الرقم المطلوب بنفس الوحدة: غلط أكيد. فرق التقريب أو تحويل الوحدة محتاج مراجعة
  // من غير وحدة ممكن يكون حوّلها: 1000 بدل «1 كم»، و0.5 بدل «50%»
  const converted = (expected) => expected.unit && !quantity.unit && quantity.value && expected.value
    && isPowerOfTen(Math.abs(expected.value / quantity.value));
  const list = quantities.slice(accepted.length > 1 ? 1 : 0);
  const clearlyOff = quantity && !looksAmbiguous(key) && list.every(expected =>
    expected && (!quantity.unit || quantity.unit === expected.unit) && !converted(expected) && !near(quantity.value, expected.value, 0.02));
  return clearlyOff ? MATCH.WRONG : MATCH.UNSURE;
}

// «عدد البروتونات ...... وعدد النيوترونات ......»: كل مجموعة نقط أو شرط فراغ
const countBlanks = (questionText) => (String(questionText ?? '').match(/(?:\.\s?){3,}|…+|_{2,}|-{4,}/g) || []).length;

/** إجابة كل فراغ لوحدها، لو السؤال فيه كذا فراغ والمفتاح فيه إجابة لكل واحد. null: فراغ واحد */
function blankKeys(key, questionText) {
  const count = countBlanks(questionText);
  if (count < 2) return null;
  const parts = String(key ?? '').split(/[،|\n]|,(?!\d{3}(?!\d))/).map(p => p.trim()).filter(Boolean);
  return parts.length === count ? parts : null;
}

/** زي matchShortAnswer، بس الفاصلة بين فراغين معناها «و» مش «أو»: لازم كلهم يبقوا صح وبالترتيب */
function matchFillBlank(studentAnswer, key, questionText) {
  const keys = blankKeys(key, questionText);
  if (!keys) return matchShortAnswer(studentAnswer, key);
  if (!compact(normalize(studentAnswer))) return MATCH.WRONG;
  const given = String(studentAnswer).split(/[،|\n;؛]|,(?!\d{3}(?!\d))|\s+و\s+/).map(p => p.trim()).filter(Boolean);
  // جزء صح وجزء غلط، أو ترتيب مختلف: مش غلط أكيد
  return given.length === keys.length && given.every((g, i) => matchShortAnswer(g, keys[i]) === MATCH.RIGHT) ? MATCH.RIGHT : MATCH.UNSURE;
}

function matchChoice(studentAnswer, key) {
  const expected = toOptionLetter(key);
  if (expected) return toOptionLetter(studentAnswer) === expected;
  const student = compact(normalize(studentAnswer));
  return Boolean(student) && student === compact(normalize(key));
}

module.exports = { MATCH, matchShortAnswer, matchFillBlank, blankKeys, countBlanks, matchChoice, acceptedAnswers, normalize, compact };
