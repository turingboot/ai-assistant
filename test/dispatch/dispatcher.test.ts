/**
 * T7:调度器 —— 多客户并发效率的核心(SPEC FR3.3 / FR7.4 / AC9)。
 *
 * 三条纪律,镜像 hermes base.py 的 guard-map + pending-merge + debounce:
 *  1. 同一客户串行:一次只跑一个 turn,连发合并,turn 中来消息排队
 *  2. 跨客户并行:不同客户互不阻塞
 *  3. 全局限流:同时在跑的 LLM turn 不超过配置上限(护模型 provider 速率与成本)
 *
 * 大脑用假实现注入,断言的是调度行为而非模型质量。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDispatcher, type DispatcherBrain } from "../../src/dispatch/dispatcher.js";

const NO_DELAY = { delayMinMs: 0, delayMaxMs: 0, delayPerCharMs: 0, delayCapMs: 0 };

interface Recorder {
  prompts: Array<{ waId: string; text: string }>;
  followUps: Array<{ waId: string; text: string }>;
  sent: Array<{ waId: string; text: string }>;
  typing: string[];
  concurrentPeak: number;
}

/** 造一个可控时长的假大脑,记录收到的 prompt/followUp */
function makeHarness(opts: { turnMs?: number } = {}) {
  const turnMs = opts.turnMs ?? 0;
  const rec: Recorder = {
    prompts: [],
    followUps: [],
    sent: [],
    typing: [],
    concurrentPeak: 0,
  };
  let inFlight = 0;

  const brainFor = async (waId: string): Promise<DispatcherBrain> => ({
    async prompt(text: string) {
      rec.prompts.push({ waId, text });
      inFlight++;
      rec.concurrentPeak = Math.max(rec.concurrentPeak, inFlight);
      await new Promise((r) => setTimeout(r, turnMs));
      inFlight--;
      return `回复:${text}`;
    },
    async followUp(text: string) {
      rec.followUps.push({ waId, text });
    },
    dispose() {},
  });

  return {
    rec,
    brainFor,
    send: async (waId: string, text: string) => {
      rec.sent.push({ waId, text });
    },
    typing: async (waId: string) => {
      rec.typing.push(waId);
    },
  };
}

describe("同一客户内的连发合并(FR3.3 debounce)", () => {
  it("debounce 窗口内的多条消息合并成一次 turn", async () => {
    const h = makeHarness();
    const d = createDispatcher({
      brainFor: h.brainFor,
      send: h.send,
      typing: h.typing,
      settings: { debounceMs: 30, maxConcurrentTurns: 5, ...NO_DELAY },
    });

    d.enqueue({ waId: "A", text: "在吗" });
    d.enqueue({ waId: "A", text: "我想买马克杯" });
    d.enqueue({ waId: "A", text: "要 100 个" });
    await d.drain();

    expect(h.rec.prompts).toHaveLength(1);
    expect(h.rec.prompts[0]!.text).toContain("在吗");
    expect(h.rec.prompts[0]!.text).toContain("我想买马克杯");
    expect(h.rec.prompts[0]!.text).toContain("要 100 个");
    expect(h.rec.sent).toHaveLength(1);
  });

  it("间隔超过 debounce 窗口的消息各自成一次 turn", async () => {
    const h = makeHarness();
    const d = createDispatcher({
      brainFor: h.brainFor,
      send: h.send,
      typing: h.typing,
      settings: { debounceMs: 20, maxConcurrentTurns: 5, ...NO_DELAY },
    });

    d.enqueue({ waId: "A", text: "第一条" });
    await d.drain();
    d.enqueue({ waId: "A", text: "第二条" });
    await d.drain();

    expect(h.rec.prompts).toHaveLength(2);
    expect(h.rec.sent).toHaveLength(2);
  });
});

