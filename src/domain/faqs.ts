/**
 * FAQ 的共享类型(SPEC FR3.1)。查询都在 `postgres/faqs.ts`。
 */

export interface Faq {
  id: number;
  question: string;
  answer: string;
  status?: "active" | "disabled";
  productCode?: string | null;
}
