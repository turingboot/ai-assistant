import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { publicSettings } from '../../desktop/config.mjs';

const noop = () => {};
const config = {
  model: 'private-model', baseUrl: 'https://private.example.invalid', shopName: 'private-shop',
  apiKey: 'private-key', adminUsername: 'private-user', adminPassword: 'private-password',
};

let windows, service, notifications, writeText, beforeSend, invoke;
let beforeQuit, quit, chooseExit;
beforeEach(async () => {
  vi.resetModules();
  vi.stubEnv('DESKTOP_UPDATE_URL', '');
  vi.stubEnv('DESKTOP_USER_DATA', '/test-data');
  windows = [];
  notifications = [];
  writeText = vi.fn();
  beforeSend = vi.fn();
  const handlers = new Map();
  const showErrorBox = vi.fn();
  quit = vi.fn();
  chooseExit = vi.fn(() => 0);

  vi.doMock('electron', () => ({
    app: {
      requestSingleInstanceLock: () => true, whenReady: async () => {}, getVersion: () => '1.2.3',
      getPath: () => '/test-data', setPath: noop, setName: noop, setAppUserModelId: noop, exit: noop, quit,
      on: (name, listener) => { if (name === 'before-quit') beforeQuit = listener; },
    },
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    session: { fromPartition: () => ({ setPermissionRequestHandler: noop, webRequest: { onBeforeSendHeaders: beforeSend } }) },
    clipboard: { writeText }, dialog: { showErrorBox, showMessageBoxSync: chooseExit }, safeStorage: {}, shell: {},
    nativeImage: { createFromPath: () => ({ isEmpty: () => false, resize: noop }) },
    Menu: { buildFromTemplate: noop },
    Tray: class { on = noop; destroy = noop; setContextMenu = noop; setToolTip = noop; isDestroyed = () => false; },
    Notification: class {
      static isSupported() { return true; }
      constructor(options) { this.options = options; }
      on = noop;
      close = noop;
      show() { notifications.push(this.options); }
    },
    BrowserWindow: class {
      constructor() { windows.push(this); }
      webContents = { mainFrame: {}, send: noop, on: noop, setWindowOpenHandler: noop };
      events = {};
      on(name, fn) { this.events[name] = fn; }
      setMenuBarVisibility = noop;
      focus = noop;
      loadURL(url) { this.webContents.mainFrame.url = url; }
      isMinimized() { return false; }
      isVisible() { return !this.hidden; }
      isDestroyed() { return !!this.destroyed; }
      hide() { this.hidden = true; }
      show() { this.hidden = false; }
      destroy() { this.destroyed = true; }
    },
  }));
  vi.doMock('node:fs/promises', () => ({
    readFile: async () => JSON.stringify({ node: 'node', postgres: 'pg', chrome: 'chrome' }),
  }));
  vi.doMock('../../desktop/config.mjs', () => ({ publicSettings, readConfig: async () => config }));
  vi.doMock('../../desktop/updater.mjs', () => ({
    DEFAULT_UPDATE_FEED_URL: 'https://example.invalid',
    DesktopUpdater: class { async cleanupStaleDownloads() {} cancelDownload = noop; },
  }));
  vi.doMock('../../desktop/service.mjs', () => ({
    DesktopService: class {
      constructor(_paths, onStatus) { service = this; this.onStatus = onStatus; }
      state = { phase: 'stopped' };
      port = 30000;
      authorization() { return 'Basic test'; }
      cancelBrowserDownload = vi.fn();
      update(changes) { this.state = { ...this.state, ...changes }; this.onStatus(this.state); }
      start = vi.fn(async () => {
        this.origin = `http://127.0.0.1:${++this.port}`;
        this.update({ phase: 'running', whatsapp: 'connected', database: 'running', url: `${this.origin}/admin` });
      });
      stop = vi.fn(async () => {
        this.update({ phase: 'stopping' });
        this.origin = undefined;
        this.update({ phase: 'stopped', whatsapp: 'stopped', database: 'stopped', url: undefined });
      });
    },
  }));

  await import('../../desktop/main.mjs');
  // Startup is queued after the manifest and settings promises settle.
  await new Promise(resolve => setImmediate(resolve));
  expect(showErrorBox).not.toHaveBeenCalled();
  expect(windows).toHaveLength(2);
  const sender = windows[0].webContents;
  invoke = name => handlers.get(`desktop:${name}`)({ sender, senderFrame: sender.mainFrame });
});
afterEach(() => { vi.unstubAllEnvs(); });

function headers(listener, url, requestHeaders = {}) {
  let result;
  listener({ url, requestHeaders }, response => { result = response.requestHeaders; });
  return result;
}

it('runs from the tray without creating a renderer on Windows login and opens one on demand', async () => {
  vi.resetModules();
  windows = [];
  process.argv.push('--background');
  try {
    await import('../../desktop/main.mjs');
    await new Promise(resolve => setImmediate(resolve));
    expect(service.start).toHaveBeenCalledOnce();
    expect(windows).toHaveLength(0);
    service.update({ whatsapp: 'qr_required' });
    expect(notifications.at(-1).title).toContain('扫码');
  } finally { process.argv.pop(); }
});

it('releases a read-only console on close but keeps the editable setup draft alive', async () => {
  const event = { preventDefault: vi.fn() };
  windows[0].events.close(event);
  expect(event.preventDefault).not.toHaveBeenCalled();
  await invoke('stop');
  windows[0].events.close(event);
  expect(event.preventDefault).toHaveBeenCalledOnce();
  expect(windows[0].isVisible()).toBe(false);
});

