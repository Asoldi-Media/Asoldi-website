// Staff check of the name, address and phone a site shows on its home page. Registered through
// lib/routes/optional-routes.js.
//
//   POST /api/admin/seo/nap/check   body { siteKey }   { ok, status, fields, mismatches, notes }
//
// One staff click reads the site's home page once, through safeFetch, takes the structured data
// blocks out of it, reads the business name, phone and address from them and compares them with
// the details held for the same business (lib/seo-ops/nap-audit.js). The answer carries the
// comparison only, never the page: exactly ok, status, fields, mismatches and notes. Nothing is
// stored, nothing is sent, no loop runs it, and nothing happens at start-up.
// The admin check runs first, so a caller who is not signed in gets 401 whether the switch is on
// or off. With a session the route answers 404 { code: 'disabled' } while seo.napAudit is off or
// paused, and 404 { code: 'unknown-site' } for a key the hub does not know. In safe mode it answers
// 200 { ok: false, reason: 'safe-mode' } without any fetch. A staff user gets at most 10 checks in
// 10 minutes and one at a time (429 with Retry-After).
// The business details come from the sales card linked to the site: the business name, the
// contact phone and the business address (one line, split into street, postal code and place).
// The card has no business line. Its phone is the contact person's own number, so a phone that
// differs from the one on the page is an advisory note and never a mismatch: it is kept out of
// `mismatches`, out of `fields` and out of the overall status. Without a linked card there is no
// business name to compare, so the name is left out as well (the label of the site is not a name).
import * as hubData from '../../data/hub.js';
import * as salesData from '../../data/sales.js';
import { getAutomationSettings } from '../../data/automation-settings.js';
import { salesClientForSite } from '../local-blog-brief.js';
import { isSafeModeActive } from '../safe-mode.js';
import { compareNap, extractNapFromJsonLd } from '../seo-ops/nap-audit.js';
import { safeFetch } from '../seo-ops/safe-fetch.js';

const KEY_RE = /^[A-Za-z0-9._:-]{1,80}$/;
const HOST_RE = /^(?=.{1,253}$)([a-z0-9-]+\.)+[a-z]{2,}$/i;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Bounds for one page: the body, the script tags looked at, the blocks kept and the size of each. */
export const NAP_PAGE_LIMITS = Object.freeze({
  maxPageChars: 2 * 1024 * 1024,
  // Script tags of type application/ld+json that are looked at. Other scripts do not count here.
  maxScriptTags: 500,
  // Hard bound on every script tag opened, of any type, so a page of plain scripts costs a fixed amount.
  maxTagsLooked: 5_000,
  maxBlocks: 20,
  maxBlockChars: 200_000,
  maxTagChars: 2_000,
  maxTotalBlockChars: 1_000_000,
});

const FETCH_OPTIONS = Object.freeze({
  maxBytes: NAP_PAGE_LIMITS.maxPageChars,
  timeoutMs: 10_000,
  maxRedirects: 5,
  respectRobots: true,
});

const CHECK_MAX = 10;
const CHECK_WINDOW_MS = 10 * 60 * 1000;
const CHECK_MAX_USERS = 500;

const bareHost = (host) => String(host || '').toLowerCase().replace(/\.$/, '').replace(/^www\./, '');

/**
 * A redirect may only stay on https, on the default port, and on the home host or its www/apex twin.
 * `next` is the URL the redirect points at; `home` is the host of the page that was asked for.
 */
function redirectAllowed(next, home) {
  if (!next || next.protocol !== 'https:') return false;
  if (!['', '443'].includes(String(next.port ?? ''))) return false;
  const want = bareHost(home);
  return want !== '' && bareHost(next.hostname) === want;
}

function readSettings(getSettings) {
  try {
    return typeof getSettings === 'function' ? getSettings() : getSettings;
  } catch {
    return null;
  }
}

/** 'shadow' or 'auto' while the switch is on and not paused; null when it is off or paused. */
function napMode(settings) {
  const node = settings?.seo?.napAudit;
  if (!node || typeof node !== 'object' || Array.isArray(node) || node.enabled !== true) return null;
  if (node.paused) return null;
  return node.mode === 'auto' ? 'auto' : 'shadow';
}

