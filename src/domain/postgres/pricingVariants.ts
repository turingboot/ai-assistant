import type { PostgresDatabase, SqlClient } from "../../db/postgres.js";
import {
  computeVariantQuote,
  deriveVariantTiers,
  matchPricingVariantInText,
  normalizePricingVariantInput,
  validatePricingVariantInput,
  variantAppliesToProduct,
  type PricingVariant,
  type PricingVariantAppliesTo,
  type PricingVariantInput,
  type PricingVariantStatus,
  type PricingVariantTier,
  type PricingVariantTierMode,
  type VariantQuantityUnit,
  type VariantQuoteResult,
  type VariantTextMatch,
} from "../pricingVariants.js";
import { getPriceRules, getProductByCode } from "./products.js";

interface PricingVariantRow {
  id: string;
  name: string;
  aliases: string[] | null;
  multiplier: string;
  base_pack_size: number;
  base_unit_label: string;
  pack_size: number;
  pack_unit_label: string;
  piece_unit_label: string;
  moq_pieces: number;
  tier_mode: PricingVariantTierMode;
  applies_to: PricingVariantAppliesTo;
  included_product_codes: string[] | null;
  excluded_product_codes: string[] | null;
  notes: string | null;
  status: PricingVariantStatus;
  created_at: string;
  updated_at: string;
}

const COLUMNS = `id, name, aliases, multiplier, base_pack_size, base_unit_label,
  pack_size, pack_unit_label, piece_unit_label, moq_pieces, tier_mode,
  applies_to, included_product_codes, excluded_product_codes, notes, status,
  created_at, updated_at`;

