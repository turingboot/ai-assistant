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

/** Tables seeded by migrations (005/007/009/…), not by db/seed-data.sql. */
const MIGRATION_CONFIG_TABLES = new Set([
  "schema_migrations",
  "attribute_defs",
  "document_templates",
  "system_messages",
]);

async function clearPublicBusinessData(
  db: Awaited<ReturnType<typeof createPostgresDb>>,
): Promise<void> {
  // Keep schema_migrations so DDL is not re-applied from scratch.
  // Keep attribute_defs / document_templates / system_messages — they are
  // inserted by migrations with ON CONFLICT DO NOTHING, and a migration already
  // recorded in schema_migrations never re-runs. Truncating them leaves the app
  // without dose patterns, COA templates, or the price-blocked fallback text,
  // with no way back short of re-running the migration SQL by hand.
  // (DO blocks cannot take bind params, so the keep-list is inlined as literals.)
  const keepList = [...MIGRATION_CONFIG_TABLES].map((name) => `'${name.replace(/'/g, "''")}'`).join(", ");
  await db.query(`
    DO $$
    DECLARE
      r RECORD;
    BEGIN
      FOR r IN (
        SELECT tablename
        FROM pg_tables
        WHERE schemaname = 'public'
          AND tablename NOT IN (${keepList})
      ) LOOP
        EXECUTE format('TRUNCATE TABLE public.%I RESTART IDENTITY CASCADE', r.tablename);
      END LOOP;
    END $$;
  `);
  console.log("Cleared public business tables (FORCE_SEED=1); kept migration config tables.");
}

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is required");
}

const force = process.env.FORCE_SEED === "1" || process.env.FORCE_SEED === "true";
const seedPath = resolve(process.env.APP_RESOURCE_DIR || ".", "db", "seed-data.sql");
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

  // Fail fast when seed dump lags behind schema (007 dropped batch_no for scope jsonb).
  // Otherwise the container restart-loops with assistant status=unhealthy.
  const factCols = (
    await db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'knowledge_document_facts'`,
    )
  ).rows.map((row) => row.column_name);
  // Both quoting styles are in play: the older dump wrote bare identifiers,
  // scripts/export-local-seed.ts quotes every one. Matching only the bare form
  // let a stale batch_no dump slip past this guard entirely.
  const factInsert = (column: string) =>
    new RegExp(`\\bINSERT INTO public\\."?knowledge_document_facts"?[\\s\\S]{0,300}"?\\b${column}\\b"?`, "u");
  const seedWantsBatchNo = factInsert("batch_no").test(sql);
  if (seedWantsBatchNo && !factCols.includes("batch_no")) {
    throw new Error(
      "db/seed-data.sql still inserts knowledge_document_facts.batch_no, but migration 007 replaced that column with scope jsonb. Re-export seed against the current schema (batch → scope.batch).",
    );
  }
  if (!seedWantsBatchNo && factCols.includes("scope") && !factInsert("scope").test(sql)) {
    console.warn("Warning: knowledge_document_facts has scope, but seed inserts do not mention it; rows will get scope={}");
  }

  console.log(`Importing ${seedPath} (${(rawSql.length / 1024 / 1024).toFixed(1)} MiB)...`);
  const started = Date.now();
  // A failed/terminated first import must leave an empty database so the next
  // desktop launch can retry; partial products would otherwise skip the seed.
  await db.withTransaction(async (client) => { await client.query(sql); });
  await db.query("SELECT pg_catalog.set_config('search_path', 'public', false)");

  const after = (
    await db.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM public.products")
  ).rows[0]!;
  const elapsedSec = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`Seed data imported in ${elapsedSec}s. products=${after.count}`);
} finally {
  await db.close();
}
