/**
 * 客服机器人的能力清单(SPEC §3.1)——这个数组即全集。
 *
 * 两条结构性防线在此落地:
 *  1. 价格只能来自 get_quote → 规则引擎。没有任何工具能让模型自行定价。
 *  2. 客户身份(wa_id)由服务端在构造工具时闭包注入,工具参数里没有身份字段。
 *     客户在对话里自称任何人都改变不了工具看到的 id。
 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Database, SqlClient } from "../../db/database.js";
import { extractQuotedAmounts, type AuthorizedPrice } from "../../dispatch/priceLint.js";
import { formatMinor } from "../../domain/quote.js";
import type { Product } from "../../domain/products.js";
import type {
  ConversationStateToolDetails,
  SelectedProductState,
  SelectionEvidence,
  SelectionEvidenceScope,
} from "../../domain/conversationAgentState.js";
import {
  expandProductFamilies,
  getPriceRules,
  getProductByCode,
  listProducts,
  productFamilyKey,
  quoteForProduct,
  resolveProduct,
  searchProductsBySemantic,
  searchProductsByKeyword,
  type ProductResolution,
} from "../../domain/postgres/products.js";
import { searchFaqs, searchFaqsBySemantic } from "../../domain/postgres/faqs.js";
import { retrieveKnowledge } from "../../domain/postgres/knowledge.js";
import { answerableDocumentIds, getDocumentAnalysis, listDocumentFacts } from "../../domain/postgres/documentFacts.js";
import { findConfirmedDocumentLinks } from "../../domain/postgres/documentLinks.js";
import type { EmbeddingProvider } from "../../domain/embeddings.js";
import type { AsyncSemanticIndex } from "../../domain/postgres/semanticIndex.js";
import { recordEscalation } from "../../domain/postgres/escalations.js";
import { getPublishedPrices } from "../../domain/postgres/priceVersions.js";
import {
  formatPricingVariantPolicy,
  formatVariantTierLine,
  matchPricingVariantInText,
  variantAppliesToProduct,
  type PricingVariant,
  type VariantQuantityUnit,
} from "../../domain/pricingVariants.js";
import {
  deriveProductVariantTiers,
  findPricingVariantInText,
  listPricingVariants,
  quoteForProductVariant,
  resolvePricingVariant,
} from "../../domain/postgres/pricingVariants.js";
import type { BrainTool } from "../agent.js";
import { CUSTOMER_SKILL_NAMES, formatLoadSkillResult } from "../skills/loader.js";

export interface CustomerToolContext {
  db: Database | SqlClient;
  /** 服务端注入,模型不可见、不可改 */
  waId: string;
  /**
   * `lookup_verified_fact` 的 kind 枚举,来自已配置单据模板的 fact_types。
   * 由调用方查库后传入,好让工具构造保持同步。缺省是内置三种。
   */
  factKinds?: readonly string[];
  semanticSearch?: {
    index: AsyncSemanticIndex;
    provider: EmbeddingProvider;
  };
}

export interface CustomerToolDetails extends ConversationStateToolDetails {
  /** Turn-local only. Pi keeps this metadata separate from model-visible content. */
  prices?: AuthorizedPrice[];
}

const text = (body: string, details: CustomerToolDetails = {}) => ({
  content: [{ type: "text" as const, text: body }],
  details,
});

const selectionDetails = (selectionEvidence?: SelectionEvidence): ConversationStateToolDetails =>
  selectionEvidence ? { selectionEvidence } : {};

function productSelectionEvidence(
  product: Product,
  scope: SelectionEvidenceScope,
  options: { quantity?: number; variant?: string; batchNo?: string } = {},
): SelectionEvidence {
  return {
    product: {
      code: product.code,
      name: product.name,
      ...(product.spec ? { specification: product.spec } : {}),
    },
    scope,
    ...(scope === "quote" && options.quantity !== undefined
      && Number.isFinite(options.quantity) && options.quantity > 0
      ? { quantity: options.quantity }
      : {}),
    ...(scope === "quote" && options.variant?.trim()
      ? { variant: options.variant.trim() }
      : {}),
    ...(scope === "quality" && options.batchNo?.trim()
      ? { batchNo: options.batchNo.trim() }
      : {}),
  };
}

function uniqueSelectionEvidence(
  products: ReadonlyArray<Partial<SelectedProductState>>,
  scope: SelectionEvidenceScope,
  options: { quantity?: number; batchNo?: string } = {},
): SelectionEvidence | undefined {
  const canonical = products.flatMap((product) => {
    const code = product.code?.trim();
    const name = product.name?.trim();
    const specification = product.specification?.trim();
    return code && name ? [{ code, name, ...(specification ? { specification } : {}) }] : [];
  });
  const codes = new Set(canonical.map((product) => product.code.toLocaleUpperCase()));
  if (codes.size !== 1) return undefined;
  const product = canonical.sort((left, right) => {
    const completeness = Number(Boolean(right.specification)) - Number(Boolean(left.specification));
    if (completeness !== 0) return completeness;
    return JSON.stringify(left).localeCompare(JSON.stringify(right));
  })[0]!;
  return {
    product,
    scope,
    ...(scope === "quote" && options.quantity !== undefined
      && Number.isFinite(options.quantity) && options.quantity > 0
      ? { quantity: options.quantity }
      : {}),
    ...(scope === "quality" && options.batchNo?.trim()
      ? { batchNo: options.batchNo.trim() }
      : {}),
  };
}

const NO_VERIFIED_EVIDENCE = "[NO_VERIFIED_EVIDENCE]";
const SHIPPING_POLICY_PATTERN = /shipping|ship|delivery|freight|postage|free\s+shipping|运费|包邮|发货|配送|env[ií]o|entrega/iu;
const VARIANT_POLICY_PATTERN = /特殊规格|特殊包装|卡式瓶|双腔|液体|包装|起订|起定|moq|cartridge|dual[\s-]?chamber|liquid|packaging|pack\s*size|vials?|special\s+(?:spec|pack|format|variant)|倍数|倍率/iu;
const CATEGORY_SEMANTIC_FAMILY_LIMIT = 50;
const CATALOG_OVERVIEW_FAMILY_LIMIT = 36;
const CATALOG_OVERVIEW_DESCRIPTION_LIMIT = 480;

function formatCategoryFamilies(products: readonly Product[]): string[] {
  const families = new Map<string, Product[]>();
  for (const product of products) {
    const key = productFamilyKey(product.name);
    families.set(key, [...(families.get(key) ?? []), product]);
  }
  return [...families.values()].map((family) => {
    const first = family[0]!;
    const variants = family.map((product) => `${product.code}${product.spec ? ` (${product.spec})` : ""}`);
    const descriptions = [...new Set(family.flatMap((product) => product.description?.trim() ? [product.description.trim()] : []))];
    return [
      `- Family: ${first.name}`,
      `  Catalog variants: ${variants.join("; ")}`,
      ...descriptions.map((description) => `  Description: ${description}`),
    ].join("\n");
  });
}

