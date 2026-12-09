/**
 * Rows for the outbox list, and the split of drafts into passed, waiting and blocked.
 * The caller supplies the entries and the drafts. Nothing is read or written here.
 */
import { lintEmailClaims } from './email-claims.js';
import { isTransactionalKind } from './email-relay.js';

// Same id shape as an outbox index line. Kept here so this file does not load the outbox writer.
const ID_RE = /^\d{8}T\d{6}Z-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const PAGE_SIZE_DEFAULT = 25;
const PAGE_SIZE_MAX = 100;
const SUBJECT_CAP = 120;
const TERM_CAP = 10;

function entryMs(entry) {
  if (!entry || typeof entry !== 'object') return NaN;
  const at = entry.at;
  if (at instanceof Date) {
    const ms = at.getTime();
    return Number.isNaN(ms) ? NaN : ms;
  }
  if (typeof at === 'number') return Number.isFinite(at) ? at : NaN;
  if (typeof at !== 'string' || !at.trim()) return NaN;
  const ms = Date.parse(at);
  return Number.isNaN(ms) ? NaN : ms;
}

function usable(entry) {
  if (!entry || typeof entry !== 'object') return false;
  return ID_RE.test(String(entry.id ?? '').trim()) && !Number.isNaN(entryMs(entry));
}

function addressList(value) {
  if (value === false || value === null || value === undefined) return [];
  const list = Array.isArray(value) ? value : String(value).split(/[,;]/);
  const out = [];
  for (const item of list) {
    const raw = String(item && typeof item === 'object' ? item.address || '' : item).trim();
    const open = raw.lastIndexOf('<');
    const close = raw.lastIndexOf('>');
    const address = open >= 0 && close > open ? raw.slice(open + 1, close).trim() : raw;
    if (address) out.push(address);
  }
  return out;
}

function maskRecipient(address) {
  const at = address.lastIndexOf('@');
  if (at <= 0 || at === address.length - 1) return '';
  return `${address[0]}***@${address.slice(at + 1)}`;
}

function sizeKb(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round((n / 1024) * 10) / 10;
}

function toRow(entry) {
  const people = addressList(entry.to).concat(addressList(entry.bcc));
  const ms = entryMs(entry);
  return {
    id: String(entry.id).trim(),
    at: typeof entry.at === 'string' ? entry.at : new Date(ms).toISOString(),
    channel: entry.channel == null ? '' : String(entry.channel),
    transport: entry.transport == null ? '' : String(entry.transport),
    subject: String(entry.subject ?? '').slice(0, SUBJECT_CAP),
    recipientCount: people.length,
    recipient: people.length ? maskRecipient(people[0]) : '',
    sizeKb: sizeKb(entry.size),
    attachmentCount: Array.isArray(entry.attachments) ? entry.attachments.length : 0,
    redirected: entry.redirected === true || String(entry.redirectedTo ?? '').trim() !== '',
  };
}

