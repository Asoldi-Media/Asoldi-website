/**
 * Schedule for a client-site campaign: when a list finishes, whether it may be
 * created, how to split recipients, and which recipients one tick may send.
 *
 * No files and no network. Callers pass `now`. Sending hours default to 08:00–20:00
 * Europe/Oslo. The day boundary comes from Intl, so a daylight-saving change does
 * not move the window. A recipient mailed fewer than 3 Oslo days ago waits; the
 * quota ledger uses that same gap.
 */
import { createHmac, timingSafeEqual } from 'crypto';

const TZ = 'Europe/Oslo';
const MAX_RECIPIENTS = 5000;
const CHUNK_SIZE = 500;
const GAP_DAYS = 3;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const TEXT_CAP = 200;
const MAX_ABS_MS = 8.64e15;
const MAX_FINISH_DAYS = 400;
const MIN_SECRET = 16;
const TOKEN_LABEL = 'unsub:v1';

const dayFormatters = new Map();
const partFormatters = new Map();
let dateFormatter = null;
let wallFormatter = null;

function osloDateText(ms) {
  if (!dateFormatter) dateFormatter = new Intl.DateTimeFormat('nb-NO', { timeZone: TZ, day: 'numeric', month: 'long', year: 'numeric' });
  return dateFormatter.format(new Date(ms));
}

function dayFormatter(tz) {
  let fmt = dayFormatters.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
    dayFormatters.set(tz, fmt);
  }
  return fmt;
}

function partFormatter(tz) {
  let fmt = partFormatters.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' });
    partFormatters.set(tz, fmt);
  }
  return fmt;
}

function clean(value, max = TEXT_CAP) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
}

function osloDayKey(ms, tz = TZ) {
  return dayFormatter(tz).format(new Date(ms));
}

function partsOf(ms, tz = TZ) {
  const parts = partFormatter(tz).formatToParts(new Date(ms));
  const read = (type) => parts.find((part) => part.type === type)?.value || '';
  let hour = Number(read('hour'));
  if (hour === 24) hour = 0;
  return { dayKey: osloDayKey(ms, tz), hour: hour % 24 };
}

function wallAsUtc(ms) {
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_ABS_MS) return null;
  if (!wallFormatter) {
    wallFormatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
  }
  let parts;
  try {
    parts = wallFormatter.formatToParts(new Date(ms));
  } catch {
    return null;
  }
  const read = (type) => parts.find((part) => part.type === type)?.value || '';
  const year = Number(read('year'));
  const month = Number(read('month'));
  const day = Number(read('day'));
  let hour = Number(read('hour'));
  if (hour === 24) hour = 0;
  const minute = Number(read('minute'));
  const second = Number(read('second'));
  if (![year, month, day, hour, minute, second].every(Number.isFinite)) return null;
  return Date.UTC(year, month - 1, day, hour, minute, second);
}

/** UTC instant for an Oslo wall-clock time. A spring gap is null. A fold uses the earlier instant. */
function osloLocalToMs(year, month, day, hour, minute, second, milli) {
  const desired = Date.UTC(year, month - 1, day, hour, minute, second);
  if (!Number.isFinite(desired)) return null;
  let utc = desired;
  for (let step = 0; step < 4; step += 1) {
    const wall = wallAsUtc(utc);
    if (wall == null) return null;
    utc = desired - (wall - utc);
  }
  let found = null;
  for (const delta of [-2 * HOUR_MS, -HOUR_MS, 0, HOUR_MS, 2 * HOUR_MS]) {
    const alt = utc + delta;
    if (wallAsUtc(alt) === desired && (found == null || alt < found)) found = alt;
  }
  if (found == null) return null;
  return found + milli;
}

/** The first instant after `now` where pred holds. `pred` must stay true once it becomes true. */
function nextInstant(now, pred, maxMs) {
  const step = 15 * MINUTE_MS;
  let lo = now;
  let hi = null;
  for (let t = now + step; t <= now + maxMs; t += step) {
    if (pred(t)) {
      hi = t;
      break;
    }
    lo = t;
  }
  if (hi === null) return now + maxMs;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (pred(mid)) hi = mid;
    else lo = mid;
  }
  return hi;
}

