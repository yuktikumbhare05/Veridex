import crypto from 'node:crypto';
import { env } from '../config/env.js';
import { AppError } from '../middleware/errorHandler.js';

const JWT_REGEX = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const DEFAULT_CACHE_TTL_MS = 60_000;
const DEFAULT_MAX_CACHE_ENTRIES = 1000;
const DEFAULT_FETCH_TIMEOUT_MS = 5000;
const EXP_CLOCK_SKEW_MS = 5000;

export function isSupabaseJwt(token) {
  return typeof token === 'string' && JWT_REGEX.test(token.trim());
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
}

function decodeJwtExpMs(token) {
  try {
    const parts = String(token).split('.');
    if (parts.length !== 3) return null;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return typeof payload?.exp === 'number' && Number.isFinite(payload.exp)
      ? payload.exp * 1000
      : null;
  } catch {
    return null;
  }
}

export function normalizeSupabaseUser(data) {
  const email = typeof data?.email === 'string' ? data.email.trim().toLowerCase() : '';
  const metadata = data?.user_metadata && typeof data.user_metadata === 'object' ? data.user_metadata : {};
  const appMetadata = data?.app_metadata && typeof data.app_metadata === 'object' ? data.app_metadata : {};

  const rawFullName =
    metadata.full_name ||
    metadata.name ||
    (email.includes('@') ? email.split('@')[0] : '');
  const fullName = typeof rawFullName === 'string' && rawFullName.trim() ? rawFullName.trim().slice(0, 120) : null;

  const rawAvatar = metadata.avatar_url || metadata.picture || '';
  const avatarUrl =
    typeof rawAvatar === 'string' && /^https?:\/\//i.test(rawAvatar.trim())
      ? rawAvatar.trim().slice(0, 1024)
      : null;

  const rawProvider =
    appMetadata.provider ||
    (Array.isArray(data?.identities) && data.identities[0]?.provider) ||
    'email';
  const authProvider =
    typeof rawProvider === 'string' && rawProvider.trim() ? rawProvider.trim().toLowerCase().slice(0, 40) : 'email';

  return {
    id: data.id,
    email,
    fullName,
    avatarUrl,
    authProvider,
  };
}

export function createSupabaseAuthVerifier({
  supabaseUrl = env.SUPABASE_URL,
  supabaseAnonKey = env.SUPABASE_ANON_KEY,
  fetchImpl = (...args) => globalThis.fetch(...args),
  ttlMs = DEFAULT_CACHE_TTL_MS,
  maxEntries = DEFAULT_MAX_CACHE_ENTRIES,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
} = {}) {
  const cache = new Map();

  function getCached(cacheKey) {
    const entry = cache.get(cacheKey);
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt) {
      cache.delete(cacheKey);
      return null;
    }
    return entry.user;
  }

  function setCached(cacheKey, user, tokenExpMs) {
    if (ttlMs <= 0) return;
    const now = Date.now();
    const maxExpiry = now + ttlMs;
    const expiresAt = tokenExpMs ? Math.min(maxExpiry, tokenExpMs) : maxExpiry;
    if (expiresAt <= now) return;

    if (cache.size >= maxEntries) {
      for (const [key, entry] of cache) {
        if (now >= entry.expiresAt) {
          cache.delete(key);
        }
      }
      if (cache.size >= maxEntries) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) cache.delete(oldestKey);
      }
    }

    cache.set(cacheKey, { user, expiresAt });
  }

  async function verifyAccessToken(rawToken) {
    const token = typeof rawToken === 'string' ? rawToken.trim() : '';
    if (!token || !isSupabaseJwt(token)) {
      throw new AppError(401, 'INVALID_AUTH_TOKEN', 'Invalid or malformed authentication token.');
    }

    const tokenExpMs = decodeJwtExpMs(token);
    if (tokenExpMs !== null && tokenExpMs + EXP_CLOCK_SKEW_MS <= Date.now()) {
      throw new AppError(401, 'INVALID_AUTH_TOKEN', 'Authentication token has expired.');
    }

    const cacheKey = hashToken(token);
    const cached = getCached(cacheKey);
    if (cached) {
      return cached;
    }

    const normalizedUrl = String(supabaseUrl || '').trim().replace(/\/+$/, '');
    const normalizedAnonKey = String(supabaseAnonKey || '').trim();
    if (!normalizedUrl || !normalizedAnonKey) {
      throw new AppError(
        503,
        'AUTH_PROVIDER_NOT_CONFIGURED',
        'Supabase Auth is not configured on this gateway.'
      );
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    let response;
    try {
      response = await fetchImpl(`${normalizedUrl}/auth/v1/user`, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          apikey: normalizedAnonKey,
          Authorization: `Bearer ${token}`,
        },
        signal: controller.signal,
      });
    } catch {
      throw new AppError(
        503,
        'AUTH_PROVIDER_UNAVAILABLE',
        'Unable to verify session with authentication provider.'
      );
    } finally {
      clearTimeout(timeoutId);
    }

    if (response.status === 401 || response.status === 403) {
      throw new AppError(401, 'INVALID_AUTH_TOKEN', 'Invalid or expired authentication token.');
    }

    if (!response.ok) {
      throw new AppError(
        503,
        'AUTH_PROVIDER_UNAVAILABLE',
        'Authentication provider returned an unexpected error.'
      );
    }

    let data = null;
    try {
      data = await response.json();
    } catch {
      throw new AppError(
        503,
        'AUTH_PROVIDER_UNAVAILABLE',
        'Authentication provider returned an invalid response.'
      );
    }

    if (!data?.id || !data?.email) {
      throw new AppError(401, 'INVALID_AUTH_TOKEN', 'Authentication token is missing required user claims.');
    }

    const user = normalizeSupabaseUser(data);
    setCached(cacheKey, user, tokenExpMs);
    return user;
  }

  function clearCache() {
    cache.clear();
  }

  return { verifyAccessToken, clearCache };
}

const defaultVerifier = createSupabaseAuthVerifier();

export function verifySupabaseAccessToken(token) {
  return defaultVerifier.verifyAccessToken(token);
}

export function _clearSupabaseAuthCacheForTest() {
  defaultVerifier.clearCache();
}
