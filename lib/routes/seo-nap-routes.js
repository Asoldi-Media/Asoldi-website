// Staff check of the name, address and phone a site shows on its home page. Registered through
// lib/routes/optional-routes.js.
//
//   POST /api/admin/seo/nap/check   body { siteKey }   { ok, status, fields, mismatches }
//
// One staff click reads the site's home page once, through safeFetch, takes the structured data
// blocks out of it, reads the business name, phone and address from them and compares them with
// the details held for the same business (lib/seo-ops/nap-audit.js). The answer carries the
// comparison only, never the page. Nothing is stored, nothing is sent, no loop runs it, and
// nothing happens at start-up.
// The admin check runs first, so a caller who is not signed in gets 401 whether the switch is on
// or off. With a session the route answers 404 { code: 'disabled' } while seo.napAudit is off or
// paused, and 404 { code: 'unknown-site' } for a key the hub does not know. In safe mode it answers
// 200 { ok: false, reason: 'safe-mode' } without any fetch. A staff user gets at most 10 checks in
// 10 minutes and one at a time (429 with Retry-After).
// The business details come from the sales card linked to the site: the business name, the
// contact phone and the business address (one line, split into street, postal code and place).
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
  maxScriptTags: 500,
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
  acceptRedirect: redirectPortAllowed,
});

const CHECK_MAX = 10;
const CHECK_WINDOW_MS = 10 * 60 * 1000;
const CHECK_MAX_USERS = 500;

/** A redirect may only go on to the default web ports. `next` is a URL. */
function redirectPortAllowed(next) {
  return ['', '80', '443'].includes(String(next?.port ?? ''));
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
  let total = 0;
  while (tags < limits.maxScriptTags && out.length < limits.maxBlocks && total < limits.maxTotalBlockChars) {
    const open = lower.indexOf('<script', at);
    if (open < 0) break;
    tags += 1;
    at = open + 7;
    // The tag must end within a short window; a longer one is not a tag worth reading.
    const head = lower.slice(open, open + limits.maxTagChars + 1);
    const headEnd = head.indexOf('>');
    if (headEnd < 0) continue;
    const tagEnd = open + headEnd;
    if (!/\stype\s*=\s*["']?\s*application\/ld\+json\b/.test(head.slice(0, headEnd))) continue;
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

/** The business details held for the site: from the linked sales card, with the site name as a fallback. */
export function businessDetails(site, client) {
  const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
  const siteName = text(site?.name, 200);
  const name = text(client?.businessName, 200) || (siteName && siteName !== 'Unnamed site' ? siteName : '');
  const phone = text(client?.contactPhone, 60);
  const address = text(client?.businessAddress, 300);
  const parts = /^(.*?)[,;]?\s*\b(\d{4})\s+([^\d,;]{1,60}?)\s*$/u.exec(address);
  return {
    source: 'bank',
    name,
    phone,
    street: parts ? parts[1].trim() : address,
    postalCode: parts ? parts[2] : '',
    city: parts ? parts[3].trim() : '',
  };
}

async function readHome(fetchImpl, url) {
  try {
    const res = await fetchImpl(url, { ...FETCH_OPTIONS });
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
        const rows = typeof deps.sales?.getSalesClients === 'function' ? deps.sales.getSalesClients() : salesData.getSalesClients();
        return salesClientForSite(site, rows);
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

  app.post('/api/admin/seo/nap/check', admin, gate, async (req, res) => {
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
      const rows = [businessDetails(site, getClient(site))];
      if (found) rows.push({ source: 'site', ...found });
      const { status, fields, mismatches } = compareNap(rows);
      return res.json({ ok: true, status, fields, mismatches });
    } catch {
      return res.status(500).json({ message: 'Could not run the check.' });
    } finally {
      slot.release();
    }
  });
}
