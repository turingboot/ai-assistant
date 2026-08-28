import type { Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Database } from "../db/database.js";
import { listProducts, normalizeProductName, syncProductDescriptionByName } from "../domain/postgres/products.js";
import type { ProductSearchClient, TavilySource } from "./tavily.js";

const FALLBACK = "未找到可靠资料，请人工补充";
export type DescriptionResult = { productName: string; category: string; description: string; features: string[]; application: string[]; notes: string; sourceUrls: string[]; confidence: "high" | "low" };

function parseResult(raw: string, productName: string): DescriptionResult | undefined {
  const json = raw.match(/\{[\s\S]*\}/u)?.[0];
  if (!json) return undefined;
  try {
    const value = JSON.parse(json) as Partial<DescriptionResult>;
    if (value.confidence !== "high" && value.confidence !== "low") return undefined;
    return { productName, category: String(value.category ?? ""), description: String(value.description ?? "").replace(/\\n/gu, "\n").trim(), features: Array.isArray(value.features) ? value.features.map(String) : [], application: Array.isArray(value.application) ? value.application.map(String) : [], notes: String(value.notes ?? ""), sourceUrls: Array.isArray(value.sourceUrls) ? value.sourceUrls.map(String) : [], confidence: value.confidence };
  } catch { return undefined; }
}

export class ProductDescriptionService {
  constructor(private readonly deps: { db: Database; search: ProductSearchClient; modelFor(): { model: Model<string>; modelRuntime: ModelRuntime }; fallbackModelFor?(): { model: Model<string>; modelRuntime: ModelRuntime }; onCatalogChanged?(): Promise<void> | void }) {}

  async preview(): Promise<{ total: number; existing: number; inherit: number; search: number; conflicts: number }> {
    const groups = this.groups(await listProducts(this.deps.db));
    let existing = 0; let inherit = 0; let search = 0; let conflicts = 0;
    for (const group of groups.values()) {
      const descriptions = [...new Set(group.flatMap((p) => p.description?.trim() ? [p.description.trim()] : []))];
      if (descriptions.length > 1) conflicts++;
      else if (descriptions.length === 1) { existing++; inherit += group.filter((p) => !p.description?.trim()).length; }
      else search++;
    }
    return { total: groups.size, existing, inherit, search, conflicts };
  }

  async createAndRun(): Promise<number> {
    const task = (await this.deps.db.query<{ id: string }>("INSERT INTO product_description_tasks (status, created_at) VALUES ('queued', $1) RETURNING id", [Date.now()])).rows[0]!;
    const id = Number(task.id); void this.run(id); return id;
  }

  async resumePending(): Promise<void> {
    const tasks = (await this.deps.db.query<{ id: string }>("SELECT id FROM product_description_tasks WHERE status IN ('queued', 'running')")).rows;
    for (const task of tasks) {
      await this.deps.db.query("UPDATE product_description_tasks SET status = 'queued' WHERE id = $1", [task.id]);
      void this.run(Number(task.id));
    }
  }

  async getTask(id: number): Promise<unknown> {
    const task = (await this.deps.db.query("SELECT * FROM product_description_tasks WHERE id = $1", [id])).rows[0];
    const items = (await this.deps.db.query("SELECT * FROM product_description_task_items WHERE task_id = $1 ORDER BY id", [id])).rows;
    return { task, items };
  }

  async getLatestTask(): Promise<unknown> {
    const task = (await this.deps.db.query("SELECT * FROM product_description_tasks ORDER BY created_at DESC, id DESC LIMIT 1")).rows[0];
    if (!task) return { task: null, items: [] };
    const items = (await this.deps.db.query("SELECT * FROM product_description_task_items WHERE task_id = $1 ORDER BY id", [task.id])).rows;
    return { task, items };
  }

  async undo(taskId: number): Promise<{ restored: number; protected: number }> {
    const items = (await this.deps.db.query<{ product_codes: string; description_before: string; generated_description: string | null }>(
      "SELECT product_codes, description_before, generated_description FROM product_description_task_items WHERE task_id = $1 AND status = 'generated'", [taskId],
    )).rows;
    let restored = 0; let protectedRows = 0;
    for (const item of items) {
      const before = JSON.parse(item.description_before) as Record<string, string | null>;
      for (const code of JSON.parse(item.product_codes) as string[]) {
        const result = await this.deps.db.query(
          "UPDATE products SET description = $1, updated_at = $2 WHERE code = $3 AND description = $4",
          [before[code] ?? null, Date.now(), code, item.generated_description],
        );
        if (result.rowCount) restored++; else protectedRows++;
      }
    }
    await this.deps.db.query("UPDATE product_description_tasks SET status = 'undone', undone_at = $1 WHERE id = $2", [Date.now(), taskId]);
    await this.deps.onCatalogChanged?.();
    return { restored, protected: protectedRows };
  }

