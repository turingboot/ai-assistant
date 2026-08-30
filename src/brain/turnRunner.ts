import type { BrainSession } from "./agent.js";
import { estimateTokens } from "@earendil-works/pi-coding-agent";
import type {
  CustomerRuntimeObserver,
  ObservedCustomerToolCall,
} from "./pi/customerRuntimeExtension.js";
import type { SqlClient } from "../db/database.js";
import { createLogger } from "../log.js";
import { recordEscalation } from "../domain/postgres/escalations.js";
import {
  extractAuthorizedShippingPolicyAmounts,
  extractQuotedAmounts,
  lintOutboundPrices,
} from "../dispatch/priceLint.js";

const log = createLogger(process.env.LOG_LEVEL ?? "info");

export interface CustomerTurnSession {
  brain: BrainSession;
  /** Recycle before context pressure reaches the model's hard window. */
  rebuildAtTokens?: number;
}

export interface CustomerTurnRunnerOptions {
  waId: string;
  db: SqlClient;
  hasFallback?: boolean;
  /** Diagnostics surfaces can expose exhausted provider failures to operators. */
  throwOnModelError?: boolean;
  createSession(options: {
    useFallback: boolean;
    observer: CustomerRuntimeObserver;
  }): Promise<CustomerTurnSession>;
}

export interface CustomerTurnUsage {
  tokens: number;
  cost: number;
}

export interface CustomerTurnResult {
  reply: string;
  tools: ObservedCustomerToolCall[];
  ms: number;
  usedFallback: boolean;
  usage: CustomerTurnUsage;
}

export interface CustomerTurnRunner {
  run(text: string): Promise<CustomerTurnResult>;
  followUp(text: string): Promise<void>;
  dispose(): void;
}

/** One customer-facing turn path shared by production, admin, CLI, and eval. */
export async function createCustomerTurnRunner(
  options: CustomerTurnRunnerOptions,
): Promise<CustomerTurnRunner> {
  let activeTools: ObservedCustomerToolCall[] | undefined;
  let current: CustomerTurnSession;
  let restorePrimaryBeforeNextTurn = false;
  let disposed = false;

  const observer: CustomerRuntimeObserver = {
    onToolResult(event) {
      activeTools?.push(event);
    },
  };

  async function replaceSession(useFallback: boolean): Promise<void> {
    current?.brain.dispose();
    current = await options.createSession({ useFallback, observer });
  }

  current = await options.createSession({ useFallback: false, observer });

  return {
    async run(text): Promise<CustomerTurnResult> {
      if (disposed) throw new Error("customer turn runner has been disposed");
      const started = Date.now();
      const tools: ObservedCustomerToolCall[] = [];
      activeTools = tools;
      let usedFallback = false;

      try {
        if (restorePrimaryBeforeNextTurn) {
          await replaceSession(false);
          restorePrimaryBeforeNextTurn = false;
        }
        if (current.rebuildAtTokens !== undefined
          && conversationContextTokens(current.brain.session.messages) >= current.rebuildAtTokens) {
          await replaceSession(false);
        }

        let brain = current.brain;
        let before = brain.session.messages.length;
        let outcome = await promptForOutcome(brain, text, before);
        if (!outcome.text && outcome.errorMessage && options.hasFallback) {
          log.warn({ waId: options.waId, reason: outcome.errorMessage }, "primary model failed; retrying with fallback model");
          await replaceSession(true);
          brain = current.brain;
          usedFallback = true;
          // Fallback sessions are intentionally one-turn only. The next run
          // probes the primary provider with a freshly restored session.
          restorePrimaryBeforeNextTurn = true;
          before = brain.session.messages.length;
          outcome = await promptForOutcome(brain, text, before);
        }

        if (isExplicitOrderRequest(text)
          && !hasToolCallSince(brain.session.messages, before, "escalate_to_human")) {
          await runInternalTurn(brain, "MANDATORY WORKFLOW: the latest customer message explicitly requests an order. Call escalate_to_human now before any further reply; do not ask for confirmation again.");
          outcome = await lastAssistantOutcomeWithEmptyRetry(brain, before);
        }

        let reply = outcome.text;
        if (!reply) {
          const reason = outcome.errorMessage ?? "模型本轮没有生成可发送的文本";
          log.error({
            waId: options.waId,
            reason,
            assistantTail: diagnosticTail(brain.session.messages.slice(before)),
          }, "模型回复不可用");
          if (outcome.errorMessage && options.throwOnModelError) {
            throw new Error(outcome.errorMessage);
          }
          return result(safeTemporaryClarification(text), brain.session.messages, before, tools, started, usedFallback);
        }

        let messages = brain.session.messages;
        const allToolOutputs = toolOutputsSince(messages, before);
        const quoted = extractQuotedAmounts(quoteToolOutputsSince(messages, before));
        const allowedAmounts = [...quoted, ...extractAuthorizedShippingPolicyAmounts(allToolOutputs)];
        const lint = lintOutboundPrices(reply, allowedAmounts);
        if (!lint.ok) {
          const recovered = await recoverBlockedPriceReply(brain, text, before);
          reply = recovered.text;
          messages = brain.session.messages;
          if (recovered.usedSafeFallback) {
            log.error({ waId: options.waId, suspicious: lint.suspicious, allowed: allowedAmounts }, "outbound reply retained an unverified price after compliance retries");
          }
        }

        if (isExplicitOrderRequest(text)
          && !hasToolCallSince(messages, before, "escalate_to_human")) {
          await recordEscalation(options.db, { waId: options.waId, reason: `客户明确要求下单: ${text}` });
          reply = finalizeOrderReply(reply);
        }

        return result(reply, brain.session.messages, before, tools, started, usedFallback);
      } finally {
        activeTools = undefined;
      }
    },

    async followUp(text): Promise<void> {
      if (disposed) throw new Error("customer turn runner has been disposed");
      await current.brain.session.followUp(text);
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      current.brain.dispose();
    },
  };
}

