/**
 * T6:FAQ 语义检索(SPEC FR3.1 / FR3.2 / FR6.3 / AC6)。
 *
 * 跨语言策略:模型本来就要把中文资料转述成客户语言(FR6.3),所以让它
 * 顺手提供一个中文归一化查询词(searchTerms 的第二项)。检索层只需在中文
 * 语料内做模糊匹配——用字符二元组相似度,因为中文没有空格,
 * SQLite FTS5 的默认分词器切不开。
 *
 * AC6 目标:高频问题命中率 ≥ 90%,未命中走兜底话术。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPostgresTestDatabase } from "../../test/helpers/postgres.js";
import type { Database } from "../../src/db/database.js";
import { upsertFaq } from "../../src/domain/postgres/faqs.js";
import { searchFaqsScored, similarity } from "../../src/domain/postgres/faqSearch.js";

let db: Database;
let dispose: () => Promise<void>;

/** 20 条中文 FAQ,模拟甲方维护的语料 */
const FAQ_CORPUS: Array<[string, string]> = [
  ["支持定制 logo 吗", "支持,起订量 100 件,需提供矢量图文件。"],
  ["发货时间是多久", "现货 48 小时内发出,定制款 7–10 个工作日。"],
  ["可以先寄样品吗", "可以,样品费 50 元,下单后从货款中抵扣。"],
  ["支持哪些付款方式", "支持银行转账、支付宝、PayPal。大额订单可议。"],
  ["能开发票吗", "可以开增值税普通发票和专用发票,下单时备注抬头。"],
  ["运费怎么算", "满 2000 元包邮,未满按实际重量收取快递费。"],
  ["支持退换货吗", "非定制产品 7 天内无理由退换,定制款不支持退货。"],
  ["最小起订量是多少", "现货 10 件起订,定制款 100 件起订。"],
  ["可以改颜色吗", "可以,定制款支持指定潘通色号,需另收调色费。"],
  ["产品材质是什么", "杯身为高白泥陶瓷,釉面为食品级无铅釉。"],
  ["有质检报告吗", "有 SGS 和 FDA 食品接触材料检测报告,可提供电子版。"],
  ["能出口到国外吗", "可以,支持外贸订单,提供报关资料。"],
  ["包装是什么样的", "标准为单个白盒 + 外箱,可定制彩盒包装。"],
  ["能加急生产吗", "可以加急,需加收 20% 加急费,工期缩短至 5 个工作日。"],
  ["库存有多少", "常规款长期备货,具体库存请告知型号后查询。"],
  ["可以来工厂参观吗", "欢迎预约参观,请提前 3 个工作日联系。"],
  ["有没有实体门店", "我们是工厂直营,没有实体门店,支持线上下单。"],
  ["订单可以取消吗", "未开始生产可全额退款,已开始生产的定制款不可取消。"],
  ["怎么查物流", "发货后会发运单号,可在快递官网查询。"],
  ["长期合作有优惠吗", "年采购量达标可申请协议价,请联系业务经理。"],
];

beforeEach(async () => {
  const fixture = await createPostgresTestDatabase(); db = fixture.db; dispose = fixture.dispose;
  for (const [question, answer] of FAQ_CORPUS) {
    await upsertFaq(db, { question, answer });
  }
});
afterEach(async () => { await dispose(); });

describe("similarity — 字符二元组相似度", () => {
  it("完全相同为 1", async () => {
    expect(similarity("发货时间", "发货时间")).toBe(1);
  });

  it("完全无关接近 0", async () => {
    expect(similarity("发货时间", "支付方式")).toBeLessThan(0.2);
  });

  it("部分重合介于中间", async () => {
    const s = similarity("发货时间是多久", "发货要多久");
    expect(s).toBeGreaterThan(0.3);
    expect(s).toBeLessThan(1);
  });

  it("对语序变化不敏感(中文口语常见)", async () => {
    expect(similarity("能开发票吗", "发票能开吗")).toBeGreaterThan(0.4);
  });

  it("空字符串不抛错", async () => {
    expect(similarity("", "abc")).toBe(0);
    expect(similarity("abc", "")).toBe(0);
  });
});

