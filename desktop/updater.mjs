import { spawn } from 'node:child_process';
import { createHash, createPublicKey, timingSafeEqual, verify as verifySignature } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { downloadDifferential, MAX_BLOCK_MAP_BYTES } from './differential.mjs';

export const DEFAULT_UPDATE_FEED_URL = 'https://github.com/turingboot/ai-assistant/releases/latest/download/manifest.json';

// Optional Ed25519 public key (SPKI PEM). When non-empty, manifest.json.sig
// must exist next to manifest.json and verify against this key before any
// update metadata or download URL is trusted.
export const DEFAULT_UPDATE_PUBLIC_KEY_PEM = '';

const SEMVER_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const SAFE_FILENAME_RE = /^[A-Za-z0-9._+ -]+\.exe$/;
const MAX_MANIFEST_BYTES = 256 * 1024;
const PROGRESS_THROTTLE_MS = 120;

export function parseSemver(raw) {
  if (typeof raw !== 'string') return null;
  const match = SEMVER_RE.exec(raw.trim());
  if (!match || !match.slice(1, 4).every(value => Number.isSafeInteger(Number(value)))) return null;
  const prerelease = match[4]?.split('.') ?? [];
  if (prerelease.some(identifier => /^0\d+$/.test(identifier))) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  };
}

export function compareSemver(leftRaw, rightRaw) {
  const left = parseSemver(leftRaw);
  const right = parseSemver(rightRaw);
  if (!left || !right) throw new Error(`无效的版本号格式: ${leftRaw} vs ${rightRaw}`);
  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return left[key] > right[key] ? 1 : -1;
  }
  const leftPre = left.prerelease;
  const rightPre = right.prerelease;
  if (leftPre.length === 0 && rightPre.length === 0) return 0;
  if (leftPre.length === 0) return 1;
  if (rightPre.length === 0) return -1;
  const length = Math.max(leftPre.length, rightPre.length);
  for (let i = 0; i < length; i++) {
    const a = leftPre[i];
    const b = rightPre[i];
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    const aNum = /^\d+$/.test(a);
    const bNum = /^\d+$/.test(b);
    if (aNum && bNum) {
      if (a.length !== b.length) return a.length > b.length ? 1 : -1;
      if (a !== b) return a > b ? 1 : -1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (a !== b) {
      return a > b ? 1 : -1;
    }
  }
  return 0;
}

export function validateUpdateFeedUrl(raw) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string' || raw.length > 2048) throw new Error('更新源地址格式不正确');
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return validateNetworkUrl(trimmed);
}

// Bound user-entered feed addresses separately. CDN redirects often include
// scoped, expiring query parameters that are longer than the settings limit.
function validateNetworkUrl(trimmed) {
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) throw new Error('更新地址含有无效字符');
  let parsed;
  try { parsed = new URL(trimmed); } catch { throw new Error('更新源地址格式不正确，请填写完整的 HTTPS 地址'); }
  const isLocalHttp = parsed.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !isLocalHttp) {
    throw new Error('更新源仅支持 HTTPS 地址（本地调试支持 127.0.0.1）');
  }
  if (parsed.username || parsed.password || trimmed.includes('#')) {
    throw new Error('更新源地址不允许包含用户名、密码或锚点');
  }
  return parsed.toString();
}

