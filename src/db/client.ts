import Database from "better-sqlite3";
import { SCHEMA_SQL } from "./schema.js";

export type Db = Database.Database;

function ensureColumn(db: Db, table: string, column: string, definition: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!columns.some((entry) => entry.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function migrateSchema(db: Db): void {
  // Existing deployments predate per-candidate review decisions. Keep this
  // migration additive so imported documents and quote history are preserved.
  ensureColumn(db, "price_review_candidates", "decision", "TEXT NOT NULL DEFAULT 'pending'");
  ensureColumn(db, "price_review_candidates", "comparison", "TEXT NOT NULL DEFAULT 'unreviewed'");
  ensureColumn(db, "price_review_candidates", "existing_price_minor", "INTEGER");
  ensureColumn(db, "price_review_candidates", "specification", "TEXT");
  ensureColumn(db, "price_review_batches", "document_id", "INTEGER REFERENCES knowledge_documents(id) ON DELETE SET NULL");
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
