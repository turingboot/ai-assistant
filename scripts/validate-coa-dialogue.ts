import "dotenv/config";
import { readFile } from "node:fs/promises";
import { createPostgresDb } from "../src/db/postgres.js";
import { extractDocumentText, extractKnowledgeDocumentText } from "../src/admin/documentImport.js";
import { retrieveKnowledge } from "../src/domain/postgres/knowledge.js";

interface TestBlock {
  item: string;
  specification: string;
  result: string;
}

const sourceDirectory = `D:/Download/\u684c\u9762/\u6d4b\u8bd5\u6587\u6863`;
const files = ["RET-26032001 COA.pdf", "TRD-26040101 COA.pdf"];
const expectedItems: Record<string, string[]> = {
  "RET-26032001 COA.pdf": [
    "Appearance", "Solubility", "Solution clarity and color", "Identification - HPLC", "Identification - Mass spectrum",
    "Amino acid content - Tyr", "Amino acid content - Aib", "Amino acid content - Glu", "Amino acid content - Gly",
    "Amino acid content - Thr", "Amino acid content - Phe", "Amino acid content - Ser", "Amino acid content - Asp",
    "Amino acid content - Ile", "Amino acid content - αMeLeu", "Amino acid content - Leu", "Amino acid content - Lys",
    "Amino acid content - Ala", "Amino acid content - Pro", "Amino acid content - AEEA",
    "Related substances(HPLC) - Largest peak Detected", "Related substances(HPLC) - Total Peaks Detected",
    "Purity(HPLC)", "pH", "Acid group ions - Trifluoroacetate ion", "Acid group ions - Acetate ion",
    "Water content(KF)", "Sodium ion", "Peptide content", "Oligomer", "Residual solvent - Methylene chloride",
    "Residual solvent - Acetonitrile", "Residual solvent - Methyl tert-butyl ether", "Residual solvent - DMF",
    "Bacterial endotoxins", "Microbial Limits - Total aerobic bacteria", "Microbial Limits - Mould & Yeast",
    "Microbial Limits - Bile tolerant enterobacteria", "Microbial Limits - Pseudomonas aeruginosa",
    "Microbial Limits - Staphylococcus aureus", "Assay",
  ],
  "TRD-26040101 COA.pdf": [
    "Appearance", "Solubility", "Solution clarity and color", "Specific optical rotation [α]²⁰ᴰ",
    "Identification by HPLC", "Mass spectrum", "pH", "Water content(KF)", "Acid group ions - Trifluoroacetate ion",
    "Acid group ions - Acetate ion", "Related substances(HPLC) - Any individual impurity",
    "Related substances(HPLC) - Total impurities", "Purity(HPLC)", "Sodium ion", "High molecular protein",
    "Amino acid content - Tyr", "Amino acid content - Glu", "Amino acid content - Gly", "Amino acid content - Thr",
    "Amino acid content - Phe", "Amino acid content - Ser", "Amino acid content - Asp", "Amino acid content - Ile",
    "Amino acid content - Leu", "Amino acid content - Lys", "Amino acid content - Ala", "Amino acid content - Val",
    "Amino acid content - Pro", "Amino acid content - Aib", "Amino acid content - AEEA",
    "Residual solvent - Methylene chloride", "Residual solvent - Acetonitrile", "Residual solvent - Methyl tert-butyl ether",
    "Residual solvent - DMF", "Peptide content", "Bacterial endotoxins", "Microbial limits - TAMC",
    "Microbial limits - TYMC", "Microbial limits - E.Coli", "Assay(C225H348N48O68)",
  ],
};

function compact(value: string): string {
  return value.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function headerValue(header: string, label: string): string {
  return new RegExp(`^- .*\\(${label}\\)：([^\\n]+)$`, "mu").exec(header)?.[1]?.trim() ?? "N/A";
}

function parseBlocks(content: string): TestBlock[] {
  return content.split(/(?=^### 【COA 检测数据块】)/mu).slice(1).map((section) => ({
    item: /- 【ITEMS】：([^\n]+)/u.exec(section)?.[1]?.trim() ?? "",
    specification: /- 【SPECIFICATIONS】：([^\n]+)/u.exec(section)?.[1]?.trim() ?? "",
    result: /- 【RESULTS】：([^\n]+)/u.exec(section)?.[1]?.trim() ?? "",
  }));
}

