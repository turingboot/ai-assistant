export const AGENT_STATE_SCHEMA_VERSION = 1 as const;

export interface SelectedProductState {
  reference?: string;
  code?: string;
  name?: string;
  specification?: string;
}

/**
 * Durable conversation facts safe to carry across Pi session rebuilds.
 * Deliberately excludes prices, availability, descriptions, and report values:
 * those must be fetched from the current business source on every answer.
 */
export interface ConversationAgentState {
  schemaVersion: typeof AGENT_STATE_SCHEMA_VERSION;
  selectedProduct?: SelectedProductState;
  quantity?: number;
  batchNo?: string;
  updatedAt?: number;
}

export type ConversationAgentStatePatch = Omit<Partial<ConversationAgentState>, "schemaVersion">;

/** Details emitted by Pi tools for state persistence outside tool execution. */
export interface ConversationStateToolDetails {
  statePatch?: ConversationAgentStatePatch;
}

export function emptyConversationAgentState(): ConversationAgentState {
  return { schemaVersion: AGENT_STATE_SCHEMA_VERSION };
}

export function normalizeConversationAgentState(value: unknown): ConversationAgentState {
  if (!value || typeof value !== "object") return emptyConversationAgentState();
  const raw = value as Record<string, unknown>;
  if (raw.schemaVersion !== AGENT_STATE_SCHEMA_VERSION) return emptyConversationAgentState();
  const selectedProduct = normalizeSelectedProduct(raw.selectedProduct);
  const quantity = typeof raw.quantity === "number" && Number.isFinite(raw.quantity) && raw.quantity > 0
    ? raw.quantity
    : undefined;
  const batchNo = nonEmptyString(raw.batchNo);
  const updatedAt = typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt)
    ? raw.updatedAt
    : undefined;
  return {
    schemaVersion: AGENT_STATE_SCHEMA_VERSION,
    ...(selectedProduct ? { selectedProduct } : {}),
    ...(quantity !== undefined ? { quantity } : {}),
    ...(batchNo ? { batchNo } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

export function formatConversationAgentState(state: ConversationAgentState): string | undefined {
  if (!state.selectedProduct && state.quantity === undefined && !state.batchNo) return undefined;
  const lines = [
    "[INTERNAL verified conversation state. Use this only to preserve the customer's settled selection across session rebuilds. It does not prove current price, availability, product description, policy, or report values; call the relevant tool again for every such business fact.]",
    state.selectedProduct?.reference ? `Customer product reference: ${state.selectedProduct.reference}` : undefined,
    state.selectedProduct?.code ? `Selected product code: ${state.selectedProduct.code}` : undefined,
    state.selectedProduct?.name ? `Selected product name: ${state.selectedProduct.name}` : undefined,
    state.selectedProduct?.specification ? `Selected specification: ${state.selectedProduct.specification}` : undefined,
    state.quantity !== undefined ? `Confirmed quantity: ${state.quantity}` : undefined,
    state.batchNo ? `Confirmed batch number: ${state.batchNo}` : undefined,
  ].filter((line): line is string => Boolean(line));
  return lines.join("\n");
}

function normalizeSelectedProduct(value: unknown): SelectedProductState | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const product = {
    reference: nonEmptyString(raw.reference),
    code: nonEmptyString(raw.code),
    name: nonEmptyString(raw.name),
    specification: nonEmptyString(raw.specification),
  };
  if (!product.reference && !product.code && !product.name && !product.specification) return undefined;
  return Object.fromEntries(Object.entries(product).filter(([, field]) => field !== undefined));
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
