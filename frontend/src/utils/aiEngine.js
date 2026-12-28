export const EMPTY_AI_CONFIG = {
  mode: 'platform_default',
  llm_provider: 'auto',
  gemini_model: null,
  groq_model: null,
  embedding_model: null,
  keys: {
    gemini: { configured: false, hint: null },
    groq: { configured: false, hint: null },
    embedding: { configured: false, hint: null },
  },
  updated_at: null,
};

export function normalizeAiConfigResponse(data) {
  if (!data || typeof data !== 'object') return EMPTY_AI_CONFIG;
  return {
    mode: data.mode === 'custom' ? 'custom' : 'platform_default',
    llm_provider: ['auto', 'gemini', 'groq'].includes(data.llm_provider)
      ? data.llm_provider
      : 'auto',
    gemini_model: data.gemini_model || null,
    groq_model: data.groq_model || null,
    embedding_model: data.embedding_model || null,
    keys: {
      gemini: {
        configured: Boolean(data.keys?.gemini?.configured ?? data.gemini_key_configured),
        hint: data.keys?.gemini?.hint ?? data.gemini_key_hint ?? null,
      },
      groq: {
        configured: Boolean(data.keys?.groq?.configured ?? data.groq_key_configured),
        hint: data.keys?.groq?.hint ?? data.groq_key_hint ?? null,
      },
      embedding: {
        configured: Boolean(data.keys?.embedding?.configured ?? data.embedding_key_configured),
        hint: data.keys?.embedding?.hint ?? data.embedding_key_hint ?? null,
      },
    },
    updated_at: data.updated_at ?? null,
  };
}

export function getAiEngineSummary(rawConfig) {
  const cfg = normalizeAiConfigResponse(rawConfig);
  const hasGemini = cfg.keys.gemini.configured;
  const hasGroq = cfg.keys.groq.configured;
  const hasEmbedding = cfg.keys.embedding.configured;
  const hasAnySavedKey = hasGemini || hasGroq || hasEmbedding;
  const isCustomActive = cfg.mode === 'custom' && hasAnySavedKey;

  let providerLabel = '';
  if (isCustomActive) {
    if (cfg.llm_provider === 'gemini' && hasGemini) providerLabel = 'Gemini';
    else if (cfg.llm_provider === 'groq' && hasGroq) providerLabel = 'Groq';
    else if (hasGemini && hasGroq) providerLabel = 'Gemini / Groq';
    else if (hasGemini) providerLabel = 'Gemini';
    else if (hasGroq) providerLabel = 'Groq';
    else providerLabel = 'Embedding';
  }

  const configuredModels = [
    hasGemini && cfg.gemini_model ? cfg.gemini_model : null,
    hasGroq && cfg.groq_model ? cfg.groq_model : null,
  ].filter(Boolean);

  return {
    config: cfg,
    hasAnySavedKey,
    isCustomActive,
    providerLabel,
    activeBadge: isCustomActive
      ? `Using Your Custom Key (${providerLabel})`
      : 'Using Platform Default',
    compactDetail: isCustomActive
      ? configuredModels.length > 0
        ? `${configuredModels.join(' · ')} · encrypted in PostgreSQL`
        : 'Encrypted workspace key active for queries & ingestion'
      : hasAnySavedKey
        ? 'Server defaults active · your saved key is preserved'
        : 'Server default Gemini / Groq environment',
  };
}
