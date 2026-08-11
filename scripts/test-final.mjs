import "dotenv/config";
import { tavily } from "@tavily/core";
import { loadConfig } from "../src/config.js";
import { resolveModel } from "../src/brain/model.js";
const config = loadConfig(process.env);
const primary = await resolveModel(config);
const fb = config.fallbackModel ? await resolveModel({ ...config.fallbackModel, openaiCompat: config.openaiCompat }, primary.modelRuntime) : undefined;
const client = tavily({ apiKey: process.env.TAVILY_API_KEY });
const F = "未找到可靠资料，请人工补充";

function parse(raw, pn) {
  const j = raw.match(/\{[\s\S]*\}/u)?.[0]; if (!j) return;
  try { const v = JSON.parse(j); if (v.confidence !== "high" && v.confidence !== "low") return;
    return { productName: pn, description: String(v.description ?? "").trim(), features: Array.isArray(v.features) ? v.features : [], application: String(v.application ?? ""), notes: String(v.notes ?? ""), keywords: Array.isArray(v.keywords) ? v.keywords : [], confidence: v.confidence };
  } catch { return; }
}

const P = (pn, s) => `你是药店商品资料编辑。写产品描述给普通顾客看，3秒能看懂：这是什么、有什么用、什么类型。

禁止：分子机制、信号通路、蛋白结构域、半衰期、分子量、临床试验编号、法规条文堆砌。

JSON 字段说明：

description（产品简介）
2-3句大白话。这是什么东西、属于哪一类。
如："一种用于运动后恢复的肽类成分""一种脑部健康相关的注射剂"。

application（主要功能）
回答"有什么用"。
- 普通产品直接描述功能，如"常用于运动后恢复""帮助补充日常所需营养"。
- 研究型产品用客观表述，如"主要关注……方向""相关研究涉及……""目前研究探索……"，不要写成确定的人体功效。
- 不夸大、不编造。

features（产品特点）
2-4条，写顾客关心的点：什么类型、什么来源、什么剂型、使用是否方便。
如："属于肽类成分""来源于天然蛋白片段""注射剂型，需医生指导使用"。

notes（注意事项）
2-4条关键提醒。研究型产品注明"尚未获得药监部门批准"。

keywords（相关搜索词）
5-10个顾客真实会搜的词。只写产品实际所属的类别词和需求词。
研究型化学品不要加"健身补剂""保健品""营养补充"，它们不属于这些类别。

资料不足或来源互相冲突时 confidence=low，description="${F}"。不得编造。

输出唯一 JSON：
{"productName":"","description":"","features":[],"application":"","notes":"","keywords":[],"sourceUrls":[],"confidence":"high|low"}

产品名称：${pn}
来源：${JSON.stringify(s)}`;

async function call(rt, m, p) { const a = await rt.completeSimple(m, { messages: [{ role: "user", content: p, timestamp: Date.now() }] }); return a.content.filter(x => x.type === "text").map(x => x.text).join(""); }

const products = ["BPC-157", "SS-31", "ACE-031", "AICAR", "cerebrolysin"];
let ok = 0;
for (const name of products) {
  console.log(`\n${"=".repeat(55)}\n  ${name}\n${"=".repeat(55)}`);
  const r = await client.search(name, { searchDepth: "advanced", maxResults: 5, includeRawContent: "text", timeout: 15_000 });
  const src = r.results.map(x => ({ title: x.title, url: x.url, content: x.rawContent || x.content }));
  if (!src.length) { console.log("(无结果)\n"); continue; }
  let raw = await call(primary.modelRuntime, primary.model, P(name, src)), label = "primary";
  if (!raw.length && fb) { raw = await call(fb.modelRuntime, fb.model, P(name, src)); label = "fallback"; }
  const res = parse(raw, name);
  if (!res) { console.log("=> 解析失败\n"); continue; }
  if (res.confidence !== "high") { console.log(`=> low\n`); continue; }
  ok++;
  console.log(`简介: ${res.description}`);
  console.log(`功能: ${res.application}`);
  console.log(`特点:${res.features.map(f => "\n  - " + f).join("")}`);
  console.log(`注意: ${res.notes}`);
  console.log(`搜索: ${res.keywords.join("、")}`);
  console.log();
}
console.log(`${ok}/${products.length} OK`);
