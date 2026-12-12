/**
 * 调度器 —— 多客户并发的核心(SPEC FR3.3 / FR7.4 / AC9)。
 *
 * 纪律来自 hermes gateway/platforms/base.py 的 handle_message,用 TS 原生重写:
 *
 *   收到消息
 *     ├─ 正在生成? → session.followUp() 排队,不起第二个 turn
 *     └─ 否 → 进 debounce 缓冲,窗口内的连发合并成一条 prompt
 *                 ↓ 窗口到期
 *          全局限流闸门(护模型 provider 速率)
 *                 ↓
 *          发 typing → 跑 turn → 按节奏延迟 → 发送
 *
 * 跨客户天然并行(各自独立的异步任务),同客户严格串行。
 */
import PQueue from "p-queue";
import { LRUCache } from "lru-cache";
import { computeReplyDelay, type DelaySettings } from "./delay.js";

/** 调度器只依赖这三件事,便于测试注入假大脑 */
export interface DispatcherBrain {
  prompt(text: string): Promise<string>;
  followUp(text: string): Promise<void>;
  dispose(): void;
}

export interface DispatcherSettings extends DelaySettings {
  /** 连发合并窗口 */
  debounceMs: number;
  /** 同时在跑的 LLM turn 上限 */
  maxConcurrentTurns: number;
  /** 会话缓存容量(默认 200) */
  sessionCacheSize?: number;
  /** 会话空闲逐出时长(默认 2 小时；逐出后由持久历史回灌) */
  sessionIdleMs?: number;
}

export interface DispatcherOptions {
  brainFor(waId: string): Promise<DispatcherBrain>;
  send(waId: string, text: string, messages: readonly InboundMessage[]): Promise<void>;
  typing(waId: string): Promise<void>;
  settings: DispatcherSettings;
  /** Acknowledge durable inbound rows only after their turn completes successfully. */
  onProcessed?(messages: readonly InboundMessage[]): Promise<void> | void;
  onError?(waId: string, error: unknown): void;
}

export interface InboundMessage {
  waId: string;
  text: string;
  wamid?: string;
  idempotencyKey?: string;
}

interface FollowUpResult {
  message: InboundMessage;
  queued: boolean;
}

interface CustomerState {
  /** 等待生成的消息，包括等待模型名额和上一轮发送期间收到的消息。 */
  buffer: InboundMessage[];
  cancelWait?: () => void;
  /** 仅在 pi 处理 prompt 时存在。成功接收的 followUp 与原消息一起确认。 */
  followUps?: Promise<FollowUpResult>[];
}

export interface Dispatcher {
  enqueue(message: InboundMessage): void;
  /** 等待所有在途工作结束(测试与优雅退出用) */
  drain(): Promise<void>;
  /** Drop one customer's in-memory agent so the next turn rebuilds from durable history. */
  resetSession(waId: string): void;
  resetSessions(): void;
  shutdown(): void;
}

export function createDispatcher(options: DispatcherOptions): Dispatcher {
  const { brainFor, send, typing, settings, onProcessed, onError } = options;

  const queue = new PQueue({ concurrency: Math.max(1, settings.maxConcurrentTurns) });
  const states = new Map<string, CustomerState>();
  const pending = new Set<Promise<void>>();
  let stopped = false;

  // 会话缓存:保住上下文与 prompt cache;空闲逐出释放内存
  const sessions = new LRUCache<string, DispatcherBrain>({
    max: settings.sessionCacheSize ?? 200,
    ttl: settings.sessionIdleMs ?? 2 * 60 * 60 * 1000,
    updateAgeOnGet: true,
    dispose: (brain) => brain.dispose(),
  });

  async function wait(state: CustomerState, ms: number): Promise<void> {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      state.cancelWait = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    state.cancelWait = undefined;
  }

  async function brainOf(waId: string): Promise<DispatcherBrain> {
    const cached = sessions.get(waId);
    if (cached) return cached;
    const created = await brainFor(waId);
    if (stopped) created.dispose();
    else sessions.set(waId, created);
    return created;
  }

  async function generateReply(waId: string, state: CustomerState) {
    if (stopped) return;
    // 拿到全局名额再取走消息，等待期间的改量、补充说明都在同一个 prompt 中。
    const messages = state.buffer;
    state.buffer = [];
    if (messages.every((message) => message.text.trim().length === 0)) return;

    const startedAt = Date.now();
    await typing(waId).catch(() => {
      /* typing 是尽力而为,失败不影响回复 */
    });
    if (stopped) return;
    const brain = await brainOf(waId);
    if (stopped) return;

    messages.push(...state.buffer);
    state.buffer = [];
    const followUps: Promise<FollowUpResult>[] = [];
    state.followUps = followUps;
    try {
      const text = messages.map((message) => message.text).join("\n").trim();
      const reply = await brain.prompt(text);
      return { reply, messages, startedAt };
    } finally {
      state.followUps = undefined;
      // 按到达顺序处理入队结果，失败的追问比生成结束后收到的消息更早。
      const retry: InboundMessage[] = [];
      for (const { message, queued } of await Promise.all(followUps)) {
        if (queued) messages.push(message);
        else retry.push(message);
      }
      if (retry.length > 0) state.buffer.unshift(...retry);
    }
  }

  // pi 的 followUp 只覆盖正在运行的 prompt。通道还需串行化等候名额、发送和
  // 持久化确认，在进入全局队列之前就为每位客户保留唯一的处理任务。
  async function runCustomer(waId: string, state: CustomerState): Promise<void> {
    try {
      while (state.buffer.length > 0 && !stopped) {
        try {
          await wait(state, settings.debounceMs);
          if (stopped) return;
          const result = await queue.add(() => generateReply(waId, state));
          if (!result || stopped) continue;

          // 发消息与拟人等待只占用本客户的任务，其他客户可以开始生成。
          const { reply, messages, startedAt } = result;
          if (reply.trim()) {
            const waitMs = computeReplyDelay({
              replyLength: reply.length,
              elapsedMs: Date.now() - startedAt,
              settings,
            });
            if (waitMs > 0) await wait(state, waitMs);
            if (stopped) return;
            await send(waId, reply, messages);
          }
          await onProcessed?.([...messages]);
        } catch (error) {
          if (!stopped) onError?.(waId, error);
        }
      }
    } finally {
      states.delete(waId);
    }
  }

  return {
    enqueue(message: InboundMessage): void {
      if (stopped) return;
      const { waId } = message;
      const state = states.get(waId);
      if (!state) {
        const created: CustomerState = { buffer: [message] };
        states.set(waId, created);
        const task = runCustomer(waId, created);
        pending.add(task);
        void task.finally(() => pending.delete(task));
        return;
      }

      const brain = state.followUps && sessions.get(waId);
      if (brain && state.followUps) {
        state.followUps.push(brain.followUp(message.text).then(
          () => ({ message, queued: true }),
          (error: unknown) => {
            onError?.(waId, error);
            return { message, queued: false };
          },
        ));
        return;
      }
      state.buffer.push(message);
    },

    async drain(): Promise<void> {
      while (pending.size > 0) await Promise.allSettled([...pending]);
    },

    resetSession(waId: string): void {
      sessions.delete(waId);
    },

    resetSessions(): void {
      sessions.clear();
    },

    shutdown(): void {
      // queue.clear() 会使等待中的 add() 永不结束。让它们出队时检查 stopped。
      stopped = true;
      for (const state of states.values()) state.cancelWait?.();
      sessions.clear();
    },
  };
}
