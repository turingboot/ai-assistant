/**
 * T2:入站解析与去重(SPEC FR7.2)。
 *
 * 纪律取自 hermes:
 *  - 一个 Meta POST 可能批量携带多条消息,逐条处理
 *  - wamid 去重:内存 LRU 挡住 Meta 的 7 天重试,不放大工作量
 *  - 非文本消息、状态回执等一律安全忽略,不得抛错
 */
import { describe, expect, it } from "vitest";
import { parseInboundMessages } from "../../src/channel/inbound.js";
import { createWamidDedup } from "../../src/channel/dedup.js";

function payload(messages: unknown[]): unknown {
  return {
    object: "whatsapp_business_account",
    entry: [{ id: "WABA", changes: [{ field: "messages", value: { messages } }] }],
  };
}

const textMessage = {
  from: "8613800001111",
  id: "wamid.AAA",
  timestamp: "1784500000",
  type: "text",
  text: { body: "马克杯多少钱" },
};

describe("parseInboundMessages — 文本消息", () => {
  it("提取 wa_id、wamid 与正文", () => {
    const msgs = parseInboundMessages(payload([textMessage]));
    expect(msgs).toEqual([
      { waId: "8613800001111", wamid: "wamid.AAA", text: "马克杯多少钱", timestamp: 1784500000000 },
    ]);
  });

  it("一个 POST 里的多条消息全部提取(Meta 会批量投递)", () => {
    const msgs = parseInboundMessages(
      payload([textMessage, { ...textMessage, id: "wamid.BBB", text: { body: "第二条" } }]),
    );
    expect(msgs).toHaveLength(2);
    expect(msgs[1]!.text).toBe("第二条");
  });

  it("多个 entry / changes 都会被遍历", () => {
    const multi = {
      object: "whatsapp_business_account",
      entry: [
        { id: "W1", changes: [{ field: "messages", value: { messages: [textMessage] } }] },
        {
          id: "W2",
          changes: [
            { field: "messages", value: { messages: [{ ...textMessage, id: "wamid.CCC" }] } },
          ],
        },
      ],
    };
    expect(parseInboundMessages(multi)).toHaveLength(2);
  });
});

describe("parseInboundMessages — 安全忽略非目标载荷(不得抛错)", () => {
  it("状态回执(已送达/已读)不产生消息", () => {
    const statuses = {
      object: "whatsapp_business_account",
      entry: [{ id: "W", changes: [{ field: "messages", value: { statuses: [{ status: "read" }] } }] }],
    };
    expect(parseInboundMessages(statuses)).toEqual([]);
  });

  it("非文本消息(图片/语音)被忽略——V1.0 只处理文本", () => {
    const image = { ...textMessage, type: "image", text: undefined, image: { id: "media-1" } };
    expect(parseInboundMessages(payload([image]))).toEqual([]);
  });

  it("群消息被忽略(V1.0 只做一对一)", () => {
    const group = { ...textMessage, from: "8613800001111", group_id: "group-1" };
    expect(parseInboundMessages(payload([group]))).toEqual([]);
  });

  it("空文本被忽略", () => {
    expect(parseInboundMessages(payload([{ ...textMessage, text: { body: "   " } }]))).toEqual([]);
  });

  it("畸形载荷不抛错,返回空数组", () => {
    for (const junk of [null, undefined, {}, { entry: null }, { entry: [{}] }, "字符串", 42, []]) {
      expect(() => parseInboundMessages(junk)).not.toThrow();
      expect(parseInboundMessages(junk)).toEqual([]);
    }
  });

  it("缺少 from 或 id 的消息被忽略", () => {
    expect(parseInboundMessages(payload([{ ...textMessage, from: undefined }]))).toEqual([]);
    expect(parseInboundMessages(payload([{ ...textMessage, id: undefined }]))).toEqual([]);
  });
});

describe("createWamidDedup — Meta 重试去重(FR7.2)", () => {
  it("同一 wamid 只放行一次", () => {
    const dedup = createWamidDedup(100);
    expect(dedup.seen("wamid.AAA")).toBe(false);
    expect(dedup.seen("wamid.AAA")).toBe(true);
    expect(dedup.seen("wamid.AAA")).toBe(true);
  });

  it("不同 wamid 互不影响", () => {
    const dedup = createWamidDedup(100);
    expect(dedup.seen("wamid.AAA")).toBe(false);
    expect(dedup.seen("wamid.BBB")).toBe(false);
  });

  it("容量上限生效:最老的记录被淘汰(内存有界)", () => {
    const dedup = createWamidDedup(3);
    dedup.seen("a");
    dedup.seen("b");
    dedup.seen("c");
    dedup.seen("d"); // 淘汰 a
    expect(dedup.seen("a")).toBe(false); // a 已被淘汰,重新算作未见过
    expect(dedup.seen("d")).toBe(true);
  });

  it("模拟 Meta 连续重投同一批消息:第二批全部被挡", () => {
    const dedup = createWamidDedup(1000);
    const batch = ["w1", "w2", "w3"];
    expect(batch.filter((w) => !dedup.seen(w))).toEqual(batch);
    expect(batch.filter((w) => !dedup.seen(w))).toEqual([]);
  });
});
