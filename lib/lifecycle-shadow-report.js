// Review of lifecycle shadow rows (delivery audit kind lifecycle-shadow).
// Given the rows and the client records, summarises what shadow mode recorded so a person
// can judge it before that behaviour is switched to automatic. Pure: no reads, no writes.
import { lifecycleState } from './delivery-lifecycle.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const TEN_MIN_MS = 10 * 60 * 1000;
const KIND = 'lifecycle-shadow';
const KNOWN_EVENTS = new Set(['subscription-ended', 'payment-failed', 'payment-recovered', 'subscription-resumed']);
const STATE_SETTINGS = { lifecycle: { paymentGraceDays: 14 } };
const MAX_LINES = 40;
const MAX_LINE = 200;
const MAX_REPORT_BYTES = 8 * 1024;
const MAX_IDS = 5;
const MAX_TIME_MS = 8.64e15;
const MAX_SINCE_DAYS = 3650;

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// A date-time with no zone is UTC. The host zone must not move it.
const UNZONED_DATE_TIME = /^(\d{4}-\d{2}-\d{2})[Tt ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/;

function parseTimeString(text) {
  const match = UNZONED_DATE_TIME.exec(text);
  if (!match) return Date.parse(text);
  const clock = match[2].length === 5 ? `${match[2]}:00` : match[2];
  return Date.parse(`${match[1]}T${clock}Z`);
}

function parseTime(value) {
  let ms = null;
  if (value instanceof Date) ms = value.getTime();
  else if (typeof value === 'number') ms = value;
  else if (typeof value === 'string' && value.trim()) ms = parseTimeString(value.trim());
  else return null;
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_TIME_MS) return null;
  return ms;
}

function isoAt(ms) {
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_TIME_MS) return '';
  try {
    return new Date(ms).toISOString();
  } catch {
    return '';
  }
}

// null and '' are missing, same as undefined. Zero and other non-positive values are not a span.
function daysOr(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return fallback;
  return number;
}

function sinceDaysOf(value) {
  const days = daysOr(value, 30);
  if (days < 1) return 1;
  if (days > MAX_SINCE_DAYS) return MAX_SINCE_DAYS;
  return days;
}

// Every control character, the C1 range and the two Unicode line separators.
const CONTROL_RUN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

function plain(value, max = MAX_LINE) {
  const text = String(value ?? '').replace(CONTROL_RUN, ' ').trim();
  if (!text) return '';
  if (text.includes('@')) return 'skjult';
  return text.slice(0, max);
}

function readState(client, nowMs) {
  try {
    const read = lifecycleState(client, { now: nowMs, settings: STATE_SETTINGS });
    if (!read || typeof read.state !== 'string') return null;
    return read.state;
  } catch {
    return null;
  }
}

function indexClients(clients) {
  const map = new Map();
  for (const client of Array.isArray(clients) ? clients : []) {
    try {
      if (!isPlainObject(client)) continue;
      const id = typeof client.id === 'string' ? client.id.trim().slice(0, 200) : '';
      if (!id) continue;
      const test = client.isTest === true;
      const prev = map.get(id);
      if (!prev) map.set(id, { client, test });
      else if (test) map.set(id, { client, test: true });
    } catch {
      // A record that throws while it is read is simply not indexed.
    }
  }
  return map;
}

function countsOf(events) {
  const tally = new Map();
  for (const event of events) tally.set(event.event, (tally.get(event.event) || 0) + 1);
  const counts = Object.create(null);
  for (const key of [...tally.keys()].sort()) counts[key] = tally.get(key);
  return counts;
}

function compareWhen(a, b) {
  const am = a.atMs ?? a.at;
  const bm = b.atMs ?? b.at;
  if (am !== bm) return am < bm ? -1 : 1;
  const an = a.event ?? a.name ?? '';
  const bn = b.event ?? b.name ?? '';
  if (an !== bn) return an < bn ? -1 : 1;
  const as = a.serviceEndsAt || '';
  const bs = b.serviceEndsAt || '';
  if (as !== bs) return as < bs ? -1 : 1;
  return 0;
}

