// قص رسمة السؤال من صورة الورقة. الموديل بيدّي مكان تقريبي: ممكن يقطع حرف من على المثلث،
// أو ياخد سطر من السؤال اللي جنبه. فبنظبط الحدود على الحبر نفسه قبل القص
const sharp = require('sharp');

const WORK_SIDE = 1400;
const MAX_FIGURE_SIDE = 1400;
const PAD = 0.008; // هامش حوالين الرسمة، نسبة من طول الورقة

/** الصورة معدولة ومجهّزة للقص: نسخة كاملة، ونسخة صغيرة متعلّم فيها كل قطعة حبر لوحدها */
async function loadPage(buffer) {
  const { data: image, info } = await sharp(buffer).rotate().flatten({ background: '#fff' }).jpeg({ quality: 92 })
    .toBuffer({ resolveWithObject: true });
  const gray = sharp(image).greyscale().resize({ width: WORK_SIDE, height: WORK_SIDE, fit: 'inside', withoutEnlargement: true });
  const { data, info: size } = await gray.clone().raw().toBuffer({ resolveWithObject: true });
  // لون الورقة حوالين كل نقطة، علشان الظل في صورة الموبايل مايتحسبش حبر
  const paper = await sharp(data, { raw: { width: size.width, height: size.height, channels: 1 } })
    .blur(Math.max(size.width, size.height) / 60).raw().toBuffer({ resolveWithObject: true });
  const { width, height } = size;
  const step = paper.info.channels;
  const ink = new Uint8Array(width * height);
  for (let i = 0; i < ink.length; i++) {
    const around = paper.data[i * step];
    ink[i] = data[i] < around - Math.max(16, around * 0.12) ? 1 : 0;
  }
  return { image, fullWidth: info.width, fullHeight: info.height, width, height, ...findParts(ink, width, height) };
}

// كل خطوط أو حروف متوصلة ببعض قطعة واحدة
function findParts(ink, width, height) {
  const labels = new Int32Array(ink.length);
  const parts = [null];
  const stack = [];
  for (let start = 0; start < ink.length; start++) {
    if (!ink[start] || labels[start]) continue;
    const id = parts.length;
    const part = { left: width, top: height, right: 0, bottom: 0, count: 0 };
    labels[start] = id;
    stack.push(start);
    while (stack.length) {
      const at = stack.pop();
      const x = at % width;
      const y = (at - x) / width;
      part.count += 1;
      if (x < part.left) part.left = x;
      if (x > part.right) part.right = x;
      if (y < part.top) part.top = y;
      if (y > part.bottom) part.bottom = y;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          const next = ny * width + nx;
          if (nx >= 0 && nx < width && ink[next] && !labels[next]) {
            labels[next] = id;
            stack.push(next);
          }
        }
      }
    }
    parts.push(part);
  }
  return { labels, parts };
}

const wide = (p) => p.right - p.left + 1;
const tall = (p) => p.bottom - p.top + 1;
const union = (a, b) => ({
  left: Math.min(a.left, b.left), top: Math.min(a.top, b.top), right: Math.max(a.right, b.right), bottom: Math.max(a.bottom, b.bottom)
});
const gap = (a, b) => Math.max(a.left - b.right, b.left - a.right, a.top - b.bottom, b.top - a.bottom, 0);

/** [ymin, xmin, ymax, xmax] من 0 لـ 1000. null لو الأرقام مش مستطيل ينفع */
function readBox(box) {
  if (!Array.isArray(box) || box.length !== 4) return null;
  const numbers = box.map(Number);
  if (numbers.some(n => !Number.isFinite(n))) return null;
  const [y1, x1, y2, x2] = numbers.map(n => Math.min(1000, Math.max(0, n)));
  const rect = { top: Math.min(y1, y2), bottom: Math.max(y1, y2), left: Math.min(x1, x2), right: Math.max(x1, x2) };
  return rect.bottom - rect.top >= 8 && rect.right - rect.left >= 8 ? rect : null;
}

// رسمة واحدة ليها كذا جزء (الرسمة ورسومات الاختيارات): مستطيل واحد حواليهم
function readBoxes(boxes) {
  const rects = (Array.isArray(boxes) ? boxes : []).map(readBox).filter(Boolean);
  return rects.length > 0 ? rects.reduce(union) : null;
}

