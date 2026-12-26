/**
 * Rows for the superadmin e-mail tables. Pure functions: nothing is read or written here.
 *
 * messageTable pages, filters and sorts send rows. A provider event changes status only when it
 * reports delivery, a bounce (hard, soft or invalid), a block, or a complaint (spam). The latest
 * of those wins. Opens, clicks, unsubscribes, deferrals and error events leave the status as it was.
 * Search is a substring of toMasked, kind, ref and id. A hash or a plain address is never read.
 * An address-shaped token inside a copied string is masked.
 *
 * siteTable returns one row per site. Rates are integers in tenths of a percent (2% is 20, 0.1% is 1),
 * floored, and 0 when nothing was sent. Status uses the counts themselves
 * (part * 1000 >= line * sent), on these fixed lines:
 * bounce 2% watch / 5% bad (20 / 50), complaints 0.1% watch / 0.3% bad (1 / 3).
 * Health settings carried on a count object are not used. A site with no health entry has
 * status 'unknown'. With sent 0, a bounce or complaint gives 'watch'.
 *
 * csvForTable writes RFC 4180 CSV (CRLF, header, quoted commas and quotes), at most 5000
 * data rows, and only the first 50 named columns. A cell whose first character after trimming spaces
 * is = + - @ tab CR or LF is prefixed with an apostrophe. The text is cut to 200 characters
 * before that prefix, and the prefixed cell stays within 200. C0, C1, U+2028 and U+2029 are
 * removed. Nested values are left blank.
 *
 * Strings copied onto a row are at most 200 code points. counts tallies status before the
 * status filter, so the other tabs keep their numbers.
 */

const MAX_TEXT = 200;
const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 25;
const MAX_CSV_ROWS = 5000;
const MAX_COUNT = 1e12;
const MASK_WINDOW = 3;
const FULL_MASK_CAP = 20000;
const HIDDEN = '[hidden]';
const MAX_CSV_COLUMNS = 50;

const STATUSES = Object.freeze([
  'accepted',
  'outbox',
  'failed',
  'rejected',
  'sandbox',
  'delivered',
  'bounced',
  'blocked',
  'complained',
]);
const STATUS_SET = new Set(STATUSES);
const SORT_KEYS = new Set(['createdAt', 'id', 'siteId', 'kind', 'toMasked', 'status', 'error']);

// Tenths of a percent.
const BOUNCE_WATCH = 20;
const BOUNCE_BAD = 50;
const COMPLAINT_WATCH = 1;
const COMPLAINT_BAD = 3;

const CONTROLS = /[\u0000-\u001F\u007F]/g;
const CSV_CONTROLS = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g;
const QUOTE_CELL = /[",\r\n]/;

function cutCodePoints(text, max) {
  if (!text || max <= 0) return '';
  if (text.length <= max) return text;
  const slice = text.slice(0, max * 2);
  let units = 0;
  let points = 0;
  for (const ch of slice) {
    if (points >= max) break;
    units += ch.length;
    points += 1;
  }
  return slice.slice(0, units);
}

function asText(value) {
  try {
    if (value == null) return '';
    const kind = typeof value;
    if (kind === 'string') return value;
    if (kind === 'number') return Number.isFinite(value) ? String(value) : '';
    if (kind === 'boolean') return value ? 'true' : 'false';
    if (kind === 'bigint') return String(value);
    if (kind !== 'object') return '';
    if (Object.prototype.toString.call(value) === '[object Date]') {
      const ms = value.getTime();
      return Number.isFinite(ms) ? value.toISOString() : '';
    }
    return '';
  } catch {
    return '';
  }
}

function clean(value, max = MAX_TEXT) {
  return cutCodePoints(asText(value), max).replace(CONTROLS, '');
}

// At-sign look-alikes: U+0040, U+FE6B (small commercial at), U+FF20 (fullwidth commercial at).
function hasAtSign(raw) {
  return raw.includes('@') || raw.includes('\uFE6B') || raw.includes('\uFF20');
}

// A token never crosses whitespace (the same set as /\s/) or an angle bracket.
function isBreakCode(c) {
  if (c < 0x7F) return c === 0x20 || (c >= 9 && c <= 13) || c === 0x3C || c === 0x3E;
  return c === 0xA0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200A) || c === 0x2028 || c === 0x2029
    || c === 0x202F || c === 0x205F || c === 0x3000 || c === 0xFEFF;
}

function isAtCode(c) {
  return c === 0x40 || c === 0xFE6B || c === 0xFF20;
}

const PLAIN_RUN = /[^\s,;<>@\uFE6B\uFF20]*/y;

