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

/** Number() that never throws (a Symbol or an object with a broken valueOf is NaN). */
function safeNumber(value) {
  try {
    return Number(value);
  } catch {
    return NaN;
  }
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

/** Day key `days` away. Throws a RangeError outside years 0000-9999, so callers that take any clock catch it. */
function addDays(dayKey, days) {
  const [year, month, day] = dayKey.split('-').map(Number);
  const ms = Date.UTC(year, month - 1, day + days);
  const probe = new Date(ms);
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_ABS_MS || probe.getUTCFullYear() < 0 || probe.getUTCFullYear() > 9999) {
    throw new RangeError('day out of range');
  }
  return probe.toISOString().slice(0, 10);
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

const BOUNDARY_CACHE_MAX = 4096;
const boundaryCache = new Map();

function remember(key, compute) {
  if (boundaryCache.has(key)) return boundaryCache.get(key);
  const value = compute();
  if (boundaryCache.size >= BOUNDARY_CACHE_MAX) boundaryCache.clear();
  boundaryCache.set(key, value);
  return value;
}

/** Same answer as a minute-by-minute scan, found by a scan only when the wall time does not exist. */
function atLocalHourScan(dayKey, hour, tz) {
  const [year, month, day] = dayKey.split('-').map(Number);
  const start = Date.UTC(year, month - 1, day, 0, 0, 0) - 14 * HOUR_MS;
  return nextInstant(start, (t) => {
    const part = partsOf(t, tz);
    return part.dayKey > dayKey || (part.dayKey === dayKey && part.hour >= hour);
  }, 40 * HOUR_MS);
}

/** First instant on `dayKey` whose Oslo hour is `hour` (08:00, 20:00, …). Memoized per day and hour. */
function atLocalHour(dayKey, hour, tz) {
  return remember(`${tz}|${dayKey}|${hour}`, () => {
    if (hour >= 24) return atLocalHour(addDays(dayKey, 1), 0, tz);
    if (tz === TZ && hour >= 0) {
      const [year, month, day] = dayKey.split('-').map(Number);
      const direct = osloLocalToMs(year, month, day, hour, 0, 0, 0);
      if (direct != null) return direct;
    }
    return atLocalHourScan(dayKey, hour, tz);
  });
}

function endOfOsloDay(dayKey) {
  return atLocalHour(addDays(dayKey, 1), 0, TZ) - 1;
}

function normalizeHours(sendingHours) {
  const row = Array.isArray(sendingHours) ? { start: sendingHours[0], end: sendingHours[1] } : (sendingHours && typeof sendingHours === 'object' ? sendingHours : {});
  let start = Math.floor(safeNumber(row.start ?? row.from));
  let end = Math.floor(safeNumber(row.end ?? row.to));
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
  // Only strict shapes are read: a date, or a date-time with an optional zone right after the time.
  // A text in any other shape would be read in the host's zone, so it is refused.
  const match = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}(?::?\d{2})?)?$/.exec(text);
  if (!match) return null;
  const dayKey = `${match[1]}-${match[2]}-${match[3]}`;
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  const milli = match[7] ? Number(match[7].slice(0, 3).padEnd(3, '0')) : 0;
  if (!validDayKey(dayKey) || hour > 23 || minute > 59 || second > 59) return null;
  const zone = match[8];
  if (!zone) return inRange(osloLocalToMs(Number(match[1]), Number(match[2]), Number(match[3]), hour, minute, second, milli));
  let offset = 0;
  if (zone !== 'Z') {
    const digits = zone.slice(1).replace(':', '');
    const offHour = Number(digits.slice(0, 2));
    const offMinute = digits.length > 2 ? Number(digits.slice(2)) : 0;
    if (offHour > 23 || offMinute > 59) return null;
    offset = (zone[0] === '-' ? -1 : 1) * (offHour * 60 + offMinute) * MINUTE_MS;
  }
  return inRange(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), hour, minute, second, milli) - offset);
}

