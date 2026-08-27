import type { Database, SqlClient } from "../../db/postgres.js";
import { getProductByCode, getPriceRules, publishReviewedPriceRules, upsertProductWithin } from "./products.js";
import { validatePriceRules, type PriceRule } from "../quote.js";
import type { ExtractedPrice, PriceReviewBatch, PriceReviewCandidate } from "../priceReview.js";

// Re-export types from the shared `src/domain/` module so consumers don't need two imports.
export type { ExtractedPrice, PriceReviewBatch, PriceReviewCandidate } from "../priceReview.js";

export async function createPriceReviewBatch(
  db: SqlClient,
  filename: string,
  prices: ExtractedPrice[],
  documentId?: number,
): Promise<number> {
  const now = Date.now();
  const batch = await db.query<{ id: string }>(
    "INSERT INTO price_review_batches (filename, created_at, document_id) VALUES ($1, $2, $3) RETURNING id",
    [filename, now, documentId ?? null],
  );
  const batchId = Number(batch.rows[0]!.id);

  for (const price of prices) {
    const product = await getProductByCode(db, price.productCode);
    const errors = validatePriceRules([{ minQty: price.minQty, maxQty: price.maxQty, unitPriceMinor: price.unitPriceMinor, currency: price.currency, moq: price.moq }]);
    const status = errors.length > 0 ? "invalid" as const : product ? "ready" as const : "needs_product" as const;
    const existing = product
      ? (await getPriceRules(db, product.id)).find((rule) => rule.minQty === price.minQty && rule.maxQty === price.maxQty && rule.currency === price.currency && rule.moq === price.moq)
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
    await db.query(
      `INSERT INTO price_review_candidates
       (batch_id, product_code, product_name, min_qty, max_qty, unit_price_minor, currency, moq, specification, status, reason, decision, comparison, existing_price_minor)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'pending', $12, $13)`,
      [batchId, price.productCode, price.productName ?? null, price.minQty, price.maxQty, price.unitPriceMinor, price.currency, price.moq,
        price.specification ?? null,
        status, errors[0] ?? (product ? null : "未找到对应产品编码"), comparison, existing?.unitPriceMinor ?? null],
    );
  }
  return batchId;
}

export async function getPriceReviewBatch(db: SqlClient, id: number): Promise<PriceReviewBatch | undefined> {
  const batch = (await db.query<{ id: number; filename: string; status: string; created_at: string; document_id: number | null }>(
    "SELECT id, filename, status, created_at, document_id FROM price_review_batches WHERE id = $1", [id],
  )).rows[0];
  if (!batch) return undefined;
  const candidates = (await db.query<PriceReviewCandidate>(
    `SELECT id, product_code AS "productCode", product_name AS "productName", min_qty AS "minQty", max_qty AS "maxQty",
     unit_price_minor AS "unitPriceMinor", currency, moq, specification, status, reason,
     decision, comparison, existing_price_minor AS "existingPriceMinor"
     FROM price_review_candidates WHERE batch_id = $1 ORDER BY product_code, min_qty`, [id],
  )).rows;
  return {
    id: batch.id,
    filename: batch.filename,
    status: batch.status as PriceReviewBatch["status"],
    createdAt: Number(batch.created_at),
    documentId: batch.document_id,
    candidates,
  };
}

export async function getPriceReviewCandidate(db: SqlClient, id: number): Promise<PriceReviewCandidate | undefined> {
  return (await db.query<PriceReviewCandidate>(
    `SELECT id, product_code AS "productCode", product_name AS "productName", min_qty AS "minQty", max_qty AS "maxQty",
     unit_price_minor AS "unitPriceMinor", currency, moq, specification, status, reason,
     decision, comparison, existing_price_minor AS "existingPriceMinor"
     FROM price_review_candidates WHERE id = $1`, [id],
  )).rows[0];
}

