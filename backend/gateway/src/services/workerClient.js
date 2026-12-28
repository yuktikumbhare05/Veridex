import { randomUUID } from 'node:crypto';
import { env } from '../config/env.js';
import { redactSensitiveText } from '../middleware/requestLogger.js';
import { getWorkspaceAiOverrides } from './aiConfig.service.js';

const DEFAULT_TIMEOUT_MS = Math.min(env.GATEWAY_TIMEOUT_MS, 25000);

function buildHeaders(extra = {}) {
  return {
    'X-Internal-Service-Token': env.INTERNAL_SERVICE_TOKEN,
    ...extra,
  };
}

/**
 * Attach decrypted workspace ai_overrides in memory for internal Worker calls.
 * Leaves payload completely untouched when mode is 'platform_default' or unset.
 * Never logs payload or ai_overrides contents.
 */
async function attachWorkspaceAiOverrides(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  if (Object.prototype.hasOwnProperty.call(payload, 'ai_overrides')) {
    if (!payload.ai_overrides) {
      const { ai_overrides: _unused, ...rest } = payload;
      return rest;
    }
    return payload;
  }
  if (!payload.workspace_id || env.WORKER_MOCK_MODE) {
    return payload;
  }
  const overrides = await getWorkspaceAiOverrides(payload.workspace_id);
  if (!overrides) {
    return payload;
  }
  return { ...payload, ai_overrides: overrides };
}

function createWorkerError(message, statusCode = 502, code = 'WORKER_ERROR', details) {
  const err = new Error(redactSensitiveText(message));
  err.statusCode = statusCode;
  err.code = code;
  if (details !== undefined) err.details = details;
  return err;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const boundedTimeout = Math.max(1000, Math.min(Number(timeoutMs) || DEFAULT_TIMEOUT_MS, 25000));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), boundedTimeout);

  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
    });
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw createWorkerError('Worker request timed out', 504, 'WORKER_TIMEOUT');
    }
    throw createWorkerError('Worker service unavailable', 502, 'WORKER_UNREACHABLE');
  } finally {
    clearTimeout(timer);
  }
}

async function parseJsonResponse(res) {
  const text = await res.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }

  if (!res.ok) {
    const code = payload?.error?.code ?? 'WORKER_ERROR';
    const message = redactSensitiveText(
      payload?.error?.message ?? `Worker responded with HTTP ${res.status}`
    );
    throw createWorkerError(message, res.status >= 400 ? res.status : 502, code);
  }

  return payload;
}

/**
 * Parse a Fetch ReadableStream containing text/event-stream frames into { event, data, id }.
 */