function toPricingVariant(row: PricingVariantRow): PricingVariant {
  return {
    id: Number(row.id),
    name: row.name,
    aliases: Array.isArray(row.aliases) ? row.aliases.filter((item): item is string => typeof item === "string") : [],
    multiplier: Number(row.multiplier),
    basePackSize: row.base_pack_size,
    baseUnitLabel: row.base_unit_label,
    packSize: row.pack_size,
    packUnitLabel: row.pack_unit_label,
    pieceUnitLabel: row.piece_unit_label,
    moqPieces: row.moq_pieces,
    tierMode: row.tier_mode,
    appliesTo: row.applies_to,
    includedProductCodes: Array.isArray(row.included_product_codes)
      ? row.included_product_codes.filter((item): item is string => typeof item === "string")
      : [],
    excludedProductCodes: Array.isArray(row.excluded_product_codes)
      ? row.excluded_product_codes.filter((item): item is string => typeof item === "string")
      : [],
    notes: row.notes,
    status: row.status,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export async function listPricingVariants(
  db: SqlClient,
  options: { status?: PricingVariantStatus } = {},
): Promise<PricingVariant[]> {
  if (options.status) {
    const rows = (await db.query<PricingVariantRow>(
      `SELECT ${COLUMNS} FROM pricing_variants WHERE status = $1 ORDER BY id ASC`,
      [options.status],
    )).rows;
    return rows.map(toPricingVariant);
  }
  const rows = (await db.query<PricingVariantRow>(
    `SELECT ${COLUMNS} FROM pricing_variants ORDER BY id ASC`,
  )).rows;
  return rows.map(toPricingVariant);
}

export async function getPricingVariantById(db: SqlClient, id: number): Promise<PricingVariant | undefined> {
  const row = (await db.query<PricingVariantRow>(
    `SELECT ${COLUMNS} FROM pricing_variants WHERE id = $1`,
    [id],
  )).rows[0];
  return row ? toPricingVariant(row) : undefined;
}

export async function getPricingVariantByName(db: SqlClient, name: string): Promise<PricingVariant | undefined> {
  const trimmed = name.trim();
  if (!trimmed) return undefined;
  const row = (await db.query<PricingVariantRow>(
    `SELECT ${COLUMNS} FROM pricing_variants WHERE LOWER(BTRIM(name)) = LOWER($1)`,
    [trimmed],
  )).rows[0];
  return row ? toPricingVariant(row) : undefined;
}

export type UpsertPricingVariantResult =
  | { ok: true; variant: PricingVariant }
  | { ok: false; errors: string[] };

export async function upsertPricingVariantWithin(
  client: SqlClient,
  input: PricingVariantInput,
): Promise<UpsertPricingVariantResult> {
  const errors = validatePricingVariantInput(input);
  if (errors.length > 0) return { ok: false, errors };
  const normalized = normalizePricingVariantInput(input);
  const now = Date.now();
  const existing = await getPricingVariantByName(client, normalized.name);
  if (existing) {
    const row = (await client.query<PricingVariantRow>(
      `UPDATE pricing_variants
       SET name = $1, aliases = $2::jsonb, multiplier = $3, base_pack_size = $4, base_unit_label = $5,
           pack_size = $6, pack_unit_label = $7, piece_unit_label = $8, moq_pieces = $9, tier_mode = $10,
           applies_to = $11, included_product_codes = $12::jsonb, excluded_product_codes = $13::jsonb,
           notes = $14, status = $15, updated_at = $16
       WHERE id = $17
       RETURNING ${COLUMNS}`,
      [
        normalized.name,
        JSON.stringify(normalized.aliases),
        normalized.multiplier,
        normalized.basePackSize,
        normalized.baseUnitLabel,
        normalized.packSize,
        normalized.packUnitLabel,
        normalized.pieceUnitLabel,
        normalized.moqPieces,
        normalized.tierMode,
        normalized.appliesTo,
        JSON.stringify(normalized.includedProductCodes),
        JSON.stringify(normalized.excludedProductCodes),
        normalized.notes,
        normalized.status,
        now,
        existing.id,
      ],
    )).rows[0]!;
    return { ok: true, variant: toPricingVariant(row) };
  }

  const row = (await client.query<PricingVariantRow>(
    `INSERT INTO pricing_variants (
      name, aliases, multiplier, base_pack_size, base_unit_label,
      pack_size, pack_unit_label, piece_unit_label, moq_pieces, tier_mode,
      applies_to, included_product_codes, excluded_product_codes, notes, status,
      created_at, updated_at
    ) VALUES ($1, $2::jsonb, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::jsonb, $14, $15, $16, $16)
    RETURNING ${COLUMNS}`,
    [
      normalized.name,
      JSON.stringify(normalized.aliases),
      normalized.multiplier,
      normalized.basePackSize,
      normalized.baseUnitLabel,
      normalized.packSize,
      normalized.packUnitLabel,
      normalized.pieceUnitLabel,
      normalized.moqPieces,
      normalized.tierMode,
      normalized.appliesTo,
      JSON.stringify(normalized.includedProductCodes),
      JSON.stringify(normalized.excludedProductCodes),
      normalized.notes,
      normalized.status,
      now,
    ],
  )).rows[0]!;
  return { ok: true, variant: toPricingVariant(row) };
}

export async function upsertPricingVariant(
  db: PostgresDatabase,
  input: PricingVariantInput,
): Promise<UpsertPricingVariantResult> {
  return db.withTransaction((client) => upsertPricingVariantWithin(client, input));
}

export async function updatePricingVariantById(
  db: PostgresDatabase,
  id: number,
  input: PricingVariantInput,
): Promise<UpsertPricingVariantResult> {
  const errors = validatePricingVariantInput(input);
  if (errors.length > 0) return { ok: false, errors };
  const normalized = normalizePricingVariantInput(input);
  return db.withTransaction(async (client) => {
    const existing = await getPricingVariantById(client, id);
    if (!existing) return { ok: false, errors: ["特殊规格规则不存在"] };
    const conflict = await getPricingVariantByName(client, normalized.name);
    if (conflict && conflict.id !== id) {
      return { ok: false, errors: [`已存在同名特殊规格：${normalized.name}`] };
    }
    const row = (await client.query<PricingVariantRow>(
      `UPDATE pricing_variants
       SET name = $1, aliases = $2::jsonb, multiplier = $3, base_pack_size = $4, base_unit_label = $5,
           pack_size = $6, pack_unit_label = $7, piece_unit_label = $8, moq_pieces = $9, tier_mode = $10,
           applies_to = $11, included_product_codes = $12::jsonb, excluded_product_codes = $13::jsonb,
           notes = $14, status = $15, updated_at = $16
       WHERE id = $17
       RETURNING ${COLUMNS}`,
      [
        normalized.name,
        JSON.stringify(normalized.aliases),
        normalized.multiplier,
        normalized.basePackSize,
        normalized.baseUnitLabel,
        normalized.packSize,
        normalized.packUnitLabel,
        normalized.pieceUnitLabel,
        normalized.moqPieces,
        normalized.tierMode,
        normalized.appliesTo,
        JSON.stringify(normalized.includedProductCodes),
        JSON.stringify(normalized.excludedProductCodes),
        normalized.notes,
        normalized.status,
        Date.now(),
        id,
      ],
    )).rows[0]!;
    return { ok: true, variant: toPricingVariant(row) };
  });
}

export async function deletePricingVariant(db: SqlClient, id: number): Promise<boolean> {
  const result = await db.query("DELETE FROM pricing_variants WHERE id = $1", [id]);
  return (result.rowCount ?? 0) > 0;
}

export async function findPricingVariantInText(db: SqlClient, text: string): Promise<VariantTextMatch> {
  const variants = await listPricingVariants(db, { status: "active" });
  return matchPricingVariantInText(text, variants);
}

export async function resolvePricingVariant(db: SqlClient, variantRef: string): Promise<VariantTextMatch> {
  const trimmed = variantRef.trim();
  if (!trimmed) return { status: "none" };
  const variants = await listPricingVariants(db, { status: "active" });
  const exact = variants.find((variant) =>
    variant.name.toLocaleLowerCase() === trimmed.toLocaleLowerCase()
    || variant.aliases.some((alias) => alias.toLocaleLowerCase() === trimmed.toLocaleLowerCase()),
  );
  if (exact) return { status: "unique", variant: exact, matchedTerm: trimmed, strippedText: "" };
  return matchPricingVariantInText(trimmed, variants);
}

export type ProductVariantQuoteResult =
  | VariantQuoteResult
  | { status: "product_not_found"; code: string }
  | { status: "variant_not_applicable"; code: string; variant: PricingVariant };

export async function quoteForProductVariant(
  db: SqlClient,
  code: string,
  variant: PricingVariant,
  quantity: number,
  quantityUnit: VariantQuantityUnit = "piece",
): Promise<ProductVariantQuoteResult> {
  const product = await getProductByCode(db, code);
  if (!product) return { status: "product_not_found", code };
  if (!variantAppliesToProduct(variant, product.code)) {
    return { status: "variant_not_applicable", code: product.code, variant };
  }
  const rules = await getPriceRules(db, product.id);
  return computeVariantQuote(rules, variant, quantity, quantityUnit);
}

export async function deriveProductVariantTiers(
  db: SqlClient,
  productId: number,
  productCode: string,
  variant: PricingVariant,
): Promise<{ applicable: boolean; tiers: PricingVariantTier[] }> {
  if (!variantAppliesToProduct(variant, productCode)) {
    return { applicable: false, tiers: [] };
  }
  const rules = await getPriceRules(db, productId);
  return { applicable: true, tiers: deriveVariantTiers(rules, variant) };
}
