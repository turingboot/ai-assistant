import type { PostgresDatabase, SqlClient } from "../../db/postgres.js";
import type { DocumentAnalysis, DocumentFact, ParsedDocumentFact, StoredDocumentAnalysis } from "../documentFacts.js";
import { applyHplcChunkIdentity } from "./knowledge.js";

export { analyzeDocument } from "../documentFacts.js";
export type { DocumentAnalysis, StoredDocumentAnalysis } from "../documentFacts.js";

interface FactRow {
  id: string;
  document_id: string;
  fact_type: DocumentFact["factType"];
  product_code: string | null;
  product_name: string | null;
  batch_no: string | null;
  field: string;
  value: string;
  evidence: string;
  page_number: number | null;
  confidence: number;
  status: DocumentFact["status"];
  created_at: string;
  updated_at: string;
}

function toFact(row: FactRow): DocumentFact {
  return { id: Number(row.id), documentId: Number(row.document_id), factType: row.fact_type,
    ...(row.product_code === null ? {} : { productCode: row.product_code }),
    ...(row.product_name === null ? {} : { productName: row.product_name }),
    ...(row.batch_no === null ? {} : { batchNo: row.batch_no }), field: row.field, value: row.value, evidence: row.evidence,
    pageNumber: row.page_number, confidence: row.confidence, status: row.status, createdAt: Number(row.created_at), updatedAt: Number(row.updated_at) };
}

function normalizedFactField(value: string): string {
  return value.trim().toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "");
}

function structuredLine(content: string, label: string): string | undefined {
  return new RegExp(`^- .*?${label.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}.*?[：:]\\s*(.+)$`, "imu")
    .exec(content)?.[1]?.trim();
}

function structuredCoaIdentity(header: string, facts: readonly ParsedDocumentFact[]): {
  productCode?: string;
  productName?: string;
  batchNo?: string;
} {
  const identity = facts.find((fact) => fact.factType === "quality_report");
  const productName = identity?.productName ?? structuredLine(header, "(Product)");
  const productCode = identity?.productCode ?? structuredLine(header, "(Product No.)");
  const batchNo = identity?.batchNo ?? structuredLine(header, "(Batch No.)");
  return {
    ...(productCode && productCode !== "N/A" ? { productCode } : {}),
    ...(productName && productName !== "N/A" ? { productName } : {}),
    ...(batchNo && batchNo !== "N/A" ? { batchNo } : {}),
  };
}

function structuredValue(section: string, label: string): string | undefined {
  return new RegExp(`^- .*?${label}.*?[：:]\\s*(.+)$`, "imu").exec(section)?.[1]?.trim();
}

function coaHeaderFacts(header: string, facts: readonly ParsedDocumentFact[]): ParsedDocumentFact[] {
  if (!header) return [];
  const identity = structuredCoaIdentity(header, facts);
  const fields: Array<[string, string, string]> = [
    ["product_name", "(Product)", "Product"],
    ["product_code", "(Product No.)", "Product No."],
    ["cas_number", "CAS No.", "CAS No."],
    ["molecular_formula", "Molecular Formula", "Molecular Formula"],
    ["sequence", "Sequence", "Sequence"],
    ["batch_number", "(Batch No.)", "Batch No."],
    ["report_number", "(Report No.)", "Report No."],
    ["quantity", "(Quantity)", "Quantity"],
    ["manufacturing_date", "(Mfg. Date)", "Mfg. Date"],
    ["retest_date", "(Retest Date)", "Retest Date"],
    ["conclusion", "(Conclusion)", "Conclusion"],
  ];
  return fields.flatMap(([field, label, evidenceLabel]) => {
    const value = structuredLine(header, label);
    if (!value) return [];
    return [{
      factType: "quality_report" as const,
      ...identity,
      field,
      value,
      evidence: `${evidenceLabel}: ${value}`,
      confidence: 0.99,
      status: "confirmed" as const,
    }];
  });
}

