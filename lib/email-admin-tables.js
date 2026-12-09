/**
 * Rows for the superadmin e-mail tables. Pure functions: nothing is read or written here.
 *
 * messageTable pages, filters and sorts send rows. A provider event changes status only when it
 * reports delivery, a bounce (hard, soft or invalid), a block, or a complaint (spam). The latest
 * of those wins. Opens, clicks, unsubscribes, deferrals and error events leave the status as it was.
 * Search is a substring of toMasked, kind, ref and id. A hash or a plain address is never read.
 *
 * siteTable returns one row per site. Rates are integers in tenths of a percent (2% is 20, 0.1% is 1)
 * and 0 when nothing was sent. Status is the worse of the two rates, on these fixed lines:
 * bounce 2% watch / 5% bad (20 / 50), complaints 0.1% watch / 0.3% bad (1 / 3).
 * Health settings carried on a count object are not used.
 *
 * csvForTable writes RFC 4180 CSV (CRLF, header, quoted commas, quotes and newlines), at most 5000
 * data rows. A cell whose text starts with = + - or @ is prefixed with an apostrophe.
 * Strings copied onto a row are at most 200 characters, with control characters removed.
 * CSV cells keep CR and LF so they can be quoted, and drop every other control character.
 */

const MAX_TEXT = 200;
const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 25;
const MAX_CSV_ROWS = 5000;
const MAX_COUNT = 1e12;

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
const CSV_CONTROLS = /[\u0000-\u0009\u000B\u000C\u000E-\u001F\u007F]/g;
const FORMULA = /^[=+\-@]/;
const QUOTE_CELL = /[",\r\n]/;

function clean(value, max = MAX_TEXT) {
  return String(value ?? '').replace(CONTROLS, '').slice(0, max);
}

function whole(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.floor(n), MAX_COUNT);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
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
    const id = clean(event.messageId);
    const status = statusFromEvent(clean(event.t || event.type || event.event, 40));
    if (!id || !status) return;
    const time = eventTime(event.at);
    const prev = best.get(id);
    if (!prev || time > prev.time || (time === prev.time && index >= prev.index)) {
      best.set(id, { status, time, index });
    }
  });
  return best;
}

function prepareMessage(row, moves) {
  if (!row || typeof row !== 'object') return null;
  const id = clean(row.id);
  const createdAt = clean(row.createdAt);
  const parsed = Date.parse(createdAt);
  const own = clean(row.status, 40);
  const moved = id ? moves.get(id) : undefined;
  return {
    id,
    createdAt,
    createdMs: Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY,
    siteId: clean(row.siteId),
    kind: clean(row.kind),
    toMasked: clean(row.toMasked),
    ref: clean(row.ref),
    error: clean(row.error),
    status: moved ? moved.status : (STATUS_SET.has(own) ? own : 'accepted'),
  };
}

function pageSizeOf(value) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n < 1) return DEFAULT_PAGE_SIZE;
  return Math.min(n, MAX_PAGE_SIZE);
}

function pageOf(value, pages) {
  if (!(pages > 0)) return 1;
  const n = Math.floor(Number(value));
  const page = Number.isFinite(n) && n >= 1 ? n : 1;
  return page > pages ? pages : page;
}

function timeBound(value) {
  if (value == null || value === '') return null;
  const parsed = Date.parse(clean(value));
  return Number.isFinite(parsed) ? parsed : null;
}

