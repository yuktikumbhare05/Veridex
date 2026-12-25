import { useState } from 'react';

const evaluationRuns = [
  {
    id: 'eval-042',
    date: 'Dec 25, 2026 · 10:00',
    total: 248,
    passed: 231,
    failed: 17,
    accuracy: 93.1,
    retrieval: 94.8,
    latency: 1.42,
    cost: 0.0068,
    model: 'Gemini 2.5 Flash',
    config: 'Hybrid retrieval v3',
  },
  {
    id: 'eval-041',
    date: 'Dec 24, 2026 · 16:42',
    total: 240,
    passed: 219,
    failed: 21,
    accuracy: 91.2,
    retrieval: 92.1,
    latency: 1.66,
    cost: 0.0075,
    model: 'Gemini 2.0 Flash',
    config: 'Hybrid retrieval v2',
  },
  {
    id: 'eval-040',
    date: 'Dec 22, 2026 · 09:18',
    total: 220,
    passed: 195,
    failed: 25,
    accuracy: 88.6,
    retrieval: 90.3,
    latency: 1.78,
    cost: 0.0081,
    model: 'Gemini 2.0 Flash',
    config: 'Dense retrieval v2',
  },
];

const goldenCases = [
  {
    id: 'database-outage',
    name: 'Database outage',
    query: 'Why did the database become unavailable during the incident?',
    expected: 'Identify connection pool exhaustion as the root cause.',
    actual: 'Connection pool exhaustion caused new database requests to time out.',
    status: 'Pass',
    duration: '1.18s',
  },
  {
    id: 'api-timeout',
    name: 'API timeout',
    query: 'Which service caused the elevated API timeout rate?',
    expected: 'Identify the notifications service and cite its timeout logs.',
    actual: 'The user-session service was identified as the source of the timeouts.',
    status: 'Fail',
    duration: '1.74s',
    missingEvidence: 'No indexed trace spans connect the notifications service to the affected API requests.',
    failureReason: 'The answer selected a similarly named user-session incident and did not retrieve the expected notifications-service traces.',
  },
  {
    id: 'deployment-regression',
    name: 'Deployment regression',
    query: 'What changed in the deployment that caused the regression?',
    expected: 'Cite the connection-pool configuration introduced in release 2.8.1.',
    actual: 'Release 2.8.1 reduced the connection-pool limit, matching the regression window.',
    status: 'Pass',
    duration: '2.06s',
  },
  {
    id: 'auth-fallback',
    name: 'Auth fallback',
    query: 'Why did authentication fall back to cached signing keys?',
    expected: 'Explain the stale JWKS cache and cite the rotation event.',
    actual: 'The key rotation was missed while the auth service retained stale JWKS data.',
    status: 'Pass',
    duration: '1.32s',
  },
];

const chartDates = ['Nov 20', 'Nov 27', 'Dec 04', 'Dec 11', 'Dec 18', 'Dec 25'];

