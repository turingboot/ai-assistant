const $ = id => document.getElementById(id);
const form = $('settings');
const fields = form.elements;
const textSettings = ['shopName', 'baseUrl', 'model', 'updateUrl'];
let current;
let busy = false;
let retryDownload = false;
function notice(text, error = false) { $('notice').textContent = text; $('notice').className = error ? 'error' : ''; }
function renderUpdate(update) {
  const { phase, message, latestVersion, notes = [] } = update;
  retryDownload = phase === 'error' && update.retryAction === 'download';
  $('check-update').disabled = ['checking', 'downloading', 'verifying', 'installing'].includes(phase);
  $('update-card').hidden = (phase === 'idle' || phase === 'up-to-date') && !message;
  $('update-title').textContent = latestVersion ? `软件更新 · v${latestVersion}` : '软件更新';
  $('update-message').textContent = message || (phase === 'up-to-date' ? '当前已是最新版本' : '');
  $('update-notes').hidden = !notes.length;
  $('update-notes').replaceChildren(...notes.map(note => {
    const item = document.createElement('li');
    item.textContent = note;
    return item;
  }));
  $('update-progress').hidden = phase !== 'downloading';
  if (phase === 'downloading') {
    const mb = bytes => (bytes / (1024 * 1024)).toFixed(1);
    $('update-bar').value = update.percent ?? 0;
    $('update-bytes').textContent = `${mb(update.downloadedBytes ?? 0)} / ${mb(update.totalBytes ?? 0)} MB`;
  }
  for (const [id, actionPhase] of Object.entries({
    'download-update': 'available', 'cancel-update': 'downloading', 'install-update': 'ready', 'retry-update': 'error',
  })) {
    $(id).hidden = $(id).disabled = phase !== actionPhase;
  }
}
function component(id, value, phase) {
  const node = $(id);
  node.textContent = value;
  if (['connected', 'running'].includes(phase)) node.dataset.tone = 'good';
  else if (['failed', 'auth_failure', 'disconnected'].includes(phase)) node.dataset.tone = 'error';
  else if (['unknown', 'qr_required'].includes(phase)) node.dataset.tone = 'warning';
  else node.dataset.tone = phase === 'stopped' ? '' : 'busy';
}

function updateSettings() {
  const saved = current.settings;
  const editable = !$('fields').disabled;
  const clear = fields.clearApiKey.checked;
  const dirty = saved && (clear || !!fields.apiKey.value.trim() || fields.autoStart.checked !== !!saved.autoStart
    || textSettings.some(name => fields[name].value !== (saved[name] || '')));
  $('discard').hidden = !editable || !dirty;
  $('start').disabled = !editable || !saved || !!dirty;
  $('import-catalog').disabled = !editable || !saved || !!dirty || current.database !== 'stopped';
  $('import-label').textContent = current.phase === 'importing' ? '正在导入…' : '导入资料包';
  $('settings-hint').textContent = !saved && current.phase === 'failed' ? '请先恢复本机配置'
    : current.phase === 'importing' ? '导入期间请勿关闭应用'
    : !['stopped', 'failed'].includes(current.phase) ? '停止服务后可修改配置'
    : dirty ? '请先保存或撤销修改，再启动服务或导入资料包' : '密钥由操作系统加密保存在本机';
  const url = URL.parse(fields.baseUrl.value);
  const changed = saved?.hasApiKey && url && url.origin !== URL.parse(saved.baseUrl)?.origin;
  $('clear-key').hidden = !saved?.hasApiKey || !editable;
  fields.apiKey.disabled = clear;
  fields.apiKey.placeholder = clear ? '保存后将清除密钥'
    : changed ? '填写新服务的密钥'
    : saved?.hasApiKey ? ($('fields').disabled ? '已加密保存' : '已保存，留空保留现有密钥')
    : '本地模型无需密钥时可留空';
  $('key-hint').hidden = !changed || clear || !!fields.apiKey.value.trim();
  fields.apiKey.setCustomValidity($('key-hint').hidden ? '' : $('key-hint').textContent);
}
form.addEventListener('input', event => {
  if (event.target === fields.clearApiKey && fields.clearApiKey.checked) fields.apiKey.value = '';
  notice('');
  updateSettings();
});
$('discard').addEventListener('click', () => {
  fillSettings(current.settings);
  notice('');
  updateSettings();
});

function fillSettings(settings) {
  for (const name of textSettings) fields[name].value = settings[name] || '';
  fields.autoStart.checked = settings.autoStart;
  fields.apiKey.value = '';
  fields.clearApiKey.checked = false;
}

