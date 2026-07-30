import type { LegacySynchronousDatabase as Db } from "../db/database.js";
import { getProductByCode, getPriceRules, publishReviewedPriceRules, upsertProduct } from "./products.js";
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

export function createPriceReviewBatch(db: Db, filename: string, prices: ExtractedPrice[], documentId?: number): number {
  const now = Date.now();
  const batchId = Number(db.prepare("INSERT INTO price_review_batches (filename, created_at, document_id) VALUES (?, ?, ?)").run(filename, now, documentId ?? null).lastInsertRowid);
  const insert = db.prepare(`INSERT INTO price_review_candidates
    (batch_id, product_code, product_name, min_qty, max_qty, unit_price_minor, currency, moq, specification, status, reason, decision, comparison, existing_price_minor)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`);
  for (const price of prices) {
    const product = getProductByCode(db, price.productCode);
    const errors = validatePriceRules([{ minQty: price.minQty, maxQty: price.maxQty, unitPriceMinor: price.unitPriceMinor, currency: price.currency, moq: price.moq }]);
    const status = errors.length > 0 ? "invalid" : product ? "ready" : "needs_product";
    const existing = product
      ? getPriceRules(db, product.id).find((rule) => rule.minQty === price.minQty && rule.maxQty === price.maxQty && rule.currency === price.currency && rule.moq === price.moq)
      : undefined;
    const comparison: PriceReviewCandidate["comparison"] = status === "invalid"
      ? "invalid"
      : status === "needs_product"
        ? "needs_product"
        : !existing
          ? "new_rule"
          : existing.unitPriceMinor === price.unitPriceMinor
            ? "unchanged"
            : "price_changed";
    insert.run(batchId, price.productCode, price.productName ?? null, price.minQty, price.maxQty, price.unitPriceMinor, price.currency, price.moq,
      price.specification ?? null,
      status, errors[0] ?? (product ? null : "未找到对应产品编码"), comparison, existing?.unitPriceMinor ?? null);
  }
  return batchId;
}

export function getPriceReviewBatch(db: Db, id: number): PriceReviewBatch | undefined {
  const batch = db.prepare("SELECT id, filename, status, created_at AS createdAt, document_id AS documentId FROM price_review_batches WHERE id = ?").get(id) as Omit<PriceReviewBatch, "candidates"> | undefined;
  if (!batch) return undefined;
  const candidates = db.prepare(`SELECT id, product_code AS productCode, product_name AS productName, min_qty AS minQty, max_qty AS maxQty, unit_price_minor AS unitPriceMinor, currency, moq, specification, status, reason,
    decision, comparison, existing_price_minor AS existingPriceMinor
    FROM price_review_candidates WHERE batch_id = ? ORDER BY product_code, min_qty`).all(id) as PriceReviewCandidate[];
  return { ...batch, candidates };
}

function refreshPriceReviewCandidates(db: Db, id: number): void {
  const candidates = db.prepare(`SELECT id, product_code AS productCode, min_qty AS minQty, max_qty AS maxQty,
    unit_price_minor AS unitPriceMinor, currency, moq FROM price_review_candidates WHERE batch_id = ?`).all(id) as Array<
    Pick<PriceReviewCandidate, "id" | "productCode" | "minQty" | "maxQty" | "unitPriceMinor" | "currency" | "moq">
  >;
  const update = db.prepare(`UPDATE price_review_candidates
    SET status = ?, reason = ?, comparison = ?, existing_price_minor = ? WHERE id = ?`);
  for (const candidate of candidates) {
    const errors = validatePriceRules([candidate]);
    const product = getProductByCode(db, candidate.productCode);
    const existing = product
      ? getPriceRules(db, product.id).find((rule) => rule.minQty === candidate.minQty && rule.maxQty === candidate.maxQty && rule.currency === candidate.currency && rule.moq === candidate.moq)
      : undefined;
    const status: PriceReviewCandidate["status"] = errors.length > 0 ? "invalid" : product ? "ready" : "needs_product";
    const comparison: PriceReviewCandidate["comparison"] = status === "invalid"
      ? "invalid"
      : status === "needs_product"
        ? "needs_product"
        : !existing
          ? "new_rule"
          : existing.unitPriceMinor === candidate.unitPriceMinor
            ? "unchanged"
            : "price_changed";
    update.run(status, errors[0] ?? (product ? null : "未找到对应产品编码"), comparison, existing?.unitPriceMinor ?? null, candidate.id);
  }
}

