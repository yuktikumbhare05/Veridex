import path from 'node:path';
import multer from 'multer';
import { AppError } from './errorHandler.js';

// Locked PRD v3.1 upload limits
export const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB

export const ALLOWED_EXTENSIONS = new Set(['.md', '.txt', '.json', '.pdf']);

export const ALLOWED_MIME_TYPES = new Set([
  'text/markdown',
  'text/x-markdown',
  'text/plain',
  'application/json',
  'application/pdf',
]);

// Some HTTP clients send application/octet-stream for .md files; only permit
// when the extension itself is explicitly allowlisted.
const OCTET_STREAM_EXTENSIONS = new Set(['.md', '.txt', '.json', '.pdf']);

export function validateUploadMeta(filename, mimetype) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      status: 415,
      code: 'UNSUPPORTED_FILE_EXTENSION',
      message: `Allowed file extensions: ${Array.from(ALLOWED_EXTENSIONS).join(', ')}.`,
    };
  }

  const normalizedMime = String(mimetype || '').split(';')[0].trim().toLowerCase();
  const isAllowedMime =
    ALLOWED_MIME_TYPES.has(normalizedMime) ||
    (normalizedMime === 'application/octet-stream' && OCTET_STREAM_EXTENSIONS.has(ext));

  if (!isAllowedMime) {
    return {
      ok: false,
      status: 415,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      message: `Unsupported MIME type '${normalizedMime || 'unknown'}'.`,
    };
  }

  return { ok: true, ext, mime: normalizedMime };
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_SIZE_BYTES,
    files: 1,
  },
  fileFilter(_req, file, cb) {
    const check = validateUploadMeta(file.originalname, file.mimetype);
    if (!check.ok) {
      return cb(new AppError(check.status, check.code, check.message));
    }
    return cb(null, true);
  },
});

export function uploadSingleDocument(req, res, next) {
  upload.single('file')(req, res, (err) => {
    if (err) {
      if (err.name === 'MulterError' && err.code === 'LIMIT_FILE_SIZE') {
        return next(
          new AppError(413, 'PAYLOAD_TOO_LARGE', 'Uploaded file exceeds the 10 MB maximum size limit.')
        );
      }
      return next(err);
    }
    if (!req.file) {
      return next(new AppError(400, 'MISSING_FILE', "Multipart field 'file' is required."));
    }
    return next();
  });
}
