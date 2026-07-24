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
 */
import type { Db } from "../db/client.js";
import type { Faq } from "./faqs.js";

const DEFAULT_THRESHOLD = 0.18;
const RESULT_LIMIT = 3;
/** 答案文本的匹配权重低于问题:问题才是检索目标 */
const ANSWER_WEIGHT = 0.4;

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

function termFrequency(tokens: readonly string[]): Map<string, number> {
  const tf = new Map<string, number>();
  for (const token of tokens) {
    tf.set(token, (tf.get(token) ?? 0) + 1);
  }
  return tf;
}

/** IDF:在多少条 FAQ 里出现过。出现得越少,区分度越高。 */
function buildIdf(documents: readonly string[][]): Map<string, number> {
  const docFreq = new Map<string, number>();
  for (const tokens of documents) {
    for (const token of new Set(tokens)) {
      docFreq.set(token, (docFreq.get(token) ?? 0) + 1);
    }
  }

  const total = documents.length;
  const idf = new Map<string, number>();
  for (const [token, freq] of docFreq) {
    // 平滑的 IDF,恒为正,避免出现在所有文档里的词得到 0 权重后完全失声
    idf.set(token, Math.log((total + 1) / (freq + 0.5)));
  }
  return idf;
}

function weightedVector(
  tokens: readonly string[],
  idf: Map<string, number>,
  fallbackIdf: number,
): Map<string, number> {
  const vector = new Map<string, number>();
  for (const [token, count] of termFrequency(tokens)) {
    // 次数取对数抑制重复字的影响
    vector.set(token, (1 + Math.log(count)) * (idf.get(token) ?? fallbackIdf));
  }
  return vector;
}

/**
 * IDF 加权余弦相似度。
 *
 * 曾试过「覆盖度」(查询 IDF 信息量被文档覆盖的比例),在本语料上实测更差
 * (83.3% vs 88.9%):它会惩罚查询里那些本就不该出现在标准问法里的口语词。
 */
function cosine(a: Map<string, number>, b: Map<string, number>): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const [, weight] of a) normA += weight * weight;
  for (const [, weight] of b) normB += weight * weight;
  if (normA === 0 || normB === 0) return 0;

  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const [token, weight] of small) {
    const other = large.get(token);
    if (other !== undefined) dot += weight * other;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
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

/**
 * @param searchTerms 客户原话 + 模型给的中文归一化查询词(可多个);取各项最高分
 */
export function searchFaqsScored(
  db: Db,
  searchTerms: readonly string[],
  options: SearchOptions = {},
): ScoredFaq[] {
  const { threshold = DEFAULT_THRESHOLD, limit = RESULT_LIMIT } = options;
  const terms = searchTerms.map((t) => t.trim()).filter((t) => t.length > 0);
  if (terms.length === 0) return [];

  const rows = db
    .prepare("SELECT id, question, answer, status, product_code AS productCode, updated_at AS updatedAt FROM faqs WHERE status = 'active'")
    .all() as Array<Faq & { updatedAt: number }>;
  if (rows.length === 0) return [];

  // IDF 基于问题语料统计——答案通常更长,混进来会稀释区分度
  const questionTokens = rows.map((faq) => tokenizeForSearch(faq.question));
  const idf = buildIdf(questionTokens);
  const fallbackIdf = Math.log((rows.length + 1) / 0.5);

  const termVectors = terms.map((term) => weightedVector(tokenizeForSearch(term), idf, fallbackIdf));

  const ranked = rows
    .map((faq, index) => {
      const questionVector = weightedVector(questionTokens[index]!, idf, fallbackIdf);
      const answerVector = weightedVector(tokenizeForSearch(faq.answer), idf, fallbackIdf);
      const baseScore = Math.max(
        ...termVectors.map((termVector) =>
          Math.max(
            cosine(termVector, questionVector),
            cosine(termVector, answerVector) * ANSWER_WEIGHT,
          ),
        ),
      );
      const productBoost = faq.productCode && terms.some((term) => normalizeText(term).includes(normalizeText(faq.productCode!))) ? 0.2 : 0;
      const score = baseScore + productBoost;
      return { ...faq, score };
    })
    .filter((faq) => faq.score >= threshold)
    .sort((a, b) => {
      const scoreDelta = b.score - a.score;
      // Identical questions can differ by machine precision after cosine math.
      if (Math.abs(scoreDelta) > Number.EPSILON * 10) return scoreDelta;
      return b.updatedAt - a.updatedAt || b.id - a.id;
    });

  const seenQuestions = new Set<string>();
  const results: ScoredFaq[] = [];
  for (const { updatedAt: _updatedAt, ...faq } of ranked) {
    const key = normalizeText(faq.question);
    if (seenQuestions.has(key)) continue;
    seenQuestions.add(key);
    results.push(faq);
    if (results.length >= limit) break;
  }
  return results;
}