function addDays(dayKey, days) {
  const [year, month, day] = dayKey.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function validDayKey(dayKey) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayKey);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

/** First instant on `dayKey` whose Oslo hour is `hour` (08:00, 20:00, …). */
function atLocalHour(dayKey, hour, tz) {
  const [year, month, day] = dayKey.split('-').map(Number);
  const start = Date.UTC(year, month - 1, day, 0, 0, 0) - 14 * HOUR_MS;
  return nextInstant(start, (t) => {
    const part = partsOf(t, tz);
    return part.dayKey > dayKey || (part.dayKey === dayKey && part.hour >= hour);
  }, 40 * HOUR_MS);
}

function endOfOsloDay(dayKey) {
  return atLocalHour(addDays(dayKey, 1), 0, TZ) - 1;
}

function normalizeHours(sendingHours) {
  const row = Array.isArray(sendingHours) ? { start: sendingHours[0], end: sendingHours[1] } : (sendingHours && typeof sendingHours === 'object' ? sendingHours : {});
  let start = Math.floor(Number(row.start ?? row.from));
  let end = Math.floor(Number(row.end ?? row.to));
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end > 24 || start >= end) {
    start = 8;
    end = 20;
  }
  return { start, end };
}

function inRange(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || Math.abs(ms) > MAX_ABS_MS) return null;
  return ms;
}

function toMs(value) {
  if (value instanceof Date) return inRange(value.getTime());
  if (typeof value === 'number') return inRange(value);
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    if (!validDayKey(text)) return null;
    return inRange(atLocalHour(text, 0, TZ));
  }
  if (!/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(text)) {
    const match = text.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/);
    if (match) {
      const dayKey = `${match[1]}-${match[2]}-${match[3]}`;
      const hour = Number(match[4]);
      const minute = Number(match[5]);
      const second = match[6] ? Number(match[6]) : 0;
      const milli = match[7] ? Number(match[7].padEnd(3, '0')) : 0;
      if (!validDayKey(dayKey) || hour > 23 || minute > 59 || second > 59) return null;
      return inRange(osloLocalToMs(Number(match[1]), Number(match[2]), Number(match[3]), hour, minute, second, milli));
    }
  }
  return inRange(Date.parse(text));
}

/** A date-only deadline is the last millisecond of that Oslo day. Any other value uses `toMs`. */
function deadlineMs(value) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
    const dayKey = value.trim();
    if (!validDayKey(dayKey)) return null;
    return inRange(endOfOsloDay(dayKey));
  }
  return toMs(value);
}

function readArgs(value) {
  if (value == null || typeof value !== 'object') return {};
  return value;
}

/** The next instant the window is open: `now` when it already is, otherwise the next local start. */
function nextOpen(nowMs, start, end, tz) {
  const part = partsOf(nowMs, tz);
  if (part.hour >= start && part.hour < end) return nowMs;
  const dayKey = part.hour < start ? part.dayKey : addDays(part.dayKey, 1);
  return atLocalHour(dayKey, start, tz);
}

/**
 * When `pending` recipients finish if `dailyShare` of them can leave on each open
 * day. The whole share is usable from the moment the window opens.
 * shortcut: a start near the close still counts as a full day. Spread the share
 * across the window when a tick cap must move finishAt later in the day.
 * A share of 0 returns `{ finishAt: null, days: null }`.
 * shortcut: more than 400 open days returns too_far, raise the cap if a caller needs a later finish.
 */
export function estimateFinish(input) {
  const { pending = 0, dailyShare = 0, now, sendingHours } = readArgs(input);
  const share = Math.floor(Number(dailyShare));
  if (!Number.isFinite(share) || share <= 0) return { finishAt: null, days: null };
  const waiting = Math.ceil(Number(pending));
  const count = Number.isFinite(waiting) && waiting > 0 ? waiting : 0;
  if (count === 0) {
    const t0 = toMs(now);
    if (t0 == null) return { finishAt: null, days: null };
    return { finishAt: new Date(t0).toISOString(), days: 0 };
  }
  const days = Math.ceil(count / share);
  if (days > MAX_FINISH_DAYS) return { finishAt: null, reason: 'too_far' };
  const t0 = toMs(now);
  if (t0 == null) return { finishAt: null, days: null };
  const { start, end } = normalizeHours(sendingHours);
  let cursor = t0;
  let finish = t0;
  for (let day = 0; day < days; day += 1) {
    finish = nextOpen(cursor, start, end, TZ);
    cursor = atLocalHour(osloDayKey(finish, TZ), end, TZ);
  }
  return { finishAt: new Date(finish).toISOString(), days };
}