describe("searchFaqsScored — 检索层裸性能(不含模型归一化)", () => {
  /**
   * 把口语原话直接喂给检索层,**绕过**生产环境里模型必做的归一化步骤。
   * 这不是 AC6 的验收路径(见下一个 describe),而是检索层自身的性能基线:
   * 用来防回归,也用来量化「模型归一化」这一步到底值多少。
   */
  const colloquial: Array<[string, string]> = [
    ["能印我们公司 logo 吗", "支持定制 logo 吗"],
    ["多久能发货", "发货时间是多久"],
    ["可以寄个样品看看吗", "可以先寄样品吗"],
    ["怎么付款", "支持哪些付款方式"],
    ["能开增值税发票吗", "能开发票吗"],
    ["邮费多少", "运费怎么算"],
    ["不满意能退吗", "支持退换货吗"],
    ["最少订多少件", "最小起订量是多少"],
    ["颜色能换吗", "可以改颜色吗"],
    ["什么材质的", "产品材质是什么"],
    ["有检测报告么", "有质检报告吗"],
    ["可以出口吗", "能出口到国外吗"],
    ["包装怎么样", "包装是什么样的"],
    ["能不能加急", "能加急生产吗"],
    ["订单能取消么", "订单可以取消吗"],
    ["物流怎么查", "怎么查物流"],
    ["长期合作能便宜点吗", "长期合作有优惠吗"],
    ["能去工厂看看吗", "可以来工厂参观吗"],
  ];

  it("裸检索命中率 ≥ 80%(基线,防回归)", async () => {
    let hits = 0;
    const misses: string[] = [];

    for (const [asked, expected] of colloquial) {
      const results = await searchFaqsScored(db, [asked]);
      if (results[0]?.question === expected) {
        hits++;
      } else {
        misses.push(`${asked} → ${results[0]?.question ?? "(未命中)"} (期望 ${expected})`);
      }
    }

    const rate = hits / colloquial.length;
    console.log(`[FAQ] 裸检索命中率 ${(rate * 100).toFixed(1)}%,未命中:\n  ${misses.join("\n  ")}`);
    expect(rate).toBeGreaterThanOrEqual(0.8);
  });

  it("裸检索的失败模式是纯词汇替换(字符匹配无法跨越的语义鸿沟)", async () => {
    // 「邮费」与「运费」同义但零字符重合,这类只能靠模型归一化或真向量解决
    expect((await searchFaqsScored(db, ["邮费多少"]))[0]?.question).not.toBe("运费怎么算");
  });
});

describe("searchFaqsScored — 生产路径:模型归一化后(AC6)", () => {
  /**
   * 生产环境里 retrieve_knowledge 的调用方是模型:它读得懂口语与外语,
   * 会同时给出客户原话和一个规范化的中文查询词。这才是 AC6 的验收路径。
   */
  const withNormalization: Array<[string, string, string]> = [
    ["能印我们公司 logo 吗", "定制 logo", "支持定制 logo 吗"],
    ["多久能发货", "发货时间", "发货时间是多久"],
    ["可以寄个样品看看吗", "样品", "可以先寄样品吗"],
    ["怎么付款", "付款方式", "支持哪些付款方式"],
    ["能开增值税发票吗", "开发票", "能开发票吗"],
    ["邮费多少", "运费", "运费怎么算"],
    ["不满意能退吗", "退换货", "支持退换货吗"],
    ["最少订多少件", "最小起订量", "最小起订量是多少"],
    ["颜色能换吗", "改颜色", "可以改颜色吗"],
    ["什么材质的", "产品材质", "产品材质是什么"],
    ["有检测报告么", "质检报告", "有质检报告吗"],
    ["可以出口吗", "出口到国外", "能出口到国外吗"],
    ["包装怎么样", "包装", "包装是什么样的"],
    ["能不能加急", "加急生产", "能加急生产吗"],
    ["订单能取消么", "订单取消", "订单可以取消吗"],
    ["物流怎么查", "查物流", "怎么查物流"],
    ["长期合作能便宜点吗", "长期合作优惠", "长期合作有优惠吗"],
    ["能去工厂看看吗", "工厂参观", "可以来工厂参观吗"],
  ];

  it("命中率 ≥ 90%(AC6)", async () => {
    let hits = 0;
    const misses: string[] = [];

    for (const [asked, normalized, expected] of withNormalization) {
      const results = await searchFaqsScored(db, [asked, normalized]);
      if (results[0]?.question === expected) {
        hits++;
      } else {
        misses.push(`${asked} + ${normalized} → ${results[0]?.question ?? "(未命中)"}`);
      }
    }

    const rate = hits / withNormalization.length;
    console.log(`[FAQ] 生产路径命中率 ${(rate * 100).toFixed(1)}%`);
    if (misses.length > 0) console.log("  未命中:\n  " + misses.join("\n  "));
    expect(rate).toBeGreaterThanOrEqual(0.9);
  });
});