export function resolveDownloadUrl(feedUrl, assetUrl) {
  if (typeof assetUrl !== 'string' || !assetUrl.trim()) throw new Error('更新清单缺少安装包下载地址');
  const trimmed = assetUrl.trim();
  const base = new URL(validateUpdateFeedUrl(feedUrl));
  let rawPath;
  try {
    rawPath = decodeURIComponent(trimmed.split(/[?#]/, 1)[0]);
  } catch {
    throw new Error('更新清单中的安装包下载地址不合法');
  }
  if (rawPath.includes('\\') || rawPath.split('/').includes('..')) {
    throw new Error('更新清单中的安装包下载地址不合法');
  }
  if (/^https?:\/\//i.test(trimmed)) {
    const parsed = new URL(validateNetworkUrl(trimmed));
    if (base.protocol === 'https:' && parsed.protocol !== 'https:') throw new Error('更新下载地址必须使用 HTTPS');
    if (!parsed.pathname.toLowerCase().endsWith('.exe')) throw new Error('更新安装包必须是 .exe 文件');
    return parsed.toString();
  }
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..') || !SAFE_FILENAME_RE.test(trimmed)) {
    throw new Error('更新清单中的安装包文件名不合法');
  }
  return new URL(trimmed, base).toString();
}

export function validateManifest(manifest, feedUrl) {
  if (!manifest || typeof manifest !== 'object') throw new Error('更新清单内容无效');
  if (manifest.schemaVersion !== 1) throw new Error(`不支持的更新清单版本: ${manifest.schemaVersion}`);
  if (!parseSemver(manifest.version)) throw new Error(`更新清单版本号无效: ${manifest.version}`);
  if (manifest.minUpgradeableVersion !== undefined && !parseSemver(manifest.minUpgradeableVersion)) {
    throw new Error('更新清单最低升级版本格式无效');
  }
  const installer = manifest.windowsX64?.installer;
  if (!installer || typeof installer !== 'object') throw new Error('更新清单缺少 Windows x64 安装包信息');
  const sha256 = typeof installer.sha256 === 'string' ? installer.sha256.trim().toLowerCase() : '';
  if (!SHA256_RE.test(sha256)) throw new Error('更新清单缺少有效的 SHA-256 校验值');
  const size = installer.size;
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error('更新清单安装包大小无效');
  const downloadUrl = resolveDownloadUrl(feedUrl, installer.url);
  // An optional index is only a bandwidth optimization. Older manifests
  // and malformed optional metadata still use the verified full installer.
  const index = installer.blockMap;
  const useIndex = typeof index?.sha256 === 'string' && SHA256_RE.test(index.sha256)
    && Number.isSafeInteger(index.size) && index.size > 0 && index.size <= MAX_BLOCK_MAP_BYTES;
  const notes = Array.isArray(manifest.notes)
    ? manifest.notes.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim()).slice(0, 20)
    : [];
  return {
    schemaVersion: 1,
    channel: typeof manifest.channel === 'string' && manifest.channel.trim() ? manifest.channel.trim() : 'stable',
    version: manifest.version.trim().replace(/^v/, ''),
    publishedAt: typeof manifest.publishedAt === 'string' ? manifest.publishedAt : '',
    minUpgradeableVersion: typeof manifest.minUpgradeableVersion === 'string'
      ? manifest.minUpgradeableVersion.trim().replace(/^v/, '')
      : undefined,
    notes,
    installer: {
      url: downloadUrl,
      sha256,
      size,
      ...(useIndex && { blockMap: { sha256: index.sha256, size: index.size } }),
    },
  };
}

export function verifyManifestSignature(manifestBytes, signatureText, publicKeyPem) {
  if (!publicKeyPem || !publicKeyPem.trim()) return true;
  if (typeof signatureText !== 'string' || !signatureText.trim()) {
    throw new Error('缺少更新清单签名文件');
  }
  const signature = Buffer.from(signatureText.trim(), 'base64');
  if (signature.length !== 64 || signature.toString('base64') !== signatureText.trim()) throw new Error('更新清单签名格式无效');
  const publicKey = createPublicKey(publicKeyPem);
  if (publicKey.asymmetricKeyType !== 'ed25519') throw new Error('更新签名必须使用 Ed25519 公钥');
  const ok = verifySignature(null, manifestBytes, publicKey, signature);
  if (!ok) throw new Error('更新清单数字签名校验失败，已拒绝本次更新');
  return true;
}

export async function sha256File(filePath) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(filePath), hash);
  return hash.digest('hex');
}