// Index of the next special character at or after `from`, or `limit` when none comes first.
// The regex runs natively; it may look past `limit`, but only up to the next special character.
function nextSpecial(text, from, limit) {
  PLAIN_RUN.lastIndex = from;
  PLAIN_RUN.test(text);
  const end = PLAIN_RUN.lastIndex;
  return end < limit ? end : limit;
}

function scanTo(text, from, n, wantAt) {
  let k = from;
  while (k < n) {
    const c = text.charCodeAt(k);
    if (wantAt ? isAtCode(c) : isBreakCode(c)) break;
    k += 1;
  }
  return k;
}

function backslashesBefore(text, at) {
  let k = at - 1;
  while (k >= 0 && text.charCodeAt(k) === 0x5C) k -= 1;
  return at - 1 - k;
}

// Indexes of the quotes that sit directly before an at-sign, in order. indexOf scans natively.
function quotesBeforeAt(text) {
  const found = [];
  let kinds = 0;
  for (const at of ['@', '\uFE6B', '\uFF20']) {
    let k = text.indexOf(at, 1);
    let any = false;
    while (k > 0) {
      if (text.charCodeAt(k - 1) === 0x22) {
        found.push(k - 1);
        any = true;
      }
      k = text.indexOf(at, k + 1);
    }
    if (any) kinds += 1;
  }
  return kinds > 1 ? found.sort((a, b) => a - b) : found;
}

// Quoted local parts: a quote that is not escaped (an even run of backslashes before it) and is
// followed by an at-sign closes a quoted part. It opens at the nearest earlier unescaped quote, or,
// when there is none, at the first quote after the previous part. Only the quotes that sit
// directly before an at-sign are looked at, and each part is searched for once, so the work is
// linear however many quotes the text holds. Returns [open, close, open, close, ...].
function quotedSpans(text) {
  const spans = [];
  if (!text.includes('"')) return spans;
  let floor = 0;
  for (const q of quotesBeforeAt(text)) {
    if (q < floor || backslashesBefore(text, q) % 2 === 1) continue;
    let open = -1;
    let lowest = -1;
    for (let k = q - 1; k >= floor; k -= 1) {
      if (text.charCodeAt(k) !== 0x22) continue;
      lowest = k;
      if (backslashesBefore(text, k) % 2 === 0) {
        open = k;
        break;
      }
    }
    if (open < 0) open = lowest;
    if (open < 0) continue;
    spans.push(open, q);
    floor = q + 1;
  }
  return spans;
}

function firstCp(text, at) {
  return String.fromCodePoint(text.codePointAt(at));
}

// One left-to-right pass, linear in the text length. Every at-sign masks the local part before
// it, back to the last whitespace, < or > (every other character, apostrophes and brackets
// included, belongs to the local part), keeping only its first character. A comma or semicolon
// ends the local part only when an at-sign came before it in the token and another at-sign
// follows it before the next break. A quoted local part is masked whole.
function maskEmails(text) {
  if (!hasAtSign(text)) return text;
  const n = text.length;
  const parts = [];
  const spans = quotedSpans(text);
  let si = 0;
  let nextOpen = spans.length > 0 ? spans[0] : n;
  let last = 0; // text before this index is already in parts
  let seg = 0; // start of the current local part
  let tokHasAt = false;
  let nextAt = -1;
  let nextBreak = -1;
  let i = 0;
  while (i < n) {
    i = nextSpecial(text, i, nextOpen);
    if (i >= n) break;
    if (i === nextOpen) {
      const close = spans[si + 1];
      if (seg < i) parts.push(text.slice(last, seg), firstCp(text, seg), '***');
      else parts.push(text.slice(last, i), '"***"');
      last = close + 1;
      i = close + 1;
      seg = i;
      si += 2;
      nextOpen = si < spans.length ? spans[si] : n;
      continue;
    }
    const c = text.charCodeAt(i);
    if (isBreakCode(c)) {
      i += 1;
      seg = i;
      tokHasAt = false;
    } else if (isAtCode(c)) {
      if (i > seg) {
        parts.push(text.slice(last, seg), firstCp(text, seg), '***');
        last = i;
      }
      tokHasAt = true;
      i += 1;
      seg = i;
    } else if (tokHasAt) {
      // A comma or semicolon: it splits only when another at-sign follows in the same token.
      if (nextAt < i + 1) nextAt = scanTo(text, i + 1, n, true);
      if (nextBreak < i + 1) nextBreak = scanTo(text, i + 1, n, false);
      if (nextAt < nextBreak) {
        seg = i + 1;
        tokHasAt = false;
      }
      i += 1;
    } else {
      i += 1;
    }
  }
  parts.push(text.slice(last));
  return parts.join('');
}