function compactDescription(description: string): string {
  const compact = description.replace(/\s+/gu, " ").trim();
  if (compact.length <= CATALOG_OVERVIEW_DESCRIPTION_LIMIT) return compact;
  return `${compact.slice(0, CATALOG_OVERVIEW_DESCRIPTION_LIMIT).trimEnd()}…`;
}

function formatCatalogOverview(products: readonly Product[]): string {
  const families = new Map<string, Product[]>();
  for (const product of products) {
    const key = productFamilyKey(product.name);
    families.set(key, [...(families.get(key) ?? []), product]);
  }
  const ranked = [...families.values()]
    .sort((left, right) => right.length - left.length)
    .slice(0, CATALOG_OVERVIEW_FAMILY_LIMIT);
  return [
    "[INTERNAL catalog-overview candidates. These are the catalog's broadest product families ranked by SKU/specification coverage, not by sales, popularity, stock, or medical importance. Build 4-6 description-grounded product directions and name 3-5 real families under each when evidence permits. Never call them best-sellers. Do not invent a direction that the Description excerpts do not support.]",
    ...ranked.map((family) => {
      const first = family[0]!;
      const descriptions = [...new Set(family.flatMap((product) => product.description?.trim() ? [product.description.trim()] : []))];
      const specs = [...new Set(family.flatMap((product) => product.spec ? [product.spec] : []))].slice(0, 3);
      return [
        `- Family: ${first.name}`,
        `  Catalog coverage: ${family.length} SKU${family.length === 1 ? "" : "s"}`,
        specs.length ? `  Example specifications: ${specs.join("; ")}` : null,
        ...descriptions.slice(0, 2).map((description) => `  Description excerpt: ${compactDescription(description)}`),
      ].filter((line): line is string => line !== null).join("\n");
    }),
  ].join("\n");
}

function normalizedQualityField(value: string): string {
  return value.trim().toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "");
}

const QUALITY_FIELD_ALIASES: ReadonlyArray<{ pattern: RegExp; fields: readonly string[] }> = [
  { pattern: /氨基酸|amino\s*acid/iu, fields: ["amino_acid_content"] },
  { pattern: /外观|appearance/iu, fields: ["appearance"] },
  { pattern: /溶解|solubility/iu, fields: ["solubility"] },
  { pattern: /澄清|颜色|clarity|color/iu, fields: ["solution_clarity_and_color"] },
  { pattern: /鉴别|identification/iu, fields: ["identification"] },
  { pattern: /质谱|mass\s*spectrum/iu, fields: ["mass_spectrum"] },
  { pattern: /有关物质|related\s*substances|impurit/iu, fields: ["related_substances_hplc", "related_substances_hplc_largest_peak_detected", "related_substances_hplc_total_peaks_detected", "related_substances_hplc_any_individual_impurity", "related_substances_hplc_total_impurities"] },
  { pattern: /纯度|purity/iu, fields: ["purity_hplc", "purity"] },
  { pattern: /\bpH\b|酸碱/iu, fields: ["ph"] },
  { pattern: /三氟乙酸|醋酸|乙酸|acid\s*group|trifluoroacetate|acetate/iu, fields: ["acid_group_ions"] },
  { pattern: /水分|water\s*content/iu, fields: ["water_content_kf"] },
  { pattern: /钠|sodium/iu, fields: ["sodium_ion"] },
  { pattern: /肽含量|peptide/iu, fields: ["peptide_content"] },
  { pattern: /寡聚|oligomer/iu, fields: ["oligomer"] },
  { pattern: /残留溶剂|residual\s*solvent|二氯甲烷|乙腈|甲基叔丁基醚|\bDMF\b|methylene|acetonitrile|methyl\s*tert/iu, fields: ["residual_solvent"] },
  { pattern: /内毒素|endotoxin/iu, fields: ["bacterial_endotoxins"] },
  { pattern: /微生物|microbial|细菌|霉菌|酵母|aerobic|mould|yeast|enterobacteria|pseudomonas|staphylococcus|e\.?coli|tamc|tymc/iu, fields: ["microbial_limits"] },
  { pattern: /含量测定|assay/iu, fields: ["assay"] },
  { pattern: /产品名称|产品名|product\s*name|^product$/iu, fields: ["product_name"] },
  { pattern: /CAS/iu, fields: ["cas_number"] },
  { pattern: /分子式|molecular\s*formula/iu, fields: ["molecular_formula"] },
  { pattern: /序列|sequence/iu, fields: ["sequence", "sequence_name"] },
  { pattern: /产品编号|product\s*no|product\s*code/iu, fields: ["product_code"] },
  { pattern: /储存|贮存|保存|storage/iu, fields: ["storage"] },
  { pattern: /批次|batch/iu, fields: ["batch_number"] },
  { pattern: /报告编号|report\s*no|report\s*number/iu, fields: ["report_number"] },
  { pattern: /数量|quantity/iu, fields: ["quantity"] },
  { pattern: /生产|mfg|manufactur/iu, fields: ["manufacturing_date"] },
  { pattern: /复测|retest/iu, fields: ["retest_date"] },
  { pattern: /结论|conclusion/iu, fields: ["conclusion"] },
  { pattern: /仪器|设备|instrument|equipment|device/iu, fields: ["instrument", "hplc_instrument"] },
  { pattern: /检测波长|波长|detection\s*wavelength|wavelength/iu, fields: ["detection_wavelength", "hplc_wavelength", "wavelength"] },
  { pattern: /进样体积|进样量|injection\s*volume|inj\.?\s*volume/iu, fields: ["injection_volume", "hplc_injection_volume"] },
  { pattern: /进样日期|注射日期|injection\s*date/iu, fields: ["injection_date", "hplc_injection_date"] },
];

function describeTier(minQty: number, maxQty: number | null): string {
  return maxQty === null ? `${minQty}+ units` : `${minQty}–${maxQty} units`;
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
      return `- ${name}: spec ${specification}; result ${conclusion ?? "not recorded separately"}`;
    }
    return `- ${name}: spec ${specification}; observed ${numbers[index] ?? "not recorded"}`;
  });
  return [...rows, ...(conclusion ? [`- overall conclusion: ${conclusion}`] : [])].join("\n");
}

