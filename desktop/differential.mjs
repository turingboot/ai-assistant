import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { gunzipSync } from 'node:zlib';
import { run } from './process.mjs';

export const MAX_BLOCK_MAP_BYTES = 2 * 1024 * 1024;

// NSIS keeps the exact previous installer here, including for manual installs.
// The directory is derived from desktop/package.json's name, not productName.
export function nsisCache(localAppData) {
  return join(localAppData, 'ai-assistant-desktop-updater', 'installer.exe');
}

function parseBlocks(bytes, expectedSize) {
  if (bytes.length > MAX_BLOCK_MAP_BYTES) throw new Error('分块索引过大');
  const map = JSON.parse(gunzipSync(bytes, { maxOutputLength: 4 * 1024 * 1024 }).toString('utf8'));
  const file = map?.files?.[0];
  if (map?.version !== '2' || map.files?.length !== 1 || file?.offset !== 0 ||
    !Array.isArray(file.sizes) || !Array.isArray(file.checksums) ||
    file.sizes.length !== file.checksums.length || file.sizes.length > 100000) {
    throw new Error('不支持的分块索引');
  }
  let offset = 0;
  const blocks = file.sizes.map((length, i) => {
    const checksum = file.checksums[i];
    if (!Number.isSafeInteger(length) || length <= 0 || length > 1024 * 1024 ||
      typeof checksum !== 'string' || !/^[A-Za-z0-9+/]{24}$/.test(checksum)) throw new Error('无效的分块记录');
    const block = { offset, length, key: length + ':' + checksum };
    offset += length;
    return block;
  });
  if (offset !== expectedSize) throw new Error('分块索引与安装包大小不符');
  return blocks;
}

function planRanges(previous, target) {
  const offsets = new Map(previous.map(block => [block.key, block.offset]));
  const ranges = [];
  for (const block of target) {
    const source = offsets.get(block.key);
    const last = ranges.at(-1);
    const contiguous = last && (source === undefined
      ? last.source === undefined
      : last.source !== undefined && last.source + last.length === source);
    if (contiguous) last.length += block.length;
    else ranges.push({ start: block.offset, length: block.length, source });
  }

  // One range per request. Bridge short gaps to avoid hundreds of CDN redirects.
  const merged = [];
  for (const range of ranges) {
    if (range.source !== undefined && range.length < 128 * 1024) range.source = undefined;
    const last = merged.at(-1);
    if (last && last.source === undefined && range.source === undefined) last.length += range.length;
    else merged.push(range);
  }
  return merged;
}

async function* fetchRange(fetchAsset, installer, range, signal) {
  const { start, length } = range;
  const end = start + length - 1;
  const response = await fetchAsset(installer.url, { range: `bytes=${start}-${end}`, 'accept-encoding': 'identity' }, signal);
  if (!response.body || response.status !== 206 ||
      response.headers.get('content-range')?.toLowerCase() !== `bytes ${start}-${end}/${installer.size}`) {
    await response.body?.cancel();
    throw new Error('更新源不支持所需的分段下载');
  }
  let received = 0;
  for await (const chunk of response.body) {
    received += chunk.length;
    if (received > length) throw new Error('增量更新数据超出分段范围');
    yield chunk;
  }
  if (received !== length) throw new Error('增量更新数据不完整');
}

export async function downloadDifferential({ base, installer, partPath, fetchMap, fetchAsset, signal, report }) {
  const stat = await lstat(base.path);
  if (!stat.isFile() || !stat.size || stat.size > 1024 ** 3) return false;
  const target = parseBlocks(await fetchMap(), installer.size);
  signal.throwIfAborted();
  // Compute the old index locally with the same chunker as electron-builder.
  // This works with mirrors that only host the current release.
  const temp = await mkdtemp(join(dirname(partPath), 'blockmap-'));
  let ranges;
  try {
    const mapPath = join(temp, 'base.blockmap');
    await run(base.node, [base.script, base.path, mapPath], { signal, timeout: 120000 });
    signal.throwIfAborted();
    const previous = parseBlocks(await readFile(mapPath), stat.size);
    ranges = planRanges(previous, target);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  const remote = ranges.filter(range => range.source === undefined);
  const total = remote.reduce((sum, range) => sum + range.length, 0);
  if (remote.length > 64 || total + installer.blockMap.size >= installer.size * 0.9) return false;
  let received = 0;
  report(received, total);
  async function* assemble() {
    for (const range of ranges) {
      signal.throwIfAborted();
      if (range.source === undefined) {
        for await (const chunk of fetchRange(fetchAsset, installer, range, signal)) {
          received += chunk.length;
          report(received, total);
          yield chunk;
        }
      } else {
        yield* createReadStream(base.path, { start: range.source, end: range.source + range.length - 1, signal });
      }
    }
  }
  const writer = createWriteStream(partPath, { flags: 'wx', mode: 0o600 });
  const writerClosed = new Promise(resolve => writer.once('close', resolve));
  try {
    await pipeline(assemble(), writer, { signal });
  } catch (error) {
    // The first request can fail before the file opens. On Windows the full
    // download must wait for the write handle to close before reusing the path.
    writer.destroy();
    await writerClosed;
    throw error;
  }
  return true;
}
