/**
 * Blog queue statuses. The scheduler (lib/seo-ops/blog-scheduler.js) is the writer; a later
 * generator is injected and is not imported here.
 *
 *   queued → drafting → ready | pending-asoldi | failed
 *   pending-asoldi → ready-client   (sign-off)
 *   ready | ready-client → delivered → published | pending-client | ack-failed
 *   stopped     cancellation, anything not yet delivered
 *   expired     14 days after creation, if it was never delivered
 *
 * Keyword rotation: a keyword is blocked while a post is open, and for 30 days after it is
 * published or acked (the publish or ack time, or the first readable time of the row when that is missing;
 * a finished row with no readable time holds nothing).
 * A keyword used twice in the last 90 days waits.
 * Comparison is the SEO phrase key, so "Kafé" and "kafé" are one keyword and "blåbær" is not "blaabaer".
 */
import { isRegulatedPhrase, normalizeSeoPhrase, seoPhraseKey } from './phrase-filters.js';

export const BLOG_STATUSES = Object.freeze([
  'queued', 'drafting', 'ready', 'pending-asoldi', 'failed', 'ready-client',
  'delivered', 'published', 'pending-client', 'ack-failed', 'stopped', 'expired',
]);

/** Statuses that have not been delivered. Cancellation stops these; the 14-day clock expires them. */
export const UNDELIVERED_STATUSES = Object.freeze(['queued', 'drafting', 'ready', 'pending-asoldi', 'ready-client']);

const TRANSITIONS = Object.freeze({
  queued: ['drafting', 'failed', 'stopped', 'expired'],
  drafting: ['ready', 'pending-asoldi', 'failed', 'stopped', 'expired'],
  'pending-asoldi': ['ready-client', 'failed', 'stopped', 'expired'],
  ready: ['delivered', 'stopped', 'expired'],
  'ready-client': ['delivered', 'stopped', 'expired'],
  delivered: ['published', 'pending-client', 'ack-failed'],
  'pending-client': ['published', 'expired'],
  published: [],
  failed: [],
  'ack-failed': [],
  stopped: [],
  expired: [],
});

const DAY_MS = 24 * 60 * 60 * 1000;
/** How far ahead of now a stored time may be and still be trusted as clock skew. */
const SKEW_MS = DAY_MS;
export const KEYWORD_COOLDOWN_MS = 30 * DAY_MS;
export const KEYWORD_WINDOW_MS = 90 * DAY_MS;
export const KEYWORD_MAX_PER_WINDOW = 2;
const OSLO = 'Europe/Oslo';
const OSLO_YMD = new Intl.DateTimeFormat('en-CA', { timeZone: OSLO, year: 'numeric', month: '2-digit', day: '2-digit' });

function copyEntry(entry) {
  const copy = { status: entry.status, at: String(entry.at || '') };
  if (entry.reason) copy.reason = String(entry.reason).slice(0, 200);
  return copy;
}

function historyOf(item, fallbackAt) {
  if (Array.isArray(item?.statuses) && item.statuses.length) {
    return item.statuses.filter((entry) => entry && typeof entry.status === 'string' && entry.status).map(copyEntry);
  }
  if (item?.status) return [{ status: String(item.status), at: String(item.createdAt || fallbackAt || '') }];
  return [];
}

/**
 * The next status, or a throw (code invalid-transition). The history gains one entry and the
 * previous entries are copied through; nothing rewrites them.
 */
export function withBlogStatus(item, status, { at, reason } = {}) {
  const from = String(item?.status || '');
  const known = Object.hasOwn(TRANSITIONS, from);
  // A row whose status is missing or not one of ours can still be closed as expired, and nothing else.
  const allowed = known ? TRANSITIONS[from] : (status === 'expired' ? ['expired'] : null);
  if (!allowed || !allowed.includes(status)) {
    const error = new Error(`Blog post cannot move from ${from || 'none'} to ${status}`);
    error.code = 'invalid-transition';
    throw error;
  }
  const when = String(at || new Date().toISOString());
  const statuses = historyOf(item, when);
  const entry = { status, at: when };
  if (reason) entry.reason = String(reason).slice(0, 200);
  statuses.push(entry);
  return { ...item, status, statuses, updatedAt: when };
}

