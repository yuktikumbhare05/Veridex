import crypto from 'node:crypto';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';

process.env.WORKER_MOCK_MODE = 'true';
process.env.NODE_ENV = 'test';
process.env.CORS_ORIGINS = 'http://localhost:5173';
process.env.DATABASE_URL = 'postgresql://veridex:veridex@localhost:5432/veridex_test';
process.env.INTERNAL_SERVICE_TOKEN = 'test-internal-token-123456';
process.env.AI_KEY_ENCRYPTION_SECRET = 'test-dedicated-aes-secret-abcdef123456';

const WS_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '99999999-9999-4999-8999-999999999999';
const KEY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const RAW_API_KEY = 'vdx_byok_unit_test_key';
const KEY_HASH = crypto.createHash('sha256').update(RAW_API_KEY, 'utf8').digest('hex');

const GEMINI_SAMPLE_KEY = 'AIzaSyTestFakeKeyValue12345678903f9a';
const GROQ_SAMPLE_KEY = 'gsk_TestFakeGroqKeyValue12345678909x2z';
const EMBED_SAMPLE_KEY = 'AIzaSyEmbedSeparateKey1234567890ab7c';

const inMemoryRows = new Map();
const mockQuery = vi.fn();

vi.mock('../../src/config/db.js', () => ({
  pool: {
    query: (...args) => mockQuery(...args),
    connect: async () => ({ query: mockQuery, release: () => {} }),
    end: async () => {},
  },
  queryWithTimeout: (...args) => mockQuery(...args),
  withTransaction: async (fn) => fn({ query: mockQuery, release: () => {} }),
  closePool: async () => {},
}));

const {
  deriveEncryptionKey,
  encryptSecret,
  decryptSecret,
  maskSecret,
  sanitizeSecretText,
} = await import('../../src/services/crypto.service.js');
const {
  getWorkspaceAiConfig,
  getWorkspaceAiOverrides,
  updateWorkspaceAiConfig,
  resetWorkspaceAiConfig,
  testWorkspaceAiConfig,
} = await import('../../src/services/aiConfig.service.js');
const { redactSensitiveText, redactSensitiveObject } = await import(
  '../../src/middleware/requestLogger.js'
);
const { createApp } = await import('../../src/app.js');

const app = createApp();

function installInMemoryDb() {
  inMemoryRows.clear();
  mockQuery.mockImplementation(async (sql, params = []) => {
    const s = String(sql);
    if (s.includes('FROM api_keys')) {
      if (params[0] === KEY_HASH) {
        return {
          rowCount: 1,
          rows: [
            {
              id: KEY_ID,
              workspace_id: WS_ID,
              allowed_scopes: ['public', 'internal', 'restricted'],
              role: 'reviewer',
            },
          ],
        };
      }
      return { rowCount: 0, rows: [] };
    }
    if (s.includes('SELECT') && s.includes('FROM workspace_ai_configs')) {
      const row = inMemoryRows.get(params[0]);
      return row ? { rowCount: 1, rows: [row] } : { rowCount: 0, rows: [] };
    }
    if (s.includes('INSERT INTO workspace_ai_configs')) {
      const row = {
        workspace_id: params[0],
        mode: params[1],
        llm_provider: params[2],
        gemini_model: params[3],
        groq_model: params[4],
        embedding_model: params[5],
        gemini_api_key_enc: params[6],
        gemini_key_hint: params[7],
        groq_api_key_enc: params[8],
        groq_key_hint: params[9],
        embedding_api_key_enc: params[10],
        embedding_key_hint: params[11],
        updated_by: params[12],
        updated_at: new Date().toISOString(),
      };
      inMemoryRows.set(params[0], row);
      return { rowCount: 1, rows: [row] };
    }
    if (s.includes('DELETE FROM workspace_ai_configs')) {
      inMemoryRows.delete(params[0]);
      return { rowCount: 1, rows: [] };
    }
    return { rowCount: 0, rows: [] };
  });
}

