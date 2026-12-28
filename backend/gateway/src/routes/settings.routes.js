import { Router } from 'express';
import { authenticate } from '../middleware/auth.js';
import { validateSchema } from '../middleware/validateSchema.js';
import {
  getAiConfigHandler,
  resetAiConfigHandler,
  testAiConfigHandler,
  testAiConfigSchema,
  updateAiConfigHandler,
  updateAiConfigSchema,
} from '../controllers/aiConfig.controller.js';

const router = Router();

router.use(authenticate);

router.get('/ai-config', getAiConfigHandler);
router.put('/ai-config', validateSchema({ body: updateAiConfigSchema }), updateAiConfigHandler);
router.delete('/ai-config', resetAiConfigHandler);
router.post('/ai-config/test', validateSchema({ body: testAiConfigSchema }), testAiConfigHandler);

export default router;