describe("turn 进行中来消息(pending-merge)", () => {
  it("走 followUp 排队,不丢消息也不并发跑两个 turn", async () => {
    const h = makeHarness({ turnMs: 60 });
    const d = createDispatcher({
      brainFor: h.brainFor,
      send: h.send,
      typing: h.typing,
      settings: { debounceMs: 10, maxConcurrentTurns: 5, ...NO_DELAY },
    });

    d.enqueue({ waId: "A", text: "第一条" });
    await new Promise((r) => setTimeout(r, 40)); // 等 turn 真正开跑
    d.enqueue({ waId: "A", text: "补充一句" });
    await d.drain();

    expect(h.rec.prompts).toHaveLength(1);
    expect(h.rec.followUps).toHaveLength(1);
    expect(h.rec.followUps[0]!.text).toContain("补充一句");
  });

  it("成功后一次确认初始消息和 turn 中排队的 followUp", async () => {
    const h = makeHarness({ turnMs: 60 });
    const processed: string[][] = [];
    const d = createDispatcher({
      brainFor: h.brainFor,
      send: h.send,
      typing: h.typing,
      onProcessed: (messages) => {
        processed.push(messages.map((message) => message.idempotencyKey!));
      },
      settings: { debounceMs: 10, maxConcurrentTurns: 5, ...NO_DELAY },
    });

    d.enqueue({ waId: "A", text: "第一条", idempotencyKey: "in-1" });
    await new Promise((r) => setTimeout(r, 40));
    d.enqueue({ waId: "A", text: "补充一句", idempotencyKey: "in-2" });
    await d.drain();

    expect(processed).toEqual([["in-1", "in-2"]]);
  });
});

describe("跨客户并行(FR7.4 效率)", () => {
  it("不同客户的 turn 同时在跑,不互相排队", async () => {
    const h = makeHarness({ turnMs: 50 });
    const d = createDispatcher({
      brainFor: h.brainFor,
      send: h.send,
      typing: h.typing,
      settings: { debounceMs: 5, maxConcurrentTurns: 10, ...NO_DELAY },
    });

    const started = Date.now();
    for (const waId of ["A", "B", "C", "D", "E"]) {
      d.enqueue({ waId, text: "询价" });
    }
    await d.drain();
    const elapsed = Date.now() - started;

    expect(h.rec.prompts).toHaveLength(5);
    // 串行需要 5×50=250ms;并行应显著更短
    expect(elapsed).toBeLessThan(200);
    expect(h.rec.concurrentPeak).toBeGreaterThan(1);
  });

  it("20 个客户各自拿到自己的回复,零串线(AC9)", async () => {
    const h = makeHarness({ turnMs: 5 });
    const d = createDispatcher({
      brainFor: h.brainFor,
      send: h.send,
      typing: h.typing,
      settings: { debounceMs: 5, maxConcurrentTurns: 5, ...NO_DELAY },
    });

    const ids = Array.from({ length: 20 }, (_, i) => `C${i}`);
    for (const waId of ids) {
      d.enqueue({ waId, text: `我是 ${waId}` });
    }
    await d.drain();

    expect(h.rec.sent).toHaveLength(20);
    for (const waId of ids) {
      const mine = h.rec.sent.filter((s) => s.waId === waId);
      expect(mine).toHaveLength(1);
      expect(mine[0]!.text).toContain(waId);
      // 别人的标识不得出现在我的回复里
      for (const other of ids.filter((o) => o !== waId && !waId.startsWith(o))) {
        expect(mine[0]!.text).not.toContain(`我是 ${other}`);
      }
    }
  });
});

describe("全局限流(护模型 provider 速率与成本)", () => {
  it("同时在跑的 turn 数不超过配置上限", async () => {
    const h = makeHarness({ turnMs: 40 });
    const d = createDispatcher({
      brainFor: h.brainFor,
      send: h.send,
      typing: h.typing,
      settings: { debounceMs: 5, maxConcurrentTurns: 3, ...NO_DELAY },
    });

    for (let i = 0; i < 12; i++) {
      d.enqueue({ waId: `C${i}`, text: "询价" });
    }
    await d.drain();

    expect(h.rec.concurrentPeak).toBeLessThanOrEqual(3);
    expect(h.rec.prompts).toHaveLength(12);
  });
});

