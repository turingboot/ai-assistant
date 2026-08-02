/**
 * One-shot: bring a seed dumped before migration 007 up to the current schema.
 *
 * 007 dropped `knowledge_document_facts.batch_no` and replaced it with an open
 * `scope jsonb`, so a dump taken at 004 inserts into a column that no longer
 * exists. Rewrite those rows in place:
 *
 *   "batch_no"          →  "scope"
 *   NULL                →  '{}'
 *   'RET-26032001'      →  '{"batch":"RET-26032001"}'
 *
 * Delete this script once db/seed-data.sql has been re-exported from a database
 * at 007 or later — `npm run db:export-seed` emits the scope column directly.
 *
 *   npx tsx scripts/convert-seed-batch-no-to-scope.ts [path]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const TABLE = 'INSERT INTO public."knowledge_document_facts" (';
const OLD_COLUMNS = '"batch_no"';
const NEW_COLUMNS = '"scope"';
/** 0-based position of batch_no in the dumped column list. */
const BATCH_INDEX = 5;

/**
 * Split a SQL VALUES tuple on top-level commas. String values carry embedded
 * commas and doubled quotes ('' inside '...'), so a plain split would corrupt
 * `value` and `evidence`.
 */
function splitSqlTuple(tuple: string): string[] {
  const parts: string[] = [];
  let current = "";
  let inString = false;
  for (let i = 0; i < tuple.length; i++) {
    const char = tuple[i]!;
    if (inString) {
      current += char;
      if (char === "'") {
        if (tuple[i + 1] === "'") { current += "'"; i++; } else inString = false;
      }
      continue;
    }
    if (char === "'") { inString = true; current += char; continue; }
    if (char === ",") { parts.push(current); current = ""; continue; }
    current += char;
  }
  parts.push(current);
  return parts;
}

/** `'RET-26032001'` (SQL literal) → `'{"batch":"RET-26032001"}'` (SQL literal). */
function toScopeLiteral(batchLiteral: string): string {
  const trimmed = batchLiteral.trim();
  if (trimmed === "NULL" || trimmed === "") return "'{}'";
  if (!trimmed.startsWith("'") || !trimmed.endsWith("'")) {
    throw new Error(`unexpected batch_no literal: ${trimmed}`);
  }
  const batch = trimmed.slice(1, -1).replace(/''/gu, "'");
  if (batch.trim() === "") return "'{}'";
  // JSON-escape first, then SQL-escape the resulting literal.
  return `'${JSON.stringify({ batch }).replace(/'/gu, "''")}'`;
}

/**
 * Index just past the tuple's closing paren. Values hold embedded newlines and
 * parens (`Specification: …\nResult: …`), so scan with string awareness rather
 * than splitting on lines or searching for `);`.
 */
function tupleEndAfter(text: string, open: number): number {
  let depth = 0;
  let inString = false;
  for (let i = open; i < text.length; i++) {
    const char = text[i]!;
    if (inString) {
      if (char === "'") {
        if (text[i + 1] === "'") i++; else inString = false;
      }
      continue;
    }
    if (char === "'") { inString = true; continue; }
    if (char === "(") depth++;
    else if (char === ")") { depth--; if (depth === 0) return i + 1; }
  }
  throw new Error("unterminated VALUES tuple");
}

const path = resolve(process.argv[2] ?? "db/seed-data.sql");
const text = readFileSync(path, "utf8");
const chunks: string[] = [];
let cursor = 0;
let converted = 0;
let withBatch = 0;

for (;;) {
  const start = text.indexOf(TABLE, cursor);
  if (start < 0) break;
  const valuesAt = text.indexOf(") VALUES (", start);
  if (valuesAt < 0) throw new Error("malformed INSERT: no VALUES");
  const header = text.slice(start, valuesAt + 1);
  if (!header.includes(OLD_COLUMNS)) { cursor = valuesAt; continue; }

  const open = valuesAt + ") VALUES ".length;
  const end = tupleEndAfter(text, open);
  const values = splitSqlTuple(text.slice(open + 1, end - 1));
  const batch = values[BATCH_INDEX];
  if (batch === undefined) throw new Error(`row has ${values.length} values, expected > ${BATCH_INDEX}`);
  const scope = toScopeLiteral(batch);
  values[BATCH_INDEX] = ` ${scope}`;

  chunks.push(text.slice(cursor, start));
  chunks.push(`${header.replace(OLD_COLUMNS, NEW_COLUMNS)} VALUES (${values.join(",")})`);
  cursor = end;
  converted++;
  if (scope !== "'{}'") withBatch++;
}
chunks.push(text.slice(cursor));

const out = chunks.join("");
if (out.includes(`${TABLE.slice(0, -1)} (`) && out.includes(`${OLD_COLUMNS}, "field"`)) {
  throw new Error("a batch_no column survived the rewrite");
}
writeFileSync(path, out, "utf8");
console.log(`${path}: converted ${converted} row(s), ${withBatch} carrying a batch, ${converted - withBatch} empty scope`);