function compareRows(a, b, sort, dir) {
  const sign = dir === 'asc' ? 1 : -1;
  let primary = 0;
  if (sort === 'createdAt') {
    primary = a.createdMs - b.createdMs;
    if (!Number.isFinite(primary)) primary = 0;
  } else {
    primary = a[sort] < b[sort] ? -1 : a[sort] > b[sort] ? 1 : 0;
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
 * Unknown sort keys sort by createdAt descending. counts is the status tally of the
 * filtered rows (the same set as total), not of the current page.
 */
export function messageTable(input) {
  const src = asObject(input);
  const query = asObject(src.query);
  const moves = latestMoves(src.events);
  const siteId = clean(query.siteId);
  const kind = clean(query.kind);
  const status = clean(query.status, 40);
  const needle = clean(query.search);
  const fromMs = timeBound(query.from);
  const toMs = timeBound(query.to);
  const askedSort = clean(query.sort, 40).trim();
  const knownSort = SORT_KEYS.has(askedSort);
  const sort = knownSort ? askedSort : 'createdAt';
  const askedDir = String(query.dir ?? '').trim().toLowerCase();
  const dir = knownSort && (askedDir === 'asc' || askedDir === 'desc') ? askedDir : 'desc';

  const matched = [];
  const counts = emptyCounts();
  for (const raw of asList(src.messages)) {
    const row = prepareMessage(raw, moves);
    if (!row) continue;
    if (siteId && row.siteId !== siteId) continue;
    if (kind && row.kind !== kind) continue;
    if (fromMs != null && row.createdMs < fromMs) continue;
    if (toMs != null && row.createdMs > toMs) continue;
    if (needle && !row.toMasked.includes(needle) && !row.kind.includes(needle) && !row.ref.includes(needle) && !row.id.includes(needle)) continue;
    if (status && row.status !== status) continue;
    counts[row.status] += 1;
    matched.push(row);
  }

  matched.sort((a, b) => compareRows(a, b, sort, dir));
  const total = matched.length;
  const pageSize = pageSizeOf(query.pageSize);
  const pages = total === 0 ? 0 : Math.ceil(total / pageSize);
  const page = pageOf(query.page, pages);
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

function rateTenths(part, sent) {
  if (!(sent > 0)) return 0;
  return Math.round((part * 1000) / sent);
}

function band(rate, watch, bad) {
  if (rate >= bad) return 'bad';
  if (rate >= watch) return 'watch';
  return 'ok';
}

function worse(left, right) {
  if (left === 'bad' || right === 'bad') return 'bad';
  if (left === 'watch' || right === 'watch') return 'watch';
  return 'ok';
}

function healthFor(map, siteId) {
  if (!siteId || !map || typeof map !== 'object') return {};
  if (!hasOwn(map, siteId)) return {};
  const row = map[siteId];
  return row && typeof row === 'object' && !Array.isArray(row) ? row : {};
}

function alertCounts(alerts) {
  const counts = new Map();
  for (const alert of asList(alerts)) {
    if (!alert || typeof alert !== 'object') continue;
    const siteId = clean(alert.siteId);
    if (!siteId) continue;
    counts.set(siteId, (counts.get(siteId) || 0) + 1);
  }
  return counts;
}

/**
 * @param {{ sites?: object[], healthBySite?: object, alerts?: object[] }} [input]
 * healthBySite values may be log counters ({ sent, delivered, bounced, complaints })
 * or health counts ({ sent, bounces, complaints }). `bounced` wins when both are present.
 * Returns the rows in site order.
 */
export function siteTable(input) {
  const src = asObject(input);
  const counts = alertCounts(src.alerts);
  const rows = [];
  for (const site of asList(src.sites)) {
    if (!site || typeof site !== 'object') continue;
    const siteId = clean(site.id ?? site.siteId ?? '');
    const health = healthFor(src.healthBySite, siteId);
    const sent = whole(health.sent);
    const delivered = whole(health.delivered);
    const bounced = hasOwn(health, 'bounced') ? whole(health.bounced) : whole(health.bounces);
    const complaints = whole(health.complaints);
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
      alertCount: siteId ? (counts.get(siteId) || 0) : 0,
      status: worse(band(bounceRate, BOUNCE_WATCH, BOUNCE_BAD), band(complaintRate, COMPLAINT_WATCH, COMPLAINT_BAD)),
    });
  }
  return rows;
}

function csvText(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

function csvCell(value) {
  let text = csvText(value).replace(CSV_CONTROLS, '').slice(0, MAX_TEXT);
  if (FORMULA.test(text)) text = `'${text}`;
  if (QUOTE_CELL.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

/** Header plus up to 5000 rows. columns are the field names, in order. */
export function csvForTable(rows, columns) {
  const list = asList(rows).slice(0, MAX_CSV_ROWS);
  const cols = asList(columns);
  const lines = [cols.map((col) => csvCell(col == null ? '' : String(col))).join(',')];
  for (const row of list) {
    const record = row && typeof row === 'object' ? row : {};
    lines.push(cols.map((col) => csvCell(record[col])).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}