describe('crypto.service — AES-256-GCM encryption, decryption & masking', () => {
  it('derives a deterministic 32-byte key via SHA-256', () => {
    const k1 = deriveEncryptionKey('custom-secret');
    const k2 = deriveEncryptionKey('custom-secret');
    expect(Buffer.isBuffer(k1)).toBe(true);
    expect(k1.length).toBe(32);
    expect(k1.equals(k2)).toBe(true);
  });

  it('encrypts with random IVs into iv:tag:ciphertext and decrypts accurately', () => {
    const enc1 = encryptSecret(`  ${GEMINI_SAMPLE_KEY}  `);
    const enc2 = encryptSecret(GEMINI_SAMPLE_KEY);

    expect(enc1).toMatch(/^[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$/);
    expect(enc1).not.toBe(enc2);
    expect(enc1).not.toContain(GEMINI_SAMPLE_KEY);
    expect(decryptSecret(enc1)).toBe(GEMINI_SAMPLE_KEY);
    expect(decryptSecret(enc2)).toBe(GEMINI_SAMPLE_KEY);
  });

  it('returns null for empty/null plaintext and ciphertext', () => {
    expect(encryptSecret('')).toBeNull();
    expect(encryptSecret('   ')).toBeNull();
    expect(encryptSecret(null)).toBeNull();
    expect(decryptSecret(null)).toBeNull();
    expect(decryptSecret('')).toBeNull();
  });

  it('fails cleanly without leaking secrets on tampering or wrong key', () => {
    const enc = encryptSecret(GEMINI_SAMPLE_KEY, 'secret-A');
    const [iv, tag, ct] = enc.split(':');
    const tamperedCt = `${iv}:${tag}:${ct.slice(0, -2)}${ct.endsWith('00') ? 'ff' : '00'}`;

    expect(() => decryptSecret(tamperedCt, 'secret-A')).toThrow('Failed to decrypt stored secret.');
    expect(() => decryptSecret(enc, 'secret-B')).toThrow('Failed to decrypt stored secret.');
    expect(() => decryptSecret('not-a-valid-payload', 'secret-A')).toThrow(
      'Failed to decrypt stored secret.'
    );
  });

  it('masks secrets safely for UI display hints', () => {
    expect(maskSecret(GEMINI_SAMPLE_KEY)).toBe('AIza••••3f9a');
    expect(maskSecret(GROQ_SAMPLE_KEY)).toBe('gsk_••••9x2z');
    expect(maskSecret('123456')).toBe('••••');
    expect(maskSecret('12345678')).toBe('12••••78');
    expect(maskSecret('')).toBeNull();
  });

  it('redacts keys and ai_overrides from logs and error text', () => {
    const rawMsg = `Upstream failed for https://example.com?key=${GEMINI_SAMPLE_KEY} using ${GROQ_SAMPLE_KEY}`;
    const scrubbed = sanitizeSecretText(rawMsg, [GEMINI_SAMPLE_KEY, GROQ_SAMPLE_KEY]);
    expect(scrubbed).not.toContain(GEMINI_SAMPLE_KEY);
    expect(scrubbed).not.toContain(GROQ_SAMPLE_KEY);
    expect(redactSensitiveText(rawMsg)).not.toContain(GEMINI_SAMPLE_KEY);

    const obj = redactSensitiveObject({
      workspace_id: WS_ID,
      ai_overrides: { gemini_api_key: GEMINI_SAMPLE_KEY },
      groq_api_key: GROQ_SAMPLE_KEY,
    });
    expect(obj.workspace_id).toBe(WS_ID);
    expect(obj.ai_overrides).toBe('[REDACTED]');
    expect(obj.groq_api_key).toBe('[REDACTED]');
  });
});

describe('aiConfig.service — CRUD, partial updates, reset & override resolution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installInMemoryDb();
  });

  it('returns platform_default when no workspace row exists', async () => {
    const cfg = await getWorkspaceAiConfig(WS_ID);
    expect(cfg.mode).toBe('platform_default');
    expect(cfg.llm_provider).toBe('auto');
    expect(cfg.keys.gemini).toEqual({ configured: false, hint: null });
    expect(cfg.keys.groq).toEqual({ configured: false, hint: null });
    expect(cfg.keys.embedding).toEqual({ configured: false, hint: null });

    const overrides = await getWorkspaceAiOverrides(WS_ID);
    expect(overrides).toBeNull();
  });

  it('encrypts keys before saving, masks responses, and never exposes raw keys', async () => {
    const saved = await updateWorkspaceAiConfig(
      WS_ID,
      {
        mode: 'custom',
        llm_provider: 'gemini',
        gemini_api_key: `  ${GEMINI_SAMPLE_KEY}  `,
        gemini_model: '  gemini-2.5-pro  ',
        groq_api_key: GROQ_SAMPLE_KEY,
        groq_model: 'llama-3.3-70b-versatile',
        embedding_api_key: EMBED_SAMPLE_KEY,
        embedding_model: 'gemini-embedding-001',
      },
      { updatedBy: USER_ID }
    );

    // Response never contains plaintext keys or encrypted payload fields
    const serialized = JSON.stringify(saved);
    expect(serialized).not.toContain(GEMINI_SAMPLE_KEY);
    expect(serialized).not.toContain(GROQ_SAMPLE_KEY);
    expect(serialized).not.toContain(EMBED_SAMPLE_KEY);
    expect(saved.gemini_api_key_enc).toBeUndefined();
    expect(saved.mode).toBe('custom');
    expect(saved.llm_provider).toBe('gemini');
    expect(saved.gemini_model).toBe('gemini-2.5-pro');
    expect(saved.keys.gemini).toEqual({ configured: true, hint: 'AIza••••3f9a' });
    expect(saved.keys.groq).toEqual({ configured: true, hint: 'gsk_••••9x2z' });
    expect(saved.keys.embedding).toEqual({ configured: true, hint: 'AIza••••ab7c' });

    // Stored row holds ciphertext, never plaintext
    const storedRow = inMemoryRows.get(WS_ID);
    expect(storedRow.gemini_api_key_enc).not.toContain(GEMINI_SAMPLE_KEY);
    expect(storedRow.groq_api_key_enc).not.toContain(GROQ_SAMPLE_KEY);
    expect(storedRow.embedding_api_key_enc).not.toContain(EMBED_SAMPLE_KEY);

    // Internal override resolver decrypts accurately in memory
    const overrides = await getWorkspaceAiOverrides(WS_ID);
    expect(overrides).toEqual({
      llm_provider: 'gemini',
      gemini_api_key: GEMINI_SAMPLE_KEY,
      gemini_model: 'gemini-2.5-pro',
      groq_api_key: GROQ_SAMPLE_KEY,
      groq_model: 'llama-3.3-70b-versatile',
      embedding_api_key: EMBED_SAMPLE_KEY,
      embedding_model: 'gemini-embedding-001',
    });
  });

  it('preserves existing keys on omitted/blank updates and clears only flagged keys', async () => {
    await updateWorkspaceAiConfig(WS_ID, {
      mode: 'custom',
      llm_provider: 'auto',
      gemini_api_key: GEMINI_SAMPLE_KEY,
      groq_api_key: GROQ_SAMPLE_KEY,
      embedding_api_key: EMBED_SAMPLE_KEY,
    });

    // Blank gemini_api_key + omitted groq_api_key keep existing keys; clear_embedding_key wipes embedding key only
    const updated = await updateWorkspaceAiConfig(WS_ID, {
      gemini_api_key: '',
      groq_model: 'llama-3.1-8b-instant',
      clear_embedding_key: true,
    });

    expect(updated.keys.gemini.configured).toBe(true);
    expect(updated.keys.groq.configured).toBe(true);
    expect(updated.keys.embedding).toEqual({ configured: false, hint: null });
    expect(updated.groq_model).toBe('llama-3.1-8b-instant');

    const overrides = await getWorkspaceAiOverrides(WS_ID);
    expect(overrides.gemini_api_key).toBe(GEMINI_SAMPLE_KEY);
    expect(overrides.groq_api_key).toBe(GROQ_SAMPLE_KEY);
    expect(overrides.embedding_api_key).toBeNull();
  });

  it('auto-activates custom mode when saving a key without explicit mode, and respects explicit platform_default', async () => {
    // Gemini key without mode -> auto-activates custom
    const savedGemini = await updateWorkspaceAiConfig(WS_ID, {
      gemini_api_key: GEMINI_SAMPLE_KEY,
    });
    expect(savedGemini.mode).toBe('custom');
    expect(savedGemini.keys.gemini).toEqual({ configured: true, hint: 'AIza••••3f9a' });

    // Non-destructive switch back to platform_default keeps encrypted key intact
    const paused = await updateWorkspaceAiConfig(WS_ID, {
      mode: 'platform_default',
    });
    expect(paused.mode).toBe('platform_default');
    expect(paused.keys.gemini).toEqual({ configured: true, hint: 'AIza••••3f9a' });
    expect(await getWorkspaceAiOverrides(WS_ID)).toBeNull();

    // One-click switch back to custom immediately re-activates stored key
    const resumed = await updateWorkspaceAiConfig(WS_ID, {
      mode: 'custom',
    });
    expect(resumed.mode).toBe('custom');
    expect((await getWorkspaceAiOverrides(WS_ID)).gemini_api_key).toBe(GEMINI_SAMPLE_KEY);

    // Explicit platform_default alongside a new key stores it without activating
    const explicitDefault = await updateWorkspaceAiConfig(WS_ID, {
      mode: 'platform_default',
      groq_api_key: GROQ_SAMPLE_KEY,
    });
    expect(explicitDefault.mode).toBe('platform_default');
    expect(explicitDefault.keys.groq).toEqual({ configured: true, hint: 'gsk_••••9x2z' });
    expect(await getWorkspaceAiOverrides(WS_ID)).toBeNull();

    // Updating only embedding key without mode also auto-activates custom
    const embedSaved = await updateWorkspaceAiConfig(WS_ID, {
      embedding_api_key: EMBED_SAMPLE_KEY,
    });
    expect(embedSaved.mode).toBe('custom');
    expect(embedSaved.keys.embedding).toEqual({ configured: true, hint: 'AIza••••ab7c' });
  });

  it('returns null overrides when mode is platform_default even if keys exist', async () => {
    await updateWorkspaceAiConfig(WS_ID, {
      mode: 'platform_default',
      gemini_api_key: GEMINI_SAMPLE_KEY,
    });
    expect(await getWorkspaceAiOverrides(WS_ID)).toBeNull();
  });

  it('wipes row completely on resetWorkspaceAiConfig', async () => {
    await updateWorkspaceAiConfig(WS_ID, {
      mode: 'custom',
      gemini_api_key: GEMINI_SAMPLE_KEY,
    });
    const reset = await resetWorkspaceAiConfig(WS_ID);
    expect(reset.mode).toBe('platform_default');
    expect(reset.keys.gemini).toEqual({ configured: false, hint: null });
    expect(inMemoryRows.has(WS_ID)).toBe(false);
  });

  it('rejects invalid model names containing path traversal or query characters', async () => {
    await expect(
      updateWorkspaceAiConfig(WS_ID, { gemini_model: '../other-endpoint' })
    ).rejects.toMatchObject({ statusCode: 422, code: 'INVALID_MODEL_NAME' });
    await expect(
      updateWorkspaceAiConfig(WS_ID, { groq_model: 'llama?key=bad' })
    ).rejects.toMatchObject({ statusCode: 422, code: 'INVALID_MODEL_NAME' });
  });

  it('tests connection with saved or supplied key and never echoes key in error messages', async () => {
    await updateWorkspaceAiConfig(WS_ID, {
      mode: 'custom',
      gemini_api_key: GEMINI_SAMPLE_KEY,
      gemini_model: 'gemini-2.5-flash',
    });

    const okFetch = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const okResult = await testWorkspaceAiConfig(WS_ID, { provider: 'gemini' }, { fetchImpl: okFetch });
    expect(okResult.ok).toBe(true);
    expect(okResult.provider).toBe('gemini');
    expect(typeof okResult.latency_ms).toBe('number');
    expect(JSON.stringify(okResult)).not.toContain(GEMINI_SAMPLE_KEY);
    expect(okFetch.mock.calls[0][1].headers['x-goog-api-key']).toBe(GEMINI_SAMPLE_KEY);

    const failFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({ error: { message: `Invalid key ${GEMINI_SAMPLE_KEY}` } }),
    });
    const failResult = await testWorkspaceAiConfig(WS_ID, { provider: 'gemini' }, { fetchImpl: failFetch });
    expect(failResult.ok).toBe(false);
    expect(failResult.message).not.toContain(GEMINI_SAMPLE_KEY);
  });
});

