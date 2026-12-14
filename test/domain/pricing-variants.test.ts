import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPostgresTestDatabase } from "../helpers/postgres.js";
import type { Database } from "../../src/db/database.js";
import {
  computeVariantQuote,
  deriveVariantTiers,
  matchPricingVariantInText,
  validatePricingVariantInput,
  variantAppliesToProduct,
  type PricingVariant,
} from "../../src/domain/pricingVariants.js";
import type { PriceRule } from "../../src/domain/quote.js";
import { upsertProduct } from "../../src/domain/postgres/products.js";
import { upsertPricingVariant } from "../../src/domain/postgres/pricingVariants.js";
import { createCustomerTools, type CustomerToolDetails } from "../../src/brain/tools/index.js";
import { lintOutboundPrices } from "../../src/dispatch/priceLint.js";

const BASE_RULES: PriceRule[] = [
  { minQty: 1, maxQty: 19, unitPriceMinor: 12600, currency: "USD", moq: null },
  { minQty: 20, maxQty: 49, unitPriceMinor: 11000, currency: "USD", moq: 20 },
  { minQty: 50, maxQty: null, unitPriceMinor: 9500, currency: "USD", moq: 50 },
];

const DUAL_CHAMBER: PricingVariant = {
  id: 1,
  name: "双腔卡式瓶",
  aliases: ["dual-chamber cartridge", "dual chamber cartridge"],
  multiplier: 2,
  basePackSize: 10,
  baseUnitLabel: "盒",
  packSize: 100,
  packUnitLabel: "组",
  pieceUnitLabel: "支",
  moqPieces: 100,
  tierMode: "matched_base_tier",
  appliesTo: "all",
  includedProductCodes: [],
  excludedProductCodes: [],
  notes: null,
  status: "active",
  createdAt: 1,
  updatedAt: 1,
};

const LIQUID_CARTRIDGE: PricingVariant = {
  ...DUAL_CHAMBER,
  id: 2,
  name: "液体卡式瓶",
  aliases: ["liquid cartridge"],
  multiplier: 1.6,
};

