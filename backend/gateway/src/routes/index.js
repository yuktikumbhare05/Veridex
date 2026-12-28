import { Router } from 'express';
import healthRoutes from './health.routes.js';
import authRoutes from './auth.routes.js';
import workspacesRoutes from './workspaces.routes.js';
import ingestRoutes from './ingest.routes.js';
import documentsRoutes from './documents.routes.js';
import queryRoutes from './query.routes.js';
import tracesRoutes from './traces.routes.js';
import evalRoutes from './eval.routes.js';
import evidenceRoutes from './evidence.routes.js';
import graphRoutes from './graph.routes.js';
import casesRoutes from './cases.routes.js';
import statsRoutes from './stats.routes.js';
import settingsRoutes from './settings.routes.js';
import mcpRoutes from './mcp.routes.js';

const apiRouter = Router();

apiRouter.use('/health', healthRoutes);
apiRouter.use('/auth', authRoutes);
apiRouter.use('/workspaces', workspacesRoutes);
apiRouter.use('/settings', settingsRoutes);
apiRouter.use('/ingest', ingestRoutes);
apiRouter.use('/documents', documentsRoutes);
apiRouter.use('/query', queryRoutes);
apiRouter.use('/traces', tracesRoutes);
apiRouter.use('/eval', evalRoutes);
apiRouter.use('/cases', casesRoutes);
apiRouter.use('/stats', statsRoutes);
apiRouter.use('/', evidenceRoutes);
apiRouter.use('/', graphRoutes);

export { mcpRoutes };
export default apiRouter;
