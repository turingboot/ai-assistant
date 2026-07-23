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
import { findDirectFaqMatch } from "./domain/faqs.js";
import { getSetting, getSettingNumber } from "./domain/settings.js";
import { OpenAiCompatibleEmbeddingProvider, type EmbeddingProvider } from "./domain/embeddings.js";
import { SqliteVecSemanticIndex, type SemanticIndex } from "./domain/semanticIndex.js";
import { backfillDocumentAnalyses } from "./domain/documentFacts.js";
import {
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
  const backfilledDocuments = backfillDocumentAnalyses(db);
  if (backfilledDocuments > 0) log.info({ documents: backfilledDocuments }, "backfilled document analysis");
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
          // FAQ answers are operational data, not model knowledge. Resolve a
          // clear match before the LLM can answer from stale assumptions.
          const faq = findDirectFaqMatch(db, text);
          if (faq) {
            const lint = lintOutboundPrices(faq.answer, []);
            if (lint.ok) return faq.answer;
            createEscalation(db, {
              waId,
              reason: `系统拦截: FAQ 含未配置报价 ${lint.suspicious.join("、")}`,
              snapshot: faq.answer,
            });
            return currentFallbackScript();
          }

          const before = brain.session.agent.state.messages.length;
          await brain.session.prompt(text);

          const messages = brain.session.agent.state.messages;
          const outcome = lastAssistantOutcome(messages.slice(before));
          let reply = outcome.text;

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
    app.route(
      "/",
      createAdminApp({
        db,
        password: adminPassword,
        modelLabel: modelLabel ?? `${config.modelProvider}/${config.model}`,
        onSettingsUpdated: () => {
          refreshRuntimeSettings();
          dispatcher.resetSessions();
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
        } : {}),
        // 调试对话:与真实客户走同一套提示与工具,只是绕开通道与延迟
        chat: createDebugChat({ db, shopName, systemPrompt: currentSystemPrompt(), modelFor, ...(semanticSearch ? { semanticSearch } : {}) }),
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
  shopName: string;
  systemPrompt: string;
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
      systemPrompt: deps.systemPrompt,
      tools: createCustomerTools({ db: deps.db, waId: sessionId, ...(deps.semanticSearch ? { semanticSearch: deps.semanticSearch } : {}) }),
    });
    sessions.set(sessionId, brain);
    return brain;
  }

  return {
    async send(sessionId, text) {
      const started = Date.now();
      const faq = findDirectFaqMatch(deps.db, text);
      if (faq) return { reply: faq.answer, tools: [], ms: Date.now() - started };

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
        return { reply: outcome.text || "(模型没有返回文本)", tools, ms: Date.now() - started };
      } finally {
        unsubscribe();
      }
    },
    reset(sessionId) {
      sessions.get(sessionId)?.dispose();
      sessions.delete(sessionId);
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
