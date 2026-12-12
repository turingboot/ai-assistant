import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync } from 'node:fs';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { backendEnv } from './config.mjs';
import { PrivateDatabase } from './database.mjs';
import { availablePort, run, stopChild } from './process.mjs';
import { assertBackendDependencies } from './dependencies.mjs';
import { resolveChrome } from './browser.mjs';

const channelMessages = {
  starting: '正在启动 WhatsApp 浏览器，请稍候。',
  qr_required: '请在手机 WhatsApp 的“已关联设备”中选择“关联设备”，对准电脑上的二维码扫码登录。',
  authenticated: 'WhatsApp 已登录，正在同步消息，请保持浏览器打开。',
  initializing: 'WhatsApp 正在初始化消息收发，请稍候。',
  connected: '请保持 WhatsApp 窗口打开，前往管理后台查看客户会话。',
  disconnected: '请检查网络后重启服务。如果出现二维码，请用手机重新扫码。',
  auth_failure: '请重启服务后重新扫码，确认手机上的关联设备授权。',
  failed: '请查看后台日志，检查网络和浏览器后重启服务。',
  stopped: 'WhatsApp 已停止，请重启服务以重新连接。',
};

function safeMessage(error, config) {
  let message = String(error?.message ?? error);
  const secrets = [config?.dbPassword, config?.apiKey, config?.adminPassword, config?.verifyToken];
  for (const [name, value] of Object.entries(config?.runtimeEnv ?? {})) {
    if (/_(?:API_KEY|SECRET_KEY|PASSWORD)$/u.test(name)) secrets.push(value);
  }
  for (const secret of secrets.filter(Boolean).sort((a, b) => b.length - a.length)) {
    message = message.replaceAll(secret, '[redacted]');
  }
  return message.slice(0, 1500);
}

