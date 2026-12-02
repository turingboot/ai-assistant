const { join } = require('node:path');
const assertNoPrivateConfig = require('./check-package-privacy.cjs');

module.exports = async ({ appOutDir }) => {
  const { assertBackendDependencies } = await import('../../desktop/dependencies.mjs');
  const backend = join(appOutDir, 'resources', 'backend');
  await assertNoPrivateConfig(backend);
  await assertBackendDependencies(backend);
};
