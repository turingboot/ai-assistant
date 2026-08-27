/**
 * Price version management — PostgreSQL edition.
 * Pure validation functions are re-exported from the shared module in
 * `src/domain/`, which stays canonical for types and DB-free logic;
 * only SQL I/O is specific to this adapter.
 */
import type { Database, SqlClient } from "../../db/postgres.js";
import { inheritProductDescriptionByName } from "./products.js";
import {
  normalizePriceVersionSku,
  formatPriceValidationIssue,
  type PriceVersionStatus,
  type PriceItemInput,
  type PublishedPriceItem,
  type PriceDiff,
  type PriceValidationIssue,
} from "../priceVersions.js";

// Re-export pure types and functions unchanged.
export {
  normalizePriceVersionSku,
  formatPriceValidationIssue,
  type PriceVersionStatus,
  type PriceItemInput,
  type PublishedPriceItem,
  type PriceDiff,
  type PriceDiffKind,
  type PriceValidationIssue,
} from "../priceVersions.js";

// ── Pure helpers ──

function validate(items: readonly PriceItemInput[]): PriceValidationIssue[] {
  const issues: PriceValidationIssue[] = [];
  const skus = new Set<string>();
  for (const [index, item] of items.entries()) {
    const sourceRowIndex = item.sourceRowIndex ?? index + 1;
    const sku = normalizePriceVersionSku(item.sku);
    const base = { sku, sourcePage: item.sourcePage, sourceRowIndex };
    if (!sku) issues.push({ ...base, field: "sku", message: "SKU 不能为空。" });
    if (skus.has(sku)) issues.push({ ...base, field: "sku", message: "SKU 重复。" });
    skus.add(sku);
    if (!item.productName.trim()) issues.push({ ...base, field: "productName", message: "产品名称不能为空。" });
    if (!item.specification.trim()) issues.push({ ...base, field: "specification", message: "规格不能为空。" });
    if (!Number.isInteger(item.priceUsdMinor) || item.priceUsdMinor <= 0) issues.push({ ...base, field: "priceUsd", message: "USD 价格必须为正数。" });
    if (item.priceTier20Minor !== null && (!Number.isInteger(item.priceTier20Minor) || item.priceTier20Minor <= 0)) issues.push({ ...base, field: "price20", message: "20+ 价格必须为正数或留空。" });
    if (item.priceTier50Minor !== null && (!Number.isInteger(item.priceTier50Minor) || item.priceTier50Minor <= 0)) issues.push({ ...base, field: "price50", message: "50+ 价格必须为正数或留空。" });
    if (!Number.isInteger(item.sourcePage) || item.sourcePage <= 0) issues.push({ ...base, field: "page", message: "来源页码无效。" });
    if (item.testReportUrl !== null && !/^https?:\/\//iu.test(item.testReportUrl)) issues.push({ ...base, field: "report", message: "报告链接必须是 HTTP(S) 地址。" });
  }
  return issues;
}

function normalizeLookup(value: unknown): string {
  return String(value ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/gu, "");
}

function lookupTerms(query: string): string[] {
  const full = normalizeLookup(query);
  const terms = new Set(full ? [full] : []);
  for (const token of String(query).toLowerCase().match(/[a-z0-9][a-z0-9()/_-]*/gu) ?? []) {
    const normalized = normalizeLookup(token);
    if (normalized.length >= 3) terms.add(normalized);
  }
  return [...terms];
}

// ── Read operations (already existed) ──

interface PublishedRow {
  sku: string;
  product_name: string;
  specification: string;
  price_usd_minor: number;
  price_tier_20_minor: number | null;
  price_tier_50_minor: number | null;
  test_report_url: string | null;
  source_page: number;
  source_row_index: number;
  source_row_bbox: string;
  parse_confidence: number;
  price_version_id: string;
}

function toPublishedPrice(row: PublishedRow): PublishedPriceItem {
  return {
    sku: row.sku, productName: row.product_name, specification: row.specification,
    priceUsdMinor: row.price_usd_minor, priceTier20Minor: row.price_tier_20_minor,
    priceTier50Minor: row.price_tier_50_minor, testReportUrl: row.test_report_url,
    sourcePage: row.source_page, sourceRowIndex: row.source_row_index,
    sourceRowBbox: JSON.parse(row.source_row_bbox) as [number, number, number, number],
    parseConfidence: row.parse_confidence, priceVersionId: Number(row.price_version_id), currency: "USD",
  };
}

export async function getPublishedPrices(db: SqlClient, query: string): Promise<PublishedPriceItem[]> {
  const terms = lookupTerms(query);
  if (!terms.length) return [];
  const rows = (await db.query<PublishedRow>(
    `SELECT i.sku, i.product_name, i.specification, i.price_usd_minor,
     i.price_tier_20_minor, i.price_tier_50_minor, i.test_report_url, i.source_page,
     i.source_row_index, i.source_row_bbox, i.parse_confidence, i.price_version_id
     FROM current_price_items c JOIN price_version_items i ON i.id = c.price_version_item_id`,
  )).rows;
  return rows
    .filter((row) => terms.some((term) => [row.sku, row.product_name, row.specification].some((v) => normalizeLookup(v).includes(term))))
    .map(toPublishedPrice);
}

export async function getPublishedPriceBySku(db: SqlClient, sku: string): Promise<PublishedPriceItem | undefined> {
  // Must use the same normalisation as the search above. `normalizePriceVersionSku`
  // only strips whitespace, so a customer's "BTL-500" survived the lookup and was
  // then discarded here for not equalling the catalog's "BTL500".
  const target = normalizeLookup(sku);
  return (await getPublishedPrices(db, sku)).find((item) => normalizeLookup(item.sku) === target);
}

// ── Write operations (ported from SQLite) ──

interface PriceVersionItemRow {
  id: number;
  sku: string;
  productName: string;
  specification: string;
  priceUsdMinor: number;
  priceTier20Minor: number | null;
  priceTier50Minor: number | null;
  testReportUrl: string | null;
}

export interface AdminPriceVersion {
  id: number;
  status: PriceVersionStatus;
  parserType: string;
  validationErrors: string;
}

export interface AdminPriceVersionItem {
  id: number;
  sku: string;
  productName: string;
  specification: string;
  priceUsdMinor: number;
  price20: number | null;
  price50: number | null;
  report: string | null;
  sourcePage: number;
  sourceRowIndex: number;
}

export async function getAdminPriceVersion(db: SqlClient, id: number): Promise<AdminPriceVersion | undefined> {
  return (await db.query<AdminPriceVersion>(`SELECT id, status, parser_type AS "parserType",
    validation_errors AS "validationErrors" FROM price_versions WHERE id = $1`, [id])).rows[0];
}

export async function getAdminPriceVersionItem(
  db: SqlClient,
  versionId: number,
  id: number,
): Promise<AdminPriceVersionItem | undefined> {
  return (await db.query<AdminPriceVersionItem>(`SELECT id, sku, product_name AS "productName", specification,
    price_usd_minor AS "priceUsdMinor", price_tier_20_minor AS price20, price_tier_50_minor AS price50,
    test_report_url AS report, source_page AS "sourcePage", source_row_index AS "sourceRowIndex"
    FROM price_version_items WHERE price_version_id = $1 AND id = $2`, [versionId, id])).rows[0];
}

export async function listAdminPriceVersionItems(db: SqlClient, versionId: number, options: {
  query?: string;
  status?: "" | "with_report" | "missing_report";
  sort?: "sku" | "productName" | "sourcePage" | "price";
  order?: "asc" | "desc";
  limit: number;
  offset: number;
}): Promise<{ rows: AdminPriceVersionItem[]; total: number }> {
  const query = options.query?.trim() ?? "";
  const statusSql = options.status === "with_report"
    ? "AND test_report_url IS NOT NULL AND btrim(test_report_url) <> ''"
    : options.status === "missing_report"
      ? "AND (test_report_url IS NULL OR btrim(test_report_url) = '')"
      : "";
  const sortColumn = options.sort === "productName" ? "LOWER(product_name)"
    : options.sort === "sourcePage" ? "source_page"
      : options.sort === "price" ? "price_usd_minor"
        : "sku";
  const order = options.order === "desc" ? "DESC" : "ASC";
  const where = `price_version_id = $1
    AND ($2 = '' OR sku ILIKE $3 OR product_name ILIKE $3 OR specification ILIKE $3)
    ${statusSql}`;
  const total = Number((await db.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM price_version_items WHERE ${where}`,
    [versionId, query, `%${query}%`],
  )).rows[0]!.count);
  const rows = (await db.query<AdminPriceVersionItem>(`SELECT id, sku, product_name AS "productName", specification,
    price_usd_minor AS "priceUsdMinor", price_tier_20_minor AS price20, price_tier_50_minor AS price50,
    test_report_url AS report, source_page AS "sourcePage", source_row_index AS "sourceRowIndex"
    FROM price_version_items WHERE ${where}
    ORDER BY ${sortColumn} ${order}, id ${order} LIMIT $4 OFFSET $5`,
  [versionId, query, `%${query}%`, options.limit, options.offset])).rows;
  return { rows, total };
}

async function saveIssues(db: SqlClient, versionId: number, issues: PriceValidationIssue[]): Promise<void> {
  await db.query("UPDATE price_versions SET status = $1, validation_errors = $2 WHERE id = $3",
    [issues.length ? "needs_review" : "draft", JSON.stringify(issues), versionId]);
}

async function validatePriceVersionRows(db: SqlClient, versionId: number): Promise<PriceValidationIssue[]> {
  const rows = (await db.query<Omit<PriceItemInput, "sourceRowBbox"> & { source_row_bbox: string }>(
    `SELECT sku, product_name AS "productName", specification, price_usd_minor AS "priceUsdMinor",
     price_tier_20_minor AS "priceTier20Minor", price_tier_50_minor AS "priceTier50Minor",
     test_report_url AS "testReportUrl", source_page AS "sourcePage",
     source_row_index AS "sourceRowIndex", source_row_bbox
     FROM price_version_items WHERE price_version_id = $1`, [versionId],
  )).rows;
  return validate(rows.map((row) => ({ ...row, sourceRowBbox: JSON.parse(row.source_row_bbox) as [number, number, number, number] })));
}

export function getPriceVersionValidationIssues(db: SqlClient, versionId: number): Promise<PriceValidationIssue[]> {
  return validatePriceVersionRows(db, versionId);
}

export async function refreshPriceVersionValidation(db: SqlClient, versionId: number): Promise<PriceValidationIssue[]> {
  const issues = await validatePriceVersionRows(db, versionId);
  await saveIssues(db, versionId, issues);
  return issues;
}

export async function createPriceVersion(
  db: Database,
  source: { filename: string; storagePath: string; sha256: string; fileSize: number },
  parserType: "native" | "ocr",
  items: PriceItemInput[],
  parserVersion: string,
): Promise<{ versionId: number; errors: string[] }> {
  const now = Date.now();
  const issues = validate(items);
  return db.withTransaction(async (client) => {
    const pdf = await client.query<{ id: string }>(
      "INSERT INTO price_source_pdfs (original_filename, storage_path, sha256, file_size, created_at) VALUES ($1, $2, $3, $4, $5) RETURNING id",
      [source.filename, source.storagePath, source.sha256, source.fileSize, now],
    );
    const pdfId = Number(pdf.rows[0]!.id);
    const version = await client.query<{ id: string }>(
      "INSERT INTO price_versions (source_pdf_id, status, parser_type, validation_errors, parser_version, created_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
      [pdfId, issues.length ? "needs_review" : "draft", parserType, JSON.stringify(issues), parserVersion, now],
    );
    const versionId = Number(version.rows[0]!.id);
    const insertedSkus = new Set<string>();
    for (const [index, item] of items.entries()) {
      const sku = normalizePriceVersionSku(item.sku);
      if (insertedSkus.has(sku)) continue;
      insertedSkus.add(sku);
      await client.query(
        `INSERT INTO price_version_items (price_version_id, sku, product_name, specification, price_usd_minor, price_tier_20_minor, price_tier_50_minor, test_report_url, source_pdf_id, source_page, source_row_index, source_row_bbox, parse_confidence)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [versionId, sku, item.productName.trim(), item.specification.trim(), item.priceUsdMinor, item.priceTier20Minor, item.priceTier50Minor, item.testReportUrl, pdfId, item.sourcePage, item.sourceRowIndex ?? index + 1, JSON.stringify(item.sourceRowBbox), item.parseConfidence],
      );
    }
    return { versionId, errors: issues.map(formatPriceValidationIssue) };
  });
}

