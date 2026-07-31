import { describe, expect, it } from "vitest";
import { createChatRoutes, type ChatBackend } from "../../src/admin/chat.js";

describe("debug chat API", () => {
  it("returns the backend reply and exposes its tool metadata", async () => {
    const backend: ChatBackend = {
      send: async () => ({ reply: "报价已确认", tools: ["get_quote"], ms: 18 }),
      reset: () => {},
      resetAll: () => {},
    };
    const app = createChatRoutes(backend, "test/model");

    const response = await app.request("http://localhost/admin/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "请报价" }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      modelLabel: "test/model",
      transcript: [
        { role: "customer", text: "请报价" },
        { role: "bot", text: "报价已确认", tools: ["get_quote"], ms: 18 },
      ],
    });
  });
});
