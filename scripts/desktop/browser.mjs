import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { browserDependencies, downloadChrome, validateBrowser } from '../../desktop/browser.mjs';

const resources = resolve(dirname(fileURLToPath(import.meta.url)), '../../dist/desktop');
const { puppeteer } = browserDependencies(resolve(resources, 'backend'));
const { PUPPETEER_REVISIONS } = createRequire(import.meta.url)(puppeteer);
const vendor = resolve(resources, 'vendor');
const manifestPath = resolve(vendor, 'manifest.json');
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
const version = PUPPETEER_REVISIONS.chrome;
console.log(`Fingerprinting Chrome for Testing ${version} for on-demand installation`);
manifest.browser = await downloadChrome(version);
validateBrowser(manifest.browser);
// Remove the previous installer layout on incremental builds.
await rm(resolve(vendor, 'browser'), { recursive: true, force: true });
delete manifest.chrome;
delete manifest.chromeVersion;
await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
console.log(`Chrome for Testing ${version} · ${manifest.browser.size} bytes · SHA-256 ${manifest.browser.sha256}`);
