import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Only used for a new .env; existing configuration is never rewritten. */
export function makeWindowsEnv(template) {
  const password = randomBytes(24).toString("hex");
  const values = {
    POSTGRES_PASSWORD: password,
    DATABASE_URL: `postgresql://ai_assistant:${password}@127.0.0.1:25432/ai_assistant`,
    WHATSAPP_VERIFY_TOKEN: randomBytes(24).toString("hex"),
    WHATSAPP_WEB_ENABLED: "true",
    WHATSAPP_WEB_HEADLESS: "false",
    WHATSAPP_WEB_ACCOUNT_ID: "local",
    ADMIN_USERNAME: `operator_${randomBytes(4).toString("hex")}`,
    ADMIN_PASSWORD: randomBytes(24).toString("hex"),
    MODEL: "",
    FALLBACK_MODEL: "",
    FORCE_SEED: "0",
    EVOLUTION_ENABLED: "false",
  };
  let text = template;
  for (const [key, value] of Object.entries(values)) {
    const pattern = new RegExp(`^${key}=.*$`, "m");
    if (!pattern.test(text)) throw new Error(`.env.example is missing ${key}`);
    text = text.replace(pattern, () => `${key}=${value}`);
  }
  return text;
}

export function findWindowsChrome(env, exists = existsSync) {
  if (env.WHATSAPP_WEB_EXECUTABLE_PATH?.trim()) {
    const explicit = env.WHATSAPP_WEB_EXECUTABLE_PATH.trim();
    if (!exists(explicit)) throw new Error("WHATSAPP_WEB_EXECUTABLE_PATH does not exist. Set a Windows Chrome path or remove this setting for auto-detection.");
    return explicit;
  }
  for (const base of [env.ProgramW6432, env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA]) {
    if (!base) continue;
    const candidate = win32.join(base, "Google", "Chrome", "Application", "chrome.exe");
    if (exists(candidate)) return candidate;
  }
  throw new Error("Google Chrome was not found. Install Chrome, or set WHATSAPP_WEB_EXECUTABLE_PATH in .env.");
}

/** This launcher manages the local Compose database, not an arbitrary server. */
export function validateWindowsEnv(env) {
  for (const key of ["POSTGRES_PASSWORD", "DATABASE_URL", "WHATSAPP_VERIFY_TOKEN", "MODEL", "ADMIN_USERNAME", "ADMIN_PASSWORD"]) {
    if (!env[key]?.trim()) throw new Error(`Please fill ${key} in .env, then start again.`);
  }
  if (env.WHATSAPP_WEB_ENABLED !== "true") throw new Error("Set WHATSAPP_WEB_ENABLED=true in .env to use this browser-channel launcher.");
  if (env.EVOLUTION_ENABLED === "true") throw new Error("This launcher starts the WhatsApp Web channel. Disable EVOLUTION_ENABLED or deploy Evolution separately.");
  const port = Number(env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be an integer from 1 to 65535.");
  let database;
  try { database = new URL(env.DATABASE_URL); } catch { throw new Error("DATABASE_URL is not a valid PostgreSQL URL."); }
  if (!["postgres:", "postgresql:"].includes(database.protocol)
    || !["127.0.0.1", "localhost"].includes(database.hostname)
    || database.port !== "25432" || database.pathname !== "/ai_assistant"
    || decodeURIComponent(database.username) !== "ai_assistant"
    || decodeURIComponent(database.password) !== env.POSTGRES_PASSWORD || database.search || database.hash) {
    throw new Error("DATABASE_URL must use ai_assistant at 127.0.0.1:25432/ai_assistant and match POSTGRES_PASSWORD. URL-encode special characters in the password. For an external database, use npm start instead.");
  }
  return port;
}

export function acquireLauncherLock(path) {
  if (existsSync(path)) {
    const pid = Number(readFileSync(path, "utf8").trim());
    let running = false;
    if (Number.isInteger(pid) && pid > 0) {
      try { process.kill(pid, 0); running = true; } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
    if (running) throw new Error("This launcher is already running. Use its existing terminal window.");
    unlinkSync(path);
  }
  const fd = openSync(path, "wx");
  try { writeFileSync(fd, String(process.pid)); } finally { closeSync(fd); }
  return () => {
    if (existsSync(path) && readFileSync(path, "utf8").trim() === String(process.pid)) unlinkSync(path);
  };
}

function run(command, args, env, capture = false) {
  return new Promise((accept, reject) => {
    const child = spawn(command, args, { cwd: root, env, stdio: ["inherit", capture ? "pipe" : "inherit", "inherit"], shell: false });
    let output = "";
    if (capture) child.stdout.on("data", (chunk) => { output += chunk.toString(); });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) accept(output);
      else reject(new Error(`${command} exited (${signal || code}). See the output above.`));
    });
  });
}