async function validateFile(db: Awaited<ReturnType<typeof createPostgresDb>>, filename: string): Promise<void> {
  const sourcePath = `${sourceDirectory}/${filename}`;
  const buffer = await readFile(sourcePath);
  const nativeSource = await extractDocumentText(buffer, filename);
  const extracted = await extractKnowledgeDocumentText(buffer, filename);
  const document = (await db.query<{ id: string; content: string }>(
    "SELECT id, content FROM knowledge_documents WHERE title = $1",
    [filename],
  )).rows[0];
  if (!document) throw new Error(`${filename}: imported document missing`);
  if (document.content !== extracted.content) throw new Error(`${filename}: stored content differs from backend extraction`);

  const [header, index] = extracted.content.split("\n\n");
  if (!header || !index) throw new Error(`${filename}: structured header/index missing`);
  const blocks = parseBlocks(extracted.content);
  const expectedCount = Number(/【ITEMS COUNT】：(\d+)/u.exec(index)?.[1] ?? 0);
  if (blocks.length !== expectedCount) throw new Error(`${filename}: index count ${expectedCount} != data blocks ${blocks.length}`);
  const actualItems = blocks.map((block) => block.item);
  const expected = expectedItems[filename] ?? [];
  if (actualItems.length !== expected.length || actualItems.some((item, position) => item !== expected[position])) {
    throw new Error(`${filename}: ITEMS order/content differs from the verified template ledger`);
  }

  const headerChecks = [
    ["Product", headerValue(header, "Product")],
    ["Product No.", headerValue(header, "Product No\\.")],
    ["CAS No.", headerValue(header, "CAS No\\.")],
    ["Molecular Formula", headerValue(header, "Molecular Formula")],
    ["Batch No.", headerValue(header, "Batch No\\.")],
    ["Report No.", headerValue(header, "Report No\\.")],
    ["Quantity", headerValue(header, "Quantity")],
    ["Mfg. Date", headerValue(header, "Mfg\\. Date")],
    ["Retest Date", headerValue(header, "Retest Date")],
    ["Conclusion", headerValue(header, "Conclusion")],
  ] as const;
  const headerFailures: string[] = [];
  for (const [label, value] of headerChecks) {
    if (value === "N/A") continue;
    if (!compact(nativeSource).includes(compact(value))) headerFailures.push(`${label}=${value}`);
    const question = `${filename.replace(/ COA\.pdf$/u, "")} 的 ${label} 是什么？`;
    const answer = await retrieveKnowledge(db, [question, value], ["general"]);
    const hit = answer.hits.find((candidate) => candidate.title === filename && compact(candidate.content).includes(compact(value)));
    if (!hit) headerFailures.push(`${label}: retrieval did not return header value`);
  }
  if (headerFailures.length) throw new Error(`${filename}: header failures: ${headerFailures.join(" | ")}`);

  const failures: string[] = [];
  const seen = new Set<string>();
  for (const block of blocks) {
    if (!block.item || !block.specification || !block.result) {
      failures.push(`${block.item || "[missing item]"}: incomplete block`);
      continue;
    }
    if (seen.has(block.item)) failures.push(`${block.item}: duplicate block`);
    seen.add(block.item);
    const itemLabel = block.item.split(" - ").at(-1) ?? block.item;
    const sourceHasItem = compact(nativeSource).includes(compact(itemLabel))
      || (/^Specific optical rotation\b/iu.test(block.item) && compact(nativeSource).includes("specificopticalrotation"));
    const sourceHasSpec = compact(nativeSource).includes(compact(block.specification));
    const sourceHasResult = compact(nativeSource).includes(compact(block.result));
    const question = `${filename.replace(/ COA\.pdf$/u, "")} 批次的 ${block.item} 是什么？规格和结果是什么？合格吗？`;
    const answer = await retrieveKnowledge(db, [question, block.item], ["general"]);
    const matchingChunks = (await db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count
       FROM knowledge_chunks
       WHERE document_id = $1 AND chunk_kind = 'coa_test_result'
         AND content LIKE $2`,
      [document.id, `%【ITEMS】：${block.item}%`],
    )).rows[0]?.count ?? 0;
    const hit = answer.hits.find((candidate) => candidate.title === filename
      && candidate.content.includes(`【ITEMS】：${block.item}`)
      && candidate.content.includes(`【SPECIFICATIONS】：${block.specification}`)
      && candidate.content.includes(`【RESULTS】：${block.result}`));
    if (!sourceHasItem || !sourceHasSpec || !sourceHasResult || matchingChunks !== 1 || !hit) {
      failures.push(`${block.item}: source(item/spec/result)=${sourceHasItem}/${sourceHasSpec}/${sourceHasResult}, unique=${matchingChunks}, retrieved=${Boolean(hit)}`);
    }
  }
  if (failures.length) {
    for (const failure of failures) console.error(`FAIL ${filename}: ${failure}`);
    throw new Error(`${filename}: ${failures.length} dialogue validation failure(s)`);
  }
  console.log(`${filename}: headers=${headerChecks.length}, items=${blocks.length}, dialogue failures=0`);
}

const db = await createPostgresDb(process.env.DATABASE_URL ?? "");
try {
  for (const filename of files) await validateFile(db, filename);
} finally {
  await db.close();
}
