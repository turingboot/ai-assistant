export type ChannelKind = "meta" | "evolution" | "whatsapp-web";

export interface ChannelAddress {
  channel: ChannelKind;
  /** Meta phone-number id or Evolution instance name. */
  accountId: string;
  /** Provider-native recipient id: phone number for Meta, JID/number for Evolution. */
  externalUserId: string;
  displayPhone?: string;
}

/** The channel-neutral message handed to durable storage and the dispatcher. */
export interface NormalizedInboundMessage extends ChannelAddress {
  /** Internal customer/session key. Kept as waId for compatibility with existing domain repositories. */
  waId: string;
  /** Provider-native message id, needed for read/typing operations. */
  wamid: string;
  /** Durable cross-channel idempotency key. */
  idempotencyKey: string;
  text: string;
  timestamp: number;
}

/** Meta keeps its historical phone-number key; QR accounts are namespaced. */
export function conversationKeyFor(address: ChannelAddress): string {
  if (address.channel === "meta") return address.externalUserId;
  return `${address.channel}:${encodeURIComponent(address.accountId)}:${address.externalUserId}`;
}

export function idempotencyKeyFor(
  channel: ChannelKind,
  accountId: string,
  externalMessageId: string,
): string {
  if (channel === "meta") return externalMessageId;
  return `${channel}:${encodeURIComponent(accountId)}:${externalMessageId}`;
}