async function coaResultFacts(
  client: SqlClient,
  documentId: number,
  facts: readonly ParsedDocumentFact[],
): Promise<ParsedDocumentFact[]> {
  const chunks = (await client.query<{ content: string; page_number: number | null }>(
    `SELECT content, page_number FROM knowledge_chunks
     WHERE document_id = $1 AND chunk_kind IN ('coa_header', 'coa_test_result')
     ORDER BY chunk_index`,
    [documentId],
  )).rows;
  const header = chunks.find((chunk) => /COA .*?(?:表头|header|基本信息)/iu.test(chunk.content))?.content ?? "";
  const identity = structuredCoaIdentity(header, facts);
  const results: ParsedDocumentFact[] = [];
  for (const chunk of chunks.filter((row) => structuredValue(row.content, "ITEMS"))) {
    const item = structuredValue(chunk.content, "ITEMS");
    const specification = structuredValue(chunk.content, "SPECIFICATIONS");
    const result = structuredValue(chunk.content, "RESULTS");
    if (!item || !specification || !result) continue;
    results.push({
      factType: "quality_result",
      ...identity,
      field: normalizedFactField(item),
      value: `Specification: ${specification}\nResult: ${result}`,
      evidence: `ITEMS: ${item}\nSPECIFICATIONS: ${specification}\nRESULTS: ${result}`,
      ...(chunk.page_number === null ? {} : { pageNumber: chunk.page_number }),
      confidence: 0.99,
      status: "confirmed",
    });
  }
  return results;
}

function uniqueFacts(facts: readonly ParsedDocumentFact[]): ParsedDocumentFact[] {
  const seen = new Set<string>();
  const unique: ParsedDocumentFact[] = [];
  for (const fact of facts) {
    const key = [
      fact.factType,
      fact.productCode ?? "",
      fact.productName ?? "",
      fact.batchNo ?? "",
      fact.field,
      fact.value,
    ].join("\u0000");
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(fact);
  }
  return unique;
}

interface ProductIdentity {
  productCode?: string;
  productName?: string;
  batchNo?: string;
}

function normalizedIdentity(value: string): string {
  return value.replace(/\s+/gu, "").toLocaleUpperCase();
}

function hplcIdentityFromFacts(facts: readonly ParsedDocumentFact[]): ProductIdentity {
  const sample = facts.find((fact) => fact.field === "sample_name");
  const named = facts.find((fact) => fact.productName || fact.productCode);
  return {
    ...(named?.productCode ? { productCode: named.productCode } : {}),
    ...(named?.productName ? { productName: named.productName } : {}),
    ...(sample?.value ?? sample?.batchNo ? { batchNo: sample?.value ?? sample?.batchNo } : {}),
  };
}

function coaIdentityFromFacts(facts: readonly ParsedDocumentFact[]): ProductIdentity {
  const identity = facts.find((fact) => fact.factType === "quality_report" && (fact.batchNo || fact.productName || fact.productCode));
  return {
    ...(identity?.productCode ? { productCode: identity.productCode } : {}),
    ...(identity?.productName ? { productName: identity.productName } : {}),
    ...(identity?.batchNo ? { batchNo: identity.batchNo } : {}),
  };
}

function identitiesConflict(left: ProductIdentity, right: ProductIdentity): boolean {
  const mismatch = (a: string | undefined, b: string | undefined) => Boolean(a && b && normalizedIdentity(a) !== normalizedIdentity(b));
  return mismatch(left.productName, right.productName) || mismatch(left.productCode, right.productCode);
}

function enrichHplcFacts(facts: readonly ParsedDocumentFact[], coa: ProductIdentity): ParsedDocumentFact[] {
  const hplc = hplcIdentityFromFacts(facts);
  if (!hplc.batchNo || identitiesConflict(hplc, coa)) return [...facts];
  const productCode = hplc.productCode ?? coa.productCode;
  const productName = hplc.productName ?? coa.productName;
  return facts.map((fact) => ({
    ...fact,
    ...(productCode ? { productCode } : {}),
    ...(productName ? { productName } : {}),
    ...(hplc.batchNo ? { batchNo: hplc.batchNo } : {}),
  }));
}

