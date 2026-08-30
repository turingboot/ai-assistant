import { describe, expect, it, vi } from "vitest";
import { createOutboundGate, OutboundGateRejectedError } from "../../src/channel/outboundGate.js";

describe("OutboundGate", () => {
  it("serializes one account and keeps physical requests apart", async () => {
    let now = 1_000;
    const starts: number[] = [];
    const gate = createOutboundGate({
      minIntervalMs: 1_200,
      failureThreshold: 3,
      cooldownMs: 300_000,
      now: () => now,
      sleep: async (ms) => { now += ms; },
    });
    const operation = async () => {
      starts.push(now);
      return "ok";
    };

    await Promise.all([
      gate.execute(operation, () => ({ retryable: true })),
      gate.execute(operation, () => ({ retryable: true })),
      gate.execute(operation, () => ({ retryable: true })),
    ]);

    expect(starts).toEqual([1_000, 2_200, 3_400]);
    expect(gate.health()).toMatchObject({ circuitState: "closed", queueDepth: 0 });
  });

  it("opens after repeated provider failures and blocks without another call", async () => {
    let now = 10_000;
    const operation = vi.fn(async () => { throw new Error("down"); });
    const gate = createOutboundGate({
      minIntervalMs: 0,
      failureThreshold: 3,
      cooldownMs: 5_000,
      now: () => now,
      sleep: async (ms) => { now += ms; },
    });

    for (let index = 0; index < 3; index++) {
      await expect(gate.execute(operation, () => ({ retryable: true, status: 503 }))).rejects.toThrow("down");
    }
    await expect(gate.execute(operation, () => ({ retryable: true }))).rejects.toBeInstanceOf(OutboundGateRejectedError);
    expect(operation).toHaveBeenCalledTimes(3);
    expect(gate.health()).toMatchObject({ circuitState: "open", consecutiveFailures: 3, blockedUntil: 15_000 });
  });

  it("uses Retry-After for 429 and allows one half-open probe", async () => {
    let now = 20_000;
    const gate = createOutboundGate({
      minIntervalMs: 0,
      failureThreshold: 3,
      cooldownMs: 5_000,
      now: () => now,
      sleep: async (ms) => { now += ms; },
    });
    await expect(gate.execute(
      async () => { throw new Error("rate limited"); },
      () => ({ retryable: true, status: 429, retryAfterMs: 7_000 }),
    )).rejects.toThrow("rate limited");
    expect(gate.health().blockedUntil).toBe(27_000);

    now = 27_000;
    await expect(gate.execute(async () => "recovered", () => ({ retryable: true }))).resolves.toBe("recovered");
    expect(gate.health().circuitState).toBe("closed");
  });

  it("blocks sends while the QR connection is disconnected", async () => {
    const operation = vi.fn(async () => "sent");
    const gate = createOutboundGate({ minIntervalMs: 0, failureThreshold: 3, cooldownMs: 5_000 });
    gate.observeConnectionState("close");
    await expect(gate.execute(operation, () => ({ retryable: true }))).rejects.toMatchObject({
      code: "connection_unavailable",
    });
    expect(operation).not.toHaveBeenCalled();
  });
});

