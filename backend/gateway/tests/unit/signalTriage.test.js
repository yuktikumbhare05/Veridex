import { describe, it, expect } from 'vitest';
import { triageSignal, collapseDuplicateLines } from '../../src/services/signalTriage.service.js';

describe('signalTriage.service — Red-Line #6 Noise Triage', () => {
  it('drops empty and whitespace-only payloads', () => {
    expect(triageSignal('').dropped).toBe(true);
    expect(triageSignal('').reason).toBe('EMPTY_PAYLOAD');
    expect(triageSignal('   \n\t  ').dropped).toBe(true);
    expect(triageSignal('   \n\t  ').reason).toBe('EMPTY_PAYLOAD');
  });

  it('drops LGTM and ack-only webhook chatter', () => {
    const noisyInputs = ['LGTM', 'lgtm!', 'SGTM.', 'Thanks!', '+1', 'ack', 'Looks good to me!', 'Ship it!'];
    for (const input of noisyInputs) {
      const res = triageSignal(input);
      expect(res.dropped, `expected "${input}" to be dropped`).toBe(true);
      expect(res.reason).toBe('LOW_SIGNAL_ACK');
      expect(res.cleanedText).toBe('');
      expect(res.cleanedChars).toBe(0);
    }
  });

  it('drops short (< 20 char) bot pings and single-line chatter', () => {
    const shortPings = ['@deploybot ok', '[bot] ping', 'ci ping started', 'heartbeat 123', 'short msg here'];
    for (const ping of shortPings) {
      expect(ping.length).toBeLessThan(20);
      const res = triageSignal(ping);
      expect(res.dropped, `expected "${ping}" to be dropped`).toBe(true);
      expect(res.reason).toBe('SHORT_BOT_PING');
    }
  });

  it('collapses consecutive repeated Healthcheck 200 OK lines to [repeated Nx]', () => {
    const raw = [
      '2026-04-10T12:00:01Z GET /health 200 OK',
      '2026-04-10T12:00:02Z GET /health 200 OK',
      '2026-04-10T12:00:03Z GET /health 200 OK',
      '2026-04-10T12:00:04Z ERROR PgBouncer pool exhausted on prod-core',
    ].join('\n');

    const res = triageSignal(raw);
    expect(res.dropped).toBe(false);
    expect(res.collapsedLines).toBe(2);
    expect(res.cleanedText).toContain('GET /health 200 OK [repeated 3x]');
    expect(res.cleanedText).toContain('ERROR PgBouncer pool exhausted on prod-core');
    expect(res.cleanedChars).toBeLessThan(res.originalChars);
  });

  it('preserves meaningful multi-line incident logs intact', () => {
    const incident = [
      '2026-04-10T14:22:10Z ERROR PaymentsAPI failed to acquire RedisPool connection',
      '2026-04-10T14:22:11Z WARN Retry budget exhausted after 3 attempts (latency 2480ms)',
      '2026-04-10T14:22:12Z INFO Failover initiated to secondary read replica',
    ].join('\n');

    const res = triageSignal(incident);
    expect(res.dropped).toBe(false);
    expect(res.reason).toBeNull();
    expect(res.collapsedLines).toBe(0);
    expect(res.cleanedText).toBe(incident);
    expect(res.originalChars).toBe(incident.length);
    expect(res.cleanedChars).toBe(incident.length);
  });

  it('does not collapse identical lines separated by a different log line', () => {
    const text = [
      'INFO starting worker task',
      'ERROR transient timeout',
      'INFO starting worker task',
    ].join('\n');

    const res = collapseDuplicateLines(text);
    expect(res.collapsedLines).toBe(0);
    expect(res.text).toBe(text);
  });

  it('drops JSON bot-ping spam webhook payloads', () => {
    const jsonSpam = JSON.stringify({
      events: [
        { author: 'ci-bot', message: 'LGTM' },
        { author: 'deploy-bot', message: 'ping' },
        { author: 'review-bot', message: 'sgtm' },
      ],
    });
    const res = triageSignal(jsonSpam);
    expect(res.dropped).toBe(true);
    expect(res.reason).toBe('JSON_BOT_SPAM');
  });
});