/** A new post, status queued, with that one history entry. */
export function newQueuedPost({ id, siteKey, keyword, at, approval = 'auto' } = {}) {
  const when = String(at || new Date().toISOString());
  const phrase = normalizeSeoPhrase(keyword);
  return {
    id: String(id || ''),
    siteKey: String(siteKey || ''),
    keyword: phrase,
    cluster: seoPhraseKey(phrase),
    status: 'queued',
    statuses: [{ status: 'queued', at: when }],
    approval: approval === 'asoldi+client' ? 'asoldi+client' : 'auto',
    title: '',
    html: '',
    excerpt: '',
    createdAt: when,
    updatedAt: when,
  };
}

/**
 * pending-asoldi → ready-client. Any other status is refused.
 * `name` (or the older `by`) and `role` are kept on the post; the history reason stays `sign-off:<name>`
 * so an erasure still finds the name.
 */
export function signOffBlogPost(item, { at, by = '', name = '', role = '' } = {}) {
  const who = String(name || by || '').trim().slice(0, 120);
  const job = String(role || '').trim().slice(0, 80);
  const when = String(at || new Date().toISOString());
  const next = withBlogStatus(item, 'ready-client', { at: when, reason: who ? `sign-off:${who}` : 'sign-off' });
  next.signOff = { name: who, role: job, at: when };
  return next;
}

function atMs(value) {
  const ms = Date.parse(String(value || ''));
  return Number.isFinite(ms) ? ms : NaN;
}

/** The first of the candidate times that can be read, else NaN. */
function firstReadableMs(...candidates) {
  for (const value of candidates) {
    const ms = atMs(value);
    if (Number.isFinite(ms)) return ms;
  }
  return NaN;
}

/** The first readable time of a row of unknown status: createdAt, updatedAt, then the history from the newest entry. */
function openRowMs(item) {
  const history = Array.isArray(item.statuses) ? [...item.statuses].reverse() : [];
  return firstReadableMs(item.createdAt, item.updatedAt, ...history.map((entry) => entry?.at));
}

/**
 * Undelivered posts created at least `days` before `nowMs` become expired. Others are returned as they are.
 * A row whose status is missing or unknown holds its keyword and a cadence slot, so it ages the same way:
 * it expires (reason unknown-status) once its first readable time is that old, or when no time can be read.
 * An entry that is not an object is replaced by a minimal expired row. A null entry is left for retention to drop.
 */
export function expireUndelivered(items, nowMs, days = 14) {
  const list = Array.isArray(items) ? items : [];
  const span = (Number(days) > 0 ? Number(days) : 14) * DAY_MS;
  const when = new Date(nowMs).toISOString();
  return list.map((item) => {
    if (!item) return item;
    if (typeof item !== 'object' || Array.isArray(item)) {
      return { status: 'expired', statuses: [{ status: 'expired', at: when, reason: 'unknown-status' }], createdAt: when, updatedAt: when };
    }
    if (unknownBlogStatus(item)) {
      const seen = openRowMs(item);
      if (Number.isFinite(seen) && seen > nowMs - span) return item;
      return withBlogStatus(item, 'expired', { at: when, reason: 'unknown-status' });
    }
    if (!UNDELIVERED_STATUSES.includes(item.status)) return item;
    const created = atMs(item.createdAt);
    // An unreadable time treated as "now" would never age, so the open row expires.
    if (!Number.isFinite(created)) return withBlogStatus(item, 'expired', { at: when, reason: 'expire-after-days' });
    if (created > nowMs - span) return item;
    return withBlogStatus(item, 'expired', { at: when, reason: 'expire-after-days' });
  });
}

const QUEUED_ORPHAN_MS = 15 * 60 * 1000;

/**
 * A queued row older than 15 minutes that never received a draft is failed, so it no longer
 * holds its keyword. Cadence then follows the same rules as any other failed row.
 */
export function failOrphanedQueued(items, nowMs, at) {
  const list = Array.isArray(items) ? items : [];
  const when = String(at || new Date(nowMs).toISOString());
  return list.map((item) => {
    if (!item || item.status !== 'queued') return item;
    if (String(item.title || '').trim() || String(item.html || '').trim()) return item;
    const created = atMs(item.createdAt);
    if (!Number.isFinite(created) || nowMs - created <= QUEUED_ORPHAN_MS) return item;
    return withBlogStatus(item, 'failed', { at: when, reason: 'orphan-queued' });
  });
}

/** Pending-client posts that have waited at least `days` become expired. */
export const PENDING_CLIENT_EXPIRE_DAYS = 60;

