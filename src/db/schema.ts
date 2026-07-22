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
`;
