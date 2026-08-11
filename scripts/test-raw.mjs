import "dotenv/config";
import { tavily } from "@tavily/core";
import { loadConfig } from "../src/config.js";
import { resolveModel } from "../src/brain/model.js";
const config = loadConfig(process.env);
const primary = await resolveModel(config);
const fb = config.fallbackModel ? await resolveModel({ ...config.fallbackModel, openaiCompat: config.openaiCompat }, primary.modelRuntime) : undefined;
const client = tavily({ apiKey: process.env.TAVILY_API_KEY });
const F = "未找到可靠资料，请人工补充";

const P = (pn, s) => `请根据产品名称、成分信息和已有资料，生成适用于客户查看的商品描述。

目标：生成内容用于商品列表展示和AI客服回答客户问题。客户能够快速理解产品是什么、主要作用是什么。语言专业但容易理解，不写成科研论文，不夸大产品功效，保留必要的安全提示。

请先判断产品类型，再选择对应描述方式。

【产品类型分类】

一、普通药品类（已批准上市、有明确医疗用途）
按药品说明书风格。重点：产品是什么、主要用途、常见使用方向、注意事项。避免过度研发背景和大量药理机制。

二、保健品/营养补充类（日常健康补充、营养成分）
按健康产品详情页风格。重点：成分特点、常见补充方向、使用场景。避免使用治疗疾病的表达、暗示替代药物。

三、护肤/美容类（外用护肤成分、美容产品）
按美容产品介绍风格。重点：成分特点、护肤作用、使用场景（如保湿、滋润、改善干燥状态）。避免宣称治疗皮肤疾病。

四、研究型产品/科研类（未上市药物、临床研究阶段、实验化合物）
按研究型产品简介风格。重点：产品是什么、当前研究关注方向、研究背景。使用"研究主要关注……""相关研究探索……""目前处于研究阶段……"。避免写成已确认的人体功效，避免"治疗""治愈""改善疾病"等确定性表达。

五、处方药/激素/医疗器械类（需专业人员使用、存在医疗风险）
采用医疗产品介绍风格。重点：医疗用途、使用限制、注意事项。避免引导自行购买使用、当作普通保健品介绍。

【统一输出格式】

以下内容分别填入 JSON 字段：

category（产品分类）：填写所属类型，如"保健品/营养补充类""研究型多肽""处方药""护肤成分"。

description（产品简介）：1-3句话，介绍产品是什么、属于什么类别，让客户快速理解。不写复杂分子结构和大量科研背景。

application（主要作用/研究方向）：根据产品类型生成3-5个客户容易理解的作用方向。普通产品描述常见使用价值，研究型产品描述3-5个主要研究方向（不得写成确定治疗效果）。每个方向使用简洁短句，避免大段专业解释。以数组形式输出，如：["帮助皮肤补水保湿","改善干燥粗糙外观","日常肌肤水润维护"]。

features（产品特点）：3-5条，包括成分类别、产品特点、使用形式、与客户相关的信息。避免过多专业参数和论文式机制解释。

notes（注意事项）：使用限制、安全提醒、必要风险。控制长度，让客户容易阅读。

keywords（相关搜索词）：5-10个客户可能搜索的关键词，包括产品名称、常见别名、用户需求词。如"运动恢复""关节护理""保湿""营养补充"。不添加与产品无关的营销词。

整体风格：像成熟药店、电商商品详情页，不是科研论文、广告夸大宣传或医学文献。客户读后能快速知道：1.这是什么产品 2.主要用于什么方向 3.有什么需要注意。

注意：来源资料能判断产品基本类型和用途即可给 confidence=high，不要因为缺少具体剂型、规格、纯度等细节就放弃。只有完全找不到有效信息或来源明显互相冲突时才 confidence=low，description="${F}"。不得编造。

输出唯一 JSON：
{"productName":"","category":"","description":"","features":[],"application":[],"notes":"","keywords":[],"sourceUrls":[],"confidence":"high|low"}

产品名称：${pn}
来源：${JSON.stringify(s)}`;

async function call(rt, m, p) { const a = await rt.completeSimple(m, { messages: [{ role: "user", content: p, timestamp: Date.now() }] }); return a.content.filter(x => x.type === "text").map(x => x.text).join(""); }

function parse(raw, pn) {
  const j = raw.match(/\{[\s\S]*\}/u)?.[0]; if (!j) return;
  try { const v = JSON.parse(j); if (v.confidence !== "high") return;
    return { productName: pn, category: String(v.category ?? ""), description: String(v.description ?? "").trim(), features: Array.isArray(v.features) ? v.features : [], application: Array.isArray(v.application) ? v.application.map(String) : [], notes: String(v.notes ?? ""), keywords: Array.isArray(v.keywords) ? v.keywords : [], confidence: v.confidence };
  } catch { return; }
}

const name = "hyaluronic acid";
const r = await client.search(name, { searchDepth: "advanced", maxResults: 5, includeRawContent: "text", timeout: 15_000 });
const src = r.results.map(x => ({ title: x.title, url: x.url, content: x.rawContent || x.content }));
let raw = await call(primary.modelRuntime, primary.model, P(name, src));
if (!raw.length && fb) raw = await call(fb.modelRuntime, fb.model, P(name, src));
const res = parse(raw, name);
console.log(raw);
console.log("\n--- 中文展示 ---\n");
if (!res) { console.log("(未生成)"); } else {
  console.log(`【${res.category}】`);
  console.log(res.description);
  console.log("\n主要作用/研究方向:");
  for (const a of res.application) console.log(`  - ${a}`);
  console.log("\n产品特点:");
  for (const f of res.features) console.log(`  - ${f}`);
  console.log(`\n注意事项: ${res.notes}`);
  console.log(`\n相关搜索词: ${res.keywords.join("、")}`);
}
