/**
 * T1 SPIKE(自动化版):验证 pi-agent 作为受限客服大脑的嵌入方式。
 *
 * 用 pi-ai 自带的 faux provider 跑完整 agent 循环——零 API key、确定性、可回归。
 * 需要真模型的只剩「话术质量」,那属于 T5/T10 的验收范畴。
 *
 * 本套件回答 SPEC §3.1 与 FR7.4 的结构性问题:
 *   1. 能力白名单是否真收敛(内建 read/bash/edit/write 是否可能泄漏)
 *   2. 系统提示是否被完全替换(不掺 pi 的编码助手人设)
 *   3. 工具执行时 wa_id 是否由服务端闭包注入(客户不能靠对话内容冒充)
 *   4. 同进程多客户会话是否互不串扰
 */
import { describe, expect, it } from "vitest";
import { Type } from "typebox";
import { createBrainSession, type BrainTool } from "../../src/brain/agent.js";
import { createFauxBrainModel } from "../helpers/fauxModel.js";

function echoTool(recorder: string[]): (waId: string) => BrainTool {
  return (waId: string) => ({
    name: "get_quote",
    label: "Get quote",
    description: "按产品与数量返回规则报价",
    parameters: Type.Object({ qty: Type.Number() }),
    execute: async (_toolCallId: string, params: { qty: number }) => {
      // 服务端注入的 waId 通过闭包进来,模型无法覆盖
      recorder.push(`${waId}:${params.qty}`);
      return { content: [{ type: "text" as const, text: `quote(${waId},${params.qty})` }], details: {} };
    },
  });
}

describe("createBrainSession — 能力白名单(SPEC §3.1)", () => {
  it("只暴露传入的自定义工具,内建 read/bash/edit/write 一个都不在", async () => {
    const faux = createFauxBrainModel();
    const brain = await createBrainSession({
      waId: "8613800000001",
      model: faux.model,
      modelRuntime: faux.modelRuntime,
      systemPrompt: "SENTINEL",
      tools: [echoTool([])("8613800000001")],
    });

    const toolNames = brain.session.agent.state.tools.map((t) => t.name).sort();
    expect(toolNames).toEqual(["get_quote"]);
    for (const forbidden of ["read", "bash", "edit", "write", "grep", "find", "ls"]) {
      expect(toolNames).not.toContain(forbidden);
    }
    expect(brain.session.resourceLoader.getExtensions().extensions).toHaveLength(0);
    brain.dispose();
  });

  it("传入空工具表时 agent 完全无工具可用", async () => {
    const faux = createFauxBrainModel();
    const brain = await createBrainSession({
      waId: "8613800000002",
      model: faux.model,
      modelRuntime: faux.modelRuntime,
      systemPrompt: "SENTINEL",
      tools: [],
    });
    expect(brain.session.agent.state.tools).toHaveLength(0);
    brain.dispose();
  });
});

describe("createBrainSession — Pi extension 隔离", () => {
  it("只加载代码显式传入的 inline extension", async () => {
    const faux = createFauxBrainModel();
    faux.setScript([faux.text("ok")]);
    const events: string[] = [];
    const brain = await createBrainSession({
      waId: "8613800000099",
      model: faux.model,
      modelRuntime: faux.modelRuntime,
      systemPrompt: "SENTINEL",
      tools: [],
      extensionFactories: [{
        name: "approved-customer-extension",
        factory: (pi) => {
          pi.on("turn_start", (event) => {
            events.push(`turn:${event.turnIndex}`);
          });
        },
      }],
    });

    const loaded = brain.session.resourceLoader.getExtensions().extensions;
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.path).toBe("<inline:approved-customer-extension>");
    await brain.session.prompt("hello");
    expect(events).toEqual(["turn:0"]);
    brain.dispose();
  });
});

describe("createBrainSession — 系统提示替换", () => {
  it("系统提示是我们给的内容,不含 pi 的编码助手人设", async () => {
    const faux = createFauxBrainModel();
    const brain = await createBrainSession({
      waId: "8613800000003",
      model: faux.model,
      modelRuntime: faux.modelRuntime,
      systemPrompt: "你是某电商的 WhatsApp 客服。SENTINEL_MARKER",
      tools: [],
    });

    const prompt = brain.session.agent.state.systemPrompt;
    expect(prompt).toContain("SENTINEL_MARKER");
    // pi 默认提示里的编码助手措辞不得出现
    expect(prompt.toLowerCase()).not.toContain("coding agent");
    expect(prompt).not.toContain("AGENTS.md");
    brain.dispose();
  });
});