describe("pricing variants pure engine", () => {
  it("validates pack size, multiplier, MOQ multiples, and include scope", () => {
    expect(validatePricingVariantInput({
      name: "双腔卡式瓶",
      multiplier: 2,
      basePackSize: 10,
      packSize: 100,
      moqPieces: 100,
    })).toEqual([]);

    expect(validatePricingVariantInput({
      name: "错误起订量",
      multiplier: 2,
      packSize: 100,
      moqPieces: 150,
    })[0]).toContain("正整数倍");

    expect(validatePricingVariantInput({
      name: "空清单",
      multiplier: 1.6,
      packSize: 100,
      moqPieces: 100,
      appliesTo: "include",
      includedProductCodes: [],
    })[0]).toContain("产品编码");
  });

  it("derives gap-free variant tiers aligned to base catalog tiers", () => {
    const tiers = deriveVariantTiers(BASE_RULES, DUAL_CHAMBER);
    expect(tiers).toEqual([
      {
        minPieces: 100,
        maxPieces: 100,
        minPacks: 1,
        maxPacks: 1,
        unitPackMinor: 252000,
        unitPieceMinor: 2520,
        currency: "USD",
        baseUnitPriceMinor: 12600,
        baseTier: { minQty: 1, maxQty: 19 },
      },
      {
        minPieces: 200,
        maxPieces: 400,
        minPacks: 2,
        maxPacks: 4,
        unitPackMinor: 220000,
        unitPieceMinor: 2200,
        currency: "USD",
        baseUnitPriceMinor: 11000,
        baseTier: { minQty: 20, maxQty: 49 },
      },
      {
        minPieces: 500,
        maxPieces: null,
        minPacks: 5,
        maxPacks: null,
        unitPackMinor: 190000,
        unitPieceMinor: 1900,
        currency: "USD",
        baseUnitPriceMinor: 9500,
        baseTier: { minQty: 50, maxQty: null },
      },
    ]);
  });

  it("computes deterministic quotes for dual-chamber (2x) and liquid (1.6x) cartridges", () => {
    expect(computeVariantQuote(BASE_RULES, DUAL_CHAMBER, 100, "piece")).toMatchObject({
      status: "ok",
      qtyPieces: 100,
      qtyPacks: 1,
      unitPackMinor: 252000,
      unitPieceMinor: 2520,
      totalMinor: 252000,
      equivalentBaseQty: 10,
      currency: "USD",
    });

    expect(computeVariantQuote(BASE_RULES, DUAL_CHAMBER, 2, "pack")).toMatchObject({
      status: "ok",
      qtyPieces: 200,
      qtyPacks: 2,
      unitPackMinor: 220000,
      unitPieceMinor: 2200,
      totalMinor: 440000,
      equivalentBaseQty: 20,
    });

    expect(computeVariantQuote(BASE_RULES, LIQUID_CARTRIDGE, 100, "piece")).toMatchObject({
      status: "ok",
      qtyPieces: 100,
      qtyPacks: 1,
      unitPackMinor: 201600,
      unitPieceMinor: 2016,
      totalMinor: 201600,
    });

    expect(computeVariantQuote(BASE_RULES, LIQUID_CARTRIDGE, 200, "piece")).toMatchObject({
      status: "ok",
      qtyPieces: 200,
      qtyPacks: 2,
      unitPackMinor: 176000,
      unitPieceMinor: 1760,
      totalMinor: 352000,
    });

    expect(computeVariantQuote(BASE_RULES, DUAL_CHAMBER, 50, "piece")).toMatchObject({
      status: "below_moq",
      moqPieces: 100,
      moqPacks: 1,
    });

    expect(computeVariantQuote(BASE_RULES, DUAL_CHAMBER, 150, "piece")).toMatchObject({
      status: "invalid_pack_multiple",
      packSize: 100,
    });

    expect(computeVariantQuote(BASE_RULES, { ...DUAL_CHAMBER, tierMode: "base_first_tier" }, 200, "piece")).toMatchObject({
      status: "ok",
      unitPackMinor: 252000,
      totalMinor: 504000,
    });
  });

  it("matches Chinese names, English aliases, and detects ambiguous multi-variant mentions", () => {
    const matchedZh = matchPricingVariantInText("RT10 双腔卡式瓶 200支", [DUAL_CHAMBER, LIQUID_CARTRIDGE]);
    expect(matchedZh).toMatchObject({ status: "unique", variant: { name: "双腔卡式瓶" }, strippedText: "RT10 200支" });

    const matchedEn = matchPricingVariantInText("Retatrutide 10mg liquid cartridge", [DUAL_CHAMBER, LIQUID_CARTRIDGE]);
    expect(matchedEn).toMatchObject({ status: "unique", variant: { name: "液体卡式瓶" }, strippedText: "Retatrutide 10mg" });

    const ambiguous = matchPricingVariantInText("双腔卡式瓶和液体卡式瓶怎么卖", [DUAL_CHAMBER, LIQUID_CARTRIDGE]);
    expect(ambiguous.status).toBe("ambiguous");

    expect(variantAppliesToProduct({ ...DUAL_CHAMBER, excludedProductCodes: ["RT10"] }, "rt10")).toBe(false);
    expect(variantAppliesToProduct({ ...DUAL_CHAMBER, appliesTo: "include", includedProductCodes: ["RT10"] }, "RT10")).toBe(true);
    expect(variantAppliesToProduct({ ...DUAL_CHAMBER, status: "disabled" }, "RT10")).toBe(false);
  });
});

