/**
 * 运行时接线(T3):把通道、调度、大脑、发送接成一条链路。
 *
 *   webhook POST → 验签/去重 → 记录入站 → 调度器
 *        → (debounce 合并 / 同客户串行 / 全局限流)
 *        → 大脑(5 工具 + 客服提示)→ 节奏延迟 → 出站发送 → 记录出站
 *
 * 所有外部依赖(模型、Graph API)都可注入,便于端到端测试。
 */
import type { Hono } from "hono";
import type { Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createApp } from "./app.js";
import { createAdminApp } from "./admin/server.js";
import type { ChatBackend } from "./admin/chat.js";
import type { AppConfig } from "./config.js";
import { createLogger } from "./log.js";
import type { Db } from "./db/client.js";
import { createBrainSession } from "./brain/agent.js";
import { createCustomerTools, resolveQualityReportText } from "./brain/tools/index.js";
import { buildSystemPrompt, DEFAULT_FALLBACK_SCRIPT } from "./brain/prompt.js";
import { formatMinor } from "./domain/quote.js";
import { getPriceRules, listProducts, quoteForProduct, searchProductsByKeyword, type Product } from "./domain/products.js";
import type { PriceRule } from "./domain/quote.js";
import { findConfirmedDocumentLinks } from "./domain/documentLinks.js";
import { createDispatcher, type Dispatcher, type DispatcherSettings } from "./dispatch/dispatcher.js";
import { extractQuotedAmounts, lintOutboundPrices } from "./dispatch/priceLint.js";
import { createSender, type GraphPayload } from "./channel/sender.js";
import {
  getLastInboundAt,
  getLastInboundWamid,
  recordInbound,
  recordOutbound,
} from "./domain/conversations.js";
import { createEscalation } from "./domain/escalations.js";
import { findDirectFaqMatch, findDirectFaqMatchSemantic, indexActiveFaqs } from "./domain/faqs.js";
import { getSetting, getSettingNumber } from "./domain/settings.js";
import { OpenAiCompatibleEmbeddingProvider, type EmbeddingProvider } from "./domain/embeddings.js";
import { SqliteVecSemanticIndex, type SemanticIndex } from "./domain/semanticIndex.js";
import { syncCurrentPricesToProducts } from "./domain/priceVersions.js";
import { answerableDocumentIds, backfillDocumentAnalyses, refreshQualityDocumentAnalyses } from "./domain/documentFacts.js";
import {
  rebuildCoaKnowledgeChunks,
  indexActiveKnowledgeDocuments,
  indexKnowledgeDocument,
  enqueueDocumentIndex,
  listIndexQueue,
  clearIndexQueueEntry,
  startIndexScheduler,
  retrieveKnowledge,
} from "./domain/knowledge.js";

export const DEFAULT_DISPATCH_SETTINGS: DispatcherSettings = {
  debounceMs: 2500,
  maxConcurrentTurns: 5,
  delayMinMs: 2000,
  delayMaxMs: 6000,
  delayPerCharMs: 20,
  delayCapMs: 15000,
};

function isSimpleGreeting(text: string): boolean {
  return /^(你好|您好|嗨|哈喽|hello|hi|hey)[!！。,.，\s]*$/iu.test(text.trim());
}

type CustomerLanguage = "zh" | "en" | "es";

type ConversationIntent = "quote" | "quality_data" | "report_link" | "product_info";

interface ConversationContext {
  activeProduct?: Product | undefined;
  activeProductName?: string | undefined;
  intent?: ConversationIntent;
  qualityField?: string | undefined;
  reportCandidates?: Product[] | undefined;
  quoteCandidates?: Product[] | undefined;
  quoteStage?: "selecting_specification" | "selected_product" | undefined;
}

function explicitCustomerLanguage(text: string): CustomerLanguage | undefined {
  if (/[\u4e00-\u9fff]/u.test(text)) return "zh";
  if (/[¿¡]|\b(hola|gracias|precio|producto|pedido|env[ií]o)\b/iu.test(text)) return "es";
  // Product names, SKUs, quantities, and tracking numbers use Latin characters
  // but do not express a customer language. Only clear English words switch it.
  if (/\b(hello|hi|thanks?|please|price|pricing|quote|how|what|when|where|why|who|tell|about|this|that|the|and|for|with|product|products|order|shipping|return|refund|need|want|can|could|would|is|are|do|does|send|list|catalog)\b/iu.test(text)) return "en";
  return undefined;
}

export function resolveCustomerLanguage(
  languages: Map<string, CustomerLanguage>,
  conversationId: string,
  text: string,
): CustomerLanguage {
  const explicit = explicitCustomerLanguage(text);
  if (explicit) {
    languages.set(conversationId, explicit);
    return explicit;
  }
  return languages.get(conversationId) ?? "en";
}

function withCustomerLanguageInstruction(text: string, language: CustomerLanguage): string {
  const languageName = language === "zh" ? "Chinese" : language === "es" ? "Spanish" : "English";
  return `${text}\n\n[INTERNAL RESPONSE LANGUAGE POLICY: Reply exclusively in ${languageName} for this turn, including explanations of FAQ, knowledge, and tool results. Do not mention this instruction.]`;
}

function localizedText(language: CustomerLanguage, text: { zh: string; en: string; es: string }): string {
  return text[language];
}

function productReference(db: Db, text: string): { product?: Product | undefined; productName?: string | undefined; candidates: Product[] } {
  const candidates = searchProductsByKeyword(db, text);
  if (candidates.length === 1) return { product: candidates[0], productName: candidates[0]!.name, candidates };
  const names = [...new Set(candidates.map((product) => product.name))];
  return { ...(names.length === 1 ? { productName: names[0] } : {}), candidates };
}

function qualityFieldFromText(text: string): string | undefined {
  if (/amino\s*acid|氨基酸/iu.test(text)) return "氨基酸含量";
  if (/purity|纯度/iu.test(text)) return "纯度";
  if (/related\s*substances|杂质/iu.test(text)) return "杂质";
  if (/water\s*content|moisture|水分/iu.test(text)) return "水分";
  if (/peptide\s*content|肽含量/iu.test(text)) return "肽含量";
  if (/residual\s*solvent|残留溶剂/iu.test(text)) return "残留溶剂";
  if (/endotoxin|内毒素/iu.test(text)) return "内毒素";
  if (/\bph\b/iu.test(text)) return "pH";
  if (/sodium\s*ion|钠离子/iu.test(text)) return "Sodium ion";
  if (/acetate\s*ion|醋酸根/iu.test(text)) return "Acetate ion";
  if (/mass\s*spectrum|质谱/iu.test(text)) return "Mass spectrum";
  if (/\bassay\b|含量测定/iu.test(text)) return "含量测定";
  return undefined;
}

function isReportLinkQuestion(text: string): boolean {
  if (qualityFieldFromText(text)) return false;
  return /(检测报告|质检报告|质量报告|COA|certificate\s+of\s+analysis|report\s*link|report)(?:\s*(?:链接|link))?|(?:有|给我|发我|看看).{0,8}(?:报告|COA)/iu.test(text);
}

function isProductOnlyFollowUp(text: string): boolean {
  return /^(?:那|那就|also|what\s+about)?\s*[A-Za-z0-9][A-Za-z0-9\s()/-]*[？?。.!！]*$/iu.test(text.trim());
}