function clockOf(now) {
  const value = typeof now === 'function' ? now() : now;
  return Number.isFinite(Number(value)) && value !== null && value !== undefined ? Number(value) : Date.now();
}

/** In-memory limit per staff user: at most `max` checks in `windowMs`, one at a time. */
export function createNapLimiter({ max = CHECK_MAX, windowMs = CHECK_WINDOW_MS, maxUsers = CHECK_MAX_USERS } = {}) {
  const hits = new Map();
  const busy = new Set();
  return {
    /** Returns { ok: true, release } or { ok: false, retryAfterSec }. */
    take(key, now = Date.now()) {
      const id = String(key || 'staff');
      const recent = (hits.get(id) || []).filter((at) => now - at < windowMs);
      if (busy.has(id)) return { ok: false, retryAfterSec: 5 };
      if (recent.length >= max) {
        hits.set(id, recent);
        return { ok: false, retryAfterSec: Math.max(1, Math.ceil((recent[0] + windowMs - now) / 1000)) };
      }
      recent.push(now);
      hits.delete(id);
      hits.set(id, recent);
      while (hits.size > maxUsers) hits.delete(hits.keys().next().value);
      busy.add(id);
      return { ok: true, release: () => busy.delete(id) };
    },
  };
}

function staffKey(req) {
  const user = req?.salesUser || req?.user || req?.admin || null;
  return String(user?.accountKey || user?.id || user?.username || user?.email || 'staff');
}

/** The https home page address for a site, or '' when the site has no usable public host. */
export function homeUrlForSite(site) {
  const raw = String(site?.canonicalHost || site?.domain || '').trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
  const labelsOk = raw.split('.').every((label) => label.length <= 63 && !label.startsWith('-') && !label.endsWith('-'));
  return HOST_RE.test(raw) && labelsOk ? `https://${raw}/` : '';
}

/**
 * The parsed JSON-LD blocks of a page: objects only, bounded in count and size, bad JSON skipped.
 * A linear scan, so a page made of thousands of unclosed tags costs one pass.
 */
