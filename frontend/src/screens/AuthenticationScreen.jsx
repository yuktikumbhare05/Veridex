import { useEffect, useRef, useState } from 'react';
import {
  COLD_START_MAX_WAIT_MS,
  COLD_START_RETRY_INTERVAL_MS,
  prewarmGateway,
  retryOnColdStart,
} from '../services/apiClient.js';

const DEFAULT_API_BASE_URL = 'http://localhost:4000/api/v1';
const API_KEY_STORAGE_KEY = 'veridex_api_key';
const WORKSPACE_STORAGE_KEY = 'veridex_workspace';
const AUTH_TIMEOUT_MS = 10000;

const GATEWAY_UNREACHABLE_MESSAGE =
  'Cannot reach Veridex Gateway. Make sure the backend server is running.';
const INVALID_API_KEY_MESSAGE = 'Invalid or inactive API key.';

const WORKSPACE_PROFILES = [
  {
    id: 'prod-core-reviewer',
    title: 'Core Engineering — Reviewer',
    workspace: 'prod-core',
    description: 'prod-core · Full access including restricted documents',
    badge: 'Reviewer',
    initials: 'CR',
    apiKey: 'vx-dev-prod-core-reviewer',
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

function getApiBaseUrl() {
  const configured =
    typeof import.meta !== 'undefined' && import.meta.env?.VITE_API_BASE_URL
      ? String(import.meta.env.VITE_API_BASE_URL).trim()
      : '';
  return (configured || DEFAULT_API_BASE_URL).replace(/\/+$/, '');
}

function persistAuthSession(apiKey, workspace) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(API_KEY_STORAGE_KEY, apiKey);
      if (workspace && typeof workspace === 'object') {
        localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(workspace));
      }
    }
  } catch {
    // Ignore storage quota or privacy-mode restrictions.
  }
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

