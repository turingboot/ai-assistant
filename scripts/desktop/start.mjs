import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { access } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const backend = join(root, 'dist/desktop/backend');
for (const file of ['src/index.js', 'db/migrations/001_postgres.sql', 'scripts/import-catalog.js', 'node_modules/pg/package.json']) {
  await access(join(backend, file)).catch(() => { throw new Error('桌面后台尚未构建，请先运行 npm run desktop:prepare'); });
}
await access(join(root, 'dist/desktop/vendor/manifest.json')).catch(() => {
  throw new Error('桌面运行环境尚未准备，请参阅 docs/WINDOWS-INSTALLER.md');
});
const electron = createRequire(import.meta.url)('electron');
const child = spawn(electron, [join(root, 'desktop'), ...process.argv.slice(2)], {
  cwd: root, env: process.env, stdio: 'inherit', shell: false,
});
child.once('error', error => { console.error(error.message); process.exitCode = 1; });
child.once('close', code => { process.exitCode = code ?? 1; });
