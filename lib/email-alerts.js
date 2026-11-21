/**
 * E-mail platform alerts. One mail per condition per window, through sendEmail (lib/email.js,
 * the Resend path) and never through the Brevo relay. Mail goes out only while the platform is
 * on and safe mode is off. The history keeps kind, site id and time for 90 days: no customer
 * address and no message body.
 *
 * The CMS heartbeat's email block is stored here only when the request carries that site's
 * x-email-key. Without it the block is ignored.
 */
import { readJsonFile, writeJsonFileAtomic, emailDataPath, readEmailSettings, readEmailSites, emailHealthSettings } from '../data/email-store.js';
import { sendEmail } from './email.js';
import { createEmailQuota } from './email-quota.js';
import { readIndex } from './email-log.js';
import { findSiteByEmailKey, currentEmailKey, emailPlatformEnabled, EMAIL_KEY_HEADER } from './email-site-auth.js';
import { isSafeModeActive } from './safe-mode.js';
import { readEmailHealthState } from './email-health.js';

export const EMAIL_ALERT_HISTORY = 'email-alert-history.json';
export const EMAIL_HEARTBEATS = 'email-heartbeats.json';
export const ALERT_HISTORY_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

export const HEARTBEAT_FIELDS = Object.freeze([
  'mode', 'provisioned', 'keyId', 'lastTickAt', 'dueSteps', 'oldestDueAt', 'lastError', 'last429At',
]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function clean(value, max = 200) {
  return String(value ?? '').trim().slice(0, max);
}

export function emailAlertHistoryPath() {
  return emailDataPath(EMAIL_ALERT_HISTORY);
}

export function emailHeartbeatPath() {
  return emailDataPath(EMAIL_HEARTBEATS);
}

export function readEmailAlertState() {
  const raw = readJsonFile(emailAlertHistoryPath(), {});
  return {
    sent: isPlainObject(raw?.sent) ? raw.sent : {},
    history: Array.isArray(raw?.history) ? raw.history : [],
  };
}

export function readEmailHeartbeats() {
  const raw = readJsonFile(emailHeartbeatPath(), {});
  return isPlainObject(raw) ? raw : {};
}

function writeAlertState(state) {
  writeJsonFileAtomic(emailAlertHistoryPath(), state);
}

function bound(value, max) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'boolean') return value;
  return clean(value, max);
}

/** The allow-listed email block, or null when the body has none. */
export function pickEmailHeartbeat(block) {
  if (!isPlainObject(block)) return null;
  const out = {};
  for (const key of HEARTBEAT_FIELDS) {
    if (block[key] === undefined || block[key] === null) continue;
    if (key === 'provisioned') out[key] = block[key] === true;
    else if (key === 'dueSteps') out[key] = Number.isFinite(Number(block[key])) ? Number(block[key]) : 0;
    else out[key] = bound(block[key], key === 'lastError' ? 200 : 80);
  }
  return out;
}

/**
 * Stores the heartbeat email block when `presented` is this site's current emailKey.
 * Returns false without writing when the key is missing, wrong, or the platform is off.
 */
export function storeEmailHeartbeat(siteId, block, { presented = '', now = Date.now() } = {}) {
  const id = clean(siteId, 80);
  if (!id || !emailPlatformEnabled()) return false;
  const match = findSiteByEmailKey(presented, { now });
  if (!match || String(match.siteId) !== id) return false;
  const picked = pickEmailHeartbeat(block);
  if (!picked) return false;
  const all = readEmailHeartbeats();
  all[id] = picked;
  writeJsonFileAtomic(emailHeartbeatPath(), all);
  return true;
}

/** From a hub heartbeat request. A bad key leaves the stored block as it was. */
export function noteCmsEmailHeartbeat(req, site, { now = Date.now() } = {}) {
  try {
    if (!site?.id) return false;
    const presented = typeof req?.get === 'function' ? req.get(EMAIL_KEY_HEADER) : req?.headers?.[EMAIL_KEY_HEADER];
    return storeEmailHeartbeat(site.id, req?.body?.email, { presented, now });
  } catch (error) {
    console.warn('[email-alerts] heartbeat email block ignored:', error?.message || error);
    return false;
  }
}

function windowMs(kind, settings) {
  const alerts = settings?.alerts || {};
  const health = emailHealthSettings(settings);
  if (kind === 'stalled-engine') return Math.max(1, Number(alerts.staleTickMinutes) || 30) * 60 * 1000;
  if (kind === 'stale-webhook') return Math.max(1, Number(alerts.webhookSilenceHours) || 24) * 60 * 60 * 1000;
  if (kind === 'suspension') return Math.max(1, health.windowHours) * 60 * 60 * 1000;
  return DAY_MS;
}

function sendsSince(sinceMs) {
  try {
    for (const message of readIndex().messages.values()) {
      if (message?.status === 'failed' || message?.status === 'rejected') continue;
      if (message?.createdMs > sinceMs) return true;
    }
  } catch {
    return false;
  }
  return false;
}

/** What the sweep sees when a caller does not pass signals: the log, the ledger and the site rows. */
function signalsFromDisk(now, settings) {
  const lastEventAt = readEmailHealthState().lastEventAt || '';
  const silenceMs = windowMs('stale-webhook', settings);
  const last = Date.parse(lastEventAt);
  const silent = !Number.isFinite(last) || now - last > silenceMs;
  let quotaUsed = 0;
  let quotaLimit = 0;
  try {
    const snap = createEmailQuota({ settings: () => settings }).quotaSnapshot({ now });
    quotaUsed = Number(snap.total) || 0;
    quotaLimit = Number(snap.limit) || 0;
  } catch {
    // An unreadable ledger raises no quota warning.
  }
  let suspendedSiteIds = [];
  try {
    suspendedSiteIds = Object.entries(readEmailSites()).filter(([, row]) => row?.suspended).map(([id]) => id);
  } catch {
    suspendedSiteIds = [];
  }
  return {
    lastEventAt,
    sentWhileQuiet: silent && sendsSince(now - silenceMs),
    quotaUsed,
    quotaLimit,
    suspendedSiteIds,
  };
}

