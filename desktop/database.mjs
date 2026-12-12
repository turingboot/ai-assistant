import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { availablePort, run } from './process.mjs';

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
    await mkdir(this.dataDir, { recursive: true });
    await mkdir(join(this.dataDir, 'logs'), { recursive: true });
    const exists = await stat(join(this.cluster, 'PG_VERSION')).then(() => true, error => {
      if (error.code === 'ENOENT') return false; throw error;
    });
    if (!exists) {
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
    const major = (await readFile(join(this.cluster, 'PG_VERSION'), 'utf8')).trim();
    const binaryVersion = await this.execute(this.bin('postgres'), ['--version'], this.options());
    if (!binaryVersion.match(new RegExp(`\\b${major}\\.`))) throw new Error('数据库主版本不匹配；请先迁移数据库，原数据已保留');

    // A previous abrupt app exit can leave our private cluster running.
    // pg_ctl validates postmaster.pid; do not kill a process by a stale PID ourselves.
    let running = false;
    try { await this.execute(this.bin('pg_ctl'), ['status', '-D', this.cluster], this.options()); running = true; }
    catch { /* stopped or crashed; pg_ctl start performs recovery */ }
    if (running) {
      const pidFile = (await readFile(join(this.cluster, 'postmaster.pid'), 'utf8')).split(/\r?\n/);
      this.port = Number(pidFile[3]);
      if (!Number.isInteger(this.port) || this.port < 1 || this.port > 65535) throw new Error('数据库端口状态无效');
    } else {
      this.port = await availablePort();
      await this.execute(this.bin('pg_ctl'), ['start', '-D', this.cluster, '-l', join(this.dataDir, 'logs', 'postgres.log'), '-w', '-t', '60', '-o', `-h 127.0.0.1 -p ${this.port}`], this.options());
      this.owned = true;
    }
    // Authenticate and verify this is our cluster before treating it as owned.
    const reportedDir = await this.execute(this.bin('psql'), ['-h', '127.0.0.1', '-p', String(this.port), '-U', 'assistant', '-d', 'postgres', '-Atc', 'SHOW data_directory'], this.options());
    const normalize = path => path.trim().replaceAll('\\', '/').toLowerCase();
    if (normalize(reportedDir) !== normalize(this.cluster)) throw new Error('数据库身份校验失败');
    this.owned = true;
    const args = ['-h', '127.0.0.1', '-p', String(this.port), '-U', 'assistant', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'];
    const vector = await this.execute(this.bin('psql'), [...args, '-Atc', "SELECT 1 FROM pg_available_extensions WHERE name='vector'"], this.options());
    if (vector.trim() !== '1') throw new Error('本地 PostgreSQL 缺少 pgvector 向量扩展，请补齐数据库运行环境后重试；现有数据已保留');
    // Reuse the existence check to distinguish a new cluster or a recreated database
    // from an existing installation whose owner intentionally removed all products.
    const identify = async () => (await this.execute(this.bin('psql'), [...args, '-X', '-Atc',
      "SELECT (pg_control_system()).system_identifier, oid FROM pg_database WHERE datname='ai_assistant'",
    ], this.options())).trim();
    this.identity = await identify();
    if (!this.identity) {
      await this.execute(this.bin('psql'), [...args, '-c', 'CREATE DATABASE ai_assistant'], this.options());
      this.identity = await identify();
    }
    if (!/^\d+\|\d+$/.test(this.identity)) throw new Error('无法确认本地数据库标识，请检查数据库日志');
    return `postgresql://assistant:${this.password}@127.0.0.1:${this.port}/ai_assistant`;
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