/** A date-only deadline is the last millisecond of that Oslo day. Any other value uses `toMs`. */
function deadlineMs(value) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
    const dayKey = value.trim();
    if (!validDayKey(dayKey)) return null;
    try {
      return inRange(endOfOsloDay(dayKey));
    } catch {
      return null;
    }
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
  try {
    return estimateFinishImpl(input);
  } catch {
    return { finishAt: null, days: null };
  }
}

function estimateFinishImpl(input) {
  const { pending = 0, dailyShare = 0, now, sendingHours } = readArgs(input);
  const share = Math.floor(safeNumber(dailyShare));
  if (!Number.isFinite(share) || share <= 0) return { finishAt: null, days: null };
  const waiting = Math.ceil(safeNumber(pending));
  if (waiting === Infinity) return { finishAt: null, reason: 'too_far' };
  if (!Number.isFinite(waiting) || waiting < 0) return { finishAt: null, reason: 'invalid' };
  const count = waiting;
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
  try {
    for (let day = 0; day < days; day += 1) {
      finish = nextOpen(cursor, start, end, TZ);
      if (inRange(finish) == null) return { finishAt: null, reason: 'too_far' };
      cursor = atLocalHour(osloDayKey(finish, TZ), end, TZ);
    }
    if (inRange(finish) == null) return { finishAt: null, reason: 'too_far' };
    return { finishAt: new Date(finish).toISOString(), days };
  } catch {
    return { finishAt: null, reason: 'too_far' };
  }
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
  try {
    return checkCreateImpl(input);
  } catch {
    return refusal(422, 'bad_deadline', 'Kampanjen kunne ikke vurderes.');
  }
}

function checkCreateImpl(input) {
  const { recipientCount, mustFinishBy, estimate, campaignsAllowed } = readArgs(input);
  if (campaignsAllowed !== true) return refusal(403, 'campaigns_off', 'Kampanjer er slått av.');
  const count = safeNumber(recipientCount);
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
  try {
    return chunkRecipientsImpl(list, size);
  } catch {
    return [];
  }
}

function chunkRecipientsImpl(list, size = CHUNK_SIZE) {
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
  if (typeof value === 'string' && validDayKey(value.trim())) return value.trim();
  const read = () => {
    const ms = toMs(value);
    return ms == null ? '' : osloDayKey(ms, tz);
  };
  return typeof value === 'string' && value.length <= 40 ? remember(`day|${tz}|${value}`, read) : read();
}

function isPlain(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);
}

function ledgerKey(value) {
  return String(value).trim().toLowerCase();
}

/** Marks a stamp that cannot be read; it sorts after every real day, so it counts as the newest. */
const UNREADABLE = '\uffff';

/** The Oslo day of a stamp, or UNREADABLE. An empty stamp is ignored (null). */
function stampDay(value, tz) {
  if (value == null || (typeof value === 'string' && value.trim() === '')) return null;
  const stamp = stampOf(value);
  // A value of any other shape is a stamp nobody can read: it counts as recent.
  if (stamp == null || (typeof stamp === 'string' && stamp.trim() === '')) return typeof stamp === 'string' ? null : UNREADABLE;
  return toDayKey(stamp, tz) || UNREADABLE;
}

function keepNewest(map, key, day) {
  if (day == null) return;
  const have = map.get(key);
  if (have === undefined || day > have) map.set(key, day);
}

/**
 * Ledger keys are matched in lower case with the edges trimmed. For each site and
 * address only the newest stamp is kept, built once per site on first use, so a
 * lookup is one Map read.
 */
