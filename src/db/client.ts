import Database from "better-sqlite3";
import { SCHEMA_SQL } from "./schema.js";

export type Db = Database.Database;

function ensureColumn(db: Db, table: string, column: string, definition: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!columns.some((entry) => entry.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function ensureKnowledgeDocumentGeneralScope(db: Db): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'knowledge_documents'").get() as { sql: string } | undefined;
  if (!row || row.sql.includes("'general'")) return;
  db.pragma("foreign_keys = OFF");
  db.exec(`
    CREATE TABLE knowledge_documents_new (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      scope      TEXT NOT NULL CHECK (scope IN ('product', 'faq', 'general')),
      title      TEXT NOT NULL,
      content    TEXT NOT NULL,
      status     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO knowledge_documents_new (id, scope, title, content, status, created_at, updated_at)
      SELECT id, scope, title, content, status, created_at, updated_at FROM knowledge_documents;
    DROP TABLE knowledge_documents;
    ALTER TABLE knowledge_documents_new RENAME TO knowledge_documents;
    CREATE INDEX IF NOT EXISTS idx_knowledge_documents_scope_status
      ON knowledge_documents(scope, status, updated_at);
  `);
  db.pragma("foreign_keys = ON");
}

function ensureKnowledgeChunkTagTypes(db: Db): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'knowledge_chunk_tags'").get() as { sql: string } | undefined;
  if (!row || row.sql.includes("'report'")) return;
  db.pragma("foreign_keys = OFF");
  db.exec(`
    CREATE TABLE knowledge_chunk_tags_new (
      chunk_id INTEGER NOT NULL REFERENCES knowledge_chunks(id) ON DELETE CASCADE,
      tag_type TEXT NOT NULL CHECK (tag_type IN ('sku', 'model', 'report', 'batch', 'product', 'cas')),
      tag_value TEXT NOT NULL,
      PRIMARY KEY (chunk_id, tag_type, tag_value)
    );
    INSERT INTO knowledge_chunk_tags_new (chunk_id, tag_type, tag_value)
      SELECT chunk_id, tag_type, tag_value FROM knowledge_chunk_tags;
    DROP TABLE knowledge_chunk_tags;
    ALTER TABLE knowledge_chunk_tags_new RENAME TO knowledge_chunk_tags;
    CREATE INDEX IF NOT EXISTS idx_knowledge_chunk_tags_value ON knowledge_chunk_tags(tag_type, tag_value);
  `);
  db.pragma("foreign_keys = ON");
}

function migrateSchema(db: Db): void {
  // Existing deployments predate per-candidate review decisions. Keep this
  // migration additive so imported documents and quote history are preserved.
  ensureKnowledgeDocumentGeneralScope(db);
  ensureKnowledgeChunkTagTypes(db);
  ensureColumn(db, "knowledge_chunks", "chunk_kind", "TEXT NOT NULL DEFAULT 'section'");
  ensureColumn(db, "knowledge_chunks", "section_key", "TEXT");
  ensureColumn(db, "knowledge_chunks", "page_number", "INTEGER");
  db.exec("CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_document_kind ON knowledge_chunks(document_id, chunk_kind, page_number)");
  ensureColumn(db, "knowledge_document_analysis", "source_type", "TEXT NOT NULL DEFAULT 'manual'");
  ensureColumn(db, "price_review_candidates", "decision", "TEXT NOT NULL DEFAULT 'pending'");
  ensureColumn(db, "price_review_candidates", "comparison", "TEXT NOT NULL DEFAULT 'unreviewed'");
  ensureColumn(db, "price_review_candidates", "existing_price_minor", "INTEGER");
  ensureColumn(db, "price_review_candidates", "specification", "TEXT");
  ensureColumn(db, "price_review_batches", "document_id", "INTEGER REFERENCES knowledge_documents(id) ON DELETE SET NULL");
  ensureColumn(db, "faqs", "status", "TEXT NOT NULL DEFAULT 'active'");
  ensureColumn(db, "faqs", "product_code", "TEXT");
  ensureColumn(db, "products", "test_report_url", "TEXT");
  ensureColumn(db, "price_version_items", "source_row_index", "INTEGER NOT NULL DEFAULT 0");
  const priceColumns = db.prepare("PRAGMA table_info(price_version_items)").all() as Array<{ name: string; notnull: number }>;
  if (priceColumns.find((column) => column.name === "price_tier_20_minor")?.notnull) {
    db.pragma("foreign_keys = OFF");
    db.exec(`CREATE TABLE price_version_items_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      price_version_id INTEGER NOT NULL REFERENCES price_versions(id) ON DELETE CASCADE,
      sku TEXT NOT NULL, product_name TEXT NOT NULL, specification TEXT NOT NULL,
      price_usd_minor INTEGER NOT NULL, price_tier_20_minor INTEGER, price_tier_50_minor INTEGER,
      currency TEXT NOT NULL DEFAULT 'USD', test_report_url TEXT,
      source_pdf_id INTEGER NOT NULL REFERENCES price_source_pdfs(id) ON DELETE RESTRICT,
      source_page INTEGER NOT NULL, source_row_index INTEGER NOT NULL DEFAULT 0,
      source_row_bbox TEXT NOT NULL, parse_confidence REAL NOT NULL CHECK (parse_confidence >= 0 AND parse_confidence <= 1),
      review_note TEXT, UNIQUE(price_version_id, sku)
    );
    INSERT INTO price_version_items_new SELECT id, price_version_id, sku, product_name, specification,
      price_usd_minor, price_tier_20_minor, price_tier_50_minor, currency, test_report_url,
      source_pdf_id, source_page, source_row_index, source_row_bbox, parse_confidence, review_note
      FROM price_version_items;
    DROP TABLE price_version_items;
    ALTER TABLE price_version_items_new RENAME TO price_version_items;
    CREATE INDEX IF NOT EXISTS idx_price_version_items_version_sku ON price_version_items(price_version_id, sku);`);
    db.pragma("foreign_keys = ON");
  }
  const now = Date.now();
  db.prepare(`INSERT INTO price_rule_versions
    (product_id, min_qty, max_qty, unit_price_minor, currency, moq, status, source, effective_at, created_at)
    SELECT r.product_id, r.min_qty, r.max_qty, r.unit_price_minor, r.currency, r.moq,
      'active', 'manual', ?, ?
    FROM price_rules r
    WHERE NOT EXISTS (
      SELECT 1 FROM price_rule_versions v
      WHERE v.product_id = r.product_id AND v.min_qty = r.min_qty
        AND v.max_qty IS r.max_qty AND v.currency = r.currency
        AND v.moq IS r.moq AND v.unit_price_minor = r.unit_price_minor
        AND v.status = 'active'
    )`).run(now, now);
}

/**
 * 打开(或新建)数据库并建表。
 * WAL 模式让读写并发:管理后台写入不会阻塞客服会话的读取。
 */
export function createDb(path: string): Db {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.exec(SCHEMA_SQL);
  migrateSchema(db);
  return db;
}
