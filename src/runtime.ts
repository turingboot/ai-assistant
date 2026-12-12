/**
 * 运行时接线:通道、调度、agent-core 大脑、发送。
 *
 * 主路径: inbound → dispatcher → brain.session.prompt → tools/skills → reply
 * 软策略(意图/回复/多轮)由 system + skills 控制;本文件只做结构护栏与接线。
 */
import type { Hono } from "hono";
import PQueue from "p-queue";
import type { Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createApp } from "./app.js";
import { createAdminApp } from "./admin/server.js";
import { ProductDescriptionService } from "./admin/productDescriptions.js";
import { createTavilySearchClient } from "./admin/tavily.js";
import type { ChatBackend } from "./admin/chat.js";
import type { AppConfig } from "./config.js";
import { createLogger } from "./log.js";
import type { Database, SqlClient } from "./db/database.js";
import { createBrainSession } from "./brain/agent.js";
import { createCustomerTools } from "./brain/tools/index.js";
import { createCustomerRuntimeExtension } from "./brain/pi/customerRuntimeExtension.js";
import {
  createCustomerTurnRunner,
  sessionRebuildTokenLimit,
  type CustomerTurnRunner,
} from "./brain/turnRunner.js";
export { conversationContextTokens, sessionRebuildTokenLimit } from "./brain/turnRunner.js";
import { listFactTypes } from "./domain/postgres/documentTemplates.js";
import { buildSystemPrompt } from "./brain/prompt.js";
import { createDispatcher, type Dispatcher, type DispatcherSettings } from "./dispatch/dispatcher.js";
import { classifyInboundControl } from "./dispatch/inboundPolicy.js";
import { CUSTOMER_SERVICE_WINDOW_MS, createSender, type GraphPayload } from "./channel/sender.js";
import type { WhatsAppWebBridge } from "./channel/whatsappWeb.js";
import type { NormalizedInboundMessage } from "./channel/types.js";
import type { EvolutionClient } from "./channel/evolution.js";
import { openMetaRecovery } from "./channel/metaRecovery.js";
import { createChannelRouter } from "./channel/router.js";
import {
  getLastInboundAt,
  getLastInboundWamid,
  getCompletedConversationHistory,
  CONTEXT_MESSAGE_LIMIT,
  clampContextMessageLimit,
  listPendingInboundMessages,
  type PendingInboundMessage,
  markInboundExpired,
  markInboundProcessed,
  recordInbound,
} from "./domain/postgres/conversations.js";
import {
  createOutboundJob,
  claimOutboundJob,
  completeOutboundJob,
  countPendingOutboundJobs,
  expireOutboundJob,
  expirePendingJobsForConversation,
  listDueOutboundJobs,
  markOutboundJobFailed,
  type OutboundJob,
} from "./domain/postgres/outboundJobs.js";
import {
  getConversationAutomationState,
  setConversationAutomationState,
} from "./domain/postgres/conversationState.js";
import { getConversationAgentState } from "./domain/postgres/conversationAgentState.js";
import { indexActiveFaqs } from "./domain/postgres/faqs.js";
import { getProductByCode, indexActiveProducts, indexProduct } from "./domain/postgres/products.js";
import { getSetting, getSettingNumber } from "./domain/postgres/settings.js";
import { recordEscalation } from "./domain/postgres/escalations.js";
import { listChannelInstances, upsertChannelInstanceStatus } from "./domain/postgres/channels.js";
import { OpenAiCompatibleEmbeddingProvider, type EmbeddingProvider } from "./domain/embeddings.js";
import { PgVectorSemanticIndex, type AsyncSemanticIndex } from "./domain/postgres/semanticIndex.js";
import {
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
  fallbackModelFor?(waId: string): { model: Model<string>; modelRuntime: ModelRuntime };
  graph(payload: GraphPayload): Promise<{ messageId: string }>;
  evolution?: EvolutionClient;
  whatsappWeb?: WhatsAppWebBridge;
  settingsOverride?: Partial<DispatcherSettings>;
  metaRecoveryDir?: string;
  adminUsername?: string;
  adminPassword?: string;
  modelLabel?: string;
}

export interface Runtime {
  app: Hono;
  dispatcher: Dispatcher;
  shutdown(): void;
  receiveMessage(message: NormalizedInboundMessage): Promise<void>;
}

const OUTBOUND_JOB_POLL_MS = 15_000;
const OUTBOUND_AMBIGUOUS_RETRY_HOLD_MS = CUSTOMER_SERVICE_WINDOW_MS;

