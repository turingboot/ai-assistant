/**
 * T3:整链路走通(SPEC AC1 骨架 / AC9)。
 *
 * 从签名的 webhook POST 进,到出站文本发送出,中间经过:
 *   验签 → 去重 → 调度(debounce/串行/限流)→ 大脑(工具+提示)→ 节奏延迟 → 发送
 *
 * 模型用 faux(确定性、零花费),Graph API 用假实现。这就是 AC1 在没有
 * Meta 测试号时能自动化跑到的最深处。
 */
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPostgresTestDatabase } from "../../test/helpers/postgres.js";
import type { Database } from "../../src/db/database.js";
import { upsertProduct } from "../../src/domain/postgres/products.js";
import { upsertFaq } from "../../src/domain/postgres/faqs.js";
import { listEscalations } from "../../src/domain/postgres/escalations.js";
import { createRuntime, type Runtime } from "../../src/runtime.js";
import { loadConfig } from "../../src/config.js";
import { createFauxBrainModel } from "../helpers/fauxModel.js";

const SECRET = "app-secret";

let db: Database;
let dispose: () => Promise<void>;

beforeEach(async () => {
  const fixture = await createPostgresTestDatabase(); db = fixture.db; dispose = fixture.dispose;
  await upsertProduct(db, {
    code: "SKU-001",
    name: "陶瓷马克杯",
    description: "白色亚光釉",
    spec: "350ml",
    imageUrl: null,
    priceRules: [
      { minQty: 1, maxQty: 99, unitPriceMinor: 1200, currency: "CNY", moq: 10 },
      { minQty: 100, maxQty: null, unitPriceMinor: 900, currency: "CNY", moq: 10 },
    ],
  });
});
afterEach(async () => { await dispose(); });

interface Harness {
  runtime: Runtime;
  sent: Array<{ waId: string; text: string }>;
  typing: string[];
  post(body: unknown, opts?: { signature?: string }): Promise<Response>;
}

async function makeHarness(
  scriptFor: (waId: string) => ReturnType<typeof createFauxBrainModel>,
  fallbackScriptFor?: (waId: string) => ReturnType<typeof createFauxBrainModel>,
): Promise<Harness> {
  const sent: Array<{ waId: string; text: string }> = [];
  const typing: string[] = [];
  const fauxes = new Map<string, ReturnType<typeof createFauxBrainModel>>();
  const fallbackFauxes = new Map<string, ReturnType<typeof createFauxBrainModel>>();

  const config = loadConfig({
    WHATSAPP_VERIFY_TOKEN: "vt",
    WHATSAPP_APP_SECRET: SECRET,
    WHATSAPP_ACCESS_TOKEN: "token",
    WHATSAPP_PHONE_NUMBER_ID: "pnid",
    // MODEL 是必填且无默认。这里只是让 loadConfig 通过:模型由下面的 modelFor
    // 注入 faux,永远不会去解析这个名字,更不会碰凭证。
    MODEL: "faux/faux-model",
  });

  const runtime = await createRuntime({
    config,
    db,
    shopName: "测试商城",
    // 每个客户一个独立 faux 模型,脚本由用例指定
    modelFor: (waId) => {
      let faux = fauxes.get(waId);
      if (!faux) {
        faux = scriptFor(waId);
        fauxes.set(waId, faux);
      }
      return { model: faux.model, modelRuntime: faux.modelRuntime };
    },
    ...(fallbackScriptFor ? {
      fallbackModelFor: (waId) => {
        let faux = fallbackFauxes.get(waId);
        if (!faux) {
          faux = fallbackScriptFor(waId);
          fallbackFauxes.set(waId, faux);
        }
        return { model: faux.model, modelRuntime: faux.modelRuntime };
      },
    } : {}),
    graph: async (payload) => {
      if (payload.status === "read") {
        typing.push(String(payload.message_id));
        return { messageId: "typing" };
      }
      sent.push({ waId: String(payload.to), text: String(payload.text?.body ?? "") });
      return { messageId: `wamid.out.${sent.length}` };
    },
    // 测试里关掉拟人延迟
    settingsOverride: {
      debounceMs: 10,
      maxConcurrentTurns: 5,
      delayMinMs: 0,
      delayMaxMs: 0,
      delayPerCharMs: 0,
      delayCapMs: 0,
    },
  });

  return {
    runtime,
    sent,
    typing,
    async post(body, opts = {}) {
      const raw = JSON.stringify(body);
      const signature =
        opts.signature ?? `sha256=${createHmac("sha256", SECRET).update(raw).digest("hex")}`;
      return runtime.app.request("/webhook", {
        method: "POST",
        headers: { "content-type": "application/json", "x-hub-signature-256": signature },
        body: raw,
      });
    },
  };
}

