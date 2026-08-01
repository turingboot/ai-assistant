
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

