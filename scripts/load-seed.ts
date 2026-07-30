/**
 * Load PostgreSQL seed data after migrations have created the schema.
 * The import is idempotent: if products already exist, it exits without changes.
 */
import "dotenv/config";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createPostgresDb } from "../src/db/postgres.js";

function sanitizePgDumpForNodeClient(sql: string): string {
  return sql
    .split(/\r?\n/u)
    .filter((line) => {
      const trimmed = line.trimStart();
      if (trimmed.startsWith("\\")) return false;
      if (/^SELECT pg_catalog\.setval\('test_[^']+'/u.test(trimmed)) return false;
      return true;
    })
    .join("\n");
}

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");

const db = await createPostgresDb(process.env.DATABASE_URL);

const existing = (await db.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM products")).rows[0]!;
if (Number(existing.count) > 0) {
  console.log(`Database already has ${existing.count} products; skipping seed import.`);
  await db.close();
  process.exit(0);
}

const rawSql = await readFile(resolve("db", "seed-data.sql"), "utf8");
const sql = sanitizePgDumpForNodeClient(rawSql);
await db.query(sql);
console.log("Seed data imported.");
await db.close();