  async previewMerge(productName: string, currentDescription: string, extra = ""): Promise<string> {
    const result = await this.generate(productName, extra);
    if (!result?.description || result.confidence !== "high") return currentDescription;
    if (!currentDescription.trim()) return result.description;
    const parts = `${currentDescription.trim()}\n${result.description}`.split(/\n+/u).map((part) => part.trim()).filter(Boolean);
    return [...new Map(parts.map((part) => [part.normalize("NFC"), part])).values()].join("\n");
  }

  async run(taskId: number): Promise<void> {
    const claimed = await this.deps.db.query(
      "UPDATE product_description_tasks SET status = 'running' WHERE id = $1 AND status = 'queued' RETURNING id",
      [taskId],
    );
    if (!claimed.rowCount) return;
    const completedNames = new Set((await this.deps.db.query<{ normalized_name: string }>(
      "SELECT normalized_name FROM product_description_task_items WHERE task_id = $1",
      [taskId],
    )).rows.map((row) => row.normalized_name));
    for (const [key, group] of this.groups(await listProducts(this.deps.db))) {
      if (completedNames.has(key)) continue;
      await this.deps.db.query("UPDATE product_description_tasks SET current_product_name = $1 WHERE id = $2", [group[0]!.name, taskId]);
      const descriptions = [...new Set(group.flatMap((p) => p.description?.trim() ? [p.description.trim()] : []))];
      let status = "skipped"; let generated: string | null = null; let result: DescriptionResult | undefined; let reason: string | null = null;
      if (descriptions.length > 1) { status = "conflict"; reason = "同名产品描述冲突"; }
      else if (descriptions.length === 1) { status = group.some((p) => !p.description?.trim()) ? "inherited" : "skipped"; if (status === "inherited") await syncProductDescriptionByName(this.deps.db, group[0]!.name, descriptions[0]!); }
      else {
        try {
          result = await this.generate(group[0]!.name);
        } catch (error) {
          result = undefined;
          reason = error instanceof Error ? `generation failed: ${error.message}` : `generation failed: ${String(error)}`;
        }
        if (result?.confidence === "high" && result.description) { generated = result.description; status = "generated"; await syncProductDescriptionByName(this.deps.db, group[0]!.name, generated); }
        else { status = "exception"; reason ??= FALLBACK; }
      }
      await this.deps.db.query(`INSERT INTO product_description_task_items (task_id, normalized_name, product_name, product_codes, status, description_before, generated_description, result_json, exception_reason, created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
        ON CONFLICT (task_id, normalized_name) DO NOTHING`, [taskId, key, group[0]!.name, JSON.stringify(group.map((p) => p.code)), status, JSON.stringify(Object.fromEntries(group.map((p) => [p.code, p.description]))), generated, result ? JSON.stringify(result) : null, reason, Date.now()]);
    }
    await this.deps.db.query("UPDATE product_description_tasks SET status = 'completed', current_product_name = NULL, completed_at = $1 WHERE id = $2", [Date.now(), taskId]);
    await this.deps.onCatalogChanged?.();
  }

  private groups(products: Awaited<ReturnType<typeof listProducts>>): Map<string, Awaited<ReturnType<typeof listProducts>>> {
    const groups = new Map<string, Awaited<ReturnType<typeof listProducts>>>();
    for (const product of products) { const key = normalizeProductName(product.name); groups.set(key, [...(groups.get(key) ?? []), product]); }
    return groups;
  }

