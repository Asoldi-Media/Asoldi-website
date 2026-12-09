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

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parseTime(value) {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value.trim());
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function daysOr(value, fallback) {
  if (value === undefined) return fallback;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

function plain(value, max = 200) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, max);
}

function stateOf(client, nowMs) {
  try {
    return lifecycleState(client, { now: nowMs, settings: STATE_SETTINGS }).state;
  } catch {
    return '';
  }
}

function indexClients(clients) {
  const map = new Map();
  for (const client of Array.isArray(clients) ? clients : []) {
    if (!isPlainObject(client)) continue;
    const id = typeof client.id === 'string' ? client.id.trim().slice(0, 200) : '';
    if (!id) continue;
    const test = client.isTest === true;
    const prev = map.get(id);
    if (!prev) map.set(id, { client, test });
    else if (test) map.set(id, { client, test: true });
  }
  return map;
}

function countsOf(events) {
  const tally = new Map();
  for (const event of events) tally.set(event.event, (tally.get(event.event) || 0) + 1);
  const counts = {};
  for (const key of [...tally.keys()].sort()) counts[key] = tally.get(key);
  return counts;
}

function summarizeClient(clientId, group, client, nowMs) {
  const sorted = group.slice().sort((a, b) => a.atMs - b.atMs || a.index - b.index);
  const events = sorted.map((row) => ({ event: row.event, at: row.at, serviceEndsAt: row.serviceEndsAt }));
  const unexpected = [];
  if (!client) unexpected.push({ code: 'unknown-client', detail: clientId });
  const state = client ? stateOf(client, nowMs) : '';
  const lastMs = new Map();
  const failureMs = [];
  for (const row of sorted) {
    if (!KNOWN_EVENTS.has(row.event)) unexpected.push({ code: 'unknown-event', detail: `${row.event} ${row.at}`.trim() });
    const prev = lastMs.get(row.event);
    if (prev !== undefined && row.atMs - prev <= TEN_MIN_MS) {
      unexpected.push({ code: 'duplicate-event', detail: `${row.event} ${new Date(prev).toISOString()} ${row.at}`.trim() });
    }
    lastMs.set(row.event, row.atMs);
    if (row.event === 'payment-recovered' && !failureMs.some((at) => at < row.atMs)) {
      unexpected.push({ code: 'recovered-without-failure', detail: row.at });
    }
    if (row.event === 'payment-failed') failureMs.push(row.atMs);
    if (row.event === 'subscription-ended' && client && state === 'active' && row.endMs !== null && row.endMs < nowMs) {
      unexpected.push({ code: 'end-before-now-but-active', detail: row.serviceEndsAt });
    }
  }
  return {
    clientId,
    firstAt: events[0].at,
    lastAt: events[events.length - 1].at,
    events,
    counts: countsOf(events),
    expected: unexpected.length === 0,
    unexpected,
  };
}

function classifyRow(row) {
  if (!isPlainObject(row)) return { kind: 'skip' };
  if (row.kind !== KIND) return { kind: 'ignore' };
  const clientId = typeof row.clientId === 'string' ? row.clientId.trim().slice(0, 200) : '';
  const atMs = parseTime(row.at);
  if (!clientId || atMs === null) return { kind: 'skip' };
  const event = typeof row.event === 'string' ? row.event.trim().slice(0, 80) : '';
  const endMs = parseTime(row.serviceEndsAt);
  return {
    kind: 'keep',
    clientId,
    atMs,
    at: new Date(atMs).toISOString(),
    event,
    endMs,
    serviceEndsAt: endMs === null ? '' : new Date(endMs).toISOString(),
  };
}

/**
 * Per client, what shadow rows in the window recorded and what looks wrong.
 * Test clients (isTest true) are listed on testClients and left out of clients.
 * Malformed rows increment skipped. Another kind, or a row older than the window, is left out.
 */
