import { useRef, useState } from 'react';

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
    darkAvatar: 'bg-violet-500/15 border-violet-400/30 text-violet-200',
    lightAvatar: 'bg-violet-50 border-violet-200 text-violet-700',
    darkBadge: 'bg-violet-500/15 text-violet-200 border-violet-400/25',
    lightBadge: 'bg-violet-50 text-violet-700 border-violet-200',
    darkActive: 'border-violet-400/70 bg-violet-500/10 ring-1 ring-violet-400/30',
    lightActive: 'border-violet-400 bg-violet-50/70 ring-1 ring-violet-300',
  },
  blue: {
    darkAvatar: 'bg-sky-500/15 border-sky-400/30 text-sky-200',
    lightAvatar: 'bg-sky-50 border-sky-200 text-sky-700',
    darkBadge: 'bg-sky-500/15 text-sky-200 border-sky-400/25',
    lightBadge: 'bg-sky-50 text-sky-700 border-sky-200',
    darkActive: 'border-sky-400/70 bg-sky-500/10 ring-1 ring-sky-400/30',
    lightActive: 'border-sky-400 bg-sky-50/70 ring-1 ring-sky-300',
  },
  emerald: {
    darkAvatar: 'bg-emerald-500/15 border-emerald-400/30 text-emerald-200',
    lightAvatar: 'bg-emerald-50 border-emerald-200 text-emerald-700',
    darkBadge: 'bg-emerald-500/15 text-emerald-200 border-emerald-400/25',
    lightBadge: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    darkActive: 'border-emerald-400/70 bg-emerald-500/10 ring-1 ring-emerald-400/30',
    lightActive: 'border-emerald-400 bg-emerald-50/70 ring-1 ring-emerald-300',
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

async function verifyWorkspaceApiKey(rawApiKey) {
  const apiKey = String(rawApiKey || '').trim();
  if (!apiKey) {
    throw new Error('Please enter an API key.');
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), AUTH_TIMEOUT_MS);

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
    throw new Error(GATEWAY_UNREACHABLE_MESSAGE);
  } finally {
    clearTimeout(timeoutId);
  }

  if (response.status === 401) {
    throw new Error(INVALID_API_KEY_MESSAGE);
  }

  if (!response.ok) {
    let message = `Authentication failed (HTTP ${response.status}).`;
    try {
      const payload = await response.json();
      if (typeof payload?.message === 'string' && payload.message.trim()) {
        message = payload.message.trim();
      }
    } catch {
      // Keep safe HTTP fallback message.
    }
    throw new Error(message);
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

function AuthenticationScreen({ Icon, onAuthenticated, theme = 'Dark' }) {
  const [loadingTarget, setLoadingTarget] = useState(null);
  const [error, setError] = useState('');
  const [showManualKey, setShowManualKey] = useState(false);
  const [customApiKey, setCustomApiKey] = useState('');
  const [showApiKeyValue, setShowApiKeyValue] = useState(false);
  const manualInputRef = useRef(null);

  const isLight = theme === 'Light';
  const isAuthenticating = loadingTarget !== null;

  const authenticate = async (apiKey, targetId, profile = null) => {
    setError('');
    setLoadingTarget(targetId);

    try {
      const result = await verifyWorkspaceApiKey(apiKey);
      persistAuthSession(result.apiKey, result.workspace);
      onAuthenticated({
        apiKey: result.apiKey,
        workspace: result.workspace,
        workspaces: result.workspaces,
        profile,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : GATEWAY_UNREACHABLE_MESSAGE);
    } finally {
      setLoadingTarget(null);
    }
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
          <span className="auth-brand-mark"><Icon name="grid" size={18} /></span>
          <span>veridex<span>.</span></span>
        </a>

        <div className="auth-story-copy">
          <span className="auth-story-label"><i /> Evidence-grounded engineering intelligence</span>
          <h1>Turn complex incidents into <span>clear answers.</span></h1>
          <p>Connect your engineering knowledge, trace every claim, and move from investigation to resolution with confidence.</p>
        </div>

        <div className="auth-visual">
          <svg viewBox="0 0 640 350" role="img" aria-label="Knowledge graph connecting a question to documents, evidence, and a verified answer">
            <defs>
              <linearGradient id="auth-line" x1="0" x2="1">
                <stop offset="0" stopColor="#6d74ef" stopOpacity=".15" />
                <stop offset=".5" stopColor="#8d7cff" stopOpacity=".78" />
                <stop offset="1" stopColor="#55d3ba" stopOpacity=".45" />
              </linearGradient>
              <radialGradient id="auth-glow">
                <stop offset="0" stopColor="#866fff" stopOpacity=".22" />
                <stop offset="1" stopColor="#866fff" stopOpacity="0" />
              </radialGradient>
            </defs>
            <ellipse cx="322" cy="190" rx="260" ry="140" fill="url(#auth-glow)" />
            <g fill="none" stroke="url(#auth-line)" strokeWidth="1.5">
              <path d="M122 177 238 113 355 177 496 103" />
              <path d="M122 177 236 244 355 177 500 245" />
              <path d="M238 113 236 244M355 177 496 103M355 177 500 245" />
              <path d="M122 177 355 177 500 245" strokeDasharray="4 7" />
            </g>
            <g>
              <rect x="62" y="150" width="120" height="54" rx="12" fill="#151e35" stroke="#a08dff" strokeOpacity=".8" />
              <circle cx="81" cy="177" r="5" fill="#ac9aff" />
              <text x="94" y="173" fill="#e9e7ff" fontSize="11" fontFamily="sans-serif">Your question</text>
              <text x="94" y="188" fill="#8d9ab4" fontSize="9" fontFamily="sans-serif">trace context</text>

              <rect x="192" y="87" width="102" height="50" rx="10" fill="#12263c" stroke="#65a9d8" strokeOpacity=".7" />
              <circle cx="209" cy="112" r="4" fill="#72b9eb" />
              <text x="220" y="109" fill="#d9eafa" fontSize="10" fontFamily="sans-serif">Runbook</text>
              <text x="220" y="123" fill="#8398ad" fontSize="8" fontFamily="sans-serif">source document</text>

              <rect x="187" y="218" width="111" height="51" rx="10" fill="#12263c" stroke="#65a9d8" strokeOpacity=".7" />
              <circle cx="205" cy="243" r="4" fill="#72b9eb" />
              <text x="217" y="240" fill="#d9eafa" fontSize="10" fontFamily="sans-serif">Incident log</text>
              <text x="217" y="254" fill="#8398ad" fontSize="8" fontFamily="sans-serif">source document</text>

              <path d="M355 145 384 177 355 209 326 177Z" fill="#16434a" stroke="#67d8cf" strokeOpacity=".85" />
              <circle cx="355" cy="177" r="5" fill="#8be5d9" />
              <text x="355" y="226" textAnchor="middle" fill="#9ce6df" fontSize="9" fontFamily="sans-serif">ranked evidence</text>

              <rect x="446" y="77" width="104" height="51" rx="10" fill="#152b33" stroke="#5ac49e" strokeOpacity=".75" />
              <circle cx="464" cy="102" r="4" fill="#68d7ad" />
              <text x="476" y="99" fill="#d8f4e9" fontSize="10" fontFamily="sans-serif">Service entity</text>
              <text x="476" y="113" fill="#8faeaa" fontSize="8" fontFamily="sans-serif">verified relation</text>

              <rect x="447" y="220" width="108" height="51" rx="10" fill="#152b33" stroke="#5ac49e" strokeOpacity=".75" />
              <circle cx="465" cy="245" r="4" fill="#68d7ad" />
              <text x="477" y="242" fill="#d8f4e9" fontSize="10" fontFamily="sans-serif">Cited answer</text>
              <text x="477" y="256" fill="#8faeaa" fontSize="8" fontFamily="sans-serif">confidence-backed</text>
            </g>
            <g fill="#ac9aff">
              <circle cx="323" cy="177" r="2" />
              <circle cx="416" cy="137" r="2" />
              <circle cx="416" cy="215" r="2" />
              <circle cx="268" cy="177" r="2" />
            </g>
          </svg>
        </div>

        <div className="auth-proof-points">
          <span><i /> Source-linked answers</span>
          <span><i /> Full execution traces</span>
          <span><i /> Built for engineering teams</span>
        </div>
        <div className="auth-story-footer"><span>VERIDEX INTELLIGENCE PLATFORM</span><span>© 2026 Veridex</span></div>
      </section>

      <section className="auth-content">
        <div className="auth-form-card !p-7 sm:!p-8" style={{ width: 'min(100%, 476px)' }}>
          <div className="auth-mobile-brand">
            <span className="auth-brand-mark"><Icon name="grid" size={18} /></span>
            <strong>veridex<span>.</span></strong>
          </div>

          <div className="auth-form-heading !mb-6">
            <span className="auth-form-eyebrow">Workspace access</span>
            <h2>Sign in to Veridex</h2>
            <p>Select a workspace role for one-click sign-in, or authenticate with a custom API key.</p>
          </div>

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
                  className={`group flex w-full items-center gap-3.5 rounded-xl border px-3.5 py-3.5 text-left transition-all duration-150 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-400 ${
                    isLoading
                      ? isLight
                        ? accent.lightActive
                        : accent.darkActive
                      : isLight
                        ? 'border-slate-200 bg-white hover:border-violet-300 hover:bg-slate-50/90'
                        : 'border-slate-700/60 bg-slate-900/55 hover:border-violet-400/55 hover:bg-slate-800/75'
                  } ${
                    isDimmed
                      ? 'cursor-not-allowed opacity-50'
                      : isLoading
                        ? 'cursor-wait'
                        : 'cursor-pointer'
                  }`}
                >
                  <span
                    className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border text-xs font-semibold tracking-wide ${
                      isLight ? accent.lightAvatar : accent.darkAvatar
                    }`}
                  >
                    {isLoading ? <SpinnerIcon /> : profile.initials}
                  </span>

                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <strong
                        className={`text-[13px] font-semibold tracking-tight ${
                          isLight ? 'text-slate-900' : 'text-slate-100'
                        }`}
                      >
                        {profile.title}
                      </strong>
                      <span
                        className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[10px] font-medium leading-none ${
                          isLight ? accent.lightBadge : accent.darkBadge
                        }`}
                      >
                        {profile.badge}
                      </span>
                    </span>
                    <small
                      className={`mt-1 block text-[11.5px] leading-snug ${
                        isLight ? 'text-slate-500' : 'text-slate-400'
                      }`}
                    >
                      {isLoading ? 'Verifying workspace access…' : profile.description}
                    </small>
                  </span>

                  <span
                    className={`shrink-0 transition-transform duration-150 ${
                      isLoading
                        ? isLight
                          ? 'text-violet-600'
                          : 'text-violet-300'
                        : `${isLight ? 'text-slate-400 group-hover:text-violet-600' : 'text-slate-500 group-hover:text-violet-300'} group-hover:translate-x-0.5`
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
              isLight ? 'border-slate-200' : 'border-slate-700/50'
            }`}
          >
            <button
              type="button"
              aria-expanded={showManualKey}
              aria-controls="manual-api-key-panel"
              onClick={toggleManualAccordion}
              className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-xs font-medium transition-colors ${
                isLight
                  ? 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                  : 'text-slate-400 hover:bg-slate-800/60 hover:text-slate-200'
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
                  <span>API key</span>
                  <span className="auth-password-wrap">
                    <input
                      ref={manualInputRef}
                      id="auth-api-key"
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

          <div className="auth-secure-note !mt-5">
            <span className="auth-lock-mark">✓</span>
            <span>
              <strong>Verified via Gateway</strong>
              <small>Authenticated against GET /api/v1/workspaces with X-API-Key.</small>
            </span>
          </div>
        </div>

        <div className="auth-content-footer">Need help? <a href="mailto:support@veridex.dev">Contact support</a></div>
      </section>
    </main>
  );
}

export default AuthenticationScreen;
