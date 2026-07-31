import type { LegacySynchronousDatabase as Db } from "../db/database.js";

export type PriceVersionStatus = "draft" | "needs_review" | "published" | "superseded" | "rejected";

export interface PriceItemInput {
  sku: string;
  productName: string;
  specification: string;
  priceUsdMinor: number;
  priceTier20Minor: number | null;
  priceTier50Minor: number | null;
  testReportUrl: string | null;
  sourcePage: number;
  sourceRowIndex?: number;
  sourceRowBbox: [number, number, number, number];
  parseConfidence: number;
}

export interface PublishedPriceItem extends PriceItemInput {
  priceVersionId: number;
  currency: "USD";
}

export type PriceDiffKind = "new" | "unchanged" | "conflict" | "missing";
export interface PriceDiff {
  kind: PriceDiffKind;
  sku: string;
  specification: string;
  oldValue?: { productName: string; specification: string; priceUsdMinor: number; priceTier20Minor: number | null; priceTier50Minor: number | null; testReportUrl: string | null };
  newValue?: PriceItemInput;
}

export interface PriceValidationIssue {
  sku: string;
  sourcePage: number;
  sourceRowIndex: number;
  field: "sku" | "productName" | "specification" | "priceUsd" | "price20" | "price50" | "report" | "page";
  message: string;
}

/** PDF table extraction may split a SKU across lines; supplier punctuation remains intact. */
export function normalizePriceVersionSku(sku: string): string {
  return String(sku).replace(/\s+/gu, "");
}

export function formatPriceValidationIssue(issue: PriceValidationIssue): string {
  return `第 ${issue.sourcePage} 页，SKU ${issue.sku || "-"}：${issue.message}`;
}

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

function saveIssues(db: Db, versionId: number, issues: PriceValidationIssue[]): void {
  db.prepare("UPDATE price_versions SET status = ?, validation_errors = ? WHERE id = ?")
    .run(issues.length ? "needs_review" : "draft", JSON.stringify(issues), versionId);
}

export function getPriceVersionValidationIssues(db: Db, versionId: number): PriceValidationIssue[] {
  return validatePriceVersionRows(db, versionId);
}

export function refreshPriceVersionValidation(db: Db, versionId: number): PriceValidationIssue[] {
  const issues = validatePriceVersionRows(db, versionId);
  saveIssues(db, versionId, issues);
  return issues;
}

