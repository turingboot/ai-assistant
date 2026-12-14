import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, Notification, safeStorage, session, shell, Tray } from 'electron';
import { readFile } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mergeSettings, publicSettings, readConfig, saveConfig } from './config.mjs';
import { DesktopService } from './service.mjs';
import { nsisCache } from './differential.mjs';
import { diagnostics, serviceDisplay } from './status.mjs';
import { DEFAULT_UPDATE_FEED_URL, DesktopUpdater } from './updater.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const setupUrl = pathToFileURL(join(here, 'index.html')).href;
const appIconPath = join(here, 'assets', 'app-icon.png');
let window, adminWindow, tray, config, service, updater, quitting = false, queue = Promise.resolve();
let notification, lastTitle, restartTask, allowQuit = false;
const enqueue = task => { const result = queue.then(task); queue = result.catch(() => {}); return result; };
if (!app.isPackaged) app.setPath('userData', resolve(process.env.DESKTOP_USER_DATA || join(app.getPath('appData'), 'AI Assistant Dev')));
app.setName('AI Assistant');
if (process.platform === 'win32') app.setAppUserModelId('com.aiassistant.desktop');

function showWindow() {
  if (window && !window.isDestroyed()) {
    if (window.isMinimized()) window.restore();
    window.show(); window.focus(); return;
  }
  window = new BrowserWindow({
    width: 1040, height: 820, minWidth: 800, minHeight: 680, title: 'AI Assistant', backgroundColor: '#f4f6fa',
    icon: appIconPath,
    webPreferences: { preload: join(here, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  window.setMenuBarVisibility(false);
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => { if (url !== setupUrl) event.preventDefault(); });
  // Running settings are read-only. Release the renderer on close, but keep
  // a hidden setup form alive while it may contain unsaved changes.
  window.on('close', event => {
    if (!allowQuit && service?.state.phase !== 'running') { event.preventDefault(); window.hide(); }
  });
  window.on('closed', () => { window = undefined; });
  void window.loadURL(setupUrl);
}
function updateFeedUrl() { return process.env.DESKTOP_UPDATE_URL || config?.updateUrl || DEFAULT_UPDATE_FEED_URL; }
function status() {
  return {
    ...service.state, display: serviceDisplay(service.state, !!config), configured: !!config,
    settings: publicSettings(config), version: app.getVersion(), update: updater.state,
  };
}
function broadcast() {
  if (quitting) return;
  const state = status();
  if (window && !window.isDestroyed()) window.webContents.send('desktop:status', state);
  const { title, alert } = state.display;
  if (lastTitle === title || !tray || tray.isDestroyed()) return;
  lastTitle = title;
  tray.setToolTip(`AI Assistant · ${title}`);
  // A blocked OS notification must never interrupt startup or the channel poller.
  try {
    notification?.close();
    notification = undefined;
    if (!alert || (window?.isVisible() && !window.isMinimized()) || !Notification.isSupported()) return;
    notification = new Notification({ title, body: alert, icon: appIconPath });
    notification.on('click', showWindow);
    notification.show();
  } catch { /* The tray and console still show the current state. */ }
}
function register(name, handler) {
  ipcMain.handle(`desktop:${name}`, async (event, ...args) => {
    if (!window || window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url !== setupUrl) throw new Error('不允许的调用来源');
    if (quitting && name !== 'state') return { ok: false, error: '正在退出应用，请稍候' };
    try { return { ok: true, value: await handler(...args) }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
}
function closeAdmin() {
  if (adminWindow && !adminWindow.isDestroyed()) adminWindow.destroy();
  adminWindow = undefined;
}
function openAdmin() {
  if (quitting || service.state.phase !== 'running' || !service.origin) throw new Error('请先启动后台');
  if (adminWindow && !adminWindow.isDestroyed()) { adminWindow.show(); adminWindow.focus(); return; }
  const origin = service.origin;
  const adminSession = session.fromPartition('assistant-admin');
  adminSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  adminSession.webRequest.onBeforeSendHeaders((details, callback) => {
    const url = new URL(details.url);
    const headers = { ...details.requestHeaders };
    // Never forward our admin credentials to an external link or API.
    if (service.state.phase === 'running' && service.origin === origin && url.origin === origin
      && (url.pathname === '/admin' || url.pathname.startsWith('/admin/'))) headers.Authorization = service.authorization();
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
    node: resolve(resources, 'vendor', manifest.node), pgDir: resolve(resources, 'vendor', manifest.postgres),
    browser: manifest.browser,
    chrome: !app.isPackaged && manifest.chrome ? resolve(resources, 'vendor', manifest.chrome) : undefined,
  };
  service = new DesktopService(paths, state => {
    // Each launch uses a new local port. A window from a crashed backend is no longer valid.
    if (state.phase !== 'running') closeAdmin();
    broadcast();
  });
  // A damaged config must be reported, never replaced with a new database password.
  let configError;
  try {
    config = await readConfig(paths.dataDir, safeStorage);
  } catch (error) { configError = error.message; }
  updater = new DesktopUpdater({
    currentVersion: app.getVersion(), dataDir: paths.dataDir, feedUrl: updateFeedUrl(), onStatus: () => broadcast(),
    differentialBase: app.isPackaged && process.platform === 'win32' && process.env.LOCALAPPDATA ? {
      path: nsisCache(process.env.LOCALAPPDATA), node: paths.node,
      script: join(paths.backendDir, 'scripts', 'installer-blockmap.cjs'),
    } : undefined,
  });
  register('state', () => status());
  register('save', input => enqueue(async () => {
    if (configError) throw new Error(configError);
    if (service.state.phase !== 'stopped' && service.state.phase !== 'failed') throw new Error('请先停止服务再修改设置');
    const next = mergeSettings(config, input);
    await saveConfig(paths.dataDir, next, safeStorage);
    config = next;
    updater.setFeedUrl(updateFeedUrl());
    if (process.platform === 'win32') app.setLoginItemSettings({ openAtLogin: config.autoStart, args: ['--background'] });
    broadcast(); return status();
  }));
  register('start', () => enqueue(async () => { if (!config || configError) throw new Error(configError || '请先保存配置'); await service.start(config); return status(); }));
  register('catalog:import', () => enqueue(async () => {
    if (!config || configError) throw new Error(configError || '请先保存配置');
    if (!['stopped', 'failed'].includes(service.state.phase) || service.database || service.child) {
      throw new Error('请先停止服务再导入资料包');
    }
    // Only the native file picker may supply a path to the importer.
    const parent = window;
    if (quitting || !parent || parent.isDestroyed()) return status();
    const { canceled, filePaths } = await dialog.showOpenDialog(parent, {
      title: '导入资料包', buttonLabel: '导入', properties: ['openFile'],
      filters: [{ name: 'AI Assistant 资料包', extensions: ['aicatalog'] }],
    });
    if (canceled || quitting || parent !== window || parent.isDestroyed()) return status();
    const [filePath] = filePaths;
    if (filePaths.length !== 1 || !isAbsolute(filePath) || extname(filePath).toLowerCase() !== '.aicatalog') {
      throw new Error('请选择一个 .aicatalog 资料包');
    }
    await service.importCatalog(config, filePath);
    return status();
  }));
  // Do not enqueue cancellation behind the download it needs to interrupt.
  register('browser:cancel', () => service.cancelBrowserDownload());
  register('stop', () => enqueue(async () => { await service.stop(); return status(); }));
  register('restart', () => {
    if (restartTask) return restartTask;
    const origin = service.origin;
    restartTask = enqueue(async () => {
      if (quitting || !config || service.state.phase !== 'running' || service.origin !== origin) {
        throw new Error('服务状态已改变，请检查控制台后重试');
      }
      const reopenAdmin = adminWindow && !adminWindow.isDestroyed();
      await service.stop({ requireGraceful: true });
      if (!quitting) {
        await service.start(config);
        if (reopenAdmin && !quitting && service.state.phase === 'running') openAdmin();
      }
      return status();
    }).finally(() => { restartTask = undefined; });
    return restartTask;
  });
  register('update:check', () => updater.checkForUpdates());
  register('update:download', () => updater.downloadUpdate());
  register('update:cancel', () => updater.cancelDownload());
  register('update:install', () => enqueue(() => updater.installDownloadedUpdate({
    stopService: () => service.stop({ requireGraceful: true, stopResidualDatabase: true }),
    quitApp: () => {
      quitting = allowQuit = true;
      closeAdmin();
      if (window && !window.isDestroyed()) window.destroy();
      tray?.destroy();
      tray = undefined;
      // Let Electron shut down renderer/GPU/utility child processes cleanly
      // before the NSIS installer replaces files in $INSTDIR.
      app.quit();
      const forceExit = setTimeout(() => app.exit(0), 2500);
      forceExit.unref();
    },
  })));
  register('admin', () => openAdmin());
  register('diagnostics', () => clipboard.writeText(diagnostics(status())));
  register('logs', async () => { const error = await shell.openPath(join(paths.dataDir, 'logs')); if (error) throw new Error(error); });
  register('credentials', () => {
    if (!config) throw new Error('请先保存配置');
    clipboard.writeText(`账户：${config.adminUsername}\n密码：${config.adminPassword}`);
  });
  const traySize = process.platform === 'darwin' ? 18 : 24;
  tray = new Tray(appIcon.resize({ width: traySize, height: traySize }));
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开控制台', click: showWindow },
    { label: '检查更新', click: () => { showWindow(); void updater.checkForUpdates(); } },
    { label: '打开管理后台', click: () => { try { openAdmin(); } catch { showWindow(); } } },
    { type: 'separator' }, { label: '退出并停止服务', click: () => app.quit() },
  ]));
  tray.on('double-click', showWindow);
  const background = process.argv.includes('--background');
  if (!background || (!config && !configError)) showWindow();
  broadcast();
  void updater.cleanupStaleDownloads().catch(() => {});
  if (app.isPackaged || process.env.DESKTOP_UPDATE_URL) {
    setImmediate(() => { void updater.checkForUpdates({ silent: true }); });
  }
  if (configError) service.update({ phase: 'failed', message: configError });
  else if (config) void enqueue(async () => {
    if (quitting) return;
    await service.start(config);
    if (!background && !quitting && service.state.phase === 'running') openAdmin();
  }).catch(() => {});
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', showWindow);
  app.on('activate', showWindow);
  app.on('window-all-closed', () => {});
  app.on('before-quit', event => {
    if (allowQuit || !service) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    service.cancelBrowserDownload();
    updater.cancelDownload();
    closeAdmin();
    const finishQuit = () => {
      allowQuit = true;
      tray?.destroy();
      app.quit();
    };
    void enqueue(() => service.stop()).then(finishQuit, error => {
      showWindow();
      const choice = dialog.showMessageBoxSync(window, {
        type: 'warning', message: '服务未能正常停止',
        detail: `${error.message}\n\n可返回控制台检查后重试。直接退出可能留下仍在运行的本地进程。`,
        buttons: ['返回控制台', '仍然退出'], defaultId: 0, cancelId: 0,
      });
      if (choice === 1) return finishQuit();
      quitting = false;
      broadcast();
    });
  });
  void main().catch(error => { dialog.showErrorBox('应用无法启动', error.message); app.exit(1); });
}
