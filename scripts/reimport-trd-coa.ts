import "dotenv/config";
import { readFile } from "node:fs/promises";
import { extractKnowledgeDocumentText } from "../src/admin/documentImport.js";
import { createCustomerTools } from "../src/brain/tools/index.js";
import { createPostgresDb } from "../src/db/postgres.js";
import { analyzeDocument, listDocumentFacts, saveDocumentAnalysis } from "../src/domain/postgres/documentFacts.js";
import { importKnowledgeDocument } from "../src/domain/postgres/knowledge.js";

const filename = "TRD-26040101 COA.pdf";
const sourcePath = "D:/Download/\u684c\u9762/\u6d4b\u8bd5\u6587\u6863/TRD-26040101 COA.pdf";
const db = await createPostgresDb(process.env.DATABASE_URL ?? "");

try {
  const extracted = await extractKnowledgeDocumentText(await readFile(sourcePath), filename);
  const documentId = await importKnowledgeDocument(db, {
    scope: "general",
    title: filename,
    content: extracted.content,
  });
  await saveDocumentAnalysis(db, documentId, filename, analyzeDocument(filename, extracted.content), extracted.sourceType);

  const sequence = (await listDocumentFacts(db, {
    product: "Tirzepatide",
    scope: { batch: "TRD-26040101" },
    factType: "quality_report",
  })).find((fact) => fact.documentId === documentId && fact.field === "sequence");
  if (!sequence) throw new Error("Sequence fact was not created");
  const lookup = createCustomerTools({ db, waId: "coa-reimport-check" }).find((tool) => tool.name === "lookup_verified_fact");
  if (!lookup) throw new Error("Verified fact lookup tool is unavailable");
  const result = await lookup.execute("coa-reimport-check", {
    kind: "quality_report", product: "Tirzepatide", batch_no: "TRD-26040101", field: "Sequence",
  }, undefined, undefined, undefined as never);
  const response = result.content.map((item) => "text" in item ? item.text : "").join("\n");
  if (!response.includes(`sequence: ${sequence.value}`)) throw new Error("Sequence lookup did not return the reimported fact");
  console.log(JSON.stringify({ documentId, sequence: sequence.value, sourceType: extracted.sourceType, lookup: "passed" }));
} finally {
  await db.close();
}