function buildLedger(recentBySite, lastSentByEmail, tz) {
  const sites = new Map();
  const emails = new Map();
  const merged = new Map();
  function addSite(key, bag) {
    const list = sites.get(key);
    if (list) list.push(bag);
    else sites.set(key, [bag]);
  }
  if (isPlain(recentBySite)) {
    for (const [key, bag] of Object.entries(recentBySite)) if (isPlain(bag)) addSite(ledgerKey(key), bag);
  }
  if (isPlain(lastSentByEmail)) {
    for (const [key, value] of Object.entries(lastSentByEmail)) {
      if (isPlain(value)) addSite(ledgerKey(key), value);
      keepNewest(emails, ledgerKey(key), stampDay(value, tz));
    }
  }
  function siteIndex(siteKey) {
    let index = merged.get(siteKey);
    if (index) return index;
    index = new Map();
    for (const bag of sites.get(siteKey) || []) {
      for (const [key, value] of Object.entries(bag)) {
        if (key === 'lastSentByEmail' && isPlain(value)) {
          for (const [inner, stamp] of Object.entries(value)) keepNewest(index, ledgerKey(inner), stampDay(stamp, tz));
        } else {
          keepNewest(index, ledgerKey(key), stampDay(value, tz));
        }
      }
    }
    merged.set(siteKey, index);
    return index;
  }
  return {
    /** The newest day any ledger lists for this address (UNREADABLE when a stamp cannot be read), or null. */
    newestFor(siteId, email) {
      const key = ledgerKey(email);
      const site = siteIndex(ledgerKey(siteId)).get(key);
      const any = emails.get(key);
      if (site === undefined) return any === undefined ? null : any;
      return any !== undefined && any > site ? any : site;
    },
  };
}

/** True when the newest stamp is inside the gap. A stamp that cannot be read counts as recent. */
function mailedTooRecently(newest, earliestOk) {
  return newest != null && (newest === UNREADABLE || newest > earliestOk);
}

function shareCap(shareBySite, siteId) {
  if (shareBySite == null || typeof shareBySite !== 'object') return Infinity;
  if (!Object.prototype.hasOwnProperty.call(shareBySite, siteId)) return 0;
  const value = safeNumber(shareBySite[siteId]);
  return Number.isFinite(value) ? Math.floor(value) : 0;
}

/** A sent row with no time or an unreadable one counts as sent today. */
function sentDay(recipient, today, tz) {
  const at = recipient.sentAt ?? recipient.sent_at;
  if (at == null || (typeof at === 'string' && at.trim() === '')) return today;
  return toDayKey(at, tz) || today;
}

/**
 * One pass over the rows already sent: the count per site sent today, and the
 * addresses that any campaign mailed inside the gap.
 */
function readSent(campaigns, today, earliestOk, tz) {
  const counts = new Map();
  const emails = new Set();
  for (const campaign of campaigns) {
    const siteId = clean(campaign?.siteId ?? campaign?.site, TEXT_CAP);
    let extra = 0;
    for (const recipient of asList(campaign?.recipients)) {
      if (!recipient || typeof recipient !== 'object') continue;
      if (String(recipient.state || '').trim().toLowerCase() !== 'sent') continue;
      const day = sentDay(recipient, today, tz);
      if (day === today) extra += 1;
      if (day > earliestOk) {
        const email = usableEmail(recipient.email);
        if (email) emails.add(email);
      }
    }
    if (extra) counts.set(siteId, (counts.get(siteId) || 0) + extra);
  }
  return { counts, emails };
}

function tickCap(perTickMax) {
  if (perTickMax == null || perTickMax === Infinity) return Infinity;
  const tick = Math.floor(safeNumber(perTickMax));
  if (!Number.isFinite(tick) || tick <= 0) return 0;
  return tick;
}

/** Where the next turn starts in the ring of campaigns: after the campaign named by an id cursor, or at a numeric index. */
function startIndex(cursor, ring) {
  const count = ring.length;
  if (!count) return 0;
  if (typeof cursor === 'number' && Number.isFinite(cursor)) {
    const index = Math.floor(cursor);
    return ((index % count) + count) % count;
  }
  if (typeof cursor === 'string' && cursor) {
    const index = ring.findIndex((entry) => entry.campaignId === cursor);
    if (index !== -1) return (index + 1) % count;
  }
  return 0;
}

