import { timingSafeEqual } from "node:crypto";

// Meta 订阅握手:hub.mode=subscribe 且 verify_token 匹配时回显 hub.challenge。
// 参照 hermes whatsapp_cloud._handle_verify:token 比对必须常量时间。
export function verifySubscription(
  query: {
    mode: string | undefined;
    verifyToken: string | undefined;
    challenge: string | undefined;
  },
  expectedToken: string,
): { ok: true; challenge: string } | { ok: false } {
  const { mode, verifyToken, challenge } = query;
  if (mode !== "subscribe" || !verifyToken || challenge === undefined) {
    return { ok: false };
  }
  const provided = Buffer.from(verifyToken);
  const expected = Buffer.from(expectedToken);
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return { ok: false };
  }
  return { ok: true, challenge };
}
