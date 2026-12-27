import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';

const DB_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || '';
const HAS_DB = DB_URL.length > 0 && !DB_URL.includes('veridex_test');
const DB_SSL_RAW = (process.env.DB_SSL || '').trim().toLowerCase();
const USE_SSL =
  ['true', '1', 'yes', 'on'].includes(DB_SSL_RAW) ||
  (DB_SSL_RAW !== 'false' &&
    /supabase\.(co|com)|neon\.tech|render\.com|amazonaws\.com|sslmode=require/i.test(DB_URL));

/**
 * CI Red-Line #2 — Zombie Chunks
 * Requires a live PostgreSQL 16+ database with migrations 001-008 applied.
 * Never mocked: skipped explicitly when TEST_DATABASE_URL / DATABASE_URL is absent.
 */
describe.skipIf(!HAS_DB)('CI Red-Line #2: Zombie Chunks (live PostgreSQL)', () => {
  let pool;
  let workspaceId;
  let docV1Id;
  let docV2Id;
  const sourceUri = `test://redline/zombie-${randomUUID()}.md`;
  const zeroVec = `[${Array(768).fill(0.01).join(',')}]`;

  beforeAll(async () => {
    pool = new pg.Pool({
      connectionString: DB_URL,
      max: 2,
      ssl: USE_SSL ? { rejectUnauthorized: false } : undefined,
    });
    const ws = await pool.query(
      `INSERT INTO workspaces (name) VALUES ($1) RETURNING id`,
      [`redline-zombie-${randomUUID().slice(0, 8)}`]
    );
    workspaceId = ws.rows[0].id;

    const d1 = await pool.query(
      `INSERT INTO documents (workspace_id, source_uri, title, version, content_hash, access_scope, status)
       VALUES ($1, $2, 'Zombie V1', 1, $3, 'internal', 'READY')
       RETURNING id`,
      [workspaceId, sourceUri, 'a'.repeat(64)]
    );
    docV1Id = d1.rows[0].id;

    await pool.query(
      `INSERT INTO chunks (workspace_id, document_id, chunk_index, content, content_hash, is_active, embedding)
       VALUES ($1, $2, 0, 'Deprecated zombie secret token alpha-omega-v1', $3, TRUE, $4::vector)`,
      [workspaceId, docV1Id, 'b'.repeat(64), zeroVec]
    );
  });

  afterAll(async () => {
    try {
      if (pool && workspaceId) {
        await pool.query(`DELETE FROM workspaces WHERE id = $1`, [workspaceId]);
      }
    } finally {
      if (pool) await pool.end();
    }
  });

  it('excludes deactivated prior-version and soft-deleted chunks from hybrid_rrf_search', async () => {
    // Supersede v1 with v2: mark v1 chunks inactive (zombie prevention)
    await pool.query(`UPDATE chunks SET is_active = FALSE WHERE document_id = $1`, [docV1Id]);

    const d2 = await pool.query(
      `INSERT INTO documents (workspace_id, source_uri, title, version, content_hash, access_scope, status)
       VALUES ($1, $2, 'Zombie V2', 2, $3, 'internal', 'READY')
       RETURNING id`,
      [workspaceId, sourceUri, 'c'.repeat(64)]
    );
    docV2Id = d2.rows[0].id;

    await pool.query(
      `INSERT INTO chunks (workspace_id, document_id, chunk_index, content, content_hash, is_active, embedding)
       VALUES ($1, $2, 0, 'Active fresh runbook replacement alpha-omega-v2', $3, TRUE, $4::vector)`,
      [workspaceId, docV2Id, 'd'.repeat(64), zeroVec]
    );

    const activeRes = await pool.query(
      `SELECT chunk_id, content FROM hybrid_rrf_search($1::uuid, 'alpha-omega', $2::vector, ARRAY['internal'], 10, 60)`,
      [workspaceId, zeroVec]
    );
    expect(activeRes.rows.some((r) => r.content.includes('alpha-omega-v1'))).toBe(false);
    expect(activeRes.rows.some((r) => r.content.includes('alpha-omega-v2'))).toBe(true);

    // Soft-delete v2 and verify zero zombie chunks remain
    await pool.query(`UPDATE documents SET status = 'DELETED' WHERE id = $1`, [docV2Id]);
    await pool.query(`UPDATE chunks SET is_active = FALSE WHERE document_id = $1`, [docV2Id]);

    const afterDeleteRes = await pool.query(
      `SELECT chunk_id, content FROM hybrid_rrf_search($1::uuid, 'alpha-omega', $2::vector, ARRAY['internal'], 10, 60)`,
      [workspaceId, zeroVec]
    );
    expect(afterDeleteRes.rowCount).toBe(0);
  });
});
