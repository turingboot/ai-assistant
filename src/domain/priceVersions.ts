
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