async function linkHplcFactsToCoa(client: SqlClient, facts: readonly ParsedDocumentFact[]): Promise<ParsedDocumentFact[]> {
  const hplc = hplcIdentityFromFacts(facts);
  const batchNo = hplc.batchNo;
  if (!batchNo) return [...facts];
  const identities = (await client.query<{ product_code: string | null; product_name: string | null; batch_no: string | null }>(
    `SELECT product_code, product_name, batch_no FROM knowledge_document_facts
     WHERE fact_type = 'quality_report' AND status = 'confirmed'
       AND LOWER(TRIM(batch_no)) = LOWER(TRIM($1))
        AND (product_code IS NOT NULL OR product_name IS NOT NULL)`,
    [batchNo],
  )).rows;
  const identity = identities[0];
  if (!identity) return [...facts];
  const resolvedIdentity = {
    ...(identity.product_code ? { productCode: identity.product_code } : {}),
    ...(identity.product_name ? { productName: identity.product_name } : {}),
    ...(identity.batch_no ? { batchNo: identity.batch_no } : {}),
  };
  if (identities.some((candidate) => identitiesConflict(resolvedIdentity, {
    ...(candidate.product_code ? { productCode: candidate.product_code } : {}),
    ...(candidate.product_name ? { productName: candidate.product_name } : {}),
    ...(candidate.batch_no ? { batchNo: candidate.batch_no } : {}),
  }))) return [...facts];
  return enrichHplcFacts(facts, resolvedIdentity);
}

/** Link HPLC reports imported before their matching COA, without overwriting an explicit conflicting HPLC product. */
async function linkExistingHplcFactsToCoa(client: SqlClient, coaFacts: readonly ParsedDocumentFact[]): Promise<void> {
  const coa = coaIdentityFromFacts(coaFacts);
  if (!coa.batchNo || (!coa.productName && !coa.productCode)) return;
  const documents = (await client.query<{ document_id: string }>(
    `SELECT DISTINCT f.document_id
     FROM knowledge_document_facts f
     JOIN knowledge_document_analysis a ON a.document_id = f.document_id
     WHERE a.document_type = 'hplc' AND f.field = 'sample_name'
       AND LOWER(TRIM(f.batch_no)) = LOWER(TRIM($1))`,
    [coa.batchNo],
  )).rows;
  for (const document of documents) {
    const documentId = Number(document.document_id);
    const facts = (await client.query<{ field: string; value: string; product_code: string | null; product_name: string | null; batch_no: string | null }>(
      `SELECT field, value, product_code, product_name, batch_no
       FROM knowledge_document_facts WHERE document_id = $1 ORDER BY id`,
      [documentId],
    )).rows.map((fact) => ({
      factType: "quality_result" as const,
      field: fact.field,
      value: fact.value,
      evidence: "",
      confidence: 1,
      status: "confirmed" as const,
      ...(fact.product_code ? { productCode: fact.product_code } : {}),
      ...(fact.product_name ? { productName: fact.product_name } : {}),
      ...(fact.batch_no ? { batchNo: fact.batch_no } : {}),
    }));
    const hplc = hplcIdentityFromFacts(facts);
    if (identitiesConflict(hplc, coa)) continue;
    await client.query(
      `UPDATE knowledge_document_facts
       SET product_code = COALESCE(NULLIF(product_code, ''), $1),
           product_name = COALESCE(NULLIF(product_name, ''), $2),
           batch_no = COALESCE(NULLIF(batch_no, ''), $3),
           updated_at = $4
       WHERE document_id = $5`,
      [coa.productCode ?? null, coa.productName ?? null, hplc.batchNo ?? coa.batchNo, Date.now(), documentId],
    );
    await applyHplcChunkIdentity(client, documentId, {
      ...(hplc.productCode ?? coa.productCode ? { productCode: hplc.productCode ?? coa.productCode } : {}),
      ...(hplc.productName ?? coa.productName ? { productName: hplc.productName ?? coa.productName } : {}),
      ...(hplc.batchNo ? { sampleId: hplc.batchNo } : {}),
    });
  }
}

