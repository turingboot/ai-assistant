import { describe, expect, it } from "vitest";
import { conversationMessageCount } from "../../src/runtime.js";

describe("rolling conversation window", () => {
  it("counts customer and assistant prose but not tool-call chains", () => {
    expect(conversationMessageCount([
      { role: "user", content: "Retatrutide price" },
      { role: "assistant", content: [{ type: "toolCall", name: "search_products" }] },
      { role: "toolResult", content: [] },
      { role: "assistant", content: [{ type: "toolCall", name: "get_quote" }] },
      { role: "toolResult", content: [] },
      { role: "assistant", content: [{ type: "text", text: "RT10 is available." }] },
    ])).toBe(2);
  });
});
