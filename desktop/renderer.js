const $ = id => document.getElementById(id);
const form = $('settings');
let filled = false;
const phases = { stopped: '等待启动', starting: '正在准备工作台', running: '客服后台运行中', stopping: '正在停止服务', failed: '需要处理一个问题' };
const states = { stopped: '未连接', starting: '启动中', qr_required: '等待扫码', authenticated: '登录成功，正在同步', initializing: '正在初始化', connected: '已连接', disconnected: '已断开，请重启服务', auth_failure: '登录失败，请重启服务', failed: '连接失败，请查看日志', unknown: '状态暂不可用' };
function notice(text, error = false) { $('notice').textContent = text; $('notice').className = error ? 'error' : ''; }
function render(state) {
  $('version').textContent = `v${state.version}`;
  const needsSetup = !state.configured && state.phase === 'stopped';
  $('phase').textContent = needsSetup ? '请先配置 AI' : (phases[state.phase] || state.phase);
  $('message').textContent = needsSetup ? '填写下方 API 地址、模型名称和密钥，保存后即可启动。' : state.message;
  $('wa').textContent = `WhatsApp ${states[state.whatsapp] || state.whatsapp}`;
  $('wa').className = `pill ${state.whatsapp === 'connected' ? 'connected' : ''}`;
  const idle = ['stopped', 'failed'].includes(state.phase);
  $('fields').disabled = !idle;
  $('start').disabled = !idle || !state.configured;
  $('stop').disabled = state.phase !== 'running';
  $('admin').disabled = state.phase !== 'running';
  $('credentials').disabled = !state.configured;
  if (!filled && state.settings) {
    for (const name of ['shopName', 'baseUrl', 'model']) form.elements[name].value = state.settings[name];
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
      shopName: form.elements.shopName.value, autoStart: form.elements.autoStart.checked,
    }));
    render(state); form.elements.apiKey.value = ''; notice('配置已保存，可以启动服务了。');
  } catch {} finally { $('save').disabled = false; }
});
bind('start', async () => render(await invoke(() => window.assistant.start())));
bind('stop', async () => render(await invoke(() => window.assistant.stop())));
bind('admin', () => invoke(() => window.assistant.openAdmin()));
bind('logs', () => invoke(() => window.assistant.openLogs()));
bind('credentials', async () => { await invoke(() => window.assistant.copyCredentials()); notice('后台账号密码已复制到剪贴板。'); });
window.assistant.onStatus(render);
invoke(() => window.assistant.state()).then(render).catch(() => {});