function summarizeClient(clientId, group, client, nowMs) {
  const sorted = group.slice().sort(compareWhen);
  const readable = sorted.filter((row) => !row.unreadableEnd);
  const events = readable.map((row) => ({ event: row.event, at: row.at, serviceEndsAt: row.serviceEndsAt }));
  const unexpected = [];
  let state = '';
  if (!client) unexpected.push({ code: 'unknown-client', detail: clientId });
  else {
    const read = readState(client, nowMs);
    if (read === null) unexpected.push({ code: 'state-unreadable' });
    else state = read;
  }
  let latestResume = null;
  for (const row of readable) {
    if (row.event === 'subscription-resumed' && row.atMs <= nowMs) latestResume = row.atMs;
  }
  const lastMs = new Map();
  const failureMs = [];
  for (const row of sorted) {
    if (row.unreadableEnd) {
      unexpected.push({ code: 'unreadable-service-end', detail: plain(row.endDetail, 160) });
      continue;
    }
    if (row.atMs > nowMs) unexpected.push({ code: 'future-dated', detail: row.at });
    if (!KNOWN_EVENTS.has(row.event)) unexpected.push({ code: 'unknown-event', detail: `${row.event} ${row.at}`.trim() });
    const prev = lastMs.get(row.event);
    if (prev !== undefined && row.atMs - prev <= TEN_MIN_MS) {
      unexpected.push({ code: 'duplicate-event', detail: `${row.event} ${isoAt(prev)} ${row.at}`.trim() });
    }
    lastMs.set(row.event, row.atMs);
    if (row.event === 'payment-recovered' && !failureMs.some((at) => at < row.atMs)) {
      unexpected.push({ code: 'recovered-without-failure', detail: row.at });
    }
    if (row.event === 'payment-failed') failureMs.push(row.atMs);
    const resumedAfter = latestResume !== null && latestResume >= row.atMs;
    if (row.event === 'subscription-ended' && client && state === 'active' && row.endMs !== null && row.endMs < nowMs && !resumedAfter) {
      unexpected.push({ code: 'end-before-now-but-active', detail: row.serviceEndsAt });
    }
  }
  const dated = readable.filter((row) => row.atMs <= nowMs);
  return {
    clientId,
    firstAt: dated.length ? dated[0].at : '',
    lastAt: dated.length ? dated[dated.length - 1].at : '',
    events,
    counts: countsOf(events),
    expected: unexpected.length === 0,
    unexpected,
  };
}

// A short, safe description of a service end that could not be read. Never calls into the value.
function unreadableDetail(value) {
  const kind = typeof value;
  let text;
  if (kind === 'string') text = value;
  else if (kind === 'number' || kind === 'boolean' || kind === 'bigint') text = String(value);
  else if (value instanceof Date) text = 'ugyldig dato';
  else text = kind === 'object' ? 'objekt' : kind;
  return text.replace(CONTROL_RUN, ' ').trim().slice(0, 160);
}

function classifyRow(row) {
  if (!isPlainObject(row)) return { kind: 'skip' };
  if (row.kind !== KIND) return { kind: 'ignore' };
  const clientId = typeof row.clientId === 'string' ? row.clientId.trim().slice(0, 200) : '';
  const atMs = parseTime(row.at);
  if (!clientId || atMs === null) return { kind: 'skip' };
  const event = typeof row.event === 'string' ? row.event.trim().slice(0, 80) : '';
  const rawEnd = row.serviceEndsAt;
  const endMs = parseTime(rawEnd);
  // A present service end that cannot be read is not stored as an empty end.
  // Missing is undefined, null, or a blank string. Anything else present must parse.
  const blankEnd = rawEnd === undefined || rawEnd === null || (typeof rawEnd === 'string' && !rawEnd.trim());
  if (!blankEnd && endMs === null) {
    const parsed = {
      clientId,
      atMs,
      at: isoAt(atMs),
      event,
      endDetail: unreadableDetail(rawEnd),
    };
    if (event === 'subscription-ended') return { kind: 'bad-end', unreadableEnd: true, ...parsed };
    return { kind: 'skip' };
  }
  return {
    kind: 'keep',
    clientId,
    atMs,
    at: isoAt(atMs),
    event,
    endMs,
    serviceEndsAt: endMs === null ? '' : isoAt(endMs),
  };
}

function unplacedSummary(list, sinceDays) {
  let skipped = 0;
  for (const row of list) {
    let parsed;
    try {
      parsed = classifyRow(row);
    } catch {
      skipped += 1;
      continue;
    }
    if (parsed.kind !== 'ignore') skipped += 1;
  }
  return { now: '', since: '', sinceDays, skipped, clients: [], testClients: [] };
}

/**
 * Per client, what shadow rows in the window recorded and what looks wrong.
 * Test clients (isTest true) are listed on testClients and left out of clients.
 * Malformed rows increment skipped. A present service end that cannot be read counts as skipped,
 * and an ended row with that value is also reported as unreadable-service-end.
 * Another kind, or a row older than the window, is left out.
 * Rows after now stay on the client as future-dated and do not extend the span.
 * A missing or out-of-range now yields an empty summary; the clock is not read.
 */
