import type { Database } from "../db/database.js";
import { getConversationAddress, getLastInboundAt } from "../domain/postgres/conversations.js";
import { getConversationAutomationState } from "../domain/postgres/conversationState.js";
import type { EvolutionClient } from "./evolution.js";
import { CUSTOMER_SERVICE_WINDOW_MS, type Sender, type SendResult } from "./sender.js";

export interface ChannelRouter {
  sendText(
    conversationKey: string,
    text: string,
    options?: { bypassAutomationState?: boolean },
  ): Promise<SendResult>;
  sendTyping(conversationKey: string): Promise<void>;
}

export function createChannelRouter(options: {
  db: Database;
  meta: Sender;
  evolution?: EvolutionClient;
}): ChannelRouter {
  return {
    async sendText(conversationKey, text, sendOptions): Promise<SendResult> {
      const address = await getConversationAddress(options.db, conversationKey);
      const lastInboundAt = await getLastInboundAt(options.db, conversationKey);
      if (lastInboundAt === undefined || Date.now() - lastInboundAt > CUSTOMER_SERVICE_WINDOW_MS) {
        return {
          sent: false,
          reason: "超出 24 小时客服窗口",
          retryable: false,
          code: "customer_window_closed",
        };
      }
      if (!sendOptions?.bypassAutomationState) {
        const automation = await getConversationAutomationState(options.db, conversationKey);
        if (automation.state === "opted_out") {
          return {
            sent: false,
            reason: "客户已退订自动消息",
            retryable: false,
            code: "automation_opted_out",
          };
        }
      }
      if (!address || address.channel === "meta") {
        return options.meta.sendText(conversationKey, text);
      }
      if (!options.evolution) {
        return {
          sent: false,
          reason: "Evolution 通道未配置",
          retryable: true,
          code: "evolution_unconfigured",
        };
      }
      if (address.accountId !== options.evolution.instance) {
        return {
          sent: false,
          reason: `Evolution 实例 ${address.accountId} 未配置`,
          retryable: false,
          code: "evolution_instance_mismatch",
        };
      }
      return options.evolution.sendText(address.externalUserId, text);
    },

    async sendTyping(conversationKey): Promise<void> {
      const address = await getConversationAddress(options.db, conversationKey);
      if (!address || address.channel === "meta") {
        await options.meta.sendTyping(conversationKey);
      }
      // Evolution typing is deliberately best-effort and omitted in v1: its
      // presence endpoint has varied across releases, while text sending is stable.
    },
  };
}
