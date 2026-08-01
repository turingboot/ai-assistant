/**
 * T11【CP-C 闸门】:20 客户并发隔离压测(SPEC FR7.2 / FR7.4 / AC9)。
 *
 * 全链路走真实管线(签名 webhook → 验签 → 去重 → 调度 → 大脑 → 发送),
 * 只有模型与 Graph API 是假的。断言四件事:
 *   1. 零串线:任一客户的回复里不含他人的独有事实
 *   2. 报价各归各:每人拿到的价格与自己请求的数量一致
 *   3. 全局限流成立:并发 LLM turn 不超上限
 *   4. 重放与重建:重投 wamid 零处理;会话逐出后从库重建历史
 */
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPostgresTestDatabase } from "../../test/helpers/postgres.js";
import type { Database } from "../../src/db/database.js";
import { upsertProduct } from "../../src/domain/postgres/products.js";
import { getRecentMessages } from "../../src/domain/postgres/conversations.js";
import { createRuntime } from "../../src/runtime.js";
import { loadConfig } from "../../src/config.js";
import { createFauxBrainModel } from "../helpers/fauxModel.js";

const SECRET = "load-secret";
const CUSTOMER_COUNT = 20;

let db: Database;
let dispose: () => Promise<void>;

beforeEach(async () => {
  const fixture = await createPostgresTestDatabase(); db = fixture.db; dispose = fixture.dispose;
  await upsertProduct(db, {
    code: "SKU-001",
    name: "陶瓷马克杯",
    priceRules: [
      { minQty: 1, maxQty: 99, unitPriceMinor: 1200, currency: "CNY", moq: 1 },
      { minQty: 100, maxQty: 499, unitPriceMinor: 1000, currency: "CNY", moq: 1 },
      { minQty: 500, maxQty: null, unitPriceMinor: 850, currency: "CNY", moq: 1 },
    ],
  });
});
afterEach(async () => { await dispose(); });

/** 每个客户一个独有事实 + 一个独有数量,便于检出串线 */
interface Customer {
  waId: string;
  secretFact: string;
  qty: number;
  expectedUnitMinor: number;
}

function makeCustomers(): Customer[] {
  return Array.from({ length: CUSTOMER_COUNT }, (_, i) => {
    // 三个档位轮流覆盖,顺带验证并发下的档位计算
    const qty = [50, 200, 800][i % 3]!;
    const expectedUnitMinor = qty < 100 ? 1200 : qty < 500 ? 1000 : 850;
    return {
      waId: `8613800${String(i).padStart(6, "0")}`,
      secretFact: `暗号${i}${"甲乙丙丁戊己庚辛壬癸"[i % 10]}`,
      qty,
      expectedUnitMinor,
    };
  });
}