describe("排队、生成和发送期间的客户串行保证", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("所有名额用满时，同一客户跨窗口的改量请求只启动一次生成并一起确认", async () => {
    const h = makeHarness({ turnMs: 50 });
    const processed: string[][] = [];
    const d = createDispatcher({
      ...h,
      settings: { debounceMs: 5, maxConcurrentTurns: 2, ...NO_DELAY },
      onProcessed(messages) {
        if (messages[0]?.waId === "A") processed.push(messages.map((m) => m.idempotencyKey!));
      },
    });

    d.enqueue({ waId: "B", text: "占用名额一" });
    d.enqueue({ waId: "C", text: "占用名额二" });
    d.enqueue({ waId: "A", text: "我要20个", idempotencyKey: "first" });
    await vi.advanceTimersByTimeAsync(10);
    d.enqueue({ waId: "A", text: "改成50个", idempotencyKey: "second" });
    await vi.advanceTimersByTimeAsync(150);
    await d.drain();

    expect(h.rec.prompts.filter((p) => p.waId === "A")).toEqual([{ waId: "A", text: "我要20个\n改成50个" }]);
    expect(h.rec.sent.filter((p) => p.waId === "A")).toHaveLength(1);
    expect(h.rec.followUps).toEqual([]);
    expect(processed).toEqual([["first", "second"]]);
  });

  it("慢发送期间让其他客户使用模型，同一客户等发送完成再开始下一轮", async () => {
    const h = makeHarness({ turnMs: 1 });
    const d = createDispatcher({
      ...h,
      settings: { debounceMs: 5, maxConcurrentTurns: 1, ...NO_DELAY },
      async send(waId, text) {
        if (waId === "A") await new Promise((resolve) => setTimeout(resolve, 50));
        await h.send(waId, text);
      },
    });

    d.enqueue({ waId: "A", text: "第一条" });
    d.enqueue({ waId: "B", text: "其他客户" });
    await vi.advanceTimersByTimeAsync(10);
    d.enqueue({ waId: "A", text: "第二条" });
    await vi.advanceTimersByTimeAsync(10);
    expect(h.rec.prompts.map((p) => p.waId)).toEqual(["A", "B"]);
    expect(h.rec.sent.map((p) => p.waId)).toEqual(["B"]);
    expect(h.rec.followUps).toEqual([]);

    const drained = d.drain();
    await vi.advanceTimersByTimeAsync(150);
    await drained;
    expect(h.rec.sent.map((p) => p.text)).toEqual(["回复:其他客户", "回复:第一条", "回复:第二条"]);
  });

  it("拟人等待期间释放模型名额，关闭时取消等待且不确认入站", async () => {
    const h = makeHarness({ turnMs: 1 });
    const onProcessed = vi.fn();
    const d = createDispatcher({
      ...h,
      settings: { debounceMs: 5, maxConcurrentTurns: 1, delayMinMs: 1000, delayMaxMs: 1000, delayPerCharMs: 0, delayCapMs: 1000 },
      onProcessed,
    });
    d.enqueue({ waId: "A", text: "第一位" });
    d.enqueue({ waId: "B", text: "第二位" });
    await vi.advanceTimersByTimeAsync(20);
    expect(h.rec.prompts.map((p) => p.waId)).toEqual(["A", "B"]);
    d.shutdown();
    await d.drain();
    expect(vi.getTimerCount()).toBe(0);
    expect(h.rec.sent).toEqual([]);
    expect(onProcessed).not.toHaveBeenCalled();
  });

  it("followUp 延迟失败后改为下一轮处理，不随上一轮提前确认", async () => {
    const h = makeHarness({ turnMs: 20 });
    const processed: string[][] = [];
    const d = createDispatcher({
      ...h,
      settings: { debounceMs: 5, maxConcurrentTurns: 1, ...NO_DELAY },
      async brainFor(waId) {
        const brain = await h.brainFor(waId);
        brain.followUp = async () => {
          await new Promise((resolve) => setTimeout(resolve, 30));
          throw new Error("无法排队");
        };
        return brain;
      },
      onProcessed(messages) {
        processed.push(messages.map((m) => m.idempotencyKey!));
      },
    });
    d.enqueue({ waId: "A", text: "第一条", idempotencyKey: "1" });
    await vi.advanceTimersByTimeAsync(10);
    d.enqueue({ waId: "A", text: "追加", idempotencyKey: "2" });
    await vi.advanceTimersByTimeAsync(20); // prompt 已结束，followUp 还未决
    d.enqueue({ waId: "A", text: "再追加", idempotencyKey: "3" });
    await vi.advanceTimersByTimeAsync(100);
    await d.drain();
    expect(h.rec.prompts.map((p) => p.text)).toEqual(["第一条", "追加\n再追加"]);
    expect(processed).toEqual([["1"], ["2", "3"]]);
  });

  it("关闭时停止排队和待发消息，保留未完成的入站状态，drain 可结束", async () => {
    const h = makeHarness({ turnMs: 50 });
    const onProcessed = vi.fn();
    const d = createDispatcher({
      ...h,
      settings: { debounceMs: 5, maxConcurrentTurns: 1, ...NO_DELAY },
      onProcessed,
    });
    d.enqueue({ waId: "A", text: "正在生成" });
    d.enqueue({ waId: "B", text: "排队中" });
    await vi.advanceTimersByTimeAsync(10);
    d.shutdown();
    d.enqueue({ waId: "C", text: "已关闭" });
    const drained = vi.fn();
    void d.drain().then(drained);
    await vi.advanceTimersByTimeAsync(150);
    expect(h.rec.prompts.map((p) => p.waId)).toEqual(["A"]);
    expect(h.rec.sent).toEqual([]);
    expect(onProcessed).not.toHaveBeenCalled();
    expect(drained).toHaveBeenCalledOnce();
  });
});

