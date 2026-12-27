const crypto = require('crypto');
const { MODEL_LABELS, sheetPages } = require('./examModels');

// مقاسات ورقة الإجابة بالمللي. الواجهة بترسم منها والقارئ بيقيس منها، فأي تغيير هنا لازم معاه VERSION جديد
const VERSION = 1;
const LAYOUT = {
  width: 190,
  height: 270,
  marker: { size: 8, centers: [[6, 6], [184, 6], [184, 264], [6, 264]] }, // من فوق شمال، مع عقارب الساعة
  code: { x: 18, y: 264, cell: 4.4, height: 6 },
  phone: { x: [14, 24, 34, 44], y: Array.from({ length: 10 }, (_, digit) => 54 + digit * 6), radius: 2.4 },
  name: { x: 62, y: 36, width: 122, height: 16 },
  questions: { rows: 10, columns: 4, x: 181, y: 122, columnGap: 45, rowGap: 13, optionStart: 9, optionGap: 8, radius: 3 }
};
const OPTIONS = Object.values(MODEL_LABELS); // أ ب ج د
const MODELS = Object.keys(MODEL_LABELS);

/** مراكز فقاعات السؤال رقم index (من 0) في الصفحة، بترتيب OPTIONS */
function questionBubbles(index) {
  const { rows, x, y, columnGap, rowGap, optionStart, optionGap } = LAYOUT.questions;
  const right = x - Math.floor(index / rows) * columnGap;
  return OPTIONS.map((_, k) => [right - optionStart - k * optionGap, y + (index % rows) * rowGap]);
}

/** فقاعات رقم واحد من آخر 4 أرقام: من 0 لـ 9 */
const phoneBubbles = (position) => LAYOUT.phone.y.map(y => [LAYOUT.phone.x[position], y]);

/* ===== الشريط الأسود اللي تحت: الصفحة والنموذج والامتحان، ومعاهم رقم تأكيد ===== */
const START = [1, 0, 1];
const END = [0, 1];
const EXAM_BITS = 12;
const CHECK_BITS = 12;
const toBits = (value, size) => Array.from({ length: size }, (_, i) => (value >> (size - 1 - i)) & 1);
const toNumber = (bits) => bits.reduce((n, b) => n * 2 + b, 0);

function checksum(bits) {
  let crc = 0xa5a ^ VERSION;
  for (const bit of bits) {
    const carry = ((crc >> (CHECK_BITS - 1)) & 1) ^ bit;
    crc = ((crc << 1) & 0xfff) ^ (carry ? 0x80f : 0);
  }
  return crc;
}

const examTag = (examId) => crypto.createHash('sha256').update(String(examId)).digest().readUInt16BE(0) >> (16 - EXAM_BITS);

function encodeSheet({ examId, model, page }) {
  const data = [...toBits(page - 1, 4), ...toBits(MODELS.indexOf(model), 2), ...toBits(examTag(examId), EXAM_BITS)];
  return [...START, ...data, ...toBits(checksum(data), CHECK_BITS), ...END];
}

const CODE_LENGTH = START.length + 4 + 2 + EXAM_BITS + CHECK_BITS + END.length;

/** { page, model, tag } أو null لو الشريط مش سليم */
function decodeSheet(bits) {
  if (bits.length !== CODE_LENGTH || START.some((b, i) => bits[i] !== b) || END.some((b, i) => bits[CODE_LENGTH - END.length + i] !== b)) return null;
  const data = bits.slice(START.length, START.length + 6 + EXAM_BITS);
  const check = bits.slice(START.length + data.length, CODE_LENGTH - END.length);
  if (toNumber(check) !== checksum(data)) return null;
  return { page: toNumber(data.slice(0, 4)) + 1, model: MODELS[toNumber(data.slice(4, 6))], tag: toNumber(data.slice(6)) };
}

/** كل اللي الواجهة محتاجاه علشان ترسم ورقة الإجابة */
function answerSheetOf(examId, questionsCount) {
  const pages = sheetPages(questionsCount);
  return {
    layout: LAYOUT,
    options: OPTIONS,
    codes: Object.fromEntries(MODELS.map(model => [model, pages.map((_, i) => encodeSheet({ examId, model, page: i + 1 }))]))
  };
}

module.exports = { LAYOUT, OPTIONS, CODE_LENGTH, questionBubbles, phoneBubbles, examTag, encodeSheet, decodeSheet, answerSheetOf };
