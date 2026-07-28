import { describe, expect, it } from "vitest";
import {
  formatLoadSkillResult,
  formatSkillCatalog,
  listCustomerSkills,
} from "../../src/brain/skills/loader.js";
import { buildSystemPrompt, DEFAULT_FALLBACK_SCRIPT } from "../../src/brain/prompt.js";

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
      expect(skill.body).toMatch(/Tools|Reply strategy|Multi-turn/i);
    }
  });

  it("formatLoadSkillResult is path-safe and lists unknowns", () => {
    expect(formatLoadSkillResult("pricing")).toContain("# Skill: pricing");
    expect(formatLoadSkillResult("../etc/passwd")).toMatch(/Unknown skill/i);
  });

  it("system prompt embeds skill catalog", () => {
    const prompt = buildSystemPrompt({
      shopName: "Test Shop",
      fallbackScript: DEFAULT_FALLBACK_SCRIPT,
    });
    expect(prompt).toContain(formatSkillCatalog().slice(0, 40));
    expect(prompt).toContain("load_skill");
    expect(prompt).toMatch(/customer.s current language/i);
  });
});