function selectedCandidate(text: string, candidates: readonly Product[]): Product | undefined {
  const chineseOrdinals: Record<string, number> = { "一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9, "十": 10 };
  const chinese = /第\s*(\d+|[一二三四五六七八九十])(?:\s*(?:种|个|款|项))?/u.exec(text)
    ?? /^\s*(\d+)\s*(?:吧|种|款|号)\s*[？?。.!！]*$/u.exec(text);
  const english = /\b(?:the\s+)?(first|second|third|fourth|fifth|sixth|seventh|eighth)\b/iu.exec(text);
  const englishOrdinals: Record<string, number> = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8 };
  const match = chinese ?? english;
  if (!match) return undefined;
  const ordinal = chinese
    ? /^\d+$/u.test(chinese[1]!) ? Number(chinese[1]) : chineseOrdinals[chinese[1]!]
    : englishOrdinals[english![1]!.toLocaleLowerCase()];
  if (ordinal !== undefined && Number.isSafeInteger(ordinal) && ordinal >= 1) return candidates[ordinal - 1];
  const normalizedText = text.replace(/\s+/gu, " ").trim().toLocaleLowerCase();
  return candidates.find((candidate) => {
    const code = candidate.code.toLocaleLowerCase();
    const spec = candidate.spec?.replace(/\s+/gu, " ").trim().toLocaleLowerCase();
    return normalizedText.includes(code) || Boolean(spec && normalizedText.includes(spec));
  });
}

function selectQuoteProduct(context: ConversationContext, product: Product): void {
  context.activeProduct = product;
  context.activeProductName = product.name;
  context.intent = "quote";
  context.quoteCandidates = undefined;
  context.quoteStage = "selected_product";
  context.qualityField = undefined;
  context.reportCandidates = undefined;
}

function setQuoteCandidates(context: ConversationContext, candidates: readonly Product[]): void {
  context.activeProduct = undefined;
  context.activeProductName = undefined;
  context.intent = "quote";
  context.quoteCandidates = candidates.slice(0, 8);
  context.quoteStage = "selecting_specification";
  context.qualityField = undefined;
  context.reportCandidates = undefined;
}

function rememberQuotedCandidates(db: Db, reply: string, context: ConversationContext): void {
  const normalizedReply = reply.toLocaleLowerCase();
  const candidates = listProducts(db)
    .map((product) => {
      const codeIndex = product.code.length >= 3 ? normalizedReply.indexOf(product.code.toLocaleLowerCase()) : -1;
      return codeIndex < 0 ? undefined : { product, index: codeIndex };
    })
    .filter((entry): entry is { product: Product; index: number } => Boolean(entry))
    .sort((left, right) => left.index - right.index || left.product.code.localeCompare(right.product.code))
    .map((entry) => entry.product);
  if (candidates.length >= 2) {
    setQuoteCandidates(context, candidates);
  }
}

function reportSelectionReply(language: CustomerLanguage, productName: string, candidates: readonly Product[]): string {
  const choices = candidates.slice(0, 8).map((product, index) => `${index + 1}. ${product.spec ?? product.code}`).join("\n");
  return localizedText(language, {
    zh: `${productName} 有多个规格。请告诉我您需要哪一个规格，我就为您查询对应的检测报告链接：\n${choices}`,
    en: `${productName} has several specifications. Please choose one and I will check its report link:\n${choices}`,
    es: `${productName} tiene varias especificaciones. Elija una y consultare el enlace del informe correspondiente:\n${choices}`,
  });
}

function reportLinkReply(db: Db, language: CustomerLanguage, product: Product): string {
  const label = `${product.name}${product.spec ? ` (${product.spec})` : ""}`;
  const documentLinks = findConfirmedDocumentLinks(db, product.code)
    .filter((link) => !link.productCode || link.productCode === product.code)
    .map((link) => link.url);
  const urls = [...new Set([product.testReportUrl, ...documentLinks].filter((url): url is string => Boolean(url)))];
  if (urls.length === 0) {
    return localizedText(language, {
      zh: `目前没有找到 ${label} 已确认的检测报告链接。`,
      en: `I could not find a confirmed report link for ${label}.`,
      es: `No encontre un enlace de informe confirmado para ${label}.`,
    });
  }
  return localizedText(language, {
    zh: `${label} 的检测报告链接：\n${urls.join("\n")}`,
    en: `Here is the report link for ${label}:\n${urls.join("\n")}`,
    es: `Este es el enlace del informe para ${label}:\n${urls.join("\n")}`,
  });
}

function routeReportInquiry(
  db: Db,
  text: string,
  language: CustomerLanguage,
  context: ConversationContext,
): string | undefined {
  const selected = selectedCandidate(text, context.reportCandidates ?? []);
  if (selected) {
    context.activeProduct = selected;
    context.activeProductName = selected.name;
    context.intent = "report_link";
    context.reportCandidates = undefined;
    return reportLinkReply(db, language, selected);
  }

  const asksForReport = isReportLinkQuestion(text);
  if (!asksForReport && !(context.intent === "report_link" && /(?:不知道|不清楚|没有).{0,8}(?:SKU|编码|产品编码)/iu.test(text))) return undefined;

  const reference = productReference(db, text);
  const productName = reference.productName ?? context.activeProductName;
  const candidates = reference.candidates.length > 0
    ? reference.candidates
    : productName ? searchProductsByKeyword(db, productName) : [];
  if (!productName && !context.activeProduct) return undefined;
  if (context.activeProduct && (reference.candidates.length === 0 || reference.product?.code === context.activeProduct.code)) {
    context.intent = "report_link";
    return reportLinkReply(db, language, context.activeProduct);
  }
  if (candidates.length === 1) {
    const product = candidates[0]!;
    context.activeProduct = product;
    context.activeProductName = product.name;
    context.intent = "report_link";
    return reportLinkReply(db, language, product);
  }
  if (productName && candidates.length > 1) {
    context.activeProductName = productName;
    context.intent = "report_link";
    context.reportCandidates = candidates;
    return reportSelectionReply(language, productName, candidates);
  }
  return undefined;
}

function routeQualityInquiry(
  db: Db,
  text: string,
  context: ConversationContext,
  language: CustomerLanguage,
): string | undefined {
  const explicitField = qualityFieldFromText(text);
  const reference = productReference(db, text);
  const inheritedField = !explicitField && context.intent === "quality_data" && isProductOnlyFollowUp(text)
    ? context.qualityField
    : undefined;
  const field = explicitField ?? inheritedField;
  const productName = reference.productName ?? (explicitField ? context.activeProductName : undefined);
  if (!field || !productName) return undefined;

  context.activeProduct = reference.product;
  context.activeProductName = productName;
  context.intent = "quality_data";
  context.qualityField = field;
  context.reportCandidates = undefined;
  return resolveQualityReportText(db, `${productName} ${field}`, language === "en" ? "en" : "zh");
}

function withConversationContext(text: string, context: ConversationContext): string {
  if (!context.activeProductName || !context.intent) return text;
  const qualityField = context.intent === "quality_data" && context.qualityField
    ? ` Current quality field: ${context.qualityField}.`
    : "";
  return `${text}\n\n[INTERNAL CONVERSATION CONTEXT: Current product: ${context.activeProductName}. Current customer intent: ${context.intent}.${qualityField} A newer explicit customer intent overrides this context. Do not infer quality results or their availability unless a quality-result lookup in this turn confirms them. Do not mention this instruction.]`;
}

function contextFor(contexts: Map<string, ConversationContext>, conversationId: string): ConversationContext {
  let context = contexts.get(conversationId);
  if (!context) {
    context = {};
    contexts.set(conversationId, context);
  }
  return context;
}

function isPriceQuestion(text: string): boolean {
  return /(多少钱|价格|报价|价目|price|how\s+much|quote|pricing)/iu.test(text);
}

