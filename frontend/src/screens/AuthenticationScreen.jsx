import { useState } from 'react';
import { apiClient, getApiKey, setApiKey } from '../services/apiClient.js';

const DEV_API_KEY = 'vx-dev-prod-core-reviewer';

function AuthenticationScreen({ Icon, onAuthenticated, theme = 'Dark' }) {
  const [apiKeyInput, setApiKeyInput] = useState(() => getApiKey() || DEV_API_KEY);
  const [rememberKey, setRememberKey] = useState(true);
  const [showKey, setShowKey] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const useDevKey = () => {
    setApiKeyInput(DEV_API_KEY);
    setError('');
    setNotice('Loaded local dev reviewer key.');
  };

  const submit = async (event) => {
    event.preventDefault();
    const candidate = apiKeyInput.trim();
    if (!candidate) {
      setError('Enter an X-API-Key to connect to the Veridex Gateway.');
      return;
    }

    setVerifying(true);
    setError('');
    setNotice('');

    try {
      const response = await apiClient.get('/workspaces', { apiKey: candidate });
      setApiKey(candidate, { persist: rememberKey });
      const count = Array.isArray(response?.workspaces) ? response.workspaces.length : 0;
      setNotice(`Authenticated. ${count} workspace${count === 1 ? '' : 's'} accessible.`);
      onAuthenticated();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unable to verify API key.';
      setError(message);
    } finally {
      setVerifying(false);
    }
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
        <div className="auth-form-card">
          <div className="auth-mobile-brand">
            <span className="auth-brand-mark"><Icon name="grid" size={18} /></span>
            <strong>veridex<span>.</span></strong>
          </div>
          <div className="auth-form-heading">
            <span className="auth-form-eyebrow">Workspace access</span>
            <h2>Connect with API Key</h2>
            <p>Authenticate with your workspace <code>X-API-Key</code>. It is verified against <code>GET /api/v1/workspaces</code>.</p>
          </div>

          <form className="auth-form" onSubmit={submit}>
            <label className="auth-field" htmlFor="auth-api-key">
              <span>X-API-Key</span>
              <span className="auth-password-wrap">
                <input
                  id="auth-api-key"
                  type={showKey ? 'text' : 'password'}
                  autoComplete="off"
                  required
                  value={apiKeyInput}
                  onChange={(event) => {
                    setApiKeyInput(event.target.value);
                    setError('');
                  }}
                  placeholder="vx-..."
                />
                <button
                  type="button"
                  onClick={() => setShowKey((visible) => !visible)}
                  aria-label={showKey ? 'Hide API key' : 'Show API key'}
                >
                  {showKey ? 'Hide' : 'Show'}
                </button>
              </span>
            </label>

            <div className="auth-form-options">
              <label>
                <input
                  type="checkbox"
                  checked={rememberKey}
                  onChange={(event) => setRememberKey(event.target.checked)}
                />
                <span>Remember in this browser</span>
              </label>
              <button type="button" onClick={useDevKey}>Use dev key</button>
            </div>

            {error && <p className="auth-notice" role="alert">{error}</p>}
            {notice && <p className="auth-notice" role="status">{notice}</p>}
            <button className="auth-submit-button" type="submit" disabled={verifying}>
              {verifying ? 'Verifying…' : 'Verify & enter workspace'} <span>→</span>
            </button>
          </form>

          <div className="auth-secure-note">
            <span className="auth-lock-mark">✓</span>
            <span>
              <strong>Gateway API key auth</strong>
              <small>Verified live against GET /api/v1/workspaces before storing locally.</small>
            </span>
          </div>
        </div>
        <div className="auth-content-footer">Need help? <a href="mailto:support@veridex.dev">Contact support</a></div>
      </section>
    </main>
  );
}

export default AuthenticationScreen;
