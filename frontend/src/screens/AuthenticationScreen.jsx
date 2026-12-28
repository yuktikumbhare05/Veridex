import { useEffect, useRef, useState } from 'react';
import {
  COLD_START_MAX_WAIT_MS,
  COLD_START_RETRY_INTERVAL_MS,
  bootstrapAuthSession,
  getApiBaseUrl,
  persistApiKeySession,
  persistSupabaseSession,
  prewarmGateway,
  retryOnColdStart,
} from '../services/apiClient.js';
import { isSupabaseConfigured, supabase } from '../services/supabaseClient.js';

const AUTH_TIMEOUT_MS = 10000;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const GATEWAY_UNREACHABLE_MESSAGE =
  'Cannot reach Veridex Gateway. Make sure the backend server is running.';
const INVALID_API_KEY_MESSAGE = 'Invalid or inactive API key.';
const SUPABASE_NOT_CONFIGURED_MESSAGE =
  'Account sign-in is not configured in this environment. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY, or use Try Demo Workspace below.';

const DEMO_REVIEWER_KEY = 'vx-dev-prod-core-reviewer';

const WORKSPACE_PROFILES = [
  {
    id: 'prod-core-reviewer',
    title: 'Core Engineering — Reviewer',
    workspace: 'prod-core',
    description: 'prod-core · Full access including restricted documents',
    badge: 'Reviewer',
    initials: 'CR',
    apiKey: DEMO_REVIEWER_KEY,
    accent: 'violet',
  },
  {
    id: 'prod-core-user',
    title: 'Core Engineering — Standard User',
    workspace: 'prod-core',
    description: 'prod-core · Standard workspace access',
    badge: 'Standard',
    initials: 'CU',
    apiKey: 'vx-dev-prod-core-user',
    accent: 'blue',
  },
  {
    id: 'payments-ops-reviewer',
    title: 'Payments Ops — Reviewer',
    workspace: 'payments-ops',
    description: 'payments-ops · Isolated workspace',
    badge: 'Isolated',
    initials: 'PR',
    apiKey: 'vx-dev-payments-ops-reviewer',
    accent: 'emerald',
  },
];

const ACCENT_STYLES = {
  violet: {
    darkAvatar:
      'border-white/[0.1] bg-indigo-500/[0.09] text-indigo-200 group-hover:border-indigo-400/30 group-hover:bg-indigo-500/[0.16] group-hover:text-indigo-100',
    lightAvatar:
      'border-slate-200/90 bg-indigo-50/80 text-indigo-700 group-hover:border-indigo-300',
    darkBadge: 'border-indigo-400/20 bg-indigo-400/[0.07] text-indigo-200/90',
    lightBadge: 'border-indigo-200/90 bg-indigo-50/80 text-indigo-700',
    darkActive:
      'border-indigo-400/50 bg-indigo-500/[0.1] ring-1 ring-indigo-400/25 shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]',
    lightActive: 'border-indigo-400 bg-indigo-50/75 ring-1 ring-indigo-300',
  },
  blue: {
    darkAvatar:
      'border-white/[0.1] bg-indigo-500/[0.07] text-slate-200 group-hover:border-indigo-400/30 group-hover:bg-indigo-500/[0.14] group-hover:text-indigo-100',
    lightAvatar:
      'border-slate-200/90 bg-teal-50/70 text-teal-700 group-hover:border-teal-300',
    darkBadge: 'border-teal-400/20 bg-teal-400/[0.07] text-teal-200/90',
    lightBadge: 'border-teal-200/90 bg-teal-50/80 text-teal-700',
    darkActive:
      'border-indigo-400/50 bg-indigo-500/[0.1] ring-1 ring-indigo-400/25 shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]',
    lightActive: 'border-teal-400 bg-teal-50/75 ring-1 ring-teal-300',
  },
  emerald: {
    darkAvatar:
      'border-white/[0.1] bg-indigo-500/[0.07] text-slate-200 group-hover:border-indigo-400/30 group-hover:bg-indigo-500/[0.14] group-hover:text-indigo-100',
    lightAvatar:
      'border-slate-200/90 bg-emerald-50/70 text-emerald-700 group-hover:border-emerald-300',
    darkBadge: 'border-emerald-400/20 bg-emerald-400/[0.07] text-emerald-200/90',
    lightBadge: 'border-emerald-200/90 bg-emerald-50/80 text-emerald-700',
    darkActive:
      'border-indigo-400/50 bg-indigo-500/[0.1] ring-1 ring-indigo-400/25 shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]',
    lightActive: 'border-emerald-400 bg-emerald-50/75 ring-1 ring-emerald-300',
  },
};

function readOAuthCallbackError() {
  if (typeof window === 'undefined') return '';
  try {
    const queryParams = new URLSearchParams(window.location.search);
    const hashRaw = window.location.hash ? window.location.hash.replace(/^#/, '') : '';
    const hashParams = new URLSearchParams(hashRaw);
    const desc =
      queryParams.get('error_description') ||
      hashParams.get('error_description') ||
      queryParams.get('error') ||
      hashParams.get('error');
    if (desc && desc.trim()) {
      return desc.replace(/\+/g, ' ').trim();
    }
  } catch {
    // Ignore malformed URLs.
  }
  return '';
}

function clearOAuthErrorFromUrl() {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;
  try {
    const url = new URL(window.location.href);
    url.searchParams.delete('error');
    url.searchParams.delete('error_code');
    url.searchParams.delete('error_description');
    const cleanHash =
      url.hash && /error(_code|_description)?=/.test(url.hash) ? '' : url.hash;
    window.history.replaceState({}, document.title, `${url.pathname}${url.search}${cleanHash}`);
  } catch {
    // Ignore history API errors.
  }
}

function isPasswordRecoveryUrl() {
  if (typeof window === 'undefined') return false;
  try {
    const hashRaw = window.location.hash ? window.location.hash.replace(/^#/, '') : '';
    const hashParams = new URLSearchParams(hashRaw);
    const queryParams = new URLSearchParams(window.location.search);
    return (
      hashParams.get('type') === 'recovery' ||
      queryParams.get('type') === 'recovery'
    );
  } catch {
    return false;
  }
}

function clearRecoveryFromUrl() {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;
  try {
    const url = new URL(window.location.href);
    url.searchParams.delete('type');
    url.searchParams.delete('code');
    url.searchParams.delete('token_hash');
    const hashRaw = url.hash ? url.hash.replace(/^#/, '') : '';
    const hasRecoveryOrToken =
      /(?:^|&)(type=recovery|access_token=|refresh_token=|expires_at=|expires_in=|token_type=)/.test(
        hashRaw,
      );
    const cleanHash = hasRecoveryOrToken ? '' : url.hash;
    window.history.replaceState(
      window.history.state || {},
      document.title,
      `${url.pathname}${url.search}${cleanHash}`,
    );
  } catch {
    // Ignore history API errors.
  }
}

function friendlyAuthError(err) {
  const message = err instanceof Error ? err.message : String(err || '');
  if (!message) return 'Authentication failed. Please try again.';
  if (/invalid login credentials/i.test(message)) {
    return 'Incorrect email or password. Please check your details and try again.';
  }
  if (/email not confirmed/i.test(message)) {
    return 'Please confirm your email address before signing in. Check your inbox for the verification link.';
  }
  if (/user already registered/i.test(message)) {
    return 'An account with this email already exists. Switch to Sign In to continue.';
  }
  if (/auth session missing/i.test(message) || /session_not_found/i.test(message)) {
    return 'Your password reset link is invalid or has expired. Please request a new reset link.';
  }
  if (/new password should be different/i.test(message)) {
    return 'Your new password must be different from your previous password.';
  }
  return message;
}

async function verifyWorkspaceApiKey(rawApiKey, { signal } = {}) {
  const apiKey = String(rawApiKey || '').trim();
  if (!apiKey) {
    const err = new Error('Please enter an API key.');
    err.retryable = false;
    throw err;
  }

  const controller = new AbortController();
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, AUTH_TIMEOUT_MS);

  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  let response;
  try {
    response = await fetch(`${getApiBaseUrl()}/workspaces`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'X-API-Key': apiKey,
      },
      signal: controller.signal,
    });
  } catch {
    if (signal?.aborted && !timedOut) {
      const abortErr = new Error('Sign-in cancelled.');
      abortErr.name = 'AbortError';
      abortErr.retryable = false;
      throw abortErr;
    }
    const err = new Error(GATEWAY_UNREACHABLE_MESSAGE);
    err.retryable = true;
    throw err;
  } finally {
    clearTimeout(timeoutId);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  }

  if (response.status === 401) {
    const err = new Error(INVALID_API_KEY_MESSAGE);
    err.status = 401;
    err.retryable = false;
    throw err;
  }

  if (response.status === 403) {
    let message = 'Access denied for this API key.';
    try {
      const payload = await response.json();
      const extracted = payload?.error?.message || payload?.message;
      if (typeof extracted === 'string' && extracted.trim()) {
        message = extracted.trim();
      }
    } catch {
      // Keep fallback message.
    }
    const err = new Error(message);
    err.status = 403;
    err.retryable = false;
    throw err;
  }

  if (!response.ok) {
    let message = `Authentication failed (HTTP ${response.status}).`;
    try {
      const payload = await response.json();
      const extracted = payload?.error?.message || payload?.message;
      if (typeof extracted === 'string' && extracted.trim()) {
        message = extracted.trim();
      }
    } catch {
      // Keep safe HTTP fallback message.
    }
    const err = new Error(message);
    err.status = response.status;
    err.retryable = response.status === 502 || response.status === 503 || response.status === 504;
    throw err;
  }

  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  const workspaces = Array.isArray(data?.workspaces) ? data.workspaces : [];
  return {
    apiKey,
    workspace: workspaces[0] || null,
    workspaces,
  };
}

