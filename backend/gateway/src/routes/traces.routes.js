import { Router } from 'express';
import { authenticate } from '../middleware/auth.js';
import { validateSchema } from '../middleware/validateSchema.js';
import { listTracesQuerySchema, traceIdParamSchema } from '../validators/query.schema.js';
import { listTraces, getTraceById } from '../controllers/traces.controller.js';

const router = Router();

router.use(authenticate);

router.get('/', validateSchema({ query: listTracesQuerySchema }), listTraces);
router.get('/:traceId', validateSchema({ params: traceIdParamSchema }), getTraceById);

export default router;
