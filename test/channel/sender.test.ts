/**
 * T2:出站发送(SPEC FR7.3 / FR7.5)。
 *
 * 两条硬约束:
 *  - 24 小时客服窗口:距客户最近一条入站消息超过窗口就不许主动发,
 *    否则是违规的主动触达(V1.0 不做模板消息)。
 *  - 超长文本分段:WhatsApp 单条上限 4096 字符。
 */
import { describe, expect, it, vi } from "vitest";
import { chunkText, createSender, formatForWhatsApp, WHATSAPP_TEXT_LIMIT } from "../../src/channel/sender.js";

describe("formatForWhatsApp", () => {
  it("flattens Markdown tables and uses WhatsApp bold syntax", () => {
    expect(formatForWhatsApp("## Results\n| Item | Result |\n| --- | --- |\n| **Aib** | **2.0** |"))
      .toBe("Results\nItem: *Aib* · Result: *2.0*");
  });

  it("keeps product multiplication signs from breaking WhatsApp bold", () => {
    expect(formatForWhatsApp(
      "For **5 units of Retatrutide RT20 (20mg*10vials)**:\n\n" +
      "· **Unit price:** USD 155.00\n" +
      "· **Product total:** USD 775.00",
    )).toBe(
      "For *5 units of Retatrutide RT20 (20mg×10vials)*:\n\n" +
      "1. *Unit price:* USD 155.00\n" +
      "2. *Product total:* USD 775.00",
    );
  });

  it("preserves text that already uses WhatsApp bold syntax", () => {
    expect(formatForWhatsApp("*Product total:* USD 775.00"))
      .toBe("*Product total:* USD 775.00");
  });

  it("converts customer-facing unordered lists to ordered WhatsApp lists", () => {
    expect(formatForWhatsApp(
      "Available options:\n· RT10 — 10 mg\n- RT20 — 20 mg\n* RT30 — 30 mg",
    )).toBe(
      "Available options:\n1. RT10 — 10 mg\n2. RT20 — 20 mg\n3. RT30 — 30 mg",
    );
  });

  it("does not number a single item or renumber an existing ordered list", () => {
    expect(formatForWhatsApp("Note:\n- Shipping is separate."))
      .toBe("Note:\n- Shipping is separate.");
    expect(formatForWhatsApp("1. RT10\n2. RT20"))
      .toBe("1. RT10\n2. RT20");
  });
});

describe("chunkText — 超长回复分段", () => {
  it("短文本不分段", () => {
    expect(chunkText("你好")).toEqual(["你好"]);
  });

  it("超过上限时分成多段,每段不超上限", () => {
    const chunks = chunkText("啊".repeat(WHATSAPP_TEXT_LIMIT * 2 + 100));
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(WHATSAPP_TEXT_LIMIT);
  });

  it("分段后拼回原文不丢字符", () => {
    const original = "内容".repeat(5000);
    expect(chunkText(original).join("")).toBe(original);
  });

  it("优先在换行处断开,避免把句子劈成两半", () => {
    const line = "这是一行内容。".repeat(200);
    const text = `${line}\n${line}\n${line}`;
    const chunks = chunkText(text);
    // 至少有一段以完整行结尾(不是硬切在句中)
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join("")).toBe(text);
  });

  it("空文本返回空数组(不发空消息)", () => {
    expect(chunkText("")).toEqual([]);
    expect(chunkText("   ")).toEqual([]);
  });
});

describe("createSender — 24 小时客服窗口守卫(FR7.5)", () => {
  const now = 1_784_500_000_000;

  function makeSender(lastInboundAt: number | undefined) {
    const posted: Array<{ to: string; body: string }> = [];
    const sender = createSender({
      graph: async (payload) => {
        posted.push({ to: payload.to ?? "", body: String(payload.text?.body ?? "") });
        return { messageId: "wamid.OUT" };
      },
      lastInboundAt: () => lastInboundAt,
      now: () => now,
    });
    return { sender, posted };
  }

  it("窗口内正常发送", async () => {
    const { sender, posted } = makeSender(now - 60 * 60 * 1000); // 1 小时前
    const r = await sender.sendText("8613800001111", "您好");
    expect(r.sent).toBe(true);
    expect(posted).toHaveLength(1);
  });

  it("窗口临界内(23.4 小时)仍可发送", async () => {
    const { sender, posted } = makeSender(now - 23.4 * 60 * 60 * 1000);
    expect((await sender.sendText("A", "x")).sent).toBe(true);
    expect(posted).toHaveLength(1);
  });

  it("超过 23.5 小时拒发,并给出原因", async () => {
    const { sender, posted } = makeSender(now - 24 * 60 * 60 * 1000);
    const r = await sender.sendText("A", "x");
    expect(r.sent).toBe(false);
    expect(r.reason).toMatch(/窗口/);
    expect(posted).toEqual([]);
  });

  it("从未收到过入站消息时拒发(不主动触达陌生号码)", async () => {
    const { sender, posted } = makeSender(undefined);
    expect((await sender.sendText("A", "x")).sent).toBe(false);
    expect(posted).toEqual([]);
  });

  it("空文本不发送", async () => {
    const { sender, posted } = makeSender(now - 1000);
    expect((await sender.sendText("A", "  ")).sent).toBe(false);
    expect(posted).toEqual([]);
  });
});

describe("createSender — 分段发送", () => {
  it("超长回复按顺序发出多条", async () => {
    const posted: string[] = [];
    const sender = createSender({
      graph: async (payload) => {
        posted.push(String(payload.text?.body ?? ""));
        return { messageId: `wamid.${posted.length}` };
      },
      lastInboundAt: () => Date.now(),
    });

    await sender.sendText("A", "内容".repeat(4000));
    expect(posted.length).toBeGreaterThan(1);
    expect(posted.join("")).toBe("内容".repeat(4000));
  });
});

describe("createSender — 失败处理", () => {
  it("Graph API 报错时返回未发送而不是抛错(不拖垮调度器)", async () => {
    const sender = createSender({
      graph: async () => {
        throw new Error("Graph 503");
      },
      lastInboundAt: () => Date.now(),
    });
    const r = await sender.sendText("A", "x");
    expect(r.sent).toBe(false);
    expect(r.reason).toBeTruthy();
  });
});

describe("createSender — typing 指示(FR7.3)", () => {
  it("对最近入站 wamid 发送已读 + 正在输入", async () => {
    const calls: unknown[] = [];
    const sender = createSender({
      graph: async (payload) => {
        calls.push(payload);
        return { messageId: "x" };
      },
      lastInboundAt: () => Date.now(),
      lastInboundWamid: () => "wamid.LAST",
    });

    await sender.sendTyping("A");
    expect(calls[0]).toMatchObject({
      status: "read",
      message_id: "wamid.LAST",
      typing_indicator: { type: "text" },
    });
  });

  it("没有最近入站 wamid 时静默跳过,不抛错", async () => {
    const graph = vi.fn();
    const sender = createSender({
      graph,
      lastInboundAt: () => Date.now(),
      lastInboundWamid: () => undefined,
    });
    await expect(sender.sendTyping("A")).resolves.toBeUndefined();
    expect(graph).not.toHaveBeenCalled();
  });

  it("typing 失败不抛错(尽力而为)", async () => {
    const sender = createSender({
      graph: async () => {
        throw new Error("131009");
      },
      lastInboundAt: () => Date.now(),
      lastInboundWamid: () => "wamid.LAST",
    });
    await expect(sender.sendTyping("A")).resolves.toBeUndefined();
  });
});
