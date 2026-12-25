import { buildHeaders, getApiBaseUrl, parseErrorResponse } from './apiClient.js';

export function getQueryStreamEndpoint() {
  return `${getApiBaseUrl()}/query`;
}

function parseEventBlock(block) {
  let event = 'message';
  let id;
  const dataLines = [];

  for (const line of block.split(/\r\n|\r|\n/)) {
    if (!line || line.startsWith(':')) continue;
    const separator = line.indexOf(':');
    const field = separator === -1 ? line : line.slice(0, separator);
    const value = separator === -1 ? '' : line.slice(separator + 1).replace(/^ /, '');
    if (field === 'event') event = value;
    if (field === 'id') id = value;
    if (field === 'data') dataLines.push(value);
  }

  if (!dataLines.length) return null;
  const rawData = dataLines.join('\n');
  let data;
  try {
    data = JSON.parse(rawData);
  } catch {
    if (event !== 'token') {
      throw new Error(`Invalid JSON in the "${event}" query stream event.`);
    }
    data = { delta: rawData };
  }

  if (event === 'message' && typeof data?.type === 'string') event = data.type;
  return id !== undefined ? { id, event, data } : { event, data };
}

export async function readSseStream(stream, onEvent) {
  if (!stream) throw new Error('The query response did not include a stream.');

  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const dispatchNextBlock = () => {
    const match = /\r\n\r\n|\n\n|\r\r/.exec(buffer);
    if (!match) return false;
    const block = buffer.slice(0, match.index);
    buffer = buffer.slice(match.index + match[0].length);
    const parsed = parseEventBlock(block);
    if (parsed) onEvent(parsed);
    return true;
  };

  try {
    let finished = false;
    while (!finished) {
      const result = await reader.read();
      finished = result.done;
      buffer += decoder.decode(result.value, { stream: !finished });
      while (dispatchNextBlock()) {
        // Consume each complete SSE frame before reading more bytes.
      }
    }

    if (buffer.trim()) {
      const parsed = parseEventBlock(buffer);
      if (parsed) onEvent(parsed);
    }
  } finally {
    reader.releaseLock();
  }
}

export async function streamQuery(payload, onEvent, signal) {
  const response = await fetch(getQueryStreamEndpoint(), {
    method: 'POST',
    headers: buildHeaders({
      headers: {
        Accept: 'text/event-stream',
        'Content-Type': 'application/json',
      },
      body: payload,
    }),
    body: JSON.stringify(payload),
    signal,
  });

  if (!response.ok) {
    throw await parseErrorResponse(response);
  }

  const contentType = response.headers.get('content-type') || '';
  if (!contentType.toLowerCase().includes('text/event-stream')) {
    throw new Error('The query service did not return a Server-Sent Events stream.');
  }

  await readSseStream(response.body, onEvent);
}
