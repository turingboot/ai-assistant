import type { PostgresDatabase, SqlClient } from "../../db/postgres.js";
import { computeQuote, type PriceRule } from "../quote.js";
import { validatePriceRules } from "../quote.js";
import type { PricePublishContext, PriceRuleVersion, Product, ProductInput, ProductQuoteResult, UpsertResult } from "../products.js";
import type { EmbeddingProvider } from "../embeddings.js";
import type { AsyncSemanticIndex } from "./semanticIndex.js";

export type { UpsertResult, ProductQuoteResult, ProductInput, PricePublishContext } from "../products.js";

interface ProductRow {
  id: string;
  code: string;
  name: string;
  description: string | null;
  spec: string | null;
  image_url: string | null;
  test_report_url: string | null;
}

interface PriceRuleRow {
  min_qty: number;
  max_qty: number | null;
  unit_price_minor: number;
  currency: string;
  moq: number | null;
}

interface PriceRuleVersionRow extends PriceRuleRow {
  id: string;
  status: PriceRuleVersion["status"];
  source: PriceRuleVersion["source"];
  source_document: string | null;
  reason: string | null;
  effective_at: string;
  superseded_at: string | null;
  created_at: string;
}

function toProduct(row: ProductRow): Product {
  return {
    id: Number(row.id),
    code: row.code,
    name: row.name,
    description: row.description,
    spec: row.spec,
    imageUrl: row.image_url,
    testReportUrl: row.test_report_url,
  };
}

function toPriceRule(row: PriceRuleRow): PriceRule {
  return { minQty: row.min_qty, maxQty: row.max_qty, unitPriceMinor: row.unit_price_minor, currency: row.currency, moq: row.moq };
}

function tierKey(rule: PriceRule): string {
  return [rule.minQty, rule.maxQty ?? "", rule.currency, rule.moq ?? ""].join("|");
}

function samePrice(left: PriceRule, right: PriceRule): boolean {
  return tierKey(left) === tierKey(right) && left.unitPriceMinor === right.unitPriceMinor;
}

/**
 * Owns a transaction. Callers already inside one must use
 * `upsertProductWithin` instead — a `PoolClient` has no `withTransaction`,
 * and opening a second one would borrow a separate connection and break
 * the caller's atomicity.
 */
export async function upsertProduct(db: PostgresDatabase, input: ProductInput, publish: PricePublishContext = {}): Promise<UpsertResult> {
  return db.withTransaction((client) => upsertProductWithin(client, input, publish));
}

/** Same write, but the caller owns the transaction. */
export async function upsertProductWithin(client: SqlClient, input: ProductInput, publish: PricePublishContext = {}): Promise<UpsertResult> {
  const errors: string[] = [];
  if (!input.code?.trim()) errors.push("Product code is required");
  if (!input.name?.trim()) errors.push("Product name is required");
  errors.push(...validatePriceRules(input.priceRules));
  if (errors.length > 0) return { ok: false, errors };

  const now = Date.now();
  const context = {
    source: publish.source ?? "manual" as const,
    sourceDocument: publish.sourceDocument ?? null,
    reason: publish.reason ?? null,
    effectiveAt: publish.effectiveAt ?? now,
  };
  const code = input.code.trim();
  const name = input.name.trim();
  const previous = (await client.query<{ name: string }>("SELECT name FROM products WHERE code = $1", [code])).rows[0];
  const product = (await client.query<{ id: string }>(`INSERT INTO products
      (code, name, description, spec, image_url, test_report_url, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
      ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description,
        spec = EXCLUDED.spec, image_url = EXCLUDED.image_url, test_report_url = EXCLUDED.test_report_url,
        updated_at = EXCLUDED.updated_at
      RETURNING id`, [code, name, input.description ?? null, input.spec ?? null, input.imageUrl ?? null, input.testReportUrl ?? null, now])).rows[0]!;
  const productId = Number(product.id);
  await client.query("INSERT INTO product_aliases (product_id, alias) VALUES ($1, $2) ON CONFLICT DO NOTHING", [productId, name]);
  if (previous?.name) await client.query("INSERT INTO product_aliases (product_id, alias) VALUES ($1, $2) ON CONFLICT DO NOTHING", [productId, previous.name]);
  await client.query("DELETE FROM price_rules WHERE product_id = $1", [productId]);
  for (const rule of input.priceRules) {
    await client.query(`INSERT INTO price_rules (product_id, min_qty, max_qty, unit_price_minor, currency, moq)
      VALUES ($1, $2, $3, $4, $5, $6)`, [productId, rule.minQty, rule.maxQty, rule.unitPriceMinor, rule.currency, rule.moq]);
  }
  const active = (await client.query<PriceRuleVersionRow>(`SELECT id, min_qty, max_qty, unit_price_minor, currency, moq,
    status, source, source_document, reason, effective_at, superseded_at, created_at
    FROM price_rule_versions WHERE product_id = $1 AND status = 'active'`, [productId])).rows;
  for (const version of active) {
    const activeRule = toPriceRule(version);
    const replacement = input.priceRules.find((rule) => tierKey(rule) === tierKey(activeRule));
    if (!replacement || !samePrice(replacement, activeRule)) {
      await client.query("UPDATE price_rule_versions SET status = 'superseded', superseded_at = $1 WHERE id = $2", [now, version.id]);
    }
  }
  for (const rule of input.priceRules) {
    if (active.some((version) => samePrice(toPriceRule(version), rule))) continue;
    await client.query(`INSERT INTO price_rule_versions
      (product_id, min_qty, max_qty, unit_price_minor, currency, moq, status, source, source_document, reason, effective_at, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, 'active', $7, $8, $9, $10, $11)`,
    [productId, rule.minQty, rule.maxQty, rule.unitPriceMinor, rule.currency, rule.moq,
      context.source, context.sourceDocument, context.reason, context.effectiveAt, now]);
  }
  return { ok: true, productId };
}

