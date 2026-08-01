import { validatePriceRules, type PriceRule } from "./quote.js";

export interface ExtractedPrice {
  productCode: string;
  productName?: string;
  specification?: string;
  minQty: number;
  maxQty: number | null;
  unitPriceMinor: number;
  currency: string;
  moq: number | null;
}

export interface PriceReviewCandidate extends ExtractedPrice {
  id: number;
  status: "ready" | "needs_product" | "invalid";
  reason: string | null;
  decision: "pending" | "publish" | "ignore";
  comparison: "unchanged" | "new_rule" | "price_changed" | "needs_product" | "invalid";
  existingPriceMinor: number | null;
  specification?: string;
}

export interface PriceReviewBatch {
  id: number;
  filename: string;
  status: "pending" | "applied" | "rejected";
  createdAt: number;
  documentId: number | null;
  candidates: PriceReviewCandidate[];
}

