import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CUSTOMER_SKILL_NAMES,
  assertCustomerSkillsHealthy,
  formatLoadSkillResult,
  formatSkillCatalog,
  listCustomerSkills,
  readCustomerSkillsDir,
  validateCustomerSkills,
} from "../../src/brain/skills/loader.js";
import { buildSystemPrompt } from "../../src/brain/prompt.js";
import { createCustomerTools } from "../../src/brain/tools/index.js";
import type { SqlClient } from "../../src/db/database.js";

describe("customer skills loader", () => {
  it("loads playbooks with language-neutral descriptions", () => {
    const names = listCustomerSkills().map((skill) => skill.name).sort();
    expect(names).toEqual([
      "conversation",
      "handoff",
      "knowledge-rag",
      "pricing",
      "product-facts",
      "quality-coa",
    ]);
    for (const skill of listCustomerSkills()) {
      expect(skill.description.length).toBeGreaterThan(10);
      // 折叠式 YAML 描述必须整段载入:每条触发语义都以「…any language」结尾,
      // 只取第一行会把它截掉(catalog 里就看不出这个 skill 跨语种可用)
      expect(skill.description, `${skill.name} 描述被截断`).toMatch(/any language/iu);
      // 每个剧本都必须写全四段,少一段就是策略回落到代码/模型自由发挥
      for (const section of ["## Tools", "## Reply strategy", "## Multi-turn strategy", "## Forbidden"]) {
        expect(skill.body, `${skill.name} 缺少 ${section}`).toContain(section);
      }
    }
  });

  it("formatLoadSkillResult is path-safe and lists unknowns", () => {
    expect(formatLoadSkillResult("pricing")).toContain("# Skill: pricing");
    expect(formatLoadSkillResult("../etc/passwd")).toMatch(/Unknown skill/i);
  });

  it("system prompt embeds skill catalog", () => {
    const prompt = buildSystemPrompt({
      shopName: "Test Shop",
    });
    expect(prompt).toContain(formatSkillCatalog().slice(0, 40));
    expect(prompt).toContain("load_skill");
  });

  it("limits every price reply to one SKU, including full-list requests", () => {
    const prompt = buildSystemPrompt({ shopName: "Test Shop" });
    const pricing = formatLoadSkillResult("pricing");

    expect(prompt).toContain("A price reply must cover exactly one SKU");
    expect(pricing).toContain("never provide a multi-SKU price list");
  });

  it("keeps confirmed quote facts persistent without example-specific prompting", () => {
    const prompt = buildSystemPrompt({ shopName: "Test Shop" });
    const pricing = formatLoadSkillResult("pricing");

    expect(prompt).toContain("Confirmed conversation facts are persistent");
    expect(prompt).toContain("Never re-ask or reconfirm a settled fact");
    expect(prompt).toContain("Use the full conversation for business context");
    expect(prompt).toContain("Every customer-facing unit price and total must appear in a `get_quote` result from the current turn");
    expect(prompt).not.toContain("You may calculate a total only");
    expect(pricing).toContain("If SKU and quantity are known, call `get_quote` with both and answer directly");
    expect(pricing).toContain("Clarification is allowed only for a required fact that is genuinely missing or conflicting");
    expect(pricing).toContain("does not reopen product selection");
  });

  it("defines human warmth as specific acknowledgement without fake familiarity", () => {
    const prompt = buildSystemPrompt({ shopName: "Test Shop" });
    const conversation = formatLoadSkillResult("conversation");
    const pricing = formatLoadSkillResult("pricing");
    const handoff = formatLoadSkillResult("handoff");

    expect(prompt).toContain("Make warmth specific, not decorative");
    expect(prompt).toContain("Make continuity audible");
    expect(prompt).toContain("Warmth never means pet names, flattery, fake friendship");
    expect(prompt).toContain("Never blame “the system”, “the database”, or an internal policy");
    expect(conversation).toContain("Respond to the human meaning before steering the sale");
    expect(conversation).toContain("Skip the acknowledgement for neutral fact questions");
    expect(pricing).toContain("acknowledge the customer's concrete concern in one short clause");
    expect(pricing).toContain("not verified relationships");
    expect(pricing).toContain("without blaming a system or internal policy");
    expect(handoff).toContain("the customer does not feel sent back to the start");
  });

  it("distinguishes fact confirmation from an order transaction", () => {
    const prompt = buildSystemPrompt({ shopName: "Test Shop" });
    const pricing = formatLoadSkillResult("pricing");
    const handoff = formatLoadSkillResult("handoff");
    const db = {
      query: async () => {
        throw new Error("description assertions must not query");
      },
    } as unknown as SqlClient;
    const escalate = createCustomerTools({ db, waId: "8613800000000" })
      .find((tool) => tool.name === "escalate_to_human");

    expect(prompt).toContain("confirmation of a quote, amount, product, specification, quantity, availability, or other fact is not order intent");
    expect(prompt).toContain("call `get_quote` with both in that same turn and state both its unit price and total");
    expect(pricing).toContain("Confirmation of an amount remains a pricing request; it is not an order handoff");
    expect(pricing).toContain("states both the returned unit price and total");
    expect(pricing).toContain("asks to confirm or repeat an amount");
    expect(prompt).toContain("do not send the reply until this turn has called `get_quote` with both");
    expect(prompt).toContain("overrides an inconsistent ordinal or deictic phrase");
    expect(handoff).toContain("inherit the object immediately under discussion");
    expect(escalate?.description).toContain("confirming a quote, amount, product, specification, quantity, availability, or another fact is not order intent");
  });

  it("makes targeted product discovery deterministic and bounded", () => {
    const prompt = buildSystemPrompt({ shopName: "Test Shop" });
    const conversation = formatLoadSkillResult("conversation");

    expect(prompt).toContain("Treat every search_products family as a retrieval candidate");
    expect(prompt).toContain("Product discovery is tool-gated");
    expect(prompt).toContain("Send no customer-facing text until the required searches finish");
    expect(prompt).toContain("Never replace those calls with invented categories");
    expect(prompt).toContain("Examine every returned family");
    expect(prompt).toContain("category_search=true");
    expect(conversation).toContain("category_search=true");
    expect(prompt).toContain("show **every qualifying returned family**");
    expect(conversation).toContain("show every qualifying returned family");
    expect(prompt).toContain("up to 3 qualifying families");
    expect(prompt).toContain("up to 3 specifications");
    expect(prompt).toContain("one compact line per family");
    expect(prompt).toContain("Do not repeat the product name for every specification");
    expect(prompt).toContain("Deduplicate identical specification strings");
    expect(prompt).toContain("differ only by case, whitespace, or punctuation");
    expect(prompt).toContain("search_products.include_family_variants=true");
    expect(conversation).toContain("include_family_variants=true");
    expect(prompt).toContain("catalog identity lookup, not need/use/effect qualification");
    expect(conversation).toContain("list the distinct specifications even if `Description:` is absent");
    expect(prompt).toContain("Copy each specification exactly as returned");
    expect(prompt).toContain("End with exactly one short question");
    expect(prompt).toContain("Never claim that the displayed set is complete");
    expect(conversation).toContain("vector proximity do not prove relevance");
    expect(conversation).toContain("show the first up to 3 qualifying families");
    expect(conversation).toContain("only when verified families remain beyond the first 3");
  });

  it("separates broad catalog browsing from targeted discovery", () => {
    const prompt = buildSystemPrompt({ shopName: "Test Shop" });
    const conversation = formatLoadSkillResult("conversation");

    expect(prompt).toContain("A broad browse asks what products/categories");
    expect(prompt).toContain("catalog_overview=true");
    expect(prompt).toContain("4-6 main product directions");
    expect(prompt).toContain("3-5 returned product families per direction");
    expect(prompt).toContain("not sales rankings");
    expect(conversation).toContain("Broad catalog browsing");
    expect(conversation).toContain("catalog_overview=true");
    expect(conversation).toContain("summarize 4-6 main product directions");
    expect(conversation).toContain("never as best-sellers");
    expect(conversation).toContain("Do not dump specifications, descriptions, SKUs, prices, or the full catalog");
  });

  it("requires ordered customer-facing lists", () => {
    const prompt = buildSystemPrompt({ shopName: "Test Shop" });
    expect(prompt).toContain("use an ordered WhatsApp list");
    expect(prompt).toContain("Keep each numbered item compact so the customer can reply by number");
  });

  it("把「跟随客户语种」放在结构铁律第一条,而不是普通策略条目", () => {
    const prompt = buildSystemPrompt({ shopName: "Test Shop" });
    const structural = prompt.slice(prompt.indexOf("## Structural rules"));
    expect(structural).toMatch(/^1\.[^\n]*language of the customer's latest message/mu);
    // 内部资料是中文这件事,不能成为用中文回复的理由
    expect(structural).toMatch(/never a reason to answer in Chinese/iu);
  });
});

/**
 * 启动自检。存在理由:剧本可以整个消失而进程不报错,catalog 只是静默变短,
 * bot 照常回话——线上表现为「这个场景突然不按剧本走」,日志里看不出异常。
 *
 * 两条丢弃路径的信号强度不同,下面两个用例分别钉住(实测,非推测):
 *  - description 缺失:pi 发 warning 后丢弃 → 靠 diagnostics 能发现
 *  - 目录读不到:pi 的扫描包在空 catch 里,零 skill 且零 diagnostic → 只能靠预期清单
 */
describe("customer skills startup check", () => {
  function fixtureSkillsDir(files: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), "ai-assistant-skills-"));
    for (const [relative, content] of Object.entries(files)) {
      const full = join(dir, relative);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content, "utf8");
    }
    return dir;
  }

  it("this build's own skills pass the check", () => {
    expect(() => assertCustomerSkillsHealthy()).not.toThrow();
  });

  it("CUSTOMER_SKILL_NAMES stays in sync with the directory", () => {
    const onDisk = listCustomerSkills().map((skill) => skill.name).sort();
    expect([...CUSTOMER_SKILL_NAMES].sort()).toEqual(onDisk);
  });

  it("surfaces the warning pi raises before dropping a description-less skill", () => {
    const dir = fixtureSkillsDir({ "pricing/SKILL.md": "---\nname: pricing\n---\n\nbody\n" });
    const load = readCustomerSkillsDir(dir);

    // pi 有话说,只是以前被 loader 丢掉了
    expect(load.skills).toHaveLength(0);
    expect(load.diagnostics).toEqual([
      expect.objectContaining({ type: "warning", message: "description is required" }),
    ]);

    expect(validateCustomerSkills(load, ["pricing"])).toEqual([
      expect.stringContaining('missing skill "pricing"'),
      expect.stringContaining("description is required"),
    ]);
  });

  it("catches an unreadable skills directory, which pi reports as nothing at all", () => {
    const load = readCustomerSkillsDir(join(tmpdir(), "ai-assistant-skills-absent-on-purpose"));

    // 零 skill、零 diagnostic:这条路径上 diagnostics 救不了,只有预期清单能
    expect(load.skills).toHaveLength(0);
    expect(load.diagnostics).toHaveLength(0);

    expect(validateCustomerSkills(load, ["pricing"]).join("\n")).toContain('missing skill "pricing"');
  });

  it("honours disable-model-invocation the way pi's formatSkillsForPrompt does", () => {
    const dir = fixtureSkillsDir({
      "pricing/SKILL.md":
        "---\nname: pricing\ndescription: quotes\ndisable-model-invocation: true\n---\n\nbody\n",
      "handoff/SKILL.md": "---\nname: handoff\ndescription: escalation\n---\n\nbody\n",
    });
    expect(readCustomerSkillsDir(dir).skills.map((skill) => skill.name)).toEqual(["handoff"]);
  });

  it("flags a skill directory nobody registered", () => {
    const dir = fixtureSkillsDir({
      "rogue/SKILL.md": "---\nname: rogue\ndescription: unregistered playbook\n---\n\nbody\n",
    });
    expect(validateCustomerSkills(readCustomerSkillsDir(dir), []).join("\n")).toContain(
      'unregistered skill "rogue"',
    );
  });
});

describe("load_skill schema", () => {
  it("constrains name to the registered skills so a wrong guess cannot cost a turn", () => {
    // 只断言静态 schema,不触库:构造期不查询,execute 才会用到 db
    const db = {
      query: async () => {
        throw new Error("schema assertions must not query");
      },
    } as unknown as SqlClient;
    const loadSkill = createCustomerTools({ db, waId: "8613800000000" }).find(
      (tool) => tool.name === "load_skill",
    );

    const schema = loadSkill?.parameters as { properties: { name: { enum?: string[] } } };
    expect(schema.properties.name.enum).toEqual([...CUSTOMER_SKILL_NAMES]);
    // 工具描述与枚举同源,不再各写一份名单
    for (const name of CUSTOMER_SKILL_NAMES) {
      expect(loadSkill?.description).toContain(name);
    }
  });
});
