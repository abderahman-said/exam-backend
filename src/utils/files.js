const crypto = require('crypto');
const sharp = require('sharp');
const prisma = require('../prisma');
const { isMissingTable } = require('./platformConfig');

// صور الامتحانات وإجابات الطلاب بتتخزن في قاعدة البيانات، لأن سيرفر Vercel مابيحفظش ملفات.
// الموقع بيصغّر الصور قبل ما يبعتها، وصفحات الـ PDF بتوصل صور JPEG
const MAX_IMAGE_BYTES = 1.5 * 1024 * 1024;
const MAX_PAPER_PAGES = 20;
const MAX_IMAGES_PER_ATTEMPT = 60;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

function fileError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

const fileUrl = (id) => `/uploads/${id}`;
const fileIdFrom = (url) => new RegExp(`^/uploads/(${UUID})$`).exec(url || '')?.[1] || null;

// النوع من محتوى الملف نفسه، مش من اسمه
function imageType(data) {
  if (data.length < 100) return null;
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function newImage(data, owner) {
  const mimeType = imageType(data);
  if (!mimeType) throw fileError('الملف ده مش صورة. ارفع صورة JPG أو PNG.');
  if (data.length > MAX_IMAGE_BYTES) throw fileError('الصورة كبيرة. جرّب صورة أصغر.');
  return { id: crypto.randomUUID(), data, mimeType, ...owner };
}

// صفحات ورقة الأسئلة. رابط الورقة هو رابط أول صفحة، وباقي الصفحات مربوطة بيها
function newPaper(uploads, teacherId) {
  if (uploads.length > MAX_PAPER_PAGES) throw fileError(`الورقة أكتر من ${MAX_PAPER_PAGES} صفحة. قسّمها على أكتر من امتحان.`);
  const pages = uploads.map((file, page) => newImage(file.buffer, { teacherId, page }));
  return pages.map(p => ({ ...p, paperId: pages[0].id }));
}

// رسمة السؤال: لو جاية جوه السؤال نفسه بنخزنها ملف، علشان ماتتكررش مع إجابة كل طالب
function extractQuestionImage(value, teacherId) {
  if (typeof value !== 'string' || !value.startsWith('data:')) return { url: value || null, file: null };
  const file = newImage(Buffer.from(value.slice(value.indexOf(',') + 1), 'base64'), { teacherId });
  return { url: fileUrl(file.id), file };
}

// روابط صفحات الورقة بالترتيب. null: مفيش ورقة، أو ورقة قديمة مرفوعة ملف PDF
async function getPaperPages(pdfUrl) {
  const paperId = fileIdFrom(pdfUrl);
  if (!paperId) return null;
  const pages = await prisma.uploadedFile.findMany({ where: { paperId }, orderBy: { page: 'asc' }, select: { id: true } });
  return pages.length > 0 ? pages.map(p => fileUrl(p.id)) : null;
}

async function saveAnswerImage(attemptId, upload) {
  const image = newImage(upload.buffer, { attemptId });
  if (await prisma.uploadedFile.count({ where: { attemptId } }) >= MAX_IMAGES_PER_ATTEMPT) {
    throw fileError('رفعت صور كتير في الامتحان ده. سلّم بالصور الموجودة.');
  }
  await prisma.uploadedFile.create({ data: image });
  return fileUrl(image.id);
}

// صور ورقة صحّحها المدرس، مربوطة بنتيجة الطالب وبتتمسح معاها. page بيفرّقها عن صور إجابات الأونلاين
async function savePaperPhotos(attemptId, pages) {
  const small = await Promise.all(pages.map(page => sharp(page).rotate().flatten({ background: '#fff' })
    .resize({ width: 1500, height: 1500, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 65 }).toBuffer()));
  await prisma.uploadedFile.createMany({ data: small.map((data, page) => newImage(data, { attemptId, page })) });
}

// صور إجابات المحاولة دي بس: رابط صورة طالب تاني مابيتقبلش. Map من الرابط للصورة
async function getAnswerImages(attemptId, urls) {
  const ids = urls.map(fileIdFrom).filter(Boolean);
  if (ids.length === 0) return new Map();
  const files = await prisma.uploadedFile.findMany({ where: { attemptId, id: { in: ids } } });
  return new Map(files.map(f => [fileUrl(f.id), f]));
}

// محتوى صورة متخزنة (رسمة سؤال)، علشان التصحيح يشوفها. null لو مش موجودة
async function readImage(url) {
  const inline = /^data:(image\/[\w.+-]+);base64,(.+)$/s.exec(url || '');
  if (inline) return { mimeType: inline[1], data: Buffer.from(inline[2], 'base64') };
  const id = fileIdFrom(url);
  if (!id) return null;
  try {
    return await prisma.uploadedFile.findUnique({ where: { id }, select: { data: true, mimeType: true } });
  } catch (err) {
    if (!isMissingTable(err)) throw err;
    return null;
  }
}

// الصور اللي الطالب شالها أو بدّلها قبل ما يسلّم
async function deleteUnusedAnswerImages(attemptId, usedUrls) {
  try {
    await prisma.uploadedFile.deleteMany({ where: { attemptId, id: { notIn: usedUrls.map(fileIdFrom).filter(Boolean) } } });
  } catch (err) {
    if (!isMissingTable(err)) console.error('Delete unused answer images failed:', err.message);
  }
}

// GET /uploads/:id  الرابط عشوائي ومحدش يقدر يخمّنه، والملف مابيتغيرش بعد الرفع
async function sendFile(req, res, next) {
  try {
    const id = fileIdFrom(`/uploads/${req.params.id}`);
    if (!id) return next();
    const file = await prisma.uploadedFile.findUnique({ where: { id } });
    if (!file) return res.status(404).json({ error: 'الملف مش موجود' });
    // ورقة الامتحان بيفتحها كل الطلبة في نفس الوقت، فبتتحفظ على شبكة Vercel. إجابة الطالب عنده هو بس
    res.set('Cache-Control', file.attemptId ? 'private, max-age=86400' : 'public, max-age=86400, s-maxage=31536000, immutable');
    res.set('X-Content-Type-Options', 'nosniff');
    return res.type(file.mimeType).send(Buffer.from(file.data));
  } catch (err) {
    if (isMissingTable(err)) return res.status(404).json({ error: 'الملف مش موجود' });
    return next(err);
  }
}

// يرجع true لو الخطأ اترد عليه
function sendFileError(res, err) {
  if (err.status) {
    res.status(err.status).json({ error: err.message });
    return true;
  }
  if (isMissingTable(err)) {
    res.status(503).json({ error: 'رفع الصور لسه مش متاح. جدول الملفات ناقص في قاعدة البيانات.', notReady: true });
    return true;
  }
  return false;
}

module.exports = {
  fileError, fileUrl, newPaper, extractQuestionImage, readImage, getPaperPages,
  saveAnswerImage, savePaperPhotos, getAnswerImages, deleteUnusedAnswerImages, sendFile, sendFileError
};
