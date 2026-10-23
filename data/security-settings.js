/**
 * Hub token policy kept on the data disk (no env change needed):
 *
 * <dataDir>/security-settings.json
 *   { version, maxTokenAgeDays, revokedBefore: { all, admin, staff, client }, updatedAt, updatedBy }
 *   revokedBefore.<scope>: tokens of that class issued before this ISO time are refused.
 *
 * <dataDir>/token-revocations.json
 *   { version, subjects: { "u:<userId>" | "admin:<username>": { tokenVersion, revokedAt, reason } } }
 *   A token carries `tv` (the subject's tokenVersion when it was signed). Bumping the
 *   version logs that user out everywhere.
 *
 * Neither file holds a secret. They are written atomically, without the
 * data/backups snapshots, so a restore of old JSON cannot undo a revocation.
 */
import { join } from 'path';
import { readJsonCached, writeJsonAtomic } from './atomic-json.js';
import { getPersistentDataDir } from './storage-path.js';

export const DEFAULT_MAX_TOKEN_AGE_DAYS = 30;
export const REVOKE_SCOPES = ['all', 'admin', 'staff', 'client'];
const MAX_TOKEN_AGE_DAYS_LIMIT = 365;

// The data dir is fixed for the life of the process; resolve it once (this runs on every token check).
let defaultDataDir = '';
function dirOf(dataDir) {
  if (dataDir) return dataDir;
  if (!defaultDataDir) defaultDataDir = getPersistentDataDir();
  return defaultDataDir;
}

export function securitySettingsPath(dataDir) {
  return join(dirOf(dataDir), 'security-settings.json');
}

export function tokenRevocationsPath(dataDir) {
  return join(dirOf(dataDir), 'token-revocations.json');
}

function cleanDays(value) {
  const days = Number(value);
  if (!Number.isFinite(days) || days <= 0) return null;
  return Math.min(Math.round(days * 100) / 100, MAX_TOKEN_AGE_DAYS_LIMIT);
}

function cleanIso(value) {
  const ms = Date.parse(String(value || ''));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function readSecuritySettings({ dataDir } = {}) {
  const raw = readJsonCached(securitySettingsPath(dataDir)) || {};
  const revoked = raw.revokedBefore && typeof raw.revokedBefore === 'object' ? raw.revokedBefore : {};
  return {
    version: 1,
    maxTokenAgeDays: cleanDays(raw.maxTokenAgeDays) || DEFAULT_MAX_TOKEN_AGE_DAYS,
    maxTokenAgeDaysStored: cleanDays(raw.maxTokenAgeDays),
    revokedBefore: Object.fromEntries(REVOKE_SCOPES.map((scope) => [scope, cleanIso(revoked[scope])])),
    updatedAt: cleanIso(raw.updatedAt),
    updatedBy: typeof raw.updatedBy === 'string' ? raw.updatedBy : null,
  };
}

function writeSettings(next, { dataDir, by, now }) {
  const { maxTokenAgeDaysStored, ...rest } = next;
  return writeJsonAtomic(
    securitySettingsPath(dataDir),
    {
      ...rest,
      maxTokenAgeDays: maxTokenAgeDaysStored ?? null,
      updatedAt: new Date(now ?? Date.now()).toISOString(),
      updatedBy: String(by || 'admin').slice(0, 80),
    },
    { mode: 0o600 }
  );
}

/** maxTokenAgeDays: a number of days (0 < d ≤ 365), or null to go back to the default. */
export function updateSecuritySettings(patch = {}, { dataDir, by, now } = {}) {
  const current = readSecuritySettings({ dataDir });
  const next = { ...current };
  if (Object.prototype.hasOwnProperty.call(patch, 'maxTokenAgeDays')) {
    if (patch.maxTokenAgeDays === null || patch.maxTokenAgeDays === '') {
      next.maxTokenAgeDaysStored = null;
    } else {
      const days = cleanDays(patch.maxTokenAgeDays);
      if (!days) throw new Error('maxTokenAgeDays must be a number of days between 0 and 365.');
      next.maxTokenAgeDaysStored = days;
    }
  }
  writeSettings(next, { dataDir, by, now });
  return readSecuritySettings({ dataDir });
}

/** Every token of `scope` issued before now stops working. */
export function revokeTokensBefore(scope, { dataDir, by, now } = {}) {
  if (!REVOKE_SCOPES.includes(scope)) throw new Error(`scope must be one of ${REVOKE_SCOPES.join(', ')}`);
  const current = readSecuritySettings({ dataDir });
  const at = new Date(now ?? Date.now()).toISOString();
  writeSettings({ ...current, revokedBefore: { ...current.revokedBefore, [scope]: at } }, { dataDir, by, now });
  return readSecuritySettings({ dataDir });
}

function readRevocations(dataDir) {
  const raw = readJsonCached(tokenRevocationsPath(dataDir)) || {};
  return raw.subjects && typeof raw.subjects === 'object' && !Array.isArray(raw.subjects) ? raw.subjects : {};
}

export function subjectTokenVersion(subject, { dataDir } = {}) {
  if (!subject) return 0;
  const row = readRevocations(dataDir)[subject];
  const version = Number(row?.tokenVersion);
  return Number.isInteger(version) && version > 0 ? version : 0;
}

/** Logs the subject out everywhere: tokens signed before this call are refused. Returns the new version. */
export function bumpSubjectTokenVersion(subject, { dataDir, reason = 'logout-everywhere', now } = {}) {
  const key = String(subject || '').trim();
  if (!key) throw new Error('subject required');
  const subjects = { ...readRevocations(dataDir) };
  const tokenVersion = subjectTokenVersion(key, { dataDir }) + 1;
  subjects[key] = {
    tokenVersion,
    revokedAt: new Date(now ?? Date.now()).toISOString(),
    reason: String(reason || '').slice(0, 80),
  };
  writeJsonAtomic(tokenRevocationsPath(dataDir), { version: 1, subjects }, { mode: 0o600 });
  return tokenVersion;
}

export function countRevokedSubjects({ dataDir } = {}) {
  return Object.keys(readRevocations(dataDir)).length;
}