describe("正在输入状态(FR7.3)", () => {
  it("每个 turn 开始时发一次 typing", async () => {
    const h = makeHarness();
    const d = createDispatcher({
      brainFor: h.brainFor,
      send: h.send,
      typing: h.typing,
      settings: { debounceMs: 5, maxConcurrentTurns: 5, ...NO_DELAY },
    });

    d.enqueue({ waId: "A", text: "你好" });
    await d.drain();

    expect(h.rec.typing).toEqual(["A"]);
  });
});

describe("故障隔离", () => {
  it("单个客户的大脑报错不影响其他客户", async () => {
    const rec: string[] = [];
    const d = createDispatcher({
      brainFor: async (waId) => ({
        async prompt(text: string) {
          if (waId === "BAD") throw new Error("模型炸了");
          return `ok:${text}`;
        },
        async followUp() {},
        dispose() {},
      }),
      send: async (waId, text) => {
        rec.push(`${waId}:${text}`);
      },
      typing: async () => {},
      settings: { debounceMs: 5, maxConcurrentTurns: 5, ...NO_DELAY },
    });

    d.enqueue({ waId: "BAD", text: "x" });
    d.enqueue({ waId: "GOOD", text: "y" });
    await d.drain();

    expect(rec.some((r) => r.startsWith("GOOD:"))).toBe(true);
  });

  it("大脑报错时不给客户发半截消息", async () => {
    const sent: string[] = [];
    const d = createDispatcher({
      brainFor: async () => ({
        async prompt(): Promise<string> {
          throw new Error("模型炸了");
        },
        async followUp() {},
        dispose() {},
      }),
      send: async (_waId, text) => {
        sent.push(text);
      },
      typing: async () => {},
      settings: { debounceMs: 5, maxConcurrentTurns: 5, ...NO_DELAY },
    });

    d.enqueue({ waId: "A", text: "x" });
    await d.drain();
    expect(sent).toEqual([]);
  });

  it("turn 失败时不确认入站消息，留给下次启动恢复", async () => {
    const processed: string[] = [];
    const d = createDispatcher({
      brainFor: async () => ({
        async prompt(): Promise<string> {
          throw new Error("模型炸了");
        },
        async followUp() {},
        dispose() {},
      }),
      send: async () => {},
      typing: async () => {},
      onProcessed: (messages) => {
        processed.push(...messages.map((message) => message.idempotencyKey!));
      },
      settings: { debounceMs: 5, maxConcurrentTurns: 5, ...NO_DELAY },
    });

    d.enqueue({ waId: "A", text: "x", idempotencyKey: "recover-me" });
    await d.drain();

    expect(processed).toEqual([]);
  });
});

