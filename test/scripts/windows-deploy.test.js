import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireLauncherLock, assertPortAvailable, findWindowsChrome, makeWindowsEnv, seedWindowsDatabase, validateWindowsEnv } from "../../scripts/deploy-windows.mjs";

const temporaryDirectories = [];
afterEach(() => {
  for (const dir of temporaryDirectories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function envFixture() {
  const template = readFileSync(new URL("../../.env.example", import.meta.url), "utf8");
  return parseEnv(makeWindowsEnv(template));
}

describe("Windows deployment", () => {
  it("creates unique credentials and a matching local database URL without preselecting a paid model", () => {
    const first = envFixture();
    const second = envFixture();
    expect(first.POSTGRES_PASSWORD).not.toBe(second.POSTGRES_PASSWORD);
    expect(first.ADMIN_PASSWORD.length).toBeGreaterThanOrEqual(20);
    expect(first.ADMIN_USERNAME.length).toBeGreaterThanOrEqual(10);
    expect(first.ADMIN_PASSWORD).not.toBe(second.ADMIN_PASSWORD);
    expect(first.WHATSAPP_VERIFY_TOKEN).not.toBe(second.WHATSAPP_VERIFY_TOKEN);
    expect(first.WHATSAPP_WEB_ENABLED).toBe("true");
    expect(first.MODEL).toBe("");
    expect(first.FALLBACK_MODEL).toBe("");
    expect(first.FORCE_SEED).toBe("0");
    expect(validateWindowsEnv({ ...first, MODEL: "provider/model" })).toBe(3000);
    expect(() => validateWindowsEnv(first)).toThrow("MODEL");
  });

  it.each([
    { DATABASE_URL: "postgresql://ai_assistant:x@production.example:5432/ai_assistant" },
    { DATABASE_URL: "postgresql://ai_assistant:wrong@127.0.0.1:25432/ai_assistant" },
    { PORT: "0" }, { PORT: "70000" },
    { WHATSAPP_WEB_ENABLED: "false" }, { EVOLUTION_ENABLED: "true" },
  ])("rejects inconsistent deployment configuration: %o", (change) => {
    expect(() => validateWindowsEnv({ ...envFixture(), MODEL: "provider/model", ...change })).toThrow();
  });

  it("accepts a URL-encoded password and a custom application port", () => {
    expect(validateWindowsEnv({
      ...envFixture(), MODEL: "provider/model", POSTGRES_PASSWORD: "pass#@ word", PORT: "3001",
      DATABASE_URL: "postgresql://ai_assistant:pass%23%40%20word@127.0.0.1:25432/ai_assistant",
    })).toBe(3001);
  });

  it.each(["1", "true", undefined])("initializes from the project seed without allowing a destructive reset (%s)", async (force) => {
    const env = { ...envFixture(), FORCE_SEED: force };
    const run = vi.fn().mockResolvedValue("");
    await seedWindowsDatabase(env, run);
    expect(run).toHaveBeenCalledExactlyOnceWith(process.execPath,
      ["--import", "tsx", "scripts/load-seed.ts"], { ...env, FORCE_SEED: "0" });
    expect(env.FORCE_SEED).toBe(force);
  });

  it("propagates a seed import failure so startup cannot continue", async () => {
    const error = new Error("Seed is incompatible with this schema");
    await expect(seedWindowsDatabase(envFixture(), vi.fn().mockRejectedValue(error))).rejects.toBe(error);
  });

  it("finds a per-user Windows Chrome and respects an explicit path with spaces", () => {
    const path = "C:\\Users\\Example User\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe";
    expect(findWindowsChrome({ ProgramFiles: "C:\\Program Files", LOCALAPPDATA: "C:\\Users\\Example User\\AppData\\Local" }, (candidate) => candidate === path)).toBe(path);
    const explicit = "D:/Apps/Chrome Test/chrome.exe";
    expect(findWindowsChrome({ WHATSAPP_WEB_EXECUTABLE_PATH: explicit }, (candidate) => candidate === explicit)).toBe(explicit);
    expect(() => findWindowsChrome({ WHATSAPP_WEB_EXECUTABLE_PATH: "/Applications/Chrome" }, () => false)).toThrow("Windows Chrome path");
    expect(() => findWindowsChrome({}, () => false)).toThrow("not found");
  });

  it("prevents a second launcher and releases its lock without affecting other files", () => {
    const dir = mkdtempSync(join(tmpdir(), "windows-launcher-"));
    temporaryDirectories.push(dir);
    const path = join(dir, "launcher.pid");
    const unlock = acquireLauncherLock(path);
    expect(() => acquireLauncherLock(path)).toThrow("already running");
    unlock();
    const unlockAgain = acquireLauncherLock(path);
    unlockAgain();
    writeFileSync(path, "invalid-stale-pid");
    acquireLauncherLock(path)();
  });

  it("detects an occupied application port before installation or startup", async () => {
    const server = createServer();
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    try { await expect(assertPortAvailable(port)).rejects.toThrow("in use"); }
    finally { await new Promise((resolve) => server.close(resolve)); }
    await expect(assertPortAvailable(port)).resolves.toBeUndefined();
  });
});