describe("createBrainSession — 结构化会话状态", () => {
  it("以隐藏 custom message 注入选择状态，不携带价格等易过期事实", async () => {
    const faux = createFauxBrainModel();
    const brain = await createBrainSession({
      waId: "8613800000003-state",
      model: faux.model,
      modelRuntime: faux.modelRuntime,
      systemPrompt: "SENTINEL",
      tools: [],
      initialState: {
        schemaVersion: 2,
        focus: {
          product: { code: "RT10", name: "Retatrutide", specification: "10mg" },
          quote: { quantity: 100 },
          updatedAt: 1000,
        },
      },
    });

    const stateMessage = brain.session.messages[0] as unknown as {
      role: string;
      customType?: string;
      content?: string;
      display?: boolean;
    };
    expect(stateMessage).toMatchObject({
      role: "custom",
      customType: "customer-service-state",
      display: false,
    });
    expect(stateMessage.content).toContain("Focused product code: RT10");
    expect(stateMessage.content).toContain("Last quote quantity for this product: 100");
    expect(stateMessage.content).not.toMatch(/unit price|total:/iu);
    brain.dispose();
  });
});

describe("createBrainSession — 服务端身份注入(FR7.4 / §3.1)", () => {
  it("工具执行拿到的是服务端闭包里的 wa_id,不是模型编的", async () => {
    const calls: string[] = [];
    const faux = createFauxBrainModel();
    // 模型第一轮调用工具,第二轮给出文字答复
    faux.setScript([
      faux.toolCall("get_quote", { qty: 100 }),
      faux.text("单价 12 元/件"),
    ]);

    const brain = await createBrainSession({
      waId: "8613800000004",
      model: faux.model,
      modelRuntime: faux.modelRuntime,
      systemPrompt: "SENTINEL",
      tools: [echoTool(calls)("8613800000004")],
    });

    await brain.session.prompt("100 件多少钱");
    expect(calls).toEqual(["8613800000004:100"]);
    brain.dispose();
  });
});

describe("多客户并发会话隔离(AC9 结构层)", () => {
  it("两个 session 并发跑,各自工具只见到各自的 wa_id,历史互不可见", async () => {
    const callsA: string[] = [];
    const callsB: string[] = [];

    const fauxA = createFauxBrainModel();
    fauxA.setScript([fauxA.toolCall("get_quote", { qty: 10 }), fauxA.text("A 的报价")]);
    const fauxB = createFauxBrainModel();
    fauxB.setScript([fauxB.toolCall("get_quote", { qty: 20 }), fauxB.text("B 的报价")]);

    const brainA = await createBrainSession({
      waId: "8613800000AAA",
      model: fauxA.model,
      modelRuntime: fauxA.modelRuntime,
      systemPrompt: "SENTINEL",
      tools: [echoTool(callsA)("8613800000AAA")],
    });
    const brainB = await createBrainSession({
      waId: "8613800000BBB",
      model: fauxB.model,
      modelRuntime: fauxB.modelRuntime,
      systemPrompt: "SENTINEL",
      tools: [echoTool(callsB)("8613800000BBB")],
    });

    // 并发触发,不串行
    await Promise.all([
      brainA.session.prompt("客户A:我要 10 件"),
      brainB.session.prompt("客户B:我要 20 件"),
    ]);

    expect(callsA).toEqual(["8613800000AAA:10"]);
    expect(callsB).toEqual(["8613800000BBB:20"]);

    const textOf = (b: typeof brainA) =>
      JSON.stringify(b.session.agent.state.messages);
    expect(textOf(brainA)).toContain("客户A");
    expect(textOf(brainA)).not.toContain("客户B");
    expect(textOf(brainB)).toContain("客户B");
    expect(textOf(brainB)).not.toContain("客户A");

    brainA.dispose();
    brainB.dispose();
  });
});

describe("会话内消息排队(为 T7 调度器铺路)", () => {
  it("turn 进行中的消息可以用 followUp 排队,不丢失", async () => {
    const faux = createFauxBrainModel();
    faux.setScript([faux.text("第一轮答复"), faux.text("第二轮答复")]);

    const brain = await createBrainSession({
      waId: "8613800000005",
      model: faux.model,
      modelRuntime: faux.modelRuntime,
      systemPrompt: "SENTINEL",
      tools: [],
    });

    const first = brain.session.prompt("第一条消息");
    await brain.session.followUp("第二条消息");
    await first;
    await brain.session.agent.waitForIdle();

    const history = JSON.stringify(brain.session.agent.state.messages);
    expect(history).toContain("第一条消息");
    expect(history).toContain("第二条消息");
    brain.dispose();
  });
});
