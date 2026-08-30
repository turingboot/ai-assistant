import { describe, expect, it } from "vitest";
import { classifyInboundControl } from "../../src/dispatch/inboundPolicy.js";

describe("classifyInboundControl", () => {
  it.each(["STOP", "退订", "不要再联系我", "unsubscribe"])("recognizes opt-out command %s", (text) => {
    expect(classifyInboundControl(text)?.action).toBe("opt_out");
  });

  it.each(["START", "恢复联系", "resume"])("recognizes resume command %s", (text) => {
    expect(classifyInboundControl(text)?.action).toBe("resume");
  });

  it.each(["转人工", "我要真人客服", "I need a human agent", "agente humano"])("recognizes human request %s", (text) => {
    expect(classifyInboundControl(text)?.action).toBe("human");
  });

  it("does not turn ordinary product questions into control commands", () => {
    expect(classifyInboundControl("这个产品什么时候停止销售？")).toBeUndefined();
    expect(classifyInboundControl("Do not stop looking for the product")).toBeUndefined();
  });
});

