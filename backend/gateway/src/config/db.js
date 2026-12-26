import pg from 'pg';
import { env } from './env.js';

const { Pool } = pg;

// Locked PRD v3.1 DB pool config: max = 5, 2500ms statement_timeout,
// compatible with Supabase Free IPv4 Session Pooler (:6543).
export const pool = new Pool({
  connectionString: env.DATABASE_URL,
  max: Math.min(env.DB_POOL_MAX, 5),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
  statement_timeout: env.DB_STATEMENT_TIMEOUT_MS,
  ssl: env.DB_SSL ? { rejectUnauthorized: false } : undefined,
});

pool.on('error', (err) => {
  // Never log connection strings, credentials, or raw SQL details.
  process.stderr.write(
    `${JSON.stringify({
      level: 'error',
      event: 'pg_pool_error',
      code: err?.code ?? 'UNKNOWN',
      timestamp: new Date().toISOString(),
    })}\n`
  );
});

/**
 * Execute a parameterized SQL query with a bounded statement_timeout.
 * Uses SET LOCAL inside a transaction when timeoutMs is explicitly customized,
 * or relies on pool-level statement_timeout (2500ms) for single queries.
 */
export async function queryWithTimeout(text, params = [], timeoutMs = env.DB_STATEMENT_TIMEOUT_MS) {
  const boundedTimeout = Math.max(100, Math.min(Number(timeoutMs) || 2500, 2500));
  if (boundedTimeout === env.DB_STATEMENT_TIMEOUT_MS) {
    return pool.query(text, params);
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL statement_timeout = '${Math.trunc(boundedTimeout)}ms'`);
    const result = await client.query(text, params);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback errors on broken connections.
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Run a callback inside a transaction with SET LOCAL statement_timeout = '2500ms'.
 */
export async function withTransaction(fn, timeoutMs = env.DB_STATEMENT_TIMEOUT_MS) {
  const boundedTimeout = Math.max(100, Math.min(Number(timeoutMs) || 2500, 2500));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL statement_timeout = '${Math.trunc(boundedTimeout)}ms'`);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback errors on broken connections.
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function closePool() {
  await pool.end();
}
