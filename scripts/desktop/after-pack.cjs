const { join } = require('node:path');
const { readFile } = require('node:fs/promises');
const assertNoPrivateConfig = require('./check-package-privacy.cjs');

module.exports = async ({ appOutDir }) => {
  const { assertBackendDependencies } = await import('../../desktop/dependencies.mjs');
  const { checkReleaseSeed } = await import('./release-seed.mjs');
  const backend = join(appOutDir, 'resources', 'backend');
  await assertNoPrivateConfig(backend);
  await assertBackendDependencies(backend);
  checkReleaseSeed(await readFile(join(backend, 'db/seed-data.sql'), 'utf8'));
  console.log('Verified desktop seed in the packaged backend.');
};
