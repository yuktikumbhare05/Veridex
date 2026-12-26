import { Router } from 'express';
import { authenticate, requireRole } from '../middleware/auth.js';
import { validateSchema } from '../middleware/validateSchema.js';
import {
  chunkIdParamSchema,
  conflictsQuerySchema,
  edgeIdParamSchema,
  patchEdgeSchema,
  createFactSchema,
} from '../validators/graph.schema.js';
import {
  getChunk,
  getConflicts,
  patchEdge,
  createFact,
} from '../controllers/evidence.controller.js';

const router = Router();

router.get(
  '/chunks/:chunkId',
  authenticate,
  validateSchema({ params: chunkIdParamSchema }),
  getChunk
);

router.get(
  '/conflicts',
  authenticate,
  validateSchema({ query: conflictsQuerySchema }),
  getConflicts
);

router.patch(
  '/edges/:edgeId',
  authenticate,
  requireRole('reviewer'),
  validateSchema({ params: edgeIdParamSchema, body: patchEdgeSchema }),
  patchEdge
);

router.post(
  '/facts',
  authenticate,
  validateSchema({ body: createFactSchema }),
  createFact
);

export default router;
