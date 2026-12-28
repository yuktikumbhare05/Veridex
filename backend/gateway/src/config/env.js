import { z } from 'zod';

const booleanFromString = z
  .union([z.boolean(), z.string()])
  .transform((val) => {
    if (typeof val === 'boolean') return val;
    const normalized = val.trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
    if (['false', '0', 'no', 'off', ''].includes(normalized)) return false;
    throw new Error(`Invalid boolean value: ${val}`);
  });

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  // Supports local PostgreSQL and Supabase Free IPv4 Session Pooler (:6543)
  DATABASE_URL: z
    .string()
    .min(1)
    .refine(
      (v) => v.startsWith('postgres://') || v.startsWith('postgresql://'),
      'DATABASE_URL must start with postgres:// or postgresql://'
    )
    .default('postgresql://postgres:postgres@localhost:5432/veridex'),
  DB_SSL: booleanFromString.default(false),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(5).default(5),
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).max(2500).default(2500),
  WORKER_BASE_URL: z.string().url().default('http://localhost:8000'),
  INTERNAL_SERVICE_TOKEN: z.string().min(8).default('dev-internal-service-token'),
  // Optional dedicated AES-256-GCM secret for encrypting per-workspace BYOK AI API keys.
  // Falls back to SHA-256(INTERNAL_SERVICE_TOKEN) when unset (logs warning on startup).
  AI_KEY_ENCRYPTION_SECRET: z.string().trim().default(''),
  WORKER_MOCK_MODE: booleanFromString.default(false),
  GATEWAY_TIMEOUT_MS: z.coerce.number().int().min(1000).max(30000).default(25000),
  SUPABASE_URL: z
    .string()
    .trim()
    .default('')
    .transform((v) => v.replace(/\/+$/, ''))
    .refine(
      (v) => !v || v.startsWith('http://') || v.startsWith('https://'),
      'SUPABASE_URL must start with http:// or https://'
    ),
  SUPABASE_ANON_KEY: z.string().trim().default(''),
  CORS_ORIGINS: z
    .string()
    .default('http://localhost:5173,http://localhost:3000')
    .transform((raw) =>
      raw
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean)
    ),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).default(60000),
  RATE_LIMIT_INGEST_MAX: z.coerce.number().int().min(1).default(30),
  RATE_LIMIT_QUERY_MAX: z.coerce.number().int().min(1).default(60),
});

export function loadEnv(source = process.env) {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join('.') || 'env'}: ${i.message}`)
      .join('; ');
    throw new Error(`Invalid Gateway environment configuration: ${issues}`);
  }
  return Object.freeze(parsed.data);
}

export const env = loadEnv();
