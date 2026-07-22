/**
 * 回复节奏(SPEC FR3.3)。目的是让回复不像机器秒回,而不是「防检测」。
 *
 * 关键:延迟与生成耗时**重叠**。目标 3 秒、模型已经跑了 2 秒,就只再等 1 秒。
 * 否则客户要等「思考时间 + 假装打字时间」,体验反而更差。
 */
export interface DelaySettings {
  delayMinMs: number;
  delayMaxMs: number;
  /** 每字符附加延迟,让长回复显得是打出来的 */
  delayPerCharMs: number;
  /** 硬上限 */
  delayCapMs: number;
}

export interface DelayInput {
  replyLength: number;
  /** 从收到消息到生成完成已经过去的毫秒数 */
  elapsedMs: number;
  settings: DelaySettings;
  random?: () => number;
}

export function computeReplyDelay(input: DelayInput): number {
  const { replyLength, elapsedMs, settings, random = Math.random } = input;
  const { delayMinMs, delayMaxMs, delayPerCharMs, delayCapMs } = settings;

  const lo = Math.min(delayMinMs, delayMaxMs);
  const hi = Math.max(delayMinMs, delayMaxMs);
  const base = lo + random() * (hi - lo);
  const target = Math.min(base + replyLength * delayPerCharMs, delayCapMs);

  return Math.max(0, Math.round(target - elapsedMs));
}