describe("会话复用", () => {
  it("同一客户的多轮对话复用同一个大脑实例(保住 prompt cache 与上下文)", async () => {
    let created = 0;
    const d = createDispatcher({
      brainFor: async () => {
        created++;
        return {
          async prompt(text: string) {
            return `ok:${text}`;
          },
          async followUp() {},
          dispose() {},
        };
      },
      send: async () => {},
      typing: async () => {},
      settings: { debounceMs: 5, maxConcurrentTurns: 5, ...NO_DELAY },
    });

    d.enqueue({ waId: "A", text: "第一轮" });
    await d.drain();
    d.enqueue({ waId: "A", text: "第二轮" });
    await d.drain();

    expect(created).toBe(1);
  });

  it("不同客户各有独立大脑实例", async () => {
    const seen: string[] = [];
    const d = createDispatcher({
      brainFor: async (waId) => {
        seen.push(waId);
        return {
          async prompt(text: string) {
            return `ok:${text}`;
          },
          async followUp() {},
          dispose() {},
        };
      },
      send: async () => {},
      typing: async () => {},
      settings: { debounceMs: 5, maxConcurrentTurns: 5, ...NO_DELAY },
    });

    d.enqueue({ waId: "A", text: "x" });
    d.enqueue({ waId: "B", text: "y" });
    await d.drain();

    expect(seen.sort()).toEqual(["A", "B"]);
  });

  it("重置会话后，下一条消息会创建新的大脑实例", async () => {
    let created = 0;
    const d = createDispatcher({
      brainFor: async () => {
        created++;
        return { async prompt(text: string) { return `ok:${text}`; }, async followUp() {}, dispose() {} };
      },
      send: async () => {},
      typing: async () => {},
      settings: { debounceMs: 5, maxConcurrentTurns: 5, ...NO_DELAY },
    });

    d.enqueue({ waId: "A", text: "第一条" });
    await d.drain();
    d.resetSessions();
    d.enqueue({ waId: "A", text: "第二条" });
    await d.drain();

    expect(created).toBe(2);
  });

  it("按客户重置会话不会影响其他客户", async () => {
    const created: string[] = [];
    const d = createDispatcher({
      brainFor: async (waId) => {
        created.push(waId);
        return { async prompt(text: string) { return `ok:${text}`; }, async followUp() {}, dispose() {} };
      },
      send: async () => {},
      typing: async () => {},
      settings: { debounceMs: 5, maxConcurrentTurns: 5, ...NO_DELAY },
    });

    d.enqueue({ waId: "A", text: "a1" });
    d.enqueue({ waId: "B", text: "b1" });
    await d.drain();
    d.resetSession("A");
    d.enqueue({ waId: "A", text: "a2" });
    d.enqueue({ waId: "B", text: "b2" });
    await d.drain();

    expect(created.sort()).toEqual(["A", "A", "B"]);
  });
});

describe("空回复处理", () => {
  it("大脑返回空字符串时不发消息", async () => {
    const sent: string[] = [];
    const d = createDispatcher({
      brainFor: async () => ({
        async prompt() {
          return "";
        },
        async followUp() {},
        dispose() {},
      }),
      send: async (_waId, text) => {
        sent.push(text);
      },
      typing: async () => {},
      settings: { debounceMs: 5, maxConcurrentTurns: 5, ...NO_DELAY },
    });

    d.enqueue({ waId: "A", text: "x" });
    await d.drain();
    expect(sent).toEqual([]);
  });
});