function hashesMatch(actualHex, expectedHex) {
  const a = Buffer.from(actualHex.toLowerCase(), 'hex');
  const b = Buffer.from(expectedHex.toLowerCase(), 'hex');
  return a.length === 32 && b.length === 32 && timingSafeEqual(a, b);
}

async function cachedFile(path) {
  try {
    const details = await lstat(path);
    if (!details.isFile()) throw new Error('更新缓存路径不是普通文件');
    return details;
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

async function verifyInstaller(path, installer) {
  const file = await cachedFile(path);
  if (!file || file.size !== installer.size) throw new Error('安装包大小不匹配，请重新下载');
  if (!hashesMatch(await sha256File(path), installer.sha256)) {
    throw new Error('安装包 SHA-256 校验失败，请重新下载');
  }
}

// Bound the actual bytes consumed even for chunked or compressed HTTP responses.
async function readMetadata(response, limit) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`获取更新信息失败（HTTP ${response.status}）`);
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > limit) throw new Error('更新清单或签名文件大小异常');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

const idleState = currentVersion => ({ phase: 'idle', currentVersion, message: '' });

export class DesktopUpdater {
  constructor(options) {
    this.currentVersion = String(options.currentVersion || '0.0.0').replace(/^v/, '');
    this.dataDir = options.dataDir;
    this.feedUrl = options.feedUrl || DEFAULT_UPDATE_FEED_URL;
    this.publicKeyPem = options.publicKeyPem ?? DEFAULT_UPDATE_PUBLIC_KEY_PEM;
    this.onStatus = options.onStatus || (() => {});
    this.fetchImpl = options.fetchImpl || fetch;
    this.spawnImpl = options.spawnImpl || spawn;
    this.platform = options.platform || process.platform;
    this.differentialBase = options.differentialBase;
    this.state = idleState(this.currentVersion);
  }

  setFeedUrl(feedUrl) {
    // An unchanged environment override is validated on check. It must not
    // prevent saving unrelated model settings if the override was mistyped.
    if (feedUrl === this.feedUrl) return;
    const next = validateUpdateFeedUrl(feedUrl) || DEFAULT_UPDATE_FEED_URL;
    if (next === this.feedUrl) return;
    if (this.state.phase === 'installing') throw new Error('正在安装更新');
    this.feedUrl = next;
    this.activeManifest = undefined;
    this.downloadedPath = undefined;
    if (this.operation) {
      // The active operation releases the cache writer before returning to idle.
      this.operation.abort();
    } else {
      this.resetState();
    }
  }

  updatesDir() {
    return join(this.dataDir, 'updates');
  }

  resetState() {
    this.state = idleState(this.currentVersion);
    this.onStatus(this.state);
  }

  updateState(changes) {
    this.state = { ...this.state, ...changes };
    this.onStatus(this.state);
  }

  async cleanupStaleDownloads() {
    let entries;
    try { entries = await readdir(this.updatesDir()); } catch { return; }
    for (const name of entries) {
      const version = /^AI-Assistant-(.+)\.exe(?:\.part)?$/.exec(name)?.[1];
      if (parseSemver(version) && compareSemver(version, this.currentVersion) <= 0) {
        await rm(join(this.updatesDir(), name), { force: true }).catch(() => {});
      }
    }
  }

