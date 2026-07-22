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

CREATE TABLE IF NOT EXISTS faqs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  question   TEXT NOT NULL,
  answer     TEXT NOT NULL,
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
  scope      TEXT NOT NULL CHECK (scope IN ('product', 'faq')),
  title      TEXT NOT NULL,
  content    TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_knowledge_documents_scope_status
  ON knowledge_documents(scope, status, updated_at);

CREATE TABLE IF NOT EXISTS knowledge_chunks (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id INTEGER NOT NULL REFERENCES knowledge_documents(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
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
`;