class DeferredOutboundError extends Error {
  constructor() {
    super("outbound reply is safely queued but not yet delivered");
    this.name = "DeferredOutboundError";
  }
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
    fallbackModelFor,
    graph,
    evolution,
    whatsappWeb,
    settingsOverride,
    adminUsername,
    adminPassword,
    modelLabel,
  } = options;
  const log = createLogger(config.logLevel);

  const semanticSearch: RuntimeSemanticSearch | undefined = config.embedding
    ? {
      index: new PgVectorSemanticIndex(db, config.embedding.dimension, config.embedding.model),
      provider: new OpenAiCompatibleEmbeddingProvider(config.embedding),
    }
    : undefined;
  let stopIndexing: (() => void) | undefined;
  if (semanticSearch) {
    void indexActiveKnowledgeDocuments(db, semanticSearch.provider, semanticSearch.index)
      .catch((error: unknown) => log.warn({ err: error }, "semantic knowledge reindex deferred"));
    stopIndexing = startIndexScheduler(db, semanticSearch.provider, semanticSearch.index, 30_000,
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

  const metaSender = createSender({
    graph,
    lastInboundAt: async (waId) => getLastInboundAt(db, waId),
    lastInboundWamid: async (waId) => getLastInboundWamid(db, waId),
  });
  const channelRouter = createChannelRouter({ db, meta: metaSender, whatsappWeb, ...(evolution ? { evolution } : {}) });

  const deliveringOutboundJobs = new Set<number>();
  // Generation and delivery have independent limits. A slow provider must
  // neither monopolize model slots nor receive an unbounded burst of replies.
  const deliveryQueue = new PQueue({ concurrency: Math.max(1, settings.maxConcurrentTurns) });
  let stopped = false;

  function retryDelayMs(job: OutboundJob, providerDelay?: number): number {
    if (providerDelay !== undefined) return Math.max(1_000, providerDelay);
    return Math.min(60 * 60_000, 30_000 * (2 ** Math.min(7, job.attemptCount)));
  }

  async function deliverOutboundJob(
    job: OutboundJob,
    options: { ignoreSchedule?: boolean } = {},
  ): Promise<boolean> {
    return deliveryQueue.add(async () => stopped ? false : sendOutboundJob(job, options.ignoreSchedule ?? false));
  }

  async function sendOutboundJob(job: OutboundJob, ignoreSchedule: boolean): Promise<boolean> {
    if (job.status === "sent") return true;
    // An uncommitted STOP may be waiting in the local inbox.
    if (!job.bypassAutomationState && recovery?.hasPending(job.waId)) return false;
    if (deliveringOutboundJobs.has(job.id)) return false;
    deliveringOutboundJobs.add(job.id);
    try {
      const claimed = await claimOutboundJob(db, job.id, { ignoreSchedule });
      if (!claimed) return false;
      const result = await channelRouter.sendText(claimed.waId, claimed.text, {
        bypassAutomationState: claimed.bypassAutomationState,
      });
      if (result.sent) {
        await completeOutboundJob(db, claimed.id, result.messageIds?.[0]);
        return true;
      }

      const reason = result.reason ?? "通道未发送且没有提供原因";
      if (result.code === "customer_window_closed" || result.code === "automation_opted_out") {
        await expireOutboundJob(db, claimed.id, reason);
      } else if (result.code === "partial_send" || result.code === "network_error") {
        // A timeout or partial multi-chunk response is delivery-ambiguous. Do
        // not auto-retry it and risk sending the same customer reply twice.
        await markOutboundJobFailed(db, claimed.id, {
          error: `${reason}；发送结果不确定，已停止自动重试`,
          nextAttemptAt: Date.now() + OUTBOUND_AMBIGUOUS_RETRY_HOLD_MS,
        });
      } else if (result.retryable) {
        await markOutboundJobFailed(db, claimed.id, {
          error: reason,
          nextAttemptAt: Date.now() + retryDelayMs(claimed, result.retryAfterMs),
        });
      } else {
        await expireOutboundJob(db, claimed.id, reason);
      }
      log.warn({
        waId: claimed.waId,
        outboundJobId: claimed.id,
        code: result.code,
        reason,
      }, "outbound job deferred or expired");
      return false;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      await markOutboundJobFailed(db, job.id, {
        error: reason,
        nextAttemptAt: Date.now() + retryDelayMs(job),
      });
      log.error({ waId: job.waId, outboundJobId: job.id, err: error }, "outbound job delivery failed");
      return false;
    } finally {
      deliveringOutboundJobs.delete(job.id);
    }
  }

  async function createAndDeliverOutbound(input: {
    waId: string;
    text: string;
    inboundWamids: readonly string[];
    bypassAutomationState?: boolean;
  }): Promise<boolean> {
    const job = await createOutboundJob(db, input);
    return deliverOutboundJob(job, { ignoreSchedule: true });
  }

  async function pumpDueOutboundJobs(): Promise<void> {
    const jobs = await listDueOutboundJobs(db);
    for (const job of jobs) await deliverOutboundJob(job);
  }

  const dispatcher = createDispatcher({
    settings,
    brainFor: async (waId) => {
      const runner = await createCustomerTurnRunner({
        waId,
        db,
        hasFallback: Boolean(fallbackModelFor),
        createSession: async ({ useFallback, observer }) => {
          const { model, modelRuntime } = useFallback && fallbackModelFor
            ? fallbackModelFor(waId)
            : modelFor(waId);
          // Read per rebuild, not once per process: a back-office change must
          // reach the next session without a restart (FR4).
          const replayLimit = clampContextMessageLimit(
            await getSettingNumber(db, "contextMessageLimit", CONTEXT_MESSAGE_LIMIT),
          );
          const initialHistory = await getCompletedConversationHistory(db, waId, replayLimit);
          const initialState = await getConversationAgentState(db, waId);
          const brain = await createBrainSession({
            waId,
            model,
            modelRuntime,
            systemPrompt: await currentSystemPrompt(),
            // Tool kinds refresh whenever the Pi session is rebuilt. Tool data
            // itself is queried on every execution and is always current.
            tools: createCustomerTools({ db, waId, factKinds: await listFactTypes(db), ...(semanticSearch ? { semanticSearch } : {}) }),
            extensionFactories: [createCustomerRuntimeExtension({ db, waId, observer })],
            initialHistory,
            initialState,
          });
          return { brain, rebuildAtTokens: sessionRebuildTokenLimit(model.contextWindow) };
        },
      });
      return {
        prompt: async (text: string) => (await runner.run(text)).reply,
        followUp: (text: string) => runner.followUp(text),
        dispose: () => runner.dispose(),
      };
    },
    send: async (waId, text, messages) => {
      const inboundWamids = messages
        .map((message) => message.idempotencyKey)
        .filter((key): key is string => Boolean(key));
      if (inboundWamids.length === 0) {
        throw new Error("cannot durably deliver a reply without inbound idempotency keys");
      }
      const delivered = await createAndDeliverOutbound({ waId, text, inboundWamids });
      if (!delivered) throw new DeferredOutboundError();
    },
    typing: (waId) => channelRouter.sendTyping(waId),
    onProcessed: async (messages) => {
      const idempotencyKeys = messages
        .map((message) => message.idempotencyKey)
        .filter((key): key is string => Boolean(key));
      await markInboundProcessed(db, idempotencyKeys);
    },
    onError: (waId, error) => {
      if (error instanceof DeferredOutboundError) {
        log.warn({ waId }, "turn reply retained in the durable outbound queue");
      } else {
        log.error({ waId, err: error }, "turn failed");
      }
    },
  });

  // The customer control and its acknowledgement must commit with the inbound
  // row. Pi processes ordinary conversation only, after the transaction commits.
  async function prepareInbound(
    client: SqlClient,
    message: PendingInboundMessage,
  ): Promise<"dispatch" | OutboundJob | undefined> {
    const { waId, idempotencyKey } = message;
    const control = classifyInboundControl(message.text);
    const expired = Date.now() - message.timestamp > CUSTOMER_SERVICE_WINDOW_MS;
    if (expired && control?.action !== "opt_out") {
      await markInboundExpired(client, [idempotencyKey], "积压入站已超出 24 小时客服窗口");
      return;
    }

    if (control) {
      // Ignore an out-of-order START before touching a newer STOP or its
      // pending acknowledgement. Providers can timestamp both in the same second.
      if (control.action === "resume" && (await getLastInboundAt(client, waId) ?? 0) > message.timestamp) {
        await markInboundExpired(client, [idempotencyKey], "忽略迟到的恢复指令，保留后续会话状态");
        return;
      }
      await expirePendingJobsForConversation(
        client, waId, "客户更新了自动客服状态，取消此前尚未送达的消息",
        { includeControlAcknowledgements: true },
      );
      if (control.action === "opt_out") {
        await setConversationAutomationState(client, waId, "opted_out", "客户明确要求停止自动消息");
      } else if (control.action === "resume") {
        await setConversationAutomationState(client, waId, "active", "客户明确恢复自动客服");
      } else {
        await recordEscalation(client, { waId, reason: `客户明确要求人工客服: ${message.text}` });
      }
      if (expired) {
        await markInboundExpired(client, [idempotencyKey], "退订已生效，确认消息已超出 24 小时客服窗口");
        return;
      }
      return createOutboundJob(client, {
        waId,
        text: control.acknowledgement,
        inboundWamids: [idempotencyKey],
        bypassAutomationState: true,
      });
    }
    const automation = await getConversationAutomationState(client, waId);
    if (automation.state !== "active") {
      await markInboundProcessed(client, [idempotencyKey]);
      return;
    }
    return "dispatch";
  }

  async function handoff(message: PendingInboundMessage | NormalizedInboundMessage): Promise<void> {
    const action = await db.withTransaction(async (client) => {
      if ("wamid" in message && !await recordInbound(client, { ...message, ts: message.timestamp })) return;
      return prepareInbound(client, message);
    });
    if (action === "dispatch") dispatcher.enqueue(message);
    else if (action) await deliverOutboundJob(action, { ignoreSchedule: true });
  }

  const recovery = options.metaRecoveryDir && config.whatsapp.appSecret
    ? await openMetaRecovery(options.metaRecoveryDir, config.whatsapp.appSecret, handoff, log)
    : undefined;
  const receiveMessage = (message: NormalizedInboundMessage) =>
    message.channel === "meta" && recovery ? recovery.accept(message) : handoff(message);

  // Replay the DB snapshot first. Newly recovered disk records must not be
  // picked up by both startup replay and their own post-commit dispatch.
  const pendingInbound = await listPendingInboundMessages(db);
  if (pendingInbound.length) log.warn({ messages: pendingInbound.length }, "replaying unprocessed inbound messages");
  for (const message of pendingInbound) await handoff(message);

  let polling = false;
  async function retryDeliveries(): Promise<void> {
    if (polling) return;
    polling = true;
    try {
      await recovery?.retry();
      await pumpDueOutboundJobs();
    } finally {
      polling = false;
    }
  }

  await retryDeliveries();
  const outboundJobTimer = setInterval(() => {
    void retryDeliveries().catch((error: unknown) => {
      log.error({ err: error }, "delivery scheduler failed");
    });
  }, OUTBOUND_JOB_POLL_MS);
  outboundJobTimer.unref();

  const app = createApp(config, {
    onMessage: receiveMessage,
    onEvolutionStatus: async (instance, state) => {
      evolution?.observeConnectionState?.(state);
      await upsertChannelInstanceStatus(db, { channel: "evolution", accountId: instance, state });
    },
  });

  if (adminPassword) {
    const tavilyKey = process.env.TAVILY_API_KEY?.trim();
    const productDescriptions = tavilyKey
      ? new ProductDescriptionService({
        db,
        search: createTavilySearchClient(tavilyKey),
        modelFor: () => modelFor("admin-product-descriptions"),
        ...(fallbackModelFor ? { fallbackModelFor: () => fallbackModelFor("admin-product-descriptions") } : {}),
        onCatalogChanged: async () => {
          dispatcher.resetSessions();
          debugChat.resetAll();
          if (semanticSearch) await indexActiveProducts(db, semanticSearch.provider, semanticSearch.index);
        },
      })
      : undefined;
    const debugChat = createDebugChat({
      db,
      modelFor,
      ...(fallbackModelFor ? { fallbackModelFor } : {}),
      getSystemPrompt: currentSystemPrompt,
      ...(semanticSearch ? { semanticSearch } : {}),
    });
    if (productDescriptions) await productDescriptions.resumePending();
    app.route(
      "/",
      await createAdminApp({
        db,
        ...(adminUsername ? { username: adminUsername } : {}),
        password: adminPassword,
        modelLabel: modelLabel ?? `${config.modelProvider}/${config.model}`,
        importAssistantModelFor: () => modelFor("admin-import-assistant"),
        channelStatuses: async () => {
          const stored = await listChannelInstances(db);
          const channels: import("./admin/server.js").AdminChannelStatus[] = [{
            channel: "meta",
            accountId: config.whatsapp.phoneNumberId ?? "未配置",
            label: "Meta Cloud API",
            configured: Boolean(config.whatsapp.accessToken && config.whatsapp.phoneNumberId && config.whatsapp.appSecret),
            state: config.whatsapp.accessToken && config.whatsapp.phoneNumberId && config.whatsapp.appSecret
              ? "configured"
              : "incomplete",
          }];
          if (config.evolution) {
            const last = stored.find((entry) => entry.channel === "evolution" && entry.accountId === config.evolution!.instance);
            try {
              const live = await evolution?.connectionStatus();
              const health = evolution?.health?.();
              const durableQueueDepth = await countPendingOutboundJobs(db, {
                channel: "evolution",
                accountId: config.evolution.instance,
              });
              channels.push({
                channel: "evolution",
                accountId: config.evolution.instance,
                label: "Evolution QR",
                configured: Boolean(evolution),
                state: health?.circuitState === "open"
                  ? "circuit_open"
                  : live?.state ?? last?.state ?? "unknown",
                ...(last ? { lastEventAt: last.lastEventAt } : {}),
                ...(health ? {
                  circuitState: health.circuitState,
                  queueDepth: health.queueDepth + durableQueueDepth,
                  ...(health.blockedUntil !== undefined ? { blockedUntil: health.blockedUntil } : {}),
                  ...(health.reason ? { error: health.reason } : {}),
                } : { queueDepth: durableQueueDepth }),
              });
            } catch (error) {
              const health = evolution?.health?.();
              const durableQueueDepth = await countPendingOutboundJobs(db, {
                channel: "evolution",
                accountId: config.evolution.instance,
              });
              channels.push({
                channel: "evolution",
                accountId: config.evolution.instance,
                label: "Evolution QR",
                configured: Boolean(evolution),
                state: "unreachable",
                ...(last ? { lastEventAt: last.lastEventAt } : {}),
                error: error instanceof Error ? error.message : String(error),
                queueDepth: (health?.queueDepth ?? 0) + durableQueueDepth,
                ...(health ? {
                  circuitState: health.circuitState,
                  ...(health.blockedUntil !== undefined ? { blockedUntil: health.blockedUntil } : {}),
                } : {}),
              });
            }
          }
          if (whatsappWeb) {
            channels.push({
              channel: "whatsapp-web",
              accountId: whatsappWeb.accountId,
              label: "WhatsApp Web 本地浏览器",
              configured: true,
              ...whatsappWeb.status(),
            });
          }
          return channels;
        },
        onSettingsUpdated: () => {
          void refreshRuntimeSettings().then(() => {
            dispatcher.resetSessions();
            debugChat.resetAll();
          });
        },
        onConversationReset: (waId) => {
          dispatcher.resetSession(waId);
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
        ...(productDescriptions ? { productDescriptions } : {}),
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

  return {
    app, dispatcher, receiveMessage,
    shutdown() {
      stopped = true;
      clearInterval(outboundJobTimer);
      stopIndexing?.();
      dispatcher.shutdown();
    },
  };
}

function createDebugChat(deps: {
  db: Database;
  getSystemPrompt(): Promise<string>;
  modelFor(waId: string): { model: Model<string>; modelRuntime: ModelRuntime };
  fallbackModelFor?(waId: string): { model: Model<string>; modelRuntime: ModelRuntime };
  semanticSearch?: RuntimeSemanticSearch;
}): ChatBackend {
  const sessions = new Map<string, CustomerTurnRunner>();

  async function sessionFor(sessionId: string): Promise<CustomerTurnRunner> {
    const existing = sessions.get(sessionId);
    if (existing) return existing;

    const runner = await createCustomerTurnRunner({
      waId: sessionId,
      db: deps.db,
      hasFallback: Boolean(deps.fallbackModelFor),
      throwOnModelError: true,
      createSession: async ({ useFallback, observer }) => {
        const { model, modelRuntime } = useFallback && deps.fallbackModelFor
          ? deps.fallbackModelFor(sessionId)
          : deps.modelFor(sessionId);
        const brain = await createBrainSession({
          waId: sessionId,
          model,
          modelRuntime,
          systemPrompt: await deps.getSystemPrompt(),
          tools: createCustomerTools({ db: deps.db, waId: sessionId, ...(deps.semanticSearch ? { semanticSearch: deps.semanticSearch } : {}) }),
          extensionFactories: [createCustomerRuntimeExtension({ db: deps.db, waId: sessionId, observer })],
        });
        return { brain };
      },
    });
    sessions.set(sessionId, runner);
    return runner;
  }

  return {
    async send(sessionId, text) {
      const outcome = await (await sessionFor(sessionId)).run(text);
      return { reply: outcome.reply, tools: outcome.tools.map((tool) => tool.toolName), ms: outcome.ms };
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
