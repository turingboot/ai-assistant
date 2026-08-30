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
import { ProductDescriptionService } from "./admin/productDescriptions.js";
import { createTavilySearchClient } from "./admin/tavily.js";
import type { ChatBackend } from "./admin/chat.js";
import type { AppConfig } from "./config.js";
import { createLogger } from "./log.js";
import type { Database } from "./db/database.js";
import { createBrainSession } from "./brain/agent.js";
import { createCustomerTools } from "./brain/tools/index.js";
import { createCustomerRuntimeExtension } from "./brain/pi/customerRuntimeExtension.js";
import { listFactTypes } from "./domain/postgres/documentTemplates.js";
import { buildSystemPrompt } from "./brain/prompt.js";
import { createDispatcher, type Dispatcher, type DispatcherSettings } from "./dispatch/dispatcher.js";
import { classifyInboundControl } from "./dispatch/inboundPolicy.js";
import { extractAuthorizedShippingPolicyAmounts, extractQuotedAmounts, lintOutboundPrices } from "./dispatch/priceLint.js";
import { CUSTOMER_SERVICE_WINDOW_MS, createSender, type GraphPayload } from "./channel/sender.js";
import type { EvolutionClient } from "./channel/evolution.js";
import { createChannelRouter } from "./channel/router.js";
import {
  getLastInboundAt,
  getLastInboundWamid,
  getCompletedConversationHistory,
  CONTEXT_MESSAGE_LIMIT,
  clampContextMessageLimit,
  sessionRebuildMessageLimit,
  listPendingInboundMessages,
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
  settingsOverride?: Partial<DispatcherSettings>;
  adminUsername?: string;
  adminPassword?: string;
  modelLabel?: string;
}

export interface Runtime {
  app: Hono;
  dispatcher: Dispatcher;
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

  const metaSender = createSender({
    graph,
    lastInboundAt: async (waId) => getLastInboundAt(db, waId),
    lastInboundWamid: async (waId) => getLastInboundWamid(db, waId),
  });
  const channelRouter = createChannelRouter({ db, meta: metaSender, ...(evolution ? { evolution } : {}) });

  const deliveringOutboundJobs = new Set<number>();

  function retryDelayMs(job: OutboundJob, providerDelay?: number): number {
    if (providerDelay !== undefined) return Math.max(1_000, providerDelay);
    return Math.min(60 * 60_000, 30_000 * (2 ** Math.min(7, job.attemptCount)));
  }

