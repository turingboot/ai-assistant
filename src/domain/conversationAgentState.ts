export const AGENT_STATE_SCHEMA_VERSION = 2 as const;

export interface SelectedProductState {
  code: string;
  name: string;
  specification?: string;
}

export interface ConversationProductFocus {
  product: SelectedProductState;
  quote?: {
    quantity?: number;
    variant?: string;
  };
  quality?: {
    batchNo: string;
  };
  updatedAt: number;
}

/**
 * Durable context safe to carry across Pi session rebuilds.
 *
 * `focus` is the most recently and uniquely resolved product context. It is
 * deliberately not an order confirmation, and it excludes every live fact
 * such as price, availability, policy, product description, and report value.
 */
export interface ConversationAgentState {
  schemaVersion: typeof AGENT_STATE_SCHEMA_VERSION;
  focus?: ConversationProductFocus;
}

export type SelectionEvidenceScope = "product" | "quote" | "quality";

/** Canonical product context emitted by a successful, authoritative tool. */
export interface SelectionEvidence {
  product: SelectedProductState;
  scope: SelectionEvidenceScope;
  quantity?: number;
  variant?: string;
  batchNo?: string;
}

/** Details emitted by Pi tools and reduced once when the complete agent run ends. */
export interface ConversationStateToolDetails {
  selectionEvidence?: SelectionEvidence;
}

export function emptyConversationAgentState(): ConversationAgentState {
  return { schemaVersion: AGENT_STATE_SCHEMA_VERSION };
}

export function normalizeConversationAgentState(value: unknown): ConversationAgentState {
  if (!value || typeof value !== "object") return emptyConversationAgentState();
  const raw = value as Record<string, unknown>;
  if (raw.schemaVersion !== AGENT_STATE_SCHEMA_VERSION) return emptyConversationAgentState();
  const focus = normalizeFocus(raw.focus);
  return {
    schemaVersion: AGENT_STATE_SCHEMA_VERSION,
    ...(focus ? { focus } : {}),
  };
}

export function normalizeSelectionEvidence(value: unknown): SelectionEvidence | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const product = normalizeSelectedProduct(raw.product);
  const scope = raw.scope === "product" || raw.scope === "quote" || raw.scope === "quality"
    ? raw.scope
    : undefined;
  if (!product || !scope) return undefined;
  const quantity = scope === "quote" ? positiveNumber(raw.quantity) : undefined;
  const variant = scope === "quote" ? nonEmptyString(raw.variant) : undefined;
  const batchNo = scope === "quality" ? nonEmptyString(raw.batchNo) : undefined;
  return {
    product,
    scope,
    ...(quantity !== undefined ? { quantity } : {}),
    ...(variant ? { variant } : {}),
    ...(batchNo ? { batchNo } : {}),
  };
}

/**
 * Reduce all authoritative evidence from one complete Pi agent run.
 *
 * Multiple product codes mean that the agent compared or disambiguated items,
 * so durable focus remains unchanged. For one product, switching products
 * replaces the whole focus; same-product evidence only updates its own scope.
 * Every choice is set-based so parallel tool completion order cannot matter.
 */
