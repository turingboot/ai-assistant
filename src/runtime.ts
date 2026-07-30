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
import type { Database } from "./db/database.js";
import { createBrainSession } from "./brain/agent.js";
import { createCustomerTools } from "./brain/tools/index.js";
import { buildSystemPrompt } from "./brain/prompt.js";
import { createDispatcher, type Dispatcher, type DispatcherSettings } from "./dispatch/dispatcher.js";
import { extractAuthorizedShippingPolicyAmounts, extractQuotedAmounts, lintOutboundPrices } from "./dispatch/priceLint.js";
import { createSender, type GraphPayload } from "./channel/sender.js";
import {
  getLastInboundAt,
  getLastInboundWamid,
  getCompletedConversationHistory,
  CONTEXT_MESSAGE_LIMIT,
  recordInbound,
  recordOutbound,
} from "./domain/postgres/conversations.js";
import { createEscalation } from "./domain/postgres/escalations.js";
import { indexActiveFaqs } from "./domain/postgres/faqs.js";
import { getProductByCode, indexActiveProducts, indexProduct } from "./domain/postgres/products.js";
import { getSetting, getSettingNumber } from "./domain/postgres/settings.js";
import { OpenAiCompatibleEmbeddingProvider, type EmbeddingProvider } from "./domain/embeddings.js";
import { PgVectorSemanticIndex, type AsyncSemanticIndex } from "./domain/postgres/semanticIndex.js";
import { syncCurrentPricesToProducts } from "./domain/postgres/priceVersions.js";
import { backfillDocumentAnalyses, refreshQualityDocumentAnalyses } from "./domain/postgres/documentFacts.js";
import {
  rebuildCoaKnowledgeChunks,
  indexActiveKnowledgeDocuments,
  indexKnowledgeDocument,
  enqueueDocumentIndex,
  listIndexQueue,
  clearIndexQueueEntry,
  startIndexScheduler,
} from "./domain/postgres/knowledge.js";

export const DEFAULT_DISPATCH_SETTINGS: DispatcherSettings = {
  debounceMs: 2500,
  maxConcurrentTurns: 5,
  delayMinMs: 2000,
  delayMaxMs: 6000,
  delayPerCharMs: 20,
  delayCapMs: 15000,
};

export interface RuntimeOptions {
  config: AppConfig;
  db: Database;
  shopName: string;
  modelFor(waId: string): { model: Model<string>; modelRuntime: ModelRuntime };
  graph(payload: GraphPayload): Promise<{ messageId: string }>;
  settingsOverride?: Partial<DispatcherSettings>;
  adminPassword?: string;
  modelLabel?: string;
}

export interface Runtime {
  app: Hono;
  dispatcher: Dispatcher;
}

interface RuntimeSemanticSearch {
  index: AsyncSemanticIndex;
  provider: EmbeddingProvider;
}

