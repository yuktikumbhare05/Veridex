import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { getAiEngineSummary } from '../src/utils/aiEngine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');
const appPath = path.join(frontendRoot, 'src', 'App.jsx');

function MockIcon({ name, size = 18 }) {
  return React.createElement('svg', { 'data-icon': name, width: size, height: size });
}

test('getAiEngineSummary derives active label accurately from persisted config', () => {
  const empty = getAiEngineSummary(null);
  assert.equal(empty.isCustomActive, false);
  assert.equal(empty.hasAnySavedKey, false);
  assert.equal(empty.activeBadge, 'Using Platform Default');

  // custom mode with zero saved keys still reports Platform Default
  const customWithoutKeys = getAiEngineSummary({ mode: 'custom', llm_provider: 'auto' });
  assert.equal(customWithoutKeys.isCustomActive, false);
  assert.equal(customWithoutKeys.activeBadge, 'Using Platform Default');

  // custom mode with saved Gemini key activates immediately
  const customGemini = getAiEngineSummary({
    mode: 'custom',
    llm_provider: 'auto',
    gemini_model: 'gemini-2.5-pro',
    keys: {
      gemini: { configured: true, hint: 'AIza••••3f9a' },
      groq: { configured: false, hint: null },
      embedding: { configured: false, hint: null },
    },
  });
  assert.equal(customGemini.isCustomActive, true);
  assert.equal(customGemini.activeBadge, 'Using Your Custom Key (Gemini)');
  assert.match(customGemini.compactDetail, /gemini-2\.5-pro/);

  // platform_default with saved keys preserves hasAnySavedKey while reporting Platform Default
  const pausedWithKeys = getAiEngineSummary({
    mode: 'platform_default',
    llm_provider: 'groq',
    keys: {
      gemini: { configured: false, hint: null },
      groq: { configured: true, hint: 'gsk_••••9x2z' },
      embedding: { configured: false, hint: null },
    },
  });
  assert.equal(pausedWithKeys.isCustomActive, false);
  assert.equal(pausedWithKeys.hasAnySavedKey, true);
  assert.equal(pausedWithKeys.activeBadge, 'Using Platform Default');
  assert.match(pausedWithKeys.compactDetail, /preserved/);
});

test('SettingsScreen shows compact AI Engine card by default and tucks key inputs into AI Providers tab', async () => {
  const server = await createServer({
    root: frontendRoot,
    logLevel: 'silent',
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
  });

  try {
    const mod = await server.ssrLoadModule('/src/screens/SettingsScreen.jsx');
    const SettingsScreen = mod.default;

    const defaultHtml = renderToStaticMarkup(
      React.createElement(SettingsScreen, {
        Icon: MockIcon,
        authSession: { mode: 'supabase', activeWorkspaceId: 'ws-1' },
        savedSettings: {},
        initialAiConfig: {
          mode: 'platform_default',
          llm_provider: 'auto',
          keys: {
            gemini: { configured: false, hint: null },
            groq: { configured: false, hint: null },
            embedding: { configured: false, hint: null },
          },
        },
        onSave: () => {},
        onThemeChange: () => {},
      }),
    );

    // Compact summary card + tabs + quick switcher + Configure AI Keys button are shown
    assert.match(defaultHtml, /role="tablist"/);
    assert.match(defaultHtml, /AI Providers/);
    assert.match(defaultHtml, /AI Engine/);
    assert.match(defaultHtml, /Using Platform Default/);
    assert.match(defaultHtml, /Platform Default/);
    assert.match(defaultHtml, /My Custom Key/);
    assert.match(defaultHtml, /Configure AI Keys/);

    // Full API key input fields must NOT be visible on the main Workspace tab
    assert.doesNotMatch(defaultHtml, /id="byok-gemini-key"/);
    assert.doesNotMatch(defaultHtml, /id="byok-groq-key"/);
    assert.doesNotMatch(defaultHtml, /id="byok-embedding-key"/);

    // Persisted custom config immediately renders active custom key badge
    const customHtml = renderToStaticMarkup(
      React.createElement(SettingsScreen, {
        Icon: MockIcon,
        authSession: { mode: 'supabase', activeWorkspaceId: 'ws-1' },
        savedSettings: {},
        initialAiConfig: {
          mode: 'custom',
          llm_provider: 'gemini',
          gemini_model: 'gemini-2.5-pro',
          keys: {
            gemini: { configured: true, hint: 'AIza••••3f9a' },
            groq: { configured: false, hint: null },
            embedding: { configured: false, hint: null },
          },
        },
        onSave: () => {},
        onThemeChange: () => {},
      }),
    );
    assert.match(customHtml, /Using Your Custom Key \(Gemini\)/);
    assert.doesNotMatch(customHtml, /id="byok-gemini-key"/);
  } finally {
    await server.close();
  }
});

test('App.jsx fetches persisted AI config on login/reload and wires it into SettingsScreen', async () => {
  const appSource = await fs.readFile(appPath, 'utf8');
  assert.match(appSource, /getWorkspaceAiConfig/);
  assert.match(appSource, /initialAiConfig=\{workspaceAiConfig\}/);
  assert.match(appSource, /onAiConfigChange=\{handleAiConfigChange\}/);
  assert.doesNotMatch(appSource, /byok-gemini-key/);
});