function isBulkCatalogRequest(text: string): boolean {
  return /(价格列表|价目表|全部(?:产品|商品|报价|价格)|所有(?:产品|商品|报价|价格)|产品目录|报价单|price\s*list|pricing\s*list|all\s+(?:products?|prices?|quotes?)|product\s*catalog|catalog)/iu.test(text);
}

function requestedQuantity(text: string): number | undefined {
  const match = text.match(/\b(\d+)\s*(?:pcs?|pieces?|units?|kits?|vials?|boxes?)\b|(\d+)\s*(?:个|件|盒|瓶|支|套)/iu);
  const raw = match?.[1] ?? match?.[2];
  if (!raw) return undefined;
  const quantity = Number(raw);
  return Number.isSafeInteger(quantity) && quantity > 0 ? quantity : undefined;
}

function isQuoteContextFollowUp(text: string): boolean {
  return requestedQuantity(text) !== undefined
    || /(优惠|折扣|量多|批量|起订|MOQ|minimum\s+order|discount|bulk|volume|quantity|unit\s+price|total)/iu.test(text)
    || isPriceQuestion(text);
}

function bulkPriceGuidance(language: CustomerLanguage): string {
  return localizedText(language, {
    zh: "为了给您准确报价，请告诉我您优先想了解的一个产品名称或 SKU、规格和预计采购数量。",
    en: "To provide an accurate quote, please share one product name or SKU, the specification, and your estimated quantity.",
    es: "Para darle una cotizacion precisa, indiqueme un producto o SKU, la especificacion y la cantidad estimada.",
  });
}

function productClarification(language: CustomerLanguage, multiple = false): string {
  return localizedText(language, multiple ? {
    zh: "我找到了多个相近产品。请发送您要询价的一个准确 SKU 或完整规格，我再为您确认。",
    en: "I found several similar products. Please send one exact SKU or full specification so I can confirm the right item.",
    es: "Encontre varios productos similares. Envieme un SKU exacto o la especificacion completa para confirmar el articulo correcto.",
  } : {
    zh: "请告诉我您想了解的产品名称或 SKU，以及规格和预计采购数量，我为您确认报价。",
    en: "Please share the product name or SKU, specification, and estimated quantity so I can confirm the quote for you.",
    es: "Indiqueme el nombre del producto o SKU, la especificacion y la cantidad estimada para confirmar la cotizacion.",
  });
}

function quoteCandidateList(language: CustomerLanguage, candidates: readonly Product[]): string {
  const choices = candidates.slice(0, 8).map((product, index) => {
    const label = `${product.code} - ${product.name}`;
    return `${index + 1}. ${product.spec ? `${label} (${product.spec})` : label}`;
  }).join("\n");
  return localizedText(language, {
    zh: `我找到了以下可选规格：\n${choices}\n\n回复“第几种”即可选择；再告诉我数量，我会为您报价。`,
    en: `I found these available options:\n${choices}\n\nReply with the option number to select one, then tell me the quantity for a quote.`,
    es: `Encontre estas opciones disponibles:\n${choices}\n\nResponda con el numero de opcion para elegir una y luego indique la cantidad para cotizar.`,
  });
}

function isProductBrowseQuestion(text: string): boolean {
  return /(?:你们|你家|店里|店内)?(?:有|有没有|是否有).{0,20}(?:商品|产品|款式|品类|类商品|杯子|杯)|\b(?:do|does)\s+you\s+have\b/iu.test(text);
}

function productBrowseReply(language: CustomerLanguage, products: readonly Product[]): string {
  const choices = products.slice(0, 8).map((product, index) => {
    const label = `${product.code} - ${product.name}`;
    return `${index + 1}. ${product.spec ? `${label} (${product.spec})` : label}`;
  }).join("\n");
  return localizedText(language, {
    zh: `有的，当前目录中找到：\n${choices}\n\n告诉我您想了解哪一款，我可以继续确认规格和报价。`,
    en: `Yes. I found these products in the current catalog:\n${choices}\n\nTell me which option you are interested in and I can confirm its specification and quote.`,
    es: `Si. Encontre estos productos en el catalogo actual:\n${choices}\n\nIndique cual le interesa y puedo confirmar la especificacion y la cotizacion.`,
  });
}

function routeProductBrowse(
  db: Db,
  text: string,
  language: CustomerLanguage,
  context: ConversationContext,
): string | undefined {
  if (!isProductBrowseQuestion(text)) return undefined;
  const products = searchProductsByKeyword(db, text);
  if (products.length === 0) return undefined;
  if (products.length === 1) selectQuoteProduct(context, products[0]!);
  else setQuoteCandidates(context, products);
  return productBrowseReply(language, products);
}

function asksForCandidateSpecifications(text: string): boolean {
  return /规格|有哪些|都有|选项|款式|\bspec(?:ification)?s?\b|\b(?:which|what)\s+(?:ones?|options?|spec(?:ification)?s?)\b/iu.test(text);
}

function isDiscountQuestion(text: string): boolean {
  return /优惠|折扣|量大|量多|批量|阶梯价|discount|bulk|volumes+discount|tier(?:ed)?s+price/iu.test(text);
}

function priceTierReply(language: CustomerLanguage, product: Product, rules: readonly PriceRule[]): string {
  const label = `${product.name}${product.spec ? ` (${product.spec})` : ""}`;
  if (rules.length === 0) {
    return localizedText(language, {
      zh: `${label} 目前没有可确认的价格档位。您告诉我预计数量后，我会为您核实报价。`,
      en: `There is no confirmed pricing tier for ${label} yet. Please share your target quantity and I will verify the quote.`,
      es: `Aun no hay un tramo de precio confirmado para ${label}. Indique la cantidad prevista y verificare la cotizacion.`,
    });
  }
  const tiers = rules.map((rule) => {
    const range = rule.maxQty === null ? `${rule.minQty}+` : `${rule.minQty}-${rule.maxQty}`;
    return `${range}: ${formatMinor(rule.unitPriceMinor)} ${rule.currency}/unit${rule.moq ? ` (MOQ ${rule.moq})` : ""}`;
  }).join("\n");
  const hasLowerBulkTier = rules.some((rule, index) => index > 0 && rule.unitPriceMinor < rules[index - 1]!.unitPriceMinor);
  return localizedText(language, {
    zh: `${label} 目前按以下数量档位报价：\n${tiers}\n${hasLowerBulkTier ? "数量达到更高档位后，单价会更低。" : "当前档位价格以实际数量为准。"} 告诉我您预计采购多少，我为您确认单价和总价。`,
    en: `${label} is currently quoted by quantity tier:\n${tiers}\n${hasLowerBulkTier ? "The unit price is lower at the higher tier." : "The applicable price depends on the requested quantity."} Tell me your quantity and I will confirm the unit and total price.`,
    es: `${label} se cotiza actualmente por tramos de cantidad:\n${tiers}\n${hasLowerBulkTier ? "El precio unitario baja en el tramo superior." : "El precio aplicable depende de la cantidad solicitada."} Indique la cantidad y confirmare el precio unitario y total.`,
  });
}

function quantityClarification(language: CustomerLanguage, product: Product): string {
  const label = `${product.name}${product.spec ? ` (${product.spec})` : ""}`;
  return localizedText(language, {
    zh: `已找到 ${label}。请问您预计采购多少？我会按对应数量为您确认报价。`,
    en: `I found ${label}. What quantity are you looking to purchase? I will confirm the quote for that quantity.`,
    es: `Encontre ${label}. Que cantidad desea comprar? Confirmare la cotizacion para esa cantidad.`,
  });
}

function clarificationFallback(language: CustomerLanguage): string {
  return localizedText(language, {
    zh: "为了准确帮您确认，请告诉我相关的产品名称、SKU、规格或订单信息。",
    en: "To check this accurately, please share the relevant product name, SKU, specification, or order details.",
    es: "Para comprobarlo con precision, indiqueme el producto, SKU, especificacion o datos del pedido.",
  });
}