function qualityResultText(value: string): string {
  if (/^Amino acid content(?:\n|$)/iu.test(value)) return aminoAcidResultText(value);
  const fields = new Map(value.split("\n").map((line) => {
    const [label, ...rest] = line.split(/:\s*/u);
    return [label?.trim(), rest.join(":").trim()] as const;
  }).filter(([label, fieldValue]) => Boolean(label && fieldValue)));
  if (!fields.has("Specification") && !fields.has("Result") && !fields.has("Conclusion")) return value;
  if (fields.has("Item") && fields.has("Specification") && fields.has("Result")) {
    return [
      `- ${fields.get("Item")}: spec ${fields.get("Specification")}; observed ${fields.get("Result")}`,
      fields.get("Conclusion") ? `- overall conclusion: ${fields.get("Conclusion")}` : undefined,
    ].filter((line): line is string => Boolean(line)).join("\n");
  }
  const lines = [
    fields.get("Specification") ? `Specification: ${fields.get("Specification")}` : undefined,
    fields.get("Result") ? `Observed result: ${fields.get("Result")}` : undefined,
    fields.get("Conclusion") ? `Conclusion: ${fields.get("Conclusion")}` : undefined,
  ].filter((line): line is string => Boolean(line));
  return lines.join("\n");
}

function resolveFactFields(requested: string, available: readonly string[]): string[] {
  const normalized = normalizedQualityField(requested);
  const candidates = new Set<string>();
  if (normalized) candidates.add(normalized);
  for (const alias of QUALITY_FIELD_ALIASES) {
    if (alias.pattern.test(requested)) alias.fields.forEach((field) => candidates.add(field));
  }
  if (candidates.size === 0) return [];
  for (const candidate of candidates) if (available.includes(candidate)) return [candidate];
  // A section query (for example "Amino acid content") deliberately returns
  // every normalized child item instead of forcing the model to guess one.
  const sectionMatches = [...new Set([...candidates].flatMap((candidate) =>
    available.filter((field) => field.startsWith(`${candidate}_`)),
  ))];
  if (sectionMatches.length > 0) return sectionMatches;
  const matches = [...new Set([...candidates].flatMap((candidate) => {
    const requestedTokens = candidate.split("_").filter(Boolean);
    return available.filter((field) => {
      const tokens = field.split("_").filter(Boolean);
      if (tokens.length < requestedTokens.length) return false;
      return requestedTokens.every((token, index) => tokens[index]!.startsWith(token));
    });
  }))];
  return matches.length === 1 ? matches : [];
}

function factValueText(fact: { factType: string; value: string }): string {
  return fact.factType === "quality_result" ? qualityResultText(fact.value) : fact.value;
}