export async function getPriceReviewBatchPage(db: SqlClient, id: number, options: {
  query?: string;
  status?: "" | PriceReviewCandidate["status"];
  sort?: "productCode" | "status" | "unitPrice";
  order?: "asc" | "desc";
  limit: number;
  offset: number;
}): Promise<{ batch: Omit<PriceReviewBatch, "candidates"> & { candidates: PriceReviewCandidate[] }; total: number } | undefined> {
  const batch = (await db.query<{ id: number; filename: string; status: string; created_at: string; document_id: number | null }>(
    "SELECT id, filename, status, created_at, document_id FROM price_review_batches WHERE id = $1", [id],
  )).rows[0];
  if (!batch) return undefined;
  const query = options.query?.trim() ?? "";
  const status = options.status ?? "";
  const sortColumn = options.sort === "status" ? "status" : options.sort === "unitPrice" ? "unit_price_minor" : "product_code";
  const order = options.order === "desc" ? "DESC" : "ASC";
  const where = `batch_id = $1
    AND ($2 = '' OR product_code ILIKE $3 OR product_name ILIKE $3 OR specification ILIKE $3)
    AND ($4 = '' OR status = $4)`;
  const total = Number((await db.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM price_review_candidates WHERE ${where}`,
    [id, query, `%${query}%`, status],
  )).rows[0]!.count);
  const candidates = (await db.query<PriceReviewCandidate>(
    `SELECT id, product_code AS "productCode", product_name AS "productName", min_qty AS "minQty", max_qty AS "maxQty",
     unit_price_minor AS "unitPriceMinor", currency, moq, specification, status, reason,
     decision, comparison, existing_price_minor AS "existingPriceMinor"
     FROM price_review_candidates WHERE ${where}
     ORDER BY ${sortColumn} ${order}, id ${order} LIMIT $5 OFFSET $6`,
    [id, query, `%${query}%`, status, options.limit, options.offset],
  )).rows;
  return {
    total,
    batch: {
      id: Number(batch.id),
      filename: batch.filename,
      status: batch.status as PriceReviewBatch["status"],
      createdAt: Number(batch.created_at),
      documentId: batch.document_id,
      candidates,
    },
  };
}

async function refreshPriceReviewCandidates(db: SqlClient, id: number): Promise<void> {
  const candidates = (await db.query<{
    id: number; productCode: string; minQty: number; maxQty: number | null;
    unitPriceMinor: number; currency: string; moq: number | null;
  }>(
    `SELECT id, product_code AS "productCode", min_qty AS "minQty", max_qty AS "maxQty",
     unit_price_minor AS "unitPriceMinor", currency, moq FROM price_review_candidates WHERE batch_id = $1`, [id],
  )).rows;
  for (const candidate of candidates) {
    const errors = validatePriceRules([candidate]);
    const product = await getProductByCode(db, candidate.productCode);
    const existing = product
      ? (await getPriceRules(db, (await getProductByCode(db, candidate.productCode))!.id)).find(
        (rule) => rule.minQty === candidate.minQty && rule.maxQty === candidate.maxQty && rule.currency === candidate.currency && rule.moq === candidate.moq)
      : undefined;
    const status: PriceReviewCandidate["status"] = errors.length > 0 ? "invalid" : product ? "ready" : "needs_product";
    const comparison: PriceReviewCandidate["comparison"] = status === "invalid"
      ? "invalid" : status === "needs_product"
        ? "needs_product" : !existing
          ? "new_rule" : existing.unitPriceMinor === candidate.unitPriceMinor
            ? "unchanged" : "price_changed";
    await db.query(
      `UPDATE price_review_candidates SET status = $1, reason = $2, comparison = $3, existing_price_minor = $4 WHERE id = $5`,
      [status, errors[0] ?? (product ? null : "未找到对应产品编码"), comparison, existing?.unitPriceMinor ?? null, candidate.id],
    );
  }
}

export async function applyPriceReviewBatch(
  db: Database,
  id: number,
): Promise<{ ok: true } | { ok: false; errors: string[] }> {
  await refreshPriceReviewCandidates(db, id);
  const batch = await getPriceReviewBatch(db, id);
  if (!batch || batch.status !== "pending") return { ok: false, errors: ["该报价批次不可确认"] };

  return db.withTransaction(async (client) => {
    // Auto-create products for needs_product candidates
    const missingProducts = new Set(batch.candidates.filter((c) => c.status === "needs_product").map((c) => c.productCode));
    for (const code of missingProducts) {
      const template = batch.candidates.find((c) => c.productCode === code);
      const name = template?.productName ?? code;
      const result = await upsertProductWithin(client, { code, name, priceRules: [] }, { source: "document_review", sourceDocument: batch.filename, reason: `auto-created from batch ${id}` });
      if (!result.ok) return { ok: false, errors: [`创建产品 ${code} 失败: ${result.errors.join("; ")}`] };
    }

    await refreshPriceReviewCandidates(client, id);
    const updated = (await getPriceReviewBatch(client, id))!;

    const ready = updated.candidates.filter((c) => c.status === "ready");
    const skipped = updated.candidates.filter((c) => c.status !== "ready");
    if (ready.length === 0) return { ok: false, errors: skipped.length > 0 ? ["所有行均有问题，请检查后重试"] : ["批次中无有效数据"] };

    const seen = new Set<string>();
    const deduped = ready.filter((c) => {
      const key = `${c.productCode}|${c.minQty}|${c.maxQty ?? ""}|${c.currency}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    const grouped = new Map<string, PriceReviewCandidate[]>();
    for (const candidate of deduped) grouped.set(candidate.productCode, [...(grouped.get(candidate.productCode) ?? []), candidate]);

    const valid = new Map<string, PriceReviewCandidate[]>();
    const skipList: string[] = [];
    for (const [code, candidates] of grouped) {
      const rules: PriceRule[] = candidates.map(({ minQty, maxQty, unitPriceMinor, currency, moq }) => ({ minQty, maxQty, unitPriceMinor, currency, moq }));
      const errs = validatePriceRules(rules);
      if (errs.length > 0) { skipList.push(`${code}: ${errs.join("；")}`); } else { valid.set(code, candidates); }
    }
    if (valid.size === 0) return { ok: false, errors: ["所有行均有问题，请检查后重试"] };

    for (const [code, candidates] of valid) {
      const product = (await getProductByCode(client, code))!;
      const rules = candidates.map(({ minQty, maxQty, unitPriceMinor, currency, moq }) => ({ minQty, maxQty, unitPriceMinor, currency, moq }));
      const published = await publishReviewedPriceRules(client, product, rules, {
        source: "document_review",
        sourceDocument: batch.filename,
        reason: `review batch ${batch.id}`,
      });
      if (!published.ok) throw new Error(published.errors.join("; "));
    }
    const now = Date.now();
    await client.query("UPDATE price_review_batches SET status = 'applied', applied_at = $1 WHERE id = $2", [now, id]);
    return { ok: true };
  });
}

export async function updatePriceReviewCandidate(
  db: SqlClient,
  id: number,
  input: Partial<Pick<PriceReviewCandidate, "productCode" | "productName" | "specification" | "minQty" | "maxQty" | "unitPriceMinor" | "currency" | "moq">>,
): Promise<void> {
  const sets: string[] = [];
  const vals: unknown[] = [];
  for (const [key, col] of [["productCode", "product_code"], ["productName", "product_name"], ["specification", "specification"], ["minQty", "min_qty"], ["maxQty", "max_qty"], ["unitPriceMinor", "unit_price_minor"], ["currency", "currency"], ["moq", "moq"]] as const) {
    if (input[key as keyof typeof input] !== undefined) { sets.push(`${col} = $${vals.length + 1}`); vals.push(input[key as keyof typeof input]); }
  }
  if (sets.length === 0) return;
  vals.push(id);
  await db.query(`UPDATE price_review_candidates SET ${sets.join(", ")} WHERE id = $${vals.length}`, vals);
}

export async function deletePriceReviewCandidate(db: SqlClient, id: number): Promise<void> {
  await db.query("DELETE FROM price_review_candidates WHERE id = $1", [id]);
}
