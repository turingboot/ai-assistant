/**
 * 特殊规格倍率与包装报价引擎。
 *
 * 与 `quote.ts` 保持同一条确定性原则：价格只由规则引擎按整数分计算，
 * 绝不由大模型自行心算；基础价格表变更后自动实时联动生效。
 */
import { formatMinor, type PriceRule, type QuoteTier } from "./quote.js";

export type PricingVariantTierMode = "matched_base_tier" | "base_first_tier";
export type PricingVariantAppliesTo = "all" | "include";
export type PricingVariantStatus = "active" | "disabled";
export type VariantQuantityUnit = "piece" | "pack";

export interface PricingVariant {
  id: number;
  name: string;
  aliases: string[];
  /** 相对常规价格表同支数的倍率，例如 2 或 1.6 */
  multiplier: number;
  /** 常规价格表每计价单位包含的支数，例如 10 支一盒 = 10 */
  basePackSize: number;
  baseUnitLabel: string;
  /** 本特殊规格每组/每包装包含的支数，例如 100 支一组 = 100 */
  packSize: number;
  packUnitLabel: string;
  pieceUnitLabel: string;
  /** 最低起订量（按单支计），例如 100 支 = 100 */
  moqPieces: number;
  tierMode: PricingVariantTierMode;
  appliesTo: PricingVariantAppliesTo;
  includedProductCodes: string[];
  excludedProductCodes: string[];
  notes: string | null;
  status: PricingVariantStatus;
  createdAt: number;
  updatedAt: number;
}

export interface PricingVariantInput {
  name: string;
  aliases?: string[];
  multiplier: number;
  basePackSize?: number;
  baseUnitLabel?: string;
  packSize: number;
  packUnitLabel?: string;
  pieceUnitLabel?: string;
  moqPieces: number;
  tierMode?: PricingVariantTierMode;
  appliesTo?: PricingVariantAppliesTo;
  includedProductCodes?: string[];
  excludedProductCodes?: string[];
  notes?: string | null;
  status?: PricingVariantStatus;
}

export interface NormalizedPricingVariantInput {
  name: string;
  aliases: string[];
  multiplier: number;
  basePackSize: number;
  baseUnitLabel: string;
  packSize: number;
  packUnitLabel: string;
  pieceUnitLabel: string;
  moqPieces: number;
  tierMode: PricingVariantTierMode;
  appliesTo: PricingVariantAppliesTo;
  includedProductCodes: string[];
  excludedProductCodes: string[];
  notes: string | null;
  status: PricingVariantStatus;
}

export interface PricingVariantTier {
  minPieces: number;
  maxPieces: number | null;
  minPacks: number;
  maxPacks: number | null;
  unitPackMinor: number;
  /** 仅当每组价格可被每组支数整除到整数分时返回，避免展示舍入误差 */
  unitPieceMinor: number | null;
  currency: string;
  baseUnitPriceMinor: number;
  baseTier: QuoteTier;
}

export type VariantQuoteResult =
  | {
      status: "ok";
      qtyPieces: number;
      qtyPacks: number;
      unitPackMinor: number;
      unitPieceMinor: number | null;
      totalMinor: number;
      currency: string;
      baseUnitPriceMinor: number;
      equivalentBaseQty: number;
      baseTier: QuoteTier;
      variant: PricingVariant;
    }
  | {
      status: "below_moq";
      qtyPieces: number;
      moqPieces: number;
      moqPacks: number;
      packSize: number;
      packUnitLabel: string;
      pieceUnitLabel: string;
    }
  | {
      status: "invalid_pack_multiple";
      qtyPieces: number;
      packSize: number;
      packUnitLabel: string;
      pieceUnitLabel: string;
      moqPieces: number;
    }
  | { status: "no_rule"; qtyPieces: number; qtyPacks: number }
  | { status: "invalid_qty"; qty: number };

const MULTIPLIER_SCALE = 10_000;

function isPositiveInt(n: number): boolean {
  return Number.isInteger(n) && n > 0;
}

function ceilToMultiple(value: number, step: number): number {
  return Math.ceil(value / step) * step;
}

function floorToMultiple(value: number, step: number): number {
  return Math.floor(value / step) * step;
}

