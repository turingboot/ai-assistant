import type { SqlClient } from "../../db/postgres.js";
import type { DocumentLink, ExtractedDocumentLink } from "../documentLinks.js";

interface LinkRow {
  id: string;
  document_id: string;
  page_number: number;
  label: string | null;
  url: string;
  product_code: string | null;
  product_name: string | null;
  specification: string | null;
  status: DocumentLink["status"];
}

function toLink(row: LinkRow): DocumentLink {
  return { id: Number(row.id), documentId: Number(row.document_id), pageNumber: row.page_number, ...(row.label === null ? {} : { label: row.label }),
    url: row.url, productCode: row.product_code, productName: row.product_name, specification: row.specification, status: row.status };
}

export async function saveDocumentLinks(db: SqlClient, documentId: number, links: readonly ExtractedDocumentLink[]): Promise<void> {
  const now = Date.now();
  for (const link of links) {
    await db.query(`INSERT INTO knowledge_document_links
      (document_id, page_number, label, url, product_code, product_name, specification, status, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, 'needs_review', $8, $8)
      ON CONFLICT (document_id, page_number, url) DO NOTHING`,
    [documentId, link.pageNumber, link.label ?? null, link.url, link.productCode ?? null, link.productName ?? null, link.specification ?? null, now]);
  }
}

export async function updateDocumentLink(db: SqlClient, id: number, input: Pick<DocumentLink, "url" | "productCode" | "productName" | "specification" | "status">): Promise<void> {
  await db.query(`UPDATE knowledge_document_links SET url = $1, product_code = $2, product_name = $3,
    specification = $4, status = $5, updated_at = $6 WHERE id = $7`,
  [input.url.trim(), input.productCode?.trim() || null, input.productName?.trim() || null, input.specification?.trim() || null, input.status, Date.now(), id]);
}

export async function deleteDocumentLink(db: SqlClient, id: number): Promise<void> {
  await db.query("DELETE FROM knowledge_document_links WHERE id = $1", [id]);
}

export async function findConfirmedDocumentLinks(db: SqlClient, product: string): Promise<DocumentLink[]> {
  const rows = (await db.query<LinkRow>(`SELECT id, document_id, page_number, label, url, product_code, product_name, specification, status
    FROM knowledge_document_links WHERE status = 'confirmed' AND (product_code ILIKE $1 OR product_name ILIKE $1) ORDER BY id DESC`, [product.trim()])).rows;
  return rows.map(toLink);
}

export async function listDocumentLinksForReview(db: SqlClient, documentId: number): Promise<DocumentLink[]> {
  const rows = (await db.query<LinkRow>(`SELECT id, document_id, page_number, label, url, product_code, product_name, specification, status
    FROM knowledge_document_links WHERE document_id = $1 ORDER BY page_number, id`, [documentId])).rows;
  return rows.map(toLink);
}
