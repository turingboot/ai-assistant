/**
 * 产品与价格规则仓储(SPEC FR5 / FR1 / FR4)。
 *
 * FR4「后台改完即时生效」在这里是结构性的:每次查询都读库,进程内不缓存
 * 产品或价格。没有缓存,就没有失效问题。
 */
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


