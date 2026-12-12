import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Logger } from "pino";
import type { NormalizedInboundMessage } from "./types.js";

const entryName = /^(?<keyId>[a-f0-9]{16})-(?<customer>[a-f0-9]{64})-(?<sequence>\d{16})-(?<nonce>[a-f0-9]{24})\.msg$/u;

export interface MetaRecovery {
  accept(message: NormalizedInboundMessage): Promise<void>;
  retry(): Promise<void>;
  hasPending(waId: string): boolean;
}

/**
 * Meta is acknowledged even when PostgreSQL is down. Only failed handoffs and
 * later messages for the same customer go to disk. This runs before a Pi turn:
 * session retries cannot recover a message which never reached the dispatcher.
 * One directory per service instance. PostgreSQL still owns final idempotency.
 */
export async function openMetaRecovery(
  directory: string,
  appSecret: string,
  receive: (message: NormalizedInboundMessage) => Promise<void>,
  log: Logger,
): Promise<MetaRecovery> {
  const key = createHmac("sha256", appSecret).update("meta-inbox-v1").digest();
  const keyId = createHmac("sha256", key).update("key-id").digest("hex").slice(0, 16);
  const customer = (waId: string) => createHmac("sha256", appSecret).update("wa-id:" + waId).digest("hex");
  const pending = new Map<string, Set<string>>();
  const tasks = new Map<string, Promise<void>>();
  let sequence = 0;

  function remember(id: string, name: string): void {
    const files = pending.get(id) ?? new Set<string>();
    files.add(name);
    pending.set(id, files);
  }

  const files = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const name of files.sort()) {
    const entry = entryName.exec(name)?.groups;
    if (!entry) continue;
    // A rotated secret also changes the customer ID. Continuing would let
    // messages bypass an unreadable STOP from the previous configuration.
    if (entry.keyId !== keyId) {
      throw new Error("Meta inbox contains pending messages encrypted with a different WHATSAPP_APP_SECRET. Restore the previous secret and drain the inbox before rotation.");
    }
    sequence = Math.max(sequence, Number(entry.sequence));
    remember(entry.customer!, name);
  }

  async function serial(id: string, operation: () => Promise<void>): Promise<void> {
    const prior = tasks.get(id) ?? Promise.resolve();
    const task = prior.then(operation, operation);
    tasks.set(id, task);
    try {
      await task;
    } finally {
      if (tasks.get(id) === task) tasks.delete(id);
    }
  }

  async function defer(id: string, message: NormalizedInboundMessage): Promise<void> {
    sequence = Math.max(Date.now(), sequence + 1);
    const nonce = randomBytes(12);
    const name = `${keyId}-${id}-${String(sequence).padStart(16, "0")}-${nonce.toString("hex")}.msg`;
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(Buffer.from(name));
    const body = Buffer.concat([cipher.update(JSON.stringify(message)), cipher.final(), cipher.getAuthTag()]);
    await mkdir(directory, { mode: 0o700, recursive: true });
    const path = join(directory, name);
    await writeFile(path + ".tmp", body, { mode: 0o600, flag: "wx", flush: true });
    await rename(path + ".tmp", path);
    remember(id, name);
  }

  async function restore(name: string): Promise<void> {
    const path = join(directory, name);
    const body = await readFile(path);
    const nonce = Buffer.from(entryName.exec(name)!.groups!.nonce!, "hex");
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(Buffer.from(name));
    decipher.setAuthTag(body.subarray(-16));
    const plain = Buffer.concat([decipher.update(body.subarray(0, -16)), decipher.final()]);
    const message = JSON.parse(plain.toString("utf8")) as NormalizedInboundMessage;
    await receive(message);
    await unlink(path);
  }

  return {
    hasPending: (waId) => pending.has(customer(waId)),
    accept(message) {
      const id = customer(message.waId);
      return serial(id, async () => {
        if (!pending.has(id)) {
          try {
            await receive(message);
            return;
          } catch (error) {
            log.warn({ err: error }, "Meta handoff failed, deferring to encrypted local inbox");
          }
        }
        await defer(id, message);
      });
    },
    async retry() {
      for (const id of [...pending.keys()]) {
        await serial(id, async () => {
          const backlog = pending.get(id);
          if (!backlog) return;
          for (const name of backlog) {
            try {
              await restore(name);
              backlog.delete(name);
            } catch (error) {
              log.error({ err: error, pending: backlog.size }, "Meta recovery deferred, retaining encrypted inbox");
              return;
            }
          }
          pending.delete(id);
        });
      }
    },
  };
}
