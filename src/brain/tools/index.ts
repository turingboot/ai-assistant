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
  listProducts,
  quoteForProduct,
  searchProductsByKeyword,
} from "../../domain/products.js";
import { searchFaqs } from "../../domain/faqs.js";
import { retrieveKnowledge } from "../../domain/knowledge.js";
import { answerableDocumentIds, getDocumentAnalysis, listDocumentFacts } from "../../domain/documentFacts.js";
import { findConfirmedDocumentLinks } from "../../domain/documentLinks.js";
import type { EmbeddingProvider } from "../../domain/embeddings.js";
import type { SemanticIndex } from "../../domain/semanticIndex.js";
import { createEscalation } from "../../domain/escalations.js";
import { getPublishedPrices } from "../../domain/priceVersions.js";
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

const NO_VERIFIED_EVIDENCE = "[NO_VERIFIED_EVIDENCE]";

function normalizedQualityField(value: string): string {
  return value.trim().toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "");
}

function productMatches(db: Db, query: string) {
  const normalize = (value: string) => value.replace(/\s+/gu, " ").trim().toLocaleLowerCase();
  const normalizedQuery = normalize(query);
  const exact = listProducts(db).filter((product) => normalize(product.name) === normalizedQuery);
  return exact.length > 0 ? exact : searchProductsByKeyword(db, query);
}

function describeTier(minQty: number, maxQty: number | null): string {
  return maxQty === null ? `${minQty} 件及以上` : `${minQty}–${maxQty} 件`;
}

/**
 * Resolve an explicit price question without relying on a model deciding to
 * call a tool. It reads the database on every call, so published catalog
 * changes are immediately visible to the debug conversation.
 */
export function resolveQuoteText(db: Db, query: string): string {
  const prices = getPublishedPrices(db, query);
  if (prices.length) {
    const lines = prices.slice(0, 8).map((price) => [
      `SKU:${price.sku}`,
      `产品:${price.productName}`,
      `规格:${price.specification}`,
      `Price/USD:$${formatMinor(price.priceUsdMinor)}`,
      `20+ Kit:${price.priceTier20Minor === null ? "-" : `$${formatMinor(price.priceTier20Minor)}`}`,
      `50+ Kit:${price.priceTier50Minor === null ? "-" : `$${formatMinor(price.priceTier50Minor)}`}`,
      `报告链接:${price.testReportUrl ?? "-"}`,
    ].join("\n"));
    return prices.length > 1 ? `找到多个可报价规格，请客户确认 SKU 或规格：\n${lines.join("\n\n")}` : lines[0]!;
  }

  const hits = productMatches(db, query);
  if (hits.length === 1) {
    const product = hits[0]!;
    const rules = getPriceRules(db, product.id);
    if (rules.length) return [
      `产品:${product.name} (${product.code})`,
      product.spec ? `规格:${product.spec}` : null,
      ...rules.map((rule) => `${describeTier(rule.minQty, rule.maxQty)}:${formatMinor(rule.unitPriceMinor)} ${rule.currency}${rule.moq !== null && rule.moq > rule.minQty ? `，起订量:${rule.moq}` : ""}`),
    ].filter((line): line is string => line !== null).join("\n");
  }
  if (hits.length > 1) return `找到多个产品，请客户确认 SKU 或规格：\n${hits.slice(0, 8).map((p) => `- ${p.code} ${p.name}${p.spec ? ` (${p.spec})` : ""}`).join("\n")}`;
  return "未找到已发布价格，无法报价；请核对产品、规格或转人工。";
}

export function isPriceQuestion(text: string): boolean {
  return /(多少钱|价格|报价|price|how\s+much|quote)/iu.test(text);
}