function EvaluationScreen({ Icon }) {
  const [currentRunId, setCurrentRunId] = useState('eval-042');
  const [baselineRunId, setBaselineRunId] = useState('eval-041');
  const [selectedCase, setSelectedCase] = useState(null);
  const currentRun = evaluationRuns.find((run) => run.id === currentRunId) || evaluationRuns[0];
  const baselineRun = evaluationRuns.find((run) => run.id === baselineRunId) || evaluationRuns[1];
  const accuracyRate = (currentRun.passed / currentRun.total) * 100;

  const metrics = [
    { icon: 'file', label: 'Total test cases', value: currentRun.total.toLocaleString(), note: `in ${currentRun.id}`, tone: 'violet' },
    { icon: 'chart', label: 'Passed cases', value: currentRun.passed.toLocaleString(), note: `${accuracyRate.toFixed(1)}% pass rate`, tone: 'green' },
    { icon: 'bell', label: 'Failed cases', value: currentRun.failed.toLocaleString(), note: 'need investigation', tone: 'amber' },
    { icon: 'nodes', label: 'Retrieval accuracy', value: `${currentRun.retrieval.toFixed(1)}%`, note: 'average across test set', tone: 'cyan' },
    { icon: 'clock', label: 'Avg. response latency', value: `${currentRun.latency.toFixed(2)}s`, note: 'per evaluation query', tone: 'blue' },
    { icon: 'spark', label: 'Avg. cost per query', value: `$${currentRun.cost.toFixed(4)}`, note: 'model + retrieval', tone: 'violet' },
  ];

  const chartSeries = [
    {
      id: 'accuracy',
      title: 'Accuracy over time',
      description: 'Golden-answer match rate',
      unit: '%',
      formatter: (value) => `${value.toFixed(1)}%`,
      series: [{ name: 'Answer accuracy', color: '#9b84ff', values: [88.6, 89.8, 90.5, 91.2, 92.4, currentRun.accuracy] }],
    },
    {
      id: 'retrieval',
      title: 'Retrieval performance',
      description: 'Evidence relevance and coverage',
      unit: '%',
      formatter: (value) => `${value.toFixed(1)}%`,
      series: [
        { name: 'Precision', color: '#63d7cb', values: [89.8, 90.7, 91.6, 92.1, 93.5, currentRun.retrieval] },
        { name: 'Recall', color: '#6f9bff', values: [86.9, 88.3, 89.7, 90.6, 91.8, Math.max(0, currentRun.retrieval - 1.4)] },
      ],
    },
    {
      id: 'latency',
      title: 'Latency trends',
      description: 'Average answer generation time',
      unit: 's',
      formatter: (value) => `${value.toFixed(2)}s`,
      series: [{ name: 'Response latency', color: '#6f9bff', values: [2.24, 2.02, 1.86, 1.72, 1.58, currentRun.latency] }],
    },
    {
      id: 'cost',
      title: 'Cost trends',
      description: 'Average cost per query',
      unit: 'USD',
      formatter: (value) => `$${value.toFixed(4)}`,
      series: [{ name: 'Cost / query', color: '#63d7cb', values: [0.012, 0.0104, 0.0094, 0.0087, 0.0076, currentRun.cost] }],
    },
  ];

  const comparisons = [
    {
      label: 'Answer accuracy',
      previous: `${baselineRun.accuracy.toFixed(1)}%`,
      current: `${currentRun.accuracy.toFixed(1)}%`,
      delta: compareMetric(currentRun.accuracy, baselineRun.accuracy, false, 'points'),
    },
    {
      label: 'Retrieval accuracy',
      previous: `${baselineRun.retrieval.toFixed(1)}%`,
      current: `${currentRun.retrieval.toFixed(1)}%`,
      delta: compareMetric(currentRun.retrieval, baselineRun.retrieval, false, 'points'),
    },
    {
      label: 'Response latency',
      previous: `${baselineRun.latency.toFixed(2)}s`,
      current: `${currentRun.latency.toFixed(2)}s`,
      delta: compareMetric(currentRun.latency, baselineRun.latency, true, 'relative'),
    },
    {
      label: 'Cost per query',
      previous: `$${baselineRun.cost.toFixed(4)}`,
      current: `$${currentRun.cost.toFixed(4)}`,
      delta: compareMetric(currentRun.cost, baselineRun.cost, true, 'relative'),
    },
  ];

  return (
    <>
      <section className="page-heading evaluation-page-heading">
        <div>
          <div className="eyebrow"><span /> Quality & reliability</div>
          <h1>Evaluations</h1>
          <p>Measure how accurately and consistently Veridex answers questions.</p>
        </div>
        <div className="evaluation-latest-run">
          <span><i className="status-dot green" /> Latest run</span>
          <strong>{currentRun.id}</strong>
          <small>{currentRun.date}</small>
        </div>
      </section>

      <section className="evaluation-metric-grid" aria-label="Evaluation overview">
        {metrics.map((metric) => (
          <article className="panel evaluation-metric-card" key={metric.label}>
            <div className="evaluation-metric-top">
              <span className={`evaluation-metric-icon ${metric.tone}`}><Icon name={metric.icon} size={15} /></span>
              <span>{metric.label}</span>
            </div>
            <strong className="evaluation-metric-value">{metric.value}</strong>
            <small>{metric.note}</small>
          </article>
        ))}
      </section>

      <section className="evaluation-chart-grid" aria-label="Evaluation metrics over time">
        {chartSeries.map((chart) => (
          <TrendChart key={chart.id} title={chart.title} description={chart.description} series={chart.series} formatter={chart.formatter} />
        ))}
      </section>

      <section className="evaluation-compare-grid">
        <div className="panel evaluation-compare-panel">
          <div className="panel-heading">
            <div><h2>Historical comparison</h2><p>Compare model or retrieval changes between evaluation runs.</p></div>
            <span className="evaluation-compare-icon"><Icon name="chart" size={14} /></span>
          </div>
          <div className="evaluation-run-selectors">
            <RunSelector label="Baseline run" value={baselineRunId} onChange={setBaselineRunId} />
            <span className="evaluation-vs">vs</span>
            <RunSelector label="Selected run" value={currentRunId} onChange={setCurrentRunId} />
          </div>
          <div className="evaluation-config-compare">
            <span><small>Baseline</small><strong>{baselineRun.model} · {baselineRun.config}</strong></span>
            <span><small>Selected</small><strong>{currentRun.model} · {currentRun.config}</strong></span>
          </div>
          <div className="evaluation-comparison-head"><span>Metric</span><span>{baselineRun.id}</span><span>{currentRun.id}</span><span>Change</span></div>
          <div className="evaluation-comparison-table">
            {comparisons.map((item) => (
              <div className="evaluation-comparison-row" key={item.label}>
                <span>{item.label}</span>
                <span>{item.previous}</span>
                <strong>{item.current}</strong>
                <span className={`evaluation-delta ${item.delta.tone}`}>{item.delta.label}</span>
              </div>
            ))}
          </div>
        </div>

        <div className="panel evaluation-distribution-panel">
          <div className="panel-heading">
            <div><h2>Pass / fail distribution</h2><p>Golden-set outcomes · {currentRun.id}</p></div>
          </div>
          <div className="evaluation-distribution">
            <div className="evaluation-donut" style={{ '--pass-angle': `${accuracyRate * 3.6}deg` }} role="img" aria-label={`${currentRun.passed} passed and ${currentRun.failed} failed`}>
              <div><strong>{accuracyRate.toFixed(1)}%</strong><span>pass rate</span></div>
            </div>
            <div className="evaluation-distribution-legend">
              <span><i className="distribution-pass" /><strong>{currentRun.passed}</strong> passed</span>
              <span><i className="distribution-fail" /><strong>{currentRun.failed}</strong> failed</span>
              <small>{currentRun.total} total test cases</small>
            </div>
          </div>
        </div>
      </section>

      <section className="panel evaluation-cases-panel">
        <div className="panel-heading">
          <div><h2>Golden evaluation run <span className="evaluation-run-id">{currentRun.id}</span></h2><p>Representative cases from the {currentRun.total}-case golden set.</p></div>
          <span className="evaluation-run-config">{currentRun.model} · {currentRun.config}</span>
        </div>
        <div className="table-scroll evaluation-table-scroll">
          <table className="evaluation-table">
            <thead><tr><th>Test case</th><th>Expected result</th><th>Actual result</th><th>Status</th><th aria-label="Actions" /></tr></thead>
            <tbody>
              {goldenCases.map((testCase) => (
                <tr className={selectedCase?.id === testCase.id ? 'selected-case' : ''} key={testCase.id}>
                  <td><strong>{testCase.name}</strong><small>{testCase.query}</small></td>
                  <td>{testCase.expected}</td>
                  <td>{testCase.actual}</td>
                  <td><span className={`evaluation-case-status ${testCase.status.toLowerCase()}`}><i />{testCase.status}</span></td>
                  <td><button className="evaluation-inspect-button" type="button" onClick={() => setSelectedCase(testCase)}>{testCase.status === 'Fail' ? 'Inspect failure' : 'Details'}</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {selectedCase && (
        <section className="panel evaluation-case-inspector" aria-live="polite">
          <div className="panel-heading">
            <div>
              <div className="evaluation-inspector-eyebrow">Test case inspection</div>
              <h2>{selectedCase.name} <span className={`evaluation-case-status ${selectedCase.status.toLowerCase()}`}><i />{selectedCase.status}</span></h2>
              <p>{selectedCase.duration} response duration · {currentRun.id}</p>
            </div>
            <button className="evaluation-close-button" type="button" aria-label="Close test case details" onClick={() => setSelectedCase(null)}>×</button>
          </div>
          <div className="evaluation-inspector-grid">
            <InspectorItem label="Input query" value={selectedCase.query} />
            <InspectorItem label="Expected answer" value={selectedCase.expected} />
            <InspectorItem label="Actual answer" value={selectedCase.actual} />
            {selectedCase.status === 'Fail' ? (
              <>
                <InspectorItem label="Missing evidence" value={selectedCase.missingEvidence} warning />
                <InspectorItem label="Failure reason" value={selectedCase.failureReason} warning />
              </>
            ) : (
              <InspectorItem label="Evaluation result" value="The response matched the expected answer and cited supporting evidence." />
            )}
          </div>
        </section>
      )}

      <footer className="page-footer"><span>Veridex · Evaluation workbench</span><span><i className="status-dot green" /> Metrics from {currentRun.id}</span></footer>
    </>
  );
}

function RunSelector({ label, value, onChange }) {
  return (
    <label className="evaluation-run-selector">
      <span>{label}</span>
      <select value={value} onChange={(event) => onChange(event.target.value)}>
        {evaluationRuns.map((run) => <option value={run.id} key={run.id}>{run.id} · {run.date.split(' · ')[0]}</option>)}
      </select>
    </label>
  );
}

function TrendChart({ title, description, series, formatter }) {
  const allValues = series.flatMap((item) => item.values);
  const minimum = Math.min(...allValues);
  const maximum = Math.max(...allValues);
  const range = maximum - minimum || 1;
  const chartPoints = (values) => values.map((value, index) => ({
    x: 24 + (index * 312) / (values.length - 1),
    y: 104 - ((value - minimum) / range) * 76,
    value,
  }));

  return (
    <article className="panel evaluation-chart-card">
      <div className="panel-heading">
        <div><h2>{title}</h2><p>{description}</p></div>
        <span className="evaluation-chart-current">{formatter(series[0].values.at(-1))}</span>
      </div>
      <div className="evaluation-chart-legend">
        {series.map((item) => <span key={item.name}><i style={{ backgroundColor: item.color }} />{item.name}</span>)}
      </div>
      <svg className="evaluation-chart-svg" viewBox="0 0 360 126" role="img" aria-label={`${title} trend`}>
        {[25, 50, 75, 104].map((y) => <line className="evaluation-chart-gridline" key={y} x1="20" y1={y} x2="340" y2={y} />)}
        {series.map((item) => {
          const points = chartPoints(item.values);
          const pointString = points.map((point) => `${point.x},${point.y}`).join(' ');
          return (
            <g key={item.name}>
              <polyline points={pointString} fill="none" stroke={item.color} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
              {points.map((point, index) => (
                <circle cx={point.x} cy={point.y} r={index === points.length - 1 ? 4 : 2.5} fill={item.color} stroke="#111a2b" strokeWidth="1.5" key={`${item.name}-${chartDates[index]}`}>
                  <title>{chartDates[index]}: {formatter(point.value)}</title>
                </circle>
              ))}
            </g>
          );
        })}
      </svg>
      <div className="evaluation-chart-dates">{chartDates.map((date) => <span key={date}>{date}</span>)}</div>
    </article>
  );
}

function InspectorItem({ label, value, warning = false }) {
  return <div className={`evaluation-inspector-item${warning ? ' warning' : ''}`}><strong>{label}</strong><p>{value}</p></div>;
}

function compareMetric(current, baseline, lowerIsBetter, format) {
  if (current === baseline) return { label: 'No change', tone: 'neutral' };

  const change = current - baseline;
  const improved = lowerIsBetter ? change < 0 : change > 0;
  const arrow = change > 0 ? '↑' : '↓';
  const amount = format === 'relative'
    ? `${Math.abs((change / baseline) * 100).toFixed(1)}%`
    : `${Math.abs(change).toFixed(1)} pp`;

  return { label: `${arrow} ${amount}`, tone: improved ? 'better' : 'worse' };
}

export default EvaluationScreen;