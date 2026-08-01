/**
 * 产品与价格规则的共享类型(SPEC FR5 / FR1 / FR4)。查询都在 `postgres/products.ts`。
 *
 * FR4「后台改完即时生效」在那里是结构性的:每次查询都读库,进程内不缓存
 * 产品或价格。没有缓存,就没有失效问题。
 */
import type { PriceRule, QuoteResult } from "./quote.js";

export interface Product {
  id: number;
  code: string;
  name: string;
  description: string | null;
  /** 展示用规格串,原样返回给客户 —— 不要用它做结构化判断,那是 attrs 的活 */
  spec: string | null;
  imageUrl: string | null;
  testReportUrl: string | null;
  /** 结构化属性,键取自 attribute_defs 中 roles 含 'spec' 的维度 */
  attrs: Record<string, string>;
  updatedAt: number;
}

export interface ProductInput {
  code: string;
  name: string;
  description?: string | null;
  spec?: string | null;
  imageUrl?: string | null;
  testReportUrl?: string | null;
  attrs?: Record<string, string> | null;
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