export async function* parseSseStream(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const chunks = buffer.split(/\r?\n\r?\n/);
      buffer = chunks.pop() ?? '';

      for (const rawBlock of chunks) {
        const block = rawBlock.trim();
        if (!block) continue;

        let event = 'message';
        let id;
        const dataLines = [];

        for (const line of block.split(/\r?\n/)) {
          if (line.startsWith(':')) continue;
          const sepIdx = line.indexOf(':');
          if (sepIdx === -1) continue;
          const field = line.slice(0, sepIdx).trim();
          const val = line.slice(sepIdx + 1).replace(/^ /, '');

          if (field === 'event') event = val;
          else if (field === 'id') id = val;
          else if (field === 'data') dataLines.push(val);
        }

        if (dataLines.length === 0) continue;
        const rawData = dataLines.join('\n');
        let parsed = rawData;
        try {
          parsed = JSON.parse(rawData);
        } catch {
          // Leave raw string if non-JSON.
        }
        yield { event, data: parsed, ...(id !== undefined ? { id } : {}) };
      }
    }

    const trailing = buffer.trim();
    if (trailing) {
      let event = 'message';
      let id;
      const dataLines = [];
      for (const line of trailing.split(/\r?\n/)) {
        if (line.startsWith(':')) continue;
        const sepIdx = line.indexOf(':');
        if (sepIdx === -1) continue;
        const field = line.slice(0, sepIdx).trim();
        const val = line.slice(sepIdx + 1).replace(/^ /, '');
        if (field === 'event') event = val;
        else if (field === 'id') id = val;
        else if (field === 'data') dataLines.push(val);
      }
      if (dataLines.length > 0) {
        const rawData = dataLines.join('\n');
        let parsed = rawData;
        try {
          parsed = JSON.parse(rawData);
        } catch {
          // Leave raw string if non-JSON.
        }
        yield { event, data: parsed, ...(id !== undefined ? { id } : {}) };
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function buildMockQueryResponse(payload) {
  const traceId = payload.trace_id || randomUUID();
  return {
    trace_id: traceId,
    status: 'completed',
    answer: `[MOCK] Grounded response for: "${payload.query}"`,
    citations: [],
    warnings: [
      {
        code: 'DEGRADED_MODE',
        message: 'Worker mock mode is active; returning synthetic Gateway response.',
      },
    ],
    tier: payload.tier_override || 'TIER_0_DIRECT',
    escalated_from_tier: null,
    citations_valid: true,
    verification_verdict: 'MOCK_OK',
    steps: [
      { phase: 'routing', tier: payload.tier_override || 'TIER_0_DIRECT', mock: true },
      { phase: 'retrieving', hits: 0, mock: true },
    ],
    resolved_entities: [],
    prompt_version: 'v3.1-mock',
    model_name: 'worker-mock',
    token_usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    latency_ms: 12,
  };
}

/**
 * 1. POST /internal/ingest/enqueue
 */
export async function enqueueIngest(payload, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (env.WORKER_MOCK_MODE) {
    return {
      job_id: payload.job_id,
      status: 'PENDING',
      stage: 'PENDING',
      accepted_at: new Date().toISOString(),
    };
  }

  const enrichedPayload = await attachWorkspaceAiOverrides(payload);
  const res = await fetchWithTimeout(
    `${env.WORKER_BASE_URL}/internal/ingest/enqueue`,
    {
      method: 'POST',
      headers: buildHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(enrichedPayload),
    },
    timeoutMs
  );
  return parseJsonResponse(res);
}

/**
 * 2. POST /internal/ingest/retry/{jobId}
 */
export async function retryIngest(jobId, payload = {}, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (env.WORKER_MOCK_MODE) {
    return {
      job_id: jobId,
      status: 'PENDING',
      stage: payload.force_from_stage || 'PENDING',
      accepted_at: new Date().toISOString(),
    };
  }

  const enrichedPayload = await attachWorkspaceAiOverrides(payload);
  const res = await fetchWithTimeout(
    `${env.WORKER_BASE_URL}/internal/ingest/retry/${encodeURIComponent(jobId)}`,
    {
      method: 'POST',
      headers: buildHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(enrichedPayload),
    },
    timeoutMs
  );
  return parseJsonResponse(res);
}

/**
 * 3a. POST /internal/query/execute (JSON)
 */
export async function executeQuery(payload, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (env.WORKER_MOCK_MODE) {
    return buildMockQueryResponse(payload);
  }

  const enrichedPayload = await attachWorkspaceAiOverrides(payload);
  const res = await fetchWithTimeout(
    `${env.WORKER_BASE_URL}/internal/query/execute`,
    {
      method: 'POST',
      headers: buildHeaders({
        'Content-Type': 'application/json',
        Accept: 'application/json',
      }),
      body: JSON.stringify({ ...enrichedPayload, stream: false }),
    },
    timeoutMs
  );
  return parseJsonResponse(res);
}

/**
 * 3b. POST /internal/query/execute (SSE stream)
 * Calls onEvent({ event, data, id }) for each parsed frame.
 */
export async function executeQueryStream(
  payload,
  { onEvent, timeoutMs = DEFAULT_TIMEOUT_MS, signal: externalSignal } = {}
) {
  if (env.WORKER_MOCK_MODE) {
    const mock = buildMockQueryResponse(payload);
    const events = [
      { event: 'status', data: { phase: 'routing', tier: mock.tier, step: 0, elapsed_ms: 2 } },
      { event: 'status', data: { phase: 'retrieving', tier: mock.tier, step: 1, elapsed_ms: 6 } },
      { event: 'warning', data: mock.warnings[0] },
      { event: 'token', data: { delta: mock.answer } },
      {
        event: 'done',
        data: {
          status: mock.status,
          trace_id: mock.trace_id,
          latency_ms: mock.latency_ms,
          tier: mock.tier,
          escalated_from_tier: null,
          citations_valid: true,
          verification_verdict: mock.verification_verdict,
          answer: mock.answer,
          token_usage: mock.token_usage,
        },
      },
    ];
    for (const frame of events) {
      if (externalSignal?.aborted) break;
      if (onEvent) await onEvent(frame);
    }
    return mock;
  }

  const boundedTimeout = Math.max(1000, Math.min(Number(timeoutMs) || DEFAULT_TIMEOUT_MS, 25000));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), boundedTimeout);

  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const enrichedPayload = await attachWorkspaceAiOverrides(payload);
  let res;
  try {
    res = await fetch(`${env.WORKER_BASE_URL}/internal/query/execute`, {
      method: 'POST',
      headers: buildHeaders({
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      }),
      body: JSON.stringify({ ...enrichedPayload, stream: true }),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
    if (err?.name === 'AbortError') {
      throw createWorkerError('Worker stream timed out', 504, 'WORKER_TIMEOUT');
    }
    throw createWorkerError('Worker service unavailable', 502, 'WORKER_UNREACHABLE');
  }

  try {
    if (!res.ok) {
      await parseJsonResponse(res);
    }
    if (!res.body) {
      throw createWorkerError('Worker returned empty SSE stream', 502, 'WORKER_EMPTY_STREAM');
    }

    let lastDone = null;
    for await (const frame of parseSseStream(res.body)) {
      if (externalSignal?.aborted) break;
      if (frame.event === 'done') lastDone = frame.data;
      if (onEvent) await onEvent(frame);
    }
    return lastDone;
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw createWorkerError('Worker stream timed out', 504, 'WORKER_TIMEOUT');
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * 4. POST /internal/eval/replay
 */
export async function replayEval(payload, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (env.WORKER_MOCK_MODE) {
    return {
      run_id: randomUUID(),
      status: 'PENDING',
      dataset_name: payload.dataset_name,
      started_at: new Date().toISOString(),
    };
  }

  const enrichedPayload = await attachWorkspaceAiOverrides(payload);
  const res = await fetchWithTimeout(
    `${env.WORKER_BASE_URL}/internal/eval/replay`,
    {
      method: 'POST',
      headers: buildHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(enrichedPayload),
    },
    timeoutMs
  );
  return parseJsonResponse(res);
}

/**
 * 5. GET /internal/health
 */
export async function getHealth({ timeoutMs = 5000 } = {}) {
  if (env.WORKER_MOCK_MODE) {
    return {
      status: 'ok',
      worker: 'ok',
      database: 'ok',
      llm: 'ok',
      embedding_model: 'mock-embedding-768',
      queue_depth: 0,
      uptime_seconds: Math.round(process.uptime()),
    };
  }

  const res = await fetchWithTimeout(
    `${env.WORKER_BASE_URL}/internal/health`,
    {
      method: 'GET',
      headers: buildHeaders({ Accept: 'application/json' }),
    },
    timeoutMs
  );
  return parseJsonResponse(res);
}

const WORKER_WAKE_THROTTLE_MS = 60_000;
let lastWorkerWakeAt = 0;

function resolveWorkerBaseUrl() {
  const fromEnv =
    (typeof process !== 'undefined' && process.env?.WORKER_URL?.trim()) ||
    env.WORKER_BASE_URL ||
    '';
  return fromEnv.replace(/\/+$/, '');
}

/**
 * Fire-and-forget non-blocking ping to wake a cold-starting Worker (/internal/health).
 * Throttled in-memory to at most once every 60s and no-ops when WORKER_MOCK_MODE is enabled.
 */
export function wakeWorker() {
  if (env.WORKER_MOCK_MODE) {
    return false;
  }

  const baseUrl = resolveWorkerBaseUrl();
  if (!baseUrl) {
    return false;
  }

  const now = Date.now();
  if (now - lastWorkerWakeAt < WORKER_WAKE_THROTTLE_MS) {
    return false;
  }
  lastWorkerWakeAt = now;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  Promise.resolve()
    .then(() =>
      fetch(`${baseUrl}/internal/health`, {
        method: 'GET',
        headers: buildHeaders({ Accept: 'application/json' }),
        signal: controller.signal,
      })
    )
    .catch(() => {
      // Swallow wake-up errors silently so public requests never fail.
    })
    .finally(() => {
      clearTimeout(timer);
    });

  return true;
}

export function _resetWakeWorkerThrottleForTest() {
  lastWorkerWakeAt = 0;
}

export const workerClient = {
  enqueueIngest,
  retryIngest,
  executeQuery,
  executeQueryStream,
  replayEval,
  getHealth,
  wakeWorker,
};