export function applyPriceReviewBatch(db: Db, id: number): { ok: true } | { ok: false; errors: string[] } {
  refreshPriceReviewCandidates(db, id);
  const batch = getPriceReviewBatch(db, id);
  if (!batch || batch.status !== "pending") return { ok: false, errors: ["该报价批次不可确认"] };

  // auto-create products for needs_product candidates
  const missingProducts = new Set(batch.candidates.filter((c) => c.status === "needs_product").map((c) => c.productCode));
  for (const code of missingProducts) {
    const template = batch.candidates.find((c) => c.productCode === code);
    const name = template?.productName ?? code;
    const result = upsertProduct(db, { code, name, priceRules: [] }, { source: "document_review", sourceDocument: batch.filename, reason: `auto-created from batch ${id}` });
    if (!result.ok) return { ok: false, errors: [`创建产品 ${code} 失败: ${result.errors.join("; ")}`] };
  }

  refreshPriceReviewCandidates(db, id);
  const updated = getPriceReviewBatch(db, id)!;

  // Skip invalid rows, publish only ready ones
  const ready = updated.candidates.filter((c) => c.status === "ready");
  const skipped = updated.candidates.filter((c) => c.status !== "ready");
  if (ready.length === 0) return { ok: false, errors: skipped.length > 0 ? ["所有行均有问题，请检查后重试"] : ["批次中无有效数据"] };
  // De-duplicate by (productCode + tier key) - keep first occurrence
  const seen = new Set<string>();
  const deduped = ready.filter((c) => {
    const key = `${c.productCode}|${c.minQty}|${c.maxQty ?? ""}|${c.currency}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const grouped = new Map<string, PriceReviewCandidate[]>();
  for (const candidate of deduped) grouped.set(candidate.productCode, [...(grouped.get(candidate.productCode) ?? []), candidate]);
  // Validate per product, skip invalid ones
  const valid = new Map<string, PriceReviewCandidate[]>();
  const skipList: string[] = [];
  for (const [code, candidates] of grouped) {
    const rules: PriceRule[] = candidates.map(({ minQty, maxQty, unitPriceMinor, currency, moq }) => ({ minQty, maxQty, unitPriceMinor, currency, moq }));
    const errs = validatePriceRules(rules);
    if (errs.length > 0) { skipList.push(`${code}: ${errs.join("；")}`); } else { valid.set(code, candidates); }
  }
  if (valid.size === 0) return { ok: false, errors: ["所有行均有问题，请检查后重试"] };
  db.transaction(() => {
    for (const [code, candidates] of valid) {
      const product = getProductByCode(db, code)!;
      const rules = candidates.map(({ minQty, maxQty, unitPriceMinor, currency, moq }) => ({ minQty, maxQty, unitPriceMinor, currency, moq }));
      const published = publishReviewedPriceRules(db, product, rules, {
        source: "document_review",
        sourceDocument: batch.filename,
        reason: `review batch ${batch.id}`,
      });
      if (!published.ok) throw new Error(published.errors.join("; "));
    }
    db.prepare("UPDATE price_review_batches SET status = 'applied', applied_at = ? WHERE id = ?").run(Date.now(), id);
  })();
  return { ok: true };
}

export function updatePriceReviewCandidate(db: Db, id: number, input: Partial<Pick<PriceReviewCandidate, "productCode" | "productName" | "specification" | "minQty" | "maxQty" | "unitPriceMinor" | "currency" | "moq">>): void {
  const sets: string[] = [];
  const vals: unknown[] = [];
  for (const [key, col] of [["productCode", "product_code"], ["productName", "product_name"], ["specification", "specification"], ["minQty", "min_qty"], ["maxQty", "max_qty"], ["unitPriceMinor", "unit_price_minor"], ["currency", "currency"], ["moq", "moq"]] as const) {
    if (input[key as keyof typeof input] !== undefined) { sets.push(`${col} = ?`); vals.push(input[key as keyof typeof input]); }
  }
  vals.push(id);
  db.prepare(`UPDATE price_review_candidates SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
}

export function deletePriceReviewCandidate(db: Db, id: number): void {
  db.prepare("DELETE FROM price_review_candidates WHERE id = ?").run(id);
}
