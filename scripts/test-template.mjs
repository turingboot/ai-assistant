// Test professional template prompt
import "dotenv/config";
import { tavily } from "@tavily/core";
import { loadConfig } from "../src/config.js";
import { resolveModel } from "../src/brain/model.js";

const config = loadConfig(process.env);
const primary = await resolveModel(config);
const fallback = config.fallbackModel
  ? await resolveModel({ ...config.fallbackModel, openaiCompat: config.openaiCompat }, primary.modelRuntime)
  : undefined;

const client = tavily({ apiKey: process.env.TAVILY_API_KEY });
const FALLBACK_MSG = "未找到可靠资料，请人工补充";

function parseResult(raw, productName) {
  const json = raw.match(/\{[\s\S]*\}/u)?.[0];
  if (!json) return undefined;
  try {
    const value = JSON.parse(json);
    if (value.confidence !== "high" && value.confidence !== "low") return undefined;
    return {
      productName,
      description: String(value.description ?? "").trim(),
      features: Array.isArray(value.features) ? value.features : [],
      application: String(value.application ?? ""),
      notes: String(value.notes ?? ""),
      keywords: Array.isArray(value.keywords) ? value.keywords : [],
      confidence: value.confidence,
    };
  } catch { return undefined; }
}

const PROMPT = (pn, sources) => `你是一名专业的药品、保健品及健康产品商品资料编辑。

请根据提供的产品名称、成分信息、已有资料，生成用于商品详情展示和AI智能客服检索的产品描述。

【任务目标】
生成内容需要同时满足：
1. 面向客户展示：让客户快速了解这个产品是什么、主要有什么作用、有哪些特点。
2. 面向AI客服检索：帮助AI理解客户不同的自然表达方式，例如"有没有健身吃的""有没有保健类产品""有没有补充营养的""有没有美容相关的""有没有运动恢复类的"。因此描述需要包含客户容易理解的功能表达。

【内容要求】

### 产品简介
介绍产品是什么、属于什么类型、主要成分或基本特点。
- 使用普通客户容易理解的语言
- 简洁说明产品定位
- 不写科研论文式介绍

### 主要功能
重点回答"这个产品有什么作用？"
- 使用类似药品说明书、健康产品详情页的表达方式
- 描述客户关注的功能方向
- 使用通俗易懂的表达
- 可以涉及：营养补充、运动支持、健康维护、美容护理、日常保养、身体调理等方向
- 不夸大效果，不使用"保证有效""快速治疗""治愈"等绝对化词语
- 不把实验结果直接描述成人体确定效果
- 不虚构资料中不存在的作用

### 产品特点
描述产品本身特点，不重复主要功能。可以包括：成分类别、产品形式、配方特点、来源特点、产品优势。重点回答"这个产品本身有什么特点？"

### 注意事项
说明必要信息：产品属性、使用限制、研究阶段情况（如适用）、相关注意事项。如果属于研究阶段产品、非普通上市产品，需要客观说明。

### 相关搜索词
生成5-10个客户可能搜索该产品时使用的关键词。使用客户常用表达，不只写专业名称，包含产品类别、需求方向、使用场景。例如蛋白粉：运动补剂、健身、蛋白补充、增肌、训练营养。

资料不足或来源互相冲突时 confidence 必须为 low，description 必须为"${FALLBACK_MSG}"。不得编造资料中不存在的信息。

输出唯一 JSON：
{"productName":"","description":"","features":[],"application":"","notes":"","keywords":[],"sourceUrls":[],"confidence":"high|low"}

产品名称：${pn}
来源：${JSON.stringify(sources)}`;

async function callModel(modelRt, model, prompt) {
  const ans = await modelRt.completeSimple(model, { messages: [{ role: "user", content: prompt, timestamp: Date.now() }] });
  return ans.content.filter((p) => p.type === "text").map((p) => p.text).join("");
}

const products = ["BPC-157", "SS-31", "ACE-031", "AICAR", "cerebrolysin"];

for (const name of products) {
  console.log(`\n${"=".repeat(60)}`);
  console.log(`产品: ${name}`);
  console.log("=".repeat(60));

  const response = await client.search(name, { searchDepth: "advanced", maxResults: 5, includeRawContent: "text", timeout: 15_000 });
  const sources = response.results.map((r) => ({ title: r.title, url: r.url, content: r.rawContent || r.content }));
  console.log(`Tavily: ${sources.length} sources`);
  if (!sources.length) { console.log("=> 无搜索结果\n"); continue; }

  const prompt = PROMPT(name, sources);
  let raw = await callModel(primary.modelRuntime, primary.model, prompt);
  let modelLabel = "primary";
  if (raw.length === 0 && fallback) {
    raw = await callModel(fallback.modelRuntime, fallback.model, prompt);
    modelLabel = "fallback";
  }

  console.log(`模型 (${modelLabel}): ${raw.length} chars`);

  const result = parseResult(raw, name);
  if (!result) { console.log("=> 解析失败\n"); continue; }
  if (result.confidence !== "high") { console.log(`=> 置信度: ${result.confidence}\n`); continue; }

  console.log(`\n【产品简介】`);
  console.log(result.description);
  console.log(`\n【主要功能】`);
  console.log(result.application || "(无)");
  console.log(`\n【产品特点】`);
  for (const f of result.features) console.log(`- ${f}`);
  console.log(`\n【注意事项】`);
  console.log(result.notes || "(无)");
  console.log(`\n【相关搜索词】`);
  console.log(result.keywords.join("、"));
  console.log();
}
