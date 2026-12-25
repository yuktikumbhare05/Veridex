import { useEffect, useMemo, useRef, useState } from 'react';
import cytoscape from 'cytoscape';

const hops = [
  { id: 'received', name: 'Query received', start: '14:32:08.000', duration: '14ms', status: 'Complete', detail: 'Request accepted from Query Workspace. Trace context and workspace permissions were attached.' },
  { id: 'classification', name: 'Query classification', start: '14:32:08.014', duration: '31ms', status: 'Complete', detail: 'Classified as a production incident investigation with service and deployment entities.' },
  { id: 'retrieval', name: 'Retrieval started', start: '14:32:08.045', duration: '78ms', status: 'Complete', detail: 'Hybrid retrieval ran against incident reports, deployment notes, and service runbooks.' },
  { id: 'documents', name: 'Documents retrieved', start: '14:32:08.123', duration: '192ms', status: 'Complete', detail: '10 documents and 42 candidate chunks matched the query and its filters.' },
  { id: 'ranking', name: 'Evidence ranking', start: '14:32:08.315', duration: '83ms', status: 'Warning', detail: 'Evidence was ranked by relevance and freshness.', error: 'Two source pairs contain conflicting retry-count and deployment-version statements.' },
  { id: 'generation', name: 'LLM generation', start: '14:32:08.398', duration: '1.61s', status: 'Complete', detail: 'Gemini 2.5 Flash generated an answer grounded in the top-ranked evidence.' },
  { id: 'response', name: 'Response returned', start: '14:32:10.008', duration: '132ms', status: 'Complete', detail: 'The response and citation references were streamed back to Query Workspace.' },
];

const graphNodes = [
  { id: 'query', label: 'Payment timeout\\ninvestigation', type: 'query', firstSeen: 0, summary: 'Why did the payment service fail after the latest deployment?' },
  { id: 'runbook', label: 'Payments\\nrunbook', type: 'document', firstSeen: 0, summary: 'Payments service runbook · version 2.3.' },
  { id: 'redis-log', label: 'Redis incident\\nreport', type: 'document', firstSeen: 1, summary: 'Incident report describing elevated Redis latency.' },
  { id: 'deploy-report', label: 'Deployment\\nreport', type: 'document', firstSeen: 2, summary: 'Release notes for payments deployment 2.8.1.' },
  { id: 'evidence-timeout', label: 'Pool timeout\\n30s', type: 'evidence', firstSeen: 0, summary: 'Log evidence: connection pool acquisition timed out after 30 seconds.' },
  { id: 'evidence-retries', label: 'Retry policy\\n3 vs 5', type: 'evidence', firstSeen: 1, summary: 'The runbook and incident report disagree on retry count.' },
  { id: 'evidence-config', label: 'Pool config\\nchanged', type: 'evidence', firstSeen: 2, summary: 'Deployment evidence shows a connection-pool configuration change.' },
  { id: 'payments-api', label: 'payments-api', type: 'entity', firstSeen: 0, summary: 'Payment service API. Directly implicated in the trace.' },
  { id: 'redis-cluster', label: 'Redis cluster', type: 'entity', firstSeen: 0, summary: 'Shared cache cluster used by the payment service.' },
  { id: 'checkout-worker', label: 'checkout-worker', type: 'entity', firstSeen: 1, summary: 'Downstream worker that depends on payments-api.' },
  { id: 'release-281', label: 'Release 2.8.1', type: 'entity', firstSeen: 2, summary: 'Latest payment service deployment referenced in the evidence.' },
];

const graphEdges = [
  { id: 'q-runbook', source: 'query', target: 'runbook', label: 'retrieved', firstSeen: 0 },
  { id: 'q-timeout', source: 'query', target: 'evidence-timeout', label: 'supported by', firstSeen: 0 },
  { id: 'runbook-timeout', source: 'runbook', target: 'evidence-timeout', label: 'contains', firstSeen: 0 },
  { id: 'timeout-api', source: 'evidence-timeout', target: 'payments-api', label: 'implicates', firstSeen: 0 },
  { id: 'api-redis', source: 'payments-api', target: 'redis-cluster', label: 'depends on', firstSeen: 0 },
  { id: 'q-incident', source: 'query', target: 'redis-log', label: 'retrieved', firstSeen: 1 },
  { id: 'incident-retries', source: 'redis-log', target: 'evidence-retries', label: 'contains', firstSeen: 1 },
  { id: 'runbook-retries', source: 'runbook', target: 'evidence-retries', label: 'conflicts with', firstSeen: 1 },
  { id: 'api-checkout', source: 'payments-api', target: 'checkout-worker', label: 'downstream', firstSeen: 1 },
  { id: 'q-deploy', source: 'query', target: 'deploy-report', label: 'retrieved', firstSeen: 2 },
  { id: 'deploy-config', source: 'deploy-report', target: 'evidence-config', label: 'contains', firstSeen: 2 },
  { id: 'config-api', source: 'evidence-config', target: 'payments-api', label: 'changes', firstSeen: 2 },
  { id: 'deploy-release', source: 'deploy-report', target: 'release-281', label: 'describes', firstSeen: 2 },
];