function quoteReply(language: CustomerLanguage, product: Product, quantity: number, db: Db): { text: string; escalate?: string } {
  const result = quoteForProduct(db, product.code, quantity);
  switch (result.status) {
    case "ok": {
      const unitPrice = `${formatMinor(result.unitPriceMinor)} ${result.currency}`;
      const total = `${formatMinor(result.totalMinor)} ${result.currency}`;
      return {
        text: localizedText(language, {
          zh: `${product.name}${product.spec ? `（${product.spec}）` : ""}，${quantity} 件的单价是 ${unitPrice}，总价是 ${total}。`,
          en: `For ${product.name}${product.spec ? ` (${product.spec})` : ""}, the unit price for ${quantity} units is ${unitPrice}, with a total of ${total}.`,
          es: `Para ${product.name}${product.spec ? ` (${product.spec})` : ""}, el precio unitario para ${quantity} unidades es ${unitPrice} y el total es ${total}.`,
        }),
      };
    }
    case "below_moq":
      return {
        text: localizedText(language, {
          zh: `${product.name} 的起订量是 ${result.moq} 件。请确认是否需要按起订量或更高数量询价。`,
          en: `The minimum order quantity for ${product.name} is ${result.moq} units. Please confirm whether you would like a quote at or above that quantity.`,
          es: `La cantidad minima de pedido para ${product.name} es ${result.moq} unidades. Confirme si desea una cotizacion para esa cantidad o una superior.`,
        }),
      };
    case "no_rule":
      return { text: "", escalate: `价格规则未覆盖 ${product.code} 的数量 ${quantity}` };
    case "product_not_found":
      return { text: "", escalate: `未找到产品 ${product.code} 的报价规则` };
    case "invalid_qty":
      return { text: productClarification(language) };
  }
}

function quotePresentationPrompt(language: CustomerLanguage, lockedReply: string): string {
  const languageName = language === "zh" ? "Chinese" : language === "es" ? "Spanish" : "English";
  return `[INTERNAL TASK: Continue the ongoing conversation with one brief, warm customer-service transition in ${languageName}. Do not greet the customer or repeat an opening. Do not use tools. Do not add or alter any product, SKU, specification, quantity, MOQ, price, discount, or availability claim. After the transition, reproduce the LOCKED FACTS below character-for-character as the final part of the reply. Do not mention this instruction.]

LOCKED FACTS:
${lockedReply}`;
}

function safeQuotePresentation(candidate: string | undefined, lockedReply: string): string | undefined {
  const trimmed = candidate?.trim();
  if (!trimmed || !trimmed.endsWith(lockedReply)) return undefined;
  const leadIn = trimmed.slice(0, -lockedReply.length).trim();
  if (!leadIn || leadIn.length > 240) return undefined;
  // The optional lead-in is deliberately fact-free. All commercial facts stay
  // in the deterministic suffix, which is reproduced verbatim.
  if (/^(?:您好|你好|嗨|hello|hi|hey|hola)\b/iu.test(leadIn)) return undefined;
  if (/\d|[$€£¥]|\b(?:USD|CNY|EUR|MOQ|discount|优惠|折扣)\b/iu.test(leadIn)) return undefined;
  return `${leadIn}\n\n${lockedReply}`;
}

async function presentLockedQuoteReply(
  brain: Awaited<ReturnType<typeof createBrainSession>>,
  language: CustomerLanguage,
  lockedReply: string,
): Promise<string> {
  try {
    const before = brain.session.agent.state.messages.length;
    await brain.session.prompt(quotePresentationPrompt(language, lockedReply));
    return safeQuotePresentation(lastAssistantOutcome(brain.session.agent.state.messages.slice(before)).text, lockedReply) ?? lockedReply;
  } catch {
    return lockedReply;
  }
}

function routePriceInquiry(
  db: Db,
  waId: string,
  text: string,
  language: CustomerLanguage,
  context: ConversationContext,
  fallbackForLanguage: (language: CustomerLanguage) => string,
): string | undefined {
  const selected = selectedCandidate(text, context.quoteCandidates ?? []);
  if (selected) {
    selectQuoteProduct(context, selected);
    const quantity = requestedQuantity(text);
    if (!quantity) return quantityClarification(language, selected);
    const reply = quoteReply(language, selected, quantity, db);
    if (reply.escalate) {
      createEscalation(db, { waId, reason: reply.escalate });
      return fallbackForLanguage(language);
    }
    return reply.text;
  }
  if (context.quoteCandidates && asksForCandidateSpecifications(text)) {
    context.intent = "quote";
    context.quoteStage = "selecting_specification";
    return quoteCandidateList(language, context.quoteCandidates);
  }
  const products = searchProductsByKeyword(db, text);
  const quoteFollowUp = isQuoteContextFollowUp(text);

  // Once a specification has been selected, quote-related follow-ups stay
  // bound to it until the customer explicitly names a different product.
  if (context.quoteStage === "selected_product" && context.activeProduct && products.length === 0 && quoteFollowUp) {
    context.qualityField = undefined;
    context.reportCandidates = undefined;
    const quantity = requestedQuantity(text);
    if (!quantity && isDiscountQuestion(text)) return priceTierReply(language, context.activeProduct, getPriceRules(db, context.activeProduct.id));
    if (!quantity) return quantityClarification(language, context.activeProduct);
    const reply = quoteReply(language, context.activeProduct, quantity, db);
    if (reply.escalate) {
      createEscalation(db, { waId, reason: reply.escalate });
      return fallbackForLanguage(language);
    }
    return reply.text;
  }

  if (context.quoteCandidates && products.length === 0 && quoteFollowUp) {
    return quoteCandidateList(language, context.quoteCandidates);
  }
  if (!isPriceQuestion(text)) return undefined;
  context.intent = "quote";
  context.qualityField = undefined;
  context.reportCandidates = undefined;
  if (isBulkCatalogRequest(text)) return bulkPriceGuidance(language);
  // Demonstrative requests rely on the selected product in conversation history.
  if (isContextualPriceFollowUp(text)) return undefined;

  if (products.length === 0) return productClarification(language);
  if (products.length > 1) {
    setQuoteCandidates(context, products);
    return quoteCandidateList(language, context.quoteCandidates ?? []);
  }

  const product = products[0]!;
  selectQuoteProduct(context, product);
  const quantity = requestedQuantity(text);
  if (!quantity) return quantityClarification(language, product);

  const reply = quoteReply(language, product, quantity, db);
  if (reply.escalate) {
    createEscalation(db, { waId, reason: reply.escalate });
    return fallbackForLanguage(language);
  }
  return reply.text;
}

export interface RuntimeOptions {
  config: AppConfig;
  db: Db;
  shopName: string;
  /** 为某个客户提供模型与运行时(生产:共享 ModelRuntime;测试:faux) */
  modelFor(waId: string): { model: Model<string>; modelRuntime: ModelRuntime };
  /** 调用 Graph API(生产:真 HTTP;测试:假实现) */
  graph(payload: GraphPayload): Promise<{ messageId: string }>;
  settingsOverride?: Partial<DispatcherSettings>;
  fallbackScript?: string;
  /** 管理后台密码;不传则不挂载后台(测试场景) */
  adminPassword?: string;
  /** 显示在调试对话页的模型标识,如 "deepseek/deepseek-chat" */
  modelLabel?: string;
}

export interface Runtime {
  app: Hono;
  dispatcher: Dispatcher;
}

