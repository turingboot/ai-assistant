import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { availablePort, run, stopChild } from '../../desktop/process.mjs';
import { DesktopService } from '../../desktop/service.mjs';
import { resolveChrome } from '../../desktop/browser.mjs';

vi.mock('../../desktop/browser.mjs', async original => ({ resolveChrome: vi.fn((await original()).resolveChrome) }));
vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
vi.mock('../../desktop/process.mjs', () => ({ availablePort: vi.fn(), run: vi.fn(), stopChild: vi.fn() }));

const config = {
  dbPassword: 'private-db-test', apiKey: 'private-api-test', adminUsername: 'test', adminPassword: 'private-admin-test',
  model: 'test', baseUrl: 'https://example.invalid/v1', shopName: 'test',
};
const response = state => ({ ok: true, json: async () => ({ channels: [{ channel: 'whatsapp-web', state }] }) });
function exit(child, code) {
  child.exitCode = code;
  child.emit('exit', code);
}
function fakeChild() {
  const child = Object.assign(new EventEmitter(), { pid: 123, exitCode: null, signalCode: null });
  queueMicrotask(() => child.emit('message', { type: 'ready', port: 31777 }));
  return child;
}

let paths, history, database, factory, service;
beforeEach(async () => {
  vi.useFakeTimers();
  const dataDir = await mkdtemp(join(tmpdir(), 'desktop-service-'));
  const backendDir = join(dataDir, 'backend');
  paths = { dataDir, backendDir, node: join(dataDir, 'node'), chrome: join(dataDir, 'chrome'), pgDir: join(dataDir, 'pg') };
  await mkdir(join(backendDir, 'src'), { recursive: true });
  await mkdir(join(backendDir, 'db'), { recursive: true });
  await writeFile(join(backendDir, 'package.json'), '{}');
  for (const file of [paths.node, paths.chrome, join(backendDir, 'src/index.js'), join(backendDir, 'db/seed-data.sql')]) {
    await writeFile(file, 'test');
  }
  spawn.mockImplementation(fakeChild);
  availablePort.mockResolvedValue(31777);
  run.mockResolvedValue('');
  stopChild.mockImplementation(async child => { if (child) exit(child, 0); });
  vi.stubGlobal('fetch', vi.fn(async () => response('connected')));
  database = { identity: '1000|16384', start: vi.fn().mockResolvedValue('postgresql://example.invalid/test'), stop: vi.fn().mockResolvedValue() };
  factory = vi.fn(() => database);
  history = [];
  service = new DesktopService(paths, state => history.push(state), factory);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  await rm(paths.dataDir, { recursive: true, force: true });
});

