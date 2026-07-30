import type { LegacySynchronousDatabase as Db } from "../db/database.js";

export interface ExtractedDocumentLink {
  pageNumber: number;
  label?: string;
  url: string;
  productCode?: string | null;
  productName?: string | null;
  specification?: string | null;
}

export interface DocumentLink extends ExtractedDocumentLink {
  id: number;
  documentId: number;
  productCode: string | null;
  productName: string | null;
  specification: string | null;
  status: "confirmed" | "needs_review" | "disabled";
}

/** Save only URLs embedded as PDF annotations; visible text is never treated as a URL. */
export function saveDocumentLinks(db: Db, documentId: number, links: readonly ExtractedDocumentLink[]): void {
  const now = Date.now();
  const insert = db.prepare(`INSERT INTO knowledge_document_links
    (document_id, page_number, label, url, product_code, product_name, specification, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'needs_review', ?, ?)
    ON CONFLICT(document_id, page_number, url) DO NOTHING`);
  for (const link of links) insert.run(documentId, link.pageNumber, link.label ?? null, link.url,
    link.productCode ?? null, link.productName ?? null, link.specification ?? null, now, now);
}

export function updateDocumentLink(db: Db, id: number, input: Pick<DocumentLink, "url" | "productCode" | "productName" | "specification" | "status">): void {
  db.prepare(`UPDATE knowledge_document_links
    SET url = ?, product_code = ?, product_name = ?, specification = ?, status = ?, updated_at = ? WHERE id = ?`)
    .run(input.url.trim(), input.productCode?.trim() || null, input.productName?.trim() || null,
      input.specification?.trim() || null, input.status, Date.now(), id);
}

export function deleteDocumentLink(db: Db, id: number): void {
  db.prepare("DELETE FROM knowledge_document_links WHERE id = ?").run(id);
}

/** Customer-facing links are an independent reviewed record, never a quality claim. */
export function findConfirmedDocumentLinks(db: Db, product: string): DocumentLink[] {
  const term = product.trim();
  return db.prepare(`SELECT id, document_id AS documentId, page_number AS pageNumber, label, url,
    product_code AS productCode, product_name AS productName, specification, status
    FROM knowledge_document_links WHERE status = 'confirmed'
      AND (lower(product_code) = lower(?) OR lower(product_name) = lower(?)) ORDER BY id DESC`)
    .all(term, term) as DocumentLink[];
}

export function listDocumentLinksForReview(db: Db, documentId: number): DocumentLink[] {
  return db.prepare(`SELECT id, document_id AS documentId, page_number AS pageNumber, label, url,
    product_code AS productCode, product_name AS productName, specification, status
    FROM knowledge_document_links WHERE document_id = ? ORDER BY page_number, id`).all(documentId) as DocumentLink[];
}
