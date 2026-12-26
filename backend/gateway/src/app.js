import express from 'express';
import helmet from 'helmet';
import { corsConfig } from './middleware/corsConfig.js';
import { requestLogger } from './middleware/requestLogger.js';
import { notFoundHandler, errorHandler } from './middleware/errorHandler.js';
import apiRouter, { mcpRoutes } from './routes/index.js';

export function createApp() {
  const app = express();

  app.disable('x-powered-by');
  app.use(helmet());
  app.use(corsConfig);
  app.use(requestLogger);

  // Bounded JSON parser matching the 10 MB upload cap (plus small metadata headroom)
  app.use(express.json({ limit: '11mb' }));

  app.get('/', (_req, res) => {
    res.status(200).json({
      service: 'veridex-gateway',
      status: 'ok',
      health: '/api/v1/health',
    });
  });

  app.use('/api/v1', apiRouter);
  app.use('/mcp', mcpRoutes);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

export const app = createApp();
export default app;