export async function createPriceVersionFromExistingSource(
  db: Database,
  sourcePdfId: number,
  parserType: "native" | "ocr",
  items: PriceItemInput[],
  parserVersion: string,
): Promise<{ versionId: number; errors: string[] }> {
  const issues = validate(items);
  return db.withTransaction(async (client) => {
    const version = await client.query<{ id: string }>(
      "INSERT INTO price_versions (source_pdf_id, status, parser_type, validation_errors, parser_version, created_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
      [sourcePdfId, issues.length ? "needs_review" : "draft", parserType, JSON.stringify(issues), parserVersion, Date.now()],
    );
    const versionId = Number(version.rows[0]!.id);
    const insertedSkus = new Set<string>();
    for (const [index, item] of items.entries()) {
      const sku = normalizePriceVersionSku(item.sku);
      if (insertedSkus.has(sku)) continue;
      insertedSkus.add(sku);
      await client.query(
        `INSERT INTO price_version_items (price_version_id, sku, product_name, specification, price_usd_minor, price_tier_20_minor, price_tier_50_minor, test_report_url, source_pdf_id, source_page, source_row_index, source_row_bbox, parse_confidence)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [versionId, sku, item.productName.trim(), item.specification.trim(), item.priceUsdMinor, item.priceTier20Minor, item.priceTier50Minor, item.testReportUrl, sourcePdfId, item.sourcePage, item.sourceRowIndex ?? index + 1, JSON.stringify(item.sourceRowBbox), item.parseConfidence],
      );
    }
    return { versionId, errors: issues.map(formatPriceValidationIssue) };
  });
}

export async function publishPriceVersion(
  db: Database,
  versionId: number,
): Promise<{ ok: true } | { ok: false; errors: PriceValidationIssue[] }> {
  return db.withTransaction(async (client) => {
    const version = (await client.query<{ status: PriceVersionStatus; validation_errors: string }>(
      "SELECT status, validation_errors FROM price_versions WHERE id = $1", [versionId],
    )).rows[0];
    if (!version) return { ok: false as const, errors: [] };
    if (version.status === "published") return { ok: true as const };
    if (!["draft", "needs_review"].includes(version.status)) return { ok: false as const, errors: [] };

    const priorIssues = JSON.parse(version.validation_errors) as PriceValidationIssue[];
    const persistentSkuIssues = priorIssues.filter((issue) => issue.field === "sku" && issue.message === "SKU 重复。");
    const issues = [...persistentSkuIssues, ...(await validatePriceVersionRows(client, versionId))];
    if (issues.length) {
      await saveIssues(client, versionId, issues);
      return { ok: false as const, errors: issues };
    }

    const now = Date.now();
    const items = (await client.query<PriceVersionItemRow>(
      `SELECT id, sku, product_name AS "productName", specification, price_usd_minor AS "priceUsdMinor",
       price_tier_20_minor AS "priceTier20Minor", price_tier_50_minor AS "priceTier50Minor",
       test_report_url AS "testReportUrl"
       FROM price_version_items WHERE price_version_id = $1`, [versionId],
    )).rows;

    for (const item of items) {
      await client.query(
        `INSERT INTO current_price_items (sku, price_version_item_id, price_version_id, updated_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (sku) DO UPDATE SET price_version_item_id = EXCLUDED.price_version_item_id,
           price_version_id = EXCLUDED.price_version_id, updated_at = EXCLUDED.updated_at`,
        [item.sku, item.id, versionId, now],
      );
      await client.query(
        `INSERT INTO products (code, name, description, spec, image_url, test_report_url, created_at, updated_at)
         VALUES ($1, $2, NULL, $3, NULL, $4, $5, $5)
         ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, spec = EXCLUDED.spec,
           test_report_url = EXCLUDED.test_report_url, updated_at = EXCLUDED.updated_at`,
        [item.sku, item.productName, item.specification, item.testReportUrl, now],
      );
      await inheritProductDescriptionByName(client, item.productName);
      await client.query(
        "INSERT INTO product_aliases (product_id, alias) SELECT id, $1 FROM products WHERE code = $2 ON CONFLICT DO NOTHING",
        [item.productName, item.sku],
      );
      await client.query("DELETE FROM price_rules WHERE product_id = (SELECT id FROM products WHERE code = $1)", [item.sku]);
      await client.query(
        "INSERT INTO price_rules (product_id, min_qty, max_qty, unit_price_minor, currency, moq) SELECT id, $1, $2, $3, 'USD', $4 FROM products WHERE code = $5",
        [1, 19, item.priceUsdMinor, null, item.sku],
      );
      if (item.priceTier20Minor !== null) {
        await client.query(
          "INSERT INTO price_rules (product_id, min_qty, max_qty, unit_price_minor, currency, moq) SELECT id, $1, $2, $3, 'USD', $4 FROM products WHERE code = $5",
          [20, item.priceTier50Minor === null ? null : 49, item.priceTier20Minor, 20, item.sku],
        );
      }
      if (item.priceTier50Minor !== null) {
        await client.query(
          "INSERT INTO price_rules (product_id, min_qty, max_qty, unit_price_minor, currency, moq) SELECT id, $1, $2, $3, 'USD', $4 FROM products WHERE code = $5",
          [50, null, item.priceTier50Minor, 50, item.sku],
        );
      }
    }

    await client.query("UPDATE price_versions SET status = 'superseded' WHERE status = 'published' AND id <> $1", [versionId]);
    await client.query("UPDATE price_versions SET status = 'published', reviewed_at = $1, published_at = $1, validation_errors = '[]' WHERE id = $2", [now, versionId]);
    return { ok: true as const };
  });
}

export async function syncCurrentPricesToProducts(db: Database): Promise<number> {
  const items = (await db.query<{
    sku: string; productName: string; specification: string; testReportUrl: string | null;
    priceUsdMinor: number; priceTier20Minor: number | null; priceTier50Minor: number | null;
  }>(
    `SELECT i.sku, i.product_name AS "productName", i.specification, i.test_report_url AS "testReportUrl",
     i.price_usd_minor AS "priceUsdMinor", i.price_tier_20_minor AS "priceTier20Minor",
     i.price_tier_50_minor AS "priceTier50Minor"
     FROM current_price_items c JOIN price_version_items i ON i.id = c.price_version_item_id`,
  )).rows;
  const now = Date.now();

  return db.withTransaction(async (client) => {
    for (const item of items) {
      await client.query(
        `INSERT INTO products (code, name, description, spec, image_url, test_report_url, created_at, updated_at)
         VALUES ($1, $2, NULL, $3, NULL, $4, $5, $5)
         ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, spec = EXCLUDED.spec,
           test_report_url = EXCLUDED.test_report_url, updated_at = EXCLUDED.updated_at`,
        [item.sku, item.productName, item.specification, item.testReportUrl, now],
      );
      await inheritProductDescriptionByName(client, item.productName);
      await client.query(
        "INSERT INTO product_aliases (product_id, alias) SELECT id, $1 FROM products WHERE code = $2 ON CONFLICT DO NOTHING",
        [item.productName, item.sku],
      );
      await client.query("DELETE FROM price_rules WHERE product_id = (SELECT id FROM products WHERE code = $1)", [item.sku]);
      await client.query(
        "INSERT INTO price_rules (product_id, min_qty, max_qty, unit_price_minor, currency, moq) SELECT id, $1, $2, $3, 'USD', $4 FROM products WHERE code = $5",
        [1, 19, item.priceUsdMinor, null, item.sku],
      );
      if (item.priceTier20Minor !== null) {
        await client.query(
          "INSERT INTO price_rules (product_id, min_qty, max_qty, unit_price_minor, currency, moq) SELECT id, $1, $2, $3, 'USD', $4 FROM products WHERE code = $5",
          [20, item.priceTier50Minor === null ? null : 49, item.priceTier20Minor, 20, item.sku],
        );
      }
      if (item.priceTier50Minor !== null) {
        await client.query(
          "INSERT INTO price_rules (product_id, min_qty, max_qty, unit_price_minor, currency, moq) SELECT id, $1, $2, $3, 'USD', $4 FROM products WHERE code = $5",
          [50, null, item.priceTier50Minor, 50, item.sku],
        );
      }
    }
    return items.length;
  });
}

export async function getPriceVersionDiff(db: SqlClient, versionId: number): Promise<PriceDiff[]> {
  const incoming = (await db.query<PriceItemInput & { source_row_bbox: string }>(
    `SELECT sku, product_name AS "productName", specification,
     price_usd_minor AS "priceUsdMinor", price_tier_20_minor AS "priceTier20Minor",
     price_tier_50_minor AS "priceTier50Minor", test_report_url AS "testReportUrl",
     source_page AS "sourcePage", source_row_index AS "sourceRowIndex", source_row_bbox,
     parse_confidence AS "parseConfidence" FROM price_version_items WHERE price_version_id = $1`,
    [versionId],
  )).rows;

  const current = (await db.query<{ sku: string; productName: string; specification: string; priceUsdMinor: number; priceTier20Minor: number | null; priceTier50Minor: number | null; testReportUrl: string | null }>(
    `SELECT i.sku, i.product_name AS "productName", i.specification,
     i.price_usd_minor AS "priceUsdMinor", i.price_tier_20_minor AS "priceTier20Minor",
     i.price_tier_50_minor AS "priceTier50Minor", i.test_report_url AS "testReportUrl"
     FROM current_price_items c JOIN price_version_items i ON i.id = c.price_version_item_id`,
  )).rows;

  const byKey = new Map(current.map((item) => [`${item.sku}|${item.specification}`, item]));
  const seen = new Set<string>();
  const diffs: PriceDiff[] = incoming.map((item) => {
    const key = `${item.sku}|${item.specification}`;
    seen.add(key);
    const oldValue = byKey.get(key);
    const newValue = { ...item, sourceRowBbox: JSON.parse(item.source_row_bbox) as [number, number, number, number] };
    if (!oldValue) return { kind: "new", sku: item.sku, specification: item.specification, newValue };
    const unchanged = oldValue.productName === item.productName && oldValue.priceUsdMinor === item.priceUsdMinor && oldValue.priceTier20Minor === item.priceTier20Minor && oldValue.priceTier50Minor === item.priceTier50Minor && oldValue.testReportUrl === item.testReportUrl;
    return unchanged
      ? { kind: "unchanged", sku: item.sku, specification: item.specification, oldValue, newValue }
      : { kind: "conflict", sku: item.sku, specification: item.specification, oldValue, newValue };
  });
  for (const item of current) {
    const key = `${item.sku}|${item.specification}`;
    if (!seen.has(key)) diffs.push({ kind: "missing", sku: item.sku, specification: item.specification, oldValue: item });
  }
  return diffs;
}
