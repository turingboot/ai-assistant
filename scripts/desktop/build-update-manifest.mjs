import { createPrivateKey, sign } from 'node:crypto';
import { readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DEFAULT_UPDATE_FEED_URL, parseSemver, sha256File, validateManifest } from '../../desktop/updater.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export async function readReleaseVersion(rootDir = projectRoot) {
  const readVersion = async path => JSON.parse(await readFile(join(rootDir, path), 'utf8')).version;
  const [version, desktopVersion] = await Promise.all([readVersion('package.json'), readVersion('desktop/package.json')]);
  if (version !== desktopVersion) {
    throw new Error(`Package version mismatch: package.json (${version}) and desktop/package.json (${desktopVersion})`);
  }
  if (!parseSemver(version)) throw new Error(`Invalid package version: ${version}`);
  return version;
}

export async function buildUpdateManifest({
  rootDir = projectRoot,
  dir = join(rootDir, 'dist/installer'),
  notes = process.env.RELEASE_NOTES || '',
  minVersion = process.env.MIN_UPGRADEABLE_VERSION || '',
  privateKeyPem = process.env.UPDATE_SIGNING_PRIVATE_KEY || '',
} = {}) {
  const version = await readReleaseVersion(rootDir);
  const entries = await readdir(dir, { withFileTypes: true });
  const installers = entries.filter(entry => entry.isFile() && /\.exe$/i.test(entry.name));
  if (installers.length !== 1) throw new Error(`Expected exactly one Windows installer (.exe) in ${dir}`);

  const filename = installers[0].name;
  const installerPath = join(dir, filename);
  const blockMapPath = installerPath + '.blockmap';
  const hasBlockMap = entries.some(entry => entry.isFile() && entry.name === filename + '.blockmap');
  const manifest = {
    schemaVersion: 1,
    channel: 'stable',
    version,
    publishedAt: new Date().toISOString(),
    notes: notes.split(/\r?\n/).map(line => line.trim()).filter(Boolean),
    ...(minVersion.trim() && { minUpgradeableVersion: minVersion.trim() }),
    windowsX64: {
      installer: {
        url: filename, sha256: await sha256File(installerPath), size: (await stat(installerPath)).size,
        ...(hasBlockMap && { blockMap: { sha256: await sha256File(blockMapPath), size: (await stat(blockMapPath)).size } }),
      },
    },
  };
  validateManifest(manifest, DEFAULT_UPDATE_FEED_URL);
  const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  const manifestPath = join(dir, 'manifest.json');
  const signaturePath = manifestPath + '.sig';
  if (privateKeyPem.trim()) {
    const key = createPrivateKey({ key: privateKeyPem, format: 'pem', type: 'pkcs8' });
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('UPDATE_SIGNING_PRIVATE_KEY must be an Ed25519 private key');
    await writeFile(signaturePath, sign(null, bytes, key).toString('base64') + '\n');
  } else {
    await rm(signaturePath, { force: true });
  }
  await writeFile(manifestPath, bytes);
  return manifest;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { values } = parseArgs({
    options: { dir: { type: 'string' }, notes: { type: 'string' }, 'min-version': { type: 'string' } },
  });
  const manifest = await buildUpdateManifest({ dir: values.dir, notes: values.notes, minVersion: values['min-version'] });
  console.log(`Built manifest for ${manifest.windowsX64.installer.url}`);
}