// The text that gets masked. Normally a window wider than the cap, so an address that crosses the
// cap never leaves its local part behind. A longer value that holds an at-sign anywhere is masked
// whole before the cut (an at-sign beyond the window could belong to a local part inside it), and
// past FULL_MASK_CAP it is replaced.
function maskWindow(raw, max) {
  const window = max * MASK_WINDOW;
  if (raw.length > window && hasAtSign(raw)) {
    return raw.length > FULL_MASK_CAP ? HIDDEN : raw;
  }
  return cutCodePoints(raw, window);
}

function copyText(value, max = MAX_TEXT) {
  return cutCodePoints(maskEmails(maskWindow(asText(value), max).replace(CONTROLS, '')), max);
}

function ownValue(obj, key) {
  try {
    if (obj == null || typeof obj !== 'object') return undefined;
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (!desc) return undefined;
    if (Object.prototype.hasOwnProperty.call(desc, 'value')) return desc.value;
    if (typeof desc.get === 'function') return desc.get.call(obj);
    return undefined;
  } catch {
    return undefined;
  }
}

function whole(value) {
  try {
    const n = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(Math.floor(n), MAX_COUNT);
  } catch {
    return 0;
  }
}

function definedWhole(obj, key) {
  const value = ownValue(obj, key);
  if (value === undefined || value === null) return undefined;
  return whole(value);
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function asList(value) {
  return Array.isArray(value) ? value : [];
}

function emptyCounts() {
  return {
    accepted: 0,
    outbox: 0,
    failed: 0,
    rejected: 0,
    sandbox: 0,
    delivered: 0,
    bounced: 0,
    blocked: 0,
    complained: 0,
  };
}

function emptyMessageTable() {
  return {
    rows: [],
    total: 0,
    page: 1,
    pageSize: DEFAULT_PAGE_SIZE,
    pages: 0,
    counts: emptyCounts(),
  };
}

function statusFromEvent(type) {
  if (type === 'delivered') return 'delivered';
  if (type === 'hardBounce' || type === 'softBounce' || type === 'invalid') return 'bounced';
  if (type === 'blocked') return 'blocked';
  if (type === 'spam') return 'complained';
  return '';
}

function eventTime(value) {
  const parsed = Date.parse(clean(value, 40));
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

/** Latest delivery / bounce / block / complaint per message id. */
function latestMoves(events) {
  const best = new Map();
  asList(events).forEach((event, index) => {
    if (!event || typeof event !== 'object') return;
    const id = clean(ownValue(event, 'messageId'));
    const type = ownValue(event, 't') || ownValue(event, 'type') || ownValue(event, 'event');
    const status = statusFromEvent(clean(type, 40));
    if (!id || !status) return;
    const time = eventTime(ownValue(event, 'at'));
    const prev = best.get(id);
    if (!prev || time > prev.time || (time === prev.time && index >= prev.index)) {
      best.set(id, { status, time, index });
    }
  });
  return best;
}

function prepareMessage(row, moves) {
  if (!row || typeof row !== 'object') return null;
  const rawId = clean(ownValue(row, 'id'));
  const createdAt = clean(ownValue(row, 'createdAt'));
  const parsed = Date.parse(createdAt);
  const own = clean(ownValue(row, 'status'), 40);
  const moved = rawId ? moves.get(rawId) : undefined;
  return {
    id: copyText(ownValue(row, 'id')),
    createdAt: copyText(ownValue(row, 'createdAt')),
    createdMs: Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY,
    siteId: copyText(ownValue(row, 'siteId')),
    kind: copyText(ownValue(row, 'kind')),
    toMasked: copyText(ownValue(row, 'toMasked')),
    ref: copyText(ownValue(row, 'ref')),
    error: copyText(ownValue(row, 'error')),
    status: moved ? moved.status : (STATUS_SET.has(own) ? own : 'accepted'),
  };
}

function pageSizeOf(value) {
  let n;
  try {
    n = Math.floor(Number(value));
  } catch {
    return DEFAULT_PAGE_SIZE;
  }
  if (!Number.isFinite(n) || n < 1) return DEFAULT_PAGE_SIZE;
  return Math.min(n, MAX_PAGE_SIZE);
}

function pageOf(value, pages) {
  if (!(pages > 0)) return 1;
  let n;
  try {
    n = Math.floor(Number(value));
  } catch {
    return 1;
  }
  const page = Number.isFinite(n) && n >= 1 ? n : 1;
  return page > pages ? pages : page;
}

// null when no bound was given, NaN when one was given and cannot be read.
function timeBound(value) {
  if (value == null || value === '') return null;
  const parsed = Date.parse(clean(value));
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

function compareRows(a, b, sort, dir) {
  const sign = dir === 'asc' ? 1 : -1;
  if (sort === 'createdAt') {
    const aOk = Number.isFinite(a.createdMs);
    const bOk = Number.isFinite(b.createdMs);
    if (aOk !== bOk) return aOk ? -1 : 1;
  }
  let primary = 0;
  if (sort === 'createdAt') {
    if (a.createdMs !== b.createdMs) primary = a.createdMs < b.createdMs ? -1 : 1;
  } else {
    const left = a[sort];
    const right = b[sort];
    primary = left < right ? -1 : left > right ? 1 : 0;
  }
  if (primary === 0) primary = a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  return primary * sign;
}

function publicMessage(row) {
  return {
    id: row.id,
    createdAt: row.createdAt,
    siteId: row.siteId,
    kind: row.kind,
    toMasked: row.toMasked,
    status: row.status,
    error: row.error,
  };
}

/**
 * @param {{ messages?: object[], events?: object[], query?: object }} [input]
 * query: siteId, status, kind, from, to, search, sort, dir, page, pageSize.
 * page is 1-based and clamped. pageSize defaults to 25 and caps at 100.
 * An unreadable from or to fails closed: no rows, and a filterError note.
 * Unknown sort keys sort by createdAt descending. counts is the status tally
 * before the status filter (other filters still apply), not of the current page.
 */
function buildMessageTable(input) {
  const src = asObject(input);
  const query = asObject(ownValue(src, 'query'));
  const moves = latestMoves(ownValue(src, 'events'));
  const siteId = copyText(ownValue(query, 'siteId'));
  const kind = copyText(ownValue(query, 'kind'));
  const status = clean(ownValue(query, 'status'), 40);
  const needle = clean(ownValue(query, 'search'));
  const fromMs = timeBound(ownValue(query, 'from'));
  const toMs = timeBound(ownValue(query, 'to'));
  if (Number.isNaN(fromMs) || Number.isNaN(toMs)) {
    const bad = [Number.isNaN(fromMs) ? 'from' : '', Number.isNaN(toMs) ? 'to' : ''].filter(Boolean).join(', ');
    return { ...emptyMessageTable(), pageSize: pageSizeOf(ownValue(query, 'pageSize')), filterError: `unreadable date bound: ${bad}` };
  }
  const askedSort = clean(ownValue(query, 'sort'), 40).trim();
  const knownSort = SORT_KEYS.has(askedSort);
  const sort = knownSort ? askedSort : 'createdAt';
  const askedDir = asText(ownValue(query, 'dir')).trim().toLowerCase();
  const dir = knownSort && (askedDir === 'asc' || askedDir === 'desc') ? askedDir : 'desc';

  const matched = [];
  const counts = emptyCounts();
  for (const raw of asList(ownValue(src, 'messages'))) {
    const row = prepareMessage(raw, moves);
    if (!row) continue;
    if (siteId && row.siteId !== siteId) continue;
    if (kind && row.kind !== kind) continue;
    if ((fromMs != null || toMs != null) && !Number.isFinite(row.createdMs)) continue;
    if (fromMs != null && row.createdMs < fromMs) continue;
    if (toMs != null && row.createdMs > toMs) continue;
    if (needle && !row.toMasked.includes(needle) && !row.kind.includes(needle) && !row.ref.includes(needle) && !row.id.includes(needle)) continue;
    counts[row.status] += 1;
    if (status && row.status !== status) continue;
    matched.push(row);
  }

  matched.sort((a, b) => compareRows(a, b, sort, dir));
  const total = matched.length;
  const pageSize = pageSizeOf(ownValue(query, 'pageSize'));
  const pages = total === 0 ? 0 : Math.ceil(total / pageSize);
  const page = pageOf(ownValue(query, 'page'), pages);
  const start = (page - 1) * pageSize;
  return {
    rows: matched.slice(start, start + pageSize).map(publicMessage),
    total,
    page,
    pageSize,
    pages,
    counts,
  };
}

export function messageTable(input) {
  try {
    return buildMessageTable(input);
  } catch {
    return emptyMessageTable();
  }
}

function rateTenths(part, sent) {
  if (!(sent > 0) || !(part > 0)) return 0;
  return Math.min(Math.floor((part * 1000) / sent), 1000);
}

function bandCount(part, sent, watch, bad) {
  if (!(sent > 0) || !(part > 0)) return 'ok';
  if (part * 1000 >= bad * sent) return 'bad';
  if (part * 1000 >= watch * sent) return 'watch';
  return 'ok';
}

// Nothing sent but something bounced or complained is not "ok".
function bandSilent(bounced, complaints) {
  return bounced > 0 || complaints > 0 ? 'watch' : 'ok';
}

function worse(left, right) {
  if (left === 'bad' || right === 'bad') return 'bad';
  if (left === 'watch' || right === 'watch') return 'watch';
  return 'ok';
}

function healthFor(map, siteId) {
  if (!siteId || map == null || typeof map !== 'object') return null;
  const row = ownValue(map, siteId);
  return row && typeof row === 'object' && !Array.isArray(row) ? row : null;
}

function alertCounts(alerts) {
  const counts = new Map();
  for (const alert of asList(alerts)) {
    if (!alert || typeof alert !== 'object') continue;
    const siteId = clean(ownValue(alert, 'siteId'));
    if (!siteId) continue;
    counts.set(siteId, (counts.get(siteId) || 0) + 1);
  }
  return counts;
}

/**
 * @param {{ sites?: object[], healthBySite?: object, alerts?: object[] }} [input]
 * healthBySite values may be log counters ({ sent, delivered, bounced, complaints })
 * or health counts ({ sent, bounces, complaints }). A defined `bounced` wins over `bounces`.
 * Returns the rows in site order.
 */
function buildSiteTable(input) {
  const src = asObject(input);
  const counts = alertCounts(ownValue(src, 'alerts'));
  const rows = [];
  for (const site of asList(ownValue(src, 'sites'))) {
    if (!site || typeof site !== 'object') continue;
    let original = asText(ownValue(site, 'id'));
    if (!original) original = asText(ownValue(site, 'siteId'));
    const rawId = clean(original);
    const siteId = copyText(original);
    const found = healthFor(ownValue(src, 'healthBySite'), original);
    const health = found || {};
    const sent = whole(ownValue(health, 'sent'));
    const delivered = whole(ownValue(health, 'delivered'));
    const bouncedOwn = definedWhole(health, 'bounced');
    const bounced = bouncedOwn !== undefined ? bouncedOwn : whole(ownValue(health, 'bounces'));
    const complaints = whole(ownValue(health, 'complaints'));
    const bounceRate = rateTenths(bounced, sent);
    const complaintRate = rateTenths(complaints, sent);
    rows.push({
      siteId,
      sent,
      delivered,
      bounced,
      complaints,
      bounceRate,
      complaintRate,
      alertCount: rawId ? (counts.get(rawId) || 0) : 0,
      status: found === null
        ? 'unknown'
        : (sent > 0
          ? worse(bandCount(bounced, sent, BOUNCE_WATCH, BOUNCE_BAD), bandCount(complaints, sent, COMPLAINT_WATCH, COMPLAINT_BAD))
          : bandSilent(bounced, complaints)),
    });
  }
  return rows;
}

export function siteTable(input) {
  try {
    return buildSiteTable(input);
  } catch {
    return [];
  }
}

function isTrimSpace(code) {
  return code === 0x20 || code === 0xA0 || code === 0x1680 || code === 0xFEFF
    || (code >= 0x2000 && code <= 0x200A)
    || code === 0x202F || code === 0x205F || code === 0x3000;
}

function formulaLead(text) {
  let i = 0;
  while (i < text.length && isTrimSpace(text.charCodeAt(i))) i += 1;
  const ch = text.charAt(i);
  return ch === '=' || ch === '+' || ch === '-' || ch === '@' || ch === '\t' || ch === '\r' || ch === '\n';
}

function csvCell(value) {
  let text = maskWindow(asText(value), MAX_TEXT);
  let prefix = formulaLead(text);
  text = text.replace(CSV_CONTROLS, '');
  if (!prefix) prefix = formulaLead(text);
  text = maskEmails(text);
  text = prefix ? `'${cutCodePoints(text, MAX_TEXT - 1)}` : cutCodePoints(text, MAX_TEXT);
  if (QUOTE_CELL.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

/** Header plus up to 5000 rows. columns is the allow-list, in order. Other fields are ignored. */
function buildCsv(rows, columns) {
  const list = asList(rows).slice(0, MAX_CSV_ROWS);
  const cols = asList(columns).slice(0, MAX_CSV_COLUMNS).map((col) => asText(col));
  if (cols.length === 0) return '\r\n';
  const lines = [cols.map((col) => csvCell(col)).join(',')];
  for (const row of list) {
    lines.push(cols.map((col) => csvCell(ownValue(row, col))).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

export function csvForTable(rows, columns) {
  try {
    return buildCsv(rows, columns);
  } catch {
    return '\r\n';
  }
}
