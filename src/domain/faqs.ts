/**
 * FAQ 仓储(SPEC FR3.1)。T6 会在关键词检索之上叠加跨语言向量检索。
 */
import type { LegacySynchronousDatabase as Db } from "../db/database.js";
import { searchFaqsScored } from "./faqSearch.js";
import type { EmbeddingProvider } from "./embeddings.js";
import type { SemanticIndex } from "./semanticIndex.js";

const FAQ_RESULT_LIMIT = 3;
// Only answer without the model when the customer's wording is clearly the same FAQ.
// Lower-confidence and cross-language matches still use the model-assisted tool flow.
const FAQ_DIRECT_ANSWER_THRESHOLD = 0.6;

export interface Faq {
  id: number;
  question: string;
  answer: string;
  status?: "active" | "disabled";
  productCode?: string | null;
}

interface FaqRow {
  id: number;
  question: string;
  answer: string;
  status: "active" | "disabled";
  productCode: string | null;
}

function normalizeQuestion(question: string): string {
  return question.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

export function upsertFaq(db: Db, input: { id?: number; question: string; answer: string; productCode?: string | null }): number {
  const now = Date.now();
  if (input.id !== undefined) {
    db.prepare("UPDATE faqs SET question = ?, answer = ?, product_code = ?, updated_at = ? WHERE id = ?").run(
      input.question,
      input.answer,
      input.productCode ?? null,
      now,
      input.id,
    );
    return input.id;
  }

  const existing = (
    db
      .prepare("SELECT id, question FROM faqs ORDER BY updated_at DESC, id DESC")
      .all() as Array<{ id: number; question: string }>
  ).find((faq) => normalizeQuestion(faq.question) === normalizeQuestion(input.question));
  if (existing) {
    db.prepare("UPDATE faqs SET question = ?, answer = ?, product_code = ?, updated_at = ? WHERE id = ?").run(
      input.question,
      input.answer,
      input.productCode ?? null,
      now,
      existing.id,
    );
    return existing.id;
  }

  const info = db
    .prepare("INSERT INTO faqs (question, answer, product_code, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
    .run(input.question, input.answer, input.productCode ?? null, now, now);
  return Number(info.lastInsertRowid);
}

export function listFaqs(db: Db, options: { limit?: number; offset?: number } = {}): Faq[] {
  const limit = options.limit;
  const offset = options.offset ?? 0;
  if (limit === undefined) {
    return db.prepare("SELECT id, question, answer FROM faqs ORDER BY id").all() as FaqRow[];
  }
  return db.prepare("SELECT id, question, answer FROM faqs ORDER BY id LIMIT ? OFFSET ?").all(limit, offset) as FaqRow[];
}

export function listFaqsWithStatus(db: Db, options: { query?: string; limit?: number; offset?: number } = {}): Array<Faq & { status: "active" | "disabled"; productCode: string | null }> {
  const query = options.query?.trim() ?? "";
  const term = `%${query}%`;
  const limit = options.limit;
  const offset = options.offset ?? 0;
  const sql = `SELECT id, question, answer, status, product_code AS productCode FROM faqs
    WHERE ? = '' OR question LIKE ? OR answer LIKE ? OR product_code LIKE ? ORDER BY id`;
  const args = [query, term, term, term];
  const rows = limit === undefined ? db.prepare(sql).all(...args) : db.prepare(`${sql} LIMIT ? OFFSET ?`).all(...args, limit, offset);
  return rows as Array<Faq & { status: "active" | "disabled"; productCode: string | null }>;
}

export function countFaqs(db: Db, query = ""): number {
  const term = `%${query.trim()}%`;
  return Number((db.prepare(`SELECT COUNT(*) AS count FROM faqs
    WHERE ? = '' OR question LIKE ? OR answer LIKE ? OR product_code LIKE ?`).get(query.trim(), term, term, term) as { count: number }).count);
}

export function deleteFaq(db: Db, id: number): void {
  db.prepare("DELETE FROM faqs WHERE id = ?").run(id);
}

export function setFaqStatus(db: Db, id: number, status: "active" | "disabled"): void {
  db.prepare("UPDATE faqs SET status = ?, updated_at = ? WHERE id = ?").run(status, Date.now(), id);
}

/**
 * 语义检索:见 faqSearch.ts。
 * @param searchTerms 客户原话 +(可选)模型给的规范化中文查询词
 */
export function searchFaqs(db: Db, ...searchTerms: string[]): Faq[] {
  return searchFaqsScored(db, searchTerms, { limit: FAQ_RESULT_LIMIT });
}

/**
 * Returns an authoritative FAQ answer only for a high-confidence match.
 * This is intentionally separate from the broader model tool search: a false
 * positive here would bypass the model, while a false negative merely falls
 * through to the existing tool-assisted conversation.
 */
export function findDirectFaqMatch(db: Db, customerText: string): Faq | undefined {
  const matches = searchFaqsScored(db, [customerText], {
    threshold: FAQ_DIRECT_ANSWER_THRESHOLD,
    limit: 2,
  });
  const match = matches[0];
  const second = matches[1];
  if (!match || (second && match.score - second.score < 0.08)) return undefined;
  return match;
}

export async function indexFaq(db: Db, faqId: number, provider: EmbeddingProvider, index: SemanticIndex): Promise<void> {
  const faq = db.prepare("SELECT question, answer, status FROM faqs WHERE id = ?").get(faqId) as { question: string; answer: string; status: string } | undefined;
  if (!faq || faq.status !== "active") {
    index.removeFaq(faqId);
    return;
  }
  const [embedding] = await provider.embed([faq.question]);
  if (!embedding) throw new Error("Embedding API returned no FAQ vector");
  index.upsertFaq(faqId, embedding);
}

export async function indexActiveFaqs(db: Db, provider: EmbeddingProvider, index: SemanticIndex): Promise<void> {
  const rows = db.prepare("SELECT id FROM faqs WHERE status = 'active' ORDER BY id").all() as Array<{ id: number }>;
  for (const row of rows) await indexFaq(db, row.id, provider, index);
}

export async function findDirectFaqMatchSemantic(
  db: Db,
  customerText: string,
  provider: EmbeddingProvider,
  index: SemanticIndex,
): Promise<Faq | undefined> {
  // Embeddings are an optimization. If the remote service is unavailable,
  // keep the deterministic lexical FAQ path available instead of blocking chat.
  let embedding: number[] | undefined;
  try {
    [embedding] = await provider.embed([customerText]);
  } catch {
    return findDirectFaqMatch(db, customerText);
  }
  const semantic = embedding ? index.searchFaq(embedding, 5) : [];
  const lexical = searchFaqsScored(db, [customerText], { threshold: 0, limit: 5 });
  const lexicalById = new Map(lexical.map((faq) => [faq.id, faq]));
  const ranked = semantic.map((hit) => {
    const faq = lexicalById.get(hit.faqId) ?? (db.prepare("SELECT id, question, answer, status, product_code AS productCode FROM faqs WHERE id = ? AND status = 'active'").get(hit.faqId) as Faq | undefined);
    return faq ? { ...faq, score: (1 / (1 + Math.max(0, hit.distance))) * 0.72 + (lexicalById.get(hit.faqId)?.score ?? 0) * 0.28 } : undefined;
  }).filter((faq): faq is Faq & { score: number } => Boolean(faq)).sort((a, b) => b.score - a.score);
  const first = ranked[0];
  const second = ranked[1];
  if (!first || first.score < 0.55 || (second && first.score - second.score < 0.08)) return undefined;
  return first;
}
