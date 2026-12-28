import { Router } from 'express';
import { authenticate, authenticateSupabase, requireRole } from '../middleware/auth.js';
import { validateSchema } from '../middleware/validateSchema.js';
import {
  bootstrapAuth,
  createApiKeySchema,
  createPersonalApiKey,
  getMe,
  listApiKeys,
} from '../controllers/auth.controller.js';

const router = Router();

router.post('/bootstrap', authenticateSupabase, bootstrapAuth);
router.get('/me', authenticateSupabase, getMe);
router.get('/api-keys', authenticate, requireRole('reviewer'), listApiKeys);
router.post(
  '/api-keys',
  authenticate,
  requireRole('reviewer'),
  validateSchema({ body: createApiKeySchema }),
  createPersonalApiKey
);

export default router;
