import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');
const screenPath = path.join(frontendRoot, 'src', 'screens', 'AuthenticationScreen.jsx');

function MockIcon({ name, size = 18 }) {
  return React.createElement('svg', { 'data-icon': name, width: size, height: size });
}

test('renders Sign In / Create Account tabs, Google OAuth, Try Demo Workspace, and collapses fallback drawer', async () => {
  const server = await createServer({
    root: frontendRoot,
    logLevel: 'silent',
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
  });

  try {
    const mod = await server.ssrLoadModule('/src/screens/AuthenticationScreen.jsx');
    const AuthenticationScreen = mod.default;
    assert.equal(typeof AuthenticationScreen, 'function');

    const darkHtml = renderToStaticMarkup(
      React.createElement(AuthenticationScreen, {
        Icon: MockIcon,
        theme: 'Dark',
        onAuthenticated: () => {},
      }),
    );

    assert.match(darkHtml, /data-theme="Dark"/);
    assert.match(darkHtml, /Welcome back/);
    assert.match(darkHtml, /role="tab"[^>]*>Sign In</);
    assert.match(darkHtml, /role="tab"[^>]*>Create Account</);
    assert.match(darkHtml, /Continue with Google/);
    assert.match(darkHtml, /id="auth-email"/);
    assert.match(darkHtml, /id="auth-password"/);

    // Subtle mentor/visitor demo option is visible right below the form
    assert.match(darkHtml, /Try Demo Workspace/);

    // Secondary collapsible drawer is collapsed by default
    assert.match(darkHtml, /Explore Demo Workspace \/ Custom API Key/);
    assert.match(darkHtml, /aria-expanded="false"/);
    assert.doesNotMatch(darkHtml, /id="auth-api-key"/);

    // Raw dev API keys must not appear in the primary rendered markup
    assert.doesNotMatch(darkHtml, /vx-dev-prod-core-reviewer/);
    assert.doesNotMatch(darkHtml, /vx-dev-prod-core-user/);
    assert.doesNotMatch(darkHtml, /vx-dev-payments-ops-reviewer/);

    // Gateway status bar starts in waking state before mount pre-warm resolves
    assert.match(darkHtml, /Waking up cloud gateway \(cold start, ~30s\)\.\.\./);

    // Light theme renders cleanly as well
    const lightHtml = renderToStaticMarkup(
      React.createElement(AuthenticationScreen, {
        Icon: MockIcon,
        theme: 'Light',
        onAuthenticated: () => {},
      }),
    );
    assert.match(lightHtml, /data-theme="Light"/);
    assert.match(lightHtml, /Continue with Google/);
    assert.match(lightHtml, /Try Demo Workspace/);
  } finally {
    await server.close();
  }
});

test('apiClient buildHeaders supports both Supabase Bearer + X-Workspace-Id and X-API-Key modes', async () => {
  const {
    buildHeaders,
    clearAuthSession,
    persistApiKeySession,
    persistSupabaseSession,
  } = await import('../src/services/apiClient.js');

  const store = new Map();
  const originalLocal = globalThis.localStorage;
  const originalSession = globalThis.sessionStorage;

  const mockStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };

  globalThis.localStorage = mockStorage;
  globalThis.sessionStorage = new Proxy(
    {},
    {
      get: (_t, prop) => {
        if (prop === 'getItem') return () => null;
        if (prop === 'setItem') return () => {};
        if (prop === 'removeItem') return () => {};
        return undefined;
      },
    },
  );

  try {
    clearAuthSession();

    // Supabase mode sends Authorization Bearer + X-Workspace-Id
    persistSupabaseSession({
      accessToken: 'jwt.header.sig',
      user: { id: 'u1', email: 'a@b.com' },
      workspaces: [{ id: 'ws-1', name: 'ws-a1b2c3d4', role: 'reviewer' }],
      activeWorkspaceId: 'ws-1',
    });

    const supaHeaders = buildHeaders({ body: { query: 'hi' } });
    assert.equal(supaHeaders.Authorization, 'Bearer jwt.header.sig');
    assert.equal(supaHeaders['X-Workspace-Id'], 'ws-1');
    assert.equal(supaHeaders['X-API-Key'], undefined);

    // Explicit apiKey overrides stored Supabase session
    const explicitKeyHeaders = buildHeaders({ apiKey: 'vdx_override' });
    assert.equal(explicitKeyHeaders['X-API-Key'], 'vdx_override');
    assert.equal(explicitKeyHeaders.Authorization, undefined);

    // Demo / API key mode sends X-API-Key without Bearer token
    persistApiKeySession({
      apiKey: 'vx-dev-prod-core-reviewer',
      workspace: { id: 'ws-demo', name: 'prod-core' },
      mode: 'demo',
    });

    const demoHeaders = buildHeaders();
    assert.equal(demoHeaders['X-API-Key'], 'vx-dev-prod-core-reviewer');
    assert.equal(demoHeaders.Authorization, undefined);

    clearAuthSession();
    const emptyHeaders = buildHeaders();
    assert.equal(emptyHeaders.Authorization, undefined);
  } finally {
    globalThis.localStorage = originalLocal;
    globalThis.sessionStorage = originalSession;
  }
});

