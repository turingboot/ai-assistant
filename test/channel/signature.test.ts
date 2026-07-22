/**
 * T2:webhook 签名校验(SPEC FR7.1)。
 *
 * 纪律取自 hermes gateway/platforms/whatsapp_cloud.py::_verify_signature:
 *  - 用**原始字节**算 HMAC(解析后再序列化会改变字节,签名必失效)
 *  - 常量时间比对,不泄漏时序
 *  - app_secret 未配置时拒绝服务,而不是放行
 */
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyWebhookSignature } from "../../src/channel/signature.js";

const SECRET = "test-app-secret";

function sign(body: string, secret = SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "1" }] });

describe("verifyWebhookSignature", () => {
  it("正确签名通过", () => {
    expect(verifyWebhookSignature(body, sign(body), SECRET)).toBe(true);
  });

  it("篡改消息体后签名失效", () => {
    const tampered = body.replace('"1"', '"999"');
    expect(verifyWebhookSignature(tampered, sign(body), SECRET)).toBe(false);
  });

  it("用错密钥签的名不通过", () => {
    expect(verifyWebhookSignature(body, sign(body, "wrong-secret"), SECRET)).toBe(false);
  });

  it("缺少签名头不通过", () => {
    expect(verifyWebhookSignature(body, undefined, SECRET)).toBe(false);
    expect(verifyWebhookSignature(body, "", SECRET)).toBe(false);
  });

  it("签名头缺少 sha256= 前缀不通过", () => {
    const raw = createHmac("sha256", SECRET).update(body).digest("hex");
    expect(verifyWebhookSignature(body, raw, SECRET)).toBe(false);
  });

  it("签名头长度异常不通过(不因长度不等而抛错)", () => {
    expect(verifyWebhookSignature(body, "sha256=abc", SECRET)).toBe(false);
    expect(verifyWebhookSignature(body, `sha256=${"f".repeat(200)}`, SECRET)).toBe(false);
  });

  it("非十六进制签名不通过", () => {
    expect(verifyWebhookSignature(body, `sha256=${"z".repeat(64)}`, SECRET)).toBe(false);
  });

  it("空 app_secret 一律不通过(未配置时拒绝,而非放行)", () => {
    expect(verifyWebhookSignature(body, sign(body), "")).toBe(false);
  });

  it("原始字节敏感:重新序列化(键序或空白变化)后签名失效", () => {
    const reserialized = JSON.stringify(JSON.parse(body), null, 2);
    expect(verifyWebhookSignature(reserialized, sign(body), SECRET)).toBe(false);
  });

  it("空消息体也能正确校验", () => {
    expect(verifyWebhookSignature("", sign(""), SECRET)).toBe(true);
    expect(verifyWebhookSignature("", sign("x"), SECRET)).toBe(false);
  });

  it("含多字节字符的消息体按 UTF-8 字节校验", () => {
    const cn = JSON.stringify({ text: "你好,马克杯 100 个多少钱" });
    expect(verifyWebhookSignature(cn, sign(cn), SECRET)).toBe(true);
  });
});