export function createPriceVersion(db: Db, source: { filename: string; storagePath: string; sha256: string; fileSize: number }, parserType: "native" | "ocr", items: PriceItemInput[], parserVersion: string): { versionId: number; errors: string[] } {
  const now = Date.now();
  const issues = validate(items);
  return db.transaction(() => {
    const pdfId = Number(db.prepare("INSERT INTO price_source_pdfs (original_filename, storage_path, sha256, file_size, created_at) VALUES (?, ?, ?, ?, ?)").run(source.filename, source.storagePath, source.sha256, source.fileSize, now).lastInsertRowid);
    const versionId = Number(db.prepare("INSERT INTO price_versions (source_pdf_id, status, parser_type, validation_errors, parser_version, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(pdfId, issues.length ? "needs_review" : "draft", parserType, JSON.stringify(issues), parserVersion, now).lastInsertRowid);
    const insert = db.prepare("INSERT INTO price_version_items (price_version_id, sku, product_name, specification, price_usd_minor, price_tier_20_minor, price_tier_50_minor, test_report_url, source_pdf_id, source_page, source_row_index, source_row_bbox, parse_confidence) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    const insertedSkus = new Set<string>();
    for (const [index, item] of items.entries()) {
      const sku = normalizePriceVersionSku(item.sku);
      if (insertedSkus.has(sku)) continue;
      insertedSkus.add(sku);
      insert.run(versionId, sku, item.productName.trim(), item.specification.trim(), item.priceUsdMinor, item.priceTier20Minor, item.priceTier50Minor, item.testReportUrl, pdfId, item.sourcePage, item.sourceRowIndex ?? index + 1, JSON.stringify(item.sourceRowBbox), item.parseConfidence);
    }
    return { versionId, errors: issues.map(formatPriceValidationIssue) };
  })();
}

export function createPriceVersionFromExistingSource(db: Db, sourcePdfId: number, parserType: "native" | "ocr", items: PriceItemInput[], parserVersion: string): { versionId: number; errors: string[] } {
  const issues = validate(items);
  return db.transaction(() => {
    const versionId = Number(db.prepare("INSERT INTO price_versions (source_pdf_id, status, parser_type, validation_errors, parser_version, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(sourcePdfId, issues.length ? "needs_review" : "draft", parserType, JSON.stringify(issues), parserVersion, Date.now()).lastInsertRowid);
    const insert = db.prepare("INSERT INTO price_version_items (price_version_id, sku, product_name, specification, price_usd_minor, price_tier_20_minor, price_tier_50_minor, test_report_url, source_pdf_id, source_page, source_row_index, source_row_bbox, parse_confidence) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    const insertedSkus = new Set<string>();
    for (const [index, item] of items.entries()) {
      const sku = normalizePriceVersionSku(item.sku);
      if (insertedSkus.has(sku)) continue;
      insertedSkus.add(sku);
      insert.run(versionId, sku, item.productName.trim(), item.specification.trim(), item.priceUsdMinor, item.priceTier20Minor, item.priceTier50Minor, item.testReportUrl, sourcePdfId, item.sourcePage, item.sourceRowIndex ?? index + 1, JSON.stringify(item.sourceRowBbox), item.parseConfidence);
    }
    return { versionId, errors: issues.map(formatPriceValidationIssue) };
  })();
}

export function publishPriceVersion(db: Db, versionId: number): { ok: true } | { ok: false; errors: PriceValidationIssue[] } {
  return db.transaction(() => {
    const version = db.prepare("SELECT status, validation_errors AS validationErrors FROM price_versions WHERE id = ?").get(versionId) as { status: PriceVersionStatus; validationErrors: string } | undefined;
    if (!version) return { ok: false as const, errors: [] };
    if (version.status === "published") return { ok: true as const };
    if (!["draft", "needs_review"].includes(version.status)) return { ok: false as const, errors: [] };
    const priorIssues = JSON.parse(version.validationErrors) as PriceValidationIssue[];
    const persistentSkuIssues = priorIssues.filter((issue) => issue.field === "sku" && issue.message === "SKU 重复。");
    const issues = [...persistentSkuIssues, ...validatePriceVersionRows(db, versionId)];
    if (issues.length) {
      saveIssues(db, versionId, issues);
      return { ok: false as const, errors: issues };
    }
    const now = Date.now();
    const items = db.prepare("SELECT id, sku, product_name AS productName, specification, price_usd_minor AS priceUsdMinor, price_tier_20_minor AS priceTier20Minor, price_tier_50_minor AS priceTier50Minor, test_report_url AS testReportUrl FROM price_version_items WHERE price_version_id = ?").all(versionId) as Array<{ id: number; sku: string; productName: string; specification: string; priceUsdMinor: number; priceTier20Minor: number | null; priceTier50Minor: number | null; testReportUrl: string | null }>;
    const upsert = db.prepare("INSERT INTO current_price_items (sku, price_version_item_id, price_version_id, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(sku) DO UPDATE SET price_version_item_id = excluded.price_version_item_id, price_version_id = excluded.price_version_id, updated_at = excluded.updated_at");
    const upsertProduct = db.prepare(`INSERT INTO products (code, name, description, spec, image_url, test_report_url, created_at, updated_at)
      VALUES (?, ?, NULL, ?, NULL, ?, ?, ?)
      ON CONFLICT(code) DO UPDATE SET name = excluded.name, spec = excluded.spec, test_report_url = excluded.test_report_url, updated_at = excluded.updated_at`);
    const insertAlias = db.prepare("INSERT OR IGNORE INTO product_aliases (product_id, alias) SELECT id, ? FROM products WHERE code = ?");
    const clearRules = db.prepare("DELETE FROM price_rules WHERE product_id = (SELECT id FROM products WHERE code = ?)");
    const insertRule = db.prepare(`INSERT INTO price_rules (product_id, min_qty, max_qty, unit_price_minor, currency, moq)
      SELECT id, ?, ?, ?, 'USD', ? FROM products WHERE code = ?`);
    for (const item of items) {
      upsert.run(item.sku, item.id, versionId, now);
      upsertProduct.run(item.sku, item.productName, item.specification, item.testReportUrl, now, now);
      insertAlias.run(item.productName, item.sku);
      clearRules.run(item.sku);
      insertRule.run(1, 19, item.priceUsdMinor, null, item.sku);
      if (item.priceTier20Minor !== null) insertRule.run(20, item.priceTier50Minor === null ? null : 49, item.priceTier20Minor, 20, item.sku);
      if (item.priceTier50Minor !== null) insertRule.run(50, null, item.priceTier50Minor, 50, item.sku);
    }
    db.prepare("UPDATE price_versions SET status = 'superseded' WHERE status = 'published' AND id <> ?").run(versionId);
    db.prepare("UPDATE price_versions SET status = 'published', reviewed_at = ?, published_at = ?, validation_errors = '[]' WHERE id = ?").run(now, now, versionId);
    return { ok: true as const };
  })();
}

/** Backfill products for price versions published before the product projection existed. */
export function syncCurrentPricesToProducts(db: Db): number {
  const items = db.prepare(`SELECT i.sku, i.product_name AS productName, i.specification, i.test_report_url AS testReportUrl,
    i.price_usd_minor AS priceUsdMinor, i.price_tier_20_minor AS priceTier20Minor,
    i.price_tier_50_minor AS priceTier50Minor
    FROM current_price_items c JOIN price_version_items i ON i.id = c.price_version_item_id`).all() as Array<{
      sku: string; productName: string; specification: string; testReportUrl: string | null; priceUsdMinor: number;
      priceTier20Minor: number | null; priceTier50Minor: number | null;
    }>;
  const now = Date.now();
  const run = db.transaction(() => {
    const upsertProduct = db.prepare(`INSERT INTO products (code, name, description, spec, image_url, test_report_url, created_at, updated_at)
      VALUES (?, ?, NULL, ?, NULL, ?, ?, ?)
      ON CONFLICT(code) DO UPDATE SET name = excluded.name, spec = excluded.spec, test_report_url = excluded.test_report_url, updated_at = excluded.updated_at`);
    const alias = db.prepare("INSERT OR IGNORE INTO product_aliases (product_id, alias) SELECT id, ? FROM products WHERE code = ?");
    const clearRules = db.prepare("DELETE FROM price_rules WHERE product_id = (SELECT id FROM products WHERE code = ?)");
    const insertRule = db.prepare(`INSERT INTO price_rules (product_id, min_qty, max_qty, unit_price_minor, currency, moq)
      SELECT id, ?, ?, ?, 'USD', ? FROM products WHERE code = ?`);
    for (const item of items) {
      upsertProduct.run(item.sku, item.productName, item.specification, item.testReportUrl, now, now);
      alias.run(item.productName, item.sku);
      clearRules.run(item.sku);
      insertRule.run(1, 19, item.priceUsdMinor, null, item.sku);
      if (item.priceTier20Minor !== null) insertRule.run(20, item.priceTier50Minor === null ? null : 49, item.priceTier20Minor, 20, item.sku);
      if (item.priceTier50Minor !== null) insertRule.run(50, null, item.priceTier50Minor, 50, item.sku);
    }
    return items.length;
  });
  return run();
}

export function getPriceVersionDiff(db: Db, versionId: number): PriceDiff[] {
  const incoming = db.prepare(`SELECT sku, product_name AS productName, specification,
    price_usd_minor AS priceUsdMinor, price_tier_20_minor AS priceTier20Minor,
    price_tier_50_minor AS priceTier50Minor, test_report_url AS testReportUrl,
    source_page AS sourcePage, source_row_index AS sourceRowIndex, source_row_bbox AS sourceRowBbox,
    parse_confidence AS parseConfidence FROM price_version_items WHERE price_version_id = ?`).all(versionId) as PriceItemInput[];
  const current = db.prepare(`SELECT i.sku, i.product_name AS productName, i.specification,
    i.price_usd_minor AS priceUsdMinor, i.price_tier_20_minor AS priceTier20Minor,
    i.price_tier_50_minor AS priceTier50Minor, i.test_report_url AS testReportUrl
    FROM current_price_items c JOIN price_version_items i ON i.id = c.price_version_item_id`).all() as Array<PriceDiff["oldValue"] & { sku: string }>;
  const byKey = new Map(current.map((item) => [`${item.sku}|${item.specification}`, item]));
  const seen = new Set<string>();
  const diffs: PriceDiff[] = incoming.map((item) => {
    const key = `${item.sku}|${item.specification}`;
    seen.add(key);
    const oldValue = byKey.get(key);
    if (!oldValue) return { kind: "new", sku: item.sku, specification: item.specification, newValue: item };
    const unchanged = oldValue.productName === item.productName && oldValue.priceUsdMinor === item.priceUsdMinor && oldValue.priceTier20Minor === item.priceTier20Minor && oldValue.priceTier50Minor === item.priceTier50Minor && oldValue.testReportUrl === item.testReportUrl;
    return unchanged
      ? { kind: "unchanged", sku: item.sku, specification: item.specification, oldValue, newValue: item }
      : { kind: "conflict", sku: item.sku, specification: item.specification, oldValue, newValue: item };
  });
  for (const item of current) {
    const key = `${item.sku}|${item.specification}`;
    if (!seen.has(key)) diffs.push({ kind: "missing", sku: item.sku, specification: item.specification, oldValue: item });
  }
  return diffs;
}

function validatePriceVersionRows(db: Db, versionId: number): PriceValidationIssue[] {
  const rows = db.prepare("SELECT sku, product_name AS productName, specification, price_usd_minor AS priceUsdMinor, price_tier_20_minor AS priceTier20Minor, price_tier_50_minor AS priceTier50Minor, test_report_url AS testReportUrl, source_page AS sourcePage, source_row_index AS sourceRowIndex, source_row_bbox AS sourceRowBbox, parse_confidence AS parseConfidence FROM price_version_items WHERE price_version_id = ?").all(versionId) as Array<Omit<PriceItemInput, "sourceRowBbox"> & { sourceRowBbox: string }>;
  return validate(rows.map((row) => ({ ...row, sourceRowBbox: JSON.parse(row.sourceRowBbox) as [number, number, number, number] })));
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

export function getPublishedPrices(db: Db, query: string): PublishedPriceItem[] {
  const terms = lookupTerms(query);
  if (!terms.length) return [];
  const rows = db.prepare("SELECT i.sku, i.product_name AS productName, i.specification, i.price_usd_minor AS priceUsdMinor, i.price_tier_20_minor AS priceTier20Minor, i.price_tier_50_minor AS priceTier50Minor, i.test_report_url AS testReportUrl, i.source_page AS sourcePage, i.source_row_index AS sourceRowIndex, i.source_row_bbox AS sourceRowBbox, i.parse_confidence AS parseConfidence, i.price_version_id AS priceVersionId FROM current_price_items c JOIN price_version_items i ON i.id = c.price_version_item_id").all() as Array<Omit<PublishedPriceItem, "sourceRowBbox" | "currency"> & { sourceRowBbox: string }>;
  return rows.filter((row) => terms.some((term) => [row.sku, row.productName, row.specification].some((value) => normalizeLookup(value).includes(term)))).map((row) => ({ ...row, currency: "USD", sourceRowBbox: JSON.parse(row.sourceRowBbox) }));
}

export function getPublishedPriceBySku(db: Db, sku: string): PublishedPriceItem | undefined {
  const normalized = normalizeLookup(sku);
  return getPublishedPrices(db, sku).find((item) => normalizeLookup(item.sku) === normalized);
}
