import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const uploadsDir = path.join(__dirname, '..', 'uploads');

function ensureUploadsDir() {
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }
}
ensureUploadsDir();

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    try {
      ensureUploadsDir();
      cb(null, uploadsDir);
    } catch (error) {
      cb(error);
    }
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname) || '.jpg';
    const name = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}${ext}`;
    cb(null, name);
  },
});

export const MAX_UPLOAD_MIB = 25;
export const upload = multer({
  storage,
  // Busboy signals truncation when the byte count reaches its limit.
  limits: { fileSize: MAX_UPLOAD_MIB * 1024 * 1024 + 1 },
  fileFilter: (req, file, cb) => {
    const allowed = /image\/(jpeg|jpg|png|webp)|application\/pdf/;
    if (allowed.test(file.mimetype)) cb(null, true);
    else cb(new Error('Unsupported file type. Use JPG, PNG, WEBP, or PDF.'));
  },
});