  async function deliverOutboundJob(
    job: OutboundJob,
    options: { ignoreSchedule?: boolean } = {},
  ): Promise<boolean> {
    if (job.status === "sent") return true;
    if (deliveringOutboundJobs.has(job.id)) return false;
    deliveringOutboundJobs.add(job.id);
    try {
      const claimed = await claimOutboundJob(db, job.id, {
        ignoreSchedule: options.ignoreSchedule ?? false,
      });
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
      const createCustomerBrain = async (useFallback = false) => {
        const { model, modelRuntime } = useFallback && fallbackModelFor
          ? fallbackModelFor(waId)
          : modelFor(waId);
        // Read per rebuild, not once per process: a back-office change must
        // reach the next session without a restart (FR4).
        const replayLimit = clampContextMessageLimit(
          await getSettingNumber(db, "contextMessageLimit", CONTEXT_MESSAGE_LIMIT),
        );
        const initialHistory = await getCompletedConversationHistory(db, waId, replayLimit);
        const session = await createBrainSession({
          waId,
          model,
          modelRuntime,
          systemPrompt: await currentSystemPrompt(),
          // 与 systemPrompt / replayLimit 同一节奏:每次建/重建会话时查一遍。
          // 不是每轮 —— 后台新增的单据模板要等这个客户的会话被重建或逐出才进
          // 枚举。工具本身每次调用都查库,所以数据是新的,变的只是可选 kind。
          tools: createCustomerTools({ db, waId, factKinds: await listFactTypes(db), ...(semanticSearch ? { semanticSearch } : {}) }),
          extensionFactories: [createCustomerRuntimeExtension({ db, waId })],
          initialHistory,
        });
        return { session, rebuildAt: sessionRebuildMessageLimit(replayLimit) };
      };
      let current = await createCustomerBrain();
      let brain = current.session;
      let restorePrimaryBeforeNextTurn = false;
      return {
        async prompt(text: string): Promise<string> {
          if (restorePrimaryBeforeNextTurn) {
            brain.dispose();
            current = await createCustomerBrain();
            brain = current.session;
            restorePrimaryBeforeNextTurn = false;
          }
          // Recycle the session once live conversation has grown well past the
          // replay window, so accumulated tool chains do not ride along forever.
          // The threshold is derived from the replay window and is always
          // greater than it — were they equal, a freshly rebuilt session would
          // already satisfy its own trigger and rebuild on every single turn.
          if (conversationMessageCount(brain.session.agent.state.messages) >= current.rebuildAt) {
            brain.dispose();
            current = await createCustomerBrain();
            brain = current.session;
          }
          let before = brain.session.agent.state.messages.length;
          let outcome = await promptForOutcome(brain, text, before);
          let usedFallbackThisTurn = false;
          if (!outcome.text && outcome.errorMessage && fallbackModelFor) {
            log.warn({ waId, reason: outcome.errorMessage }, "primary model failed; retrying with fallback model");
            brain.dispose();
            current = await createCustomerBrain(true);
            brain = current.session;
            usedFallbackThisTurn = true;
            // A fallback is strictly one-turn only, including when the
            // fallback provider itself throws. The next turn must rebuild the
            // primary model session and probe it again.
            restorePrimaryBeforeNextTurn = true;
            before = brain.session.agent.state.messages.length;
            outcome = await promptForOutcome(brain, text, before);
          }
          if (isExplicitOrderRequest(text) && !hasToolCallSince(brain.session.agent.state.messages, before, "escalate_to_human")) {
            await runInternalTurn(brain, "MANDATORY WORKFLOW: the latest customer message explicitly requests an order. Call escalate_to_human now before any further reply; do not ask for confirmation again.");
            outcome = await lastAssistantOutcomeWithEmptyRetry(brain, before);
          }
          const messages = brain.session.agent.state.messages;
          let reply = outcome.text;
          if (!reply) {
            const reason = outcome.errorMessage ?? "模型本轮没有生成可发送的文本";
            log.error({
              waId,
              reason,
              assistantTail: brain.session.agent.state.messages
                .slice(Math.max(0, before))
                .map((message) => {
                  const entry = message as { role?: unknown; content?: unknown; stopReason?: unknown; errorMessage?: unknown };
                  return {
                    role: entry.role,
                    stopReason: entry.stopReason,
                    contentType: Array.isArray(entry.content) ? entry.content.map((block) => (block as { type?: unknown }).type) : typeof entry.content,
                    errorMessage: entry.errorMessage,
                  };
                }),
            }, "模型回复不可用");
            if (usedFallbackThisTurn) {
              restorePrimaryBeforeNextTurn = true;
            }
            return safeTemporaryClarification(text);
          }

          const allToolOutputs = toolOutputsSince(messages, before);
          const quoted = extractQuotedAmounts(quoteToolOutputsSince(messages, before));
          const allowedAmounts = [...quoted, ...extractAuthorizedShippingPolicyAmounts(allToolOutputs)];
          const lint = lintOutboundPrices(reply, allowedAmounts);
          if (!lint.ok) {
            const recovered = await recoverBlockedPriceReply(brain, text, before);
            reply = recovered.text;
            if (recovered.usedFallback) {
              log.error({ waId, suspicious: lint.suspicious, allowed: allowedAmounts }, "outbound reply retained an unverified price after compliance retries; sent neutral price failure reply");
            }
          }
          if (isExplicitOrderRequest(text) && !hasToolCallSince(messages, before, "escalate_to_human")) {
            await recordEscalation(db, { waId, reason: `客户明确要求下单: ${text}` });
            reply = finalizeOrderReply(reply);
          }
          // Language selection belongs to the Pi Agent prompt. Do not use a
          // keyword classifier here: it cannot reliably distinguish English,
          // Spanish, Portuguese, French, or other Latin-script languages.
          if (usedFallbackThisTurn) {
            restorePrimaryBeforeNextTurn = true;
          }
          return reply;
        },
        async followUp(text: string): Promise<void> {
          await brain.session.followUp(text);
        },
        // Must dispose whatever session is live now. Capturing `brain.dispose`
        // here would bind the first session forever, so every rebuilt session
        // would leak when the dispatcher's LRU evicts this customer.
        dispose: () => brain.dispose(),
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

  await pumpDueOutboundJobs();
  const pendingInbound = await listPendingInboundMessages(db);
  if (pendingInbound.length > 0) {
    log.warn({ messages: pendingInbound.length }, "replaying unprocessed inbound messages");
    for (const message of pendingInbound) {
      if (Date.now() - message.timestamp > CUSTOMER_SERVICE_WINDOW_MS) {
        await markInboundExpired(db, [message.idempotencyKey], "积压入站已超出 24 小时客服窗口");
        continue;
      }
      const automation = await getConversationAutomationState(db, message.waId);
      if (automation.state !== "active") {
        await markInboundProcessed(db, [message.idempotencyKey]);
        continue;
      }
      dispatcher.enqueue(message);
    }
  }

  const outboundJobTimer = setInterval(() => {
    void pumpDueOutboundJobs().catch((error: unknown) => {
      log.error({ err: error }, "outbound job scheduler failed");
    });
  }, OUTBOUND_JOB_POLL_MS);
  outboundJobTimer.unref();

  const app = createApp(config, {
    onMessage: async (message) => {
      const inserted = await recordInbound(db, {
        waId: message.waId,
        wamid: message.wamid,
        idempotencyKey: message.idempotencyKey,
        channel: message.channel,
        accountId: message.accountId,
        externalUserId: message.externalUserId,
        ...(message.displayPhone ? { displayPhone: message.displayPhone } : {}),
        text: message.text,
        ts: message.timestamp,
      });
      if (!inserted) {
        log.debug({ waId: message.waId, idempotencyKey: message.idempotencyKey }, "duplicate inbound ignored by database");
        return;
      }

      const control = classifyInboundControl(message.text);
      if (control) {
        if (control.action === "opt_out") {
          await setConversationAutomationState(db, message.waId, "opted_out", "客户明确要求停止自动消息");
          await expirePendingJobsForConversation(
            db,
            message.waId,
            "客户已退订，取消此前尚未发送的自动回复",
            { includeControlAcknowledgements: true },
          );
        } else if (control.action === "resume") {
          await expirePendingJobsForConversation(
            db,
            message.waId,
            "客户已恢复自动客服，取消此前尚未送达的状态通知",
            { includeControlAcknowledgements: true },
          );
          await setConversationAutomationState(db, message.waId, "active", "客户明确恢复自动客服");
        } else {
          await expirePendingJobsForConversation(
            db,
            message.waId,
            "客户转人工，取消此前尚未送达的自动消息",
            { includeControlAcknowledgements: true },
          );
          await recordEscalation(db, {
            waId: message.waId,
            reason: `客户明确要求人工客服: ${message.text}`,
          });
        }
        const delivered = await createAndDeliverOutbound({
          waId: message.waId,
          text: control.acknowledgement,
          inboundWamids: [message.idempotencyKey],
          bypassAutomationState: true,
        });
        if (!delivered) {
          log.warn({ waId: message.waId, action: control.action }, "control acknowledgement queued for later delivery");
        }
        return;
      }

      const automation = await getConversationAutomationState(db, message.waId);
      if (automation.state !== "active") {
        // The inbound remains stored and visible to a human operator, but it
        // must not start another automated Agent turn.
        await markInboundProcessed(db, [message.idempotencyKey]);
        log.info({ waId: message.waId, state: automation.state }, "automated reply suppressed by conversation state");
        return;
      }
      dispatcher.enqueue({
        waId: message.waId,
        text: message.text,
        wamid: message.wamid,
        idempotencyKey: message.idempotencyKey,
      });
    },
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

  return { app, dispatcher };
}

function createDebugChat(deps: {
  db: Database;
  getSystemPrompt(): Promise<string>;
  modelFor(waId: string): { model: Model<string>; modelRuntime: ModelRuntime };
  fallbackModelFor?(waId: string): { model: Model<string>; modelRuntime: ModelRuntime };
  semanticSearch?: RuntimeSemanticSearch;
}): ChatBackend {
  const sessions = new Map<string, Awaited<ReturnType<typeof createBrainSession>>>();

  async function sessionFor(sessionId: string, useFallback: boolean) {
    const key = `${sessionId}:${useFallback}`;
    const existing = sessions.get(key);
    if (existing) return existing;

    const { model, modelRuntime } = useFallback && deps.fallbackModelFor
      ? deps.fallbackModelFor(sessionId)
      : deps.modelFor(sessionId);
    const brain = await createBrainSession({
      waId: sessionId,
      model,
      modelRuntime,
      systemPrompt: await deps.getSystemPrompt(),
      tools: createCustomerTools({ db: deps.db, waId: sessionId, ...(deps.semanticSearch ? { semanticSearch: deps.semanticSearch } : {}) }),
      extensionFactories: [createCustomerRuntimeExtension({ db: deps.db, waId: sessionId })],
    });
    sessions.set(key, brain);
    return brain;
  }

  return {
    async send(sessionId, text) {
      const started = Date.now();
      let brain = await sessionFor(sessionId, false);
      let usedFallbackThisTurn = false;
      const tools: string[] = [];
      const unsubscribe = brain.session.subscribe((event: { type: string; toolName?: string }) => {
        if (event.type === "tool_execution_start" && event.toolName) tools.push(event.toolName);
      });

      try {
        const before = brain.session.agent.state.messages.length;
        let outcome: { text: string; errorMessage?: string; retried: boolean };
        try {
          await brain.session.prompt(text);
          outcome = await lastAssistantOutcomeWithEmptyRetry(brain, before);
        } catch (primaryError) {
          // pi may throw when the provider returns 503 after exhausting retries,
          // rather than recording an error-state assistant message. Treat the
          // exception as a failed outcome so the fallback path still executes.
          outcome = { text: "", errorMessage: primaryError instanceof Error ? primaryError.message : String(primaryError), retried: false };
        }
        // Fallback: if primary model failed and a fallback is configured, switch once.
        if (!outcome.text && outcome.errorMessage && deps.fallbackModelFor) {
          brain.dispose();
          sessions.delete(`${sessionId}:false`);
          brain = await sessionFor(sessionId, true);
          usedFallbackThisTurn = true;
          const fbBefore = brain.session.agent.state.messages.length;
          await brain.session.prompt(text);
          outcome = await lastAssistantOutcomeWithEmptyRetry(brain, fbBefore);
        }
        if (isExplicitOrderRequest(text) && !hasToolCallSince(brain.session.agent.state.messages, before, "escalate_to_human")) {
          await runInternalTurn(brain, "MANDATORY WORKFLOW: the latest customer message explicitly requests an order. Call escalate_to_human now before any further reply; do not ask for confirmation again.");
          outcome = await lastAssistantOutcomeWithEmptyRetry(brain, before);
        }
        if (outcome.errorMessage) throw new Error(outcome.errorMessage);
        const messages = brain.session.agent.state.messages;
        let reply = outcome.text || "(模型没有返回文本)";
        const allToolOutputs = toolOutputsSince(messages, before);
        const quoted = extractQuotedAmounts(quoteToolOutputsSince(messages, before));
        const allowedAmounts = [...quoted, ...extractAuthorizedShippingPolicyAmounts(allToolOutputs)];
        const lint = lintOutboundPrices(reply, allowedAmounts);
        if (!lint.ok) {
          const recovered = await recoverBlockedPriceReply(brain, text, before);
          reply = recovered.text;
        }
        if (isExplicitOrderRequest(text) && !hasToolCallSince(messages, before, "escalate_to_human")) {
          await recordEscalation(deps.db, { waId: sessionId, reason: `客户明确要求下单: ${text}` });
          reply = finalizeOrderReply(reply);
          tools.push("escalate_to_human");
        }
        return { reply, tools, ms: Date.now() - started };
      } finally {
        unsubscribe();
        if (usedFallbackThisTurn) {
          brain.dispose();
          sessions.delete(`${sessionId}:true`);
        }
      }
    },
    reset(sessionId) {
      sessions.get(`${sessionId}:false`)?.dispose();
      sessions.get(`${sessionId}:true`)?.dispose();
      sessions.delete(`${sessionId}:false`);
      sessions.delete(`${sessionId}:true`);
    },
    resetAll() {
      for (const session of sessions.values()) session.dispose();
      sessions.clear();
    },
  };
}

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

async function recoverBlockedPriceReply(
  brain: Awaited<ReturnType<typeof createBrainSession>>,
  customerText: string,
  turnStartIndex: number,
): Promise<{ text: string; usedFallback: boolean }> {
  const instructions = [
    "Your immediately prior draft contains a monetary amount not returned by get_quote in this turn. Complete the customer's latest request using the full conversation. Use only amounts returned by get_quote in this turn. Preserve every confirmed product, SKU, specification, and quantity. Do not ask the customer to reconfirm settled information. If a valid quote already exists in this turn, answer with that quote now and never mention this correction.",
    "The prior reply still cannot be sent. If the customer requested a price and no usable current-turn quote exists, call get_quote now using the confirmed SKU and quantity, then answer directly with that result. Ask a clarification only when a required value is genuinely missing or conflicting. Otherwise output one short reply saying that this quote cannot be confirmed accurately right now, with no prices or invented facts.",
  ];
  for (const instruction of instructions) {
    const attemptStart = brain.session.agent.state.messages.length;
    try {
      await runInternalTurn(brain, instruction);
    } catch {
      // A failed compliance follow-up must still reach the deterministic,
      // fact-free reply below rather than becoming a silent turn.
      continue;
    }
    // A recovery follow-up may call get_quote itself. Rebuild the authorization
    // set after every attempt so those new tool results can authorize the reply.
    const messages = brain.session.agent.state.messages;
    const allToolOutputs = toolOutputsSince(messages, turnStartIndex);
    const quoted = extractQuotedAmounts(quoteToolOutputsSince(messages, turnStartIndex));
    const allowedAmounts = [...quoted, ...extractAuthorizedShippingPolicyAmounts(allToolOutputs)];
    const candidate = lastAssistantOutcome(brain.session.agent.state.messages.slice(attemptStart)).text;
    if (candidate && lintOutboundPrices(candidate, allowedAmounts).ok) {
      return { text: candidate, usedFallback: false };
    }
  }

  // pi's provider retry handles request failures, not a completed draft that
  // fails our price policy. The final fallback must not guess which business
  // field is missing or reopen product selection; it only reports this turn's
  // inability to produce a verified quote.
  return { text: safePriceRecoveryFailure(customerText), usedFallback: true };
}

function safePriceRecoveryFailure(customerText: string): string {
  switch (detectCustomerLanguage(customerText)) {
    case "zh":
      return "抱歉，这次报价暂时无法准确确认，请稍后再试。";
    case "es":
      return "Lo siento, no pude confirmar este precio con precisión. Inténtelo de nuevo más tarde.";
    default:
      return "Sorry, I could not confirm this quote accurately. Please try again later.";
  }
}

function hasToolCallSince(messages: readonly unknown[], fromIndex: number, toolName: string): boolean {
  return messages.slice(fromIndex).some((raw) => {
    const message = raw as { role?: string; toolName?: string };
    return message.role === "toolResult" && message.toolName === toolName;
  });
}

function isExplicitOrderRequest(text: string): boolean {
  return /(?:下单|订购|购买|提交订单|确认订单|place\s+(?:an?\s+)?order|submit\s+(?:an?\s+)?order|confirm\s+(?:the\s+)?order|want\s+to\s+(?:buy|order))/iu.test(text);
}

function finalizeOrderReply(reply: string): string {
  const withoutReconfirmation = reply.replace(/(?:[。！？.!?]\s*)?(?:需要我|要不要|是否需要|确认后我).*?(?:下单|转给同事|跟进).*?[？?]?\s*$/u, "").trim();
  return `${withoutReconfirmation}${withoutReconfirmation ? "\n\n" : ""}好的，已记录您的下单请求，同事会跟进确认。`;
}

function safeTemporaryClarification(customerText: string): string {
  switch (detectCustomerLanguage(customerText)) {
    case "zh":
      return "抱歉，这条信息我暂时无法准确确认。您可以补充产品名称或规格，我再帮您核对一下。";
    case "es":
      return "Lo siento, todavía no puedo confirmar esta información con precisión. Comparta el nombre o la especificación del producto para que pueda revisarlo de nuevo.";
    default:
      return "Sorry, I cannot confirm this information accurately yet. Please share the product name or specification and I can check again.";
  }
}

type CustomerLanguage = "zh" | "en" | "es" | "unknown";

function detectCustomerLanguage(text: string): CustomerLanguage {
  if (/\p{Script=Han}/u.test(text)) return "zh";
  const lower = text.toLocaleLowerCase();
  const spanishMarkers = /\b(el|la|los|las|qué|quién|eres|soy|cómo|cuánto|cuál|para|con|por|una|uno|ayuda|precio|gracias|hola|buenos|buenas|asistente|cliente)\b|[¿¡ñáéíóúü]/u;
  const englishMarkers = /\b(the|what|who|are|you|how|much|which|for|with|price|help|thanks|your)\b/u;
  const spanish = spanishMarkers.test(lower);
  const english = englishMarkers.test(lower);
  if (spanish && !english) return "es";
  if (english && !spanish) return "en";
  // English replies do not have to contain one of the question markers above.
  // Treat ordinary Latin-script prose as English so the language guard does
  // not trigger a needless Pi follow-up and consume the next model turn.
  if (!spanish && /[a-z]/iu.test(lower)) return "en";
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

  await runInternalTurn(brain, "Your immediately prior assistant turn produced no customer-visible text. Output only the final customer service reply for the customer's latest message, using exactly the same language as that latest customer message. Do not mention this recovery instruction.");
  const second = lastAssistantOutcome(brain.session.agent.state.messages.slice(fromIndex));
  return { ...second, retried: true };
}

/**
 * Start an internal recovery/policy turn through AgentSession's public message
 * API. `followUp()` is only a queue operation and does not start an idle agent;
 * `sendCustomMessage(..., triggerTurn:true)` both keeps the instruction hidden
 * from customer-facing history and lets Pi own the complete turn lifecycle.
 */
async function runInternalTurn(
  brain: Awaited<ReturnType<typeof createBrainSession>>,
  instruction: string,
): Promise<void> {
  await brain.session.sendCustomMessage({
    customType: "customer-service-internal",
    content: instruction,
    display: false,
  }, { triggerTurn: true });
}

async function promptForOutcome(
  brain: Awaited<ReturnType<typeof createBrainSession>>,
  text: string,
  fromIndex: number,
): Promise<{ text: string; errorMessage?: string; retried: boolean }> {
  try {
    await brain.session.prompt(text);
    return await lastAssistantOutcomeWithEmptyRetry(brain, fromIndex);
  } catch (error) {
    return {
      text: "",
      errorMessage: error instanceof Error ? error.message : String(error),
      retried: false,
    };
  }
}
