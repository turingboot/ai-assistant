import { describe, expect, it } from "vitest";
import { conversationContextTokens } from "../../src/runtime.js";

describe("rolling conversation window", () => {
  it("uses Pi token estimates for prose and large tool results", () => {
    const proseOnly = conversationContextTokens([
      { role: "user", content: "Retatrutide price" },
      { role: "assistant", content: [{ type: "text", text: "RT10 is available." }] },
    ]);
    const withToolOutput = conversationContextTokens([
      { role: "user", content: "Retatrutide price" },
      { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "search_products", arguments: { query: "Retatrutide" } }] },
      { role: "toolResult", toolCallId: "call-1", toolName: "search_products", content: [{ type: "text", text: "x".repeat(4_000) }] },
      { role: "assistant", content: [{ type: "text", text: "RT10 is available." }] },
    ]);

    expect(proseOnly).toBeGreaterThan(0);
    expect(withToolOutput).toBeGreaterThan(proseOnly + 900);
  });
});
