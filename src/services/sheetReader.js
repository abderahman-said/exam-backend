const sharp = require('sharp');
const { LAYOUT, OPTIONS, CODE_LENGTH, questionBubbles, phoneBubbles, decodeSheet } = require('../utils/answerSheet');

// قراءة ورقة الإجابة من الصورة مباشرة: بنلاقي المربعات الأربعة، نعدل الميل، ونقيس كل فقاعة.
// من غير أي خدمة خارجية. أي حاجة مش مؤكدة بترجع في doubts علشان المدرس يبص عليها.

const MAX_SIDE = 1800;
const MIN_PX_PER_MM = 2.6; // أصغر من كده الفقاعة بتبقى كام نقطة ومابتتقريش

class SheetError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

async function loadGray(buffer) {
  try {
    const { data, info } = await sharp(buffer).rotate()
      .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#fff' }).greyscale().raw().toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height };
  } catch (err) {
    throw new SheetError('SHEET_UNREADABLE', err.message);
  }
}

/* ===== المربعات السودا ===== */

// أسود = أغمق من متوسط المنطقة اللي حواليه، علشان الضل على نص الورقة مايبوّظش القراءة
function findDark({ data, width, height }, factor) {
  const stride = width + 1;
  const sums = new Float64Array(stride * (height + 1));
  for (let y = 0; y < height; y++) {
    let row = 0;
    for (let x = 0; x < width; x++) {
      row += data[y * width + x];
      sums[(y + 1) * stride + x + 1] = sums[y * stride + x + 1] + row;
    }
  }
  const half = Math.round(Math.max(width, height) / 14);
  const dark = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const [y0, y1] = [Math.max(0, y - half), Math.min(height, y + half + 1)];
    for (let x = 0; x < width; x++) {
      const [x0, x1] = [Math.max(0, x - half), Math.min(width, x + half + 1)];
      const sum = sums[y1 * stride + x1] - sums[y0 * stride + x1] - sums[y1 * stride + x0] + sums[y0 * stride + x0];
      if (data[y * width + x] * (x1 - x0) * (y1 - y0) < sum * factor) dark[y * width + x] = 1;
    }
  }
  return dark;
}

function findSquares(image, factor) {
  const { width, height } = image;
  const dark = findDark(image, factor);
  const longSide = Math.max(width, height);
  const [minArea, maxArea] = [(longSide * 0.011) ** 2, (longSide * 0.06) ** 2];
  const stack = new Int32Array(width * height);
  const squares = [];
  for (let start = 0; start < dark.length; start++) {
    if (dark[start] !== 1) continue;
    let top = 0;
    let [area, sx, sy, sxx, syy] = [0, 0, 0, 0, 0];
    stack[top++] = start;
    dark[start] = 2;
    while (top > 0) {
      const p = stack[--top];
      const x = p % width;
      const y = (p - x) / width;
      area++; sx += x; sy += y; sxx += x * x; syy += y * y;
      if (x > 0 && dark[p - 1] === 1) { dark[p - 1] = 2; stack[top++] = p - 1; }
      if (x < width - 1 && dark[p + 1] === 1) { dark[p + 1] = 2; stack[top++] = p + 1; }
      if (y > 0 && dark[p - width] === 1) { dark[p - width] = 2; stack[top++] = p - width; }
      if (y < height - 1 && dark[p + width] === 1) { dark[p + width] = 2; stack[top++] = p + width; }
    }
    if (area < minArea || area > maxArea) continue;
    const [cx, cy] = [sx / area, sy / area];
    // شكل مليان ومتماسك: المربع 0.167 والدايرة 0.159، والخطوط والكلام أكبر بكتير
    const spread = (sxx / area - cx * cx + syy / area - cy * cy) / area;
    if (spread < 0.2) squares.push({ x: cx, y: cy, area });
  }
  return squares.sort((a, b) => b.area - a.area).slice(0, 24);
}

/* ===== تعديل الميل ===== */