function dedupeTrimmed(values: readonly string[] | undefined, normalizeCode = false): string[] {
  if (!values?.length) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = normalizeCode ? trimmed.toUpperCase() : trimmed.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

export function normalizePricingVariantInput(input: PricingVariantInput): NormalizedPricingVariantInput {
  return {
    name: input.name.trim(),
    aliases: dedupeTrimmed(input.aliases),
    multiplier: Number(input.multiplier),
    basePackSize: input.basePackSize ?? 10,
    baseUnitLabel: (input.baseUnitLabel ?? "盒").trim() || "盒",
    packSize: input.packSize,
    packUnitLabel: (input.packUnitLabel ?? "组").trim() || "组",
    pieceUnitLabel: (input.pieceUnitLabel ?? "支").trim() || "支",
    moqPieces: input.moqPieces,
    tierMode: input.tierMode ?? "matched_base_tier",
    appliesTo: input.appliesTo ?? "all",
    includedProductCodes: dedupeTrimmed(input.includedProductCodes, true),
    excludedProductCodes: dedupeTrimmed(input.excludedProductCodes, true),
    notes: input.notes?.trim() || null,
    status: input.status ?? "active",
  };
}

export function validatePricingVariantInput(input: PricingVariantInput): string[] {
  const normalized = normalizePricingVariantInput(input);
  const errors: string[] = [];

  if (!normalized.name) errors.push("特殊规格名称不能为空");
  if (normalized.name.length > 100) errors.push("特殊规格名称不能超过 100 字");
  if (!Number.isFinite(normalized.multiplier) || normalized.multiplier <= 0 || normalized.multiplier > 1000) {
    errors.push(`价格倍率必须是大于 0 且不超过 1000 的数字（当前 ${input.multiplier}）`);
  } else if (Math.abs(normalized.multiplier * MULTIPLIER_SCALE - Math.round(normalized.multiplier * MULTIPLIER_SCALE)) > 1e-6) {
    errors.push(`价格倍率最多保留 4 位小数（当前 ${input.multiplier}）`);
  }
  if (!isPositiveInt(normalized.basePackSize)) {
    errors.push(`常规包装每单位支数必须是正整数（当前 ${normalized.basePackSize}）`);
  }
  if (!isPositiveInt(normalized.packSize)) {
    errors.push(`特殊规格每组支数必须是正整数（当前 ${normalized.packSize}）`);
  }
  if (!isPositiveInt(normalized.moqPieces)) {
    errors.push(`最低起订量必须是正整数（当前 ${normalized.moqPieces}）`);
  } else if (isPositiveInt(normalized.packSize) && (normalized.moqPieces < normalized.packSize || normalized.moqPieces % normalized.packSize !== 0)) {
    errors.push(`最低起订量（${normalized.moqPieces}${normalized.pieceUnitLabel}）必须是每${normalized.packUnitLabel}支数（${normalized.packSize}${normalized.pieceUnitLabel}）的正整数倍`);
  }
  if (normalized.appliesTo === "include" && normalized.includedProductCodes.length === 0) {
    errors.push("适用范围为“仅指定商品”时，必须至少填写一个产品编码");
  }
  return errors;
}

export function variantAppliesToProduct(
  variant: Pick<PricingVariant, "status" | "appliesTo" | "includedProductCodes" | "excludedProductCodes">,
  productCode: string,
): boolean {
  if (variant.status !== "active") return false;
  const key = productCode.trim().toUpperCase();
  const excluded = new Set(variant.excludedProductCodes.map((code) => code.trim().toUpperCase()));
  if (excluded.has(key)) return false;
  if (variant.appliesTo === "all") return true;
  const included = new Set(variant.includedProductCodes.map((code) => code.trim().toUpperCase()));
  return included.has(key);
}

function scaledUnitPackMinor(baseUnitPriceMinor: number, variant: Pick<PricingVariant, "multiplier" | "basePackSize" | "packSize">): {
  unitPackMinor: number;
  unitPieceMinor: number | null;
} {
  const multiplierScaled = Math.round(variant.multiplier * MULTIPLIER_SCALE);
  const unitPackMinor = Math.round(
    (baseUnitPriceMinor * variant.packSize * multiplierScaled) / (variant.basePackSize * MULTIPLIER_SCALE),
  );
  const unitPieceMinor = unitPackMinor % variant.packSize === 0 ? unitPackMinor / variant.packSize : null;
  return { unitPackMinor, unitPieceMinor };
}

export function deriveVariantTiers(
  baseRules: readonly PriceRule[],
  variant: PricingVariant,
): PricingVariantTier[] {
  if (baseRules.length === 0) return [];
  const sorted = [...baseRules].sort((left, right) => left.minQty - right.minQty);

  if (variant.tierMode === "base_first_tier") {
    const first = sorted[0]!;
    const minPieces = ceilToMultiple(variant.moqPieces, variant.packSize);
    const { unitPackMinor, unitPieceMinor } = scaledUnitPackMinor(first.unitPriceMinor, variant);
    return [{
      minPieces,
      maxPieces: null,
      minPacks: minPieces / variant.packSize,
      maxPacks: null,
      unitPackMinor,
      unitPieceMinor,
      currency: first.currency,
      baseUnitPriceMinor: first.unitPriceMinor,
      baseTier: { minQty: first.minQty, maxQty: first.maxQty },
    }];
  }

  const tiers: PricingVariantTier[] = [];
  for (const rule of sorted) {
    const effectiveBaseMin = Math.max(rule.minQty, rule.moq ?? 1);
    const rawMinPieces = Math.max(effectiveBaseMin * variant.basePackSize, variant.moqPieces);
    const minPieces = ceilToMultiple(rawMinPieces, variant.packSize);
    const maxPieces = rule.maxQty === null ? null : floorToMultiple(rule.maxQty * variant.basePackSize, variant.packSize);
    if (maxPieces !== null && maxPieces < minPieces) continue;
    const { unitPackMinor, unitPieceMinor } = scaledUnitPackMinor(rule.unitPriceMinor, variant);
    tiers.push({
      minPieces,
      maxPieces,
      minPacks: minPieces / variant.packSize,
      maxPacks: maxPieces === null ? null : maxPieces / variant.packSize,
      unitPackMinor,
      unitPieceMinor,
      currency: rule.currency,
      baseUnitPriceMinor: rule.unitPriceMinor,
      baseTier: { minQty: rule.minQty, maxQty: rule.maxQty },
    });
  }
  return tiers;
}

export function computeVariantQuote(
  baseRules: readonly PriceRule[],
  variant: PricingVariant,
  quantity: number,
  quantityUnit: VariantQuantityUnit = "piece",
): VariantQuoteResult {
  if (!isPositiveInt(quantity)) {
    return { status: "invalid_qty", qty: quantity };
  }

  const moqPacks = Math.ceil(variant.moqPieces / variant.packSize);
  let qtyPieces: number;
  let qtyPacks: number;

  if (quantityUnit === "pack") {
    qtyPacks = quantity;
    qtyPieces = quantity * variant.packSize;
    if (qtyPieces < variant.moqPieces) {
      return {
        status: "below_moq",
        qtyPieces,
        moqPieces: variant.moqPieces,
        moqPacks,
        packSize: variant.packSize,
        packUnitLabel: variant.packUnitLabel,
        pieceUnitLabel: variant.pieceUnitLabel,
      };
    }
  } else {
    qtyPieces = quantity;
    if (qtyPieces < variant.moqPieces) {
      return {
        status: "below_moq",
        qtyPieces,
        moqPieces: variant.moqPieces,
        moqPacks,
        packSize: variant.packSize,
        packUnitLabel: variant.packUnitLabel,
        pieceUnitLabel: variant.pieceUnitLabel,
      };
    }
    if (qtyPieces % variant.packSize !== 0) {
      return {
        status: "invalid_pack_multiple",
        qtyPieces,
        packSize: variant.packSize,
        packUnitLabel: variant.packUnitLabel,
        pieceUnitLabel: variant.pieceUnitLabel,
        moqPieces: variant.moqPieces,
      };
    }
    qtyPacks = qtyPieces / variant.packSize;
  }

  if (baseRules.length === 0) {
    return { status: "no_rule", qtyPieces, qtyPacks };
  }

  const sorted = [...baseRules].sort((left, right) => left.minQty - right.minQty);
  const equivalentBaseQty = Math.max(1, Math.floor(qtyPieces / variant.basePackSize));

  const hit = variant.tierMode === "base_first_tier"
    ? sorted[0]!
    : sorted.find((rule) => equivalentBaseQty >= rule.minQty && (rule.maxQty === null || equivalentBaseQty <= rule.maxQty));

  if (!hit) {
    return { status: "no_rule", qtyPieces, qtyPacks };
  }
  if (variant.tierMode === "matched_base_tier" && hit.moq !== null && equivalentBaseQty < hit.moq) {
    const requiredPieces = Math.max(variant.moqPieces, ceilToMultiple(hit.moq * variant.basePackSize, variant.packSize));
    return {
      status: "below_moq",
      qtyPieces,
      moqPieces: requiredPieces,
      moqPacks: Math.ceil(requiredPieces / variant.packSize),
      packSize: variant.packSize,
      packUnitLabel: variant.packUnitLabel,
      pieceUnitLabel: variant.pieceUnitLabel,
    };
  }

  const { unitPackMinor, unitPieceMinor } = scaledUnitPackMinor(hit.unitPriceMinor, variant);
  return {
    status: "ok",
    qtyPieces,
    qtyPacks,
    unitPackMinor,
    unitPieceMinor,
    totalMinor: unitPackMinor * qtyPacks,
    currency: hit.currency,
    baseUnitPriceMinor: hit.unitPriceMinor,
    equivalentBaseQty,
    baseTier: { minQty: hit.minQty, maxQty: hit.maxQty },
    variant,
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function buildTermRegex(term: string): RegExp {
  const normalized = term.normalize("NFKC").trim().replace(/\s+/gu, " ");
  const escaped = escapeRegExp(normalized).replace(/\\ /gu, "\\s+");
  const asciiOnly = /^[A-Za-z0-9\s\-_/]+$/u.test(normalized);
  return new RegExp(asciiOnly ? `(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])` : escaped, "iu");
}

export type VariantTextMatch =
  | { status: "none" }
  | { status: "unique"; variant: PricingVariant; matchedTerm: string; strippedText: string }
  | { status: "ambiguous"; candidates: PricingVariant[] };

export function matchPricingVariantInText(
  text: string,
  variants: readonly PricingVariant[],
): VariantTextMatch {
  const normalized = text.normalize("NFKC").trim();
  if (!normalized) return { status: "none" };

  const active = variants.filter((variant) => variant.status === "active");
  if (active.length === 0) return { status: "none" };

  const candidates: Array<{ variant: PricingVariant; term: string; regex: RegExp }> = [];
  for (const variant of active) {
    const terms = [variant.name, ...variant.aliases]
      .map((item) => item.trim())
      .filter(Boolean);
    for (const term of terms) {
      candidates.push({ variant, term, regex: buildTermRegex(term) });
    }
  }
  // Prefer the longest specific match so a short alias cannot shadow a fuller name.
  candidates.sort((left, right) => right.term.length - left.term.length);

  const matched = new Map<number, { variant: PricingVariant; term: string; regex: RegExp }>();
  for (const candidate of candidates) {
    if (matched.has(candidate.variant.id)) continue;
    if (candidate.regex.test(normalized)) {
      matched.set(candidate.variant.id, candidate);
    }
  }

  if (matched.size === 0) return { status: "none" };
  if (matched.size > 1) {
    return { status: "ambiguous", candidates: [...matched.values()].map((item) => item.variant) };
  }

  const hit = [...matched.values()][0]!;
  const strippedText = normalized
    .replace(new RegExp(hit.regex.source, "giu"), " ")
    .replace(/\s+/gu, " ")
    .trim();
  return { status: "unique", variant: hit.variant, matchedTerm: hit.term, strippedText };
}

export function formatMultiplier(multiplier: number): string {
  return Number(multiplier.toFixed(4)).toString();
}

export function formatVariantTierLine(tier: PricingVariantTier, variant: PricingVariant): string {
  const packRange = tier.maxPacks === null
    ? `${tier.minPacks}+ ${variant.packUnitLabel}`
    : tier.minPacks === tier.maxPacks
      ? `${tier.minPacks} ${variant.packUnitLabel}`
      : `${tier.minPacks}–${tier.maxPacks} ${variant.packUnitLabel}`;
  const pieceRange = tier.maxPieces === null
    ? `${tier.minPieces}+ ${variant.pieceUnitLabel}`
    : tier.minPieces === tier.maxPieces
      ? `${tier.minPieces} ${variant.pieceUnitLabel}`
      : `${tier.minPieces}–${tier.maxPieces} ${variant.pieceUnitLabel}`;
  const piecePrice = tier.unitPieceMinor !== null
    ? ` (${formatMinor(tier.unitPieceMinor)} ${tier.currency}/${variant.pieceUnitLabel})`
    : "";
  return `${packRange} (${pieceRange}): ${formatMinor(tier.unitPackMinor)} ${tier.currency}/${variant.packUnitLabel}${piecePrice}`;
}

export function formatPricingVariantPolicy(variant: PricingVariant): string {
  const moqPacks = Math.ceil(variant.moqPieces / variant.packSize);
  const tierRule = variant.tierMode === "matched_base_tier"
    ? `按同等${variant.pieceUnitLabel}数折算常规${variant.baseUnitLabel}数并匹配对应阶梯档位`
    : "按常规价格表基础首档折算";
  const scope = variant.appliesTo === "all"
    ? variant.excludedProductCodes.length > 0
      ? `全线常规产品适用（排除：${variant.excludedProductCodes.join("、")}）`
      : "全线常规产品适用"
    : `仅适用于指定产品（${variant.includedProductCodes.join("、")}）`;
  return [
    `Special packaging/variant: ${variant.name}${variant.aliases.length ? ` (aliases: ${variant.aliases.join(", ")})` : ""}`,
    `Packaging: ${variant.packSize} ${variant.pieceUnitLabel}/${variant.packUnitLabel} (base catalog is ${variant.basePackSize} ${variant.pieceUnitLabel}/${variant.baseUnitLabel})`,
    `MOQ: ${variant.moqPieces} ${variant.pieceUnitLabel} (${moqPacks} ${variant.packUnitLabel}); sold in multiples of ${variant.packSize} ${variant.pieceUnitLabel}`,
    `Price rule: ${formatMultiplier(variant.multiplier)}x base catalog price per ${variant.pieceUnitLabel} (${tierRule})`,
    `Eligibility: ${scope}`,
    variant.notes ? `Notes: ${variant.notes}` : null,
  ].filter((line): line is string => line !== null).join("\n");
}