export function reduceConversationAgentState(
  currentValue: ConversationAgentState,
  evidenceValues: readonly SelectionEvidence[],
  updatedAt: number = Date.now(),
): ConversationAgentState {
  const current = normalizeConversationAgentState(currentValue);
  const evidence = evidenceValues
    .map((value) => normalizeSelectionEvidence(value))
    .filter((value): value is SelectionEvidence => value !== undefined);
  const productKeys = new Set(evidence.map((value) => productKey(value.product)));
  if (productKeys.size !== 1) return current;

  const product = canonicalProduct(evidence.map((value) => value.product));
  const sameProduct = current.focus !== undefined
    && productKey(current.focus.product) === productKey(product);
  const focusedProduct: SelectedProductState = sameProduct
    && !product.specification
    && current.focus?.product.specification
    ? { ...product, specification: current.focus.product.specification }
    : product;
  const next: Omit<ConversationProductFocus, "updatedAt"> = {
    product: focusedProduct,
    ...(sameProduct && current.focus?.quote ? { quote: current.focus.quote } : {}),
    ...(sameProduct && current.focus?.quality ? { quality: current.focus.quality } : {}),
  };

  const quoteEvidence = evidence.filter((value) => value.scope === "quote");
  const quantities = uniqueNumbers(quoteEvidence
    .map((value) => value.quantity)
    .filter((value): value is number => value !== undefined));
  const variants = uniqueStrings(quoteEvidence
    .map((value) => value.variant)
    .filter((value): value is string => value !== undefined));
  if (quantities.length === 1 || variants.length === 1) {
    const mergedQuantity = quantities.length === 1 ? quantities[0]! : next.quote?.quantity;
    const mergedVariant = variants.length === 1 ? variants[0]! : next.quote?.variant;
    next.quote = {
      ...(mergedQuantity !== undefined ? { quantity: mergedQuantity } : {}),
      ...(mergedVariant ? { variant: mergedVariant } : {}),
    };
  }

  const batches = uniqueStrings(evidence
    .filter((value) => value.scope === "quality")
    .map((value) => value.batchNo)
    .filter((value): value is string => value !== undefined));
  if (batches.length === 1) next.quality = { batchNo: batches[0]! };

  const comparable = {
    product: next.product,
    ...(next.quote ? { quote: next.quote } : {}),
    ...(next.quality ? { quality: next.quality } : {}),
  };
  const currentComparable = current.focus ? {
    product: current.focus.product,
    ...(current.focus.quote ? { quote: current.focus.quote } : {}),
    ...(current.focus.quality ? { quality: current.focus.quality } : {}),
  } : undefined;
  if (currentComparable && JSON.stringify(comparable) === JSON.stringify(currentComparable)) return current;

  return {
    schemaVersion: AGENT_STATE_SCHEMA_VERSION,
    focus: { ...comparable, updatedAt },
  };
}

export function formatConversationAgentState(stateValue: ConversationAgentState): string | undefined {
  const state = normalizeConversationAgentState(stateValue);
  if (!state.focus) return undefined;
  const lines = [
    "[INTERNAL conversation focus. This preserves the most recently uniquely resolved product across session rebuilds. It is not proof of current price, stock, policy, product description, report values, order confirmation, or the customer's current intent. Re-query the relevant tool whenever answering those questions.]",
    `Focused product code: ${state.focus.product.code}`,
    `Focused product name: ${state.focus.product.name}`,
    state.focus.product.specification
      ? `Focused specification: ${state.focus.product.specification}`
      : undefined,
    state.focus.quote?.quantity !== undefined
      ? `Last quote quantity for this product: ${state.focus.quote.quantity}`
      : undefined,
    state.focus.quote?.variant
      ? `Last quote special packaging/variant for this product: ${state.focus.quote.variant}`
      : undefined,
    state.focus.quality
      ? `Last quality-report batch for this product: ${state.focus.quality.batchNo}`
      : undefined,
  ].filter((line): line is string => Boolean(line));
  return lines.join("\n");
}

function normalizeFocus(value: unknown): ConversationProductFocus | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const product = normalizeSelectedProduct(raw.product);
  const updatedAt = finiteNumber(raw.updatedAt);
  if (!product || updatedAt === undefined) return undefined;
  const quoteRaw = raw.quote && typeof raw.quote === "object"
    ? raw.quote as Record<string, unknown>
    : undefined;
  const qualityRaw = raw.quality && typeof raw.quality === "object"
    ? raw.quality as Record<string, unknown>
    : undefined;
  const quantity = positiveNumber(quoteRaw?.quantity);
  const variant = nonEmptyString(quoteRaw?.variant);
  const batchNo = nonEmptyString(qualityRaw?.batchNo);
  return {
    product,
    ...(quantity !== undefined || variant
      ? {
          quote: {
            ...(quantity !== undefined ? { quantity } : {}),
            ...(variant ? { variant } : {}),
          },
        }
      : {}),
    ...(batchNo ? { quality: { batchNo } } : {}),
    updatedAt,
  };
}

function normalizeSelectedProduct(value: unknown): SelectedProductState | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const code = nonEmptyString(raw.code);
  const name = nonEmptyString(raw.name);
  const specification = nonEmptyString(raw.specification);
  if (!code || !name) return undefined;
  return {
    code,
    name,
    ...(specification ? { specification } : {}),
  };
}

function canonicalProduct(products: readonly SelectedProductState[]): SelectedProductState {
  return [...products].sort((left, right) => {
    const completeness = Number(Boolean(right.specification)) - Number(Boolean(left.specification));
    if (completeness !== 0) return completeness;
    return JSON.stringify(left).localeCompare(JSON.stringify(right));
  })[0]!;
}

function productKey(product: SelectedProductState): string {
  return product.code.trim().toLocaleUpperCase();
}

function uniqueNumbers(values: readonly number[]): number[] {
  return [...new Set(values)].sort((left, right) => left - right);
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
