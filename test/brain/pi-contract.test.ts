import { readFile, readdir } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  defineTool,
  estimateTokens,
} from "@earendil-works/pi-coding-agent";

interface PackageManifest {
  dependencies: Record<string, string>;
}

interface PackageLock {
  packages: Record<string, { version?: string; dependencies?: Record<string, string> }>;
}

describe("Pi ecosystem upgrade contract", () => {
  it("pins pi-ai and pi-coding-agent to the same exact version", async () => {
    const manifest = JSON.parse(await readFile(resolve("package.json"), "utf8")) as PackageManifest;
    const lock = JSON.parse(await readFile(resolve("package-lock.json"), "utf8")) as PackageLock;
    const piAi = manifest.dependencies["@earendil-works/pi-ai"];
    const codingAgent = manifest.dependencies["@earendil-works/pi-coding-agent"];

    expect(piAi).toMatch(/^\d+\.\d+\.\d+$/u);
    expect(codingAgent).toBe(piAi);
    expect(lock.packages["node_modules/@earendil-works/pi-ai"]?.version).toBe(piAi);
    expect(lock.packages["node_modules/@earendil-works/pi-coding-agent"]?.version).toBe(piAi);
    expect(manifest.dependencies.typebox).toMatch(/^\d+\.\d+\.\d+$/u);
  });

  it("keeps required Pi extension points publicly importable", () => {
    expect(typeof defineTool).toBe("function");
    expect(typeof estimateTokens).toBe("function");
  });

  it("does not reach through AgentSession's private agent wiring", async () => {
    const roots = [resolve("src"), resolve("scripts")];
    const files = (await Promise.all(roots.map(sourceFiles))).flat();
    const violations: string[] = [];
    for (const file of files) {
      const source = await readFile(file, "utf8");
      if (/\.session\.agent\b|\.agent\.state\b/u.test(source)) {
        violations.push(file.replace(`${process.cwd()}/`, ""));
      }
    }
    expect(violations).toEqual([]);
  });

  it("declares customer tools with Pi defineTool and has no execution wrapper", async () => {
    const source = await readFile(resolve("src/brain/tools/index.ts"), "utf8");
    expect(source.match(/= defineTool\(\{/gu)).toHaveLength(7);
    expect(source).not.toContain("withCallRecording");
    expect(source).not.toContain("recordToolCall");
  });
});

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return extname(entry.name) === ".ts" || extname(entry.name) === ".tsx" ? [path] : [];
  }));
  return files.flat();
}
