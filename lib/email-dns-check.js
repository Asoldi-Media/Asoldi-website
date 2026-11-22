/**
 * Read-only DNS check for the platform sender domain, plus a pure warmup-cap simulation.
 * Resolvers are injected. Only resolveTxt and resolveCname are ever called; a resolver that
 * also has update/set/create/delete is never asked to write. No DNS update of any kind.
 */
import { resolveCname, resolveTxt } from 'node:dns/promises';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_SELECTORS = Object.freeze(['brevo1', 'brevo2']);
const NO_RECORD = new Set(['ENOTFOUND', 'ENODATA', 'ENONAME', 'NXDOMAIN']);
const RANK = { pass: 0, warn: 1, fail: 2 };

function normalizeDomain(value) {
  const text = String(value ?? '').trim().toLowerCase();
  if (!text || text.length > 253) return '';
  if (text.includes('://') || text.includes('/') || text.includes('\\') || text.includes('@') || text.includes(' ') || text.includes(':')) return '';
  if (!/^[a-z0-9.-]+$/.test(text)) return '';
  if (text.startsWith('.') || text.endsWith('.') || text.includes('..')) return '';
  const labels = text.split('.');
  if (labels.length < 2) return '';
  if (labels.some((label) => !label || label.length > 63 || label.startsWith('-') || label.endsWith('-'))) return '';
  return text;
}

function readResolvers(resolvers) {
  const source = resolvers && typeof resolvers === 'object' ? resolvers : {};
  const txt = typeof source.resolveTxt === 'function' ? source.resolveTxt.bind(source) : resolveTxt;
  const cname = typeof source.resolveCname === 'function' ? source.resolveCname.bind(source) : resolveCname;
  return {
    resolveTxt: (name) => txt(name),
    resolveCname: (name) => cname(name),
  };
}

async function lookup(fn, name) {
  try {
    const rows = await fn(name);
    return { rows: Array.isArray(rows) ? rows : [] };
  } catch (error) {
    if (NO_RECORD.has(error?.code)) return { rows: [] };
    return { error: true };
  }
}

function txtStrings(rows) {
  return rows.map((row) => (Array.isArray(row) ? row.join('') : String(row ?? ''))).map((row) => row.trim()).filter(Boolean);
}

function spfRecord(rows) {
  return txtStrings(rows).find((row) => /^v=spf1(\s|$)/i.test(row)) || '';
}

function dmarcRecord(rows) {
  return txtStrings(rows).find((row) => /^v=DMARC1(\s|;|$)/i.test(row)) || '';
}

function dmarcTags(record) {
  const tags = {};
  for (const part of String(record || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq < 1) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    const value = part.slice(eq + 1).trim().toLowerCase();
    if (key) tags[key] = value;
  }
  return tags;
}

function addressDomain(address) {
  const text = String(address ?? '').trim().toLowerCase();
  const at = text.lastIndexOf('@');
  if (at < 1) return '';
  return text.slice(at + 1).replace(/\.$/, '');
}

function worst(checks) {
  return checks.reduce((status, check) => (RANK[check.status] > RANK[status] ? check.status : status), 'pass');
}

function check(id, status, detail) {
  return { id, status, detail };
}

async function spfCheck(domain, resolvers) {
  const found = await lookup(resolvers.resolveTxt, domain);
  if (found.error) return check('spf', 'fail', 'lookup_error');
  const record = spfRecord(found.rows);
  if (!record) return check('spf', 'fail', 'missing');
  const parts = record.toLowerCase().split(/\s+/);
  if (!parts.includes('include:spf.brevo.com')) {
    // A redirect= or another include may carry the Brevo include one level down, which this read-only check does not follow.
    const nested = parts.some((part) => part.startsWith('redirect=') || (part.startsWith('include:') && part !== 'include:spf.brevo.com'));
    return nested ? check('spf', 'warn', 'brevo_include_not_visible') : check('spf', 'fail', 'missing_brevo_include');
  }
  if (parts.includes('all') || parts.includes('+all') || parts.includes('?all')) return check('spf', 'warn', 'permissive_all');
  return check('spf', 'pass', 'include:spf.brevo.com');
}