it('closes a crashed admin and revokes authorization for its old port across relaunch', async () => {
  const oldUrl = windows[1].webContents.mainFrame.url;
  const oldListener = beforeSend.mock.lastCall[0];
  expect(headers(oldListener, oldUrl).Authorization).toBe('Basic test');
  service.origin = undefined;
  service.update({ phase: 'failed', whatsapp: 'stopped' });
  expect(windows[1].isDestroyed()).toBe(true);
  expect(headers(oldListener, oldUrl, { Authorization: 'stale' })).toEqual({});
  expect((await invoke('admin')).ok).toBe(false);

  expect((await invoke('start')).ok).toBe(true);
  expect((await invoke('admin')).ok).toBe(true);
  const newUrl = windows[2].webContents.mainFrame.url;
  const current = beforeSend.mock.lastCall[0];
  expect(newUrl).toBe(`${service.origin}/admin`);
  expect(newUrl).not.toBe(oldUrl);
  expect(headers(current, `${newUrl}/api/channels`).Authorization).toBe('Basic test');
  expect(headers(oldListener, oldUrl)).toEqual({});
  for (const url of [oldUrl, `${newUrl}-external`, 'https://example.invalid/admin']) {
    expect(headers(current, url, { authorization: 'stale', Authorization: 'stale', Accept: 'text/html' }))
      .toEqual({ Accept: 'text/html' });
  }
});

it('coalesces overlapping restart requests and reopens the admin on the new port', async () => {
  const results = await Promise.all([invoke('restart'), invoke('restart')]);
  expect(results.map(result => result.ok)).toEqual([true, true]);
  expect(service.stop).toHaveBeenCalledExactlyOnceWith({ requireGraceful: true });
  expect(service.start).toHaveBeenCalledTimes(2);
  expect(windows[1].isDestroyed()).toBe(true);
  expect(windows).toHaveLength(3);
  expect(windows[2].webContents.mainFrame.url).toBe(`${service.origin}/admin`);
});

it('aborts restart after an unclean stop and permits a later retry', async () => {
  service.stop.mockRejectedValueOnce(new Error('后台未正常关闭'));
  expect(await invoke('restart')).toEqual({ ok: false, error: '后台未正常关闭' });
  expect(service.start).toHaveBeenCalledOnce();
  expect((await invoke('restart')).ok).toBe(true);
  expect(service.start).toHaveBeenCalledTimes(2);
});

it('only notifies a hidden console once per outage and stays quiet on normal stop', async () => {
  service.update({ whatsapp: 'disconnected' });
  expect(notifications).toHaveLength(0);
  service.update({ whatsapp: 'connected' });
  windows[0].hide();
  service.update({ whatsapp: 'disconnected' });
  service.update({ whatsapp: 'disconnected' });
  expect(notifications).toHaveLength(1);
  expect(notifications[0].title).toContain('已断开');
  service.update({ whatsapp: 'connected' });
  service.update({ whatsapp: 'disconnected' });
  expect(notifications).toHaveLength(2);
  expect((await invoke('stop')).ok).toBe(true);
  expect(notifications).toHaveLength(2);
});

it('copies a diagnostic summary without raw errors, endpoints or private settings', async () => {
  service.update({ whatsapp: 'unknown', message: 'private-error /test-data/logs' });
  expect((await invoke('diagnostics')).ok).toBe(true);
  expect(writeText).toHaveBeenCalledOnce();
  const [summary] = writeText.mock.lastCall;
  expect(summary).toContain('AI Assistant v1.2.3');
  expect(summary).toContain('WhatsApp · 状态未知');
  for (const secret of [...Object.values(config), service.origin, 'private-error', '/test-data']) {
    expect(summary).not.toContain(secret);
  }
});

it('holds repeated quit requests until cleanup completes and allows a retry after failure', async () => {
  const event = { preventDefault: vi.fn() };
  const pending = Promise.withResolvers();
  service.stop.mockReturnValueOnce(pending.promise);
  beforeQuit(event);
  beforeQuit(event);
  await new Promise(resolve => setImmediate(resolve));
  expect(event.preventDefault).toHaveBeenCalledTimes(2);
  expect(service.cancelBrowserDownload).toHaveBeenCalledOnce();
  expect(service.stop).toHaveBeenCalledOnce();
  expect(quit).not.toHaveBeenCalled();
  expect((await invoke('start')).ok).toBe(false);
  pending.reject(new Error('stop failed'));
  await new Promise(resolve => setImmediate(resolve));
  expect(chooseExit).toHaveBeenCalledOnce();
  expect(quit).not.toHaveBeenCalled();
  beforeQuit(event);
  await new Promise(resolve => setImmediate(resolve));
  expect(service.stop).toHaveBeenCalledTimes(2);
  expect(quit).toHaveBeenCalledOnce();
  beforeQuit(event);
  expect(event.preventDefault).toHaveBeenCalledTimes(3);
});

it('permits an explicit exit when cleanup repeatedly fails', async () => {
  service.stop.mockRejectedValueOnce(new Error('stop failed'));
  chooseExit.mockReturnValueOnce(1);
  beforeQuit({ preventDefault: noop });
  await new Promise(resolve => setImmediate(resolve));
  expect(quit).toHaveBeenCalledOnce();
});