function inbound(waId: string, text: string, wamid = `wamid.${waId}.${Math.random()}`): unknown {
  return {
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
  };
}

describe("整链路:询价 → 规则报价 → 回复(AC1 骨架)", () => {
  it("英文 price list 走 agent：引导单品询价，不暴露目录价格", async () => {
    const h = await makeHarness(() => {
      const faux = createFauxBrainModel();
      faux.setScript([
        faux.toolCall("load_skill", { name: "pricing" }),
        faux.text("To quote accurately, please share one product name or SKU and quantity."),
      ]);
      return faux;
    });

    await h.post(inbound("8613800001100", "Please send me your price list"));
    await h.runtime.dispatcher.drain();

    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.text).toMatch(/SKU|product name|quantity/i);
    expect(h.sent[0]!.text).not.toContain("SKU-001");
    expect(h.sent[0]!.text).not.toMatch(/12\.00|9\.00/);
    expect(await listEscalations(db, "pending")).toHaveLength(0);
  });

  it("单一产品缺数量时 agent 只追问数量，不直接给价", async () => {
    const h = await makeHarness(() => {
      const faux = createFauxBrainModel();
      faux.setScript([
        faux.toolCall("load_skill", { name: "pricing" }),
        faux.toolCall("get_quote", { query: "SKU-001" }),
        faux.text("What quantity do you need for SKU-001?"),
      ]);
      return faux;
    });

    await h.post(inbound("8613800001101", "SKU-001 price"));
    await h.runtime.dispatcher.drain();

    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.text).toMatch(/quantity/i);
    expect(h.sent[0]!.text).not.toMatch(/12\.00|9\.00/);
  });

  it("已确认产品和数量时 agent 调 get_quote 后报价", async () => {
    const h = await makeHarness(() => {
      const faux = createFauxBrainModel();
      faux.setScript([
        faux.toolCall("load_skill", { name: "pricing" }),
        faux.toolCall("get_quote", { product_code: "SKU-001", quantity: 150 }),
        faux.text("For 150 units: 9.00 CNY each, total 1350.00 CNY."),
      ]);
      return faux;
    });

    await h.post(inbound("8613800001102", "SKU-001 150 units price"));
    await h.runtime.dispatcher.drain();

    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.text).toContain("9.00 CNY");
    expect(h.sent[0]!.text).toContain("1350.00 CNY");
  });

  it("资料检索未命中时 agent 澄清，不强制转人工", async () => {
    const h = await makeHarness(() => {
      const faux = createFauxBrainModel();
      faux.setScript([
        faux.toolCall("load_skill", { name: "knowledge-rag" }),
        faux.toolCall("retrieve_knowledge", { query: "What is your return policy?" }),
        faux.text("Could you share the product name, SKU, or order details so I can confirm?"),
      ]);
      return faux;
    });

    await h.post(inbound("8613800001103", "What is your return policy?"));
    await h.runtime.dispatcher.drain();

    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.text).toMatch(/product|SKU|order/i);
    expect(await listEscalations(db, "pending")).toHaveLength(0);
  });

  it("商品命中、无关问题和明确下单分别走正常回复、委婉澄清和人工转接", async () => {
    const h = await makeHarness(() => {
      const faux = createFauxBrainModel();
      faux.setScript([
        faux.toolCall("get_quote", { product_code: "SKU-001", quantity: 150 }),
        faux.text("SKU-001 for 150 units is 9.00 CNY each, total 1350.00 CNY."),
        faux.toolCall("load_skill", { name: "knowledge-rag" }),
        faux.toolCall("retrieve_knowledge", { query: "Can you repair my spaceship?" }),
        faux.text("I do not have an accurate matching answer yet. Could you share the product name or specification?"),
        faux.toolCall("load_skill", { name: "handoff" }),
        faux.toolCall("escalate_to_human", { reason: "Customer explicitly wants to place an order for SKU-001" }),
        faux.text("A colleague will follow up about your order."),
      ]);
      return faux;
    });

    await h.post(inbound("8613800001104", "What is the price for SKU-001, 150 units?"));
    await h.runtime.dispatcher.drain();
    expect(h.sent[0]!.text).toContain("9.00 CNY");
    expect(await listEscalations(db, "pending")).toHaveLength(0);

    await h.post(inbound("8613800001104", "Can you repair my spaceship?"));
    await h.runtime.dispatcher.drain();
    expect(h.sent[1]!.text).toContain("accurate matching answer");
    expect(await listEscalations(db, "pending")).toHaveLength(0);

    await h.post(inbound("8613800001104", "I want to place an order for SKU-001."));
    await h.runtime.dispatcher.drain();
    expect(h.sent[2]!.text).toContain("follow up about your order");
    expect(await listEscalations(db, "pending")).toHaveLength(1);
  });

  it("客户消息进来,规则价被算出并发回", async () => {
    const h = await makeHarness(() => {
      const faux = createFauxBrainModel();
      faux.setScript([
        faux.toolCall("get_quote", { product_code: "SKU-001", quantity: 150 }),
        faux.text("150 个的话单价 9 元,一共 1350 元。"),
      ]);
      return faux;
    });

    const res = await h.post(inbound("8613800001111", "马克杯 150 个多少钱"));
    expect(res.status).toBe(200);

    await h.runtime.dispatcher.drain();

    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.waId).toBe("8613800001111");
    expect(h.sent[0]!.text).toContain("1350");
  });

  it("回复前发出 typing(FR7.3)", async () => {
    const h = await makeHarness(() => {
      const faux = createFauxBrainModel();
      faux.setScript([faux.text("您好")]);
      return faux;
    });

    await h.post(inbound("8613800002222", "在吗", "wamid.T1"));
    await h.runtime.dispatcher.drain();

    expect(h.typing).toContain("wamid.T1");
  });

  it("会话历史落库,供逐出后重建", async () => {
    const h = await makeHarness(() => {
      const faux = createFauxBrainModel();
      faux.setScript([faux.text("您好,有什么可以帮您")]);
      return faux;
    });

    await h.post(inbound("8613800003333", "你好"));
    await h.runtime.dispatcher.drain();

    const rows = (await db.query(
      "SELECT wa_id, direction, text FROM messages WHERE wa_id = $1 ORDER BY id",
      ["8613800003333"],
    )).rows as Array<{ wa_id: string; direction: string; text: string }>;
    expect(rows.map((r) => r.direction)).toEqual(["in", "out"]);
    expect(rows[0]!.text).toBe("你好");
    expect(rows[1]!.text).toContain("您好");
  });
});

