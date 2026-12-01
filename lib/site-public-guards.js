/**
 * Limits and payload checks for the hub endpoints that a client site reaches with its site key
 * alone. The site key is a public identifier (it is written into each site's form HTML), so these
 * endpoints treat every caller as anonymous:
 *
 *  - POST /api/client-forms/:siteKey   (visitor forms, sent on as e-mail)
 *  - POST /api/hub/analytics/collect   (page view events the CMS passes on)
 *  - POST /api/hub/analytics/commerce  (the shop summary the CMS server passes on; it also needs the
 *                                       site credential, except for a never-enrolled CMS 2.0.0-2.2.1)
 *
 * Each gets a size cap, a structural check and a sliding-window limit per site and address (an IPv6
 * address counts by its /64 network). A call that carries a valid site credential
 * (lib/site-credentials.js) comes from the site's own server, which passes on many visitors from
 * one address, so it is limited per site only, in a bucket of its own that calls without the
 * credential cannot fill.
 */
import { isIP } from 'net';

function clean(value) {
  return String(value ?? '').trim();
}

/** Eight 16-bit groups of a valid IPv6 address (an embedded IPv4 tail becomes two groups). */
function ipv6Groups(value) {
  let text = value;
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const [a, b, c, d] = tail.split('.').map(Number);
    text = `${text.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const double = text.indexOf('::');
  const head = double === -1 ? text : text.slice(0, double);
  const rest = double === -1 ? '' : text.slice(double + 2);
  const headParts = head ? head.split(':') : [];
  const restParts = rest ? rest.split(':') : [];
  const fill = double === -1 ? [] : Array(8 - headParts.length - restParts.length).fill('0');
  return [...headParts, ...fill, ...restParts].map((part) => parseInt(part || '0', 16));
}

/**
 * The key a caller's address is limited by. One home line or server usually holds a whole IPv6
 * /64, so an IPv6 address counts by that network; an IPv4-mapped IPv6 address counts as its IPv4
 * address; anything else as given (capped at 64 characters).
 */
export function addressGroup(address) {
  let value = clean(address).toLowerCase().replace(/^\[|\]$/g, '');
  const zone = value.indexOf('%');
  if (zone >= 0) value = value.slice(0, zone);
  if (isIP(value) !== 6) return value.slice(0, 64);
  const groups = ipv6Groups(value);
  if (groups.slice(0, 5).every((part) => part === 0) && groups[5] === 0xffff) {
    return [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join('.');
  }
  return `${groups.slice(0, 4).map((part) => part.toString(16)).join(':')}::/64`;
}

/**
 * Sliding-window counter. hit(key) counts one call and answers { ok, retryAfterSec }; a refused call
 * is not counted. Memory is bounded: at capacity the least recently used keys go first.
 */
export function createWindowLimiter({ windowMs = 60_000, max = 60, maxKeys = 10_000, now = () => Date.now() } = {}) {
  const hits = new Map();

  function recent(key) {
    const list = hits.get(key);
    if (!list) return [];
    const t = now();
    while (list.length && t - list[0] >= windowMs) list.shift();
    if (!list.length) hits.delete(key);
    return list;
  }

  function trim() {
    if (hits.size <= maxKeys) return;
    for (const key of hits.keys()) {
      if (hits.size <= maxKeys) return;
      hits.delete(key);
    }
  }

  return {
    peek(key, limit = max) {
      const list = recent(key);
      if (list.length >= limit) return { ok: false, retryAfterSec: Math.max(1, Math.ceil((list[0] + windowMs - now()) / 1000)) };
      return { ok: true, retryAfterSec: 0 };
    },
    hit(key, limit = max) {
      const verdict = this.peek(key, limit);
      if (!verdict.ok) return verdict;
      const list = recent(key);
      list.push(now());
      hits.delete(key);
      hits.set(key, list);
      trim();
      return verdict;
    },
    size() {
      return hits.size;
    },
    reset() {
      hits.clear();
    },
  };
}

// ── Analytics events ─────────────────────────────────────────────────────────

export const MAX_EVENTS_PER_CALL = 100;
const EVENT_MAX_AGE_MS = 35 * 24 * 60 * 60 * 1000;
const EVENT_MAX_AHEAD_MS = 10 * 60 * 1000;
const EVENT_TYPE_RE = /^[a-z][a-z0-9_.:-]{0,39}$/i;

function text(value, max) {
  return typeof value === 'string' || typeof value === 'number' ? String(value).slice(0, max) : '';
}

/**
 * The fields the client CMS stores for a page event (website-cms server/analytics-events.js), with
 * the same lengths. Events that are not objects, have an unusable type or a time outside the last
 * 35 days are dropped. Returns at most MAX_EVENTS_PER_CALL events.
 */
export function normalizeTrafficEvents(events, { now = Date.now() } = {}) {
  if (!Array.isArray(events)) return [];
  const out = [];
  for (const event of events.slice(0, MAX_EVENTS_PER_CALL)) {
    if (!event || typeof event !== 'object' || Array.isArray(event)) continue;
    const type = clean(event.type || 'pageview');
    if (!EVENT_TYPE_RE.test(type)) continue;
    const parsed = Date.parse(event.at || event.timestamp || '');
    const at = Number.isFinite(parsed) ? parsed : now;
    if (at < now - EVENT_MAX_AGE_MS || at > now + EVENT_MAX_AHEAD_MS) continue;
    const ms = Number(event.ms);
    out.push({
      type,
      visitorId: text(event.visitorId, 80),
      sessionId: text(event.sessionId, 80),
      path: text(event.path, 300) || '/',
      href: text(event.href, 300),
      referrer: text(event.referrer, 500),
      ua: text(event.ua, 300),
      host: text(event.host, 200),
      ms: Number.isFinite(ms) && ms >= 0 ? Math.min(Math.round(ms), 86_400_000) : 0,
      at: new Date(at).toISOString(),
    });
  }
  return out;
}

// ── Commerce summary ─────────────────────────────────────────────────────────

export const COMMERCE_FIELDS = Object.freeze([
  'orders', 'cancelled', 'revenue', 'aov', 'unitsSold', 'itemsPerOrder', 'conversionRate', 'customers',
  'returningCustomers', 'newCustomers', 'returningRate', 'topProducts', 'series', 'funnel', 'abandonment', 'range',
]);
export const MAX_COMMERCE_BYTES = 64 * 1024;
const MAX_DEPTH = 4;
const MAX_ARRAY = 400;
const MAX_KEYS = 40;
const MAX_STRING = 300;
const MAX_NUMBER = 1e12;

/** JSON-like value with bounded depth, array length, key count, string length and finite numbers. */
function boundedValue(value, depth) {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) && Math.abs(value) <= MAX_NUMBER ? value : null;
  if (typeof value === 'string') return value.slice(0, MAX_STRING);
  if (depth >= MAX_DEPTH) return null;
  if (Array.isArray(value)) return value.slice(0, MAX_ARRAY).map((item) => boundedValue(item, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).slice(0, MAX_KEYS)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      out[key.slice(0, 60)] = boundedValue(value[key], depth + 1);
    }
    return out;
  }
  return null;
}

/**
 * { ok, payload } with only the known summary fields, each bounded; { ok: false, reason } for a
 * body that is not an object or is larger than MAX_COMMERCE_BYTES once serialised.
 */
export function sanitizeCommercePayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, reason: 'not-an-object' };
  let size = 0;
  try {
    size = Buffer.byteLength(JSON.stringify(body));
  } catch {
    return { ok: false, reason: 'not-json' };
  }
  if (size > MAX_COMMERCE_BYTES) return { ok: false, reason: 'too-large' };
  const payload = {};
  for (const field of COMMERCE_FIELDS) {
    if (body[field] !== undefined) payload[field] = boundedValue(body[field], 0);
  }
  return { ok: true, payload };
}

// ── Visitor forms ────────────────────────────────────────────────────────────

export const MAX_FORM_FIELDS = 40;
export const MAX_FORM_VALUE = 5000;
export const MAX_FORM_NAME = 100;
export const MAX_FORM_TOTAL = 20_000;

/** null when the extracted fields are within the limits, else a short reason. */
export function formFieldsProblem(fields) {
  const entries = Object.entries(fields || {});
  if (entries.length > MAX_FORM_FIELDS) return 'too-many-fields';
  let total = 0;
  for (const [name, value] of entries) {
    if (name.length > MAX_FORM_NAME) return 'field-name-too-long';
    const length = String(value ?? '').length;
    if (length > MAX_FORM_VALUE) return 'field-too-long';
    total += name.length + length;
  }
  return total > MAX_FORM_TOTAL ? 'form-too-large' : null;
}

/**
 * Limits for one public endpoint, per window:
 *  - a call without a valid credential: at most `perSiteAddress` per (site, address group) and
 *    `perSiteHard` per site. Past `perSite` a call still goes through but the answer says overSoft,
 *    so the caller can count and log it. Forms use a soft site cap with a much higher hard one, so
 *    others cannot switch a site's form off; collect and commerce keep perSiteHard = perSite to
 *    bound what is stored;
 *  - a call with the site's valid credential: at most `perSiteCredential` per site, in a bucket of
 *    its own that calls without the credential cannot use up.
 * take() answers { ok, retryAfterSec, overSoft }; a refused call is not counted.
 */
export function createSiteRequestLimits({ windowMs = 60_000, perSiteAddress = 60, perSite = 600, perSiteHard = perSite, perSiteCredential = perSite, now } = {}) {
  const limiter = createWindowLimiter({ windowMs, max: Math.max(perSiteHard, perSiteCredential), ...(now ? { now } : {}) });
  return {
    take({ siteId, address, credentialValid = false }) {
      const site = clean(siteId).slice(0, 80) || '-';
      if (credentialValid) return { ...limiter.hit(`c:${site}`, perSiteCredential), overSoft: false };
      const pairKey = `p:${site}\n${addressGroup(address)}`;
      const pair = limiter.peek(pairKey, perSiteAddress);
      if (!pair.ok) return { ...pair, overSoft: false };
      const whole = limiter.peek(`s:${site}`, perSiteHard);
      if (!whole.ok) return { ...whole, overSoft: true };
      const overSoft = !limiter.peek(`s:${site}`, perSite).ok;
      limiter.hit(pairKey, perSiteAddress);
      limiter.hit(`s:${site}`, perSiteHard);
      return { ok: true, retryAfterSec: 0, overSoft };
    },
    reset() {
      limiter.reset();
    },
  };
}
