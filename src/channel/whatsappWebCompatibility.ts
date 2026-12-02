interface WhatsAppMessageKeyConstructor {
  prototype: { _serialized?: string; toString(): string };
}

/**
 * whatsapp-web.js 1.34.7 reads MsgKey._serialized in chat lookup and sendMessage.
 * The current Web build exposes the same canonical ID only via toString().
 * Restore the legacy getter in the browser, without replacing the library's
 * receive/send implementation or relying on minified fields such as "$1".
 * Kept self-contained so Puppeteer can serialize this function into the page.
 */
export function installWhatsAppWebMessageKeyCompatibility(
  loadModule: (name: string) => WhatsAppMessageKeyConstructor = (
    globalThis as unknown as { require(name: string): WhatsAppMessageKeyConstructor }
  ).require,
): void {
  const prototype = loadModule("WAWebMsgKey").prototype;
  if ("_serialized" in prototype) return;
  if (prototype.toString === Object.prototype.toString) {
    throw new Error("WhatsApp MsgKey no longer provides a canonical toString method");
  }
  Object.defineProperty(prototype, "_serialized", {
    configurable: true,
    get(this: { toString(): string }): string { return this.toString(); },
  });
}
