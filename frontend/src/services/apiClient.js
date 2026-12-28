const DEFAULT_API_BASE_URL = 'http://localhost:4000/api/v1';

export const API_KEY_STORAGE_KEY = 'veridex_api_key';
export const ACCESS_TOKEN_STORAGE_KEY = 'veridex_access_token';
export const ACTIVE_WORKSPACE_ID_STORAGE_KEY = 'veridex_active_workspace_id';
export const WORKSPACE_STORAGE_KEY = 'veridex_workspace';
export const WORKSPACES_STORAGE_KEY = 'veridex_workspaces';
export const AUTH_USER_STORAGE_KEY = 'veridex_auth_user';
export const AUTH_MODE_STORAGE_KEY = 'veridex_auth_mode';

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

function writeStorage(key, value) {
  try {
    if (!value) {
      globalThis.localStorage?.removeItem(key);
      return;
    }
    globalThis.localStorage?.setItem(key, String(value));
  } catch {
    // Storage may be unavailable in non-browser or restricted environments.
  }
}

function readJsonStorage(key) {
  const raw = readStorage(globalThis.localStorage, key);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function writeJsonStorage(key, value) {
  if (value === null || value === undefined) {
    writeStorage(key, '');
    return;
  }
  try {
    writeStorage(key, JSON.stringify(value));
  } catch {
    // Ignore serialization or quota errors.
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

export function getAccessToken() {
  return readStorage(globalThis.localStorage, ACCESS_TOKEN_STORAGE_KEY);
}

export function setAccessToken(token) {
  writeStorage(ACCESS_TOKEN_STORAGE_KEY, String(token || '').trim());
}

export function getActiveWorkspaceId() {
  return readStorage(globalThis.localStorage, ACTIVE_WORKSPACE_ID_STORAGE_KEY);
}

export function setActiveWorkspaceId(workspaceId) {
  writeStorage(ACTIVE_WORKSPACE_ID_STORAGE_KEY, String(workspaceId || '').trim());
}

export function getAuthMode() {
  return readStorage(globalThis.localStorage, AUTH_MODE_STORAGE_KEY);
}

export function setAuthMode(mode) {
  writeStorage(AUTH_MODE_STORAGE_KEY, String(mode || '').trim());
}

export function getStoredUser() {
  return readJsonStorage(AUTH_USER_STORAGE_KEY);
}

export function setStoredUser(user) {
  writeJsonStorage(AUTH_USER_STORAGE_KEY, user);
}

export function getStoredWorkspace() {
  return readJsonStorage(WORKSPACE_STORAGE_KEY);
}

export function setStoredWorkspace(workspace) {
  writeJsonStorage(WORKSPACE_STORAGE_KEY, workspace);
}

export function getStoredWorkspaces() {
  const parsed = readJsonStorage(WORKSPACES_STORAGE_KEY);
  return Array.isArray(parsed) ? parsed : [];
}

export function setStoredWorkspaces(workspaces) {
  writeJsonStorage(WORKSPACES_STORAGE_KEY, Array.isArray(workspaces) ? workspaces : null);
}

export function persistSupabaseSession({ accessToken, user, workspaces, activeWorkspaceId }) {
  clearApiKey();
  setAuthMode('supabase');
  setAccessToken(accessToken || '');
  setStoredUser(user || null);
  const wsList = Array.isArray(workspaces) ? workspaces : [];
  setStoredWorkspaces(wsList);
  const resolvedId = activeWorkspaceId || wsList[0]?.id || '';
  setActiveWorkspaceId(resolvedId);
  const activeWs = wsList.find((ws) => ws.id === resolvedId) || wsList[0] || null;
  setStoredWorkspace(activeWs);
}

export function persistApiKeySession({ apiKey, workspace, workspaces, mode = 'api_key', user = null }) {
  setAccessToken('');
  setAuthMode(mode);
  setApiKey(apiKey);
  setStoredUser(user);
  const wsList = Array.isArray(workspaces) ? workspaces : workspace ? [workspace] : [];
  setStoredWorkspaces(wsList);
  const activeWs = workspace || wsList[0] || null;
  setStoredWorkspace(activeWs);
  setActiveWorkspaceId(activeWs?.id || '');
}

export function clearAuthSession() {
  clearApiKey();
  setAccessToken('');
  setActiveWorkspaceId('');
  setAuthMode('');
  setStoredUser(null);
  setStoredWorkspace(null);
  setStoredWorkspaces(null);
}

export function getStoredAuthSession() {
  const mode = getAuthMode();
  if (!mode) return null;

  const user = getStoredUser();
  const workspaces = getStoredWorkspaces();
  const storedWorkspace = getStoredWorkspace();
  const activeWorkspaceId =
    getActiveWorkspaceId() || storedWorkspace?.id || workspaces[0]?.id || '';
  const workspace =
    workspaces.find((ws) => ws.id === activeWorkspaceId) ||
    storedWorkspace ||
    workspaces[0] ||
    null;

  if (mode === 'supabase') {
    const accessToken = getAccessToken();
    if (!accessToken) return null;
    return {
      mode: 'supabase',
      accessToken,
      user,
      workspace,
      workspaces,
      activeWorkspaceId: workspace?.id || activeWorkspaceId,
    };
  }

  if (mode === 'demo' || mode === 'api_key') {
    const storedApiKey =
      readStorage(globalThis.sessionStorage, API_KEY_STORAGE_KEY) ||
      readStorage(globalThis.localStorage, API_KEY_STORAGE_KEY);
    if (!storedApiKey) return null;
    return {
      mode,
      apiKey: storedApiKey,
      user,
      workspace,
      workspaces,
      activeWorkspaceId: workspace?.id || activeWorkspaceId,
    };
  }

  return null;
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

export function buildHeaders({ headers = {}, body, apiKey, accessToken, workspaceId } = {}) {
  const resolvedHeaders = { ...headers };
  const isFormData = typeof FormData !== 'undefined' && body instanceof FormData;

  if (!isFormData && body !== undefined && !resolvedHeaders['Content-Type'] && !resolvedHeaders['content-type']) {
    resolvedHeaders['Content-Type'] = 'application/json';
  }

  const hasApiKeyHeader = Boolean(resolvedHeaders['X-API-Key'] || resolvedHeaders['x-api-key']);
  const hasAuthHeader = Boolean(resolvedHeaders.Authorization || resolvedHeaders.authorization);
  const hasWorkspaceHeader = Boolean(
    resolvedHeaders['X-Workspace-Id'] || resolvedHeaders['x-workspace-id']
  );

  if (apiKey !== undefined) {
    const explicitKey = String(apiKey || '').trim();
    if (explicitKey && !hasApiKeyHeader) {
      resolvedHeaders['X-API-Key'] = explicitKey;
    }
    return resolvedHeaders;
  }

  if (accessToken !== undefined) {
    const explicitToken = String(accessToken || '').trim();
    if (explicitToken && !hasAuthHeader) {
      resolvedHeaders.Authorization = `Bearer ${explicitToken}`;
    }
    const resolvedWorkspaceId =
      workspaceId !== undefined ? String(workspaceId || '').trim() : getActiveWorkspaceId();
    if (resolvedWorkspaceId && !hasWorkspaceHeader) {
      resolvedHeaders['X-Workspace-Id'] = resolvedWorkspaceId;
    }
    return resolvedHeaders;
  }

  if (!hasApiKeyHeader && !hasAuthHeader) {
    const storedMode = getAuthMode();
    const storedToken = getAccessToken();
    if (storedToken && storedMode !== 'api_key' && storedMode !== 'demo') {
      resolvedHeaders.Authorization = `Bearer ${storedToken}`;
      const resolvedWorkspaceId =
        workspaceId !== undefined ? String(workspaceId || '').trim() : getActiveWorkspaceId();
      if (resolvedWorkspaceId && !hasWorkspaceHeader) {
        resolvedHeaders['X-Workspace-Id'] = resolvedWorkspaceId;
      }
    } else {
      const key = getApiKey();
      if (key) {
        resolvedHeaders['X-API-Key'] = key;
      }
    }
  }

  return resolvedHeaders;
}

export async function apiRequest(
  path,
  { method = 'GET', body, headers, signal, apiKey, accessToken, workspaceId } = {},
) {
  const baseUrl = getApiBaseUrl();
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const isFormData = typeof FormData !== 'undefined' && body instanceof FormData;
  const serializedBody = body === undefined || isFormData || typeof body === 'string'
    ? body
    : JSON.stringify(body);

  const response = await fetch(`${baseUrl}${normalizedPath}`, {
    method,
    headers: buildHeaders({ headers, body, apiKey, accessToken, workspaceId }),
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

export async function bootstrapAuthSession(accessToken, { signal, timeoutMs = 15000 } = {}) {
  const token = String(accessToken || '').trim();
  if (!token) {
    const err = new Error('Missing authentication session token.');
    err.retryable = false;
    throw err;
  }

  const controller = new AbortController();
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  let response;
  try {
    response = await fetch(`${getApiBaseUrl()}/auth/bootstrap`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({}),
      signal: controller.signal,
    });
  } catch {
    if (signal?.aborted && !timedOut) {
      const abortErr = new Error('Sign-in cancelled.');
      abortErr.name = 'AbortError';
      abortErr.retryable = false;
      throw abortErr;
    }
    const err = new Error('Cannot reach Veridex Gateway. Make sure the backend server is running.');
    err.retryable = true;
    throw err;
  } finally {
    clearTimeout(timeoutId);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  }

  if (!response.ok) {
    let message = `Authentication failed (HTTP ${response.status}).`;
    let code = null;
    try {
      const payload = await response.json();
      const extracted = payload?.error?.message || payload?.message;
      code = payload?.error?.code || null;
      if (typeof extracted === 'string' && extracted.trim()) {
        message = extracted.trim();
      }
    } catch {
      // Keep safe HTTP fallback message.
    }
    const err = new Error(message);
    err.status = response.status;
    err.code = code;
    err.retryable = response.status === 502 || response.status === 503 || response.status === 504;
    throw err;
  }

  return response.json();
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
  put: (path, body, options = {}) => apiRequest(path, { ...options, method: 'PUT', body }),
  patch: (path, body, options = {}) => apiRequest(path, { ...options, method: 'PATCH', body }),
  delete: (path, options = {}) => apiRequest(path, { ...options, method: 'DELETE' }),
};

export function getWorkspaceAiConfig({ onRetry, signal, ...options } = {}) {
  return retryOnColdStart(
    ({ signal: attemptSignal }) =>
      apiClient.get('/settings/ai-config', { ...options, signal: attemptSignal }),
    { signal, onRetry },
  );
}

export function updateWorkspaceAiConfig(payload, options = {}) {
  return apiClient.put('/settings/ai-config', payload, options);
}

export function resetWorkspaceAiConfig(options = {}) {
  return apiClient.delete('/settings/ai-config', options);
}

export function testWorkspaceAiConfig(payload, options = {}) {
  return apiClient.post('/settings/ai-config/test', payload, options);
}

export default apiClient;
