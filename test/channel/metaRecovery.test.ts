import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openMetaRecovery } from "../../src/channel/metaRecovery.js";
import type { NormalizedInboundMessage } from "../../src/channel/types.js";
import { createLogger } from "../../src/log.js";

let dir: string;
const log = createLogger("silent");
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "meta-recovery-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

function message(id: string, waId = "customer-one"): NormalizedInboundMessage {
  return {
    channel: "meta", waId, externalUserId: waId, accountId: "test",
    timestamp: Date.now(), text: "private customer message", wamid: id, idempotencyKey: id,
  };
}

describe("Meta failed handoff recovery", () => {
  it("defers the same customer's later messages, without blocking a different customer", async () => {
    const sent: string[] = [];
    let outage = true;
    const inbox = await openMetaRecovery(dir, "secret", async (item) => {
      if (outage && item.waId === "customer-one") throw new Error("db offline");
      sent.push(item.wamid);
    }, log);
    await Promise.all([inbox.accept(message("first")), inbox.accept(message("second"))]);
    await inbox.accept(message("third", "customer-two"));
    await inbox.retry();
    expect(sent).toEqual(["third"]);
    outage = false;
    await Promise.all([inbox.retry(), inbox.retry()]);
    expect(sent).toEqual(["third", "first", "second"]);
    expect(await readdir(dir)).toEqual([]);
  });

  it("persists encrypted data across restart and retains unreadable entries", async () => {
    const failed = await openMetaRecovery(dir, "secret", async () => { throw new Error("db offline"); }, log);
    const original = message("first");
    await failed.accept(original);
    const files = await readdir(dir);
    expect(files).toHaveLength(1);
    const path = join(dir, files[0]!);
    const ciphertext = await readFile(path);
    expect(ciphertext.includes(original.text)).toBe(false);
    expect(path).not.toContain(original.waId);
    const save = vi.fn(async () => {});
    await expect(openMetaRecovery(dir, "other-secret", save, log)).rejects.toThrow("WHATSAPP_APP_SECRET");
    expect(save).not.toHaveBeenCalled();
    await writeFile(path, ciphertext.subarray(1));
    const restored = await openMetaRecovery(dir, "secret", save, log);
    await restored.retry();
    expect(save).not.toHaveBeenCalled();
    await writeFile(path, ciphertext);
    await restored.retry();
    expect(save).toHaveBeenCalledExactlyOnceWith(original);
    expect(await readdir(dir)).toEqual([]);
  });
});
