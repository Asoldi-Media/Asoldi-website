// The prefilter's own log: one content-free row per mail the damian@ prefilter decided on:
// {at, mailbox, reason, senderHash}. No subject, no address, no text. Rows older than the retention
// (settings retention.inboxSkipLogDays, default 30) are dropped on every write.
import { join } from 'node:path';
import { updateJsonLocked, readJsonFresh } from '../../data/atomic-json.js';
import { getPersistentDataDir } from '../../data/storage-path.js';

export const SKIP_LOG_FILE = 'inbox-skip-log.json';
const MAX_ROWS = 5000;

function pathOf(dataDir) {
  return join(dataDir || getPersistentDataDir(), SKIP_LOG_FILE);
}

function cleanRow(row = {}) {
  return {
    at: String(row.at || ''),
    mailbox: String(row.mailbox || ''),
    reason: String(row.reason || ''),
    senderHash: String(row.senderHash || ''),
  };
}

export function appendSkipLogRows(rows = [], { dataDir, retentionDays = 30, now = new Date() } = {}) {
  const list = (Array.isArray(rows) ? rows : []).map(cleanRow);
  if (!list.length) return 0;
  const cutoff = now.getTime() - Math.max(1, Number(retentionDays) || 30) * 86_400_000;
  const logPath = pathOf(dataDir);
  updateJsonLocked(logPath, (current) => {
    const kept = (Array.isArray(current?.rows) ? current.rows : []).filter((row) => Date.parse(row?.at) >= cutoff);
    return { version: 1, rows: [...kept, ...list].slice(-MAX_ROWS) };
  });
  return list.length;
}

export function readSkipLog({ dataDir } = {}) {
  const current = readJsonFresh(pathOf(dataDir));
  return Array.isArray(current?.rows) ? current.rows : [];
}
