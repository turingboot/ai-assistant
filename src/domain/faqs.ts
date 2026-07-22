/**
 * FAQ 仓储(SPEC FR3.1)。T6 会在关键词检索之上叠加跨语言向量检索。
 */
import type { Db } from "../db/client.js";
import { searchFaqsScored } from "./faqSearch.js";

const FAQ_RESULT_LIMIT = 3;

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
  const info = db
    .prepare("INSERT INTO faqs (question, answer, created_at, updated_at) VALUES (?, ?, ?, ?)")
    .run(input.question, input.answer, now, now);
  return Number(info.lastInsertRowid);
}

export function listFaqs(db: Db): Faq[] {
  return db.prepare("SELECT id, question, answer FROM faqs ORDER BY id").all() as FaqRow[];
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