describe('desktop service lifecycle', () => {
  it('cancels a first-run browser download before touching the database and can retry', async () => {
    const ready = Promise.withResolvers();
    resolveChrome.mockImplementationOnce((_paths, report, signal) => {
      report('下载中 32%');
      ready.resolve();
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    });
    const launching = service.start(config);
    await ready.promise;
    expect(service.state).toMatchObject({ phase: 'starting', preparingBrowser: true, message: '下载中 32%' });
    service.cancelBrowserDownload();
    await launching;
    expect(service.state).toMatchObject({ phase: 'stopped', preparingBrowser: false });
    expect(factory).not.toHaveBeenCalled();
    resolveChrome.mockResolvedValueOnce('/system/Google Chrome/chrome.exe');
    await service.start(config);
    expect(spawn.mock.calls[0][2].env.WHATSAPP_WEB_EXECUTABLE_PATH).toBe('/system/Google Chrome/chrome.exe');
    await service.stop();
  });

  it('does not start PostgreSQL or the backend when browser verification fails', async () => {
    resolveChrome.mockRejectedValueOnce(new Error('Chrome 校验失败'));
    await expect(service.start(config)).rejects.toThrow('Chrome 校验失败');
    expect(service.state).toMatchObject({ phase: 'failed', preparingBrowser: false, database: 'stopped' });
    expect(factory).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it('retries interrupted imports, skips subsequent boots and initializes a replacement database', async () => {
    run.mockRejectedValueOnce(new Error('interrupted seed'));
    await expect(service.start(config)).rejects.toThrow('interrupted seed');
    await service.start(config);
    expect(run).toHaveBeenCalledTimes(2);
    await service.stop();
    const restarted = new DesktopService(paths, undefined, factory);
    await restarted.start(config);
    expect(run).toHaveBeenCalledTimes(2);
    await restarted.stop();
    for (const identity of ['1000|16666', '2000|16666']) {
      database.identity = identity;
      await restarted.start(config);
      await restarted.stop();
    }
    expect(run).toHaveBeenCalledTimes(4);
  });

  it('reports database transitions, keeps the backend dependency check, and releases the handle after stop', async () => {
    expect(service.state.database).toBe('stopped');
    await writeFile(join(paths.backendDir, 'package.json'), JSON.stringify({ dependencies: { missing: '1' } }));
    await expect(service.start(config)).rejects.toThrow('后台运行依赖缺失');
    expect(factory).not.toHaveBeenCalled();
    await writeFile(join(paths.backendDir, 'package.json'), '{}');
    await service.start(config);
    expect(service.state).toMatchObject({ phase: 'running', database: 'running', whatsapp: 'connected', url: 'http://127.0.0.1:31777/admin' });
    await service.stop();
    expect([...new Set(history.map(state => state.database))]).toEqual(['stopped', 'starting', 'running', 'stopping']);
    expect(service.state).toMatchObject({ phase: 'stopped', database: 'stopped', whatsapp: 'stopped' });
    expect(service.state.url).toBeUndefined();
    expect(service.database).toBeUndefined();
    expect(database.stop).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('restores admin access and polling when graceful shutdown fails with the same child alive', async () => {
    await service.start(config);
    const before = service.state;
    const old = Promise.withResolvers();
    fetch.mockReturnValueOnce(old.promise);
    const late = service.pollChannels();
    stopChild.mockRejectedValueOnce(new Error('后台控制连接已关闭'));
    await expect(service.stop({ requireGraceful: true })).rejects.toThrow('控制连接');
    expect(service.state).toMatchObject({ phase: 'running', database: 'running', url: before.url, whatsapp: 'connected' });
    expect(database.stop).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    old.resolve(response('failed'));
    await late;
    expect(service.state.whatsapp).toBe('connected');
    fetch.mockResolvedValueOnce(response('qr_required'));
    await vi.advanceTimersByTimeAsync(3000);
    expect(service.state.whatsapp).toBe('qr_required');
    await service.stop();
  });

  it('retains the database after a backend crash and cleans up before retrying', async () => {
    await service.start(config);
    const child = service.child;
    exit(child, 1);
    expect(service.state).toMatchObject({ phase: 'failed', database: 'running', whatsapp: 'stopped' });
    expect(service.origin).toBeUndefined();
    expect(service.state.url).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    await service.start(config);
    expect(database.stop).toHaveBeenCalledOnce();
    expect(database.stop.mock.invocationCallOrder[0]).toBeLessThan(database.start.mock.invocationCallOrder[1]);
    expect(service.state).toMatchObject({ phase: 'running', database: 'running', whatsapp: 'connected' });
    await service.stop();
    expect(database.stop).toHaveBeenCalledTimes(2);
  });

  it('keeps an uncertain database handle for retry, never leaks credentials or starts another cluster over it', async () => {
    await service.start(config);
    database.stop.mockRejectedValue(new Error(`pg_ctl ${config.dbPassword} ${config.apiKey}`));
    await expect(service.stop()).rejects.toThrow('pg_ctl');
    expect(service.state).toMatchObject({ phase: 'failed', database: 'unknown', whatsapp: 'stopped' });
    expect(service.database).toBe(database);
    expect(service.state.message).not.toContain(config.dbPassword);
    expect(service.state.message).not.toContain(config.apiKey);
    await expect(service.start(config)).rejects.toThrow('pg_ctl');
    expect(factory).toHaveBeenCalledOnce();
    database.stop.mockResolvedValue();
    await service.start(config);
    expect(service.state.database).toBe('running');
    await service.stop();
  });

  it('keeps the upgrade blocked after an unclean exit and permits a subsequent clean stop', async () => {
    await service.start(config);
    stopChild.mockImplementationOnce(async child => { exit(child, 1); throw new Error('后台未正常关闭'); });
    await expect(service.stop({ requireGraceful: true })).rejects.toThrow('未正常关闭');
    expect(service.state).toMatchObject({ phase: 'failed', whatsapp: 'stopped' });
    expect(service.state.url).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    await service.stop();
    expect(database.stop).toHaveBeenCalledOnce();
    expect(service.state.database).toBe('stopped');
  });

  it('cleans up a child that exits in the same tick as ready', async () => {
    spawn.mockImplementationOnce(() => {
      const child = fakeChild();
      queueMicrotask(() => exit(child, 1));
      return child;
    });
    await expect(service.start(config)).rejects.toThrow('退出');
    expect(service.state).toMatchObject({ phase: 'failed', database: 'stopped', whatsapp: 'stopped' });
    expect(fetch).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cleans up a failed seed import and redacts startup errors before returning them', async () => {
    const runtimeEnv = { OPENAI_API_KEY: 'legacy-test-key' };
    const secrets = [config.apiKey, config.adminPassword, config.dbPassword, runtimeEnv.OPENAI_API_KEY];
    run.mockRejectedValueOnce(new Error('seed failed ' + secrets.join(' ')));
    await expect(service.start({ ...config, runtimeEnv })).rejects.toThrow('seed failed [redacted] [redacted] [redacted] [redacted]');
    expect(service.state).toMatchObject({ phase: 'failed', database: 'stopped', whatsapp: 'stopped' });
    for (const value of secrets) expect(JSON.stringify(history)).not.toContain(value);
    expect(database.stop).toHaveBeenCalledOnce();
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe('WhatsApp status polling', () => {
  it('does not repeatedly broadcast unchanged status to the console', async () => {
    await service.start(config);
    const reported = history.length;
    await vi.advanceTimersByTimeAsync(9000);
    expect(history).toHaveLength(reported);
    fetch.mockResolvedValueOnce(response('disconnected'));
    await service.pollChannels();
    expect(history).toHaveLength(reported + 1);
    await service.stop();
  });

  it('counts consecutive failures, including missing channel data, resets after a good response and recovers', async () => {
    await service.start(config);
    const failTwice = async () => {
      fetch.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({ ok: false });
      await service.pollChannels();
      await service.pollChannels();
      expect(service.state.whatsapp).toBe('connected');
    };
    await failTwice();
    await service.pollChannels();
    await failTwice();
    fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ channels: [] }) });
    await service.pollChannels();
    expect(service.state).toMatchObject({ phase: 'running', database: 'running', whatsapp: 'unknown' });
    await service.pollChannels();
    expect(service.state.whatsapp).toBe('connected');
    await service.stop();
  });

  it('rejects late failures from a previous process and older responses in the same session', async () => {
    await service.start(config);
    const old = Promise.withResolvers();
    fetch.mockReturnValueOnce(old.promise);
    const late = service.pollChannels();
    await service.stop();
    await service.start(config);
    old.reject(new Error('stale'));
    await late;
    fetch.mockRejectedValueOnce(new Error('failure')).mockRejectedValueOnce(new Error('failure'));
    await service.pollChannels();
    await service.pollChannels();
    expect(service.state.whatsapp).toBe('connected');
    const slow = Promise.withResolvers();
    fetch.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(response('connected'));
    const previous = service.pollChannels();
    await service.pollChannels();
    slow.resolve(response('disconnected'));
    await previous;
    expect(service.state.whatsapp).toBe('connected');
    await service.stop();
  });

  it('provides a distinct Chinese instruction for each supported channel state', async () => {
    await service.start(config);
    const messages = new Set();
    const expected = {
      starting: '启动', qr_required: '扫码', authenticated: '同步', initializing: '初始化',
      connected: '管理后台', disconnected: '网络', auth_failure: '重新扫码', failed: '日志', stopped: '重启',
    };
    for (const [state, keyword] of Object.entries(expected)) {
      fetch.mockResolvedValueOnce(response(state));
      await service.pollChannels();
      expect(service.state.whatsapp).toBe(state);
      expect(service.state.message).toContain(keyword);
      messages.add(service.state.message);
    }
    expect(messages.size).toBe(Object.keys(expected).length);
    await service.stop();
  });
});
