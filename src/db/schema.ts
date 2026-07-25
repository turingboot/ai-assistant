/**
 * SQLite 表结构(V1.0)。
 *
 * 用裸 SQL 建表而非 ORM 迁移工具:表少、无历史包袱,一份 DDL 直读直懂,
 * 部署时不需要额外的迁移步骤。
 *
 * 金额一律整数「分」;时间戳一律 UNIX 毫秒整数。
 */
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS products (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  code        TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  description TEXT,
  spec        TEXT,
  image_url   TEXT,
  test_report_url TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS price_rules (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id       INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  min_qty          INTEGER NOT NULL,
  max_qty          INTEGER,
  unit_price_minor INTEGER NOT NULL,
  currency         TEXT NOT NULL,
  moq              INTEGER
);
CREATE INDEX IF NOT EXISTS idx_price_rules_product ON price_rules(product_id);

-- Immutable audit trail for every published price. price_rules remains the
-- compact, current-only projection used by the deterministic quote engine.
CREATE TABLE IF NOT EXISTS price_rule_versions (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id       INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  min_qty          INTEGER NOT NULL,
  max_qty          INTEGER,
  unit_price_minor INTEGER NOT NULL,
  currency         TEXT NOT NULL,
  moq              INTEGER,
  status           TEXT NOT NULL CHECK (status IN ('active', 'superseded', 'disabled')),
  source           TEXT NOT NULL CHECK (source IN ('manual', 'document_review')),
  source_document  TEXT,
  reason           TEXT,
  effective_at     INTEGER NOT NULL,
  superseded_at    INTEGER,
  created_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_price_rule_versions_current
  ON price_rule_versions(product_id, status, effective_at);

CREATE TABLE IF NOT EXISTS faqs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  question   TEXT NOT NULL,
  answer     TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  product_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS conversations (
  wa_id             TEXT PRIMARY KEY,
  last_inbound_at   INTEGER,
  last_inbound_wamid TEXT,
  created_at        INTEGER NOT NULL
);

-- wamid UNIQUE 是 webhook 去重的第二层(内存 LRU 之外,重启后仍然有效)
CREATE TABLE IF NOT EXISTS messages (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  wa_id     TEXT NOT NULL,
  wamid     TEXT UNIQUE,
  direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  text      TEXT NOT NULL,
  ts        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_wa_id_ts ON messages(wa_id, ts);

CREATE TABLE IF NOT EXISTS escalations (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  wa_id      TEXT NOT NULL,
  reason     TEXT NOT NULL,
  snapshot   TEXT,
  status     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'handled')),
  created_at INTEGER NOT NULL,
  handled_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_escalations_status ON escalations(status, created_at);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS import_logs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  filename    TEXT NOT NULL,
  total_rows  INTEGER NOT NULL,
  ok_rows     INTEGER NOT NULL,
  failed_rows INTEGER NOT NULL,
  errors_json TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);

-- Imported reference material is separate from quoteable product data.
CREATE TABLE IF NOT EXISTS knowledge_documents (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  scope      TEXT NOT NULL CHECK (scope IN ('product', 'faq', 'general')),
  title      TEXT NOT NULL,
  content    TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_knowledge_documents_scope_status
  ON knowledge_documents(scope, status, updated_at);

CREATE TABLE IF NOT EXISTS product_aliases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  alias TEXT NOT NULL,
  UNIQUE(product_id, alias)
);
CREATE INDEX IF NOT EXISTS idx_product_aliases_alias ON product_aliases(alias);

CREATE TABLE IF NOT EXISTS knowledge_chunks (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id INTEGER NOT NULL REFERENCES knowledge_documents(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  chunk_kind  TEXT NOT NULL DEFAULT 'section',
  section_key TEXT,
  page_number INTEGER,
  content     TEXT NOT NULL,
  UNIQUE(document_id, chunk_index)
);
CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_document ON knowledge_chunks(document_id);

-- Per-chunk character n-grams make Chinese coarse recall deterministic without
-- relying on SQLite's word-oriented default FTS tokenizer.
CREATE TABLE IF NOT EXISTS knowledge_chunk_terms (
  chunk_id INTEGER NOT NULL REFERENCES knowledge_chunks(id) ON DELETE CASCADE,
  term     TEXT NOT NULL,
  PRIMARY KEY (chunk_id, term)
);
CREATE INDEX IF NOT EXISTS idx_knowledge_chunk_terms_term ON knowledge_chunk_terms(term);

-- Product codes and models are high-confidence retrieval signals. They boost
-- matching but never become a hard filter, so descriptive customer questions
-- can still use lexical and semantic recall.
CREATE TABLE IF NOT EXISTS knowledge_chunk_tags (
  chunk_id  INTEGER NOT NULL REFERENCES knowledge_chunks(id) ON DELETE CASCADE,
    tag_type  TEXT NOT NULL CHECK (tag_type IN ('sku', 'model', 'report', 'batch', 'product', 'cas')),
  tag_value TEXT NOT NULL,
  PRIMARY KEY (chunk_id, tag_type, tag_value)
);
CREATE INDEX IF NOT EXISTS idx_knowledge_chunk_tags_value ON knowledge_chunk_tags(tag_type, tag_value);

-- Parsed facts remain independently reviewable and always retain their
-- document evidence. They are the source for exact product/quality answers.
CREATE TABLE IF NOT EXISTS knowledge_document_analysis (
  document_id       INTEGER PRIMARY KEY REFERENCES knowledge_documents(id) ON DELETE CASCADE,
  document_type     TEXT NOT NULL CHECK (document_type IN ('catalog', 'coa', 'hplc', 'general')),
  extraction_status TEXT NOT NULL CHECK (extraction_status IN ('ready', 'needs_review', 'failed')),
  source_filename   TEXT,
  source_type       TEXT NOT NULL DEFAULT 'manual' CHECK (source_type IN ('native_pdf', 'ocr_pdf', 'docx', 'text', 'manual')),
  summary           TEXT NOT NULL DEFAULT '',
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS knowledge_document_facts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id   INTEGER NOT NULL REFERENCES knowledge_documents(id) ON DELETE CASCADE,
  fact_type     TEXT NOT NULL CHECK (fact_type IN ('product', 'quality_report', 'quality_result', 'document_note')),
  product_code  TEXT,
  product_name  TEXT,
  batch_no      TEXT,
  field         TEXT NOT NULL,
  value         TEXT NOT NULL,
  evidence      TEXT NOT NULL,
  page_number   INTEGER,
  confidence    REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  status        TEXT NOT NULL CHECK (status IN ('confirmed', 'needs_review', 'disabled')),
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_knowledge_document_facts_lookup
  ON knowledge_document_facts(product_code, product_name, batch_no, fact_type, status);

-- External report links are stored separately from extracted text. A URL is
-- never inferred from visible label text; it must be an actual PDF annotation.
CREATE TABLE IF NOT EXISTS knowledge_document_links (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id   INTEGER NOT NULL REFERENCES knowledge_documents(id) ON DELETE CASCADE,
  page_number   INTEGER NOT NULL,
  label         TEXT,
  url           TEXT NOT NULL,
  product_code  TEXT,
  product_name  TEXT,
  specification TEXT,
  status        TEXT NOT NULL DEFAULT 'needs_review' CHECK (status IN ('confirmed', 'needs_review', 'disabled')),
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE(document_id, page_number, url)
);
CREATE INDEX IF NOT EXISTS idx_knowledge_document_links_lookup
  ON knowledge_document_links(document_id, product_code, product_name, specification, status);

-- Prices extracted from documents are staged until an operator confirms the
-- complete product tier set. They are not visible to the quote engine.
CREATE TABLE IF NOT EXISTS price_review_batches (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  filename   TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'applied', 'rejected')),
  created_at INTEGER NOT NULL,
  applied_at INTEGER
);

CREATE TABLE IF NOT EXISTS price_review_candidates (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id         INTEGER NOT NULL REFERENCES price_review_batches(id) ON DELETE CASCADE,
  product_code     TEXT NOT NULL,
  product_name     TEXT,
  min_qty          INTEGER NOT NULL,
  max_qty          INTEGER,
  unit_price_minor INTEGER NOT NULL,
  currency         TEXT NOT NULL,
  moq              INTEGER,
  status           TEXT NOT NULL CHECK (status IN ('ready', 'needs_product', 'invalid')),
  reason           TEXT
);
CREATE INDEX IF NOT EXISTS idx_price_review_candidates_batch ON price_review_candidates(batch_id);

-- Price PDFs are immutable source records. They intentionally do not reference
-- knowledge_documents: pricing must never enter the vector knowledge pipeline.
CREATE TABLE IF NOT EXISTS price_source_pdfs (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  original_filename TEXT NOT NULL,
  storage_path      TEXT NOT NULL UNIQUE,
  sha256            TEXT NOT NULL,
  file_size         INTEGER NOT NULL,
  created_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS price_versions (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  source_pdf_id       INTEGER NOT NULL REFERENCES price_source_pdfs(id) ON DELETE RESTRICT,
  status              TEXT NOT NULL CHECK (status IN ('draft', 'needs_review', 'published', 'superseded', 'rejected')),
  parser_type         TEXT NOT NULL CHECK (parser_type IN ('native', 'ocr')),
  coverage            TEXT NOT NULL DEFAULT 'full_catalog' CHECK (coverage IN ('full_catalog', 'patch')),
  validation_errors   TEXT NOT NULL DEFAULT '[]',
  parser_version      TEXT NOT NULL,
  created_at          INTEGER NOT NULL,
  reviewed_at         INTEGER,
  published_at        INTEGER
);
CREATE INDEX IF NOT EXISTS idx_price_versions_status ON price_versions(status, published_at);

CREATE TABLE IF NOT EXISTS price_version_items (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  price_version_id  INTEGER NOT NULL REFERENCES price_versions(id) ON DELETE CASCADE,
  sku               TEXT NOT NULL,
  product_name      TEXT NOT NULL,
  specification     TEXT NOT NULL,
  price_usd_minor   INTEGER NOT NULL,
  price_tier_20_minor INTEGER,
  price_tier_50_minor INTEGER,
  currency          TEXT NOT NULL DEFAULT 'USD',
  test_report_url   TEXT,
  source_pdf_id     INTEGER NOT NULL REFERENCES price_source_pdfs(id) ON DELETE RESTRICT,
  source_page       INTEGER NOT NULL,
  source_row_index  INTEGER NOT NULL DEFAULT 0,
  source_row_bbox   TEXT NOT NULL,
  parse_confidence  REAL NOT NULL CHECK (parse_confidence >= 0 AND parse_confidence <= 1),
  review_note       TEXT,
  UNIQUE(price_version_id, sku)
);
CREATE INDEX IF NOT EXISTS idx_price_version_items_version_sku ON price_version_items(price_version_id, sku);

-- The only table read by customer price tools. It is updated atomically when
-- a reviewed version is published, so drafts can never leak into quotes.
CREATE TABLE IF NOT EXISTS current_price_items (
  sku                 TEXT PRIMARY KEY,
  price_version_item_id INTEGER NOT NULL REFERENCES price_version_items(id) ON DELETE RESTRICT,
  price_version_id    INTEGER NOT NULL REFERENCES price_versions(id) ON DELETE RESTRICT,
  updated_at          INTEGER NOT NULL
);

-- Background queue for retrying failed vector indexing.
-- A document stays searchable via deterministic lexical recall even while pending.
-- Retry doubles from 30s to 4h max (backoff applied inside the scheduler, not here).
CREATE TABLE IF NOT EXISTS knowledge_index_queue (
  document_id   INTEGER NOT NULL REFERENCES knowledge_documents(id) ON DELETE CASCADE,
  retry_count   INTEGER NOT NULL DEFAULT 0,
  max_retries   INTEGER NOT NULL DEFAULT 10,
  last_error    TEXT,
  next_retry_at INTEGER NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'indexing', 'done', 'failed')),
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (document_id)
);
`;