export async function getProductByCode(db: SqlClient, code: string): Promise<Product | undefined> {
  const row = (await db.query<ProductRow>(
    "SELECT id, code, name, description, spec, image_url, test_report_url FROM products WHERE code = $1",
    [code],
  )).rows[0];
  return row ? toProduct(row) : undefined;
}

export async function getPriceRules(db: SqlClient, productId: number): Promise<PriceRule[]> {
  const rows = (await db.query<PriceRuleRow>(
    "SELECT min_qty, max_qty, unit_price_minor, currency, moq FROM price_rules WHERE product_id = $1 ORDER BY min_qty",
    [productId],
  )).rows;
  return rows.map(toPriceRule);
}

export async function quoteForProduct(db: SqlClient, code: string, qty: number): Promise<ProductQuoteResult> {
  const product = await getProductByCode(db, code);
  if (!product) return { status: "product_not_found", code };
  return computeQuote(await getPriceRules(db, product.id), qty);
}

export async function searchProductsByKeyword(db: SqlClient, keyword: string, limit = 20): Promise<Product[]> {
  const term = `%${keyword.trim()}%`;
  const rows = (await db.query<ProductRow>(
    `SELECT id, code, name, description, spec, image_url, test_report_url FROM products
     WHERE POSITION(UPPER(code) IN UPPER($1)) > 0 OR code ILIKE $2 OR name ILIKE $2 OR description ILIKE $2 OR spec ILIKE $2
        OR (description IS NOT NULL AND POSITION(LOWER(description) IN LOWER($1)) > 0)
        OR id IN (SELECT product_id FROM product_aliases WHERE alias ILIKE $2)
     ORDER BY code LIMIT $3`,
    [keyword, term, limit],
  )).rows;
  return rows.map(toProduct);
}

/** The embedding source contains catalog prose only: prices never enter semantic retrieval. */
export function productEmbeddingText(product: Pick<Product, "code" | "name" | "spec" | "description">): string {
  return [
    `Code: ${product.code}`,
    `Name: ${product.name}`,
    product.spec ? `Specification: ${product.spec}` : "",
    product.description ? `Description: ${product.description}` : "",
  ].filter(Boolean).join("\n");
}

export async function indexProduct(
  product: Product,
  provider: EmbeddingProvider,
  index: AsyncSemanticIndex,
): Promise<void> {
  const [embedding] = await provider.embed([productEmbeddingText(product)]);
  if (!embedding) throw new Error(`Embedding provider returned no vector for product ${product.code}`);
  await index.upsertProduct(product.id, embedding);
}

export async function indexActiveProducts(
  db: SqlClient,
  provider: EmbeddingProvider,
  index: AsyncSemanticIndex,
): Promise<void> {
  const products = await listProducts(db);
  for (const product of products) {
    try { await indexProduct(product, provider, index); } catch { /* skip individual failures */ }
  }
}

