/**
 * Customer skills loader: scans each subdirectory under skills for SKILL.md.
 * Used by system catalog and load_skill; no arbitrary filesystem read.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export interface CustomerSkillMeta {
  name: string;
  description: string;
  /** Body without YAML frontmatter */
  body: string;
  filePath: string;
}

const SKILLS_DIR = fileURLToPath(new URL(".", import.meta.url));

function parseFrontmatter(raw: string): { name?: string; description?: string; body: string } {
  if (!raw.startsWith("---")) return { body: raw.trim() };
  const end = raw.indexOf("\n---", 3);
  if (end === -1) return { body: raw.trim() };
  const fm = raw.slice(3, end).trim();
  const body = raw.slice(end + 4).replace(/^\s+/, "").trim();
  const result: { name?: string; description?: string; body: string } = { body };
  // Simple YAML: name: x / description: > multiline or single line
  const nameMatch = fm.match(/^name:\s*(.+)$/m);
  if (nameMatch) result.name = nameMatch[1]!.trim().replace(/^["']|["']$/g, "");
  const descBlock = fm.match(/^description:\s*>\s*\n([\s\S]*?)(?=^\w|\s*$)/m);
  if (descBlock) {
    result.description = descBlock[1]!.split("\n").map((line) => line.replace(/^\s+/, "").trim()).filter(Boolean).join(" ");
  } else {
    const descLine = fm.match(/^description:\s*(.+)$/m);
    if (descLine) result.description = descLine[1]!.trim().replace(/^["']|["']$/g, "");
  }
  return result;
}

let cached: CustomerSkillMeta[] | undefined;

/** Load all registered customer skills (cached for process lifetime). */
export function listCustomerSkills(): CustomerSkillMeta[] {
  if (cached) return cached;
  const skills: CustomerSkillMeta[] = [];
  let entries: string[];
  try {
    entries = readdirSync(SKILLS_DIR);
  } catch {
    cached = [];
    return cached;
  }
  for (const entry of entries) {
    if (entry.startsWith("_") || entry === "loader.ts" || entry.endsWith(".ts") || entry.endsWith(".js")) continue;
    const dir = join(SKILLS_DIR, entry);
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    const filePath = join(dir, "SKILL.md");
    try {
      const raw = readFileSync(filePath, "utf8");
      const parsed = parseFrontmatter(raw);
      const name = parsed.name ?? entry;
      const description = parsed.description ?? "";
      if (!/^[a-z0-9-]+$/.test(name)) continue;
      skills.push({ name, description, body: parsed.body, filePath });
    } catch {
      // skip unreadable skill dirs
    }
  }
  skills.sort((a, b) => a.name.localeCompare(b.name));
  cached = skills;
  return skills;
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
