import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/client.js";
import { upsertProduct } from "../src/domain/products.js";
import { withPriceFollowUpContext } from "../src/runtime.js";

describe("price follow-up context", () => {
  it("resolves a demonstrative price request to the most recent product", () => {
    const db = createDb(":memory:");
    upsertProduct(db, { code: "AOD10", name: "AOD9604", priceRules: [] });
    upsertProduct(db, { code: "ADA10", name: "Adamax", priceRules: [] });

    const messages = [
      { role: "user", content: "AOD9604 report" },
      { role: "assistant", content: "AOD9604 (AOD10) report found." },
      { role: "user", content: "Adamax report" },
      { role: "assistant", content: "Adamax (ADA10) report found." },
    ];

    const prompt = withPriceFollowUpContext(db, "\u8fd9\u4e2a\u591a\u5c11\u94b1\u554a", messages);

    expect(prompt).toContain('Call get_quote with query "Adamax"');
    expect(prompt).not.toContain('Call get_quote with query "AOD9604"');
  });

  it("does not change an explicit product price request", () => {
    const db = createDb(":memory:");
    upsertProduct(db, { code: "ADA10", name: "Adamax", priceRules: [] });

    expect(withPriceFollowUpContext(db, "Adamax price", [])).toBe("Adamax price");
  });
});