function result(
  reply: string,
  messages: readonly unknown[],
  fromIndex: number,
  tools: ObservedCustomerToolCall[],
  started: number,
  usedFallback: boolean,
): CustomerTurnResult {
  return {
    reply,
    tools: [...tools],
    ms: Date.now() - started,
    usedFallback,
    usage: usageSince(messages, fromIndex),
  };
}

function diagnosticTail(messages: readonly unknown[]): Array<Record<string, unknown>> {
  return messages.map((message) => {
    const entry = message as { role?: unknown; content?: unknown; stopReason?: unknown; errorMessage?: unknown };
    return {
      role: entry.role,
      stopReason: entry.stopReason,
      contentType: Array.isArray(entry.content)
        ? entry.content.map((block) => (block as { type?: unknown }).type)
        : typeof entry.content,
      errorMessage: entry.errorMessage,
    };
  });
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
        const value = block as { type?: string; text?: unknown; content?: unknown };
        if (value?.type === "text" && typeof value.text === "string") outputs.push(`${message.toolName}: ${value.text}`);
        else if (typeof value?.content === "string") outputs.push(`${message.toolName}: ${value.content}`);
      }
    }
  }
  return outputs;
}

function quoteToolOutputsSince(messages: readonly unknown[], fromIndex: number): string[] {
  return toolOutputsSince(messages, fromIndex).filter((output) => output.startsWith("get_quote: "));
}

/** Pi's own estimator counts prose, custom state, and large tool results. */
export function conversationContextTokens(messages: readonly unknown[]): number {
  return messages.reduce<number>(
    (total, message) => total + estimateTokens(message as Parameters<typeof estimateTokens>[0]),
    0,
  );
}

