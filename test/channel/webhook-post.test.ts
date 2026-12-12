/**
 * T2:POST /webhook 的完整管线(SPEC FR7.1 / FR7.2)。
 *
 * 顺序至关重要,取自 hermes _handle_webhook:
 *   体积上限 → app_secret 缺失则 503 → **先验签后解析** → 去重 → 异步派发 → 恒 200
 *
 * 「恒 200」是关键:签名通过后无论后续发生什么都回 200。否则 Meta 会重试,
 * 一个下游 bug 会被放大成同一条消息反复处理。
 */
import { createHmac } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { createApp, type AppDeps } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";

const SECRET = "app-secret";

function makeApp(overrides: { onMessage?: AppDeps["onMessage"]; appSecret?: string } = {}) {
  const config = loadConfig({
    WHATSAPP_VERIFY_TOKEN: "vt",
    // MODEL is required by loadConfig; the webhook layer never reads it.
    MODEL: "openai-compat/test",
    ...(overrides.appSecret === undefined ? { WHATSAPP_APP_SECRET: SECRET } : {}),
    ...(overrides.appSecret ? { WHATSAPP_APP_SECRET: overrides.appSecret } : {}),
  });
  return createApp(config, { onMessage: overrides.onMessage ?? (() => {}) });
}

function post(app: ReturnType<typeof makeApp>, body: string, signature?: string) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (signature !== undefined) headers["x-hub-signature-256"] = signature;
  return app.request("/webhook", { method: "POST", headers, body });
}

function sign(body: string, secret = SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

function messageBatch(...ids: string[]): string {
  const messages = ids.map((id) => ({
    from: "8613800001111",
    id,
    timestamp: "1784500000",
    type: "text",
    text: { body: "马克杯多少钱" },
  }));
  return JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ id: "W", changes: [{ field: "messages", value: { messages } }] }],
  });
}

const messageBody = messageBatch("wamid.AAA");

describe("POST /webhook — 签名校验", () => {
  it("签名正确 → 200 并派发消息", async () => {
    const seen: unknown[] = [];
    const app = makeApp({ onMessage: (m) => { seen.push(m); } });
    const res = await post(app, messageBody, sign(messageBody));

    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ waId: "8613800001111", text: "马克杯多少钱" });
  });

  it("签名错误 → 401,且不派发", async () => {
    const seen: unknown[] = [];
    const app = makeApp({ onMessage: (m) => { seen.push(m); } });
    const res = await post(app, messageBody, sign(messageBody, "wrong"));

    expect(res.status).toBe(401);
    expect(seen).toEqual([]);
  });

  it("缺签名头 → 401", async () => {
    expect((await post(makeApp(), messageBody)).status).toBe(401);
  });

  it("app_secret 未配置 → 503(拒绝服务,而不是裸奔放行)", async () => {
    const seen: unknown[] = [];
    const app = makeApp({ appSecret: "", onMessage: (m) => { seen.push(m); } });
    const res = await post(app, messageBody, sign(messageBody));

    expect(res.status).toBe(503);
    expect(seen).toEqual([]);
  });
});

describe("POST /webhook — 体积上限", () => {
  it("超大载荷 → 413,且不解析", async () => {
    const huge = JSON.stringify({ pad: "x".repeat(3 * 1024 * 1024 + 10) });
    const res = await post(makeApp(), huge, sign(huge));
    expect(res.status).toBe(413);
  });
});

describe("POST /webhook — 去重(FR7.2)", () => {
  it("Meta 重投同一 wamid 时只派发一次,但仍回 200", async () => {
    const seen: unknown[] = [];
    const app = makeApp({ onMessage: (m) => { seen.push(m); } });

    const first = await post(app, messageBody, sign(messageBody));
    const second = await post(app, messageBody, sign(messageBody));

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(seen).toHaveLength(1);
  });

  it("单条落库失败不影响同批后续消息，重投只处理失败项", async () => {
    const attempts: string[] = [];
    const app = makeApp({
      onMessage: async ({ wamid }) => {
        attempts.push(wamid);
        if (attempts.length === 1) throw new Error("storage unavailable");
      },
    });
    const body = messageBatch("wamid.AAA", "wamid.BBB");
    const deliver = () => post(app, body, sign(body));

    expect((await deliver()).status).toBe(200);
    expect(attempts).toEqual(["wamid.AAA", "wamid.BBB"]);
    expect((await deliver()).status).toBe(200);
    expect((await deliver()).status).toBe(200);
    expect(attempts).toEqual(["wamid.AAA", "wamid.BBB", "wamid.AAA"]);
  });

  it.each([false, true])("并发重投串行交接，成功后跳过重复项（首次失败 %s）", async (failFirst) => {
    const events: string[] = [];
    const app = makeApp({
      onMessage: async () => {
        const first = events.length === 0;
        events.push("start");
        await setImmediate();
        if (first && failFirst) {
          events.push("failed");
          throw new Error("storage unavailable");
        }
        events.push("saved");
      },
    });
    const deliver = () => post(app, messageBody, sign(messageBody));
    const responses = await Promise.all([deliver(), deliver(), deliver()]);
    expect(responses.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(events).toEqual(failFirst ? ["start", "failed", "start", "saved"] : ["start", "saved"]);
  });
});

describe("POST /webhook — 恒 200(防 Meta 重试风暴)", () => {
  it("派发过程抛错时仍回 200,错误被吞掉", async () => {
    const app = makeApp({
      onMessage: () => {
        throw new Error("下游炸了");
      },
    });
    const res = await post(app, messageBody, sign(messageBody));
    expect(res.status).toBe(200);
  });

  it("非 JSON 消息体(签名正确)仍回 200", async () => {
    const junk = "这不是 JSON";
    const res = await post(makeApp(), junk, sign(junk));
    expect(res.status).toBe(200);
  });

  it("状态回执类载荷回 200 且不派发", async () => {
    const statuses = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [{ id: "W", changes: [{ field: "messages", value: { statuses: [{ status: "read" }] } }] }],
    });
    const seen: unknown[] = [];
    const app = makeApp({ onMessage: (m) => { seen.push(m); } });
    const res = await post(app, statuses, sign(statuses));

    expect(res.status).toBe(200);
    expect(seen).toEqual([]);
  });
});

describe("POST /webhook — 异步派发", () => {
  it("派发是异步的:慢的下游不拖慢 200 响应", async () => {
    const app = makeApp({
      onMessage: () => {
        // 同步阻塞会体现在响应时间上;这里用微任务模拟异步下游
        void new Promise((r) => setTimeout(r, 300));
      },
    });
    const started = Date.now();
    const res = await post(app, messageBody, sign(messageBody));
    expect(res.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(200);
  });
});
