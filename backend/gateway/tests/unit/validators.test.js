import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import {
  validateUploadMeta,
  uploadSingleDocument,
  MAX_FILE_SIZE_BYTES,
} from '../../src/middleware/uploadValidator.js';
import { validateSchema } from '../../src/middleware/validateSchema.js';
import {
  ingestPasteSchema,
  ingestWebhookSchema,
} from '../../src/validators/ingest.schema.js';
import { queryRequestSchema, workspaceCreateSchema } from '../../src/validators/query.schema.js';
import {
  blastRadiusSchema,
  patchEdgeSchema,
  createFactSchema,
} from '../../src/validators/graph.schema.js';
import { createCaseSchema, patchCaseSchema, createPinSchema } from '../../src/validators/cases.schema.js';

const UUID = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const ISO = '2026-04-10T12:00:00Z';

describe('uploadValidator — extension, MIME, and 10 MB cap', () => {
  it('accepts allowlisted extensions and MIME types', () => {
    expect(validateUploadMeta('arch.md', 'text/markdown').ok).toBe(true);
    expect(validateUploadMeta('notes.txt', 'text/plain; charset=utf-8').ok).toBe(true);
    expect(validateUploadMeta('config.json', 'application/json').ok).toBe(true);
    expect(validateUploadMeta('spec.pdf', 'application/pdf').ok).toBe(true);
    expect(validateUploadMeta('fallback.md', 'application/octet-stream').ok).toBe(true);
  });

  it('rejects disallowed extensions and MIME types with 415', () => {
    const badExt = validateUploadMeta('malware.exe', 'text/plain');
    expect(badExt.ok).toBe(false);
    expect(badExt.status).toBe(415);

    const badMime = validateUploadMeta('notes.txt', 'image/png');
    expect(badMime.ok).toBe(false);
    expect(badMime.status).toBe(415);
  });

  it('returns 413 when uploaded file exceeds 10 MB', async () => {
    const app = express();
    app.post('/upload', uploadSingleDocument, (_req, res) => res.status(200).json({ ok: true }));
    app.use((err, _req, res, _next) => {
      res.status(err.statusCode || 500).json({ code: err.code, message: err.message });
    });

    const oversize = Buffer.alloc(MAX_FILE_SIZE_BYTES + 1, 'a');
    const res = await request(app)
      .post('/upload')
      .attach('file', oversize, { filename: 'huge.md', contentType: 'text/markdown' });

    expect(res.status).toBe(413);
    expect(res.body.code).toBe('PAYLOAD_TOO_LARGE');
  });
});

describe('validateSchema middleware', () => {
  it('returns 422 with structured details on Zod failure', () => {
    const mw = validateSchema({ body: queryRequestSchema });
    const req = { body: { query: '' }, requestId: 'req-123' };
    const status = vi.fn().mockReturnThis();
    const json = vi.fn();
    const next = vi.fn();

    mw(req, { status, json }, next);

    expect(next).not.toHaveBeenCalled();
    expect(status).toHaveBeenCalledWith(422);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({
          code: 'VALIDATION_ERROR',
          request_id: 'req-123',
        }),
      })
    );
  });
});

describe('Zod validators — ingest, query, graph, cases', () => {
  it('validates ingest paste & webhook schemas strictly', () => {
    expect(
      ingestPasteSchema.safeParse({
        content: '# Service topology\nAuthService uses RedisPool.',
        access_scope: 'internal',
        event_timestamp: ISO,
      }).success
    ).toBe(true);

    expect(ingestPasteSchema.safeParse({ content: '', access_scope: 'secret' }).success).toBe(false);
    expect(ingestPasteSchema.safeParse({ content: 'ok', extra: true }).success).toBe(false);

    expect(
      ingestWebhookSchema.safeParse({
        source: 'github-actions',
        payload: 'build log payload here',
      }).success
    ).toBe(true);
    expect(ingestWebhookSchema.safeParse({ payload: 'missing source' }).success).toBe(false);
  });

  it('validates query & workspace schemas', () => {
    expect(
      queryRequestSchema.safeParse({
        query: 'Which service depends on RedisPool?',
        as_of: ISO,
        tier_override: 'TIER_2_AGENTIC',
      }).success
    ).toBe(true);

    expect(queryRequestSchema.safeParse({ query: 'hi', as_of: 'not-a-date' }).success).toBe(false);
    expect(workspaceCreateSchema.safeParse({ name: 'prod-core' }).success).toBe(true);
    expect(workspaceCreateSchema.safeParse({ name: 'bad space!' }).success).toBe(false);
  });

  it('validates graph blast-radius, patchEdge, and createFact schemas', () => {
    expect(
      blastRadiusSchema.safeParse({ entity_id: UUID, max_depth: 3, fan_out: 10 }).success
    ).toBe(true);
    expect(blastRadiusSchema.safeParse({ entity_id: UUID, max_depth: 4 }).success).toBe(false);
    expect(blastRadiusSchema.safeParse({ entity_id: UUID, fan_out: 11 }).success).toBe(false);

    expect(patchEdgeSchema.safeParse({ action: 'verify', reason: 'Confirmed by SRE' }).success).toBe(true);
    expect(patchEdgeSchema.safeParse({ action: 'delete', reason: 'Nope' }).success).toBe(false);

    expect(
      createFactSchema.safeParse({
        source_entity_id: UUID,
        target_entity_id: UUID_2,
        relation_type: 'HOSTED_ON',
        valid_from: ISO,
      }).success
    ).toBe(true);
    expect(
      createFactSchema.safeParse({
        source_entity_id: UUID,
        target_entity_id: UUID_2,
        relation_type: 'INVENTED_REL',
        valid_from: ISO,
      }).success
    ).toBe(false);
  });

  it('validates cases create, patch, and pin schemas', () => {
    expect(createCaseSchema.safeParse({ title: 'RedisPool saturation incident' }).success).toBe(true);
    expect(createCaseSchema.safeParse({ title: 'ab' }).success).toBe(false);

    expect(patchCaseSchema.safeParse({ status: 'RESOLVED' }).success).toBe(true);
    expect(patchCaseSchema.safeParse({}).success).toBe(false);

    expect(createPinSchema.safeParse({ item_type: 'edge', item_id: UUID }).success).toBe(true);
    expect(createPinSchema.safeParse({ item_type: 'document', item_id: UUID }).success).toBe(false);
  });
});
