/**
 * Per-site send health. Provider events (the webhook enqueues them, the log tells every listener)
 * are counted (hard bounces, invalid addresses and complaints; a soft bounce is transient and does not count) in a rolling window. At or above the bounce rate, once minSent sends are in the
 * window, that site's sending is suspended. Events at or before suspendClearedAt do not count,
 * so lifting the suspension does not re-apply the same window.
 *
 * The sweep does nothing while the e-mail platform is off, and the safe-mode plan does not start
 * the loop (lib/safe-mode.js).
 */
import { readJsonFile, writeJsonFileAtomic, emailDataPath, readEmailSettings, readEmailSite, readEmailSites, patchEmailSite, emailHealthSettings } from '../data/email-store.js';
import { addEmailEventListener, readIndex } from './email-log.js';
import { emailPlatformEnabled } from './email-site-auth.js';
import { isSafeModeActive } from './safe-mode.js';

export const EMAIL_HEALTH_STATE = 'email-health-state.json';
const MAX_EVENTS = 5000;
const HOUR_MS = 60 * 60 * 1000;

let clock = () => Date.now();
let logApi = null;
let chain = Promise.resolve();
let listening = false;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Tests: the clock the rates use. */
export function useEmailHealthClock(fn) {
  clock = typeof fn === 'function' ? fn : () => Date.now();
}

/** Tests: the log whose messages are the sends. Production uses the shared log. */
export function setEmailHealthLog(log) {
  logApi = log || null;
}

function messages() {
  const api = logApi;
  if (api?.readIndex) return api.readIndex().messages;
  try {
    return readIndex().messages;
  } catch {
    return new Map();
  }
}

export function emailHealthStatePath() {
  return emailDataPath(EMAIL_HEALTH_STATE);
}

export function readEmailHealthState() {
  const raw = readJsonFile(emailHealthStatePath(), {});
  const stored = typeof raw?.lastEventAt === 'string' ? raw.lastEventAt : '';
  const newer = lastEventMemory && (!stored || Date.parse(lastEventMemory) > Date.parse(stored)) ? lastEventMemory : stored;
  return {
    lastEventAt: newer,
    events: isPlainObject(raw?.events) ? raw.events : {},
  };
}

function writeState(state) {
  writeJsonFileAtomic(emailHealthStatePath(), state);
}

function enqueue(fn) {
  chain = chain.then(fn, fn);
  return chain;
}

/** Resolves when queued suspensions have finished. */
export function emailHealthSettled() {
  return chain;
}

const BOUNCE = new Set(['hardBounce', 'invalid']);
const COMPLAINT = 'spam';
const LAST_EVENT_PERSIST_MS = 60_000;

let lastEventMemory = '';
let lastEventPersistedMs = 0;

/** Only the rows the rates need are kept (hard bounces, invalid addresses, complaints). */
function countsForHealth(type) {
  return BOUNCE.has(type) || type === COMPLAINT;
}

/**
 * Records one event. Delivered, opened and click events change no rate: they only move
 * lastEventAt, and that is written at most once a minute. Rows older than the window are dropped,
 * so a busy site cannot push its own bounces out of the file.
 */
function remember(event) {
  const siteId = String(event?.siteId || '');
  if (!siteId || !event?.t) return false;
  const atIso = String(event.at || new Date(clock()).toISOString());
  if (!lastEventMemory || Date.parse(atIso) >= Date.parse(lastEventMemory)) lastEventMemory = atIso;
  const keep = countsForHealth(String(event.t));
  const nowMs = Date.now();
  const persistStamp = nowMs - lastEventPersistedMs >= LAST_EVENT_PERSIST_MS;
  if (!keep && !persistStamp) return false;
  const state = readEmailHealthState();
  if (keep) {
    const windowMs = emailHealthSettings(readEmailSettings()).windowHours * HOUR_MS;
    const floor = clock() - windowMs;
    const list = (Array.isArray(state.events[siteId]) ? state.events[siteId] : [])
      .filter((row) => (Date.parse(row?.at || '') || 0) > floor);
    list.push({ messageId: String(event.messageId || ''), t: String(event.t), at: atIso });
    state.events[siteId] = list.slice(-MAX_EVENTS);
  }
  state.lastEventAt = lastEventMemory;
  lastEventPersistedMs = nowMs;
  writeState(state);
  return keep;
}

function rateReached(part, whole, threshold) {
  if (!(whole > 0)) return false;
  return part / whole >= threshold - 1e-9;
}

