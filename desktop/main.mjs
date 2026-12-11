import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, safeStorage, session, shell, Tray } from 'electron';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { newConfig, publicSettings, readConfig, saveConfig, validateSettings } from './config.mjs';
import { DesktopService } from './service.mjs';
import { DEFAULT_UPDATE_FEED_URL, DesktopUpdater } from './updater.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const setupUrl = pathToFileURL(join(here, 'index.html')).href;
const appIconPath = join(here, 'assets', 'app-icon.png');
let window, adminWindow, tray, config, service, updater, quitting = false, queue = Promise.resolve();
const enqueue = task => { const result = queue.then(task); queue = result.catch(() => {}); return result; };
if (!app.isPackaged) app.setPath('userData', resolve(process.env.DESKTOP_USER_DATA || join(app.getPath('appData'), 'AI Assistant Dev')));
app.setName('AI Assistant');

function showWindow() {
  if (window && !window.isDestroyed()) { window.show(); window.focus(); return; }
  window = new BrowserWindow({
    width: 1040, height: 820, minWidth: 800, minHeight: 680, title: 'AI Assistant', backgroundColor: '#f4f6fa',
    icon: appIconPath,
    webPreferences: { preload: join(here, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  window.setMenuBarVisibility(false);
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => { if (url !== setupUrl) event.preventDefault(); });
  window.on('close', event => { if (!quitting) { event.preventDefault(); window.hide(); } });
  void window.loadURL(setupUrl);
}
function updateFeedUrl() { return process.env.DESKTOP_UPDATE_URL || config?.updateUrl || DEFAULT_UPDATE_FEED_URL; }
function status() { return { ...service.state, configured: !!config, settings: publicSettings(config), version: app.getVersion(), update: updater.state }; }
function broadcast() { if (window && !window.isDestroyed()) window.webContents.send('desktop:status', status()); }
function register(name, handler) {
  ipcMain.handle(`desktop:${name}`, async (event, ...args) => {
    if (event.sender !== window?.webContents || event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url !== setupUrl) throw new Error('不允许的调用来源');
    try { return { ok: true, value: await handler(...args) }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
}
function closeAdmin() { if (adminWindow && !adminWindow.isDestroyed()) adminWindow.destroy(); }
function openAdmin() {
  if (service.state.phase !== 'running' || !service.origin) throw new Error('请先启动后台');
  if (adminWindow && !adminWindow.isDestroyed()) { adminWindow.show(); adminWindow.focus(); return; }
  const origin = service.origin;
  const adminSession = session.fromPartition('assistant-admin');
  adminSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  adminSession.webRequest.onBeforeSendHeaders((details, callback) => {
    const url = new URL(details.url);
    const headers = { ...details.requestHeaders };
    // Never forward our admin credentials to an external link or API.
    if (url.origin === origin && url.pathname.startsWith('/admin')) headers.Authorization = service.authorization();
    else { delete headers.Authorization; delete headers.authorization; }
    callback({ requestHeaders: headers });
  });
  adminWindow = new BrowserWindow({ width: 1320, height: 900, title: 'AI Assistant · 管理后台', icon: appIconPath, webPreferences: { session: adminSession, contextIsolation: true, sandbox: true, nodeIntegration: false } });
  adminWindow.setMenuBarVisibility(false);
  adminWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  adminWindow.webContents.on('will-navigate', (event, url) => { if (new URL(url).origin !== origin) event.preventDefault(); });
  void adminWindow.loadURL(`${origin}/admin`);
}

async function main() {
  await app.whenReady();
  const appIcon = nativeImage.createFromPath(appIconPath);
  if (appIcon.isEmpty()) throw new Error('应用图标文件缺失或损坏，请重新安装应用');
  if (process.platform === 'darwin') app.dock?.setIcon(appIcon);
  const resources = app.isPackaged ? process.resourcesPath : resolve(here, '../dist/desktop');
  const manifest = JSON.parse(await readFile(join(resources, 'vendor', 'manifest.json'), 'utf8'));
  const paths = {
    dataDir: app.getPath('userData'), backendDir: join(resources, 'backend'),
    node: resolve(resources, 'vendor', manifest.node), pgDir: resolve(resources, 'vendor', manifest.postgres), chrome: resolve(resources, 'vendor', manifest.chrome),
  };
  service = new DesktopService(paths, () => broadcast());
  // A damaged config must be reported, never replaced with a new database password.
  let configError;
  try {
    config = await readConfig(paths.dataDir, safeStorage);
  } catch (error) { configError = error.message; }
  updater = new DesktopUpdater({
    currentVersion: app.getVersion(), dataDir: paths.dataDir, feedUrl: updateFeedUrl(), onStatus: () => broadcast(),
  });
  register('state', () => status());
  register('save', input => enqueue(async () => {
    if (configError) throw new Error(configError);
    if (service.state.phase !== 'stopped' && service.state.phase !== 'failed') throw new Error('请先停止服务再修改设置');
    const settings = validateSettings(input);
    const next = config ? { ...config, ...settings, apiKey: settings.apiKey || config.apiKey } : newConfig(settings);
    await saveConfig(paths.dataDir, next, safeStorage);
    config = next;
    updater.setFeedUrl(updateFeedUrl());
    if (process.platform === 'win32') app.setLoginItemSettings({ openAtLogin: config.autoStart, args: ['--background'] });
    broadcast(); return status();
  }));
  register('start', () => enqueue(async () => { if (!config || configError) throw new Error(configError || '请先保存配置'); await service.start(config); return status(); }));
  register('stop', () => enqueue(async () => { closeAdmin(); await service.stop(); return status(); }));
  register('update:check', () => updater.checkForUpdates());
  register('update:download', () => updater.downloadUpdate());
  register('update:cancel', () => updater.cancelDownload());
  register('update:install', () => enqueue(() => updater.installDownloadedUpdate({
    stopService: async () => { closeAdmin(); await service.stop({ requireGraceful: true }); },
    quitApp: () => { quitting = true; tray?.destroy(); app.exit(0); },
  })));
  register('admin', () => openAdmin());
  register('logs', async () => { const error = await shell.openPath(join(paths.dataDir, 'logs')); if (error) throw new Error(error); });
  register('credentials', () => {
    if (!config) throw new Error('请先保存配置');
    clipboard.writeText(`账户：${config.adminUsername}\n密码：${config.adminPassword}`);
  });
  const traySize = process.platform === 'darwin' ? 18 : 24;
  tray = new Tray(appIcon.resize({ width: traySize, height: traySize }));
  tray.setToolTip('AI Assistant · 本地 WhatsApp 客服');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开控制台', click: showWindow },
    { label: '检查更新', click: () => { showWindow(); void updater.checkForUpdates(); } },
    { label: '打开管理后台', click: () => { try { openAdmin(); } catch { showWindow(); } } },
    { type: 'separator' }, { label: '退出并停止服务', click: () => app.quit() },
  ]));
  tray.on('double-click', showWindow);
  showWindow();
  if (process.argv.includes('--background')) window.hide();
  void updater.cleanupStaleDownloads().catch(() => {});
  if (app.isPackaged || process.env.DESKTOP_UPDATE_URL) {
    setImmediate(() => { void updater.checkForUpdates({ silent: true }); });
  }
  if (configError) service.update({ phase: 'failed', message: configError });
  else if (config) void enqueue(async () => {
    await service.start(config);
    if (!process.argv.includes('--background') && !quitting) openAdmin();
  }).catch(() => {});
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', showWindow);
  app.on('activate', showWindow);
  app.on('window-all-closed', () => {});
  app.on('before-quit', event => {
    if (quitting || !service) return;
    event.preventDefault(); quitting = true; closeAdmin();
    void enqueue(() => service.stop()).catch(error => dialog.showErrorBox('停止服务失败', error.message)).finally(() => { tray?.destroy(); app.quit(); });
  });
  void main().catch(error => { dialog.showErrorBox('应用无法启动', error.message); app.exit(1); });
}