export async function createRuntime(options: RuntimeOptions): Promise<Runtime> {
  const {
    config,
    db,
    shopName,
    modelFor,
    graph,
    settingsOverride,
    adminPassword,
    modelLabel,
  } = options;
  const log = createLogger(config.logLevel);

  const syncedProducts = await syncCurrentPricesToProducts(db);
  if (syncedProducts > 0) log.info({ products: syncedProducts }, "synced current prices into product catalog");
  const backfilledDocuments = await backfillDocumentAnalyses(db);
  if (backfilledDocuments > 0) log.info({ documents: backfilledDocuments }, "backfilled document analysis");
  const rebuiltCoaChunks = await rebuildCoaKnowledgeChunks(db);
  if (rebuiltCoaChunks > 0) log.info({ documents: rebuiltCoaChunks }, "rebuilt COA knowledge chunks");
  const refreshedQualityDocuments = await refreshQualityDocumentAnalyses(db);
  if (refreshedQualityDocuments > 0) log.info({ documents: refreshedQualityDocuments }, "refreshed quality document facts");

  const semanticSearch: RuntimeSemanticSearch | undefined = config.embedding
    ? {
      index: new PgVectorSemanticIndex(db, config.embedding.dimension, config.embedding.model),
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
    void indexActiveProducts(db, semanticSearch.provider, semanticSearch.index)
      .catch((error: unknown) => log.warn({ err: error }, "semantic product reindex deferred"));
  }

  const settings: DispatcherSettings = { ...DEFAULT_DISPATCH_SETTINGS, ...settingsOverride };

  async function refreshRuntimeSettings(): Promise<void> {
    settings.delayMinMs = await getSettingNumber(db, "delayMinMs", settingsOverride?.delayMinMs ?? DEFAULT_DISPATCH_SETTINGS.delayMinMs);
    settings.delayMaxMs = await getSettingNumber(db, "delayMaxMs", settingsOverride?.delayMaxMs ?? DEFAULT_DISPATCH_SETTINGS.delayMaxMs);
    settings.delayPerCharMs = await getSettingNumber(db, "delayPerCharMs", settingsOverride?.delayPerCharMs ?? DEFAULT_DISPATCH_SETTINGS.delayPerCharMs);
    settings.delayCapMs = await getSettingNumber(db, "delayCapMs", settingsOverride?.delayCapMs ?? DEFAULT_DISPATCH_SETTINGS.delayCapMs);
    settings.debounceMs = await getSettingNumber(db, "debounceMs", settingsOverride?.debounceMs ?? DEFAULT_DISPATCH_SETTINGS.debounceMs);
  }

  async function currentSystemPrompt(): Promise<string> {
    const replyStrategy = (await getSetting(db, "replyStrategy")).trim();
    const multiTurnStrategy = (await getSetting(db, "multiTurnStrategy")).trim();
    return buildSystemPrompt({
      shopName: await getSetting(db, "shopName", shopName),
      ...(replyStrategy ? { replyStrategyExtra: replyStrategy } : {}),
      ...(multiTurnStrategy ? { multiTurnStrategyExtra: multiTurnStrategy } : {}),
    });
  }

  await refreshRuntimeSettings();

  const sender = createSender({
    graph,
    lastInboundAt: async (waId) => getLastInboundAt(db, waId),
    lastInboundWamid: async (waId) => getLastInboundWamid(db, waId),
  });

  const dispatcher = createDispatcher({
    settings,
    brainFor: async (waId) => {
      const createCustomerBrain = async () => {
        const { model, modelRuntime } = modelFor(waId);
        const initialHistory = await getCompletedConversationHistory(db, waId);
        return createBrainSession({
          waId,
          model,
          modelRuntime,
          systemPrompt: await currentSystemPrompt(),
          tools: createCustomerTools({ db, waId, ...(semanticSearch ? { semanticSearch } : {}) }),
          initialHistory,
        });
      };
      let brain = await createCustomerBrain();
      return {
        async prompt(text: string): Promise<string> {
          // Keep active conversations within the same rolling, original-text
          // boundary used for durable recovery. No model summary is generated.
          if (conversationMessageCount(brain.session.agent.state.messages) >= CONTEXT_MESSAGE_LIMIT) {
            brain.dispose();
            brain = await createCustomerBrain();
          }
          const before = brain.session.agent.state.messages.length;
          await brain.session.prompt(text);

          const outcome = await lastAssistantOutcomeWithEmptyRetry(brain, before);
          const messages = brain.session.agent.state.messages;
          const reply = outcome.text;
          if (!reply) {
            const reason = outcome.errorMessage ?? "模型本轮没有生成可发送的文本";
            log.error({ waId, reason }, "模型回复不可用,已转人工");
            await createEscalation(db, { waId, reason: `系统转人工: ${reason}` });
            return "";
          }

          const allToolOutputs = toolOutputsSince(messages, before);
          const quoted = extractQuotedAmounts(quoteToolOutputsSince(messages, before));
          const allowedAmounts = [...quoted, ...extractAuthorizedShippingPolicyAmounts(allToolOutputs)];
          const lint = lintOutboundPrices(reply, allowedAmounts);
          if (!lint.ok) {
            // Let pi ask the same model to remove an unverified monetary
            // amount. This is a general compliance retry, not a scripted
            // customer reply; the second draft still passes the same lint.
            await brain.session.followUp("Your immediately prior draft contains a monetary amount not returned by get_quote in this turn. Rewrite the answer without any monetary amount. Preserve only supported facts and never mention this correction.");
            const corrected = lastAssistantOutcome(brain.session.agent.state.messages.slice(before)).text;
            if (corrected && lintOutboundPrices(corrected, allowedAmounts).ok) {
              const languageChecked = await ensureLatestMessageLanguage(brain, before, text, corrected);
              if (languageChecked) return languageChecked;
              await createEscalation(db, { waId, reason: "System blocked a reply that remained in the wrong language after correction." });
              return "";
            }
            log.error({ waId, suspicious: lint.suspicious, allowed: allowedAmounts }, "outbound reply retained an unverified price after compliance retry");
            await createEscalation(db, { waId, reason: `系统拦截:回复中出现未经报价工具确认的金额 ${lint.suspicious.join("、")}`, snapshot: reply });
          return "";
          }
          const languageChecked = await ensureLatestMessageLanguage(brain, before, text, reply);
          if (languageChecked) return languageChecked;
          await createEscalation(db, { waId, reason: "System blocked a reply that remained in the wrong language after correction." });
          return "";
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
        await recordOutbound(db, { waId, text });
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
    onMessage: async (message) => {
      await recordInbound(db, {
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
      ...(semanticSearch ? { semanticSearch } : {}),
    });
    app.route(
      "/",
      await createAdminApp({
        db,
        password: adminPassword,
        modelLabel: modelLabel ?? `${config.modelProvider}/${config.model}`,
        onSettingsUpdated: () => {
          void refreshRuntimeSettings().then(() => {
            dispatcher.resetSessions();
            debugChat.resetAll();
          });
        },
        onCatalogChanged: async (changedCodes) => {
          dispatcher.resetSessions();
          debugChat.resetAll();
          if (semanticSearch) {
            if (changedCodes && changedCodes.length > 0) {
              try {
                await Promise.all(changedCodes.map(async (code) => {
                  const product = await getProductByCode(db, code);
                  if (product) await indexProduct(product, semanticSearch.provider, semanticSearch.index);
                }));
              } catch (error) {
                // A committed catalog edit must not become a failed admin
                // request just because the optional embedding provider is down.
                // The database-backed keyword path is already current; retry
                // the complete vector refresh in the background.
                log.warn({ err: error }, "semantic product refresh deferred after catalog edit");
                void indexActiveProducts(db, semanticSearch.provider, semanticSearch.index)
                  .catch((retryError: unknown) => log.warn({ err: retryError }, "semantic product reindex deferred"));
              }
            } else {
              // Imports and bulk catalog operations do not identify every
              // changed SKU. Refresh their vectors in the background so the
              // management request remains responsive.
              void indexActiveProducts(db, semanticSearch.provider, semanticSearch.index)
                .catch((error: unknown) => log.warn({ err: error }, "semantic product reindex deferred"));
            }
          }
        },
        onKnowledgeChanged: () => {
          // Knowledge is queried from PostgreSQL on every tool call. Keeping
          // the pi session preserves customer context across FAQ hot updates.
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
        chat: debugChat,
      }),
    );
  }

  return { app, dispatcher };
}

function createDebugChat(deps: {
  db: Database;
  getSystemPrompt(): Promise<string>;
  modelFor(waId: string): { model: Model<string>; modelRuntime: ModelRuntime };
  semanticSearch?: RuntimeSemanticSearch;
}): ChatBackend {
  const sessions = new Map<string, Awaited<ReturnType<typeof createBrainSession>>>();

  async function sessionFor(sessionId: string) {
    const existing = sessions.get(sessionId);
    if (existing) return existing;

    const { model, modelRuntime } = deps.modelFor(sessionId);
    const brain = await createBrainSession({
      waId: sessionId,
      model,
      modelRuntime,
      systemPrompt: await deps.getSystemPrompt(),
      tools: createCustomerTools({ db: deps.db, waId: sessionId, ...(deps.semanticSearch ? { semanticSearch: deps.semanticSearch } : {}) }),
    });
    sessions.set(sessionId, brain);
    return brain;
  }

  return {
    async send(sessionId, text) {
      const started = Date.now();
      const brain = await sessionFor(sessionId);
      const tools: string[] = [];
      const unsubscribe = brain.session.subscribe((event: { type: string; toolName?: string }) => {
        if (event.type === "tool_execution_start" && event.toolName) tools.push(event.toolName);
      });

      try {
        const before = brain.session.agent.state.messages.length;
        await brain.session.prompt(text);
        const outcome = await lastAssistantOutcomeWithEmptyRetry(brain, before);
        if (outcome.errorMessage) throw new Error(outcome.errorMessage);
        const messages = brain.session.agent.state.messages;
        let reply = outcome.text || "(模型没有返回文本)";
        const allToolOutputs = toolOutputsSince(messages, before);
        const quoted = extractQuotedAmounts(quoteToolOutputsSince(messages, before));
        const allowedAmounts = [...quoted, ...extractAuthorizedShippingPolicyAmounts(allToolOutputs)];
        const lint = lintOutboundPrices(reply, allowedAmounts);
        if (!lint.ok) {
          await brain.session.followUp("Your immediately prior draft contains a monetary amount not returned by get_quote in this turn. Rewrite the answer without any monetary amount. Preserve only supported facts and never mention this correction.");
          const corrected = lastAssistantOutcome(brain.session.agent.state.messages.slice(before)).text;
          if (corrected && lintOutboundPrices(corrected, allowedAmounts).ok) reply = corrected;
          else {
            await createEscalation(deps.db, {
              waId: sessionId,
              reason: `系统拦截:回复中出现未经报价工具确认的金额 ${lint.suspicious.join("、")}`,
              snapshot: reply,
            });
            reply = `(已拦截:回复中出现未经报价工具确认的金额 ${lint.suspicious.join("、")},已转人工)`;
          }
        }
        const languageChecked = await ensureLatestMessageLanguage(brain, before, text, reply);
        if (languageChecked) reply = languageChecked;
        else {
          await createEscalation(deps.db, {
            waId: sessionId,
            reason: "System blocked a reply that remained in the wrong language after correction.",
            snapshot: reply,
          });
          reply = "";
        }
        return { reply, tools, ms: Date.now() - started };
      } finally {
        unsubscribe();
      }
    },
    reset(sessionId) {
      sessions.get(sessionId)?.dispose();
      sessions.delete(sessionId);
    },
    resetAll() {
      for (const session of sessions.values()) session.dispose();
      sessions.clear();
    },
  };
}

const QUOTE_TOOLS = new Set(["get_quote"]);

function toolOutputsSince(messages: readonly unknown[], fromIndex: number): string[] {
  const outputs: string[] = [];
  for (const raw of messages.slice(fromIndex)) {
    const message = raw as { role?: string; toolName?: string; content?: unknown };
    if (message?.role !== "toolResult" || !message.toolName) continue;
    const content = message.content;
    if (typeof content === "string") {
      outputs.push(`${message.toolName}: ${content}`);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        const b = block as { type?: string; text?: unknown; content?: unknown };
        if (b?.type === "text" && typeof b.text === "string") outputs.push(`${message.toolName}: ${b.text}`);
        else if (typeof b?.content === "string") outputs.push(`${message.toolName}: ${b.content}`);
      }
    }
  }
  return outputs;
}

function quoteToolOutputsSince(messages: readonly unknown[], fromIndex: number): string[] {
  return toolOutputsSince(messages, fromIndex).filter((output) => output.startsWith("get_quote: "));
}

/** Customer/assistant prose is the rolling context boundary; tool chains are not. */
export function conversationMessageCount(messages: readonly unknown[]): number {
  return messages.filter((message) => {
    const entry = message as { role?: unknown; content?: unknown };
    if (entry.role === "user") return true;
    if (entry.role !== "assistant" || !Array.isArray(entry.content)) return false;
    return entry.content.some((block) => (block as { type?: unknown; text?: unknown }).type === "text"
      && typeof (block as { text?: unknown }).text === "string");
  }).length;
}

async function ensureLatestMessageLanguage(
  brain: Awaited<ReturnType<typeof createBrainSession>>,
  fromIndex: number,
  customerText: string,
  reply: string,
): Promise<string | undefined> {
  const customerLanguage = detectCustomerLanguage(customerText);
  if (customerLanguage === "unknown" || detectCustomerLanguage(reply) === customerLanguage) return reply;
  const instructions = customerLanguage === "zh"
    ? [
      "The customer's latest message is Chinese. Rewrite your immediately prior customer reply in Chinese. Do not use a Latin-script language except for necessary product codes or values. Preserve the facts and intent exactly. Do not mention translation, this instruction, or a correction.",
      "Your prior rewrite still used the wrong language. Reply only in Chinese, except necessary product codes and numeric values.",
      "This is the final language check. Output only a Chinese customer reply. Do not use English prose.",
    ]
    : customerLanguage === "es"
    ? [
      "The customer's latest message is Spanish. Rewrite your immediately prior customer reply entirely in Spanish. Do not use English or Chinese prose. Preserve the facts and intent exactly. Do not mention this instruction or a correction.",
      "Your prior rewrite still used the wrong language. Reply only in Spanish, except necessary product codes and numeric values.",
      "This is the final language check. Output only a Spanish customer reply.",
    ]
    : [
      "The customer's latest message is English. Rewrite your immediately prior customer reply entirely in English. Do not use Chinese or Spanish prose. Preserve the facts and intent exactly. Do not mention this instruction or a correction.",
      "Your prior rewrite still used the wrong language. Reply only in English, except necessary product codes and numeric values.",
      "This is the final language check. Output only an English customer reply.",
    ];
  for (const instruction of instructions) {
    await brain.session.followUp(instruction);
    const rewritten = lastAssistantOutcome(brain.session.agent.state.messages.slice(fromIndex)).text;
    if (!rewritten) continue;
    if (detectCustomerLanguage(rewritten) === customerLanguage) return rewritten;
  }
  return undefined;
}

type CustomerLanguage = "zh" | "en" | "es" | "unknown";

function detectCustomerLanguage(text: string): CustomerLanguage {
  if (/\p{Script=Han}/u.test(text)) return "zh";
  const lower = text.toLocaleLowerCase();
  const spanishMarkers = /\b(el|la|los|las|qué|quién|eres|soy|cómo|cuánto|cuál|para|con|por|una|uno|ayuda|precio|gracias)\b|[¿¡ñáéíóúü]/u;
  const englishMarkers = /\b(the|what|who|are|you|how|much|which|for|with|price|help|thanks|your)\b/u;
  const spanish = spanishMarkers.test(lower);
  const english = englishMarkers.test(lower);
  if (spanish && !english) return "es";
  if (english && !spanish) return "en";
  return "unknown";
}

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

async function lastAssistantOutcomeWithEmptyRetry(
  brain: Awaited<ReturnType<typeof createBrainSession>>,
  fromIndex: number,
): Promise<{ text: string; errorMessage?: string; retried: boolean }> {
  const first = lastAssistantOutcome(brain.session.agent.state.messages.slice(fromIndex));
  if (first.text || first.errorMessage) return { ...first, retried: false };

  await brain.session.followUp("Your immediately prior assistant turn produced no customer-visible text. Output only the final customer service reply for the customer's latest message, using exactly the same language as that latest customer message. Do not mention this recovery instruction.");
  const second = lastAssistantOutcome(brain.session.agent.state.messages.slice(fromIndex));
  return { ...second, retried: true };
}
