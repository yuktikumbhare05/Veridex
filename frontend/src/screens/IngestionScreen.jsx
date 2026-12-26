import { useMemo, useRef, useState } from 'react';
import { apiClient } from '../services/apiClient.js';

const supportedExtensions = ['.md', '.txt', '.json', '.pdf'];
const stages = [
  'PENDING',
  'PARSED',
  'CHUNKED',
  'EMBEDDED',
  'GRAPH_EXTRACTED',
  'READY',
];

const startingDocuments = [
  { id: 'doc-1', name: 'engineering-handbook.pdf', type: 'PDF', version: 'v2.1', date: 'Dec 24, 2026', status: 'Indexed', source: 'Internal docs', tags: ['engineering', 'handbook'], metadata: { team: 'Platform' }, archived: false },
  { id: 'doc-2', name: 'incident-redis-timeout.md', type: 'Markdown', version: 'v1.0', date: 'Dec 24, 2026', status: 'Processing', source: 'Incident report', tags: ['incident', 'payments'], metadata: { team: 'Payments' }, archived: false },
  { id: 'doc-3', name: 'api-gateway-changelog.json', type: 'JSON', version: 'v3.4', date: 'Dec 23, 2026', status: 'Indexed', source: 'GitHub repository', tags: ['api', 'gateway'], metadata: { team: 'Platform' }, archived: false },
];

function formatSize(bytes) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getFileType(name) {
  const extension = name.split('.').pop()?.toLowerCase();
  if (extension === 'md') return 'Markdown';
  return extension?.toUpperCase() || 'File';
}

