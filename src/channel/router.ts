import type { Database } from "../db/database.js";
import { getConversationAddress } from "../domain/postgres/conversations.js";
import type { EvolutionClient } from "./evolution.js";
import type { Sender, SendResult } from "./sender.js";

export interface ChannelRouter {
  sendText(conversationKey: string, text: string): Promise<SendResult>;
  sendTyping(conversationKey: string): Promise<void>;
}

export function createChannelRouter(options: {
  db: Database;
  meta: Sender;
  evolution?: EvolutionClient;
}): ChannelRouter {
  return {
    async sendText(conversationKey, text): Promise<SendResult> {
      const address = await getConversationAddress(options.db, conversationKey);
      if (!address || address.channel === "meta") {
        return options.meta.sendText(conversationKey, text);
      }
      if (!options.evolution) return { sent: false, reason: "Evolution 通道未配置" };
      if (address.accountId !== options.evolution.instance) {
        return { sent: false, reason: `Evolution 实例 ${address.accountId} 未配置` };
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