test('prewarmGateway and retryOnColdStart handle cold starts and fail fast on 401/403', async () => {
  const { prewarmGateway, retryOnColdStart } = await import('../src/services/apiClient.js');

  const originalFetch = globalThis.fetch;
  try {
    let healthCalls = 0;
    globalThis.fetch = async (url) => {
      assert.match(String(url), /\/health$/);
      healthCalls += 1;
      if (healthCalls === 1) {
        return new Response('Bad Gateway', { status: 502 });
      }
      return new Response(JSON.stringify({ status: 'ok', gateway: 'ok' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    let wakingSignals = 0;
    const warmResult = await prewarmGateway({
      retryIntervalMs: 10,
      maxWaitMs: 500,
      onWaking: () => {
        wakingSignals += 1;
      },
    });
    assert.equal(warmResult.ok, true);
    assert.equal(healthCalls, 2);
    assert.equal(wakingSignals, 1);

    let attempts = 0;
    let retries = 0;
    const success = await retryOnColdStart(
      async () => {
        attempts += 1;
        if (attempts < 3) {
          const err = new Error('Gateway waking');
          err.status = 503;
          err.retryable = true;
          throw err;
        }
        return 'ok';
      },
      {
        retryIntervalMs: 10,
        maxWaitMs: 500,
        onRetry: () => {
          retries += 1;
        },
      },
    );
    assert.equal(success, 'ok');
    assert.equal(attempts, 3);
    assert.equal(retries, 2);

    let authAttempts = 0;
    await assert.rejects(
      () =>
        retryOnColdStart(
          async () => {
            authAttempts += 1;
            const err = new Error('Invalid or inactive API key.');
            err.status = 401;
            err.retryable = false;
            throw err;
          },
          { retryIntervalMs: 10, maxWaitMs: 500 },
        ),
      /Invalid or inactive API key\./,
    );
    assert.equal(authAttempts, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('configures Supabase OAuth, email/password auth, workspace bootstrap, and seeded demo fallback', async () => {
  const source = await fs.readFile(screenPath, 'utf8');

  assert.match(source, /supabase\.auth\.signInWithOAuth/);
  assert.match(source, /provider:\s*'google'/);
  assert.match(source, /supabase\.auth\.signInWithPassword/);
  assert.match(source, /supabase\.auth\.signUp/);
  assert.match(source, /supabase\.auth\.onAuthStateChange/);
  assert.match(source, /bootstrapAuthSession/);
  assert.match(source, /persistSupabaseSession/);
  assert.match(source, /persistApiKeySession/);

  assert.match(source, /vx-dev-prod-core-reviewer/);
  assert.match(source, /vx-dev-prod-core-user/);
  assert.match(source, /vx-dev-payments-ops-reviewer/);
  assert.match(source, /\/workspaces/);
  assert.match(source, /'X-API-Key': apiKey/);
  assert.match(
    source,
    /Cannot reach Veridex Gateway\. Make sure the backend server is running\./,
  );
  assert.match(source, /Invalid or inactive API key\./);
});