export async function listDocumentFacts(db: SqlClient, input: { product?: string; batchNo?: string; factType?: DocumentFact["factType"] }): Promise<DocumentFact[]> {
  const product = input.product?.trim() || null;
  const batchNo = input.batchNo?.trim() || null;
  const rows = (await db.query<FactRow>(`SELECT f.id, f.document_id, f.fact_type, f.product_code, f.product_name, f.batch_no,
    f.field, f.value, f.evidence, f.page_number, f.confidence, f.status, f.created_at, f.updated_at
    FROM knowledge_document_facts f JOIN knowledge_documents d ON d.id = f.document_id
    WHERE f.status = 'confirmed' AND d.status = 'active'
      AND ($1::text IS NULL OR f.product_code ILIKE $1 OR f.product_name ILIKE $1)
      AND ($2::text IS NULL OR f.batch_no ILIKE $2)
      AND ($3::text IS NULL OR f.fact_type = $3)
    ORDER BY f.confidence DESC, f.id`, [product, batchNo, input.factType ?? null])).rows;
  return rows.map(toFact);
}

export async function getDocumentAnalysis(db: SqlClient, documentId: number): Promise<StoredDocumentAnalysis | undefined> {
  const row = (await db.query<{ document_id: string; document_type: StoredDocumentAnalysis["documentType"]; extraction_status: StoredDocumentAnalysis["extractionStatus"]; source_filename: string | null; source_type: StoredDocumentAnalysis["sourceType"]; summary: string; created_at: string; updated_at: string }>(`SELECT document_id, document_type, extraction_status, source_filename, source_type, summary, created_at, updated_at
    FROM knowledge_document_analysis WHERE document_id = $1`, [documentId])).rows[0];
  return row ? { documentId: Number(row.document_id), documentType: row.document_type, extractionStatus: row.extraction_status,
    sourceFilename: row.source_filename, sourceType: row.source_type, summary: row.summary, createdAt: Number(row.created_at), updatedAt: Number(row.updated_at) } : undefined;
}

export async function answerableDocumentIds(db: SqlClient, documentIds: readonly number[]): Promise<Set<number>> {
  if (documentIds.length === 0) return new Set();
  const rows = (await db.query<{ id: string }>(`SELECT d.id FROM knowledge_documents d
    LEFT JOIN knowledge_document_analysis a ON a.document_id = d.id
    WHERE d.id = ANY($1::bigint[]) AND (a.document_id IS NULL OR a.extraction_status = 'ready')`, [documentIds])).rows;
  return new Set(rows.map((row) => Number(row.id)));
}

// ── save / backfill / confirm ────────────────────────────────────────

