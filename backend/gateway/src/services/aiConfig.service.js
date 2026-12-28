import { queryWithTimeout } from '../config/db.js';
import { AppError } from '../middleware/errorHandler.js';
import {
  decryptSecret,
  encryptSecret,
  maskSecret,
  sanitizeSecretText,
} from './crypto.service.js';

export const VALID_MODES = ['platform_default', 'custom'];
export const VALID_PROVIDERS = ['auto', 'gemini', 'groq'];

const MODEL_NAME_REGEX = /^[a-zA-Z0-9._:/-]+$/;
const DEFAULT_TEST_TIMEOUT_MS = 8000;

function defaultQueryRunner(text, params) {
  return queryWithTimeout(text, params);
}

export function normalizeModelName(value, fieldLabel = 'model') {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  if (trimmed.length > 120 || trimmed.includes('..') || !MODEL_NAME_REGEX.test(trimmed)) {
    throw new AppError(
      422,
      'INVALID_MODEL_NAME',
      `Invalid ${fieldLabel}: use only letters, numbers, and . _ : / - characters (max 120).`
    );
  }
  return trimmed;
}

function normalizeOptionalKey(value) {
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

function safeDecrypt(ciphertext, label, workspaceId) {
  if (!ciphertext) return null;
  try {
    return decryptSecret(ciphertext);
  } catch {
    process.stderr.write(
      `${JSON.stringify({
        level: 'warn',
        event: 'ai_key_decrypt_failed',
        key_slot: label,
        workspace_id: workspaceId ?? null,
        timestamp: new Date().toISOString(),
      })}\n`
    );
    return null;
  }
}

export function formatAiConfigResponse(row) {
  const mode = row?.mode === 'custom' ? 'custom' : 'platform_default';
  const llmProvider = VALID_PROVIDERS.includes(row?.llm_provider) ? row.llm_provider : 'auto';
  const geminiConfigured = Boolean(row?.gemini_api_key_enc);
  const groqConfigured = Boolean(row?.groq_api_key_enc);
  const embeddingConfigured = Boolean(row?.embedding_api_key_enc);
  const geminiHint = geminiConfigured ? row?.gemini_key_hint || '••••' : null;
  const groqHint = groqConfigured ? row?.groq_key_hint || '••••' : null;
  const embeddingHint = embeddingConfigured ? row?.embedding_key_hint || '••••' : null;

  return {
    mode,
    llm_provider: llmProvider,
    gemini_model: row?.gemini_model ?? null,
    groq_model: row?.groq_model ?? null,
    embedding_model: row?.embedding_model ?? null,
    keys: {
      gemini: { configured: geminiConfigured, hint: geminiHint },
      groq: { configured: groqConfigured, hint: groqHint },
      embedding: { configured: embeddingConfigured, hint: embeddingHint },
    },
    gemini_key_configured: geminiConfigured,
    gemini_key_hint: geminiHint,
    groq_key_configured: groqConfigured,
    groq_key_hint: groqHint,
    embedding_key_configured: embeddingConfigured,
    embedding_key_hint: embeddingHint,
    updated_at: row?.updated_at ?? null,
  };
}

async function fetchRawRow(workspaceId, db = defaultQueryRunner) {
  const result = await db(
    `SELECT workspace_id,
            mode,
            llm_provider,
            gemini_model,
            groq_model,
            embedding_model,
            gemini_api_key_enc,
            gemini_key_hint,
            groq_api_key_enc,
            groq_key_hint,
            embedding_api_key_enc,
            embedding_key_hint,
            updated_by,
            updated_at
       FROM workspace_ai_configs
      WHERE workspace_id = $1::uuid
      LIMIT 1`,
    [workspaceId]
  );
  return result?.rows?.[0] ?? null;
}

export async function getWorkspaceAiConfig(workspaceId, { db = defaultQueryRunner } = {}) {
  const row = await fetchRawRow(workspaceId, db);
  return formatAiConfigResponse(row);
}

/**
 * Load decrypted ai_overrides for internal Gateway -> Worker server-to-server requests.
 * Returns null when mode is 'platform_default' or no custom config exists.
 * Never throws on unmigrated/missing rows so pipelines stay 100% backwards compatible.
 */
export async function getWorkspaceAiOverrides(workspaceId, { db = defaultQueryRunner } = {}) {
  if (!workspaceId) return null;
  let row;
  try {
    row = await fetchRawRow(workspaceId, db);
  } catch (err) {
    process.stderr.write(
      `${JSON.stringify({
        level: 'warn',
        event: 'ai_config_load_failed',
        workspace_id: workspaceId,
        code: err?.code ?? 'UNKNOWN',
        timestamp: new Date().toISOString(),
      })}\n`
    );
    return null;
  }

  if (!row || row.mode !== 'custom') {
    return null;
  }

  const geminiKey = safeDecrypt(row.gemini_api_key_enc, 'gemini', workspaceId);
  const groqKey = safeDecrypt(row.groq_api_key_enc, 'groq', workspaceId);
  const embeddingKey = safeDecrypt(row.embedding_api_key_enc, 'embedding', workspaceId);

  const overrides = {
    llm_provider: VALID_PROVIDERS.includes(row.llm_provider) ? row.llm_provider : 'auto',
    gemini_api_key: geminiKey || null,
    gemini_model: row.gemini_model || null,
    groq_api_key: groqKey || null,
    groq_model: row.groq_model || null,
    embedding_api_key: embeddingKey || null,
    embedding_model: row.embedding_model || null,
  };

  return overrides;
}

function resolveKeyUpdate({ incomingKey, clearFlag, existingEnc, existingHint }) {
  if (clearFlag === true) {
    return { enc: null, hint: null };
  }
  const trimmed = normalizeOptionalKey(incomingKey);
  if (trimmed.length > 0) {
    return {
      enc: encryptSecret(trimmed),
      hint: maskSecret(trimmed),
    };
  }
  return {
    enc: existingEnc ?? null,
    hint: existingHint ?? null,
  };
}

export async function updateWorkspaceAiConfig(
  workspaceId,
  input = {},
  { updatedBy = null, db = defaultQueryRunner } = {}
) {
  const existing = await fetchRawRow(workspaceId, db);

  const hasSuppliedKey =
    normalizeOptionalKey(input.gemini_api_key).length > 0 ||
    normalizeOptionalKey(input.groq_api_key).length > 0 ||
    normalizeOptionalKey(input.embedding_api_key).length > 0;

  // Auto-activate 'custom' mode when a user saves a non-empty key unless they
  // explicitly passed mode: 'platform_default'.
  const mode =
    input.mode !== undefined
      ? input.mode
      : hasSuppliedKey
        ? 'custom'
        : (existing?.mode ?? 'platform_default');
  if (!VALID_MODES.includes(mode)) {
    throw new AppError(422, 'INVALID_MODE', "mode must be 'platform_default' or 'custom'.");
  }

  const llmProvider = input.llm_provider ?? existing?.llm_provider ?? 'auto';
  if (!VALID_PROVIDERS.includes(llmProvider)) {
    throw new AppError(422, 'INVALID_PROVIDER', "llm_provider must be 'auto', 'gemini', or 'groq'.");
  }

  const normalizedGeminiModel = normalizeModelName(input.gemini_model, 'gemini_model');
  const normalizedGroqModel = normalizeModelName(input.groq_model, 'groq_model');
  const normalizedEmbeddingModel = normalizeModelName(input.embedding_model, 'embedding_model');

  const geminiModel =
    normalizedGeminiModel === undefined ? (existing?.gemini_model ?? null) : normalizedGeminiModel;
  const groqModel =
    normalizedGroqModel === undefined ? (existing?.groq_model ?? null) : normalizedGroqModel;
  const embeddingModel =
    normalizedEmbeddingModel === undefined
      ? (existing?.embedding_model ?? null)
      : normalizedEmbeddingModel;

  const geminiKeyState = resolveKeyUpdate({
    incomingKey: input.gemini_api_key,
    clearFlag: input.clear_gemini_key,
    existingEnc: existing?.gemini_api_key_enc,
    existingHint: existing?.gemini_key_hint,
  });

  const groqKeyState = resolveKeyUpdate({
    incomingKey: input.groq_api_key,
    clearFlag: input.clear_groq_key,
    existingEnc: existing?.groq_api_key_enc,
    existingHint: existing?.groq_key_hint,
  });

  const embeddingKeyState = resolveKeyUpdate({
    incomingKey: input.embedding_api_key,
    clearFlag: input.clear_embedding_key,
    existingEnc: existing?.embedding_api_key_enc,
    existingHint: existing?.embedding_key_hint,
  });

  const result = await db(
    `INSERT INTO workspace_ai_configs (
       workspace_id,
       mode,
       llm_provider,
       gemini_model,
       groq_model,
       embedding_model,
       gemini_api_key_enc,
       gemini_key_hint,
       groq_api_key_enc,
       groq_key_hint,
       embedding_api_key_enc,
       embedding_key_hint,
       updated_by,
       updated_at
     )
     VALUES (
       $1::uuid, $2, $3, $4, $5, $6,
       $7, $8, $9, $10, $11, $12,
       $13::uuid, NOW()
     )
     ON CONFLICT (workspace_id) DO UPDATE SET
       mode                  = EXCLUDED.mode,
       llm_provider          = EXCLUDED.llm_provider,
       gemini_model          = EXCLUDED.gemini_model,
       groq_model            = EXCLUDED.groq_model,
       embedding_model       = EXCLUDED.embedding_model,
       gemini_api_key_enc    = EXCLUDED.gemini_api_key_enc,
       gemini_key_hint       = EXCLUDED.gemini_key_hint,
       groq_api_key_enc      = EXCLUDED.groq_api_key_enc,
       groq_key_hint         = EXCLUDED.groq_key_hint,
       embedding_api_key_enc = EXCLUDED.embedding_api_key_enc,
       embedding_key_hint    = EXCLUDED.embedding_key_hint,
       updated_by            = EXCLUDED.updated_by,
       updated_at            = NOW()
     RETURNING workspace_id,
               mode,
               llm_provider,
               gemini_model,
               groq_model,
               embedding_model,
               gemini_api_key_enc,
               gemini_key_hint,
               groq_api_key_enc,
               groq_key_hint,
               embedding_api_key_enc,
               embedding_key_hint,
               updated_by,
               updated_at`,
    [
      workspaceId,
      mode,
      llmProvider,
      geminiModel,
      groqModel,
      embeddingModel,
      geminiKeyState.enc,
      geminiKeyState.hint,
      groqKeyState.enc,
      groqKeyState.hint,
      embeddingKeyState.enc,
      embeddingKeyState.hint,
      updatedBy ?? null,
    ]
  );

  return formatAiConfigResponse(result?.rows?.[0] ?? null);
}

export async function resetWorkspaceAiConfig(
  workspaceId,
  { db = defaultQueryRunner } = {}
) {
  await db(
    `DELETE FROM workspace_ai_configs
      WHERE workspace_id = $1::uuid`,
    [workspaceId]
  );
  return formatAiConfigResponse(null);
}

async function fetchWithTimeout(url, options, fetchImpl, timeoutMs = DEFAULT_TEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Lightweight live validation check against Gemini, Groq, or Gemini Embeddings.
 * Never echoes the API key in responses, errors, or logs.
 */
export async function testWorkspaceAiConfig(
  workspaceId,
  input = {},
  { db = defaultQueryRunner, fetchImpl = (...args) => globalThis.fetch(...args) } = {}
) {
  const existing = await fetchRawRow(workspaceId, db);

  const savedGeminiKey = safeDecrypt(existing?.gemini_api_key_enc, 'gemini', workspaceId);
  const savedGroqKey = safeDecrypt(existing?.groq_api_key_enc, 'groq', workspaceId);
  const savedEmbeddingKey = safeDecrypt(existing?.embedding_api_key_enc, 'embedding', workspaceId);

  const suppliedGeminiKey = normalizeOptionalKey(
    input.provider === 'gemini' ? input.api_key : input.gemini_api_key
  );
  const suppliedGroqKey = normalizeOptionalKey(
    input.provider === 'groq' ? input.api_key : input.groq_api_key
  );
  const suppliedEmbeddingKey = normalizeOptionalKey(
    input.provider === 'embedding' ? input.api_key : input.embedding_api_key
  );

  let targetProvider = input.provider || 'auto';
  if (targetProvider === 'auto') {
    if (suppliedGeminiKey || savedGeminiKey) targetProvider = 'gemini';
    else if (suppliedGroqKey || savedGroqKey) targetProvider = 'groq';
    else targetProvider = 'gemini';
  }

  let apiKey = '';
  let model = '';
  const allSecretsToScrub = [
    suppliedGeminiKey,
    suppliedGroqKey,
    suppliedEmbeddingKey,
    savedGeminiKey,
    savedGroqKey,
    savedEmbeddingKey,
  ].filter(Boolean);

  if (targetProvider === 'gemini') {
    apiKey = suppliedGeminiKey || savedGeminiKey || '';
    model =
      normalizeModelName(
        input.model ?? input.gemini_model,
        'gemini_model'
      ) ||
      existing?.gemini_model ||
      process.env.GEMINI_MODEL?.trim() ||
      'gemini-2.5-flash';
  } else if (targetProvider === 'groq') {
    apiKey = suppliedGroqKey || savedGroqKey || '';
    model =
      normalizeModelName(
        input.model ?? input.groq_model,
        'groq_model'
      ) ||
      existing?.groq_model ||
      process.env.GROQ_MODEL?.trim() ||
      'llama-3.3-70b-versatile';
  } else if (targetProvider === 'embedding') {
    apiKey =
      suppliedEmbeddingKey ||
      savedEmbeddingKey ||
      suppliedGeminiKey ||
      savedGeminiKey ||
      '';
    model =
      normalizeModelName(
        input.model ?? input.embedding_model,
        'embedding_model'
      ) ||
      existing?.embedding_model ||
      process.env.GEMINI_EMBEDDING_MODEL?.trim() ||
      'gemini-embedding-001';
  } else {
    throw new AppError(422, 'INVALID_PROVIDER', "provider must be 'auto', 'gemini', 'groq', or 'embedding'.");
  }

  if (!apiKey) {
    return {
      ok: false,
      provider: targetProvider,
      latency_ms: 0,
      message: `No API key provided or saved for ${targetProvider}.`,
    };
  }

  const startedAt = Date.now();
  try {
    let response;
    if (targetProvider === 'gemini') {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
      response = await fetchWithTimeout(
        url,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: 'Reply with OK.' }] }],
            generationConfig: { maxOutputTokens: 32, temperature: 0 },
          }),
        },
        fetchImpl
      );
    } else if (targetProvider === 'embedding') {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:embedContent`;
      response = await fetchWithTimeout(
        url,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: JSON.stringify({
            model: `models/${model}`,
            content: { parts: [{ text: 'ping' }] },
            outputDimensionality: 768,
          }),
        },
        fetchImpl
      );
    } else {
      response = await fetchWithTimeout(
        'https://api.groq.com/openai/v1/chat/completions',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model,
            messages: [{ role: 'user', content: 'Reply OK' }],
            max_tokens: 4,
            temperature: 0,
          }),
        },
        fetchImpl
      );
    }

    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (response.ok) {
      let extraMsg = '';
      if (targetProvider === 'embedding') {
        try {
          const data = await response.json();
          const dims = data?.embedding?.values?.length;
          if (typeof dims === 'number') {
            extraMsg = dims === 768
              ? ` (${dims}-dim verified)`
              : ` (warning: returned ${dims} dims; database expects 768)`;
          }
        } catch {
          // Ignore body parsing issues on 200 OK.
        }
      }
      return {
        ok: true,
        provider: targetProvider,
        latency_ms: latencyMs,
        message: `Connected to ${targetProvider} using ${model}${extraMsg}.`,
      };
    }

    let detail = '';
    try {
      const payload = await response.json();
      detail = payload?.error?.message || payload?.message || '';
    } catch {
      detail = '';
    }

    const statusHint =
      response.status === 401 || response.status === 403
        ? 'API key was rejected or lacks access to this model.'
        : response.status === 404
          ? `Model '${model}' was not found for ${targetProvider}.`
          : response.status === 429
            ? 'Provider rate limit or quota exceeded.'
            : `Provider returned HTTP ${response.status}.`;

    const safeDetail = detail ? ` ${sanitizeSecretText(detail, allSecretsToScrub).slice(0, 180)}` : '';
    return {
      ok: false,
      provider: targetProvider,
      latency_ms: latencyMs,
      message: `${statusHint}${safeDetail}`,
    };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    const message =
      err?.name === 'AbortError'
        ? `Connection to ${targetProvider} timed out after ${DEFAULT_TEST_TIMEOUT_MS}ms.`
        : `Unable to reach ${targetProvider}: ${sanitizeSecretText(err?.message || 'network error', allSecretsToScrub).slice(0, 160)}`;
    return {
      ok: false,
      provider: targetProvider,
      latency_ms: latencyMs,
      message,
    };
  }
}