export function summarizeShadow(input) {
  const source = isPlainObject(input) ? input : {};
  const sinceDays = sinceDaysOf(source.sinceDays);
  const nowMs = parseTime(source.now);
  const list = Array.isArray(source.rows) ? source.rows : [];
  if (nowMs === null) return unplacedSummary(list, sinceDays);
  const sinceMs = Math.max(nowMs - sinceDays * DAY_MS, -MAX_TIME_MS);
  const known = indexClients(source.clients);
  let skipped = 0;
  const kept = [];
  for (const row of list) {
    let parsed;
    try {
      parsed = classifyRow(row);
    } catch {
      skipped += 1;
      continue;
    }
    if (parsed.kind === 'skip' || parsed.kind === 'bad-end') skipped += 1;
    if ((parsed.kind === 'keep' || parsed.kind === 'bad-end') && parsed.atMs >= sinceMs) kept.push(parsed);
  }
  const groups = new Map();
  for (const row of kept) {
    if (!groups.has(row.clientId)) groups.set(row.clientId, []);
    groups.get(row.clientId).push(row);
  }
  const clients = [];
  const testClients = [];
  for (const [clientId, group] of groups) {
    const match = known.get(clientId);
    const summary = summarizeClient(clientId, group, match?.client, nowMs);
    (match?.test ? testClients : clients).push(summary);
  }
  clients.sort(byClientId);
  testClients.sort(byClientId);
  return {
    now: isoAt(nowMs),
    since: isoAt(sinceMs),
    sinceDays,
    skipped,
    clients,
    testClients,
  };
}

function byClientId(a, b) {
  if (a.clientId === b.clientId) return 0;
  return a.clientId < b.clientId ? -1 : 1;
}

function timeBounds(clients) {
  // Spreading the times into Math.min throws once the list is large.
  let min = null;
  let max = null;
  for (const client of Array.isArray(clients) ? clients : []) {
    for (const value of [client?.firstAt, client?.lastAt]) {
      const ms = parseTime(value);
      if (ms === null) continue;
      if (min === null || ms < min) min = ms;
      if (max === null || ms > max) max = ms;
    }
  }
  if (min === null) return null;
  return { span: max - min };
}

// subscription-resumed is the row written when a payment also lifts a cancellation, and that path clears a failed payment.
function paymentOpen(client) {
  try {
    const events = (Array.isArray(client?.events) ? client.events : [])
      .map((event) => ({
        name: typeof event?.event === 'string' ? event.event : '',
        at: parseTime(event?.at),
      }))
      .filter((event) => event.at !== null)
      .sort(compareWhen);
    let openAt = null;
    for (const event of events) {
      if (event.name === 'payment-failed') openAt = event.at;
      else if ((event.name === 'payment-recovered' || event.name === 'subscription-resumed') && openAt !== null && event.at > openAt) openAt = null;
    }
    return openAt !== null;
  } catch {
    return true;
  }
}

function skippedCount(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  return Math.trunc(number);
}

// The id list for one report line, at most `budget` characters. The count after "og" is the number of
// ids left out, so it stays right whatever the ids' length. One id that is too long alone is cut with an
// ellipsis and counts as shown.
function joinIds(ids, budget = MAX_LINE) {
  const clean = [];
  for (const id of ids) {
    const text = plain(id, MAX_LINE);
    if (text) clean.push(text);
  }
  const total = clean.length;
  if (!total) return '';
  const tailFor = (shown) => (shown < total ? ` og ${total - shown} til` : '');
  for (let shown = Math.min(total, MAX_IDS); shown >= 1; shown -= 1) {
    const text = clean.slice(0, shown).join(', ') + tailFor(shown);
    if (text.length <= budget) return text;
  }
  const tail = tailFor(1);
  const room = Math.max(2, budget - tail.length);
  return `${clean[0].slice(0, room - 1)}\u2026${tail}`;
}

function listBudget(prefix, suffix) {
  return Math.max(30, MAX_LINE - prefix.length - suffix.length);
}

/**
 * ok only when the counted rows span at least minDays, nothing unexpected or skipped was recorded,
 * and no counted client still has an open payment failure. Test clients are not counted.
 */
