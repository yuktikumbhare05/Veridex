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

const sources = ['Internal docs', 'Incident reports', 'GitHub repositories', 'Runbooks'];

function QueryWorkspaceScreen({ Icon, search }) {
  const [query, setQuery] = useState('');
  const [history, setHistory] = useState(initialHistory);
  const [asOf, setAsOf] = useState('');
  const [retrievalTier, setRetrievalTier] = useState('hybrid');
  const [searchFilter, setSearchFilter] = useState('hybrid');
  const [numResults, setNumResults] = useState('10');
  const [documentFilter, setDocumentFilter] = useState('');
  const [sourceFilters, setSourceFilters] = useState(sources);
  const [answer, setAnswer] = useState('');
  const [explanation, setExplanation] = useState('');
  const [findings, setFindings] = useState([]);
  const [citations, setCitations] = useState([]);
  const [confidence, setConfidence] = useState(null);
  const [affectedServices, setAffectedServices] = useState([]);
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
    setExplanation('');
    setFindings([]);
    setCitations([]);
    setConfidence(null);
    setAffectedServices([]);
    setStreamError('');
    setStreamStatus('Idle');
  };

  const receiveEvent = (event, state) => {
    const { data } = event;
    switch (event.event) {
      case 'answer_delta': {
        if (typeof data?.text !== 'string') throw new Error('The answer_delta event is missing its text.');
        answerRef.current += data.text;
        setAnswer(answerRef.current);
        break;
      }
      case 'explanation': {
        if (typeof data?.text !== 'string') throw new Error('The explanation event is missing its text.');
        state.explanation = data.text;
        setExplanation(data.text);
        break;
      }
      case 'finding': {
        if (typeof data?.text !== 'string') throw new Error('The finding event is missing its text.');
        if (data.citation_ids !== undefined && (!Array.isArray(data.citation_ids) || data.citation_ids.some((id) => typeof id !== 'string'))) {
          throw new Error('The finding event contains invalid citation IDs.');
        }
        const finding = { id: `${Date.now()}-${state.findings.length}`, text: data.text, citationIds: data.citation_ids || [] };
        state.findings = [...state.findings, finding];
        setFindings(state.findings);
        break;
      }
      case 'citation': {
        if (!data?.id || !data.claim || !data.source || !data.excerpt) {
          throw new Error('A citation event is missing required claim or evidence details.');
        }
        const citation = {
          id: String(data.id),
          claim: String(data.claim),
          source: String(data.source),
          locator: data.locator ? String(data.locator) : '',
          excerpt: String(data.excerpt),
        };
        state.citations = [...state.citations.filter((item) => item.id !== citation.id), citation];
        setCitations(state.citations);
        break;
      }
      case 'confidence': {
        const score = Number(data?.score);
        if (!Number.isFinite(score) || score < 0 || score > 1) throw new Error('The confidence event contains an invalid score.');
        const result = { score, label: typeof data.label === 'string' ? data.label : `${Math.round(score * 100)}%` };
        state.confidence = result;
        setConfidence(result);
        break;
      }
      case 'blast_radius': {
        if (!Array.isArray(data?.services) || data.services.some((service) => typeof service !== 'string')) {
          throw new Error('The blast_radius event must include a services list.');
        }
        state.affectedServices = data.services;
        setAffectedServices(data.services);
        break;
      }
      case 'done':
        setStreamStatus('Complete');
        break;
      case 'error':
        throw new Error(data?.message || 'The query service reported an error.');
      default:
        throw new Error(`Unsupported query stream event: ${event.event}.`);
    }
  };

  const runQuery = async (event) => {
    event.preventDefault();
    const prompt = query.trim();
    if (!prompt || isStreaming) return;

    controllerRef.current?.abort();
    const controller = new AbortController();
    const queryId = `query-${Date.now()}`;
    const streamState = { explanation: '', findings: [], citations: [], confidence: null, affectedServices: [] };
    controllerRef.current = controller;
    activeQueryIdRef.current = queryId;
    answerRef.current = '';
    setAnswer('');
    setExplanation('');
    setFindings([]);
    setCitations([]);
    setConfidence(null);
    setAffectedServices([]);
    setStreamError('');
    setStreamStatus('Connecting');
    setHistory((items) => [{ id: queryId, prompt, time: 'Just now', status: 'Streaming', answer: '' }, ...items]);

    const saveResult = (status) => {
      updateHistory(queryId, {
        status,
        answer: answerRef.current,
        explanation: streamState.explanation,
        findings: streamState.findings,
        citations: streamState.citations,
        confidence: streamState.confidence,
      });
    };

    try {
      await streamQuery({
        query: prompt,
        as_of: asOf || null,
        retrieval_tier: retrievalTier,
        search_filter: searchFilter,
        num_results: Number(numResults),
        source_types: sourceFilters,
        document_filter: documentFilter.split(',').map((name) => name.trim()).filter(Boolean),
      }, (streamEvent) => {
        setStreamStatus((status) => status === 'Connecting' ? 'Streaming' : status);
        receiveEvent(streamEvent, streamState);
      }, controller.signal);
      setStreamStatus((status) => status === 'Error' ? status : 'Complete');
      saveResult('Complete');
    } catch (error) {
      if (controller.signal.aborted) return;
      const message = error instanceof Error ? error.message : 'The query stream failed unexpectedly.';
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
    setExplanation(item.explanation || '');
    setFindings(item.findings || []);
    setCitations(item.citations || []);
    setConfidence(item.confidence || null);
    setAffectedServices(item.affectedServices || []);
    setStreamError('');
    setStreamStatus(item.answer ? 'Complete' : 'Idle');
  };

  const toggleSource = (source) => {
    setSourceFilters((current) => current.includes(source)
      ? current.filter((item) => item !== source)
      : [...current, source]);
  };

  const addToCaseBoard = () => {
    if (!query.trim()) return;
    setCaseItems((items) => [{ id: `${Date.now()}`, title: query.trim(), status: 'Investigating' }, ...items]);
  };

  const exportReport = () => {
    const markdown = buildRcaMarkdown({ query, answer, explanation, findings, citations, confidence });
    downloadRcaMarkdown(markdown, 'veridex-rca.md');
  };

  const openTool = (tool) => setActiveTool((current) => current === tool ? '' : tool);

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
                <i className="status-dot" />{streamStatus === 'Connecting' ? 'Connecting' : streamStatus === 'Streaming' ? 'Streaming response' : streamStatus}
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
              <div><h2>AI response</h2><p>Answer, reasoning, and evidence from your knowledge base.</p></div>
              {confidence && <span className="confidence-pill"><i />{confidence.label} confidence</span>}
            </div>
            {streamStatus === 'Idle' && !answer && (
              <div className="query-empty-response"><span className="response-spark"><Icon name="spark" size={20} /></span><strong>Your answer will appear here</strong><p>Submit a question to start a streamed investigation.</p></div>
            )}
            {streamError && <div className="query-stream-error" role="alert"><strong>Unable to complete query</strong><span>{streamError}</span></div>}
            {answer && <div className="answer-content">{answer}</div>}
            {explanation && <div className="answer-explanation"><h3>Explanation</h3><p>{explanation}</p></div>}
            {findings.length > 0 && (
              <div className="key-findings">
                <h3>Key findings</h3>
                {findings.map((finding) => (
                  <div className="finding-row" key={finding.id}>
                    <i className="finding-marker" /><span>{finding.text}</span>
                    {finding.citationIds.map((citationId) => {
                      const citation = citations.find((item) => item.id === citationId);
                      return citation ? <button type="button" className="inline-citation" key={citationId} onClick={() => setSelectedCitation(citation)}>Evidence <Icon name="arrow" size={11} /></button> : null;
                    })}
                  </div>
                ))}
              </div>
            )}
            {citations.length > 0 && (
              <div className="response-evidence-links">
                <span>Evidence</span>
                {citations.map((citation) => <button type="button" key={citation.id} onClick={() => setSelectedCitation(citation)}><Icon name="file" size={12} />{citation.source}</button>)}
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
                  <span className={`history-status ${item.status.toLowerCase()}`}><i className="status-dot" />{item.status}</span>
                </button>
              ))}
              {visibleHistory.length === 0 && <p className="history-empty">No saved queries match your search.</p>}
            </div>
          </section>
        </div>

        <aside className="query-side-column">
          <section className="panel query-config-panel">
            <div className="panel-heading"><div><h2>Query configuration</h2><p>Control how Veridex searches your sources.</p></div><span className="panel-icon"><Icon name="settings" size={16} /></span></div>
            <div className="query-config-fields">
              <label className="field-label" htmlFor="query-as-of"><code>as_of</code> · Knowledge available at</label>
              <input id="query-as-of" className="ingestion-input" type="datetime-local" value={asOf} onChange={(event) => setAsOf(event.target.value)} />
              <label className="field-label" htmlFor="retrieval-tier">Retrieval tier</label>
              <select id="retrieval-tier" className="ingestion-input" value={retrievalTier} onChange={(event) => setRetrievalTier(event.target.value)}>
                <option value="exact">Tier 0 · Exact match</option>
                <option value="semantic">Tier 1 · Semantic</option>
                <option value="hybrid">Tier 2 · Hybrid retrieval</option>
              </select>
              <label className="field-label" htmlFor="search-filter">Search filter</label>
              <select id="search-filter" className="ingestion-input" value={searchFilter} onChange={(event) => setSearchFilter(event.target.value)}>
                <option value="hybrid">Hybrid search</option>
                <option value="semantic">Semantic similarity</option>
                <option value="keyword">Keyword match</option>
              </select>
              <div className="query-config-split">
                <div><label className="field-label" htmlFor="result-count">Number of results</label><select id="result-count" className="ingestion-input" value={numResults} onChange={(event) => setNumResults(event.target.value)}><option value="5">5 results</option><option value="10">10 results</option><option value="20">20 results</option></select></div>
                <div><label className="field-label" htmlFor="document-filter">Relevant docs</label><input id="document-filter" className="ingestion-input" value={documentFilter} onChange={(event) => setDocumentFilter(event.target.value)} placeholder="Filter by name" /></div>
              </div>
              <fieldset className="source-filter-fieldset">
                <legend>Knowledge sources</legend>
                {sources.map((source) => (
                  <label className="source-filter-option" key={source}><input type="checkbox" checked={sourceFilters.includes(source)} onChange={() => toggleSource(source)} /><span>{source}</span></label>
                ))}
              </fieldset>
            </div>
          </section>

          <section className="panel query-citation-panel">
            <div className="panel-heading"><div><h2>Citations &amp; evidence</h2><p>Claims linked to their source material.</p></div><span className="count-pill">{citations.length}</span></div>
            {citations.length ? (
              <div className="citation-list">
                {citations.map((citation) => (
                  <button className="citation-item" key={citation.id} type="button" onClick={() => setSelectedCitation(citation)}>
                    <span className="citation-claim"><strong>{citation.claim}</strong><small>{citation.source}{citation.locator ? ` · ${citation.locator}` : ''}</small></span>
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
              <button type="button" className={activeTool === 'blast' ? 'selected' : ''} onClick={() => openTool('blast')}><Icon name="nodes" size={15} /><span>Blast Radius</span></button>
              <button type="button" className={activeTool === 'compare' ? 'selected' : ''} onClick={() => openTool('compare')}><Icon name="chart" size={15} /><span>Compare results</span></button>
              <button type="button" disabled={!answer} onClick={exportReport}><Icon name="arrow" size={15} /><span>Export Markdown RCA</span></button>
            </div>
            {activeTool === 'case' && (
              <div className="tool-detail-panel">
                <div className="tool-detail-heading"><strong>Incident Case Board</strong><button type="button" onClick={() => setActiveTool('')} aria-label="Close case board">×</button></div>
                {query.trim() && <button className="case-add-button" type="button" onClick={addToCaseBoard}>Add current query to board</button>}
                {caseItems.map((item) => <div className="case-row" key={item.id}><span><strong>{item.title}</strong><small>{item.status}</small></span><button type="button" onClick={() => setCaseItems((items) => items.map((caseItem) => caseItem.id === item.id ? { ...caseItem, status: 'Resolved' } : caseItem))}>{item.status === 'Resolved' ? 'Resolved' : 'Resolve'}</button></div>)}
                {caseItems.length === 0 && <p className="tool-empty">Add this query to start an incident case.</p>}
              </div>
            )}
            {activeTool === 'blast' && (
              <div className="tool-detail-panel">
                <div className="tool-detail-heading"><strong>Blast Radius</strong><button type="button" onClick={() => setActiveTool('')} aria-label="Close blast radius">×</button></div>
                {affectedServices.length ? <div className="service-impact-list">{affectedServices.map((service) => <span key={service}><i className="status-dot warning-dot" />{service}</span>)}</div> : <p className="tool-empty">Impacted services will be listed when the query stream returns a blast_radius event.</p>}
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
            <div className="evidence-meta"><span>{selectedCitation.locator || 'Source document'}</span><span className="evidence-id">Citation {selectedCitation.id}</span></div>
            <div className="evidence-claim"><small>Supports this claim</small><p>{selectedCitation.claim}</p></div>
            <div className="evidence-excerpt"><small>Evidence excerpt</small><blockquote>{selectedCitation.excerpt}</blockquote></div>
            <button className="quick-action secondary-action evidence-close-button" type="button" onClick={() => setSelectedCitation(null)}>Close evidence</button>
          </aside>
        </div>
      )}
    </>
  );
}

export default QueryWorkspaceScreen;