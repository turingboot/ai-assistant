import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  compareSemver, DEFAULT_UPDATE_FEED_URL, DesktopUpdater, parseSemver, resolveDownloadUrl,
  sha256File, validateManifest, validateUpdateFeedUrl, verifyManifestSignature,
} from "../../desktop/updater.mjs";
import { buildUpdateManifest, readReleaseVersion } from "../../scripts/desktop/build-update-manifest.mjs";

const bytes = Buffer.from("installer bytes for version 2");
const digest = createHash("sha256").update(bytes).digest("hex");
const filename = "AI-Assistant-Setup-2.0.0-x64.exe";
const directories = [];

async function tempDir() {
  const directory = await mkdtemp(join(tmpdir(), "assistant-update-"));
  directories.push(directory);
  return directory;
}

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

function manifest() {
  return {
    schemaVersion: 1, version: "2.0.0", channel: "stable", notes: ["New feature"],
    windowsX64: { installer: { url: filename, sha256: digest, size: bytes.length } },
  };
}

function signingKeys() {
  return generateKeyPairSync("ed25519", {
    publicKeyEncoding: { format: "pem", type: "spki" },
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
  });
}

describe("update metadata", () => {
  it("orders versions by SemVer precedence and ignores build metadata", () => {
    const ascending = ["1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta",
      "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0", "1.0.10", "1.1.0", "2.0.0"];
    for (const [index, version] of ascending.slice(1).entries()) {
      expect(compareSemver(ascending[index], version)).toBe(-1);
      expect(compareSemver(version, ascending[index])).toBe(1);
    }
    expect(parseSemver("1.2.3-rc.1+build")).toMatchObject({ major: 1, minor: 2, patch: 3, prerelease: ["rc", "1"] });
    expect(compareSemver("1.2.3+build", "1.2.3+different")).toBe(0);
    for (const version of ["1.2", "01.2.3", "1.02.3", "1.2.03", "1.2.3-a..b", "1.2.3-01", "1.2.3+"]) {
      expect(parseSemver(version)).toBeNull();
      expect(() => compareSemver("1.0.0", version)).toThrow();
    }
  });

  it("accepts HTTPS feeds and loopback HTTP feeds", () => {
    expect(validateUpdateFeedUrl("  ")).toBe("");
    for (const origin of ["https://mirror.example.com", "http://localhost:8080", "http://127.0.0.1", "http://[::1]"]) {
      const feed = origin + "/releases/manifest.json";
      expect(validateUpdateFeedUrl(feed)).toBe(feed);
      expect(resolveDownloadUrl(feed, "Installer 2.exe")).toBe(origin + "/releases/Installer%202.exe");
    }
    const absolute = "https://cdn.example.com/package.exe?token=123";
    expect(resolveDownloadUrl(DEFAULT_UPDATE_FEED_URL, absolute)).toBe(absolute);
  });

  it("rejects unsafe feeds, download locations and relative paths", () => {
    for (const feed of ["file:///tmp/feed", "http://example.com/feed", "https://a:b@example.com/feed", "https://example.com/feed#id"]) {
      expect(() => validateUpdateFeedUrl(feed)).toThrow();
    }
    for (const asset of ["file:///tmp/file.exe", "../file.exe", "..\\file.exe", "%2e%2e%2ffile.exe",
      "//evil.example.com/file.exe", "https://user:password@example.com/file.exe",
      "https://cdn.example.com/releases/%2e%2e/file.exe", "https://cdn.example.com/file.exe#anchor",
      "http://127.0.0.1/file.exe", "http://example.com/file.exe", "installer.zip", "https://example.com/file.zip"]) {
      expect(() => resolveDownloadUrl(DEFAULT_UPDATE_FEED_URL, asset)).toThrow();
    }
  });

  it("reports malformed percent encoding as an invalid installer URL", () => {
    for (const asset of ["installer%.exe", "https://cdn.example.com/%GG.exe", "https://cdn.example.com/%C3.exe"]) {
      expect(() => resolveDownloadUrl(DEFAULT_UPDATE_FEED_URL, asset)).toThrow("更新清单中的安装包下载地址不合法");
    }
  });

  it("requires a schema-v1 Windows installer with a valid digest and size", () => {
    expect(validateManifest(manifest(), DEFAULT_UPDATE_FEED_URL)).toMatchObject({
      version: "2.0.0", notes: ["New feature"],
      installer: { url: new URL(filename, DEFAULT_UPDATE_FEED_URL).href, sha256: digest, size: bytes.length },
    });
    for (const invalid of [{ ...manifest(), schemaVersion: 2 }, { ...manifest(), version: "2" },
      { ...manifest(), windowsX64: {} }, { ...manifest(), minUpgradeableVersion: "not-a-version" }]) {
      expect(() => validateManifest(invalid, DEFAULT_UPDATE_FEED_URL)).toThrow();
    }
    for (const overrides of [{ sha256: "zz".repeat(32) }, { sha256: "abc" }, { size: 0 }, { size: -1 }, { size: 1.5 }]) {
      const invalid = manifest();
      Object.assign(invalid.windowsX64.installer, overrides);
      expect(() => validateManifest(invalid, DEFAULT_UPDATE_FEED_URL)).toThrow();
    }
  });

  it("checks detached Ed25519 signatures over exact bytes", () => {
    const keys = signingKeys();
    const signature = sign(null, bytes, keys.privateKey).toString("base64");
    expect(verifyManifestSignature(bytes, signature, keys.publicKey)).toBe(true);
    expect(() => verifyManifestSignature(Buffer.concat([bytes, Buffer.from("\n")]), signature, keys.publicKey)).toThrow();
    expect(() => verifyManifestSignature(bytes, signature, signingKeys().publicKey)).toThrow();
    expect(() => verifyManifestSignature(bytes, "", keys.publicKey)).toThrow();
    expect(() => verifyManifestSignature(bytes, signature + "!", keys.publicKey)).toThrow("签名格式无效");
    expect(verifyManifestSignature(bytes, "", "")).toBe(true);
  });

  it("rejects a valid 64-byte signature from a different algorithm", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const signature = sign("sha256", bytes, { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64");
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" });
    expect(() => verifyManifestSignature(bytes, signature, publicKeyPem)).toThrow("必须使用 Ed25519 公钥");
  });
});

// Exercise the same release and streaming behavior through both the public HTTP
// endpoint and the updater's injectable fetch boundary.
describe.each(["loopback HTTP", "in-process fetch"])("DesktopUpdater (%s)", transport => {
  let server;
  let origin;
  let dataDir;
  let feed;
  let updater;
  let states;
  let finalPath;
  let partPath;
  let routes;
  let requests;

  function respond(url, headers) {
    const path = new URL(url, origin).pathname;
    const range = new Headers(headers).get("range");
    requests.push({ path, range });
    return routes.get(path)?.(range) ?? new Response(null, { status: 404 });
  }

  beforeAll(async () => {
    if (transport === "in-process fetch") {
      origin = "https://updates.example.test";
      return;
    }
    server = createServer(async (request, response) => {
      const result = respond(request.url, request.headers);
      response.writeHead(result.status, Object.fromEntries(result.headers));
      if (!result.body) return response.end();
      try { await pipeline(Readable.fromWeb(result.body), response); }
      catch (error) { response.destroy(error); }
    });
    const listening = once(server, "listening");
    server.listen(0, "127.0.0.1");
    await listening;
    origin = "http://127.0.0.1:" + server.address().port;
  });

  afterAll(async () => {
    if (!server?.listening) return;
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });

  function makeUpdater(options = {}) {
    return new DesktopUpdater({
      currentVersion: "1.0.0", dataDir, feedUrl: origin + "/latest/manifest.json", platform: "win32",
      fetchImpl: transport === "in-process fetch" ? async (url, init) => respond(url, init.headers) : undefined,
      onStatus: state => states.push({ ...state }),
      ...options,
    });
  }

  beforeEach(async () => {
    dataDir = await tempDir();
    feed = manifest();
    states = [];
    routes = new Map([
      ["/latest/manifest.json", () => Response.json(feed)],
      ["/latest/" + filename, () => new Response(bytes)],
    ]);
    requests = [];
    updater = makeUpdater();
    const dir = join(dataDir, "updates");
    await mkdir(dir);
    finalPath = join(dir, "AI-Assistant-2.0.0.exe");
    partPath = finalPath + ".part";
  });

  it("checks release and minimum upgrade versions", async () => {
    feed.version = "1.0.0";
    expect(await updater.checkForUpdates({ silent: true })).toMatchObject({ phase: "up-to-date", message: "" });
    expect(await updater.checkForUpdates()).toMatchObject({ phase: "up-to-date", message: expect.stringContaining("1.0.0") });
    feed.version = "2.0.0";
    feed.minUpgradeableVersion = "1.1.0";
    expect(await updater.checkForUpdates()).toMatchObject({ phase: "error", latestVersion: "2.0.0" });
    expect((await updater.downloadUpdate()).phase).toBe("error");
    expect(requests.every(({ path }) => path.endsWith("/manifest.json"))).toBe(true);
    feed.minUpgradeableVersion = "1.0.0";
    expect(await updater.checkForUpdates()).toMatchObject({ phase: "available", latestVersion: "2.0.0", notes: feed.notes });
  });

  it("verifies a signed feed and follows redirects to opaque CDN asset URLs", async () => {
    const keys = signingKeys();
    const payload = JSON.stringify(feed) + "\n";
    const signature = sign(null, Buffer.from(payload), keys.privateKey).toString("base64");
    routes.set("/latest/manifest.json", () => Response.redirect(origin + "/cdn/manifest"));
    routes.set("/cdn/manifest", () => new Response(payload));
    routes.set("/latest/manifest.json.sig", () => new Response(signature));
    routes.set("/latest/" + filename, () => Response.redirect(origin + "/cdn/asset-id"));
    routes.set("/cdn/asset-id", () => new Response(bytes));
    updater = makeUpdater({ publicKeyPem: keys.publicKey });
    expect((await updater.checkForUpdates()).phase).toBe("available");
    expect((await updater.downloadUpdate()).phase).toBe("ready");
    expect(await readFile(finalPath)).toEqual(bytes);
    routes.set("/cdn/manifest", () => new Response(payload.trim()));
    expect((await updater.checkForUpdates()).phase).toBe("error");
    const stopService = vi.fn();
    await expect(updater.installDownloadedUpdate({ stopService, quitApp: vi.fn() })).rejects.toThrow();
    expect(stopService).not.toHaveBeenCalled();
  });

  it("rejects unsafe redirect targets before requesting them", async () => {
    routes.set("/latest/manifest.json", () => new Response(null, {
      status: 302, headers: { location: "file:///tmp/redirected-feed.json" },
    }));
    const fetchImpl = vi.fn(async (url, init) => {
      if (new URL(url).origin !== origin) throw new Error("unexpected request");
      return transport === "loopback HTTP" ? fetch(url, init) : respond(url, init.headers);
    });
    updater = makeUpdater({ fetchImpl });
    expect((await updater.checkForUpdates()).phase).toBe("error");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("streams a full installer, reports byte progress and promotes only the verified file", async () => {
    expect(await updater.downloadUpdate()).toMatchObject({
      phase: "ready", percent: 100, downloadedBytes: bytes.length, totalBytes: bytes.length,
    });
    expect(states.some(state => state.phase === "downloading" && state.downloadedBytes > 0)).toBe(true);
    expect(states.some(state => state.phase === "verifying")).toBe(true);
    expect(await sha256File(finalPath)).toBe(digest);
    await expect(readFile(partPath)).rejects.toMatchObject({ code: "ENOENT" });
    const relaunched = makeUpdater();
    expect((await relaunched.checkForUpdates()).phase).toBe("ready");
    expect(requests.filter(({ path }) => path.endsWith(".exe"))).toHaveLength(1);
  });

  it.each([206, 200, 416])("handles HTTP %i while resuming a partial installer", async status => {
    const offset = 6;
    await writeFile(partPath, bytes.subarray(0, offset));
    routes.set("/latest/" + filename, range => {
      if (!range || status === 200) return new Response(bytes);
      if (status === 416) return new Response(null, { status });
      return new Response(bytes.subarray(offset), {
        status, headers: { "Content-Range": `bytes ${offset}-${bytes.length - 1}/${bytes.length}` },
      });
    });
    expect((await updater.downloadUpdate()).phase).toBe("ready");
    const ranges = requests.filter(({ path }) => path.endsWith(".exe")).map(({ range }) => range);
    expect(ranges).toEqual(status === 416 ? ["bytes=6-", null] : ["bytes=6-"]);
    expect(await readFile(finalPath)).toEqual(bytes);
    await expect(readFile(partPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["missing", "wrong offset", "wrong total"])("rejects a 206 response with %s Content-Range", async problem => {
    await writeFile(partPath, bytes.subarray(0, 6));
    const headers = {};
    if (problem !== "missing") {
      const start = problem === "wrong offset" ? 0 : 6;
      const total = problem === "wrong total" ? bytes.length + 1 : bytes.length;
      headers["content-range"] = `bytes ${start}-${bytes.length - 1}/${total}`;
    }
    // The body would produce the correct digest even with the misleading headers.
    routes.set("/latest/" + filename, () => new Response(bytes.subarray(6), { status: 206, headers }));
    await expect(updater.downloadUpdate()).rejects.toThrow();
    expect(updater.state.phase).toBe("error");
    await expect(readFile(partPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(finalPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps the partial installer on cancellation and resumes from the saved bytes", async () => {
    const prefix = bytes.subarray(0, 6);
    const sendRemainder = Promise.withResolvers();
    routes.set("/latest/" + filename, range => {
      if (range) {
        return new Response(bytes.subarray(prefix.length), {
          status: 206, headers: { "Content-Range": `bytes ${prefix.length}-${bytes.length - 1}/${bytes.length}` },
        });
      }
      // Hold the remaining bytes until the test has cancelled after the first write.
      async function* chunks() {
        yield prefix;
        await sendRemainder.promise;
        yield bytes.subarray(prefix.length);
      }
      return new Response(Readable.toWeb(Readable.from(chunks())));
    });
    const cancelAfterFirstWrite = async () => {
      try { await expect.poll(() => readFile(partPath), { timeout: 3000 }).toEqual(prefix); }
      finally {
        updater.cancelDownload();
        sendRemainder.resolve();
      }
    };
    const [cancelled] = await Promise.all([updater.downloadUpdate(), cancelAfterFirstWrite()]);
    expect(cancelled.phase).toBe("available");
    expect(await readFile(partPath)).toEqual(prefix);
    await expect(readFile(finalPath)).rejects.toMatchObject({ code: "ENOENT" });

    expect((await updater.downloadUpdate()).phase).toBe("ready");
    expect(requests.filter(({ path }) => path.endsWith(".exe")).map(({ range }) => range)).toEqual([null, "bytes=6-"]);
    expect(await readFile(finalPath)).toEqual(bytes);
    await expect(readFile(partPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects an oversized stream before verification and removes its partial file", async () => {
    routes.set("/latest/" + filename, () => new Response(Buffer.concat([bytes, Buffer.from("extra")])));
    await expect(updater.downloadUpdate()).rejects.toThrow("安装包超过更新清单指定的大小");
    expect(updater.state.phase).toBe("error");
    expect(states.some(state => state.phase === "verifying")).toBe(false);
    await expect(readFile(partPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(finalPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["hash", "size"])("deletes a corrupt download on %s mismatch", async mismatch => {
    routes.set("/latest/" + filename, () => new Response(mismatch === "hash" ? Buffer.alloc(bytes.length) : bytes.subarray(1)));
    await expect(updater.downloadUpdate()).rejects.toThrow();
    expect(updater.state).toMatchObject({ phase: "error", error: expect.any(String) });
    await expect(readFile(finalPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(partPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["success", "stop failure", "tampered", "tampered during shutdown", "spawn failure"])("installs a verified update (%s)", async outcome => {
    const calls = [];
    const spawnImpl = vi.fn(() => {
      calls.push("spawn");
      const child = new EventEmitter();
      child.unref = () => calls.push("unref");
      queueMicrotask(() => {
        if (outcome === "spawn failure") child.emit("error", new Error("access denied"));
        else child.emit("spawn");
      });
      return child;
    });
    updater = makeUpdater({ spawnImpl });
    expect((await updater.downloadUpdate()).phase).toBe("ready");
    if (outcome === "tampered") await writeFile(finalPath, Buffer.alloc(bytes.length));
    const installation = updater.installDownloadedUpdate({
      async stopService() {
        calls.push("stopping");
        await Promise.resolve();
        if (outcome === "stop failure") throw new Error("database is still running");
        if (outcome === "tampered during shutdown") await writeFile(finalPath, Buffer.alloc(bytes.length));
        calls.push("stopped");
      },
      quitApp() { calls.push("quit"); },
    });
    if (outcome === "success") {
      await installation;
      expect(calls).toEqual(["stopping", "stopped", "spawn", "unref", "quit"]);
      expect(spawnImpl).toHaveBeenCalledWith(finalPath, ["--updated"], expect.objectContaining({ cwd: dirname(finalPath), shell: false, detached: true }));
    } else {
      await expect(installation).rejects.toThrow();
      if (outcome === "tampered") {
        expect(calls).toEqual([]);
        await expect(readFile(finalPath)).rejects.toMatchObject({ code: "ENOENT" });
      } else if (outcome === "stop failure") {
        expect(calls).toEqual(["stopping"]);
      } else if (outcome === "tampered during shutdown") {
        expect(calls).toEqual(["stopping", "stopped"]);
        await expect(readFile(finalPath)).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        expect(calls).toEqual(["stopping", "stopped", "spawn"]);
      }
    }
  });
});

it("cleans installers and partials up to the current version without disturbing other downloads", async () => {
  const dataDir = await tempDir();
  const dir = join(dataDir, "updates");
  await mkdir(dir);
  const stale = ["AI-Assistant-0.9.0.exe", "AI-Assistant-1.0.0.exe.part", "AI-Assistant-1.0.0-rc.1.exe"];
  const keep = ["AI-Assistant-1.1.0.exe.part", "AI-Assistant-2.0.0.exe", "Other-0.9.0.exe"];
  for (const name of [...stale, ...keep]) await writeFile(join(dir, name), bytes);
  const updater = new DesktopUpdater({ dataDir, currentVersion: "1.0.0" });
  await updater.cleanupStaleDownloads();
  expect((await readdir(dir)).sort()).toEqual(keep.sort());
});

it("generates and signs the exact published JSON and rejects mismatched package versions", async () => {
  const rootDir = await tempDir();
  const dir = join(rootDir, "dist", "installer");
  await mkdir(dir, { recursive: true });
  await mkdir(join(rootDir, "desktop"));
  const rootPackage = join(rootDir, "package.json");
  const desktopPackage = join(rootDir, "desktop", "package.json");
  await writeFile(rootPackage, JSON.stringify({ version: "2.0.0" }));
  await writeFile(desktopPackage, JSON.stringify({ version: "2.0.0" }));
  expect(await readReleaseVersion(rootDir)).toBe("2.0.0");
  await writeFile(join(dir, filename), bytes);
  const keys = signingKeys();
  const options = { rootDir, dir, notes: "First improvement\n\nSecond improvement", minVersion: "1.0.0", privateKeyPem: keys.privateKey };
  const result = await buildUpdateManifest(options);
  const jsonPath = join(dir, "manifest.json");
  const json = await readFile(jsonPath);
  expect(result).toEqual(JSON.parse(json));
  expect(result).toMatchObject({
    schemaVersion: 1, channel: "stable", version: "2.0.0", minUpgradeableVersion: "1.0.0",
    notes: ["First improvement", "Second improvement"], windowsX64: { installer: { url: filename, sha256: digest, size: bytes.length } },
  });
  expect(Number.isFinite(Date.parse(result.publishedAt))).toBe(true);
  expect(validateManifest(result, DEFAULT_UPDATE_FEED_URL).version).toBe("2.0.0");
  expect(verifyManifestSignature(json, await readFile(jsonPath + ".sig", "utf8"), keys.publicKey)).toBe(true);
  await buildUpdateManifest({ ...options, privateKeyPem: "" });
  await expect(readFile(jsonPath + ".sig")).rejects.toMatchObject({ code: "ENOENT" });
  await writeFile(desktopPackage, JSON.stringify({ version: "1.0.0" }));
  await expect(readReleaseVersion(rootDir)).rejects.toThrow("Package version mismatch");
  await expect(buildUpdateManifest(options)).rejects.toThrow("Package version mismatch");
});
