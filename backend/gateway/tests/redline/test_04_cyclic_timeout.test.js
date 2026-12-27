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
 * CI Red-Line #4 — Cyclic Graph Termination & 2500ms Timeout
 * Requires a live PostgreSQL 16+ database with migrations 001-008 applied.
 * Never mocked: skipped explicitly when TEST_DATABASE_URL / DATABASE_URL is absent.
 */
describe.skipIf(!HAS_DB)('CI Red-Line #4: Cyclic Graph Timeout (live PostgreSQL)', () => {
  let pool;
  let workspaceId;
  let entityA;
  let entityB;

  beforeAll(async () => {
    pool = new pg.Pool({
      connectionString: DB_URL,
      max: 2,
      ssl: USE_SSL ? { rejectUnauthorized: false } : undefined,
    });
    const ws = await pool.query(
      `INSERT INTO workspaces (name) VALUES ($1) RETURNING id`,
      [`redline-cycle-${randomUUID().slice(0, 8)}`]
    );
    workspaceId = ws.rows[0].id;

    const a = await pool.query(
      `INSERT INTO entities (workspace_id, canonical_name, entity_type)
       VALUES ($1, 'ServiceAlpha', 'service') RETURNING id`,
      [workspaceId]
    );
    const b = await pool.query(
      `INSERT INTO entities (workspace_id, canonical_name, entity_type)
       VALUES ($1, 'ServiceBeta', 'service') RETURNING id`,
      [workspaceId]
    );
    entityA = a.rows[0].id;
    entityB = b.rows[0].id;

    // Deliberate A -> B -> A cycle with HUMAN_VERIFIED provenance
    await pool.query(
      `INSERT INTO edges (
         workspace_id, source_entity_id, target_entity_id, relation_type, cardinality,
         valid_from, temporal_confidence, source_kind, evidence_chunk_id, confidence
       )
       VALUES
         ($1, $2, $3, 'DEPENDS_ON', 'MULTI', NOW() - INTERVAL '1 day', 'HIGH', 'HUMAN_VERIFIED', NULL, 0.95),
         ($1, $3, $2, 'DEPENDS_ON', 'MULTI', NOW() - INTERVAL '1 day', 'HIGH', 'HUMAN_VERIFIED', NULL, 0.95)`,
      [workspaceId, entityA, entityB]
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

  it('terminates A -> B -> A cycle in traverse_temporal_graph in < 2500ms', async () => {
    const start = Date.now();
    const res = await pool.query(
      `SELECT * FROM traverse_temporal_graph($1::uuid, $2::uuid, NOW(), 3, 10)`,
      [workspaceId, entityA]
    );
    const elapsedMs = Date.now() - start;

    expect(elapsedMs).toBeLessThan(2500);
    expect(res.rowCount).toBeGreaterThanOrEqual(1);
    for (const row of res.rows) {
      expect(row.depth).toBeLessThanOrEqual(3);
    }
  });

  it('terminates A -> B -> A cycle in compute_blast_radius in < 2500ms', async () => {
    const start = Date.now();
    const res = await pool.query(
      `SELECT * FROM compute_blast_radius($1::uuid, $2::uuid, NOW(), 3, 10)`,
      [workspaceId, entityA]
    );
    const elapsedMs = Date.now() - start;

    expect(elapsedMs).toBeLessThan(2500);
    expect(res.rowCount).toBeGreaterThanOrEqual(1);
    for (const row of res.rows) {
      expect(row.depth).toBeLessThanOrEqual(3);
    }
  });
});
