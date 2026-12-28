import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  apiClient,
  getWorkspaceAiConfig,
  resetWorkspaceAiConfig,
  testWorkspaceAiConfig,
  updateWorkspaceAiConfig,
} from '../services/apiClient.js';
import {
  EMPTY_AI_CONFIG,
  getAiEngineSummary,
  normalizeAiConfigResponse,
} from '../utils/aiEngine.js';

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

const staticServices = [
  { name: 'API', detail: 'v1 · 42ms latency', status: 'Operational', icon: 'chart', tone: 'blue' },
  { name: 'Database', detail: 'PostgreSQL · Connected', status: 'Operational', icon: 'database', tone: 'cyan' },
  { name: 'Workers', detail: '3 active · 2 queued', status: 'Operational', icon: 'nodes', tone: 'green' },
];

const GEMINI_MODEL_PRESETS = ['gemini-2.5-flash', 'gemini-2.5-pro'];
const GROQ_MODEL_PRESETS = ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'];
const EMBEDDING_MODEL_PRESETS = ['gemini-embedding-001', 'text-embedding-004'];

function EyeIcon({ open }) {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {open ? (
        <>
          <path d="M17.94 17.94A10.94 10.94 0 0 1 12 20c-7 0-11-8-11-8a21.77 21.77 0 0 1 5.06-5.94" />
          <path d="M9.9 4.24A10.94 10.94 0 0 1 12 4c7 0 11 8 11 8a21.74 21.74 0 0 1-3.16 4.19" />
          <path d="m1 1 22 22" />
          <path d="M14.12 14.12a3 3 0 1 1-4.24-4.24" />
        </>
      ) : (
        <>
          <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8Z" />
          <circle cx="12" cy="12" r="3" />
        </>
      )}
    </svg>
  );
}

