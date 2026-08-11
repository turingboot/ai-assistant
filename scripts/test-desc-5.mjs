// Test 5 product descriptions with fallback model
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
      sourceUrls: Array.isArray(value.sourceUrls) ? value.sourceUrls : [],
      confidence: value.confidence,
    };
  } catch { return undefined; }
}

async function callModel(modelRuntime, model, prompt, productName, label) {
  const answer = await modelRuntime.completeSimple(model, {
    messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
  });
  const raw = answer.content.filter((p) => p.type === "text").map((p) => p.text).join("");
  console.log(`  [${label}] response: ${raw.length} chars`);
  return parseResult(raw, productName);
}

async function generate(productName) {
  console.log(`\n=== ${productName} ===`);

  // Step 1: Tavily search
  const response = await client.search(productName, {
    searchDepth: "advanced", maxResults: 5, includeRawContent: "text", timeout: 15_000,
  });
  const sources = response.results.map((r) => ({
    title: r.title,
    url: r.url,
    content: r.rawContent || r.content,
  }));
  console.log(`  Tavily: ${sources.length} sources, ${sources.reduce((s, x) => s + x.content.length, 0)} total chars`);
  if (!sources.length) return { ok: false, reason: "no tavily results" };

  const prompt = `仅根据以下 Tavily 来源生成中文商业产品描述。不得编造。输出唯一 JSON：{"productName":"","description":"","features":[],"application":"","notes":"","sourceUrls":[],"confidence":"high|low"}。资料不足、名称不匹配或冲突时 confidence 必须为 low，description 必须为"${FALLBACK_MSG}"。\n产品名称：${productName}\n来源：${JSON.stringify(sources)}`;
  console.log(`  Prompt: ${prompt.length} chars`);

  // Step 2: Primary model
  let result = await callModel(primary.modelRuntime, primary.model, prompt, productName, "primary");
  if (!result && fallback) {
    console.log("  -> falling back to DeepSeek...");
    result = await callModel(fallback.modelRuntime, fallback.model, prompt, productName, "fallback");
  }

  if (!result) return { ok: false, reason: "model returned empty/unparseable" };
  if (result.confidence !== "high" || !result.description) return { ok: false, reason: `confidence=${result.confidence}, desc=${result.description?.substring(0, 50)}` };

  console.log(`  => OK! description: ${result.description.substring(0, 120)}...`);
  return { ok: true, result };
}

// Test 5 products
const products = ["BPC-157", "SS-31", "Adamax", "ACE-031", "cerebrolysin"];

const results = [];
for (const name of products) {
  try {
    results.push({ name, ...(await generate(name)) });
  } catch (e) {
    console.log(`  ERROR: ${e.message}`);
    results.push({ name, ok: false, reason: e.message });
  }
}

console.log("\n\n===== SUMMARY =====");
let ok = 0; let fail = 0;
for (const r of results) {
  if (r.ok) { ok++; console.log(`[OK]   ${r.name}: ${r.result.description.substring(0, 80)}`); }
  else { fail++; console.log(`[FAIL] ${r.name}: ${r.reason}`); }
}
console.log(`\n${ok}/${results.length} succeeded, ${fail}/${results.length} failed`);