/**
 * Conditions that hold now. `heartbeats` is the stored email block per site. `signals` carries
 * { lastEventAt, sentWhileQuiet, quotaUsed, quotaLimit, suspendedSiteIds } so tests pass a clock
 * without reading the disk. With no signals, the sweep reads the log, the ledger and the site rows.
 */
export function currentEmailAlerts({ now = Date.now(), settings = null, heartbeats = null, signals = null } = {}) {
  const cfg = settings || readEmailSettings();
  const alerts = cfg.alerts || {};
  // Stored blocks only count while the site still holds an e-mail key. A removed site, or one that
  // reports it is not provisioned, raises no stalled-engine alert. Caller-passed blocks are used as given.
  const beats = heartbeats || Object.fromEntries(Object.entries(readEmailHeartbeats()).filter(([siteId]) => Boolean(currentEmailKey(siteId))));
  const healthState = signals || signalsFromDisk(now, cfg);
  const out = [];
  const staleMs = windowMs('stalled-engine', cfg);
  for (const [siteId, beat] of Object.entries(beats)) {
    if (beat?.provisioned === false) continue;
    const at = Date.parse(beat?.lastTickAt || '');
    if (!Number.isFinite(at) || now - at <= staleMs) continue;
    out.push({ key: `stalled:${siteId}`, kind: 'stalled-engine', siteId });
  }
  const silenceMs = windowMs('stale-webhook', cfg);
  const lastEvent = Date.parse(healthState.lastEventAt || readEmailHealthState().lastEventAt || '');
  const sentWhileQuiet = healthState.sentWhileQuiet === true;
  if (sentWhileQuiet && (!Number.isFinite(lastEvent) || now - lastEvent > silenceMs)) {
    out.push({ key: 'stale-webhook', kind: 'stale-webhook', siteId: '' });
  }
  const limit = Number(healthState.quotaLimit);
  const used = Number(healthState.quotaUsed);
  const ratio = Number(alerts.quotaWarnRatio);
  if (Number.isFinite(limit) && limit > 0 && Number.isFinite(used) && used / limit >= (Number.isFinite(ratio) ? ratio : 0.7)) {
    out.push({ key: 'quota', kind: 'quota-warning', siteId: '' });
  }
  const suspended = Array.isArray(healthState.suspendedSiteIds) ? healthState.suspendedSiteIds : [];
  for (const siteId of suspended) {
    const id = clean(siteId, 80);
    if (id) out.push({ key: `suspended:${id}`, kind: 'suspension', siteId: id });
  }
  return out;
}

function pruneHistory(history, now) {
  const keep = now - ALERT_HISTORY_DAYS * DAY_MS;
  return history.filter((row) => Date.parse(row?.at || '') >= keep).slice(-500);
}

/**
 * Raises each condition once per its window. Returns the alerts mailed on this call.
 * Nothing is mailed while the platform is off or safe mode is on.
 */
export async function sweepEmailAlerts({
  now = Date.now(),
  settings = null,
  send = sendEmail,
  heartbeats = null,
  signals = null,
} = {}) {
  const cfg = settings || readEmailSettings();
  // Off, or safe mode: do not read the log or the ledger, and do not send.
  if (!emailPlatformEnabled(cfg) || isSafeModeActive()) {
    return { mailed: [], skipped: true, conditions: currentEmailAlerts({ now, settings: cfg, heartbeats, signals: signals || {} }) };
  }
  const conditions = currentEmailAlerts({ now, settings: cfg, heartbeats, signals });
  const state = readEmailAlertState();
  const mailed = [];
  const failed = [];
  let changed = false;
  for (const condition of conditions) {
    const previous = Date.parse(state.sent[condition.key] || '');
    if (Number.isFinite(previous) && now - previous < windowMs(condition.kind, cfg)) continue;
    const recipients = (Array.isArray(cfg.alerts?.recipients) ? cfg.alerts.recipients : []).map((value) => clean(value, 320)).filter(Boolean);
    if (!recipients.length) continue;
    try {
      await send({
        to: recipients,
        subject: `E-mail alert: ${condition.kind}`,
        text: `kind ${condition.kind}\nsite ${condition.siteId || '-'}`,
      });
    } catch (error) {
      // One failed mail does not stop the others, and is tried again on the next sweep.
      failed.push({ ...condition, error: String(error?.code || error?.message || 'send failed').slice(0, 80) });
      continue;
    }
    state.sent[condition.key] = new Date(now).toISOString();
    state.history.push({ at: new Date(now).toISOString(), kind: condition.kind, siteId: condition.siteId || '' });
    state.history = pruneHistory(state.history, now);
    // Recorded right after the send, so a later crash cannot mail this one again.
    writeAlertState(state);
    mailed.push(condition);
    changed = true;
  }
  void changed;
  dropStaleHeartbeats();
  return { mailed, failed, skipped: false, conditions };
}

/** Removes stored heartbeat blocks of sites that no longer hold an e-mail key. */
function dropStaleHeartbeats() {
  try {
    const all = readEmailHeartbeats();
    const kept = Object.fromEntries(Object.entries(all).filter(([siteId]) => Boolean(currentEmailKey(siteId))));
    if (Object.keys(kept).length !== Object.keys(all).length) writeJsonFileAtomic(emailHeartbeatPath(), kept);
  } catch {
    // Housekeeping only.
  }
}
