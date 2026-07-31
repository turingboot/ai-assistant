import { describe, expect, it } from "vitest";
import {
  formatLoadSkillResult,
  formatSkillCatalog,
  listCustomerSkills,
} from "../../src/brain/skills/loader.js";
import { buildSystemPrompt } from "../../src/brain/prompt.js";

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

  it("makes targeted product discovery deterministic and bounded", () => {
    const prompt = buildSystemPrompt({ shopName: "Test Shop" });
    const conversation = formatLoadSkillResult("conversation");

    expect(prompt).toContain("Treat every search_products row as a retrieval candidate");
    expect(prompt).toContain("Targeted product discovery is tool-gated");
    expect(prompt).toContain("Send no customer-facing text until both searches finish");
    expect(prompt).toContain("Never replace those calls with invented subcategories");
    expect(prompt).toContain("Examine every returned candidate");
    expect(prompt).toContain("up to 3 product families");
    expect(prompt).toContain("up to 3 specifications");
    expect(prompt).toContain("one compact line per family");
    expect(prompt).toContain("Do not repeat the product name for every specification");
    expect(prompt).toContain("Deduplicate identical specification strings");
    expect(prompt).toContain("Copy each specification exactly as returned");
    expect(prompt).toContain("End with exactly one short question");
    expect(prompt).toContain("Never claim that the displayed set is complete");
    expect(conversation).toContain("vector proximity do not prove relevance");
    expect(conversation).toContain("Show the first up to 3 product families");
    expect(conversation).toContain("If and only if verified results remain");
  });

  it("separates broad catalog browsing from targeted discovery", () => {
    const prompt = buildSystemPrompt({ shopName: "Test Shop" });
    const conversation = formatLoadSkillResult("conversation");

    expect(prompt).toContain("A broad browse asks what products/categories");
    expect(prompt).toContain("never enumerate product families");
    expect(prompt).toContain("never invent or summarize the shop's main categories");
    expect(conversation).toContain("Broad catalog browsing");
    expect(conversation).toContain("do not enumerate products or specifications");
    expect(conversation).toContain("do not invent a summary of the shop's main category");
  });

  it("把「跟随客户语种」放在结构铁律第一条,而不是普通策略条目", () => {
    const prompt = buildSystemPrompt({ shopName: "Test Shop" });
    const structural = prompt.slice(prompt.indexOf("## Structural rules"));
    expect(structural).toMatch(/^1\.[^\n]*language of the customer's latest message/mu);
    // 内部资料是中文这件事,不能成为用中文回复的理由
    expect(structural).toMatch(/never a reason to answer in Chinese/iu);
  });
});
