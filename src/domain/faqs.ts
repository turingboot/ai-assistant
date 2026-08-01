/**
 * FAQ 仓储(SPEC FR3.1)。T6 会在关键词检索之上叠加跨语言向量检索。
 */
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
