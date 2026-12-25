import { useEffect, useMemo, useRef, useState } from 'react';
import { streamQuery } from '../services/sseClient.js';
import { buildRcaMarkdown, downloadRcaMarkdown } from '../utils/rcaExporter.js';

const queryExamples = [
  'Why did the payment service fail after the latest deployment?',
  'Which services depend on the customer profile API?',
  'Show me the latest guidance for rotating production secrets.',
];

const initialHistory = [
  { id: 'history-1', prompt: 'What caused the Redis timeout in payments?', time: '2 min ago', status: 'Complete', answer: '' },
  { id: 'history-2', prompt: 'Which RFC superseded the v1 rate limit?', time: '18 min ago', status: 'Complete', answer: '' },
  { id: 'history-3', prompt: 'How do we rotate staging credentials?', time: '1 hr ago', status: 'Complete', answer: '' },
];

const TIER_OPTIONS = [
  { value: '', label: 'Auto (router decides)' },
  { value: 'TIER_0_DIRECT', label: 'Tier 0 · Direct' },
  { value: 'TIER_1_RERANKED', label: 'Tier 1 · Reranked' },
  { value: 'TIER_2_AGENTIC', label: 'Tier 2 · Agentic' },
];

const DONE_STATUS_LABELS = {
  completed: 'Complete',
  insufficient_evidence: 'Insufficient evidence',
  partial_result: 'Partial result',
  timeout: 'Timeout',
  budget_exceeded: 'Budget exceeded',
};

const PHASE_LABELS = {
  routing: 'Routing query',
  retrieving: 'Retrieving evidence',
  graph_hop: 'Traversing graph',
  verifying: 'Verifying citations',
};

function normalizeCitation(data) {
  if (!data || !data.id) return null;
  const type = data.type === 'edge' ? 'edge' : 'chunk';
  const sourceLabel = type === 'edge'
    ? (data.source_entity && data.target_entity
      ? `${data.source_entity} -> ${data.target_entity}`
      : data.relation_type || data.source_uri || 'Graph edge')
    : (data.title || data.source_uri || 'Source document');
  const locatorParts = [];
  if (type === 'chunk' && typeof data.chunk_index === 'number') {
    locatorParts.push(`chunk #${data.chunk_index}`);
  }
  if (type === 'edge' && data.relation_type) {
    locatorParts.push(data.relation_type);
  }
  if (data.temporal_confidence) {
    locatorParts.push(`${data.temporal_confidence} temporal confidence`);
  }
  const claim = type === 'edge'
    ? (data.relation_type
      ? `${data.source_entity || 'Entity'} ${data.relation_type} ${data.target_entity || 'Entity'}`
      : sourceLabel)
    : (data.title || data.source_uri || `Chunk ${data.id}`);

  return {
    id: String(data.id),
    type,
    verified: Boolean(data.verified),
    document_id: data.document_id || '',
    source_uri: data.source_uri || '',
    title: data.title || '',
    chunk_index: typeof data.chunk_index === 'number' ? data.chunk_index : undefined,
    relation_type: data.relation_type || '',
    source_entity: data.source_entity || '',
    target_entity: data.target_entity || '',
    temporal_confidence: data.temporal_confidence || '',
    claim,
    source: sourceLabel,
    locator: locatorParts.join(' · '),
    excerpt: data.snippet || '',
  };
}

function buildQueryPayload({ prompt, workspaceId, caseId, asOf, tierOverride }) {
  const payload = { query: prompt };
  if (workspaceId && workspaceId.trim()) payload.workspace_id = workspaceId.trim();
  if (caseId && caseId.trim()) payload.case_id = caseId.trim();
  if (asOf && asOf.trim()) {
    const parsed = new Date(asOf);
    if (!Number.isNaN(parsed.getTime())) {
      payload.as_of = parsed.toISOString();
    }
  }
  if (tierOverride === 'TIER_0_DIRECT' || tierOverride === 'TIER_1_RERANKED' || tierOverride === 'TIER_2_AGENTIC') {
    payload.tier_override = tierOverride;
  }
  return payload;
}

