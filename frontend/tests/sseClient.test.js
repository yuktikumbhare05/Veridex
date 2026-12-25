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

test('reads split SSE frames and preserves event payloads', async () => {
  const frames = [
    'event: answer_delta\r\ndata: {"text":"Payment "}\r\n\r\n',
    'event: citation\ndata: {"id":"log-142","claim":"Database timeout","source":"payments.log"}\n\n',
    'event: done\ndata: {}\n\n',
  ];
  const chunks = frames.flatMap((frame) => [frame.slice(0, 7), frame.slice(7)]);
  const events = [];

  await readSseStream(createStream(chunks), (event) => events.push(event));

  assert.deepEqual(events, [
    { event: 'answer_delta', data: { text: 'Payment ' } },
    { event: 'citation', data: { id: 'log-142', claim: 'Database timeout', source: 'payments.log' } },
    { event: 'done', data: {} },
  ]);
});

test('sends query configuration and rejects non-SSE responses', async () => {
  const originalFetch = globalThis.fetch;
  let request;
  globalThis.fetch = async (url, options) => {
    request = { url, options };
    return new Response('not an event stream', {
      headers: { 'content-type': 'text/plain' },
    });
  };

  try {
    await assert.rejects(
      streamQuery({ query: 'Why did the payment service fail?', as_of: null }, () => {}),
      /did not return a Server-Sent Events stream/,
    );
    assert.equal(request.url, '/api/query/stream');
    assert.equal(request.options.method, 'POST');
    assert.equal(request.options.headers.Accept, 'text/event-stream');
    assert.deepEqual(JSON.parse(request.options.body), {
      query: 'Why did the payment service fail?',
      as_of: null,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
