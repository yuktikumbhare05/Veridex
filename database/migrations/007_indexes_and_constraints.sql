-- Veridex Migration 007: Unique Constraints, Cross-Table FKs & Indexes
-- Purely idempotent DDL: safe to re-run repeatedly with zero extra tables.

-- 1. Mandatory Unique Constraints & Deferred Cross-Table FK
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'uq_documents_ws_uri_hash_ver'
          AND conrelid = 'documents'::regclass
    ) THEN
        ALTER TABLE documents
            ADD CONSTRAINT uq_documents_ws_uri_hash_ver
            UNIQUE (workspace_id, source_uri, content_hash, version);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'uq_chunks_doc_idx_hash'
          AND conrelid = 'chunks'::regclass
    ) THEN
        ALTER TABLE chunks
            ADD CONSTRAINT uq_chunks_doc_idx_hash
            UNIQUE (document_id, chunk_index, content_hash);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'uq_case_pins_unique_item'
          AND conrelid = 'case_pins'::regclass
    ) THEN
        ALTER TABLE case_pins
            ADD CONSTRAINT uq_case_pins_unique_item
            UNIQUE (case_id, item_type, item_id);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'fk_case_messages_trace_id'
          AND conrelid = 'case_messages'::regclass
    ) THEN
        ALTER TABLE case_messages
            ADD CONSTRAINT fk_case_messages_trace_id
            FOREIGN KEY (trace_id)
            REFERENCES query_traces(trace_id)
            ON DELETE SET NULL;
    END IF;
END
$$;

-- 2. HNSW Vector Indexes (pgvector, cosine distance, 768 dims)
CREATE INDEX IF NOT EXISTS idx_chunks_embedding_hnsw
    ON chunks USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS idx_entities_name_embedding_hnsw
    ON entities USING hnsw (name_embedding vector_cosine_ops);

-- 3. Full-Text Search (tsvector) & Fuzzy Trigram (pg_trgm) GIN Indexes
CREATE INDEX IF NOT EXISTS idx_chunks_tsv_gin
    ON chunks USING gin (tsv);

CREATE INDEX IF NOT EXISTS idx_entities_canonical_name_trgm
    ON entities USING gin (canonical_name gin_trgm_ops);

-- 4. Bi-Temporal Graph & Blast-Radius Composite B-Tree Indexes
CREATE INDEX IF NOT EXISTS idx_edges_temporal_lookup
    ON edges (workspace_id, source_entity_id, target_entity_id, relation_type, valid_from, invalid_at);

CREATE INDEX IF NOT EXISTS idx_edges_reverse_blast_radius
    ON edges (workspace_id, target_entity_id, invalid_at);

CREATE INDEX IF NOT EXISTS idx_edges_evidence_chunk_id
    ON edges (evidence_chunk_id)
    WHERE evidence_chunk_id IS NOT NULL;

-- 5. Supporting Workspace, Scope, Active-Chunk & Queue Indexes
CREATE INDEX IF NOT EXISTS idx_api_keys_workspace_id
    ON api_keys (workspace_id);

CREATE INDEX IF NOT EXISTS idx_documents_ws_status_scope
    ON documents (workspace_id, status, access_scope);

CREATE INDEX IF NOT EXISTS idx_documents_ws_source_uri_ver
    ON documents (workspace_id, source_uri, version DESC);

CREATE INDEX IF NOT EXISTS idx_chunks_ws_doc_active
    ON chunks (workspace_id, document_id, chunk_index)
    WHERE is_active = TRUE;

CREATE INDEX IF NOT EXISTS idx_entities_ws_type
    ON entities (workspace_id, entity_type);

CREATE INDEX IF NOT EXISTS idx_entity_merges_ws_target
    ON entity_merges (workspace_id, target_entity_id);

CREATE INDEX IF NOT EXISTS idx_ingestion_jobs_queue
    ON ingestion_jobs (status, stage, locked_at, created_at);

CREATE INDEX IF NOT EXISTS idx_ingestion_jobs_ws_doc
    ON ingestion_jobs (workspace_id, document_id);

CREATE INDEX IF NOT EXISTS idx_cases_ws_status
    ON cases (workspace_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_case_pins_case_id
    ON case_pins (case_id);

CREATE INDEX IF NOT EXISTS idx_case_messages_case_created
    ON case_messages (case_id, created_at);

CREATE INDEX IF NOT EXISTS idx_query_traces_ws_created
    ON query_traces (workspace_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_query_traces_ws_status_tier
    ON query_traces (workspace_id, status, tier);

CREATE INDEX IF NOT EXISTS idx_eval_runs_ws_created
    ON evaluation_runs (workspace_id, created_at DESC);
