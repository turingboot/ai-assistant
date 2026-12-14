import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import type { ProductInput, Product } from "./products.js";
import type { PriceRule } from "./quote.js";
import type { KnowledgeDocument } from "./knowledge.js";
import type { Faq } from "./faqs.js";
import type { NormalizedPricingVariantInput, PricingVariant } from "./pricingVariants.js";

const text = (maxLength: number) => Type.String({ minLength: 1, maxLength, pattern: "\\S" });
const optionalText = (maxLength: number) => Type.Optional(Type.Union([Type.String({ maxLength }), Type.Null()]));
const nullableInteger = Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]);
export const ImportProposalSchema = Type.Object({
  products: Type.Array(Type.Object({
    code: text(100), name: Type.Optional(text(300)),
    description: optionalText(12000), spec: optionalText(1000),
    priceRules: Type.Optional(Type.Array(Type.Object({
      minQty: Type.Integer({ minimum: 1 }), maxQty: nullableInteger,
      unitPriceMinor: Type.Integer({ minimum: 0, maximum: 1000000000, description: "最小货币单位；例如 12.50 USD 填 1250" }),
      currency: Type.String({ pattern: "^[A-Z]{3}$" }), moq: nullableInteger,
    }, { additionalProperties: false }), { minItems: 1, maxItems: 20, description: "仅明确修改价格时填写；省略保留原价。填写时替换整组阶梯价。" })),
  }, { additionalProperties: false }), { maxItems: 30 }),
  faqs: Type.Array(Type.Object({ question: text(1000), answer: text(12000), productCode: optionalText(100) }, { additionalProperties: false }), { maxItems: 20 }),
  documents: Type.Array(Type.Object({ title: text(300), content: text(60000) }, { additionalProperties: false }), { maxItems: 5 }),
  pricingVariants: Type.Optional(Type.Array(Type.Object({
    name: text(100),
    aliases: Type.Optional(Type.Array(text(100), { maxItems: 20 })),
    multiplier: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 1000, description: "相对常规价格表同支数的倍率，例如 2 或 1.6" })),
    basePackSize: Type.Optional(Type.Integer({ minimum: 1, maximum: 100000, description: "常规价格表每单位包含支数，例如 10 支一盒填 10" })),
    baseUnitLabel: Type.Optional(text(30)),
    packSize: Type.Optional(Type.Integer({ minimum: 1, maximum: 100000, description: "本特殊规格每组包含支数，例如 100 支一组填 100" })),
    packUnitLabel: Type.Optional(text(30)),
    pieceUnitLabel: Type.Optional(text(30)),
    moqPieces: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000000, description: "最低起订量（按支计），例如 100 支填 100" })),
    tierMode: Type.Optional(Type.Union([Type.Literal("matched_base_tier"), Type.Literal("base_first_tier")])),
    appliesTo: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("include")])),
    includedProductCodes: Type.Optional(Type.Array(text(100), { maxItems: 500 })),
    excludedProductCodes: Type.Optional(Type.Array(text(100), { maxItems: 500 })),
    notes: optionalText(2000),
    status: Type.Optional(Type.Union([Type.Literal("active"), Type.Literal("disabled")])),
  }, { additionalProperties: false }), { maxItems: 20 })),
}, { additionalProperties: false });
export type ImportProposal = Static<typeof ImportProposalSchema>;
export function validateImportProposal(input: unknown): asserts input is ImportProposal {
  if (!Check(ImportProposalSchema, input)) throw new Error("导入草稿字段无效，请补全必填字段并检查数量、价格、倍率与币种");
  if (input.products.length + input.faqs.length + input.documents.length + (input.pricingVariants?.length ?? 0) === 0) throw new Error("草稿不能为空");
  if (JSON.stringify(input).length > 160000) throw new Error("单次草稿过大，请分批导入");
}
export type ProductSnapshot = Product & { priceRules: PriceRule[] };
export type FaqSnapshot = Faq & { status: "active" | "disabled"; productCode: string | null };
export type ImportChange =
  | { kind: "product"; key: string; before: ProductSnapshot | null; after: ProductInput }
  | { kind: "faq"; key: string; before: FaqSnapshot | null; after: { question: string; answer: string; productCode: string | null } }
  | { kind: "document"; key: string; before: KnowledgeDocument | null; after: { title: string; content: string } }
  | { kind: "pricing_variant"; key: string; before: PricingVariant | null; after: NormalizedPricingVariantInput };
export interface ImportMessage {
  role: "user" | "assistant";
  text: string;
  source?: { filename: string; content: string };
  createdAt: number;
}
export interface ImportResult { productCodes: string[]; faqIds: number[]; documentIds: number[]; pricingVariantNames: string[]; }
export interface ImportDraft { id: string; status: "pending" | "applied" | "superseded"; changes: ImportChange[]; result: ImportResult | null; }