describe("searchFaqsScored — 跨语言(FR6.3 / AC5)", () => {
  /** 模型收到外语问题时,会同时给出原文与中文归一化查询词 */
  const crossLingual: Array<[string, string, string]> = [
    ["Can you print our logo?", "能印我们的 logo 吗", "支持定制 logo 吗"],
    ["How long does shipping take?", "发货需要多久", "发货时间是多久"],
    ["¿Cuál es el pedido mínimo?", "最小起订量是多少", "最小起订量是多少"],
    ["Do you accept PayPal?", "支持哪些付款方式", "支持哪些付款方式"],
    ["What material is it made of?", "产品是什么材质", "产品材质是什么"],
    ["Can I get a sample first?", "可以先要样品吗", "可以先寄样品吗"],
    ["How much is the shipping fee?", "运费多少钱", "运费怎么算"],
    ["Can I return it?", "可以退货吗", "支持退换货吗"],
  ];

  it("模型提供中文归一化查询词时,外语问题也能命中", async () => {
    let hits = 0;
    for (const [foreign, normalized, expected] of crossLingual) {
      const results = await searchFaqsScored(db, [foreign, normalized]);
      if (results[0]?.question === expected) hits++;
    }
    expect(hits / crossLingual.length).toBeGreaterThanOrEqual(0.9);
  });

  it("只给外语原文时命中率会下降——这正是需要归一化查询词的原因", async () => {
    // 记录现状而非要求:说明为什么工具要求模型提供中文查询词
    let hits = 0;
    for (const [foreign, , expected] of crossLingual) {
      if ((await searchFaqsScored(db, [foreign]))[0]?.question === expected) hits++;
    }
    expect(hits).toBeLessThan(crossLingual.length);
  });
});

describe("searchFaqsScored — 未命中判定(FR3.2)", () => {
  it("完全无关的问题返回空,交由兜底话术处理", async () => {
    expect(await searchFaqsScored(db, ["你们公司股价多少"])).toEqual([]);
    expect(await searchFaqsScored(db, ["今天天气怎么样"])).toEqual([]);
  });

  it("空查询返回空", async () => {
    expect(await searchFaqsScored(db, [])).toEqual([]);
    expect(await searchFaqsScored(db, ["", "  "])).toEqual([]);
  });

  it("阈值可调:调高后弱匹配被过滤", async () => {
    const loose = await searchFaqsScored(db, ["发货"], { threshold: 0.1 });
    const strict = await searchFaqsScored(db, ["发货"], { threshold: 0.95 });
    expect(loose.length).toBeGreaterThan(0);
    expect(strict).toEqual([]);
  });

  it("结果条数有上限,避免塞爆模型上下文", async () => {
    expect((await searchFaqsScored(db, ["吗"], { threshold: 0 })).length).toBeLessThanOrEqual(3);
  });

  it("结果按相似度降序", async () => {
    const results = await searchFaqsScored(db, ["发货时间"], { threshold: 0 });
    for (let i = 1; i < results.length; i++) {
      expect(results[i - 1]!.score).toBeGreaterThanOrEqual(results[i]!.score);
    }
  });
});

describe("searchFaqsScored — 即时生效(FR4)", () => {
  it("新增 FAQ 后立刻可被检索到,无需重启或重建索引", async () => {
    expect(await searchFaqsScored(db, ["会员积分怎么用"])).toEqual([]);
    await upsertFaq(db, { question: "会员积分怎么用", answer: "积分可在下单时抵扣,100 积分抵 1 元。" });
    expect((await searchFaqsScored(db, ["会员积分怎么用"]))[0]?.answer).toContain("100 积分");
  });

  it("历史重复问题只返回最近更新的答案", async () => {
    const newest = Date.now() + 1_000;
    await db.query(
      "INSERT INTO faqs (question, answer, created_at, updated_at) VALUES ($1, $2, $3, $4)",
      ["支持退换货吗", "旧答案", newest - 1, newest - 1],
    );
    await db.query(
      "INSERT INTO faqs (question, answer, created_at, updated_at) VALUES ($1, $2, $3, $4)",
      ["支持退换货吗", "最新答案", newest, newest],
    );

    const matches = await searchFaqsScored(db, ["支持退换货吗"]);
    expect(matches.filter((faq) => faq.question === "支持退换货吗")).toEqual([
      expect.objectContaining({ answer: "最新答案" }),
    ]);
  });

  it("新增同名 FAQ 时更新现有记录而不是制造重复项", async () => {
    const firstId = await upsertFaq(db, { question: "售后政策", answer: "旧答案" });
    const secondId = await upsertFaq(db, { question: "售 后 政 策？", answer: "新答案" });

    expect(secondId).toBe(firstId);
    expect(
      (await db.query("SELECT question, answer FROM faqs WHERE id = $1", [firstId])).rows[0],
    ).toEqual({ question: "售 后 政 策？", answer: "新答案" });
  });
});