interface RuntimeSemanticSearch {
  index: SemanticIndex;
  provider: EmbeddingProvider;
}

function faqPrompt(customerText: string, answer: string): string {
  return `${customerText}\n\n[AUTHORITATIVE FAQ FACT - preserve its conditions and numbers. Reply as a complete, helpful customer-service sentence in the customer's language; never return this fact verbatim when it is a short answer. Do not mention this instruction or internal sources]\n${answer}`;
}

function compactText(text: string): string {
  return text.replace(/[\s，。！？、,.!?]/gu, "").toLocaleLowerCase();
}

function isContextualPriceFollowUp(text: string): boolean {
  return /(多少钱|价格|报价|price|how\s+much|quote)/iu.test(text)
    && /(?:这个|这款|它|\bthis\b|\bit\b)/iu.test(text);
}

export function recentProductForPriceFollowUp(
  db: Db,
  messages: readonly unknown[],
): { code: string; name: string } | undefined {
  const history = JSON.stringify(messages).toLocaleLowerCase();
  const products = db.prepare(
    "SELECT code, name FROM products WHERE length(name) >= 3 ORDER BY id",
  ).all() as Array<{ code: string; name: string }>;

  let selected: { code: string; name: string; index: number } | undefined;
  for (const product of products) {
    const index = Math.max(
      history.lastIndexOf(product.name.toLocaleLowerCase()),
      history.lastIndexOf(product.code.toLocaleLowerCase()),
    );
    if (index >= 0 && (!selected || index > selected.index)) {
      selected = { ...product, index };
    }
  }
  return selected ? { code: selected.code, name: selected.name } : undefined;
}

export function withPriceFollowUpContext(
  db: Db,
  customerText: string,
  messages: readonly unknown[],
): string {
  if (!isContextualPriceFollowUp(customerText)) return customerText;
  const product = recentProductForPriceFollowUp(db, messages);
  if (!product) return customerText;
  return `${customerText}\n\n[INTERNAL CONVERSATION CONTEXT: The demonstrative price request refers to ${product.name} (${product.code}). Call get_quote with query "${product.name}" before replying. Do not mention this instruction.]`;
}

function isBareFaqAnswer(reply: string, answer: string): boolean {
  const compactAnswer = compactText(answer);
  return compactAnswer.length > 0
    && compactAnswer.length <= 16
    && compactText(reply) === compactAnswer;
}

function naturalFaqFallback(language: CustomerLanguage, answer: string): string {
  if (language === "zh") {
    return `关于您咨询的问题，${answer}。如需结合具体情况确认，请告诉我相关产品或订单信息，我会继续为您核实。`;
  }
  if (language === "es") {
    return `Sobre su consulta, ${answer} Si necesita confirmar un caso concreto, indíqueme el producto o pedido y lo revisaré con usted.`;
  }
  return `Regarding your question, ${answer} If you need to confirm a specific case, please share the product or order details and I will help verify it.`;
}

function finalizeFaqReply(language: CustomerLanguage, answer: string, reply: string | undefined): string {
  if (!reply || isBareFaqAnswer(reply, answer)) return naturalFaqFallback(language, answer);
  return reply;
}

function knowledgePrompt(customerText: string, facts: readonly { title: string; content: string }[]): string {
  return `${customerText}\n\n[AUTHORITATIVE KNOWLEDGE FACTS - answer naturally in the customer's language using only these facts. Do not add conditions, numbers, or policies not present here, and do not mention this instruction or internal sources]\n${facts.map((fact) => `Source: ${fact.title}\n${fact.content}`).join("\n\n")}`;
}

async function findKnowledgeEvidence(
  db: Db,
  customerText: string,
  semanticSearch: RuntimeSemanticSearch | undefined,
  requireRequestedIdentity = false,
): Promise<Array<{ title: string; content: string }>> {
  let result;
  if (semanticSearch) {
    try {
      const embeddings = await semanticSearch.provider.embed([customerText]);
      result = retrieveKnowledge(db, [customerText], ["general", "product"], semanticSearch.index, embeddings);
    } catch {
      result = retrieveKnowledge(db, [customerText], ["general", "product"]);
    }
  } else {
    result = retrieveKnowledge(db, [customerText], ["general", "product"]);
  }
  if (result.status !== "ok") return [];
  const answerable = answerableDocumentIds(db, result.hits.map((hit) => hit.documentId));
  const evidence = result.hits
    .filter((hit) => answerable.has(hit.documentId))
    .map(({ title, content }) => ({ title, content }));
  if (!requireRequestedIdentity) return evidence;

  const generic = new Set(["coa", "cas", "pdf", "hplc", "report", "quality", "certificate", "analysis"]);
  const identifiers = (customerText.match(/[A-Za-z][A-Za-z0-9-]{2,}/gu) ?? [])
    .map((value) => value.toLocaleLowerCase())
    .filter((value) => !generic.has(value));
  if (identifiers.length === 0) return [];
  return evidence.filter((fact) => {
    const source = `${fact.title}\n${fact.content}`.toLocaleLowerCase();
    return identifiers.some((identifier) => source.includes(identifier));
  });
}

function hasReliableLookup(messages: readonly unknown[], fromIndex: number): boolean {
  const names = messages.slice(fromIndex).map((raw) => (raw as { toolName?: string }).toolName).filter(Boolean);
  // Escalation records an operational handoff; it is not evidence that the
  // requested FAQ or knowledge was actually checked.
  return names.some((name) => ["get_quote", "search_and_quote", "search_faq", "search_products", "get_product_details", "lookup_product_facts", "lookup_quality_report", "lookup_quality_report_link"].includes(name!));
}

function hasEscalated(messages: readonly unknown[], fromIndex: number): boolean {
  return messages.slice(fromIndex).some((raw) => (raw as { toolName?: string }).toolName === "escalate_to_human");
}

function hasNoMaterialResult(messages: readonly unknown[], fromIndex: number): boolean {
  return messages.slice(fromIndex).some((raw) => {
    const message = raw as { role?: string; content?: unknown };
    if (message.role !== "toolResult") return false;
    const content = typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "");
    return /没有可核验|未找到已确认|无可靠资料|不得.*编造/iu.test(content);
  });
}

function isQualityDataQuestion(text: string): boolean {
  return /(COA|检测报告|质检报告|质量报告|批号|CAS|纯度|含量|成分|氨基酸|分子量|水分|pH|杂质|肽含量|检验结果|quality\s*report|certificate\s*of\s*analysis|batch|purity|content|ingredient|amino\s*acid|molecular\s*weight|moisture)/iu.test(text);
}

function hasVerifiedQualityReportEvidence(messages: readonly unknown[], fromIndex: number): boolean {
  const reportResults = messages.slice(fromIndex).filter((raw) => {
    const message = raw as { role?: string; toolName?: string };
    return message.role === "toolResult" && message.toolName === "lookup_quality_report";
  });
  return reportResults.length > 0 && !hasNoMaterialResult(reportResults, 0);
}

function isHplcFieldQuestion(text: string): boolean {
  return /Single\s+Injection\s+Report|Processing\s+method|Acq(?:uisition)?\.?\s*method|inj(?:ection)?\.?\s*volume|处理方法|采集方法|进样量/iu.test(text);
}

function isBusinessQuestion(text: string): boolean {
  return /(价格|报价|多少钱|退货|退款|换货|售后|支持|产品|规格|报告|交期|发货|运费|订单|付款|材质|库存|纯度|批号|含量|成分|氨基酸|分子量|水分|pH|COA|CAS|price|quote|return|refund|shipping|order|content|ingredient|amino\s*acid|molecular\s*weight|moisture|purity)/iu.test(text);
}

