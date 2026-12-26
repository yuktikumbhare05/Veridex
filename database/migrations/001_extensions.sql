-- Veridex Migration 001: Required PostgreSQL 16+ Extensions
-- Idempotent baseline extensions for vector similarity (pgvector) and
-- fuzzy entity canonicalization (pg_trgm).

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
