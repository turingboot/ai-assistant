/**
 * FAQ 仓储(SPEC FR3.1)。T6 会在关键词检索之上叠加跨语言向量检索。
 */
import type { Db } from "../db/client.js";
import { searchFaqsScored } from "./faqSearch.js";

const FAQ_RESULT_LIMIT = 3;
// Only answer without the model when the customer's wording is clearly the same FAQ.
// Lower-confidence and cross-language matches still use the model-assisted tool flow.
const FAQ_DIRECT_ANSWER_THRESHOLD = 0.6;

export interface Faq {
  id: number;
  question: string;
  answer: string;
}

interface FaqRow {
  id: number;
  question: string;
  answer: string;
}

function normalizeQuestion(question: string): string {
  return question.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

export function upsertFaq(db: Db, input: { id?: number; question: string; answer: string }): number {
  const now = Date.now();
  if (input.id !== undefined) {
    db.prepare("UPDATE faqs SET question = ?, answer = ?, updated_at = ? WHERE id = ?").run(
      input.question,
      input.answer,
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
    db.prepare("UPDATE faqs SET question = ?, answer = ?, updated_at = ? WHERE id = ?").run(
      input.question,
      input.answer,
      now,
      existing.id,
    );
    return existing.id;
  }

  const info = db
    .prepare("INSERT INTO faqs (question, answer, created_at, updated_at) VALUES (?, ?, ?, ?)")
    .run(input.question, input.answer, now, now);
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

export function countFaqs(db: Db): number {
  return Number((db.prepare("SELECT COUNT(*) AS count FROM faqs").get() as { count: number }).count);
}

export function deleteFaq(db: Db, id: number): void {
  db.prepare("DELETE FROM faqs WHERE id = ?").run(id);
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
  const [match] = searchFaqsScored(db, [customerText], {
    threshold: FAQ_DIRECT_ANSWER_THRESHOLD,
    limit: 1,
  });
  return match;
}
