// Whether the owner has left payment test mode for one client.
//
// One JSON file under the hub data dir. Every change is appended to history
// (the newest 50 kept) under the same file lock the approval store uses, so two
// writers cannot drop each other's entry. A test client or a test site is refused
// and nothing is written. No network.
import { hotPath, readHotJson, updateHotJson } from './hot-store.js';
import { isTestClient, isTestSite } from './test-clients.js';

export const PAYMENTS_LIVE_FILE = 'payments-live.json';
const HISTORY_MAX = 50;

function text(value, max = 200) {
  return String(value ?? '').trim().slice(0, max);
}

function isPlain(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanId(value) {
  const id = text(value, 80);
  if (!id || id.includes('..') || /[\\/\0]/.test(id)) return '';
  return id;
}

function atOf(now) {
  const ms = typeof now === 'number' ? now : Date.parse(String(now ?? ''));
  if (!Number.isFinite(ms)) return '';
  return new Date(ms).toISOString();
}

function cleanEntry(raw) {
  if (!isPlain(raw)) return null;
  return {
    live: raw.live === true,
    by: text(raw.by, 120),
    at: atOf(raw.at),
    reason: text(raw.reason, 300),
  };
}

function cleanRecord(raw) {
  if (!isPlain(raw)) return null;
  const history = (Array.isArray(raw.history) ? raw.history : []).map(cleanEntry).filter((entry) => entry && entry.at).slice(-HISTORY_MAX);
  return {
    live: raw.live === true,
    by: text(raw.by, 120),
    at: atOf(raw.at),
    reason: text(raw.reason, 300),
    history,
  };
}

function copyRecord(record) {
  return {
    live: record.live === true,
    by: record.by,
    at: record.at,
    reason: record.reason,
    history: record.history.map((entry) => ({ live: entry.live, by: entry.by, at: entry.at, reason: entry.reason })),
  };
}

function storePath(dataDir) {
  return hotPath(PAYMENTS_LIVE_FILE, { dataDir });
}

function testRefusal(options) {
  const client = options?.client;
  const site = options?.site;
  if (isTestClient(client) || isTestSite(site) || isTestSite(client?.hubSite) || isTestSite(client?.site)) {
    return { ok: false, code: 'test-site' };
  }
  return null;
}

/** `{ live: false }` when this client has no record. */
export function readPaymentsLive(clientId, { dataDir } = {}) {
  const id = cleanId(clientId);
  if (!id) return { live: false };
  const doc = readHotJson(storePath(dataDir), { fresh: true });
  const record = cleanRecord(isPlain(doc?.clients) ? doc.clients[id] : null);
  return record ? copyRecord(record) : { live: false };
}

/**
 * Sets or clears the record. Refuses a test client or a test site with
 * `{ ok: false, code: 'test-site' }` and writes nothing.
 * `afterRead` runs inside the file lock, after the current file is read.
 */
export function setPaymentsLive(clientId, options = {}) {
  const blocked = testRefusal(options);
  if (blocked) return blocked;
  const id = cleanId(clientId);
  if (!id) return { ok: false, code: 'client-required' };
  if (typeof options.live !== 'boolean') return { ok: false, code: 'bad-live' };
  const at = atOf(options.now === undefined ? Date.now() : options.now);
  if (!at) return { ok: false, code: 'bad-now' };
  const entry = {
    live: options.live,
    by: text(options.by, 120),
    at,
    reason: text(options.reason, 300),
  };
  let record = null;
  updateHotJson(storePath(options.dataDir), (current) => {
    if (typeof options.afterRead === 'function') options.afterRead(current);
    const clients = {};
    const source = isPlain(current?.clients) ? current.clients : {};
    for (const [key, value] of Object.entries(source)) {
      const cleanedId = cleanId(key);
      const cleaned = cleanRecord(value);
      if (cleanedId && cleaned) clients[cleanedId] = cleaned;
    }
    const previous = clients[id]?.history || [];
    record = { ...entry, history: [...previous, entry].slice(-HISTORY_MAX) };
    clients[id] = record;
    return { version: 1, clients };
  });
  return { ok: true, record: copyRecord(record) };
}
