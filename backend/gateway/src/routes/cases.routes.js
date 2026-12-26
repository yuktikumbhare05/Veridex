import { Router } from 'express';
import { authenticate } from '../middleware/auth.js';
import { validateSchema } from '../middleware/validateSchema.js';
import {
  caseIdParamSchema,
  listCasesQuerySchema,
  createCaseSchema,
  patchCaseSchema,
  createPinSchema,
} from '../validators/cases.schema.js';
import {
  listCases,
  createCase,
  getCase,
  patchCase,
  addPin,
  exportCaseMarkdown,
} from '../controllers/cases.controller.js';

const router = Router();

router.get('/', authenticate, validateSchema({ query: listCasesQuerySchema }), listCases);
router.post('/', authenticate, validateSchema({ body: createCaseSchema }), createCase);
router.get('/:caseId', authenticate, validateSchema({ params: caseIdParamSchema }), getCase);
router.patch(
  '/:caseId',
  authenticate,
  validateSchema({ params: caseIdParamSchema, body: patchCaseSchema }),
  patchCase
);
router.post(
  '/:caseId/pins',
  authenticate,
  validateSchema({ params: caseIdParamSchema, body: createPinSchema }),
  addPin
);
router.get(
  '/:caseId/export',
  authenticate,
  validateSchema({ params: caseIdParamSchema }),
  exportCaseMarkdown
);

export default router;
