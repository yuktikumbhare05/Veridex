const DEFAULT_API_BASE_URL = 'http://localhost:4000/api/v1';

export const API_KEY_STORAGE_KEY = 'veridex_api_key';
export const COLD_START_RETRY_INTERVAL_MS = 4000;
export const COLD_START_MAX_WAIT_MS = 65000;
const COLD_START_RETRYABLE_STATUSES = new Set([502, 503, 504]);

export function getApiBaseUrl() {
  const configured = import.meta.env?.VITE_API_BASE_URL || DEFAULT_API_BASE_URL;
  return configured.replace(/\/+$/, '');
}

function readStorage(storage, key) {
  try {
    return storage?.getItem(key) || '';
  } catch {
    return '';
  }
}

export function getApiKey() {
  const fromSession = readStorage(globalThis.sessionStorage, API_KEY_STORAGE_KEY);
  if (fromSession) return fromSession;
  const fromLocal = readStorage(globalThis.localStorage, API_KEY_STORAGE_KEY);
  if (fromLocal) return fromLocal;
  return import.meta.env?.VITE_API_KEY || '';
}

export function setApiKey(key, { persist = true } = {}) {
  const value = String(key || '').trim();
  try {
    if (!value) {
      globalThis.sessionStorage?.removeItem(API_KEY_STORAGE_KEY);
      globalThis.localStorage?.removeItem(API_KEY_STORAGE_KEY);
      return;
    }
    if (persist) {
      globalThis.localStorage?.setItem(API_KEY_STORAGE_KEY, value);
      globalThis.sessionStorage?.removeItem(API_KEY_STORAGE_KEY);
    } else {
      globalThis.sessionStorage?.setItem(API_KEY_STORAGE_KEY, value);
      globalThis.localStorage?.removeItem(API_KEY_STORAGE_KEY);
    }
  } catch {
    // Storage may be unavailable in non-browser or restricted environments.
  }
}

export function clearApiKey() {
  setApiKey('');
}

export class ApiError extends Error {
  constructor(message, { status, code, requestId, details } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code || null;
    this.requestId = requestId || null;
    this.details = Array.isArray(details) ? details : [];
  }
}

export async function parseErrorResponse(response) {
  const fallbackMessage = `Request failed with HTTP ${response.status}.`;
  let payload = null;

  try {
    const contentType = response.headers?.get('content-type') || '';
    if (contentType.toLowerCase().includes('application/json')) {
      payload = await response.json();
    } else {
      const text = await response.text();
      if (text) return new ApiError(text.slice(0, 300), { status: response.status });
    }
  } catch {
    return new ApiError(fallbackMessage, { status: response.status });
  }

  const errObj = payload?.error;
  if (errObj && typeof errObj === 'object') {
    return new ApiError(errObj.message || fallbackMessage, {
      status: response.status,
      code: errObj.code,
      requestId: errObj.request_id,
      details: errObj.details,
    });
  }

  return new ApiError(fallbackMessage, { status: response.status });
}

export function buildHeaders({ headers = {}, body, apiKey } = {}) {
  const resolvedHeaders = { ...headers };
  const isFormData = typeof FormData !== 'undefined' && body instanceof FormData;

  if (!isFormData && body !== undefined && !resolvedHeaders['Content-Type'] && !resolvedHeaders['content-type']) {
    resolvedHeaders['Content-Type'] = 'application/json';
  }

  const key = apiKey !== undefined ? String(apiKey || '').trim() : getApiKey();
  if (key && !resolvedHeaders['X-API-Key'] && !resolvedHeaders['x-api-key']) {
    resolvedHeaders['X-API-Key'] = key;
  }

  return resolvedHeaders;
}