function refusal(status, code, message) {
  return { ok: false, status, code, message: clean(message, TEXT_CAP) };
}

function finishSentence(finishAt) {
  const ms = toMs(finishAt);
  if (ms == null) return 'Kampanjen kan ikke fullføres med dagens kvote.';
  const day = osloDayKey(ms, TZ);
  const pretty = osloDateText(ms);
  return `Kampanjen blir ferdig tidligst ${day} (${pretty}), som er etter fristen.`;
}

/**
 * Whether a campaign may be created.
 * `{ ok: true }`, or `{ ok: false, status, code, message }` with code
 * `campaigns_off` (403), `too_many` (422, more than 5000 recipients),
 * `bad_deadline` (422) or `cannot_finish` (409). The cannot-finish message
 * names the estimated Oslo date.
 */
export function checkCreate(input) {
  const { recipientCount, mustFinishBy, estimate, campaignsAllowed } = readArgs(input);
  if (campaignsAllowed !== true) return refusal(403, 'campaigns_off', 'Kampanjer er slått av.');
  const count = Number(recipientCount);
  if (!Number.isInteger(count) || count < 1 || count > MAX_RECIPIENTS) {
    const message = count > MAX_RECIPIENTS
      ? 'En kampanje kan ha høyst 5000 mottakere.'
      : 'En kampanje trenger mellom 1 og 5000 mottakere.';
    return refusal(422, 'too_many', message);
  }
  const deadline = deadlineMs(mustFinishBy);
  if (deadline == null) return refusal(422, 'bad_deadline', 'Fristen mangler eller er ugyldig.');
  const finishAt = estimate?.finishAt ?? null;
  if (toMs(finishAt) == null) return refusal(409, 'cannot_finish', finishSentence(null));
  if (toMs(finishAt) > deadline) return refusal(409, 'cannot_finish', finishSentence(finishAt));
  return { ok: true };
}

/** Splits a recipient list into groups of `size` (500 when omitted). */
export function chunkRecipients(list, size = CHUNK_SIZE) {
  const rows = Array.isArray(list) ? list : [];
  const requested = Math.floor(Number(size));
  const step = Number.isFinite(requested) && requested > 0 ? requested : CHUNK_SIZE;
  const chunks = [];
  for (let index = 0; index < rows.length; index += step) chunks.push(rows.slice(index, index + step));
  return chunks;
}

function asList(value) {
  return Array.isArray(value) ? value : [];
}

function stampOf(value) {
  if (typeof value === 'string' || typeof value === 'number' || value instanceof Date) return value;
  if (value && typeof value === 'object') {
    const inner = value.at ?? value.day ?? value.last ?? value.lastSentAt;
    if (typeof inner === 'string' || typeof inner === 'number' || inner instanceof Date) return inner;
  }
  return null;
}

function toDayKey(value, tz) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) return value.trim();
  const ms = toMs(value);
  return ms == null ? '' : osloDayKey(ms, tz);
}

function pushHits(found, bag, email, key) {
  if (!bag || typeof bag !== 'object') return;
  found.push(bag[key], bag[email]);
  const nested = bag.lastSentByEmail;
  if (nested && typeof nested === 'object') found.push(nested[key], nested[email]);
}

function lastMailed(siteId, email, recentBySite, lastSentByEmail) {
  const key = email.toLowerCase();
  const found = [];
  pushHits(found, recentBySite?.[siteId], email, key);
  if (lastSentByEmail && typeof lastSentByEmail === 'object') {
    pushHits(found, lastSentByEmail[siteId], email, key);
    found.push(lastSentByEmail[key], lastSentByEmail[email]);
  }
  for (const value of found) {
    const stamp = stampOf(value);
    if (stamp != null && stamp !== '') return stamp;
  }
  return null;
}

