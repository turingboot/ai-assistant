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
    && /(?:这个|这款|它|this|it)/iu.test(text);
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

function naturalFaqFallback(customerText: string, answer: string): string {
  if (/[\u4e00-\u9fff]/u.test(customerText)) {
    return `关于您咨询的问题，${answer}。如需结合具体情况确认，请告诉我相关产品或订单信息，我会继续为您核实。`;
  }
  if (/[¿¡]|\b(hola|devoluci[oó]n|reembolso|pedido|producto)\b/iu.test(customerText)) {
    return `Sobre su consulta, ${answer} Si necesita confirmar un caso concreto, indíqueme el producto o pedido y lo revisaré con usted.`;
  }
  return `Regarding your question, ${answer} If you need to confirm a specific case, please share the product or order details and I will help verify it.`;
}

function finalizeFaqReply(customerText: string, answer: string, reply: string | undefined): string {
  if (!reply || isBareFaqAnswer(reply, answer)) return naturalFaqFallback(customerText, answer);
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
  return names.some((name) => ["get_quote", "search_and_quote", "search_faq", "search_products", "get_product_details", "lookup_product_facts", "lookup_quality_report", "lookup_quality_report_link", "escalate_to_human"].includes(name!));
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
  const syncedProducts = syncCurrentPricesToProducts(db);
  if (syncedProducts > 0) log.info({ products: syncedProducts }, "synced current prices into product catalog");
  const backfilledDocuments = backfillDocumentAnalyses(db);
  if (backfilledDocuments > 0) log.info({ documents: backfilledDocuments }, "backfilled document analysis");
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
          if (isSimpleGreeting(text)) return "您好，请问有什么可以帮您？";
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
            return currentFallbackScript();
            }
          }

          const before = brain.session.agent.state.messages.length;
          const promptText = faq
            ? faqPrompt(text, faq.answer)
            : withPriceFollowUpContext(db, text, brain.session.agent.state.messages);
          await brain.session.prompt(promptText);

          let messages = brain.session.agent.state.messages;
          const outcome = lastAssistantOutcome(messages.slice(before));
          let reply = outcome.text;

          if (faq) reply = finalizeFaqReply(text, faq.answer, reply);

          const needsEvidenceFallback = isQualityDataQuestion(text)
            ? !hasVerifiedQualityReportEvidence(messages, before)
            : !hasReliableLookup(messages, before) || (hasNoMaterialResult(messages, before) && !hasEscalated(messages, before));
          if (!faq && !outcome.errorMessage && isBusinessQuestion(text) && needsEvidenceFallback) {
            const evidence = await findKnowledgeEvidence(db, text, semanticSearch, isQualityDataQuestion(text));
            if (evidence.length > 0) {
              const secondBefore = brain.session.agent.state.messages.length;
              await brain.session.prompt(knowledgePrompt(text, evidence));
              messages = brain.session.agent.state.messages;
              const secondOutcome = lastAssistantOutcome(messages.slice(secondBefore));
              if (secondOutcome.text) {
                reply = secondOutcome.text;
              } else {
                createEscalation(db, { waId, reason: `知识资料转述失败: ${text}`, snapshot: reply ?? undefined });
                reply = currentFallbackScript();
              }
            } else {
              createEscalation(db, {
                waId,
                reason: `未找到可核验资料: ${text}`,
                snapshot: reply ?? undefined,
              });
              reply = currentFallbackScript();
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
            reply = currentFallbackScript();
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
          return reply;
        },
        async followUp(text: string): Promise<void> {
          await brain.session.followUp(text);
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
      getFallbackScript: currentFallbackScript,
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
          debugChat.resetAll();
        },
        onCatalogChanged: () => {
          dispatcher.resetSessions();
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
  getFallbackScript(): string;
  modelFor(waId: string): { model: Model<string>; modelRuntime: ModelRuntime };
  semanticSearch?: RuntimeSemanticSearch;
}): ChatBackend {
  const sessions = new Map<string, Awaited<ReturnType<typeof createBrainSession>>>();
  const lastUserText = new Map<string, string>();
  const pendingQualityQueries = new Map<string, string>();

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
          : withPriceFollowUpContext(deps.db, text, brain.session.agent.state.messages);
        await brain.session.prompt(promptText);
        const outcome = lastAssistantOutcome(brain.session.agent.state.messages.slice(before));
        if (outcome.errorMessage && !faq) throw new Error(outcome.errorMessage);
        if (outcome.errorMessage && faq) outcome.text = faq.answer;
        if (faq) outcome.text = finalizeFaqReply(text, faq.answer, outcome.text);
        let messages = brain.session.agent.state.messages;
        const needsEvidenceFallback = isQualityDataQuestion(text)
          ? !hasVerifiedQualityReportEvidence(messages, before)
          : !hasReliableLookup(messages, before) || (hasNoMaterialResult(messages, before) && !hasEscalated(messages, before));
        if (!faq && isBusinessQuestion(text) && needsEvidenceFallback) {
          const evidence = await findKnowledgeEvidence(deps.db, text, deps.semanticSearch, isQualityDataQuestion(text));
          if (evidence.length > 0) {
            const secondBefore = brain.session.agent.state.messages.length;
            await brain.session.prompt(knowledgePrompt(text, evidence));
            messages = brain.session.agent.state.messages;
            const secondOutcome = lastAssistantOutcome(messages.slice(secondBefore));
            if (secondOutcome.text) {
              outcome.text = secondOutcome.text;
            } else {
              createEscalation(deps.db, { waId: sessionId, reason: `知识资料转述失败: ${text}`, snapshot: outcome.text });
              outcome.text = deps.getFallbackScript();
            }
          } else {
            createEscalation(deps.db, { waId: sessionId, reason: `未找到可核验资料: ${text}`, snapshot: outcome.text });
            outcome.text = deps.getFallbackScript();
          }
        }
        return { reply: outcome.text || "(模型没有返回文本)", tools, ms: Date.now() - started };
      } finally {
        unsubscribe();
      }
    },
    reset(sessionId) {
      sessions.get(sessionId)?.dispose();
      sessions.delete(sessionId);
      lastUserText.delete(sessionId);
      pendingQualityQueries.delete(sessionId);
    },
    resetAll() {
      for (const session of sessions.values()) session.dispose();
      sessions.clear();
      lastUserText.clear();
      pendingQualityQueries.clear();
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