export async function searchProductsBySemantic(
  db: SqlClient,
  queryEmbedding: readonly number[],
  index: AsyncSemanticIndex,
  limit = 10,
): Promise<Product[]> {
  const hits = await index.searchProduct(queryEmbedding, limit);
  if (hits.length === 0) return [];
  const ids = hits.map((hit) => hit.productId);
  const rows = (await db.query<ProductRow>(`SELECT id, code, name, description, spec, image_url, test_report_url FROM products
    WHERE id = ANY($1::bigint[])`, [ids])).rows.map(toProduct);
  const byId = new Map(rows.map((product) => [product.id, product]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}

function overlapsTier(left: PriceRule, right: PriceRule): boolean {
  const leftMax = left.maxQty ?? Number.POSITIVE_INFINITY;
  const rightMax = right.maxQty ?? Number.POSITIVE_INFINITY;
  return left.minQty <= rightMax && right.minQty <= leftMax;
}

export async function countProducts(db: SqlClient, query = ""): Promise<number> {
  const term = `%${query.trim()}%`;
  const row = (await db.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM products
    WHERE $1 = '' OR code ILIKE $2 OR name ILIKE $2 OR description ILIKE $2 OR spec ILIKE $2
      OR id IN (SELECT product_id FROM product_aliases WHERE alias ILIKE $2)`,
    [query.trim(), term])).rows[0]!;
  return Number(row.count);
}

export async function listProducts(db: SqlClient, options: { query?: string; limit?: number; offset?: number } = {}): Promise<Product[]> {
  const query = options.query?.trim() ?? "";
  const term = `%${query}%`;
  const sql = `SELECT id, code, name, description, spec, image_url, test_report_url FROM products
    WHERE $1 = '' OR code ILIKE $2 OR name ILIKE $2 OR description ILIKE $2 OR spec ILIKE $2
      OR id IN (SELECT product_id FROM product_aliases WHERE alias ILIKE $2) ORDER BY code`;
  if (options.limit === undefined) {
    const rows = (await db.query<ProductRow>(sql, [query, term])).rows;
    return rows.map(toProduct);
  }
  const rows = (await db.query<ProductRow>(`${sql} LIMIT $3 OFFSET $4`, [query, term, options.limit, options.offset ?? 0])).rows;
  return rows.map(toProduct);
}

export async function syncProductDescriptionByName(db: SqlClient, name: string, description: string | null): Promise<number> {
  const trimmedName = name.trim();
  if (!trimmedName) return 0;
  const result = await db.query(
    "UPDATE products SET description = $1, updated_at = $2 WHERE name = $3",
    [description, Date.now(), trimmedName],
  );
  return result.rowCount ?? 0;
}

/** Full price history for one product, newest first — the audit trail behind FR1. */
export async function listPriceRuleVersions(db: SqlClient, productId: number): Promise<PriceRuleVersion[]> {
  const rows = (await db.query<PriceRuleVersionRow>(`SELECT id, min_qty, max_qty, unit_price_minor, currency, moq,
    status, source, source_document, reason, effective_at, superseded_at, created_at
    FROM price_rule_versions WHERE product_id = $1 ORDER BY created_at DESC, id DESC`, [productId])).rows;
  return rows.map((row) => ({
    id: Number(row.id),
    ...toPriceRule(row),
    status: row.status,
    source: row.source,
    sourceDocument: row.source_document,
    reason: row.reason,
    effectiveAt: Number(row.effective_at),
    supersededAt: row.superseded_at === null ? null : Number(row.superseded_at),
    createdAt: Number(row.created_at),
  }));
}

/**
 * Merges reviewed tiers over the product's current rules and republishes them.
 * Takes a `SqlClient` because the only caller runs inside its own transaction;
 * pass a `PostgresDatabase` to get an implicit single-statement one.
 */
export async function publishReviewedPriceRules(
  db: SqlClient,
  product: Product,
  reviewedRules: PriceRule[],
  context: PricePublishContext,
): Promise<UpsertResult> {
  const current = await getPriceRules(db, product.id);
  const replacements = new Map(reviewedRules.map((rule) => [tierKey(rule), rule]));
  const merged = [
    ...current.filter((rule) => !replacements.has(tierKey(rule)) && !reviewedRules.some((r) => overlapsTier(rule, r))),
    ...reviewedRules,
  ].sort((a, b) => a.minQty - b.minQty);
  return upsertProductWithin(db, { ...product, priceRules: merged }, context);
}
