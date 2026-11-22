// The write-only mailbox secret: the IMAP password of a mailbox the owner switches on in Superadmin.
// It lives in <dataDir>/secrets/inbox-imap.json (user-only folder, no Hostinger env change). Nothing here
// returns the password to a route: the status read says only whether one is stored and when it was set.
// The legacy env variable INBOX_IMAP_<NAME>_PASS is never read for a mailbox whose policy uses this store.
import { chmodSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { getPersistentDataDir } from '../../data/storage-path.js';
import { secretStoreFor } from '../../data/secret-store.js';
import { mailboxPolicy } from './mailbox-config.js';

const FILE_NAME = 'inbox-imap.json';
export const MAX_PASSWORD_LENGTH = 256;

function fileOf(dataDir) {
  const dir = dataDir || getPersistentDataDir();
  const store = secretStoreFor(dir);
  store.privateFolder('secrets');
  return store.pathOf(FILE_NAME);
}

function readAll(file) {
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeAll(file, data) {
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  try { chmodSync(tmp, 0o600); } catch { /* best effort, as the secret store */ }
  renameSync(tmp, file);
}

function key(mailbox) {
  return String(mailbox || '').trim().toLowerCase();
}

/** True for a mailbox whose password comes only from this store (never from env). */
export function usesSecretStore(mailbox) {
  const policy = mailboxPolicy(key(mailbox));
  return Boolean(policy && policy.mode === 'classify-file');
}

export function setMailboxPassword(mailbox, password, { dataDir, now = () => new Date() } = {}) {
  const email = key(mailbox);
  if (!usesSecretStore(email)) return { ok: false, code: 'mailbox-not-allowed' };
  const value = String(password ?? '');
  if (!value.trim() || value.length > MAX_PASSWORD_LENGTH || /[\r\n\0]/.test(value)) return { ok: false, code: 'bad-password' };
  const file = fileOf(dataDir);
  const all = readAll(file);
  all[email] = { pass: value, setAt: now().toISOString() };
  writeAll(file, all);
  return { ok: true, setAt: all[email].setAt };
}

export function deleteMailboxPassword(mailbox, { dataDir } = {}) {
  const email = key(mailbox);
  if (!usesSecretStore(email)) return { ok: false, code: 'mailbox-not-allowed' };
  const file = fileOf(dataDir);
  const all = readAll(file);
  const had = Boolean(all[email]);
  delete all[email];
  if (Object.keys(all).length) writeAll(file, all);
  else if (existsSync(file)) unlinkSync(file);
  return { ok: true, removed: had };
}

/** Status only: never the value. */
export function mailboxPasswordStatus(mailbox, { dataDir } = {}) {
  const email = key(mailbox);
  if (!usesSecretStore(email)) return { mailbox: email, configured: false, setAt: '' };
  const row = readAll(fileOf(dataDir))[email];
  return { mailbox: email, configured: Boolean(row?.pass), setAt: row?.pass ? String(row.setAt || '') : '' };
}

/** For the IMAP credentials only. */
export function readMailboxPassword(mailbox, { dataDir } = {}) {
  const email = key(mailbox);
  if (!usesSecretStore(email)) return '';
  const row = readAll(fileOf(dataDir))[email];
  return row?.pass ? String(row.pass) : '';
}