/** A delivered post the site never acknowledged becomes ack-failed after this many days, and its html is cleared. */
export const DELIVERED_ACK_DAYS = 14;

export function expireUnacked(items, nowMs, days = DELIVERED_ACK_DAYS) {
  const list = Array.isArray(items) ? items : [];
  const span = (Number(days) > 0 ? Number(days) : DELIVERED_ACK_DAYS) * DAY_MS;
  const when = new Date(nowMs).toISOString();
  return list.map((item) => {
    if (!item || item.status !== 'delivered') return item;
    const entered = (Array.isArray(item.statuses) ? item.statuses : []).find((entry) => entry?.status === 'delivered');
    const at = firstReadableMs(entered?.at, item.updatedAt, item.createdAt);
    // An unreadable time treated as "now" would never age, so the delivered row is ack-failed.
    if (Number.isFinite(at) && at > nowMs - span) return item;
    const next = withBlogStatus(item, 'ack-failed', { at: when, reason: 'ack-timeout' });
    return { ...next, html: '' };
  });
}

export function expirePendingClient(items, nowMs, days = PENDING_CLIENT_EXPIRE_DAYS) {
  const list = Array.isArray(items) ? items : [];
  const span = (Number(days) > 0 ? Number(days) : PENDING_CLIENT_EXPIRE_DAYS) * DAY_MS;
  const when = new Date(nowMs).toISOString();
  return list.map((item) => {
    if (!item || item.status !== 'pending-client') return item;
    const entered = (Array.isArray(item.statuses) ? item.statuses : []).find((entry) => entry?.status === 'pending-client');
    const at = firstReadableMs(entered?.at, item.updatedAt, item.createdAt);
    // An unreadable time treated as "now" would never age, so the pending-client row expires.
    if (Number.isFinite(at) && at > nowMs - span) return item;
    return withBlogStatus(item, 'expired', { at: when, reason: 'pending-client-60d' });
  });
}

const STOP_REASONS = new Set(['contract-ended', 'not-entitled']);

/** Undelivered posts become stopped. Delivered posts are left for the client site. */
export function stopUndelivered(items, at, reason = 'contract-ended') {
  const list = Array.isArray(items) ? items : [];
  const when = String(at || new Date().toISOString());
  const why = STOP_REASONS.has(reason) ? reason : 'contract-ended';
  return list.map((item) => (
    item && UNDELIVERED_STATUSES.includes(item.status)
      ? withBlogStatus(item, 'stopped', { at: when, reason: why })
      : item
  ));
}

/** Europe/Oslo calendar date YYYY-MM-DD. */
export function osloYmd(ms) {
  const parts = OSLO_YMD.formatToParts(new Date(ms));
  const get = (type) => parts.find((part) => part.type === type)?.value || '';
  const ymd = `${get('year')}-${get('month')}-${get('day')}`;
  return /^\d{4}-\d{2}-\d{2}$/.test(ymd) ? ymd : '';
}

/** ISO week of the Europe/Oslo calendar date, "YYYY-Www". '' when the instant is not a date. */
export function osloWeekKey(ms) {
  const ymd = osloYmd(ms);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!match) return '';
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  const weekday = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - weekday);
  const isoYear = date.getUTCFullYear();
  const yearStart = Date.UTC(isoYear, 0, 1);
  const week = Math.ceil((((date.getTime() - yearStart) / DAY_MS) + 1) / 7);
  return `${isoYear}-W${String(week).padStart(2, '0')}`;
}

// Every open status: undelivered, plus delivered and pending-client. Terminal rows are not held.
const KEYWORD_HELD_STATUSES = new Set([...UNDELIVERED_STATUSES, 'delivered', 'pending-client']);

function keywordKeyOf(item) {
  return seoPhraseKey(item?.keyword || item?.cluster || '');
}

/**
 * The time a publish or ack counts from. The newest publish or ack entry whose time is not after
 * `nowMs` wins; a time up to one day ahead (clock skew) counts as `nowMs`. With none, the row's own
 * times are tried, updatedAt before createdAt, then the rest of the history, with the same rule.
 */
