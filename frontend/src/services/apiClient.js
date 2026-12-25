const DEFAULT_API_BASE_URL = 'http://localhost:4000/api/v1';

export const API_KEY_STORAGE_KEY = 'veridex_api_key';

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

export const apiClient = {
  get: (path, options = {}) => apiRequest(path, { ...options, method: 'GET' }),
  post: (path, body, options = {}) => apiRequest(path, { ...options, method: 'POST', body }),
  patch: (path, body, options = {}) => apiRequest(path, { ...options, method: 'PATCH', body }),
  delete: (path, options = {}) => apiRequest(path, { ...options, method: 'DELETE' }),
};

export default apiClient;
