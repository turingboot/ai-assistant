/**
 * 调度器 —— 多客户并发的核心(SPEC FR3.3 / FR7.4 / AC9)。
 *
 * 纪律来自 hermes gateway/platforms/base.py 的 handle_message,用 TS 原生重写:
 *
 *   收到消息
 *     ├─ 该客户已有 turn 在跑? → session.followUp() 排队,不起第二个 turn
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

interface CustomerState {
  /** debounce 缓冲区:窗口内到达的消息 */
  buffer: InboundMessage[];
  timer: NodeJS.Timeout | undefined;
  /** 该客户当前是否有 turn 在跑 */
  running: boolean;
  /** pi 仍在处理 prompt 时才可把新消息交给 followUp。 */
  acceptingFollowUps: boolean;
  /** 当前 turn 覆盖的入站消息；followUp 会追加到同一批确认。 */
  activeMessages: InboundMessage[] | undefined;
  followUpTasks: Set<Promise<void>>;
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
  const pending = new Set<Promise<unknown>>();

  // 会话缓存:保住上下文与 prompt cache;空闲逐出释放内存
  const sessions = new LRUCache<string, DispatcherBrain>({
    max: settings.sessionCacheSize ?? 200,
    ttl: settings.sessionIdleMs ?? 2 * 60 * 60 * 1000,
    updateAgeOnGet: true,
    dispose: (brain) => brain.dispose(),
  });

  function stateOf(waId: string): CustomerState {
    let state = states.get(waId);
    if (!state) {
      state = {
        buffer: [],
        timer: undefined,
        running: false,
        acceptingFollowUps: false,
        activeMessages: undefined,
        followUpTasks: new Set(),
      };
      states.set(waId, state);
    }
    return state;
  }

  async function brainOf(waId: string): Promise<DispatcherBrain> {
    const cached = sessions.get(waId);
    if (cached) return cached;
    const created = await brainFor(waId);
    sessions.set(waId, created);
    return created;
  }

  /** 跑一轮:typing → 生成 → 节奏延迟 → 发送 */
  async function runTurn(waId: string, messages: InboundMessage[]): Promise<void> {
    const state = stateOf(waId);
    state.running = true;
    state.activeMessages = messages;
    const startedAt = Date.now();
    const text = messages.map((message) => message.text).join("\n").trim();

    try {
      await typing(waId).catch(() => {
        /* typing 是尽力而为,失败不影响回复 */
      });

      const brain = await brainOf(waId);
      state.acceptingFollowUps = true;
      const reply = await brain.prompt(text);
      state.acceptingFollowUps = false;
      // followUp() queues synchronously in pi, but awaiting the wrappers here
      // makes the durable acknowledgement boundary explicit if that changes.
      await Promise.allSettled([...state.followUpTasks]);

      if (reply && reply.trim().length > 0) {
        const waitMs = computeReplyDelay({
          replyLength: reply.length,
          elapsedMs: Date.now() - startedAt,
          settings,
        });
        if (waitMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, waitMs));
        }
        await send(waId, reply, messages);
      }
      await onProcessed?.([...messages]);
    } catch (error) {
      // 单个客户出错不得影响其他客户;也不给客户发半截内容
      onError?.(waId, error);
    } finally {
      state.acceptingFollowUps = false;
      state.activeMessages = undefined;
      state.followUpTasks.clear();
      state.running = false;
      // turn 期间可能又攒了消息(debounce 窗口到期但上一轮还没结束)
      if (state.buffer.length > 0 && state.timer === undefined) {
        scheduleFlush(waId);
      }
    }
  }

  function scheduleFlush(waId: string): void {
    const state = stateOf(waId);
    if (state.timer !== undefined) return;

    state.timer = setTimeout(() => {
      state.timer = undefined;
      const messages = state.buffer;
      state.buffer = [];
      if (messages.every((message) => message.text.trim().length === 0)) return;

      // 限流闸门在这里,保证「同时在跑的 turn」有上限
      const task = queue.add(() => runTurn(waId, messages));
      pending.add(task);
      void task.finally(() => pending.delete(task));
    }, settings.debounceMs);
  }

  return {
    enqueue(message: InboundMessage): void {
      const state = stateOf(message.waId);

      if (state.running && state.acceptingFollowUps) {
        // turn 进行中:交给大脑自己的排队机制,不起第二个 turn
        const brain = sessions.get(message.waId);
        const activeMessages = state.activeMessages;
        if (brain && activeMessages) {
          activeMessages.push(message);
          const task = brain.followUp(message.text).catch((error) => {
            const index = activeMessages.indexOf(message);
            if (index >= 0) activeMessages.splice(index, 1);
            state.buffer.push(message);
            onError?.(message.waId, error);
          });
          state.followUpTasks.add(task);
          pending.add(task);
          void task.finally(() => {
            state.followUpTasks.delete(task);
            pending.delete(task);
          });
          return;
        }
      }

      state.buffer.push(message);
      // During reply delay/send, pi is no longer streaming. Keep the message
      // for the next serial turn instead of queueing an idle followUp.
      if (!state.running) scheduleFlush(message.waId);
    },

    async drain(): Promise<void> {
      // 反复等待:debounce 定时器 → 队列 → 在途任务,直到全部静止
      for (let i = 0; i < 100; i++) {
        const timers = [...states.values()].filter((s) => s.timer !== undefined).length;
        const busy = timers > 0 || queue.size > 0 || queue.pending > 0 || pending.size > 0;
        if (!busy) return;
        await new Promise((resolve) => setTimeout(resolve, settings.debounceMs + 5));
        await queue.onIdle();
        await Promise.allSettled([...pending]);
      }
    },

    resetSession(waId: string): void {
      sessions.delete(waId);
    },

    resetSessions(): void {
      sessions.clear();
    },

    shutdown(): void {
      for (const state of states.values()) {
        if (state.timer !== undefined) clearTimeout(state.timer);
      }
      states.clear();
      sessions.clear();
      queue.clear();
    },
  };
}
