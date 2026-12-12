const { join } = require('node:path');
const { access } = require('node:fs/promises');
const assertNoPrivateConfig = require('./check-package-privacy.cjs');

module.exports = async ({ appOutDir }) => {
  const { assertBackendDependencies } = await import('../../desktop/dependencies.mjs');
  const backend = join(appOutDir, 'resources', 'backend');
  await assertNoPrivateConfig(backend);
  await assertNoPrivateConfig(join(appOutDir, 'resources', 'vendor'), { vendor: true });
  await assertBackendDependencies(backend);
  await access(join(backend, 'db/migrations/001_postgres.sql'));
  await access(join(backend, 'scripts/import-catalog.js'));
  console.log('Verified packaged migrations and manual importer. No seed or catalog included.');
};