const conflicts = [
  {
    id: 'retry-policy',
    title: 'Retry count mismatch',
    severity: 'High',
    firstSeen: 1,
    leftSource: 'Payments runbook · v2.3',
    leftClaim: 'Retries failed requests 3 times.',
    rightSource: 'Redis incident report · Dec 24',
    rightClaim: 'Retries failed requests 5 times.',
    resolution: 'Verify the retry configuration deployed to the payment service.',
  },
  {
    id: 'deployment-version',
    title: 'Deployment version disagreement',
    severity: 'Medium',
    firstSeen: 2,
    leftSource: 'Deployment report',
    leftClaim: 'Release 2.8.1 was deployed.',
    rightSource: 'Service manifest',
    rightClaim: 'The active version is 2.9.0.',
    resolution: 'Confirm the release identifier from the deployment event stream.',
  },
  {
    id: 'cache-edge',
    title: 'Unverified service relationship',
    severity: 'Review',
    firstSeen: 3,
    leftSource: 'Knowledge graph',
    leftClaim: 'payments-api depends on the Redis cluster.',
    rightSource: 'Evidence coverage',
    rightClaim: 'No current source verifies the dependency edge.',
    resolution: 'Validate the relationship against service configuration or ownership metadata.',
  },
];

const radiusEntities = [
  { name: 'payments-api', depth: 0, role: 'Root service', status: 'Impacted' },
  { name: 'checkout-worker', depth: 1, role: 'Consumes payment API', status: 'At risk' },
  { name: 'invoice-service', depth: 2, role: 'Reads payment events', status: 'At risk' },
  { name: 'redis-cluster', depth: 1, role: 'Shared dependency', status: 'Degraded' },
  { name: 'alerting-pipeline', depth: 2, role: 'Receives service alerts', status: 'Monitor' },
];

const snapshots = [
  { date: 'Dec 12', title: 'Baseline graph', detail: 'Initial service and runbook relationships.' },
  { date: 'Dec 16', title: 'Incident evidence added', detail: 'Redis incident report linked; retry policy conflict appears.' },
  { date: 'Dec 19', title: 'Deployment recorded', detail: 'Release 2.8.1 and its pool configuration evidence enter the graph.' },
  { date: 'Dec 22', title: 'Relationship reviewed', detail: 'Payments-to-Redis edge marked unverified pending source validation.' },
  { date: 'Dec 25', title: 'Current knowledge', detail: 'Latest indexed state used for this trace.' },
];

const graphPositions = {
  query: [0.13, 0.5],
  runbook: [0.33, 0.16],
  'redis-log': [0.33, 0.5],
  'deploy-report': [0.33, 0.84],
  'evidence-timeout': [0.54, 0.14],
  'evidence-retries': [0.54, 0.5],
  'evidence-config': [0.54, 0.86],
  'payments-api': [0.72, 0.43],
  'redis-cluster': [0.89, 0.16],
  'checkout-worker': [0.89, 0.66],
  'release-281': [0.89, 0.88],
};

function getGraphLayout(width, height) {
  if (width < 700) {
    return {
      name: 'cose',
      animate: false,
      fit: true,
      padding: 24,
      idealEdgeLength: 120,
      nodeRepulsion: 9000,
      componentSpacing: 100,
      randomize: true,
    };
  }

  return {
    name: 'preset',
    animate: false,
    fit: true,
    padding: 28,
    positions: (node) => {
      const [x, y] = graphPositions[node.id()];
      return { x: x * width, y: y * height };
    },
  };
}

