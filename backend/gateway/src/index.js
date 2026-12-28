import http from 'node:http';
import { env } from './config/env.js';
import { closePool } from './config/db.js';
import { app } from './app.js';

const server = http.createServer(app);
// Locked PRD v3.1 Gateway timeout: 25s
server.requestTimeout = Math.min(env.GATEWAY_TIMEOUT_MS, 25000);
server.headersTimeout = Math.min(env.GATEWAY_TIMEOUT_MS + 1000, 26000);

let isShuttingDown = false;

async function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;

  process.stdout.write(
    `${JSON.stringify({
      level: 'info',
      event: 'gateway_shutdown_start',
      signal,
      timestamp: new Date().toISOString(),
    })}\n`
  );

  const forceTimer = setTimeout(() => {
    process.stderr.write(
      `${JSON.stringify({
        level: 'error',
        event: 'gateway_shutdown_forced',
        signal,
        timestamp: new Date().toISOString(),
      })}\n`
    );
    process.exit(1);
  }, 10000);
  forceTimer.unref();

  try {
    await new Promise((resolve) => server.close(() => resolve()));
    await closePool();
    clearTimeout(forceTimer);
    process.stdout.write(
      `${JSON.stringify({
        level: 'info',
        event: 'gateway_shutdown_complete',
        signal,
        timestamp: new Date().toISOString(),
      })}\n`
    );
    process.exit(0);
  } catch (err) {
    process.stderr.write(
      `${JSON.stringify({
        level: 'error',
        event: 'gateway_shutdown_error',
        code: err?.code ?? 'SHUTDOWN_ERROR',
        timestamp: new Date().toISOString(),
      })}\n`
    );
    process.exit(1);
  }
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

server.listen(env.PORT, () => {
  if (!env.AI_KEY_ENCRYPTION_SECRET) {
    process.stderr.write(
      `${JSON.stringify({
        level: 'warn',
        event: 'ai_key_encryption_secret_fallback',
        message:
          'AI_KEY_ENCRYPTION_SECRET is unset; deriving BYOK AES-256-GCM encryption key from INTERNAL_SERVICE_TOKEN. Set a dedicated AI_KEY_ENCRYPTION_SECRET in production.',
        timestamp: new Date().toISOString(),
      })}\n`
    );
  }
  process.stdout.write(
    `${JSON.stringify({
      level: 'info',
      event: 'gateway_started',
      port: env.PORT,
      env: env.NODE_ENV,
      worker_mock_mode: env.WORKER_MOCK_MODE,
      request_timeout_ms: server.requestTimeout,
      timestamp: new Date().toISOString(),
    })}\n`
  );
});