export function readyForAuto(summary, options = {}) {
  const minDays = daysOr(isPlainObject(options) ? options.minDays : undefined, 14);
  const box = isPlainObject(summary) ? summary : {};
  const clients = (Array.isArray(box.clients) ? box.clients : []).filter(isPlainObject);
  const reasons = [];
  const bounds = timeBounds(clients);
  if (!bounds || bounds.span < minDays * DAY_MS) reasons.push(`tidsrommet er kortere enn ${minDays} dager`);
  const unexpected = clients.reduce((sum, client) => sum + (Array.isArray(client.unexpected) ? client.unexpected.length : 0), 0);
  if (unexpected === 1) reasons.push('1 uventet funn');
  else if (unexpected > 1) reasons.push(`${unexpected} uventede funn`);
  const skipped = skippedCount(box.skipped);
  if (skipped === 1) reasons.push('1 rad kunne ikke leses');
  else if (skipped > 1) reasons.push(`${skipped} rader kunne ikke leses`);
  const unresolved = clients
    .filter(paymentOpen)
    .map((client) => String(client.clientId ?? ''))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const lead = 'uløst betalingsfeil hos ';
  // The reasons share one report line: "Ikke klar: " first and a full stop last.
  const room = listBudget(`Ikke klar: ${reasons.map((reason) => `${reason}; `).join('')}${lead}`, '.');
  const listed = joinIds(unresolved, room);
  if (listed) reasons.push(`${lead}${listed}`);
  return { ok: reasons.length === 0, reasons };
}

function clientLine(client) {
  const counts = Object.entries(isPlainObject(client.counts) ? client.counts : {})
    .filter(([, count]) => count)
    .map(([event, count]) => `${plain(event, 80)} ${count}`)
    .join(', ') || 'ingen';
  const findings = Array.isArray(client.unexpected) ? client.unexpected.filter(isPlainObject) : [];
  const unexpected = findings.length
    ? findings.map((item) => {
      const detail = plain(item.detail, 160);
      return detail ? `${plain(item.code, 80)} (${detail})` : plain(item.code, 80);
    }).join('; ')
    : 'som forventet';
  return `${plain(client.clientId, MAX_LINE)}: ${plain(client.firstAt, 40)} til ${plain(client.lastAt, 40)}; ${counts}; ${unexpected}.`;
}

// The id lists are sized to the line before this runs, so a long line here is only cut at the limit.
// Cutting an id list after the fact would leave a wrong "og N til" count.
function clipLine(line) {
  const text = String(line ?? '');
  return text.length <= MAX_LINE ? text : text.slice(0, MAX_LINE);
}

function clipBytes(text) {
  if (Buffer.byteLength(text) <= MAX_REPORT_BYTES) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (Buffer.byteLength(text.slice(0, mid)) <= MAX_REPORT_BYTES) low = mid;
    else high = mid - 1;
  }
  return text.slice(0, low);
}

/**
 * Norwegian bokmål, at most 40 lines, client ids only. Each line is at most 200 characters
 * and the whole text at most 8 KB. The last line is "Klar." or "Ikke klar:" followed by
 * the reasons from readyForAuto.
 */
export function shadowReportNb(summary) {
  const box = isPlainObject(summary) ? summary : {};
  const ready = readyForAuto(box);
  const clients = (Array.isArray(box.clients) ? box.clients : []).filter(isPlainObject).slice().sort(byClientId);
  const tests = (Array.isArray(box.testClients) ? box.testClients : []).filter(isPlainObject).slice().sort(byClientId);
  const sinceDays = sinceDaysOf(box.sinceDays);
  const skipped = skippedCount(box.skipped);
  const bounds = timeBounds(clients);
  const testLead = `Kunder: ${clients.length}. Testkunder holdt utenfor: `;
  const testIds = joinIds(tests.map((client) => client.clientId), listBudget(testLead, '.'));
  const head = [
    `Livssyklus i skyggemodus, siste ${sinceDays} dager (${plain(box.since, 40)} til ${plain(box.now, 40)}).`,
    `Rader hoppet over: ${skipped}.`,
    `${testLead}${testIds || 'ingen'}.`,
    `Tidsrom: ${bounds ? Math.floor(bounds.span / DAY_MS) : 0} dager.`,
  ];
  const verdict = ready.ok ? 'Klar.' : `Ikke klar: ${ready.reasons.join('; ')}.`;
  const body = clients.map(clientLine);
  const room = MAX_LINES - head.length - 1;
  let shown = body;
  let more = 0;
  if (body.length > room) {
    shown = body.slice(0, Math.max(0, room - 1));
    more = body.length - shown.length;
  }
  let lines = [...head, ...shown];
  if (more > 0) lines.push(`Og ${more} kunder til.`);
  lines.push(verdict);
  if (lines.length > MAX_LINES) lines = [...lines.slice(0, MAX_LINES - 1), verdict];
  return clipBytes(lines.map(clipLine).join('\n'));
}
