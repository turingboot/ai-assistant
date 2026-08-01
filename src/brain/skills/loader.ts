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
import {
  loadSkillsFromDir,
  stripFrontmatter,
  type ResourceDiagnostic,
} from "@earendil-works/pi-coding-agent";

/**
 * The skills this build expects to exist. Also the single source for the
 * `load_skill` parameter enum and its tool description, so the name list
 * cannot drift between the directory, the prompt and the tool schema.
 *
 * Deliberately a literal list rather than something derived from disk. pi's
 * whole directory scan sits inside an empty `catch`, so an unreadable or
 * missing skills directory returns zero skills *and* zero diagnostics —
 * measured. Only a disk-independent expectation can tell that apart from a
 * healthy load.
 */
export const CUSTOMER_SKILL_NAMES = [
  "conversation",
  "handoff",
  "knowledge-rag",
  "pricing",
  "product-facts",
  "quality-coa",
] as const;

export type CustomerSkillName = (typeof CUSTOMER_SKILL_NAMES)[number];

export interface CustomerSkillMeta {
  name: string;
  description: string;
  /** Playbook text without frontmatter */
  body: string;
  filePath: string;
}

export interface CustomerSkillsLoad {
  skills: CustomerSkillMeta[];
  /** pi's own load warnings, plus any body we could not read. Never dropped. */
  diagnostics: ResourceDiagnostic[];
}

const SKILLS_DIR = fileURLToPath(new URL(".", import.meta.url));

/**
 * Read and parse one skills directory. Exported so the startup check can be
 * tested against a fixture directory instead of this build's own skills.
 */
export function readCustomerSkillsDir(dir: string): CustomerSkillsLoad {
  const loaded = loadSkillsFromDir({ dir, source: "customer-runtime" });
  const diagnostics = [...loaded.diagnostics];
  const skills: CustomerSkillMeta[] = [];

  for (const skill of loaded.skills) {
    // pi's own formatSkillsForPrompt excludes these; the local catalog has to
    // honour the same frontmatter flag or `disable-model-invocation` would be
    // silently inert on this channel.
    if (skill.disableModelInvocation) continue;

    let body: string;
    try {
      body = stripFrontmatter(readFileSync(skill.filePath, "utf8")).trim();
    } catch (error) {
      diagnostics.push({
        type: "error",
        message: `skill body is unreadable: ${(error as Error).message}`,
        path: skill.filePath,
      });
      continue;
    }
    // 折叠式 YAML 描述末尾会带换行,catalog 是逐行列表,这里压平
    const description = skill.description.replace(/\s+/gu, " ").trim();
    skills.push({ name: skill.name, description, body, filePath: skill.filePath });
  }

  skills.sort((a, b) => a.name.localeCompare(b.name));
  return { skills, diagnostics };
}

let cached: CustomerSkillsLoad | undefined;

function loadCustomerSkills(): CustomerSkillsLoad {
  cached ??= readCustomerSkillsDir(SKILLS_DIR);
  return cached;
}

/** Load all registered customer skills (cached for process lifetime). */
export function listCustomerSkills(): CustomerSkillMeta[] {
  return loadCustomerSkills().skills;
}

/** Test helper: clear skill cache after filesystem changes. */
export function clearCustomerSkillsCache(): void {
  cached = undefined;
}

/**
 * Compare a load against the expected roster and return human-readable
 * problems; an empty array means healthy.
 */
export function validateCustomerSkills(
  load: CustomerSkillsLoad,
  expected: readonly string[] = CUSTOMER_SKILL_NAMES,
): string[] {
  const found = new Set(load.skills.map((skill) => skill.name));
  const problems: string[] = [];

  for (const name of expected) {
    if (!found.has(name)) {
      problems.push(`missing skill "${name}" — check its SKILL.md frontmatter \`description\``);
    }
  }
  for (const name of found) {
    if (!expected.includes(name)) {
      problems.push(`unregistered skill "${name}" — add it to CUSTOMER_SKILL_NAMES or remove the directory`);
    }
  }
  for (const diagnostic of load.diagnostics) {
    const where = diagnostic.path ? ` (${diagnostic.path})` : "";
    problems.push(`${diagnostic.type}: ${diagnostic.message}${where}`);
  }
  return problems;
}

/**
 * Startup self-check. Skills ship with the code, so a broken one is a
 * deployment fault rather than a runtime data problem — fail fast instead of
 * warning.
 *
 * Both halves matter. pi reports a skill with no frontmatter `description` as
 * a warning and then drops it, so surfacing diagnostics at all is what catches
 * the common editing mistake. But its directory scan is wrapped in an empty
 * `catch`, so an unreadable or missing directory yields zero skills and zero
 * diagnostics — that one is only visible by checking the result against the
 * expected roster. Either failure shortens or empties the catalog while the
 * bot keeps answering, unscripted.
 */
export function assertCustomerSkillsHealthy(): void {
  const problems = validateCustomerSkills(loadCustomerSkills());
  if (problems.length === 0) return;
  throw new Error(`customer skills failed validation:\n  ${problems.join("\n  ")}`);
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
