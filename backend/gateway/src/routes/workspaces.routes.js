import { Router } from 'express';
import { authenticate } from '../middleware/auth.js';
import { validateSchema } from '../middleware/validateSchema.js';
import { workspaceCreateSchema } from '../validators/query.schema.js';
import { listWorkspaces, createWorkspace } from '../controllers/workspaces.controller.js';

const router = Router();

router.use(authenticate);

router.get('/', listWorkspaces);
router.post('/', validateSchema({ body: workspaceCreateSchema }), createWorkspace);

export default router;
