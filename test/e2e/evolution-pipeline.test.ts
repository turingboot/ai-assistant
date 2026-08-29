import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EvolutionClient } from "../../src/channel/evolution.js";
import { loadConfig } from "../../src/config.js";
import type { Database } from "../../src/db/database.js";
import {
  getRecentMessages,
  listPendingInboundMessages,
  recordInbound,
} from "../../src/domain/postgres/conversations.js";
import { upsertChannelInstanceStatus } from "../../src/domain/postgres/channels.js";
import { createRuntime, type Runtime } from "../../src/runtime.js";
import { createFauxBrainModel } from "../helpers/fauxModel.js";
import { createPostgresTestDatabase } from "../helpers/postgres.js";

const META_SECRET = "meta-app-secret";
const EVOLUTION_TOKEN = "evolution-webhook-token-2026";
const QR_KEY = "evolution:qr-one:8613800001111@s.whatsapp.net";

let db: Database;
let dispose: () => Promise<void>;

beforeEach(async () => {
  const fixture = await createPostgresTestDatabase();
  db = fixture.db;
  dispose = fixture.dispose;
});
afterEach(async () => { await dispose(); });

async function harness(): Promise<{
  runtime: Runtime;
  qrSent: Array<{ to: string; text: string }>;
  metaSent: Array<{ to: string; text: string }>;
}> {
  const qrSent: Array<{ to: string; text: string }> = [];
  const metaSent: Array<{ to: string; text: string }> = [];
  const fauxes = new Map<string, ReturnType<typeof createFauxBrainModel>>();
  const evolution: EvolutionClient = {
    instance: "qr-one",
    sendText: vi.fn(async (to, text) => {
      qrSent.push({ to, text });
      return { sent: true, messageIds: [`qr-out-${qrSent.length}`] };
    }),
    connectionStatus: vi.fn(async () => ({ state: "open" })),
  };
  const config = loadConfig({
    MODEL: "faux/faux-model",
    WHATSAPP_VERIFY_TOKEN: "meta-verify",
    WHATSAPP_APP_SECRET: META_SECRET,
    WHATSAPP_ACCESS_TOKEN: "meta-token",
    WHATSAPP_PHONE_NUMBER_ID: "meta-phone-one",
    EVOLUTION_ENABLED: "true",
    EVOLUTION_BASE_URL: "http://evolution.internal:8080",
    EVOLUTION_API_KEY: "evolution-key",
    EVOLUTION_INSTANCE: "qr-one",
    EVOLUTION_WEBHOOK_TOKEN: EVOLUTION_TOKEN,
  });
  const runtime = await createRuntime({
    config,
    db,
    shopName: "测试商城",
    modelFor: (waId) => {
      let faux = fauxes.get(waId);
      if (!faux) {
        faux = createFauxBrainModel();
        faux.setScript(waId === QR_KEY
          ? [faux.text("QR 第一轮"), faux.text("QR 连续第二轮")]
          : [faux.text("Meta 独立会话")]);
        fauxes.set(waId, faux);
      }
      return { model: faux.model, modelRuntime: faux.modelRuntime };
    },
    graph: async (payload) => {
      if (payload.to && payload.text?.body) metaSent.push({ to: payload.to, text: payload.text.body });
      return { messageId: `meta-out-${metaSent.length}` };
    },
    evolution,
    settingsOverride: {
      debounceMs: 5,
      maxConcurrentTurns: 2,
      delayMinMs: 0,
      delayMaxMs: 0,
      delayPerCharMs: 0,
      delayCapMs: 0,
    },
  });
  return { runtime, qrSent, metaSent };
}

function evolutionPayload(id: string, text: string): string {
  return JSON.stringify({
    event: "MESSAGES_UPSERT",
    instance: "qr-one",
    data: {
      key: { remoteJid: "8613800001111@s.whatsapp.net", fromMe: false, id },
      message: { conversation: text },
      messageTimestamp: Math.floor(Date.now() / 1000),
    },
  });
}

function metaPayload(id: string, text: string): string {
  return JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ value: {
      metadata: { phone_number_id: "meta-phone-one" },
      messages: [{
        from: "8613800001111",
        id,
        timestamp: String(Math.floor(Date.now() / 1000)),
        type: "text",
        text: { body: text },
      }],
    } }] }],
  });
}

