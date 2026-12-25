import crypto from 'node:crypto';

const REDACT_PATTERNS = [
  /AKIA[0-9A-Z]{16}/g,
  /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
  /postgres(?:ql)?:\/\/[^\s'"]+/gi,
  /Bearer\s+[A-Za-z0-9._\-]+/gi,
];

export function redactSensitiveText(input) {
  if (typeof input !== 'string') return input;
  let output = input;
  for (const pattern of REDACT_PATTERNS) {
    output = output.replace(pattern, '[REDACTED]');
  }
  return output;
}

export function requestLogger(req, res, next) {
  const incomingId = req.get('X-Request-ID');
  const requestId =
    incomingId && /^[a-zA-Z0-9_-]{8,128}$/.test(incomingId)
      ? incomingId
      : crypto.randomUUID();

  req.requestId = requestId;
  res.setHeader('X-Request-ID', requestId);

  const startedAt = process.hrtime.bigint();

  res.on('finish', () => {
    const latencyMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    const entry = {
      level: res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
      event: 'http_request',
      timestamp: new Date().toISOString(),
      request_id: requestId,
      job_id: req.jobId ?? null,
      trace_id: req.traceId ?? null,
      workspace_id: req.auth?.workspaceId ?? null,
      method: req.method,
      path: redactSensitiveText(req.originalUrl?.split('?')[0] ?? req.path ?? '/'),
      status: res.statusCode,
      latency_ms: Math.round(latencyMs * 100) / 100,
    };
    process.stdout.write(`${JSON.stringify(entry)}\n`);
  });

  next();
}
