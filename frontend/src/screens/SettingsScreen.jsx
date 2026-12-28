import { useState } from 'react';
import { apiClient } from '../services/apiClient.js';

const defaultSettings = {
  workspaceName: 'Platform team',
  theme: 'Dark',
  timezone: 'UTC',
  model: 'gemini-2.5-flash',
  retrievalTier: 'hybrid',
  topK: 8,
  similarityThreshold: 0.78,
  maxUploadMb: 50,
  chunkSize: 800,
  chunkOverlap: 120,
  indexingStrategy: 'hybrid',
  preserveStructure: true,
};

const supportedTypes = ['PDF', 'DOC', 'DOCX', 'TXT', 'MD', 'MARKDOWN', 'JSON', 'CSV', 'HTML', 'HTM'];

const services = [
  { name: 'API', detail: 'v1 · 42ms latency', status: 'Operational', icon: 'chart', tone: 'blue' },
  { name: 'Database', detail: 'PostgreSQL · Connected', status: 'Operational', icon: 'database', tone: 'cyan' },
  { name: 'Workers', detail: '3 active · 2 queued', status: 'Operational', icon: 'nodes', tone: 'green' },
  { name: 'LLM provider', detail: 'Gemini 2.5 Flash · Connected', status: 'Operational', icon: 'spark', tone: 'violet' },
];

