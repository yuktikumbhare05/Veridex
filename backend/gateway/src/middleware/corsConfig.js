import cors from 'cors';
import { env } from '../config/env.js';

const allowedOriginSet = new Set(env.CORS_ORIGINS);

export function isOriginAllowed(origin) {
  if (!origin) return true; // Non-browser clients (curl, server-to-server, Vitest)
  return allowedOriginSet.has(origin);
}

export const corsOptions = {
  origin(origin, callback) {
    if (isOriginAllowed(origin)) {
      return callback(null, true);
    }
    const err = new Error('Origin not allowed by CORS policy');
    err.statusCode = 403;
    err.code = 'CORS_ORIGIN_FORBIDDEN';
    return callback(err, false);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Accept',
    'Authorization',
    'X-API-Key',
    'X-Workspace-Id',
    'X-Request-ID',
    'Cache-Control',
    'Last-Event-ID',
  ],
  exposedHeaders: ['X-Request-ID', 'X-Trace-ID', 'X-Accel-Buffering', 'Cache-Control'],
  maxAge: 600,
};

export const corsConfig = cors(corsOptions);