function render(state) {
  if (!current?.settings && state.settings) fillSettings(state.settings);
  current = state;
  const { configured, display, phase } = state;
  $('version').textContent = `v${state.version}`;
  renderUpdate(state.update);
  const needsSetup = !configured && phase === 'stopped';
  const configError = !configured && phase === 'failed';
  const running = phase === 'running';
  const idle = phase === 'stopped' || phase === 'failed';
  const locked = busy || state.update.phase === 'installing';
  $('phase').textContent = display.title;
  $('message').textContent = needsSetup
    ? '填写模型名称和 API 地址。保存配置后可先导入资料包，也可直接启动服务。'
    : state.message;
  component('database', display.database, state.database);
  component('backend', display.backend, phase);
  component('wa', display.connection, state.whatsapp);
  $('fields').disabled = !idle || locked || configError;
  $('save').hidden = configError || !idle;
  updateSettings();
  $('start').hidden = !idle || configError;
  $('cancel-browser').hidden = $('cancel-browser').disabled = !state.preparingBrowser;
  $('start').textContent = phase === 'failed' ? '重新启动' : '启动服务';
  for (const id of ['admin', 'restart']) {
    $(id).hidden = !running;
    $(id).disabled = !running || locked;
  }
  const canStop = running || (phase === 'failed' && state.database !== 'stopped');
  $('stop').hidden = !canStop;
  $('stop').disabled = !canStop || locked;
  $('admin').classList.toggle('primary', !display.recovery);
  $('restart').classList.toggle('primary', !!display.recovery);
  $('install-update').disabled ||= busy || (!idle && !running);
  $('credentials').disabled = !configured;
  $('logs').disabled = $('diagnostics').disabled = false;
}
async function invoke(operation) {
  try {
    const response = await operation();
    if (!response.ok) throw new Error(response.error);
    return response.value;
  } catch (error) { notice(error.message, true); throw error; }
}
// A status broadcast can arrive between stop and start or while saving settings.
async function runAction(callback, exclusive) {
  if (exclusive && busy) return;
  notice('');
  if (exclusive) { busy = true; render(current); }
  try { await callback(); } catch { /* surfaced by invoke */ }
  finally {
    if (exclusive) busy = false;
    try { render(await invoke(() => window.assistant.state())); }
    catch { if (current) render(current); }
  }
}
function bind(id, callback, exclusive = false) {
  $(id).addEventListener('click', () => {
    if ($(id).disabled) return;
    $(id).disabled = true;
    void runAction(callback, exclusive);
  });
}
form.addEventListener('submit', event => {
  event.preventDefault();
  if ($('fields').disabled) return;
  const input = {
    baseUrl: fields.baseUrl.value, model: fields.model.value, apiKey: fields.apiKey.value,
    clearApiKey: fields.clearApiKey.checked, shopName: fields.shopName.value,
    autoStart: fields.autoStart.checked, updateUrl: fields.updateUrl.value,
  };
  void runAction(async () => {
    const state = await invoke(() => window.assistant.save(input));
    fillSettings(state.settings);
    render(state);
    notice('配置已保存。可以导入资料包或直接启动服务。');
  }, true);
});
bind('start', () => invoke(() => window.assistant.start()), true);
bind('import-catalog', () => invoke(() => window.assistant.importCatalog()), true);
bind('cancel-browser', () => invoke(() => window.assistant.cancelBrowserDownload()));
bind('stop', () => invoke(() => window.assistant.stop()), true);
bind('restart', () => {
  if (window.confirm('重启服务将关闭管理后台和 WhatsApp 窗口，请先保存工作。已有数据和登录目录会保留。继续重启？')) {
    return invoke(() => window.assistant.restart());
  }
}, true);
bind('check-update', () => invoke(() => window.assistant.checkUpdate()));
bind('retry-update', () => invoke(() => retryDownload ? window.assistant.downloadUpdate() : window.assistant.checkUpdate()));
bind('download-update', () => invoke(() => window.assistant.downloadUpdate()));
bind('cancel-update', () => invoke(() => window.assistant.cancelUpdate()));
bind('install-update', () => {
  if (window.confirm('重启并安装更新？本地客服服务和数据库将短暂停止，现有数据和 WhatsApp 登录状态会保留。')) {
    return invoke(() => window.assistant.installUpdate());
  }
}, true);
bind('admin', () => invoke(() => window.assistant.openAdmin()));
bind('logs', () => invoke(() => window.assistant.openLogs()));
bind('credentials', async () => { await invoke(() => window.assistant.copyCredentials()); notice('后台账号密码已复制到剪贴板。'); });
bind('diagnostics', async () => {
  await invoke(() => window.assistant.copyDiagnostics());
  notice('已复制版本、系统和运行状态，不含密钥、日志或客户数据。');
});
window.assistant.onStatus(render);
invoke(() => window.assistant.state()).then(render).catch(() => {});
