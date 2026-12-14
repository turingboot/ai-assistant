import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { availablePort, run } from './process.mjs';

// JSON keeps arbitrary data paths intact. PostgreSQL system identifiers exceed
// JS's safe integer range, so preserve both parts of the seed identity as text.
const inspectCluster = `SELECT json_build_object(
  'directory', current_setting('data_directory'),
  'vector', EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector'),
  'system', (pg_control_system()).system_identifier::text,
  'oid', (SELECT oid::text FROM pg_database WHERE datname = 'ai_assistant')
)`;

function normalizeDirectory(path) {
  return process.platform === 'win32' ? path.replaceAll('\\', '/').toLowerCase() : path;
}

async function exists(path) {
  try { await stat(path); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

export class PrivateDatabase {
  constructor({ dataDir, pgDir, password, execute = run }) {
    this.dataDir = dataDir;
    this.cluster = join(dataDir, 'postgres');
    this.pgDir = pgDir;
    this.password = password;
    this.execute = execute;
    this.owned = false;
  }
  bin(name) { return join(this.pgDir, 'bin', name + (process.platform === 'win32' ? '.exe' : '')); }
  options() { return { cwd: this.dataDir, env: { ...process.env, PGPASSWORD: this.password }, timeout: 120000 }; }
  async start() {
    this.identity = undefined;
    await mkdir(join(this.dataDir, 'logs'), { recursive: true });
    if (!await exists(join(this.cluster, 'PG_VERSION'))) {
      // An interrupted init only leaves .initializing; never delete the real cluster.
      const staging = join(this.dataDir, 'postgres.initializing');
      await rm(staging, { recursive: true, force: true });
      const pwfile = join(this.dataDir, 'initdb-password.tmp');
      try {
        await writeFile(pwfile, this.password, { mode: 0o600 });
        await this.execute(this.bin('initdb'), ['-D', staging, '-U', 'assistant', '--pwfile', pwfile, '--encoding=UTF8', '--locale=C', '--auth=scram-sha-256'], this.options());
        await rename(staging, this.cluster);
      } finally { await rm(pwfile, { force: true }); }
    }
    const [versionFile, binaryVersion] = await Promise.all([
      readFile(join(this.cluster, 'PG_VERSION'), 'utf8'),
      this.execute(this.bin('postgres'), ['--version'], this.options()),
    ]);
    const major = versionFile.trim();
    if (!/^\d+$/.test(major) || !binaryVersion.match(new RegExp(`\\b${major}\\.`))) throw new Error('数据库主版本不匹配；请先迁移数据库，原数据已保留');

    // A previous abrupt app exit can leave our private cluster running.
    // pg_ctl validates postmaster.pid; do not kill a process by a stale PID ourselves.
    const pidPath = join(this.cluster, 'postmaster.pid');
    let running = await exists(pidPath);
    if (running) {
      try { await this.execute(this.bin('pg_ctl'), ['status', '-D', this.cluster], this.options()); }
      catch (error) {
        if (error?.exitCode !== 3) throw error;
        running = false;
      }
    }
    if (running) {
      const pidFile = (await readFile(pidPath, 'utf8')).split(/\r?\n/);
      this.port = Number(pidFile[3]);
      if (!Number.isInteger(this.port) || this.port < 1 || this.port > 65535) throw new Error('数据库端口状态无效');
    } else {
      this.port = await availablePort();
      await this.execute(this.bin('pg_ctl'), ['start', '-D', this.cluster, '-l', join(this.dataDir, 'logs', 'postgres.log'), '-w', '-t', '60', '-o', `-h 127.0.0.1 -p ${this.port}`], this.options());
      // We launched this process ourselves and must clean up even if the probe fails.
      this.owned = true;
    }
    // Never adopt an existing server or issue writes before authentication
    // and verification of its actual data directory.
    let info = await this.#inspect();
    this.owned = true;
    if (info.oid === null) {
      const created = await this.#inspect({ create: true });
      if (created.system !== info.system || created.oid === null) throw new Error('无法确认本地数据库标识，请检查数据库日志');
      info = created;
    }
    this.identity = `${info.system}|${info.oid}`;
    return `postgresql://assistant:${this.password}@127.0.0.1:${this.port}/ai_assistant`;
  }
  async #inspect({ create = false } = {}) {
    const args = ['-X', '-q', '-A', '-t', '-w', '-h', '127.0.0.1', '-p', String(this.port), '-U', 'assistant', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'];
    // Separate -c commands keep CREATE DATABASE outside a transaction. Quiet
    // mode suppresses its command tag, leaving only the JSON query result.
    if (create) args.push('-c', 'CREATE DATABASE ai_assistant');
    const result = await this.execute(this.bin('psql'), [...args, '-c', inspectCluster], this.options());
    let info;
    try { info = JSON.parse(result); }
    catch { throw new Error('无法读取本地数据库状态，请检查数据库日志'); }
    if (typeof info?.directory !== 'string' || normalizeDirectory(info.directory) !== normalizeDirectory(this.cluster)) {
      throw new Error('数据库身份校验失败');
    }
    if (info.vector !== true) throw new Error('本地 PostgreSQL 缺少 pgvector 向量扩展，请补齐数据库运行环境后重试；现有数据已保留');
    const numericId = value => typeof value === 'string' && /^[1-9]\d*$/.test(value);
    if (!numericId(info.system) || (info.oid !== null && !numericId(info.oid))) throw new Error('无法确认本地数据库标识，请检查数据库日志');
    return info;
  }
  async stopIfRunning() {
    const pidPath = join(this.cluster, 'postmaster.pid');
    if (!await exists(pidPath)) return;
    try {
      await this.execute(this.bin('pg_ctl'), ['status', '-D', this.cluster], this.options());
    } catch (error) {
      if (error?.exitCode === 3) return;
      throw error;
    }
    this.owned = true;
    await this.stop();
  }
  async stop() {
    if (!this.owned) return;
    try {
      await this.execute(this.bin('pg_ctl'), ['stop', '-D', this.cluster, '-m', 'fast', '-w', '-t', '30'], this.options());
    } catch (stopError) {
      // A timed-out stop may have completed since. Only pg_ctl status code 3
      // confirms that this cluster is down. Preserve ownership on uncertainty.
      let stopped = false;
      try { await this.execute(this.bin('pg_ctl'), ['status', '-D', this.cluster], this.options()); }
      catch (statusError) { stopped = statusError?.exitCode === 3; }
      if (!stopped) throw stopError;
    }
    this.owned = false;
  }
}
