/**
 * 客服机器人的能力清单(SPEC §3.1)——这个数组即全集。
 *
 * 两条结构性防线在此落地:
 *  1. 价格只能来自 get_quote → 规则引擎。没有任何工具能让模型自行定价。
 *  2. 客户身份(wa_id)由服务端在构造工具时闭包注入,工具参数里没有身份字段。
 *     客户在对话里自称任何人都改变不了工具看到的 id。
 */
import { Type } from "typebox";
import type { Db } from "../../db/client.js";
import { formatMinor } from "../../domain/quote.js";
import {
  getPriceRules,
  getProductByCode,
  quoteForProduct,
  searchProductsByKeyword,
} from "../../domain/products.js";
import { searchFaqs } from "../../domain/faqs.js";
import { retrieveKnowledge } from "../../domain/knowledge.js";
import { createEscalation } from "../../domain/escalations.js";
import type { BrainTool } from "../agent.js";

export interface CustomerToolContext {
  db: Db;
  /** 服务端注入,模型不可见、不可改 */
  waId: string;
}

const text = (body: string) => ({
  content: [{ type: "text" as const, text: body }],
  details: {},
});

function describeTier(minQty: number, maxQty: number | null): string {
  return maxQty === null ? `${minQty} 件及以上` : `${minQty}–${maxQty} 件`;
}