const EMAIL_MAX = 254;
const LOCAL_MAX = 64;
const LABEL_MAX = 63;
const LABEL_RE = /^[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?$/u;

function usableEmail(value) {
  if (typeof value !== 'string') return '';
  const email = value.trim().toLowerCase();
  if (!email || email.length > EMAIL_MAX) return '';
  if (/[\s\u0000-\u001f\u007f<>(),;:\\"[\]]/.test(email)) return '';
  const at = email.indexOf('@');
  if (at <= 0 || email.indexOf('@', at + 1) !== -1) return '';
  if (at > LOCAL_MAX) return '';
  const labels = email.slice(at + 1).split('.');
  if (labels.length < 2) return '';
  for (const label of labels) {
    if (label.length === 0 || label.length > LABEL_MAX || !LABEL_RE.test(label)) return '';
  }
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

/** 'missing' for no id, 'bad' for an id that is not text or that `clean` would change, otherwise 'ok'. */
function idStatus(value) {
  if (value == null || value === '') return 'missing';
  if (typeof value !== 'string') return 'bad';
  return clean(value) === value ? 'ok' : 'bad';
}

/**
 * One tick of sends. Campaigns take turns. `cursor` is the id of the campaign served
 * last or a rotation index; the returned `cursor` is that campaign's id (stable when
 * other campaigns finish), or the incoming position when nothing was sent.
 * A site stops for the day once `shareBySite` sends (counting recipients already
 * marked sent today, including a sent row with no readable time) are used. An
 * address that any campaign already sent to inside the gap waits.
 * `isSuppressed(email)` drops an address. A recipient whose state is `sent` is
 * never returned again. Ids come back exactly as given; an id that has control
 * characters, outer space or more than 200 characters is skipped as `invalid`.
 * A campaign whose `mustFinishBy` is present but unreadable sends nothing: its
 * recipients are skipped as `invalid-deadline`.
 * Skipped reasons: `expired`, `invalid-deadline`, `suppressed`, `deferred`,
 * `cancelled`, `duplicate`, `invalid`, `state`.
 */
export function pickSendBatch(input) {
  try {
    return pickSendBatchImpl(input);
  } catch {
    return { send: [], skipped: [], cursor: 0 };
  }
}

function pickSendBatchImpl(input) {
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
  let earliestOk;
  try {
    earliestOk = addDays(today, -GAP_DAYS);
  } catch {
    return { send: [], skipped: [], cursor: 0 };
  }
  const list = asList(campaigns);
  const cap = tickCap(perTickMax);
  const skipped = [];
  const ring = [];
  const { counts: sentCounts, emails: sentRecently } = readSent(list, today, earliestOk, TZ);
  const ledger = buildLedger(recentBySite, lastSentByEmail, TZ);
  const room = new Map();
  const seenIds = new Set();
  const seenEmails = new Set();

  function roomLeft(siteId) {
    if (!room.has(siteId)) room.set(siteId, shareCap(shareBySite, siteId) - (sentCounts.get(siteId) || 0));
    return room.get(siteId);
  }

  for (const campaign of list) {
    const rawCampaignId = campaign?.id ?? campaign?.campaignId;
    const campaignStatus = idStatus(rawCampaignId);
    if (campaignStatus === 'missing') continue;
    const campaignId = campaignStatus === 'ok' ? rawCampaignId : clean(rawCampaignId, TEXT_CAP);
    const siteId = clean(campaign?.siteId ?? campaign?.site, TEXT_CAP);
    const cancelled = campaign?.status === 'cancelled' || campaign?.status === 'canceled' || campaign?.cancelled === true;
    const rawDeadline = campaign?.mustFinishBy;
    const deadline = deadlineMs(rawDeadline);
    // A deadline that is present but unreadable is never "no deadline": nothing is sent.
    const badDeadline = rawDeadline != null && deadline == null;
    const expired = deadline != null && nowMs > deadline;
    const queue = [];
    for (const recipient of asList(campaign?.recipients)) {
      const rawRecipientId = recipient?.id ?? recipient?.recipientId;
      const recipientStatus = idStatus(rawRecipientId);
      if (recipientStatus === 'missing') continue;
      const recipientId = recipientStatus === 'ok' ? rawRecipientId : clean(rawRecipientId, TEXT_CAP);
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
      if (badDeadline) {
        skipped.push({ campaignId, recipientId, reason: 'invalid-deadline' });
        continue;
      }
      if (expired) {
        skipped.push({ campaignId, recipientId, reason: 'expired' });
        continue;
      }
      if (campaignStatus !== 'ok' || recipientStatus !== 'ok') {
        skipped.push({ campaignId, recipientId, reason: 'invalid' });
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
      if (sentRecently.has(email) || mailedTooRecently(ledger.newestFor(siteId, email), earliestOk)) {
        skipped.push({ campaignId, recipientId, reason: 'deferred' });
        continue;
      }
      seenIds.add(idKey);
      seenEmails.add(email);
      queue.push({ campaignId, recipientId, siteId });
    }
    if (campaignStatus === 'ok') ring.push({ campaignId, siteId, items: queue, index: 0 });
  }

  const send = [];
  const start = startIndex(cursor, ring);
  const kept = typeof cursor === 'string' && cursor ? cursor : start;
  if (cap === 0 || ring.length === 0) return { send, skipped, cursor: kept };
  // Only campaigns that still have recipients and room take part; one that runs dry leaves the ring.
  let active = [];
  for (let offset = 0; offset < ring.length; offset += 1) {
    const entry = ring[(start + offset) % ring.length];
    if (entry.items.length && roomLeft(entry.siteId) > 0) active.push(entry);
  }
  let last = null;
  while (send.length < cap && active.length) {
    const next = [];
    for (const entry of active) {
      if (send.length >= cap) break;
      if (roomLeft(entry.siteId) <= 0) continue;
      const item = entry.items[entry.index];
      entry.index += 1;
      send.push({ campaignId: item.campaignId, recipientId: item.recipientId });
      room.set(entry.siteId, roomLeft(entry.siteId) - 1);
      last = entry.campaignId;
      if (entry.index < entry.items.length) next.push(entry);
    }
    active = next;
  }
  return { send, skipped, cursor: last ?? kept };
}

function secretKey(secret) {
  if (typeof secret === 'string') return secret.length >= MIN_SECRET ? secret : null;
  if (Buffer.isBuffer(secret)) return secret.length >= MIN_SECRET ? secret : null;
  return null;
}

/** Empty ids and ids that would lose characters or surrounding space are refused. Length stays intact. */
function rawId(value) {
  if (typeof value !== 'string' || value === '') return null;
  if (value.replace(/[\u0000-\u001f\u007f]/g, '').trim() !== value) return null;
  return value;
}

/** HMAC-SHA256 hex for one recipient. The same input always returns the same token. A weak secret returns null. */
export function unsubscribeTokenFor(input) {
  try {
    return unsubscribeTokenForImpl(input);
  } catch {
    return null;
  }
}

function unsubscribeTokenForImpl(input) {
  const args = readArgs(input);
  const key = secretKey(args.secret);
  const campaignId = rawId(args.campaignId);
  const recipientId = rawId(args.recipientId);
  if (key == null || campaignId == null || recipientId == null) return null;
  return createHmac('sha256', key).update(`${TOKEN_LABEL}\n${campaignId}\n${recipientId}`).digest('hex');
}

/** True when `token` matches the token for `args`. Length is checked before the constant-time compare. */
export function verifyUnsubscribeToken(token, input) {
  try {
    return verifyImpl(token, input);
  } catch {
    return false;
  }
}

function verifyImpl(token, input) {
  const expected = unsubscribeTokenFor(input);
  if (typeof token !== 'string' || expected == null) return false;
  const given = Buffer.from(token);
  const want = Buffer.from(expected);
  return given.length === want.length && given.length > 0 && timingSafeEqual(given, want);
}
