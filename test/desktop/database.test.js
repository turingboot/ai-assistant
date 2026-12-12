import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { PrivateDatabase } from '../../desktop/database.mjs';
const directories = [];
afterEach(async () => { for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true }); });
async function fixture({ initFails = false, existing = false, version = '16.15', wrongCluster = false, missingVector = false } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'assistant-pg-test-')); directories.push(dataDir);
  const calls = [];
  let running = false;
  if (existing) { await mkdir(join(dataDir, 'postgres')); await writeFile(join(dataDir, 'postgres/PG_VERSION'), '16'); await writeFile(join(dataDir, 'postgres/sentinel'), 'keep me'); }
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
      if (args[0] === 'status' && !running) throw new Error('not running');
      if (args[0] === 'start') running = true;
      if (args[0] === 'stop') running = false;
    }
    if (command === 'psql') {
      if (args.at(-1) === 'SHOW data_directory') return wrongCluster ? '/another/cluster' : join(dataDir, 'postgres');
      if (args.at(-1).includes('pg_available_extensions')) return missingVector ? '' : '1';
      if (args.at(-1).includes('pg_control_system()')) return '7398765432109876543|16400';
      if (args.at(-1).startsWith('SELECT 1')) return '1';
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
    expect(calls.find(call => call.command === 'initdb').args).toContain('--auth=scram-sha-256');
    await expect(readFile(join(dataDir, 'initdb-password.tmp'))).rejects.toMatchObject({ code: 'ENOENT' });
    await db.stop(); expect(calls.at(-1).args[0]).toBe('stop');
  });
  it('preserves existing data and does not run initdb during upgrades', async () => {
    const { db, calls, dataDir } = await fixture({ existing: true });
    await db.start(); await db.stop();
    expect(calls.some(call => call.command === 'initdb')).toBe(false);
    expect(await readFile(join(dataDir, 'postgres/sentinel'), 'utf8')).toBe('keep me');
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
});
