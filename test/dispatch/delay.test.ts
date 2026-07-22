/**
 * T7:回复节奏(SPEC FR3.3 / AC7)。
 *
 * 设计要点:延迟与生成耗时**重叠**而非叠加。目标延迟 3s、模型跑了 2s,
 * 就只再等 1s——客户感知到的总时长仍是 3s,不是 5s。
 */
import { describe, expect, it } from "vitest";
import { computeReplyDelay, type DelaySettings } from "../../src/dispatch/delay.js";

const settings: DelaySettings = {
  delayMinMs: 2000,
  delayMaxMs: 6000,
  delayPerCharMs: 20,
  delayCapMs: 15000,
};

describe("computeReplyDelay — 基础区间(FR3.3)", () => {
  it("随机值取下限时落在区间下界", () => {
    const d = computeReplyDelay({ replyLength: 0, elapsedMs: 0, settings, random: () => 0 });
    expect(d).toBe(2000);
  });

  it("随机值取上限时落在区间上界", () => {
    const d = computeReplyDelay({ replyLength: 0, elapsedMs: 0, settings, random: () => 0.999999 });
    expect(d).toBeGreaterThanOrEqual(5999);
    expect(d).toBeLessThanOrEqual(6000);
  });

  it("任意随机值都落在 [min, max] 内(未计长度加成时)", () => {
    for (let i = 0; i <= 20; i++) {
      const d = computeReplyDelay({ replyLength: 0, elapsedMs: 0, settings, random: () => i / 20 });
      expect(d).toBeGreaterThanOrEqual(2000);
      expect(d).toBeLessThanOrEqual(6000);
    }
  });
});

describe("computeReplyDelay — 长度加成", () => {
  it("回复越长等待越久", () => {
    const short = computeReplyDelay({ replyLength: 10, elapsedMs: 0, settings, random: () => 0 });
    const long = computeReplyDelay({ replyLength: 200, elapsedMs: 0, settings, random: () => 0 });
    expect(long).toBeGreaterThan(short);
  });

  it("长度加成按每字符计入", () => {
    const d = computeReplyDelay({ replyLength: 100, elapsedMs: 0, settings, random: () => 0 });
    expect(d).toBe(2000 + 100 * 20);
  });
});

describe("computeReplyDelay — 上限封顶(FR3.3:上限 15 秒)", () => {
  it("超长回复也不超过封顶值", () => {
    const d = computeReplyDelay({ replyLength: 100_000, elapsedMs: 0, settings, random: () => 1 });
    expect(d).toBe(15000);
  });
});

describe("computeReplyDelay — 与生成耗时重叠(效率关键)", () => {
  it("已耗时小于目标延迟时,只等差值", () => {
    const d = computeReplyDelay({ replyLength: 0, elapsedMs: 1200, settings, random: () => 0 });
    expect(d).toBe(800);
  });

  it("已耗时超过目标延迟时,立即发送不再等待", () => {
    const d = computeReplyDelay({ replyLength: 0, elapsedMs: 9000, settings, random: () => 0 });
    expect(d).toBe(0);
  });

  it("永不返回负数", () => {
    const d = computeReplyDelay({ replyLength: 0, elapsedMs: 999999, settings, random: () => 1 });
    expect(d).toBe(0);
  });
});

describe("computeReplyDelay — 配置健壮性", () => {
  it("min 大于 max 时不抛错,退化为 min", () => {
    const weird: DelaySettings = { ...settings, delayMinMs: 8000, delayMaxMs: 2000 };
    const d = computeReplyDelay({ replyLength: 0, elapsedMs: 0, settings: weird, random: () => 0.5 });
    expect(d).toBeGreaterThanOrEqual(0);
    expect(d).toBeLessThanOrEqual(weird.delayCapMs);
  });

  it("区间为零时返回 0(可用于测试环境关闭延迟)", () => {
    const zero: DelaySettings = { delayMinMs: 0, delayMaxMs: 0, delayPerCharMs: 0, delayCapMs: 0 };
    expect(computeReplyDelay({ replyLength: 500, elapsedMs: 0, settings: zero, random: () => 0.5 })).toBe(0);
  });
});