export function summarizeShadow(input) {
  const source = isPlainObject(input) ? input : {};
  const nowMs = parseTime(source.now) ?? Date.now();
  const sinceDays = daysOr(source.sinceDays, 30);
  const sinceMs = nowMs - sinceDays * DAY_MS;
  const list = Array.isArray(source.rows) ? source.rows : [];
  const known = indexClients(source.clients);
  let skipped = 0;
  const kept = [];
  list.forEach((row, index) => {
    const parsed = classifyRow(row);
    if (parsed.kind === 'skip') skipped += 1;
    else if (parsed.kind === 'keep' && parsed.atMs >= sinceMs) kept.push({ ...parsed, index });
  });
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
    now: new Date(nowMs).toISOString(),
    since: new Date(sinceMs).toISOString(),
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
  const times = [];
  for (const client of clients) {
    const first = parseTime(client?.firstAt);
    const last = parseTime(client?.lastAt);
    if (first !== null) times.push(first);
    if (last !== null) times.push(last);
  }
  if (!times.length) return null;
  return { span: Math.max(...times) - Math.min(...times) };
}

// subscription-resumed is the row written when a payment also lifts a cancellation, and that path clears a failed payment.
function paymentOpen(client) {
  const events = (Array.isArray(client?.events) ? client.events : [])
    .map((event, index) => ({
      name: typeof event?.event === 'string' ? event.event : '',
      at: parseTime(event?.at),
      index,
    }))
    .filter((event) => event.at !== null)
    .sort((a, b) => a.at - b.at || a.index - b.index);
  let openAt = null;
  for (const event of events) {
    if (event.name === 'payment-failed') openAt = event.at;
    else if ((event.name === 'payment-recovered' || event.name === 'subscription-resumed') && openAt !== null && event.at > openAt) openAt = null;
  }
  return openAt !== null;
}

/**
 * ok only when the counted shadow rows span at least minDays, nothing unexpected was recorded,
 * and no counted client still has an open payment failure. Test clients are not counted.
 */
export function readyForAuto(summary, options = {}) {
  const minDays = daysOr(isPlainObject(options) ? options.minDays : undefined, 14);
  const clients = (Array.isArray(summary?.clients) ? summary.clients : []).filter(isPlainObject);
  const reasons = [];
  const bounds = timeBounds(clients);
  if (!bounds || bounds.span < minDays * DAY_MS) reasons.push(`tidsrommet er kortere enn ${minDays} dager`);
  const unexpected = clients.reduce((sum, client) => sum + (Array.isArray(client.unexpected) ? client.unexpected.length : 0), 0);
  if (unexpected === 1) reasons.push('1 uventet funn');
  else if (unexpected > 1) reasons.push(`${unexpected} uventede funn`);
  const unresolved = clients.filter(paymentOpen).map((client) => plain(client.clientId, 200)).filter(Boolean);
  if (unresolved.length) reasons.push(`uløst betalingsfeil hos ${unresolved.join(', ')}`);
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
  return `${plain(client.clientId, 200)}: ${plain(client.firstAt, 40)} til ${plain(client.lastAt, 40)}; ${counts}; ${unexpected}.`;
}

/**
 * Norwegian bokmål, at most 40 lines, client ids only. The last line is "Klar." or "Ikke klar:"
 * followed by the reasons from readyForAuto.
 */
export function shadowReportNb(summary) {
  const box = isPlainObject(summary) ? summary : {};
  const ready = readyForAuto(box);
  const clients = (Array.isArray(box.clients) ? box.clients : []).filter(isPlainObject).slice().sort(byClientId);
  const tests = (Array.isArray(box.testClients) ? box.testClients : []).filter(isPlainObject).slice().sort(byClientId);
  const sinceDays = daysOr(box.sinceDays, 30);
  const skipped = Number.isFinite(Number(box.skipped)) ? Number(box.skipped) : 0;
  const bounds = timeBounds(clients);
  const testIds = tests.map((client) => plain(client.clientId, 200)).filter(Boolean).join(', ');
  const head = [
    `Livsløp i skygge, siste ${sinceDays} dager (${plain(box.since, 40)} til ${plain(box.now, 40)}).`,
    `Rader hoppet over: ${skipped}.`,
    `Kunder: ${clients.length}. Testkunder holdt utenfor: ${testIds || 'ingen'}.`,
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
  const lines = [...head, ...shown];
  if (more > 0) lines.push(`Og ${more} kunder til.`);
  lines.push(verdict);
  if (lines.length > MAX_LINES) return [...lines.slice(0, MAX_LINES - 1), verdict].join('\n');
  return lines.join('\n');
}
