import "dotenv/config";
import { writeFile } from "node:fs/promises";
import { createPostgresDb } from "../src/db/postgres.js";

type Table = { name: string };
type Column = { name: string; dataType: string };
type ForeignKey = { tableName: string; foreignTableName: string };

// These tables are created and populated by migrations. The runtime seed
// loader deliberately keeps them during FORCE_SEED resets, so exporting them
// here would make the subsequent import fail with duplicate-key errors.
const MIGRATION_CONFIG_TABLES = new Set([
  "schema_migrations",
  "attribute_defs",
  "document_templates",
  "system_messages",
]);

function quoteIdent(value: string): string {
  return '"' + value.replaceAll('"', '""') + '"';
}

function quoteValue(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (value instanceof Date) return "'" + value.toISOString() + "'";
  if (Buffer.isBuffer(value)) return "'\\x" + value.toString("hex") + "'";
  // node-postgres returns PostgreSQL array columns as JavaScript arrays.
  // JSON.stringify(value) produces ["a","b"], which PostgreSQL rejects
  // for text[]/varchar[] columns. Emit a typed ARRAY constructor instead;
  // the target column supplies the element type (including for empty arrays).
  if (Array.isArray(value)) return `ARRAY[${value.map(quoteValue).join(", ")}]`;
  // pg hands json/jsonb back as parsed objects and arrays. String() would turn
  // those into "[object Object]" — valid SQL text that fails to re-import as
  // json, and the original value is gone by the time the load fails.
  if (typeof value === "object") return "'" + JSON.stringify(value).replaceAll("'", "''") + "'";
  return "'" + String(value).replaceAll("'", "''") + "'";
}

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
const db = await createPostgresDb(process.env.DATABASE_URL);
try {
  const tables = (await db.query<Table>(
    `SELECT table_name AS name
       FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
        AND table_name <> 'schema_migrations'
        -- Operator chats, attachments and review drafts stay on the source machine.
        AND table_name NOT IN ('admin_import_sessions', 'admin_import_drafts')
      ORDER BY table_name`,
  )).rows;
  const dependencies = new Map(tables.map((table) => [table.name, new Set<string>()]));
  const foreignKeys = (await db.query<ForeignKey>(
    `SELECT tc.table_name AS "tableName", ccu.table_name AS "foreignTableName"
       FROM information_schema.table_constraints tc
       JOIN information_schema.constraint_column_usage ccu
         ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
      WHERE tc.table_schema = 'public' AND tc.constraint_type = 'FOREIGN KEY'`,
  )).rows;
  for (const foreignKey of foreignKeys) {
    if (foreignKey.tableName !== foreignKey.foreignTableName && dependencies.has(foreignKey.tableName) && dependencies.has(foreignKey.foreignTableName)) {
      dependencies.get(foreignKey.tableName)!.add(foreignKey.foreignTableName);
    }
  }
  const orderedTables: Table[] = [];
  const remaining = new Map(tables.map((table) => [table.name, table]));
  while (remaining.size) {
    const ready = [...remaining.values()].filter((table) => [...dependencies.get(table.name)!].every((dependency) => !remaining.has(dependency)));
    if (!ready.length) throw new Error(`Foreign-key cycle: ${[...remaining.keys()].join(", ")}`);
    for (const table of ready.sort((a, b) => a.name.localeCompare(b.name))) {
      orderedTables.push(table);
      remaining.delete(table.name);
    }
  }

  const output = [
    "-- Generated from the current local PostgreSQL database.",
    "-- Includes catalog, COA/HPLC facts, knowledge chunks, and vector tables.",
    "SET statement_timeout = 0;",
    "SET search_path = public;",
    "",
  ];
  let totalRows = 0;
  for (const table of orderedTables) {
    if (MIGRATION_CONFIG_TABLES.has(table.name)) continue;
    const columns = (await db.query<Column>(
      `SELECT column_name AS name, data_type AS "dataType"
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = $1
        ORDER BY ordinal_position`,
      [table.name],
    )).rows;
    const rows = (await db.query<Record<string, unknown>>(`SELECT * FROM public.${quoteIdent(table.name)}`)).rows;
    if (!rows.length) continue;
    const names = columns.map((column) => quoteIdent(column.name)).join(", ");
    output.push(`-- ${table.name}: ${rows.length} rows`);
    for (const row of rows) {
      output.push(`INSERT INTO public.${quoteIdent(table.name)} (${names}) VALUES (${columns.map((column) => quoteValue(row[column.name])).join(", ")});`);
    }
    output.push("");
    totalRows += rows.length;
  }
  for (const table of orderedTables) {
    const serialColumns = (await db.query<{ name: string; sequenceName: string | null }>(
      `SELECT c.column_name AS name, pg_get_serial_sequence($1, c.column_name) AS "sequenceName"
         FROM information_schema.columns c
        WHERE c.table_schema = 'public' AND c.table_name = $2`,
      [`public.${table.name}`, table.name],
    )).rows;
    for (const column of serialColumns) {
      if (column.sequenceName) {
        output.push(`SELECT setval('${column.sequenceName.replaceAll("'", "''")}', COALESCE((SELECT MAX(${quoteIdent(column.name)}) FROM public.${quoteIdent(table.name)}), 1), (SELECT COUNT(*) > 0 FROM public.${quoteIdent(table.name)}));`);
      }
    }
  }
  await writeFile("db/seed-data.sql", output.join("\n") + "\n", "utf8");
  console.log(`Exported ${totalRows} rows from ${tables.length} public tables.`);
} finally {
  await db.close();
}
