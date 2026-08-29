import { describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";

const TOKEN = "evolution-webhook-token-2026";

function app(onMessage = vi.fn(), onEvolutionStatus = vi.fn()) {
  return {
    instance: createApp(loadConfig({
      MODEL: "openai-compat/test",
      WHATSAPP_VERIFY_TOKEN: "meta-verify",
      EVOLUTION_ENABLED: "true",
      EVOLUTION_BASE_URL: "http://evolution.internal:8080",
      EVOLUTION_API_KEY: "api-key",
      EVOLUTION_INSTANCE: "customer-service-qr",
      EVOLUTION_WEBHOOK_TOKEN: TOKEN,
    }), { onMessage, onEvolutionStatus }),
    onMessage,
    onEvolutionStatus,
  };
}

function payload(id = "in-1"): string {
  return JSON.stringify({
    event: "MESSAGES_UPSERT",
    instance: "customer-service-qr",
    data: {
      key: { remoteJid: "8613800001111@s.whatsapp.net", fromMe: false, id },
      message: { conversation: "想了解产品" },
      messageTimestamp: 1_789_000_000,
    },
  });
}

describe("POST /webhook/evolution", () => {
  it("rejects requests without the configured custom bearer token", async () => {
    const h = app();
    const response = await h.instance.request("/webhook/evolution", { method: "POST", body: payload() });
    expect(response.status).toBe(401);
    expect(h.onMessage).not.toHaveBeenCalled();
  });

  it("normalizes authenticated messages; durable storage owns deduplication", async () => {
    const h = app();
    const send = () => h.instance.request("/webhook/evolution", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: payload(),
    });
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(200);
    expect(h.onMessage).toHaveBeenCalledTimes(2);
    expect(h.onMessage).toHaveBeenCalledWith(expect.objectContaining({
      channel: "evolution",
      waId: "evolution:customer-service-qr:8613800001111@s.whatsapp.net",
      idempotencyKey: "evolution:customer-service-qr:in-1",
    }));
  });

  it("returns 503 so Evolution retries when durable handoff fails", async () => {
    const h = app(vi.fn().mockRejectedValue(new Error("database unavailable")));
    const response = await h.instance.request("/webhook/evolution", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: payload(),
    });
    expect(response.status).toBe(503);
  });

  it("records connection state but never dispatches it as customer text", async () => {
    const h = app();
    const response = await h.instance.request("/webhook/evolution", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ event: "CONNECTION_UPDATE", instance: "customer-service-qr", data: { state: "open" } }),
    });
    expect(response.status).toBe(200);
    expect(h.onEvolutionStatus).toHaveBeenCalledWith("customer-service-qr", "open");
    expect(h.onMessage).not.toHaveBeenCalled();
  });
});