export async function apiRequest(path, { method = 'GET', body, headers, signal, apiKey } = {}) {
  const baseUrl = getApiBaseUrl();
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const isFormData = typeof FormData !== 'undefined' && body instanceof FormData;
  const serializedBody = body === undefined || isFormData || typeof body === 'string'
    ? body
    : JSON.stringify(body);

  const response = await fetch(`${baseUrl}${normalizedPath}`, {
    method,
    headers: buildHeaders({ headers, body, apiKey }),
    body: serializedBody,
    signal,
  });

  if (!response.ok) {
    throw await parseErrorResponse(response);
  }

  if (response.status === 204) return null;
  const contentType = response.headers?.get('content-type') || '';
  if (contentType.toLowerCase().includes('application/json')) {
    return response.json();
  }
  return response.text();
}

export function isColdStartRetryable(errorOrStatus) {
  if (typeof errorOrStatus === 'number') {
    return COLD_START_RETRYABLE_STATUSES.has(errorOrStatus);
  }
  if (!errorOrStatus) return false;
  if (errorOrStatus.retryable === false) return false;
  if (errorOrStatus.retryable === true) return true;

  const status = errorOrStatus.status;
  if (typeof status === 'number') {
    return COLD_START_RETRYABLE_STATUSES.has(status);
  }

  return true;
}

function createAbortError(message = 'Operation aborted.') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.retryable = false;
  return err;
}

function sleepWithAbort(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };

    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

export async function prewarmGateway({
  signal,
  timeoutMs = 15000,
  retryIntervalMs = COLD_START_RETRY_INTERVAL_MS,
  maxWaitMs = COLD_START_MAX_WAIT_MS,
  onWaking,
} = {}) {
  const deadline = Date.now() + maxWaitMs;

  while (!signal?.aborted) {
    const attemptController = new AbortController();
    let timedOut = false;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      attemptController.abort();
    }, timeoutMs);

    const onExternalAbort = () => attemptController.abort();
    if (signal) {
      if (signal.aborted) attemptController.abort();
      else signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    try {
      const response = await fetch(`${getApiBaseUrl()}/health`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: attemptController.signal,
      });

      let data = null;
      try {
        data = await response.json();
      } catch {
        data = null;
      }

      if (response.ok || data?.gateway === 'ok') {
        return { ok: true, status: response.status, data };
      }

      if (!COLD_START_RETRYABLE_STATUSES.has(response.status)) {
        return { ok: false, status: response.status, data };
      }
    } catch {
      if (signal?.aborted && !timedOut) {
        return { ok: false, aborted: true };
      }
    } finally {
      clearTimeout(timeoutId);
      if (signal) signal.removeEventListener('abort', onExternalAbort);
    }

    if (signal?.aborted) {
      return { ok: false, aborted: true };
    }

    onWaking?.();

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { ok: false };
    }

    try {
      await sleepWithAbort(Math.min(retryIntervalMs, remaining), signal);
    } catch {
      return { ok: false, aborted: true };
    }
  }

  return { ok: false, aborted: true };
}

export async function retryOnColdStart(
  operation,
  {
    signal,
    retryIntervalMs = COLD_START_RETRY_INTERVAL_MS,
    maxWaitMs = COLD_START_MAX_WAIT_MS,
    onRetry,
  } = {},
) {
  const deadline = Date.now() + maxWaitMs;
  let attempt = 0;

  while (true) {
    if (signal?.aborted) {
      throw createAbortError();
    }

    attempt += 1;
    try {
      return await operation({ attempt, signal });
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError') {
        throw createAbortError();
      }
      if (!isColdStartRetryable(err)) {
        throw err;
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw err;
      }

      onRetry?.({ attempt, error: err, remainingMs: remaining });
      await sleepWithAbort(Math.min(retryIntervalMs, remaining), signal);
    }
  }
}

export const apiClient = {
  get: (path, options = {}) => apiRequest(path, { ...options, method: 'GET' }),
  post: (path, body, options = {}) => apiRequest(path, { ...options, method: 'POST', body }),
  patch: (path, body, options = {}) => apiRequest(path, { ...options, method: 'PATCH', body }),
  delete: (path, options = {}) => apiRequest(path, { ...options, method: 'DELETE' }),
};

export default apiClient;