const QUALITY_QUERY_FIELDS: ReadonlyArray<{ field: string; pattern: RegExp }> = [
  { field: "amino_acid_content", pattern: /amino\s*acid|氨基酸/iu },
  { field: "purity_hplc", pattern: /purity|纯度/iu },
  { field: "related_substances_hplc", pattern: /related\s*substances|杂质/iu },
  { field: "water_content_kf", pattern: /water\s*content|moisture|水分/iu },
  { field: "peptide_content", pattern: /peptide\s*content|肽含量/iu },
  { field: "residual_solvent", pattern: /residual\s*solvent|残留溶剂/iu },
  { field: "bacterial_endotoxins", pattern: /endotoxin|内毒素/iu },
  { field: "ph", pattern: /\bph\b/iu },
  { field: "sodium_ion", pattern: /sodium\s*ion|钠离子/iu },
  { field: "acetate_ion", pattern: /acetate\s*ion|醋酸根/iu },
  { field: "mass_spectrum", pattern: /mass\s*spectrum|质谱/iu },
  { field: "assay", pattern: /\bassay\b|含量测定/iu },
  { field: "processing_method", pattern: /processing\s*method|处理方法/iu },
  { field: "acquisition_method", pattern: /acq(?:uisition)?\.?\s*method|采集方法/iu },
  { field: "injection_volume", pattern: /inj(?:ection)?\.?\s*volume|进样量/iu },
  { field: "instrument", pattern: /\binstrument\b|仪器/iu },
  { field: "injection_date", pattern: /injection\s*date|进样时间|进样日期/iu },
];

function normalizedQuery(value: string): string {
  return value.toLocaleLowerCase().replace(/\s+/gu, " ").trim();
}

function aminoAcidResultText(value: string): string {
  const lines = value.split("\n").map((line) => line.trim()).filter(Boolean);
  const specificationLines = lines.slice(1).filter((line) => line.includes(":"));
  const observed = lines.slice(1).filter((line) => !line.includes(":"));
  const numbers = observed.filter((line) => /^\d+(?:\.\d+)?$/u.test(line));
  const conclusion = observed.find((line) => /conforms|pass/iu.test(line));
  const hasConformanceOnlyRow = /should\s+be\s+detected/iu.test(specificationLines.at(-1) ?? "");
  const expectedNumbers = specificationLines.length - (hasConformanceOnlyRow ? 1 : 0);
  if (specificationLines.length === 0 || numbers.length !== expectedNumbers) return value;
  const rows = specificationLines.map((line, index) => {
    const [name, specification = ""] = line.split(/:\s*/u, 2);
    if (hasConformanceOnlyRow && index === specificationLines.length - 1) {
      return `- ${name}: 标准 ${specification}; 结果 ${conclusion ?? "未单独记录"}`;
    }
    return `- ${name}: 标准 ${specification}; 实测 ${numbers[index] ?? "未记录"}`;
  });
  return [...rows, ...(conclusion ? [`- 总体结论: ${conclusion}`] : [])].join("\n");
}

function qualityResultText(value: string, language: "zh" | "en"): string {
  if (/^Amino acid content(?:\n|$)/iu.test(value)) return aminoAcidResultText(value);
  const fields = new Map(value.split("\n").map((line) => {
    const [label, ...rest] = line.split(/:\s*/u);
    return [label?.trim(), rest.join(":").trim()] as const;
  }).filter(([label, fieldValue]) => Boolean(label && fieldValue)));
  if (!fields.has("Specification") && !fields.has("Result") && !fields.has("Conclusion")) return value;
  const lines = [
    fields.get("Specification") ? `${language === "en" ? "Specification" : "标准"}：${fields.get("Specification")}` : undefined,
    fields.get("Result") ? `${language === "en" ? "Observed result" : "实测结果"}：${fields.get("Result")}` : undefined,
    fields.get("Conclusion") ? `${language === "en" ? "Conclusion" : "判定"}：${fields.get("Conclusion")}` : undefined,
  ].filter((line): line is string => Boolean(line));
  return lines.join("\n");
}

/**
 * Exact COA data is emitted from the verified fact store rather than being
 * paraphrased by the model, so ranges and observed values cannot be mixed.
 */
