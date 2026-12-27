const multer = require('multer');
const path = require('path');
const { fileError } = require('../utils/files');

// Vercel مابيقبلش طلب أكبر من 4.5 ميجا، والملفات بتفضل في الذاكرة لأن القرص هناك للقراءة بس
const MAX_BYTES = 4 * 1024 * 1024;

const IMAGES = ['.png', '.jpg', '.jpeg', '.webp'];
const SHEETS = ['.xlsx', '.xls', '.csv'];

const uploader = (allowed, message) => multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES, fieldSize: MAX_BYTES },
  fileFilter: (req, file, cb) => {
    const ok = allowed.includes(path.extname(file.originalname).toLowerCase());
    cb(ok ? null : fileError(message), ok);
  }
});

module.exports = {
  uploadImage: uploader(IMAGES, 'الملف ده مش صورة. ارفع صورة JPG أو PNG.'),
  uploadSheet: uploader(SHEETS, 'ارفع ملف Excel (xlsx) أو csv.')
};
