import { randomUUID } from 'node:crypto';
import { queryWithTimeout } from '../config/db.js';
import { env } from '../config/env.js';
import { workerClient } from '../services/workerClient.js';
import { createSseBroadcaster } from '../services/sseBroadcaster.js';

async function persistQueryTrace({
  traceId,
  requestId,
  workspaceId,
  caseId = null,
  queryText,
  tier = 'TIER_0_DIRECT',
  escalatedFromTier = null,
  steps = [],
  citationsValid = null,
  verificationVerdict = null,
  promptVersion = null,
  modelName = null,
  tokenUsage = null,
  latencyMs = 0,
  status = 'completed',
  errorCode = null,
}) {
  try {
    await queryWithTimeout(
      `INSERT INTO query_traces (
         trace_id, request_id, workspace_id, case_id, query_text, tier,
         escalated_from_tier, steps_json, citations_valid, verification_verdict,
         prompt_version, model_name, token_usage, latency_ms, status, error_code
       )
       VALUES (
         $1::uuid, $2, $3::uuid, $4::uuid, $5, $6,
         $7, $8::jsonb, $9, $10,
         $11, $12, $13::jsonb, $14, $15, $16
       )
       ON CONFLICT (trace_id) DO NOTHING`,
      [
        traceId,
        requestId ?? null,
        workspaceId,
        caseId ?? null,
        String(queryText ?? '').slice(0, 4000),
        tier,
        escalatedFromTier,
        JSON.stringify(Array.isArray(steps) ? steps : []),
        citationsValid,
        verificationVerdict,
        promptVersion,
        modelName,
        tokenUsage ? JSON.stringify(tokenUsage) : null,
        Math.max(0, Number(latencyMs) || 0),
        status,
        errorCode,
      ]
    );
  } catch {
    // Best-effort trace persistence: never crash an already-completed stream or response.
  }
}

function wantsSse(req) {
  const accept = req.get('Accept') || '';
  return accept.includes('text/event-stream');
}

/**
 * POST /api/v1/query
 * Supports both application/json and Accept: text/event-stream (typed SSE).
 * Guarantees trace persistence on both success and failure.
 */
export async function executeQueryHandler(req, res, next) {
  const startedAt = Date.now();
  const traceId = randomUUID();
  req.traceId = traceId;

  const { query, case_id = null, as_of = null, tier_override = null } = req.body;
  const workerPayload = {
    trace_id: traceId,
    request_id: req.requestId,
    workspace_id: req.auth.workspaceId,
    allowed_scopes: req.auth.allowedScopes,
    query,
    case_id,
    as_of,
    tier_override,
    max_steps: 5,
    timeout_ms: Math.min(env.GATEWAY_TIMEOUT_MS, 20000),
  };

  if (wantsSse(req)) {
    const sse = createSseBroadcaster(req, res);
    const abortController = new AbortController();
    sse.onClose(() => abortController.abort());
    sse.start();

    const collectedSteps = [];
    let finalDone = null;

    try {
      finalDone = await workerClient.executeQueryStream(workerPayload, {
        signal: abortController.signal,
        timeoutMs: env.GATEWAY_TIMEOUT_MS,
        onEvent: async (frame) => {
          if (sse.isClosed) return;
          if (frame.event === 'status') {
            collectedSteps.push(frame.data);
          }
          if (['status', 'token', 'citation', 'warning', 'done'].includes(frame.event)) {
            sse.send(frame.event, frame.data, frame.id);
          }
        },
      });

      const latencyMs = finalDone?.latency_ms ?? Date.now() - startedAt;
      await persistQueryTrace({
        traceId,
        requestId: req.requestId,
        workspaceId: req.auth.workspaceId,
        caseId: case_id,
        queryText: query,
        tier: finalDone?.tier ?? tier_override ?? 'TIER_0_DIRECT',
        escalatedFromTier: finalDone?.escalated_from_tier ?? null,
        steps: collectedSteps,
        citationsValid: finalDone?.citations_valid ?? null,
        verificationVerdict: finalDone?.verification_verdict ?? null,
        tokenUsage: finalDone?.token_usage ?? null,
        latencyMs,
        status: finalDone?.status ?? 'completed',
      });
      req.tracePersisted = true;

      if (!sse.isClosed) {
        if (!finalDone) {
          sse.done({
            status: 'completed',
            trace_id: traceId,
            latency_ms: latencyMs,
          });
        } else {
          sse.end();
        }
      }
      return;
    } catch (err) {
      const latencyMs = Date.now() - startedAt;
      const isTimeout = err?.statusCode === 504 || err?.code === 'WORKER_TIMEOUT';
      const doneStatus = isTimeout ? 'timeout' : 'insufficient_evidence';

      await persistQueryTrace({
        traceId,
        requestId: req.requestId,
        workspaceId: req.auth.workspaceId,
        caseId: case_id,
        queryText: query,
        tier: tier_override ?? 'TIER_0_DIRECT',
        steps: [...collectedSteps, { event: 'error', code: err?.code ?? 'STREAM_ERROR' }],
        citationsValid: false,
        verificationVerdict: err?.code ?? 'STREAM_ERROR',
        latencyMs,
        status: doneStatus,
        errorCode: err?.code ?? 'STREAM_ERROR',
      });
      req.tracePersisted = true;

      if (!sse.isClosed) {
        sse.warning({
          code: 'DEGRADED_MODE',
          message: isTimeout
            ? 'Query exceeded the Gateway timeout budget.'
            : 'Query execution encountered an upstream error.',
        });
        sse.done({
          status: doneStatus,
          trace_id: traceId,
          latency_ms: latencyMs,
        });
      }
      return;
    }
  }

  // Non-streaming JSON response path
  try {
    const result = await workerClient.executeQuery(workerPayload, {
      timeoutMs: env.GATEWAY_TIMEOUT_MS,
    });
    const latencyMs = result?.latency_ms ?? Date.now() - startedAt;

    await persistQueryTrace({
      traceId: result?.trace_id ?? traceId,
      requestId: req.requestId,
      workspaceId: req.auth.workspaceId,
      caseId: case_id,
      queryText: query,
      tier: result?.tier ?? tier_override ?? 'TIER_0_DIRECT',
      escalatedFromTier: result?.escalated_from_tier ?? null,
      steps: result?.steps ?? [],
      citationsValid: result?.citations_valid ?? null,
      verificationVerdict: result?.verification_verdict ?? null,
      promptVersion: result?.prompt_version ?? null,
      modelName: result?.model_name ?? null,
      tokenUsage: result?.token_usage ?? null,
      latencyMs,
      status: result?.status ?? 'completed',
    });
    req.tracePersisted = true;

    return res.status(200).json(result);
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const isTimeout = err?.statusCode === 504 || err?.code === 'WORKER_TIMEOUT';

    await persistQueryTrace({
      traceId,
      requestId: req.requestId,
      workspaceId: req.auth.workspaceId,
      caseId: case_id,
      queryText: query,
      tier: tier_override ?? 'TIER_0_DIRECT',
      steps: [{ event: 'error', code: err?.code ?? 'QUERY_ERROR' }],
      citationsValid: false,
      verificationVerdict: err?.code ?? 'QUERY_ERROR',
      latencyMs,
      status: isTimeout ? 'timeout' : 'insufficient_evidence',
      errorCode: err?.code ?? 'QUERY_ERROR',
    });
    req.tracePersisted = true;

    return next(err);
  }
}
