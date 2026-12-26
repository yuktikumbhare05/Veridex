import { Router } from 'express';
import { authenticate } from '../middleware/auth.js';
import { validateSchema } from '../middleware/validateSchema.js';
import { listDocumentsQuerySchema, docIdParamSchema } from '../validators/ingest.schema.js';
import { getDocuments, deleteDocument } from '../controllers/documents.controller.js';

const router = Router();

router.use(authenticate);

router.get('/', validateSchema({ query: listDocumentsQuerySchema }), getDocuments);
router.delete('/:docId', validateSchema({ params: docIdParamSchema }), deleteDocument);

export default router;
