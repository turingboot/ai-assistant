import { describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";

function makeApp() {
  // MODEL is required by loadConfig; the webhook layer never reads it.
  const config = loadConfig({ WHATSAPP_VERIFY_TOKEN: "correct-token", MODEL: "openai-compat/test" });
  return createApp(config);
}

function verifyUrl(params: Record<string, string>) {
  const query = new URLSearchParams(params).toString();
  return `/webhook?${query}`;
}

describe("GET /webhook — Meta subscription verify handshake", () => {
  it("echoes hub.challenge with 200 when mode and token are correct", async () => {
    const res = await makeApp().request(
      verifyUrl({
        "hub.mode": "subscribe",
        "hub.verify_token": "correct-token",
        "hub.challenge": "challenge-42",
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("challenge-42");
  });

  it("returns 403 and no challenge when the token is wrong", async () => {
    const res = await makeApp().request(
      verifyUrl({
        "hub.mode": "subscribe",
        "hub.verify_token": "wrong-token",
        "hub.challenge": "challenge-42",
      }),
    );
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain("challenge-42");
  });

  it("returns 403 when hub.mode is not subscribe", async () => {
    const res = await makeApp().request(
      verifyUrl({
        "hub.mode": "unsubscribe",
        "hub.verify_token": "correct-token",
        "hub.challenge": "challenge-42",
      }),
    );
    expect(res.status).toBe(403);
  });

  it("returns 403 when params are missing entirely", async () => {
    const res = await makeApp().request("/webhook");
    expect(res.status).toBe(403);
  });

  it("does not leak timing by comparing tokens of different lengths (still 403)", async () => {
    const res = await makeApp().request(
      verifyUrl({
        "hub.mode": "subscribe",
        "hub.verify_token": "x",
        "hub.challenge": "challenge-42",
      }),
    );
    expect(res.status).toBe(403);
  });
});

describe("POST /webhook — 未配置 app_secret 时的行为", () => {
  it("拒收并回 503(完整管线断言见 webhook-post.test.ts)", async () => {
    const res = await makeApp().request("/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ object: "whatsapp_business_account", entry: [] }),
    });
    expect(res.status).toBe(503);
  });
});

describe("GET /health", () => {
  it("returns 200 ok", async () => {
    const res = await makeApp().request("/health");
    expect(res.status).toBe(200);
  });
});