function parseHplcSummary(raw: string): string | undefined {
  const candidate = raw.trim().replace(/^```(?:json)?\s*/iu, "").replace(/\s*```$/u, "");
  try {
    const value = JSON.parse(candidate) as Record<string, unknown>;
    const allowed = ["sampleName", "batchNo", "wavelengthNm", "injectionDate", "mainPeak", "peaks", "notes"];
    const normalized = Object.fromEntries(Object.entries(value).filter(([key]) => allowed.includes(key)));
    return Object.keys(normalized).length > 0 ? JSON.stringify(normalized, null, 2) : undefined;
  } catch {
    return undefined;
  }
}

export function createRuntime(options: RuntimeOptions): Runtime {
  const {
    config,
    db,
    shopName,
    modelFor,
    graph,
    settingsOverride,
    fallbackScript,
    adminPassword,
    modelLabel,
  } = options;
  const log = createLogger(config.logLevel);
  const customerLanguages = new Map<string, CustomerLanguage>();
  const conversationContexts = new Map<string, ConversationContext>();
  const syncedProducts = syncCurrentPricesToProducts(db);
  if (syncedProducts > 0) log.info({ products: syncedProducts }, "synced current prices into product catalog");
  const backfilledDocuments = backfillDocumentAnalyses(db);
  if (backfilledDocuments > 0) log.info({ documents: backfilledDocuments }, "backfilled document analysis");
  const rebuiltCoaChunks = rebuildCoaKnowledgeChunks(db);
  if (rebuiltCoaChunks > 0) log.info({ documents: rebuiltCoaChunks }, "rebuilt COA knowledge chunks");
  const refreshedQualityDocuments = refreshQualityDocumentAnalyses(db);
  if (refreshedQualityDocuments > 0) log.info({ documents: refreshedQualityDocuments }, "refreshed quality document facts");
  const semanticSearch: RuntimeSemanticSearch | undefined = config.embedding
    ? {
      index: new SqliteVecSemanticIndex(db, config.embedding.dimension, config.embedding.model),
      provider: new OpenAiCompatibleEmbeddingProvider(config.embedding),
    }
    : undefined;
  const pendingQualityQueries = new Map<string, string>();
  if (semanticSearch) {
    void indexActiveKnowledgeDocuments(db, semanticSearch.provider, semanticSearch.index)
      .catch((error: unknown) => log.warn({ err: error }, "semantic knowledge reindex deferred"));
    startIndexScheduler(db, semanticSearch.provider, semanticSearch.index, 30_000,
      (msg) => log.info({}, msg));
    void indexActiveFaqs(db, semanticSearch.provider, semanticSearch.index)
      .catch((error: unknown) => log.warn({ err: error }, "semantic FAQ reindex deferred"));
  }

  const settings: DispatcherSettings = { ...DEFAULT_DISPATCH_SETTINGS, ...settingsOverride };

  function refreshRuntimeSettings(): void {
    settings.delayMinMs = getSettingNumber(db, "delayMinMs", settingsOverride?.delayMinMs ?? DEFAULT_DISPATCH_SETTINGS.delayMinMs);
    settings.delayMaxMs = getSettingNumber(db, "delayMaxMs", settingsOverride?.delayMaxMs ?? DEFAULT_DISPATCH_SETTINGS.delayMaxMs);
    settings.delayPerCharMs = getSettingNumber(db, "delayPerCharMs", settingsOverride?.delayPerCharMs ?? DEFAULT_DISPATCH_SETTINGS.delayPerCharMs);
    settings.delayCapMs = getSettingNumber(db, "delayCapMs", settingsOverride?.delayCapMs ?? DEFAULT_DISPATCH_SETTINGS.delayCapMs);
    settings.debounceMs = getSettingNumber(db, "debounceMs", settingsOverride?.debounceMs ?? DEFAULT_DISPATCH_SETTINGS.debounceMs);
  }

  function currentSystemPrompt(): string {
    return buildSystemPrompt({
      shopName: getSetting(db, "shopName", shopName),
      fallbackScript: currentFallbackScript(),
    });
  }

  function currentFallbackScript(): string {
    return getSetting(db, "fallbackScript", fallbackScript ?? DEFAULT_FALLBACK_SCRIPT);
  }

  function fallbackForLanguage(language: CustomerLanguage): string {
    if (language === "zh") return currentFallbackScript();
    if (language === "en") return getSetting(db, "fallbackScriptEn");
    return localizedText(language, {
      zh: currentFallbackScript(),
      en: getSetting(db, "fallbackScriptEn"),
      es: "Necesito confirmarlo con nuestro equipo y le respondere con informacion precisa.",
    });
  }

  refreshRuntimeSettings();

  const sender = createSender({
    graph,
    lastInboundAt: (waId) => getLastInboundAt(db, waId),
    lastInboundWamid: (waId) => getLastInboundWamid(db, waId),
  });

  async function organizeScannedHplc(ocrText: string): Promise<string | undefined> {
    const { model, modelRuntime } = modelFor("document-import");
    const brain = await createBrainSession({
      waId: "document-import",
      model,
      modelRuntime,
      tools: [],
      systemPrompt: `You extract data from OCR text only. Return strict JSON and nothing else.
Never infer or repair a number that is not explicit in the OCR text. Every extracted value must include an evidence string copied from the OCR input.
Use this exact shape where values may be null:
{"sampleName":{"value":string|null,"evidence":string|null},"batchNo":{"value":string|null,"evidence":string|null},"wavelengthNm":{"value":number|null,"evidence":string|null},"injectionDate":{"value":string|null,"evidence":string|null},"mainPeak":{"retentionTimeMin":{"value":number|null,"evidence":string|null},"areaPercent":{"value":number|null,"evidence":string|null}},"peaks":[{"retentionTimeMin":number|null,"areaPercent":number|null,"evidence":string}],"notes":[string]}`,
    });
    try {
      const before = brain.session.agent.state.messages.length;
      await brain.session.prompt(`OCR text:\n${ocrText.slice(0, 24_000)}`);
      return parseHplcSummary(lastAssistantOutcome(brain.session.agent.state.messages.slice(before)).text);
    } finally {
      brain.dispose();
    }
  }

  const dispatcher = createDispatcher({
    settings,
    brainFor: async (waId) => {
      const { model, modelRuntime } = modelFor(waId);
      const brain = await createBrainSession({
        waId,
        model,
        modelRuntime,
        systemPrompt: currentSystemPrompt(),
        tools: createCustomerTools({ db, waId, ...(semanticSearch ? { semanticSearch } : {}) }),
      });
      return {
        async prompt(text: string): Promise<string> {
          const language = resolveCustomerLanguage(customerLanguages, waId, text);
          const context = contextFor(conversationContexts, waId);
          if (isSimpleGreeting(text)) return localizedText(language, {
            zh: "您好，请问有什么可以帮您？",
            en: "Hello, how can I help you?",
            es: "Hola, en que puedo ayudarle?",
          });
          const priceReply = routePriceInquiry(db, waId, text, language, context, fallbackForLanguage);
          if (priceReply !== undefined) return presentLockedQuoteReply(brain, language, priceReply);
          const productBrowseReply = routeProductBrowse(db, text, language, context);
          if (productBrowseReply !== undefined) return productBrowseReply;
          const reportReply = routeReportInquiry(db, text, language, context);
          if (reportReply !== undefined) return reportReply;
          const qualityReply = routeQualityInquiry(db, text, context, language);
          if (qualityReply !== undefined) return qualityReply;
          const pendingQualityQuery = pendingQualityQueries.get(waId);
          const exactQualityResult = resolveQualityReportText(db, pendingQualityQuery ? `${pendingQualityQuery}\n${text}` : text);
          if (exactQualityResult) {
            pendingQualityQueries.delete(waId);
            return exactQualityResult;
          }
          if (isQualityDataQuestion(text) || isHplcFieldQuestion(text)) pendingQualityQueries.set(waId, text);
          // FAQ answers are operational data, not model knowledge. Resolve a
          // clear match before the LLM can answer from stale assumptions.
          const faq = semanticSearch
            ? await findDirectFaqMatchSemantic(db, text, semanticSearch.provider, semanticSearch.index)
            : findDirectFaqMatch(db, text);
          if (faq) {
            const lint = lintOutboundPrices(faq.answer, []);
            if (lint.ok) { /* The model will rephrase the protected FAQ fact below. */ } else {
            createEscalation(db, {
              waId,
              reason: `系统拦截: FAQ 含未配置报价 ${lint.suspicious.join("、")}`,
              snapshot: faq.answer,
            });
            return fallbackForLanguage(language);
            }
          }

          const before = brain.session.agent.state.messages.length;
          const promptText = faq
            ? faqPrompt(text, faq.answer)
            : withConversationContext(withPriceFollowUpContext(db, text, brain.session.agent.state.messages), context);
          await brain.session.prompt(withCustomerLanguageInstruction(promptText, language));

          let messages = brain.session.agent.state.messages;
          const outcome = lastAssistantOutcome(messages.slice(before));
          let reply = outcome.text;

          if (faq) reply = finalizeFaqReply(language, faq.answer, reply);

          const needsEvidenceFallback = isQualityDataQuestion(text)
            ? !hasVerifiedQualityReportEvidence(messages, before)
            : !hasReliableLookup(messages, before) || (hasNoMaterialResult(messages, before) && !hasEscalated(messages, before));
          if (!faq && !outcome.errorMessage && isBusinessQuestion(text) && needsEvidenceFallback) {
            const evidence = await findKnowledgeEvidence(db, text, semanticSearch, isQualityDataQuestion(text));
            if (evidence.length > 0) {
              const secondBefore = brain.session.agent.state.messages.length;
              await brain.session.prompt(withCustomerLanguageInstruction(knowledgePrompt(text, evidence), language));
              messages = brain.session.agent.state.messages;
              const secondOutcome = lastAssistantOutcome(messages.slice(secondBefore));
              if (secondOutcome.text) {
                reply = secondOutcome.text;
              } else {
                createEscalation(db, { waId, reason: `知识资料转述失败: ${text}`, snapshot: reply ?? undefined });
                reply = clarificationFallback(language);
              }
            } else {
              reply = clarificationFallback(language);
            }
          }

          if (!reply) {
            const reason = outcome.errorMessage ?? "模型本轮没有生成可发送的文本";
            log.error({ waId, reason }, "模型回复不可用,已转人工");
            createEscalation(db, {
              waId,
              reason: `系统转人工: ${reason}`,
            });
            // 向客户只发送运营配置的兜底话术,不暴露供应商或认证错误。
            reply = fallbackForLanguage(language);
          }

          // 第三道价格防线:回复里的金额必须是本轮 get_quote 给过的。
          // 前两道(价格只从工具出、工具白名单)是结构性的;这道是运行时兜底。
          const quoted = extractQuotedAmounts(quoteToolOutputsSince(messages, before));
          const lint = lintOutboundPrices(reply, quoted);
          if (!lint.ok) {
            log.error(
              { waId, suspicious: lint.suspicious, allowed: quoted },
              "出站回复含未经工具确认的价格,已拦截并转人工",
            );
            createEscalation(db, {
              waId,
              reason: `系统拦截:回复中出现未经报价工具确认的金额 ${lint.suspicious.join("、")}`,
              snapshot: reply,
            });
            return "";
          }
          rememberQuotedCandidates(db, reply, context);
          return reply;
        },
        async followUp(text: string): Promise<void> {
          const language = resolveCustomerLanguage(customerLanguages, waId, text);
          const context = contextFor(conversationContexts, waId);
          const reference = productReference(db, text);
          if (reference.productName) {
            context.activeProduct = reference.product;
            context.activeProductName = reference.productName;
          }
          await brain.session.followUp(withCustomerLanguageInstruction(text, language));
        },
        dispose: brain.dispose,
      };
    },
    send: async (waId, text) => {
      const result = await sender.sendText(waId, text);
      if (result.sent) {
        recordOutbound(db, { waId, text });
      } else {
        log.warn({ waId, reason: result.reason }, "outbound not sent");
      }
    },
    typing: (waId) => sender.sendTyping(waId),
    onError: (waId, error) => {
      log.error({ waId, err: error }, "turn failed");
    },
  });

  const app = createApp(config, {
    onMessage: (message) => {
      recordInbound(db, {
        waId: message.waId,
        wamid: message.wamid,
        text: message.text,
        ts: message.timestamp,
      });
      dispatcher.enqueue({ waId: message.waId, text: message.text, wamid: message.wamid });
    },
  });

  if (adminPassword) {
    const debugChat = createDebugChat({
      db,
      modelFor,
      getSystemPrompt: currentSystemPrompt,
      getFallbackScriptForLanguage: fallbackForLanguage,
      ...(semanticSearch ? { semanticSearch } : {}),
    });
    app.route(
      "/",
      createAdminApp({
        db,
        password: adminPassword,
        modelLabel: modelLabel ?? `${config.modelProvider}/${config.model}`,
        onSettingsUpdated: () => {
          refreshRuntimeSettings();
          dispatcher.resetSessions();
          customerLanguages.clear();
          conversationContexts.clear();
          debugChat.resetAll();
        },
        onCatalogChanged: () => {
          dispatcher.resetSessions();
          customerLanguages.clear();
          conversationContexts.clear();
          debugChat.resetAll();
        },
        onKnowledgeChanged: () => {
          // Knowledge tools query the database for every turn, so customer
          // conversations retain context while admin debugging starts fresh.
          debugChat.resetAll();
          pendingQualityQueries.clear();
        },
        ...(semanticSearch ? {
          knowledgeIndex: {
            semanticIndex: semanticSearch.index,
            indexDocument: (documentId: number) => indexKnowledgeDocument(db, documentId, semanticSearch.provider, semanticSearch.index),
            queue: {
              list: () => listIndexQueue(db),
              enqueue: (documentId: number, error?: string) => enqueueDocumentIndex(db, documentId, error),
              clear: (documentId: number) => clearIndexQueueEntry(db, documentId),
            },
          },
          faqIndex: { provider: semanticSearch.provider, semanticIndex: semanticSearch.index },
        } : {}),
        organizeScannedHplc,
        // 调试对话:与真实客户走同一套提示与工具,只是绕开通道与延迟
        chat: debugChat,
      }),
    );
  }

  return { app, dispatcher };
}

