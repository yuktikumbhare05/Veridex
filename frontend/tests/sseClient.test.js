import assert from 'node:assert/strict';
import test from 'node:test';
import { readSseStream, streamQuery } from '../src/services/sseClient.js';

function createStream(chunks) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

test('reads split contract SSE frames (status, token, citation, warning, done)', async () => {
  const frames = [
    'event: status\ndata: {"phase":"retrieving","step":1,"tier":"TIER_1_RERANKED"}\n\n',
    'event: token\r\ndata: {"delta":"Payment "}\r\n\r\n',
    'event: citation\ndata: {"type":"chunk","id":"11111111-1111-4111-8111-111111111111","verified":true,"source_uri":"payments.log","snippet":"timeout"}\n\n',
    'event: warning\ndata: {"code":"LOW_TEMPORAL_CONFIDENCE","message":"Missing event timestamp"}\n\n',
    'event: done\ndata: {"status":"completed","trace_id":"22222222-2222-4222-8222-222222222222","latency_ms":420}\n\n',
  ];
  const chunks = frames.flatMap((frame) => [frame.slice(0, 7), frame.slice(7)]);
  const events = [];

  await readSseStream(createStream(chunks), (event) => events.push(event));

  assert.deepEqual(events, [
    { event: 'status', data: { phase: 'retrieving', step: 1, tier: 'TIER_1_RERANKED' } },
    { event: 'token', data: { delta: 'Payment ' } },
    {
      event: 'citation',
      data: {
        type: 'chunk',
        id: '11111111-1111-4111-8111-111111111111',
        verified: true,
        source_uri: 'payments.log',
        snippet: 'timeout',
      },
    },
    { event: 'warning', data: { code: 'LOW_TEMPORAL_CONFIDENCE', message: 'Missing event timestamp' } },
    {
      event: 'done',
      data: {
        status: 'completed',
        trace_id: '22222222-2222-4222-8222-222222222222',
        latency_ms: 420,
      },
    },
  ]);
});

test('falls back to { delta } only for non-JSON token events', async () => {
  const events = [];
  await readSseStream(
    createStream(['event: token\ndata: raw-chunk\n\n']),
    (event) => events.push(event),
  );
  assert.deepEqual(events, [{ event: 'token', data: { delta: 'raw-chunk' } }]);

  await assert.rejects(
    readSseStream(createStream(['event: status\ndata: not-json\n\n']), () => {}),
    /Invalid JSON in the "status" query stream event/,
  );
});

test('posts to /api/v1/query with X-API-Key header and rejects non-SSE responses', async () => {
  const originalFetch = globalThis.fetch;
  const originalStorage = globalThis.localStorage;
  let request;

  globalThis.localStorage = {
    getItem: (key) => (key === 'veridex_api_key' ? 'vx-test-key' : null),
    setItem: () => {},
    removeItem: () => {},
  };
  globalThis.fetch = async (url, options) => {
    request = { url, options };
    return new Response('not an event stream', {
      headers: { 'content-type': 'text/plain' },
    });
  };

  try {
    await assert.rejects(
      streamQuery({ query: 'Why did the payment service fail?' }, () => {}),
      /did not return a Server-Sent Events stream/,
    );
    assert.equal(request.url, 'http://localhost:4000/api/v1/query');
    assert.equal(request.options.method, 'POST');
    assert.equal(request.options.headers.Accept, 'text/event-stream');
    assert.equal(request.options.headers['X-API-Key'], 'vx-test-key');
    assert.deepEqual(JSON.parse(request.options.body), {
      query: 'Why did the payment service fail?',
    });
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.localStorage = originalStorage;
  }
});
