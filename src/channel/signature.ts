/**
 * Webhook 签名校验(SPEC FR7.1)。
 *
 * 必须用**原始请求字节**计算 HMAC:先解析 JSON 再序列化会改变字节序列,
 * 签名一定对不上。调用方要在解析之前拿到 raw body。
 */
import { createHmac, timingSafeEqual } from "node:crypto";

const PREFIX = "sha256=";
const HEX_SHA256 = /^[0-9a-f]{64}$/i;

export function verifyWebhookSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  appSecret: string,
): boolean {
  // app_secret 未配置时一律拒绝——宁可拒收,也不放行未经验证的请求
  if (!appSecret) return false;
  if (!signatureHeader || !signatureHeader.startsWith(PREFIX)) return false;

  const provided = signatureHeader.slice(PREFIX.length);
  if (!HEX_SHA256.test(provided)) return false;

  const expected = createHmac("sha256", appSecret).update(rawBody, "utf8").digest("hex");
  const a = Buffer.from(provided.toLowerCase(), "hex");
  const b = Buffer.from(expected, "hex");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