export function resolveQualityReportText(db: Db, query: string, language: "zh" | "en" = "zh"): string | undefined {
  const queryField = QUALITY_QUERY_FIELDS.find(({ pattern }) => pattern.test(query))?.field;
  if (!queryField) return undefined;
  const all = listDocumentFacts(db, { factType: "quality_result" });
  const normalized = normalizedQuery(query);
  const matchingProducts = all.filter((fact) => {
    const product = fact.productName ? normalizedQuery(fact.productName) : "";
    const code = fact.productCode ? normalizedQuery(fact.productCode) : "";
    return (product.length >= 3 && normalized.includes(product)) || (code.length >= 3 && normalized.includes(code));
  });
  if (!matchingProducts.length) return undefined;
  const products = [...new Set(matchingProducts.map((fact) => fact.productName ?? fact.productCode).filter(Boolean))];
  if (products.length !== 1) return undefined;
  const productFacts = matchingProducts.filter((fact) => (fact.productName ?? fact.productCode) === products[0]);
  const queryBatch = [...new Set(productFacts.map((fact) => fact.batchNo).filter((batch): batch is string => Boolean(batch)))]
    .find((batch) => normalized.includes(normalizedQuery(batch)));
  const candidates = productFacts.filter((fact) => fact.field === queryField && (!queryBatch || fact.batchNo === queryBatch));
  if (!candidates.length) return undefined;
  const batches = [...new Set(candidates.map((fact) => fact.batchNo).filter((batch): batch is string => Boolean(batch)))];
  if (!queryBatch && batches.length > 1) {
    return `该产品有多个批次的检测报告。请提供批号后，我才能确认 ${queryField} 的对应检测结果。`;
  }
  const fact = candidates[0]!;
  const product = fact.productName ?? fact.productCode ?? "该产品";
  const labels: Record<string, string> = {
    amino_acid_content: "氨基酸含量",
    sodium_ion: language === "en" ? "Sodium ion" : "钠离子",
    acetate_ion: language === "en" ? "Acetate ion" : "醋酸根",
    mass_spectrum: language === "en" ? "Mass spectrum" : "质谱",
    processing_method: "Processing method",
    acquisition_method: "Acq. method",
    injection_volume: "Inj. volume",
    injection_date: "Injection date",
    instrument: "Instrument",
  };
  const label = labels[queryField] ?? queryField;
  const result = qualityResultText(fact.value, language);
  const hplcField = ["processing_method", "acquisition_method", "injection_volume", "injection_date", "instrument"].includes(queryField);
  if (language === "en") return `${product}${fact.batchNo ? ` (batch: ${fact.batchNo})` : ""} ${label} ${hplcField ? "record" : "test result"}:\n${result}`;
  return `${product}${fact.batchNo ? `（批号：${fact.batchNo}）` : ""}的${label}${hplcField ? "记录值" : "检测结果"}：\n${result}`;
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
      const hits = productMatches(db, params.query);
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
            if (result.moq !== null && result.moq > result.tier.minQty) lines.push(`起订量:${result.moq} 件`);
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

  const searchProducts: BrainTool = {
    name: "search_products",
    label: "搜索产品",
    description: "按关键词搜索产品编码、名称和规格；只用于识别产品，不返回价格。客户问价格时必须继续调用 get_quote。",
    parameters: Type.Object({
      query: Type.String({ description: "产品关键词、名称、规格或编码" }),
    }),
    execute: async (_id: string, params: { query: string }) => {
      const hits = searchProductsByKeyword(db, params.query);
      if (hits.length > 0) return text(hits.map((p) => `- ${p.code} ${p.name}${p.spec ? ` (${p.spec})` : ""}`).join("\n"));

      const publishedPrices = getPublishedPrices(db, params.query);
      if (publishedPrices.length > 0) {
        return text(publishedPrices.slice(0, 10)
          .map((price) => `- ${price.sku} ${price.productName}${price.specification ? ` (${price.specification})` : ""}`)
          .join("\n"));
      }
      return text(`没有找到与「${params.query}」匹配的产品。`);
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
      const reportFacts = listDocumentFacts(db, {
        product: params.product,
        ...(params.batch_no ? { batchNo: params.batch_no } : {}),
        factType: "quality_report",
      });
      const batches = [...new Set(reportFacts.map((fact) => fact.batchNo).filter((batch): batch is string => Boolean(batch)))];
      if (!params.batch_no && batches.length > 1) {
        return text(`${NO_VERIFIED_EVIDENCE}\n[内部精确检测结果：该产品存在多个批次报告。必须请客户提供批号，不得混用不同批次的检测数据。]`);
      }
      const requestedField = params.field ? normalizedQualityField(params.field) : undefined;
      const resultFacts = requestedField
        ? listDocumentFacts(db, { product: params.product, ...(params.batch_no ? { batchNo: params.batch_no } : {}), factType: "quality_result" })
          .filter((fact) => fact.field === requestedField)
        : [];
      const facts = resultFacts.length > 0
        ? resultFacts
        : reportFacts.filter((fact) => !requestedField || fact.field === requestedField);
      if (!facts.length) return text(`${NO_VERIFIED_EVIDENCE}\n[内部精确检测结果：未找到已确认的对应产品/批次报告字段。不得用相近产品资料代替；请向客户确认产品或批号，必要时转人工。]`);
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
      const products = searchProductsByKeyword(db, params.product);
      const queries = [...new Set([params.product, ...products.flatMap((product) => [product.code, product.name])])];
      const links = [...new Map(queries.flatMap((query) => findConfirmedDocumentLinks(db, query)).map((link) => [link.id, link])).values()];
      const catalogReports = products.filter((product) => product.testReportUrl).map((product) => ({
        code: product.code,
        name: product.name,
        specification: product.spec,
        url: product.testReportUrl!,
      }));
      if (!links.length && !catalogReports.length) {
        const variants = products.length > 0
          ? products.map((product) => `${product.code}${product.spec ? ` (${product.spec})` : ""}: no confirmed report link`).join("\n")
          : "No matching product code was identified.";
        return text(`[INTERNAL report coverage: no confirmed report link is associated with the requested product.\n${variants}\nTell the customer which codes were checked. Do not automatically escalate solely because no link is currently associated; only escalate if the customer asks for manual follow-up.]`);
      }
      if (catalogReports.length) return text(catalogReports.map((report) => `Product code:${report.code}\nProduct:${report.name}\nSpecification:${report.specification ?? "not recorded"}\nReport link:${report.url}\nNote: This is the published report link for this exact product code. Do not use it as evidence for another code.`).join("\n\n"));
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
          documents = retrieveKnowledge(db, terms, ["faq", "product", "general"], semanticSearch.index, queryEmbeddings);
        } catch {
          documents = retrieveKnowledge(db, terms, ["faq", "product", "general"]);
        }
      } else {
        documents = retrieveKnowledge(db, terms, ["faq", "product", "general"]);
      }
      const matchedDocuments = documents.hits;
      const answerable = answerableDocumentIds(db, matchedDocuments.map((document) => document.documentId));
      documents = { ...documents, hits: matchedDocuments.filter((document) => answerable.has(document.documentId)) };
      if (documents.hits.length === 0) {
        const unreadableHplc = matchedDocuments.find((document) => {
          const analysis = getDocumentAnalysis(db, document.documentId);
          return analysis?.documentType === "hplc" && analysis.extractionStatus === "needs_review";
        });
        if (unreadableHplc) {
          createEscalation(db, {
            waId,
            reason: `扫描型 HPLC 报告需要 OCR 或人工核对: ${unreadableHplc.title}`,
          });
          return text(`[内部提示：已找到《${unreadableHplc.title}》，但它是扫描型 HPLC 报告，当前没有提取到可读的检测文本。不要编造检测项目、数值或质量结论；请自然说明这份报告暂时无法读取检测项目，已转人工核对原件。]`);
        }
        if (documents.status === "ok") documents = { status: "empty", hits: [] };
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

  const getQuote: BrainTool = {
    name: "get_quote",
    label: "查询已发布价格",
    description: "客户问价格、报价或批量价时必须调用。可按 SKU、产品名称或规格查询已发布 PDF 价格；若没有 PDF 发布价，可回退到后台产品表中已配置的正式价格规则。不要改用产品资料工具，也不得猜测价格。",
    parameters: Type.Object({
      query: Type.Optional(Type.String({ description: "客户提供的 SKU、产品名称或规格" })),
      product_code: Type.Optional(Type.String({ description: "兼容旧链路的产品编码；新调用优先使用 query" })),
      quantity: Type.Optional(Type.Number({ description: "兼容旧链路的询价数量" })),
    }),
    execute: async (_id: string, params: { query?: string; product_code?: string; quantity?: number }) => {
      const query = params.query ?? params.product_code ?? "";
      // The current product catalog and its active rules are the only quote source.
      // Historical PDF snapshots remain available to the admin review workflow only.
      const prices: ReturnType<typeof getPublishedPrices> = [];
      if (!params.product_code && params.quantity !== undefined) {
        const matches = productMatches(db, query);
        if (matches.length === 1) params = { ...params, product_code: matches[0]!.code };
      }
      if (!prices.length && params.product_code && params.quantity !== undefined) {
        const exactProduct = getProductByCode(db, params.product_code);
        const embeddedProducts = exactProduct ? [exactProduct] : searchProductsByKeyword(db, params.product_code);
        const productCode = embeddedProducts.length === 1 ? embeddedProducts[0]!.code : params.product_code;
        const result = quoteForProduct(db, productCode, params.quantity);
        switch (result.status) {
          case "ok":
            return text([
              `产品编码:${productCode}`,
              `数量:${result.qty}`,
              `单价:${formatMinor(result.unitPriceMinor)} ${result.currency}`,
              `总价:${formatMinor(result.totalMinor)} ${result.currency}`,
              result.moq !== null && result.moq > result.tier.minQty ? `起订量:${result.moq}` : null,
            ].filter((line): line is string => line !== null).join("\n"));
          case "product_not_found":
            return text(`未找到编码为 ${result.code} 的产品，无法报价。`);
          case "below_moq":
            return text(`该产品起订量为 ${result.moq}，当前数量低于起订量，无法报价。`);
          case "no_rule":
            return text(`价格规则未覆盖 ${result.qty} 这个数量，无法报价。`);
          case "invalid_qty":
            return text("数量不合法，无法报价；请向客户确认具体件数。");
        }
      }
      if (!prices.length) {
        const hits = productMatches(db, query);
        if (hits.length === 1) {
          const product = hits[0]!;
          const rules = getPriceRules(db, product.id);
          if (rules.length > 0) {
            return text([
              `产品:${product.name} (${product.code})`,
              product.spec ? `规格:${product.spec}` : null,
              ...rules.map((rule) => `${describeTier(rule.minQty, rule.maxQty)}:${formatMinor(rule.unitPriceMinor)} ${rule.currency}${rule.moq !== null && rule.moq > rule.minQty ? `，起订量:${rule.moq}` : ""}`),
            ].filter((line): line is string => line !== null).join("\n"));
          }
        }
        if (hits.length > 1) return text(`找到多个产品，请客户确认 SKU 或规格：\n${hits.slice(0, 8).map((p) => `- ${p.code} ${p.name}${p.spec ? ` (${p.spec})` : ""}`).join("\n")}`);
        return text("未找到已发布价格，无法报价；请核对产品、规格或转人工。");
      }
      const lines = prices.slice(0, 8).map((price) => [
        `SKU:${price.sku}`,
        `产品:${price.productName}`,
        `规格:${price.specification}`,
        `Price/USD:$${formatMinor(price.priceUsdMinor)}`,
        `20+ Kit:${price.priceTier20Minor === null ? "-" : `$${formatMinor(price.priceTier20Minor)}`}`,
        `50+ Kit:${price.priceTier50Minor === null ? "-" : `$${formatMinor(price.priceTier50Minor)}`}`,
        `报告链接:${price.testReportUrl ?? "-"}`,
      ].join("\n"));
      return text(prices.length > 1 ? `找到多个可报价规格，请客户确认 SKU 或规格：\n${lines.join("\n\n")}` : lines[0]!);
    },
  };

  return [getQuote, searchProducts, getProductDetails, lookupProductFacts, lookupQualityReport, lookupQualityReportLink, searchFaq, escalateToHuman];
}