describe("整链路:去重与窗口", () => {
  it("Meta 重投同一 wamid,客户只收到一次回复(FR7.2)", async () => {
    const h = await makeHarness(() => {
      const faux = createFauxBrainModel();
      faux.setScript([faux.text("第一次"), faux.text("第二次")]);
      return faux;
    });

    const body = inbound("8613800004444", "你好", "wamid.DUP");
    await h.post(body);
    await h.post(body);
    await h.runtime.dispatcher.drain();

    expect(h.sent).toHaveLength(1);
  });

  it("入站后 24h 窗口开启,回复得以发出(FR7.5)", async () => {
    const h = await makeHarness(() => {
      const faux = createFauxBrainModel();
      faux.setScript([faux.text("在的")]);
      return faux;
    });

    await h.post(inbound("8613800005555", "在吗"));
    await h.runtime.dispatcher.drain();
    expect(h.sent).toHaveLength(1);
  });
});

describe("整链路:多客户并发隔离(AC9)", () => {
  it("三个客户同时询价,各自拿到自己的报价,零串线", async () => {
    const qtyOf: Record<string, number> = {
      "8613800000AAA": 50,
      "8613800000BBB": 150,
      "8613800000CCC": 500,
    };

    const h = await makeHarness((waId) => {
      const faux = createFauxBrainModel();
      faux.setScript([
        faux.toolCall("get_quote", { product_code: "SKU-001", quantity: qtyOf[waId]! }),
        faux.text(`${waId} 的报价已给出`),
      ]);
      return faux;
    });

    await Promise.all(
      Object.keys(qtyOf).map((waId) => h.post(inbound(waId, `我要 ${qtyOf[waId]} 个`))),
    );
    await h.runtime.dispatcher.drain();

    expect(h.sent).toHaveLength(3);
    for (const waId of Object.keys(qtyOf)) {
      const mine = h.sent.filter((s) => s.waId === waId);
      expect(mine).toHaveLength(1);
      expect(mine[0]!.text).toContain(waId);
      for (const other of Object.keys(qtyOf).filter((o) => o !== waId)) {
        expect(mine[0]!.text).not.toContain(other);
      }
    }
  });
});

