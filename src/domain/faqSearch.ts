/**
 * FAQ 语义检索(SPEC FR3.1 / FR3.2 / FR6.3)。
 *
 * 为什么不用向量嵌入:
 *   V1.0 是单机交付。Node 生态里的轻量多语言嵌入模型可选项有限
 *   (fastembed 只提供 2GB 级的 multilingual-e5-large,或纯中文的 bge-small-zh),
 *   为一个月的交付拉 2GB 模型 + ONNX 运行时不划算。
 *
 * 跨语言怎么解决:
 *   模型本来就要把中文资料转述成客户语言(FR6.3),让它顺手给一个中文
 *   归一化查询词即可。翻译用现成的模型能力,检索层只在中文语料内做匹配。
 *
 * 匹配算法 —— 字符级 TF-IDF 余弦(单字 + 二元组):
 *   · 中文没有空格,SQLite FTS5 默认分词器切不开,"发货时间" 会被当成
 *     一个不可分 token,近义改述全部落空。
 *   · 纯二元组也不够:「不满意能退吗」与「支持退换货吗」的关键内容词
 *     「退」是单字,二元组切不出来,相似度为 0。
 *   · 只加单字又会让功能词主导:「怎么付款」会因为共享「怎么」而匹到
 *     「运费怎么算」。
 *   → 所以用单字 + 二元组,并按语料 IDF 加权:罕见字(退、税、样)权重高,
 *     常见功能词(吗、么、的)权重低。
 *
 * 后续若命中率不达标,升级路径:接 Voyage/OpenAI 嵌入 API 叠加向量召回,
 * 本文件的对外接口不用改。
 *
 * 本文件只留与库无关的纯函数(归一化、分词、无语料相似度);IDF 加权与打分
 * 在 `postgres/faqSearch.ts`,因为它要先把 FAQ 全量取出来才能建语料。
 */
import type { Faq } from "./faqs.js";

export interface ScoredFaq extends Faq {
  score: number;
}

export interface SearchOptions {
  threshold?: number;
  limit?: number;
}

export function normalizeText(text: string): string {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

/** 单字 + 二元组。中文靠单字保住内容词,二元组保住词组与语序信息。 */
export function tokenizeForSearch(text: string): string[] {
  const normalized = normalizeText(text);
  if (normalized.length === 0) return [];

  const tokens: string[] = [...normalized];
  for (let i = 0; i < normalized.length - 1; i++) {
    tokens.push(normalized.slice(i, i + 2));
  }
  return tokens;
}

/** 无语料上下文时的两段文本相似度(Dice 系数,调试与单测用) */
export function similarity(a: string, b: string): number {
  const tokensA = tokenizeForSearch(a);
  const tokensB = tokenizeForSearch(b);
  if (tokensA.length === 0 || tokensB.length === 0) return 0;

  // 无语料时退化为无权重的 Dice 系数:两段文本共享多少 token
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) intersection++;
  }
  return (2 * intersection) / (setA.size + setB.size);
}