function publishAckMs(item, nowMs) {
  const row = item || {};
  const history = Array.isArray(row.statuses) ? [...row.statuses].reverse() : [];
  const readable = (values) => values.map(atMs).filter(Number.isFinite);
  const settle = (times) => {
    if (!Number.isFinite(nowMs)) return undefined;
    const ms = times.find((time) => time <= nowMs + SKEW_MS);
    return ms === undefined ? undefined : Math.min(ms, nowMs);
  };
  const entries = readable(history.filter((entry) => entry?.status === 'published' || entry?.status === 'ack-failed').map((entry) => entry?.at));
  const own = readable([row.updatedAt, row.createdAt, ...history.map((entry) => entry?.at)]);
  const settled = settle(entries) ?? settle(own);
  if (settled !== undefined) return settled;
  const first = entries.length ? entries[0] : own[0];
  return first === undefined ? NaN : first;
}

/** A known status that is neither open nor held: published, ack-failed, stopped, failed, expired. */
function terminalBlogRow(item) {
  return BLOG_STATUSES.includes(item?.status) && !KEYWORD_HELD_STATUSES.has(item.status);
}

/**
 * The time a row counts from. A finished row uses its first readable time (createdAt, updatedAt,
 * then the newest history entry) that is not after `nowMs`, so one unreadable or future field does
 * not hide it. A time up to one day after `nowMs` (clock skew) counts as `nowMs`, so a fresh row
 * keeps its slot. When every readable time is further ahead, it uses the first readable one.
 * Others use createdAt.
 */
function rowMs(item, nowMs) {
  if (!terminalBlogRow(item)) return atMs(item?.createdAt);
  const row = item || {};
  const history = Array.isArray(row.statuses) ? [...row.statuses].reverse() : [];
  const times = [row.createdAt, row.updatedAt, ...history.map((entry) => entry?.at)].map(atMs).filter(Number.isFinite);
  if (Number.isFinite(nowMs)) {
    const settled = times.find((ms) => ms <= nowMs + SKEW_MS);
    if (settled !== undefined) return Math.min(settled, nowMs);
  }
  return times.length ? times[0] : NaN;
}

function unknownBlogStatus(item) {
  return !BLOG_STATUSES.includes(item?.status);
}

/** A time that cannot be placed at or before `nowMs` (missing, or still in the future). */
function timeUnreadable(ms, nowMs) {
  return !Number.isFinite(ms) || ms > nowMs;
}

/** { recent, inWindow, last } for one keyword. `recent` is held or inside the cooldown, `inWindow` inside 90 days. */
export function keywordUses(items, keyword, nowMs, limits = {}) {
  const key = seoPhraseKey(keyword);
  const cooldownMs = limits.cooldownMs ?? KEYWORD_COOLDOWN_MS;
  const windowMs = limits.windowMs ?? KEYWORD_WINDOW_MS;
  let recent = 0;
  let inWindow = 0;
  let last = 0;
  if (!key) return { recent, inWindow, last };
  for (const item of Array.isArray(items) ? items : []) {
    if (item?.status === 'failed' || item?.status === 'expired') continue;
    if (keywordKeyOf(item) !== key) continue;
    const created = rowMs(item, nowMs);
    const createdKnown = !timeUnreadable(created, nowMs);
    if (createdKnown) {
      if (created > last) last = created;
      if (nowMs - created < windowMs) inWindow += 1;
    }
    // An unknown status, or an open row, counts as still in use.
    if (unknownBlogStatus(item) || KEYWORD_HELD_STATUSES.has(item.status)) {
      recent += 1;
      continue;
    }
    // A finished row holds the keyword only for the cooldown after its publish or ack time. A row with
    // no readable time at all holds nothing, and a stopped row never holds it.
    if (item.status === 'published' || item.status === 'ack-failed') {
      const when = publishAckMs(item, nowMs);
      if (Number.isFinite(when) && (when > nowMs || nowMs - when < cooldownMs)) recent += 1;
    }
  }
  return { recent, inWindow, last };
}

/** '' when the keyword may be used, else 'cooldown-30d' or 'cap-90d'. A regulated phrase is 'regulated'. */
export function keywordBlock(keyword, items, nowMs, limits = {}) {
  const phrase = normalizeSeoPhrase(keyword);
  if (!phrase) return 'empty';
  if (isRegulatedPhrase(phrase)) return 'regulated';
  const uses = keywordUses(items, phrase, nowMs, limits);
  const max = limits.maxPerWindow ?? KEYWORD_MAX_PER_WINDOW;
  if (uses.recent > 0) return 'cooldown-30d';
  if (uses.inWindow >= max) return 'cap-90d';
  return '';
}

