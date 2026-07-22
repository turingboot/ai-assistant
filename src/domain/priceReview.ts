import type { Db } from "../db/client.js";
import { getProductByCode, getPriceRules, upsertProduct } from "./products.js";
import { validatePriceRules, type PriceRule } from "./quote.js";

export interface ExtractedPrice {
  productCode: string;
  productName?: string;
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
}

export interface PriceReviewBatch {
  id: number;
  filename: string;
  status: "pending" | "applied" | "rejected";
  createdAt: number;
  candidates: PriceReviewCandidate[];
}

export function createPriceReviewBatch(db: Db, filename: string, prices: ExtractedPrice[]): number {
  const now = Date.now();
  const batchId = Number(db.prepare("INSERT INTO price_review_batches (filename, created_at) VALUES (?, ?)").run(filename, now).lastInsertRowid);
  const insert = db.prepare(`INSERT INTO price_review_candidates
    (batch_id, product_code, product_name, min_qty, max_qty, unit_price_minor, currency, moq, status, reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const price of prices) {
    const product = getProductByCode(db, price.productCode);
    const errors = validatePriceRules([{ minQty: price.minQty, maxQty: price.maxQty, unitPriceMinor: price.unitPriceMinor, currency: price.currency, moq: price.moq }]);
    const status = errors.length > 0 ? "invalid" : product ? "ready" : "needs_product";
    insert.run(batchId, price.productCode, price.productName ?? null, price.minQty, price.maxQty, price.unitPriceMinor, price.currency, price.moq, status, errors[0] ?? (product ? null : "未找到对应产品编码"));
  }
  return batchId;
}

export function getPriceReviewBatch(db: Db, id: number): PriceReviewBatch | undefined {
  const batch = db.prepare("SELECT id, filename, status, created_at AS createdAt FROM price_review_batches WHERE id = ?").get(id) as Omit<PriceReviewBatch, "candidates"> | undefined;
  if (!batch) return undefined;
  const candidates = db.prepare(`SELECT id, product_code AS productCode, product_name AS productName, min_qty AS minQty, max_qty AS maxQty, unit_price_minor AS unitPriceMinor, currency, moq, status, reason
    FROM price_review_candidates WHERE batch_id = ? ORDER BY product_code, min_qty`).all(id) as PriceReviewCandidate[];
  return { ...batch, candidates };
}

export function applyPriceReviewBatch(db: Db, id: number): { ok: true } | { ok: false; errors: string[] } {
  const batch = getPriceReviewBatch(db, id);
  if (!batch || batch.status !== "pending") return { ok: false, errors: ["该报价批次不可确认"] };
  const bad = batch.candidates.filter((candidate) => candidate.status !== "ready");
  if (bad.length > 0) return { ok: false, errors: ["请先处理无法确认的价格行"] };
  const grouped = new Map<string, PriceReviewCandidate[]>();
  for (const candidate of batch.candidates) grouped.set(candidate.productCode, [...(grouped.get(candidate.productCode) ?? []), candidate]);
  const errors: string[] = [];
  for (const [code, candidates] of grouped) {
    const rules: PriceRule[] = candidates.map(({ minQty, maxQty, unitPriceMinor, currency, moq }) => ({ minQty, maxQty, unitPriceMinor, currency, moq }));
    const ruleErrors = validatePriceRules(rules);
    if (ruleErrors.length > 0) errors.push(`${code}: ${ruleErrors.join("；")}`);
  }
  if (errors.length > 0) return { ok: false, errors };
  db.transaction(() => {
    for (const [code, candidates] of grouped) {
      const product = getProductByCode(db, code)!;
      const rules = candidates.map(({ minQty, maxQty, unitPriceMinor, currency, moq }) => ({ minQty, maxQty, unitPriceMinor, currency, moq }));
      upsertProduct(db, { ...product, priceRules: rules });
    }
    db.prepare("UPDATE price_review_batches SET status = 'applied', applied_at = ? WHERE id = ?").run(Date.now(), id);
  })();
  return { ok: true };
}
