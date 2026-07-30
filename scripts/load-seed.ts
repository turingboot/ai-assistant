/**
 * 加载种子数据到 PostgreSQL——幂等,已有数据则跳过。
 *
 *   npx tsx scripts/load-seed.ts
 *
 * 部署时 DATABASE_URL 指向目标库后直接运行即可。
 */
import "dotenv/config";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createPostgresDb } from "../src/db/postgres.js";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");

const db = await createPostgresDb(process.env.DATABASE_URL);

// 检查是否已有产品数据（幂等保护）
const existing = (await db.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM products")).rows[0]!;
if (Number(existing.count) > 0) {
  console.log(`数据库已有 ${existing.count} 个产品，跳过种子导入`);
  await db.close();
  process.exit(0);
}

const sql = await readFile(resolve("db", "seed-data.sql"), "utf8");
await db.query(sql);
console.log("✓ 种子数据已导入");
await db.close();
