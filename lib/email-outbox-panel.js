/**
 * Rows for the outbox list, and the split of drafts into passed, waiting and blocked.
 * The caller supplies the entries, the drafts and the lint function. This file does not
 * load the claims checker. Nothing is read or written here.
 */

// Same id shape as an outbox index line. Kept here so this file does not load the outbox writer.
const ID_RE = /^\d{8}T\d{6}Z-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const ZONE_RE = /(?:Z|[+-]\d{2}:?\d{2}|GMT|UTC)$/i;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const PAGE_SIZE_DEFAULT = 25;
const PAGE_SIZE_MAX = 100;
const SUBJECT_CAP = 120;
const TEXT_CAP = 80;
const TERM_CAP = 10;
const DATE_MS_LIMIT = 8.64e15;

// Welcome, double-opt-in and test. Kept here so this file does not load the sender.
const TRANSACTIONAL_KINDS = new Set(['welcome', 'double-opt-in', 'test']);

function isTransactionalKind(kind) {
  if (typeof kind !== 'string') return false;
  return TRANSACTIONAL_KINDS.has(kind.trim().slice(0, 40));
}

function plain(value) {
  const kind = typeof value;
  if (kind === 'string') return value;
  if (kind === 'number' || kind === 'boolean' || kind === 'bigint') return String(value);
  return '';
}

function finiteMs(ms) {
  return typeof ms === 'number' && Number.isFinite(ms) && Math.abs(ms) <= DATE_MS_LIMIT ? ms : NaN;
}

function parseMs(value) {
  if (value instanceof Date) return finiteMs(value.getTime());
  if (typeof value === 'number') return finiteMs(value);
  if (typeof value !== 'string') return NaN;
  const text = value.trim();
  if (!text) return NaN;
  return finiteMs(Date.parse(ZONE_RE.test(text) ? text : `${text}Z`));
}

function entryMs(entry) {
  if (!entry || typeof entry !== 'object') return NaN;
  return parseMs(entry.at);
}

function usable(entry) {
  if (!entry || typeof entry !== 'object') return false;
  return ID_RE.test(plain(entry.id).trim()) && !Number.isNaN(entryMs(entry));
}

function withoutControls(value) {
  return plain(value).replace(CONTROL_RE, '');
}

function copied(value, max) {
  if (value == null) return '';
  return withoutControls(value).slice(0, max);
}

/**
 * Removes one quote that never closes, so the text after it is still read as addresses.
 * A backslash inside quotes escapes the next character.
 */
function closeQuotes(text) {
  let quoted = false;
  let openAt = -1;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted && ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '"') {
      quoted = !quoted;
      if (quoted) openAt = i;
    }
  }
  return quoted && openAt >= 0 ? text.slice(0, openAt) + text.slice(openAt + 1) : text;
}

/**
 * Every bare address in the text, outside quotes and in order. A quoted name is skipped, but a
 * quoted local part (a quote that starts a token and is closed right before the at sign) is kept.
 */
function unquotedAddresses(text) {
  const found = [];
  let token = '';
  let quoted = false;
  let quoteStartsToken = false;
  let inner = '';
  const take = () => {
    if (token.includes('@')) found.push(token);
    token = '';
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted && ch === '\\') {
      i += 1;
      if (i < text.length) inner += text[i];
      continue;
    }
    if (ch === '"') {
      quoted = !quoted;
      if (quoted) {
        quoteStartsToken = token === '';
        inner = '';
      } else if (quoteStartsToken && text[i + 1] === '@') {
        token = `"${inner}"`;
      }
      continue;
    }
    if (quoted) {
      inner += ch;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      take();
      continue;
    }
    token += ch;
  }
  take();
  return found;
}

function angleAddress(text) {
  let quoted = false;
  let open = -1;
  let found = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted && ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '"') {
      quoted = !quoted;
      continue;
    }
    if (quoted) continue;
    if (ch === '<') open = i;
    else if (ch === '>' && open >= 0) {
      found = text.slice(open + 1, i).trim();
      open = -1;
    }
  }
  return found;
}