export class DesktopService {
  constructor(paths, onStatus = () => {}, databaseFactory = options => new PrivateDatabase(options)) {
    this.paths = paths;
    this.onStatus = onStatus;
    this.databaseFactory = databaseFactory;
    this.state = { phase: 'stopped', message: '服务尚未启动', whatsapp: 'stopped', database: 'stopped' };
    this.pollSequence = 0;
    this.pollFailures = 0;
  }
  update(changes) { this.state = { ...this.state, ...changes }; this.onStatus(this.state); }
  cancelBrowserDownload() { this.browserController?.abort(); }
  async start(config) {
    if (this.child && this.state.phase === 'running') return;
    // A crashed backend or a failed shutdown can leave an owned database.
    // Release it before replacing the only handle that can stop it.
    if (this.child || this.database) await this.stop();
    this.config = config;
    const paths = this.paths;
    this.update({ phase: 'starting', message: '正在检查运行环境…', whatsapp: 'starting', url: undefined });
    try {
      for (const file of [paths.node, join(paths.backendDir, 'src', 'index.js'), join(paths.backendDir, 'db', 'seed-data.sql')]) {
        if (!existsSync(file)) throw new Error('运行环境不完整，请重新安装应用（数据目录会保留）');
      }
      // Resolve Chrome before starting PostgreSQL so a first-run download
      // never leaves the database idling or requires a shutdown on cancel.
      const controller = new AbortController();
      this.browserController = controller;
      let chrome;
      try {
        await Promise.all([
          assertBackendDependencies(paths.backendDir),
          mkdir(join(paths.dataDir, 'logs'), { recursive: true }),
        ]);
        chrome = await resolveChrome(paths, message => this.update({ message, preparingBrowser: true }), controller.signal);
        controller.signal.throwIfAborted();
      } catch (error) {
        if (!controller.signal.aborted) throw error;
        this.update({ phase: 'stopped', message: '已取消准备浏览器。重新启动服务可重试。', whatsapp: 'stopped', preparingBrowser: false });
        return;
      } finally {
        this.browserController = undefined;
      }
      this.database = this.databaseFactory({ dataDir: paths.dataDir, pgDir: paths.pgDir, password: config.dbPassword });
      this.update({ database: 'starting', message: '正在启动本地数据库…', preparingBrowser: false });
      const databaseUrl = await this.database.start();
      this.update({ database: 'running', message: '本地数据库已启动，正在准备后台…' });
      const port = await availablePort();
      const env = backendEnv(config, { ...paths, chrome }, databaseUrl, port);
      // The backend runs schema migrations on every launch. Only the initial data
      // import needs the extra Node process. Mark success after its transaction commits.
      const marker = join(paths.dataDir, 'seed-complete');
      const seeded = await readFile(marker, 'utf8').catch(error => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (!seeded || seeded !== this.database.identity) {
        this.update({ message: '正在检查数据并导入初始资料，首次启动可能需要几分钟…' });
        await run(paths.node, [join(paths.backendDir, 'scripts', 'load-seed.js')], { cwd: paths.dataDir, env, timeout: 600000 });
        await writeFile(`${marker}.tmp`, this.database.identity, { mode: 0o600 });
        await rename(`${marker}.tmp`, marker);
      }
      this.update({ message: '正在启动 AI 后台…' });
      const logfile = join(paths.dataDir, 'logs', 'backend.log');
      if (await stat(logfile).then(value => value.size > 5 * 1024 * 1024, () => false)) {
        await rename(logfile, `${logfile}.previous`);
      }
      const fd = openSync(logfile, 'a', 0o600);
      let child;
      try {
        child = spawn(paths.node, [join(paths.backendDir, 'src', 'index.js')], {
          cwd: paths.dataDir, env, windowsHide: true, shell: false, stdio: ['ignore', fd, fd, 'ipc'],
        });
      } finally { closeSync(fd); }
      this.child = child;
      // Observe exit before waiting for ready, including an exit in the same tick.
      child.once('exit', () => {
        if (this.child !== child) return;
        this.child = undefined;
        this.origin = undefined;
        this.stopPolling();
        if (this.state.phase === 'running') {
          this.update({ phase: 'failed', message: '后台意外退出，请查看日志后重新启动', whatsapp: 'stopped', url: undefined });
        }
      });
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => finish(new Error('后台启动超时，请查看日志')), 90000);
        const onError = () => finish(new Error('无法启动后台进程，请查看日志'));
        const onExit = () => finish(new Error('后台在启动时退出，请查看日志'));
        const onMessage = message => { if (message?.type === 'ready' && message.port === port) finish(); };
        function finish(error) {
          clearTimeout(timer);
          child.off('error', onError); child.off('exit', onExit); child.off('message', onMessage);
          error ? reject(error) : resolve();
        }
        child.once('error', onError); child.once('exit', onExit); child.on('message', onMessage);
      });
      if (this.child !== child) throw new Error('后台在启动时退出，请查看日志');
      this.origin = `http://127.0.0.1:${port}`;
      this.update({ phase: 'running', message: channelMessages.starting, url: `${this.origin}/admin` });
      this.startPolling();
      await this.pollChannels();
    } catch (error) {
      let message = safeMessage(error, config);
      if (this.child || this.database) {
        try { await this.stop(); }
        catch (cleanupError) { message += `。${cleanupError.message}`; }
      }
      this.update({ phase: 'failed', message, whatsapp: 'stopped', url: undefined, preparingBrowser: false });
      throw new Error(message);
    }
  }
  authorization() { return `Basic ${Buffer.from(`${this.config.adminUsername}:${this.config.adminPassword}`).toString('base64')}`; }
  stopPolling() {
    clearInterval(this.poller);
    this.poller = undefined;
    this.pollSequence++;
    this.pollFailures = 0;
  }
  startPolling() {
    this.stopPolling();
    this.poller = setInterval(() => { void this.pollChannels(); }, 3000);
    this.poller.unref();
  }
  async pollChannels() {
    const child = this.child;
    if (!child || this.state.phase !== 'running') return;
    // A failed stop can resume polling the very same child. Ignore results
    // from before that stop and overlapping requests that finish out of order.
    const sequence = ++this.pollSequence;
    const current = () => sequence === this.pollSequence && this.child === child && this.state.phase === 'running';
    try {
      const response = await fetch(`${this.origin}/admin/api/channels`, { headers: { authorization: this.authorization() }, signal: AbortSignal.timeout(2500) });
      if (!response.ok) throw new Error('status unavailable');
      const { channels } = await response.json();
      if (!current()) return;
      const whatsapp = channels.find(value => value.channel === 'whatsapp-web')?.state;
      if (typeof whatsapp !== 'string' || !Object.hasOwn(channelMessages, whatsapp)) throw new Error('invalid WhatsApp status');
      this.pollFailures = 0;
      if (whatsapp !== this.state.whatsapp || this.state.message !== channelMessages[whatsapp]) {
        this.update({ whatsapp, message: channelMessages[whatsapp] });
      }
    } catch {
      if (current() && ++this.pollFailures === 3) {
        this.update({ whatsapp: 'unknown', message: '连续三次无法读取 WhatsApp 状态，请查看后台日志或重启服务。' });
      }
    }
  }
  async stop(options) {
    this.stopPolling();
    this.update({ phase: 'stopping', message: '正在停止服务…', url: undefined });
    const child = this.child;
    try {
      // The backend's shutdown IPC closes WhatsApp Chrome and its database pool.
      // Wait for that acknowledgement (a clean exit) before stopping PostgreSQL for an upgrade.
      if (child) await stopChild(child, options);
      this.child = undefined;
      this.origin = undefined;
      if (this.database) {
        this.update({ database: 'stopping', whatsapp: 'stopped', message: '正在停止本地数据库…' });
        await this.database.stop();
        this.database = undefined;
      }
    } catch (error) {
      if (child && (child.exitCode !== null || child.signalCode !== null)) {
        this.child = undefined;
        this.origin = undefined;
      }
      const message = `停止服务失败：${safeMessage(error, this.config)}`;
      if (this.child && this.origin) {
        this.update({ phase: 'running', message, url: `${this.origin}/admin` });
        this.startPolling();
      } else {
        const database = this.state.database === 'stopping' ? 'unknown' : this.state.database;
        this.update({ phase: 'failed', message, database, whatsapp: 'stopped' });
      }
      throw new Error(message);
    }
    this.update({ phase: 'stopped', message: '服务已停止，数据和登录状态已保留', whatsapp: 'stopped', database: 'stopped' });
  }
}
