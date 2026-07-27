import { describe, expect, it } from "vitest";
import { resolveCustomerLanguage } from "../src/runtime.js";

describe("customer conversation language", () => {
  it("inherits language for neutral SKUs and switches only when the customer uses a clear language", () => {
    const languages = new Map<string, "zh" | "en" | "es">();
    const customer = "customer-1";

    expect(resolveCustomerLanguage(languages, customer, "Please send me the price list")).toBe("en");
    expect(resolveCustomerLanguage(languages, customer, "AOD9604")).toBe("en");

    expect(resolveCustomerLanguage(languages, customer, "请问这个产品有什么规格？")).toBe("zh");
    expect(resolveCustomerLanguage(languages, customer, "AOD9604")).toBe("zh");

    expect(resolveCustomerLanguage(languages, customer, "Tell me about the price of this product.")).toBe("en");
    expect(resolveCustomerLanguage(languages, customer, "AOD9604")).toBe("en");
  });
});