export async function saveDocumentAnalysis(
  db: PostgresDatabase,
  documentId: number,
  sourceFilename: string | undefined,
  analysis: DocumentAnalysis,
  sourceType: "native_pdf" | "ocr_pdf" | "baidu_ocr_pdf" | "docx" | "text" | "manual" = "manual",
): Promise<void> {
  await db.withTransaction(async (client) => {
    const now = Date.now();
    await client.query(
      `INSERT INTO knowledge_document_analysis
       (document_id, document_type, extraction_status, source_filename, source_type, summary, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
       ON CONFLICT (document_id) DO UPDATE SET
         document_type = EXCLUDED.document_type,
         extraction_status = EXCLUDED.extraction_status,
         source_filename = EXCLUDED.source_filename,
         source_type = EXCLUDED.source_type,
         summary = EXCLUDED.summary,
         updated_at = EXCLUDED.updated_at`,
      [documentId, analysis.documentType, analysis.extractionStatus, sourceFilename ?? null, sourceType, analysis.summary, now],
    );
    await client.query("DELETE FROM knowledge_document_facts WHERE document_id = $1", [documentId]);
    const header = (await client.query<{ content: string }>(
      "SELECT content FROM knowledge_chunks WHERE document_id = $1 AND chunk_kind = 'coa_header' ORDER BY chunk_index LIMIT 1",
      [documentId],
    )).rows[0]?.content ?? "";
    const facts = analysis.documentType === "coa"
      ? uniqueFacts([...analysis.facts, ...coaHeaderFacts(header, analysis.facts), ...await coaResultFacts(client, documentId, analysis.facts)])
      : analysis.documentType === "hplc"
        ? await linkHplcFactsToCoa(client, analysis.facts)
        : analysis.facts;
    for (const fact of facts) {
      await client.query(
        `INSERT INTO knowledge_document_facts
         (document_id, fact_type, product_code, product_name, batch_no, field, value, evidence, page_number, confidence, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [documentId, fact.factType, fact.productCode ?? null, fact.productName ?? null, fact.batchNo ?? null,
          fact.field, fact.value, fact.evidence, fact.pageNumber ?? null, fact.confidence, fact.status, now, now],
      );
    }
    if (analysis.documentType === "hplc") {
      const identity = hplcIdentityFromFacts(facts);
      await applyHplcChunkIdentity(client, documentId, {
        ...(identity.productCode ? { productCode: identity.productCode } : {}),
        ...(identity.productName ? { productName: identity.productName } : {}),
        ...(identity.batchNo ? { sampleId: identity.batchNo } : {}),
      });
    }
    if (analysis.documentType === "coa") await linkExistingHplcFactsToCoa(client, facts);
  });
}

export async function backfillDocumentAnalyses(db: PostgresDatabase): Promise<number> {
  const rows = (await db.query<{ id: number; title: string; content: string }>(
    `SELECT d.id, d.title, d.content FROM knowledge_documents d
     LEFT JOIN knowledge_document_analysis a ON a.document_id = d.id
     WHERE a.document_id IS NULL`,
  )).rows;
  for (const doc of rows) {
    const { analyzeDocument } = await import("../documentFacts.js");
    await saveDocumentAnalysis(db, doc.id, undefined, analyzeDocument(doc.title, doc.content));
  }
  return rows.length;
}

export async function refreshQualityDocumentAnalyses(db: PostgresDatabase): Promise<number> {
  const documents = (await db.query<{ id: number; title: string; content: string }>(
    `SELECT d.id, d.title, d.content FROM knowledge_documents d
     JOIN knowledge_document_analysis a ON a.document_id = d.id
     WHERE a.document_type IN ('coa', 'hplc')`,
  )).rows;
  for (const doc of documents) {
    const { analyzeDocument } = await import("../documentFacts.js");
    await saveDocumentAnalysis(db, doc.id, undefined, analyzeDocument(doc.title, doc.content));
  }
  return documents.length;
}

export async function confirmDocumentFacts(db: SqlClient, documentId: number): Promise<number> {
  const now = Date.now();
  const result = await db.query(
    "UPDATE knowledge_document_facts SET status = 'confirmed', updated_at = $1 WHERE document_id = $2 AND status = 'needs_review'",
    [now, documentId],
  );
  await db.query(
    "UPDATE knowledge_document_analysis SET extraction_status = 'ready', updated_at = $1 WHERE document_id = $2 AND extraction_status = 'needs_review'",
    [now, documentId],
  );
  return result.rowCount ?? 0;
}

export async function listDocumentFactsForReview(db: SqlClient, documentId: number): Promise<DocumentFact[]> {
  const rows = (await db.query<FactRow>(
    `SELECT id, document_id, fact_type, product_code, product_name, batch_no,
     field, value, evidence, page_number, confidence, status, created_at, updated_at
     FROM knowledge_document_facts WHERE document_id = $1 ORDER BY id`,
    [documentId],
  )).rows;
  return rows.map(toFact);
}
