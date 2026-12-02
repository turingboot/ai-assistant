import type { PostgresDatabase, SqlClient } from "../../db/postgres.js";
import { computeQuote, type PriceRule } from "../quote.js";
import { validatePriceRules } from "../quote.js";
import type { PricePublishContext, PriceRuleVersion, Product, ProductInput, ProductQuoteResult, UpsertResult } from "../products.js";
import type { EmbeddingProvider } from "../embeddings.js";
import type { AsyncSemanticIndex } from "./semanticIndex.js";
import { attributeTokens, listAttributeDefs, productTokens, tokensSatisfied } from "./attributes.js";

export type { UpsertResult, ProductQuoteResult, ProductInput, PricePublishContext } from "../products.js";

interface ProductRow {
  id: string;
  code: string;
  name: string;
  description: string | null;
  spec: string | null;
  image_url: string | null;
  test_report_url: string | null;
  attrs: Record<string, string> | null;
  updated_at: string;
}

export function normalizeProductName(value: string): string {
  return value.normalize("NFC").trim().replace(/\s+/gu, " ");
}

/** 单一来源:漏掉一列的后果是 toProduct 静默拿到 undefined,编译器抓不到。 */
const PRODUCT_COLUMNS = "id, code, name, description, spec, image_url, test_report_url, attrs, updated_at";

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
    attrs: row.attrs ?? {},
    updatedAt: Number(row.updated_at),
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
export async function upsertProductWithin(client: SqlClient, input: ProductInput, publish: PricePublishContext = {}, options: { inheritDescription?: boolean } = {}): Promise<UpsertResult> {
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
  const normalizedName = normalizeProductName(name);
  const existingDescriptions = (await client.query<{ name: string; description: string }>(
    "SELECT name, description FROM products WHERE description IS NOT NULL AND btrim(description) <> ''",
  )).rows.filter((row) => normalizeProductName(row.name) === normalizedName);
  const uniqueDescriptions = [...new Set(existingDescriptions.map((row) => row.description.trim()))];
  const storedDescription = input.description?.trim() || (options.inheritDescription !== false && uniqueDescriptions.length === 1 ? uniqueDescriptions[0] : null);
  const previous = (await client.query<{ name: string }>("SELECT name FROM products WHERE code = $1", [code])).rows[0];
  const product = (await client.query<{ id: string }>(`INSERT INTO products
      (code, name, description, spec, image_url, test_report_url, attrs, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)
      ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name,
        description = COALESCE(NULLIF(EXCLUDED.description, ''), products.description),
        spec = EXCLUDED.spec, image_url = EXCLUDED.image_url, test_report_url = EXCLUDED.test_report_url,
        attrs = EXCLUDED.attrs, updated_at = EXCLUDED.updated_at
      RETURNING id`, [code, name, storedDescription, input.spec ?? null, input.imageUrl ?? null, input.testReportUrl ?? null, JSON.stringify(input.attrs ?? {}), now])).rows[0]!;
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
    `SELECT ${PRODUCT_COLUMNS} FROM products WHERE code = $1`,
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

/** Fetch table-page price rules in one query instead of one query per row. */
export async function getPriceRulesForProducts(db: SqlClient, productIds: readonly number[]): Promise<Map<number, PriceRule[]>> {
  if (productIds.length === 0) return new Map();
  const rows = (await db.query<PriceRuleRow & { product_id: string }>(
    `SELECT product_id, min_qty, max_qty, unit_price_minor, currency, moq
     FROM price_rules WHERE product_id = ANY($1::bigint[]) ORDER BY product_id, min_qty`,
    [productIds],
  )).rows;
  const byProduct = new Map<number, PriceRule[]>();
  for (const row of rows) {
    const productId = Number(row.product_id);
    byProduct.set(productId, [...(byProduct.get(productId) ?? []), toPriceRule(row)]);
  }
  return byProduct;
}

export async function quoteForProduct(db: SqlClient, code: string, qty: number): Promise<ProductQuoteResult> {
  const product = await getProductByCode(db, code);
  if (!product) return { status: "product_not_found", code };
  return computeQuote(await getPriceRules(db, product.id), qty);
}

/** Retrieval is a candidate search feeding a model context — keep it bounded. */
const SEARCH_RESULT_LIMIT = 10;

/**
 * Strip the conversational wrapper off a customer sentence so a catalog name
 * can still be recognised inside it. `search_products` is called with the
 * customer's own wording (see `prompt.ts`), so "马克杯多少钱啊" and "What is the
 * price of X?" both have to reach the product they name.
 */
function productQueryFromSentence(keyword: string): string {
  return keyword
    .trim()
    .toLowerCase()
    .replace(/多少钱|价格|报价|怎么卖|售价|询价|多少|how\s+much|price|quote/gu, "")
    .replace(/\b(?:what\s+is\s+the|what's\s+the|could\s+you\s+tell\s+me\s+the|please|of)\b/giu, "")
    .replace(/\d+\s*(?:个|件|只)/gu, "")
    .replace(/\b\d+\s*(?:pcs?|units?)\b/giu, "")
    .replace(/\b(?:this|one|for|please)\b/giu, "")
    .replace(/[?？!！,，。.]+$/gu, "")
    .replace(/^(?:请问)?(?:你们家|你们|你家|店里|店内)?(?:都有哪些|有哪些|有没有什么|有没有|有什么|是否有|有)/gu, "")
    .replace(/(?:类)?(?:的)?(?:商品|产品|款式)?(?:吗|么)?$/gu, "")
    .replace(/(?:啊|呀|呢|嘛|吧)+$/gu, "")
    .replace(/杯子/gu, "杯")
    .trim();
}

function productCategoryQueryFromSentence(keyword: string): string {
  return productQueryFromSentence(keyword)
    .replace(/\b(?:what|which|do|does|you|your|have|offer|sell|carry|show|me|any|some|available|products?|items?|categories?|types?|kinds?|options?)\b/giu, " ")
    .replace(/\b(?:qué|que|cuáles?|cuales?|tienen?|ofrecen?|venden?|productos?|categor[ií]as?|tipos?|opciones?|disponibles?)\b/giu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Catalog imports are not consistent about cosmetic separators in a family
 * name (for example a space versus a hyphen). Those spellings still describe
 * one product family and its SKU/spec variants; keeping this normalization in
 * retrieval makes the whole family visible to the model instead of asking the
 * prompt to infer catalog rows it never received.
 */
export function productFamilyKey(name: string): string {
  return name.normalize("NFKC").toLocaleLowerCase().replace(/[\p{P}\p{S}\s]+/gu, "");
}

export async function searchProductsByKeyword(
  db: SqlClient,
  keyword: string,
  limit = SEARCH_RESULT_LIMIT,
  options: { categorySearch?: boolean } = {},
): Promise<Product[]> {
  const term = `%${keyword.trim()}%`;
  const directRows = (await db.query<ProductRow>(
    `SELECT ${PRODUCT_COLUMNS} FROM products
     WHERE POSITION(UPPER(code) IN UPPER($1)) > 0 OR code ILIKE $2 OR name ILIKE $2 OR description ILIKE $2 OR spec ILIKE $2
        OR (description IS NOT NULL AND POSITION(LOWER(description) IN LOWER($1)) > 0)
        OR id IN (SELECT product_id FROM product_aliases WHERE alias ILIKE $2)
     ORDER BY code LIMIT $3`,
    [keyword, term, limit],
  )).rows;

  // Also search with the conversational wrapper removed. Do this even after a
  // literal hit: a short Description such as "减肥" may be embedded verbatim in
  // the customer's sentence while longer descriptions such as "用于减肥方向"
  // still need the cleaned category term. Returning the first literal subset
  // made those other category members disappear from aggregation.
  const productQuery = options.categorySearch
    ? productCategoryQueryFromSentence(keyword)
    : productQueryFromSentence(keyword);
  if (!productQuery) return directRows.map(toProduct);
  const compactQuery = productQuery.replace(/\s+/gu, "");

  const catalog = (await db.query<ProductRow>(
    `SELECT ${PRODUCT_COLUMNS} FROM products ORDER BY code`,
  )).rows;

  const matches = catalog.filter((product) =>
    [product.code, product.name, product.spec, product.description]
      .filter((value): value is string => Boolean(value))
      .some((value) => {
        const normalized = value.toLowerCase();
        const compact = normalized.replace(/\s+/gu, "");
        return productQuery.includes(normalized)
          || normalized.includes(productQuery)
          || compactQuery.includes(compact)
          || compact.includes(compactQuery);
      }),
  );
  const exact = matches.filter((product) =>
    product.name.toLowerCase().replace(/\s+/gu, "") === compactQuery
    || product.code.toLowerCase().replace(/\s+/gu, "") === compactQuery,
  );
  if (exact.length) return exact.slice(0, limit).map(toProduct);
  const seen = new Set<string>();
  return [...directRows, ...matches]
    .filter((product) => {
      if (seen.has(product.id)) return false;
      seen.add(product.id);
      return true;
    })
    .slice(0, limit)
    .map(toProduct);
}

/**
 * Expand retrieval seeds to the other specifications of the same product
 * family. This is explicit because exact code/name searches must remain exact;
 * `search_products` enables it only for a customer request about variants or
 * available specifications, regardless of whether the seed came from keyword
 * or semantic retrieval.
 */
export async function expandProductFamilies(
  db: SqlClient,
  seeds: readonly Product[],
  limit = SEARCH_RESULT_LIMIT,
): Promise<Product[]> {
  if (seeds.length === 0 || seeds.length >= limit) return seeds.slice(0, limit);
  const familyKeys = new Set(seeds.map((product) => productFamilyKey(product.name)).filter(Boolean));
  const seen = new Set(seeds.map((product) => product.id));
  const siblings = (await listProducts(db)).filter((product) =>
    !seen.has(product.id) && familyKeys.has(productFamilyKey(product.name)),
  );
  return [...seeds, ...siblings].slice(0, limit);
}

/**
 * 把一句客户原话解析成目录里的一个 SKU —— 报价与检索共用这一个入口。
 *
 * 存在的理由:客户说的「Retatrutide 50mg」跨了两个字段(name=Retatrutide,
 * spec=50mg*10vials),而 `searchProductsByKeyword` 要求整串作为连续子串落在
 * 同一字段里,于是**客户说得越具体越查不到**:只说产品名能查到 11 个规格,
 * 补上规格反而 0 命中。这里改成先按名字圈出候选,再用查询里的剂量去筛规格。
 *
 * 规格筛选刻意用结构化比对而不是向量:剂量 50mg / 10mg / 15mg 的 embedding
 * 距离几乎不可分(实测「Retatrutide 10mg」的 top10 里没有 RT10),
 * 而报价选错 SKU 就是报错价,必须确定、可复现。
 *
 * 「规格」是哪些维度由 `attribute_defs` 配置(role 含 `spec`),不再写死成剂量单位:
 * 医药是剂量,服装是尺码与颜色,五金是螺纹规格。比对按 (维度, 记号) 成对进行,
 * 所以尺码的 "10" 不会撞上剂量的 "10"。
 */
export type ProductResolution =
  | { status: "unique"; product: Product }
  /** 名字认出来了,但规格没锁定 —— 应该让客户在这些里挑,而不是说「没有价格」 */
  | { status: "ambiguous"; candidates: Product[] }
  | { status: "none" };

const normalizeName = (value: string): string => value.replace(/\s+/gu, " ").trim().toLocaleLowerCase();

export async function resolveProduct(db: SqlClient, query: string): Promise<ProductResolution> {
  const normalizedQuery = normalizeName(query);
  if (!normalizedQuery) return { status: "none" };
  const all = await listProducts(db);

  // 货号最具体,优先于名字。模型常把货号单独当 query 传("SM10"),或原样带在
  // 句子里("TSM5 Tesamorelin");按名字走会退化成同名族歧义 —— SM10 会和 TSM10
  // 撞在一起。货号按完整 token 比对,不做子串,否则 SM10 会被 TSM10 吞掉。
  const byExactCode = all.filter((product) => normalizeName(product.code) === normalizedQuery);
  if (byExactCode.length === 1) return { status: "unique", product: byExactCode[0]! };
  const tokens = new Set(normalizedQuery.split(/[^\p{L}\p{N}\-/]+/u).filter(Boolean));
  const byCodeToken = all.filter((product) => tokens.has(normalizeName(product.code)));
  if (byCodeToken.length === 1) return { status: "unique", product: byCodeToken[0]! };

  const exact = all.filter((product) => normalizeName(product.name) === normalizedQuery);
  let byName = exact;
  if (byName.length === 0) {
    const embedded = all.filter((product) => normalizedQuery.includes(normalizeName(product.name)));
    // 最长名字优先:"PEG MGF 2mg" 同时包含 "MGF" 与 "PEG MGF",要的是后者
    const longest = Math.max(0, ...embedded.map((product) => product.name.length));
    byName = embedded.filter((product) => product.name.length === longest);
  }

  if (byName.length > 0) {
    const specDefs = await listAttributeDefs(db, "spec");
    const wanted = attributeTokens(query, specDefs);
    if (wanted.length > 0) {
      const bySpec = byName.filter((product) =>
        tokensSatisfied(wanted, productTokens(product, specDefs)),
      );
      if (bySpec.length === 1) return { status: "unique", product: bySpec[0]! };
      if (bySpec.length > 1) return { status: "ambiguous", candidates: bySpec };
    }
    return byName.length === 1
      ? { status: "unique", product: byName[0]! }
      : { status: "ambiguous", candidates: byName };
  }

  const keyword = await searchProductsByKeyword(db, query);
  if (keyword.length === 1) return { status: "unique", product: keyword[0]! };
  return keyword.length > 1 ? { status: "ambiguous", candidates: keyword } : { status: "none" };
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
  if (limit <= 0) return [];

  // Product vectors are per SKU, while discovery results are consumed per
  // product family. Asking the vector index for only `limit` rows lets ten
  // specifications of one product crowd every other relevant family out of
  // the result. Rank the indexed catalog once, then take the first `limit`
  // distinct families. The tool can expand those representatives back to all
  // catalogued specifications when the customer is browsing a category.
  const catalog = await listProducts(db);
  if (catalog.length === 0) return [];
  const hits = await index.searchProduct(queryEmbedding, catalog.length);
  if (hits.length === 0) return [];
  const ids = hits.map((hit) => hit.productId);
  const byId = new Map(catalog.map((product) => [product.id, product]));
  const seenFamilies = new Set<string>();
  const products: Product[] = [];
  for (const id of ids) {
    const product = byId.get(id);
    if (!product) continue;
    const family = productFamilyKey(product.name);
    if (seenFamilies.has(family)) continue;
    seenFamilies.add(family);
    products.push(product);
    if (products.length >= limit) break;
  }
  return products;
}

function overlapsTier(left: PriceRule, right: PriceRule): boolean {
  const leftMax = left.maxQty ?? Number.POSITIVE_INFINITY;
  const rightMax = right.maxQty ?? Number.POSITIVE_INFINITY;
  return left.minQty <= rightMax && right.minQty <= leftMax;
}

export type ProductAdminStatus = "" | "configured" | "incomplete";
export type ProductAdminSort = "code" | "name" | "updatedAt";

function productAdminStatusSql(status: ProductAdminStatus): string {
  if (status === "configured") return "AND EXISTS (SELECT 1 FROM price_rules pr WHERE pr.product_id = products.id)";
  if (status === "incomplete") return "AND NOT EXISTS (SELECT 1 FROM price_rules pr WHERE pr.product_id = products.id)";
  return "";
}

export async function countProducts(db: SqlClient, query = "", status: ProductAdminStatus = ""): Promise<number> {
  const term = `%${query.trim()}%`;
  const row = (await db.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM products
    WHERE ($1 = '' OR code ILIKE $2 OR name ILIKE $2 OR description ILIKE $2 OR spec ILIKE $2
      OR id IN (SELECT product_id FROM product_aliases WHERE alias ILIKE $2))
    ${productAdminStatusSql(status)}`,
    [query.trim(), term])).rows[0]!;
  return Number(row.count);
}

export async function listProducts(db: SqlClient, options: {
  query?: string;
  limit?: number;
  offset?: number;
  status?: ProductAdminStatus;
  sort?: ProductAdminSort;
  order?: "asc" | "desc";
} = {}): Promise<Product[]> {
  const query = options.query?.trim() ?? "";
  const term = `%${query}%`;
  const statusSql = productAdminStatusSql(options.status ?? "");
  const sortColumn = options.sort === "name" ? "LOWER(name)" : options.sort === "updatedAt" ? "updated_at" : "code";
  const order = options.order === "desc" ? "DESC" : "ASC";
  const sql = `SELECT ${PRODUCT_COLUMNS} FROM products
    WHERE ($1 = '' OR code ILIKE $2 OR name ILIKE $2 OR description ILIKE $2 OR spec ILIKE $2
      OR id IN (SELECT product_id FROM product_aliases WHERE alias ILIKE $2))
    ${statusSql} ORDER BY ${sortColumn} ${order}, id ${order}`;
  if (options.limit === undefined) {
    const rows = (await db.query<ProductRow>(sql, [query, term])).rows;
    return rows.map(toProduct);
  }
  const rows = (await db.query<ProductRow>(`${sql} LIMIT $3 OFFSET $4`, [query, term, options.limit, options.offset ?? 0])).rows;
  return rows.map(toProduct);
}

export async function syncProductDescriptionByName(db: SqlClient, name: string, description: string | null): Promise<number> {
  const normalizedName = normalizeProductName(name);
  if (!normalizedName) return 0;
  const ids = (await db.query<{ id: string; name: string }>("SELECT id, name FROM products")).rows
    .filter((row) => normalizeProductName(row.name) === normalizedName).map((row) => row.id);
  if (!ids.length) return 0;
  const result = await db.query("UPDATE products SET description = $1, updated_at = $2 WHERE id = ANY($3::bigint[])", [description, Date.now(), ids]);
  return result.rowCount ?? 0;
}

/** Fill only empty descriptions when a normalized name has one authoritative value. */
export async function inheritProductDescriptionByName(db: SqlClient, name: string): Promise<number> {
  const normalizedName = normalizeProductName(name);
  if (!normalizedName) return 0;
  const rows = (await db.query<{ id: string; name: string; description: string | null }>(
    "SELECT id, name, description FROM products",
  )).rows.filter((row) => normalizeProductName(row.name) === normalizedName);
  const descriptions = [...new Set(rows.flatMap((row) => row.description?.trim() ? [row.description.trim()] : []))];
  if (descriptions.length !== 1) return 0;
  const ids = rows.filter((row) => !row.description?.trim()).map((row) => row.id);
  if (!ids.length) return 0;
  const result = await db.query(
    "UPDATE products SET description = $1, updated_at = $2 WHERE id = ANY($3::bigint[])",
    [descriptions[0], Date.now(), ids],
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
