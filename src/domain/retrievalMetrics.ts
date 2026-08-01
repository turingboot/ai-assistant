/**
 * 检索可观测性。
 *
 * 起因:8 次自动评测里 78 条失败**没有一条**指向检索质量,但我们同样没有任何
 * 数据能证明检索是好的 —— 命中率多少、慢在哪、语义通路有没有真的起作用,
 * 全靠猜。真出问题时没有历史数据只能瞎调。
 *
 * 刻意只做进程内滚动统计,不落库:检索在每一轮对话的热路径上,为观测再写一行
 * 数据库是本末倒置。需要跨重启的历史时,把日志行接到日志系统即可 —— 每次检索
 * 都会打一条结构化日志。
 */
import type { KnowledgeSearchResult } from "./knowledge.js";

export interface RetrievalSample {
  status: KnowledgeSearchResult["status"];
  durationMs: number;
  /** 展开同义词并分词后的检索词数 */
  termCount: number;
  /** 词法通路的候选块数 */
  lexicalCandidates: number;
  /** 语义通路的候选块数;未启用语义检索时为 0 */
  semanticCandidates: number;
  /** 最终返回给模型的条数 */
  hits: number;
  usedSemantic: boolean;
}

export interface RetrievalStats {
  total: number;
  /** 返回了至少一条证据的比例 */
  hitRate: number;
  /** 各状态占比,按次数 */
  byStatus: Record<string, number>;
  durationMs: { p50: number; p95: number; max: number };
  /** 语义通路启用时,它贡献了候选的比例 —— 用来判断嵌入配置是不是白花钱 */
  semanticContribution: { runs: number; contributed: number };
  averageCandidates: { lexical: number; semantic: number };
}

/** 滚动窗口:够算分位数,又不会在长跑进程里无限增长。 */
const WINDOW = 500;
const samples: RetrievalSample[] = [];

export function recordRetrieval(sample: RetrievalSample): void {
  samples.push(sample);
  if (samples.length > WINDOW) samples.splice(0, samples.length - WINDOW);
}

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.floor(sorted.length * fraction));
  return sorted[index] ?? 0;
}

export function retrievalStats(): RetrievalStats {
  if (samples.length === 0) {
    return {
      total: 0,
      hitRate: 0,
      byStatus: {},
      durationMs: { p50: 0, p95: 0, max: 0 },
      semanticContribution: { runs: 0, contributed: 0 },
      averageCandidates: { lexical: 0, semantic: 0 },
    };
  }

  const durations = samples.map((entry) => entry.durationMs).sort((left, right) => left - right);
  const byStatus: Record<string, number> = {};
  for (const entry of samples) byStatus[entry.status] = (byStatus[entry.status] ?? 0) + 1;

  const semanticRuns = samples.filter((entry) => entry.usedSemantic);
  const sum = (pick: (entry: RetrievalSample) => number): number => samples.reduce((total, entry) => total + pick(entry), 0);

  return {
    total: samples.length,
    hitRate: samples.filter((entry) => entry.hits > 0).length / samples.length,
    byStatus,
    durationMs: {
      p50: percentile(durations, 0.5),
      p95: percentile(durations, 0.95),
      max: durations[durations.length - 1] ?? 0,
    },
    semanticContribution: {
      runs: semanticRuns.length,
      contributed: semanticRuns.filter((entry) => entry.semanticCandidates > 0).length,
    },
    averageCandidates: {
      lexical: sum((entry) => entry.lexicalCandidates) / samples.length,
      semantic: semanticRuns.length === 0 ? 0 : semanticRuns.reduce((total, entry) => total + entry.semanticCandidates, 0) / semanticRuns.length,
    },
  };
}

/** 测试用:窗口是模块级状态,用例之间要能互不干扰。 */
export function resetRetrievalMetrics(): void {
  samples.length = 0;
}