// بيحوّل مكان على الورقة بالمللي لمكان في الصورة، من 4 نقط معروفة
function homography(from, to) {
  const rows = [];
  from.forEach(([x, y], i) => {
    const [u, v] = to[i];
    rows.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u], [0, 0, 0, x, y, 1, -v * x, -v * y, v]);
  });
  for (let c = 0; c < 8; c++) {
    let pivot = c;
    for (let r = c + 1; r < 8; r++) if (Math.abs(rows[r][c]) > Math.abs(rows[pivot][c])) pivot = r;
    if (Math.abs(rows[pivot][c]) < 1e-9) return null;
    [rows[c], rows[pivot]] = [rows[pivot], rows[c]];
    for (let r = 0; r < 8; r++) {
      if (r === c) continue;
      const k = rows[r][c] / rows[c][c];
      if (k !== 0) for (let j = c; j < 9; j++) rows[r][j] -= k * rows[c][j];
    }
  }
  const h = rows.map((row, i) => row[8] / row[i]);
  return (x, y) => {
    const w = h[6] * x + h[7] * y + 1;
    return [(h[0] * x + h[1] * y + h[2]) / w, (h[3] * x + h[4] * y + h[5]) / w];
  };
}

function pixel({ data, width, height }, x, y) {
  if (!(x >= 0 && y >= 0 && x < width - 1 && y < height - 1)) return 255;
  const [x0, y0] = [Math.floor(x), Math.floor(y)];
  const [fx, fy] = [x - x0, y - y0];
  const p = y0 * width + x0;
  return (data[p] * (1 - fx) + data[p + 1] * fx) * (1 - fy) + (data[p + width] * (1 - fx) + data[p + width + 1] * fx) * fy;
}

const mean = (values) => values.reduce((sum, v) => sum + v, 0) / values.length;

function readCode(image, toImage) {
  const { x, y, cell, height } = LAYOUT.code;
  // الورقة المقوّسة بتزحّق نص الشريط عن الخط الواصل بين المربعين
  for (const bend of [0, -1.5, 1.5, -3, 3, -4.5, 4.5]) {
    const bits = [];
    let messy = 0;
    for (let i = 0; i < CODE_LENGTH; i++) {
      const middle = (2 * (i + 0.5)) / CODE_LENGTH - 1;
      const [cx, cy] = [x + (i + 0.5) * cell, y + bend * (1 - middle * middle)];
      const shade = mean([-1, 0, 1].flatMap(dx => [-1, 0, 1].map(dy => pixel(image, ...toImage(cx + dx, cy + dy)))));
      // كل خانة بتتقارن بالورق الأبيض اللي فوقها وتحتها، علشان الضل
      const [above, below] = [pixel(image, ...toImage(cx, cy - height)), pixel(image, ...toImage(cx, cy + height))];
      const level = (2 * shade) / (above + below);
      if ((level > 0.55 && level < 0.72) || Math.min(above, below) < Math.max(above, below) * 0.6) messy++;
      bits.push(level < 0.64 ? 1 : 0);
    }
    // كلام أو رسم في الصورة ممكن يشبه الشريط بالصدفة، بس عمره ما بيبقى نضيف زيه
    const sheet = messy <= 2 && decodeSheet(bits);
    if (sheet) return sheet;
  }
  return null;
}

// كل ركن: أسود جوه المربع وأفتح براه. بيمنع إن 4 حاجات سودا تانية تتحسب أركان الورقة
function hasMarkers(image, toImage) {
  const inside = LAYOUT.marker.size * 0.3;
  const outside = LAYOUT.marker.size * 0.72;
  return LAYOUT.marker.centers.every(([x, y]) => {
    const at = (dx, dy) => pixel(image, ...toImage(x + dx, y + dy));
    const dark = Math.max(at(0, 0), at(-inside, -inside), at(inside, -inside), at(inside, inside), at(-inside, inside));
    const around = [at(-outside, 0), at(outside, 0), at(0, -outside), at(0, outside)].sort((a, b) => a - b);
    return dark < around[1] * 0.75;
  });
}