// npm.cmd needs cmd.exe on Windows. These arguments are fixed internal commands;
// no paths, model configuration, passwords, or other user input enter the shell.
function npm(args, env) {
  return run("cmd.exe", ["/d", "/s", "/c", `npm.cmd ${args.join(" ")}`], env);
}

/** Reuse migrations + the existing idempotent loader; a normal launch never resets data. */
export async function seedWindowsDatabase(env, runCommand = run) {
  await runCommand(process.execPath, ["--import", "tsx", "scripts/load-seed.ts"], {
    ...env,
    FORCE_SEED: "0",
  });
}

export function assertPortAvailable(port) {
  return new Promise((accept, reject) => {
    const server = createServer();
    server.once("error", () => reject(new Error(`Port ${port} is in use. Stop the previous assistant or choose another PORT in .env.`)));
    server.listen(port, "127.0.0.1", () => server.close(accept));
  });
}

async function main() {
  if (process.platform !== "win32") throw new Error("Use start-windows.cmd on Windows. This launcher does not change your current Mac/Linux deployment.");
  if (Number(process.versions.node.split(".")[0]) < 22
    || (process.versions.node.startsWith("22.") && Number(process.versions.node.split(".")[1]) < 19)) {
    throw new Error("Node.js 22.19 or newer is required.");
  }
  process.chdir(root);
  if (!existsSync(".env")) {
    writeFileSync(".env", makeWindowsEnv(readFileSync(".env.example", "utf8")), { flag: "wx" });
    console.log("Created .env with unique database and admin credentials. Fill MODEL and its API credentials, save, then double-click start-windows.cmd again. See docs/WINDOWS-DEPLOY.md.");
    await run("notepad.exe", [resolve(".env")], process.env);
    return;
  }
  // .env is the configuration source, including for Compose interpolation.
  const env = { ...process.env, ...parseEnv(readFileSync(".env", "utf8")) };
  const port = validateWindowsEnv(env);
  if (!existsSync("db/seed-data.sql")) throw new Error("Missing db/seed-data.sql. Copy your seed file into the project before starting.");
  env.WHATSAPP_WEB_EXECUTABLE_PATH = findWindowsChrome(env);
  env.PUPPETEER_SKIP_DOWNLOAD = "true";
  mkdirSync("data/windows", { recursive: true });
  const unlock = acquireLauncherLock(resolve("data/windows/launcher.pid"));
  try {
    await assertPortAvailable(port);
    console.log("Checking Docker Desktop. It must be running with Linux containers.");
    const dockerOs = await run("docker", ["info", "--format", "{{.OSType}}"], env, true);
    if (dockerOs.trim() !== "linux") throw new Error("Switch Docker Desktop to Linux containers, then try again.");
    await run("docker", ["compose", "version"], env);

    const fingerprint = createHash("sha256")
      .update(readFileSync("package.json")).update(readFileSync("package-lock.json"))
      .update(`${process.platform}:${process.arch}:${process.versions.node}`).digest("hex");
    const marker = "node_modules/.windows-deploy-lock";
    if (!existsSync(marker) || readFileSync(marker, "utf8") !== fingerprint
      || !existsSync("node_modules/tsx/dist/cli.mjs")) {
      console.log("Installing locked dependencies (first launch or changed lockfile/Node version).");
      await npm(["ci", "--include=dev"], env);
      writeFileSync(marker, fingerprint);
    }
    await run(process.execPath, ["--import", "tsx", "--input-type=module", "-e", "import {loadConfig} from './src/config.ts'; loadConfig(process.env); console.log('Application configuration OK');"], env);
    console.log("Building the management UI.");
    await npm(["run", "admin:build"], env);
    console.log("Starting PostgreSQL; existing data is retained.");
    await run("docker", ["compose", "--env-file", ".env", "-f", "docker-compose.yml", "up", "-d", "--wait", "--wait-timeout", "120", "postgres"], env);
    console.log("Applying migrations and loading db/seed-data.sql; databases with existing products are skipped (FORCE_SEED=0).");
    await seedWindowsDatabase(env);
    console.log(`\nAdmin: http://localhost:${port}/admin\nKeep this window open. Scan the WhatsApp QR code after Chrome opens. Press Ctrl+C to stop the assistant.\n`);
    // The console also sends Ctrl+C to the child; let its existing handler close
    // WhatsApp cleanly before releasing the launcher lock.
    const onInterrupt = () => {};
    process.on("SIGINT", onInterrupt);
    try {
      await run(process.execPath, ["--import", "tsx", "src/index.ts"], env);
    } finally {
      process.off("SIGINT", onInterrupt);
    }
  } finally {
    unlock();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`\nStartup failed: ${error.message}`);
    process.exitCode = 1;
  });
}