function SettingsScreen({
  Icon,
  authSession = null,
  savedSettings,
  initialAiConfig = null,
  onAiConfigChange,
  onSave,
  onThemeChange,
}) {
  const [activeTab, setActiveTab] = useState('general');
  const [settings, setSettings] = useState(() => ({ ...defaultSettings, ...savedSettings }));
  const [saveMessage, setSaveMessage] = useState('');
  const [validationError, setValidationError] = useState('');
  const [apiKeyLabel, setApiKeyLabel] = useState('');
  const [apiKeyBusy, setApiKeyBusy] = useState(false);
  const [apiKeyError, setApiKeyError] = useState('');
  const [createdApiKey, setCreatedApiKey] = useState(null);
  const [copiedKey, setCopiedKey] = useState(false);

  // Per-workspace BYOK AI configuration state (never persisted to localStorage/sessionStorage)
  const [aiServerConfig, setAiServerConfig] = useState(() =>
    initialAiConfig ? normalizeAiConfigResponse(initialAiConfig) : EMPTY_AI_CONFIG,
  );
  const [aiMode, setAiMode] = useState(() =>
    initialAiConfig ? normalizeAiConfigResponse(initialAiConfig).mode : 'platform_default',
  );
  const [explicitModeChoice, setExplicitModeChoice] = useState(null);
  const [llmProvider, setLlmProvider] = useState(() =>
    initialAiConfig ? normalizeAiConfigResponse(initialAiConfig).llm_provider : 'auto',
  );
  const [geminiModel, setGeminiModel] = useState(() =>
    initialAiConfig ? normalizeAiConfigResponse(initialAiConfig).gemini_model || '' : '',
  );
  const [groqModel, setGroqModel] = useState(() =>
    initialAiConfig ? normalizeAiConfigResponse(initialAiConfig).groq_model || '' : '',
  );
  const [embeddingModel, setEmbeddingModel] = useState(() =>
    initialAiConfig ? normalizeAiConfigResponse(initialAiConfig).embedding_model || '' : '',
  );
  const [geminiKeyInput, setGeminiKeyInput] = useState('');
  const [groqKeyInput, setGroqKeyInput] = useState('');
  const [embeddingKeyInput, setEmbeddingKeyInput] = useState('');
  const [clearGeminiKey, setClearGeminiKey] = useState(false);
  const [clearGroqKey, setClearGroqKey] = useState(false);
  const [clearEmbeddingKey, setClearEmbeddingKey] = useState(false);
  const [showGeminiKey, setShowGeminiKey] = useState(false);
  const [showGroqKey, setShowGroqKey] = useState(false);
  const [showEmbeddingKey, setShowEmbeddingKey] = useState(false);
  const [showEmbeddingAdvanced, setShowEmbeddingAdvanced] = useState(() => {
    const norm = initialAiConfig ? normalizeAiConfigResponse(initialAiConfig) : EMPTY_AI_CONFIG;
    return Boolean(norm.keys.embedding.configured || norm.embedding_model);
  });
  const [aiLoadedKey, setAiLoadedKey] = useState(initialAiConfig ? '__prefetched__' : '__init__');
  const [aiWaking, setAiWaking] = useState(false);
  const [aiLoadError, setAiLoadError] = useState('');
  const [aiSaving, setAiSaving] = useState(false);
  const [aiSwitchingMode, setAiSwitchingMode] = useState(false);
  const [aiResetting, setAiResetting] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [aiFeedback, setAiFeedback] = useState(null);
  const [testingTarget, setTestingTarget] = useState('');
  const [testResult, setTestResult] = useState(null);

  const canMintApiKey = authSession?.mode === 'supabase';
  const isDemoWorkspace = authSession?.mode === 'demo';
  const activeWorkspaceId = authSession?.activeWorkspaceId || authSession?.workspace?.id || '';
  const workspaceRequestKey = activeWorkspaceId || '__default__';
  const aiLoading = !initialAiConfig && aiLoadedKey !== workspaceRequestKey;

  const engineSummary = useMemo(
    () => getAiEngineSummary(aiServerConfig),
    [aiServerConfig],
  );

  const applyServerConfig = useCallback(
    (raw) => {
      const normalized = normalizeAiConfigResponse(raw);
      setAiServerConfig(normalized);
      setAiMode(normalized.mode);
      setExplicitModeChoice(null);
      setLlmProvider(normalized.llm_provider);
      setGeminiModel(normalized.gemini_model || '');
      setGroqModel(normalized.groq_model || '');
      setEmbeddingModel(normalized.embedding_model || '');
      setGeminiKeyInput('');
      setGroqKeyInput('');
      setEmbeddingKeyInput('');
      setClearGeminiKey(false);
      setClearGroqKey(false);
      setClearEmbeddingKey(false);
      setShowGeminiKey(false);
      setShowGroqKey(false);
      setShowEmbeddingKey(false);
      setConfirmReset(false);
      if (normalized.keys.embedding.configured || normalized.embedding_model) {
        setShowEmbeddingAdvanced(true);
      }
      onAiConfigChange?.(normalized);
      return normalized;
    },
    [onAiConfigChange],
  );

  // Always refresh persisted AI config when opening Settings or switching workspaces.
  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;

    getWorkspaceAiConfig({
      signal: controller.signal,
      onRetry: () => {
        if (!cancelled) setAiWaking(true);
      },
    })
      .then((data) => {
        if (cancelled) return;
        applyServerConfig(data);
        setAiLoadError('');
        setAiFeedback(null);
        setTestResult(null);
        setAiWaking(false);
        setAiLoadedKey(workspaceRequestKey);
      })
      .catch((err) => {
        if (cancelled || err?.name === 'AbortError') return;
        setAiWaking(false);
        setAiFeedback(null);
        setTestResult(null);
        setAiLoadError(err instanceof Error ? err.message : 'Unable to load workspace AI settings.');
        setAiLoadedKey(workspaceRequestKey);
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [workspaceRequestKey, applyServerConfig]);

  // Quick non-destructive toggle: updates ONLY mode, preserving all saved encrypted keys.
  const handleQuickModeSwitch = async (nextMode) => {
    if (isDemoWorkspace || aiSwitchingMode || aiSaving || aiResetting) return;

    if (nextMode === 'custom' && !engineSummary.hasAnySavedKey) {
      setAiMode('custom');
      setExplicitModeChoice('custom');
      setActiveTab('ai-providers');
      setAiFeedback({
        tone: 'info',
        message: 'Add at least one API key below and click Save AI Settings to activate your custom key.',
      });
      return;
    }

    if (nextMode === aiServerConfig.mode) {
      setAiMode(nextMode);
      return;
    }

    setAiSwitchingMode(true);
    setAiFeedback(null);
    try {
      const updated = await updateWorkspaceAiConfig({ mode: nextMode });
      const normalized = applyServerConfig(updated);
      const nextSummary = getAiEngineSummary(normalized);
      setAiFeedback({
        tone: 'success',
        message:
          nextMode === 'platform_default'
            ? 'Switched to Platform Default. Your saved API keys remain encrypted and preserved.'
            : `${nextSummary.activeBadge} is now active.`,
      });
    } catch (err) {
      setAiFeedback({
        tone: 'error',
        message: err instanceof Error ? err.message : 'Failed to switch AI engine mode.',
      });
    } finally {
      setAiSwitchingMode(false);
    }
  };

  const handleSaveAiConfig = async () => {
    if (isDemoWorkspace || aiSaving || aiLoading) return;
    setAiSaving(true);
    setAiFeedback(null);
    setConfirmReset(false);

    const hasNewKey =
      Boolean(geminiKeyInput.trim()) ||
      Boolean(groqKeyInput.trim()) ||
      Boolean(embeddingKeyInput.trim());

    try {
      const payload = {
        llm_provider: llmProvider,
        gemini_model: geminiModel.trim(),
        groq_model: groqModel.trim(),
        embedding_model: embeddingModel.trim(),
        clear_gemini_key: clearGeminiKey,
        clear_groq_key: clearGroqKey,
        clear_embedding_key: clearEmbeddingKey,
      };
      if (geminiKeyInput.trim()) payload.gemini_api_key = geminiKeyInput.trim();
      if (groqKeyInput.trim()) payload.groq_api_key = groqKeyInput.trim();
      if (embeddingKeyInput.trim()) payload.embedding_api_key = embeddingKeyInput.trim();

      // When a new key is supplied without explicitly selecting Platform Default,
      // omit mode so the Gateway auto-activates mode = 'custom'.
      if (explicitModeChoice !== null) {
        payload.mode = explicitModeChoice;
      } else if (!hasNewKey) {
        payload.mode = aiMode;
      }

      const updated = await updateWorkspaceAiConfig(payload);
      const normalized = applyServerConfig(updated);
      const nextSummary = getAiEngineSummary(normalized);

      setAiFeedback({
        tone: 'success',
        message: nextSummary.isCustomActive
          ? `Saved & activated — ${nextSummary.activeBadge}.`
          : normalized.mode === 'platform_default' && nextSummary.hasAnySavedKey
            ? 'Settings saved. Your keys stay encrypted; switch to My Custom Key anytime to activate.'
            : 'Workspace switched to Platform Default settings.',
      });
    } catch (err) {
      setAiFeedback({
        tone: 'error',
        message: err instanceof Error ? err.message : 'Failed to save AI settings.',
      });
    } finally {
      setAiSaving(false);
    }
  };

  const handleResetAiConfig = async () => {
    if (isDemoWorkspace || aiResetting) return;
    setAiResetting(true);
    setAiFeedback(null);
    setTestResult(null);

    try {
      const reset = await resetWorkspaceAiConfig();
      applyServerConfig(reset);
      setAiFeedback({
        tone: 'success',
        message: 'Workspace reset to Platform Default. All saved BYOK keys have been wiped.',
      });
    } catch (err) {
      setAiFeedback({
        tone: 'error',
        message: err instanceof Error ? err.message : 'Failed to reset AI settings.',
      });
    } finally {
      setAiResetting(false);
      setConfirmReset(false);
    }
  };

  const handleTestConnection = async (requestedProvider) => {
    if (isDemoWorkspace || testingTarget) return;
    const provider = requestedProvider || llmProvider || 'auto';
    setTestingTarget(provider);
    setTestResult(null);
    setAiFeedback(null);

    try {
      const payload = { provider };
      if (geminiKeyInput.trim()) payload.gemini_api_key = geminiKeyInput.trim();
      if (geminiModel.trim()) payload.gemini_model = geminiModel.trim();
      if (groqKeyInput.trim()) payload.groq_api_key = groqKeyInput.trim();
      if (groqModel.trim()) payload.groq_model = groqModel.trim();
      if (embeddingKeyInput.trim()) payload.embedding_api_key = embeddingKeyInput.trim();
      if (embeddingModel.trim()) payload.embedding_model = embeddingModel.trim();

      if (provider === 'gemini' && geminiKeyInput.trim()) {
        payload.api_key = geminiKeyInput.trim();
        if (geminiModel.trim()) payload.model = geminiModel.trim();
      } else if (provider === 'groq' && groqKeyInput.trim()) {
        payload.api_key = groqKeyInput.trim();
        if (groqModel.trim()) payload.model = groqModel.trim();
      } else if (provider === 'embedding' && embeddingKeyInput.trim()) {
        payload.api_key = embeddingKeyInput.trim();
        if (embeddingModel.trim()) payload.model = embeddingModel.trim();
      }

      const result = await testWorkspaceAiConfig(payload);
      setTestResult(result);
    } catch (err) {
      setTestResult({
        ok: false,
        provider,
        latency_ms: 0,
        message: err instanceof Error ? err.message : 'Connection test failed.',
      });
    } finally {
      setTestingTarget('');
    }
  };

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

  const controlsDisabled = isDemoWorkspace || aiLoading || aiSaving || aiResetting || aiSwitchingMode;
  const geminiStatus = aiServerConfig.keys.gemini;
  const groqStatus = aiServerConfig.keys.groq;
  const embeddingStatus = aiServerConfig.keys.embedding;
  const services = [
    ...staticServices,
    {
      name: 'LLM provider',
      detail: engineSummary.isCustomActive
        ? engineSummary.activeBadge
        : 'Platform Default · Gemini 2.5 Flash',
      status: 'Operational',
      icon: 'spark',
      tone: 'violet',
    },
  ];

  return (
    <form onSubmit={saveSettings}>
      <section className="page-heading settings-page-heading">
        <div>
          <div className="eyebrow"><span /> Workspace configuration</div>
          <h1>Settings</h1>
          <p>Manage workspace defaults, retrieval behavior, and knowledge indexing.</p>
        </div>
        {activeTab === 'general' && (
          <button className="quick-action primary-action settings-save-button" type="submit">
            <Icon name="settings" size={14} /> Save changes
          </button>
        )}
      </section>

      <nav className="settings-tabs" role="tablist" aria-label="Settings sections">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'general'}
          className={`settings-tab${activeTab === 'general' ? ' is-active' : ''}`}
          onClick={() => setActiveTab('general')}
        >
          Workspace
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'ai-providers'}
          className={`settings-tab${activeTab === 'ai-providers' ? ' is-active' : ''}`}
          onClick={() => setActiveTab('ai-providers')}
        >
          AI Providers
          {engineSummary.isCustomActive && (
            <span className="settings-tab-dot" aria-label="Custom key active" />
          )}
        </button>
      </nav>

      {(saveMessage || validationError) && activeTab === 'general' && (
        <div className={`settings-feedback${validationError ? ' error' : ''}`} role={validationError ? 'alert' : 'status'}>
          <span>{validationError || saveMessage}</span>
          <button type="button" onClick={() => { setSaveMessage(''); setValidationError(''); }} aria-label="Dismiss settings message">×</button>
        </div>
      )}

      {activeTab === 'general' ? (
        <div className="settings-grid">
          {/* Compact AI Engine summary card — keeps API key inputs tucked away */}
          <section className="panel settings-section settings-ai-engine-card" aria-labelledby="ai-engine-heading">
            <div className="ai-engine-row">
              <div className="ai-engine-identity">
                <span className="settings-section-icon violet"><Icon name="spark" size={16} /></span>
                <div className="ai-engine-copy">
                  <div className="ai-engine-title-row">
                    <h2 id="ai-engine-heading">AI Engine</h2>
                    <span className={`byok-pill ${engineSummary.isCustomActive ? 'emerald' : 'neutral'}`}>
                      <i className={`status-dot ${engineSummary.isCustomActive ? 'green' : ''}`} />
                      {engineSummary.activeBadge}
                    </span>
                    {isDemoWorkspace && (
                      <span className="byok-pill amber">Read-only Demo</span>
                    )}
                  </div>
                  <p>{engineSummary.compactDetail}</p>
                </div>
              </div>

              <div className="ai-engine-controls">
                <div className="byok-segmented ai-engine-switch" role="group" aria-label="Active AI engine">
                  <button
                    type="button"
                    disabled={controlsDisabled}
                    className={!engineSummary.isCustomActive ? 'is-selected' : ''}
                    aria-pressed={!engineSummary.isCustomActive}
                    onClick={() => handleQuickModeSwitch('platform_default')}
                  >
                    Platform Default
                  </button>
                  <button
                    type="button"
                    disabled={controlsDisabled}
                    className={engineSummary.isCustomActive ? 'is-selected' : ''}
                    aria-pressed={engineSummary.isCustomActive}
                    onClick={() => handleQuickModeSwitch('custom')}
                  >
                    My Custom Key
                  </button>
                </div>
                <button
                  type="button"
                  className="byok-secondary-btn ai-engine-configure-btn"
                  onClick={() => setActiveTab('ai-providers')}
                >
                  Configure AI Keys
                </button>
              </div>
            </div>

            {aiWaking && (
              <div className="byok-banner info ai-engine-inline-banner" role="status">
                Gateway is waking from cold start — syncing your AI engine preferences…
              </div>
            )}
            {aiFeedback && (
              <div className={`byok-banner ai-engine-inline-banner ${aiFeedback.tone === 'error' ? 'error' : aiFeedback.tone === 'info' ? 'info' : 'success'}`} role={aiFeedback.tone === 'error' ? 'alert' : 'status'}>
                <span>{aiFeedback.message}</span>
                <button type="button" className="byok-banner-dismiss" onClick={() => setAiFeedback(null)} aria-label="Dismiss AI engine message">×</button>
              </div>
            )}
          </section>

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
      ) : (
        <section className="panel settings-section settings-byok-section" aria-labelledby="byok-heading">
          <div className="byok-header">
            <div className="settings-section-heading byok-heading-copy">
              <span className="settings-section-icon violet"><Icon name="spark" size={16} /></span>
              <div>
                <h2 id="byok-heading">AI Providers &amp; API Keys (BYOK)</h2>
                <p>Saving a key automatically activates custom mode for this workspace and persists across logins. Keys are encrypted at rest with AES-256-GCM and never stored in browser storage.</p>
              </div>
            </div>
            <div className="byok-header-badges">
              {isDemoWorkspace && (
                <span className="byok-pill amber">Read-only · Demo Workspace</span>
              )}
              <span className={`byok-pill ${engineSummary.isCustomActive ? 'emerald' : 'neutral'}`}>
                <i className={`status-dot ${engineSummary.isCustomActive ? 'green' : ''}`} />
                {engineSummary.activeBadge}
              </span>
            </div>
          </div>

          {isDemoWorkspace && (
            <div className="byok-banner amber" role="note">
              <strong>Demo Workspace is read-only.</strong> To protect shared visitors, saving or modifying BYOK API keys is disabled here. Sign in with your own account to configure personal provider keys.
            </div>
          )}

          {aiWaking && (
            <div className="byok-banner info" role="status">
              Gateway is waking from cold start — retrying AI settings fetch automatically…
            </div>
          )}

          {aiLoadError && (
            <div className="byok-banner error" role="alert">
              <span>{aiLoadError}</span>
            </div>
          )}

          {aiFeedback && (
            <div className={`byok-banner ${aiFeedback.tone === 'error' ? 'error' : aiFeedback.tone === 'info' ? 'info' : 'success'}`} role={aiFeedback.tone === 'error' ? 'alert' : 'status'}>
              <span>{aiFeedback.message}</span>
              <button type="button" className="byok-banner-dismiss" onClick={() => setAiFeedback(null)} aria-label="Dismiss AI settings message">×</button>
            </div>
          )}

          <div className="byok-top-controls">
            <div className="byok-control-block">
              <span className="byok-label">Active engine mode</span>
              <div className="byok-segmented" role="group" aria-label="AI configuration source">
                <button
                  type="button"
                  disabled={controlsDisabled}
                  className={aiMode === 'platform_default' ? 'is-selected' : ''}
                  aria-pressed={aiMode === 'platform_default'}
                  onClick={() => { setAiMode('platform_default'); setExplicitModeChoice('platform_default'); setAiFeedback(null); }}
                >
                  Platform Default
                </button>
                <button
                  type="button"
                  disabled={controlsDisabled}
                  className={aiMode === 'custom' ? 'is-selected' : ''}
                  aria-pressed={aiMode === 'custom'}
                  onClick={() => { setAiMode('custom'); setExplicitModeChoice('custom'); setAiFeedback(null); }}
                >
                  My Custom Key
                </button>
              </div>
              <small className="byok-help-text">
                Switching to Platform Default preserves your encrypted keys for one-click reactivation.
              </small>
            </div>

            <label className="settings-field byok-provider-select" htmlFor="byok-primary-provider">
              <span>Primary LLM Provider</span>
              <select
                id="byok-primary-provider"
                disabled={controlsDisabled}
                value={llmProvider}
                onChange={(event) => { setLlmProvider(event.target.value); setTestResult(null); }}
              >
                <option value="auto">Auto (Gemini + Groq Fallback)</option>
                <option value="gemini">Google Gemini</option>
                <option value="groq">Groq</option>
              </select>
              <small>Leave any field blank to fall back to the server environment default.</small>
            </label>
          </div>

          <div className="byok-provider-grid">
            {/* Google Gemini Provider Card */}
            <article className="byok-provider-card">
              <div className="byok-card-head">
                <div>
                  <h3>Google Gemini</h3>
                  <small>Primary reasoning, extraction &amp; default embeddings</small>
                </div>
                <div className="byok-key-state">
                  {clearGeminiKey ? (
                    <>
                      <span className="byok-pill amber">Will clear on save</span>
                      <button type="button" className="byok-link-btn" disabled={controlsDisabled} onClick={() => setClearGeminiKey(false)}>Undo</button>
                    </>
                  ) : geminiStatus.configured ? (
                    <>
                      <span className="byok-pill emerald">Configured · {geminiStatus.hint}</span>
                      <button type="button" className="byok-clear-btn" disabled={controlsDisabled} onClick={() => { setClearGeminiKey(true); setGeminiKeyInput(''); }}>Clear</button>
                    </>
                  ) : (
                    <span className="byok-pill neutral">Server default</span>
                  )}
                </div>
              </div>

              <label className="settings-field" htmlFor="byok-gemini-key">
                <span>Gemini API Key</span>
                <div className="byok-secret-wrap">
                  <input
                    id="byok-gemini-key"
                    type={showGeminiKey ? 'text' : 'password'}
                    autoComplete="new-password"
                    spellCheck={false}
                    disabled={controlsDisabled}
                    value={geminiKeyInput}
                    onChange={(event) => {
                      setGeminiKeyInput(event.target.value);
                      if (event.target.value) setClearGeminiKey(false);
                    }}
                    placeholder={geminiStatus.configured ? 'Enter new key to replace saved key' : 'AIzaSy... (blank uses server default)'}
                  />
                  <button
                    type="button"
                    className="byok-eye-btn"
                    disabled={controlsDisabled}
                    onClick={() => setShowGeminiKey((v) => !v)}
                    aria-label={showGeminiKey ? 'Hide Gemini API key' : 'Show Gemini API key'}
                  >
                    <EyeIcon open={showGeminiKey} />
                  </button>
                </div>
              </label>

              <label className="settings-field" htmlFor="byok-gemini-model">
                <span>Gemini Model</span>
                <input
                  id="byok-gemini-model"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={controlsDisabled}
                  value={geminiModel}
                  onChange={(event) => setGeminiModel(event.target.value)}
                  placeholder="Default: gemini-2.5-flash"
                />
                <div className="byok-chip-row">
                  {GEMINI_MODEL_PRESETS.map((preset) => (
                    <button
                      type="button"
                      key={preset}
                      disabled={controlsDisabled}
                      className={`byok-chip${geminiModel === preset ? ' is-selected' : ''}`}
                      onClick={() => setGeminiModel(preset)}
                    >
                      {preset}
                    </button>
                  ))}
                </div>
              </label>

              <div className="byok-card-footer">
                <button
                  type="button"
                  className="byok-test-btn"
                  disabled={isDemoWorkspace || Boolean(testingTarget) || aiLoading}
                  onClick={() => handleTestConnection('gemini')}
                >
                  {testingTarget === 'gemini' ? 'Testing…' : 'Test Gemini'}
                </button>
              </div>
            </article>

            {/* Groq Provider Card */}
            <article className="byok-provider-card">
              <div className="byok-card-head">
                <div>
                  <h3>Groq</h3>
                  <small>Ultra-fast secondary or primary LLM provider</small>
                </div>
                <div className="byok-key-state">
                  {clearGroqKey ? (
                    <>
                      <span className="byok-pill amber">Will clear on save</span>
                      <button type="button" className="byok-link-btn" disabled={controlsDisabled} onClick={() => setClearGroqKey(false)}>Undo</button>
                    </>
                  ) : groqStatus.configured ? (
                    <>
                      <span className="byok-pill emerald">Configured · {groqStatus.hint}</span>
                      <button type="button" className="byok-clear-btn" disabled={controlsDisabled} onClick={() => { setClearGroqKey(true); setGroqKeyInput(''); }}>Clear</button>
                    </>
                  ) : (
                    <span className="byok-pill neutral">Server default</span>
                  )}
                </div>
              </div>

              <label className="settings-field" htmlFor="byok-groq-key">
                <span>Groq API Key</span>
                <div className="byok-secret-wrap">
                  <input
                    id="byok-groq-key"
                    type={showGroqKey ? 'text' : 'password'}
                    autoComplete="new-password"
                    spellCheck={false}
                    disabled={controlsDisabled}
                    value={groqKeyInput}
                    onChange={(event) => {
                      setGroqKeyInput(event.target.value);
                      if (event.target.value) setClearGroqKey(false);
                    }}
                    placeholder={groqStatus.configured ? 'Enter new key to replace saved key' : 'gsk_... (blank uses server default)'}
                  />
                  <button
                    type="button"
                    className="byok-eye-btn"
                    disabled={controlsDisabled}
                    onClick={() => setShowGroqKey((v) => !v)}
                    aria-label={showGroqKey ? 'Hide Groq API key' : 'Show Groq API key'}
                  >
                    <EyeIcon open={showGroqKey} />
                  </button>
                </div>
              </label>

              <label className="settings-field" htmlFor="byok-groq-model">
                <span>Groq Model</span>
                <input
                  id="byok-groq-model"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={controlsDisabled}
                  value={groqModel}
                  onChange={(event) => setGroqModel(event.target.value)}
                  placeholder="Default: llama-3.3-70b-versatile"
                />
                <div className="byok-chip-row">
                  {GROQ_MODEL_PRESETS.map((preset) => (
                    <button
                      type="button"
                      key={preset}
                      disabled={controlsDisabled}
                      className={`byok-chip${groqModel === preset ? ' is-selected' : ''}`}
                      onClick={() => setGroqModel(preset)}
                    >
                      {preset}
                    </button>
                  ))}
                </div>
              </label>

              <div className="byok-card-footer">
                <button
                  type="button"
                  className="byok-test-btn"
                  disabled={isDemoWorkspace || Boolean(testingTarget) || aiLoading}
                  onClick={() => handleTestConnection('groq')}
                >
                  {testingTarget === 'groq' ? 'Testing…' : 'Test Groq'}
                </button>
              </div>
            </article>
          </div>

          {/* Collapsible Advanced / Separate Embedding Config */}
          <div className="byok-advanced">
            <button
              type="button"
              className="byok-advanced-toggle"
              aria-expanded={showEmbeddingAdvanced}
              onClick={() => setShowEmbeddingAdvanced((open) => !open)}
            >
              <span>
                <strong>Advanced · Separate Embedding Configuration</strong>
                <small>
                  {embeddingStatus.configured
                    ? `Dedicated key configured (${embeddingStatus.hint})`
                    : 'Optional separate Gemini key & model for ingestion embeddings (defaults to Gemini key above)'}
                </small>
              </span>
              <span className={`byok-chevron${showEmbeddingAdvanced ? ' is-open' : ''}`} aria-hidden="true">⌄</span>
            </button>

            {showEmbeddingAdvanced && (
              <div className="byok-advanced-body">
                <div className="byok-amber-note" role="note">
                  <strong>Vector dimension notice:</strong> Changing the embedding model must match the database vector dimension (768-dim). Switching to a different embedding space can degrade hybrid retrieval until existing documents are re-indexed.
                </div>
                <div className="settings-fields settings-fields-two">
                  <label className="settings-field" htmlFor="byok-embedding-key">
                    <span className="byok-inline-label">
                      <span>Embedding API Key (Optional)</span>
                      {clearEmbeddingKey ? (
                        <button type="button" className="byok-link-btn" disabled={controlsDisabled} onClick={() => setClearEmbeddingKey(false)}>Undo clear</button>
                      ) : embeddingStatus.configured ? (
                        <span className="byok-key-mini">
                          <span className="byok-pill emerald">Configured · {embeddingStatus.hint}</span>
                          <button type="button" className="byok-clear-btn" disabled={controlsDisabled} onClick={() => { setClearEmbeddingKey(true); setEmbeddingKeyInput(''); }}>Clear</button>
                        </span>
                      ) : null}
                    </span>
                    <div className="byok-secret-wrap">
                      <input
                        id="byok-embedding-key"
                        type={showEmbeddingKey ? 'text' : 'password'}
                        autoComplete="new-password"
                        spellCheck={false}
                        disabled={controlsDisabled}
                        value={embeddingKeyInput}
                        onChange={(event) => {
                          setEmbeddingKeyInput(event.target.value);
                          if (event.target.value) setClearEmbeddingKey(false);
                        }}
                        placeholder={embeddingStatus.configured ? 'Enter new key to replace saved key' : 'Defaults to Gemini API key above'}
                      />
                      <button
                        type="button"
                        className="byok-eye-btn"
                        disabled={controlsDisabled}
                        onClick={() => setShowEmbeddingKey((v) => !v)}
                        aria-label={showEmbeddingKey ? 'Hide embedding API key' : 'Show embedding API key'}
                      >
                        <EyeIcon open={showEmbeddingKey} />
                      </button>
                    </div>
                  </label>

                  <label className="settings-field" htmlFor="byok-embedding-model">
                    <span>Embedding Model</span>
                    <input
                      id="byok-embedding-model"
                      type="text"
                      autoComplete="off"
                      spellCheck={false}
                      disabled={controlsDisabled}
                      value={embeddingModel}
                      onChange={(event) => setEmbeddingModel(event.target.value)}
                      placeholder="Default: gemini-embedding-001"
                    />
                    <div className="byok-chip-row">
                      {EMBEDDING_MODEL_PRESETS.map((preset) => (
                        <button
                          type="button"
                          key={preset}
                          disabled={controlsDisabled}
                          className={`byok-chip${embeddingModel === preset ? ' is-selected' : ''}`}
                          onClick={() => setEmbeddingModel(preset)}
                        >
                          {preset}
                        </button>
                      ))}
                    </div>
                  </label>
                </div>
                <div className="byok-card-footer">
                  <button
                    type="button"
                    className="byok-test-btn"
                    disabled={isDemoWorkspace || Boolean(testingTarget) || aiLoading}
                    onClick={() => handleTestConnection('embedding')}
                  >
                    {testingTarget === 'embedding' ? 'Testing…' : 'Test Embedding'}
                  </button>
                </div>
              </div>
            )}
          </div>

          {testResult && (
            <div className={`byok-test-result ${testResult.ok ? 'is-ok' : 'is-fail'}`} role={testResult.ok ? 'status' : 'alert'}>
              <span className="byok-test-dot" />
              <div className="byok-test-copy">
                <strong>
                  {testResult.ok ? 'Connection verified' : 'Connection failed'} · {testResult.provider}
                  {typeof testResult.latency_ms === 'number' && testResult.latency_ms > 0 ? ` · ${testResult.latency_ms}ms` : ''}
                </strong>
                <span>{testResult.message}</span>
              </div>
              <button type="button" className="byok-banner-dismiss" onClick={() => setTestResult(null)} aria-label="Dismiss test result">×</button>
            </div>
          )}

          <div className="byok-actions">
            <div className="byok-actions-left">
              <button
                type="button"
                className="byok-secondary-btn"
                disabled={isDemoWorkspace || Boolean(testingTarget) || aiLoading}
                onClick={() => handleTestConnection(llmProvider)}
              >
                {testingTarget ? 'Testing connection…' : 'Test Connection'}
              </button>
              {confirmReset ? (
                <div className="byok-confirm-reset">
                  <span>Wipe all saved keys?</span>
                  <button
                    type="button"
                    className="byok-danger-btn"
                    disabled={controlsDisabled}
                    onClick={handleResetAiConfig}
                  >
                    {aiResetting ? 'Resetting…' : 'Confirm Reset'}
                  </button>
                  <button
                    type="button"
                    className="byok-link-btn"
                    disabled={aiResetting}
                    onClick={() => setConfirmReset(false)}
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="byok-reset-btn"
                  disabled={controlsDisabled}
                  onClick={() => setConfirmReset(true)}
                >
                  Reset to Platform Default
                </button>
              )}
            </div>

            <button
              type="button"
              className="quick-action primary-action byok-save-btn"
              disabled={controlsDisabled}
              onClick={handleSaveAiConfig}
            >
              {aiSaving ? 'Saving…' : 'Save AI Settings'}
            </button>
          </div>
        </section>
      )}

      <footer className="page-footer"><span>Veridex · Workspace settings</span><span>Preferences are saved for this session · BYOK AI settings are encrypted in PostgreSQL</span></footer>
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