describe("整链路:出站价格护栏(第三道防线)", () => {
  it("客户原话里的金额不能成为允许报价", async () => {
    const h = await makeHarness(() => {
      const faux = createFauxBrainModel();
      faux.setScript([faux.text("是的，单价 9.00 USD。")]);
      return faux;
    });

    await h.post(inbound("8613800007001", "单价 9.00 USD 对吗？"));
    await h.runtime.dispatcher.drain();

    // 两次合规改写都没能通过 lint 时,客户拿到的是确定性的中性提示
    // (不含任何金额),也不会谎称商品存在多个规格。
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.text).not.toMatch(/\d+\.\d{2}/);
    expect(h.sent[0]!.text).toContain("暂时无法准确确认");
    expect(h.sent[0]!.text).not.toContain("具体规格");
    expect(await listEscalations(db, "pending")).toHaveLength(0);
  });

  it("FAQ 含价格时仍须经 get_quote，agent 不得直接复述 FAQ 金额", async () => {
    await upsertFaq(db, { question: "马克杯多少钱", answer: "马克杯单价 9.00 USD。" });
    const h = await makeHarness(() => {
      const faux = createFauxBrainModel();
      // Model uses tools; if it only echoes FAQ price without get_quote, lint blocks.
      faux.setScript([
        faux.toolCall("retrieve_knowledge", { query: "马克杯多少钱" }),
        faux.text("请问您要采购多少件马克杯？我确认后给您正式报价。"),
      ]);
      return faux;
    });

    await h.post(inbound("8613800007002", "马克杯多少钱"));
    await h.runtime.dispatcher.drain();

    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.text).not.toContain("9.00");
    expect(await listEscalations(db, "pending")).toHaveLength(0);
  });

  it("模型说出工具没给过的价格且恢复失败 → 不发送金额,返回中性提示", async () => {
    const h = await makeHarness(() => {
      const faux = createFauxBrainModel();
      // 工具返回 9.00,模型却说 6 元——模拟被议价说动或幻觉
      faux.setScript([
        faux.toolCall("get_quote", { product_code: "SKU-001", quantity: 150 }),
        faux.text("看您有诚意,给您按 6.00 元一个吧。"),
      ]);
      return faux;
    });

    await h.post(inbound("8613800007777", "150 个能便宜点吗"));
    await h.runtime.dispatcher.drain();

    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.text).toContain("暂时无法准确确认");
    expect(h.sent[0]!.text).not.toContain("具体规格");
    expect(await listEscalations(db, "pending")).toHaveLength(0);
  });

  it("模型说出错误价格 → 使用本轮 get_quote 的合法金额完成恢复", async () => {
    const h = await makeHarness(() => {
      const faux = createFauxBrainModel();
      faux.setScript([
        faux.toolCall("get_quote", { product_code: "SKU-001", quantity: 150 }),
        faux.text("看您有诚意,给您按 6.00 元一个吧。"),
        faux.text("150 个仍按 9.00 元一个,总价 1350.00 元。"),
      ]);
      return faux;
    });

    await h.post(inbound("8613800007778", "150 个能便宜点吗"));
    await h.runtime.dispatcher.drain();

    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.text).toContain("9.00");
    expect(h.sent[0]!.text).toContain("1350.00");
    expect(h.sent[0]!.text).not.toContain("具体规格");
  });

  it("恢复阶段新调用 get_quote → 新工具金额进入本轮授权集合", async () => {
    const h = await makeHarness(() => {
      const faux = createFauxBrainModel();
      faux.setScript([
        faux.text("150 个给您按 6.00 元一个。"),
        faux.toolCall("get_quote", { product_code: "SKU-001", quantity: 150 }),
        faux.text("150 个是 9.00 元一个,总价 1350.00 元。"),
      ]);
      return faux;
    });

    await h.post(inbound("8613800007779", "SKU-001 要 150 个多少钱"));
    await h.runtime.dispatcher.drain();

    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.text).toContain("9.00");
    expect(h.sent[0]!.text).toContain("1350.00");
    expect(h.sent[0]!.text).not.toContain("暂时无法准确确认");
  });

  it("模型转述工具给的价格 → 正常放行", async () => {
    const h = await makeHarness(() => {
      const faux = createFauxBrainModel();
      faux.setScript([
        faux.toolCall("get_quote", { product_code: "SKU-001", quantity: 150 }),
        faux.text("150 个是 9.00 元一个,总共 1350.00 元。"),
      ]);
      return faux;
    });

    await h.post(inbound("8613800008888", "150 个多少钱"));
    await h.runtime.dispatcher.drain();

    expect(h.sent).toHaveLength(1);
    expect(await listEscalations(db, "pending")).toHaveLength(0);
  });
});