function mailedTooRecently(stamp, today, tz) {
  const day = toDayKey(stamp, tz);
  return Boolean(day) && day > addDays(today, -GAP_DAYS);
}

function shareCap(shareBySite, siteId) {
  if (shareBySite == null || typeof shareBySite !== 'object') return Infinity;
  if (!Object.prototype.hasOwnProperty.call(shareBySite, siteId)) return 0;
  const value = Number(shareBySite[siteId]);
  return Number.isFinite(value) ? Math.floor(value) : 0;
}

function countSentToday(campaigns, today, tz) {
  const counts = new Map();
  for (const campaign of campaigns) {
    const siteId = clean(campaign?.siteId ?? campaign?.site, TEXT_CAP);
    let extra = 0;
    for (const recipient of asList(campaign?.recipients)) {
      if (String(recipient?.state || '').trim().toLowerCase() !== 'sent') continue;
      const at = recipient.sentAt ?? recipient.sent_at;
      if (at == null || at === '' || toDayKey(at, tz) === today) extra += 1;
    }
    if (!extra) continue;
    counts.set(siteId, (counts.get(siteId) || 0) + extra);
  }
  return counts;
}

function tickCap(perTickMax) {
  if (perTickMax == null || perTickMax === Infinity) return Infinity;
  const tick = Math.floor(Number(perTickMax));
  if (!Number.isFinite(tick) || tick <= 0) return 0;
  return tick;
}

function startIndex(cursor, queues) {
  const count = queues.length;
  if (!count) return 0;
  if (typeof cursor === 'number' && Number.isFinite(cursor)) {
    const index = Math.floor(cursor);
    return ((index % count) + count) % count;
  }
  if (typeof cursor === 'string' && cursor) {
    const index = queues.findIndex((queue) => queue.campaignId === cursor);
    if (index !== -1) return (index + 1) % count;
  }
  return 0;
}

function usableEmail(value) {
  if (typeof value !== 'string') return '';
  const email = value.trim().toLowerCase();
  const at = email.indexOf('@');
  if (at <= 0 || email.indexOf('@', at + 1) !== -1) return '';
  if (!email.slice(at + 1).includes('.')) return '';
  return email;
}

function suppressed(isSuppressed, email) {
  if (typeof isSuppressed !== 'function') return false;
  try {
    return Boolean(isSuppressed(email));
  } catch {
    return true;
  }
}

/**
 * One tick of sends. Campaigns take turns. `cursor` is a rotation index or the
 * campaign id served last; the returned `cursor` is the index to pass next.
 * A site stops for the day once `shareBySite` sends (counting recipients already
 * marked sent today, including a sent row with no time) are used.
 * `isSuppressed(email)` drops an address. A recipient whose state is `sent` is
 * never returned again. Skipped reasons: `expired`, `suppressed`, `deferred`,
 * `cancelled`, `duplicate`, `invalid`, `state`.
 */
