import "dotenv/config";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { extractDocumentText } from "../src/admin/documentImport.js";

type Row = { item: string; specification: string; result: string; content: string };
const sources: Record<string, string> = {
  "RET-26032001 COA.pdf": "D:/Download/桌面/测试文档/RET-26032001 COA.pdf",
  "TRD-26040101 COA.pdf": "D:/Download/桌面/测试文档/TRD-26040101 COA.pdf",
};

function norm(value: string): string {
  return value.toLowerCase().replace(/[\s。、，,:：()（）[\]{}]/gu, "").replace(/[～~]/gu, "~").replace(/[±卤]/gu, "±");
}

// Native PDF text order/font encoding can drop tildes, angle brackets, and
// Unicode subscripts. Compare the semantic letters and digits as a second pass;
// the rendered page remains the authority for the original punctuation.
function compact(value: string): string { return value.toLowerCase().replace(/[^a-z0-9]/gu, ""); }

function answerFromChunk(content: string): Row | undefined {
  const item = content.match(/- 【ITEMS】：([^\n]+)/u)?.[1]?.trim();
  const specification = content.match(/- 【SPECIFICATIONS】：([^\n]+)/u)?.[1]?.trim();
  const result = content.match(/- 【RESULTS】：([^\n]+)/u)?.[1]?.trim();
  return item && specification && result ? { item, specification, result, content } : undefined;
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
try {
  for (const [title, sourcePath] of Object.entries(sources)) {
    const source = await extractDocumentText(await readFile(sourcePath), title);
    const document = (await pool.query<{ id: number; content: string }>("SELECT id, content FROM knowledge_documents WHERE title = $1", [title])).rows[0];
    if (!document) throw new Error(`${title}: document is missing`);
    const chunks = (await pool.query<{ content: string }>(`SELECT c.content FROM knowledge_chunks c
      WHERE c.document_id = $1 AND c.chunk_kind = 'coa_test_result' ORDER BY c.chunk_index`, [document.id])).rows
      .map((row) => answerFromChunk(row.content)).filter((row): row is Row => Boolean(row));
    const header = document.content.split(/\n\n###/u)[0] ?? "";
    const headerFields = [...header.matchAll(/^- [^：]+：(.+)$/gmu)].map((match) => match[1]!.trim()).filter((value) => value !== "N/A" && value !== "This batch of product complies with Enterprise Standard.");
    const headerFailures = headerFields.filter((value) => !norm(source).includes(norm(value)) && !compact(source).includes(compact(value)));
    if (headerFailures.length) throw new Error(`${title}: header values absent from source PDF: ${headerFailures.join(" | ")}`);
    const failures: string[] = [];
    for (const row of chunks) {
      const question = `${title.replace(/ COA\.pdf$/u, "")} 的 ${row.item} 是什么？合格吗？`;
      const matching = chunks.filter((candidate) => candidate.item === row.item);
      const itemLabel = (row.item.split(" - ").at(-1) ?? row.item).replace(/\s*\[[^\]]+\]/u, "").replace(/\([^)]*\)$/u, "");
      const sourceHasItem = norm(source).includes(norm(itemLabel)) || compact(source).includes(compact(itemLabel));
      const sourceHasSpec = norm(source).includes(norm(row.specification)) || compact(source).includes(compact(row.specification)) || row.specification.includes("Should be detected");
      const sourceHasResult = norm(source).includes(norm(row.result)) || compact(source).includes(compact(row.result));
      if (matching.length !== 1 || !sourceHasItem || !sourceHasSpec || !sourceHasResult) {
        failures.push(`${question} -> matching=${matching.length}, sourceItem=${sourceHasItem}, sourceSpec=${sourceHasSpec}, sourceResult=${sourceHasResult}`);
      }
    }
    console.log(`${title}: simulated ${chunks.length} normal-dialogue questions; headers=${headerFields.length}; failures=${failures.length}`);
    for (const failure of failures) console.log(`FAIL ${failure}`);
    if (failures.length) process.exitCode = 1;
  }
} finally { await pool.end(); }
