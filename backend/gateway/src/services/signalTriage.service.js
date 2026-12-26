import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const constants = JSON.parse(
  readFileSync(resolve(__dirname, '../../../../contracts/constants.json'), 'utf8')
);

const MIN_CHARS = constants.ingestion.signal_triage_min_chars ?? 20;
const DROP_EXACT_SET = new Set(
  (constants.ingestion.signal_triage_drop_exact ?? [
    'lgtm',
    'ok',
    'ack',
    'thanks',
    'thank you',
    '+1',
    'approved',
    'ping',
    'pong',
    'nice',
    'sgtm',
  ]).map((item) => String(item).trim().toLowerCase())
);

const ACK_ONLY_PATTERN =
  /^(?:lgtm|sgtm|ok(?:ay)?|ack|approved?|thanks?(?:\s+you)?|\+1|👍|👌|✅|ping|pong|nice|done|noted|ship\s+it|looks\s+good(?:\s+to\s+me)?|sounds\s+good(?:\s+to\s+me)?|bump|following|up)[!.?\s]*$/i;

const BOT_PING_PREFIX_PATTERN = /^(?:@?\w*bot\b|\[bot\]|build\s+started|ci\s+ping|heartbeat)\b/i;

function isJsonBotSpam(text) {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return false;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return false;
  }

  let events = [];
  if (Array.isArray(parsed)) {
    events = parsed.filter((item) => item && typeof item === 'object');
  } else if (parsed && typeof parsed === 'object' && Array.isArray(parsed.events)) {
    events = parsed.events.filter((item) => item && typeof item === 'object');
  } else if (parsed && typeof parsed === 'object' && typeof parsed.message === 'string') {
    events = [parsed];
  } else {
    return false;
  }

  if (events.length === 0) return false;
  return events.every((evt) => {
    const author = String(evt.author || evt.sender || evt.user || '').toLowerCase();
    const msg = String(evt.message || evt.text || evt.body || '').trim();
    const normMsg = msg.toLowerCase().replace(/[.!?]+$/g, '').trim();
    const isBot = author.includes('bot') || BOT_PING_PREFIX_PATTERN.test(author);
    const isNoiseMsg =
      DROP_EXACT_SET.has(normMsg) || ACK_ONLY_PATTERN.test(msg) || msg.length < MIN_CHARS;
    return isBot && isNoiseMsg;
  });
}

/**
 * Strip leading ISO/syslog timestamps only for duplicate comparison so consecutive
 * repeated log lines with ticking timestamps still collapse cleanly.
 */
function normalizeForDedup(line) {
  return line
    .trim()
    .replace(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\s+/, '')
    .replace(/\s+/g, ' ');
}

/**
 * Collapse consecutive identical log lines into `<line> [repeated Nx]`.
 */
export function collapseDuplicateLines(text) {
  const lines = text.split(/\r?\n/);
  const output = [];
  let collapsedLines = 0;

  let i = 0;
  while (i < lines.length) {
    const current = lines[i];
    const currentTrimmed = current.trim();
    const currentKey = normalizeForDedup(current);

    if (currentTrimmed.length === 0) {
      output.push('');
      i += 1;
      continue;
    }

    let runCount = 1;
    while (i + runCount < lines.length) {
      const nextLine = lines[i + runCount];
      if (nextLine.trim().length === 0) break;
      if (normalizeForDedup(nextLine) !== currentKey) break;
      runCount += 1;
    }

    if (runCount > 1) {
      output.push(`${current} [repeated ${runCount}x]`);
      collapsedLines += runCount - 1;
    } else {
      output.push(current);
    }

    i += runCount;
  }

  return {
    text: output.join('\n').trim(),
    collapsedLines,
  };
}

/**
 * Deterministic Red-Line #6 Signal Triage (Noise Filter) run before ingestion job persistence.
 *
 * Returns:
 * { dropped, reason, cleanedText, collapsedLines, originalChars, cleanedChars }
 */
export function triageSignal(rawInput) {
  const original = typeof rawInput === 'string' ? rawInput : '';
  const originalChars = original.length;
  const trimmed = original.trim();

  if (trimmed.length === 0) {
    return {
      dropped: true,
      reason: 'EMPTY_PAYLOAD',
      cleanedText: '',
      collapsedLines: 0,
      originalChars,
      cleanedChars: 0,
    };
  }

  const normalized = trimmed.toLowerCase().replace(/[.!?]+$/g, '').trim();

  if (DROP_EXACT_SET.has(normalized) || ACK_ONLY_PATTERN.test(trimmed)) {
    return {
      dropped: true,
      reason: 'LOW_SIGNAL_ACK',
      cleanedText: '',
      collapsedLines: 0,
      originalChars,
      cleanedChars: 0,
    };
  }

  if (isJsonBotSpam(trimmed)) {
    return {
      dropped: true,
      reason: 'JSON_BOT_SPAM',
      cleanedText: '',
      collapsedLines: 0,
      originalChars,
      cleanedChars: 0,
    };
  }

  if (trimmed.length < MIN_CHARS && (BOT_PING_PREFIX_PATTERN.test(trimmed) || !/\n/.test(trimmed))) {
    return {
      dropped: true,
      reason: 'SHORT_BOT_PING',
      cleanedText: '',
      collapsedLines: 0,
      originalChars,
      cleanedChars: 0,
    };
  }

  const { text: cleanedText, collapsedLines } = collapseDuplicateLines(trimmed);
  const cleanedChars = cleanedText.length;

  if (cleanedChars === 0) {
    return {
      dropped: true,
      reason: 'EMPTY_AFTER_TRIAGE',
      cleanedText: '',
      collapsedLines,
      originalChars,
      cleanedChars: 0,
    };
  }

  return {
    dropped: false,
    reason: null,
    cleanedText,
    collapsedLines,
    originalChars,
    cleanedChars,
  };
}
