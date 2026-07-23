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
import { answerableDocumentIds, listDocumentFacts } from "../../domain/documentFacts.js";
import { findConfirmedDocumentLinks } from "../../domain/documentLinks.js";
import type { EmbeddingProvider } from "../../domain/embeddings.js";
import type { SemanticIndex } from "../../domain/semanticIndex.js";
import { createEscalation } from "../../domain/escalations.js";
import type { BrainTool } from "../agent.js";

export interface CustomerToolContext {
  db: Db;
  /** 服务端注入,模型不可见、不可改 */
  waId: string;
  semanticSearch?: {
    index: SemanticIndex;
    provider: EmbeddingProvider;
  };
}

const text = (body: string) => ({
  content: [{ type: "text" as const, text: body }],
  details: {},
});

function describeTier(minQty: number, maxQty: number | null): string {
  return maxQty === null ? `${minQty} 件及以上` : `${minQty}–${maxQty} 件`;
}

export function createCustomerTools(ctx: CustomerToolContext): BrainTool[] {
  const { db, waId, semanticSearch } = ctx;

  const searchAndQuote: BrainTool = {
    name: "search_and_quote",
    label: "搜索产品并报价",
    description:
      "按关键词搜索产品，如果客户给了数量就直接返回报价。一次调用完成搜产品和报价两步。" +
      "客户问价格/询价时，优先使用本工具而不是分别调用其他工具。",
    parameters: Type.Object({
      query: Type.String({ description: "产品关键词，例如产品名称、编码或型号" }),
      quantity: Type.Optional(Type.Number({ description: "客户想要的数量（可选）。如果已知数量请传入；如果客户没给数量则不传" })),
    }),
    execute: async (_id: string, params: { query: string; quantity?: number }) => {
      const hits = searchProductsByKeyword(db, params.query);
      if (hits.length === 0) {
        return text(`没有找到与「${params.query}」匹配的产品。`);
      }
      // If quantity is given, try to quote the best-matching product
      if (params.quantity && params.quantity > 0) {
        const code = hits[0]!.code;
        const result = quoteForProduct(db, code, params.quantity);
        switch (result.status) {
          case "ok": {
            const lines = [
              `产品:${hits[0]!.name} (${code})`,
              `数量:${result.qty} 件`,
              `单价:${formatMinor(result.unitPriceMinor)} ${result.currency}`,
              `总价:${formatMinor(result.totalMinor)} ${result.currency}`,
            ];
            if (result.moq !== null) lines.push(`起订量:${result.moq} 件`);
            return text(lines.join("\n"));
          }
          case "product_not_found":
            return text(`未找到编码为 ${result.code} 的产品，无法报价。`);
          case "below_moq":
            return text(`该产品起订量为 ${result.moq} 件，当前数量低于起订量，请询问客户是否愿意调整数量。`);
          case "no_rule":
            return text(`价格规则未覆盖 ${result.qty} 件这一数量，无法报价。`);
          case "invalid_qty":
            return text(`数量不合法，请向客户确认具体件数。`);
        }
      }
      // No quantity: return product list with unit prices
      const lines = hits.map((p) => {
        const rules = getPriceRules(db, p.id);
        const price = rules.length > 0 ? `$${formatMinor(rules[0]!.unitPriceMinor)}/件` : "价格未配置";
        return `- ${p.code} ${p.name}${p.spec ? ` (${p.spec})` : ""} — ${price}`;
      });
      return text(`找到 ${hits.length} 个产品，请告诉我要哪个、要多少件：\n${lines.join("\n")}`);
    },
  };

  const getProductDetails: BrainTool = {
    name: "get_product_details",
    label: "产品详情",
    description: "按产品编码返回该产品的产品资料:名称、描述、规格与图片链接。涉及价格、数量档位或总价时，必须改用 get_quote。",
    parameters: Type.Object({
      product_code: Type.String({ description: "产品编码" }),
    }),
    execute: async (_id: string, params: { product_code: string }) => {
      const product = getProductByCode(db, params.product_code);
      if (!product) {
        return text(`未找到编码为 ${params.product_code} 的产品。`);
      }
      const lines = [
        `编码:${product.code}`,
        `名称:${product.name}`,
        product.description ? `描述:${product.description}` : null,
        product.spec ? `规格:${product.spec}` : null,
        product.imageUrl ? `图片:${product.imageUrl}` : null,
      ].filter((l): l is string => l !== null);

      return text(lines.join("\n"));
    },
  };

  const lookupProductFacts: BrainTool = {
    name: "lookup_product_facts",
    label: "查询已确认产品资料",
    description: "查询已经确认的产品规格和资料字段。产品编码或名称必须明确；只返回带来源证据的已确认字段。价格必须使用 get_quote。",
    parameters: Type.Object({
      product: Type.String({ description: "产品编码或完整产品名称" }),
      field: Type.Optional(Type.String({ description: "可选字段，例如 specification、product_name" })),
    }),
    execute: async (_id: string, params: { product: string; field?: string }) => {
      const facts = listDocumentFacts(db, { product: params.product, factType: "product" })
        .filter((fact) => !params.field || fact.field === params.field);
      if (!facts.length) return text("[内部精确资料结果：未找到已确认的对应产品资料；请勿据此编造事实，应使用 search_faq 补充检索或向客户追问产品编码/规格。]");
      return text(facts.map((fact) => `产品:${fact.productName ?? fact.productCode ?? params.product}\n${fact.field}:${fact.value}\n证据:${fact.evidence}\n来源文档:${fact.documentId}`).join("\n\n"));
    },
  };

  const lookupQualityReport: BrainTool = {
    name: "lookup_quality_report",
    label: "查询已确认检测报告",
    description: "按产品和可选批号查询已确认 COA/检测报告字段，例如 CAS、批号、纯度、生产日期。没有精确结果时不得用其他产品或批次的报告代替。",
    parameters: Type.Object({
      product: Type.String({ description: "产品编码或完整产品名称" }),
      batch_no: Type.Optional(Type.String({ description: "客户提供的批号；有批号时必须传入" })),
      field: Type.Optional(Type.String({ description: "可选字段，例如 cas_number、purity" })),
    }),
    execute: async (_id: string, params: { product: string; batch_no?: string; field?: string }) => {
      const facts = listDocumentFacts(db, { product: params.product, ...(params.batch_no ? { batchNo: params.batch_no } : {}), factType: "quality_report" })
        .filter((fact) => !params.field || fact.field === params.field);
      if (!facts.length) return text("[内部精确检测结果：未找到已确认的对应产品/批次报告。不得用相近产品资料代替；请向客户确认产品或批号，必要时转人工。]");
      return text(facts.map((fact) => `产品:${fact.productName ?? fact.productCode ?? params.product}\n批号:${fact.batchNo ?? "未记录"}\n${fact.field}:${fact.value}\n证据:${fact.evidence}\n来源文档:${fact.documentId}`).join("\n\n"));
    },
  };

  const lookupQualityReportLink: BrainTool = {
    name: "lookup_quality_report_link",
    label: "查询已确认检测报告链接",
    description: "仅返回管理员确认、且明确关联到该产品的外部检测报告链接。链接本身不是纯度、合格或检测数值的证据，不能据此作出质量结论。",
    parameters: Type.Object({
      product: Type.String({ description: "明确的产品编码或完整产品名称" }),
    }),
    execute: async (_id: string, params: { product: string }) => {
      const links = findConfirmedDocumentLinks(db, params.product);
      if (!links.length) return text("[内部检测报告链接结果：未找到该产品已确认的报告链接。不得用相似产品链接替代，也不得声称产品没有问题或检测合格。]");
      return text(links.map((link) => `产品:${link.productName ?? link.productCode ?? params.product}\n规格:${link.specification ?? "未记录"}\n检测报告链接:${link.url}\n说明: 此链接仅表示已确认的外部报告入口，不包含可直接转述的检测数值。`).join("\n\n"));
    },
  };

  const searchFaq: BrainTool = {
    name: "search_faq",
    label: "查询常见问题与产品资料",
    description:
      "在知识库中查找常见问题答案、产品介绍、规格参数、质检报告等资料。**所有业务咨询的第一步都应该调用本工具**。" +
      "包括:产品有什么规格、产品介绍、使用方法、成分、质检报告、售后政策、运费、发货时间等。命中时必须以库内答案为准转述,不得自行编造。" +
      "知识库以中文维护,所以客户用外语或口语提问时,请同时给出 query_zh:" +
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
      let documents;
      if (semanticSearch) {
        try {
          const queryEmbeddings = await semanticSearch.provider.embed(terms);
          documents = retrieveKnowledge(db, terms, ["faq", "product"], semanticSearch.index, queryEmbeddings);
        } catch {
          documents = retrieveKnowledge(db, terms, ["faq", "product"]);
        }
      } else {
        documents = retrieveKnowledge(db, terms, ["faq", "product"]);
      }
      const answerable = answerableDocumentIds(db, documents.hits.map((document) => document.documentId));
      documents = { ...documents, hits: documents.hits.filter((document) => answerable.has(document.documentId)) };
      if (documents.hits.length === 0 && documents.status === "ok") {
        documents = { status: "empty", hits: [] };
      }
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
      // Warn the model that prices in documents are reference-only.
      const priceWarning = documents.hits.some((d) => /\$\s*\d+(?:\.\d+)?/u.test(d.content))
        ? "\n[注意:以上资料中的价格仅作参考，实际报价必须使用 get_quote 工具，不得直接引用文档中的价格。]"
        : "";
      const blocks = [
        ...documents.hits.map((d) => `资料来源:${d.title} [文档${d.documentId}]\n${d.content}`),
      ];
      return text(blocks.join("\n\n") + priceWarning);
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

  return [searchAndQuote, getProductDetails, lookupProductFacts, lookupQualityReport, lookupQualityReportLink, searchFaq, escalateToHuman];
}
