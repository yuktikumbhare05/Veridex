import { Router } from 'express';
import { authenticate } from '../middleware/auth.js';
import { getTelemetry } from '../controllers/stats.controller.js';

const router = Router();

router.get('/telemetry', authenticate, getTelemetry);

export default router;