function IngestionScreen({ Icon, search }) {
  const fileInput = useRef(null);
  const [selectedFiles, setSelectedFiles] = useState([]);
  const [documents, setDocuments] = useState(startingDocuments);
  const [isDragging, setIsDragging] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [sourceType, setSourceType] = useState('Internal docs');
  const [documentName, setDocumentName] = useState('');
  const [version, setVersion] = useState('v1.0');
  const [metadataKey, setMetadataKey] = useState('team');
  const [metadataValue, setMetadataValue] = useState('');
  const [tags, setTags] = useState('');
  const [pasteType, setPasteType] = useState('Engineering notes');
  const [pasteContent, setPasteContent] = useState('');
  const [notification, setNotification] = useState('');
  const [libraryFilter, setLibraryFilter] = useState('All documents');
  const [trackerDocument, setTrackerDocument] = useState('incident-redis-timeout.md');
  const [activeStage, setActiveStage] = useState(3);
  const [trackerStatus, setTrackerStatus] = useState('Processing');
  const [modal, setModal] = useState(null);
  const [versionDraft, setVersionDraft] = useState('');
  const [validationError, setValidationError] = useState('');

  const filteredDocuments = useMemo(() => {
    const query = search.trim().toLowerCase();
    return documents.filter((document) => {
      const matchesFilter = libraryFilter === 'All documents'
        || (libraryFilter === 'Archived' ? document.archived : !document.archived);
      const searchable = `${document.name} ${document.type} ${document.source} ${document.tags.join(' ')}`.toLowerCase();
      return matchesFilter && searchable.includes(query);
    });
  }, [documents, libraryFilter, search]);

  const addFiles = (fileList) => {
    const incoming = Array.from(fileList || []);
    const accepted = incoming.filter((file) => {
      const extension = `.${file.name.split('.').pop()?.toLowerCase()}`;
      return supportedExtensions.includes(extension);
    });
    const rejected = incoming.filter((file) => !accepted.includes(file));
    setSelectedFiles((current) => [
      ...current,
      ...accepted.map((file, index) => ({
        id: `${Date.now()}-${index}-${file.name}`,
        file,
      })),
    ]);
    setValidationError(rejected.length
      ? `Unsupported format${rejected.length > 1 ? 's' : ''} (allowed: ${supportedExtensions.join(', ')}): ${rejected.map((file) => file.name).join(', ')}`
      : '');
    if (accepted.length) setNotification(`${accepted.length} file${accepted.length === 1 ? '' : 's'} staged and ready to ingest.`);
  };

  const createDocument = ({ id, name, type, versionLabel, status = 'Queued' }) => ({
    id: id || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name,
    type,
    version: versionLabel || version.trim() || 'v1.0',
    date: new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', year: 'numeric' }).format(new Date()),
    status,
    source: sourceType,
    tags: tags.split(',').map((tag) => tag.trim()).filter(Boolean),
    metadata: metadataKey.trim() && metadataValue.trim() ? { [metadataKey.trim()]: metadataValue.trim() } : {},
    archived: false,
  });

  const pollJobStatus = (jobId, docId, docName) => {
    if (!jobId) return;
    let attempts = 0;
    const timer = globalThis.setInterval(async () => {
      attempts += 1;
      try {
        const job = await apiClient.get(`/ingest/${jobId}`);
        const stage = job?.stage || job?.status || 'PENDING';
        const stageIdx = Math.max(0, stages.indexOf(stage));
        setTrackerDocument(docName);
        setActiveStage(stage === 'READY' ? stages.length - 1 : stageIdx);
        setTrackerStatus(job?.status || stage);
        setDocuments((current) => current.map((doc) => (
          doc.id === docId ? { ...doc, status: job?.status || stage } : doc
        )));
        if (['READY', 'FAILED', 'DEAD_LETTER'].includes(job?.status) || stage === 'READY' || attempts >= 20) {
          globalThis.clearInterval(timer);
        }
      } catch {
        if (attempts >= 5) globalThis.clearInterval(timer);
      }
    }, 1500);
  };

  const queueSelectedFiles = async () => {
    if (!selectedFiles.length || isUploading) return;
    setIsUploading(true);
    setValidationError('');
    setNotification('');

    const uploadedDocs = [];
    const droppedFiles = [];
    const failed = [];

    for (const { file } of selectedFiles) {
      const title = documentName.trim() && selectedFiles.length === 1 ? documentName.trim() : file.name;
      const formData = new FormData();
      formData.append('file', file);
      if (title) formData.append('title', title);
      formData.append('source_uri', `upload://${file.name}`);

      const metadata = {};
      if (metadataKey.trim() && metadataValue.trim()) {
        metadata[metadataKey.trim()] = metadataValue.trim();
      }
      const parsedTags = tags.split(',').map((tag) => tag.trim()).filter(Boolean);
      if (parsedTags.length) metadata.tags = parsedTags;
      if (Object.keys(metadata).length) {
        formData.append('metadata', JSON.stringify(metadata));
      }

      try {
        const result = await apiClient.post('/ingest', formData);
        if (result?.dropped) {
          droppedFiles.push(`${file.name} (${result.reason || 'noise filtered'})`);
          continue;
        }
        const stageIndex = result?.stage ? Math.max(0, stages.indexOf(result.stage)) : 0;
        const createdDoc = createDocument({
          id: result?.document_id || undefined,
          name: title,
          type: getFileType(file.name),
          versionLabel: result?.version ? `v${result.version}` : version.trim() || 'v1.0',
          status: result?.status || 'Queued',
        });
        uploadedDocs.push(createdDoc);
        setTrackerDocument(title);
        setActiveStage(stageIndex);
        setTrackerStatus(result?.stage || result?.status || 'PENDING');
        pollJobStatus(result?.job_id, createdDoc.id, title);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Upload failed.';
        failed.push(`${file.name}: ${message}`);
      }
    }

    if (uploadedDocs.length || droppedFiles.length) {
      if (uploadedDocs.length) {
        setDocuments((current) => [...uploadedDocs, ...current]);
      }
      const parts = [];
      if (uploadedDocs.length) {
        parts.push(`${uploadedDocs.length} document${uploadedDocs.length === 1 ? '' : 's'} submitted to POST /api/v1/ingest.`);
      }
      if (droppedFiles.length) {
        parts.push(`Filtered by Signal Triage: ${droppedFiles.join(', ')}.`);
      }
      setNotification(parts.join(' '));
      setSelectedFiles([]);
      setDocumentName('');
    }

    if (failed.length) {
      setValidationError(failed.join(' | '));
    }

    setIsUploading(false);
  };

  const queuePastedText = async () => {
    if (!pasteContent.trim() || isUploading) {
      if (!pasteContent.trim()) {
        setValidationError('Add some text before queuing it for ingestion.');
      }
      return;
    }
    setIsUploading(true);
    setValidationError('');
    setNotification('');

    const name = documentName.trim() || `${pasteType.toLowerCase().replaceAll(' ', '-')}-${Date.now()}.txt`;
    const metadata = {};
    if (metadataKey.trim() && metadataValue.trim()) {
      metadata[metadataKey.trim()] = metadataValue.trim();
    }
    const parsedTags = tags.split(',').map((tag) => tag.trim()).filter(Boolean);
    if (parsedTags.length) metadata.tags = parsedTags;

    try {
      const result = await apiClient.post('/ingest/paste', {
        title: name,
        source_uri: `paste://${name}`,
        content: pasteContent,
        content_type: 'text/markdown',
        access_scope: 'internal',
        metadata,
      });

      if (result?.dropped) {
        setNotification(`Paste filtered by Signal Triage (${result.reason || 'low signal'}).`);
        setPasteContent('');
        return;
      }

      const newDocument = createDocument({
        id: result?.document_id || undefined,
        name,
        type: 'Text',
        versionLabel: result?.version ? `v${result.version}` : version.trim() || 'v1.0',
        status: result?.status || 'PENDING',
      });
      setDocuments((current) => [newDocument, ...current]);
      setTrackerDocument(name);
      setActiveStage(result?.stage ? Math.max(0, stages.indexOf(result.stage)) : 0);
      setTrackerStatus(result?.stage || result?.status || 'PENDING');
      setNotification('Pasted text submitted to POST /api/v1/ingest/paste.');
      setPasteContent('');
      setDocumentName('');
      pollJobStatus(result?.job_id, newDocument.id, name);
    } catch (error) {
      setValidationError(error instanceof Error ? error.message : 'Failed to ingest pasted text.');
    } finally {
      setIsUploading(false);
    }
  };

  const updateDocumentVersion = () => {
    if (!versionDraft.trim()) return;
    setDocuments((current) => current.map((document) => (
      document.id === modal.document.id
        ? { ...document, version: versionDraft.trim(), status: 'Queued' }
        : document
    )));
    setTrackerDocument(modal.document.name);
    setActiveStage(0);
    setTrackerStatus('Queued');
    setNotification(`Version updated to ${versionDraft.trim()} and queued for re-indexing.`);
    setModal(null);
  };

  const archiveDocument = (document) => {
    setDocuments((current) => current.map((item) => (
      item.id === document.id ? { ...item, archived: true, status: 'Archived' } : item
    )));
    setNotification(`${document.name} moved to archived documents.`);
  };

  const restoreDocument = (document) => {
    setDocuments((current) => current.map((item) => (
      item.id === document.id ? { ...item, archived: false, status: 'Indexed' } : item
    )));
    setNotification(`${document.name} restored to the library.`);
  };

  return (
    <>
      <section className="page-heading ingestion-page-heading">
        <div>
          <div className="eyebrow"><span /> Knowledge management</div>
          <h1>Knowledge ingestion</h1>
          <p>Bring your team&apos;s documents and engineering context into Veridex.</p>
        </div>
        <div className="ingestion-heading-meta"><span className="status-dot green" /> Knowledge base ready</div>
      </section>

      {(notification || validationError) && (
        <div className={`ingestion-notice${validationError ? ' is-error' : ''}`} role={validationError ? 'alert' : 'status'}>
          <span>{validationError || notification}</span>
          <button type="button" onClick={() => { setNotification(''); setValidationError(''); }} aria-label="Dismiss message">×</button>
        </div>
      )}

      <div className="ingestion-workbench">
        <div className="ingestion-left-column">
          <section className="panel ingestion-screen-panel upload-panel">
            <div className="panel-heading">
              <div><h2>Upload documents</h2><p>Import files via <code>POST /api/v1/ingest</code> (max 10 MB).</p></div>
              <span className="panel-icon"><Icon name="file" size={17} /></span>
            </div>
            <div
              className={`dropzone${isDragging ? ' is-dragging' : ''}`}
              onDragEnter={(event) => { event.preventDefault(); setIsDragging(true); }}
              onDragOver={(event) => event.preventDefault()}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) setIsDragging(false);
              }}
              onDrop={(event) => {
                event.preventDefault();
                setIsDragging(false);
                addFiles(event.dataTransfer.files);
              }}
            >
              <span className="dropzone-icon"><Icon name="file" size={21} /></span>
              <strong>Drag and drop your files here</strong>
              <span>or browse from your device</span>
              <button className="quick-action secondary-action browse-button" type="button" onClick={() => fileInput.current?.click()}>
                Browse files
              </button>
              <input
                ref={fileInput}
                className="sr-only"
                type="file"
                multiple
                accept={supportedExtensions.join(',')}
                aria-label="Browse files to upload"
                onChange={(event) => {
                  addFiles(event.target.files);
                  event.target.value = '';
                }}
              />
            </div>
            <div className="format-hint">
              <span>Supported formats</span>
              <div>{supportedExtensions.map((extension) => <span className="format-pill" key={extension}>{extension}</span>)}</div>
            </div>
            {selectedFiles.length > 0 && (
              <div className="staged-files">
                <div className="staged-header"><strong>{selectedFiles.length} file{selectedFiles.length === 1 ? '' : 's'} staged</strong><button type="button" onClick={() => setSelectedFiles([])}>Clear all</button></div>
                {selectedFiles.map(({ id, file }) => (
                  <div className="staged-file" key={id}>
                    <span className="queue-file-icon"><Icon name="file" size={15} /></span>
                    <span className="staged-file-copy"><strong>{file.name}</strong><small>{formatSize(file.size)} · Ready to upload</small></span>
                    <span className="staged-progress"><span><i /></span><small>Ready</small></span>
                    <button className="remove-file" type="button" onClick={() => setSelectedFiles((current) => current.filter((item) => item.id !== id))} aria-label={`Remove ${file.name}`}>×</button>
                  </div>
                ))}
                <button className="quick-action primary-action queue-files-button" type="button" disabled={isUploading} onClick={queueSelectedFiles}>
                  {isUploading ? 'Uploading…' : 'Upload to /api/v1/ingest'} <Icon name="arrow" size={15} />
                </button>
              </div>
            )}
          </section>

          <section className="panel ingestion-screen-panel paste-panel">
            <div className="panel-heading">
              <div><h2>Quick paste</h2><p>Add useful context without uploading a file.</p></div>
              <span className="panel-icon"><Icon name="spark" size={17} /></span>
            </div>
            <label className="field-label" htmlFor="paste-type">Content type</label>
            <select id="paste-type" className="ingestion-input paste-type" value={pasteType} onChange={(event) => setPasteType(event.target.value)}>
              <option>Error logs</option>
              <option>Technical documentation</option>
              <option>Code snippets</option>
              <option>Incident reports</option>
              <option>Engineering notes</option>
            </select>
            <label className="sr-only" htmlFor="paste-content">Paste logs, documentation, code, or engineering notes</label>
            <textarea id="paste-content" className="ingestion-input paste-textarea" value={pasteContent} onChange={(event) => setPasteContent(event.target.value)} placeholder="Paste error logs, technical documentation, code snippets, incident reports, or engineering notes..." />
            <div className="paste-footer"><span>{pasteContent.length.toLocaleString()} characters</span><button className="quick-action primary-action" type="button" disabled={!pasteContent.trim()} onClick={queuePastedText}>Add text to queue <Icon name="arrow" size={14} /></button></div>
          </section>
        </div>

        <div className="ingestion-right-column">
          <section className="panel ingestion-screen-panel config-panel">
            <div className="panel-heading">
              <div><h2>Ingestion configuration</h2><p>Enrich content with useful context and version details.</p></div>
              <span className="panel-icon"><Icon name="settings" size={17} /></span>
            </div>
            <div className="config-fields">
              <label className="field-label" htmlFor="document-name">Document name</label>
              <input id="document-name" className="ingestion-input" value={documentName} onChange={(event) => setDocumentName(event.target.value)} placeholder="Uses the uploaded file name if blank" />
              <label className="field-label" htmlFor="source-type">Source type</label>
              <select id="source-type" className="ingestion-input" value={sourceType} onChange={(event) => setSourceType(event.target.value)}>
                <option>Internal docs</option>
                <option>Incident report</option>
                <option>GitHub repository</option>
                <option>Confluence</option>
                <option>Jira</option>
                <option>Quick paste</option>
              </select>
              <div className="config-two-column">
                <div><label className="field-label" htmlFor="document-version">Version</label><input id="document-version" className="ingestion-input" value={version} onChange={(event) => setVersion(event.target.value)} placeholder="v1.0" /></div>
                <div><label className="field-label" htmlFor="document-tags">Tags</label><input id="document-tags" className="ingestion-input" value={tags} onChange={(event) => setTags(event.target.value)} placeholder="api, platform" /></div>
              </div>
              <label className="field-label" htmlFor="metadata-key">Metadata</label>
              <div className="metadata-fields">
                <input id="metadata-key" className="ingestion-input" value={metadataKey} onChange={(event) => setMetadataKey(event.target.value)} aria-label="Metadata key" placeholder="Key" />
                <input className="ingestion-input" value={metadataValue} onChange={(event) => setMetadataValue(event.target.value)} aria-label="Metadata value" placeholder="Value" />
              </div>
            </div>
            <p className="config-note"><Icon name="spark" size={13} /> Metadata and tags improve retrieval precision.</p>
          </section>

          <section className="panel ingestion-screen-panel tracker-panel">
            <div className="panel-heading">
              <div><h2>Live processing tracker</h2><p>Current document pipeline</p></div>
              <span className={`tracker-state ${trackerStatus === 'Processing' ? 'processing' : 'queued'}`}><i className="status-dot" />{trackerStatus}</span>
            </div>
            <div className="tracker-document"><span className="queue-file-icon"><Icon name="file" size={15} /></span><strong>{trackerDocument}</strong><span>{Math.min(activeStage + 1, stages.length)}/{stages.length}</span></div>
            <div className="tracker-progress"><span><i style={{ width: `${((activeStage + 1) / stages.length) * 100}%` }} /></span><small>{Math.round(((activeStage + 1) / stages.length) * 100)}%</small></div>
            <ol className="stage-list">
              {stages.map((stage, index) => {
                const complete = index < activeStage;
                const current = index === activeStage;
                return (
                  <li className={`${complete ? 'is-complete' : ''}${current ? ' is-current' : ''}`} key={stage}>
                    <span className="stage-marker">{complete ? '✓' : index + 1}</span>
                    <span>{stage}</span>
                    <small>{complete ? 'Completed' : current ? 'Current' : 'Waiting'}</small>
                  </li>
                );
              })}
            </ol>
          </section>
        </div>
      </div>

      <section className="panel ingestion-screen-panel library-panel">
        <div className="panel-heading library-heading">
          <div><h2>Document library <span className="count-pill">{documents.filter((document) => !document.archived).length}</span></h2><p>Manage indexed sources and document versions.</p></div>
          <label className="library-filter-wrap"><span className="sr-only">Filter documents</span><select className="ingestion-input" value={libraryFilter} onChange={(event) => setLibraryFilter(event.target.value)}><option>All documents</option><option>Active</option><option>Archived</option></select></label>
        </div>
        <div className="table-scroll ingestion-library-scroll">
          <table className="ingestion-library">
            <thead><tr><th>Document name</th><th>Type</th><th>Version</th><th>Upload date</th><th>Processing status</th><th>Actions</th></tr></thead>
            <tbody>
              {filteredDocuments.map((document) => (
                <tr className={document.archived ? 'archived-row' : ''} key={document.id}>
                  <td><span className="library-document-name"><span className="queue-file-icon"><Icon name="file" size={15} /></span><span>{document.name}<small>{document.source}</small></span></span></td>
                  <td>{document.type}</td>
                  <td><span className="version-pill">{document.version}</span></td>
                  <td>{document.date}</td>
                  <td><span className={`library-status ${document.status.toLowerCase().replaceAll(' ', '-')}`}><i className="status-dot" />{document.status}</span></td>
                  <td><div className="library-actions">
                    <button type="button" onClick={() => setModal({ type: 'view', document })}>View</button>
                    {!document.archived && <button type="button" onClick={() => { setVersionDraft(document.version); setModal({ type: 'version', document }); }}>Version</button>}
                    {document.archived
                      ? <button type="button" onClick={() => restoreDocument(document)}>Restore</button>
                      : <button className="archive-action" type="button" onClick={() => archiveDocument(document)}>Archive</button>}
                  </div></td>
                </tr>
              ))}
              {filteredDocuments.length === 0 && <tr><td className="empty-state" colSpan="6">No documents match this filter.</td></tr>}
            </tbody>
          </table>
        </div>
      </section>

      {modal && (
        <div className="modal-backdrop" onClick={() => setModal(null)}>
          <section className="query-modal panel ingestion-modal" role="dialog" aria-modal="true" aria-labelledby="document-modal-title" onClick={(event) => event.stopPropagation()}>
            <button className="modal-close" type="button" onClick={() => setModal(null)} aria-label="Close document details">×</button>
            <div className="eyebrow"><span /> Document library</div>
            <h2 id="document-modal-title">{modal.document.name}</h2>
            {modal.type === 'view' ? (
              <dl>
                <div><dt>Type</dt><dd>{modal.document.type}</dd></div>
                <div><dt>Source</dt><dd>{modal.document.source}</dd></div>
                <div><dt>Version</dt><dd>{modal.document.version}</dd></div>
                <div><dt>Upload date</dt><dd>{modal.document.date}</dd></div>
                <div><dt>Processing status</dt><dd>{modal.document.status}</dd></div>
                <div><dt>Tags</dt><dd>{modal.document.tags.join(', ') || 'None'}</dd></div>
                <div><dt>Metadata</dt><dd>{Object.entries(modal.document.metadata).map(([key, value]) => `${key}: ${value}`).join(', ') || 'None'}</dd></div>
              </dl>
            ) : (
              <div className="version-edit">
                <label className="field-label" htmlFor="version-update">New version</label>
                <input id="version-update" className="ingestion-input" value={versionDraft} onChange={(event) => setVersionDraft(event.target.value)} autoFocus />
                <p>Saving a new version will queue this document for re-indexing.</p>
                <button className="quick-action primary-action" type="button" disabled={!versionDraft.trim()} onClick={updateDocumentVersion}>Save version</button>
              </div>
            )}
          </section>
        </div>
      )}
    </>
  );
}

export default IngestionScreen;