export function jsonLdBlocks(html, limits = NAP_PAGE_LIMITS) {
  const out = [];
  if (typeof html !== 'string' || !html) return out;
  const page = html.length > limits.maxPageChars ? html.slice(0, limits.maxPageChars) : html;
  // Lower-case ASCII only: the length stays the same, so a position in `lower` is a position in `page`.
  const lower = page.replace(/[A-Z]+/g, (m) => m.toLowerCase());
  let at = 0;
  let tags = 0;
  let looked = 0;
  let total = 0;
  while (tags < limits.maxScriptTags && looked < limits.maxTagsLooked && out.length < limits.maxBlocks && total < limits.maxTotalBlockChars) {
    const open = lower.indexOf('<script', at);
    if (open < 0) break;
    looked += 1;
    at = open + 7;
    // The tag must end within a short window; a longer one is not a tag worth reading.
    const head = lower.slice(open, open + limits.maxTagChars + 1);
    const headEnd = head.indexOf('>');
    if (headEnd < 0) continue;
    const tagEnd = open + headEnd;
    if (!/\stype\s*=\s*["']?\s*application\/ld\+json\b/.test(head.slice(0, headEnd))) continue;
    tags += 1;
    const close = lower.indexOf('</script', tagEnd);
    if (close < 0) break;
    at = close + 8;
    const size = close - tagEnd - 1;
    if (size <= 0 || size > limits.maxBlockChars) continue;
    total += size;
    try {
      const parsed = JSON.parse(page.slice(tagEnd + 1, close));
      if (parsed && typeof parsed === 'object') out.push(parsed);
    } catch {
      // A block that is not valid JSON is skipped.
    }
  }
  return out;
}

const COUNTRY_WORDS = ['norge', 'norway', 'no'];

function isSeparator(ch) {
  return ch === ',' || ch === ';' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

/** Cuts one trailing country word (Norge, Norway, NO) that follows a separator or stands alone. */
function stripCountry(line) {
  let end = line.length;
  while (end > 0 && isSeparator(line[end - 1])) end -= 1;
  const lower = line.slice(Math.max(0, end - 6), end).toLowerCase();
  for (const word of COUNTRY_WORDS) {
    if (!lower.endsWith(word)) continue;
    const before = end - word.length - 1;
    if (before < 0 || isSeparator(line[before])) return line.slice(0, Math.max(0, before)).replace(/[\s,;]+$/u, '');
  }
  return line.slice(0, end);
}

// A four or five digit group, with an optional N-, NO- or NO mark, standing between separators.
// The bare NO needs a space after it and a separator before it, so a place such as Sanno keeps its letters.
const POSTAL_TOKEN = /(^|[\s,;])((?:no?\s?-\s?|no\s)?)(\d{4,5})(?=[\s,;]|$)/giu;

/**
 * One address line split into street, postal code and place. Linear in the line: one pass over
 * the digit groups, no nested repeats. A trailing country word and an N- or NO- mark are dropped.
 * A line that cannot be read as street, four-digit code and place gives its street part only,
 * with the postal code and place empty, so the comparison leaves them out.
 */
export function parseAddressLine(raw) {
  const line = stripCountry(typeof raw === 'string' ? raw.trim().slice(0, 300) : '');
  let last = null;
  POSTAL_TOKEN.lastIndex = 0;
  for (let m = POSTAL_TOKEN.exec(line); m; m = POSTAL_TOKEN.exec(line)) {
    last = { at: m.index + m[1].length, digits: m[3], end: m.index + m[0].length };
    if (m[0].length === 0) POSTAL_TOKEN.lastIndex += 1;
  }
  const trimStreet = (text) => text.replace(/[\s,;]+$/u, '').trim();
  if (!last) return { street: trimStreet(line), postalCode: '', city: '' };
  const street = trimStreet(line.slice(0, last.at));
  if (last.digits.length !== 4) return { street, postalCode: '', city: '' };
  // The place follows the code. A district number after it ("Oslo 2") is not part of the place.
  const place = line.slice(last.end).replace(/^[\s,;]+/u, '').replace(/\s+\d{1,2}$/u, '').trim();
  if (!place || place.length > 60 || /[\d,;]/u.test(place)) return { street, postalCode: '', city: '' };
  return { street, postalCode: last.digits, city: place };
}

/**
 * The business details held for the site, from the linked sales card only. Without a card the
 * name is empty, so the comparison counts it as insufficient: the label of the site is not the
 * name of the business.
 */
export function businessDetails(_site, client) {
  const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
  const parts = parseAddressLine(text(client?.businessAddress, 300));
  return {
    source: 'bank',
    name: text(client?.businessName, 200),
    phone: text(client?.contactPhone, 60),
    street: parts.street,
    postalCode: parts.postalCode,
    city: parts.city,
  };
}

/**
 * Compares the held details with the page. The phone is advisory: the card carries the contact
 * person's number, not a business line, so a difference is returned as a note and never counts
 * toward the mismatches, the fields or the status.
 */
export function compareDetails(held, found) {
  // The address is compared on what the held line gave: without a place, on the street alone. Without
  // a street the held address is empty, so it is insufficient (the postal code is still compared);
  // the place alone must not stand in for an address, or the page's street would count as a mismatch.
  const rows = [held.street ? held : { ...held, city: '' }];
  if (found) rows.push({ source: 'site', ...found, ...(held.city ? {} : { city: '' }) });
  const result = compareNap(rows);
  const notes = [];
  const mismatches = [];
  for (const row of result.mismatches) {
    // A page that shows no phone at all has nothing to differ from.
    if (row.field === 'phone') {
      if (row.found) notes.push({ field: 'phone', kind: 'contact-phone-differs', found: row.found, expected: row.expected });
    }
    else mismatches.push(row);
  }
  const { phone: _phone, ...fields } = result.fields;
  let status = 'consistent';
  if (mismatches.length) status = 'inconsistent';
  else if (Object.values(fields).includes('insufficient')) status = 'insufficient';
  return { status, fields, mismatches, notes };
}

async function readHome(fetchImpl, url) {
  try {
    const home = new URL(url).hostname;
    const res = await fetchImpl(url, { ...FETCH_OPTIONS, acceptRedirect: (next) => redirectAllowed(next, home) });
    // When acceptRedirect refuses a hop, safeFetch answers with the redirect itself and an empty
    // body instead of throwing. A page that was not read must not count as an answer.
    if (REDIRECT_STATUSES.has(Number(res?.status))) return { html: '', reason: 'redirect-refused' };
    const status = Number(res?.status) || 0;
    if (status < 200 || status >= 300) return { html: '', reason: 'unreadable' };
    const text = typeof res.text === 'function' ? res.text() : '';
    // The block scan below bounds how much of the page it reads.
    return { html: typeof text === 'string' ? text : '', reason: '' };
  } catch (error) {
    return { html: '', reason: String(error?.code || 'network').slice(0, 60) };
  }
}

export function register(app, deps = {}) {
  const {
    getSiteByKey = (key) => hubData.getSiteByKey(key),
    settings = getAutomationSettings,
    adminAuth = null,
    fetchImpl = safeFetch,
    now = null,
  } = deps;
  const limiter = deps.limiter || createNapLimiter();
  const safeMode = () => (typeof deps.safeMode === 'function' ? deps.safeMode() : (typeof deps.safeMode === 'boolean' ? deps.safeMode : isSafeModeActive()));
  const getClient = typeof deps.getClient === 'function'
    ? deps.getClient
    : (site) => {
      try {
        // The sales store's own reader may write a migration and backups, so the default is the read-only one.
        const read = typeof deps.salesClients === 'function' ? deps.salesClients : salesData.getSalesClientsReadOnly;
        return salesClientForSite(site, read());
      } catch {
        return null;
      }
    };
  const admin = typeof adminAuth === 'function'
    ? adminAuth
    : (_req, res) => res.status(401).json({ message: 'Unauthorized' });
  const gate = (_req, res, next) => {
    if (!napMode(readSettings(settings))) return res.status(404).json({ code: 'disabled' });
    return next();
  };

  // A reply that cannot be written is dropped: never throw out of the handler, never write twice.
  const failQuietly = (res) => {
    try {
      if (res.headersSent) return undefined;
      return res.status(500).json({ message: 'Could not run the check.' });
    } catch {
      return undefined;
    }
  };

  const check = async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (safeMode()) return res.json({ ok: false, reason: 'safe-mode' });
    const siteKey = typeof req.body?.siteKey === 'string' ? req.body.siteKey.trim() : '';
    if (!KEY_RE.test(siteKey)) return res.status(400).json({ message: 'siteKey is required.' });
    let site;
    try {
      site = getSiteByKey(siteKey);
    } catch {
      return res.status(500).json({ message: 'Could not run the check.' });
    }
    if (!site) return res.status(404).json({ code: 'unknown-site' });
    const slot = limiter.take(staffKey(req), clockOf(now));
    if (!slot.ok) {
      res.set('Retry-After', String(slot.retryAfterSec));
      return res.status(429).json({ message: 'Wait a moment before the next check.' });
    }
    try {
      const url = homeUrlForSite(site);
      if (!url) return res.json({ ok: false, reason: 'no-domain' });
      const home = await readHome(fetchImpl, url);
      if (home.reason) return res.json({ ok: false, reason: home.reason });
      let found = null;
      try {
        found = extractNapFromJsonLd(jsonLdBlocks(home.html));
      } catch {
        found = null;
      }
      const { status, fields, mismatches, notes } = compareDetails(businessDetails(site, getClient(site)), found);
      return res.json({ ok: true, status, fields, mismatches, notes });
    } catch {
      return failQuietly(res);
    } finally {
      slot.release();
    }
  };

  app.post('/api/admin/seo/nap/check', admin, gate, async (req, res) => {
    try {
      return await check(req, res);
    } catch {
      return failQuietly(res);
    }
  });
}