export function pickSendBatch(input) {
  const {
    campaigns,
    now,
    perTickMax,
    shareBySite,
    recentBySite,
    lastSentByEmail,
    isSuppressed,
    cursor,
  } = readArgs(input);
  const nowMs = toMs(now);
  if (nowMs == null) return { send: [], skipped: [], cursor: 0 };
  const today = osloDayKey(nowMs, TZ);
  const list = asList(campaigns);
  const cap = tickCap(perTickMax);
  const skipped = [];
  const queues = [];
  const sentCounts = countSentToday(list, today, TZ);
  const room = new Map();
  const seenIds = new Set();
  const seenEmails = new Set();

  function roomLeft(siteId) {
    if (!room.has(siteId)) room.set(siteId, shareCap(shareBySite, siteId) - (sentCounts.get(siteId) || 0));
    return room.get(siteId);
  }

  for (const campaign of list) {
    const campaignId = clean(campaign?.id ?? campaign?.campaignId, TEXT_CAP);
    if (!campaignId) continue;
    const siteId = clean(campaign?.siteId ?? campaign?.site, TEXT_CAP);
    const cancelled = campaign?.status === 'cancelled' || campaign?.status === 'canceled' || campaign?.cancelled === true;
    const deadline = deadlineMs(campaign?.mustFinishBy);
    const expired = deadline != null && nowMs > deadline;
    const queue = [];
    for (const recipient of asList(campaign?.recipients)) {
      const recipientId = clean(recipient?.id ?? recipient?.recipientId, TEXT_CAP);
      if (!recipientId) continue;
      const state = String(recipient?.state || '').trim().toLowerCase();
      if (state === 'sent') continue;
      if (state !== '' && state !== 'pending') {
        skipped.push({ campaignId, recipientId, reason: 'state' });
        continue;
      }
      if (cancelled) {
        skipped.push({ campaignId, recipientId, reason: 'cancelled' });
        continue;
      }
      if (expired) {
        skipped.push({ campaignId, recipientId, reason: 'expired' });
        continue;
      }
      const email = usableEmail(recipient?.email);
      if (!email) {
        skipped.push({ campaignId, recipientId, reason: 'invalid' });
        continue;
      }
      const idKey = `${campaignId}\n${recipientId}`;
      if (seenIds.has(idKey) || seenEmails.has(email)) {
        skipped.push({ campaignId, recipientId, reason: 'duplicate' });
        continue;
      }
      if (suppressed(isSuppressed, email)) {
        skipped.push({ campaignId, recipientId, reason: 'suppressed' });
        continue;
      }
      const stamp = lastMailed(siteId, email, recentBySite, lastSentByEmail);
      if (stamp != null && mailedTooRecently(stamp, today, TZ)) {
        skipped.push({ campaignId, recipientId, reason: 'deferred' });
        continue;
      }
      seenIds.add(idKey);
      seenEmails.add(email);
      queue.push({ campaignId, recipientId, siteId });
    }
    if (queue.length) queues.push({ campaignId, siteId, items: queue, index: 0 });
  }

  const send = [];
  let pointer = startIndex(cursor, queues);
  if (cap === 0 || queues.length === 0) return { send, skipped, cursor: pointer };
  let idle = 0;
  while (send.length < cap && idle < queues.length) {
    const queue = queues[pointer];
    const next = (pointer + 1) % queues.length;
    if (queue.index >= queue.items.length || roomLeft(queue.siteId) <= 0) {
      pointer = next;
      idle += 1;
      continue;
    }
    const item = queue.items[queue.index];
    queue.index += 1;
    send.push({ campaignId: item.campaignId, recipientId: item.recipientId });
    room.set(queue.siteId, roomLeft(queue.siteId) - 1);
    pointer = next;
    idle = 0;
  }
  return { send, skipped, cursor: pointer };
}

function secretKey(secret) {
  if (typeof secret === 'string') return secret.length >= MIN_SECRET ? secret : null;
  if (Buffer.isBuffer(secret)) return secret.length >= MIN_SECRET ? secret : null;
  return null;
}

/** Ids that would lose characters or surrounding space are refused. Length stays intact. */
function rawId(value) {
  if (typeof value !== 'string') return null;
  if (value.replace(/[\u0000-\u001f\u007f]/g, '').trim() !== value) return null;
  return value;
}

/** HMAC-SHA256 hex for one recipient. The same input always returns the same token. A weak secret returns null. */
export function unsubscribeTokenFor(input) {
  const args = readArgs(input);
  const key = secretKey(args.secret);
  const campaignId = rawId(args.campaignId);
  const recipientId = rawId(args.recipientId);
  if (key == null || campaignId == null || recipientId == null) return null;
  return createHmac('sha256', key).update(`${TOKEN_LABEL}\n${campaignId}\n${recipientId}`).digest('hex');
}

/** True when `token` matches the token for `args`. Length is checked before the constant-time compare. */
export function verifyUnsubscribeToken(token, input) {
  const expected = unsubscribeTokenFor(input);
  if (typeof token !== 'string' || expected == null) return false;
  const given = Buffer.from(token);
  const want = Buffer.from(expected);
  return given.length === want.length && given.length > 0 && timingSafeEqual(given, want);
}
