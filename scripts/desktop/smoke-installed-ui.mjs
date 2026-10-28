import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { availablePort, delay, run } from '../../desktop/process.mjs';

if (process.platform !== 'win32' || process.env.GITHUB_ACTIONS !== 'true') throw new Error('Run this test only on a fresh Windows Actions runner.');
const installDir = resolve(process.argv[2]);
const dataDir = join(process.env.APPDATA, 'AI Assistant');
assert.equal(existsSync(dataDir), false, 'Refusing to use existing desktop settings or data');
const require = createRequire(import.meta.url);
const puppeteer = require(require.resolve('puppeteer', { paths: [require.resolve('whatsapp-web.js')] }));
const port = await availablePort();
const child = spawn(join(installDir, 'AI Assistant.exe'), [`--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1'], { stdio: 'ignore', shell: false });
let browser, page, launchError;
child.once('error', error => { launchError = error; });
async function waitForState(predicate, label, timeout = 120000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const result = await page.evaluate(() => window.assistant.state());
    assert.equal(result.ok, true);
    if (result.value.phase === 'failed') throw new Error(`Desktop failed: ${result.value.message}`);
    if (predicate(result.value)) return result.value;
    await delay(500);
  }
  throw new Error(`Timed out: ${label}`);
}
try {
  for (let attempt = 0; attempt < 60; attempt++) {
    if (launchError) throw launchError;
    if (child.exitCode !== null) throw new Error(`Installed Electron exited: ${child.exitCode}`);
    try { browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}` }); break; }
    catch { await delay(500); }
  }
  assert.ok(browser, 'Installed Electron must expose its test debugging connection');
  const target = await browser.waitForTarget(target => target.url().startsWith('file:') && target.url().endsWith('/index.html'));
  page = await target.page();
  await page.waitForFunction(() => !!window.assistant);
  await waitForState(state => !state.configured && state.phase === 'stopped', 'first-run settings');
  const placeholder = 'installer-smoke-placeholder';
  await page.type('input[name=baseUrl]', 'http://127.0.0.1:9/v1');
  await page.type('input[name=model]', 'smoke-test');
  await page.type('input[name=apiKey]', placeholder);
  await page.click('#save');
  await waitForState(state => state.configured, 'save settings');
  assert.equal((await readFile(join(dataDir, 'settings.enc'))).includes(Buffer.from(placeholder)), false, 'Settings must be encrypted by Windows');
  await page.click('#start');
  const running = await waitForState(state => state.phase === 'running' && state.whatsapp === 'qr_required', 'installed backend and WhatsApp QR');
  const origin = new URL(running.url).origin;
  assert.equal((await fetch(`${origin}/health`)).status, 200);
  await page.click('#admin');
  const admin = await (await browser.waitForTarget(target => target.url().startsWith(`${origin}/admin`))).page();
  await admin.waitForFunction(() => !!document.body);
  assert.equal(await admin.evaluate(async () => (await fetch('/admin/api/products')).status), 200);
  await page.click('#stop');
  await waitForState(state => state.phase === 'stopped', 'stop installed service');
  console.log('PASS: installed Electron, manual setup, Windows encrypted settings, backend, WhatsApp QR, admin authentication and stop');
} finally {
  if (page && !page.isClosed()) await Promise.race([page.evaluate(() => window.assistant.stop()).catch(() => {}), delay(15000)]);
  await browser?.disconnect();
  if (child.pid && child.exitCode === null) await run('taskkill.exe', ['/PID', String(child.pid), '/T', '/F']).catch(() => {});
  const manifest = JSON.parse(await readFile(join(installDir, 'resources/vendor/manifest.json'), 'utf8'));
  if (existsSync(join(dataDir, 'postgres/postmaster.pid'))) {
    await run(join(installDir, 'resources/vendor', manifest.postgres, 'bin/pg_ctl.exe'), ['stop', '-D', join(dataDir, 'postgres'), '-m', 'fast', '-w', '-t', '15'], { timeout: 20000 }).catch(() => {});
  }
  await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