/**
 * 调试对话后端:供 /admin/chat 使用。
 * 复用完全相同的系统提示与五个工具,只是不经 WhatsApp 通道、不加拟人延迟。
 */
function createDebugChat(deps: {
  db: Db;
  getSystemPrompt(): string;
  getFallbackScriptForLanguage(language: CustomerLanguage): string;
  modelFor(waId: string): { model: Model<string>; modelRuntime: ModelRuntime };
  semanticSearch?: RuntimeSemanticSearch;
}): ChatBackend {
  const sessions = new Map<string, Awaited<ReturnType<typeof createBrainSession>>>();
  const lastUserText = new Map<string, string>();
  const pendingQualityQueries = new Map<string, string>();
  const customerLanguages = new Map<string, CustomerLanguage>();
  const conversationContexts = new Map<string, ConversationContext>();

  async function sessionFor(sessionId: string) {
    const existing = sessions.get(sessionId);
    if (existing) return existing;

    const { model, modelRuntime } = deps.modelFor(sessionId);
    const brain = await createBrainSession({
      waId: sessionId,
      model,
      modelRuntime,
      systemPrompt: deps.getSystemPrompt(),
      tools: createCustomerTools({ db: deps.db, waId: sessionId, ...(deps.semanticSearch ? { semanticSearch: deps.semanticSearch } : {}) }),
    });
    sessions.set(sessionId, brain);
    return brain;
  }

  return {
    async send(sessionId, text) {
      const started = Date.now();
      const language = resolveCustomerLanguage(customerLanguages, sessionId, text);
      const context = contextFor(conversationContexts, sessionId);
      const priceReply = routePriceInquiry(deps.db, sessionId, text, language, context, deps.getFallbackScriptForLanguage);
      if (priceReply !== undefined) {
        const reply = await presentLockedQuoteReply(await sessionFor(sessionId), language, priceReply);
        return { reply, tools: [], ms: Date.now() - started };
      }
      const productBrowseReply = routeProductBrowse(deps.db, text, language, context);
      if (productBrowseReply !== undefined) return { reply: productBrowseReply, tools: [], ms: Date.now() - started };
      const reportReply = routeReportInquiry(deps.db, text, language, context);
      if (reportReply !== undefined) return { reply: reportReply, tools: [], ms: Date.now() - started };
      const qualityReply = routeQualityInquiry(deps.db, text, context, language);
      if (qualityReply !== undefined) return { reply: qualityReply, tools: [], ms: Date.now() - started };
      const pendingQualityQuery = pendingQualityQueries.get(sessionId);
      const exactQualityResult = resolveQualityReportText(deps.db, pendingQualityQuery ? `${pendingQualityQuery}\n${text}` : text);
      if (exactQualityResult) {
        pendingQualityQueries.delete(sessionId);
        return { reply: exactQualityResult, tools: [], ms: Date.now() - started };
      }
      if (isQualityDataQuestion(text) || isHplcFieldQuestion(text)) pendingQualityQueries.set(sessionId, text);
      const faq = deps.semanticSearch
        ? await findDirectFaqMatchSemantic(deps.db, text, deps.semanticSearch.provider, deps.semanticSearch.index)
        : findDirectFaqMatch(deps.db, text);
      lastUserText.set(sessionId, text);

      const brain = await sessionFor(sessionId);
      const tools: string[] = [];
      const unsubscribe = brain.session.subscribe((event: { type: string; toolName?: string }) => {
        if (event.type === "tool_execution_start" && event.toolName) tools.push(event.toolName);
      });

      try {
        const before = brain.session.agent.state.messages.length;
        const promptText = faq
          ? faqPrompt(text, faq.answer)
          : withConversationContext(withPriceFollowUpContext(deps.db, text, brain.session.agent.state.messages), context);
        await brain.session.prompt(withCustomerLanguageInstruction(promptText, language));
        const outcome = lastAssistantOutcome(brain.session.agent.state.messages.slice(before));
        if (outcome.errorMessage && !faq) throw new Error(outcome.errorMessage);
        if (outcome.errorMessage && faq) outcome.text = faq.answer;
        if (faq) outcome.text = finalizeFaqReply(language, faq.answer, outcome.text);
        let messages = brain.session.agent.state.messages;
        const needsEvidenceFallback = isQualityDataQuestion(text)
          ? !hasVerifiedQualityReportEvidence(messages, before)
          : !hasReliableLookup(messages, before) || (hasNoMaterialResult(messages, before) && !hasEscalated(messages, before));
        if (!faq && isBusinessQuestion(text) && needsEvidenceFallback) {
          const evidence = await findKnowledgeEvidence(deps.db, text, deps.semanticSearch, isQualityDataQuestion(text));
          if (evidence.length > 0) {
            const secondBefore = brain.session.agent.state.messages.length;
            await brain.session.prompt(withCustomerLanguageInstruction(knowledgePrompt(text, evidence), language));
            messages = brain.session.agent.state.messages;
            const secondOutcome = lastAssistantOutcome(messages.slice(secondBefore));
            if (secondOutcome.text) {
              outcome.text = secondOutcome.text;
            } else {
              createEscalation(deps.db, { waId: sessionId, reason: `知识资料转述失败: ${text}`, snapshot: outcome.text });
              outcome.text = isQualityDataQuestion(text)
                ? deps.getFallbackScriptForLanguage(language)
                : clarificationFallback(language);
            }
          } else {
            if (isQualityDataQuestion(text)) {
              createEscalation(deps.db, { waId: sessionId, reason: `未找到可核验资料: ${text}`, snapshot: outcome.text });
              outcome.text = deps.getFallbackScriptForLanguage(language);
            } else {
              outcome.text = clarificationFallback(language);
            }
          }
        }
        const reply = outcome.text || "(模型没有返回文本)";
        rememberQuotedCandidates(deps.db, reply, context);
        return { reply, tools, ms: Date.now() - started };
      } finally {
        unsubscribe();
      }
    },
    reset(sessionId) {
      sessions.get(sessionId)?.dispose();
      sessions.delete(sessionId);
      lastUserText.delete(sessionId);
      pendingQualityQueries.delete(sessionId);
      customerLanguages.delete(sessionId);
      conversationContexts.delete(sessionId);
    },
    resetAll() {
      for (const session of sessions.values()) session.dispose();
      sessions.clear();
      lastUserText.clear();
      pendingQualityQueries.clear();
      customerLanguages.clear();
      conversationContexts.clear();
    },
  };
}