export function createCustomerTools(ctx: CustomerToolContext): BrainTool[] {
  const { db, waId } = ctx;

  const searchProducts: BrainTool = {
    name: "search_products",
    label: "检索产品",
    description:
      "根据客户描述的关键词在产品库中查找产品,返回产品编码与名称。要报价或看详情时,先用本工具拿到产品编码。",
    parameters: Type.Object({
      query: Type.String({ description: "客户描述的产品关键词,如「马克杯」「保温杯」" }),
    }),
    execute: async (_id: string, params: { query: string }) => {
      const hits = searchProductsByKeyword(db, params.query);
      if (hits.length === 0) {
        return text(`没有找到与「${params.query}」匹配的产品。`);
      }
      const lines = hits.map((p) => `- ${p.code} ${p.name}${p.spec ? `(${p.spec})` : ""}`);
      return text(`找到 ${hits.length} 个产品:\n${lines.join("\n")}`);
    },
  };

  const getQuote: BrainTool = {
    name: "get_quote",
    label: "查询报价",
    description:
      "按产品编码与采购数量查询报价。这是获取价格的唯一途径——你绝不能自行计算、估算或协商价格。" +
      "本工具未返回价格时,必须如实告知客户无法报价。",
    parameters: Type.Object({
      product_code: Type.String({ description: "产品编码,来自 search_products 的结果" }),
      quantity: Type.Number({ description: "客户的采购数量" }),
    }),
    execute: async (_id: string, params: { product_code: string; quantity: number }) => {
      const result = quoteForProduct(db, params.product_code, params.quantity);
      switch (result.status) {
        case "ok": {
          const lines = [
            `产品编码:${params.product_code}`,
            `数量:${result.qty} 件(档位 ${describeTier(result.tier.minQty, result.tier.maxQty)})`,
            `单价:${formatMinor(result.unitPriceMinor)} ${result.currency}`,
            `总价:${formatMinor(result.totalMinor)} ${result.currency}`,
          ];
          if (result.moq !== null) lines.push(`起订量:${result.moq} 件`);
          return text(lines.join("\n"));
        }
        case "product_not_found":
          return text(`未找到编码为 ${result.code} 的产品,无法报价。请先用 search_products 确认产品编码。`);
        case "below_moq":
          return text(
            `该产品起订量为 ${result.moq} 件,客户要的 ${result.qty} 件低于起订量,无法按此数量报价。` +
              `请告知客户起订量,并询问是否愿意调整数量。`,
          );
        case "no_rule":
          return text(
            `价格规则未覆盖 ${result.qty} 件这一数量,无法报价。` +
              `请如实告知客户当前无法给出该数量的价格,并使用 escalate_to_human 转人工跟进。`,
          );
        case "invalid_qty":
          return text(`数量 ${result.qty} 不是有效的采购数量,无法报价。请向客户确认具体件数。`);
      }
    },
  };

  const getProductDetails: BrainTool = {
    name: "get_product_details",
    label: "产品详情",
    description: "按产品编码返回该产品的完整资料:名称、描述、规格、图片链接与全部价格档位。",
    parameters: Type.Object({
      product_code: Type.String({ description: "产品编码" }),
    }),
    execute: async (_id: string, params: { product_code: string }) => {
      const product = getProductByCode(db, params.product_code);
      if (!product) {
        return text(`未找到编码为 ${params.product_code} 的产品。`);
      }
      const rules = getPriceRules(db, product.id);
      const lines = [
        `编码:${product.code}`,
        `名称:${product.name}`,
        product.description ? `描述:${product.description}` : null,
        product.spec ? `规格:${product.spec}` : null,
        product.imageUrl ? `图片:${product.imageUrl}` : null,
      ].filter((l): l is string => l !== null);

      if (rules.length === 0) {
        lines.push("价格:暂无价格规则,无法报价。");
      } else {
        lines.push("价格档位:");
        for (const r of rules) {
          lines.push(
            `- ${describeTier(r.minQty, r.maxQty)}:${formatMinor(r.unitPriceMinor)} ${r.currency}/件`,
          );
        }
        const moq = rules.find((r) => r.moq !== null)?.moq;
        if (moq !== undefined && moq !== null) lines.push(`起订量:${moq} 件`);
      }
      return text(lines.join("\n"));
    },
  };

  const searchFaq: BrainTool = {
    name: "search_faq",
    label: "查询常见问题",
    description:
      "在常见问题库中查找标准答案。命中时必须以库内答案为准转述,不得自行编造业务事实。" +
      "常见问题库以中文维护,所以客户用外语或口语提问时,请同时给出 query_zh:" +
      "把客户问题归纳成简短的中文关键词(如「运费」「退换货」「最小起订量」),这能显著提高命中率。",
    parameters: Type.Object({
      query: Type.String({ description: "客户的原话" }),
      query_zh: Type.Optional(
        Type.String({ description: "客户问题的中文关键词归纳,如「发货时间」「定制 logo」" }),
      ),
    }),
    execute: async (_id: string, params: { query: string; query_zh?: string }) => {
      const terms = [params.query, params.query_zh].filter((t): t is string => Boolean(t));
      const hits = searchFaqs(db, ...terms);
      const documents = retrieveKnowledge(db, terms, ["faq", "product"]);
      if (hits.length > 0) {
        return text(hits.map((f) => `问:${f.question}\n答:${f.answer}`).join("\n\n"));
      }
      if (documents.status === "empty" || documents.status === "low_confidence") {
        if (documents.status === "low_confidence") {
          createEscalation(db, {
            waId,
            reason: `资料检索置信度不足: ${params.query}`,
            snapshot: JSON.stringify(documents),
          });
        }
        return text(
          "[内部检索结果：没有可核验的业务资料。不得向客户提及 FAQ、知识库、检索或命中；不要编造业务事实。若无法自然回答，使用兜底话术并考虑转人工。]",
        );
      }
      if (documents.status === "conflict") {
        createEscalation(db, {
          waId,
          reason: `资料存在待确认差异: ${params.query}`,
          snapshot: JSON.stringify(documents),
        });
        return text("[内部检索结果：资料存在待确认差异。不得选择其中任一答案；请告知客户将由同事确认，并调用 escalate_to_human。]");
      }
      // Standard FAQs outrank supporting documents. Pricing in a document is
      // reference material only: get_quote remains the sole price source.
      const blocks = [
        ...documents.hits.map((d) => `资料来源:${d.title} [文档${d.documentId}]\n${d.content}`),
      ];
      return text(blocks.join("\n\n"));
    },
  };

  const escalateToHuman: BrainTool = {
    name: "escalate_to_human",
    label: "转人工",
    description:
      "把当前会话标记为待人工跟进。适用于:规则无法覆盖的报价、客户坚持议价、FAQ 无法回答的业务问题、客户明确要求人工。",
    parameters: Type.Object({
      reason: Type.String({ description: "转人工的原因,简明描述客户诉求" }),
    }),
    // 注意:即使模型在参数里塞了 wa_id 之类的字段也会被忽略——身份只来自闭包
    execute: async (_id: string, params: { reason: string }) => {
      createEscalation(db, { waId, reason: params.reason });
      return text("已记录转人工工单,人工同事会跟进。请告知客户稍后会有同事联系,不要承诺具体时间。");
    },
  };

  return [searchProducts, getQuote, getProductDetails, searchFaq, escalateToHuman];
}