describe('HTTP /api/v1/settings/ai-config routes & CORS PUT', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installInMemoryDb();
  });

  it('requires authentication on all ai-config routes', async () => {
    expect((await request(app).get('/api/v1/settings/ai-config')).status).toBe(401);
    expect((await request(app).put('/api/v1/settings/ai-config').send({})).status).toBe(401);
    expect((await request(app).delete('/api/v1/settings/ai-config')).status).toBe(401);
    expect((await request(app).post('/api/v1/settings/ai-config/test').send({})).status).toBe(401);
  });

  it('supports GET -> auto-activating PUT -> non-destructive mode switch -> clear -> DELETE lifecycle', async () => {
    const get1 = await request(app)
      .get('/api/v1/settings/ai-config')
      .set('X-API-Key', RAW_API_KEY);
    expect(get1.status).toBe(200);
    expect(get1.body.mode).toBe('platform_default');

    // Omitting mode when saving a key auto-activates custom mode
    const put1 = await request(app)
      .put('/api/v1/settings/ai-config')
      .set('X-API-Key', RAW_API_KEY)
      .send({
        llm_provider: 'auto',
        gemini_api_key: GEMINI_SAMPLE_KEY,
        gemini_model: 'gemini-2.5-flash',
      });
    expect(put1.status).toBe(200);
    expect(put1.body.mode).toBe('custom');
    expect(put1.body.keys.gemini).toEqual({ configured: true, hint: 'AIza••••3f9a' });
    expect(JSON.stringify(put1.body)).not.toContain(GEMINI_SAMPLE_KEY);

    // Switching to platform_default preserves the encrypted key
    const pauseRes = await request(app)
      .put('/api/v1/settings/ai-config')
      .set('X-API-Key', RAW_API_KEY)
      .send({ mode: 'platform_default' });
    expect(pauseRes.status).toBe(200);
    expect(pauseRes.body.mode).toBe('platform_default');
    expect(pauseRes.body.keys.gemini).toEqual({ configured: true, hint: 'AIza••••3f9a' });

    const put2 = await request(app)
      .put('/api/v1/settings/ai-config')
      .set('X-API-Key', RAW_API_KEY)
      .send({
        mode: 'custom',
        gemini_api_key: '',
        clear_gemini_key: true,
      });
    expect(put2.status).toBe(200);
    expect(put2.body.keys.gemini).toEqual({ configured: false, hint: null });

    const del = await request(app)
      .delete('/api/v1/settings/ai-config')
      .set('X-API-Key', RAW_API_KEY);
    expect(del.status).toBe(200);
    expect(del.body.mode).toBe('platform_default');
  });

  it('rejects invalid mode/provider/model with HTTP 422', async () => {
    const res = await request(app)
      .put('/api/v1/settings/ai-config')
      .set('X-API-Key', RAW_API_KEY)
      .send({ mode: 'invalid', llm_provider: 'openai' });
    expect(res.status).toBe(422);
  });

  it('allows PUT in CORS preflight for allowlisted origins', async () => {
    const res = await request(app)
      .options('/api/v1/settings/ai-config')
      .set('Origin', 'http://localhost:5173')
      .set('Access-Control-Request-Method', 'PUT');
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-methods']).toContain('PUT');
  });
});