function SettingsScreen({ Icon, authSession = null, savedSettings, onSave, onThemeChange }) {
  const [settings, setSettings] = useState(() => ({ ...defaultSettings, ...savedSettings }));
  const [saveMessage, setSaveMessage] = useState('');
  const [validationError, setValidationError] = useState('');
  const [apiKeyLabel, setApiKeyLabel] = useState('');
  const [apiKeyBusy, setApiKeyBusy] = useState(false);
  const [apiKeyError, setApiKeyError] = useState('');
  const [createdApiKey, setCreatedApiKey] = useState(null);
  const [copiedKey, setCopiedKey] = useState(false);

  const canMintApiKey = authSession?.mode === 'supabase';

  const handleGenerateApiKey = async () => {
    if (apiKeyBusy) return;
    setApiKeyError('');
    setCopiedKey(false);
    setApiKeyBusy(true);
    try {
      const payload = apiKeyLabel.trim()
        ? { label: apiKeyLabel.trim(), role: 'reviewer' }
        : { role: 'reviewer' };
      const result = await apiClient.post('/auth/api-keys', payload);
      setCreatedApiKey(result);
      setApiKeyLabel('');
    } catch (err) {
      setApiKeyError(err instanceof Error ? err.message : 'Unable to generate API key.');
    } finally {
      setApiKeyBusy(false);
    }
  };

  const handleCopyApiKey = async () => {
    if (!createdApiKey?.raw_key) return;
    try {
      await globalThis.navigator?.clipboard?.writeText(createdApiKey.raw_key);
      setCopiedKey(true);
    } catch {
      setCopiedKey(false);
    }
  };

  const updateSetting = (key, value) => {
    setSettings((current) => ({ ...current, [key]: value }));
    if (key === 'theme') onThemeChange(value);
    setSaveMessage('');
    setValidationError('');
  };

  const saveSettings = (event) => {
    event.preventDefault();
    const workspaceName = settings.workspaceName.trim();
    const maxUploadMb = Number(settings.maxUploadMb);
    if (!workspaceName) {
      setValidationError('Enter a workspace name before saving.');
      return;
    }
    if (!Number.isFinite(maxUploadMb) || maxUploadMb < 1 || maxUploadMb > 500) {
      setValidationError('Maximum upload size must be between 1 and 500 MB.');
      return;
    }

    onSave({ ...settings, workspaceName, maxUploadMb });
    setSettings((current) => ({ ...current, workspaceName, maxUploadMb }));
    setSaveMessage('Changes saved for this session.');
    setValidationError('');
  };

  return (
    <form onSubmit={saveSettings}>
      <section className="page-heading settings-page-heading">
        <div>
          <div className="eyebrow"><span /> Workspace configuration</div>
          <h1>Settings</h1>
          <p>Manage workspace defaults, retrieval behavior, and knowledge indexing.</p>
        </div>
        <button className="quick-action primary-action settings-save-button" type="submit"><Icon name="settings" size={14} /> Save changes</button>
      </section>

      {(saveMessage || validationError) && (
        <div className={`settings-feedback${validationError ? ' error' : ''}`} role={validationError ? 'alert' : 'status'}>
          <span>{validationError || saveMessage}</span>
          <button type="button" onClick={() => { setSaveMessage(''); setValidationError(''); }} aria-label="Dismiss settings message">×</button>
        </div>
      )}

      <div className="settings-grid">
        <section className="panel settings-section">
          <SettingsSectionHeading Icon={Icon} icon="settings" title="General" description="Workspace identity, appearance, and regional defaults." tone="violet" />
          <div className="settings-fields">
            <label className="settings-field" htmlFor="workspace-name">
              <span>Workspace name</span>
              <input id="workspace-name" value={settings.workspaceName} maxLength={64} onChange={(event) => updateSetting('workspaceName', event.target.value)} />
              <small>Shown to members across the workspace.</small>
            </label>

            <fieldset className="settings-field settings-theme-field">
              <legend>Theme</legend>
              <div className="settings-theme-options">
                {['Dark', 'Light'].map((theme) => (
                  <button className={settings.theme === theme ? 'selected' : ''} type="button" key={theme} aria-pressed={settings.theme === theme} onClick={() => updateSetting('theme', theme)}>
                    <span className={`theme-swatch ${theme.toLowerCase()}`} />
                    <span>{theme}</span>
                    {settings.theme === theme && <span className="theme-check">✓</span>}
                  </button>
                ))}
              </div>
            </fieldset>

            <label className="settings-field" htmlFor="workspace-timezone">
              <span>Timezone</span>
              <select id="workspace-timezone" value={settings.timezone} onChange={(event) => updateSetting('timezone', event.target.value)}>
                <option value="UTC">UTC</option>
                <option value="America/Los_Angeles">Pacific Time · Los Angeles</option>
                <option value="America/Chicago">Central Time · Chicago</option>
                <option value="America/New_York">Eastern Time · New York</option>
                <option value="Europe/London">United Kingdom · London</option>
                <option value="Europe/Berlin">Central European Time · Berlin</option>
                <option value="Asia/Kolkata">India Standard Time · Kolkata</option>
                <option value="Asia/Tokyo">Japan Standard Time · Tokyo</option>
              </select>
              <small>Used for activity timestamps and scheduled evaluations.</small>
            </label>
          </div>
        </section>

        <section className="panel settings-section">
          <SettingsSectionHeading Icon={Icon} icon="spark" title="AI & Retrieval" description="Default model and evidence-retrieval parameters." tone="blue" />
          <div className="settings-fields settings-fields-two">
            <label className="settings-field" htmlFor="settings-model">
              <span>LLM model</span>
              <select id="settings-model" value={settings.model} onChange={(event) => updateSetting('model', event.target.value)}>
                <option value="gemini-2.5-flash">Gemini 2.5 Flash</option>
                <option value="gemini-2.5-pro">Gemini 2.5 Pro</option>
                <option value="gpt-4.1">GPT-4.1</option>
                <option value="claude-3.7-sonnet">Claude 3.7 Sonnet</option>
              </select>
              <small>Used for new query responses.</small>
            </label>

            <label className="settings-field" htmlFor="settings-retrieval">
              <span>Retrieval tier</span>
              <select id="settings-retrieval" value={settings.retrievalTier} onChange={(event) => updateSetting('retrievalTier', event.target.value)}>
                <option value="exact">Tier 0 · Exact match</option>
                <option value="semantic">Tier 1 · Semantic</option>
                <option value="hybrid">Tier 2 · Hybrid</option>
                <option value="graph">Tier 3 · Graph-enhanced</option>
              </select>
              <small>Balances relevance, recall, and graph context.</small>
            </label>

            <label className="settings-field settings-range-field" htmlFor="settings-top-k">
              <span>Top-K results <strong>{settings.topK}</strong></span>
              <input id="settings-top-k" type="range" min="1" max="20" step="1" value={settings.topK} onChange={(event) => updateSetting('topK', Number(event.target.value))} />
              <small>Maximum evidence chunks included in a response.</small>
            </label>

            <label className="settings-field settings-range-field" htmlFor="settings-similarity">
              <span>Similarity threshold <strong>{Number(settings.similarityThreshold).toFixed(2)}</strong></span>
              <input id="settings-similarity" type="range" min="0.5" max="0.99" step="0.01" value={settings.similarityThreshold} onChange={(event) => updateSetting('similarityThreshold', Number(event.target.value))} />
              <small>Minimum relevance score for retrieved evidence.</small>
            </label>
          </div>
        </section>

        <section className="panel settings-section settings-knowledge-section">
          <SettingsSectionHeading Icon={Icon} icon="database" title="Knowledge Base" description="Control accepted uploads and how content is prepared for search." tone="cyan" />
          <div className="settings-knowledge-grid">
            <div className="settings-field supported-types-field">
              <span>Supported file types</span>
              <div className="settings-file-types">{supportedTypes.map((type) => <span key={type}>{type}</span>)}</div>
              <small>Text extraction runs automatically after upload.</small>
            </div>

            <label className="settings-field upload-limit-field" htmlFor="settings-upload-limit">
              <span>Maximum upload size</span>
              <div className="settings-number-input"><input id="settings-upload-limit" type="number" min="1" max="500" value={settings.maxUploadMb} onChange={(event) => updateSetting('maxUploadMb', event.target.value)} /><span>MB per file</span></div>
              <small>Allowed range: 1–500 MB.</small>
            </label>

            <label className="settings-field" htmlFor="settings-chunk-size">
              <span>Chunk size</span>
              <div className="settings-number-input"><input id="settings-chunk-size" type="number" min="100" max="4000" step="50" value={settings.chunkSize} onChange={(event) => updateSetting('chunkSize', event.target.value)} /><span>tokens</span></div>
              <small>Target size for each indexed segment.</small>
            </label>

            <label className="settings-field" htmlFor="settings-chunk-overlap">
              <span>Chunk overlap</span>
              <div className="settings-number-input"><input id="settings-chunk-overlap" type="number" min="0" max="1000" step="10" value={settings.chunkOverlap} onChange={(event) => updateSetting('chunkOverlap', event.target.value)} /><span>tokens</span></div>
              <small>Context retained between neighboring chunks.</small>
            </label>

            <label className="settings-field" htmlFor="settings-indexing">
              <span>Indexing strategy</span>
              <select id="settings-indexing" value={settings.indexingStrategy} onChange={(event) => updateSetting('indexingStrategy', event.target.value)}>
                <option value="hybrid">Hybrid · vector + full-text</option>
                <option value="vector">Vector search</option>
                <option value="full-text">Full-text search</option>
              </select>
              <small>How indexed content is matched during retrieval.</small>
            </label>

            <label className="settings-checkbox-field">
              <input type="checkbox" checked={settings.preserveStructure} onChange={(event) => updateSetting('preserveStructure', event.target.checked)} />
              <span><strong>Preserve document structure</strong><small>Keep headings, code blocks, and table boundaries when chunking.</small></span>
            </label>
          </div>
        </section>

        <section className="panel settings-section settings-status-section">
          <div className="settings-status-heading">
            <SettingsSectionHeading Icon={Icon} icon="nodes" title="System Status" description="Connection health for the services powering this workspace." tone="green" />
            <span className="settings-all-healthy"><i className="status-dot green" /> All systems operational</span>
          </div>
          <div className="settings-service-grid">
            {services.map((service) => (
              <article className="settings-service-card" key={service.name}>
                <span className={`settings-service-icon ${service.tone}`}><Icon name={service.icon} size={15} /></span>
                <span className="settings-service-copy"><strong>{service.name}</strong><small>{service.detail}</small></span>
                <span className="settings-service-status"><i className="status-dot green" />{service.status}</span>
              </article>
            ))}
          </div>
          <p className="settings-status-note">Status snapshot · checked just now</p>
        </section>

        {canMintApiKey && (
          <section className="panel settings-section settings-status-section">
            <SettingsSectionHeading
              Icon={Icon}
              icon="settings"
              title="Personal API Keys"
              description="Generate a scoped X-API-Key for CLI scripts, CI jobs, or webhooks targeting this workspace."
              tone="violet"
            />
            <div className="settings-fields settings-fields-two">
              <label className="settings-field" htmlFor="new-api-key-label">
                <span>Key label</span>
                <input
                  id="new-api-key-label"
                  value={apiKeyLabel}
                  maxLength={80}
                  onChange={(event) => setApiKeyLabel(event.target.value)}
                  placeholder="e.g. local-cli or github-webhook"
                />
                <small>Stored as a SHA-256 hash; raw value is displayed once.</small>
              </label>
              <div className="settings-field" style={{ justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  disabled={apiKeyBusy}
                  onClick={handleGenerateApiKey}
                  className="quick-action primary-action"
                >
                  {apiKeyBusy ? 'Generating…' : 'Generate API key'}
                </button>
              </div>
            </div>
            {apiKeyError && (
              <div className="settings-feedback error" role="alert" style={{ marginTop: 12 }}>
                <span>{apiKeyError}</span>
              </div>
            )}
            {createdApiKey?.raw_key && (
              <div className="settings-feedback" role="status" style={{ marginTop: 12, flexWrap: 'wrap', gap: 8 }}>
                <span>
                  Copy now (shown once): <code className="font-mono">{createdApiKey.raw_key}</code>
                </span>
                <button type="button" onClick={handleCopyApiKey}>
                  {copiedKey ? 'Copied!' : 'Copy'}
                </button>
              </div>
            )}
          </section>
        )}
      </div>

      <footer className="page-footer"><span>Veridex · Workspace settings</span><span>Preferences are saved for this session</span></footer>
    </form>
  );
}

function SettingsSectionHeading({ Icon, icon, title, description, tone }) {
  return (
    <div className="settings-section-heading">
      <span className={`settings-section-icon ${tone}`}><Icon name={icon} size={16} /></span>
      <div><h2>{title}</h2><p>{description}</p></div>
    </div>
  );
}

export default SettingsScreen;