  private async generate(productName: string, extra = ""): Promise<DescriptionResult | undefined> {
    const sources: TavilySource[] = await this.deps.search.search(productName, extra);
    if (!sources.length) return undefined;
    const prompt = `请根据产品名称、成分信息和已有资料，生成适用于客户查看、AI客服回答和向量语义搜索的商品描述。

目标：生成内容会写入 products.description 字段，并用于生成产品向量。客户能够快速理解产品是什么、主要作用是什么；系统也能通过客户的自然语言搜索、别名、用途词、需求词和使用场景找到正确产品。语言专业但容易理解，像成熟药店或电商商品详情页，不写成科研论文，不夸大产品功效，保留必要的安全提示。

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

description（产品描述底稿）：最终会写入产品列表和向量索引的唯一正文。请使用清晰分段格式，不要写成一大段，也不要二次总结或缩减内容。推荐分段标题固定为：产品简介：、主要用途：、适用场景：、产品特点：、注意事项：。各分段之间使用真实换行；不要在 description 里输出字面量 \\n 或 Markdown。每段 1-3 句，整体 350-700 个中文字符；信息不足时可更短，但不得为了凑字数重复功效、罗列无关知识或加入未经证实的信息。面向普通用户和管理员都要容易理解：优先使用“运动营养、体重管理、日常保湿、研究型产品”等常用词；专业术语只保留判断类别、安全边界或产品身份所必需的部分，并在首次出现时用白话解释。内容应像管理员可审核的产品资料卡，也方便 AI 客服后续根据客户问题二次整理成通俗回答。

向量搜索要求：description 会直接进入产品向量，features、application、notes、keywords 不会直接进入产品向量。因此，features、application、notes、keywords 中有搜索价值的信息，必须自然融入 description 的各个分段。包括产品中文名、英文名、常见别名、核心成分、主要用途、客户需求词、适用场景、常见相关表达。不要输出“核心内容”“相关搜索词”等额外标题；不要把关键词单独堆在 description 末尾。同一个词不要机械重复，关键词必须放在有实际语义的句子里。禁止在正文写“客户搜索……”“客户如果提到……”“AI 可以据此识别……”“检索……时可关联”“关键词包括……”等面向系统的元描述；特别是“适用场景”必须写成正常商品资料，例如“适合合规实验室开展……研究”，不得写搜索说明、问答提示或系统使用说明；应直接自然说明产品的研究背景、适用场景和边界，让 AI 从自然正文中读取语义。

application（主要作用/研究方向）：根据产品类型生成3-5个客户容易理解的作用方向。普通产品描述常见使用价值，研究型产品描述3-5个主要研究方向（不得写成确定治疗效果）。每个方向使用简洁短句，避免大段专业解释。以数组形式输出，如：["帮助皮肤补水保湿","改善干燥粗糙外观","日常肌肤水润维护"]。

features（产品特点）：3-5条，包括成分类别、产品特点、使用形式、与客户相关的信息。避免过多专业参数和论文式机制解释。

notes（注意事项）：使用限制、安全提醒、必要风险。控制长度，让客户容易阅读。

keywords（相关搜索词）：5-10个内部检索参考词，包括产品名称、常见别名、用户需求词。如"运动恢复""关节护理""保湿""营养补充"。不添加与产品无关的营销词。注意：这些词同时必须自然出现在 description 的完整句子中，不能只放在 keywords 字段里。

整体风格：像成熟药店、电商商品详情页，不是科研论文、广告夸大宣传或医学文献。客户读后能快速知道：1.这是什么产品 2.主要用于什么方向 3.有什么需要注意。

注意：来源资料能判断产品基本类型和用途即可给 confidence=high，不要因为缺少具体剂型、规格、纯度等细节就放弃。只有完全找不到有效信息或来源明显互相冲突时才 confidence=low，description="${FALLBACK}"。不得编造。

输出唯一 JSON：
{"productName":"","category":"","description":"","features":[],"application":[],"notes":"","keywords":[],"sourceUrls":[],"confidence":"high|low"}

产品名称：${productName}
来源：${JSON.stringify(sources)}`;
    let primaryResult: DescriptionResult | undefined;
    let primaryError: unknown;
    try {
      primaryResult = await this.callModel(prompt, productName);
    } catch (error) {
      primaryError = error;
    }
    if (primaryResult) return primaryResult;
    // 主模型返回空、不可解析或报错时，仅为当前产品降级到备用模型一次。
    if (!this.deps.fallbackModelFor) {
      if (primaryError) throw primaryError;
      return undefined;
    }
    return this.callModel(prompt, productName, true);
  }

  private async callModel(prompt: string, productName: string, useFallback = false): Promise<DescriptionResult | undefined> {
    const { model, modelRuntime } = useFallback ? this.deps.fallbackModelFor!() : this.deps.modelFor();
    const answer = await modelRuntime.completeSimple(model, { messages: [{ role: "user", content: prompt, timestamp: Date.now() }] });
    return parseResult(answer.content.filter((part) => part.type === "text").map((part) => part.text).join(""), productName);
  }
}
