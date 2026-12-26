import { Router } from 'express';
import { authenticate } from '../middleware/auth.js';
import { queryLimiter } from '../middleware/rateLimit.js';
import { validateSchema } from '../middleware/validateSchema.js';
import { evalRunRequestSchema } from '../validators/query.schema.js';
import { runEval, listEvalRuns } from '../controllers/eval.controller.js';

const router = Router();

router.use(authenticate);

router.post('/run', queryLimiter, validateSchema({ body: evalRunRequestSchema }), runEval);
router.get('/runs', listEvalRuns);

export default router;
