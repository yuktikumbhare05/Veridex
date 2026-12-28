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

test('renders all three workspace role sign-in cards and collapses manual API key by default', async () => {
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
    assert.match(darkHtml, /Core Engineering — Reviewer/);
    assert.match(darkHtml, /prod-core · Full access including restricted documents/);
    assert.match(darkHtml, /Core Engineering — Standard User/);
    assert.match(darkHtml, /prod-core · Standard workspace access/);
    assert.match(darkHtml, /Payments Ops — Reviewer/);
    assert.match(darkHtml, /payments-ops · Isolated workspace/);

    // Raw dev API keys must not appear in the primary rendered markup
    assert.doesNotMatch(darkHtml, /vx-dev-prod-core-reviewer/);
    assert.doesNotMatch(darkHtml, /vx-dev-prod-core-user/);
    assert.doesNotMatch(darkHtml, /vx-dev-payments-ops-reviewer/);

    // Secondary accordion exists and is collapsed by default
    assert.match(darkHtml, /Or sign in with a custom API key/);
    assert.match(darkHtml, /aria-expanded="false"/);
    assert.doesNotMatch(darkHtml, /id="auth-api-key"/);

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
    assert.match(lightHtml, /Core Engineering — Reviewer/);
  } finally {
    await server.close();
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

test('configures exact seeded dev keys, X-API-Key verification, and required error messages', async () => {
  const source = await fs.readFile(screenPath, 'utf8');

  assert.match(source, /vx-dev-prod-core-reviewer/);
  assert.match(source, /vx-dev-prod-core-user/);
  assert.match(source, /vx-dev-payments-ops-reviewer/);

  assert.match(source, /\/workspaces/);
  assert.match(source, /'X-API-Key': apiKey/);
  assert.match(source, /localStorage\.setItem\(API_KEY_STORAGE_KEY, apiKey\)/);

  assert.match(
    source,
    /Cannot reach Veridex Gateway\. Make sure the backend server is running\./,
  );
  assert.match(source, /Invalid or inactive API key\./);
});
