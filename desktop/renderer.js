const $ = id => document.getElementById(id);
const form = $('settings');
let filled = false;
let retryDownload = false;
const phases = { stopped: '等待启动', starting: '正在准备工作台', running: '客服后台运行中', stopping: '正在停止服务', failed: '需要处理一个问题' };
const states = { stopped: '未连接', starting: '启动中', qr_required: '等待扫码', authenticated: '登录成功，正在同步', initializing: '正在初始化', connected: '已连接', disconnected: '已断开，请重启服务', auth_failure: '登录失败，请重启服务', failed: '连接失败，请查看日志', unknown: '状态暂不可用' };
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
function render(state) {
  $('version').textContent = `v${state.version}`;
  renderUpdate(state.update);
  const needsSetup = !state.configured && state.phase === 'stopped';
  $('phase').textContent = needsSetup ? '请先配置 AI' : (phases[state.phase] || state.phase);
  $('message').textContent = needsSetup ? '填写下方 API 地址、模型名称和密钥，保存后即可启动。' : state.message;
  $('wa').textContent = `WhatsApp ${states[state.whatsapp] || state.whatsapp}`;
  $('wa').className = `pill ${state.whatsapp === 'connected' ? 'connected' : ''}`;
  const installing = state.update.phase === 'installing';
  const idle = ['stopped', 'failed'].includes(state.phase) && !installing;
  $('fields').disabled = !idle;
  $('start').disabled = !idle || !state.configured;
  $('stop').disabled = installing || state.phase !== 'running';
  $('admin').disabled = installing || state.phase !== 'running';
  $('credentials').disabled = !state.configured;
  if (!filled && state.settings) {
    for (const name of ['shopName', 'baseUrl', 'model', 'updateUrl']) form.elements[name].value = state.settings[name] || '';
    form.elements.autoStart.checked = state.settings.autoStart;
    filled = true;
  }
  if (state.settings?.hasApiKey) form.elements.apiKey.placeholder = '密钥已保存；留空则保持原值';
}
async function invoke(operation) {
  try {
    const response = await operation();
    if (!response.ok) throw new Error(response.error);
    return response.value;
  } catch (error) { notice(error.message, true); throw error; }
}
function bind(id, callback) {
  $(id).addEventListener('click', async () => {
    $(id).disabled = true;
    notice('');
    try { await callback(); } catch { /* surfaced by invoke */ }
    finally { try { render(await invoke(() => window.assistant.state())); } catch {} }
  });
}
form.addEventListener('submit', async event => {
  event.preventDefault(); $('save').disabled = true;
  try {
    const state = await invoke(() => window.assistant.save({
      baseUrl: form.elements.baseUrl.value, model: form.elements.model.value, apiKey: form.elements.apiKey.value,
      shopName: form.elements.shopName.value, autoStart: form.elements.autoStart.checked, updateUrl: form.elements.updateUrl.value,
    }));
    render(state); form.elements.apiKey.value = ''; notice('配置已保存，可以启动服务了。');
  } catch {} finally { $('save').disabled = false; }
});
bind('start', async () => render(await invoke(() => window.assistant.start())));
bind('stop', async () => render(await invoke(() => window.assistant.stop())));
bind('check-update', () => invoke(() => window.assistant.checkUpdate()));
bind('retry-update', () => invoke(() => retryDownload ? window.assistant.downloadUpdate() : window.assistant.checkUpdate()));
bind('download-update', () => invoke(() => window.assistant.downloadUpdate()));
bind('cancel-update', () => invoke(() => window.assistant.cancelUpdate()));
bind('install-update', () => {
  if (window.confirm('重启并安装更新？本地客服服务和数据库将短暂停止，现有数据和 WhatsApp 登录状态会保留。')) {
    return invoke(() => window.assistant.installUpdate());
  }
});
bind('admin', () => invoke(() => window.assistant.openAdmin()));
bind('logs', () => invoke(() => window.assistant.openLogs()));
bind('credentials', async () => { await invoke(() => window.assistant.copyCredentials()); notice('后台账号密码已复制到剪贴板。'); });
window.assistant.onStatus(render);
invoke(() => window.assistant.state()).then(render).catch(() => {});