const cross = (a, b, c) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);

// 4 مربعات والشريط اللي بينهم سليم = لقينا الورقة، حتى لو الصورة مقلوبة أو فيها حاجات تانية
function searchSheet(image, factor) {
  const squares = findSquares(image, factor);
  const points = LAYOUT.marker.centers;
  let missingCorner = false;
  const tryCorners = (corners, complete) => {
    for (let turn = 0; turn < 4; turn++) {
      const toImage = homography(points, points.map((_, i) => [corners[(i + turn) % 4].x, corners[(i + turn) % 4].y]));
      const sheet = toImage && (!complete || hasMarkers(image, toImage)) && readCode(image, toImage);
      if (sheet) return { sheet, toImage };
    }
    return null;
  };

  const n = squares.length;
  for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) for (let c = b + 1; c < n; c++) {
    if (squares[a].area > squares[c].area * 5) continue;
    for (let d = c + 1; d < n; d++) {
      const four = [squares[a], squares[b], squares[c], squares[d]];
      if (four[0].area > four[3].area * 5) continue;
      const [mx, my] = [mean(four.map(p => p.x)), mean(four.map(p => p.y))];
      const corners = four.sort((p, q) => Math.atan2(p.y - my, p.x - mx) - Math.atan2(q.y - my, q.x - mx));
      const turns = corners.map((p, i) => cross(p, corners[(i + 1) % 4], corners[(i + 2) % 4]));
      if (turns.some(t => t <= 0)) continue;
      // الورقة لازم تكون أكبر حاجة في الصورة، مش 4 فقاعات جنب بعض
      if ((turns[0] + turns[2]) / 2 < image.width * image.height * 0.12) continue;
      const found = tryCorners(corners, true);
      if (found) return found;
    }
  }

  // 3 مربعات بس والشريط مقري: ورقتنا، بس ركن منها برّه الصورة أو متغطي
  for (const a of squares) for (const b of squares) for (const c of squares) {
    if (missingCorner || a === b || b === c || a === c || cross(a, b, c) <= 0) continue;
    if (cross(a, b, c) < image.width * image.height * 0.12) continue;
    missingCorner = Boolean(tryCorners([a, b, c, { x: a.x + c.x - b.x, y: a.y + c.y - b.y }], false));
  }
  return { missingCorner };
}

function locateSheet(image) {
  // المحاولة التانية للي الضل لازق في مربع من الأربعة
  const first = searchSheet(image, 0.72);
  if (first.sheet) return first;
  const second = searchSheet(image, 0.45);
  if (second.sheet) return second;
  throw new SheetError(first.missingCorner || second.missingCorner ? 'SHEET_CORNER_MISSING' : 'SHEET_NOT_FOUND', 'corner squares not found');
}

/* ===== الفقاعات ===== */

const CIRCLE = Array.from({ length: 16 }, (_, i) => [Math.cos((i * Math.PI) / 8), Math.sin((i * Math.PI) / 8)]);
const DISC = [[0, 0], ...[0.28, 0.52, 0.74].flatMap((r, k) => Array.from({ length: 6 * (k + 1) }, (_, i) => {
  const angle = (2 * Math.PI * (i + k / 2)) / (6 * (k + 1));
  return [r * Math.cos(angle), r * Math.sin(angle)];
}))];