describe("Meta + Evolution dual-channel pipeline", () => {
  it("replays an inbound row left unprocessed by a previous process", async () => {
    await recordInbound(db, {
      waId: QR_KEY,
      wamid: "qr-recover-1",
      idempotencyKey: "evolution:qr-one:qr-recover-1",
      channel: "evolution",
      accountId: "qr-one",
      externalUserId: "8613800001111@s.whatsapp.net",
      displayPhone: "8613800001111",
      text: "进程退出前已入库",
      ts: Date.now(),
    });

    const h = await harness();
    await h.runtime.dispatcher.drain();

    expect(h.qrSent).toEqual([{
      to: "8613800001111@s.whatsapp.net",
      text: "QR 第一轮",
    }]);
    await expect(listPendingInboundMessages(db)).resolves.toEqual([]);
  });

  it("routes replies correctly, keeps QR continuity, and durably deduplicates retries", async () => {
    const h = await harness();
    const postQr = (id: string, text: string) => h.runtime.app.request("/webhook/evolution", {
      method: "POST",
      headers: { authorization: `Bearer ${EVOLUTION_TOKEN}`, "content-type": "application/json" },
      body: evolutionPayload(id, text),
    });

    expect((await postQr("qr-in-1", "第一轮")).status).toBe(200);
    await h.runtime.dispatcher.drain();
    expect((await postQr("qr-in-1", "第一轮重复投递")).status).toBe(200);
    await h.runtime.dispatcher.drain();
    expect((await postQr("qr-in-2", "继续问第二轮")).status).toBe(200);
    await h.runtime.dispatcher.drain();

    expect(h.qrSent).toEqual([
      { to: "8613800001111@s.whatsapp.net", text: "QR 第一轮" },
      { to: "8613800001111@s.whatsapp.net", text: "QR 连续第二轮" },
    ]);
    expect(h.metaSent).toEqual([]);
    expect(await getRecentMessages(db, QR_KEY, 10)).toHaveLength(4);

    const rawMeta = metaPayload("meta-in-1", "官方通道消息");
    const signature = `sha256=${createHmac("sha256", META_SECRET).update(rawMeta).digest("hex")}`;
    expect((await h.runtime.app.request("/webhook", {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": signature },
      body: rawMeta,
    })).status).toBe(200);
    await h.runtime.dispatcher.drain();

    expect(h.metaSent).toEqual([{ to: "8613800001111", text: "Meta 独立会话" }]);
    expect(h.qrSent).toHaveLength(2);
    expect(await getRecentMessages(db, "8613800001111", 10)).toHaveLength(2);
  });

  it("reports the current Evolution probe failure instead of a stale open state", async () => {
    await upsertChannelInstanceStatus(db, {
      channel: "evolution",
      accountId: "qr-one",
      state: "open",
    });
    const config = loadConfig({
      MODEL: "faux/faux-model",
      WHATSAPP_VERIFY_TOKEN: "meta-verify",
      WHATSAPP_APP_SECRET: META_SECRET,
      WHATSAPP_ACCESS_TOKEN: "meta-token",
      WHATSAPP_PHONE_NUMBER_ID: "meta-phone-one",
      EVOLUTION_ENABLED: "true",
      EVOLUTION_BASE_URL: "http://evolution.internal:8080",
      EVOLUTION_API_KEY: "evolution-key",
      EVOLUTION_INSTANCE: "qr-one",
      EVOLUTION_WEBHOOK_TOKEN: EVOLUTION_TOKEN,
    });
    const faux = createFauxBrainModel();
    const runtime = await createRuntime({
      config,
      db,
      shopName: "测试商城",
      adminPassword: "status-pass",
      modelFor: () => ({ model: faux.model, modelRuntime: faux.modelRuntime }),
      graph: async () => ({ messageId: "unused" }),
      evolution: {
        instance: "qr-one",
        sendText: async () => ({ sent: true }),
        connectionStatus: async () => {
          throw new Error("Evolution timeout");
        },
      },
    });
    const authorization = `Basic ${Buffer.from("admin:status-pass").toString("base64")}`;

    const response = await runtime.app.request("/admin/api/channels", {
      headers: { authorization },
    });
    const body = await response.json() as { channels: Array<{ channel: string; state: string; error?: string }> };
    const evolution = body.channels.find((channel) => channel.channel === "evolution");

    expect(evolution).toMatchObject({ state: "unreachable", error: "Evolution timeout" });
  });
});