function AuthenticationScreen({ Icon, onAuthenticated, theme = 'Dark' }) {
  const [loadingTarget, setLoadingTarget] = useState(null);
  const [error, setError] = useState('');
  const [wakingNotice, setWakingNotice] = useState('');
  const [gatewayStatus, setGatewayStatus] = useState('waking');
  const [showManualKey, setShowManualKey] = useState(false);
  const [customApiKey, setCustomApiKey] = useState('');
  const [showApiKeyValue, setShowApiKeyValue] = useState(false);
  const manualInputRef = useRef(null);
  const authAbortRef = useRef(null);

  const isLight = theme === 'Light';
  const isAuthenticating = loadingTarget !== null;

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
    });

    return () => {
      controller.abort();
      authAbortRef.current?.abort();
    };
  }, []);

  const authenticate = async (apiKey, targetId, profile = null) => {
    authAbortRef.current?.abort();
    const controller = new AbortController();
    authAbortRef.current = controller;

    setError('');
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
            if (!controller.signal.aborted) {
              setGatewayStatus('waking');
              setWakingNotice('Waking up Veridex Gateway — signing you in automatically...');
            }
          },
        },
      );

      setWakingNotice('');
      setGatewayStatus('ready');
      persistAuthSession(result.apiKey, result.workspace);
      onAuthenticated({
        apiKey: result.apiKey,
        workspace: result.workspace,
        workspaces: result.workspaces,
        profile,
      });
    } catch (err) {
      setWakingNotice('');
      if (err?.name === 'AbortError') {
        return;
      }
      if (err?.retryable) {
        setGatewayStatus('offline');
        setError(GATEWAY_UNREACHABLE_MESSAGE);
      } else {
        setError(err instanceof Error ? err.message : GATEWAY_UNREACHABLE_MESSAGE);
      }
    } finally {
      if (authAbortRef.current === controller) {
        authAbortRef.current = null;
        setLoadingTarget(null);
      }
    }
  };

  const handleCancelWakeRetry = () => {
    authAbortRef.current?.abort();
    authAbortRef.current = null;
    setWakingNotice('');
    setLoadingTarget(null);
  };

  const handleProfileSignIn = (profile) => {
    if (isAuthenticating) return;
    authenticate(profile.apiKey, profile.id, profile);
  };

  const handleManualSubmit = (event) => {
    event.preventDefault();
    if (isAuthenticating) return;
    authenticate(customApiKey, 'manual', null);
  };

  const toggleManualAccordion = () => {
    setShowManualKey((open) => {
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

          <div className="auth-form-heading !mb-6">
            <span className="auth-form-eyebrow">Workspace access</span>
            <h2>Sign in to Veridex</h2>
            <p>Select a workspace role for one-click sign-in, or authenticate with a custom API key.</p>
          </div>

          {wakingNotice && !error && (
            <div
              role="status"
              aria-live="polite"
              className={`mb-5 flex items-center gap-2.5 rounded-xl border px-3.5 py-3 text-xs leading-relaxed ${
                isLight
                  ? 'border-amber-200 bg-amber-50/90 text-amber-900'
                  : 'border-amber-400/25 bg-amber-500/[0.08] text-amber-100'
              }`}
            >
              <span
                aria-hidden="true"
                className="h-2 w-2 shrink-0 rounded-full bg-amber-400 animate-pulse shadow-[0_0_8px_rgba(251,191,36,0.75)]"
              />
              <p className="m-0 min-w-0 flex-1 font-medium">{wakingNotice}</p>
              <button
                type="button"
                onClick={handleCancelWakeRetry}
                className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium transition-colors ${
                  isLight
                    ? 'text-amber-800 hover:bg-amber-100'
                    : 'text-amber-200/80 hover:bg-amber-400/10 hover:text-amber-100'
                }`}
              >
                Cancel
              </button>
            </div>
          )}

          {error && (
            <div
              role="alert"
              className={`mb-5 flex items-start gap-2.5 rounded-xl border px-3.5 py-3 text-xs leading-relaxed ${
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

          <div className="space-y-2.5" role="group" aria-label="Workspace role sign-in">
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
                  className={`group relative flex w-full items-center gap-3.5 overflow-hidden rounded-xl border px-4 py-3.5 text-left transition-all duration-150 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-400 ${
                    isLoading
                      ? isLight
                        ? accent.lightActive
                        : accent.darkActive
                      : isLight
                        ? 'border-slate-200/90 bg-white hover:border-indigo-300 hover:bg-slate-50/90'
                        : 'border-white/[0.08] bg-[#10182b]/75 shadow-[inset_0_1px_0_rgba(255,255,255,0.05)] hover:border-indigo-400/30 hover:bg-[#141e35]/90'
                  } ${
                    isDimmed
                      ? 'cursor-not-allowed opacity-50'
                      : isLoading
                        ? 'cursor-wait'
                        : 'cursor-pointer'
                  }`}
                >
                  {!isLight && (
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_88%_50%,rgba(129,101,238,0.12),transparent_65%)] opacity-0 transition-opacity duration-200 group-hover:opacity-100"
                    />
                  )}

                  <span
                    className={`relative z-10 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border font-mono text-[11.5px] font-semibold tracking-wider transition-colors duration-150 ${
                      isLight ? accent.lightAvatar : accent.darkAvatar
                    }`}
                  >
                    {isLoading ? <SpinnerIcon /> : profile.initials}
                  </span>

                  <span className="relative z-10 min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <strong
                        className={`text-[13.5px] font-semibold tracking-tight ${
                          isLight ? 'text-slate-900' : 'text-slate-100'
                        }`}
                      >
                        {profile.title}
                      </strong>
                      <span
                        className={`inline-flex items-center rounded-full border px-2 py-0.5 font-mono text-[10px] font-medium leading-none tracking-tight ${
                          isLight ? accent.lightBadge : accent.darkBadge
                        }`}
                      >
                        {profile.badge}
                      </span>
                    </span>
                    <small
                      className={`mt-1 block font-mono text-[11px] leading-snug tracking-[-0.01em] ${
                        isLight ? 'text-slate-500' : 'text-slate-400'
                      }`}
                    >
                      {isLoading
                        ? wakingNotice
                          ? 'Waiting for gateway wake-up…'
                          : 'Verifying workspace access…'
                        : profile.description}
                    </small>
                  </span>

                  <span
                    className={`relative z-10 shrink-0 transition-transform duration-150 ${
                      isLoading
                        ? isLight
                          ? 'text-indigo-600'
                          : 'text-indigo-300'
                        : `${isLight ? 'text-slate-400 group-hover:text-indigo-600' : 'text-slate-500 group-hover:text-indigo-300'} group-hover:translate-x-1`
                    }`}
                  >
                    {isLoading ? null : <ArrowRightIcon />}
                  </span>
                </button>
              );
            })}
          </div>

          <div
            className={`mt-5 border-t pt-4 ${
              isLight ? 'border-slate-200/80' : 'border-white/[0.08]'
            }`}
          >
            <button
              type="button"
              aria-expanded={showManualKey}
              aria-controls="manual-api-key-panel"
              onClick={toggleManualAccordion}
              className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-xs font-medium transition-colors ${
                isLight
                  ? 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                  : 'text-slate-400 hover:bg-white/[0.04] hover:text-slate-200'
              }`}
            >
              <span className="inline-flex items-center gap-2">
                <KeyIcon className={isLight ? 'text-slate-500' : 'text-slate-400'} />
                Or sign in with a custom API key
              </span>
              <ChevronIcon open={showManualKey} />
            </button>

            {showManualKey && (
              <form
                id="manual-api-key-panel"
                className="mt-3 space-y-3"
                onSubmit={handleManualSubmit}
              >
                <label className="auth-field" htmlFor="auth-api-key">
                  <span className="font-mono text-[10.5px] uppercase tracking-[0.08em]">
                    API key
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
                      <SpinnerIcon />
                      <span>Verifying key…</span>
                    </>
                  ) : (
                    <>
                      Sign In <span>→</span>
                    </>
                  )}
                </button>
              </form>
            )}
          </div>

          <div
            role="status"
            aria-live="polite"
            className={`mt-5 flex items-center gap-2 rounded-lg border px-3 py-2 font-mono text-[10.5px] ${
              isLight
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
                <span className={isLight ? 'font-medium text-slate-700' : 'font-medium text-slate-200'}>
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
