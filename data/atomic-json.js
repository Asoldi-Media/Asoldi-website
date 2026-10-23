/**
 * Small JSON files on the data disk that are read on hot paths (token checks,
 * webhook auth): an mtime-checked cache, atomic replace on write, and an
 * exclusive create so two booting processes cannot write two different values.
 */
import { randomBytes } from 'crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'fs';
import { dirname } from 'path';

const cache = new Map();

function parse(path) {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// Another process's write shows up here within this long; writes from this process at once.
const STAT_TTL_MS = 1000;

/** Parsed object, or null when the file is missing or not a JSON object. */
export function readJsonCached(path) {
  const now = Date.now();
  const hit = cache.get(path);
  if (hit && now - hit.checkedAt < STAT_TTL_MS) return hit.value;
  let mtimeMs = -1;
  try {
    // Called on every token check: a missing file must not cost an exception.
    const stat = statSync(path, { throwIfNoEntry: false });
    if (stat) mtimeMs = stat.mtimeMs;
  } catch {
    mtimeMs = -1;
  }
  if (mtimeMs < 0) {
    cache.set(path, { mtimeMs, value: null, checkedAt: now });
    return null;
  }
  if (hit && hit.mtimeMs === mtimeMs) {
    hit.checkedAt = now;
    return hit.value;
  }
  const value = parse(path);
  cache.set(path, { mtimeMs, value, checkedAt: now });
  return value;
}

function remember(path, value) {
  try {
    cache.set(path, { mtimeMs: statSync(path).mtimeMs, value, checkedAt: Date.now() });
  } catch {
    cache.delete(path);
  }
  return value;
}

function tmpPathFor(path) {
  return `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
}

function serialize(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function writeJsonAtomic(path, value, { mode = 0o600, dirMode = 0o700 } = {}) {
  mkdirSync(dirname(path), { recursive: true, mode: dirMode });
  const tmp = tmpPathFor(path);
  writeFileSync(tmp, serialize(value), { mode });
  try {
    renameSync(tmp, path);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
  return remember(path, value);
}

/** Writes `value` only when the file does not exist; returns whatever the file holds afterwards. */
export function createJsonOnce(path, value, { mode = 0o600, dirMode = 0o700 } = {}) {
  mkdirSync(dirname(path), { recursive: true, mode: dirMode });
  const tmp = tmpPathFor(path);
  writeFileSync(tmp, serialize(value), { mode });
  try {
    linkSync(tmp, path);
    return remember(path, value);
  } catch (error) {
    if (error?.code === 'EEXIST') return remember(path, parse(path));
    if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(error?.code)) throw error;
    // File systems without hard links: exclusive create still keeps the first writer.
    try {
      writeFileSync(path, serialize(value), { flag: 'wx', mode });
      return remember(path, value);
    } catch (inner) {
      if (inner?.code === 'EEXIST') return remember(path, parse(path));
      throw inner;
    }
  } finally {
    try { unlinkSync(tmp); } catch { /* already gone */ }
  }
}

export function clearJsonCacheForTests() {
  cache.clear();
}
