/**
 * Schedule for a client-site campaign: when a list finishes, whether it may be
 * created, how to split recipients, and which recipients one tick may send.
 *
 * No files and no network. Callers pass `now`. Sending hours default to 08:00–20:00
 * Europe/Oslo. The day boundary comes from Intl, so a daylight-saving change does
 * not move the window. A recipient mailed fewer than 3 Oslo days ago waits; the
 * quota ledger uses that same gap.
 */
import { createHmac } from 'crypto';

const TZ = 'Europe/Oslo';
const MAX_RECIPIENTS = 5000;
const CHUNK_SIZE = 500;
const GAP_DAYS = 3;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const TEXT_CAP = 200;

const dayFormatters = new Map();
const partFormatters = new Map();
let dateFormatter = null;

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

/** First instant on `dayKey` whose Oslo hour is `hour` (08:00, 20:00, …). */
function atLocalHour(dayKey, hour, tz) {
  const [year, month, day] = dayKey.split('-').map(Number);
  const start = Date.UTC(year, month - 1, day, 0, 0, 0) - 14 * HOUR_MS;
  return nextInstant(start, (t) => {
    const part = partsOf(t, tz);
    return part.dayKey > dayKey || (part.dayKey === dayKey && part.hour >= hour);
  }, 40 * HOUR_MS);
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

function toMs(value) {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim()) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(value.trim())) return Date.parse(`${value.trim()}T00:00:00.000Z`);
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function clockMs(now) {
  const ms = toMs(now);
  return ms == null ? Date.now() : ms;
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
 */
export function estimateFinish({ pending = 0, dailyShare = 0, now, sendingHours } = {}) {
  const share = Math.floor(Number(dailyShare));
  if (!Number.isFinite(share) || share <= 0) return { finishAt: null, days: null };
  const waiting = Math.ceil(Number(pending));
  const count = Number.isFinite(waiting) && waiting > 0 ? waiting : 0;
  const t0 = clockMs(now);
  if (count === 0) return { finishAt: new Date(t0).toISOString(), days: 0 };
  const { start, end } = normalizeHours(sendingHours);
  const days = Math.ceil(count / share);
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
export function checkCreate({ recipientCount, mustFinishBy, estimate, campaignsAllowed } = {}) {
  if (campaignsAllowed !== true) return refusal(403, 'campaigns_off', 'Kampanjer er slått av.');
  const count = Number(recipientCount);
  if (!Number.isInteger(count) || count < 1 || count > MAX_RECIPIENTS) {
    const message = count > MAX_RECIPIENTS
      ? 'En kampanje kan ha høyst 5000 mottakere.'
      : 'En kampanje trenger mellom 1 og 5000 mottakere.';
    return refusal(422, 'too_many', message);
  }
  const deadline = toMs(mustFinishBy);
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

function sentToday(campaigns, siteId, today, tz) {
  let count = 0;
  for (const campaign of campaigns) {
    if (clean(campaign?.siteId ?? campaign?.site, TEXT_CAP) !== siteId) continue;
    for (const recipient of asList(campaign?.recipients)) {
      if (String(recipient?.state || '').trim().toLowerCase() !== 'sent') continue;
      const at = recipient.sentAt ?? recipient.sent_at;
      if (at == null || at === '') continue;
      if (toDayKey(at, tz) === today) count += 1;
    }
  }
  return count;
}

/**
 * One tick of sends. Campaigns take turns, and a site stops for the day once
 * `shareBySite` sends (counting recipients already marked sent today) are used.
 * `isSuppressed(email)` drops an address. A recipient whose state is `sent` is
 * never returned again. Skipped reasons: `expired`, `suppressed`, `deferred`, `cancelled`.
 */
export function pickSendBatch({
  campaigns,
  now,
  perTickMax,
  shareBySite,
  recentBySite,
  lastSentByEmail,
  isSuppressed,
} = {}) {
  const nowMs = clockMs(now);
  const today = osloDayKey(nowMs, TZ);
  const list = asList(campaigns);
  const tick = perTickMax == null ? Infinity : Math.floor(Number(perTickMax));
  const cap = Number.isFinite(tick) && tick > 0 ? tick : 0;
  const skipped = [];
  const queues = [];
  const room = new Map();

  function roomLeft(siteId) {
    if (!room.has(siteId)) {
      const left = shareCap(shareBySite, siteId) - sentToday(list, siteId, today, TZ);
      room.set(siteId, left);
    }
    return room.get(siteId);
  }

  for (const campaign of list) {
    const campaignId = clean(campaign?.id ?? campaign?.campaignId, TEXT_CAP);
    if (!campaignId) continue;
    const siteId = clean(campaign?.siteId ?? campaign?.site, TEXT_CAP);
    const cancelled = campaign?.status === 'cancelled' || campaign?.status === 'canceled' || campaign?.cancelled === true;
    const deadline = toMs(campaign?.mustFinishBy);
    const expired = deadline != null && nowMs > deadline;
    const queue = [];
    for (const recipient of asList(campaign?.recipients)) {
      const recipientId = clean(recipient?.id ?? recipient?.recipientId, TEXT_CAP);
      if (!recipientId) continue;
      const state = String(recipient?.state || '').trim().toLowerCase();
      if (state === 'sent') continue;
      if (state !== '' && state !== 'pending') continue;
      if (cancelled) {
        skipped.push({ campaignId, recipientId, reason: 'cancelled' });
        continue;
      }
      if (expired) {
        skipped.push({ campaignId, recipientId, reason: 'expired' });
        continue;
      }
      const email = clean(recipient?.email, TEXT_CAP);
      if (typeof isSuppressed === 'function' && isSuppressed(email)) {
        skipped.push({ campaignId, recipientId, reason: 'suppressed' });
        continue;
      }
      const stamp = lastMailed(siteId, email, recentBySite, lastSentByEmail);
      if (stamp != null && mailedTooRecently(stamp, today, TZ)) {
        skipped.push({ campaignId, recipientId, reason: 'deferred' });
        continue;
      }
      queue.push({ campaignId, recipientId, siteId });
    }
    if (queue.length) queues.push({ siteId, items: queue, index: 0 });
  }

  const send = [];
  if (cap === 0) return { send, skipped };
  let guard = queues.reduce((sum, queue) => sum + queue.items.length, 0);
  while (send.length < cap && guard > 0) {
    let took = false;
    for (const queue of queues) {
      if (send.length >= cap) break;
      if (queue.index >= queue.items.length) continue;
      if (roomLeft(queue.siteId) <= 0) continue;
      const item = queue.items[queue.index];
      queue.index += 1;
      guard -= 1;
      send.push({ campaignId: item.campaignId, recipientId: item.recipientId });
      room.set(queue.siteId, roomLeft(queue.siteId) - 1);
      took = true;
    }
    if (!took) break;
  }
  return { send, skipped };
}

/** HMAC-SHA256 hex for one recipient. The same input always returns the same token. */
export function unsubscribeTokenFor({ campaignId, recipientId, secret } = {}) {
  const body = `${clean(campaignId, TEXT_CAP)}\n${clean(recipientId, TEXT_CAP)}`;
  const key = typeof secret === 'string' ? secret : String(secret ?? '');
  return createHmac('sha256', key).update(body).digest('hex');
}
