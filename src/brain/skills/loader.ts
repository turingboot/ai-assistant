/**
 * Customer skills: discovery/parsing comes from pi (`loadSkillsFromDir` +
 * `stripFrontmatter`), so we do not maintain our own YAML/directory logic.
 *
 * What stays local is only what pi cannot do for this channel: pi delivers a
 * skill by listing its file path and letting the model `read` it, and the
 * customer session has no `read` (`noTools: "all"`). So the catalog points at
 * the `load_skill` tool instead, and `load_skill` returns the body itself —
 * the model never sees a filesystem path and can only reach skills discovered
 * under this directory.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadSkillsFromDir, stripFrontmatter } from "@earendil-works/pi-coding-agent";

export interface CustomerSkillMeta {
  name: string;
  description: string;
  /** Playbook text without frontmatter */
  body: string;
  filePath: string;
}

const SKILLS_DIR = fileURLToPath(new URL(".", import.meta.url));

let cached: CustomerSkillMeta[] | undefined;

/** Load all registered customer skills (cached for process lifetime). */
export function listCustomerSkills(): CustomerSkillMeta[] {
  if (cached) return cached;
  const { skills } = loadSkillsFromDir({ dir: SKILLS_DIR, source: "customer-runtime" });
  cached = skills
    .flatMap((skill) => {
      let body: string;
      try {
        body = stripFrontmatter(readFileSync(skill.filePath, "utf8")).trim();
      } catch {
        return [];
      }
      // 折叠式 YAML 描述末尾会带换行,catalog 是逐行列表,这里压平
      const description = skill.description.replace(/\s+/gu, " ").trim();
      return [{ name: skill.name, description, body, filePath: skill.filePath }];
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  return cached;
}

/** Test helper: clear skill cache after filesystem changes. */
export function clearCustomerSkillsCache(): void {
  cached = undefined;
}

export function getCustomerSkill(name: string): CustomerSkillMeta | undefined {
  const key = name.trim().toLowerCase();
  return listCustomerSkills().find((skill) => skill.name === key);
}

/** Short catalog for system prompt (language-neutral descriptions). */
export function formatSkillCatalog(skills: readonly CustomerSkillMeta[] = listCustomerSkills()): string {
  if (!skills.length) return "";
  const lines = skills.map((skill) => `- **${skill.name}**: ${skill.description}`);
  return `## Available skills

Business questions: call tool \`load_skill\` with the matching name, then follow that playbook (tools, reply strategy, multi-turn).
Simple greetings may reply directly without tools.
Do not mention skills, tools, or internal routing to the customer.

${lines.join("\n")}`;
}

export function formatLoadSkillResult(name: string): string {
  const skill = getCustomerSkill(name);
  if (!skill) {
    const names = listCustomerSkills().map((s) => s.name).join(", ");
    return `[load_skill] Unknown skill "${name}". Available: ${names || "(none)"}`;
  }
  return `# Skill: ${skill.name}\n\n${skill.description}\n\n${skill.body}`;
}
