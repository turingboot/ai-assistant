import { describe, expect, it } from "vitest";
import { createAdminApp } from "../../src/admin/server.js";
import { createChatRoutes, type ChatBackend } from "../../src/admin/chat.js";
import { createPostgresTestDatabase } from "../helpers/postgres.js";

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
      processing: false,
      transcript: [
        { role: "customer", text: "请报价" },
        { role: "bot", text: "报价已确认", tools: ["get_quote"], ms: 18 },
      ],
    });
  });

  it("redirects the retired /admin/ui path to the React admin at /admin/chat", async () => {
    const fixture = await createPostgresTestDatabase();
    try {
      const app = await createAdminApp({
        db: fixture.db,
        password: "test-password",
        chat: {
          send: async () => ({ reply: "ok", tools: [], ms: 1 }),
          reset: () => {},
          resetAll: () => {},
        },
      });
      const authorization = `Basic ${Buffer.from("admin:test-password").toString("base64")}`;
      const response = await app.request("/admin/ui", { headers: { authorization }, redirect: "manual" });

      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe("/admin/chat");
    } finally {
      await fixture.dispose();
    }
  });
});