function SpinnerIcon({ className = '' }) {
  return (
    <svg
      className={`animate-spin ${className}`}
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      <circle
        cx="12"
        cy="12"
        r="9"
        stroke="currentColor"
        strokeOpacity="0.25"
        strokeWidth="2.5"
      />
      <path
        d="M21 12a9 9 0 0 0-9-9"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function GoogleIcon({ className = '' }) {
  return (
    <svg className={className} width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="#4285F4"
        d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09Z"
      />
      <path
        fill="#34A853"
        d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23Z"
      />
      <path
        fill="#FBBC05"
        d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l3.66-2.84Z"
      />
      <path
        fill="#EA4335"
        d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53Z"
      />
    </svg>
  );
}

function ChevronIcon({ open = false, className = '' }) {
  return (
    <svg
      className={`transition-transform duration-200 ${open ? 'rotate-180' : ''} ${className}`}
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

function ArrowRightIcon({ className = '' }) {
  return (
    <svg
      className={className}
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M5 12h14m-6-6 6 6-6 6" />
    </svg>
  );
}

function AlertIcon({ className = '' }) {
  return (
    <svg
      className={className}
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M12 8v4m0 4h.01" />
    </svg>
  );
}

function CheckCircleIcon({ className = '' }) {
  return (
    <svg
      className={className}
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  );
}

function KeyIcon({ className = '' }) {
  return (
    <svg
      className={className}
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="7.5" cy="15.5" r="4.5" />
      <path d="m10.7 12.3 9.3-9.3m-3.5 3.5 2.5 2.5m-5 0 2 2" />
    </svg>
  );
}

function LiveTracePreview({ isLight }) {
  const cardSurface = isLight
    ? 'border-slate-200/90 bg-white/90 shadow-[0_18px_48px_rgba(31,48,75,0.08),inset_0_1px_0_rgba(255,255,255,0.9)]'
    : 'border-white/[0.08] bg-[#0c1324]/85 shadow-[0_20px_54px_rgba(2,6,18,0.46),inset_0_1px_0_rgba(255,255,255,0.06)]';

  const nodeSurface = isLight
    ? 'border-slate-200/90 bg-slate-50/90 shadow-[inset_0_1px_0_rgba(255,255,255,0.85)]'
    : 'border-white/[0.08] bg-[#111a30]/85 shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]';

  const dividerColor = isLight ? 'border-slate-200/80' : 'border-white/[0.07]';

  return (
    <div
      className={`overflow-hidden rounded-2xl border backdrop-blur-xl ${cardSurface}`}
      role="region"
      aria-label="Live evidence trace preview connecting incident log INC-041 and pull request PR #412 to AuthService root cause"
    >
      <div
        className={`flex items-center justify-between gap-3 border-b px-4 py-2.5 ${dividerColor} ${
          isLight ? 'bg-slate-50/80' : 'bg-white/[0.02]'
        }`}
      >
        <div className="flex min-w-0 items-center gap-2 font-mono text-[10.5px] tracking-tight">
          <span className="relative flex h-2 w-2 shrink-0 items-center justify-center">
            <span className="auth-trace-dot h-2 w-2 rounded-full bg-[#54d9aa] shadow-[0_0_8px_rgba(84,217,170,0.8)]" />
          </span>
          <span className={`truncate font-medium ${isLight ? 'text-slate-700' : 'text-slate-200'}`}>
            TRACE #842 · TIER_2_AGENTIC_GRAPH · 1.4s
          </span>
        </div>
        <span
          className={`shrink-0 font-mono text-[10px] tracking-[0.06em] ${
            isLight ? 'text-slate-500' : 'text-slate-400'
          }`}
        >
          3 HOPS
        </span>
      </div>

      <div className="px-4 py-4">
        <div className="w-full max-w-[396px] mr-auto">
          <div
            className={`flex items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 transition-colors duration-200 hover:border-indigo-400/30 ${nodeSurface}`}
          >
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="h-2 w-2 shrink-0 rounded-full bg-[#9c88ff] shadow-[0_0_8px_rgba(156,136,255,0.65)]" />
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span
                    className={`shrink-0 whitespace-nowrap font-mono text-[11.5px] font-semibold ${
                      isLight ? 'text-slate-900' : 'text-slate-100'
                    }`}
                  >
                    INC-041
                  </span>
                  <span
                    className={`text-[11.5px] truncate ${
                      isLight ? 'text-slate-600' : 'text-slate-300'
                    }`}
                  >
                    Incident Log · source chunk
                  </span>
                </div>
              </div>
            </div>
            <span
              className={`shrink-0 rounded-md border px-1.5 py-0.5 font-mono text-[10px] ${
                isLight
                  ? 'border-indigo-200 bg-indigo-50 text-indigo-700'
                  : 'border-indigo-400/25 bg-indigo-500/10 text-indigo-200'
              }`}
            >
              [chunk:c_981]
            </span>
          </div>
        </div>

        <svg
          viewBox="0 0 420 26"
          className="block h-6 w-full overflow-visible"
          fill="none"
          aria-hidden="true"
        >
          <defs>
            <linearGradient id="trace-line-1" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="#9c88ff" stopOpacity="0.85" />
              <stop offset="100%" stopColor="#5cc9d6" stopOpacity="0.85" />
            </linearGradient>
          </defs>
          <path
            d="M 88 0 C 88 15, 210 11, 210 26"
            stroke={isLight ? 'rgba(99, 102, 241, 0.25)' : 'rgba(158, 174, 213, 0.22)'}
            strokeWidth="1.25"
          />
          <path
            d="M 88 0 C 88 15, 210 11, 210 26"
            stroke="url(#trace-line-1)"
            strokeWidth="1.5"
            strokeLinecap="round"
            className="auth-trace-pulse"
          />
          <circle cx="88" cy="1" r="2" fill="#9c88ff" fillOpacity="0.7" />
          <circle cx="210" cy="25" r="2" fill="#5cc9d6" fillOpacity="0.7" />
        </svg>

        <div className="mx-auto w-full max-w-[396px]">
          <div
            className={`flex items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 transition-colors duration-200 hover:border-indigo-400/30 ${nodeSurface}`}
          >
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="h-2 w-2 shrink-0 rounded-full bg-[#62d5d0] shadow-[0_0_8px_rgba(98,213,208,0.6)]" />
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span
                    className={`shrink-0 whitespace-nowrap font-mono text-[11.5px] font-semibold ${
                      isLight ? 'text-slate-900' : 'text-slate-100'
                    }`}
                  >
                    PR #412
                  </span>
                  <span
                    className={`text-[11.5px] truncate ${
                      isLight ? 'text-slate-600' : 'text-slate-300'
                    }`}
                  >
                    Redis pool cap · verified
                  </span>
                </div>
              </div>
            </div>
            <span
              className={`shrink-0 rounded-md border px-1.5 py-0.5 font-mono text-[10px] ${
                isLight
                  ? 'border-teal-200 bg-teal-50 text-teal-700'
                  : 'border-teal-400/25 bg-teal-500/10 text-teal-200'
              }`}
            >
              [edge:e_204]
            </span>
          </div>
        </div>

        <svg
          viewBox="0 0 420 26"
          className="block h-6 w-full overflow-visible"
          fill="none"
          aria-hidden="true"
        >
          <defs>
            <linearGradient id="trace-line-2" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="#5cc9d6" stopOpacity="0.85" />
              <stop offset="100%" stopColor="#54d9aa" stopOpacity="0.9" />
            </linearGradient>
          </defs>
          <path
            d="M 210 0 C 210 15, 332 11, 332 26"
            stroke={isLight ? 'rgba(20, 184, 166, 0.25)' : 'rgba(158, 174, 213, 0.22)'}
            strokeWidth="1.25"
          />
          <path
            d="M 210 0 C 210 15, 332 11, 332 26"
            stroke="url(#trace-line-2)"
            strokeWidth="1.5"
            strokeLinecap="round"
            className="auth-trace-pulse"
          />
          <circle cx="210" cy="1" r="2" fill="#5cc9d6" fillOpacity="0.7" />
          <circle cx="332" cy="25" r="2" fill="#54d9aa" fillOpacity="0.8" />
        </svg>

        <div className="ml-auto w-full max-w-[396px]">
          <div
            className={`flex items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 transition-colors duration-200 hover:border-emerald-400/35 ${
              isLight
                ? 'border-emerald-200/90 bg-emerald-50/55 shadow-[inset_0_1px_0_rgba(255,255,255,0.85)]'
                : 'border-emerald-400/20 bg-emerald-500/[0.06] shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]'
            }`}
          >
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="h-2 w-2 shrink-0 rounded-full bg-[#54d9aa] shadow-[0_0_8px_rgba(84,217,170,0.7)]" />
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span
                    className={`shrink-0 whitespace-nowrap font-mono text-[11.5px] font-semibold ${
                      isLight ? 'text-slate-900' : 'text-slate-100'
                    }`}
                  >
                    AuthService
                  </span>
                  <span
                    className={`text-[11.5px] truncate ${
                      isLight ? 'text-emerald-800' : 'text-emerald-100/90'
                    }`}
                  >
                    Cited Root Cause
                  </span>
                </div>
              </div>
            </div>
            <span
              className={`shrink-0 rounded-md border px-1.5 py-0.5 font-mono text-[10px] ${
                isLight
                  ? 'border-emerald-200 bg-emerald-100/70 text-emerald-800'
                  : 'border-emerald-400/25 bg-emerald-500/15 text-emerald-200'
              }`}
            >
              [root:0.98]
            </span>
          </div>
        </div>
      </div>

      <div
        className={`flex items-center justify-between gap-2 border-t px-4 py-2 font-mono text-[10px] tracking-[0.07em] ${
          isLight
            ? 'border-emerald-200/80 bg-emerald-50/70 text-emerald-800'
            : 'border-emerald-400/15 bg-emerald-500/[0.045] text-[#73d5b0]'
        }`}
      >
        <span className="inline-flex items-center gap-2 font-medium">
          <span className="h-1.5 w-1.5 rounded-full bg-[#54d9aa]" />
          VERIFIED · CITATION AUDITED
        </span>
        <span className={isLight ? 'text-emerald-700/80' : 'text-emerald-200/60'}>
          100% GROUNDED
        </span>
      </div>
    </div>
  );
}

function AuthenticationScreen({
  Icon,
  onAuthenticated,
  onExitRecovery,
  initialMode = 'signin',
  theme = 'Dark',
}) {
  const [prevInitialMode, setPrevInitialMode] = useState(initialMode);
  const [authMode, setAuthMode] = useState(() =>
    initialMode === 'recovery' || isPasswordRecoveryUrl() ? 'recovery' : initialMode,
  ); // 'signin' | 'signup' | 'forgot' | 'recovery'
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [resetEmailSent, setResetEmailSent] = useState(false);
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [passwordResetComplete, setPasswordResetComplete] = useState(false);

  if (initialMode !== prevInitialMode) {
    setPrevInitialMode(initialMode);
    if (initialMode === 'recovery') {
      setAuthMode('recovery');
      setPasswordResetComplete(false);
    }
  }

  const [loadingTarget, setLoadingTarget] = useState(null);
  const [error, setError] = useState(() => readOAuthCallbackError());
  const [infoMessage, setInfoMessage] = useState('');
  const [wakingNotice, setWakingNotice] = useState('');
  const [gatewayStatus, setGatewayStatus] = useState('waking');
  const [wakeElapsedSeconds, setWakeElapsedSeconds] = useState(0);

  const [showFallbackPanel, setShowFallbackPanel] = useState(false);
  const [customApiKey, setCustomApiKey] = useState('');
  const [showApiKeyValue, setShowApiKeyValue] = useState(false);

  const manualInputRef = useRef(null);
  const authAbortRef = useRef(null);
  const bootstrappingTokenRef = useRef('');
  const recoveryModeRef = useRef(initialMode === 'recovery' || isPasswordRecoveryUrl());
  const recoverySessionRef = useRef(null);
  const mountedRef = useRef(true);

  const isLight = theme === 'Light';
  const supabaseReady = isSupabaseConfigured();
  const isAuthenticating = loadingTarget !== null;
  const isColdStartRetrying = Boolean(wakingNotice);
  const showWakeBanner = gatewayStatus === 'waking' || isColdStartRetrying;
  const isForgotMode = authMode === 'forgot';
  const isRecoveryMode = authMode === 'recovery';

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (initialMode === 'recovery') {
      recoveryModeRef.current = true;
    }
  }, [initialMode]);

  useEffect(() => {
    if (!showWakeBanner) return undefined;

    const startedAt = Date.now();
    const intervalId = setInterval(() => {
      setWakeElapsedSeconds(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    }, 1000);

    return () => clearInterval(intervalId);
  }, [showWakeBanner]);

  const bootstrapSupabaseUser = async (session, targetId = 'oauth') => {
    const accessToken = session?.access_token;
    if (!accessToken) return;
    if (bootstrappingTokenRef.current === accessToken) return;
    bootstrappingTokenRef.current = accessToken;

    authAbortRef.current?.abort();
    const controller = new AbortController();
    authAbortRef.current = controller;

    setError('');
    setInfoMessage('');
    setWakingNotice('');
    setLoadingTarget(targetId);

    try {
      const payload = await retryOnColdStart(
        ({ signal }) => bootstrapAuthSession(accessToken, { signal }),
        {
          signal: controller.signal,
          retryIntervalMs: COLD_START_RETRY_INTERVAL_MS,
          maxWaitMs: COLD_START_MAX_WAIT_MS,
          onRetry: () => {
            if (!controller.signal.aborted && mountedRef.current) {
              setGatewayStatus('waking');
              setWakingNotice('Waking up Veridex Gateway — provisioning your workspace...');
            }
          },
        },
      );

      if (!mountedRef.current || controller.signal.aborted) return;

      const workspaces = Array.isArray(payload?.workspaces) ? payload.workspaces : [];
      const activeWorkspaceId = payload?.active_workspace_id || workspaces[0]?.id || '';
      const activeWorkspace =
        workspaces.find((ws) => ws.id === activeWorkspaceId) || workspaces[0] || null;

      persistSupabaseSession({
        accessToken,
        user: payload?.user || null,
        workspaces,
        activeWorkspaceId,
      });

      setWakingNotice('');
      setWakeElapsedSeconds(0);
      setGatewayStatus('ready');

      onAuthenticated({
        mode: 'supabase',
        accessToken,
        user: payload?.user || null,
        workspace: activeWorkspace,
        workspaces,
        activeWorkspaceId,
      });
    } catch (err) {
      bootstrappingTokenRef.current = '';
      if (!mountedRef.current) return;
      setWakingNotice('');
      setWakeElapsedSeconds(0);
      if (err?.name === 'AbortError') return;

      if (err?.retryable) {
        setGatewayStatus('offline');
        setError(GATEWAY_UNREACHABLE_MESSAGE);
      } else {
        setError(friendlyAuthError(err));
      }
    } finally {
      if (authAbortRef.current === controller) {
        authAbortRef.current = null;
        if (mountedRef.current) {
          setLoadingTarget(null);
        }
      }
    }
  };

  useEffect(() => {
    const controller = new AbortController();

    prewarmGateway({
      signal: controller.signal,
      retryIntervalMs: COLD_START_RETRY_INTERVAL_MS,
      maxWaitMs: COLD_START_MAX_WAIT_MS,
      onWaking: () => {
        if (!controller.signal.aborted) {
          setGatewayStatus('waking');
        }
      },
    }).then((result) => {
      if (controller.signal.aborted) return;
      setGatewayStatus(result.ok ? 'ready' : 'offline');
      setWakeElapsedSeconds(0);
    });

    if (readOAuthCallbackError()) {
      clearOAuthErrorFromUrl();
    }

    let subscription = null;
    if (supabase) {
      supabase.auth.getSession().then(({ data, error: sessionErr }) => {
        if (!mountedRef.current) return;
        if (sessionErr) {
          setError(friendlyAuthError(sessionErr));
          return;
        }
        if (data?.session?.access_token) {
          if (recoveryModeRef.current) {
            recoverySessionRef.current = data.session;
          } else {
            bootstrapSupabaseUser(data.session, 'session');
          }
        }
      });

      const listener = supabase.auth.onAuthStateChange((event, session) => {
        if (!mountedRef.current) return;
        if (event === 'PASSWORD_RECOVERY') {
          recoveryModeRef.current = true;
          recoverySessionRef.current = session || null;
          authAbortRef.current?.abort();
          authAbortRef.current = null;
          bootstrappingTokenRef.current = '';
          setLoadingTarget(null);
          setWakingNotice('');
          setError('');
          setInfoMessage('');
          setPasswordResetComplete(false);
          setAuthMode('recovery');
          return;
        }
        if (recoveryModeRef.current) {
          if (
            (event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED' || event === 'USER_UPDATED') &&
            session?.access_token
          ) {
            recoverySessionRef.current = session;
          }
          return;
        }
        if ((event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED') && session?.access_token) {
          bootstrapSupabaseUser(session, 'oauth');
        }
      });
      subscription = listener?.data?.subscription ?? null;
    }

    return () => {
      controller.abort();
      authAbortRef.current?.abort();
      subscription?.unsubscribe?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const authenticateWithApiKey = async (apiKey, targetId, { profile = null, mode = 'api_key' } = {}) => {
    authAbortRef.current?.abort();
    const controller = new AbortController();
    authAbortRef.current = controller;

    setError('');
    setInfoMessage('');
    setWakingNotice('');
    setLoadingTarget(targetId);

    try {
      const result = await retryOnColdStart(
        ({ signal }) => verifyWorkspaceApiKey(apiKey, { signal }),
        {
          signal: controller.signal,
          retryIntervalMs: COLD_START_RETRY_INTERVAL_MS,
          maxWaitMs: COLD_START_MAX_WAIT_MS,
          onRetry: () => {
            if (!controller.signal.aborted && mountedRef.current) {
              setGatewayStatus('waking');
              setWakingNotice('Waking up Veridex Gateway — signing you in automatically...');
            }
          },
        },
      );

      if (!mountedRef.current || controller.signal.aborted) return;

      const syntheticUser = profile
        ? {
            id: profile.id,
            full_name: mode === 'demo' ? 'Demo Reviewer' : profile.title,
            email: `${profile.workspace} · ${profile.badge}`,
            avatar_url: null,
            auth_provider: mode,
            role: profile.id.endsWith('-user') ? 'user' : 'reviewer',
          }
        : {
            id: 'custom-api-key',
            full_name: 'API Key Session',
            email: result.workspace?.name || 'Custom key',
            avatar_url: null,
            auth_provider: 'api_key',
            role: 'reviewer',
          };

      setWakingNotice('');
      setWakeElapsedSeconds(0);
      setGatewayStatus('ready');
      persistApiKeySession({
        apiKey: result.apiKey,
        workspace: result.workspace,
        workspaces: result.workspaces,
        mode,
        user: syntheticUser,
      });

      onAuthenticated({
        mode,
        apiKey: result.apiKey,
        workspace: result.workspace,
        workspaces: result.workspaces,
        activeWorkspaceId: result.workspace?.id || '',
        user: syntheticUser,
        profile,
      });
    } catch (err) {
      if (!mountedRef.current) return;
      setWakingNotice('');
      setWakeElapsedSeconds(0);
      if (err?.name === 'AbortError') return;

      if (err?.retryable) {
        setGatewayStatus('offline');
        setError(GATEWAY_UNREACHABLE_MESSAGE);
      } else {
        setError(err instanceof Error ? err.message : GATEWAY_UNREACHABLE_MESSAGE);
      }
    } finally {
      if (authAbortRef.current === controller) {
        authAbortRef.current = null;
        if (mountedRef.current) {
          setLoadingTarget(null);
        }
      }
    }
  };

  const handleModeSwitch = (nextMode) => {
    if (isAuthenticating || nextMode === authMode) return;
    if (authMode === 'recovery' && nextMode !== 'recovery') {
      recoveryModeRef.current = false;
      recoverySessionRef.current = null;
      setNewPassword('');
      setConfirmPassword('');
      setShowNewPassword(false);
      setShowConfirmPassword(false);
      setPasswordResetComplete(false);
      clearRecoveryFromUrl();
      onExitRecovery?.();
    }
    if (nextMode === 'forgot') {
      setResetEmailSent(false);
    }
    setAuthMode(nextMode);
    setError('');
    setInfoMessage('');
  };

  const handleForgotPasswordSubmit = async (event) => {
    event.preventDefault();
    if (isAuthenticating) return;

    setError('');
    setInfoMessage('');

    const trimmedEmail = email.trim().toLowerCase();
    if (!EMAIL_REGEX.test(trimmedEmail)) {
      setError('Please enter a valid email address.');
      return;
    }

    if (!supabase || !supabaseReady) {
      setError(SUPABASE_NOT_CONFIGURED_MESSAGE);
      return;
    }

    setLoadingTarget('reset');
    try {
      const { error: resetErr } = await supabase.auth.resetPasswordForEmail(trimmedEmail, {
        redirectTo: window.location.origin,
      });
      if (resetErr) {
        setError(friendlyAuthError(resetErr));
        return;
      }
      setResetEmailSent(true);
      setInfoMessage(
        `Check your email for a password reset link sent to ${trimmedEmail}. Open the link to set a new password.`,
      );
    } catch (err) {
      setError(friendlyAuthError(err));
    } finally {
      if (mountedRef.current) {
        setLoadingTarget(null);
      }
    }
  };

  const handlePasswordUpdateSubmit = async (event) => {
    event.preventDefault();
    if (isAuthenticating) return;

    setError('');
    setInfoMessage('');

    if (!newPassword) {
      setError('Please enter a new password.');
      return;
    }
    if (newPassword.length < 8) {
      setError('Password must be at least 8 characters long.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('Passwords do not match. Please try again.');
      return;
    }

    if (!supabase || !supabaseReady) {
      setError(SUPABASE_NOT_CONFIGURED_MESSAGE);
      return;
    }

    setLoadingTarget('recovery-update');
    try {
      const { data, error: updateErr } = await supabase.auth.updateUser({
        password: newPassword,
      });
      if (updateErr) {
        setError(friendlyAuthError(updateErr));
        return;
      }
      if (data?.session?.access_token) {
        recoverySessionRef.current = data.session;
      }
      clearRecoveryFromUrl();
      setNewPassword('');
      setConfirmPassword('');
      setShowNewPassword(false);
      setShowConfirmPassword(false);
      setPasswordResetComplete(true);
      setInfoMessage(
        'Your password has been updated. Continue into your workspace when ready.',
      );
    } catch (err) {
      setError(friendlyAuthError(err));
    } finally {
      if (mountedRef.current) {
        setLoadingTarget(null);
      }
    }
  };

  const handleContinueAfterReset = async () => {
    if (isAuthenticating) return;
    setError('');
    setInfoMessage('');

    let activeSession = recoverySessionRef.current;
    if (!activeSession?.access_token && supabase) {
      setLoadingTarget('recovery-continue');
      try {
        const { data, error: sessionErr } = await supabase.auth.getSession();
        if (sessionErr) {
          setError(friendlyAuthError(sessionErr));
          setLoadingTarget(null);
          return;
        }
        activeSession = data?.session || null;
      } catch (err) {
        setError(friendlyAuthError(err));
        setLoadingTarget(null);
        return;
      }
    }

    if (activeSession?.access_token) {
      recoveryModeRef.current = false;
      recoverySessionRef.current = null;
      clearRecoveryFromUrl();
      await bootstrapSupabaseUser(activeSession, 'recovery-continue');
      return;
    }

    recoveryModeRef.current = false;
    setPasswordResetComplete(false);
    clearRecoveryFromUrl();
    onExitRecovery?.();
    setAuthMode('signin');
    setInfoMessage('Password updated. Please sign in with your new password.');
    setLoadingTarget(null);
  };

  const handleEmailAuthSubmit = async (event) => {
    event.preventDefault();
    if (isAuthenticating) return;

    setError('');
    setInfoMessage('');

    const trimmedName = fullName.trim();
    const trimmedEmail = email.trim().toLowerCase();

    if (authMode === 'signup' && trimmedName.length < 2) {
      setError('Please enter your full name.');
      return;
    }
    if (!EMAIL_REGEX.test(trimmedEmail)) {
      setError('Please enter a valid email address.');
      return;
    }
    if (!password) {
      setError('Please enter your password.');
      return;
    }
    if (authMode === 'signup' && password.length < 8) {
      setError('Password must be at least 8 characters long.');
      return;
    }

    if (!supabase || !supabaseReady) {
      setError(SUPABASE_NOT_CONFIGURED_MESSAGE);
      return;
    }

    setLoadingTarget('email');
    try {
      if (authMode === 'signup') {
        const { data, error: signUpErr } = await supabase.auth.signUp({
          email: trimmedEmail,
          password,
          options: {
            data: { full_name: trimmedName },
          },
        });
        if (signUpErr) {
          setError(friendlyAuthError(signUpErr));
          setLoadingTarget(null);
          return;
        }
        if (data?.session?.access_token) {
          await bootstrapSupabaseUser(data.session, 'email');
          return;
        }
        setLoadingTarget(null);
        setInfoMessage(
          'Account created! Check your email for a confirmation link, then sign in.',
        );
        setAuthMode('signin');
        setPassword('');
      } else {
        const { data, error: signInErr } = await supabase.auth.signInWithPassword({
          email: trimmedEmail,
          password,
        });
        if (signInErr) {
          setError(friendlyAuthError(signInErr));
          setLoadingTarget(null);
          return;
        }
        if (data?.session?.access_token) {
          await bootstrapSupabaseUser(data.session, 'email');
          return;
        }
        setError('Unable to start a session. Please try again.');
        setLoadingTarget(null);
      }
    } catch (err) {
      setError(friendlyAuthError(err));
      setLoadingTarget(null);
    }
  };

  const handleGoogleSignIn = async () => {
    if (isAuthenticating) return;
    setError('');
    setInfoMessage('');

    if (!supabase || !supabaseReady) {
      setError(SUPABASE_NOT_CONFIGURED_MESSAGE);
      return;
    }

    setLoadingTarget('google');
    try {
      const redirectTo = typeof window !== 'undefined' ? window.location.origin : undefined;
      const { error: oauthErr } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: { redirectTo },
      });
      if (oauthErr) {
        setError(friendlyAuthError(oauthErr));
        setLoadingTarget(null);
      }
    } catch (err) {
      setError(friendlyAuthError(err));
      setLoadingTarget(null);
    }
  };

  const handleCancelWakeRetry = () => {
    authAbortRef.current?.abort();
    authAbortRef.current = null;
    bootstrappingTokenRef.current = '';
    setWakingNotice('');
    setWakeElapsedSeconds(0);
    setLoadingTarget(null);
  };

  const handleQuickDemoSignIn = () => {
    if (isAuthenticating) return;
    authenticateWithApiKey(DEMO_REVIEWER_KEY, 'demo-quick', {
      profile: WORKSPACE_PROFILES[0],
      mode: 'demo',
    });
  };

  const handleProfileSignIn = (profile) => {
    if (isAuthenticating) return;
    authenticateWithApiKey(profile.apiKey, profile.id, {
      profile,
      mode: 'demo',
    });
  };

  const handleManualSubmit = (event) => {
    event.preventDefault();
    if (isAuthenticating) return;
    authenticateWithApiKey(customApiKey, 'manual', { mode: 'api_key' });
  };

  const toggleFallbackPanel = () => {
    setShowFallbackPanel((open) => {
      const next = !open;
      if (next) {
        requestAnimationFrame(() => manualInputRef.current?.focus());
      }
      return next;
    });
  };

  return (
    <main className="auth-shell" data-theme={theme}>
      <section className="auth-story">
        <a className="auth-brand" href="#workspace" aria-label="Veridex">
          <span className="auth-brand-mark"><Icon name="grid" size={17} /></span>
          <span>veridex<span>.</span></span>
        </a>

        <div className="auth-story-copy">
          <span className="auth-story-label"><i /> EVIDENCE-GROUNDED ENGINEERING INTELLIGENCE</span>
          <h1>Turn complex incidents into <span>clear answers.</span></h1>
          <p>Connect your engineering knowledge, trace every claim, and move from investigation to resolution with confidence.</p>
        </div>

        <div className="auth-visual">
          <LiveTracePreview isLight={isLight} />
        </div>

        <div>
          <div className="auth-proof-points">
            <span><i /> Source-linked answers</span>
            <span><i /> Full execution traces</span>
            <span><i /> Built for engineering teams</span>
          </div>
          <div className="auth-story-footer"><span>VERIDEX INTELLIGENCE PLATFORM</span><span>© 2026 Veridex</span></div>
        </div>
      </section>

      <section className="auth-content">
        <div className="auth-form-card !p-7 sm:!p-8" style={{ width: 'min(100%, 476px)' }}>
          <div className="auth-mobile-brand">
            <span className="auth-brand-mark"><Icon name="grid" size={17} /></span>
            <strong>veridex<span>.</span></strong>
          </div>

          <div className="auth-form-heading !mb-5">
            <span className="auth-form-eyebrow">
              {isForgotMode
                ? 'Password recovery'
                : isRecoveryMode
                  ? 'Account recovery'
                  : 'Workspace access'}
            </span>
            <h2>
              {isForgotMode
                ? 'Reset Password'
                : isRecoveryMode
                  ? 'Set New Password'
                  : authMode === 'signup'
                    ? 'Create your account'
                    : 'Welcome back'}
            </h2>
            <p>
              {isForgotMode
                ? 'Enter your email address and we will send you a link to reset your password.'
                : isRecoveryMode
                  ? passwordResetComplete
                    ? 'Your password is all set. Head back into your Veridex workspace.'
                    : 'Choose a new password for your Veridex account.'
                  : authMode === 'signup'
                    ? 'Launch an isolated personal workspace with cited evidence tracing.'
                    : 'Sign in to access your Veridex workspace and investigation traces.'}
            </p>
          </div>

          <div
            aria-hidden={!showWakeBanner}
            className={`grid transition-all duration-300 ease-out ${
              showWakeBanner
                ? 'mb-4 grid-rows-[1fr] opacity-100'
                : 'pointer-events-none invisible mb-0 grid-rows-[0fr] opacity-0'
            }`}
          >
            <div className="min-h-0 overflow-hidden">
              <div
                role={showWakeBanner ? 'status' : undefined}
                aria-live={showWakeBanner ? 'polite' : undefined}
                className={`relative overflow-hidden rounded-xl border px-3.5 py-3 backdrop-blur-md transition-colors ${
                  isLight
                    ? 'border-indigo-200/90 bg-gradient-to-br from-indigo-50/90 via-white/90 to-amber-50/75 text-slate-800 shadow-[inset_0_1px_0_rgba(255,255,255,0.85)]'
                    : 'border-indigo-400/25 bg-[linear-gradient(135deg,rgba(99,102,241,0.12),rgba(245,158,11,0.06))] text-slate-100 shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]'
                }`}
              >
                <div className="flex items-start gap-3">
                  <span
                    className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border ${
                      isLight
                        ? 'border-indigo-200/90 bg-indigo-100/70 text-indigo-600'
                        : 'border-indigo-400/25 bg-indigo-500/15 text-amber-300'
                    }`}
                  >
                    <SpinnerIcon className="h-3.5 w-3.5" />
                  </span>

                  <div className="min-w-0 flex-1">
                    <div className="flex items-start justify-between gap-2">
                      <p
                        className={`m-0 text-xs font-semibold leading-snug ${
                          isLight ? 'text-slate-900' : 'text-slate-100'
                        }`}
                      >
                        Waking up Veridex Cloud Server...
                      </p>
                      <span
                        aria-label={`Elapsed wake time ${wakeElapsedSeconds} seconds`}
                        className={`shrink-0 rounded-md border px-1.5 py-0.5 font-mono text-[10.5px] font-medium tabular-nums leading-none ${
                          isLight
                            ? 'border-indigo-200/90 bg-indigo-50 text-indigo-700'
                            : 'border-indigo-400/25 bg-indigo-500/10 text-indigo-200'
                        }`}
                      >
                        {wakeElapsedSeconds}s
                      </span>
                    </div>

                    <p
                      className={`m-0 mt-1 text-[11.5px] leading-relaxed ${
                        isLight ? 'text-slate-600' : 'text-slate-300/85'
                      }`}
                    >
                      Our free-tier backend sleeps when idle (~20–40s to wake). You can sign in now and we&apos;ll open your workspace automatically.
                    </p>

                    {isColdStartRetrying && (
                      <div className="mt-2 flex items-center justify-end">
                        <button
                          type="button"
                          onClick={handleCancelWakeRetry}
                          className={`rounded px-1.5 py-0.5 text-[11px] font-medium transition-colors ${
                            isLight
                              ? 'text-indigo-700 hover:bg-indigo-100/80'
                              : 'text-indigo-200/85 hover:bg-indigo-400/15 hover:text-indigo-100'
                          }`}
                        >
                          Cancel
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                <div
                  aria-hidden="true"
                  className={`absolute inset-x-0 bottom-0 h-[2px] overflow-hidden ${
                    isLight ? 'bg-indigo-100' : 'bg-white/[0.06]'
                  }`}
                >
                  <span className="auth-wake-progress-bar block h-full w-2/5 rounded-full" />
                </div>
              </div>
            </div>
          </div>

          {error && (
            <div
              role="alert"
              className={`mb-4 flex items-start gap-2.5 rounded-xl border px-3.5 py-3 text-xs leading-relaxed ${
                isLight
                  ? 'border-rose-200 bg-rose-50 text-rose-800'
                  : 'border-rose-500/35 bg-rose-500/10 text-rose-200'
              }`}
            >
              <AlertIcon className={`mt-0.5 shrink-0 ${isLight ? 'text-rose-600' : 'text-rose-300'}`} />
              <div className="min-w-0 flex-1">
                <p className="m-0 font-medium">{error}</p>
              </div>
              <button
                type="button"
                onClick={() => setError('')}
                aria-label="Dismiss error"
                className={`shrink-0 rounded p-0.5 text-sm leading-none transition-opacity hover:opacity-100 ${
                  isLight ? 'text-rose-700 opacity-65' : 'text-rose-200 opacity-65'
                }`}
              >
                ×
              </button>
            </div>
          )}

          {infoMessage && (
            <div
              role="status"
              className={`mb-4 flex items-start gap-2.5 rounded-xl border px-3.5 py-3 text-xs leading-relaxed ${
                isLight
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                  : 'border-emerald-400/30 bg-emerald-500/10 text-emerald-200'
              }`}
            >
              <CheckCircleIcon
                className={`mt-0.5 shrink-0 ${isLight ? 'text-emerald-600' : 'text-emerald-300'}`}
              />
              <div className="min-w-0 flex-1">
                <p className="m-0 font-medium">{infoMessage}</p>
              </div>
              <button
                type="button"
                onClick={() => setInfoMessage('')}
                aria-label="Dismiss message"
                className={`shrink-0 rounded p-0.5 text-sm leading-none transition-opacity hover:opacity-100 ${
                  isLight ? 'text-emerald-700 opacity-65' : 'text-emerald-200 opacity-65'
                }`}
              >
                ×
              </button>
            </div>
          )}

          {isForgotMode ? (
            <>
              <form className="auth-form" onSubmit={handleForgotPasswordSubmit} noValidate>
                <label className="auth-field" htmlFor="auth-reset-email">
                  <span>Email address</span>
                  <input
                    id="auth-reset-email"
                    type="email"
                    autoComplete="email"
                    disabled={isAuthenticating}
                    value={email}
                    onChange={(event) => setEmail(event.target.value)}
                    placeholder="you@company.com"
                  />
                </label>

                <button
                  className="auth-submit-button !mt-1 inline-flex items-center justify-center gap-2 disabled:cursor-not-allowed disabled:opacity-60"
                  type="submit"
                  disabled={isAuthenticating}
                >
                  {loadingTarget === 'reset' ? (
                    <>
                      <SpinnerIcon className="h-4 w-4 shrink-0" />
                      <span className="auth-submit-loading-text">Sending reset link…</span>
                    </>
                  ) : (
                    <>
                      {resetEmailSent ? 'Resend Reset Link' : 'Send Reset Link'}{' '}
                      <span className="auth-submit-arrow">→</span>
                    </>
                  )}
                </button>
              </form>

              <div className="mt-4 text-center">
                <button
                  type="button"
                  disabled={isAuthenticating}
                  onClick={() => handleModeSwitch('signin')}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-[12px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-55 ${
                    isLight
                      ? 'text-indigo-700 hover:bg-indigo-50'
                      : 'text-indigo-300 hover:bg-indigo-500/10 hover:text-indigo-200'
                  }`}
                >
                  <span aria-hidden="true">←</span>
                  <span>Back to Sign In</span>
                </button>
              </div>
            </>
          ) : isRecoveryMode ? (
            <>
              {passwordResetComplete ? (
                <button
                  type="button"
                  disabled={isAuthenticating}
                  onClick={handleContinueAfterReset}
                  className="auth-submit-button !mt-1 inline-flex w-full items-center justify-center gap-2 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {loadingTarget === 'recovery-continue' ? (
                    <>
                      <SpinnerIcon className="h-4 w-4 shrink-0" />
                      <span className="auth-submit-loading-text">Opening workspace…</span>
                    </>
                  ) : (
                    <>
                      Continue to Workspace <span className="auth-submit-arrow">→</span>
                    </>
                  )}
                </button>
              ) : (
                <form className="auth-form" onSubmit={handlePasswordUpdateSubmit} noValidate>
                  <div className="auth-field">
                    <div className="flex items-center justify-between gap-2">
                      <label htmlFor="auth-new-password">New Password</label>
                      <small className="font-normal text-[10px] opacity-70">Min. 8 characters</small>
                    </div>
                    <span className="auth-password-wrap">
                      <input
                        id="auth-new-password"
                        type={showNewPassword ? 'text' : 'password'}
                        autoComplete="new-password"
                        disabled={isAuthenticating}
                        value={newPassword}
                        onChange={(event) => setNewPassword(event.target.value)}
                        placeholder="Create a new password"
                      />
                      <button
                        type="button"
                        disabled={isAuthenticating}
                        onClick={() => setShowNewPassword((visible) => !visible)}
                        aria-label={showNewPassword ? 'Hide new password' : 'Show new password'}
                      >
                        {showNewPassword ? 'Hide' : 'Show'}
                      </button>
                    </span>
                  </div>

                  <div className="auth-field">
                    <label htmlFor="auth-confirm-password">Confirm Password</label>
                    <span className="auth-password-wrap">
                      <input
                        id="auth-confirm-password"
                        type={showConfirmPassword ? 'text' : 'password'}
                        autoComplete="new-password"
                        disabled={isAuthenticating}
                        value={confirmPassword}
                        onChange={(event) => setConfirmPassword(event.target.value)}
                        placeholder="Re-enter your new password"
                      />
                      <button
                        type="button"
                        disabled={isAuthenticating}
                        onClick={() => setShowConfirmPassword((visible) => !visible)}
                        aria-label={
                          showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'
                        }
                      >
                        {showConfirmPassword ? 'Hide' : 'Show'}
                      </button>
                    </span>
                  </div>

                  <button
                    className="auth-submit-button !mt-1 inline-flex items-center justify-center gap-2 disabled:cursor-not-allowed disabled:opacity-60"
                    type="submit"
                    disabled={isAuthenticating}
                  >
                    {loadingTarget === 'recovery-update' ? (
                      <>
                        <SpinnerIcon className="h-4 w-4 shrink-0" />
                        <span className="auth-submit-loading-text">Updating password…</span>
                      </>
                    ) : (
                      <>
                        Update Password <span className="auth-submit-arrow">→</span>
                      </>
                    )}
                  </button>
                </form>
              )}

              <div className="mt-4 text-center">
                <button
                  type="button"
                  disabled={isAuthenticating}
                  onClick={() => handleModeSwitch('signin')}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-[12px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-55 ${
                    isLight
                      ? 'text-indigo-700 hover:bg-indigo-50'
                      : 'text-indigo-300 hover:bg-indigo-500/10 hover:text-indigo-200'
                  }`}
                >
                  <span aria-hidden="true">←</span>
                  <span>Back to Sign In</span>
                </button>
              </div>
            </>
          ) : (
            <>
          <div
            className="auth-mode-switch !mb-4"
            role="tablist"
            aria-label="Authentication mode"
          >
            <button
              type="button"
              role="tab"
              aria-selected={authMode === 'signin'}
              disabled={isAuthenticating}
              className={authMode === 'signin' ? 'active' : ''}
              onClick={() => handleModeSwitch('signin')}
            >
              Sign In
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={authMode === 'signup'}
              disabled={isAuthenticating}
              className={authMode === 'signup' ? 'active' : ''}
              onClick={() => handleModeSwitch('signup')}
            >
              Create Account
            </button>
          </div>

          <button
            type="button"
            disabled={isAuthenticating}
            onClick={handleGoogleSignIn}
            className={`auth-google-button ${isLight ? 'is-light' : ''}`}
          >
            {loadingTarget === 'google' || loadingTarget === 'oauth' ? (
              <>
                <SpinnerIcon className="h-4 w-4 shrink-0" />
                <span>
                  {loadingTarget === 'oauth'
                    ? wakingNotice || 'Setting up your workspace…'
                    : 'Redirecting to Google…'}
                </span>
              </>
            ) : (
              <>
                <GoogleIcon className="shrink-0" />
                <span>Continue with Google</span>
              </>
            )}
          </button>

          <div className={`auth-divider ${isLight ? 'is-light' : ''}`} aria-hidden="true">
            <span>or continue with email</span>
          </div>

          <form className="auth-form" onSubmit={handleEmailAuthSubmit} noValidate>
            {authMode === 'signup' && (
              <label className="auth-field" htmlFor="auth-full-name">
                <span>Full name</span>
                <input
                  id="auth-full-name"
                  type="text"
                  autoComplete="name"
                  disabled={isAuthenticating}
                  value={fullName}
                  onChange={(event) => setFullName(event.target.value)}
                  placeholder="Alex Rivera"
                />
              </label>
            )}

            <label className="auth-field" htmlFor="auth-email">
              <span>Email address</span>
              <input
                id="auth-email"
                type="email"
                autoComplete="email"
                disabled={isAuthenticating}
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                placeholder="you@company.com"
              />
            </label>

            <div className="auth-field">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="auth-password">Password</label>
                {authMode === 'signup' ? (
                  <small className="font-normal text-[10px] opacity-70">Min. 8 characters</small>
                ) : (
                  <button
                    type="button"
                    disabled={isAuthenticating}
                    onClick={() => handleModeSwitch('forgot')}
                    className={`text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-55 ${
                      isLight
                        ? 'text-indigo-600 hover:text-indigo-700 hover:underline'
                        : 'text-indigo-300 hover:text-indigo-200 hover:underline'
                    }`}
                  >
                    Forgot password?
                  </button>
                )}
              </div>
              <span className="auth-password-wrap">
                <input
                  id="auth-password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete={authMode === 'signup' ? 'new-password' : 'current-password'}
                  disabled={isAuthenticating}
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  placeholder={authMode === 'signup' ? 'Create a strong password' : 'Enter your password'}
                />
                <button
                  type="button"
                  disabled={isAuthenticating}
                  onClick={() => setShowPassword((visible) => !visible)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                >
                  {showPassword ? 'Hide' : 'Show'}
                </button>
              </span>
            </div>

            <button
              className="auth-submit-button !mt-1 inline-flex items-center justify-center gap-2 disabled:cursor-not-allowed disabled:opacity-60"
              type="submit"
              disabled={isAuthenticating}
            >
              {loadingTarget === 'email' || loadingTarget === 'session' ? (
                <>
                  <SpinnerIcon className="h-4 w-4 shrink-0" />
                  <span className="auth-submit-loading-text">
                    {showWakeBanner && isColdStartRetrying
                      ? 'Waking server · opening workspace...'
                      : authMode === 'signup'
                        ? 'Creating account…'
                        : 'Signing in…'}
                  </span>
                </>
              ) : (
                <>
                  {authMode === 'signup' ? 'Create Account' : 'Sign In'}{' '}
                  <span className="auth-submit-arrow">→</span>
                </>
              )}
            </button>
          </form>

          {/* Subtle Demo Workspace CTA for mentors & visitors + collapsible role/API key drawer */}
          <div
            className={`mt-5 border-t pt-4 ${
              isLight ? 'border-slate-200/80' : 'border-white/[0.08]'
            }`}
          >
            <div className="flex items-center justify-between gap-2 px-1">
              <span
                className={`text-[11.5px] ${
                  isLight ? 'text-slate-600' : 'text-slate-400'
                }`}
              >
                Just reviewing Veridex?
              </span>
              <button
                type="button"
                disabled={isAuthenticating}
                onClick={handleQuickDemoSignIn}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-[11.5px] font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-55 ${
                  isLight
                    ? 'text-indigo-700 hover:bg-indigo-50'
                    : 'text-indigo-300 hover:bg-indigo-500/10 hover:text-indigo-200'
                }`}
              >
                {loadingTarget === 'demo-quick' ? (
                  <>
                    <SpinnerIcon className="h-3 w-3 shrink-0" />
                    <span>Opening demo…</span>
                  </>
                ) : (
                  <>
                    <span>Try Demo Workspace</span>
                    <ArrowRightIcon className="h-3.5 w-3.5" />
                  </>
                )}
              </button>
            </div>

            <button
              type="button"
              aria-expanded={showFallbackPanel}
              aria-controls="demo-and-api-key-panel"
              onClick={toggleFallbackPanel}
              className={`mt-2 flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-[11.5px] font-medium transition-colors ${
                isLight
                  ? 'text-slate-500 hover:bg-slate-100 hover:text-slate-800'
                  : 'text-slate-400/90 hover:bg-white/[0.04] hover:text-slate-200'
              }`}
            >
              <span className="inline-flex items-center gap-2">
                <KeyIcon className={isLight ? 'text-slate-500' : 'text-slate-400'} />
                Explore Demo Workspace / Custom API Key
              </span>
              <ChevronIcon open={showFallbackPanel} />
            </button>

            {showFallbackPanel && (
              <div id="demo-and-api-key-panel" className="mt-3 space-y-3">
                <div className="space-y-2" role="group" aria-label="Demo workspace roles">
                  {WORKSPACE_PROFILES.map((profile) => {
                    const accent = ACCENT_STYLES[profile.accent];
                    const isLoading = loadingTarget === profile.id;
                    const isDimmed = isAuthenticating && !isLoading;

                    return (
                      <button
                        key={profile.id}
                        type="button"
                        disabled={isAuthenticating}
                        aria-busy={isLoading}
                        onClick={() => handleProfileSignIn(profile)}
                        className={`group relative flex w-full items-center gap-3 overflow-hidden rounded-xl border px-3.5 py-2.5 text-left transition-all duration-150 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-400 ${
                          isLoading
                            ? isLight
                              ? accent.lightActive
                              : accent.darkActive
                            : isLight
                              ? 'border-slate-200/90 bg-white hover:border-indigo-300 hover:bg-slate-50/90'
                              : 'border-white/[0.08] bg-[#10182b]/75 hover:border-indigo-400/30 hover:bg-[#141e35]/90'
                        } ${
                          isDimmed
                            ? 'cursor-not-allowed opacity-50'
                            : isLoading
                              ? 'cursor-wait'
                              : 'cursor-pointer'
                        }`}
                      >
                        <span
                          className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border font-mono text-[10.5px] font-semibold tracking-wider ${
                            isLight ? accent.lightAvatar : accent.darkAvatar
                          }`}
                        >
                          {profile.initials}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="flex flex-wrap items-center gap-1.5">
                            <strong
                              className={`text-[12px] font-semibold tracking-tight ${
                                isLight ? 'text-slate-900' : 'text-slate-100'
                              }`}
                            >
                              {profile.title}
                            </strong>
                            <span
                              className={`inline-flex items-center rounded-full border px-1.5 py-0.5 font-mono text-[9.5px] font-medium leading-none ${
                                isLight ? accent.lightBadge : accent.darkBadge
                              }`}
                            >
                              {profile.badge}
                            </span>
                          </span>
                          <small
                            className={`mt-0.5 block font-mono text-[10.5px] leading-snug ${
                              isLight ? 'text-slate-500' : 'text-slate-400'
                            }`}
                          >
                            {isLoading ? 'Verifying workspace access…' : profile.description}
                          </small>
                        </span>
                        <span className={isLight ? 'text-slate-400' : 'text-slate-500'}>
                          {isLoading ? <SpinnerIcon className="h-3.5 w-3.5" /> : <ArrowRightIcon className="h-3.5 w-3.5" />}
                        </span>
                      </button>
                    );
                  })}
                </div>

                <form
                  className={`space-y-2.5 border-t pt-3 ${
                    isLight ? 'border-slate-200/80' : 'border-white/[0.07]'
                  }`}
                  onSubmit={handleManualSubmit}
                >
                  <label className="auth-field" htmlFor="auth-api-key">
                    <span className="font-mono text-[10.5px] uppercase tracking-[0.08em]">
                      Custom API key
                    </span>
                    <span className="auth-password-wrap">
                      <input
                        ref={manualInputRef}
                        id="auth-api-key"
                        className="font-mono"
                        type={showApiKeyValue ? 'text' : 'password'}
                        autoComplete="off"
                        spellCheck={false}
                        disabled={isAuthenticating}
                        value={customApiKey}
                        onChange={(event) => setCustomApiKey(event.target.value)}
                        placeholder="Enter your X-API-Key"
                      />
                      <button
                        type="button"
                        disabled={isAuthenticating}
                        onClick={() => setShowApiKeyValue((visible) => !visible)}
                        aria-label={showApiKeyValue ? 'Hide API key' : 'Show API key'}
                      >
                        {showApiKeyValue ? 'Hide' : 'Show'}
                      </button>
                    </span>
                  </label>

                  <button
                    className="auth-submit-button !mt-1 inline-flex items-center justify-center gap-2 disabled:cursor-not-allowed disabled:opacity-60"
                    type="submit"
                    disabled={isAuthenticating}
                  >
                    {loadingTarget === 'manual' ? (
                      <>
                        <SpinnerIcon className="h-4 w-4 shrink-0" />
                        <span className="auth-submit-loading-text">
                          {showWakeBanner
                            ? 'Waking server · signing you in automatically...'
                            : 'Verifying key…'}
                        </span>
                      </>
                    ) : (
                      <>
                        Sign In with Key <span className="auth-submit-arrow">→</span>
                      </>
                    )}
                  </button>
                </form>
              </div>
            )}
          </div>
            </>
          )}

          <div
            role="status"
            aria-live="polite"
            className={`mt-4 flex items-center gap-2 rounded-lg border px-3 py-2 font-mono text-[10.5px] transition-colors duration-300 ${
              gatewayStatus === 'ready'
                ? isLight
                  ? 'border-emerald-200/90 bg-emerald-50/75 text-emerald-800'
                  : 'border-emerald-400/20 bg-emerald-500/[0.06] text-emerald-200'
                : isLight
                  ? 'border-slate-200/80 bg-slate-50/80 text-slate-600'
                  : 'border-white/[0.07] bg-white/[0.02] text-slate-400'
            }`}
          >
            {gatewayStatus === 'ready' ? (
              <>
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#54d9aa] shadow-[0_0_8px_rgba(84,217,170,0.75)]"
                />
                <span className={isLight ? 'font-medium text-emerald-800' : 'font-medium text-emerald-200'}>
                  Verified via Gateway · Ready
                </span>
              </>
            ) : gatewayStatus === 'offline' ? (
              <>
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-rose-400/80"
                />
                <span className={isLight ? 'font-medium text-slate-700' : 'font-medium text-slate-300'}>
                  Gateway unreachable · Retry on sign-in
                </span>
              </>
            ) : (
              <>
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400 animate-pulse shadow-[0_0_8px_rgba(251,191,36,0.75)]"
                />
                <span className={isLight ? 'font-medium text-slate-700' : 'font-medium text-slate-300'}>
                  Waking up cloud gateway (cold start, ~30s)...
                </span>
              </>
            )}
          </div>
        </div>

        <div className="auth-content-footer">Need help? <a href="mailto:support@veridex.dev">Contact support</a></div>
      </section>
    </main>
  );
}

export default AuthenticationScreen;
