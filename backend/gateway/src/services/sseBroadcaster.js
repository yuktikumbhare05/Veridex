const ALLOWED_EVENT_TYPES = new Set(['status', 'token', 'citation', 'warning', 'done']);
const ALLOWED_PHASES = new Set(['routing', 'retrieving', 'graph_hop', 'verifying']);
const ALLOWED_CITATION_TYPES = new Set(['chunk', 'edge']);
const ALLOWED_WARNING_CODES = new Set([
  'CONFLICTING_EDGE',
  'DEGRADED_MODE',
  'LOW_TEMPORAL_CONFIDENCE',
]);
const ALLOWED_DONE_STATUSES = new Set([
  'completed',
  'insufficient_evidence',
  'partial_result',
  'timeout',
  'budget_exceeded',
]);

function validateEventPayload(event, data) {
  if (!ALLOWED_EVENT_TYPES.has(event)) {
    throw new Error(`Unsupported SSE event type: ${event}`);
  }
  if (!data || typeof data !== 'object') {
    throw new Error(`SSE event '${event}' payload must be an object`);
  }

  if (event === 'status' && !ALLOWED_PHASES.has(data.phase)) {
    throw new Error(`Invalid SSE status phase: ${data.phase}`);
  }
  if (event === 'token' && typeof data.delta !== 'string') {
    throw new Error('SSE token event requires string delta');
  }
  if (event === 'citation') {
    if (!ALLOWED_CITATION_TYPES.has(data.type) || !data.id || typeof data.verified !== 'boolean') {
      throw new Error('SSE citation event requires type, id, and boolean verified');
    }
  }
  if (event === 'warning') {
    if (!ALLOWED_WARNING_CODES.has(data.code) || typeof data.message !== 'string') {
      throw new Error('SSE warning event requires valid code and string message');
    }
  }
  if (event === 'done') {
    if (
      !ALLOWED_DONE_STATUSES.has(data.status) ||
      !data.trace_id ||
      typeof data.latency_ms !== 'number'
    ) {
      throw new Error('SSE done event requires status, trace_id, and numeric latency_ms');
    }
  }
}

/**
 * Initialize a Server-Sent Events stream with locked PRD v3.1 headers and
 * safe client-disconnect handling.
 */
export function createSseBroadcaster(req, res) {
  let closed = false;
  let started = false;
  const closeListeners = [];

  const handleClose = () => {
    if (closed) return;
    closed = true;
    for (const listener of closeListeners) {
      try {
        listener();
      } catch {
        // Ignore disconnect callback failures.
      }
    }
  };

  req.on('close', handleClose);
  res.on('close', handleClose);
  res.on('error', handleClose);

  function start() {
    if (started || closed || res.writableEnded) return;
    started = true;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Connection', 'keep-alive');
    res.status(200);
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }
  }

  function send(event, data, id) {
    if (closed || res.writableEnded) return false;
    if (!started) start();
    validateEventPayload(event, data);

    const lines = [];
    if (id !== undefined && id !== null) {
      lines.push(`id: ${String(id).replace(/[\r\n]/g, '')}`);
    }
    lines.push(`event: ${event}`);
    lines.push(`data: ${JSON.stringify(data)}`);
    res.write(`${lines.join('\n')}\n\n`);
    return true;
  }

  function comment(text = 'keep-alive') {
    if (closed || res.writableEnded) return false;
    if (!started) start();
    res.write(`: ${String(text).replace(/[\r\n]/g, ' ')}\n\n`);
    return true;
  }

  function end() {
    if (closed || res.writableEnded) return;
    closed = true;
    res.end();
  }

  function onClose(fn) {
    if (closed) {
      fn();
      return;
    }
    closeListeners.push(fn);
  }

  return {
    start,
    send,
    status: (data, id) => send('status', data, id),
    token: (delta, id) => send('token', { delta }, id),
    citation: (data, id) => send('citation', data, id),
    warning: (data, id) => send('warning', data, id),
    done: (data, id) => {
      const ok = send('done', data, id);
      end();
      return ok;
    },
    comment,
    end,
    onClose,
    get isClosed() {
      return closed || res.writableEnded;
    },
  };
}
