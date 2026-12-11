import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync } from 'node:fs';
import { mkdir, rename, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { backendEnv } from './config.mjs';
import { PrivateDatabase } from './database.mjs';
import { availablePort, run, stopChild } from './process.mjs';
import { assertBackendDependencies } from './dependencies.mjs';

export class DesktopService {
  constructor(paths, onStatus = () => {}, databaseFactory = options => new PrivateDatabase(options)) {
    this.paths = paths;
    this.onStatus = onStatus;
    this.databaseFactory = databaseFactory;
    this.state = { phase: 'stopped', message: '服务尚未启动', whatsapp: 'stopped' };
  }
  update(changes) { this.state = { ...this.state, ...changes }; this.onStatus(this.state); }
  async start(config) {
    if (this.child) return;
    this.config = config;
    const paths = this.paths;
    this.update({ phase: 'starting', message: '正在检查运行环境…', whatsapp: 'starting', url: undefined });
    try {
      for (const file of [paths.node, paths.chrome, join(paths.backendDir, 'src', 'index.js'), join(paths.backendDir, 'db', 'seed-data.sql')]) {
        if (!existsSync(file)) throw new Error('运行环境不完整，请重新安装应用（数据目录会保留）');
      }
      await assertBackendDependencies(paths.backendDir);
      await mkdir(join(paths.dataDir, 'logs'), { recursive: true });
      this.database = this.databaseFactory({ dataDir: paths.dataDir, pgDir: paths.pgDir, password: config.dbPassword });
      this.update({ message: '正在启动本地数据库…' });
      const databaseUrl = await this.database.start();
      const port = await availablePort();
      const env = backendEnv(config, paths, databaseUrl, port);
      this.update({ message: '正在检查数据并导入初始资料，首次启动可能需要几分钟…' });
      await run(paths.node, [join(paths.backendDir, 'scripts', 'load-seed.js')], { cwd: paths.dataDir, env, timeout: 600000 });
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
      child.once('exit', () => {
        if (this.child !== child || this.state.phase === 'stopping') return;
        this.child = undefined;
        clearInterval(this.poller);
        this.update({ phase: 'failed', message: '后台意外退出，请查看日志后重新启动', whatsapp: 'stopped', url: undefined });
        // Keep the private database for the next start or normal app shutdown.
      });
      this.origin = `http://127.0.0.1:${port}`;
      this.update({ phase: 'running', message: '后台已启动，请在 WhatsApp 窗口扫码登录', url: `${this.origin}/admin` });
      this.poller = setInterval(() => { void this.pollChannels(); }, 3000);
      this.poller.unref();
      await this.pollChannels();
    } catch (error) {
      await this.stop().catch(() => {});
      // Do not send command output/connection strings to the renderer.
      const text = String(error.message).replaceAll(config.dbPassword, '[redacted]').replaceAll(config.apiKey || '\0', '[redacted]');
      this.update({ phase: 'failed', message: text.slice(0, 1500), whatsapp: 'stopped' });
      throw new Error(this.state.message);
    }
  }
  authorization() { return `Basic ${Buffer.from(`${this.config.adminUsername}:${this.config.adminPassword}`).toString('base64')}`; }
  async pollChannels() {
    const child = this.child;
    if (!child || this.state.phase !== 'running') return;
    try {
      const response = await fetch(`${this.origin}/admin/api/channels`, { headers: { authorization: this.authorization() }, signal: AbortSignal.timeout(2500) });
      if (!response.ok) throw new Error('status unavailable');
      const { channels } = await response.json();
      if (this.child !== child || this.state.phase !== 'running') return;
      const channel = channels.find(value => value.channel === 'whatsapp-web');
      this.update({ whatsapp: channel?.state || 'starting', message: channel?.state === 'connected' ? '运行中，WhatsApp 已连接' : '后台运行中，请查看 WhatsApp 连接状态' });
    } catch {
      if (this.child === child && this.state.phase === 'running') this.update({ whatsapp: 'unknown', message: '暂时无法读取连接状态，可查看日志或重启服务' });
    }
  }
  async stop(options) {
    clearInterval(this.poller);
    this.update({ phase: 'stopping', message: '正在停止服务…', url: undefined });
    const child = this.child;
    try {
      // The backend's shutdown IPC closes WhatsApp Chrome and its database pool.
      // Wait for that acknowledgement (a clean exit) before stopping PostgreSQL for an upgrade.
      await stopChild(child, options);
      this.child = undefined;
      await this.database?.stop();
    } catch (error) {
      if (child && (child.exitCode !== null || child.signalCode !== null)) this.child = undefined;
      this.update({ phase: this.child ? 'running' : 'failed', message: `停止服务失败：${error.message}`, whatsapp: 'unknown' });
      throw error;
    }
    this.origin = undefined;
    this.update({ phase: 'stopped', message: '服务已停止，数据和登录状态已保留', whatsapp: 'stopped' });
  }
}