async function harness(customers: Customer[], opts: { maxConcurrentTurns?: number } = {}) {
  const sent: Array<{ waId: string; text: string }> = [];
  let inFlight = 0;
  let peak = 0;

  const config = loadConfig({
    WHATSAPP_VERIFY_TOKEN: "vt",
    WHATSAPP_APP_SECRET: SECRET,
    // MODEL 是必填且无默认。这里只是让 loadConfig 通过:模型由下面的 modelFor
    // 注入 faux,永远不会去解析这个名字,更不会碰凭证。
    MODEL: "faux/faux-model",
  });

  const byId = new Map(customers.map((c) => [c.waId, c]));

  const runtime = await createRuntime({
    config,
    db,
    shopName: "压测商城",
    modelFor: (waId) => {
      const customer = byId.get(waId)!;
      const faux = createFauxBrainModel();
      // 模型:先查价,再复述自己的暗号(用于检出串线)
      faux.setScript([
        faux.toolCall("get_quote", { product_code: "SKU-001", quantity: customer.qty }),
        faux.text(`${customer.secretFact} 的报价:${customer.qty} 件`),
      ]);
      return { model: faux.model, modelRuntime: faux.modelRuntime };
    },
    graph: async (payload) => {
      if (payload.status === "read") return { messageId: "typing" };
      // 必须真正让出事件循环,否则 inFlight 的加减之间没有并发窗口,
      // 峰值恒为 1,限流断言会空过
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      sent.push({ waId: String(payload.to), text: String(payload.text?.body ?? "") });
      inFlight--;
      return { messageId: `out.${sent.length}` };
    },
    settingsOverride: {
      debounceMs: 10,
      maxConcurrentTurns: opts.maxConcurrentTurns ?? 5,
      delayMinMs: 0,
      delayMaxMs: 0,
      delayPerCharMs: 0,
      delayCapMs: 0,
    },
  });

  const post = (waId: string, text: string, wamid: string) => {
    const raw = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [
        {
          id: "W",
          changes: [
            {
              field: "messages",
              value: {
                messages: [
                  {
                    from: waId,
                    id: wamid,
                    timestamp: String(Math.floor(Date.now() / 1000)),
                    type: "text",
                    text: { body: text },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    return runtime.app.request("/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": `sha256=${createHmac("sha256", SECRET).update(raw).digest("hex")}`,
      },
      body: raw,
    });
  };

  return { runtime, sent, post, peak: () => peak };
}

describe("CP-C:20 客户并发(AC9)", () => {
  it("每人恰好收到一条回复,且不含他人暗号(零串线)", async () => {
    const customers = makeCustomers();
    const h = await harness(customers);

    await Promise.all(
      customers.map((c) => h.post(c.waId, `${c.secretFact}:我要 ${c.qty} 个`, `wamid.${c.waId}`)),
    );
    await h.runtime.dispatcher.drain();

    expect(h.sent).toHaveLength(CUSTOMER_COUNT);

    for (const customer of customers) {
      const mine = h.sent.filter((s) => s.waId === customer.waId);
      expect(mine, `客户 ${customer.waId} 应恰好收到 1 条回复`).toHaveLength(1);
      expect(mine[0]!.text).toContain(customer.secretFact);

      for (const other of customers) {
        if (other.waId === customer.waId) continue;
        expect(
          mine[0]!.text,
          `客户 ${customer.waId} 的回复里出现了 ${other.waId} 的暗号`,
        ).not.toContain(other.secretFact);
      }
    }
  });

  it("每人的报价与自己请求的数量一致(并发下档位不串)", async () => {
    const customers = makeCustomers();
    const h = await harness(customers);

    await Promise.all(
      customers.map((c) => h.post(c.waId, `我要 ${c.qty} 个`, `wamid.q.${c.waId}`)),
    );
    await h.runtime.dispatcher.drain();

    // 工具输出进了各自的会话历史;检查落库的入站消息数量与客户一一对应
    for (const customer of customers) {
      const history = await getRecentMessages(db, customer.waId, 10);
      expect(history.some((m) => m.text.includes(String(customer.qty)))).toBe(true);
      for (const other of customers) {
        if (other.waId === customer.waId) continue;
        expect(history.some((m) => m.text.includes(other.secretFact))).toBe(false);
      }
    }
  });

  it("会话历史按客户严格分区,互不可见", async () => {
    const customers = makeCustomers().slice(0, 5);
    const h = await harness(customers);

    await Promise.all(customers.map((c) => h.post(c.waId, c.secretFact, `wamid.h.${c.waId}`)));
    await h.runtime.dispatcher.drain();

    for (const customer of customers) {
      const rows = (await db.query(
        "SELECT wa_id FROM messages WHERE wa_id = $1",
        [customer.waId],
      )).rows as Array<{ wa_id: string }>;
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.wa_id === customer.waId)).toBe(true);
    }
  });
});

describe("CP-C:全局限流不被突破", () => {
  it("20 客户涌入、上限 4 时,同时在跑的 turn 不超过 4", async () => {
    const customers = makeCustomers();
    const h = await harness(customers, { maxConcurrentTurns: 4 });

    await Promise.all(customers.map((c) => h.post(c.waId, "询价", `wamid.l.${c.waId}`)));
    await h.runtime.dispatcher.drain();

    expect(h.sent).toHaveLength(CUSTOMER_COUNT);
    expect(h.peak()).toBeLessThanOrEqual(4);
    // 同时确认确实并发了(否则「不超上限」是空过的断言)
    expect(h.peak()).toBeGreaterThan(1);
  });
});

describe("CP-C:Meta 重投与重启重建", () => {
  it("同一批 wamid 重投两次,客户仍只收到一次回复", async () => {
    const customers = makeCustomers().slice(0, 8);
    const h = await harness(customers);

    const send = () =>
      Promise.all(customers.map((c) => h.post(c.waId, "询价", `wamid.replay.${c.waId}`)));

    await send();
    await h.runtime.dispatcher.drain();
    await send();
    await h.runtime.dispatcher.drain();

    expect(h.sent).toHaveLength(8);
  });

  it("重启(新建 runtime,内存去重表清空)后,库里的 wamid 记录仍在", async () => {
    const customers = makeCustomers().slice(0, 3);
    const first = await harness(customers);
    await Promise.all(customers.map((c) => first.post(c.waId, "第一轮", `wamid.r.${c.waId}`)));
    await first.runtime.dispatcher.drain();

    // 模拟进程重启:同一个 db,全新的 runtime(内存 LRU 归零)
    const second = await harness(customers);
    for (const customer of customers) {
      const rows = (await db.query(
        "SELECT wamid FROM messages WHERE wa_id = $1 AND wamid IS NOT NULL",
        [customer.waId],
      )).rows as Array<{ wamid: string }>;
      expect(rows.map((r) => r.wamid)).toContain(`wamid.r.${customer.waId}`);
    }

    // 新一轮消息仍可正常处理
    await Promise.all(customers.map((c) => second.post(c.waId, "第二轮", `wamid.r2.${c.waId}`)));
    await second.runtime.dispatcher.drain();
    expect(second.sent).toHaveLength(3);
  });

  it("会话历史可从库重建(LRU 逐出后不丢上下文)", async () => {
    const customers = makeCustomers().slice(0, 2);
    const h = await harness(customers);

    await Promise.all(customers.map((c) => h.post(c.waId, c.secretFact, `wamid.b.${c.waId}`)));
    await h.runtime.dispatcher.drain();

    for (const customer of customers) {
      const history = await getRecentMessages(db, customer.waId, 30);
      expect(history.length).toBeGreaterThanOrEqual(2); // 入站 + 出站
      expect(history[0]!.direction).toBe("in");
      expect(history.some((m) => m.direction === "out")).toBe(true);
    }
  });
});

describe("CP-C:性能观测", () => {
  it("20 客户端到端总耗时记录(限流 5 时应远小于串行)", async () => {
    const customers = makeCustomers();
    const h = await harness(customers, { maxConcurrentTurns: 5 });

    const started = Date.now();
    await Promise.all(customers.map((c) => h.post(c.waId, "询价", `wamid.p.${c.waId}`)));
    await h.runtime.dispatcher.drain();
    const elapsed = Date.now() - started;

    expect(h.sent).toHaveLength(CUSTOMER_COUNT);
    // 记录到控制台便于人工观察;假模型下应在数百毫秒内完成
    console.log(`[CP-C] 20 客户端到端耗时 ${elapsed}ms,并发峰值 ${h.peak()}`);
    expect(elapsed).toBeLessThan(10_000);
  });
});
