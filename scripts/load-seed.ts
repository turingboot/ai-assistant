/**
 * PostgreSQL seed loader (migrations already applied by createPostgresDb).
 *
 * Default: idempotent — skip when public.products already has rows.
 * FORCE_SEED=1 | true: truncate public business tables, then re-import.
 *
 * Source file: db/seed-data.sql
 *
 *   npm run db:seed
 *   FORCE_SEED=1 npm run db:seed
 *   docker compose exec -e FORCE_SEED=1 assistant npx tsx scripts/load-seed.ts
 */
import "dotenv/config";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createPostgresDb } from "../src/db/postgres.js";

/** Make a pg_dump data file safe for the node-postgres driver. */
function sanitizePgDumpForNodeClient(sql: string): string {
  return sql
    .split(/\r?\n/u)
    .filter((line) => {
      const trimmed = line.trimStart();
      // psql meta-commands (\restrict, \connect, …)
      if (trimmed.startsWith("\\")) return false;
      // Vitest private schemas that may be present in a full dump
      if (/^INSERT INTO (?!public\.)/iu.test(trimmed)) return false;
      if (/^COPY (?!public\.)/iu.test(trimmed)) return false;
      if (/^SELECT pg_catalog\.setval\('test_[^']+'/u.test(trimmed)) return false;
      // Empty search_path breaks later unqualified names on the same connection
      if (/set_config\(\s*'search_path'\s*,\s*''\s*,/iu.test(trimmed)) return false;
      return true;
    })
    .join("\n");
}

async function clearPublicBusinessData(
  db: Awaited<ReturnType<typeof createPostgresDb>>,
): Promise<void> {
  // Keep schema_migrations so DDL is not re-applied from scratch.
  await db.query(`
    DO $$
    DECLARE
      r RECORD;
    BEGIN
      FOR r IN (
        SELECT tablename
        FROM pg_tables
        WHERE schemaname = 'public'
          AND tablename <> 'schema_migrations'
      ) LOOP
        EXECUTE format('TRUNCATE TABLE public.%I RESTART IDENTITY CASCADE', r.tablename);
      END LOOP;
    END $$;
  `);
  console.log("Cleared public business tables (FORCE_SEED=1).");
}

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is required");
}

const force = process.env.FORCE_SEED === "1" || process.env.FORCE_SEED === "true";
const seedPath = resolve("db", "seed-data.sql");
const db = await createPostgresDb(process.env.DATABASE_URL);

try {
  // Large seed imports (vectors / many inserts) must not die on statement_timeout.
  await db.query("SELECT pg_catalog.set_config('statement_timeout', '0', false)");
  await db.query("SELECT pg_catalog.set_config('search_path', 'public', false)");

  if (force) {
    await clearPublicBusinessData(db);
  } else {
    const existing = (
      await db.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM public.products")
    ).rows[0]!;
    if (Number(existing.count) > 0) {
      console.log(`Database already has ${existing.count} products; skipping seed import.`);
      console.log("Re-import with: FORCE_SEED=1  or  ./scripts/deploy-local.sh --force-seed");
      process.exit(0);
    }
  }

  const rawSql = await readFile(seedPath, "utf8");
  const sql = sanitizePgDumpForNodeClient(rawSql);
  console.log(`Importing ${seedPath} (${(rawSql.length / 1024 / 1024).toFixed(1)} MiB)...`);
  const started = Date.now();
  await db.query(sql);
  await db.query("SELECT pg_catalog.set_config('search_path', 'public', false)");

  const after = (
    await db.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM public.products")
  ).rows[0]!;
  const elapsedSec = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`Seed data imported in ${elapsedSec}s. products=${after.count}`);
} finally {
  await db.close();
}
