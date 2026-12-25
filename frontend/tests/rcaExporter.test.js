import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRcaMarkdown } from '../src/utils/rcaExporter.js';

test('builds an RCA report with findings, citations, and supported confidence', () => {
  const report = buildRcaMarkdown({
    query: 'Why did payments fail?',
    answer: 'The connection pool was exhausted.',
    explanation: 'The deployment increased database demand.',
    findings: [{ text: 'The pool timed out first.' }],
    citations: [{
      claim: 'Database timeout increased',
      source: 'payments.log',
      locator: 'line 142',
      excerpt: 'connection pool acquisition timed out',
    }],
    confidence: { score: 0.91, label: 'High' },
  });

  assert.match(report, /# Root Cause Analysis/);
  assert.match(report, /## Key findings\n- The pool timed out first\./);
  assert.match(report, /payments\.log, line 142/);
  assert.match(report, /High \(91%\)/);
});
