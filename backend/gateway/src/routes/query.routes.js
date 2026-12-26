import { Router } from 'express';
import { authenticate } from '../middleware/auth.js';
import { queryLimiter } from '../middleware/rateLimit.js';
import { validateSchema } from '../middleware/validateSchema.js';
import { queryRequestSchema } from '../validators/query.schema.js';
import { executeQueryHandler } from '../controllers/query.controller.js';

const router = Router();

router.use(authenticate);

router.post('/', queryLimiter, validateSchema({ body: queryRequestSchema }), executeQueryHandler);

export default router;