/** حدود الرسمة بالظبط على الصورة الصغيرة. null لو المكان ده مفيهوش حبر */
function fitToInk(page, box) {
  const { width, height, labels, parts } = page;
  const area = {
    left: Math.floor(box.left / 1000 * width), right: Math.min(width - 1, Math.ceil(box.right / 1000 * width)),
    top: Math.floor(box.top / 1000 * height), bottom: Math.min(height - 1, Math.ceil(box.bottom / 1000 * height))
  };
  const inside = new Map();
  for (let y = area.top; y <= area.bottom; y++) {
    for (let x = area.left; x <= area.right; x++) {
      const id = labels[y * width + x];
      if (id) inside.set(id, (inside.get(id) || 0) + 1);
    }
  }

  // إطار الصفحة والخط اللي بالعرض مش جزء من الرسمة
  const isFrame = (p) => (wide(p) > width * 0.8 && tall(p) > height * 0.4) || (wide(p) > width * 0.75 && tall(p) < height * 0.012);
  const isDrawing = (p) => tall(p) > height * 0.035 || wide(p) > width * 0.12;
  const reach = { x: Math.max(width * 0.05, wide(area) * 0.3), y: Math.max(height * 0.035, tall(area) * 0.3) };
  const withinReach = (p) => p.left >= area.left - reach.x && p.right <= area.right + reach.x
    && p.top >= area.top - reach.y && p.bottom <= area.bottom + reach.y;
  const shared = (from, to, start, end) => Math.max(0, Math.min(to, end) - Math.max(from, start) + 1);
  const coversMost = (p) => shared(p.left, p.right, area.left, area.right) * shared(p.top, p.bottom, area.top, area.bottom)
    > wide(area) * tall(area) * 0.6;

  const own = new Set();
  let cut = false;
  for (const [id, count] of inside) {
    const part = parts[id];
    if (isFrame(part)) continue;
    const share = count / part.count;
    if (share < 0.5 && !(isDrawing(part) && share > 0.12)) continue;
    if (withinReach(part)) own.add(id);
    else {
      cut = true; // خط داخل في رسمة أو كلام تاني: الحدود هنا مش مضمونة
      // معظمه جوه المكان، أو محاوط المكان ومش أكبر منه بكتير: ده جسم الرسمة نفسها، والموديل ادّى مكان أضيق منها
      if (share >= 0.5 || (coversMost(part) && wide(part) * tall(part) < wide(area) * tall(area) * 3)) own.add(id);
    }
  }
  if (own.size === 0 && !cut) return null;
  let rect = [...own].map(id => parts[id]).reduce(union, cut ? area : parts[[...own][0]]);

  // حروف الرؤوس والأطوال اللي وقعت بره الحدود: قطع صغيرة لوحدها جنب الرسمة، مش سطر كلام
  const near = height * 0.025;
  // إطار حوالين السؤال كله بيلمس كل حاجة جواه، فمايتحسبش مع الحروف
  const around = (p) => p.left < rect.left && p.right > rect.right && p.top < rect.top && p.bottom > rect.bottom;
  const outside = parts.flatMap((p, id) => (p && !own.has(id) && !isFrame(p) && !around(p) && gap(p, rect) < width * 0.12 ? [{ ...p, id }] : []));
  const words = [];
  for (const part of outside) {
    const joined = words.filter(w => gap(w, part) <= width * 0.011);
    const word = joined.reduce((w, other) => ({ ...union(w, other), ids: [...w.ids, ...other.ids] }), { ...part, ids: [part.id] });
    joined.forEach(w => words.splice(words.indexOf(w), 1));
    words.push(word);
  }
  const drawing = [...own].map(id => parts[id]).filter(isDrawing);
  words.filter(w => wide(w) < width * 0.07 && tall(w) < height * 0.025 && withinReach(w))
    .filter(w => drawing.some(d => gap(w, d) <= near))
    // بعد الكلمة دي في نفس السطر كلام تاني قريب: يبقى سطر من السؤال
    .filter(w => !words.some(o => o !== w && !(o.bottom < w.top || o.top > w.bottom) && gap(o, w) < width * 0.03 && wide(o) > width * 0.02 && !withinDrawing(o, rect)))
    .forEach(w => {
      rect = union(rect, w);
      w.ids.forEach(id => own.add(id));
    });

  return { rect: padded(page, rect, own), sure: !cut && drawing.length > 0 && wide(area) * tall(area) < width * height * 0.6 };
}

const withinDrawing = (p, rect) => p.left >= rect.left && p.right <= rect.right && p.top >= rect.top && p.bottom <= rect.bottom;

// هامش أبيض حوالين الرسمة، وبيقف قبل أي كلام جنبها
function padded({ width, height, labels, parts }, rect, own) {
  const pad = Math.max(2, Math.round(Math.max(width, height) * PAD));
  const clear = (left, top, right, bottom) => {
    for (let y = top; y <= bottom; y++) for (let x = left; x <= right; x++) {
      const id = labels[y * width + x];
      if (id && !own.has(id) && parts[id].count > 3) return false;
    }
    return true;
  };
  const out = { ...rect };
  for (let i = 0; i < pad; i++) {
    if (out.left > 0 && clear(out.left - 1, out.top, out.left - 1, out.bottom)) out.left -= 1;
    if (out.right < width - 1 && clear(out.right + 1, out.top, out.right + 1, out.bottom)) out.right += 1;
    if (out.top > 0 && clear(out.left, out.top - 1, out.right, out.top - 1)) out.top -= 1;
    if (out.bottom < height - 1 && clear(out.left, out.bottom + 1, out.right, out.bottom + 1)) out.bottom += 1;
  }
  return out;
}

/**
 * boxes: مستطيل أو أكتر [ymin, xmin, ymax, xmax] من 0 لـ 1000.
 * بيرجّع { image: Buffer JPEG, box, sure }، أو null لو مفيش رسمة في المكان ده.
 * box المكان بعد الظبط بنفس المقياس. sure = false: المدرس يتأكد من القص بعينه
 */
async function cropFigure(page, boxes) {
  const box = readBoxes(boxes);
  const fitted = box && fitToInk(page, box);
  if (!fitted) return null;
  const { rect, sure } = fitted;
  const [scaleX, scaleY] = [page.fullWidth / page.width, page.fullHeight / page.height];
  const left = Math.floor(rect.left * scaleX);
  const top = Math.floor(rect.top * scaleY);
  const image = await sharp(page.image)
    .extract({
      left, top,
      width: Math.max(1, Math.min(page.fullWidth - left, Math.ceil((rect.right + 1) * scaleX) - left)),
      height: Math.max(1, Math.min(page.fullHeight - top, Math.ceil((rect.bottom + 1) * scaleY) - top))
    })
    .resize({ width: MAX_FIGURE_SIDE, height: MAX_FIGURE_SIDE, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 85 })
    .toBuffer();
  const share = (value, total) => Math.round(value / total * 10000) / 10;
  return {
    image, sure,
    box: [share(rect.top, page.height), share(rect.left, page.width), share(rect.bottom + 1, page.height), share(rect.right + 1, page.width)]
  };
}

module.exports = { loadPage, cropFigure };
