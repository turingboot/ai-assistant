import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import type { Database } from "../../db/database.js";
import { recordToolCall } from "../../domain/postgres/conversations.js";
import { applyConversationSelectionEvidence } from "../../domain/postgres/conversationAgentState.js";
import type {
  ConversationStateToolDetails,
  SelectionEvidence,
} from "../../domain/conversationAgentState.js";
import { normalizeSelectionEvidence } from "../../domain/conversationAgentState.js";
import { createLogger } from "../../log.js";

const log = createLogger(process.env.LOG_LEVEL ?? "info");

export interface ObservedCustomerToolCall {
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  result: string;
  isError: boolean;
  durationMs: number;
}

export interface CustomerRuntimeObserver {
  onTurnStart?(event: { turnIndex: number; timestamp: number }): void | Promise<void>;
  onTurnEnd?(event: { turnIndex: number; toolCount: number }): void | Promise<void>;
  onToolResult?(event: ObservedCustomerToolCall): void | Promise<void>;
  onAgentEnd?(event: { messageCount: number }): void | Promise<void>;
}

export interface CustomerRuntimeExtensionOptions {
  db: Database;
  waId: string;
  observer?: CustomerRuntimeObserver;
}

/**
 * Pi-owned lifecycle bridge for durable tool audit and turn telemetry.
 *
 * Tool execution itself stays untouched. Observing `tool_result` means failed,
 * blocked, and successful calls all take the same Pi event path, including
 * tools added later through Pi's extension mechanism.
 */
export function createCustomerRuntimeExtension(
  options: CustomerRuntimeExtensionOptions,
): InlineExtension {
  const { db, waId, observer } = options;
  return {
    name: "customer-runtime",
    factory: (pi) => {
      const startedAt = new Map<string, number>();
      let selectionEvidence: SelectionEvidence[] = [];

      pi.on("agent_start", () => {
        selectionEvidence = [];
      });

      pi.on("turn_start", async (event) => {
        await notifyObserver(
          () => observer?.onTurnStart?.({ turnIndex: event.turnIndex, timestamp: event.timestamp }),
          waId,
          "turn_start",
        );
      });

      pi.on("tool_call", (event) => {
        startedAt.set(event.toolCallId, Date.now());
      });

      pi.on("tool_result", async (event) => {
        const started = startedAt.get(event.toolCallId);
        startedAt.delete(event.toolCallId);
        const observed: ObservedCustomerToolCall = {
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          input: event.input,
          result: textContent(event.content),
          isError: event.isError,
          durationMs: started === undefined ? 0 : Math.max(0, Date.now() - started),
        };

        // Playbooks are code-owned prompt material, not durable business facts.
        if (event.toolName !== "load_skill") {
          try {
            await recordToolCall(db, {
              waId,
              toolCallId: observed.toolCallId,
              toolName: observed.toolName,
              arguments: observed.input,
              result: observed.result,
              isError: observed.isError,
            });
          } catch (error) {
            // Audit loss must not turn a successful customer tool call into a
            // failed agent turn. The channel can continue with live context.
            log.warn({ err: error, waId, tool: event.toolName }, "pi tool result not recorded");
          }
        }

        const evidence = !event.isError ? selectionEvidenceFrom(event.details) : undefined;
        if (evidence) selectionEvidence.push(evidence);

        await notifyObserver(() => observer?.onToolResult?.(observed), waId, "tool_result");
      });

      pi.on("turn_end", async (event) => {
        await notifyObserver(
          () => observer?.onTurnEnd?.({ turnIndex: event.turnIndex, toolCount: event.toolResults.length }),
          waId,
          "turn_end",
        );
      });

      pi.on("agent_end", async (event) => {
        const completedEvidence = selectionEvidence;
        selectionEvidence = [];
        if (completedEvidence.length > 0) {
          try {
            await applyConversationSelectionEvidence(db, waId, completedEvidence);
          } catch (error) {
            log.warn({ err: error, waId, evidence: completedEvidence.length }, "conversation agent focus not updated");
          }
        }
        await notifyObserver(
          () => observer?.onAgentEnd?.({ messageCount: event.messages.length }),
          waId,
          "agent_end",
        );
      });
    },
  };
}

function selectionEvidenceFrom(details: unknown): SelectionEvidence | undefined {
  if (!details || typeof details !== "object") return undefined;
  return normalizeSelectionEvidence((details as ConversationStateToolDetails).selectionEvidence);
}

function textContent(content: readonly { type: string; text?: string }[]): string {
  return content
    .filter((block): block is { type: "text"; text: string } => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

async function notifyObserver(
  notify: () => void | Promise<void> | undefined,
  waId: string,
  event: string,
): Promise<void> {
  try {
    await notify();
  } catch (error) {
    log.warn({ err: error, waId, event }, "customer runtime observer failed");
  }
}