describe("pricing variants in customer tools and priceLint", () => {
  let db: Database;
  let dispose: () => Promise<void>;

  beforeEach(async () => {
    ({ db, dispose } = await createPostgresTestDatabase());
    await upsertProduct(db, {
      code: "RT10",
      name: "Retatrutide",
      spec: "10mg * 10 vials",
      description: "Research peptide",
      priceRules: BASE_RULES,
    });
    await upsertPricingVariant(db, {
      name: "双腔卡式瓶",
      aliases: ["dual-chamber cartridge"],
      multiplier: 2,
      basePackSize: 10,
      packSize: 100,
      moqPieces: 100,
    });
    await upsertPricingVariant(db, {
      name: "液体卡式瓶",
      aliases: ["liquid cartridge"],
      multiplier: 1.6,
      basePackSize: 10,
      packSize: 100,
      moqPieces: 100,
    });
  });

  afterEach(async () => {
    await dispose();
  });

  async function callTool(name: string, args: Record<string, unknown>) {
    const tool = createCustomerTools({ db, waId: "8613800001111" }).find((item) => item.name === name);
    if (!tool) throw new Error(`Missing tool ${name}`);
    const result = await tool.execute("call-1", args as never, undefined, undefined, undefined as never);
    const body = result.content.map((c) => ("text" in c ? c.text : "")).join("");
    return { body, details: (result.details ?? {}) as CustomerToolDetails };
  }

  it("quotes variant tiers and exact quantities, authorizes priceLint, and tracks live base-price updates", async () => {
    const tierRes = await callTool("get_quote", { query: "RT10 双腔卡式瓶" });
    expect(tierRes.body).toContain("双腔卡式瓶");
    expect(tierRes.body).toContain("2520.00 USD/组");
    expect(tierRes.body).toContain("2200.00 USD/组");
    expect(tierRes.body).toContain("1900.00 USD/组");
    expect(lintOutboundPrices("RT10 双腔卡式瓶：1组(100支) $2,520.00/组（$25.20/支），2–4组 $2,200.00/组。", tierRes.details.prices ?? [])).toEqual({ ok: true });

    const exactRes = await callTool("get_quote", {
      product_code: "RT10",
      variant: "液体卡式瓶",
      quantity: 200,
      quantity_unit: "piece",
    });
    expect(exactRes.body).toContain("1760.00 USD/组");
    expect(exactRes.body).toContain("17.60 USD/支");
    expect(exactRes.body).toContain("3520.00 USD");
    expect(lintOutboundPrices(
      "RT10 液体卡式瓶 200 units（2 组）：单价 $1,760.00/组（$17.60/支），总价 $3,520.00。",
      exactRes.details.prices ?? [],
    )).toEqual({ ok: true });
    expect(lintOutboundPrices(
      "RT10 液体卡式瓶 200 支总价 $3,000.00。",
      exactRes.details.prices ?? [],
    )).toMatchObject({ ok: false, suspicious: ["3,000.00"] });

    // Base price changes immediately flow through to variant quotes.
    await upsertProduct(db, {
      code: "RT10",
      name: "Retatrutide",
      spec: "10mg * 10 vials",
      priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 15000, currency: "USD", moq: null }],
    });
    const updatedRes = await callTool("get_quote", {
      product_code: "RT10",
      variant: "双腔卡式瓶",
      quantity: 1,
      quantity_unit: "pack",
    });
    expect(updatedRes.body).toContain("3000.00 USD/组");
    expect(updatedRes.body).toContain("30.00 USD/支");
    expect(updatedRes.body).toContain("Total: 3000.00 USD");
  });

  it("enforces MOQ, pack multiples, exclusions, search stripping, and knowledge retrieval", async () => {
    const lowRes = await callTool("get_quote", { product_code: "RT10", variant: "双腔卡式瓶", quantity: 50 });
    expect(lowRes.body).toContain("100 支");
    expect(lowRes.body).toMatch(/below MOQ/i);

    const oddRes = await callTool("get_quote", { product_code: "RT10", variant: "双腔卡式瓶", quantity: 150 });
    expect(oddRes.body).toContain("not a multiple of 100");

    const searchRes = await callTool("search_products", { query: "Retatrutide 双腔卡式瓶" });
    expect(searchRes.body).toContain("RT10");
    expect(searchRes.body).toContain("双腔卡式瓶");

    const knowRes = await callTool("retrieve_knowledge", { query: "你们有哪些特殊规格和卡式瓶？" });
    expect(knowRes.body).toContain("双腔卡式瓶");
    expect(knowRes.body).toContain("液体卡式瓶");
    expect(knowRes.body).toContain("100 支/组");

    await upsertPricingVariant(db, {
      name: "双腔卡式瓶",
      multiplier: 2,
      packSize: 100,
      moqPieces: 100,
      excludedProductCodes: ["RT10"],
    });
    const excludedRes = await callTool("get_quote", { product_code: "RT10", variant: "双腔卡式瓶", quantity: 100 });
    expect(excludedRes.body).toContain("not available for RT10");
  });
});