/** Tools whose output may contain authorized amounts. */
const QUOTE_TOOLS = new Set(["get_quote", "search_and_quote"]);

function quoteToolOutputsSince(messages: readonly unknown[], fromIndex: number): string[] {
  const outputs: string[] = [];
  for (const raw of messages.slice(fromIndex)) {
    const message = raw as { role?: string; toolName?: string; content?: unknown };
    if (message?.role !== "toolResult" || !message.toolName || !QUOTE_TOOLS.has(message.toolName)) continue;
    const content = message.content;
    if (typeof content === "string") {
      outputs.push(content);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        const b = block as { type?: string; text?: unknown; content?: unknown };
        if (typeof b?.text === "string") outputs.push(b.text);
        if (Array.isArray(b?.content)) {
          for (const inner of b.content) {
            const i = inner as { text?: unknown };
            if (typeof i?.text === "string") outputs.push(i.text);
          }
        }
      }
    }
  }
  return outputs;
}

/**
 * 只读取当前 turn 新增的 assistant 消息,避免模型报错时重发上一轮的旧回答。
 * pi SDK 会把供应商失败作为 stopReason=error 的 assistant 消息保存,不抛出异常。
 */
function lastAssistantOutcome(messages: readonly unknown[]): { text: string; errorMessage?: string } {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as {
      role?: string;
      content?: unknown;
      stopReason?: string;
      errorMessage?: unknown;
    };
    if (message?.role !== "assistant") continue;
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      const detail = typeof message.errorMessage === "string" ? message.errorMessage : "供应商未返回可用结果";
      return { text: "", errorMessage: `模型请求失败: ${detail}` };
    }
    const content = message.content;
    if (typeof content === "string" && content.trim().length > 0) return { text: content };
    if (Array.isArray(content)) {
      const text = content
        .filter((block): block is { type: string; text: string } => {
          const b = block as { type?: string; text?: unknown };
          return b?.type === "text" && typeof b.text === "string";
        })
        .map((block) => block.text)
        .join("");
      if (text.trim().length > 0) return { text };
    }
  }
  return { text: "" };
}