function boundMs(value, end) {
  if (value == null || value === '') return null;
  const text = String(value).trim();
  if (!text) return null;
  const iso = DAY_RE.test(text) ? `${text}T${end ? '23:59:59.999' : '00:00:00.000'}Z` : text;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

function pageSizeOf(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return PAGE_SIZE_DEFAULT;
  return Math.min(PAGE_SIZE_MAX, Math.floor(n));
}

function pageOf(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.floor(n);
}

function dayKey(entry, ms) {
  if (typeof entry.day === 'string' && DAY_RE.test(entry.day)) return entry.day;
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * @param {{ entries?: object[], query?: { channel?: string, search?: string, from?: string, to?: string, page?: number, pageSize?: number }, now?: string|number|Date }} input
 * `now` is the caller's clock. Rows follow each entry's own date, so the same entries always match.
 */
export function outboxPanel({ entries, query, now } = {}) {
  void now;
  const list = Array.isArray(entries) ? entries : [];
  const q = query && typeof query === 'object' ? query : {};
  const channel = String(q.channel ?? '').trim();
  const search = String(q.search ?? '').trim().toLowerCase();
  const fromMs = boundMs(q.from, false);
  const toMs = boundMs(q.to, true);
  const kept = [];
  for (let index = 0; index < list.length; index += 1) {
    const entry = list[index];
    if (!usable(entry)) continue;
    const ms = entryMs(entry);
    if (channel && String(entry.channel ?? '') !== channel) continue;
    if (search && !String(entry.subject ?? '').toLowerCase().includes(search)) continue;
    if (fromMs != null && ms < fromMs) continue;
    if (toMs != null && ms > toMs) continue;
    kept.push({ entry, ms, index });
  }
  kept.sort((a, b) => b.ms - a.ms || b.index - a.index);
  const counts = new Map();
  for (const item of kept) {
    const day = dayKey(item.entry, item.ms);
    counts.set(day, (counts.get(day) || 0) + 1);
  }
  const byDay = [...counts.entries()]
    .sort((left, right) => (left[0] < right[0] ? 1 : left[0] > right[0] ? -1 : 0))
    .map(([day, count]) => ({ day, count }));
  const pageSize = pageSizeOf(q.pageSize);
  const total = kept.length;
  const pages = total === 0 ? 0 : Math.ceil(total / pageSize);
  const page = pageOf(q.page);
  const start = (page - 1) * pageSize;
  return {
    rows: kept.slice(start, start + pageSize).map((item) => toRow(item.entry)),
    total,
    page,
    pages,
    byDay,
  };
}

function card(draft) {
  return {
    id: draft.id == null ? '' : String(draft.id),
    siteId: draft.siteId == null ? '' : String(draft.siteId),
    kind: typeof draft.kind === 'string' ? draft.kind : '',
    subject: typeof draft.subject === 'string' ? draft.subject : '',
    createdAt: typeof draft.createdAt === 'string' ? draft.createdAt : '',
  };
}

function listedTerms(terms) {
  const out = [];
  if (!Array.isArray(terms)) return out;
  for (const hit of terms) {
    if (out.length >= TERM_CAP) break;
    if (!hit || typeof hit !== 'object') continue;
    out.push({
      term: hit.term == null ? '' : String(hit.term),
      kind: hit.kind == null ? '' : String(hit.kind),
    });
  }
  return out;
}

function createdMs(value) {
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? 0 : ms;
}

/**
 * @param {{ drafts?: object[], lint?: Function, site?: object }} input
 * `lint` defaults to the shared claims check and is called as lint(draft, site).
 */
export function reviewQueue({ drafts, lint = lintEmailClaims, site } = {}) {
  const list = Array.isArray(drafts) ? drafts : [];
  const check = typeof lint === 'function' ? lint : lintEmailClaims;
  const waiting = [];
  const passed = [];
  const blocked = [];
  for (const draft of list) {
    if (!draft || typeof draft !== 'object') continue;
    const item = card(draft);
    let result;
    let failed = false;
    try {
      result = check(draft, site);
    } catch {
      failed = true;
    }
    if (isTransactionalKind(draft.kind)) {
      passed.push(item);
      continue;
    }
    if (failed || !result || typeof result !== 'object' || result.checked === false) {
      blocked.push({ ...item, reason: 'lint-failed' });
      continue;
    }
    if (result.ok === true) {
      passed.push(item);
      continue;
    }
    const terms = listedTerms(result.terms);
    const reason = typeof result.reason === 'string' ? result.reason.trim() : '';
    waiting.push(reason ? { ...item, terms, reason } : { ...item, terms });
  }
  waiting.sort((a, b) => createdMs(a.createdAt) - createdMs(b.createdAt));
  return { waiting, passed, blocked };
}

function countOf(value) {
  return Array.isArray(value) ? value.length : 0;
}

/** One short bokmål line per state. Empty when nothing is waiting and nothing is blocked. */
export function queueSummaryNb({ waiting, blocked } = {}) {
  const lines = [];
  const waitingCount = countOf(waiting);
  const blockedCount = countOf(blocked);
  if (waitingCount > 0) lines.push(`${waitingCount} utkast venter på gjennomgang.`);
  if (blockedCount > 0) lines.push(`${blockedCount} utkast kunne ikke sjekkes.`);
  return lines.join('\n');
}