function TraceInspectorScreen({ Icon }) {
  const graphContainer = useRef(null);
  const [selectedStage, setSelectedStage] = useState(hops[4]);
  const [selectedNode, setSelectedNode] = useState(null);
  const [selectedConflict, setSelectedConflict] = useState(conflicts[0]);
  const [radiusDepth, setRadiusDepth] = useState('2');
  const [snapshotIndex, setSnapshotIndex] = useState(snapshots.length - 1);
  const [copyMessage, setCopyMessage] = useState('Copy trace ID');

  const copyTraceId = async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard access is unavailable.');
      await navigator.clipboard.writeText('tr_7f92a');
      setCopyMessage('Copied');
    } catch {
      setCopyMessage('Copy unavailable');
    }
  };

  const visibleConflicts = useMemo(
    () => conflicts.filter((conflict) => conflict.firstSeen <= snapshotIndex),
    [snapshotIndex],
  );
  const visibleRadius = useMemo(
    () => radiusEntities.filter((entity) => entity.depth <= Number(radiusDepth) && entity.depth <= snapshotIndex + 1),
    [radiusDepth, snapshotIndex],
  );

  useEffect(() => {
    const container = graphContainer.current;
    if (!container) return undefined;

    const visibleNodes = graphNodes.filter((node) => node.firstSeen <= snapshotIndex);
    const visibleNodeIds = new Set(visibleNodes.map((node) => node.id));
    const elements = [
      ...visibleNodes.map(({ id, label, type, summary }) => ({ data: { id, label, type, summary } })),
      ...graphEdges
        .filter((edge) => edge.firstSeen <= snapshotIndex && visibleNodeIds.has(edge.source) && visibleNodeIds.has(edge.target))
        .map(({ id, source, target, label }) => ({ data: { id, source, target, label } })),
    ];

    const graph = cytoscape({
      container,
      elements,
      minZoom: 0.45,
      maxZoom: 2,
      layout: getGraphLayout(container.clientWidth, container.clientHeight),
      style: [
        {
          selector: 'node',
          style: {
            label: 'data(label)',
            color: '#e2e7f4',
            'font-size': 9,
            'font-weight': 600,
            'text-wrap': 'wrap',
            'text-max-width': 112,
            'text-valign': 'center',
            'text-halign': 'center',
            'background-color': '#243654',
            'border-width': 2,
            'border-color': '#7188b4',
            width: 116,
            height: 70,
            'overlay-opacity': 0,
          },
        },
        { selector: 'node[type="query"]', style: { 'background-color': '#5541a8', 'border-color': '#b3a1ff', width: 156, height: 88, 'font-size': 14 } },
        { selector: 'node[type="document"]', style: { 'background-color': '#20547b', 'border-color': '#72b9ec', shape: 'round-rectangle', width: 132, height: 76, 'font-size': 12 } },
        { selector: 'node[type="evidence"]', style: { 'background-color': '#176467', 'border-color': '#72e2dc', shape: 'diamond', width: 122, height: 82, 'font-size': 11 } },
        { selector: 'node[type="entity"]', style: { 'background-color': '#28604d', 'border-color': '#78d9b5', shape: 'round-rectangle', width: 136, height: 76, 'font-size': 12 } },
        {
          selector: 'edge',
          style: {
            width: 2,
            'line-color': '#7385a8',
            'target-arrow-color': '#a1b3d3',
            'target-arrow-shape': 'triangle',
            'curve-style': 'bezier',
            'arrow-scale': 1,
            label: 'data(label)',
            color: '#c0cbe0',
            'font-size': 9,
            'text-background-color': '#10182a',
            'text-background-opacity': 0.96,
            'text-background-padding': 3,
          },
        },
        { selector: 'edge[label="conflicts with"]', style: { 'line-color': '#e6ad5c', 'target-arrow-color': '#e6ad5c', 'line-style': 'dashed' } },
        { selector: ':selected', style: { 'border-width': 3, 'border-color': '#d5caff', 'overlay-color': '#9880ff', 'overlay-opacity': 0.12 } },
      ],
    });

    let active = true;
    graph.on('tap', 'node', (event) => {
      const node = event.target.data();
      setSelectedNode({ id: node.id, label: node.label.replace('\n', ' '), type: node.type, summary: node.summary });
    });

    let observedSize = {
      width: container.clientWidth,
      height: container.clientHeight,
    };
    const observer = new ResizeObserver(() => {
      if (!active) return;
      const nextSize = {
        width: container.clientWidth,
        height: container.clientHeight,
      };
      graph.resize();
      if (Math.abs(nextSize.width - observedSize.width) > 2 || Math.abs(nextSize.height - observedSize.height) > 2) {
        observedSize = nextSize;
        graph.layout(getGraphLayout(nextSize.width, nextSize.height)).run();
      }
    });
    observer.observe(container);
    setSelectedNode(null);

    return () => {
      active = false;
      observer.disconnect();
      graph.destroy();
    };
  }, [snapshotIndex]);

  return (
    <>
      <section className="page-heading trace-page-heading">
        <div>
          <div className="eyebrow"><span /> Execution transparency</div>
          <h1>Trace inspector</h1>
          <p>Follow the evidence path behind an answer and inspect every execution hop.</p>
        </div>
        <button className="trace-query-link" type="button"><Icon name="search" size={14} /> Payment service failure after latest deployment <span>tr_7f92a</span></button>
      </section>

      <section className="panel trace-summary-panel">
        <div className="trace-summary-heading">
          <div><span className="trace-summary-label">Trace summary</span><span className="trace-status-warning"><i className="status-dot warning-dot" /> Complete with conflicts</span></div>
          <button className="trace-copy-button" type="button" onClick={copyTraceId} aria-label="Copy trace ID">{copyMessage}</button>
        </div>
        <div className="trace-summary-grid">
          <SummaryItem label="Trace ID" value="tr_7f92a" mono />
          <SummaryItem label="Query ID" value="q_31ac8f" mono />
          <SummaryItem label="Execution time" value="2.14s" />
          <SummaryItem label="Retrieval tier" value="Tier 2 · Hybrid" />
          <SummaryItem label="Model used" value="Gemini 2.5 Flash" />
          <SummaryItem label="Execution status" value="Completed · 1 warning" warning />
        </div>
      </section>

      <section className="trace-primary-grid">
        <div className="panel trace-timeline-panel">
          <div className="panel-heading">
            <div><h2>Hop timeline</h2><p>End-to-end execution · 7 stages</p></div>
            <span className="trace-duration-pill"><Icon name="clock" size={13} /> 2.14s</span>
          </div>
          <ol className="hop-list">
            {hops.map((hop, index) => (
              <li className={`hop-item${selectedStage.id === hop.id ? ' selected' : ''}${hop.status === 'Warning' ? ' warning' : ''}`} key={hop.id}>
                <button className="hop-button" type="button" onClick={() => setSelectedStage(hop)} aria-current={selectedStage.id === hop.id ? 'step' : undefined}>
                  <span className="hop-marker">{hop.status === 'Warning' ? '!' : index + 1}</span>
                  <span className="hop-main"><strong>{hop.name}</strong><small>{hop.start} · {hop.duration}</small></span>
                  <span className={`hop-status ${hop.status.toLowerCase()}`}><i className="status-dot" />{hop.status}</span>
                </button>
              </li>
            ))}
          </ol>
          <div className={`hop-detail${selectedStage.error ? ' has-warning' : ''}`}>
            <div><strong>{selectedStage.name}</strong><span>{selectedStage.start} · {selectedStage.duration}</span></div>
            <p>{selectedStage.detail}</p>
            {selectedStage.error && <p className="hop-error"><i>!</i>{selectedStage.error}</p>}
          </div>
        </div>

        <div className="panel trace-graph-panel">
          <div className="panel-heading">
            <div><h2>Knowledge graph</h2><p>Query, source documents, evidence, and entities</p></div>
            <span className="graph-live-label"><i className="status-dot green" /> Select nodes to inspect</span>
          </div>
          <div className="graph-legend">
            <span><i className="legend-query" /> Query</span>
            <span><i className="legend-document" /> Document</span>
            <span><i className="legend-evidence" /> Evidence</span>
            <span><i className="legend-entity" /> Entity</span>
          </div>
          <div className="cytoscape-graph" ref={graphContainer} role="img" aria-label="Interactive trace graph showing query, documents, evidence, and entities" />
          {selectedNode ? (
            <div className="graph-node-detail"><span className={`graph-node-type ${selectedNode.type}`}>{selectedNode.type}</span><strong>{selectedNode.label}</strong><p>{selectedNode.summary}</p></div>
          ) : <p className="graph-help">Select a node to inspect its evidence or relationship.</p>}
          <div className="graph-controls"><span>Scroll to zoom · drag to pan</span><span>{graphNodes.filter((node) => node.firstSeen <= snapshotIndex).length} nodes · {graphEdges.filter((edge) => edge.firstSeen <= snapshotIndex).length} relationships</span></div>
        </div>
      </section>

      <section className="trace-secondary-grid">
        <div className="panel conflict-panel">
          <div className="panel-heading">
            <div><h2>Conflict radar <span className="count-pill alert-count">{visibleConflicts.length}</span></h2><p>Contradictions and unverified graph relationships</p></div>
            <span className="conflict-severity"><i className="status-dot warning-dot" /> Review required</span>
          </div>
          <div className="conflict-list">
            {visibleConflicts.map((conflict) => (
              <button className={`conflict-row${selectedConflict.id === conflict.id ? ' is-selected' : ''}`} type="button" key={conflict.id} onClick={() => setSelectedConflict(conflict)}>
                <span className={`conflict-severity-icon ${conflict.severity.toLowerCase()}`}>!</span>
                <span className="conflict-row-copy"><strong>{conflict.title}</strong><small>{conflict.leftSource} <b>↔</b> {conflict.rightSource}</small></span>
                <span className={`conflict-level ${conflict.severity.toLowerCase()}`}>{conflict.severity}</span>
              </button>
            ))}
            {visibleConflicts.length === 0 && <p className="trace-empty">No conflicts were identified at this knowledge snapshot.</p>}
          </div>
          {selectedConflict && visibleConflicts.some((conflict) => conflict.id === selectedConflict.id) && (
            <div className="conflict-detail">
              <div className="conflict-claims">
                <div><small>{selectedConflict.leftSource}</small><p>{selectedConflict.leftClaim}</p></div>
                <span>vs</span>
                <div><small>{selectedConflict.rightSource}</small><p>{selectedConflict.rightClaim}</p></div>
              </div>
              <p className="conflict-resolution"><strong>Suggested check</strong>{selectedConflict.resolution}</p>
            </div>
          )}
        </div>

        <div className="panel blast-radius-panel">
          <div className="panel-heading">
            <div><h2>Blast radius</h2><p>Downstream components that may be affected</p></div>
            <label className="radius-select-wrap"><span className="sr-only">Dependency depth</span><select value={radiusDepth} onChange={(event) => setRadiusDepth(event.target.value)} aria-label="Dependency depth"><option value="1">1 hop</option><option value="2">2 hops</option></select></label>
          </div>
          <div className="radius-summary"><strong>{visibleRadius.length}</strong><span>related components in {radiusDepth} hop{radiusDepth === '1' ? '' : 's'}</span></div>
          <div className="radius-list">
            {visibleRadius.map((entity) => (
              <div className={`radius-entity depth-${entity.depth}`} key={entity.name}>
                <span className="radius-depth-marker">{entity.depth === 0 ? '!' : entity.depth}</span>
                <span className="radius-entity-copy"><strong>{entity.name}</strong><small>{entity.role}</small></span>
                <span className={`radius-status ${entity.status.toLowerCase().replaceAll(' ', '-')}`}><i className="status-dot" />{entity.status}</span>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="panel time-travel-panel">
        <div className="panel-heading">
          <div><h2>Time travel <span className="p2-tag">P2</span></h2><p>Explore how the knowledge graph and relationships changed over time.</p></div>
          <span className="snapshot-date"><Icon name="clock" size={13} /> Snapshot · {snapshots[snapshotIndex].date}, 2026</span>
        </div>
        <div className="snapshot-summary"><strong>{snapshots[snapshotIndex].title}</strong><span>{snapshots[snapshotIndex].detail}</span></div>
        <label className="sr-only" htmlFor="trace-time-slider">Knowledge graph time snapshot</label>
        <input id="trace-time-slider" className="time-travel-slider" type="range" min="0" max={snapshots.length - 1} step="1" value={snapshotIndex} onChange={(event) => setSnapshotIndex(Number(event.target.value))} style={{ '--slider-progress': `${(snapshotIndex / (snapshots.length - 1)) * 100}%` }} />
        <div className="snapshot-ticks">{snapshots.map((snapshot, index) => <button className={index === snapshotIndex ? 'current' : ''} type="button" key={snapshot.date} onClick={() => setSnapshotIndex(index)}>{snapshot.date}</button>)}</div>
      </section>

      <footer className="page-footer"><span>Veridex · Trace transparency</span><span><i className="status-dot green" /> Trace data verified</span></footer>
    </>
  );
}

function SummaryItem({ label, value, mono = false, warning = false }) {
  return (
    <div className="trace-summary-item">
      <span>{label}</span>
      <strong className={`${mono ? 'mono' : ''}${warning ? ' warning-text' : ''}`}>{value}</strong>
    </div>
  );
}

export default TraceInspectorScreen;