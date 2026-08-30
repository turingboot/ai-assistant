export interface OutboundGateOptions {
  minIntervalMs: number;
  failureThreshold: number;
  cooldownMs: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface OutboundFailureInfo {
  status?: number;
  retryAfterMs?: number;
  retryable: boolean;
}

export interface OutboundGateHealth {
  circuitState: "closed" | "open" | "half_open";
  queueDepth: number;
  consecutiveFailures: number;
  blockedUntil?: number;
  reason?: string;
  connectionState?: string;
}

export class OutboundGateRejectedError extends Error {
  readonly code: "circuit_open" | "connection_unavailable";
  readonly retryAfterMs: number;

  constructor(
    code: OutboundGateRejectedError["code"],
    message: string,
    retryAfterMs: number,
  ) {
    super(message);
    this.name = "OutboundGateRejectedError";
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * One gate belongs to one provider account. It serializes physical sends,
 * smooths bursts and stops new calls while the provider is visibly unhealthy.
 * This is channel transport policy, not an Agent turn-loop replacement.
 */
export function createOutboundGate(options: OutboundGateOptions): {
  execute<T>(operation: () => Promise<T>, classify: (error: unknown) => OutboundFailureInfo): Promise<T>;
  health(): OutboundGateHealth;
  observeConnectionState(state: string): void;
  reset(): void;
} {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const minIntervalMs = Math.max(0, options.minIntervalMs);
  const failureThreshold = Math.max(1, Math.floor(options.failureThreshold));
  const cooldownMs = Math.max(1, options.cooldownMs);

  let tail: Promise<void> = Promise.resolve();
  let queueDepth = 0;
  let lastAttemptAt = 0;
  let consecutiveFailures = 0;
  let circuitState: OutboundGateHealth["circuitState"] = "closed";
  let blockedUntil: number | undefined;
  let reason: string | undefined;
  let connectionState: string | undefined;

  function remainingBlockMs(): number {
    if (blockedUntil === undefined) return cooldownMs;
    if (!Number.isFinite(blockedUntil)) return cooldownMs;
    return Math.max(1, blockedUntil - now());
  }

  async function run<T>(
    operation: () => Promise<T>,
    classify: (error: unknown) => OutboundFailureInfo,
  ): Promise<T> {
    if (connectionState && !["open", "connected"].includes(connectionState.toLowerCase())) {
      throw new OutboundGateRejectedError(
        "connection_unavailable",
        `Evolution connection is ${connectionState}`,
        cooldownMs,
      );
    }

    if (circuitState === "open") {
      if (blockedUntil !== undefined && Number.isFinite(blockedUntil) && now() >= blockedUntil) {
        circuitState = "half_open";
      } else {
        throw new OutboundGateRejectedError(
          "circuit_open",
          reason ?? "Evolution outbound circuit is open",
          remainingBlockMs(),
        );
      }
    }

    const waitMs = lastAttemptAt === 0
      ? 0
      : Math.max(0, lastAttemptAt + minIntervalMs - now());
    if (waitMs > 0) await sleep(waitMs);
    lastAttemptAt = now();

    try {
      const result = await operation();
      consecutiveFailures = 0;
      circuitState = "closed";
      blockedUntil = undefined;
      reason = undefined;
      return result;
    } catch (error) {
      const failure = classify(error);
      const status = failure.status;
      if (status === 401 || status === 403) {
        circuitState = "open";
        blockedUntil = Number.POSITIVE_INFINITY;
        reason = `Evolution authorization failed (${status})`;
      } else if (status === 429) {
        circuitState = "open";
        blockedUntil = now() + Math.max(1_000, failure.retryAfterMs ?? 60_000);
        reason = "Evolution rate limited outbound messages";
      } else if (failure.retryable) {
        consecutiveFailures++;
        if (consecutiveFailures >= failureThreshold || circuitState === "half_open") {
          circuitState = "open";
          blockedUntil = now() + cooldownMs;
          reason = `Evolution failed ${consecutiveFailures} consecutive outbound requests`;
        }
      }
      throw error;
    }
  }

  return {
    execute<T>(operation: () => Promise<T>, classify: (error: unknown) => OutboundFailureInfo): Promise<T> {
      queueDepth++;
      const task = tail.then(async () => {
        queueDepth--;
        return run(operation, classify);
      });
      tail = task.then(() => undefined, () => undefined);
      return task;
    },

    health(): OutboundGateHealth {
      return {
        circuitState,
        queueDepth,
        consecutiveFailures,
        ...(blockedUntil !== undefined && Number.isFinite(blockedUntil) ? { blockedUntil } : {}),
        ...(reason ? { reason } : {}),
        ...(connectionState ? { connectionState } : {}),
      };
    },

    observeConnectionState(state: string): void {
      const normalized = state.trim().toLowerCase();
      if (normalized && normalized !== "unknown") connectionState = normalized;
    },

    reset(): void {
      consecutiveFailures = 0;
      circuitState = "closed";
      blockedUntil = undefined;
      reason = undefined;
    },
  };
}
