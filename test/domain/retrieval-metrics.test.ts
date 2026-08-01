/**
 * 检索指标。存在的理由:8 次自动评测里 78 条失败没有一条指向检索质量,但我们
 * 也拿不出数据证明检索是好的。这些用例钉住「指标确实反映了真实检索」,免得
 * 以后拿一组恒为零的数字做决策。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPostgresTestDatabase } from "../../test/helpers/postgres.js";
import type { Database } from "../../src/db/database.js";
import { importKnowledgeDocument, retrieveKnowledge } from "../../src/domain/postgres/knowledge.js";
import { recordRetrieval, resetRetrievalMetrics, retrievalStats } from "../../src/domain/retrievalMetrics.js";

let db: Database;
let dispose: () => Promise<void>;

beforeEach(async () => {
  const fixture = await createPostgresTestDatabase();
  db = fixture.db;
  dispose = fixture.dispose;
  resetRetrievalMetrics();
});
afterEach(async () => { await dispose(); });

describe("统计口径", () => {
  it("空窗口不抛错,也不产生 NaN 比例", () => {
    const stats = retrievalStats();
    expect(stats).toMatchObject({ total: 0, hitRate: 0 });
    expect(Number.isNaN(stats.durationMs.p50)).toBe(false);
  });

  it("命中率按「返回了至少一条证据」计,不是按 status", () => {
    for (const hits of [1, 0, 2, 0]) {
      recordRetrieval({
        status: hits > 0 ? "ok" : "empty", durationMs: 10, termCount: 3,
        lexicalCandidates: 5, semanticCandidates: 0, hits, usedSemantic: false,
      });
    }
    expect(retrievalStats()).toMatchObject({ total: 4, hitRate: 0.5, byStatus: { ok: 2, empty: 2 } });
  });

  it("语义贡献只在启用了语义检索的那些次里统计", () => {
    recordRetrieval({ status: "ok", durationMs: 5, termCount: 2, lexicalCandidates: 3, semanticCandidates: 0, hits: 1, usedSemantic: false });
    recordRetrieval({ status: "ok", durationMs: 5, termCount: 2, lexicalCandidates: 3, semanticCandidates: 4, hits: 1, usedSemantic: true });
    recordRetrieval({ status: "ok", durationMs: 5, termCount: 2, lexicalCandidates: 3, semanticCandidates: 0, hits: 1, usedSemantic: true });

    // 3 次检索里 2 次开了语义,其中 1 次真的召回了候选
    expect(retrievalStats().semanticContribution).toEqual({ runs: 2, contributed: 1 });
  });

  it("滚动窗口不会无限增长", () => {
    for (let i = 0; i < 700; i += 1) {
      recordRetrieval({ status: "ok", durationMs: i, termCount: 1, lexicalCandidates: 1, semanticCandidates: 0, hits: 1, usedSemantic: false });
    }
    expect(retrievalStats().total).toBe(500);
  });
});

describe("接到真实检索上", () => {
  it("命中与未命中都被记录,且耗时与候选数来自这次真实查询", async () => {
    await importKnowledgeDocument(db, {
      scope: "general", title: "退换货政策", content: "非定制产品支持七天无理由退货。",
    });

    const hit = await retrieveKnowledge(db, ["退货"], ["general"]);
    expect(hit.status).toBe("ok");

    // 刻意选与文档零字符重叠的查询:中文分词是字级 n-gram,「完全无关的问题」
    // 里的「无」会和「无理由」撞上,那是词法检索的真实松紧度,不是统计的问题。
    const miss = await retrieveKnowledge(db, ["quantum lecture"], ["general"]);
    expect(miss.status).toBe("empty");

    const stats = retrievalStats();
    expect(stats.total).toBe(2);
    expect(stats.hitRate).toBe(0.5);
    // 命中那次必须有词法候选,否则说明记录的是常量而不是真实检索
    expect(stats.averageCandidates.lexical).toBeGreaterThan(0);
    expect(stats.durationMs.max).toBeGreaterThanOrEqual(0);
  });

  it("检索词为空时直接返回,不计入统计(那不是一次真正的检索)", async () => {
    await retrieveKnowledge(db, [], ["general"]);
    await retrieveKnowledge(db, ["x"], []);
    expect(retrievalStats().total).toBe(0);
  });
});