/**
 * The next keyword, or ''. Never-used keywords keep their order; otherwise the one used longest
 * ago wins. A regulated phrase is never chosen.
 */
export function pickBlogKeyword(keywords, items, nowMs, limits = {}) {
  const ranked = [];
  const seen = new Set();
  for (const keyword of Array.isArray(keywords) ? keywords : []) {
    const phrase = normalizeSeoPhrase(keyword);
    const key = seoPhraseKey(phrase);
    if (!key || seen.has(key) || keywordBlock(phrase, items, nowMs, limits)) continue;
    seen.add(key);
    ranked.push({ phrase, last: keywordUses(items, phrase, nowMs, limits).last });
  }
  ranked.sort((a, b) => a.last - b.last);
  return ranked[0]?.phrase || '';
}

function countsTowardCadence(item) {
  // Expired posts were never delivered and take no slot. A failed draft does, once its 24h backoff has passed.
  return Boolean(item) && item.status !== 'expired';
}

/**
 * An unknown status, or an open row whose time cannot be read, occupies a slot in the current window;
 * open rows expire, so the slot is freed. A finished row with no readable time takes no slot.
 */
function forcesCadenceSlot(item, nowMs) {
  if (!countsTowardCadence(item)) return false;
  if (unknownBlogStatus(item)) return true;
  const ms = rowMs(item, nowMs);
  if (terminalBlogRow(item) && !Number.isFinite(ms)) return false;
  return timeUnreadable(ms, nowMs);
}

const HOUR_MS = 60 * 60 * 1000;
const FAIL_BACKOFF_MS = DAY_MS;

/**
 * 168/cadence hours, one hour short, including 1/week.
 * When that gap is not a whole number of days, a daily tick would wait until the next day and
 * fall under the weekly count (56h waits 72h, so 3/week would not be reached). The shorter whole day is the gap then.
 */
export function minBlogGapMs(postsPerWeek) {
  const cap = Number(postsPerWeek);
  if (!Number.isFinite(cap) || cap <= 0) return Number.POSITIVE_INFINITY;
  const ideal = (7 * DAY_MS) / cap;
  if (ideal % DAY_MS !== 0) {
    const wholeDays = Math.floor(ideal / DAY_MS);
    if (wholeDays >= 1) return wholeDays * DAY_MS;
  }
  return ideal - HOUR_MS;
}

/**
 * Whether the cadence allows one more post at `nowMs`.
 * 0 (or less): never. 1: at most one post in the current Europe/Oslo week.
 * More than 1: at most that many posts in the rolling 7 days. The caller adds at most one per tick.
 * Every cadence also waits minBlogGapMs, so two posts cannot land an hour apart across a week boundary.
 * A failed draft blocks another for 24 hours and then takes a cadence slot. Expired posts take none.
 */
export function blogCadenceAllows(items, nowMs, postsPerWeek) {
  const cap = Number(postsPerWeek);
  if (!Number.isFinite(cap) || cap <= 0) return false;
  const list = (Array.isArray(items) ? items : []).filter(countsTowardCadence);
  let last = NaN;
  let lastFailed = NaN;
  for (const item of list) {
    const at = rowMs(item, nowMs);
    if (!Number.isFinite(at) || at > nowMs) continue;
    if (!Number.isFinite(last) || at > last) last = at;
    if (item.status === 'failed' && (!Number.isFinite(lastFailed) || at > lastFailed)) lastFailed = at;
  }
  if (Number.isFinite(lastFailed) && nowMs - lastFailed < FAIL_BACKOFF_MS) return false;
  if (Number.isFinite(last) && nowMs - last < minBlogGapMs(cap)) return false;
  if (cap === 1) {
    const week = osloWeekKey(nowMs);
    if (!week) return false;
    const count = list.filter((item) => {
      if (forcesCadenceSlot(item, nowMs)) return true;
      const at = rowMs(item, nowMs);
      return Number.isFinite(at) && at <= nowMs && osloWeekKey(at) === week;
    }).length;
    return count < 1;
  }
  const from = nowMs - 7 * DAY_MS;
  const count = list.filter((item) => {
    if (forcesCadenceSlot(item, nowMs)) return true;
    const at = rowMs(item, nowMs);
    return Number.isFinite(at) && at > from && at <= nowMs;
  }).length;
  return count < cap;
}
