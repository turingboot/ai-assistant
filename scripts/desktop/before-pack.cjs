const { readFile, access, readdir } = require('node:fs/promises');
const { resolve, join, isAbsolute } = require('node:path');
const assertNoPrivateConfig = require('./check-package-privacy.cjs');
module.exports = async context => {
  if (context.electronPlatformName !== 'win32') throw new Error('This installer configuration targets Windows x64 only.');
  const { readReleaseVersion } = await import('./build-update-manifest.mjs');
  await readReleaseVersion();
  const resources = resolve(__dirname, '../../dist/desktop');
  const { assertBackendDependencies } = await import('../../desktop/dependencies.mjs');
  await assertBackendDependencies(join(resources, 'backend'));
  await assertNoPrivateConfig(join(resources, 'backend'));
  await assertNoPrivateConfig(join(resources, 'vendor'), { vendor: true });
  const manifest = JSON.parse(await readFile(join(resources, 'vendor/manifest.json'), 'utf8'));
  const backend = JSON.parse(await readFile(join(resources, 'backend/BUILD-INFO.json'), 'utf8'));
  if (manifest.platform !== 'win32' || manifest.arch !== 'x64' || backend.platform !== 'win32' || backend.arch !== 'x64') {
    throw new Error('Prepare runtimes AND backend dependencies on Windows x64 before packaging. Mac/Linux native modules cannot be shipped.');
  }
  const { browserDependencies, validateBrowser } = await import('../../desktop/browser.mjs');
  validateBrowser(manifest.browser);
  const { puppeteer } = browserDependencies(join(resources, 'backend'));
  if (manifest.browser.version !== require(puppeteer).PUPPETEER_REVISIONS.chrome) {
    throw new Error('Browser version does not match the packaged Puppeteer dependency, run desktop:vendor:windows again');
  }
  if ('chrome' in manifest || (await readdir(join(resources, 'vendor'))).some(entry => entry.toLowerCase() === 'browser')) {
    throw new Error('Unexpected bundled browser, run desktop:vendor:windows again');
  }
  for (const key of ['node', 'postgres']) {
    if (typeof manifest[key] !== 'string' || isAbsolute(manifest[key]) || manifest[key].split(/[\\/]/).includes('..')) throw new Error(`Invalid bundled runtime path: ${key}`);
    await access(join(resources, 'vendor', manifest[key]));
  }
  for (const file of ['bin/initdb.exe', 'bin/pg_ctl.exe', 'lib/vector.dll', 'share/extension/vector.control']) {
    await access(join(resources, 'vendor', manifest.postgres, file));
  }
  for (const file of ['src/index.js', 'scripts/import-catalog.js', 'scripts/installer-blockmap.cjs', 'db/migrations/001_postgres.sql', 'public/admin-ui/index.html', 'node_modules/pg/package.json']) {
    await access(join(resources, 'backend', file));
  }
};
