import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { PrivateDatabase } from '../../desktop/database.mjs';

// The database and all launchers below are synthetic. Never bind a real port.
vi.mock('../../desktop/process.mjs', async original => ({ ...await original(), availablePort: async () => 31417 }));

const directories = [];
afterEach(async () => { for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true }); });
async function fixture({
  initFails = false, existing = false, version = '16.15', wrongCluster = false, missingVector = false,
  running = false, hasDatabase = existing, authFails = false, statusError, probe,
} = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'assistant-pg-test-')); directories.push(dataDir);
  const calls = [];
  if (existing) { await mkdir(join(dataDir, 'postgres')); await writeFile(join(dataDir, 'postgres/PG_VERSION'), '16'); await writeFile(join(dataDir, 'postgres/sentinel'), 'keep me'); }
  if (running || statusError) await writeFile(join(dataDir, 'postgres/postmaster.pid'), '9999\ncluster\n123456\n32123\n');
  const execute = async (file, args, options) => {
    const command = basename(file).replace('.exe', ''); calls.push({ command, args, options });
    if (command === 'initdb') {
      expect(args.join(' ')).not.toContain('a-private-password');
      if (initFails) throw new Error('interrupted init');
      const staging = args[args.indexOf('-D') + 1]; await mkdir(staging, { recursive: true });
      await writeFile(join(staging, 'PG_VERSION'), '16');
    }
    if (command === 'postgres') return `postgres (PostgreSQL) ${version}`;
    if (command === 'pg_ctl') {
      if (args[0] === 'status' && statusError) throw statusError;
      if (args[0] === 'status' && !running) throw Object.assign(new Error('not running'), { exitCode: 3 });
      if (args[0] === 'start') running = true;
      if (args[0] === 'stop') running = false;
    }
    if (command === 'psql') {
      if (authFails) throw new Error('authentication failed');
      const sql = args.at(-1);
      expect(sql).toContain("current_setting('data_directory')");
      expect(sql).toContain('pg_available_extensions');
      expect(sql).toContain('pg_control_system()');
      expect(sql).toContain('system_identifier::text');
      expect(sql).toContain('pg_database');
      expect(sql).toContain("'ai_assistant'");
      expect(args).toContain('-X');
      expect(args).toContain('ON_ERROR_STOP=1');
      if (args.includes('CREATE DATABASE ai_assistant')) {
        expect(args).toContain('-q');
        expect(args.slice(-4)).toEqual(['-c', 'CREATE DATABASE ai_assistant', '-c', sql]);
        hasDatabase = true;
      }
      const info = {
        directory: wrongCluster ? '/another/cluster' : join(dataDir, 'postgres'), vector: !missingVector,
        system: '7398765432109876543', oid: hasDatabase ? '16400' : null,
      };
      return JSON.stringify(probe ? probe(info) : info) + '\n';
    }
    return '';
  };
  const db = new PrivateDatabase({ dataDir, pgDir: '/runtime/postgres', password: 'a-private-password', execute });
  return { db, calls, dataDir };
}
describe('private database lifecycle', () => {
  it('accepts a failed stop only when pg_ctl status confirms this cluster is no longer running', async () => {
    const { db } = await fixture();
    db.owned = true;
    db.execute = vi.fn().mockRejectedValueOnce(new Error('stop timed out'))
      .mockRejectedValueOnce(Object.assign(new Error('not running'), { exitCode: 3 }));
    await db.stop();
    expect(db.owned).toBe(false);
    expect(db.execute.mock.calls[1][1]).toEqual(['status', '-D', db.cluster]);
    await db.stop();
    expect(db.execute).toHaveBeenCalledTimes(2);
  });
  it.each([0, 1, 4, undefined, '3'])('keeps the original stop error and ownership when status returns %s', async exitCode => {
    const { db } = await fixture();
    db.owned = true;
    const stopError = new Error('stop timed out');
    db.execute = vi.fn().mockRejectedValueOnce(stopError);
    if (exitCode === 0) db.execute.mockResolvedValueOnce('running');
    else db.execute.mockRejectedValueOnce(Object.assign(new Error('unknown status'), { exitCode }));
    await expect(db.stop()).rejects.toBe(stopError);
    expect(db.owned).toBe(true);
    expect(db.execute).toHaveBeenCalledTimes(2);
  });
  it('reports a missing vector runtime before seed import and allows safe shutdown', async () => {
    const { db, calls, dataDir } = await fixture({ existing: true, missingVector: true });
    await expect(db.start()).rejects.toThrow('缺少 pgvector');
    await db.stop();
    expect(calls.at(-1).args[0]).toBe('stop');
    expect(await readFile(join(dataDir, 'postgres/sentinel'), 'utf8')).toBe('keep me');
  });
  it('initializes with SCRAM and a temporary password file then removes it', async () => {
    const { db, calls, dataDir } = await fixture();
    const url = new URL(await db.start()); expect(url.hostname).toBe('127.0.0.1');
    expect(db.identity).toBe('7398765432109876543|16400');
    expect(calls.map(call => call.command)).toEqual(['initdb', 'postgres', 'pg_ctl', 'psql', 'psql']);
    expect(calls[2].args[0]).toBe('start');
    expect(calls[3].args).not.toContain('CREATE DATABASE ai_assistant');
    expect(calls[4].args).toContain('CREATE DATABASE ai_assistant');
    expect(calls.find(call => call.command === 'initdb').args).toContain('--auth=scram-sha-256');
    await expect(readFile(join(dataDir, 'initdb-password.tmp'))).rejects.toMatchObject({ code: 'ENOENT' });
    await db.stop(); expect(calls.at(-1).args[0]).toBe('stop');
  });
  it('preserves existing data and does not run initdb during upgrades', async () => {
    const { db, calls, dataDir } = await fixture({ existing: true });
    await db.start();
    expect(calls.map(call => call.command)).toEqual(['postgres', 'pg_ctl', 'psql']);
    expect(calls[1].args[0]).toBe('start');
    expect(calls[2].args).not.toContain('CREATE DATABASE ai_assistant');
    expect(db.identity).toBe('7398765432109876543|16400');
    await db.stop();
    expect(await readFile(join(dataDir, 'postgres/sentinel'), 'utf8')).toBe('keep me');
  });
  it('authenticates and verifies a running cluster with one read-only psql call before adopting it', async () => {
    const { db, calls } = await fixture({ existing: true, running: true });
    await db.start();
    expect(calls.map(call => call.command)).toEqual(['postgres', 'pg_ctl', 'psql']);
    expect(calls[1].args[0]).toBe('status');
    expect(calls[2].args).toContain('32123');
    expect(calls[2].args).not.toContain('CREATE DATABASE ai_assistant');
    expect(db.owned).toBe(true);
    expect(db.identity).toBe('7398765432109876543|16400');
    await db.stop();
  });
  it.each([
    ['authentication failure', { authFails: true }, 'authentication failed'],
    ['different directory', { wrongCluster: true }, '身份校验失败'],
    ['missing vector', { missingVector: true }, '缺少 pgvector'],
    ['invalid system id', { probe: info => ({ ...info, system: 1234 }) }, '数据库标识'],
    ['missing oid', { probe: info => ({ ...info, oid: undefined }) }, '数据库标识'],
    ['invalid oid', { probe: info => ({ ...info, oid: 'oops' }) }, '数据库标识'],
  ])('never creates a database or stops an unverified server on %s', async (_label, overrides, expected) => {
    const { db, calls } = await fixture({ existing: true, running: true, hasDatabase: false, ...overrides });
    await expect(db.start()).rejects.toThrow(expected);
    await db.stop();
    expect(db.owned).toBe(false);
    expect(calls.map(call => call.command)).toEqual(['postgres', 'pg_ctl', 'psql']);
    expect(calls[2].args).not.toContain('CREATE DATABASE ai_assistant');
  });
  it('requires the same system and a valid oid after creation', async () => {
    const { db, calls } = await fixture({ probe: info => info.oid ? { ...info, system: '9876543210' } : info });
    await expect(db.start()).rejects.toThrow('数据库标识');
    expect(db.identity).toBeUndefined();
    expect(calls.filter(call => call.args.includes('CREATE DATABASE ai_assistant'))).toHaveLength(1);
    await db.stop();
  });
  it('does not start another server if the existing PID cannot be checked', async () => {
    const statusError = Object.assign(new Error('status unknown'), { exitCode: 4 });
    const { db, calls } = await fixture({ existing: true, statusError });
    await expect(db.start()).rejects.toBe(statusError);
    expect(calls.map(call => call.command)).toEqual(['postgres', 'pg_ctl']);
  });
  it('lets pg_ctl recover from a stale pid file only after confirming no server is running', async () => {
    const statusError = Object.assign(new Error('no server running'), { exitCode: 3 });
    const { db, calls } = await fixture({ existing: true, statusError });
    await db.start();
    expect(calls.filter(call => call.command === 'pg_ctl').map(call => call.args[0])).toEqual(['status', 'start']);
    expect(calls.filter(call => call.command === 'psql')).toHaveLength(1);
    await db.stop();
  });
  it('does not touch a cluster with an incompatible major version', async () => {
    const { db, calls, dataDir } = await fixture({ existing: true, version: '17.1' });
    await expect(db.start()).rejects.toThrow('主版本不匹配'); await db.stop();
    expect(calls.some(call => call.command === 'pg_ctl')).toBe(false);
    expect(await readFile(join(dataDir, 'postgres/sentinel'), 'utf8')).toBe('keep me');
  });
  it('cleans temporary credentials even when initialization fails', async () => {
    const { db, dataDir } = await fixture({ initFails: true });
    await expect(db.start()).rejects.toThrow('interrupted init');
    await expect(readFile(join(dataDir, 'initdb-password.tmp'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(join(dataDir, 'postgres/PG_VERSION'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('stops a running residual cluster during update cleanup and ignores stale pid files', async () => {
    const running = await fixture({ existing: true, running: true });
    await running.db.stopIfRunning();
    expect(running.calls.map(call => call.args[0])).toEqual(['status', 'stop']);

    const stale = await fixture({ existing: true, statusError: Object.assign(new Error('not running'), { exitCode: 3 }) });
    await stale.db.stopIfRunning();
    expect(stale.calls.map(call => call.args[0])).toEqual(['status']);
  });
});
