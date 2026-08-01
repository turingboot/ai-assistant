import type { PostgresDatabase, SqlClient } from "../../db/postgres.js";
import type { DocumentAnalysis, DocumentFact, ParsedDocumentFact, StoredDocumentAnalysis } from "../documentFacts.js";

export { analyzeDocument } from "../documentFacts.js";
export type { DocumentAnalysis, StoredDocumentAnalysis } from "../documentFacts.js";

interface FactRow {
  id: string;
  document_id: string;
  fact_type: string;
  product_code: string | null;
  product_name: string | null;
  scope: Record<string, string> | null;
  field: string;
  value: string;
  evidence: string;
  page_number: number | null;
  confidence: number;
  status: DocumentFact["status"];
  created_at: string;
  updated_at: string;
}

const FACT_COLUMNS = "id, document_id, fact_type, product_code, product_name, scope, field, value, evidence, page_number, confidence, status, created_at, updated_at";

function toFact(row: FactRow): DocumentFact {
  const scope = row.scope ?? {};
  return { id: Number(row.id), documentId: Number(row.document_id), factType: row.fact_type,
    ...(row.product_code === null ? {} : { productCode: row.product_code }),
    ...(row.product_name === null ? {} : { productName: row.product_name }),
    ...(Object.keys(scope).length === 0 ? {} : { scope }), field: row.field, value: row.value, evidence: row.evidence,
    pageNumber: row.page_number, confidence: row.confidence, status: row.status, createdAt: Number(row.created_at), updatedAt: Number(row.updated_at) };
}

/**
 * HPLC 图谱自己不写产品身份,只写样品名(= 批号)。靠这个批号回连到已确认的
 * COA,把身份补上,否则图谱里的数值就没有归属、也就无法被引用。
 *
 * 「批号」这个维度不再是列,而是 scope 里的一个键(见 007 迁移),所以这里
 * 按 `scope @> {"batch": …}` 查。
 */
async function linkHplcFactsToCoa(client: SqlClient, facts: readonly ParsedDocumentFact[]): Promise<ParsedDocumentFact[]> {
  const batchNo = facts.find((fact) => fact.field === "sample_name")?.scope?.batch;
  if (!batchNo) return [...facts];
  const identity = (await client.query<{ product_code: string | null; product_name: string | null; scope: Record<string, string> | null }>(
    `SELECT product_code, product_name, scope FROM knowledge_document_facts
     WHERE fact_type = 'quality_report' AND status = 'confirmed' AND scope->>'batch' ILIKE $1
       AND (product_code IS NOT NULL OR product_name IS NOT NULL) ORDER BY id LIMIT 1`,
    [batchNo],
  )).rows[0];
  if (!identity) return [...facts];
  const identityBatch = identity.scope?.batch;
  return facts.map((fact) => ({
    ...fact,
    ...(identity.product_code ? { productCode: identity.product_code } : {}),
    ...(identity.product_name ? { productName: identity.product_name } : {}),
    ...(identityBatch ? { scope: { ...fact.scope, batch: identityBatch } } : {}),
  }));
}

export async function listDocumentFacts(
  db: SqlClient,
  input: { product?: string; scope?: Record<string, string>; factType?: string },
): Promise<DocumentFact[]> {
  const product = input.product?.trim() || null;
  const scope = input.scope && Object.keys(input.scope).length > 0 ? JSON.stringify(input.scope) : null;
  const rows = (await db.query<FactRow>(`SELECT ${FACT_COLUMNS.split(", ").map((c) => `f.${c}`).join(", ")}
    FROM knowledge_document_facts f JOIN knowledge_documents d ON d.id = f.document_id
    WHERE f.status = 'confirmed' AND d.status = 'active'
      AND ($1::text IS NULL OR f.product_code ILIKE $1 OR f.product_name ILIKE $1)
      AND ($2::jsonb IS NULL OR f.scope @> $2::jsonb)
      AND ($3::text IS NULL OR f.fact_type = $3)
    ORDER BY f.confidence DESC, f.id`, [product, scope, input.factType ?? null])).rows;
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
    const facts = analysis.documentType === "hplc"
      ? await linkHplcFactsToCoa(client, analysis.facts)
      : analysis.facts;
    for (const fact of facts) {
      await client.query(
        `INSERT INTO knowledge_document_facts
         (document_id, fact_type, product_code, product_name, scope, field, value, evidence, page_number, confidence, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [documentId, fact.factType, fact.productCode ?? null, fact.productName ?? null, JSON.stringify(fact.scope ?? {}),
          fact.field, fact.value, fact.evidence, fact.pageNumber ?? null, fact.confidence, fact.status, now, now],
      );
    }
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
    `SELECT ${FACT_COLUMNS} FROM knowledge_document_facts WHERE document_id = $1 ORDER BY id`,
    [documentId],
  )).rows;
  return rows.map(toFact);
}