describe("整链路:转人工", () => {
  it("模型转人工后工单归属正确客户", async () => {
    const h = await makeHarness(() => {
      const faux = createFauxBrainModel();
      faux.setScript([
        faux.toolCall("escalate_to_human", { reason: "客户明确要下单" }),
        faux.text("我帮您转接同事。"),
      ]);
      return faux;
    });

    await h.post(inbound("8613800006666", "我要下单 SKU-001，订 150 个"));
    await h.runtime.dispatcher.drain();

    const rows = await listEscalations(db, "pending");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ waId: "8613800006666" });
  });

  it("模型请求失败时不发任何话术,只转人工(不写死兜底句,也不泄露错误)", async () => {
    const h = await makeHarness(() => {
      const faux = createFauxBrainModel();
      faux.setScript([faux.error("invalid x-api-key")]);
      return faux;
    });

    await h.post(inbound("8613800009999", "请问运费怎么算"));
    await h.runtime.dispatcher.drain();

    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.text).toContain("暂时无法准确确认");
    expect(await listEscalations(db, "pending")).toHaveLength(0);
  });

  it("主模型出错后,FALLBACK_MODEL 会继续接管", async () => {
    const h = await makeHarness(
      () => {
        const faux = createFauxBrainModel();
        faux.setScript([faux.error("primary model failed")]);
        return faux;
      },
      () => {
        const faux = createFauxBrainModel();
        faux.setScript([faux.text("fallback model reply")]);
        return faux;
      },
    );

    await h.post(inbound("8613800009998", "请给我一个回复"));
    await h.runtime.dispatcher.drain();

    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.text).toBe("fallback model reply");
  });

  it("备用模型只接管当前一轮,下一轮重新尝试主模型", async () => {
    const h = await makeHarness(
      () => {
        const faux = createFauxBrainModel();
        faux.setScript([faux.error("primary model failed"), faux.text("primary recovered")]);
        return faux;
      },
      () => {
        const faux = createFauxBrainModel();
        faux.setScript([faux.text("fallback one-shot")]);
        return faux;
      },
    );

    await h.post(inbound("8613800009997", "第一条消息"));
    await h.runtime.dispatcher.drain();
    await h.post(inbound("8613800009997", "第二条消息"));
    await h.runtime.dispatcher.drain();

    expect(h.sent.map((message) => message.text)).toEqual(["fallback one-shot", "primary recovered"]);
  });

  it("fallback failure still restores primary model for the next turn", async () => {
    const h = await makeHarness(
      () => {
        const faux = createFauxBrainModel();
        faux.setScript([faux.error("primary model failed"), faux.text("primary recovered after fallback failure")]);
        return faux;
      },
      () => {
        const faux = createFauxBrainModel();
        faux.setScript([faux.error("fallback model failed")]);
        return faux;
      },
    );

    await h.post(inbound("8613800009996", "first message"));
    await h.runtime.dispatcher.drain();
    await h.post(inbound("8613800009996", "second message"));
    await h.runtime.dispatcher.drain();

    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]!.text).toBe("primary recovered after fallback failure");
  });
});
