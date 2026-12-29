// أسماء الطلبة مابتطلعش بره المنصة: كل طالب ليه رمز زي STU3 في الكلام اللي بيروح لـ Gemini،
// والاسم بيرجع مكانه في الرد قبل ما المدرس يشوفه
const { normalizeName } = require('./subscription');

// كلمات عادية شكلها زي أسماء بعد توحيد الحروف: «على» و«علي»
const NOT_NAMES = new Set(['على', 'الى', 'في', 'من', 'عن']);
const WORD = /عبد\s+[\u0621-\u065F]+|[\u0621-\u065FA-Za-z]+/g;
const CODE = /\[?\s?\bSTU[\s_-]?([0-9٠-٩]+)\s?\]?/gi;

const codeOf = (index) => `STU${index + 1}`;
const joined = (word) => normalizeName(word).replace(/^عبد /, 'عبد');
const nameWords = (name) => (String(name || '').match(WORD) || []).map(joined);
const toNumber = (digits) => Number(digits.replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)));

/** كام كلمة ورا بعض من الكلام هي اسم الطالب ده. كلمة واحدة لازم تكون اسمه الأول */
function matchLength(words, at, name) {
  let best = 0;
  for (let start = 0; start < name.length; start++) {
    let n = 0;
    while (start + n < name.length && at + n < words.length && words[at + n] === name[start + n]) n++;
    if (n > best && (n > 1 || start === 0)) best = n;
  }
  return best;
}

/** names بترتيب الرموز. اسم راكب على أكتر من طالب بيتبدّل برموزهم كلهم */
function hideNames(text, names) {
  const roster = names.map(nameWords);
  const found = [...String(text).matchAll(WORD)].map(m => ({ raw: m[0], start: m.index, end: m.index + m[0].length }));
  const plain = found.map(w => joined(w.raw));

  const lookup = (at, words) => {
    const lengths = roster.map(name => matchLength(words, at, name));
    const length = Math.max(0, ...lengths);
    return { length, who: lengths.flatMap((n, i) => (n === length ? [i] : [])) };
  };

  let out = '';
  let from = 0;
  for (let i = 0; i < found.length; i++) {
    if (NOT_NAMES.has(found[i].raw)) continue;
    let prefix = '';
    let hit = lookup(i, plain);
    // «لمحمد» و«ومحمد»
    if (hit.length === 0 && /^[لوبف]/.test(found[i].raw) && found[i].raw.length > 3) {
      const words = [...plain];
      words[i] = joined(found[i].raw.slice(1));
      hit = lookup(i, words);
      prefix = found[i].raw[0];
    }
    if (hit.length === 0) continue;
    const last = found[i + hit.length - 1];
    out += `${text.slice(from, found[i].start)}${prefix}${hit.who.map(codeOf).join(' أو ')}`;
    from = last.end;
    i += hit.length - 1;
  }
  return out + String(text).slice(from);
}

function showNames(text, names) {
  return String(text).replace(CODE, (whole, digits) => {
    const name = names[toNumber(digits) - 1] || 'طالب';
    return `${/^\s/.test(whole) ? ' ' : ''}${name}${/\s$/.test(whole) ? ' ' : ''}`;
  });
}

module.exports = { codeOf, hideNames, showNames };