// مجموعة فقاعات قريبة من بعض: بنزحّق مكانها سنة لحد ما دواير الورقة المطبوعة تنطبق، علشان الورق المتني
function alignGroup(image, toImage, centers, radius, [startX, startY] = [0, 0], reach = 3) {
  const score = (dx, dy) => {
    let [ring, outside] = [0, 0];
    for (const [cx, cy] of centers) for (const [ux, uy] of CIRCLE) {
      ring += pixel(image, ...toImage(cx + dx + ux * radius, cy + dy + uy * radius));
      outside += pixel(image, ...toImage(cx + dx + ux * (radius + 0.8), cy + dy + uy * (radius + 0.8)));
    }
    return (outside - ring) / (centers.length * CIRCLE.length);
  };
  let best = { dx: startX, dy: startY, value: score(startX, startY) };
  const search = (step, range) => {
    const { dx: x0, dy: y0 } = best;
    for (let i = -range; i <= range; i++) for (let j = -range; j <= range; j++) {
      const [dx, dy] = [x0 + i * step, y0 + j * step];
      const value = score(dx, dy) - Math.hypot(dx - startX, dy - startY) * 0.3;
      if (value > best.value) best = { dx, dy, value };
    }
  };
  search(0.5, Math.round(reach / 0.5));
  search(0.2, 2);
  return best;
}

const quantile = (values, q) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * q))];

// نسبة الحبر جوه كل فقاعة، بالمقارنة بلون الورقة حواليها هي، علشان الضل اللي بيعدّي في نص الورقة
function measureGroup(image, toImage, centers, radius, { dx, dy }) {
  return centers.map(([cx, cy]) => {
    const at = (ux, uy, r) => pixel(image, ...toImage(cx + dx + ux * r, cy + dy + uy * r));
    const paper = quantile(CIRCLE.map(([ux, uy]) => at(ux, uy, radius + 0.9)), 0.7);
    return mean(DISC.map(([ux, uy]) => Math.max(0, 1 - at(ux, uy, radius) / paper)));
  });
}

// طالب رسم دايرة حوالين الحرف بدل ما يظلله: جوه الفقاعة فاضي، بس حدودها أغمق من جيرانها
function hasCircledBubble(image, toImage, centers, radius, { dx, dy }) {
  const edges = centers.map(([cx, cy]) => {
    const shade = (r) => mean(CIRCLE.map(([ux, uy]) => pixel(image, ...toImage(cx + dx + ux * r, cy + dy + uy * r))));
    return 1 - mean([0.9, 1, 1.1, 1.2].map(k => shade(radius * k))) / shade(radius * 1.32);
  });
  return Math.max(...edges) - quantile(edges, 0.5) > 0.09;
}

function readGroups(image, toImage, groups, radius) {
  const aligned = groups.map(centers => alignGroup(image, toImage, centers, radius));
  // مجموعة طلعت بعيد عن جيرانها: نرجّعها لمكانهم وندوّر حواليه بس
  const placed = aligned.map((own, i) => {
    const [cx, cy] = groups[i][0];
    const near = groups.map((g, k) => [Math.hypot(g[0][0] - cx, g[0][1] - cy), aligned[k]])
      .sort((a, b) => a[0] - b[0]).slice(1, 6).map(([, a]) => a);
    if (near.length < 2) return own;
    const usual = [quantile(near.map(a => a.dx), 0.5), quantile(near.map(a => a.dy), 0.5)];
    return Math.hypot(own.dx - usual[0], own.dy - usual[1]) < 1.2 ? own : alignGroup(image, toImage, groups[i], radius, usual, 1);
  });
  const ink = groups.map((centers, i) => measureGroup(image, toImage, centers, radius, placed[i]));
  // الحرف المطبوع جوه الفقاعة بيتحسب حبر، فبنطرح شكل الفقاعة الفاضية في نفس الصورة
  const all = quantile(ink.flat(), 0.4);
  const empty = groups[0].map((_, k) => Math.min(quantile(ink.map(row => row[k]), 0.3), all + 0.05));
  const usualRing = quantile(placed.map(p => p.value), 0.5);
  return {
    ink: ink.map(row => row.map((value, k) => Math.max(0, value - empty[k]))),
    // دواير السؤال مش منطبقة على مكانها زي الباقي: مانضمنش إننا بنقيس الفقاعة الصح
    aligned: placed.map(p => p.value > usualRing * 0.5),
    circled: groups.map((centers, i) => hasCircledBubble(image, toImage, centers, radius, placed[i])),
    sharpness: quantile(placed.map(p => p.value), 0.3)
  };
}