/** Keep 35% of the provider context window available for the next turn. */
export function sessionRebuildTokenLimit(contextWindow: number): number {
  const safeWindow = Number.isFinite(contextWindow) ? Math.max(1, Math.floor(contextWindow)) : 1;
  return Math.max(1, Math.floor(safeWindow * 0.65));
}

async function recoverBlockedPriceReply(
  brain: BrainSession,
  customerText: string,
  turnStartIndex: number,
): Promise<{ text: string; usedSafeFallback: boolean }> {
  const instructions = [
    "Your immediately prior draft contains a monetary amount not returned by get_quote in this turn. Complete the customer's latest request using the full conversation. Use only amounts returned by get_quote in this turn. Preserve every confirmed product, SKU, specification, and quantity. Do not ask the customer to reconfirm settled information. If a valid quote already exists in this turn, answer with that quote now and never mention this correction.",
    "The prior reply still cannot be sent. If the customer requested a price and no usable current-turn quote exists, call get_quote now using the confirmed SKU and quantity, then answer directly with that result. Ask a clarification only when a required value is genuinely missing or conflicting. Otherwise output one short reply saying that this quote cannot be confirmed accurately right now, with no prices or invented facts.",
  ];
  for (const instruction of instructions) {
    const attemptStart = brain.session.messages.length;
    try {
      await runInternalTurn(brain, instruction);
    } catch {
      continue;
    }
    const messages = brain.session.messages;
    const allToolOutputs = toolOutputsSince(messages, turnStartIndex);
    const quoted = extractQuotedAmounts(quoteToolOutputsSince(messages, turnStartIndex));
    const allowedAmounts = [...quoted, ...extractAuthorizedShippingPolicyAmounts(allToolOutputs)];
    const candidate = lastAssistantOutcome(messages.slice(attemptStart)).text;
    if (candidate && lintOutboundPrices(candidate, allowedAmounts).ok) {
      return { text: candidate, usedSafeFallback: false };
    }
  }
  return { text: safePriceRecoveryFailure(customerText), usedSafeFallback: true };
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
  if (!spanish && /[a-z]/iu.test(lower)) return "en";
  return "unknown";
}

function lastAssistantOutcome(messages: readonly unknown[]): { text: string; errorMessage?: string } {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as { role?: string; content?: unknown; stopReason?: string; errorMessage?: unknown };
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
          const value = block as { type?: string; text?: unknown };
          return value?.type === "text" && typeof value.text === "string";
        })
        .map((block) => block.text)
        .join("");
      if (text.trim().length > 0) return { text };
    }
  }
  return { text: "" };
}

async function lastAssistantOutcomeWithEmptyRetry(
  brain: BrainSession,
  fromIndex: number,
): Promise<{ text: string; errorMessage?: string; retried: boolean }> {
  const first = lastAssistantOutcome(brain.session.messages.slice(fromIndex));
  if (first.text || first.errorMessage) return { ...first, retried: false };

  await runInternalTurn(brain, "Your immediately prior assistant turn produced no customer-visible text. Output only the final customer service reply for the customer's latest message, using exactly the same language as that latest customer message. Do not mention this recovery instruction.");
  const second = lastAssistantOutcome(brain.session.messages.slice(fromIndex));
  return { ...second, retried: true };
}

async function runInternalTurn(brain: BrainSession, instruction: string): Promise<void> {
  await brain.session.sendCustomMessage({
    customType: "customer-service-internal",
    content: instruction,
    display: false,
  }, { triggerTurn: true });
}

async function promptForOutcome(
  brain: BrainSession,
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

function usageSince(messages: readonly unknown[], fromIndex: number): CustomerTurnUsage {
  let tokens = 0;
  let cost = 0;
  for (const raw of messages.slice(fromIndex)) {
    const message = raw as { role?: string; usage?: { totalTokens?: number; cost?: { total?: number } } };
    if (message.role !== "assistant") continue;
    tokens += message.usage?.totalTokens ?? 0;
    cost += message.usage?.cost?.total ?? 0;
  }
  return { tokens, cost };
}