function emailsOf(raw) {
  const text = closeQuotes(withoutControls(raw).trim());
  if (!text) return [];
  const angled = angleAddress(text);
  if (angled.includes('@')) return [angled];
  return unquotedAddresses(text);
}

function splitAddresses(raw) {
  const text = closeQuotes(raw);
  const parts = [];
  let buf = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted && ch === '\\') {
      buf += ch;
      if (i + 1 < text.length) {
        i += 1;
        buf += text[i];
      }
      continue;
    }
    if (ch === '"') {
      quoted = !quoted;
      buf += ch;
      continue;
    }
    if (!quoted && (ch === ',' || ch === ';')) {
      parts.push(buf);
      buf = '';
      continue;
    }
    buf += ch;
  }
  parts.push(buf);
  return parts;
}

function keptAddress(address) {
  return address.includes('@') ? address : '';
}

function addressList(value) {
  if (value === false || value === null || value === undefined) return [];
  if (typeof value === 'object' && !Array.isArray(value)) {
    return emailsOf(value.address).map(keptAddress).filter(Boolean);
  }
  const list = Array.isArray(value) ? value : splitAddresses(plain(value));
  const out = [];
  for (const item of list) {
    for (const found of emailsOf(item && typeof item === 'object' ? item.address : item)) {
      const address = keptAddress(found);
      if (address) out.push(address);
    }
  }
  return out;
}

function maskRecipient(address) {
  const at = address.lastIndexOf('@');
  if (at <= 0 || at === address.length - 1) return '';
  // A quoted local part shows its first character, not the quote.
  const first = address[0] === '"' ? address[1] : address[0];
  if (!first || first === '"' || first === '@') return '';
  return `${first}***@${address.slice(at + 1)}`;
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
    id: plain(entry.id).trim(),
    at: new Date(ms).toISOString(),
    channel: copied(entry.channel, TEXT_CAP),
    transport: copied(entry.transport, TEXT_CAP),
    subject: copied(entry.subject, SUBJECT_CAP),
    recipientCount: people.length,
    recipient: copied(people.length ? maskRecipient(people[0]) : '', TEXT_CAP),
    sizeKb: sizeKb(entry.size),
    attachmentCount: Array.isArray(entry.attachments) ? entry.attachments.length : 0,
    redirected: entry.redirected === true || plain(entry.redirectedTo).trim() !== '',
  };
}

function boundMs(value, end) {
  if (value == null || value === '') return null;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return null;
    if (DAY_RE.test(text)) {
      const ms = finiteMs(Date.parse(`${text}T${end ? '23:59:59.999' : '00:00:00.000'}Z`));
      return Number.isNaN(ms) ? null : ms;
    }
  }
  const ms = parseMs(value);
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

function dayKey(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function inputOf(value) {
  return value && typeof value === 'object' ? value : {};
}

/**
 * @param {{ entries?: object[], query?: { channel?: string, search?: string, from?: string, to?: string, page?: number, pageSize?: number }, now?: string|number|Date }} input
 * `now` is the caller's clock. Rows follow each entry's own date, so the same entries always match.
 */
export function outboxPanel(input) {
  const { entries, query, now } = inputOf(input);
  void now;
  const list = Array.isArray(entries) ? entries : [];
  const q = query && typeof query === 'object' ? query : {};
  const channel = plain(q.channel).trim();
  const search = plain(q.search).trim().toLowerCase();
  const fromMs = boundMs(q.from, false);
  const toMs = boundMs(q.to, true);
  const kept = [];
  for (let index = 0; index < list.length; index += 1) {
    const entry = list[index];
    if (!usable(entry)) continue;
    const ms = entryMs(entry);
    if (channel && plain(entry.channel) !== channel) continue;
    if (search && !plain(entry.subject).toLowerCase().includes(search)) continue;
    if (fromMs != null && ms < fromMs) continue;
    if (toMs != null && ms > toMs) continue;
    kept.push({ entry, ms, index });
  }
  kept.sort((a, b) => b.ms - a.ms || b.index - a.index);
  const counts = new Map();
  for (const item of kept) {
    const day = dayKey(item.ms);
    counts.set(day, (counts.get(day) || 0) + 1);
  }
  const byDay = [...counts.entries()]
    .sort((left, right) => (left[0] < right[0] ? 1 : left[0] > right[0] ? -1 : 0))
    .map(([day, count]) => ({ day, count }));
  const pageSize = pageSizeOf(q.pageSize);
  const total = kept.length;
  const pages = total === 0 ? 0 : Math.ceil(total / pageSize);
  const page = Math.min(pageOf(q.page), Math.max(pages, 1));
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
    id: copied(draft.id, TEXT_CAP),
    siteId: copied(draft.siteId, TEXT_CAP),
    kind: typeof draft.kind === 'string' ? copied(draft.kind, TEXT_CAP) : '',
    subject: typeof draft.subject === 'string' ? copied(draft.subject, SUBJECT_CAP) : '',
    createdAt: typeof draft.createdAt === 'string' ? copied(draft.createdAt, TEXT_CAP) : '',
  };
}

