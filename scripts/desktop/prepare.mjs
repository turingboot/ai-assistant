import { spawn } from 'node:child_process';
import { cp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareBootstrap } from './bootstrap.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const output = join(root, 'dist', 'desktop', 'backend');
async function execute(file, args, cwd = root) {
  await new Promise((accept, reject) => {
    const { DESKTOP_BOOTSTRAP_ENV: _privateProfile, ...buildEnv } = process.env;
    const child = spawn(file, args, { cwd, env: { ...buildEnv, PUPPETEER_SKIP_DOWNLOAD: 'true', ELECTRON_SKIP_BINARY_DOWNLOAD: 'true' }, stdio: 'inherit', shell: false });
    child.once('error', reject);
    child.once('close', code => code === 0 ? accept() : reject(new Error(`Build exited: ${code}`)));
  });
}
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
await prepareBootstrap(root, output);
await execute(process.execPath, [join(root, 'node_modules/vite/bin/vite.js'), 'build', '--config', 'vite.admin.config.ts']);
await execute(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.desktop.json']);
// Explicit allowlist: never bundle .env, a live database, browser sessions or the repository.
for (const name of ['package.json', 'package-lock.json', 'db/migrations', 'db/seed-data.sql', 'public/admin-ui']) {
  await cp(join(root, name), join(output, name), { recursive: true });
}
for (const skill of await readdir(join(root, 'src/brain/skills'), { withFileTypes: true })) {
  if (skill.isDirectory()) await cp(join(root, 'src/brain/skills', skill.name), join(output, 'src/brain/skills', skill.name), { recursive: true });
}
for (const name of await readdir(join(root, 'scripts'))) {
  if (name.endsWith('.py')) await cp(join(root, 'scripts', name), join(output, 'scripts', name));
}
// Install production modules on the target OS so optional native addons match Windows.
if (process.platform === 'win32') await execute('cmd.exe', ['/d', '/s', '/c', 'npm.cmd ci --omit=dev --no-audit --no-fund'], output);
else await execute('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund'], output);
await writeFile(join(output, 'BUILD-INFO.json'), JSON.stringify({ platform: process.platform, arch: process.arch, builtAt: new Date().toISOString() }, null, 2));
console.log(`Prepared backend: ${output}`);
