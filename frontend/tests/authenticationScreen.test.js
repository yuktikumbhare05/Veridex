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
const appPath = path.join(frontendRoot, 'src', 'App.jsx');
const vercelConfigPath = path.join(frontendRoot, 'vercel.json');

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

test('renders Forgot Password link, Reset Password view, and Set New Password recovery view', async () => {
  const server = await createServer({
    root: frontendRoot,
    logLevel: 'silent',
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
  });

  try {
    const mod = await server.ssrLoadModule('/src/screens/AuthenticationScreen.jsx');
    const AuthenticationScreen = mod.default;

    // Sign In form displays Forgot password? link next to Password label
    const signInHtml = renderToStaticMarkup(
      React.createElement(AuthenticationScreen, {
        Icon: MockIcon,
        theme: 'Dark',
        onAuthenticated: () => {},
      }),
    );
    assert.match(signInHtml, /<label[^>]*for="auth-password"[^>]*>Password<\/label>/);
    assert.match(signInHtml, /<button[^>]*>Forgot password\?<\/button>/);

    // Reset Password (forgot) view renders cleanly in Dark and Light themes
    const forgotDarkHtml = renderToStaticMarkup(
      React.createElement(AuthenticationScreen, {
        Icon: MockIcon,
        theme: 'Dark',
        initialMode: 'forgot',
        onAuthenticated: () => {},
      }),
    );
    assert.match(forgotDarkHtml, /Reset Password/);
    assert.match(forgotDarkHtml, /id="auth-reset-email"/);
    assert.match(forgotDarkHtml, /Send Reset Link/);
    assert.match(forgotDarkHtml, /Back to Sign In/);
    assert.doesNotMatch(forgotDarkHtml, /role="tablist"/);
    assert.doesNotMatch(forgotDarkHtml, /Continue with Google/);
    assert.doesNotMatch(forgotDarkHtml, /Try Demo Workspace/);

    const forgotLightHtml = renderToStaticMarkup(
      React.createElement(AuthenticationScreen, {
        Icon: MockIcon,
        theme: 'Light',
        initialMode: 'forgot',
        onAuthenticated: () => {},
      }),
    );
    assert.match(forgotLightHtml, /data-theme="Light"/);
    assert.match(forgotLightHtml, /Reset Password/);
    assert.match(forgotLightHtml, /Send Reset Link/);

    // Set New Password (recovery) view renders cleanly in Dark and Light themes
    const recoveryDarkHtml = renderToStaticMarkup(
      React.createElement(AuthenticationScreen, {
        Icon: MockIcon,
        theme: 'Dark',
        initialMode: 'recovery',
        onAuthenticated: () => {},
      }),
    );
    assert.match(recoveryDarkHtml, /Set New Password/);
    assert.match(recoveryDarkHtml, /id="auth-new-password"/);
    assert.match(recoveryDarkHtml, /id="auth-confirm-password"/);
    assert.match(recoveryDarkHtml, /Update Password/);
    assert.match(recoveryDarkHtml, /Back to Sign In/);
    assert.doesNotMatch(recoveryDarkHtml, /role="tablist"/);
    assert.doesNotMatch(recoveryDarkHtml, /Continue with Google/);
    assert.doesNotMatch(recoveryDarkHtml, /Try Demo Workspace/);

    const recoveryLightHtml = renderToStaticMarkup(
      React.createElement(AuthenticationScreen, {
        Icon: MockIcon,
        theme: 'Light',
        initialMode: 'recovery',
        onAuthenticated: () => {},
      }),
    );
    assert.match(recoveryLightHtml, /data-theme="Light"/);
    assert.match(recoveryLightHtml, /Set New Password/);
    assert.match(recoveryLightHtml, /Update Password/);
  } finally {
    await server.close();
  }
});

test('configures password recovery API calls, URL hash detection, and validation', async () => {
  const source = await fs.readFile(screenPath, 'utf8');

  assert.match(
    source,
    /supabase\.auth\.resetPasswordForEmail\([^)]*\{\s*redirectTo:\s*window\.location\.origin,?\s*\}\)/s,
  );
  assert.match(source, /event === 'PASSWORD_RECOVERY'/);
  assert.match(source, /get\('type'\) === 'recovery'/);
  assert.match(source, /supabase\.auth\.updateUser\(\{\s*password:\s*newPassword,?\s*\}\)/s);
  assert.match(source, /Passwords do not match\. Please try again\./);
  assert.match(source, /Password must be at least 8 characters long\./);
  assert.match(source, /Continue to Workspace/);
  assert.match(source, /Back to Sign In/);
  assert.match(source, /recoveryModeRef/);
});

test('getStoredAuthSession restores Supabase and Demo sessions and clears cleanly', async () => {
  const {
    clearAuthSession,
    getStoredAuthSession,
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
    assert.equal(getStoredAuthSession(), null);

    persistSupabaseSession({
      accessToken: 'jwt.recover.test',
      user: { id: 'u-42', email: 'dev@veridex.io', full_name: 'Dev User' },
      workspaces: [{ id: 'ws-42', name: 'core-eng' }],
      activeWorkspaceId: 'ws-42',
    });

    const supaSession = getStoredAuthSession();
    assert.equal(supaSession.mode, 'supabase');
    assert.equal(supaSession.accessToken, 'jwt.recover.test');
    assert.equal(supaSession.user.email, 'dev@veridex.io');
    assert.equal(supaSession.workspace.id, 'ws-42');
    assert.equal(supaSession.activeWorkspaceId, 'ws-42');

    persistApiKeySession({
      apiKey: 'vx-dev-prod-core-reviewer',
      workspace: { id: 'ws-demo', name: 'prod-core' },
      mode: 'demo',
      user: { id: 'demo', full_name: 'Demo Reviewer' },
    });

    const demoSession = getStoredAuthSession();
    assert.equal(demoSession.mode, 'demo');
    assert.equal(demoSession.apiKey, 'vx-dev-prod-core-reviewer');
    assert.equal(demoSession.workspace.name, 'prod-core');

    clearAuthSession();
    assert.equal(getStoredAuthSession(), null);
  } finally {
    globalThis.localStorage = originalLocal;
    globalThis.sessionStorage = originalSession;
  }
});

test('App.jsx syncs Workbench routes with browser history and vercel.json configures SPA rewrites', async () => {
  const [appSource, vercelRaw] = await Promise.all([
    fs.readFile(appPath, 'utf8'),
    fs.readFile(vercelConfigPath, 'utf8'),
  ]);

  assert.match(appSource, /getStoredAuthSession/);
  assert.match(appSource, /window\.history\.pushState/);
  assert.match(appSource, /window\.history\.replaceState/);
  assert.match(appSource, /window\.addEventListener\('popstate'/);
  assert.match(appSource, /event === 'PASSWORD_RECOVERY'/);
  assert.match(appSource, /'\/dashboard'/);
  assert.match(appSource, /'\/ingestion'/);
  assert.match(appSource, /'\/query'/);
  assert.match(appSource, /'\/traces'/);
  assert.match(appSource, /'\/evals'/);
  assert.match(appSource, /'\/admin'/);
  assert.match(appSource, /'\/settings'/);
  assert.match(appSource, /'\/login'/);

  const vercelConfig = JSON.parse(vercelRaw);
  assert.equal(Array.isArray(vercelConfig.rewrites), true);
  assert.equal(
    vercelConfig.rewrites.some(
      (rule) => rule.source === '/(.*)' && rule.destination === '/index.html',
    ),
    true,
  );
});
