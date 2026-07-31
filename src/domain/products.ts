/**
 * 产品与价格规则仓储(SPEC FR5 / FR1 / FR4)。
 *
 * FR4「后台改完即时生效」在这里是结构性的:每次查询都读库,进程内不缓存
 * 产品或价格。没有缓存,就没有失效问题。
 */
import type { LegacySynchronousDatabase as Db } from "../db/database.js";
import { computeQuote, validatePriceRules, type PriceRule, type QuoteResult } from "./quote.js";

const SEARCH_RESULT_LIMIT = 10;

export interface Product {
  id: number;
  code: string;
  name: string;
  description: string | null;
  spec: string | null;
  imageUrl: string | null;
  testReportUrl: string | null;
}

export interface ProductInput {
  code: string;
  name: string;
  description?: string | null;
  spec?: string | null;
  imageUrl?: string | null;
  testReportUrl?: string | null;
  priceRules: PriceRule[];
}

export interface PricePublishContext {
  source?: "manual" | "document_review";
  sourceDocument?: string;
  reason?: string;
  effectiveAt?: number;
}

export interface PriceRuleVersion extends PriceRule {
  id: number;
  status: "active" | "superseded" | "disabled";
  source: "manual" | "document_review";
  sourceDocument: string | null;
  reason: string | null;
  effectiveAt: number;
  supersededAt: number | null;
  createdAt: number;
}

export type UpsertResult = { ok: true; productId: number } | { ok: false; errors: string[] };

/** 报价结果多一种「产品不存在」——同样不允许猜价 */
export type ProductQuoteResult = QuoteResult | { status: "product_not_found"; code: string };

interface ProductRow {
  id: number;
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
  id: number;
  status: PriceRuleVersion["status"];
  source: PriceRuleVersion["source"];
  source_document: string | null;
  reason: string | null;
  effective_at: number;
  superseded_at: number | null;
  created_at: number;
}

function toProduct(row: ProductRow): Product {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    description: row.description,
    spec: row.spec,
    imageUrl: row.image_url,
    testReportUrl: row.test_report_url,
  };
}

function tierKey(rule: PriceRule): string {
  return [rule.minQty, rule.maxQty ?? "", rule.currency, rule.moq ?? ""].join("|");
}

function toPriceRule(row: PriceRuleRow): PriceRule {
  return {
    minQty: row.min_qty,
    maxQty: row.max_qty,
    unitPriceMinor: row.unit_price_minor,
    currency: row.currency,
    moq: row.moq,
  };
}

function samePrice(left: PriceRule, right: PriceRule): boolean {
  return tierKey(left) === tierKey(right) && left.unitPriceMinor === right.unitPriceMinor;
}

function overlapsTier(left: PriceRule, right: PriceRule): boolean {
  const leftMax = left.maxQty ?? Number.POSITIVE_INFINITY;
  const rightMax = right.maxQty ?? Number.POSITIVE_INFINITY;
  return left.minQty <= rightMax && right.minQty <= leftMax;
}