function safeCard(draft) {
  try {
    return card(draft);
  } catch {
    return { id: '', siteId: '', kind: '', subject: '', createdAt: '' };
  }
}

function listedTerms(terms) {
  const out = [];
  if (!Array.isArray(terms)) return out;
  for (const hit of terms) {
    if (out.length >= TERM_CAP) break;
    if (!hit || typeof hit !== 'object') continue;
    out.push({
      term: copied(hit.term, TEXT_CAP),
      kind: copied(hit.kind, TEXT_CAP),
    });
  }
  return out;
}

function createdMs(value) {
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? 0 : ms;
}

function silence(result) {
  if (!result || typeof result.catch !== 'function') return;
  try {
    result.catch(() => {});
  } catch {
    // A broken catch must not escape this call.
  }
}

/**
 * @param {{ drafts?: object[], lint?: Function, site?: object }} input
 * `lint` is required and is called as lint(draft, site). When it is missing, every draft is blocked.
 */
export function reviewQueue(input) {
  const { drafts, lint, site } = inputOf(input);
  const list = Array.isArray(drafts) ? drafts : [];
  const check = typeof lint === 'function' ? lint : null;
  const waiting = [];
  const passed = [];
  const blocked = [];
  for (const draft of list) {
    if (!draft || typeof draft !== 'object') continue;
    try {
      const item = card(draft);
      if (!check) {
        blocked.push({ ...item, reason: 'lint_missing' });
        continue;
      }
      let result;
      let failed = false;
      try {
        result = check(draft, site);
      } catch {
        failed = true;
      }
      if (result && typeof result.then === 'function') {
        silence(result);
        blocked.push({ ...item, reason: 'lint_async' });
        continue;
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
      const reason = typeof result.reason === 'string' ? withoutControls(result.reason).trim().slice(0, TEXT_CAP) : '';
      waiting.push(reason ? { ...item, terms, reason } : { ...item, terms });
    } catch {
      // A getter on the draft or on the lint result threw. The draft is blocked, nothing else changes.
      blocked.push({ ...safeCard(draft), reason: 'lint-failed' });
    }
  }
  waiting.sort((a, b) => createdMs(a.createdAt) - createdMs(b.createdAt));
  return { waiting, passed, blocked };
}

function countOf(value) {
  return Array.isArray(value) ? value.length : 0;
}

/** One short bokmål line per state. Empty when nothing is waiting and nothing is blocked. */
export function queueSummaryNb(input) {
  const { waiting, blocked } = inputOf(input);
  const lines = [];
  const waitingCount = countOf(waiting);
  const blockedCount = countOf(blocked);
  if (waitingCount > 0) lines.push(`${waitingCount} utkast venter på gjennomgang.`);
  if (blockedCount > 0) lines.push(`${blockedCount} utkast kunne ikke sjekkes.`);
  return lines.join('\n');
}
