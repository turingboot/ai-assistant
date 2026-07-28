/**
 * 运行时接线:通道、调度、agent-core 大脑、发送。
 *
 * 主路径: inbound → dispatcher → brain.session.prompt → tools/skills → reply
 * 软策略(意图/回复/多轮)由 system + skills 控制;本文件只做结构护栏与接线。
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
import { createCustomerTools } from "./brain/tools/index.js";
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
import { indexActiveFaqs } from "./domain/faqs.js";
import { getSetting, getSettingNumber } from "./domain/settings.js";
import { OpenAiCompatibleEmbeddingProvider, type EmbeddingProvider } from "./domain/embeddings.js";
import { SqliteVecSemanticIndex, type SemanticIndex } from "./domain/semanticIndex.js";
import { syncCurrentPricesToProducts } from "./domain/priceVersions.js";
import { backfillDocumentAnalyses, refreshQualityDocumentAnalyses } from "./domain/documentFacts.js";
import {
  rebuildCoaKnowledgeChunks,
  indexActiveKnowledgeDocuments,
  indexKnowledgeDocument,
  enqueueDocumentIndex,
  listIndexQueue,
  clearIndexQueueEntry,
  startIndexScheduler,
} from "./domain/knowledge.js";

export const DEFAULT_DISPATCH_SETTINGS: DispatcherSettings = {
  debounceMs: 2500,
  maxConcurrentTurns: 5,
  delayMinMs: 2000,
  delayMaxMs: 6000,
  delayPerCharMs: 20,
  delayCapMs: 15000,
};

type CustomerLanguage = "zh" | "en" | "es";

function explicitCustomerLanguage(text: string): CustomerLanguage | undefined {
  if (/[\u4e00-\u9fff]/u.test(text)) return "zh";
  if (/[¿¡]|\b(hola|gracias|precio|producto|pedido|env[ií]o)\b/iu.test(text)) return "es";
  if (/\b(hello|hi|thanks?|please|price|pricing|quote|how|what|when|where|why|who|tell|about|this|that|the|and|for|with|product|products|order|shipping|return|refund|need|want|can|could|would|is|are|do|does|send|list|catalog)\b/iu.test(text)) {
    return "en";
  }
  return undefined;
}

/** Lightweight language hint for operational fallbacks only (not intent routing). */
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

function isContextualPriceFollowUp(text: string): boolean {
  return /(多少钱|价格|报价|price|how\s+much|quote)/iu.test(text)
    && /(?:这个|这款|它|\bthis\b|\bit\b)/iu.test(text);
}

/** Optional fact injection for demonstrative price follow-ups (tests + thin context). */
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

export interface RuntimeOptions {
  config: AppConfig;
  db: Db;
  shopName: string;
  modelFor(waId: string): { model: Model<string>; modelRuntime: ModelRuntime };
  graph(payload: GraphPayload): Promise<{ messageId: string }>;
  settingsOverride?: Partial<DispatcherSettings>;
  fallbackScript?: string;
  adminPassword?: string;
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

  function currentFallbackScript(): string {
    return getSetting(db, "fallbackScript", fallbackScript ?? DEFAULT_FALLBACK_SCRIPT);
  }

  function currentSystemPrompt(): string {
    const replyStrategy = getSetting(db, "replyStrategy").trim();
    const multiTurnStrategy = getSetting(db, "multiTurnStrategy").trim();
    return buildSystemPrompt({
      shopName: getSetting(db, "shopName", shopName),
      fallbackScript: currentFallbackScript(),
      ...(replyStrategy ? { replyStrategyExtra: replyStrategy } : {}),
      ...(multiTurnStrategy ? { multiTurnStrategyExtra: multiTurnStrategy } : {}),
    });
  }

  function fallbackForLanguage(language: CustomerLanguage): string {
    if (language === "zh") return currentFallbackScript();
    return getSetting(db, "fallbackScriptEn");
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
          const before = brain.session.agent.state.messages.length;
          await brain.session.prompt(text);

          const messages = brain.session.agent.state.messages;
          const outcome = lastAssistantOutcome(messages.slice(before));
          let reply = outcome.text;

          if (!reply) {
            const reason = outcome.errorMessage ?? "模型本轮没有生成可发送的文本";
            log.error({ waId, reason }, "模型回复不可用,已转人工");
            createEscalation(db, { waId, reason: `系统转人工: ${reason}` });
            reply = fallbackForLanguage(language);
          }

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
          debugChat.resetAll();
        },
        onCatalogChanged: () => {
          dispatcher.resetSessions();
          customerLanguages.clear();
          debugChat.resetAll();
        },
        onKnowledgeChanged: () => {
          debugChat.resetAll();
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
        chat: debugChat,
      }),
    );
  }

  return { app, dispatcher };
}

function createDebugChat(deps: {
  db: Db;
  getSystemPrompt(): string;
  getFallbackScriptForLanguage(language: CustomerLanguage): string;
  modelFor(waId: string): { model: Model<string>; modelRuntime: ModelRuntime };
  semanticSearch?: RuntimeSemanticSearch;
}): ChatBackend {
  const sessions = new Map<string, Awaited<ReturnType<typeof createBrainSession>>>();
  const lastUserText = new Map<string, string>();
  const customerLanguages = new Map<string, CustomerLanguage>();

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
      lastUserText.set(sessionId, text);
      const brain = await sessionFor(sessionId);
      const tools: string[] = [];
      const unsubscribe = brain.session.subscribe((event: { type: string; toolName?: string }) => {
        if (event.type === "tool_execution_start" && event.toolName) tools.push(event.toolName);
      });

      try {
        const before = brain.session.agent.state.messages.length;
        await brain.session.prompt(text);
        const outcome = lastAssistantOutcome(brain.session.agent.state.messages.slice(before));
        if (outcome.errorMessage) throw new Error(outcome.errorMessage);
        const messages = brain.session.agent.state.messages;
        let reply = outcome.text || "(模型没有返回文本)";
        const quoted = extractQuotedAmounts(quoteToolOutputsSince(messages, before));
        const lint = lintOutboundPrices(reply, quoted);
        if (!lint.ok) {
          createEscalation(deps.db, {
            waId: sessionId,
            reason: `系统拦截:回复中出现未经报价工具确认的金额 ${lint.suspicious.join("、")}`,
            snapshot: reply,
          });
          reply = deps.getFallbackScriptForLanguage(resolveCustomerLanguage(customerLanguages, sessionId, text));
        }
        return { reply, tools, ms: Date.now() - started };
      } finally {
        unsubscribe();
      }
    },
    reset(sessionId) {
      sessions.get(sessionId)?.dispose();
      sessions.delete(sessionId);
      lastUserText.delete(sessionId);
      customerLanguages.delete(sessionId);
    },
    resetAll() {
      for (const session of sessions.values()) session.dispose();
      sessions.clear();
      lastUserText.clear();
      customerLanguages.clear();
    },
  };
}

const QUOTE_TOOLS = new Set(["get_quote"]);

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
        if (b?.type === "text" && typeof b.text === "string") outputs.push(b.text);
        else if (typeof b?.content === "string") outputs.push(b.content);
      }
    }
  }
  return outputs;
}

/**
 * 只读取当前 turn 新增的 assistant 消息,避免模型报错时重发上一轮的旧回答。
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
