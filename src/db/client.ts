import Database from "better-sqlite3";
import { SCHEMA_SQL } from "./schema.js";

export type Db = Database.Database;

/**
 * 打开(或新建)数据库并建表。
 * WAL 模式让读写并发:管理后台写入不会阻塞客服会话的读取。
 */
export function createDb(path: string): Db {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.exec(SCHEMA_SQL);
  return db;
}