export function createCustomerTools(ctx: CustomerToolContext): BrainTool[] {
  const { db, waId, semanticSearch } = ctx;
  const factKinds = ctx.factKinds?.length ? [...new Set([...ctx.factKinds, "report_link"])] : ["product", "quality_report", "report_link"];

  const loadSkill = defineTool({
    name: "load_skill",
    label: "Load skill playbook",
    description: `Load a customer-service skill playbook by name (${CUSTOMER_SKILL_NAMES.join(", ")}). Returns playbook text only; does not query business data.`,
    parameters: Type.Object({
      // An enum, not a free string: load_skill is usually a turn's first call,
      // so an invented name costs the customer a whole round-trip. The schema
      // constrains it up front; formatLoadSkillResult still rejects unknown
      // names because not every provider enforces enums.
      name: Type.String({
        enum: [...CUSTOMER_SKILL_NAMES],
        description: "Skill name, e.g. pricing or quality-coa",
      }),
    }),
    execute: async (_id, params) => text(formatLoadSkillResult(params.name)),
  });

  const searchProducts = defineTool({
    name: "search_products",
    label: "Search products",
    description: "Search catalog by name, code, specification, or need. Set catalog_overview=true for a broad request about what products/categories the shop carries; it returns representative product families with description evidence. Set category_search=true for a specific need, use-case, category, or effect so all lexical description matches are collected and SKU variants are aggregated by product family. Set include_family_variants=true only when the customer asks for a named product family's variants or available specifications. Use only one mode flag. Returns ranked retrieval candidates, not automatically confirmed need matches. Qualify category candidates only from their Description. Never use these results as authoritative quotes.",
    parameters: Type.Object({
      query: Type.String({ description: "Product keyword, name, specification or code" }),
      catalog_overview: Type.Optional(Type.Boolean({
        description: "Return representative product families for a broad catalog/category overview",
      })),
      category_search: Type.Optional(Type.Boolean({
        description: "Aggregate description-backed candidates by product family for a need, use-case, category, or effect request",
      })),
      include_family_variants: Type.Optional(Type.Boolean({
        description: "Expand matched products to all catalogued specifications in the same normalized product family",
      })),
    }),
    execute: async (_id, params) => {
      if (params.catalog_overview) {
        const products = await listProducts(db);
        if (products.length > 0) return text(formatCatalogOverview(products));
        return text("[INTERNAL catalog overview unavailable because no catalogued product families were returned. Do not invent categories or product names; ask for one specific product need instead.]");
      }
      // Exact catalog rows lead the result. Category discovery additionally
      // merges family-diverse semantic candidates, which the model must still
      // qualify from Description evidence.
      const catalog = params.category_search ? await listProducts(db) : undefined;
      let searchQuery = params.query;
      let matchedVariantNote: string | undefined;
      const variantMatch = await findPricingVariantInText(db, searchQuery);
      if (variantMatch.status === "unique") {
        matchedVariantNote = `[INTERNAL note: Detected special packaging/variant "${variantMatch.variant.name}" (${variantMatch.variant.packSize} ${variantMatch.variant.pieceUnitLabel}/${variantMatch.variant.packUnitLabel}, MOQ ${variantMatch.variant.moqPieces} ${variantMatch.variant.pieceUnitLabel}). Call get_quote with variant="${variantMatch.variant.name}" to obtain exact prices; never calculate multiplied prices yourself.]`;
        if (variantMatch.strippedText) searchQuery = variantMatch.strippedText;
      }
      let hits = await searchProductsByKeyword(db, searchQuery, catalog?.length, {
        categorySearch: params.category_search,
      });
      if (hits.length === 0) {
        // 关键词要求整串落在同一字段里,「产品名 + 规格」天然跨字段。
        // 与 get_quote 共用同一个解析器,两个工具不会再给出互相矛盾的结论。
        const resolution = await resolveProduct(db, searchQuery);
        if (resolution.status === "unique") hits = [resolution.product];
        else if (resolution.status === "ambiguous") hits = resolution.candidates;
      }
      if (semanticSearch && (params.category_search || hits.length === 0)) {
        try {
          const [embedding] = await semanticSearch.provider.embed([searchQuery]);
          if (embedding) {
            const semanticHits = await searchProductsBySemantic(
              db,
              embedding,
              semanticSearch.index,
              params.category_search ? CATEGORY_SEMANTIC_FAMILY_LIMIT : undefined,
            );
            const seen = new Set(hits.map((product) => product.id));
            hits = [...hits, ...semanticHits.filter((product) => !seen.has(product.id))];
          }
        } catch {
          // The keyword catalog remains available if an optional embedding
          // provider is temporarily unavailable.
        }
      }
      if ((params.category_search || params.include_family_variants) && hits.length > 0) {
        hits = await expandProductFamilies(db, hits, catalog?.length ?? undefined);
      }
      if (hits.length > 0) return text([
        matchedVariantNote,
        params.category_search
          ? "[INTERNAL category-family candidates aggregated from catalog descriptions. Examine every family below. Keep a family only when its Description directly supports the customer's requested category/need/effect. Catalog variants are verified members of that family, but semantic proximity alone is not proof of category relevance.]"
          : params.include_family_variants
          ? "[INTERNAL verified catalog family variants. The customer asked for variants/specifications of a named product family. Use every returned code/name/specification as catalog evidence and list the distinct specifications even when Description is absent. This does not authorize claims about effects, suitability, or use-cases.]"
          : "[INTERNAL ranked product candidates. Candidate presence is not proof of relevance. For a need/use/category/effect request, evaluate every row and qualify it only when Description directly supports the customer's requested meaning. Name, code, specification, and semantic proximity alone are insufficient.]",
        ...(params.category_search ? formatCategoryFamilies(hits) : hits.map((p) => [
          `- ${p.code} ${p.name}${p.spec ? ` (${p.spec})` : ""}`,
          p.description ? `  Description: ${p.description}` : null,
        ].filter((line): line is string => line !== null).join("\n"))),
      ].filter((line): line is string => Boolean(line)).join("\n"));

      const publishedPrices = await getPublishedPrices(db, params.query);
      if (publishedPrices.length > 0) {
        return text(publishedPrices.slice(0, 10)
          .map((price) => `- ${price.sku} ${price.productName}${price.specification ? ` (${price.specification})` : ""}`)
          .join("\n"));
      }
      return text("[INTERNAL product-search result: no verified catalog match. Do not mention searching, keywords, categories, the catalog, tools, or a missing system record to the customer. Say politely that no exact matching product has been found yet, then ask for only one useful product name, code, specification, or intended-use detail. Do not escalate or promise later follow-up.]");
    },
  });

  const getProductDetails = defineTool({
    name: "get_product_details",
    label: "Product details",
    description: "Return catalog details for one product code: name, description, spec, image URL.",
    parameters: Type.Object({
      product_code: Type.String({ description: "Product code" }),
    }),
    execute: async (_id, params) => {
      const product = await getProductByCode(db, params.product_code);
      if (!product) {
        return text(`No product found with code ${params.product_code}.`);
      }
      const lines = [
        `Code: ${product.code}`,
        `Name: ${product.name}`,
        product.description ? `Description: ${product.description}` : null,
        product.spec ? `Specification: ${product.spec}` : null,
        product.imageUrl ? `Image: ${product.imageUrl}` : null,
      ].filter((l): l is string => l !== null);

      return text(lines.join("\n"));
    },
  });

  const lookupVerifiedFact = defineTool({
    name: "lookup_verified_fact",
    label: "Look up verified fact",
    description:
      `Return verified facts only. Available kinds: ${factKinds.join(", ")}. `
      + "product = confirmed product fields; report_link = external report URLs only, never numeric evidence; "
      + "any other kind returns the confirmed facts a seller's document template produces (optional batch_no/field).",
    parameters: Type.Object({
      // 枚举由已配置的单据模板生成,而不是写死 —— 卖服装的商家配了「成分表」,
      // 模型就能查 kind=ingredient。做法与 load_skill 的参数枚举一致。
      kind: Type.String({ enum: [...factKinds], description: "Fact kind to look up" }),
      product: Type.String({ description: "Product code or full product name" }),
      batch_no: Type.Optional(Type.String({ description: "Batch number; required for quality_report when the product has batches" })),
      field: Type.Optional(Type.String({ description: "Optional field name as printed on the report, e.g. specification, purity_hplc, cas_number" })),
    }),
    execute: async (_id, params) => {
      if (params.kind === "product") {
        const facts = (await listDocumentFacts(db, { product: params.product, factType: "product" }))
          .filter((fact) => !params.field || fact.field === params.field);
        if (!facts.length) {
          return text("[INTERNAL verified-fact result: no confirmed record for this product. Do not invent facts from this; either call retrieve_knowledge for supporting material or ask the customer for the product code/specification.]");
        }
        const selectionEvidence = uniqueSelectionEvidence(facts.map((fact) => ({
          code: fact.productCode ?? undefined,
          name: fact.productName ?? undefined,
          ...(fact.field === "specification" ? { specification: fact.value } : {}),
        })), "product");
        return text(
          facts.map((fact) => `Product: ${fact.productName ?? fact.productCode ?? params.product}\n${fact.field}: ${fact.value}\nEvidence: ${fact.evidence}\nSource document: ${fact.documentId}`).join("\n\n"),
          selectionDetails(selectionEvidence),
        );
      }

      if (params.kind === "quality_report") {
        const scope = { product: params.product, ...(params.batch_no ? { scope: { batch: params.batch_no } } : {}) };
        const reportFacts = await listDocumentFacts(db, { ...scope, factType: "quality_report" });
        const qualityResults = await listDocumentFacts(db, { ...scope, factType: "quality_result" });
        const batches = [...new Set([...reportFacts, ...qualityResults]
          .map((fact) => fact.scope?.batch)
          .filter((batch): batch is string => Boolean(batch)))];
        if (!params.batch_no && batches.length > 1) {
          return text(`${NO_VERIFIED_EVIDENCE}\n[INTERNAL quality result: this product has reports for several batches. Ask the customer for the batch number; never mix data across batches.]`);
        }
        let requestedFields: string[] | undefined;
        if (params.field) {
          requestedFields = resolveFactFields(params.field, [...qualityResults, ...reportFacts].map((fact) => fact.field));
          if (requestedFields.length === 0) {
            return text(`${NO_VERIFIED_EVIDENCE}\n[INTERNAL quality result: no verified value for "${params.field}" exists in the active report records for this product/batch. Other retained records, if any, do not prove this requested COA field. Tell the customer only that the currently available report does not state this field. Do not name, offer, or infer unrelated HPLC fields, and do not describe another report as the requested COA.]`);
          }
        }
        const resultFacts = requestedFields ? qualityResults.filter((fact) => requestedFields.includes(fact.field)) : [];
        const facts = resultFacts.length > 0
          ? resultFacts
          : reportFacts.filter((fact) => !requestedFields || requestedFields.includes(fact.field));
        if (!facts.length) {
          return text(`${NO_VERIFIED_EVIDENCE}\n[INTERNAL quality result: no confirmed field found for this product/batch. Do not substitute another product’s data; confirm the product or batch with the customer, and escalate if needed.]`);
        }
        const batchNo = params.batch_no ?? facts[0]!.scope?.batch;
        const selectionEvidence = uniqueSelectionEvidence(facts.map((fact) => ({
          code: fact.productCode ?? undefined,
          name: fact.productName ?? undefined,
        })), "quality", { ...(batchNo ? { batchNo } : {}) });
        return text(
          facts.map((fact) => `Product: ${fact.productName ?? fact.productCode ?? params.product}\nBatch: ${fact.scope?.batch ?? "not recorded"}\n${fact.field}: ${factValueText(fact)}\nEvidence: ${fact.evidence}\nSource document: ${fact.documentId}`).join("\n\n"),
          selectionDetails(selectionEvidence),
        );
      }

      // 商家自配模板产出的事实类别走通用路径:同样只返回已确认的事实,
      // 只是没有 quality_report 那套批次消歧 —— 那是医药单据特有的。
      if (params.kind !== "report_link") {
        const facts = (await listDocumentFacts(db, { product: params.product, factType: params.kind }))
          .filter((fact) => !params.field || fact.field === normalizedQualityField(params.field));
        if (!facts.length) {
          return text(`${NO_VERIFIED_EVIDENCE}\n[INTERNAL no confirmed "${params.kind}" fact for this product. Do not substitute another product's data or another kind of document; confirm with the customer, and escalate if needed.]`);
        }
        const selectionEvidence = uniqueSelectionEvidence(facts.map((fact) => ({
          code: fact.productCode ?? undefined,
          name: fact.productName ?? undefined,
        })), "product");
        return text(
          facts.map((fact) => [
            `Product: ${fact.productName ?? fact.productCode ?? params.product}`,
            ...Object.entries(fact.scope ?? {}).map(([dimension, value]) => `${dimension}: ${value}`),
            `${fact.field}: ${factValueText(fact)}`,
            `Evidence: ${fact.evidence}`,
            `Source document: ${fact.documentId}`,
          ].join("\n")).join("\n\n"),
          selectionDetails(selectionEvidence),
        );
      }

      // report_link
      const products = await searchProductsByKeyword(db, params.product);
      const queries = [...new Set([params.product, ...products.flatMap((product) => [product.code, product.name])])];
      const links = [...new Map((await Promise.all(queries.map((query) => findConfirmedDocumentLinks(db, query)))).flatMap((l) => l.map((link) => [link.id, link] as const))).values()];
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
      if (catalogReports.length) {
        const selectionEvidence = uniqueSelectionEvidence(catalogReports.map((report) => ({
          code: report.code,
          name: report.name,
          ...(report.specification ? { specification: report.specification } : {}),
        })), "product");
        return text(
          catalogReports.map((report) => `Product code:${report.code}\nProduct:${report.name}\nSpecification:${report.specification ?? "not recorded"}\nReport link:${report.url}\nNote: This is the published report link for this exact product code. Do not use it as evidence for another code.`).join("\n\n"),
          selectionDetails(selectionEvidence),
        );
      }
      if (!links.length) {
        return text("[INTERNAL report-link result: no confirmed report link for this product. Do not offer a similar product’s link, and do not claim the product passed testing.]");
      }
      const selectionEvidence = uniqueSelectionEvidence(links.map((link) => ({
        code: link.productCode ?? undefined,
        name: link.productName ?? undefined,
        ...(link.specification ? { specification: link.specification } : {}),
      })), "product");
      return text(
        links.map((link) => `Product: ${link.productName ?? link.productCode ?? params.product}\nSpecification: ${link.specification ?? "not recorded"}\nReport link: ${link.url}\nNote: the link is only a confirmed external report entry point; it contains no test values you may quote.`).join("\n\n"),
        selectionDetails(selectionEvidence),
      );
    },
  });

  const retrieveKnowledgeTool = defineTool({
    name: "retrieve_knowledge",
    label: "Retrieve knowledge",
    description:
      "Search FAQ and knowledge documents (hybrid lexical/semantic when embeddings are configured). Optional query_zh improves recall on Chinese corpus. Returns internal evidence only.",
    parameters: Type.Object({
      query: Type.String({ description: "The customer's own wording" }),
      query_zh: Type.Optional(
        Type.String({ description: "Chinese keywords summarising the question, e.g. 发货时间 / 定制 logo (the corpus is Chinese; this only improves recall)" }),
      ),
    }),
    execute: async (_id, params) => {
      const terms = [...new Set([params.query.trim(), params.query_zh?.trim() ?? ""].filter(Boolean))];
      let hits = await searchFaqs(db, terms);
      let queryEmbeddings: number[][] = [];
      if (semanticSearch && terms.length) {
        try {
          // FAQ uses the original wording. Documents also use the optional translation.
          queryEmbeddings = await semanticSearch.provider.embed(terms);
          const [embedding] = queryEmbeddings;
          if (embedding) {
            const semanticHits = await searchFaqsBySemantic(db, embedding, semanticSearch.index);
            hits = [...hits, ...semanticHits.filter((candidate) => !hits.some((existing) => existing.id === candidate.id))].slice(0, 3);
          }
        } catch {
          // Keep lexical hits and any vectors already obtained if the FAQ index fails.
        }
      }
      let documents;
      if (semanticSearch && queryEmbeddings.length) {
        try {
          documents = await retrieveKnowledge(db, terms, ["faq", "product", "general"], semanticSearch.index, queryEmbeddings);
        } catch {
          documents = await retrieveKnowledge(db, terms, ["faq", "product", "general"]);
        }
      } else {
        documents = await retrieveKnowledge(db, terms, ["faq", "product", "general"]);
      }
      const matchedDocuments = documents.hits;
      const answerable = await answerableDocumentIds(db, matchedDocuments.map((document) => document.documentId));
      documents = { ...documents, hits: matchedDocuments.filter((document) => answerable.has(document.documentId)) };
      if (documents.hits.length === 0) {
        const analyses = await Promise.all(matchedDocuments.map(async (document) => ({
          document,
          analysis: await getDocumentAnalysis(db, document.documentId),
        })));
        const unreadableHplc = analyses.find(({ analysis }) => analysis?.documentType === "hplc" && analysis.extractionStatus === "needs_review")?.document;
        if (unreadableHplc) {
          return text(`[INTERNAL note: "${unreadableHplc.title}" was found, but it is a scanned HPLC report with no readable test text extracted. Do not invent test items, values or quality conclusions; say politely that no accurate matching report information is available yet and ask for one useful report field, product, or batch detail. Do not escalate or promise colleague follow-up.]`);
        }
        if (documents.status === "ok") documents = { status: "empty", hits: [] };
      }
      const activeVariants = await listPricingVariants(db, { status: "active" });
      const combinedQuery = terms.join(" ");
      let variantPolicyBlock = "";
      if (activeVariants.length > 0 && combinedQuery) {
        const directMatch = matchPricingVariantInText(combinedQuery, activeVariants);
        const matchedVariants: PricingVariant[] = directMatch.status === "unique"
          ? [directMatch.variant]
          : directMatch.status === "ambiguous"
            ? directMatch.candidates
            : VARIANT_POLICY_PATTERN.test(combinedQuery)
              ? activeVariants
              : [];
        if (matchedVariants.length > 0) {
          variantPolicyBlock = [
            "Special Packaging & Pricing Rules:",
            ...matchedVariants.map((variant) => formatPricingVariantPolicy(variant)),
            "[WARNING: relative multipliers above are policy rules only. Call get_quote with the product and variant to obtain exact customer-facing unit prices and totals; never calculate currency amounts yourself.]",
          ].join("\n\n");
        }
      }
      if (hits.length > 0) {
        // FAQ is an operator-managed policy source. Only a non-product FAQ
        // about shipping may authorize a monetary policy threshold; catalog
        // prices stay exclusively behind get_quote.
        const authorizedPolicyAmounts = hits
          .filter((faq) => !faq.productCode && SHIPPING_POLICY_PATTERN.test(`${faq.question}\n${faq.answer}`))
          .flatMap((faq) => extractQuotedAmounts([faq.answer]));
        const faqText = hits.map((f) => `Q: ${f.question}\nA: ${f.answer}`).join("\n\n");
        return text(variantPolicyBlock ? `${faqText}\n\n${variantPolicyBlock}` : faqText, {
          prices: authorizedPolicyAmounts.map((price) => ({ ...price, kind: "shipping" })),
        });
      }
      if (documents.status === "empty" || documents.status === "low_confidence") {
        if (variantPolicyBlock) {
          return text(variantPolicyBlock);
        }
        return text(
          "[INTERNAL retrieval result: no verifiable material. Never mention FAQ, knowledge base, retrieval or hits to the customer, and do not invent business facts. Say politely that no accurate matching information is available yet, then ask for one useful product, order, or document detail. Do not escalate or promise colleague follow-up.]",
        );
      }
      if (documents.status === "conflict") {
        if (variantPolicyBlock) {
          return text(variantPolicyBlock);
        }
        return text("[INTERNAL retrieval result: sources disagree and need confirmation. Do not pick either answer. Say politely that no accurate matching information is available yet, then ask for one useful product, order, or document detail. Do not escalate or promise colleague follow-up.]");
      }
      const priceWarning = documents.hits.some((d) => /\$\s*\d+(?:\.\d+)?/u.test(d.content))
        ? "\n[WARNING: prices in the material above are reference only. Real quotes must come from get_quote; never quote a price straight from a document.]"
        : "";
      const blocks = [
        ...documents.hits.map((d) => `Source: ${d.title} [document ${d.documentId}]\n${d.content}`),
        ...(variantPolicyBlock ? [variantPolicyBlock] : []),
      ];
      // General knowledge imports are also the policy source. Only a retrieved
      // shipping-policy passage may authorize its own monetary threshold.
      const authorizedPolicyAmounts = documents.hits
        .filter((document) => SHIPPING_POLICY_PATTERN.test(`${document.title}\n${document.content}`))
        .flatMap((document) => extractQuotedAmounts([document.content]));
      return text(blocks.join("\n\n") + priceWarning, {
        prices: authorizedPolicyAmounts.map((price) => ({ ...price, kind: "shipping" })),
      });
    },
  });

  const escalateToHuman = defineTool({
    name: "escalate_to_human",
    label: "Escalate to human",
    description: "Create a human-follow-up ticket for this conversation. Use only when the customer's latest message explicitly asks to create, place, submit, or confirm the order transaction itself, or explicitly asks for a human/live agent. Confirmation words inherit the object under discussion: confirming a quote, amount, product, specification, quantity, availability, or another fact is not order intent. Server injects customer identity.",
    parameters: Type.Object({
      reason: Type.String({ description: "Why a human is needed; briefly state what the customer wants" }),
    }),
    execute: async (_id, params) => {
      const outcome = await recordEscalation(db, { waId, reason: params.reason });
      if (outcome === "created") {
        return text("A human follow-up ticket has been recorded. Tell the customer a colleague will follow up; do not promise a response time.");
      }
      // 单子已经开着了。再让模型重复一遍「已经帮您提交了」,客户会觉得每一句都在被打发走 ——
      // 截图里的死循环有一半是这个感觉造成的。
      return text(
        "[INTERNAL an open follow-up ticket already exists for this customer and now covers this request too. Do NOT tell the customer again that you are escalating or that a colleague will contact them — they were already told. Simply continue helping with whatever else they asked.]",
      );
    },
  });

  const getQuote = defineTool({
    name: "get_quote",
    label: "Get published quote",
    description: "Sole source of customer-facing prices. Query by SKU, product name, or spec; optional variant for special packaging rules (e.g. 双腔卡式瓶, 液体卡式瓶), optional quantity and quantity_unit ('piece' or 'pack') for tier totals. When quantity is supplied and a quote succeeds, the customer-facing reply must state both the returned unit price and total, including when the customer asks for only one amount.",
    parameters: Type.Object({
      query: Type.Optional(Type.String({ description: "SKU, product name, specification, or special packaging variant given by the customer" })),
      product_code: Type.Optional(Type.String({ description: "Legacy product code; prefer query for new calls" })),
      quantity: Type.Optional(Type.Number({ description: "Quantity for tier totals" })),
      variant: Type.Optional(Type.String({ description: "Optional special packaging/variant name (e.g. 双腔卡式瓶 or 液体卡式瓶)" })),
      quantity_unit: Type.Optional(Type.String({
        enum: ["piece", "pack"],
        description: "For special variants: 'piece' for individual units (e.g. 100 vials/支) or 'pack' for packs/sets (e.g. 1 set/组). Defaults to 'piece' for special variants.",
      })),
    }),
    execute: async (_id, params) => {
      const rawQuery = params.query ?? params.product_code ?? "";
      let selectedVariant: PricingVariant | undefined;
      let productQuery = rawQuery;

      if (params.variant?.trim()) {
        const match = await resolvePricingVariant(db, params.variant);
        if (match.status === "ambiguous") {
          return text(
            `[INTERNAL required next reply: Multiple special packaging variants matched. Show these options and ask the customer which single one they want to quote first; do not quote multiple variants in one reply.]\n${match.candidates
              .map((candidate) => `- ${candidate.name} (${candidate.packSize} ${candidate.pieceUnitLabel}/${candidate.packUnitLabel}, MOQ ${candidate.moqPieces} ${candidate.pieceUnitLabel})`)
              .join("\n")}`,
          );
        }
        if (match.status === "none") {
          const active = await listPricingVariants(db, { status: "active" });
          const available = active.length > 0
            ? `\nAvailable active special variants:\n${active.map((item) => `- ${item.name} (${item.packSize} ${item.pieceUnitLabel}/${item.packUnitLabel}, MOQ ${item.moqPieces} ${item.pieceUnitLabel})`).join("\n")}`
            : "";
          return text(`[INTERNAL no active special packaging variant matched "${params.variant}". Do not invent prices; clarify the requested packaging or quote the standard catalog option.]${available}`);
        }
        selectedVariant = match.variant;
      } else if (rawQuery.trim()) {
        const match = await findPricingVariantInText(db, rawQuery);
        if (match.status === "ambiguous") {
          return text(
            `[INTERNAL required next reply: Multiple special packaging variants were mentioned. Quote only one option per reply; list these options and ask which one the customer wants quoted first.]\n${match.candidates
              .map((candidate) => `- ${candidate.name} (${candidate.packSize} ${candidate.pieceUnitLabel}/${candidate.packUnitLabel}, MOQ ${candidate.moqPieces} ${candidate.pieceUnitLabel})`)
              .join("\n")}`,
          );
        }
        if (match.status === "unique") {
          selectedVariant = match.variant;
          productQuery = match.strippedText;
        }
      }

      if (selectedVariant && !params.product_code?.trim() && !productQuery.trim()) {
        return text([
          "[INTERNAL note: The customer asked about this special packaging variant without naming a specific product/SKU yet. Explain its packaging, MOQ, and relative pricing rule without inventing any concrete dollar amount, and ask which product or specification they want to quote.]",
          formatPricingVariantPolicy(selectedVariant),
        ].join("\n\n"));
      }

      // product_code 优先当货号用;查不到再退回按整句解析,兼容模型把整句塞进 product_code
      const byCode = params.product_code ? await getProductByCode(db, params.product_code) : undefined;
      const resolution: ProductResolution = byCode
        ? { status: "unique", product: byCode }
        : await resolveProduct(db, productQuery || rawQuery);

      if (resolution.status === "ambiguous") {
        return text(
          `[INTERNAL required next reply: The product name is already resolved, but several SKUs/specifications match. Show these exact tool-supported specifications and ask the customer which specification they want. Do not ask which product they mean, do not say there is no price, and do not invent prices.]\n${resolution.candidates
            .slice(0, 12)
            .map((p) => `- ${p.code} ${p.name}${p.spec ? ` (${p.spec})` : ""}`)
            .join("\n")}`,
        );
      }
      if (resolution.status === "none") {
        return text(
          "[INTERNAL no catalog product matched this wording — this is a lookup miss, not a confirmed absence of price. Do not tell the customer the product has no price. Ask for the product name, code, or specification as printed in the catalog. Do not escalate.]",
        );
      }

      const product = resolution.product;

      if (selectedVariant) {
        if (!variantAppliesToProduct(selectedVariant, product.code)) {
          return text(
            `Special packaging "${selectedVariant.name}" is not available for ${product.code} (${product.name}); cannot quote this variant. Do not invent a price; tell the customer politely and offer the standard specification if helpful.`,
            selectionDetails(productSelectionEvidence(product, "product")),
          );
        }
        const unit: VariantQuantityUnit = params.quantity_unit === "pack" ? "pack" : "piece";
        if (params.quantity !== undefined) {
          const result = await quoteForProductVariant(db, product.code, selectedVariant, params.quantity, unit);
          const quoteDetails = selectionDetails(productSelectionEvidence(product, "quote", {
            quantity: result.status === "ok" ? result.qtyPieces : params.quantity,
            variant: selectedVariant.name,
          }));
          switch (result.status) {
            case "ok": {
              const unitPackContext = { productCode: product.code, quantity: result.qtyPacks, currency: result.currency };
              const unitPieceContext = { productCode: product.code, quantity: result.qtyPieces, currency: result.currency };
              const prices: AuthorizedPrice[] = [
                { ...unitPackContext, kind: "unit", minor: result.unitPackMinor },
                { ...unitPieceContext, kind: "unit", minor: result.unitPackMinor },
                ...(result.unitPieceMinor !== null
                  ? [
                      { ...unitPieceContext, kind: "unit" as const, minor: result.unitPieceMinor },
                      { ...unitPackContext, kind: "unit" as const, minor: result.unitPieceMinor },
                    ]
                  : []),
                { ...unitPackContext, kind: "total", minor: result.totalMinor },
                { ...unitPieceContext, kind: "total", minor: result.totalMinor },
              ];
              return text([
                "[INTERNAL exact-quantity quote response contract: state both Unit price and Total in the customer-facing reply. Do not omit either field even when the customer asks for only one amount.]",
                `Product code: ${product.code}`,
                `Product: ${product.name}${product.spec ? ` (${product.spec})` : ""}`,
                `Special packaging/variant: ${selectedVariant.name} (${selectedVariant.packSize} ${selectedVariant.pieceUnitLabel}/${selectedVariant.packUnitLabel}, MOQ ${selectedVariant.moqPieces} ${selectedVariant.pieceUnitLabel})`,
                `Quantity: ${result.qtyPacks} ${selectedVariant.packUnitLabel} (${result.qtyPieces} ${selectedVariant.pieceUnitLabel})`,
                `Unit price: ${formatMinor(result.unitPackMinor)} ${result.currency}/${selectedVariant.packUnitLabel}${result.unitPieceMinor !== null ? ` (${formatMinor(result.unitPieceMinor)} ${result.currency}/${selectedVariant.pieceUnitLabel})` : ""}`,
                `Total: ${formatMinor(result.totalMinor)} ${result.currency}`,
              ].join("\n"), {
                ...quoteDetails,
                prices,
              });
            }
            case "below_moq": {
              const packHint = unit === "piece" && params.quantity > 0 && params.quantity < result.packSize
                ? `\n[INTERNAL note: quantity=${params.quantity} was interpreted as ${params.quantity} ${result.pieceUnitLabel} (piece). If the customer actually meant ${params.quantity} ${result.packUnitLabel} (${params.quantity * result.packSize} ${result.pieceUnitLabel}), call get_quote again with quantity_unit="pack".]`
                : "";
              return text(
                `MOQ for ${product.code} (${selectedVariant.name}) is ${result.moqPieces} ${result.pieceUnitLabel} (${result.moqPacks} ${result.packUnitLabel}, sold in ${result.packSize} ${result.pieceUnitLabel}/${result.packUnitLabel}); the requested quantity (${result.qtyPieces} ${result.pieceUnitLabel}) is below MOQ, so no quote can be given.${packHint}`,
                quoteDetails,
              );
            }
            case "invalid_pack_multiple": {
              const nextValid = Math.ceil(result.qtyPieces / result.packSize) * result.packSize;
              const prevValid = Math.max(result.moqPieces, Math.floor(result.qtyPieces / result.packSize) * result.packSize);
              return text(
                `${selectedVariant.name} is packed as ${result.packSize} ${result.pieceUnitLabel}/${result.packUnitLabel} (MOQ ${result.moqPieces} ${result.pieceUnitLabel}). Quantity ${result.qtyPieces} ${result.pieceUnitLabel} is not a multiple of ${result.packSize}; ask the customer to choose a valid multiple such as ${prevValid} or ${nextValid} ${result.pieceUnitLabel}.`,
                quoteDetails,
              );
            }
            case "product_not_found":
              return text(`No product found with code ${result.code}; cannot quote.`);
            case "variant_not_applicable":
              return text(`Special packaging "${selectedVariant.name}" is not available for ${product.code}; cannot quote.`);
            case "no_rule":
              return text(`No price rule covers ${result.qtyPieces} ${selectedVariant.pieceUnitLabel} (${result.qtyPacks} ${selectedVariant.packUnitLabel}) for ${product.code} (${selectedVariant.name}); cannot quote.`, quoteDetails);
            case "invalid_qty":
              return text("Invalid quantity; cannot quote. Ask the customer for the exact number of pieces or packs.");
          }
        }

        const { tiers } = await deriveProductVariantTiers(db, product.id, product.code, selectedVariant);
        const quoteDetails = selectionDetails(productSelectionEvidence(product, "quote", { variant: selectedVariant.name }));
        if (tiers.length === 0) {
          return text(`No price rule is configured for ${product.code} (${selectedVariant.name}); cannot quote. Do not escalate. Say politely that an accurate matching price is not available yet and ask for the exact specification if needed.`, quoteDetails);
        }
        const prices: AuthorizedPrice[] = tiers.flatMap((tier) => [
          {
            productCode: product.code, kind: "unit" as const, currency: tier.currency, minor: tier.unitPackMinor,
            tier: { minQty: tier.minPacks, maxQty: tier.maxPacks },
          },
          {
            productCode: product.code, kind: "unit" as const, currency: tier.currency, minor: tier.unitPackMinor,
            tier: { minQty: tier.minPieces, maxQty: tier.maxPieces },
          },
          ...(tier.unitPieceMinor !== null
            ? [
                {
                  productCode: product.code, kind: "unit" as const, currency: tier.currency, minor: tier.unitPieceMinor,
                  tier: { minQty: tier.minPieces, maxQty: tier.maxPieces },
                },
                {
                  productCode: product.code, kind: "unit" as const, currency: tier.currency, minor: tier.unitPieceMinor,
                  tier: { minQty: tier.minPacks, maxQty: tier.maxPacks },
                },
              ]
            : []),
        ]);
        return text([
          `Product: ${product.name} (${product.code})`,
          product.spec ? `Specification: ${product.spec}` : null,
          `Special packaging/variant: ${selectedVariant.name} (${selectedVariant.packSize} ${selectedVariant.pieceUnitLabel}/${selectedVariant.packUnitLabel}, MOQ ${selectedVariant.moqPieces} ${selectedVariant.pieceUnitLabel})`,
          ...tiers.map((tier) => formatVariantTierLine(tier, selectedVariant)),
        ].filter((line): line is string => line !== null).join("\n"), {
          ...quoteDetails,
          prices,
        });
      }

      if (params.quantity !== undefined) {
        const result = await quoteForProduct(db, product.code, params.quantity);
        const quoteDetails = selectionDetails(productSelectionEvidence(product, "quote", { quantity: params.quantity }));
        switch (result.status) {
          case "ok": {
            const context = { productCode: product.code, quantity: result.qty, currency: result.currency };
            return text([
              "[INTERNAL exact-quantity quote response contract: state both Unit price and Total in the customer-facing reply. Do not omit either field even when the customer asks for only one amount.]",
              `Product code: ${product.code}`,
              `Quantity: ${result.qty}`,
              `Unit price: ${formatMinor(result.unitPriceMinor)} ${result.currency}`,
              `Total: ${formatMinor(result.totalMinor)} ${result.currency}`,
              result.moq !== null && result.moq > result.tier.minQty ? `MOQ: ${result.moq}` : null,
            ].filter((line): line is string => line !== null).join("\n"), {
              ...quoteDetails,
              prices: [
                { ...context, kind: "unit", minor: result.unitPriceMinor },
                { ...context, kind: "total", minor: result.totalMinor },
              ],
            });
          }
          case "product_not_found":
            return text(`No product found with code ${result.code}; cannot quote.`);
          case "below_moq":
            return text(`MOQ for this product is ${result.moq}; the requested quantity is below it, so no quote can be given.`, quoteDetails);
          case "no_rule":
            return text(`No price rule covers a quantity of ${result.qty}; cannot quote.`, quoteDetails);
          case "invalid_qty":
            return text("Invalid quantity; cannot quote. Ask the customer for the exact number of units.");
        }
      }

      // 没给数量:回整张档位表,模型据此报价并追问数量
      const rules = await getPriceRules(db, product.id);
      const quoteDetails = selectionDetails(productSelectionEvidence(product, "quote"));
      if (rules.length === 0) {
        return text(`No price rule is configured for ${product.code}; cannot quote. Do not escalate. Say politely that an accurate matching price is not available yet and ask for the exact specification if needed.`, quoteDetails);
      }
      return text([
        `Product: ${product.name} (${product.code})`,
        product.spec ? `Specification: ${product.spec}` : null,
        ...rules.map((rule) => `${describeTier(rule.minQty, rule.maxQty)}: ${formatMinor(rule.unitPriceMinor)} ${rule.currency}${rule.moq !== null && rule.moq > rule.minQty ? `, MOQ: ${rule.moq}` : ""}`),
      ].filter((line): line is string => line !== null).join("\n"), {
        ...quoteDetails,
        prices: rules.map((rule) => ({
          productCode: product.code, kind: "unit", currency: rule.currency, minor: rule.unitPriceMinor,
          tier: { minQty: Math.max(rule.minQty, rule.moq ?? 1), maxQty: rule.maxQty },
        })),
      });
    },
  });

  return [
    loadSkill,
    getQuote,
    searchProducts,
    getProductDetails,
    lookupVerifiedFact,
    retrieveKnowledgeTool,
    escalateToHuman,
  ];
}
