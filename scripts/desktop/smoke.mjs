// Runs only against a new temporary cluster. Never reads .env or the live database.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { newConfig } from '../../desktop/config.mjs';
import { DesktopService } from '../../desktop/service.mjs';
import { delay, run } from '../../desktop/process.mjs';
import { PrivateDatabase } from '../../desktop/database.mjs';
import { assertBackendDependencies } from '../../desktop/dependencies.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const resources = process.env.DESKTOP_SMOKE_RESOURCES || join(root, 'dist/desktop');
const manifest = JSON.parse(await readFile(join(resources, 'vendor/manifest.json'), 'utf8'));
const dataDir = await mkdtemp(join(tmpdir(), 'assistant-smoke-'));
const paths = {
  dataDir, backendDir: join(resources, 'backend'), node: resolve(resources, 'vendor', manifest.node),
  pgDir: resolve(resources, 'vendor', manifest.postgres), browser: manifest.browser,
  chrome: manifest.chrome ? resolve(resources, 'vendor', manifest.chrome) : undefined,
};
await assertBackendDependencies(paths.backendDir);
const config = newConfig({ baseUrl: 'http://127.0.0.1:9/v1', model: 'smoke-test', apiKey: '', shopName: 'Installer smoke test', autoStart: false });
const service = new DesktopService(paths, state => console.log(`[${state.phase}] ${state.message}`), options => new PrivateDatabase({
  ...options,
  execute: async (command, args, processOptions) => {
    const label = `${basename(command)} ${args[0]}`;
    console.log(`[database] Starting ${label}`);
    const result = await run(command, args, processOptions);
    console.log(`[database] Completed ${label}`);
    return result;
  },
}));
const require = createRequire(join(paths.backendDir, 'package.json'));
const { Client } = require('pg');
let failed = false;
try {
  await service.start(config);
  const health = await fetch(`${service.origin}/health`);
  assert.equal(health.status, 200);
  const headers = { authorization: service.authorization() };
  const admin = await fetch(`${service.origin}/admin`, { headers });
  assert.equal(admin.status, 200);
  const html = await admin.text();
  const asset = html.match(/src="([^"]+\.js)"/)[1];
  assert.equal((await fetch(new URL(asset, service.origin), { headers })).status, 200);
  assert.equal((await fetch(`${service.origin}/admin/api/products`)).status, 401);
  const client = new Client({ host: '127.0.0.1', port: service.database.port, user: 'assistant', password: config.dbPassword, database: 'ai_assistant' });
  await client.connect();
  const countCatalog = 'SELECT (SELECT COUNT(*) FROM public.products) + (SELECT COUNT(*) FROM public.faqs) + (SELECT COUNT(*) FROM public.knowledge_documents) AS total';
  assert.equal(Number((await client.query(countCatalog)).rows[0].total), 0, 'a fresh desktop database must have an empty catalog');
  assert.equal((await client.query("SELECT extname FROM pg_extension WHERE extname='vector'")).rowCount, 1);
  await client.query('CREATE TABLE public.desktop_smoke_sentinel (value text)');
  await client.query("INSERT INTO public.desktop_smoke_sentinel VALUES ('keep across restart')");
  await client.end();
  // Wait for real browser startup, but never log in or send a WhatsApp message.
  for (let attempt = 0; attempt < 30; attempt++) {
    await service.pollChannels();
    if (service.state.whatsapp === 'qr_required') break;
    if (['failed', 'auth_failure'].includes(service.state.whatsapp)) throw new Error('Bundled WhatsApp browser failed');
    await delay(2000);
  }
  assert.equal(service.state.whatsapp, 'qr_required', 'bundled browser must reach WhatsApp QR login');
  await service.stop();
  await service.start(config);
  const reopened = new Client({ host: '127.0.0.1', port: service.database.port, user: 'assistant', password: config.dbPassword, database: 'ai_assistant' });
  await reopened.connect();
  assert.equal((await reopened.query('SELECT value FROM public.desktop_smoke_sentinel')).rows[0].value, 'keep across restart');
  assert.equal(Number((await reopened.query(countCatalog)).rows[0].total), 0, 'restarting must not import data');
  await reopened.end();
  console.log('PASS: empty catalog, pgvector, admin, assets, auth, WhatsApp QR, stop/restart and data persistence');
} catch (error) {
  failed = true;
  console.error(error);
  for (const file of ['postgres.log', 'backend.log']) {
    const content = await readFile(join(dataDir, 'logs', file), 'utf8').catch(() => '');
    if (content) console.error(`[${file}]\n${content.slice(-8000)}`);
  }
  console.error(`Smoke logs retained at ${join(dataDir, 'logs')}`);
  process.exitCode = 1;
} finally {
  await service.stop();
  if (!failed) await rm(dataDir, { recursive: true, force: true });
}