const BLANK = 0.05; // أقل من كده: فاضية
const MARKED = 0.13; // أكتر من كده: متظللة

/** { choice, sure }. choice = -1 لو مفيش تظليل */
function chooseBubble(ink, usualMark) {
  const order = ink.map((value, k) => [value, k]).sort((a, b) => b[0] - a[0]);
  const [[first, choice], [second]] = order;
  if (first < BLANK) return { choice: -1, sure: true };
  if (first < MARKED) return { choice, sure: false };
  // ممسوحة أو نقطة قلم جنب اختيار واضح عادي. تظليلتين قريبين من بعض لأ
  const sure = second < Math.max(BLANK, first * 0.4) && first > usualMark * 0.4;
  return { choice, sure };
}

const usualMarkOf = (ink) => {
  const marks = ink.map(row => Math.max(...row)).filter(value => value >= MARKED);
  return marks.length > 0 ? quantile(marks, 0.5) : 0;
};

async function cropName(image, toImage) {
  // صورة اسم الطالب بخط إيده، علشان المدرس يختاره من غير ما يدوّر على الورقة
  const { x, y, width, height } = LAYOUT.name;
  const scale = 4;
  const [w, h] = [width * scale, height * scale];
  const out = Buffer.alloc(w * h);
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) out[j * w + i] = pixel(image, ...toImage(x + i / scale, y + j / scale));
  const jpeg = await sharp(out, { raw: { width: w, height: h, channels: 1 } }).normalise().jpeg({ quality: 70 }).toBuffer();
  return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
}

/**
 * قراءة صفحة واحدة. countOf({ page, model, tag }) = عدد الأسئلة المطبوعة فيها، أو يرمي خطأ لو الورقة مش المطلوبة.
 * بيرجع { page, model, tag, answers, doubts: [رقم السؤال في الصفحة من 1], phoneDigits, nameImage }
 * phoneDigits = آخر 4 أرقام، أو '' لو ناقصة أو مش واضحة
 */
async function readSheet(buffer, countOf) {
  const image = await loadGray(buffer);
  const { sheet, toImage } = locateSheet(image);
  const [[ax, ay], [bx, by]] = [toImage(6, 6), toImage(184, 6)];
  const [[cx, cy], [dx, dy]] = [toImage(6, 264), toImage(184, 264)];
  if (Math.min(Math.hypot(bx - ax, by - ay), Math.hypot(dx - cx, dy - cy)) / 178 < MIN_PX_PER_MM) {
    throw new SheetError('SHEET_TOO_SMALL', 'sheet is too small in the photo');
  }

  const count = countOf(sheet);
  const questions = readGroups(image, toImage, Array.from({ length: count }, (_, i) => questionBubbles(i)), LAYOUT.questions.radius);
  if (questions.sharpness < 8) throw new SheetError('SHEET_UNREADABLE', `blurred: ${questions.sharpness.toFixed(1)}`);
  const usual = usualMarkOf(questions.ink);
  const picks = questions.ink.map(row => chooseBubble(row, usual));

  const phone = readGroups(image, toImage, LAYOUT.phone.x.map((_, i) => phoneBubbles(i)), LAYOUT.phone.radius);
  const digits = phone.ink.map(row => chooseBubble(row, usualMarkOf(phone.ink)));

  return {
    ...sheet,
    answers: picks.map(p => (p.choice < 0 ? '' : OPTIONS[p.choice])),
    doubts: picks.flatMap((p, i) => (p.sure && questions.aligned[i] && !(p.choice < 0 && questions.circled[i]) ? [] : [i + 1])),
    phoneDigits: digits.every((d, i) => d.sure && d.choice >= 0 && phone.aligned[i]) ? digits.map(d => d.choice).join('') : '',
    nameImage: await cropName(image, toImage)
  };
}

module.exports = { readSheet, SheetError };