async function dkimCheck(domain, resolvers, selectors) {
  let found = 0;
  for (const selector of selectors) {
    const name = `${selector}._domainkey.${domain}`;
    const cname = await lookup(resolvers.resolveCname, name);
    if (cname.error) return check('dkim', 'fail', 'lookup_error');
    if (cname.rows.length) {
      found += 1;
      continue;
    }
    const txt = await lookup(resolvers.resolveTxt, name);
    if (txt.error) return check('dkim', 'fail', 'lookup_error');
    if (txt.rows.length) found += 1;
  }
  if (found === 0) return check('dkim', 'fail', 'missing');
  if (found < selectors.length) return check('dkim', 'warn', 'partial');
  return check('dkim', 'pass', 'both');
}

async function dmarcLookup(domain, resolvers) {
  const found = await lookup(resolvers.resolveTxt, `_dmarc.${domain}`);
  if (found.error) return { error: true, record: '', tags: {} };
  const record = dmarcRecord(found.rows);
  return { error: false, record, tags: dmarcTags(record) };
}

function dmarcCheck(looked) {
  if (looked.error) return check('dmarc', 'fail', 'lookup_error');
  if (!looked.record) return check('dmarc', 'fail', 'missing');
  const policy = looked.tags.p || '';
  if (policy === 'none') return check('dmarc', 'warn', 'p=none');
  if (policy === 'quarantine' || policy === 'reject') return check('dmarc', 'pass', `p=${policy}`);
  return check('dmarc', 'fail', 'missing_policy');
}

function alignmentCheck(domain, address, looked) {
  if (looked.error) return check('alignment', 'fail', 'lookup_error');
  if (!looked.record) return check('alignment', 'fail', 'no_dmarc_record');
  const from = addressDomain(address);
  if (!from) return check('alignment', 'fail', 'bad_address');
  if (from === domain) return check('alignment', 'pass', 'aligned');
  const subdomain = from.endsWith(`.${domain}`);
  if (!subdomain) return check('alignment', 'fail', 'misaligned');
  if (looked.tags.aspf === 's' || looked.tags.adkim === 's') return check('alignment', 'warn', 'strict_subdomain');
  return check('alignment', 'pass', 'relaxed');
}

/**
 * SPF, DKIM, DMARC and From alignment for one sender domain. Never throws.
 * An invalid domain is rejected (`rejected: true`) and no lookup runs.
 */
export async function checkSenderDns({ domain, address, resolvers, dkimSelectors } = {}) {
  const name = normalizeDomain(domain);
  if (!name) {
    return { domain: String(domain ?? '').trim().toLowerCase().slice(0, 253), checks: [], status: 'fail', readOnly: true, rejected: true };
  }
  const from = address == null || address === '' ? `kunder@${name}` : String(address);
  const dns = readResolvers(resolvers);
  const selectors = (Array.isArray(dkimSelectors) && dkimSelectors.length ? dkimSelectors : DEFAULT_SELECTORS)
    .map((selector) => String(selector || '').trim().toLowerCase())
    .filter((selector) => /^[a-z0-9-]+$/.test(selector));
  const used = selectors.length ? selectors : [...DEFAULT_SELECTORS];
  const [spf, dkim, dmarc] = await Promise.all([
    spfCheck(name, dns),
    dkimCheck(name, dns, used),
    dmarcLookup(name, dns),
  ]);
  const checks = [spf, dkim, dmarcCheck(dmarc), alignmentCheck(name, from, dmarc)];
  return { domain: name, checks, status: worst(checks), readOnly: true };
}

/** Day-1 cap is 50, days 2–7 are 100, days 8–14 are 200, and after day 14 there is no cap (null). */
export function warmupCap(day) {
  const n = Math.floor(Number(day));
  if (!Number.isFinite(n) || n < 1) return 0;
  if (n === 1) return 50;
  if (n <= 7) return 100;
  if (n <= 14) return 200;
  return null;
}

/**
 * Whole days since warmupStartedAt, day 1 on the start day.
 * `cap` is null when warmup no longer applies. `allowed` is min(wanted, cap).
 */
export function simulateWarmup({ startedAt, now, wanted } = {}) {
  const start = Date.parse(startedAt || '');
  const at = Number(now);
  const want = Number(wanted);
  const safeWant = Number.isFinite(want) && want > 0 ? want : 0;
  if (!Number.isFinite(start) || !Number.isFinite(at)) return { day: null, cap: null, allowed: 0 };
  const day = Math.floor((at - start) / DAY_MS) + 1;
  if (day < 1) return { day, cap: 0, allowed: 0 };
  const cap = warmupCap(day);
  return { day, cap, allowed: cap == null ? safeWant : Math.min(safeWant, cap) };
}