export function upsertProduct(db: Db, input: ProductInput, publish: PricePublishContext = {}): UpsertResult {
  const errors: string[] = [];
  if (!input.code?.trim()) errors.push("产品编码不能为空");
  if (!input.name?.trim()) errors.push("产品名称不能为空");
  errors.push(...validatePriceRules(input.priceRules));
  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const now = Date.now();
  const context = {
    source: publish.source ?? "manual" as const,
    sourceDocument: publish.sourceDocument ?? null,
    reason: publish.reason ?? null,
    effectiveAt: publish.effectiveAt ?? now,
  };
  // 事务保证「产品 + 规则」整组原子写入:校验失败或中途出错都不留半截数据
  const run = db.transaction((): number => {
    const previous = db.prepare("SELECT id, name FROM products WHERE code = ?").get(input.code.trim()) as { id: number; name: string } | undefined;
    db.prepare(
      `INSERT INTO products (code, name, description, spec, image_url, test_report_url, created_at, updated_at)
       VALUES (@code, @name, @description, @spec, @image_url, @test_report_url, @now, @now)
       ON CONFLICT(code) DO UPDATE SET
         name = excluded.name,
         description = excluded.description,
         spec = excluded.spec,
         image_url = excluded.image_url,
         test_report_url = excluded.test_report_url,
         updated_at = excluded.updated_at`,
    ).run({
      code: input.code.trim(),
      name: input.name.trim(),
      description: input.description ?? null,
      spec: input.spec ?? null,
      image_url: input.imageUrl ?? null,
      test_report_url: input.testReportUrl ?? null,
      now,
    });

    const row = db.prepare("SELECT id FROM products WHERE code = ?").get(input.code.trim()) as
      | { id: number }
      | undefined;
    const productId = row!.id;
    const insertAlias = db.prepare("INSERT OR IGNORE INTO product_aliases (product_id, alias) VALUES (?, ?)");
    insertAlias.run(productId, input.name.trim());
    if (previous?.name) insertAlias.run(productId, previous.name);

    // 价格规则按产品整组替换,避免旧档位残留造成区间重叠
    db.prepare("DELETE FROM price_rules WHERE product_id = ?").run(productId);
    const insertRule = db.prepare(
      `INSERT INTO price_rules (product_id, min_qty, max_qty, unit_price_minor, currency, moq)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const rule of input.priceRules) {
      insertRule.run(productId, rule.minQty, rule.maxQty, rule.unitPriceMinor, rule.currency, rule.moq);
    }
    const activeVersions = db.prepare(`SELECT id, min_qty, max_qty, unit_price_minor, currency, moq,
      status, source, source_document, reason, effective_at, superseded_at, created_at
      FROM price_rule_versions WHERE product_id = ? AND status = 'active'`).all(productId) as PriceRuleVersionRow[];
    for (const version of activeVersions) {
      const activeRule = toPriceRule(version);
      const replacement = input.priceRules.find((rule) => tierKey(rule) === tierKey(activeRule));
      if (!replacement || !samePrice(replacement, activeRule)) {
        db.prepare("UPDATE price_rule_versions SET status = 'superseded', superseded_at = ? WHERE id = ?").run(now, version.id);
      }
    }
    const insertVersion = db.prepare(`INSERT INTO price_rule_versions
      (product_id, min_qty, max_qty, unit_price_minor, currency, moq, status, source, source_document, reason, effective_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`);
    for (const rule of input.priceRules) {
      const exists = activeVersions.some((version) => samePrice(toPriceRule(version), rule));
      if (!exists) {
        insertVersion.run(productId, rule.minQty, rule.maxQty, rule.unitPriceMinor, rule.currency, rule.moq,
          context.source, context.sourceDocument, context.reason, context.effectiveAt, now);
      }
    }
    return productId;
  });

  return { ok: true, productId: run() };
}

export function getProductByCode(db: Db, code: string): Product | undefined {
  const row = db
    .prepare("SELECT id, code, name, description, spec, image_url, test_report_url FROM products WHERE code = ?")
    .get(code) as ProductRow | undefined;
  return row ? toProduct(row) : undefined;
}

/** Keep the shared description for products that have the exact same name. */
export function syncProductDescriptionByName(db: Db, name: string, description: string | null): number {
  const trimmedName = name.trim();
  if (!trimmedName) return 0;
  const result = db.prepare("UPDATE products SET description = ?, updated_at = ? WHERE name = ?")
    .run(description, Date.now(), trimmedName);
  return Number(result.changes);
}

export function countProducts(db: Db, query = ""): number {
  const term = `%${query.trim()}%`;
  const row = db.prepare(`SELECT COUNT(*) AS count FROM products
    WHERE ? = '' OR code LIKE ? OR name LIKE ? OR description LIKE ? OR spec LIKE ?
      OR id IN (SELECT product_id FROM product_aliases WHERE alias LIKE ?)`).get(
    query.trim(), term, term, term, term, term,
  ) as { count: number };
  return Number(row.count);
}

export function listProducts(db: Db, options: { query?: string; limit?: number; offset?: number } = {}): Product[] {
  const query = options.query?.trim() ?? "";
  const term = `%${query}%`;
  const sql = `SELECT id, code, name, description, spec, image_url, test_report_url FROM products
    WHERE ? = '' OR code LIKE ? OR name LIKE ? OR description LIKE ? OR spec LIKE ?
      OR id IN (SELECT product_id FROM product_aliases WHERE alias LIKE ?) ORDER BY code`;
  const rows = (options.limit === undefined
    ? db.prepare(sql).all(query, term, term, term, term, term)
    : db.prepare(`${sql} LIMIT ? OFFSET ?`).all(query, term, term, term, term, term, options.limit, options.offset ?? 0)) as ProductRow[];
  return rows.map(toProduct);
}

export function getPriceRules(db: Db, productId: number): PriceRule[] {
  const rows = db
    .prepare(
      `SELECT min_qty, max_qty, unit_price_minor, currency, moq
       FROM price_rules WHERE product_id = ? ORDER BY min_qty`,
    )
    .all(productId) as PriceRuleRow[];
  return rows.map(toPriceRule);
}

export function listPriceRuleVersions(db: Db, productId: number): PriceRuleVersion[] {
  const rows = db.prepare(`SELECT id, min_qty, max_qty, unit_price_minor, currency, moq,
    status, source, source_document, reason, effective_at, superseded_at, created_at
    FROM price_rule_versions WHERE product_id = ? ORDER BY created_at DESC, id DESC`).all(productId) as PriceRuleVersionRow[];
  return rows.map((row) => ({
    id: row.id,
    ...toPriceRule(row),
    status: row.status,
    source: row.source,
    sourceDocument: row.source_document,
    reason: row.reason,
    effectiveAt: row.effective_at,
    supersededAt: row.superseded_at,
    createdAt: row.created_at,
  }));
}

/** Publish only reviewed tiers, preserving all unrelated current tiers. */
export function publishReviewedPriceRules(
  db: Db,
  product: Product,
  reviewedRules: PriceRule[],
  context: PricePublishContext,
): UpsertResult {
  const current = getPriceRules(db, product.id);
  const replacements = new Map(reviewedRules.map((rule) => [tierKey(rule), rule]));
  const merged = [
    ...current.filter((rule) => !replacements.has(tierKey(rule)) && !reviewedRules.some((reviewed) => overlapsTier(rule, reviewed))),
    ...reviewedRules,
  ].sort((left, right) => left.minQty - right.minQty);
  return upsertProduct(db, { ...product, priceRules: merged }, context);
}

/** 报价入口:查库 → 交给确定性引擎。价格数字只可能来自这条路径。 */
export function quoteForProduct(db: Db, code: string, qty: number): ProductQuoteResult {
  const product = getProductByCode(db, code);
  if (!product) {
    return { status: "product_not_found", code };
  }
  return computeQuote(getPriceRules(db, product.id), qty);
}

/** 关键词检索(T6 会在此基础上叠加向量检索) */
export function searchProductsByKeyword(db: Db, keyword: string): Product[] {
  // Some supplier codes contain spaces or slashes (for example "AA3 30/15").
  // Match those complete codes inside a customer sentence before tokenizing it.
  const embeddedCodeRows = db.prepare(`SELECT id, code, name, description, spec, image_url, test_report_url FROM products
    WHERE instr(upper(?), upper(code)) > 0 ORDER BY length(code) DESC, code LIMIT ?`)
    .all(keyword, SEARCH_RESULT_LIMIT) as ProductRow[];
  if (embeddedCodeRows.length > 0) return embeddedCodeRows.map(toProduct);

  // A SKU embedded in a natural-language question is authoritative. Resolve it
  // before fuzzy name/spec matching so sibling specifications are not mixed.
  const skuCandidates = keyword.match(/\b(?=[A-Za-z0-9-]*[A-Za-z])(?=[A-Za-z0-9-]*\d)[A-Za-z0-9-]+\b/gu) ?? [];
  for (const candidate of skuCandidates) {
    const exact = db.prepare(`SELECT id, code, name, description, spec, image_url, test_report_url FROM products
      WHERE UPPER(code) = UPPER(?) LIMIT 1`).get(candidate) as ProductRow | undefined;
    if (exact) return [toProduct(exact)];
  }
  const term = `%${keyword.trim()}%`;
  const rows = db
    .prepare(
      `SELECT id, code, name, description, spec, image_url, test_report_url FROM products
       WHERE code LIKE ? OR name LIKE ? OR description LIKE ? OR spec LIKE ?
          OR id IN (SELECT product_id FROM product_aliases WHERE alias LIKE ?)
       ORDER BY code LIMIT ?`,
    )
    .all(term, term, term, term, term, SEARCH_RESULT_LIMIT) as ProductRow[];
  if (rows.length > 0) return rows.map(toProduct);

  // The agent may receive a natural-language request such as "马克杯多少钱".
  // Prefer a catalog name/code/spec embedded in that request over treating the
  // whole sentence as a literal database search term.
  const normalized = keyword.trim().toLowerCase();
  const productQuery = normalized
    .replace(/多少钱|价格|报价|怎么卖|售价|询价|多少|how\s+much|price|quote/gu, "")
    .replace(/\b(?:what\s+is\s+the|what's\s+the|could\s+you\s+tell\s+me\s+the|please|of)\b/giu, "")
    .replace(/\d+\s*(?:个|件|只)/gu, "")
    .replace(/\b\d+\s*(?:pcs?|units?)\b/giu, "")
    .replace(/\b(?:this|one|for|please)\b/giu, "")
    .replace(/[?？!！,，。.]+$/gu, "")
    .replace(/^(?:你们|你家|店里|店内)?(?:有|有没有|是否有)/gu, "")
    .replace(/(?:类)?(?:商品|产品|款式)?(?:吗|么)?$/gu, "")
    .replace(/(?:啊|呀|呢|嘛|吧)+$/gu, "")
    .replace(/杯子/gu, "杯")
    .trim();
  if (!productQuery) return [];
  const compactProductQuery = productQuery.replace(/\s+/gu, "");
  const catalog = db.prepare("SELECT id, code, name, description, spec, image_url, test_report_url FROM products ORDER BY code")
    .all() as ProductRow[];
  const matches = catalog.filter((product) => [product.code, product.name, product.spec]
    .filter((value): value is string => Boolean(value))
    .some((value) => {
      const normalizedValue = value.toLowerCase();
      const compactValue = normalizedValue.replace(/\s+/gu, "");
      return productQuery.includes(normalizedValue)
        || normalizedValue.includes(productQuery)
        || compactProductQuery.includes(compactValue)
        || compactValue.includes(compactProductQuery);
    }));
  const exactMatches = matches.filter((product) => {
    const name = product.name.toLowerCase().replace(/\s+/gu, "");
    const code = product.code.toLowerCase().replace(/\s+/gu, "");
    return name === compactProductQuery || code === compactProductQuery;
  });
  return (exactMatches.length ? exactMatches : matches).slice(0, SEARCH_RESULT_LIMIT).map(toProduct);
}
