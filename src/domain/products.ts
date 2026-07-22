/**
 * 产品与价格规则仓储(SPEC FR5 / FR1 / FR4)。
 *
 * FR4「后台改完即时生效」在这里是结构性的:每次查询都读库,进程内不缓存
 * 产品或价格。没有缓存,就没有失效问题。
 */
import type { Db } from "../db/client.js";
import { computeQuote, validatePriceRules, type PriceRule, type QuoteResult } from "./quote.js";

const SEARCH_RESULT_LIMIT = 10;

export interface Product {
  id: number;
  code: string;
  name: string;
  description: string | null;
  spec: string | null;
  imageUrl: string | null;
}

export interface ProductInput {
  code: string;
  name: string;
  description?: string | null;
  spec?: string | null;
  imageUrl?: string | null;
  priceRules: PriceRule[];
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
}

interface PriceRuleRow {
  min_qty: number;
  max_qty: number | null;
  unit_price_minor: number;
  currency: string;
  moq: number | null;
}

function toProduct(row: ProductRow): Product {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    description: row.description,
    spec: row.spec,
    imageUrl: row.image_url,
  };
}

export function upsertProduct(db: Db, input: ProductInput): UpsertResult {
  const errors: string[] = [];
  if (!input.code?.trim()) errors.push("产品编码不能为空");
  if (!input.name?.trim()) errors.push("产品名称不能为空");
  errors.push(...validatePriceRules(input.priceRules));
  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const now = Date.now();
  // 事务保证「产品 + 规则」整组原子写入:校验失败或中途出错都不留半截数据
  const run = db.transaction((): number => {
    db.prepare(
      `INSERT INTO products (code, name, description, spec, image_url, created_at, updated_at)
       VALUES (@code, @name, @description, @spec, @image_url, @now, @now)
       ON CONFLICT(code) DO UPDATE SET
         name = excluded.name,
         description = excluded.description,
         spec = excluded.spec,
         image_url = excluded.image_url,
         updated_at = excluded.updated_at`,
    ).run({
      code: input.code.trim(),
      name: input.name.trim(),
      description: input.description ?? null,
      spec: input.spec ?? null,
      image_url: input.imageUrl ?? null,
      now,
    });

    const row = db.prepare("SELECT id FROM products WHERE code = ?").get(input.code.trim()) as
      | { id: number }
      | undefined;
    const productId = row!.id;

    // 价格规则按产品整组替换,避免旧档位残留造成区间重叠
    db.prepare("DELETE FROM price_rules WHERE product_id = ?").run(productId);
    const insertRule = db.prepare(
      `INSERT INTO price_rules (product_id, min_qty, max_qty, unit_price_minor, currency, moq)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const rule of input.priceRules) {
      insertRule.run(productId, rule.minQty, rule.maxQty, rule.unitPriceMinor, rule.currency, rule.moq);
    }
    return productId;
  });

  return { ok: true, productId: run() };
}

export function getProductByCode(db: Db, code: string): Product | undefined {
  const row = db
    .prepare("SELECT id, code, name, description, spec, image_url FROM products WHERE code = ?")
    .get(code) as ProductRow | undefined;
  return row ? toProduct(row) : undefined;
}

export function listProducts(db: Db): Product[] {
  const rows = db
    .prepare("SELECT id, code, name, description, spec, image_url FROM products ORDER BY code")
    .all() as ProductRow[];
  return rows.map(toProduct);
}

export function getPriceRules(db: Db, productId: number): PriceRule[] {
  const rows = db
    .prepare(
      `SELECT min_qty, max_qty, unit_price_minor, currency, moq
       FROM price_rules WHERE product_id = ? ORDER BY min_qty`,
    )
    .all(productId) as PriceRuleRow[];
  return rows.map((r) => ({
    minQty: r.min_qty,
    maxQty: r.max_qty,
    unitPriceMinor: r.unit_price_minor,
    currency: r.currency,
    moq: r.moq,
  }));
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
  const term = `%${keyword.trim()}%`;
  const rows = db
    .prepare(
      `SELECT id, code, name, description, spec, image_url FROM products
       WHERE code LIKE ? OR name LIKE ? OR description LIKE ? OR spec LIKE ?
       ORDER BY code LIMIT ?`,
    )
    .all(term, term, term, term, SEARCH_RESULT_LIMIT) as ProductRow[];
  return rows.map(toProduct);
}
