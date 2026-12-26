import { Router } from 'express';
import { authenticate } from '../middleware/auth.js';
import { validateSchema } from '../middleware/validateSchema.js';
import { blastRadiusSchema, getGraphQuerySchema } from '../validators/graph.schema.js';
import { postBlastRadius, getGraph } from '../controllers/graph.controller.js';

const router = Router();

router.post(
  '/blast-radius',
  authenticate,
  validateSchema({ body: blastRadiusSchema }),
  postBlastRadius
);

router.get(
  '/graph',
  authenticate,
  validateSchema({ query: getGraphQuerySchema }),
  getGraph
);

export default router;