function QueryWorkspaceScreen({ Icon, search }) {
  const [query, setQuery] = useState('');
  const [history, setHistory] = useState(initialHistory);
  const [asOf, setAsOf] = useState('');
  const [tierOverride, setTierOverride] = useState('');
  const [answer, setAnswer] = useState('');
  const [citations, setCitations] = useState([]);
  const [warnings, setWarnings] = useState([]);
  const [statusMessage, setStatusMessage] = useState('');
  const [traceMeta, setTraceMeta] = useState(null);
  const [streamStatus, setStreamStatus] = useState('Idle');
  const [streamError, setStreamError] = useState('');
  const [selectedCitation, setSelectedCitation] = useState(null);
  const [activeTool, setActiveTool] = useState('');
  const [caseItems, setCaseItems] = useState([]);
  const [compareId, setCompareId] = useState('');
  const controllerRef = useRef(null);
  const activeQueryIdRef = useRef('');
  const answerRef = useRef('');

  const visibleHistory = useMemo(() => {
    const term = search.trim().toLowerCase();
    return history.filter((item) => item.prompt.toLowerCase().includes(term));
  }, [history, search]);
  const comparableQueries = history.filter((item) => item.answer && item.status === 'Complete');
  const selectedCompareQuery = comparableQueries.find((item) => item.id === compareId);
  const isStreaming = streamStatus === 'Connecting' || streamStatus === 'Streaming';

  useEffect(() => () => controllerRef.current?.abort(), []);

  const updateHistory = (id, updates) => {
    setHistory((items) => items.map((item) => (item.id === id ? { ...item, ...updates } : item)));
  };

  const clearResponse = () => {
    if (isStreaming && activeQueryIdRef.current) {
      updateHistory(activeQueryIdRef.current, { status: 'Stopped', answer: answerRef.current });
    }
    controllerRef.current?.abort();
    controllerRef.current = null;
    activeQueryIdRef.current = '';
    answerRef.current = '';
    setQuery('');
    setAnswer('');
    setCitations([]);
    setWarnings([]);
    setStatusMessage('');
    setTraceMeta(null);
    setStreamError('');
    setStreamStatus('Idle');
  };

  const receiveEvent = (event, state) => {
    const { data } = event;
    switch (event.event) {
      case 'status': {
        const phaseLabel = PHASE_LABELS[data?.phase] || data?.phase || 'Working';
        const message = typeof data?.message === 'string' && data.message ? data.message : phaseLabel;
        const stepLabel = typeof data?.step === 'number' ? ` (step ${data.step})` : '';
        setStatusMessage(`${message}${stepLabel}`);
        break;
      }
      case 'token': {
        if (typeof data?.delta === 'string') {
          answerRef.current += data.delta;
          setAnswer(answerRef.current);
        }
        break;
      }
      case 'citation': {
        const citation = normalizeCitation(data);
        if (!citation) break;
        state.citations = [...state.citations.filter((item) => item.id !== citation.id), citation];
        setCitations(state.citations);
        break;
      }
      case 'warning': {
        const warning = {
          code: typeof data?.code === 'string' ? data.code : 'WARNING',
          message: typeof data?.message === 'string' ? data.message : 'Stream emitted a warning.',
          details: data?.details || null,
        };
        state.warnings = [...state.warnings, warning];
        setWarnings(state.warnings);
        break;
      }
      case 'done': {
        const doneStatus = DONE_STATUS_LABELS[data?.status] || 'Complete';
        state.doneStatus = doneStatus;
        if (typeof data?.answer === 'string' && data.answer && !answerRef.current) {
          answerRef.current = data.answer;
          setAnswer(data.answer);
        }
        const meta = {
          status: data?.status || 'completed',
          trace_id: data?.trace_id || '',
          latency_ms: typeof data?.latency_ms === 'number' ? data.latency_ms : null,
          tier: data?.tier || null,
          citations_valid: typeof data?.citations_valid === 'boolean' ? data.citations_valid : null,
        };
        state.traceMeta = meta;
        setTraceMeta(meta);
        setStatusMessage('');
        setStreamStatus(doneStatus);
        break;
      }
      default:
        // Ignore unknown SSE event types gracefully per contract forward-compatibility.
        break;
    }
  };

  const runQuery = async (event) => {
    event.preventDefault();
    const prompt = query.trim();
    if (!prompt || isStreaming) return;

    controllerRef.current?.abort();
    const controller = new AbortController();
    const queryId = `query-${Date.now()}`;
    const streamState = { citations: [], warnings: [], traceMeta: null, doneStatus: '' };
    controllerRef.current = controller;
    activeQueryIdRef.current = queryId;
    answerRef.current = '';
    setAnswer('');
    setCitations([]);
    setWarnings([]);
    setStatusMessage('Connecting');
    setTraceMeta(null);
    setStreamError('');
    setStreamStatus('Connecting');
    setHistory((items) => [{ id: queryId, prompt, time: 'Just now', status: 'Streaming', answer: '' }, ...items]);

    const saveResult = (status) => {
      updateHistory(queryId, {
        status,
        answer: answerRef.current,
        citations: streamState.citations,
        warnings: streamState.warnings,
        traceMeta: streamState.traceMeta,
      });
    };

    try {
      const payload = buildQueryPayload({
        prompt,
        asOf,
        tierOverride,
      });

      await streamQuery(payload, (streamEvent) => {
        setStreamStatus((status) => (status === 'Connecting' ? 'Streaming' : status));
        receiveEvent(streamEvent, streamState);
      }, controller.signal);

      const finalStatus = streamState.doneStatus || 'Complete';
      setStatusMessage('');
      setStreamStatus((status) => (status === 'Error' ? status : finalStatus));
      saveResult(finalStatus);
    } catch (error) {
      if (controller.signal.aborted) return;
      const message = error instanceof Error ? error.message : 'The query stream failed unexpectedly.';
      setStatusMessage('');
      setStreamError(message);
      setStreamStatus('Error');
      saveResult('Failed');
    } finally {
      if (controllerRef.current === controller) controllerRef.current = null;
    }
  };

  const stopQuery = () => {
    const queryId = activeQueryIdRef.current;
    controllerRef.current?.abort();
    controllerRef.current = null;
    setStatusMessage('');
    setStreamStatus('Stopped');
    if (queryId) updateHistory(queryId, { status: 'Stopped', answer: answerRef.current });
  };

  const loadHistory = (item) => {
    if (isStreaming && activeQueryIdRef.current) {
      updateHistory(activeQueryIdRef.current, { status: 'Stopped', answer: answerRef.current });
    }
    controllerRef.current?.abort();
    controllerRef.current = null;
    activeQueryIdRef.current = item.id;
    answerRef.current = item.answer || '';
    setQuery(item.prompt);
    setAnswer(item.answer || '');
    setCitations(item.citations || []);
    setWarnings(item.warnings || []);
    setTraceMeta(item.traceMeta || null);
    setStatusMessage('');
    setStreamError('');
    setStreamStatus(item.answer ? (item.status || 'Complete') : 'Idle');
  };

  const addToCaseBoard = () => {
    if (!query.trim()) return;
    setCaseItems((items) => [{ id: `${Date.now()}`, title: query.trim(), status: 'Investigating' }, ...items]);
  };

  const exportReport = () => {
    const markdown = buildRcaMarkdown({
      query,
      answer,
      explanation: '',
      findings: [],
      citations,
      confidence: null,
    });
    downloadRcaMarkdown(markdown, 'veridex-rca.md');
  };

  const openTool = (tool) => setActiveTool((current) => (current === tool ? '' : tool));

  return (
    <>
      <section className="page-heading query-page-heading">
        <div>
          <div className="eyebrow"><span /> Investigation workbench</div>
          <h1>Query workspace</h1>
          <p>Ask questions across your team&apos;s engineering knowledge and trace the evidence.</p>
        </div>
        <div className="query-workspace-status"><i className="status-dot green" /> Knowledge base connected</div>
      </section>

      <div className="query-layout">
        <div className="query-main-column">
          <section className="panel query-prompt-panel">
            <div className="panel-heading">
              <div><h2>Ask Veridex</h2><p>Describe the issue or question you want to investigate.</p></div>
              <span className={`stream-indicator ${isStreaming ? 'is-streaming' : streamStatus === 'Error' ? 'has-error' : ''}`}>
                <i className="status-dot" />
                {isStreaming && statusMessage ? statusMessage : (streamStatus === 'Streaming' ? 'Streaming response' : streamStatus)}
              </span>
            </div>
            <form onSubmit={runQuery}>
              <label className="sr-only" htmlFor="query-prompt">Your question</label>
              <textarea id="query-prompt" className="query-prompt-input" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Why did the payment service fail after the latest deployment?" />
              <div className="query-example-row">
                <span>Try asking</span>
                {queryExamples.slice(1).map((example) => <button type="button" key={example} onClick={() => setQuery(example)}>{example}</button>)}
              </div>
              <div className="query-prompt-footer">
                <span className="query-char-count">{query.length.toLocaleString()} characters</span>
                <div className="query-prompt-actions">
                  {isStreaming && <button className="query-clear-button" type="button" onClick={stopQuery}>Stop stream</button>}
                  <button className="query-clear-button" type="button" onClick={clearResponse}>Clear</button>
                  <button className="query-submit-button" type="submit" disabled={!query.trim() || isStreaming}>
                    <Icon name="search" size={15} />{isStreaming ? 'Working…' : 'Submit query'}
                  </button>
                </div>
              </div>
            </form>
          </section>

          <section className="panel query-response-panel" aria-live="polite">
            <div className="panel-heading">
              <div><h2>AI response</h2><p>Answer, warnings, and evidence from your knowledge base.</p></div>
              {traceMeta?.latency_ms !== null && traceMeta?.latency_ms !== undefined && (
                <span className="confidence-pill"><i />{traceMeta.tier || 'Auto'} · {Math.round(traceMeta.latency_ms)} ms</span>
              )}
            </div>
            {streamStatus === 'Idle' && !answer && (
              <div className="query-empty-response"><span className="response-spark"><Icon name="spark" size={20} /></span><strong>Your answer will appear here</strong><p>Submit a question to start a streamed investigation.</p></div>
            )}
            {streamError && <div className="query-stream-error" role="alert"><strong>Unable to complete query</strong><span>{streamError}</span></div>}
            {warnings.length > 0 && (
              <div className="query-stream-error" role="status">
                {warnings.map((warning, index) => (
                  <div key={`${warning.code}-${index}`} style={{ display: 'flex', gap: '0.5rem', alignItems: 'baseline', flexWrap: 'wrap' }}>
                    <strong>{warning.code}:</strong>{' '}
                    <span>{warning.message}</span>
                  </div>
                ))}
              </div>
            )}
            {answer && <div className="answer-content">{answer}</div>}
            {traceMeta?.trace_id && (
              <div className="response-evidence-links">
                <span>Trace</span>
                <span className="evidence-id">{traceMeta.trace_id}</span>
              </div>
            )}
            {citations.length > 0 && (
              <div className="response-evidence-links">
                <span>Evidence</span>
                {citations.map((citation) => (
                  <button type="button" key={citation.id} onClick={() => setSelectedCitation(citation)}>
                    <Icon name="file" size={12} />{citation.source}
                  </button>
                ))}
              </div>
            )}
          </section>

          <section className="panel query-history-panel">
            <div className="panel-heading"><div><h2>Query history</h2><p>Resume a recent investigation.</p></div><span className="history-count">{visibleHistory.length} recent</span></div>
            <div className="query-history-list">
              {visibleHistory.map((item) => (
                <button className="query-history-item" key={item.id} type="button" onClick={() => loadHistory(item)}>
                  <span className="history-search-icon"><Icon name="search" size={14} /></span>
                  <span className="history-query-copy"><strong>{item.prompt}</strong><small>{item.time}</small></span>
                  <span className={`history-status ${item.status.toLowerCase().replaceAll(' ', '-')}`}><i className="status-dot" />{item.status}</span>
                </button>
              ))}
              {visibleHistory.length === 0 && <p className="history-empty">No saved queries match your search.</p>}
            </div>
          </section>
        </div>

        <aside className="query-side-column">
          <section className="panel query-config-panel">
            <div className="panel-heading"><div><h2>Query configuration</h2><p>Control temporal scope and tier override.</p></div><span className="panel-icon"><Icon name="settings" size={16} /></span></div>
            <div className="query-config-fields">
              <label className="field-label" htmlFor="query-as-of"><code>as_of</code> · Knowledge available at (UTC ISO-8601)</label>
              <input id="query-as-of" className="ingestion-input" type="datetime-local" value={asOf} onChange={(event) => setAsOf(event.target.value)} />
              <label className="field-label" htmlFor="tier-override"><code>tier_override</code> · Retrieval tier</label>
              <select id="tier-override" className="ingestion-input" value={tierOverride} onChange={(event) => setTierOverride(event.target.value)}>
                {TIER_OPTIONS.map((option) => (
                  <option key={option.value || 'auto'} value={option.value}>{option.label}</option>
                ))}
              </select>
            </div>
          </section>

          <section className="panel query-citation-panel">
            <div className="panel-heading"><div><h2>Citations &amp; evidence</h2><p>Claims linked to their source material.</p></div><span className="count-pill">{citations.length}</span></div>
            {citations.length ? (
              <div className="citation-list">
                {citations.map((citation) => (
                  <button className="citation-item" key={citation.id} type="button" onClick={() => setSelectedCitation(citation)}>
                    <span className="citation-claim">
                      <strong>{citation.claim}{citation.verified ? ' ✓' : ''}</strong>
                      <small>{citation.type} · {citation.source}{citation.locator ? ` · ${citation.locator}` : ''}</small>
                    </span>
                    <Icon name="arrow" size={14} />
                  </button>
                ))}
              </div>
            ) : <div className="citation-empty"><Icon name="file" size={17} /><span>Evidence for important claims will appear here.</span></div>}
          </section>

          <section className="panel investigation-tools-panel">
            <div className="panel-heading"><div><h2>Investigation tools</h2><p>Take the investigation further.</p></div></div>
            <div className="investigation-tool-grid">
              <button type="button" className={activeTool === 'case' ? 'selected' : ''} onClick={() => openTool('case')}><Icon name="file" size={15} /><span>Incident Case Board</span></button>
              <button type="button" className={activeTool === 'compare' ? 'selected' : ''} onClick={() => openTool('compare')}><Icon name="chart" size={15} /><span>Compare results</span></button>
              <button type="button" disabled={!answer} onClick={exportReport}><Icon name="arrow" size={15} /><span>Export Markdown RCA</span></button>
            </div>
            {activeTool === 'case' && (
              <div className="tool-detail-panel">
                <div className="tool-detail-heading"><strong>Incident Case Board</strong><button type="button" onClick={() => setActiveTool('')} aria-label="Close case board">×</button></div>
                {query.trim() && <button className="case-add-button" type="button" onClick={addToCaseBoard}>Add current query to board</button>}
                {caseItems.map((item) => <div className="case-row" key={item.id}><span><strong>{item.title}</strong><small>{item.status}</small></span><button type="button" onClick={() => setCaseItems((items) => items.map((caseItem) => (caseItem.id === item.id ? { ...caseItem, status: 'Resolved' } : caseItem)))}>{item.status === 'Resolved' ? 'Resolved' : 'Resolve'}</button></div>)}
                {caseItems.length === 0 && <p className="tool-empty">Add this query to start an incident case.</p>}
              </div>
            )}
            {activeTool === 'compare' && (
              <div className="tool-detail-panel">
                <div className="tool-detail-heading"><strong>Compare results</strong><button type="button" onClick={() => setActiveTool('')} aria-label="Close result comparison">×</button></div>
                <label className="field-label" htmlFor="compare-query">Compare with a completed query</label>
                <select id="compare-query" className="ingestion-input" value={compareId} onChange={(event) => setCompareId(event.target.value)}>
                  <option value="">Choose a query</option>
                  {comparableQueries.map((item) => <option value={item.id} key={item.id}>{item.prompt}</option>)}
                </select>
                {selectedCompareQuery && answer && <div className="compare-preview"><div><strong>Previous result</strong><p>{selectedCompareQuery.answer}</p></div><div><strong>Current result</strong><p>{answer}</p></div></div>}
                {comparableQueries.length === 0 && <p className="tool-empty">Complete two streamed queries to compare their answers.</p>}
              </div>
            )}
          </section>
        </aside>
      </div>

      {selectedCitation && (
        <div className="evidence-backdrop" onClick={() => setSelectedCitation(null)}>
          <aside className="evidence-drawer panel" role="dialog" aria-modal="true" aria-labelledby="evidence-title" onClick={(event) => event.stopPropagation()}>
            <div className="evidence-drawer-heading"><div><span className="eyebrow"><span /> Source evidence</span><h2 id="evidence-title">{selectedCitation.source}</h2></div><button type="button" className="modal-close" onClick={() => setSelectedCitation(null)} aria-label="Close evidence drawer">×</button></div>
            <div className="evidence-meta">
              <span>{selectedCitation.locator || selectedCitation.type}</span>
              <span className="evidence-id">{selectedCitation.verified ? 'Verified' : 'Unverified'} · {selectedCitation.id}</span>
            </div>
            <div className="evidence-claim"><small>Supports this claim</small><p>{selectedCitation.claim}</p></div>
            {selectedCitation.excerpt && (
              <div className="evidence-excerpt"><small>Evidence excerpt</small><blockquote>{selectedCitation.excerpt}</blockquote></div>
            )}
            <button className="quick-action secondary-action evidence-close-button" type="button" onClick={() => setSelectedCitation(null)}>Close evidence</button>
          </aside>
        </div>
      )}
    </>
  );
}

export default QueryWorkspaceScreen;
