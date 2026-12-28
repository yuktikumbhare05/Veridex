import rateLimit from 'express-rate-limit';
import { env } from '../config/env.js';

function rateLimitKeyGenerator(req) {
  return req.auth?.apiKeyId || req.auth?.userId || req.ip || 'anonymous';
}

function createRateLimitHandler(scopeName) {
  return (req, res) => {
    res.status(429).json({
      error: {
        code: 'RATE_LIMITED',
        message: `Rate limit exceeded for ${scopeName} endpoints. Please retry shortly.`,
        request_id: req.requestId ?? null,
      },
    });
  };
}

export const ingestLimiter = rateLimit({
  windowMs: env.RATE_LIMIT_WINDOW_MS,
  max: env.RATE_LIMIT_INGEST_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitKeyGenerator,
  handler: createRateLimitHandler('ingest'),
});

export const queryLimiter = rateLimit({
  windowMs: env.RATE_LIMIT_WINDOW_MS,
  max: env.RATE_LIMIT_QUERY_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitKeyGenerator,
  handler: createRateLimitHandler('query'),
});