/** Sends and bounces for one site in the window, after suspendClearedAt. */
export function healthCounts(siteId, { now = clock(), settings = null, clearedAt = '' } = {}) {
  const health = emailHealthSettings(settings || readEmailSettings());
  const start = now - health.windowHours * HOUR_MS;
  const cleared = Date.parse(clearedAt || '') || 0;
  const after = Math.max(start, cleared);
  let sent = 0;
  for (const message of messages().values()) {
    if (message?.siteId !== siteId) continue;
    if (message.status === 'failed' || message.status === 'rejected') continue;
    if (!(message.createdMs > after)) continue;
    sent += 1;
  }
  const bounces = new Set();
  const complaints = new Set();
  const rows = readEmailHealthState().events[siteId] || [];
  for (const row of rows) {
    const at = Date.parse(row?.at || '');
    if (!Number.isFinite(at) || at <= after) continue;
    const id = row.messageId || `${row.t}:${row.at}`;
    if (BOUNCE.has(row.t)) bounces.add(id);
    else if (row.t === COMPLAINT) complaints.add(id);
  }
  return { sent, bounces: bounces.size, complaints: complaints.size, health };
}

async function suspendIfNeeded(siteId) {
  if (!emailPlatformEnabled()) return { suspended: false, reason: 'disabled' };
  const row = readEmailSite(siteId);
  if (row.suspended) return { suspended: true, reason: 'already' };
  const counts = healthCounts(siteId, { now: clock(), clearedAt: row.suspendClearedAt || '' });
  if (counts.sent < counts.health.minSent) return { suspended: false, reason: 'min-sent', ...counts };
  const bounceHit = rateReached(counts.bounces, counts.sent, counts.health.bounceRate);
  const complaintHit = counts.complaints > 0 && rateReached(counts.complaints, counts.sent, counts.health.complaintRate);
  if (!bounceHit && !complaintHit) return { suspended: false, reason: 'under', ...counts };
  const reason = bounceHit ? 'bounce-rate' : 'complaint-rate';
  await patchEmailSite(siteId, {
    suspended: { at: new Date(clock()).toISOString(), reason, by: 'email-health' },
  });
  return { suspended: true, reason, ...counts };
}

let enabledCache = { at: 0, value: false };

function platformOn() {
  const t = Date.now();
  // Only a positive answer is reused. A miss is re-read, so turning the platform on takes effect
  // on the next event instead of waiting out the cache.
  if (enabledCache.value && t - enabledCache.at < 1000) return true;
  enabledCache = { at: t, value: emailPlatformEnabled() };
  return enabledCache.value;
}

function onProviderEvent(event) {
  try {
    // Count after the request returns. The webhook must not write this file once per event.
    if (!platformOn()) return;
    if (!event?.siteId) return;
    const copy = { messageId: event.messageId, t: event.t, at: event.at, siteId: event.siteId };
    enqueue(async () => {
      if (remember(copy)) await suspendIfNeeded(copy.siteId);
    });
  } catch (error) {
    console.warn('[email-health] event not counted:', error?.message || error);
  }
}

/** Second listener. Safe to call more than once. */
export function attachEmailHealthListener() {
  if (listening) return;
  listening = true;
  addEmailEventListener(onProviderEvent);
}

attachEmailHealthListener();

/** Re-check every site that has events or a suspension. */
export async function sweepEmailHealth({ now = clock() } = {}) {
  if (isSafeModeActive()) return { ran: false, reason: 'safe-mode' };
  if (!emailPlatformEnabled()) return { ran: false, reason: 'disabled' };
  const ids = new Set([...Object.keys(readEmailHealthState().events), ...Object.keys(readEmailSites())]);
  const results = [];
  for (const siteId of ids) {
    if (!readEmailHealthState().events[siteId]) continue;
    results.push({ siteId, ...(await suspendIfNeeded(siteId)) });
  }
  void now;
  return { ran: true, results };
}

/**
 * Alerts and this sweep. Does not run in safe mode or while the e-mail platform is off.
 * The alert mail itself lives in lib/email-alerts.js; imported on the tick so this file does not
 * load the mailer while it is only listening.
 */
export function startEmailHealthLoop({ firstDelayMs = 5 * 60_000, everyMs = 60 * 60_000, logger = console } = {}) {
  const tick = () => {
    Promise.resolve()
      .then(async () => {
        if (isSafeModeActive() || !emailPlatformEnabled()) return;
        await sweepEmailHealth();
        const alerts = await import('./email-alerts.js');
        await alerts.sweepEmailAlerts();
      })
      .catch((error) => logger?.error?.('[email-health] sweep failed:', error?.code || error?.message || 'error'));
  };
  let interval = null;
  const first = setTimeout(() => {
    tick();
    interval = setInterval(tick, everyMs);
    interval.unref?.();
  }, firstDelayMs);
  first.unref?.();
  return {
    stop() {
      clearTimeout(first);
      if (interval) clearInterval(interval);
      interval = null;
    },
  };
}
