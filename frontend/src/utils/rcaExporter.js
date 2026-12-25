export function buildRcaMarkdown({ query, answer, explanation, findings, citations, confidence }) {
  const sections = [
    '# Root Cause Analysis',
    `## Query\n${query}`,
    `## Generated answer\n${answer}`,
  ];

  if (explanation) sections.push(`## Explanation\n${explanation}`);
  if (findings.length) {
    sections.push(`## Key findings\n${findings.map((finding) => `- ${finding.text}`).join('\n')}`);
  }
  if (citations.length) {
    sections.push(`## Supporting evidence\n${citations.map((citation) => (
      `- **${citation.claim}** — ${citation.source}${citation.locator ? `, ${citation.locator}` : ''}\n  > ${citation.excerpt}`
    )).join('\n')}`);
  }
  if (confidence) sections.push(`## Confidence\n${confidence.label} (${Math.round(confidence.score * 100)}%)`);

  return `${sections.join('\n\n')}\n`;
}

export function downloadRcaMarkdown(markdown, filename = 'veridex-rca.md') {
  const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}