  async fetchAsset(rawUrl, headers, signal) {
    let url = validateNetworkUrl(rawUrl);
    for (let redirects = 0; redirects <= 10; redirects++) {
      const response = await this.fetchImpl(url, {
        headers: { 'user-agent': `AI-Assistant/${this.currentVersion}`, ...headers },
        signal,
        redirect: 'manual',
      });
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) throw new Error('更新服务器返回了无效的重定向');
      const next = new URL(location, url);
      if (url.startsWith('https:') && next.protocol !== 'https:') throw new Error('更新下载重定向必须使用 HTTPS');
      url = validateNetworkUrl(next.href);
    }
    throw new Error('更新服务器重定向次数过多');
  }

  async checkForUpdates({ silent = false } = {}) {
    if (this.operation || this.state.phase === 'installing') return this.state;
    const controller = new AbortController();
    this.operation = controller;
    this.activeManifest = undefined;
    this.downloadedPath = undefined;
    this.state = idleState(this.currentVersion);
    this.updateState({ phase: 'checking', message: '正在检查新版本…' });
    try {
      const feedUrl = validateUpdateFeedUrl(this.feedUrl) || DEFAULT_UPDATE_FEED_URL;
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
      const response = await this.fetchAsset(feedUrl, { accept: 'application/json' }, signal);
      const bytes = await readMetadata(response, MAX_MANIFEST_BYTES);
      if (this.publicKeyPem.trim()) {
        // Resolve siblings against the configured feed. GitHub's final CDN URL
        // designates a single signed blob and cannot resolve sibling assets.
        const sigUrl = new URL(feedUrl);
        sigUrl.pathname += '.sig';
        const signature = await this.fetchAsset(sigUrl.href, { accept: 'text/plain' }, signal);
        verifyManifestSignature(bytes, (await readMetadata(signature, 1024)).toString('utf8'), this.publicKeyPem);
      }
      const manifest = validateManifest(JSON.parse(bytes.toString('utf8')), feedUrl);
      const info = { latestVersion: manifest.version, checkedAt: Date.now(), publishedAt: manifest.publishedAt, notes: manifest.notes };
      controller.signal.throwIfAborted();
      if (compareSemver(manifest.version, this.currentVersion) <= 0) {
        this.updateState({ ...info, notes: [], phase: 'up-to-date', message: silent ? '' : `当前已是最新版本 v${this.currentVersion}` });
      } else if (manifest.minUpgradeableVersion && compareSemver(this.currentVersion, manifest.minUpgradeableVersion) < 0) {
        const message = `当前版本低于在线升级最低要求（v${manifest.minUpgradeableVersion}），请手动下载安装包升级。`;
        this.updateState({ ...info, phase: 'error', message, error: message });
      } else {
        const targetPath = join(this.updatesDir(), `AI-Assistant-${manifest.version}.exe`);
        let ready = false;
        if (await cachedFile(targetPath)) {
          try {
            await verifyInstaller(targetPath, manifest.installer);
            ready = true;
          } catch {
            await rm(targetPath, { force: true });
          }
        }
        controller.signal.throwIfAborted();
        this.activeManifest = manifest;
        this.downloadedPath = ready ? targetPath : undefined;
        this.updateState({
          ...info, phase: ready ? 'ready' : 'available', totalBytes: manifest.installer.size,
          downloadedBytes: ready ? manifest.installer.size : 0, percent: ready ? 100 : 0,
          message: ready ? `新版本 v${manifest.version} 已下载并校验完成` : `发现新版本 v${manifest.version}`,
        });
      }
    } catch (error) {
      if (silent || controller.signal.aborted) this.resetState();
      else this.updateState({ phase: 'error', message: `检查更新失败：${error.message}`, error: error.message });
    } finally {
      this.operation = undefined;
    }
    return this.state;
  }

  async downloadUpdate() {
    if (!this.activeManifest && !this.operation) await this.checkForUpdates();
    if (!this.activeManifest || this.operation || !['available', 'error'].includes(this.state.phase)) return this.state;
    const controller = new AbortController();
    this.operation = controller;
    const manifest = this.activeManifest;
    const dir = this.updatesDir();
    const finalPath = join(dir, `AI-Assistant-${manifest.version}.exe`);
    const partPath = finalPath + '.part';
    this.updateState({ phase: 'downloading', error: undefined, message: `正在下载 v${manifest.version}…` });
    try {
      await mkdir(dir, { recursive: true });
      await this.downloadAndVerify(manifest.installer, partPath, controller.signal);
      controller.signal.throwIfAborted();
      await rename(partPath, finalPath);
      controller.signal.throwIfAborted();
      this.downloadedPath = finalPath;
      this.updateState({ phase: 'ready', message: `新版本 v${manifest.version} 已校验完成，可以重启安装` });
    } catch (error) {
      if (this.activeManifest !== manifest) {
        this.resetState();
      } else if (controller.signal.aborted) {
        this.updateState({ phase: 'available', message: '已取消下载，可稍后继续', error: undefined });
      } else {
        this.updateState({ phase: 'error', retryAction: 'download', message: `下载更新失败：${error.message}`, error: error.message });
        throw error;
      }
    } finally {
      this.operation = undefined;
    }
    return this.state;
  }

  async downloadAndVerify(installer, partPath, signal) {
    const verify = async () => {
      signal.throwIfAborted();
      this.updateState({ phase: 'verifying', percent: 100, downloadedBytes: installer.size,
        totalBytes: installer.size, message: '正在校验安装包完整性…' });
      await verifyInstaller(partPath, installer);
    };
    const index = installer.blockMap;
    // A previously interrupted transfer is a real prefix of the EXE. Prefer
    // resuming that file to recomputing the delta or discarding user progress.
    if (this.differentialBase && index && !(await cachedFile(partPath))?.size) {
      // Cancelling the first range may leave an empty file with no resumable data.
      await rm(partPath, { force: true });
      signal.throwIfAborted();
      try {
        this.updateState({ message: '正在检查可复用的安装文件…', percent: 0, downloadedBytes: 0 });
        let lastReport = 0;
        const assembled = await downloadDifferential({
          base: this.differentialBase, installer, partPath, signal,
          fetchAsset: this.fetchAsset.bind(this),
          fetchMap: async () => {
            const url = new URL(installer.url);
            url.pathname += '.blockmap';
            const response = await this.fetchAsset(url.href, { 'accept-encoding': 'identity' },
              AbortSignal.any([signal, AbortSignal.timeout(15000)]));
            const bytes = await readMetadata(response, index.size);
            if (bytes.length !== index.size || createHash('sha256').update(bytes).digest('hex') !== index.sha256) {
              throw new Error('增量索引校验失败');
            }
            return bytes;
          },
          report: (received, total) => {
            if (received !== total && Date.now() - lastReport < PROGRESS_THROTTLE_MS) return;
            lastReport = Date.now();
            const percent = total ? Math.min(99, Math.floor(100 * received / total)) : 99;
            this.updateState({ percent, downloadedBytes: received, totalBytes: total,
              message: received === total ? '正在合并本地安装文件…' : `正在下载增量更新（${percent}%）…` });
          },
        });
        if (assembled) {
          await verify();
          return;
        }
      } catch {
        // Never fall back to a network transfer after cancellation/feed change.
        signal.throwIfAborted();
        await rm(partPath, { force: true });
      }
      signal.throwIfAborted();
      this.updateState({ phase: 'downloading', message: '无法复用本地文件，正在下载完整安装包…',
        percent: 0, downloadedBytes: 0, totalBytes: installer.size });
    }
    await this.downloadInstaller(installer, partPath, signal);
    try { await verify(); }
    catch (error) {
      if (!signal.aborted) await rm(partPath, { force: true });
      throw error;
    }
  }

  async downloadInstaller(installer, partPath, signal) {
    let offset = (await cachedFile(partPath))?.size ?? 0;
    if (offset > installer.size) {
      await rm(partPath);
      offset = 0;
    }
    if (offset === installer.size) return; // A cancelled download may only need verification.
    const headers = { 'accept-encoding': 'identity' };
    if (offset) headers.range = `bytes=${offset}-`;
    let response = await this.fetchAsset(installer.url, headers, signal);
    if (offset && response.status === 416) {
      await response.body?.cancel();
      await rm(partPath);
      offset = 0;
      delete headers.range;
      response = await this.fetchAsset(installer.url, headers, signal);
    }
    if (response.status === 206) {
      const range = response.headers.get('content-range');
      if (!offset || range?.toLowerCase() !== `bytes ${offset}-${installer.size - 1}/${installer.size}`) {
        await response.body?.cancel();
        await rm(partPath, { force: true });
        throw new Error('更新服务器返回的 Content-Range 与请求的下载范围不符');
      }
    } else if (response.status === 200) {
      offset = 0; // Servers without Range support return the complete installer.
    } else {
      await response.body?.cancel();
      throw new Error(`下载更新包失败（HTTP ${response.status}）`);
    }
    if (!response.body) throw new Error('更新服务器未返回下载流');

    let received = offset;
    let oversized = false;
    let lastReport = 0;
    const report = () => {
      const percent = Math.min(99, Math.floor(100 * received / installer.size));
      this.updateState({ downloadedBytes: received, totalBytes: installer.size, percent, message: `正在下载（${percent}%）…` });
    };
    report();
    const writer = createWriteStream(partPath, { flags: offset ? 'a' : 'w', mode: 0o600 });
    const writerClosed = new Promise(resolve => writer.once('close', resolve));
    try {
      await pipeline(response.body, async function* countBytes(source) {
        for await (const chunk of source) {
          received += chunk.length;
          if (received > installer.size) {
            oversized = true;
            throw new Error('安装包超过更新清单指定的大小');
          }
          const now = Date.now();
          if (now - lastReport >= PROGRESS_THROTTLE_MS) {
            report();
            lastReport = now;
          }
          yield chunk;
        }
      }, writer, { signal });
    } catch (error) {
      // A failing first chunk can reject the pipeline while the file is still
      // opening. Finish closing it before deleting it or allowing a retry.
      writer.destroy();
      await writerClosed;
      // Keep interrupted transfers resumable. A stream exceeding its declared
      // size can never match the manifest and must be discarded.
      if (oversized) await rm(partPath, { force: true });
      throw error;
    }
  }

  cancelDownload() {
    if (this.state.phase === 'downloading') this.operation?.abort();
    return this.state;
  }

  async installDownloadedUpdate({ stopService, quitApp, installerArgs = ['--updated'] }) {
    if (this.operation || this.state.phase !== 'ready' || !this.activeManifest || !this.downloadedPath) {
      throw new Error('尚未准备好可安装的新版本');
    }
    if (this.platform !== 'win32') throw new Error('当前仅支持在 Windows 上自动启动安装包');
    const installerPath = this.downloadedPath;
    const installer = this.activeManifest.installer;
    const reverify = async () => {
      try {
        await verifyInstaller(installerPath, installer);
      } catch (error) {
        this.downloadedPath = undefined;
        try {
          await rm(installerPath, { force: true });
        } finally {
          this.updateState({ phase: 'available', message: '本地缓存的安装包无法验证，请重新下载', error: error.message });
        }
        throw error;
      }
    };
    this.updateState({ phase: 'installing', message: '正在校验安装包并安全停止本地服务和数据库…', error: undefined });
    await reverify();
    try {
      await stopService();
    } catch (error) {
      const message = `停止服务失败，已中止安装：${error.message}`;
      this.updateState({ phase: 'ready', message, error: message });
      throw new Error(message, { cause: error });
    }

    // Shutdown can take several seconds. A cache file replaced during that
    // interval must not be passed to the OS as an executable.
    await reverify();
    try {
      // Run from the updates folder, never from $INSTDIR, so the installer
      // itself does not hold an open working-directory handle on the old app.
      const child = this.spawnImpl(installerPath, installerArgs, {
        cwd: dirname(installerPath), detached: true, stdio: 'ignore', windowsHide: false, shell: false,
      });
      if (child.once) {
        await new Promise((resolve, reject) => {
          child.once('error', reject);
          child.once('spawn', resolve);
        });
      }
      child.unref();
    } catch (error) {
      const message = `启动安装包失败：${error.message}`;
      this.updateState({ phase: 'ready', message, error: message });
      throw new Error(message, { cause: error });
    }
    quitApp();
    return this.state;
  }
}
