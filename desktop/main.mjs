import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, safeStorage, session, shell, Tray } from 'electron';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { newConfig, publicSettings, saveConfig, validateSettings } from './config.mjs';
import { DesktopService } from './service.mjs';
import { loadOrBootstrapConfig } from './bootstrap.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const setupUrl = pathToFileURL(join(here, 'index.html')).href;
let window, adminWindow, tray, config, service, quitting = false, queue = Promise.resolve();
const enqueue = task => { const result = queue.then(task); queue = result.catch(() => {}); return result; };
if (!app.isPackaged) app.setPath('userData', resolve(process.env.DESKTOP_USER_DATA || join(app.getPath('appData'), 'AI Assistant Dev')));
app.setName('AI Assistant');

function showWindow() {
  if (window && !window.isDestroyed()) { window.show(); window.focus(); return; }
  window = new BrowserWindow({
    width: 1040, height: 820, minWidth: 800, minHeight: 680, title: 'AI Assistant', backgroundColor: '#f4f6fa',
    webPreferences: { preload: join(here, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  window.setMenuBarVisibility(false);
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => { if (url !== setupUrl) event.preventDefault(); });
  window.on('close', event => { if (!quitting) { event.preventDefault(); window.hide(); } });
  void window.loadURL(setupUrl);
}
function status() { return { ...service.state, configured: !!config, settings: publicSettings(config), version: app.getVersion() }; }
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
  adminWindow = new BrowserWindow({ width: 1320, height: 900, title: 'AI Assistant · 管理后台', webPreferences: { session: adminSession, contextIsolation: true, sandbox: true, nodeIntegration: false } });
  adminWindow.setMenuBarVisibility(false);
  adminWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  adminWindow.webContents.on('will-navigate', (event, url) => { if (new URL(url).origin !== origin) event.preventDefault(); });
  void adminWindow.loadURL(`${origin}/admin`);
}

async function main() {
  await app.whenReady();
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
    config = await loadOrBootstrapConfig(paths.dataDir, join(paths.backendDir, 'bootstrap.json'), safeStorage);
  } catch (error) { configError = error.message; }
  register('state', () => status());
  register('save', input => enqueue(async () => {
    if (configError) throw new Error(configError);
    if (service.state.phase !== 'stopped' && service.state.phase !== 'failed') throw new Error('请先停止服务再修改设置');
    const settings = validateSettings(input);
    const next = config ? { ...config, ...settings, apiKey: settings.apiKey || config.apiKey } : newConfig(settings);
    await saveConfig(paths.dataDir, next, safeStorage);
    config = next;
    if (process.platform === 'win32') app.setLoginItemSettings({ openAtLogin: config.autoStart, args: ['--background'] });
    broadcast(); return status();
  }));
  register('start', () => enqueue(async () => { if (!config || configError) throw new Error(configError || '请先保存配置'); await service.start(config); return status(); }));
  register('stop', () => enqueue(async () => { closeAdmin(); await service.stop(); return status(); }));
  register('admin', () => openAdmin());
  register('logs', async () => { const error = await shell.openPath(join(paths.dataDir, 'logs')); if (error) throw new Error(error); });
  register('credentials', () => {
    if (!config) throw new Error('请先保存配置');
    clipboard.writeText(`账户：${config.adminUsername}\n密码：${config.adminPassword}`);
  });
  // Small local icon: no remote images or renderer privileges are needed.
  const pixels = Buffer.alloc(32 * 32 * 4);
  for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
    const i = (y * 32 + x) * 4;
    const eye = y >= 12 && y <= 16 && ((x >= 8 && x <= 11) || (x >= 20 && x <= 23));
    pixels[i] = eye ? 255 : 190; pixels[i + 1] = eye ? 255 : 93; pixels[i + 2] = eye ? 255 : 38; pixels[i + 3] = 255;
  }
  tray = new Tray(nativeImage.createFromBitmap(pixels, { width: 32, height: 32 }));
  tray.setToolTip('AI Assistant · 本地 WhatsApp 客服');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开控制台', click: showWindow },
    { label: '打开管理后台', click: () => { try { openAdmin(); } catch { showWindow(); } } },
    { type: 'separator' }, { label: '退出并停止服务', click: () => app.quit() },
  ]));
  tray.on('double-click', showWindow);
  showWindow();
  if (process.argv.includes('--background')) window.hide();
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
