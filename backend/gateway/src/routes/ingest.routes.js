import { Router } from 'express';
import { authenticate } from '../middleware/auth.js';
import { ingestLimiter } from '../middleware/rateLimit.js';
import { uploadSingleDocument } from '../middleware/uploadValidator.js';
import { validateSchema } from '../middleware/validateSchema.js';
import {
  ingestMultipartFieldsSchema,
  ingestPasteSchema,
  ingestWebhookSchema,
  jobIdParamSchema,
} from '../validators/ingest.schema.js';
import {
  ingestFile,
  ingestPaste,
  ingestWebhook,
  getJobStatus,
  retryJob,
} from '../controllers/ingest.controller.js';

const router = Router();

router.use(authenticate);

router.post(
  '/',
  ingestLimiter,
  uploadSingleDocument,
  validateSchema({ body: ingestMultipartFieldsSchema }),
  ingestFile
);

router.post(
  '/paste',
  ingestLimiter,
  validateSchema({ body: ingestPasteSchema }),
  ingestPaste
);

router.post(
  '/webhook',
  ingestLimiter,
  validateSchema({ body: ingestWebhookSchema }),
  ingestWebhook
);

router.get(
  '/:jobId',
  validateSchema({ params: jobIdParamSchema }),
  getJobStatus
);

router.post(
  '/:jobId/retry',
  ingestLimiter,
  validateSchema({ params: jobIdParamSchema }),
  retryJob
);

export default router;
