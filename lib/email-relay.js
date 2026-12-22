/**
 * relaySend: the hub's send pipeline for client-site email (CMS → hub → Brevo).
 *
 * Checks run in this order; the first failing one answers:
 *   1  x-email-key matches the site (current key, or the previous one inside its grace)  401 unauthorized
 *   2  Brevo is configured                                                               503 not_configured
 *   3  kill switch off / the opt-out record is readable                                  503 paused / suppressions_unavailable
 *   4  email on and the rollout lists the site / DPA accepted or attested (not for test) 403 not_enabled / dpa_missing
 *   5  the site is not suspended for this class                                          403 suspended
 *   6  the kind is entitled for the site                                                 403 not_entitled
 *   7  to.email is valid                                                                 400 bad_recipient
 *   8  html and the plain-text part at most 200 KB each, and html or text present          413 too_large / 400 empty_body
 *   9  subject 1-200 characters, ref present (every kind except test)                    400 bad_subject / bad_ref
 *   10 consent present (except test, double-opt-in, back-in-stock); campaign, winback and
 *      welcome need a grade other than 'unverified'                                      409 no_consent
 *   11 marketing kinds carry the sender identity block                                   422 sender_identity_missing
 *      the site has check time left: at most SITE_CHECK_CAP_MS of check time per
 *      SITE_CHECK_WINDOW_MS (siteCheckLimiter, shared with the lint route and owner
 *      notices)                                                                          429 rate_limited (reason check_budget, retryAfter, retryAt)
 *      checks 12-14 and the unsubscribe checks run as one job in the check pool
 *      (mailCheckPool, lib/email-check-worker.js), off the event loop; a full pool       429 rate_limited (reason busy, retryAfter, retryAt)
 *      a job past CHECK_BUDGET_MS is killed: a marketing kind is refused as below
 *      (markup too_complex); another kind is refused before its links passed (422
 *      link_not_allowed, reason too_complex) and while its footer is judged (422
 *      unsubscribe_hidden, reason too_complex), and gets the footer otherwise
 *   12 subject, html, text and the footer fields (shop name and sender lines) for every
 *      kind except welcome, double-opt-in and test. Disease names always count for a
 *      campaign or win-back; cart recovery, back-in-stock and review request follow the
 *      site's regulatedClaims flag. Treat wording follows that flag. An unknown kind is
 *      checked. The lint route uses the same rule. Markup the check does not model
 *      (reason markup_unsupported, `markup` names it) is refused for the same kinds, and
 *      so is a mail whose checks run past CHECK_BUDGET_MS (markup too_complex).       422 regulated_claims
 *   13 no script, noscript, iframe, SVG, MathML, plug-in or other refused element and no
 *      meta refresh (the markup a tokenizer could read differently)                      422 link_not_allowed (reason markup)
 *      every image is https on the site's hosts or an approved image host                422 image_not_allowed
 *   14 every link is mailto:/tel:, on the site's hosts or a path rule; no redirector and
 *      no nested http(s) URL anywhere in it. Tags inside comments, style, title and
 *      textarea are checked too, and so is every absolute URL anywhere in the HTML       422 link_not_allowed
 *      an html body must show the footer the relay adds (unsubscribeLinkVisible on
 *      the mail with the footer in place)                                                422 unsubscribe_hidden
 *      a check that fails with an error refuses the mail, whatever its kind              422 check_failed
 *   15 test sends go only to a confirmed owner or a listed test recipient                403 test_recipient
 *      testRecipientLock true, or a testRecipients list other than empty or the built-in default, locks every send   403 test_recipients
 *   16 the address is not suppressed for this site and kind                              409 suppressed
 *   17 not a duplicate of siteId:kind:ref:step                                           409 duplicate
 *   18 per-recipient frequency (per site)                                                429 recipient_rate
 *   19 quota                                                                             429 quota / 503 quota_unavailable
 * Then the message gets its unsubscribe token, the footer in every html body (a plain-text part gets it
 * unless it has its own {{unsubscribeUrl}}), https-only List-Unsubscribe plus
 * List-Unsubscribe-Post, X-Mailin-custom, an idempotency key and tags; it goes to Brevo (or the
 * safe-mode outbox) and one log line is appended. The From name is the hub's name for the site,
 * never the CMS's brand name. A Brevo refusal, or any error before Brevo accepted the message,
 * gives the quota back; a 400 that says this contact is blocked adds a global provider-blocked row
 * (account-level refusals never do). The heartbeat adminUrl is never consulted.
 *
 * The duplicate check holds across hub processes: the dedupe key is reserved in
 * email-relay-inflight.json under a file lock until the message's log line is written
 * (reserveRelayDedupe). `ref` loses every control character before it is used, so it never
 * carries a line break into a provider header.
 */
import { EMAIL_FILES, defaultEmailSettings, readEmailSettings, readEmailSite, readJson, withFileLock, writeJsonAtomic } from '../data/email-store.js';
import * as brevoClient from './brevo.js';
import { dpaAccepted, emailKindsForSite, fromAddress, senderDisplayName } from './email-site-config.js';
import * as emailLog from './email-log.js';
import { decodeHtmlEntities, stripInvisible } from './html-entities.js';
import { createEmailQuota } from './email-quota.js';
import { emailPlatformEnabled, findSiteByEmailKey, siteInRollout } from './email-site-auth.js';
import {
  addSuppression,
  applyPendingSuppressions,
  mintUnsubToken,
  noteGlobalRowSite,
  noteRelaySent,
  pendingSuppressionsExist,
  suppressionFor,
  suppressionsAvailable,
} from './email-unsubscribe.js';
import { resolveOwnerRecipients } from './owner-recipients.js';
import { hubEmailStopForSite } from './cancellation-stops.js';
import { enrollProofOrigin } from './site-credentials.js';
import { createCheckPool } from './email-check-pool.js';

/**
 * CPU budget for one mail check (claims lint, hiding model, unsubscribe checks). Every loop that can
 * grow with the mail calls budgetTick; inside withCheckBudget, a check that runs past its deadline
 * throws CheckBudgetExceeded. Marketing kinds are then refused (regulated_claims, reason
 * markup_unsupported, markup too_complex) before any quota is charged; for other kinds the relay
 * treats the link as not shown and adds its footer. Outside withCheckBudget nothing is limited.
 * An ordinary 200 KB mail takes 100-600 ms on a cold process of a busy machine; one second keeps
 * those inside the budget and still caps the worst case (a crafted mail) at about one second.
 */
export const CHECK_BUDGET_MS = 1000;
export class CheckBudgetExceeded extends Error {
  constructor() {
    super('too_complex');
    this.code = 'too_complex';
  }
}
let budgetDeadline = Infinity;
let budgetTicks = 0;
const BUDGET_STRIDE = 2048;
/**
 * Check time per site: the CPU time a site's sends and lints spent in the claims and unsubscribe
 * checks, summed over a rolling window (one-second slots), in memory per hub process. A site over
 * `capMs` in the last `windowMs` is refused (429 rate_limited, reason check_budget, Retry-After)
 * until enough of the window has passed, so one site key cannot keep the event loop busy. A check
 * stopped by its CPU budget counts the whole budget. At most `maxSites` sites are tracked (the least
 * recently used one is dropped first) and a site idle for a whole window is dropped.
 * `now` is the request time in ms (the relay's clock); check(site, now) → { ok, retryAfter (s) }.
 */
export const SITE_CHECK_CAP_MS = 10_000;
export const SITE_CHECK_WINDOW_MS = 60_000;
const SITE_CHECK_MAX_SITES = 2000;
export function createCheckTimeLimiter({ capMs = SITE_CHECK_CAP_MS, windowMs = SITE_CHECK_WINDOW_MS, maxSites = SITE_CHECK_MAX_SITES } = {}) {
  const slots = Math.max(1, Math.ceil(windowMs / 1000));
  const sites = new Map();
  const second = (now) => Math.floor(Number(now) / 1000);
  // The site's sum over the window ending at `sec`, with expired slots cleared.
  const sumAt = (entry, sec) => {
    let sum = 0;
    for (let k = 0; k < slots; k += 1) {
      if (entry.stamps[k] <= sec - slots) {
        entry.ms[k] = 0;
        entry.stamps[k] = -Infinity;
      } else sum += entry.ms[k];
    }
    return sum;
  };
  const dropIdle = (sec) => {
    // The least recently used sites come first: drop those idle for a whole window.
    for (const [key, entry] of sites) {
      if (entry.last > sec - slots) break;
      sites.delete(key);
    }
  };
  const check = (site, now) => {
    const sec = second(now);
    dropIdle(sec);
    const entry = sites.get(site);
    if (!entry) return { ok: true, retryAfter: 0 };
    let sum = sumAt(entry, sec);
    if (sum < capMs) return { ok: true, retryAfter: 0 };
    // Wait until the oldest slots that keep the sum at or over the cap have left the window.
    const order = [];
    for (let k = 0; k < slots; k += 1) if (entry.ms[k] > 0) order.push(k);
    order.sort((x, y) => entry.stamps[x] - entry.stamps[y]);
    let retryAfter = slots;
    for (const k of order) {
      sum -= entry.ms[k];
      if (sum < capMs) {
        retryAfter = Math.max(1, entry.stamps[k] + slots - sec);
        break;
      }
    }
    return { ok: false, retryAfter };
  };
  const charge = (site, ms, now) => {
    if (!site || !(ms > 0)) return;
    const sec = second(now);
    let entry = sites.get(site);
    if (entry) sites.delete(site);
    else entry = { ms: new Float64Array(slots), stamps: new Float64Array(slots).fill(-Infinity), last: sec };
    const k = ((sec % slots) + slots) % slots;
    if (entry.stamps[k] !== sec) {
      entry.ms[k] = 0;
      entry.stamps[k] = sec;
    }
    entry.ms[k] += ms;
    entry.last = sec;
    sites.set(site, entry);
    while (sites.size > maxSites) sites.delete(sites.keys().next().value);
  };
  const used = (site, now) => {
    const entry = sites.get(site);
    return entry ? sumAt(entry, second(now)) : 0;
  };
  return { check, charge, used, size: () => sites.size };
}
/** The hub process's check-time limiter (the relay and the lint route share it). */
export const siteCheckLimiter = createCheckTimeLimiter();

/** Counts `weight` units of work; every BUDGET_STRIDE units the clock is read. */
export function budgetTick(weight = 1) {
  budgetTicks += weight;
  if (budgetTicks < BUDGET_STRIDE) return;
  budgetTicks = 0;
  if (budgetDeadline !== Infinity && performance.now() > budgetDeadline) throw new CheckBudgetExceeded();
}
/** Runs fn with a deadline `until` (a performance.now() time; an outer, earlier deadline still holds). */
export function withCheckBudget(until, fn) {
  const outer = budgetDeadline;
  budgetDeadline = Math.min(outer, until);
  budgetTicks = BUDGET_STRIDE;
  try {
    if (performance.now() > budgetDeadline) throw new CheckBudgetExceeded();
    return fn();
  } finally {
    budgetDeadline = outer;
  }
}


export const KIND_CLASS = Object.freeze({
  'cart-recovery': 'p1',
  'back-in-stock': 'p1',
  test: 'p1',
  'double-opt-in': 's',
  welcome: 's',
  'review-request': 'p2',
  winback: 'p2',
  campaign: 'p3',
});
const NO_CONSENT_KINDS = new Set(['test', 'double-opt-in', 'back-in-stock']);
const VERIFIED_CONSENT_KINDS = new Set(['campaign', 'winback', 'welcome']);
const NO_SENDER_KINDS = new Set(['test', 'double-opt-in']);
/** Order, receipt and password are not kinds here. These three are the transactional ones that are. */
export const TRANSACTIONAL_KINDS = new Set(['welcome', 'double-opt-in', 'test']);

/** True for campaign, winback, and every other non-transactional kind this relay sends. */
export function isMarketingKind(kind) {
  const name = String(kind ?? '').trim().slice(0, 40);
  return Object.hasOwn(KIND_CLASS, name) && !TRANSACTIONAL_KINDS.has(name);
}

/** Welcome, double-opt-in and test. The claims check skips these and no other kind. */
export function isTransactionalKind(kind) {
  if (typeof kind !== 'string') return false;
  return TRANSACTIONAL_KINDS.has(kind.trim().slice(0, 40));
}
/** Kinds counted against the per-recipient daily cap (consented marketing). */
const FREQUENCY_KINDS = new Set(['welcome', 'cart-recovery', 'review-request', 'winback', 'campaign']);
const PLACEHOLDERS = new Set(['{{unsubscribeUrl}}', '{{preferencesUrl}}']);
export const MAX_HTML_BYTES = 200 * 1024;
export const MAX_SUBJECT = 200;
const EMAIL_RE = /^[^\s@<>,;"']+@[^\s@<>,;"']+\.[^\s@<>,;"']+$/;
const DEFAULT_PUBLIC_BASE = 'https://asoldi.com';
const BRAND_WRITE_EVERY_MS = 60_000;

function clean(value, max = 500) {
  return String(value ?? '').trim().slice(0, max);
}

function recipientList(list) {
  return (Array.isArray(list) ? list : []).map((entry) => clean(entry, 320).toLowerCase()).filter(Boolean);
}

function sameRecipients(left, right) {
  if (left.length !== right.length) return false;
  const a = [...left].sort();
  const b = [...right].sort();
  return a.every((value, index) => value === b[index]);
}

/**
 * A platform send lock. Empty is off. The built-in default list only feeds the test-kind allowlist.
 * shortcut: treating that default as a lock would refuse every customer send, upgrade when the default list is empty.
 */
function platformTestLock(settings) {
  const list = recipientList(settings?.testRecipients);
  // The stored flag is the explicit lock: it holds for any list, the default pair included (an empty list refuses every send).
  if (settings?.testRecipientLock === true) return new Set(list);
  if (!list.length) return null;
  if (sameRecipients(list, recipientList(defaultEmailSettings().testRecipients))) return null;
  return new Set(list);
}

/** Control characters (C0, DEL, C1, line and paragraph separators) removed. */
export function withoutControls(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f\p{Zl}\p{Zp}]/gu, '');
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function fail(status, code, extra = {}) {
  return { status, body: { ok: false, code, ...extra } };
}

/* ------------------------------------------------------------------ hosts and link rules */

function bareHost(value) {
  return clean(value, 300).toLowerCase().replace(/\.$/, '');
}

/** The site's own hosts: its domain and the www variant. */
export function siteHosts(site) {
  const origin = enrollProofOrigin(site?.domain);
  if (!origin) return [];
  const host = bareHost(new URL(origin).hostname);
  const apex = host.startsWith('www.') ? host.slice(4) : host;
  return [apex, `www.${apex}`];
}

function normalizedHostList(list) {
  return (Array.isArray(list) ? list : []).map((entry) => {
    const text = clean(entry, 300);
    try {
      return bareHost(new URL(text.includes('://') ? text : `https://${text}`).hostname);
    } catch {
      return '';
    }
  }).filter(Boolean);
}

function allowedLinkHosts(site, emailSite) {
  return new Set([...siteHosts(site), ...normalizedHostList(emailSite?.allowHosts)]);
}

function allowedImageHosts(site, emailSite, settings) {
  return new Set([
    ...allowedLinkHosts(site, emailSite),
    ...normalizedHostList(emailSite?.allowImageHosts),
    ...normalizedHostList(settings?.links?.imageHosts),
  ]);
}

/** Named references (HTML names, case as written) that can rebuild a scheme, host or separator. */
const NAMED_ENTITIES = new Map(Object.entries({
  colon: ':', sol: '/', bsol: '\\', period: '.', commat: '@', quest: '?', num: '#', percnt: '%', equals: '=',
  plus: '+', comma: ',', semi: ';', excl: '!', lpar: '(', rpar: ')', lowbar: '_', Tab: '\t', NewLine: '\n',
  quot: '"', QUOT: '"', apos: "'", lt: '<', LT: '<', gt: '>', GT: '>',
}));

function codePointText(code) {
  return Number.isFinite(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '�';
}

/** Character references decoded once: numeric, the named ones above, then &amp;. */
function decodeEntities(value) {
  return String(value)
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => codePointText(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);?/g, (_, dec) => codePointText(Number.parseInt(dec, 10)))
    .replace(/&([A-Za-z]+);/g, (whole, name) => NAMED_ENTITIES.get(name) ?? whole)
    .replace(/&amp;/gi, '&');
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** True when the text, raw or percent-decoded up to twice, carries an http(s) URL. */
function carriesNestedUrl(text) {
  let current = String(text || '');
  for (let i = 0; i < 3; i += 1) {
    if (/https?:\/\//i.test(current) || /https?:\\\/\\\//i.test(current) || /https?%3a/i.test(current)) return true;
    const next = safeDecode(current.replace(/\+/g, ' '));
    if (next === current) break;
    current = next;
  }
  return false;
}

/** True when the value, trimmed, raw or percent-decoded up to twice, starts with two slashes or backslashes. */
function startsProtocolRelative(value) {
  let current = String(value || '');
  for (let i = 0; i < 3; i += 1) {
    const flat = current.replace(/[\t\n\r]/g, '').trim();
    if (/^[\\/]{2}/.test(flat) || /^https?:/i.test(flat)) return true;
    const next = safeDecode(current);
    if (next === current) break;
    current = next;
  }
  return false;
}

/**
 * The nested-URL rule on a parsed URL (the parser turns a backslash after the host into a slash
 * and keeps percent-encoded slashes): an http(s) URL anywhere in its path, query or fragment; a
 * path that starts with '//'; or a query value or fragment that starts with two slashes or
 * backslashes (a protocol-relative address), raw or percent-decoded.
 */
function nestedInParsedUrl(url) {
  if (carriesNestedUrl(`${url.pathname}${url.search}${url.hash}`)) return true;
  if (url.pathname.startsWith('//') || startsProtocolRelative(url.pathname)) return true;
  for (const value of url.searchParams.values()) if (startsProtocolRelative(value)) return true;
  for (const part of url.search.replace(/^\?/, '').split('&')) {
    const eq = part.indexOf('=');
    if (startsProtocolRelative(eq >= 0 ? part.slice(eq + 1) : part)) return true;
  }
  return startsProtocolRelative(url.hash.replace(/^#/, ''));
}

/** The raw text after the host (as written) or the parsed URL carries another URL. */
function nestedUrl(raw, url) {
  const rest = raw.slice(raw.indexOf('//') + 2);
  const afterHost = rest.slice(Math.max(0, rest.search(/[/?#]/)) || rest.length);
  return carriesNestedUrl(afterHost) || nestedInParsedUrl(url);
}

function globToRegExp(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === '*') out += '.*';
    else if (ch === '[') {
      const end = glob.indexOf(']', i + 1);
      if (end > i + 1) {
        out += `[${glob.slice(i + 1, end).replace(/[\\^]/g, '\\$&')}]`;
        i = end;
      } else out += '\\[';
    } else out += ch.replace(/[.+?^${}()|\\\]]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

function pathMatches(globs, path) {
  return (Array.isArray(globs) ? globs : []).some((glob) => globToRegExp(String(glob)).test(path));
}

function hostDenied(host, denyHosts) {
  return (Array.isArray(denyHosts) ? denyHosts : []).some((entry) => {
    const deny = bareHost(entry);
    return deny && (host === deny || host.endsWith(`.${deny}`));
  });
}

function pathDenied(host, path, denyPaths) {
  return (Array.isArray(denyPaths) ? denyPaths : []).some((entry) => {
    const text = clean(entry, 300).toLowerCase();
    const slash = text.indexOf('/');
    if (slash <= 0) return false;
    const denyHost = text.slice(0, slash);
    const denyPath = text.slice(slash);
    return host === denyHost && path.toLowerCase().startsWith(denyPath);
  });
}

/** Verdict for one link (href). { ok, reason, host }. */
export function checkLinkUrl(raw, { site, emailSite = null, settings = null } = {}) {
  const href = decodeEntities(clean(raw, 4000)).trim();
  if (!href) return { ok: false, reason: 'empty', host: '' };
  if (PLACEHOLDERS.has(href)) return { ok: true, reason: 'placeholder', host: '' };
  if (href.startsWith('#')) return { ok: true, reason: 'fragment', host: '' };
  if (/^(mailto|tel):/i.test(href)) return { ok: true, reason: 'contact', host: '' };
  let url;
  try {
    url = new URL(href);
  } catch {
    return { ok: false, reason: 'relative', host: '' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { ok: false, reason: 'scheme', host: '' };
  const host = bareHost(url.hostname);
  if (url.username || url.password) return { ok: false, reason: 'credentials', host };
  if (nestedUrl(href, url)) return { ok: false, reason: 'nested_url', host };
  const links = settings?.links || {};
  if (hostDenied(host, links.denyHosts)) return { ok: false, reason: 'redirector', host };
  if (pathDenied(host, url.pathname, links.denyPaths)) return { ok: false, reason: 'redirector', host };
  if (allowedLinkHosts(site, emailSite).has(host)) return { ok: true, reason: 'site', host };
  for (const rule of Array.isArray(links.rules) ? links.rules : []) {
    if (bareHost(rule?.host) !== host) continue;
    if (pathMatches(rule.deny, url.pathname)) return { ok: false, reason: 'rule_denied', host };
    if (pathMatches(rule.paths, url.pathname)) return { ok: true, reason: 'rule', host };
    return { ok: false, reason: 'rule_path', host };
  }
  return { ok: false, reason: 'host_not_allowed', host };
}

/** Verdict for one image URL. { ok, reason, host }. */
export function checkImageUrl(raw, { site, emailSite = null, settings = null } = {}) {
  const src = decodeEntities(clean(raw, 4000)).trim();
  let url;
  try {
    url = new URL(src);
  } catch {
    return { ok: false, reason: 'relative', host: '' };
  }
  const host = bareHost(url.hostname);
  if (url.protocol !== 'https:') return { ok: false, reason: 'scheme', host };
  if (url.username || url.password) return { ok: false, reason: 'credentials', host };
  if (nestedUrl(src, url)) return { ok: false, reason: 'nested_url', host };
  if (!allowedImageHosts(site, emailSite, settings).has(host)) return { ok: false, reason: 'host_not_allowed', host };
  return { ok: true, reason: 'allowed', host };
}

/* ------------------------------------------------------------------ markup scanner */

const SPACE = new Set([' ', '\t', '\n', '\r', '\f']);
/** Elements whose content an HTML tokenizer reads as text up to the matching end tag. */
const OPAQUE_ELEMENTS = new Set(['style', 'title', 'textarea']);
const OPAQUE_END = new Map([...OPAQUE_ELEMENTS].map((name) => [name, new RegExp(`</${name}[\\t\\n\\f\\r />]`, 'gi')]));
/**
 * Elements refused outright (422 link_not_allowed, reason 'markup'). Scripts and the other text-only
 * elements whose end a parser finds by rules that depend on scripting or nesting; SVG and MathML,
 * where the tokenizer rules change; embedded documents and plug-ins. Mail clients drop them all,
 * so a mail template never needs one.
 */
const REFUSED_ELEMENTS = new Set(['script', 'noscript', 'plaintext', 'xmp', 'iframe', 'noembed', 'noframes', 'svg', 'math', 'object', 'embed', 'applet', 'frame', 'frameset', 'portal']);
const COMMENT_END = /--!?>/g;
const OUTLOOK_ENDIF = /<!\[endif\]/gi;
const LINK_ATTRS = new Set(['href', 'action', 'formaction', 'cite', 'longdesc', 'manifest']);
const LINK_LIST_ATTRS = new Set(['ping']);
const IMAGE_ATTRS = new Set(['src', 'background', 'poster', 'lowsrc', 'dynsrc']);
const SRCSET_ATTRS = new Set(['srcset', 'imagesrcset']);
/** Hosts of XML namespace and DTD identifiers (xmlns="http://www.w3.org/1999/xhtml"), never fetched. */
const IDENTIFIER_HOSTS = new Set(['www.w3.org', 'w3.org', 'schemas.microsoft.com']);

function isAsciiAlpha(ch) {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
}

function asciiLower(text) {
  return text.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

/**
 * One tag from the character after '<' (or '</'): its name and attributes, read as the HTML
 * tokenizer reads them (quotes only open a value right after '=', so a '>' inside a quoted value
 * never ends the tag). Returns { name, attrs, end } with end at the closing '>' (or the input end).
 */
function readTag(source, from) {
  const n = source.length;
  let j = from;
  while (j < n && !SPACE.has(source[j]) && source[j] !== '>' && source[j] !== '/') j += 1;
  const name = asciiLower(source.slice(from, j));
  const attrs = [];
  let selfClosing = false;
  while (j < n && source[j] !== '>') {
    if (SPACE.has(source[j]) || source[j] === '/') {
      selfClosing = source[j] === '/' && source[j + 1] === '>';
      j += 1;
      continue;
    }
    const nameStart = j;
    while (j < n && !SPACE.has(source[j]) && source[j] !== '>' && source[j] !== '/' && !(source[j] === '=' && j > nameStart)) j += 1;
    const attrName = asciiLower(source.slice(nameStart, j));
    let k = j;
    while (k < n && SPACE.has(source[k])) k += 1;
    let value = '';
    if (source[k] === '=') {
      k += 1;
      while (k < n && SPACE.has(source[k])) k += 1;
      const quote = source[k];
      if (quote === '"' || quote === "'") {
        const close = source.indexOf(quote, k + 1);
        value = source.slice(k + 1, close < 0 ? n : close);
        k = close < 0 ? n : close + 1;
      } else {
        const start = k;
        while (k < n && !SPACE.has(source[k]) && source[k] !== '>') k += 1;
        value = source.slice(start, k);
      }
      j = k;
    }
    if (attrName) attrs.push([attrName, value]);
  }
  return { name, attrs, end: j, selfClosing };
}

function indexOrEnd(source, needle, from) {
  const at = source.indexOf(needle, from);
  return at < 0 ? source.length : at;
}

/** Start tags in a stretch the tokenizer reads as text (a comment, a style block): no states. */
function scanFlat(text, out) {
  let i = 0;
  while (i < text.length) {
    budgetTick();
    const lt = text.indexOf('<', i);
    if (lt < 0) return;
    if (!isAsciiAlpha(text[lt + 1] || '')) {
      i = lt + 1;
      continue;
    }
    const tag = readTag(text, lt + 1);
    out.push({ name: tag.name, attrs: tag.attrs, hidden: true });
    i = tag.end + 1;
  }
}

/**
 * Block-level tags become a space in the spaced reading (a mail client starts a new line or cell
 * there); every other tag joins with nothing. The flat reading joins block tags with nothing too.
 */
const BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'br', 'caption', 'center', 'dd', 'details', 'dialog', 'dir', 'div', 'dl', 'dt',
  'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'legend',
  'li', 'listing', 'main', 'menu', 'nav', 'ol', 'p', 'pre', 'section', 'summary', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead',
  'tr', 'ul',
]);

function tagSpanEnd(source, tag) {
  return tag.end < source.length && source[tag.end] === '>' ? tag.end + 1 : tag.end;
}

/**
 * Where a raw-text element ends. `close` is the '<' of the end tag (or the source length when
 * the element is unclosed); `end` is just after that end tag. The scan index must move to `close`,
 * otherwise each later start tag searches the rest of the source again.
 */
function rawElementBounds(source, name, from) {
  const re = new RegExp(`</${name}(?:[\\t\\n\\f\\r />]|$)`, 'ig');
  re.lastIndex = from;
  const match = re.exec(source);
  if (!match) return { close: source.length, end: source.length };
  const gt = source.indexOf('>', match.index);
  return { close: match.index, end: gt < 0 ? source.length : gt + 1 };
}

/** Alt, title, and the text a form control shows (value, placeholder, label). Checked as their own segments. */
const VISIBLE_ATTRS = new Set(['alt', 'title', 'value', 'placeholder', 'label']);

function isCssSpace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

function endOfCssString(css, i) {
  const q = css[i];
  let k = i + 1;
  while (k < css.length) {
    budgetTick();
    if (css[k] === '\\') { k += 2; continue; }
    if (css[k] === q) return k + 1;
    k += 1;
  }
  return css.length;
}

function readCssEscape(css, i) {
  let k = i + 1;
  if (k >= css.length) return k;
  if (/[0-9a-fA-F]/.test(css[k])) {
    let h = 0;
    while (k < css.length && h < 6 && /[0-9a-fA-F]/.test(css[k])) { k += 1; h += 1; }
    if (k < css.length && isCssSpace(css[k])) k += 1;
    return k;
  }
  if (css[k] !== '\n' && css[k] !== '\r' && css[k] !== '\f') return k + 1;
  return k;
}

function isIdentStart(css, i) {
  const ch = css[i];
  if (!ch) return false;
  if (ch === '\\' || ch === '_' || /[A-Za-z]/.test(ch) || ch.charCodeAt(0) > 127) return true;
  if (ch !== '-') return false;
  const next = css[i + 1] || '';
  return next === '-' || next === '\\' || next === '_' || /[A-Za-z]/.test(next) || (next && next.charCodeAt(0) > 127);
}

function readCssIdent(css, i) {
  const start = i;
  if (css[i] === '-') i += 1;
  while (i < css.length) {
    budgetTick();
    const ch = css[i];
    if (ch === '\\') { i = readCssEscape(css, i); continue; }
    if (/[A-Za-z0-9_-]/.test(ch) || ch.charCodeAt(0) > 127) { i += 1; continue; }
    break;
  }
  if (i === start) i += 1;
  return { raw: css.slice(start, i), end: i };
}

function readCssValue(css, i) {
  const start = i;
  while (i < css.length) {
    budgetTick();
    const ch = css[i];
    if (ch === '"' || ch === "'") { i = endOfCssString(css, i); continue; }
    if ((ch === 'u' || ch === 'U') && css.slice(i, i + 4).toLowerCase() === 'url(') {
      // An unquoted url() runs to the next ')': a ';' or '{' inside a data: URL does not end the value.
      let k = i + 4;
      while (k < css.length && isCssSpace(css[k])) k += 1;
      if (css[k] === '"' || css[k] === "'") { i = k; continue; }
      const close = css.indexOf(')', k);
      i = close < 0 ? css.length : close + 1;
      continue;
    }
    if (ch === ';' || ch === '{' || ch === '}') break;
    i += 1;
  }
  return { text: css.slice(start, i), end: i };
}

/** Pieces of one `content` value: quoted strings (CSS-unescaped) and attr() names, in order. */
function contentParts(value) {
  const parts = [];
  let i = 0;
  const n = value.length;
  while (i < n) {
    budgetTick();
    const ch = value[i];
    if (ch === '"' || ch === "'") {
      const end = endOfCssString(value, i);
      const closed = value[end - 1] === ch;
      parts.push({ text: cssUnescape(value.slice(i + 1, closed ? end - 1 : end)) });
      i = end;
      continue;
    }
    if ((ch === 'a' || ch === 'A') && /^attr\s*\(/i.test(value.slice(i, i + 16))) {
      const open = value.indexOf('(', i);
      let k = open + 1;
      while (k < n && isCssSpace(value[k])) k += 1;
      const nameStart = k;
      while (k < n && value[k] !== ')' && value[k] !== ',' && !isCssSpace(value[k])) {
        k = value[k] === '\\' ? readCssEscape(value, k) : k + 1;
      }
      const name = cssUnescape(value.slice(nameStart, k)).toLowerCase();
      const fallbacks = [];
      let depth = 1;
      k = open + 1;
      while (k < n && depth > 0) {
        const c = value[k];
        if (c === '"' || c === "'") {
          const end = endOfCssString(value, k);
          const closed = value[end - 1] === c;
          if (depth === 1) fallbacks.push(cssUnescape(value.slice(k + 1, closed ? end - 1 : end)));
          k = end;
          continue;
        }
        if (c === '(') depth += 1;
        else if (c === ')') depth -= 1;
        if (depth > 0) k += 1;
      }
      if (name) parts.push({ attr: name, fallbacks });
      i = depth === 0 ? k + 1 : n;
      continue;
    }
    i += 1;
  }
  return parts;
}

/**
 * Declarations whose quoted strings a client never paints: font names (any property ending in
 * font-family, so Word's mso-bidi-font-family and the like too), font feature tags and sources,
 * Word's mso-style-* names, grid area names, animation names and Outlook/IE filters. A quoted string
 * with a letter in any other declaration is refused (content, quotes, list-style, @counter-style
 * symbols/prefix/suffix, text-overflow ...).
 */
const CSS_STRING_SAFE_PROPS = new Set([
  'font', 'font-feature-settings', 'font-variation-settings', 'font-language-override',
  'src', 'filter', 'mso-font-alt', 'grid', 'grid-template', 'grid-template-areas', 'animation', 'animation-name',
]);

function cssStringsNeverPainted(prop) {
  return CSS_STRING_SAFE_PROPS.has(prop) || prop.endsWith('font-family') || prop.startsWith('mso-style-');
}

/** Functions whose string argument is a name or a location, never painted text. */
const CSS_STRING_SAFE_FUNCTIONS = new Set(['url', 'src', 'image-set', 'format', 'local', 'tech']);
/** Counter styles that paint digits or a bullet, never a letter. Every other style (lower-alpha, roman, a custom one) can. */
const CSS_DIGIT_COUNTER_STYLES = new Set(['decimal', 'decimal-leading-zero', 'disc', 'circle', 'square', 'none', 'disclosure-open', 'disclosure-closed']);
const CSS_LETTER = /\p{L}/u;

/** True when the text shows a letter, also once compatibility forms (circled, fullwidth, math letters) are folded. */
function hasLetter(text) {
  const value = String(text || '');
  if (CSS_LETTER.test(value)) return true;
  return /[^\x00-\x7f]/.test(value) && CSS_LETTER.test(value.normalize('NFKC'));
}

function cssPropName(raw) {
  return cssUnescape(raw).toLowerCase().replace(/^-(?:webkit|moz|ms|o)-/, '');
}

/** The attribute name attr() reads: its first argument (CSS-unescaped, lowercase), or '' when that is not a plain name. */
function attrArgumentName(arg) {
  const text = String(arg || '').trim();
  if (!text || !isIdentStart(text, 0)) return '';
  const ident = readCssIdent(text, 0);
  const rest = text.slice(ident.end).trim();
  // `attr(name type(<string>))`, `attr(name string)` and `attr(name px)` all read the attribute `name`.
  if (rest && !/^[A-Za-z(<%]/.test(rest)) return '';
  return cssUnescape(ident.raw).toLowerCase();
}

/** True when a counter()/counters() style argument can only paint digits or a bullet. */
function digitCounterStyle(arg) {
  const text = String(arg || '').trim();
  if (!text) return true;
  if (/^symbols\s*\(/i.test(text)) return true; // its strings are checked as painted strings
  if (!isIdentStart(text, 0)) return false;
  const ident = readCssIdent(text, 0);
  if (text.slice(ident.end).trim()) return false;
  return CSS_DIGIT_COUNTER_STYLES.has(cssUnescape(ident.raw).toLowerCase());
}

/**
 * One CSS value read once: the quoted strings a client can paint (CSS-unescaped, skipping url(),
 * image-set(), format(), local()), the attribute names of every attr() (function names are
 * unescaped, so `\61 ttr(` counts), whether an attr() names something that is not a plain attribute,
 * and whether a counter()/counters() paints with a letter style.
 */
function cssValueParts(value) {
  const strings = [];
  const attrs = [];
  let unreadAttr = false;
  let letterCounter = false;
  const stack = [];
  let safe = 0;
  let i = 0;
  const n = value.length;
  const finish = (frame, end) => {
    frame.args.push(value.slice(frame.from, end));
    if (frame.safe) safe -= 1;
    if (frame.name === 'attr') {
      const name = attrArgumentName(frame.args[0]);
      if (name) attrs.push(name);
      else unreadAttr = true;
    } else if (frame.name === 'counter' || frame.name === 'counters') {
      const style = frame.args[frame.name === 'counter' ? 1 : 2];
      if (style !== undefined && !digitCounterStyle(style)) letterCounter = true;
    }
  };
  while (i < n) {
    budgetTick();
    const ch = value[i];
    if (ch === '"' || ch === "'") {
      const end = endOfCssString(value, i);
      const closed = end > i && value[end - 1] === ch;
      if (safe === 0) strings.push(cssUnescape(value.slice(i + 1, closed ? end - 1 : end)));
      i = end;
      continue;
    }
    if (ch === '(') {
      stack.push({ name: '', safe: false, from: i + 1, args: [] });
      i += 1;
      continue;
    }
    if (ch === ',' && stack.length) {
      const top = stack[stack.length - 1];
      top.args.push(value.slice(top.from, i));
      top.from = i + 1;
      i += 1;
      continue;
    }
    if (ch === ')') {
      const top = stack.pop();
      if (top) finish(top, i);
      i += 1;
      continue;
    }
    if (isIdentStart(value, i)) {
      const ident = readCssIdent(value, i);
      if (value[ident.end] === '(') {
        const name = cssPropName(ident.raw);
        const safeFn = CSS_STRING_SAFE_FUNCTIONS.has(name);
        stack.push({ name, safe: safeFn, from: ident.end + 1, args: [] });
        if (safeFn) safe += 1;
        i = ident.end + 1;
      } else {
        i = ident.end;
      }
      continue;
    }
    i += 1;
  }
  // An unclosed function runs to the end of the value.
  while (stack.length) finish(stack.pop(), n);
  return { strings, attrs, unreadAttr, letterCounter };
}

/** The at-rule name of a block prelude (`@media` -> 'media'), CSS-unescaped, or '' for a selector. */
function atRuleName(prelude) {
  if (prelude[0] !== '@' || !isIdentStart(prelude, 1)) return '';
  return cssPropName(readCssIdent(prelude, 1).raw);
}

/** True for `@media print` (every query in the list is print, `only print` or print with features). */
/**
 * True when every query of an @media prelude needs prefers-color-scheme: dark: the feature is one of
 * the parts joined by `and` (`screen and (max-width:600px) and (prefers-color-scheme: dark)`), with
 * no `not` and no `or` anywhere.
 */
function darkOnlyMedia(prelude) {
  const queries = prelude.replace(/^@[^\s(]*/, '').split(',').map((query) => query.trim().toLowerCase());
  return queries.length > 0 && queries.every((query) => !/\b(?:not|or)\b/.test(query)
    && query.split(/\s+and\s+/).some((part) => /^\(\s*prefers-color-scheme\s*:\s*dark\s*\)$/.test(part.trim())));
}

function printOnlyMedia(prelude) {
  const queries = prelude.replace(/^@[^\s(]*/, '').split(',').map((query) => query.trim().toLowerCase());
  return queries.length > 0 && queries.every((query) => /^(?:only\s+)?print(?:$|\s)/.test(query));
}

/**
 * `content` declarations (one entry each; the property name is unescaped first, so `c\6f ntent` counts),
 * the attribute names any declaration reads with attr() (also through a custom property), and whether
 * the CSS can paint a letter on its own: a painted quoted string with a letter, a counter with a letter
 * style, an @counter-style rule, or an attr() that does not name a plain attribute. Declarations are read
 * inside a rule body (or everywhere when `inline`, for a style attribute); strings in selectors, @import
 * and the like are not painted. attr() inside `@media print` is not read (a printed link address).
 */
function readCssGenerated(css, { inline = false } = {}) {
  const cleaned = stripCssComments(String(css || ''));
  const decls = [];
  const attrs = [];
  let letters = false;
  // One entry per open block: true inside @media print.
  const blocks = [];
  let preludeFrom = 0;
  let i = 0;
  const n = cleaned.length;
  while (i < n) {
    budgetTick();
    const ch = cleaned[i];
    if (ch === '"' || ch === "'") { i = endOfCssString(cleaned, i); continue; }
    if (ch === '{') {
      const prelude = cleaned.slice(preludeFrom, i).trim();
      const at = atRuleName(prelude);
      if (at === 'counter-style') letters = true;
      const inPrint = blocks.length > 0 && blocks[blocks.length - 1];
      blocks.push(inPrint || (at === 'media' && printOnlyMedia(prelude)));
      preludeFrom = i + 1;
      i += 1;
      continue;
    }
    if (ch === '}') { blocks.pop(); preludeFrom = i + 1; i += 1; continue; }
    if (ch === ';') { preludeFrom = i + 1; i += 1; continue; }
    if (!isIdentStart(cleaned, i)) { i += 1; continue; }
    const ident = readCssIdent(cleaned, i);
    let k = ident.end;
    while (k < n && isCssSpace(cleaned[k])) k += 1;
    if (cleaned[k] !== ':' || !(inline || blocks.length > 0)) { i = ident.end; continue; }
    const value = readCssValue(cleaned, k + 1);
    // A value that ends at '{' was a nested selector (`a:hover {`), not a declaration.
    if (cleaned[value.end] === '{') { i = value.end; continue; }
    const prop = cssUnescape(ident.raw).toLowerCase();
    const parts = cssValueParts(value.text);
    if (!cssStringsNeverPainted(cssPropName(ident.raw))) {
      for (const text of parts.strings) if (hasLetter(text)) letters = true;
    }
    if (parts.letterCounter) letters = true;
    const inPrint = blocks.length > 0 && blocks[blocks.length - 1];
    if (!inPrint) {
      for (const name of parts.attrs) attrs.push(name);
      if (parts.unreadAttr) letters = true;
    }
    if (prop === 'content') {
      const found = contentParts(value.text);
      if (found.length) decls.push(found);
    }
    i = value.end;
  }
  return { decls, attrs, letters };
}

/** How many distinct attribute values, and how much joined text, one scan will read. Past this, refuse. */
const CONTENT_VALUE_CAP = 256;
const CONTENT_JOIN_CAP = 64;
const CONTENT_JOIN_BYTES = 32 * 1024;
/** attr() parts plus their fallback strings in one `content` declaration. Past this, refuse. */
const CONTENT_ATTR_PARTS_CAP = 16;

function contentDeclKey(parts) {
  let key = '';
  for (const part of parts) {
    budgetTick();
    if (part.attr) key += `\u0001a${part.attr}\u0002${(part.fallbacks || []).join('\u0002')}`;
    else key += `\u0001t${part.text}`;
  }
  return key;
}

/**
 * One map of attribute name to its values for the whole scan. Identical declarations are read once.
 * Each value is pushed once per name. Joins are capped; past the cap the scan overflows and the
 * message is refused (a client could still paint a word we did not read). So is a declaration with
 * more than CONTENT_ATTR_PARTS_CAP attr() parts and fallback strings. The empty string is always
 * one attr() value, because a client that ignores the attribute paints nothing there. Every join
 * is built in one pass over the declaration.
 * Returns { overflow }: true when a cap was passed. (Letters in an attr() value are refused by
 * attrValuesHaveLetters, for every declaration, not only content.)
 */
function applyContentDeclarations(decls, tags, segments) {
  const seen = new Set();
  const unique = [];
  for (const decl of decls) {
    let attrParts = 0;
    for (const part of decl) if (part.attr) attrParts += 1 + (part.fallbacks ? part.fallbacks.length : 0);
    budgetTick(decl.length);
    if (attrParts > CONTENT_ATTR_PARTS_CAP) return { overflow: true };
    const key = contentDeclKey(decl);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(decl);
  }
  const names = new Set();
  for (const decl of unique) for (const part of decl) if (part.attr) names.add(part.attr);
  const map = new Map();
  for (const name of names) map.set(name, new Set());
  const truncated = new Set();
  let overflow = false;
  if (map.size) {
    for (const tag of tags) {
      budgetTick(tag.attrs.length);
      for (const [attr, value] of tag.attrs) {
        const set = map.get(attr);
        if (!set || truncated.has(attr)) continue;
        if (set.size >= CONTENT_VALUE_CAP) {
          overflow = true;
          truncated.add(attr);
          continue;
        }
        set.add(value);
      }
    }
  }
  const pushed = new Set();
  let joinCount = 0;
  let joinBytes = 0;
  const pushJoin = (parts) => {
    if (overflow) return;
    let bytes = 0;
    for (const part of parts) bytes += String(part.attr || part.css || '').length;
    budgetTick(parts.length);
    joinCount += 1;
    joinBytes += bytes;
    if (joinCount > CONTENT_JOIN_CAP || joinBytes > CONTENT_JOIN_BYTES) {
      overflow = true;
      return;
    }
    segments.push({ kind: 'join', parts });
  };
  for (const parts of unique) {
    budgetTick(parts.length);
    const used = new Set();
    let attrCount = 0;
    for (const part of parts) {
      if (!part.attr) continue;
      attrCount += 1;
      if (used.has(part.attr)) continue;
      used.add(part.attr);
      if (pushed.has(part.attr)) continue;
      pushed.add(part.attr);
      if (truncated.has(part.attr)) continue;
      const set = map.get(part.attr);
      if (!set) continue;
      for (const value of set) if (value) segments.push({ kind: 'attr', value });
    }
    let staticText = '';
    for (const part of parts) if (!part.attr) staticText += part.text;
    // A missing attribute paints the fallback string, so that string is its own segment: the static
    // text before the attr(), the fallback, then the static text after it.
    let before = 0;
    for (const part of parts) {
      if (!part.attr) {
        before += part.text.length;
        continue;
      }
      for (const fb of part.fallbacks || []) {
        budgetTick((staticText.length >> 6) + 1);
        const joined = staticText.slice(0, before) + fb + staticText.slice(before);
        if (joined) segments.push({ kind: 'css', value: joined });
      }
    }
    if (used.size !== 1) {
      if (staticText) segments.push({ kind: 'css', value: staticText });
      continue;
    }
    const [only] = used;
    if (truncated.has(only)) continue;
    // With no static text the join is the value itself (or the empty string): nothing new to read.
    if (!staticText && attrCount === 1) continue;
    const vals = new Set(map.get(only) || []);
    vals.add('');
    for (const value of vals) {
      if (!staticText && !value) continue;
      pushJoin(parts.map((part) => (part.attr ? { attr: value } : { css: part.text })));
      if (overflow) break;
    }
  }
  return { overflow };
}

/* ------------------------------------------------------------------ Outlook conditions */

/** The clients the claims check reads a mail for: a browser-based client and Outlook for Windows (Word engine). */
const BROWSER = 1;
const OUTLOOK = 2;
const BOTH = BROWSER | OUTLOOK;

/** Outlook versions a conditional comment can test: mso 9 (Outlook 2000) up to mso 16 (Outlook 2016 and later). */
const OUTLOOK_VERSIONS = [9, 10, 11, 12, 14, 15, 16];
const EVERY_OUTLOOK = (1 << OUTLOOK_VERSIONS.length) - 1;
const CONDITION_MAX = 200;

/**
 * The Outlook versions in which a conditional-comment condition is true, as a bit mask over
 * OUTLOOK_VERSIONS (0: false in every Outlook), or -1 when the condition uses syntax this reader does
 * not know. `mso` (also with gt/gte/lt/lte and a version) is true in Outlook; `IE` is false in every
 * Outlook (MJML's `[if !mso | IE]` relies on that); `!`, `&`, `|` and parentheses combine them.
 */
function outlookConditionMask(condition) {
  const text = String(condition || '').toLowerCase();
  if (text.length > CONDITION_MAX || /[^a-z0-9.()!&|\s]/.test(text)) return -1;
  const tokens = text.match(/[()!&|]|[a-z]+|\d+(?:\.\d+)?/g) || [];
  if (!tokens.length) return -1;
  let pos = 0;
  let bad = false;
  const atom = () => {
    let op = '';
    if (['gt', 'gte', 'lt', 'lte'].includes(tokens[pos])) op = tokens[pos++];
    const feature = tokens[pos];
    if (feature !== 'mso' && feature !== 'ie') { bad = true; return 0; }
    pos += 1;
    let version = null;
    if (pos < tokens.length && /^\d/.test(tokens[pos])) version = Number(tokens[pos++]);
    if (feature === 'ie') return 0;
    if (version === null) {
      if (op) bad = true;
      return EVERY_OUTLOOK;
    }
    let mask = 0;
    OUTLOOK_VERSIONS.forEach((v, k) => {
      const hit = op === 'gt' ? v > version : op === 'gte' ? v >= version : op === 'lt' ? v < version : op === 'lte' ? v <= version : Math.floor(version) === v;
      if (hit) mask |= 1 << k;
    });
    return mask;
  };
  let expr = null;
  const unary = () => {
    if (tokens[pos] === '!') { pos += 1; return EVERY_OUTLOOK & ~unary(); }
    if (tokens[pos] === '(') {
      pos += 1;
      const mask = expr();
      if (tokens[pos] === ')') pos += 1;
      else bad = true;
      return mask;
    }
    return atom();
  };
  const and = () => {
    let mask = unary();
    while (tokens[pos] === '&') { pos += 1; mask &= unary(); }
    return mask;
  };
  expr = () => {
    let mask = and();
    while (tokens[pos] === '|') { pos += 1; mask |= and(); }
    return mask;
  };
  const mask = expr();
  return bad || pos !== tokens.length ? -1 : mask;
}

/**
 * The conditions a marketing mail may use: one that is true in every Outlook version or in none
 * (`mso`, `!mso`, `mso | IE`, `!mso | IE`, `IE`, `!IE`, `gte mso 9`, `(gte mso 9)|(IE)`), in any
 * case and spacing: for the check, every Outlook then reads the same thing. A condition that picks
 * only some versions (`gte mso 15`, `lt mso 12`), one that does not parse (`vml`, unknown features),
 * nesting, malformed comments and Word's `<![if …]>` are refused for marketing kinds
 * (markup_unsupported, code outlook_condition or word_conditional) instead of evaluated. The one
 * exception is a version test around nothing a reader sees: style blocks, closed <xml> islands and
 * Office/VML elements (`o:…`, `v:…`) with no text outside an island (MJML's `<!--[if lte mso 11]>
 * <style>`, Mailchimp's `<!--[if gte mso 15]><xml>…</xml>`). Its style blocks, tags and island text
 * are read for every Outlook version; the text of any other version test never is.
 */
function plainCondition(condition) {
  const mask = outlookConditionMask(condition);
  return mask === 0 || mask === EVERY_OUTLOOK;
}

/**
 * True when conditional markup holds only style blocks, closed <xml> islands and Office/VML elements,
 * with no text outside an island. A self-closing `<xml/>` opens nothing, an end tag with no island
 * open is refused, and every island must be closed again inside the condition.
 */
function officeOnly(sub) {
  const allowed = (name) => name === 'style' || name === 'xml' || /^[a-z][a-z0-9]*:/.test(name);
  if (!sub.tags.every((tag) => allowed(tag.name))) return false;
  let xmlDepth = 0;
  for (const tok of sub.tokens) {
    budgetTick();
    if (tok.type === 'text') {
      if (xmlDepth === 0 && /[^\t\n\f\r ]/.test(tok.text)) return false;
      continue;
    }
    if (!allowed(tok.name)) return false;
    if (tok.name !== 'xml' || tok.selfClosing) continue;
    if (tok.type === 'start') xmlDepth += 1;
    else if (xmlDepth === 0) return false;
    else xmlDepth -= 1;
  }
  return xmlDepth === 0;
}

/** Bidi controls that reorder letters (U+202A-U+202E, U+2066-U+2069), raw, as a character reference or as a CSS escape. */
const BIDI_CONTROL = /[‪-‮⁦-⁩]|&#(?:[xX]0*(?:202[a-eA-E]|206[6-9])(?![0-9a-fA-F])|0*(?:823[4-8]|829[4-7])(?![0-9]))|\\0{0,2}(?:202[a-eA-E]|206[6-9])(?![0-9a-fA-F])/;
/** The right-to-left mark U+200F and the Arabic letter mark U+061C (raw, as a reference or a CSS escape): they turn neutral text around. */
const DIRECTION_MARK = /[\u200F\u061C]|&rlm;?|&#(?:[xX]0*(?:200[fF]|61[cC])(?![0-9a-fA-F])|0*(?:8207|1564)(?![0-9]))|\\0{0,2}(?:200[fF]|61[cC])(?![0-9a-fA-F])/;
export function hasDirectionMark(text) {
  return DIRECTION_MARK.test(String(text || ''));
}
const RTL_LETTER = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC]|[\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;
/** True when a mail has a right-to-left letter anywhere (raw or as a character reference). */
function hasRtlLetter(source) {
  return RTL_LETTER.test(source) || (source.includes('&') && RTL_LETTER.test(decodeHtmlEntities(source)));
}
/** True when a text holds a bidi control that reorders letters. */
export function hasBidiControl(text) {
  return BIDI_CONTROL.test(String(text || ''));
}

/**
 * An Outlook conditional comment, or null when this comment is ordinary. One search, bounded by
 * the comment end: `<!--[if !mso]><!-->` closes at the first `-->` and is not conditional.
 */
function conditionalCommentSpan(source, lt) {
  if (source.slice(lt, lt + 7).toLowerCase() !== '<!--[if') return null;
  COMMENT_END.lastIndex = lt + 4;
  const end = COMMENT_END.exec(source);
  if (!end) return null;
  const endAt = end.index;
  // Spaces between the endif and the comment end are tolerated (Outlook does).
  let trimmed = endAt;
  while (trimmed > lt + 7 && isCssSpace(source[trimmed - 1])) trimmed -= 1;
  const longer = '<!--<![endif]';
  const shorter = '<![endif]';
  let markerLen = 0;
  if (trimmed >= longer.length && source.slice(trimmed - longer.length, trimmed).toLowerCase() === longer) markerLen = longer.length;
  else if (trimmed >= shorter.length && source.slice(trimmed - shorter.length, trimmed).toLowerCase() === shorter) markerLen = shorter.length;
  else return null;
  const markerAt = trimmed - markerLen;
  if (markerAt < lt + 7) return null;
  const rel = source.slice(lt + 7, markerAt).indexOf(']>');
  if (rel < 0) return null;
  return { condition: source.slice(lt + 7, lt + 7 + rel), innerStart: lt + 7 + rel + 2, innerEnd: markerAt, until: endAt + end[0].length };
}

/* ------------------------------------------------------------------ the tokenizer */

/**
 * The markup as an HTML tokenizer reads it, in one linear pass: start tags with their attributes;
 * end tags (attributes read, so their quotes count, then dropped); comments ending at the first
 * '-->' or '--!>' ('<!-->' and '<!--->' end at once); '<!...>', '<?...>' and '</' + non-letter as
 * bogus comments ending at the first '>'; style, title and textarea as text up to their end tag.
 * The text of every comment and text-only element is then scanned for tags as well (Outlook
 * renders the markup inside conditional comments), marked hidden. Returns
 * { tags, problems, events, tokens, styles, segments, contentOverflow, cssLetters }:
 * problems lists refused elements and meta refresh, each { tag, reason: 'markup' }; events lists, in
 * document order, the start and end tags the tokenizer reads as markup (never those inside a
 * comment or a text-only element), each { type: 'start'|'end', name, attrs, index } with index at
 * its '<'. `tokens` is ONE stream for both clients the claims check reads: text (references decoded
 * once, as a browser does), start tags and end tags, each with the clients that show it
 * (`mask`): a conditional comment's own markup is inline for Outlook only, and the text after a
 * `<!--[if !mso]><!-->` whose condition is false in every Outlook is shown to browsers only, up to the
 * next endif. `styles` lists every style block the tokenizer reads as markup, with the same mask.
 * `segments` lists the other text a client can paint on its own: alt, title, value, placeholder,
 * label and CSS content. `contentOverflow` is set when CSS attr() expansion passes the cap (the
 * message is refused). `cssLetters` is set when CSS can paint a letter on its own (readCssGenerated,
 * or an attr() that names an attribute with a letter in any value). `detached` lists the token
 * streams of conditional comments no modelled client splices in (`[if IE]`, `[if !mso]`): their text
 * is read on its own. `unsupported` lists the codes of markup a marketing mail may not use
 * (outlook_condition, word_conditional, bidi_override, bidi_control, bidi_direction, first_letter,
 * vml_text: a VML textpath with letters in its `string`).
 * `externalStyles` is set when a remote style sheet other than Google Fonts is linked or imported
 * (then no element counts as plain).
 */
export function scanMarkup(html) {
  const source = String(html || '');
  const scanned = scanDocument(source, false);
  const content = applyContentDeclarations(scanned.contentDecls, scanned.tags, scanned.segments);
  const contentOverflow = content.overflow;
  if (contentOverflow) scanned.problems.push({ tag: 'style', reason: 'markup' });
  if (hasBidiControl(source)) scanned.unsupported.add('bidi_control');
  if (hasDirectionMark(source)) scanned.unsupported.add('bidi_direction');
  return {
    tags: scanned.tags,
    problems: scanned.problems,
    events: scanned.events,
    tokens: scanned.tokens,
    styles: scanned.styles,
    detached: scanned.detached,
    externalStyles: scanned.externalStyles === true,
    segments: scanned.segments,
    contentOverflow,
    cssLetters: scanned.cssLetters === true || attrValuesHaveLetters(scanned.tags, scanned.attrNames),
    unsupported: [...scanned.unsupported],
  };
}

/** True when an attribute that some CSS attr() reads has a letter in any value, on any element. */
function attrValuesHaveLetters(tags, names) {
  if (!names.size) return false;
  for (const tag of tags) {
    for (const [name, value] of tag.attrs) {
      if (names.has(name) && value && hasLetter(decodeHtmlEntities(value, { attribute: true }))) return true;
    }
  }
  return false;
}

function scanDocument(source, inner) {
  const n = source.length;
  const tags = [];
  const regions = [];
  const events = [];
  const segments = [];
  const contentDecls = [];
  const attrNames = new Set();
  const tokens = [];
  const styles = [];
  const detached = [];
  const unsupported = new Set();
  let cssLetters = false;
  let externalStyles = false;
  let rtlLetters = null;
  // Outlook hides the text after a `<!--[if …]><!-->` whose condition is false in every Outlook, up to
  // the next `<![endif]` (`<!--<![endif]-->`, `<!-- <![endif]-->` or a bare `<![endif]-->`).
  let outlookHideUntil = 0;
  let outlookSearchFrom = 0;
  let cursor = 0;
  const maskAt = (at) => (inner ? OUTLOOK : at < outlookHideUntil ? BROWSER : BOTH);
  const absorbCss = (css, inline = false) => {
    const read = readCssGenerated(css, { inline });
    for (const decl of read.decls) contentDecls.push(decl);
    for (const name of read.attrs) attrNames.add(name);
    if (read.letters) cssLetters = true;
    // A pre-test keeps the full read off ordinary styles; a backslash may hide either word.
    // (A backslash or a character reference may hide any of these words.)
    if (/bidi|direction|order|flex|grid|import|[\\&]/i.test(css)) {
      const flat = cssFlat(css);
      if (/(?:^|[;{])unicode-bidi:(?:bidi-override|isolate-override)/.test(flat)) unsupported.add('bidi_override');
      // Layout that draws the text in another order than the markup (refused, not modelled).
      if (/(?:^|[;{])(?:direction:rtl|(?:-webkit-|-ms-)?flex-direction:(?:row|column)-reverse|(?:-webkit-|-ms-)?flex-flow:[^;{}]*-reverse|-webkit-box-direction:reverse|(?:-webkit-|-ms-)?order:|-ms-flex-order:|-webkit-box-ordinal-group:|(?:-ms-)?grid-(?:area|column|row)(?:-start|-end)?:|grid-auto-flow:[^;{}]*dense)/.test(flat)) unsupported.add('bidi_direction');
      // A remote style sheet other than Google Fonts (which only declares fonts).
      for (const match of flat.matchAll(/@import(?:url\()?["']?([^"');]*)/g)) {
        if (!match[1].startsWith('https://fonts.googleapis.com/')) externalStyles = true;
      }
    }
    if (!inline && /first|\\/i.test(css) && firstLetterHides(css)) unsupported.add('first_letter');
  };
  const armOutlookHide = (commentEnd) => {
    OUTLOOK_ENDIF.lastIndex = Math.max(commentEnd, outlookSearchFrom);
    const found = OUTLOOK_ENDIF.exec(source);
    outlookSearchFrom = found ? found.index + found[0].length : n;
    const hideEnd = found ? found.index : n;
    if (hideEnd > outlookHideUntil) outlookHideUntil = hideEnd;
  };
  const pushText = (from, until) => {
    if (inner || from >= outlookHideUntil || until <= outlookHideUntil) {
      tokens.push({ type: 'text', text: decodeHtmlEntities(source.slice(from, until)), mask: maskAt(from) });
      return;
    }
    tokens.push({ type: 'text', text: decodeHtmlEntities(source.slice(from, outlookHideUntil)), mask: BROWSER });
    tokens.push({ type: 'text', text: decodeHtmlEntities(source.slice(outlookHideUntil, until)), mask: BOTH });
  };
  const take = (until) => {
    if (until > cursor) {
      pushText(cursor, until);
      cursor = until;
    }
  };
  // A '<' that is not a tag stays in the text. Markup already passed (a script we hid) is not visited again.
  const drop = (start, until, tok = null) => {
    if (start < cursor) {
      if (until > cursor) cursor = until;
      return;
    }
    take(start);
    if (tok) tokens.push(tok);
    cursor = until;
  };
  let i = 0;
  while (i < n) {
    budgetTick();
    const lt = source.indexOf('<', i);
    if (lt < 0) break;
    const next = source[lt + 1] || '';
    if (isAsciiAlpha(next)) {
      const tag = readTag(source, lt + 1);
      tags.push({ name: tag.name, attrs: tag.attrs });
      events.push({ type: 'start', name: tag.name, attrs: tag.attrs, index: lt });
      if (tag.name === 'bdo') unsupported.add('bidi_override');
      if (tag.name === 'bdi') unsupported.add('bidi_direction');
      // VML WordArt (`<v:textpath string="…">`) paints its string in Outlook: not read, refused.
      if (tag.name.endsWith(':textpath') && tag.attrs.some(([name, value]) => name === 'string' && hasLetter(decodeHtmlEntities(value || '', { attribute: true })))) unsupported.add('vml_text');
      for (const [name, value] of tag.attrs) {
        if (name !== 'dir') continue;
        const dir = decodeHtmlEntities(value || '', { attribute: true }).trim().toLowerCase();
        // `auto` reads the first strong letter: right-to-left only when the mail has such a letter.
        if (dir === 'rtl') unsupported.add('bidi_direction');
        else if (dir === 'auto') {
          if (rtlLetters === null) rtlLetters = hasRtlLetter(source);
          if (rtlLetters) unsupported.add('bidi_direction');
        }
      }
      if (tag.name === 'link' && tag.attrs.some(([name, value]) => name === 'rel' && /stylesheet/i.test(decodeHtmlEntities(value || '', { attribute: true })))
        && !tag.attrs.some(([name, value]) => name === 'href' && decodeHtmlEntities(value || '', { attribute: true }).trim().startsWith('https://fonts.googleapis.com/'))) externalStyles = true;
      const spanEnd = tagSpanEnd(source, tag);
      for (const [name, value] of tag.attrs) {
        if (VISIBLE_ATTRS.has(name) && value) segments.push({ kind: 'attr', value });
      }
      // A mail client does not show the contents of script or style. Title and textarea text stays.
      // The scan index moves to the end tag (as it already does for style, title and textarea).
      if (tag.name === 'script' || tag.name === 'style') {
        const bounds = rawElementBounds(source, tag.name, spanEnd);
        if (tag.name === 'style') {
          const css = source.slice(spanEnd, bounds.close);
          absorbCss(css);
          if (lt >= cursor) styles.push({ css, mask: maskAt(lt) });
        }
        drop(lt, bounds.end);
        i = tag.name === 'script' ? bounds.close : spanEnd;
      } else {
        let alt = '';
        if (tag.name === 'img') {
          const found = tag.attrs.find(([name]) => name === 'alt');
          if (found && found[1]) alt = decodeHtmlEntities(found[1], { attribute: true });
        }
        drop(lt, spanEnd, { type: 'start', name: tag.name, attrs: tag.attrs, alt, mask: maskAt(lt), hide: 0, ...(tag.selfClosing ? { selfClosing: true } : {}) });
        i = spanEnd;
      }
      if (tag.end < n && OPAQUE_ELEMENTS.has(tag.name)) {
        const endTag = OPAQUE_END.get(tag.name);
        endTag.lastIndex = i;
        const match = endTag.exec(source);
        const close = match ? match.index : n;
        regions.push([i, close]);
        i = close;
      }
      continue;
    }
    if (next === '/') {
      const after = source[lt + 2] || '';
      if (isAsciiAlpha(after)) {
        const tag = readTag(source, lt + 2);
        events.push({ type: 'end', name: tag.name, attrs: tag.attrs, index: lt });
        const spanEnd = tagSpanEnd(source, tag);
        drop(lt, spanEnd, { type: 'end', name: tag.name, mask: maskAt(lt) });
        i = spanEnd;
      } else if (after === '>') {
        drop(lt, lt + 3);
        i = lt + 3;
      } else if (lt + 2 >= n) {
        break;
      } else {
        const gt = indexOrEnd(source, '>', lt + 2);
        regions.push([lt + 2, gt]);
        drop(lt, gt + 1);
        i = gt + 1;
      }
      continue;
    }
    if (next === '!') {
      if (source.startsWith('<!--', lt)) {
        const conditional = inner ? null : conditionalCommentSpan(source, lt);
        if (conditional) {
          regions.push([conditional.innerStart, conditional.innerEnd]);
          // Its markup is tokenized on its own (it holds no '-->', so no comment inside it can close)
          // and spliced into the stream for Outlook, so a word that runs across its edge is one word.
          const sub = scanDocument(source.slice(conditional.innerStart, conditional.innerEnd), true);
          // Only a condition true in every Outlook or in none, and never one inside an Outlook hide
          // window. A version test that holds nothing a reader sees (style blocks, an <xml> island,
          // Office/VML elements) can only add rules, which are read for every Outlook version.
          const versionOnly = outlookConditionMask(conditional.condition) >= 0 && officeOnly(sub);
          if ((!plainCondition(conditional.condition) && !versionOnly) || lt < outlookHideUntil) unsupported.add('outlook_condition');
          if (sub.cssLetters) cssLetters = true;
          if (sub.externalStyles) externalStyles = true;
          for (const seg of sub.segments) segments.push(seg);
          for (const decl of sub.contentDecls) contentDecls.push(decl);
          for (const name of sub.attrNames) attrNames.add(name);
          for (const code of sub.unsupported) unsupported.add(code);
          const reached = lt >= cursor;
          const shown = reached && lt >= outlookHideUntil && outlookConditionMask(conditional.condition) !== 0;
          drop(lt, conditional.until);
          if (shown && !plainCondition(conditional.condition)) {
            // A version test adds its tags (an element it opens can still wrap what follows) and its
            // style blocks. Its text is read only inside closed <xml> islands (all its text, when it is
            // Office-only), never text that one Outlook version shows and another does not.
            for (const tok of sub.tokens) if (tok.type !== 'text' || versionOnly) tokens.push(tok);
            for (const style of sub.styles) styles.push(style);
          } else if (shown) {
            for (const tok of sub.tokens) tokens.push(tok);
            for (const style of sub.styles) styles.push(style);
          } else if (reached && sub.tokens.length) {
            // Not spliced in (`[if IE]`, `[if !mso]`): a client that shows it still shows its text, read on its own.
            detached.push(sub.tokens);
          }
          i = conditional.until;
          continue;
        }
        const k = lt + 4;
        let commentEnd = -1;
        if (source[k] === '>') {
          i = k + 1;
        } else if (source.startsWith('->', k)) {
          i = k + 2;
        } else {
          COMMENT_END.lastIndex = k;
          const match = COMMENT_END.exec(source);
          regions.push([k, match ? match.index : n]);
          commentEnd = match ? match.index : n;
          i = match ? match.index + match[0].length : n;
        }
        drop(lt, i);
        // `<!--[if …]><!-->` (and `<!--[if …]><!-- -->`, `<!--[if …]><!---->`) is one comment for a browser.
        // Outlook hides what follows until the next endif, but only when the condition is false in every
        // Outlook (`!mso`, `!mso | IE`): `[if mso]><!-->` and `[if gte mso 9]><!-->` show it. A comment
        // that ends in `<![endif]` closes itself.
        // `<!-- [if …]>` is no conditional for Outlook, but a reader of the source may take it for one.
        if (commentEnd >= 0 && /^[\t\n\f\r ]+\[if\b/i.test(source.slice(lt + 4, Math.min(commentEnd, lt + 40)))) unsupported.add('outlook_condition');
        if (commentEnd >= 0 && source.slice(lt + 4, lt + 7).toLowerCase() === '[if') {
          // Anything that starts like a conditional but is not a plain `<!--[if …]><!-->` opener
          // (malformed, unbalanced, nested in another conditional or hide window) is refused for marketing.
          const close = inner ? -1 : source.slice(lt + 7, commentEnd).indexOf(']>');
          const opener = close >= 0 && /^<!(?:--[\t\n\f\r ]*)?$/.test(source.slice(lt + 7 + close + 2, commentEnd));
          if (!opener || lt < outlookHideUntil || !plainCondition(source.slice(lt + 7, lt + 7 + close))) unsupported.add('outlook_condition');
          if (close >= 0
            && !/<!\[endif\][ \t\n\r\f]*$/i.test(source.slice(Math.max(lt + 7, commentEnd - 64), commentEnd))
            && outlookConditionMask(source.slice(lt + 7, lt + 7 + close)) === 0) armOutlookHide(i);
        }
        continue;
      }
      // Word's comment-less conditional `<![if …]>` (Word HTML writes `<![if !supportLists]>`).
      if (/^<!\[[\t\n\f\r ]*if[^a-z]/i.test(source.slice(lt, lt + 12))) unsupported.add('word_conditional');
      const gt = indexOrEnd(source, '>', lt + 2);
      regions.push([lt + 2, gt]);
      drop(lt, gt + 1);
      i = gt + 1;
      continue;
    }
    if (next === '?') {
      const gt = indexOrEnd(source, '>', lt + 1);
      regions.push([lt + 1, gt]);
      drop(lt, gt + 1);
      i = gt + 1;
      continue;
    }
    i = lt + 1;
  }
  // Refused elements count where the tokenizer reads markup. Inside comments they are inert for
  // browsers (mail templates put <noscript><xml> for Outlook in conditional comments).
  const problems = [];
  for (const tag of tags) {
    if (REFUSED_ELEMENTS.has(tag.name)) problems.push({ tag: tag.name, reason: 'markup' });
    else if (tag.name === 'meta' && tag.attrs.some(([name, value]) => name === 'http-equiv' && /refresh/i.test(decodeEntities(value)))) problems.push({ tag: 'meta', reason: 'markup' });
  }
  for (const [start, end] of regions) scanFlat(source.slice(start, end), tags);
  for (const tag of tags) {
    for (const [name, value] of tag.attrs) if (name === 'style' && value) absorbCss(decodeEntities(value), true);
  }
  take(n);
  return { tags, problems, events, segments, contentDecls, attrNames, tokens, styles, detached, cssLetters, unsupported, externalStyles };
}

const VOID_ELEMENTS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr', 'param', 'basefont', 'bgsound', 'keygen', 'frame', 'image']);
/** Elements whose content a mail client does not show. */
const HIDDEN_ELEMENTS = new Set(['head', 'title', 'style', 'textarea', 'template', 'script', 'noscript']);
/** Elements an HTML parser keeps inside <head>. Any other start tag closes it. */
const HEAD_ELEMENTS = new Set(['head', 'html', 'title', 'base', 'link', 'meta', 'style', 'script', 'noscript', 'template', 'basefont', 'bgsound', 'noframes']);

/* ------------------------------------------------------------------ the hiding model */

const ZERO_LENGTH = '(?:0+(?:\\.0*)?|\\.0+)(?:px|pt|pc|em|rem|ex|ch|cm|mm|in|q|vw|vh|vmin|vmax|%)?';
const HIDING_DECLARATION = new RegExp(`(?:^|;)(?:display:none|visibility:(?:hidden|collapse)|opacity:${ZERO_LENGTH}|(?:font-size|max-height|max-width):${ZERO_LENGTH})(?:;|!|$)`);
const HIDING_SIZE = new RegExp(`(?:^|;)(?:width|height):${ZERO_LENGTH}(?:;|!|$)`);
const OUTLOOK_HIDING = /(?:^|;)mso-hide:all(?:;|!|$)/;

/** A style value as the hiding tests read it: references decoded, escapes and comments gone, lower case, no whitespace. */
function cssFlat(css) {
  return stripCssComments(cssUnescape(decodeEntities(String(css || '')))).toLowerCase().replace(/\s+/g, '');
}

/**
 * Which clients a style value hides the element (and what is inside it) for: BOTH for display:none,
 * visibility:hidden, a zero opacity, font size or max size, or a zero box with overflow hidden;
 * OUTLOOK for mso-hide:all (browsers ignore it); 0 otherwise. Whitespace and comments are ignored.
 */
function cssHideMask(css) {
  const flat = cssFlat(css);
  if (HIDING_DECLARATION.test(flat)) return BOTH;
  if (HIDING_SIZE.test(flat) && /(?:^|;)overflow:hidden/.test(flat)) return BOTH;
  return OUTLOOK_HIDING.test(flat) ? OUTLOOK : 0;
}

/** Text a reader cannot make out: a font under 8 px, a transparent or almost transparent colour, opacity up to 0.1. */
const FAINT = 1;
/** White or near-white text (unreadable on a white background, readable on a dark one). */
const PALE = 2;
const WHITE_NAMES = new Set(['white', 'snow', 'ivory', 'ghostwhite', 'whitesmoke', 'floralwhite', 'mintcream', 'azure', 'aliceblue', 'seashell', 'honeydew']);

/** A CSS number (a sign and an exponent allowed, a trailing dot not), scaled when it is a percentage; null otherwise. */
function cssNumber(raw, scale) {
  const match = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)(%?)$/.exec(raw || '');
  if (!match) return null;
  const n = Number(match[1]);
  if (Number.isNaN(n)) return null;
  return match[2] ? (n / 100) * scale : n;
}

/** 'clear' (alpha up to 0.1), 'white' (every channel at least 242, or lightness at least 95%) or '' for a CSS colour. */
function colourShade(value) {
  const v = value.replace(/!\s*important\s*$/, '').trim();
  if (v === 'transparent') return 'clear';
  if (WHITE_NAMES.has(v)) return 'white';
  const hex = /^#([0-9a-f]{3,8})$/.exec(v);
  if (hex) {
    let h = hex[1];
    if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join('');
    if (h.length !== 6 && h.length !== 8) return '';
    if (h.length === 8 && parseInt(h.slice(6), 16) <= 25) return 'clear';
    const [r, g, b] = [0, 2, 4].map((k) => parseInt(h.slice(k, k + 2), 16));
    return Math.min(r, g, b) >= 242 ? 'white' : '';
  }
  const fn = /^(rgba?|hsla?)\(([^()]*)\)$/.exec(v);
  if (!fn) return '';
  const parts = fn[2].split(/[\s,/]+/).filter(Boolean);
  if (parts.length >= 4) {
    const alpha = cssNumber(parts[3], 1);
    if (alpha !== null && alpha <= 0.1) return 'clear';
  }
  if (parts.length < 3) return '';
  if (fn[1].startsWith('rgb')) {
    const channels = parts.slice(0, 3).map((p) => cssNumber(p, 255));
    return channels.every((c) => c !== null && c >= 242) ? 'white' : '';
  }
  const light = cssNumber(parts[2], 100);
  return light !== null && parts[2].endsWith('%') && light >= 95 ? 'white' : '';
}

/** FAINT and PALE bits of a style value (inline or a rule's declarations). */
function cssFaintFlags(css) {
  const raw = String(css || '');
  if (!/colou?r|font|opacity|\\|&/i.test(raw)) return 0;
  let flags = tinyFontStyle(raw) ? FAINT : 0;
  const lower = stripCssComments(cssUnescape(decodeEntities(raw))).toLowerCase();
  for (const match of lower.matchAll(/(?:^|[;{])\s*(color|-webkit-text-fill-color|opacity)\s*:([^;}]*)/g)) {
    const value = match[2].trim();
    if (match[1] === 'opacity') {
      const alpha = cssNumber(value.replace(/!\s*important$/, '').trim(), 1);
      if (alpha !== null && alpha <= 0.1) flags |= FAINT;
      continue;
    }
    const shade = colourShade(value);
    if (shade === 'clear') flags |= FAINT;
    else if (shade === 'white' && match[1] === 'color') flags |= PALE;
  }
  return flags;
}

/**
 * Properties that change how big, how visible or where the text of an element and everything inside
 * it is drawn. An element that sets one (inline or by a rule) makes nothing inside it plain.
 */
const TYPO_PROPERTY = /(?:^|[;{])\s*(?:font|font-size|color|opacity|letter-spacing|word-spacing|-webkit-text-fill-color|-webkit-text-stroke(?:-[a-z]+)?|filter|transform|scale|zoom|text-indent|clip|clip-path|visibility|(?:-webkit-)?mask(?:-[a-z]+)?|line-height|overflow(?:-[xy])?|text-overflow|position|font-variant(?:-[a-z]+)?|font-feature-settings|font-variation-settings|font-size-adjust|font-stretch)\s*:/;
/** True when a style value sets one of TYPO_PROPERTY's properties. */
function cssTypo(css) {
  const raw = String(css || '');
  if (!raw.includes(':')) return false;
  return TYPO_PROPERTY.test(stripCssComments(cssUnescape(decodeEntities(raw))).toLowerCase());
}

/** How a style value shows its element: the hide mask in bits 0-1, FAINT and PALE in bits 2-3, a typographic property in bit 4. */
function styleLook(css) {
  return cssHideMask(css) | (cssFaintFlags(css) << 2) | (cssTypo(css) ? 16 : 0);
}

/** A font size small enough that a reader cannot read the text (under 8 px), in a style value. A bare number in `font` is a weight. */
function tinyFontStyle(css) {
  const raw = String(css || '');
  if (!/font|\\|&/i.test(raw)) return false;
  const lower = stripCssComments(cssUnescape(decodeEntities(raw))).toLowerCase();
  for (const decl of lower.split(/[;{}]/)) {
    const colon = decl.indexOf(':');
    if (colon < 0) continue;
    const prop = decl.slice(0, colon).trim();
    if (prop !== 'font-size' && prop !== 'font') continue;
    const value = decl.slice(colon + 1);
    const match = prop === 'font-size'
      ? /^\s*(\d+(?:\.\d+)?|\.\d+)\s*(px|pt|pc|em|rem|ex|ch|%|vw|vh|vmin|vmax)?/.exec(value)
      : /(?:^|[\s,])(\d+(?:\.\d+)?|\.\d+)(px|pt|pc|em|rem|ex|ch|%|vw|vh|vmin|vmax)(?=[\s/!]|$)/.exec(value);
    if (!match) continue;
    const size = Number(match[1]);
    const unit = match[2] || 'px';
    const px = unit === 'pt' ? size * 4 / 3 : unit === 'pc' ? size * 16 : unit === '%' ? size * 0.16
      : unit === 'em' || unit === 'rem' ? size * 16 : unit === 'ex' || unit === 'ch' ? size * 8 : unit === 'px' ? size : size * 4;
    if (px < 8) return true;
  }
  return false;
}

/** Most distinct hiding selectors one scan keeps per client. Past this every element counts as hidden (fail closed). */
const HIDING_RULE_CAP = 256;
/** The same for faint and pale selectors, which ordinary style sheets have more of. */
const LOOK_RULE_CAP = 1024;
const PSEUDO_ELEMENTS = new Set(['before', 'after', 'first-line', 'first-letter', 'selection', 'placeholder', 'marker', 'backdrop']);

function emptyHidingRules() {
  return { all: false, size: 0, keys: new Set(), byType: new Map(), byId: new Map(), byClass: new Map(), byAttr: new Map() };
}

/**
 * Files every class or attribute rule of a set under its least used class or attribute, so an
 * element tests only the rules that name a class it has that few rules share (a thousand rules that
 * all start `.a.b.c` would otherwise all be tested for every element with class a).
 */
function rebucketRules(set) {
  if (set.all || set.size === 0 || (!set.byClass.size && !set.byAttr.size)) return;
  const list = [];
  for (const map of [set.byClass, set.byAttr]) for (const rules of map.values()) for (const rule of rules) list.push(rule);
  const uses = new Map();
  const count = (key) => uses.set(key, (uses.get(key) || 0) + 1);
  for (const rule of list) {
    budgetTick(rule.classes.length + rule.attrs.length);
    for (const cls of rule.classes) count(`.${cls}`);
    for (const attr of rule.attrs) count(`[${attr}`);
  }
  set.byClass = new Map();
  set.byAttr = new Map();
  for (const rule of list) {
    budgetTick(rule.classes.length + rule.attrs.length);
    let best = '';
    let bestUses = Infinity;
    for (const cls of rule.classes) { const n = uses.get(`.${cls}`); if (n < bestUses) { best = `.${cls}`; bestUses = n; } }
    for (const attr of rule.attrs) { const n = uses.get(`[${attr}`); if (n < bestUses) { best = `[${attr}`; bestUses = n; } }
    const bucket = best[0] === '.' ? set.byClass : set.byAttr;
    const key = best.slice(1);
    const at = bucket.get(key);
    if (at) at.push(rule);
    else bucket.set(key, [rule]);
  }
}

/** Top-level comma-separated parts of a selector list (strings, () and [] kept whole). */
function splitSelectorList(text) {
  const out = [];
  let depth = 0;
  let from = 0;
  let i = 0;
  while (i < text.length) {
    budgetTick();
    const ch = text[i];
    if (ch === '"' || ch === "'") { i = endOfCssString(text, i); continue; }
    if (ch === '\\') { i += 2; continue; }
    if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') { if (depth > 0) depth -= 1; }
    else if (ch === ',' && depth === 0) { out.push(text.slice(from, i)); from = i + 1; }
    i += 1;
  }
  out.push(text.slice(from));
  return out;
}

/** The last compound selector: what the matched element itself must look like. */
function lastCompound(selector) {
  let depth = 0;
  let from = 0;
  let i = 0;
  while (i < selector.length) {
    budgetTick();
    const ch = selector[i];
    if (ch === '"' || ch === "'") { i = endOfCssString(selector, i); continue; }
    if (ch === '\\') { i += 2; continue; }
    if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') { if (depth > 0) depth -= 1; }
    else if (depth === 0 && (isCssSpace(ch) || ch === '>' || ch === '+' || ch === '~')) from = i + 1;
    i += 1;
  }
  return selector.slice(from);
}

/** { type, ids, classes, attrs, pseudoElement } of one compound selector. Pseudo-classes are not evaluated (they can only widen the match). */
function parseCompound(text) {
  const out = { type: '', ids: [], classes: [], attrs: [], pseudoElement: false };
  let i = 0;
  const n = text.length;
  while (i < n) {
    budgetTick();
    const ch = text[i];
    if (ch === '.' || ch === '#') {
      const ident = readCssIdent(text, i + 1);
      const name = cssUnescape(ident.raw).toLowerCase();
      if (isIdentStart(text, i + 1) && name) (ch === '.' ? out.classes : out.ids).push(name);
      i = Math.max(ident.end, i + 1);
    } else if (ch === '[') {
      let j = i + 1;
      while (j < n && text[j] !== ']') j = (text[j] === '"' || text[j] === "'") ? endOfCssString(text, j) : j + 1;
      // (`[ns|name]` and `[*|name]`: the name after the namespace prefix.)
      const name = /^\s*(?:[^\s=~|^$\]"']*\|(?!=))?([^\s=~|^$*\]"']+)/.exec(text.slice(i + 1, j));
      if (name) out.attrs.push(cssUnescape(name[1]).toLowerCase());
      i = j + 1;
    } else if (ch === ':') {
      const double = text[i + 1] === ':';
      i += double ? 2 : 1;
      const ident = readCssIdent(text, i);
      const name = cssUnescape(ident.raw).toLowerCase();
      if (double || PSEUDO_ELEMENTS.has(name)) out.pseudoElement = true;
      i = Math.max(ident.end, i);
      if (text[i] === '(') {
        let depth = 0;
        while (i < n) {
          const c = text[i];
          if (c === '"' || c === "'") { i = endOfCssString(text, i); continue; }
          if (c === '\\') { i += 2; continue; }
          if (c === '(') depth += 1;
          else if (c === ')') { depth -= 1; if (depth === 0) { i += 1; break; } }
          i += 1;
        }
      }
    } else if (ch === '*' || ch === '&') {
      i += 1;
    } else if (isIdentStart(text, i)) {
      const ident = readCssIdent(text, i);
      // `ns|b`: the part before `|` is a namespace prefix, the type follows it.
      if (text[ident.end] === '|' && text[ident.end + 1] !== '=') {
        i = ident.end + 1;
        continue;
      }
      if (!out.type) out.type = cssUnescape(ident.raw).toLowerCase();
      i = ident.end;
    } else {
      i += 1;
    }
  }
  return out;
}

function addHidingSelector(rules, compounds, cap = HIDING_RULE_CAP) {
  for (const rule of compounds) {
    if (rules.all) return;
    // A hidden ::before hides generated text, not the element.
    if (rule.pseudoElement) continue;
    const key = `${rule.type}|${rule.ids.join(' ')}|${rule.classes.join(' ')}|${rule.attrs.join(' ')}`;
    if (key === '|||') { rules.all = true; continue; }
    if (rules.keys.has(key)) continue;
    if (rules.size >= cap) { rules.all = true; continue; }
    rules.keys.add(key);
    rules.size += 1;
    const bucket = rule.ids.length ? rules.byId : rule.classes.length ? rules.byClass : rule.attrs.length ? rules.byAttr : rules.byType;
    const at = rule.ids[0] || rule.classes[0] || rule.attrs[0] || rule.type;
    const list = bucket.get(at);
    if (list) list.push(rule);
    else bucket.set(at, [rule]);
  }
}

/**
 * Walks the rules of a style sheet (comments already stripped) in one linear pass with a stack of
 * open blocks, calling visit(prelude, own) for every rule that is not an at-rule. A block's own
 * declarations are the text outside its nested blocks, so `@media { .x { display:none } }` and a
 * nested `.x { display:none; .y { ... } }` both count.
 */
function walkCssRules(cleaned, visit) {
  const n = cleaned.length;
  const stack = [];
  let selectorStart = 0;
  let i = 0;
  const finish = (frame, end) => {
    frame.own += cleaned.slice(frame.ownFrom, end);
    const prelude = cleaned.slice(frame.selStart, frame.bodyStart - 1).trim();
    if (!prelude || prelude[0] === '@') return;
    visit(prelude, frame.own, frame);
  };
  while (i < n) {
    budgetTick();
    const ch = cleaned[i];
    if (ch === '"' || ch === "'") { i = endOfCssString(cleaned, i); continue; }
    if (ch === ';') { selectorStart = i + 1; i += 1; continue; }
    if (ch === '{') {
      const parent = stack[stack.length - 1];
      if (parent) parent.own += cleaned.slice(parent.ownFrom, selectorStart);
      // What the enclosing at-rules say: print only, or a colour-scheme (dark mode) query.
      let print = parent ? parent.print : false;
      let dark = parent ? parent.dark : false;
      const head = cleaned.slice(selectorStart, i).trim();
      if (head[0] === '@') {
        const atPrelude = cssUnescape(head).toLowerCase();
        if (/^@media\b/.test(atPrelude) && printOnlyMedia(atPrelude)) print = true;
        if (/^@media\b/.test(atPrelude) && darkOnlyMedia(atPrelude)) dark = true;
      }
      stack.push({ selStart: selectorStart, bodyStart: i + 1, ownFrom: i + 1, own: '', print, dark });
      selectorStart = i + 1;
      i += 1;
      continue;
    }
    if (ch === '}') {
      const frame = stack.pop();
      if (frame) {
        finish(frame, i);
        const parent = stack[stack.length - 1];
        if (parent) parent.ownFrom = i + 1;
      }
      selectorStart = i + 1;
      i += 1;
      continue;
    }
    i += 1;
  }
  // Blocks still open at the end are closed by the parser there.
  while (stack.length) {
    const frame = stack.pop();
    finish(frame, n);
    const parent = stack[stack.length - 1];
    if (parent) parent.ownFrom = n;
  }
}

/** True when a `::first-letter` or `::first-line` rule hides, shrinks or clears text (refused for marketing). */
function firstLetterHides(css) {
  let found = false;
  walkCssRules(stripCssComments(String(css || '')), (prelude, own) => {
    if (found || !/first|\\/i.test(prelude) || !/:first-(?:letter|line)/i.test(cssUnescape(prelude))) return;
    if (cssHideMask(own) !== 0 || cssFaintFlags(own) !== 0) found = true;
  });
  return found;
}

/**
 * Selectors a style block hides (`#a`, `.a`, `h6`, `[data-x]`, any compound selector whose block
 * has a hiding declaration), added to the rules of the clients the block applies to (`client`):
 * `rules.both` for a rule both clients apply, `rules.browser` and `rules.outlook` for one only that
 * client applies (mso-hide:all counts for Outlook only). Selectors whose block makes text faint or
 * pale go to `rules.faint` and `rules.pale` (for every client). Every element type a rule names is
 * noted in `rules.styledTypes` (`rules.styleAll` for `*`, attribute or pseudo-class-only selectors),
 * so a bare <b> or <span> nothing styles is known to look like the text around it.
 * Pseudo-classes and ancestors are not evaluated: the element named by the last compound counts as
 * hidden wherever it sits.
 */
function addHiddenRules(css, client, rules) {
  // The same style block twice (a template that repeats it per section) adds nothing new.
  const seenKey = `${client}\u0000${css}`;
  if (rules.seenBlocks.has(seenKey)) return;
  rules.seenBlocks.add(seenKey);
  walkCssRules(stripCssComments(String(css || '')), (prelude, own, context) => {
    if (!own.includes(':')) return;
    // A print-only rule never shows on screen.
    if (context.print) return;
    const look = styleLook(own);
    const mask = look & client & BOTH;
    const target = mask === BOTH ? rules.both : mask === BROWSER ? rules.browser : mask === OUTLOOK ? rules.outlook : null;
    const hiding = target && !target.all;
    const faint = ((look >> 2) & FAINT) !== 0 && !rules.faint.all;
    const pale = ((look >> 2) & PALE) !== 0 && !rules.pale.all;
    const typo = (look & 16) !== 0 && !rules.typo.all;
    const layout = layoutTrick(own);
    if (rules.styleAll && !hiding && !faint && !pale && !layout && !/colou?r|background|\\|&/i.test(own)) return;
    // Each selector is parsed once for all the sets it goes to. A dark-mode selector (the rule sits in
    // a dark-only @media block, or the selector itself needs Outlook.com's dark-mode attribute
    // [data-ogsc] / [data-ogsb], outside :not(), :is(), :where() and the like) is never read as white
    // text, and a dark-mode rule that only sets colours is skipped (unless a dark-mode rule paints a
    // white background).
    const colourOnly = !rules.darkPaleBackground && colourOnlyRule(own);
    const plain = [];
    const dark = [];
    for (const raw of splitSelectorList(prelude)) {
      const selector = raw.trim();
      const isDark = context.dark || (!rules.ownDataOg && positiveDataOg(selector));
      if (isDark && colourOnly) continue;
      (isDark ? dark : plain).push(parseCompound(lastCompound(selector)));
    }
    const all = dark.length ? plain.concat(dark) : plain;
    if (!all.length) return;
    // The text and background colours a rule sets (not in dark mode), for the same-colour check.
    if (plain.length && /colou?r|background|\\|&/i.test(own)) {
      const colours = styleColours(own);
      for (const fg of colours.fgs) addColourRule(colours.fgImportant ? rules.fgImportant : rules.fgColours, fg, plain);
      for (const bg of colours.bgs) addColourRule(colours.bgImportant ? rules.bgImportant : rules.bgColours, bg, plain);
      for (const fill of colours.fills) addColourRule(colours.fillImportant ? rules.fillImportant : rules.fillColours, fill, plain);
    }
    // Properties that change nothing a reader sees (color-scheme, box-sizing, text-size-adjust, mso-*)
    // do not make an element styled.
    if (!inertOnly(own)) noteStyledTypes(rules, all);
    if (hiding) addHidingSelector(target, all);
    if (layout === LAYOUT_HARD && !rules.layout.all) addHidingSelector(rules.layout, all, LOOK_RULE_CAP);
    if (layout === LAYOUT_SCROLL && !rules.layoutScroll.all) addHidingSelector(rules.layoutScroll, all, LOOK_RULE_CAP);
    if (faint) addHidingSelector(rules.faint, all, LOOK_RULE_CAP);
    if (pale && plain.length) addHidingSelector(rules.pale, plain, LOOK_RULE_CAP);
    // (A faint or white rule styles its element too: elementLook reads that from those sets.)
    if (typo && !faint) {
      const styled = pale ? dark : all;
      if (styled.length) addHidingSelector(rules.typo, styled, LOOK_RULE_CAP);
    }
  });
}

/** True when a selector needs a [data-og…] attribute, outside any functional pseudo-class. */
function positiveDataOg(selector) {
  const text = cssUnescape(selector).toLowerCase();
  if (!text.includes('data-og')) return false;
  let kept = '';
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    budgetTick();
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const end = endOfCssString(text, i);
      if (depth === 0) kept += text.slice(i, end);
      i = end - 1;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') { if (depth > 0) depth -= 1; }
    else if (depth === 0) kept += ch;
  }
  return /\[\s*data-og/.test(kept);
}

/** Declarations that only set colours (text, background and border colours). */
function colourOnlyRule(own) {
  let any = false;
  for (const decl of stripCssComments(cssUnescape(decodeEntities(own))).toLowerCase().split(';')) {
    budgetTick();
    const colon = decl.indexOf(':');
    if (colon < 0) { if (decl.trim()) return false; continue; }
    const prop = decl.slice(0, colon).trim();
    if (prop === 'color' || prop === '-webkit-text-fill-color') any = true;
    else if (!/^(?:background|background-color|background-image|border(?:-(?:top|right|bottom|left))?-color)$/.test(prop)) return false;
  }
  return any;
}

const INERT_PROPERTY = /^(?:color-scheme|supported-color-schemes|box-sizing|(?:-webkit-|-ms-|-moz-)?text-size-adjust|mso-[a-z-]+)$/;
/** Declarations that change nothing a reader sees. */
function inertOnly(own) {
  let any = false;
  for (const decl of stripCssComments(cssUnescape(decodeEntities(own))).toLowerCase().split(';')) {
    budgetTick();
    const colon = decl.indexOf(':');
    if (colon < 0) { if (decl.trim()) return false; continue; }
    if (!INERT_PROPERTY.test(decl.slice(0, colon).trim())) return false;
    any = true;
  }
  return any;
}

/** True when a dark-mode rule anywhere sets a white background (white text on it would be hidden). */
function darkPaleBackground(styles) {
  let found = false;
  for (const style of styles) {
    if (found) break;
    walkCssRules(stripCssComments(String(style.css || '')), (prelude, own, context) => {
      if (found || !(context.dark || /\[\s*data-og/i.test(prelude))) return;
      for (const match of cssUnescape(decodeEntities(own)).toLowerCase().matchAll(/(?:^|;)\s*background(?:-color)?\s*:([^;]*)/g)) {
        if (match[1].split(/[\s,]+/).some((part) => part && colourShade(part) === 'white')) found = true;
      }
    });
  }
  return found;
}

function noteStyledTypes(rules, compounds) {
  if (rules.styleAll) return;
  for (const rule of compounds) {
    if (rule.pseudoElement) continue;
    if (rule.type) rules.styledTypes.add(rule.type);
    else if (!rule.ids.length && !rule.classes.length) { rules.styleAll = true; return; }
  }
}

function ruleMatches(rule, name, id, classes, attrNames) {
  budgetTick(rule.ids.length + rule.classes.length + rule.attrs.length);
  if (rule.type && rule.type !== name) return false;
  for (const want of rule.ids) if (want !== id) return false;
  for (const want of rule.classes) if (!classes.has(want)) return false;
  for (const want of rule.attrs) if (!attrNames.has(want)) return false;
  return true;
}

function ruleHides(rules, name, id, classes, attrNames) {
  if (rules.all) return true;
  if (rules.size === 0) return false;
  const test = (list) => {
    if (list) {
      budgetTick(list.length);
      for (const rule of list) if (ruleMatches(rule, name, id, classes, attrNames)) return true;
    }
    return false;
  };
  if (test(rules.byType.get(name))) return true;
  if (id && test(rules.byId.get(id))) return true;
  for (const cls of classes) if (test(rules.byClass.get(cls))) return true;
  for (const attr of attrNames) if (test(rules.byAttr.get(attr))) return true;
  return false;
}

/** The CSS named colours (the HTML legacy colour parser reads the same names). */
const NAMED_COLOURS = new Map((
  'aliceblue:f0f8ff antiquewhite:faebd7 aqua:00ffff aquamarine:7fffd4 azure:f0ffff beige:f5f5dc ' +
  'bisque:ffe4c4 black:000000 blanchedalmond:ffebcd blue:0000ff blueviolet:8a2be2 brown:a52a2a ' +
  'burlywood:deb887 cadetblue:5f9ea0 chartreuse:7fff00 chocolate:d2691e coral:ff7f50 ' +
  'cornflowerblue:6495ed cornsilk:fff8dc crimson:dc143c cyan:00ffff darkblue:00008b darkcyan:008b8b ' +
  'darkgoldenrod:b8860b darkgray:a9a9a9 darkgreen:006400 darkgrey:a9a9a9 darkkhaki:bdb76b ' +
  'darkmagenta:8b008b darkolivegreen:556b2f darkorange:ff8c00 darkorchid:9932cc darkred:8b0000 ' +
  'darksalmon:e9967a darkseagreen:8fbc8f darkslateblue:483d8b darkslategray:2f4f4f ' +
  'darkslategrey:2f4f4f darkturquoise:00ced1 darkviolet:9400d3 deeppink:ff1493 deepskyblue:00bfff ' +
  'dimgray:696969 dimgrey:696969 dodgerblue:1e90ff firebrick:b22222 floralwhite:fffaf0 ' +
  'forestgreen:228b22 fuchsia:ff00ff gainsboro:dcdcdc ghostwhite:f8f8ff gold:ffd700 goldenrod:daa520 ' +
  'gray:808080 green:008000 greenyellow:adff2f grey:808080 honeydew:f0fff0 hotpink:ff69b4 ' +
  'indianred:cd5c5c indigo:4b0082 ivory:fffff0 khaki:f0e68c lavender:e6e6fa lavenderblush:fff0f5 ' +
  'lawngreen:7cfc00 lemonchiffon:fffacd lightblue:add8e6 lightcoral:f08080 lightcyan:e0ffff ' +
  'lightgoldenrodyellow:fafad2 lightgray:d3d3d3 lightgreen:90ee90 lightgrey:d3d3d3 lightpink:ffb6c1 ' +
  'lightsalmon:ffa07a lightseagreen:20b2aa lightskyblue:87cefa lightslategray:778899 ' +
  'lightslategrey:778899 lightsteelblue:b0c4de lightyellow:ffffe0 lime:00ff00 limegreen:32cd32 ' +
  'linen:faf0e6 magenta:ff00ff maroon:800000 mediumaquamarine:66cdaa mediumblue:0000cd ' +
  'mediumorchid:ba55d3 mediumpurple:9370db mediumseagreen:3cb371 mediumslateblue:7b68ee ' +
  'mediumspringgreen:00fa9a mediumturquoise:48d1cc mediumvioletred:c71585 midnightblue:191970 ' +
  'mintcream:f5fffa mistyrose:ffe4e1 moccasin:ffe4b5 navajowhite:ffdead navy:000080 oldlace:fdf5e6 ' +
  'olive:808000 olivedrab:6b8e23 orange:ffa500 orangered:ff4500 orchid:da70d6 palegoldenrod:eee8aa ' +
  'palegreen:98fb98 paleturquoise:afeeee palevioletred:db7093 papayawhip:ffefd5 peachpuff:ffdab9 ' +
  'peru:cd853f pink:ffc0cb plum:dda0dd powderblue:b0e0e6 purple:800080 rebeccapurple:663399 ' +
  'red:ff0000 rosybrown:bc8f8f royalblue:4169e1 saddlebrown:8b4513 salmon:fa8072 sandybrown:f4a460 ' +
  'seagreen:2e8b57 seashell:fff5ee sienna:a0522d silver:c0c0c0 skyblue:87ceeb slateblue:6a5acd ' +
  'slategray:708090 slategrey:708090 snow:fffafa springgreen:00ff7f steelblue:4682b4 tan:d2b48c ' +
  'teal:008080 thistle:d8bfd8 tomato:ff6347 turquoise:40e0d0 violet:ee82ee wheat:f5deb3 white:ffffff ' +
  'whitesmoke:f5f5f5 yellow:ffff00 yellowgreen:9acd32 ')
    .trim().split(' ').map((pair) => {
      const [name, hex] = pair.split(':');
      return [name, parseInt(hex, 16)];
    }),
);

/**
 * A CSS colour as `{ rgb: 0xRRGGBB, alpha }` (alpha 1 when opaque), or null when it is not a colour
 * we read (transparent, alpha up to 0.1, inherit, currentcolor, a system colour or anything unparsed).
 * Alpha of at least 0.99 is opaque. Hue units: deg (or none), turn (×360), rad (×180/π), grad (×0.9).
 */
function cssColourAlpha(raw) {
  const parsed = parseCssColour(raw);
  return parsed && parsed.alpha > 0.1 ? parsed : null;
}

/** Like cssColourAlpha but a colour that is nearly or fully transparent is returned too; null only when unparsed. */
function parseCssColour(raw) {
  const v = String(raw || '').replace(/!\s*important\s*$/, '').trim().toLowerCase();
  if (!v) return null;
  const finish = (rgb, alpha) => ({ rgb, alpha: alpha >= 0.99 ? 1 : alpha });
  if (NAMED_COLOURS.has(v)) return { rgb: NAMED_COLOURS.get(v), alpha: 1 };
  const hex = /^#([0-9a-f]{3,8})$/.exec(v);
  if (hex) {
    let h = hex[1];
    if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join('');
    if (h.length !== 6 && h.length !== 8) return null;
    const alpha = h.length === 8 ? parseInt(h.slice(6), 16) / 255 : 1;
    return finish(parseInt(h.slice(0, 6), 16), alpha);
  }
  const fn = /^(rgba?|hsla?)\(([^()]*)\)$/.exec(v);
  if (!fn) return null;
  const parts = fn[2].split(/[\s,/]+/).filter(Boolean);
  // (A browser drops a colour with a wrong number of arguments or an alpha it cannot read.)
  if (parts.length < 3 || parts.length > 4) return null;
  let alpha = 1;
  if (parts.length === 4) {
    alpha = cssNumber(parts[3], 1);
    if (alpha === null) return null;
  }
  let rgb;
  if (fn[1].startsWith('rgb')) {
    rgb = parts.slice(0, 3).map((p) => cssNumber(p, 255));
  } else {
    const hue = cssHue(parts[0]);
    const sat = cssNumber(parts[1], 1);
    const light = cssNumber(parts[2], 1);
    if (hue === null || sat === null || light === null) return null;
    const sp = parts[1].endsWith('%') ? sat : sat / 100;
    const lp = parts[2].endsWith('%') ? light : light / 100;
    const f = (k) => {
      const n = (k + hue / 30) % 12;
      const a = sp * Math.min(lp, 1 - lp);
      return (lp - a * Math.max(-1, Math.min(n - 3, 9 - n, 1))) * 255;
    };
    rgb = [f(0), f(8), f(4)];
  }
  if (rgb.some((c) => c === null || !Number.isFinite(c))) return null;
  const [r, g, b] = rgb.map((c) => Math.max(0, Math.min(255, Math.round(c))));
  return finish((r << 16) | (g << 8) | b, alpha);
}

/** Hue in degrees. null when the token is not a number with an optional deg/turn/rad/grad unit. */
function cssHue(raw) {
  const match = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)(deg|turn|rad|grad)?$/.exec(raw || '');
  if (!match) return null;
  const n = Number(match[1]);
  if (!Number.isFinite(n)) return null;
  if (match[2] === 'turn') return n * 360;
  if (match[2] === 'rad') return n * (180 / Math.PI);
  if (match[2] === 'grad') return n * 0.9;
  return n;
}

/** A CSS colour value as 0xRRGGBB, or null (see cssColourAlpha). Alpha is dropped; callers that blend use cssColourAlpha. */
function cssColour(raw) {
  const parsed = cssColourAlpha(raw);
  return parsed ? parsed.rgb : null;
}

/** Opaque rgb, or alpha in the high byte (byte × 2^24 + rgb) when the paint is semi-transparent. */
function packPaint(paint) {
  if (paint.alpha >= 0.99) return paint.rgb;
  return Math.round(paint.alpha * 255) * 0x1000000 + paint.rgb;
}

function isTranslucentPaint(colour) {
  return colour > 0xffffff;
}

/*
 * Known limits of the colour model (text may be read as visible when a client draws it in the colour
 * behind it):
 * - text colour keywords: `color:initial` and `canvastext` (black), `canvas`, `linktext` and the other
 *   system colours, and a link whose colour is `inherit` / `currentColor` / `unset` (it takes its
 *   parent's colour), are not read as colours;
 * - a text colour with var() (`color:rgba(0,0,0,var(--a))`) is skipped, so an earlier colour of the
 *   same style counts, where a browser uses the inherited colour;
 * - url() is cut at its first `)`: an unquoted url with an escaped `)` (`url(x\)#fff) #808080`) is
 *   the open url gap (a quoted one leaves a stray quote, read as an unknown word: any colour);
 * - only the first colour of a background is read: later gradient stops and background-image layers
 *   are not.
 * For the claims these limits matter where the claims check relies on the colour model to drop a
 * filler inside a word; a run of up to SHORT_PIECE letters in its own piece is dropped whatever colour
 * it is drawn in (email-claims.js), so they matter for:
 * - a filler longer than SHORT_PIECE letters;
 * - a filler that is not letters (digits, punctuation, symbols);
 * - many one-letter pieces split by empty elements (`w<b></b>x<b></b>y`), which read as one longer run;
 * - a filler next to an inline-block (or other joined block) boundary, which the short-piece rule skips.
 *
 * What the relay footer check (unsubscribeLinkVisible on the mail with the footer added) covers: the
 * footer pins its own paint, size, box, layout, text effects and visibility with inline !important
 * (FOOTER_STYLE, FOOTER_LINK_STYLE), so no style rule of the mail can change them; an open ancestor
 * (body and html included) that hides it (display, visibility, opacity, a zero or tiny box, font size,
 * mso-hide, Outlook hide windows, template) or moves, clips, masks, blends, scales, rotates or animates
 * it (layoutTrick's list) is read as hiding; a second <html> or <body> tag is too.
 * Residual limits (not detected; the List-Unsubscribe header stays the recipient's unsubscribe path):
 * - an element of the mail laid over the footer: an absolutely placed box, a negative-margin box
 *   painted after it, a ::before / ::after overlay;
 * - the footer pushed far down (a ::before with a large height, a huge min-height or line-height on an
 *   ancestor) and hiding CSS properties not on layoutTrick's list;
 * - a height limit and an overflow set in different style blocks (or one inline, one by a rule);
 * - that inline !important beats style rules in every mail client is assumed, not verified per client
 *   (a client that strips !important or the style attribute is not modelled).
 * Residual limits of the claims colour model, besides those above: a fill or text colour from var(),
 * color-mix() or light-dark() is not read; visibly accented spellings (melátonin, precomposed) are not
 * folded to the term (combining marks are removed); a filler of four or more letters relies on the
 * colour model and its gaps.
 */

/** A background value whose colour we cannot read, so text on it is checked as possibly invisible. */
const UNPARSED_BG = /var\s*\(|currentcolor|color-mix\s*\(|oklab\s*\(|oklch\s*\(|(?:^|[^a-z])(?:lab|lch|hwb)\s*\(/;
const KNOWN_BG_FUNCTION = /^(?:rgba?|hsla?|(?:-[a-z]+-)?(?:repeating-)?(?:linear|radial|conic)-gradient)$/;

/**
 * A background value (url() already removed) without the functions the model does not read (var(),
 * color(), color-mix(), calc(), image-set() ...), whose colours must not count; `unknown` says one was
 * there. A function the model reads (rgb(), hsl(), a gradient) with an unknown function anywhere inside
 * it (`rgba(255,255,255,var(--a))`, `linear-gradient(var(--c,#808080), #fff)`) is unknown as a whole,
 * and so is a `(` with no function name right before it (`rgb (…)`, which a browser drops). One pass.
 */
function stripUnknownFunctions(v) {
  let out = '';
  let unknown = false;
  let i = 0;
  const nameBefore = (at, floor) => {
    let s = at;
    while (s > floor && /[a-z0-9-]/.test(v[s - 1])) s -= 1;
    return { name: v.slice(s, at), start: s };
  };
  while (i < v.length) {
    const open = v.indexOf('(', i);
    if (open < 0) {
      out += v.slice(i);
      break;
    }
    const { name, start } = nameBefore(open, i);
    const colourFunction = /^(?:rgba?|hsla?)$/.test(name);
    let known = KNOWN_BG_FUNCTION.test(name);
    let depth = 1;
    let k = open + 1;
    let innerFrom = k;
    while (k < v.length && depth > 0) {
      const ch = v[k];
      if (ch === '(') {
        // Inside rgb()/hsl() no function is read; inside a gradient only rgb() and hsl().
        if (colourFunction || !/^(?:rgba?|hsla?)$/.test(nameBefore(k, innerFrom).name)) known = false;
        depth += 1;
      } else if (ch === ')') {
        depth -= 1;
      }
      if (ch === '(' || ch === ')' || ch === ',' || ch === ' ') innerFrom = k + 1;
      k += 1;
    }
    // (An unclosed function is not read either.)
    if (depth > 0) known = false;
    if (known) {
      out += v.slice(i, k);
    } else {
      unknown = true;
      out += `${v.slice(i, start)} `;
    }
    i = k;
  }
  return { text: out, unknown };
}

/** Words a background value may hold besides colours, numbers and the functions the model reads. */
const BACKGROUND_WORDS = new Set((
  'none transparent inherit initial unset revert revert-layer repeat no-repeat repeat-x repeat-y space round ' +
  'scroll fixed local top bottom left right center border-box padding-box content-box text auto cover contain ' +
  'to at circle ellipse closest-side closest-corner farthest-side farthest-corner from in srgb srgb-linear ' +
  'display-p3 a98-rgb prophoto-rgb rec2020 xyz xyz-d50 xyz-d65 lab oklab lch oklch hsl hwb shorter longer increasing decreasing hue'
).split(' '));

/** A word of a background value (functions already checked) that is none of the above: the browser drops the declaration. */
function unknownBackgroundWord(text) {
  for (const word of text.match(/[^\s,/()]+/g) || []) {
    if (BACKGROUND_WORDS.has(word) || NAMED_COLOURS.has(word) || KNOWN_BG_FUNCTION.test(word)) continue;
    if (/^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.test(word)) continue;
    if (/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?(?:%|[a-z]+)?$/.test(word)) continue;
    return true;
  }
  return false;
}

/** An rgb()/hsl() token in a background value that does not parse (nested calc, relative colour, bad units). */
function unparsedColourFunction(v) {
  for (const match of v.matchAll(/(?:rgba?|hsla?)\s*\(([^()]*)\)?/g)) {
    if (!match[0].endsWith(')') || parseCssColour(match[0].replace(/\s+\(/, '(')) === null) return true;
  }
  return false;
}

function hslHueUnparsed(value) {
  for (const match of value.matchAll(/hsla?\(([^()]*)\)/g)) {
    const hue = match[1].split(/[\s,/]+/).filter(Boolean)[0] || '';
    if (!hue || cssHue(hue) !== null) continue;
    return true;
  }
  return false;
}

/**
 * The first colour in a `background` / `background-color` value (outside url()), as a packed paint, or
 * null when it has none. ANY_COLOUR when anything in it is not read: a function the model does not
 * read (even with another colour beside it: `var(--x) #ffffff`, whose colour the browser may never
 * use), an rgb()/hsl() that does not parse, or a word that is not a background keyword (`#fff bogus`,
 * which the browser drops as a whole).
 */
export function backgroundColour(value) {
  // Optional `)` so a long run of unclosed `url(` stays linear (a required `)` backtracks each one).
  const v = String(value || '').toLowerCase().replace(/url\([^)]*\)?/g, ' ');
  const stripped = stripUnknownFunctions(v);
  if (stripped.unknown || UNPARSED_BG.test(v) || unparsedColourFunction(stripped.text) || hslHueUnparsed(v) || unknownBackgroundWord(stripped.text)) return ANY_COLOUR;
  for (const match of stripped.text.matchAll(/#[0-9a-f]{3,8}\b|(?:rgba?|hsla?)\([^()]*\)|[a-z]+/g)) {
    const colour = cssColourAlpha(match[0]);
    if (colour) return packPaint(colour);
  }
  return null;
}

/**
 * Text colour and background candidates of a style value. `fg` is one packed paint or null (the last
 * `color` wins, an !important one over the others). `bgs` keeps an opaque background and, when a later
 * declaration is semi-transparent, adds that paint instead of replacing the opaque fallback.
 */
export function styleColours(css) {
  const raw = String(css || '');
  // bgsOutlook: the backgrounds without the colourless resets (Outlook for Windows may drop a reset
  // and keep the earlier colour and bgcolor); bgReset says a reset cleared something in bgs.
  const out = { fg: null, fgs: [], fills: [], bgs: [], bgsOutlook: [], bgReset: false, fgImportant: false, fillImportant: false, bgImportant: false, bgSet: false };
  if (!/colou?r|background|\\|&/i.test(raw)) return out;
  const lower = stripCssComments(cssUnescape(decodeEntities(raw))).toLowerCase();
  for (const match of lower.matchAll(/(?:^|[;{])\s*(color|-webkit-text-fill-color|background-color|background)\s*:([^;}]*)/g)) {
    const important = /!\s*important\s*$/.test(match[2]);
    const value = match[2].replace(/!\s*important\s*$/, '');
    if (match[1] === 'color' || match[1] === '-webkit-text-fill-color') {
      // -webkit-text-fill-color draws the letters when it is set (it beats color): a list of its own.
      const fill = match[1] !== 'color';
      if (fill ? out.fillImportant && !important : out.fgImportant && !important) continue;
      const colour = cssColourAlpha(value);
      if (!colour) continue;
      const paint = packPaint(colour);
      // A semi-transparent colour keeps the opaque ones declared before it (a client that drops it falls back).
      const before = fill ? out.fills : out.fgs;
      const list = isTranslucentPaint(paint) ? before.filter((c) => !isTranslucentPaint(c)).concat(paint) : [paint];
      if (fill) {
        out.fills = list;
        out.fillImportant = important;
      } else {
        out.fgs = list;
        out.fg = paint;
        out.fgImportant = important;
      }
      continue;
    }
    if (out.bgImportant && !important) continue;
    const colour = backgroundColour(value);
    if (colour === null) {
      // Only a value a browser takes as a background with no colour (none, transparent, a reset
      // keyword, an image alone) clears the earlier ones and bgcolor; anything else may be a
      // declaration the browser drops, so the earlier colours stay.
      if (!colourlessBackground(match[1], value)) continue;
      out.bgSet = true;
      out.bgImportant = important;
      out.bgs = [];
      out.bgReset = true;
      continue;
    }
    out.bgSet = true;
    out.bgImportant = important;
    if (colour === ANY_COLOUR || !isTranslucentPaint(colour)) {
      out.bgs = [colour];
      out.bgsOutlook = [colour];
    } else {
      out.bgs = out.bgs.filter((c) => !isTranslucentPaint(c));
      out.bgs.push(colour);
      out.bgsOutlook = out.bgsOutlook.filter((c) => !isTranslucentPaint(c));
      out.bgsOutlook.push(colour);
    }
  }
  return out;
}

const COLOURLESS_BACKGROUND = new Set(['transparent', 'initial', 'unset', 'revert', 'revert-layer', 'inherit']);
/** A valid CSS url token: a quoted string, or unquoted without spaces, quotes, parentheses, backslashes or non-printables. */
const URL_TOKEN = /^url\(\s*(?:"[^"\\\n\r\f]*"|'[^'\\\n\r\f]*'|[!#-&*-[\]-~]*)\s*\)$/;
const BACKGROUND_LAYER_WORD = /^(?:repeat|repeat-x|repeat-y|no-repeat|space|round|scroll|fixed|local|left|right|top|bottom|center|border-box|padding-box|content-box|text|[+-]?0+(?:\.0*)?|[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:px|em|rem|%|pt|vw|vh|cm|mm|in))$/;
/**
 * A `background` / `background-color` value a browser reads as no background colour (see styleColours):
 * a reset keyword or transparent, and for `background` also none, a valid url() alone, or one layer of
 * such words (`transparent none repeat scroll 0 0`, `url(a.png) no-repeat center / cover`). Anything
 * else (an invalid url(), a value a browser drops) is not.
 */
function colourlessBackground(property, value) {
  const v = String(value).trim();
  if (COLOURLESS_BACKGROUND.has(v)) return true;
  if (property === 'background-color') return false;
  if (v.includes(',')) return false;
  if (URL_TOKEN.test(v)) return true;
  const words = v.replace(/\s*\/\s*(?![^(]*\))/g, ' / ').split(/\s+(?![^(]*\))/);
  let transparent = 0;
  let images = 0;
  let sizing = false;
  for (const word of words) {
    if (word === '/') {
      if (sizing) return false;
      sizing = true;
    } else if (/^(?:auto|cover|contain)$/.test(word)) {
      // (A size keyword only after the position and a slash: `center / cover`.)
      if (!sizing) return false;
    } else if (word === 'transparent') transparent += 1;
    else if (word === 'none' || word.startsWith('url(')) {
      if (word !== 'none' && !URL_TOKEN.test(word)) return false;
      images += 1;
    } else if (!BACKGROUND_LAYER_WORD.test(word)) return false;
  }
  return transparent <= 1 && images <= 1;
}

/** Text and background closer than this in every channel: the text cannot be read. */
const SAME_COLOUR_DISTANCE = 24;
/** A colour a style-block rule sets that the model does not track one by one (past COLOUR_RULE_CAP colours): matches any colour. */
const ANY_COLOUR = -1;
const COLOUR_RULE_CAP = 64;

function closeColours(fgs, bgs) {
  for (const fg of fgs) {
    for (const bg of bgs) {
      if (fg === ANY_COLOUR || bg === ANY_COLOUR) return true;
      if (Math.abs((fg >> 16) - (bg >> 16)) <= SAME_COLOUR_DISTANCE
        && Math.abs(((fg >> 8) & 255) - ((bg >> 8) & 255)) <= SAME_COLOUR_DISTANCE
        && Math.abs((fg & 255) - (bg & 255)) <= SAME_COLOUR_DISTANCE) return true;
    }
  }
  return false;
}

/** out = round(alpha × fg + (1 − alpha) × bg), per channel. An unknown background stays unknown. */
function blendColour(fg, alpha, bg) {
  if (bg === ANY_COLOUR) return ANY_COLOUR;
  const mix = (fc, bc) => Math.round(alpha * fc + (1 - alpha) * bc);
  return (mix(fg >> 16, bg >> 16) << 16) | (mix((fg >> 8) & 255, (bg >> 8) & 255) << 8) | mix(fg & 255, bg & 255);
}

/** Adds a colour to a candidate list and its Set (same content), collapsing to ANY_COLOUR past the cap. */
function pushCandidate(list, colour, seen) {
  if (list.length === 1 && list[0] === ANY_COLOUR) return;
  if (colour === ANY_COLOUR || list.length >= COLOUR_RULE_CAP) {
    list.length = 0;
    list.push(ANY_COLOUR);
    seen.clear();
    seen.add(ANY_COLOUR);
    return;
  }
  if (!seen.has(colour)) {
    seen.add(colour);
    list.push(colour);
  }
}

/**
 * Resolved colour lists of one mail's hiding model (scanned.model: the readings of one scan, and of
 * the same mail with the relay's footer, which reuses the model), so the same declaration over the
 * same backdrop is resolved once. It lives and dies with that scan: nothing outlives it. Every
 * distinct list content gets a number (kept on the list under LIST_TAG, so a list shared by many
 * elements is read once); the answers are keyed by those numbers, never by a list. Past
 * COLOUR_MEMO_CAP entries it starts again (numbers are never reused, so an answer filed earlier stays
 * right; a mail where every element is a new pair gains nothing from the memo anyway).
 */
const COLOUR_MEMO_CAP = 4096;
const LIST_TAG = Symbol('colourList');
const DEFAULT_TEXT = Object.freeze([0x000000]);
const DEFAULT_BACKGROUND = Object.freeze([0xffffff]);
let colourMemoSerial = 0;
const colourMemoUse = { made: 0, largest: 0 };
function newColourMemo() {
  colourMemoSerial += 1;
  colourMemoUse.made += 1;
  const memo = { serial: colourMemoSerial, ids: new Map(), bg: new Map(), fg: new Map(), pairs: 0, nextId: 1 };
  memo.defaultFg = { list: DEFAULT_TEXT, id: listId(memo, DEFAULT_TEXT) };
  memo.defaultBg = { list: DEFAULT_BACKGROUND, id: listId(memo, DEFAULT_BACKGROUND) };
  return memo;
}
/** How many memos were made and the most entries one of them held (for tests: never past COLOUR_MEMO_CAP). */
export function colourMemoStats() {
  return { made: colourMemoUse.made, largest: colourMemoUse.largest, cap: COLOUR_MEMO_CAP };
}
function noteSize(size) {
  if (size > colourMemoUse.largest) colourMemoUse.largest = size;
}

/** The memo's number for a list's content. */
function listId(memo, list) {
  const tag = list[LIST_TAG];
  if (tag !== undefined && tag.serial === memo.serial) return tag.id;
  const content = list.join(',');
  let id = memo.ids.get(content);
  if (id === undefined) {
    id = memo.nextId;
    memo.nextId += 1;
    if (memo.ids.size >= COLOUR_MEMO_CAP) memo.ids.clear();
    memo.ids.set(content, id);
    noteSize(memo.ids.size);
  }
  if (!Object.isFrozen(list)) list[LIST_TAG] = { serial: memo.serial, id };
  return id;
}

/** The answer ({ list, id }, or null) for a declared list (by its number) over a backdrop (by its number), computed once. */
function memoResolve(memo, side, behindId, declaredId, compute) {
  let byDeclared = side.get(behindId);
  if (byDeclared === undefined) {
    byDeclared = new Map();
    side.set(behindId, byDeclared);
  }
  let result = byDeclared.get(declaredId);
  if (result === undefined) {
    const list = compute();
    result = list ? { list, id: listId(memo, list) } : null;
    if (memo.pairs >= COLOUR_MEMO_CAP) {
      memo.bg.clear();
      memo.fg.clear();
      memo.pairs = 0;
      byDeclared = new Map();
      side.set(behindId, byDeclared);
    }
    byDeclared.set(declaredId, result);
    memo.pairs += 1;
    noteSize(memo.pairs);
  }
  return result;
}

function unpackPaint(colour) {
  if (!isTranslucentPaint(colour)) return { rgb: colour, alpha: 1 };
  return { rgb: colour % 0x1000000, alpha: Math.floor(colour / 0x1000000) / 255 };
}

/**
 * Background candidates an element is actually painted with. A semi-transparent paint is blended
 * over every inherited background (the page default is white) and its raw rgb is kept as well.
 * No declared background inherits the parent's resolved list. Past COLOUR_RULE_CAP, ANY_COLOUR.
 */
function resolveBackgrounds(declared, parentBgs) {
  const out = [];
  const seen = new Set();
  const layers = [];
  for (const colour of declared) {
    if (colour === ANY_COLOUR) { pushCandidate(out, ANY_COLOUR, seen); continue; }
    if (isTranslucentPaint(colour)) { layers.push(unpackPaint(colour)); continue; }
    pushCandidate(out, colour, seen);
  }
  if (layers.length && !(out.length === 1 && out[0] === ANY_COLOUR)) {
    for (const layer of layers) {
      pushCandidate(out, layer.rgb, seen);
      for (const bg of parentBgs) pushCandidate(out, blendColour(layer.rgb, layer.alpha, bg), seen);
    }
  }
  return out.length ? out : parentBgs;
}

/** Text colours blended over the element's backgrounds when the paint is semi-transparent. */
function resolveForegrounds(declared, behind) {
  const out = [];
  const seen = new Set();
  for (const colour of declared) {
    if (colour === ANY_COLOUR || !isTranslucentPaint(colour)) { pushCandidate(out, colour, seen); continue; }
    const { rgb, alpha } = unpackPaint(colour);
    for (const bg of behind) pushCandidate(out, blendColour(rgb, alpha, bg), seen);
  }
  return out.length ? out : null;
}

/**
 * The text colours and backgrounds an element is drawn with (`fg` and `bg` as { list, id }), from its
 * declared colours and its parent's (black on white at the top). `fgPaints` is the declared text paint
 * the element passes on: inherited semi-transparent text is blended again over a new background.
 * `drawn` is what the letters are painted in: the fill colour when one is set, else `fg`.
 */
/**
 * Whether an element's text is drawn in (nearly) the colour behind it for a client: browsers paint
 * the letters in -webkit-text-fill-color when it is set, Outlook for Windows ignores it and paints
 * them in color, so a reading for both counts either.
 */
function drawnInBackground(placed, client) {
  const bg = placed.bg.list;
  if ((client & BROWSER) && closeColours(placed.drawn.list, bg)) return true;
  if (!(client & OUTLOOK)) return false;
  if ((client & BROWSER) && placed.drawn === placed.fg) return false;
  return closeColours(placed.fg.list, bg);
}

function placedColours(memo, tok, parent, client = BROWSER) {
  // (Outlook reads its own background where a colourless reset was not taken: see elementColours.)
  const own = client === OUTLOOK && tok.bgOutlook ? tok.bgOutlook : tok.bg;
  const parentBg = parent ? parent.bgKeyed : memo.defaultBg;
  const bg = own && own.length
    ? memoResolve(memo, memo.bg, parentBg.id, listId(memo, own), () => resolveBackgrounds(own, parentBg.list))
    : parentBg;
  const paints = tok.fg || (parent ? parent.fgPaints : null);
  let fg = null;
  if (tok.fg && tok.fg.length) fg = memoResolve(memo, memo.fg, bg.id, listId(memo, tok.fg), () => resolveForegrounds(tok.fg, bg.list));
  if (!fg && own && paints && paints.length && paints.some(isTranslucentPaint)) {
    fg = memoResolve(memo, memo.fg, bg.id, listId(memo, paints), () => resolveForegrounds(paints, bg.list));
  }
  if (!fg) fg = parent ? parent.fgKeyed : memo.defaultFg;
  // -webkit-text-fill-color (its own or inherited) draws the letters instead of color when it is set.
  const fillPaints = tok.fill || (parent ? parent.fillPaints : null);
  let drawn = fg;
  if (fillPaints && fillPaints.length) {
    drawn = memoResolve(memo, memo.fg, bg.id, listId(memo, fillPaints), () => resolveForegrounds(fillPaints, bg.list)) || fg;
  }
  return { fg, bg, fgPaints: paints, fillPaints, drawn };
}

/** Files a rule's selectors under the colour it sets (past COLOUR_RULE_CAP colours, under ANY_COLOUR). */
function addColourRule(byColour, colour, compounds) {
  const key = byColour.has(colour) || byColour.size < COLOUR_RULE_CAP ? colour : ANY_COLOUR;
  let set = byColour.get(key);
  if (!set) {
    set = emptyHidingRules();
    byColour.set(key, set);
  }
  addHidingSelector(set, compounds, LOOK_RULE_CAP);
}

/**
 * A legacy HTML colour attribute (`<body text>`, `<font color>`) as a browser parses it (the HTML
 * rules for parsing a legacy colour value): a colour name as it is, anything else read as hex with
 * every other character taken as 0. Returns a CSS colour for colourShade, or '' when none.
 */
function legacyColour(raw) {
  let v = decodeHtmlEntities(String(raw || ''), { attribute: true }).trim().toLowerCase();
  if (!v || v === 'transparent') return '';
  if (NAMED_COLOURS.has(v) || /^#[0-9a-f]{3}$/.test(v)) return v;
  v = [...v].map((ch) => (ch.codePointAt(0) > 0xffff ? '00' : ch)).join('').slice(0, 128);
  if (v.startsWith('#')) v = v.slice(1);
  v = v.replace(/[^0-9a-f]/g, '0');
  while (!v.length || v.length % 3) v += '0';
  let parts = [0, 1, 2].map((k) => v.slice((k * v.length) / 3, ((k + 1) * v.length) / 3));
  if (parts[0].length > 8) parts = parts.map((part) => part.slice(part.length - 8));
  while (parts[0].length > 2 && parts.every((part) => part[0] === '0')) parts = parts.map((part) => part.slice(1));
  if (parts[0].length > 2) parts = parts.map((part) => part.slice(0, 2));
  return `#${parts.map((part) => part.padStart(2, '0')).join('')}`;
}

/** Inline elements that, with no attribute but these and no style rule naming them, look like the text around them. */
const PLAIN_TAGS = new Set(['a', 'abbr', 'b', 'big', 'cite', 'code', 'del', 'dfn', 'em', 'font', 'i', 'ins', 'kbd', 'label', 'mark', 'nobr', 'q', 's', 'samp', 'small', 'span', 'strike', 'strong', 'sub', 'sup', 'time', 'tt', 'u', 'var']);
const PLAIN_ATTRS = new Set(['href', 'target', 'rel', 'title', 'name', 'lang']);

/**
 * How this element shows (styleLook's bits): the clients that hide it and what is inside it (a
 * hidden element (head, template ...), a `hidden` attribute, a hiding inline style (mso-hide:all for
 * Outlook only), or a style-block rule of that client: a style block inside a conditional comment
 * applies to Outlook only, one after `<!--[if !mso]><!-->` to browsers only), and whether its text is
 * faint or pale (inline or by a rule).
 */
/**
 * The rule bits (elementLook's) the relay's own footer is shielded from: its div and link set every
 * paint, size, layout and visibility property inline with !important (FOOTER_STYLE, FOOTER_LINK_STYLE),
 * which no style-sheet rule can override, so rules in the mail cannot hide or recolour them. Only that
 * exact markup is shielded: an element of the mail never is (a value a browser drops would leave the
 * rule in force).
 */
function inlineShield(css) {
  return css === FOOTER_STYLE || css === FOOTER_LINK_STYLE ? BOTH | ((FAINT | PALE) << 2) : 0;
}

const LAYOUT_HARD = 1;
const LAYOUT_SCROLL = 2;
const NEUTRAL_VALUE = /^(?:none|initial|unset|inherit|revert|revert-layer)$/;
const LAYOUT_WORDS = /filter|transform|scale|translate|rotate|zoom|clip|mask|blend|content-visibility|position|overflow|contain|animation|display|margin|padding|border|stroke|left|top|right|bottom/;

/** A CSS length in px (px, pt, pc, in, cm, mm, em, rem, Q; a bare 0), or NaN. */
function cssLengthPx(value) {
  const m = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)(px|pt|pc|in|cm|mm|q|em|rem|ex|ch)?$/.exec(value);
  if (!m) return NaN;
  const n = Number(m[1]);
  if (!m[2]) return n === 0 ? 0 : NaN;
  const per = { px: 1, pt: 4 / 3, pc: 16, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, q: 96 / 101.6, em: 16, rem: 16, ex: 8, ch: 8 }[m[2]];
  return n * per;
}
const ZERO_ANGLE = /^[+-]?(?:0+(?:\.0*)?|\.0+)(?:deg|rad|turn|grad)?$/;
const ONE = /^\+?(?:1(?:\.0*)?|100%)$/;
const isZeroLength = (v) => cssLengthPx(v) === 0 || /^[+-]?0+(?:\.0*)?%$/.test(v);
/** Whether a transform list does nothing: none, or only translate / scale / rotate / skew by zero (one). */
function identityTransform(value) {
  if (NEUTRAL_VALUE.test(value)) return true;
  const parts = value.match(/[a-z0-9-]+\([^()]*\)/g);
  if (!parts || parts.join('').replace(/\s+/g, '') !== value.replace(/\s+/g, '')) return false;
  return parts.every((part) => {
    const [, fn, inner] = /^([a-z0-9-]+)\(([^()]*)\)$/.exec(part);
    const args = inner.split(/\s*,\s*|\s+/).filter(Boolean);
    if (/^translate(?:x|y|z|3d)?$/.test(fn)) return args.every(isZeroLength);
    if (/^scale(?:x|y|z|3d)?$/.test(fn)) return args.every((a) => ONE.test(a));
    if (/^(?:rotate|rotatex|rotatey|rotatez|skew|skewx|skewy)$/.test(fn)) return args.every((a) => ZERO_ANGLE.test(a));
    if (fn === 'rotate3d') return args.length === 4 && ZERO_ANGLE.test(args[3]);
    return false;
  });
}

/**
 * Whether a style value moves, clips, masks, blends, scales or animates its element (and everything
 * inside it) in a way the hiding model does not measure, as LAYOUT_HARD: filter, a transform that is
 * not the identity, scale, translate, rotate, zoom, clip-path / clip, mask, -webkit-mask-box-image,
 * mix-blend-mode, content-visibility, an animation, display:table-column(-group), position absolute /
 * fixed, a relative or sticky offset of 1000px or more, a margin of -1000px or less (left, right, top),
 * padding or border of 1000px or more (left, top), -webkit-text-stroke wider than 1px, or a height or
 * max-height with overflow hidden / clip or contain:paint (strict, content, size). A height limit with
 * overflow auto / scroll only is LAYOUT_SCROLL: a scroll box that may hold the footer out of view,
 * which counts on any element but html and body (the page itself scrolls). Such an ancestor of the
 * relay's footer may hide it (unsubscribeShownTo reads it as hiding).
 */
function layoutTrick(css) {
  const lower = stripCssComments(cssUnescape(decodeEntities(String(css || '')))).toLowerCase();
  if (!LAYOUT_WORDS.test(lower)) return 0;
  let heightLimit = false;
  let cuts = false;
  let scrolls = false;
  let offsetPosition = false;
  let bigOffset = false;
  // Every declaration counts, not only the last of a property (an earlier !important one may win).
  const decls = [];
  for (const decl of lower.split(/[;{}]/)) {
    const colon = decl.indexOf(':');
    if (colon <= 0) continue;
    const prop = decl.slice(0, colon).trim();
    const value = decl.slice(colon + 1).replace(/!\s*important\s*$/, '').replace(/\s+/g, ' ').trim();
    if (!value) continue;
    decls.push([prop, value]);
  }
  const hard = (prop, value) => {
    const neutral = NEUTRAL_VALUE.test(value);
    switch (prop) {
      case 'filter': case '-webkit-filter': case 'clip-path': case '-webkit-clip-path': case 'mask': case 'mask-image':
      case '-webkit-mask': case '-webkit-mask-image': case '-webkit-mask-box-image': case '-webkit-mask-box-image-source':
        return !neutral;
      case 'clip':
        return !neutral && value !== 'auto';
      case 'transform': case '-webkit-transform': case '-ms-transform':
        return !identityTransform(value);
      case 'scale':
        return !neutral && !value.split(' ').every((v) => ONE.test(v));
      case 'translate':
        return !neutral && !value.split(' ').every(isZeroLength);
      case 'rotate': {
        if (neutral) return false;
        // Any angle that is not zero turns it (`90deg 1 0 0` names the angle first, `x 90deg` last).
        const words = value.split(' ');
        const angles = words.filter((w) => /(?:deg|rad|turn|grad)$/.test(w));
        return angles.length ? angles.some((w) => !ZERO_ANGLE.test(w)) : !ZERO_ANGLE.test(words[words.length - 1]);
      }
      case 'zoom':
        return !neutral && !/^(?:1(?:\.0*)?|100%|normal|reset)$/.test(value);
      case 'mix-blend-mode':
        return !neutral && value !== 'normal';
      case 'content-visibility':
        return !neutral && value !== 'visible';
      case 'animation': case 'animation-name': case '-webkit-animation': case '-webkit-animation-name':
        return !neutral;
      case 'display':
        return value === 'table-column' || value === 'table-column-group';
      case 'position':
        if (value === 'absolute' || value === 'fixed') return true;
        if (value === 'relative' || value === 'sticky' || value === '-webkit-sticky') offsetPosition = true;
        return false;
      case 'left': case 'top': case 'right': case 'bottom': case 'inset': case 'inset-inline-start': case 'inset-block-start':
        if (value.split(' ').some((v) => Math.abs(cssLengthPx(v)) >= 1000)) bigOffset = true;
        return false;
      case 'margin-left': case 'margin-right': case 'margin-top': case 'margin-inline-start': case 'margin-block-start':
        return cssLengthPx(value) <= -1000;
      case 'margin': {
        const [t, r = t, , l = r] = value.split(' ');
        return [t, r, l].some((v) => cssLengthPx(v) <= -1000);
      }
      case 'padding-left': case 'padding-top': case 'border-left-width': case 'border-top-width':
        return cssLengthPx(value) >= 1000;
      case 'padding': case 'border-width': {
        const [t, r = t, , l = r] = value.split(' ');
        return [t, l].some((v) => cssLengthPx(v) >= 1000);
      }
      case 'border': case 'border-left': case 'border-top':
        return value.split(' ').some((v) => cssLengthPx(v) >= 1000);
      case '-webkit-text-stroke': case '-webkit-text-stroke-width':
        return value.split(' ').some((v) => cssLengthPx(v) > 1) || /^(?:medium|thick)$/.test(value.split(' ')[0]);
      case 'height': case 'max-height':
        if (!/^(?:auto|none|initial|unset|inherit|revert|revert-layer|fit-content|max-content|min-content)$/.test(value)) heightLimit = true;
        return false;
      case 'overflow': case 'overflow-x': case 'overflow-y': case 'overflow-block': case 'overflow-inline': {
        const words = value.split(' ');
        const y = prop === 'overflow' ? words[words.length - 1] : prop === 'overflow-x' || prop === 'overflow-inline' ? '' : words[0];
        if (y === 'hidden' || y === 'clip') cuts = true;
        else if (words.some((w) => !/^(?:visible|initial|unset|inherit|revert|revert-layer)$/.test(w))) scrolls = true;
        return false;
      }
      case 'contain':
        // size (and strict) sizes the box without its content: a height limit of its own. inline-size
        // gives a box that sizes to its content no width (or no height in vertical writing), so it is
        // a limit too, but clips only with overflow hidden; paint (and strict, content, size) clips.
        if (/(?:^|\s)(?:size|strict|inline-size)(?:\s|$)/.test(value)) heightLimit = true;
        if (/(?:^|\s)(?:paint|strict|content|size)(?:\s|$)/.test(value)) cuts = true;
        return false;
      default:
        return false;
    }
  };
  for (const [prop, value] of decls) if (hard(prop, value)) return LAYOUT_HARD;
  if (offsetPosition && bigOffset) return LAYOUT_HARD;
  if (heightLimit && cuts) return LAYOUT_HARD;
  if (heightLimit && scrolls) return LAYOUT_SCROLL;
  return 0;
}

/** Whether an element moves, clips or masks what is inside it (layoutTrick, inline or by a rule); never the relay's footer. */
/**
 * The per-model caches of the element readings, one Map per purpose: style values and attribute values
 * come from the mail, so they are never mixed into one Map under string prefixes (a value that starts
 * with a prefix character would answer for another purpose's key).
 */
function newModelCache() {
  return {
    look: new Map(),
    legacyLook: new Map(),
    ruledLook: new Map(),
    colours: new Map(),
    legacyColour: new Map(),
    ruledColours: new Map(),
    layoutStyle: new Map(),
    layoutRuled: new Map(),
  };
}
/** The key of what selectors see of an element (its name, id, classes and attribute names), without collisions. */
function selectorKey(name, id, classText, attrNames) {
  return JSON.stringify([name, id, classText, [...attrNames]]);
}

/** The elements whose scroll box is the page itself: a height limit with overflow auto / scroll there hides nothing. */
const PAGE_SCROLLERS = new Set(['html', 'body']);

function layoutLook(name, attrs, rules, cache) {
  let id = '';
  let classText = '';
  let style = '';
  const attrNames = new Set();
  const firstOnly = new Set();
  for (const [attr, value] of attrs) {
    // A browser keeps the first of two attributes with the same name.
    if (firstOnly.has(attr)) continue;
    firstOnly.add(attr);
    attrNames.add(attr);
    if (attr === 'style') style = value || '';
    else if (attr === 'id') id = decodeHtmlEntities(value, { attribute: true }).trim().toLowerCase();
    else if (attr === 'class') classText = decodeHtmlEntities(value, { attribute: true }).toLowerCase();
  }
  if (style === FOOTER_STYLE || style === FOOTER_LINK_STYLE) return false;
  if (style) {
    let tricky = cache.layoutStyle.get(style);
    if (tricky === undefined) {
      tricky = layoutTrick(style);
      cache.layoutStyle.set(style, tricky);
    }
    if (tricky === LAYOUT_HARD || (tricky === LAYOUT_SCROLL && !PAGE_SCROLLERS.has(name))) return true;
  }
  const scroll = !PAGE_SCROLLERS.has(name) && (rules.layoutScroll.all || rules.layoutScroll.size > 0);
  if (!rules.layout.all && rules.layout.size === 0 && !scroll) return false;
  const key = selectorKey(name, id, classText, attrNames);
  let ruled = cache.layoutRuled.get(key);
  if (ruled === undefined) {
    const classes = new Set();
    for (const word of classText.split(/[\t\n\f\r ]+/)) if (word) classes.add(word);
    ruled = ruleHides(rules.layout, name, id, classes, attrNames) || (scroll && ruleHides(rules.layoutScroll, name, id, classes, attrNames));
    cache.layoutRuled.set(key, ruled);
  }
  return ruled;
}

function elementLook(name, attrs, rules, cache) {
  if (HIDDEN_ELEMENTS.has(name)) return BOTH;
  let look = 0;
  let shield = 0;
  let id = '';
  let classText = '';
  const attrNames = new Set();
  const firstOnly = new Set();
  for (const [attr, value] of attrs) {
    // A browser keeps the first of two attributes with the same name.
    if (firstOnly.has(attr)) continue;
    firstOnly.add(attr);
    attrNames.add(attr);
    if (attr === 'hidden') look |= BOTH;
    else if (attr === 'style' && value) {
      let inline = cache.look.get(value);
      if (inline === undefined) {
        inline = styleLook(value);
        cache.look.set(value, inline);
      }
      look |= inline;
      shield |= inlineShield(value);
    } else if (attr === 'id') id = decodeHtmlEntities(value, { attribute: true }).trim().toLowerCase();
    else if (attr === 'class') classText = decodeHtmlEntities(value, { attribute: true }).toLowerCase();
    else if ((attr === 'text' && name === 'body') || (attr === 'color' && name === 'font')) {
      // The text colour of the page (`<body text>`) or of a `<font color>`, read as a `color:` rule.
      let coloured = cache.legacyLook.get(value);
      if (coloured === undefined) {
        const colour = legacyColour(value);
        coloured = colour ? styleLook(`color:${colour}`) : 16;
        cache.legacyLook.set(value, coloured);
      }
      look |= coloured;
    }
  }
  if (rules.empty) return look;
  // Elements that look the same to a selector get the same answer: compute it once.
  const key = selectorKey(name, id, classText, attrNames);
  let ruled = cache.ruledLook.get(key);
  if (ruled === undefined) {
    const classes = new Set();
    for (const word of classText.split(/[\t\n\f\r ]+/)) if (word) classes.add(word);
    ruled = 0;
    if (ruleHides(rules.both, name, id, classes, attrNames)) ruled = BOTH;
    else {
      if (ruleHides(rules.browser, name, id, classes, attrNames)) ruled |= BROWSER;
      if (ruleHides(rules.outlook, name, id, classes, attrNames)) ruled |= OUTLOOK;
    }
    if (ruleHides(rules.faint, name, id, classes, attrNames)) ruled |= FAINT << 2;
    if (ruleHides(rules.pale, name, id, classes, attrNames)) ruled |= PALE << 2;
    if ((ruled & ((FAINT | PALE) << 2)) !== 0 || ruleHides(rules.typo, name, id, classes, attrNames)) ruled |= 16;
    cache.ruledLook.set(key, ruled);
  }
  return look | (ruled & ~shield);
}

/**
 * The text colours and background colours an element may get, each a list of 0xRRGGBB (empty when it
 * sets none and takes its parent's). As a browser decides: an inline style over a style-block rule
 * over a presentational attribute (`bgcolor`, `<font color>`, `<body text>`), an !important rule over
 * an inline style. Several rules that match give several candidates (which one wins is not modelled),
 * and the same-colour check takes any pair.
 */
function elementColours(name, attrs, rules, cache) {
  const inline = { fg: [], fill: [], bg: [], bgOutlook: [] };
  let bgReset = false;
  // An inline background with no colour (background:none) beats bgcolor and rules that are not !important.
  let inlineBgSet = false;
  // The relay's own footer: its inline !important colours beat every rule (see inlineShield).
  let shielded = false;
  const attr = { fg: [], fill: [], bg: [] };
  let id = '';
  let classText = '';
  const attrNames = new Set();
  const firstOnly = new Set();
  for (const [attrName, value] of attrs) {
    if (firstOnly.has(attrName)) continue;
    firstOnly.add(attrName);
    attrNames.add(attrName);
    if (attrName === 'style' && value) {
      let colours = cache.colours.get(value);
      if (colours === undefined) {
        colours = styleColours(value);
        cache.colours.set(value, colours);
      }
      for (const fg of colours.fgs) inline.fg.push(fg);
      for (const fill of colours.fills) inline.fill.push(fill);
      for (const bg of colours.bgs) inline.bg.push(bg);
      for (const bg of colours.bgsOutlook) inline.bgOutlook.push(bg);
      if (colours.bgReset) bgReset = true;
      if (colours.bgSet) inlineBgSet = true;
      if (value === FOOTER_STYLE || value === FOOTER_LINK_STYLE) shielded = true;
    } else if (attrName === 'bgcolor' || (attrName === 'color' && name === 'font') || (attrName === 'text' && name === 'body')) {
      let colour = cache.legacyColour.get(value);
      if (colour === undefined) {
        colour = cssColour(legacyColour(value));
        cache.legacyColour.set(value, colour);
      }
      if (colour !== null) (attrName === 'bgcolor' ? attr.bg : attr.fg).push(colour);
    } else if (attrName === 'id') id = decodeHtmlEntities(value, { attribute: true }).trim().toLowerCase();
    else if (attrName === 'class') classText = decodeHtmlEntities(value, { attribute: true }).toLowerCase();
  }
  let ruled = { fg: [], fill: [], bg: [], fgImportant: [], fillImportant: [], bgImportant: [] };
  if (rules.fgColours.size || rules.bgColours.size || rules.fgImportant.size || rules.bgImportant.size || rules.fillColours.size || rules.fillImportant.size) {
    const key = selectorKey(name, id, classText, attrNames);
    ruled = cache.ruledColours.get(key);
    if (ruled === undefined) {
      const classes = new Set();
      for (const word of classText.split(/[\t\n\f\r ]+/)) if (word) classes.add(word);
      const matching = (map) => {
        const out = [];
        for (const [colour, set] of map) if (ruleHides(set, name, id, classes, attrNames)) out.push(colour);
        return out;
      };
      ruled = {
        fg: matching(rules.fgColours),
        fill: matching(rules.fillColours),
        bg: matching(rules.bgColours),
        fgImportant: matching(rules.fgImportant),
        fillImportant: matching(rules.fillImportant),
        bgImportant: matching(rules.bgImportant),
      };
      cache.ruledColours.set(key, ruled);
    }
  }
  const pick = (side) => {
    const important = ruled[`${side}Important`];
    if (shielded) return inline[side];
    if (inline[side].length || (side === 'bg' && inlineBgSet)) return important.length ? inline[side].concat(important) : inline[side];
    if (ruled[side].length || important.length) return ruled[side].concat(important);
    return attr[side];
  };
  // A semi-transparent background paints over the element's opaque fallback (bgcolor or an earlier
  // declaration); it does not replace that fallback. The raw rgb stays a candidate too (resolved later).
  const bare = !inline.fg.length && !inline.fill.length && !inline.bg.length && !inlineBgSet && !shielded && !attr.fg.length && !attr.bg.length;
  if (bare && ruled.final) return ruled.final;
  const withFallback = (side) => {
    const picked = pick(side);
    if (!picked.length || !picked.every(isTranslucentPaint)) return picked;
    const out = new Set(picked);
    for (const list of [inline[side], ruled[side], ruled[`${side}Important`], attr[side]]) {
      for (const colour of list) if (!isTranslucentPaint(colour)) out.add(colour);
    }
    return [...out];
  };
  const result = { fg: withFallback('fg'), fill: withFallback('fill'), bg: withFallback('bg'), bgOutlook: null };
  if (bare) ruled.final = result;
  // Outlook's background when an inline colourless reset cleared something: the reset is not read,
  // so the earlier inline colour, the !important rules, the other rules or bgcolor stay (in that order).
  if (bgReset && !shielded) {
    const important = ruled.bgImportant;
    const picked = inline.bgOutlook.length ? inline.bgOutlook.concat(important)
      : ruled.bg.length || important.length ? ruled.bg.concat(important)
        : attr.bg;
    if (picked.length) {
      const out = new Set(picked);
      if (picked.every(isTranslucentPaint)) for (const colour of [...inline.bgOutlook, ...ruled.bg, ...important, ...attr.bg]) if (!isTranslucentPaint(colour)) out.add(colour);
      result.bgOutlook = [...out];
    }
  }
  return result;
}

/**
 * Fills in, on every start token, `hide` (the clients that hide the element), `faint` (FAINT and
 * PALE bits) and `plain` (an inline element that looks like the text around it: nothing can hide
 * or squeeze it), from the inline styles and the style blocks the tokenizer read (never a `<style>`
 * inside an ordinary comment or an attribute value). Done once per scan.
 */
function applyHidingModel(scanned, shared = null) {
  if (scanned.hidingApplied) return;
  // Outlook.com sets data-ogsc / data-ogsb in dark mode; a mail that sets them itself gets no exemption.
  const ownDataOg = scanned.tokens.some((tok) => tok.type === 'start' && tok.attrs.some(([attr]) => attr.startsWith('data-og')));
  // `<body link|vlink|alink>` colours every link, as an `a { color }` rule does: then no <a> is plain.
  const linksColoured = scanned.tokens.some((tok) => tok.type === 'start' && tok.name === 'body' && tok.attrs.some(([attr]) => attr === 'link' || attr === 'vlink' || attr === 'alink'));
  // The colours a link is drawn in when nothing styles it: the browser's blue and purple, and every
  // <body link|vlink|alink> colour.
  const linkColours = [0x0000ee, 0x551a8b];
  for (const tok of scanned.tokens) {
    if (tok.type !== 'start' || tok.name !== 'body') continue;
    for (const [attr, value] of tok.attrs) {
      if (attr !== 'link' && attr !== 'vlink' && attr !== 'alink') continue;
      const colour = cssColour(legacyColour(value));
      if (colour !== null) linkColours.push(colour);
    }
  }
  // The rules depend only on the style blocks (and ownDataOg): a second scan of the same mail with the
  // relay's footer added reuses the rules and the per-element answers of the first (`shared`).
  const stylesKey = `${ownDataOg ? 1 : 0}\u0002${scanned.styles.map((style) => `${style.mask}\u0000${style.css}`).join('\u0001')}`;
  let rules;
  let cache;
  let colourMemo;
  if (shared && shared.stylesKey === stylesKey) {
    ({ rules, cache } = shared);
    colourMemo = shared.colourMemo || newColourMemo();
  } else {
    rules = {
      both: emptyHidingRules(),
      browser: emptyHidingRules(),
      outlook: emptyHidingRules(),
      faint: emptyHidingRules(),
      pale: emptyHidingRules(),
      typo: emptyHidingRules(),
      layout: emptyHidingRules(),
      layoutScroll: emptyHidingRules(),
      styledTypes: new Set(),
      styleAll: false,
      seenBlocks: new Set(),
      empty: false,
      fgColours: new Map(),
      bgColours: new Map(),
      fgImportant: new Map(),
      bgImportant: new Map(),
      fillColours: new Map(),
      fillImportant: new Map(),
    };
    rules.darkPaleBackground = darkPaleBackground(scanned.styles);
    rules.ownDataOg = ownDataOg;
    for (const style of scanned.styles) addHiddenRules(style.css, style.mask, rules);
    rules.empty = [rules.both, rules.browser, rules.outlook, rules.faint, rules.pale, rules.typo].every((set) => !set.all && set.size === 0);
    for (const set of [rules.both, rules.browser, rules.outlook, rules.faint, rules.pale, rules.typo, rules.layout, rules.layoutScroll]) rebucketRules(set);
    for (const map of [rules.fgColours, rules.bgColours, rules.fgImportant, rules.bgImportant, rules.fillColours, rules.fillImportant]) for (const set of map.values()) rebucketRules(set);
    cache = newModelCache();
    colourMemo = newColourMemo();
  }
  const visit = (list) => {
    for (const tok of list) {
      budgetTick();
      if (tok.type !== 'start') continue;
      const look = elementLook(tok.name, tok.attrs, rules, cache);
      tok.hide = look & BOTH;
      tok.faint = (look >> 2) & 3;
      tok.typo = (look & 16) !== 0;
      // A remote style sheet (other than Google Fonts) could style anything: then nothing is plain.
      const colours = elementColours(tok.name, tok.attrs, rules, cache);
      tok.fg = colours.fg.length ? colours.fg : tok.name === 'a' ? linkColours : null;
      tok.bg = colours.bg.length ? colours.bg : null;
      tok.fill = colours.fill.length ? colours.fill : null;
      tok.bgOutlook = colours.bgOutlook;
      tok.layout = layoutLook(tok.name, tok.attrs, rules, cache);
      tok.plain = look === 0 && !scanned.externalStyles && PLAIN_TAGS.has(tok.name) && !rules.styleAll
        && !rules.styledTypes.has(tok.name) && !(linksColoured && tok.name === 'a') && tok.attrs.every(([attr]) => PLAIN_ATTRS.has(attr));
    }
  };
  visit(scanned.tokens);
  for (const list of scanned.detached || []) visit(list);
  scanned.model = { stylesKey, rules, cache, colourMemo };
  // (Set last: a check stopped by its budget part way leaves the model unapplied.)
  scanned.hidingApplied = true;
}

/* ------------------------------------------------------------------ the readings */

const PIECE_TEXT = 0;
const PIECE_GAP = 1;
const PIECE_ALT = 2;
/** The piece kinds of a claim stream (claimStreams): text, a block tag's space, image alt text. */
export const PIECE_KIND = Object.freeze({ text: PIECE_TEXT, gap: PIECE_GAP, alt: PIECE_ALT });
const WORD_CHAR = /[\p{L}\p{M}\p{N}]/u;

function isWordChar(ch) {
  if (!ch) return false;
  return WORD_CHAR.test(ch) || (ch.charCodeAt(0) > 127 && WORD_CHAR.test(ch.normalize('NFKC')));
}

/**
 * One client's reading as pieces: text (hidden when inside an element that client hides), image alt
 * text, and the space a block tag makes. `elements` holds the piece range of every element (an
 * element's own block spaces included), for the squeeze.
 */
function clientPieces(tokens, client, memo) {
  const text = [];
  const kind = [];
  const hidden = [];
  const elements = [];
  const open = [];
  const openCount = new Map();
  // The element whose own text each piece is (null at the top level).
  const owner = [];
  let hideDepth = 0;
  // The open <p> elements and the elements a <p> is not closed across, innermost last.
  const pScope = [];
  const push = (value, type, isHidden) => {
    text.push(value);
    kind.push(type);
    hidden.push(isHidden);
    const by = open.length ? open[open.length - 1] : null;
    owner.push(by);
    // Text an element shows as its own, when that element is hidden, faint or white, is a free unit
    // of its own: the filler between two halves its children restore (`<td style="color:#fff"><span
    // style="color:#222">mela</span>x<span …>tonin</span>`).
    if (type === PIECE_TEXT && by !== null && by.free) {
      elements.push({ name: '#text', hides: false, free: true, plain: false, start: text.length - 1, end: text.length });
    }
  };
  const closeFrom = (k) => {
    budgetTick(open.length - k);
    const removed = open.splice(k);
    for (const el of removed) {
      el.end = text.length;
      el.closed = true;
      openCount.set(el.name, openCount.get(el.name) - 1);
      if (el.hides) hideDepth -= 1;
    }
    while (pScope.length && pScope[pScope.length - 1].closed) pScope.pop();
    return removed;
  };
  for (const tok of tokens) {
    budgetTick();
    if (!(tok.mask & client)) continue;
    if (tok.type === 'text') {
      // A run of whitespace is one space on screen (a line break in the source never ends a sentence).
      if (tok.text) push(tok.text.replace(/[\t\n\f\r ]+/g, ' '), PIECE_TEXT, hideDepth > 0);
      continue;
    }
    // A block start tag closes an open <p>, as an HTML parser does (not across a button or a cell).
    if (tok.type === 'start' && P_CLOSERS.has(tok.name) && pScope.length && pScope[pScope.length - 1].name === 'p') {
      closeFrom(pScope[pScope.length - 1].at);
    }
    const block = BLOCK_TAGS.has(tok.name);
    if (tok.type === 'start') {
      // An element that does not belong in <head> closes it, so an omitted </head> hides nothing.
      let duplicateHead = false;
      if ((openCount.get('head') || 0) > 0) {
        if (tok.name === 'head') duplicateHead = true;
        else if (!HEAD_ELEMENTS.has(tok.name)) {
          for (let k = open.length - 1; k >= 0; k -= 1) {
            budgetTick();
            if (open[k].name === 'head') { closeFrom(k); break; }
          }
        }
      }
      const hides = (tok.hide & client) !== 0;
      const gapHidden = hides || hideDepth > 0;
      if (VOID_ELEMENTS.has(tok.name) || duplicateHead) {
        if (tok.alt) push(tok.alt.replace(/[\t\n\f\r ]+/g, ' '), PIECE_ALT, gapHidden);
        if (block) push(' ', PIECE_GAP, gapHidden);
        continue;
      }
      // free: hidden, faint or pale, so the per-word search drops it at no cost.
      // plain: never dropped. Only a bare inline element nothing styles, with every inline ancestor up
      // to its block bare too, no ancestor at all that sets a size, colour, opacity or spacing (inline
      // or by a rule), and at most one level of small/sub/sup/big: such an element looks like the
      // text around it. (Its neighbouring letters must also be its parent's own text: checked below.)
      const parent = open.length ? open[open.length - 1] : null;
      const smallish = SMALLISH_TAGS.has(tok.name) ? 1 : 0;
      const el = {
        name: tok.name,
        hides,
        // Inside a faint element, a child that sets no size, colour or opacity of its own is faint too
        // (a link keeps its own colour: under a white parent only a tiny size carries over to it).
        free: hides || tok.faint > 0 || (parent !== null && !tok.typo && (parent.faintInside & (tok.name === 'a' ? FAINT : FAINT | PALE)) !== 0),
        plain: false,
        parent,
        // No inline ancestor up to the block styles the text (the block's own style reaches the letters
        // next to the element as well, so it changes nothing between them).
        typoClean: block || ((parent ? parent.typoClean : true) && !tok.typo && !tok.faint && !hides),
        inlineBare: tok.plain === true && (!parent || BLOCK_TAGS.has(parent.name) || parent.inlineBare),
        smallDepth: (parent ? parent.smallDepth : 0) + smallish,
        start: text.length,
        end: -1,
        at: open.length,
        closed: false,
      };
      el.plain = tok.plain === true && el.inlineBare && (!parent || parent.typoClean) && el.smallDepth <= 1;
      // The colour the element's text is drawn in and the colour behind it (its own, or its parent's;
      // black on white at the top). A semi-transparent paint is blended over what is behind it.
      // Text in (nearly) the colour behind it cannot be read: free.
      const placed = placedColours(memo, tok, parent, client);
      el.fgKeyed = placed.fg;
      el.bgKeyed = placed.bg;
      el.fg = placed.drawn.list;
      el.bg = placed.bg.list;
      el.fgPaints = placed.fgPaints;
      el.fillPaints = placed.fillPaints;
      if (!el.free && drawnInBackground(placed, client)) el.free = true;
      // FAINT / PALE flags the element's text has, its own or carried over from its parent.
      el.faintInside = tok.faint | (parent !== null && !tok.typo ? parent.faintInside & (tok.name === 'a' ? FAINT : FAINT | PALE) : 0);
      elements.push(el);
      open.push(el);
      if (tok.name === 'p' || P_SCOPE_FENCES.has(tok.name)) pScope.push(el);
      openCount.set(tok.name, (openCount.get(tok.name) || 0) + 1);
      if (hides) hideDepth += 1;
      if (block) push(' ', PIECE_GAP, gapHidden);
      continue;
    }
    // An end tag closes the nearest open element of that name; an unmatched one costs nothing.
    let gapHidden = hideDepth > 0;
    let closed = null;
    if ((openCount.get(tok.name) || 0) > 0) {
      for (let k = open.length - 1; k >= 0; k -= 1) {
        budgetTick();
        if (open[k].name !== tok.name) continue;
        closed = closeFrom(k)[0];
        gapHidden = closed.hides || hideDepth > 0;
        break;
      }
    }
    if (block) {
      push(' ', PIECE_GAP, gapHidden);
      // The element's own closing space goes with it, or two squeezed halves would still be a space apart.
      if (closed) closed.end = text.length;
    }
  }
  for (const el of open) el.end = text.length;
  // A plain element whose neighbouring letters belong to another element (a styled sibling that
  // restores the size the parent took away) is not taken as plain. Letters of a bare sibling (itself
  // plain before this check, under the same parent) look like the parent's own text and count as it.
  // The nearest piece on one side with a visible character (invisible characters are looked through;
  // a block boundary or a space ends the word; a hidden piece counts as letters of its own element).
  const n = text.length;
  const shows = new Uint8Array(n);
  const edge = new Array(n);
  for (let p = 0; p < n; p += 1) {
    if (kind[p] !== PIECE_TEXT) { shows[p] = 1; continue; }
    const visible = stripInvisible(text[p]);
    if (visible) { shows[p] = 1; edge[p] = [visible[0], visible[visible.length - 1]]; }
  }
  const prevShown = new Int32Array(n);
  const nextShown = new Int32Array(n);
  for (let p = 0, at = -1; p < n; p += 1) { if (shows[p]) at = p; prevShown[p] = at; }
  for (let p = n - 1, at = -1; p >= 0; p -= 1) { if (shows[p]) at = p; nextShown[p] = at; }
  const sameLook = (from, step, el) => {
    if (from < 0 || from >= n) return true;
    const p = step < 0 ? prevShown[from] : nextShown[from];
    if (p < 0 || kind[p] === PIECE_GAP) return true;
    if (kind[p] === PIECE_ALT) return false;
    if (edge[p][step < 0 ? 1 : 0] === ' ') return true;
    const by = owner[p];
    // (A link sibling is drawn in the link colour, not the parent's.)
    return by === el.parent || (by !== null && by.parent === el.parent && by.plainBase && by.name !== 'a');
  };
  for (const el of elements) el.plainBase = el.plain;
  for (const el of elements) {
    if (el.plain && !(sameLook(el.start - 1, -1, el) && sameLook(el.end, 1, el))) el.plain = false;
  }
  return { text, kind, hidden, elements };
}

/** Start tags that close an open <p>, and the elements a <p> is not closed across. */
const P_CLOSERS = new Set(['address', 'article', 'aside', 'blockquote', 'center', 'details', 'dialog', 'dir', 'div', 'dl', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'main', 'menu', 'nav', 'ol', 'p', 'pre', 'section', 'summary', 'table', 'ul']);
/** The HTML parser's "special" elements (the block-level ones its end-tag repair does not cross). */
const SPECIAL_ELEMENTS = new Set(['address', 'applet', 'area', 'article', 'aside', 'base', 'basefont', 'bgsound', 'blockquote', 'body', 'br', 'button', 'caption', 'center', 'col', 'colgroup', 'dd', 'details', 'dialog', 'dir', 'div', 'dl', 'dt', 'embed', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'frame', 'frameset', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'header', 'hgroup', 'hr', 'html', 'iframe', 'img', 'input', 'keygen', 'li', 'link', 'listing', 'main', 'marquee', 'menu', 'meta', 'nav', 'noembed', 'noframes', 'noscript', 'object', 'ol', 'p', 'param', 'plaintext', 'pre', 'script', 'search', 'section', 'select', 'source', 'style', 'summary', 'table', 'tbody', 'td', 'template', 'textarea', 'tfoot', 'th', 'thead', 'title', 'tr', 'track', 'ul', 'wbr', 'xmp']);
/** Elements an end tag of an element opened outside them does not reach across (the parser's scope). */
const SCOPE_FENCES = new Set(['applet', 'caption', 'html', 'table', 'td', 'th', 'marquee', 'object', 'template']);
const TABLE_PARTS = new Set(['table', 'tbody', 'thead', 'tfoot', 'tr', 'td', 'th', 'caption', 'colgroup']);
/** The parser's formatting elements (its adoption agency takes them out of the open elements). */
const FORMATTING_ELEMENTS = new Set(['a', 'b', 'big', 'code', 'em', 'font', 'i', 'nobr', 's', 'small', 'strike', 'strong', 'tt', 'u']);
const P_SCOPE_FENCES = new Set(['button', 'td', 'th', 'table', 'caption', 'html', 'marquee', 'object', 'template', 'applet']);
const SMALLISH_TAGS = new Set(['small', 'sub', 'sup', 'big']);

/**
 * Every reading of one client's pieces: each combination of hidden elements shown or dropped, images
 * on or off (alt text spliced in with no gap), block tags spaced or joined with nothing, each with and
 * without the squeeze. The squeeze drops every element that sits between two word characters (a
 * client that squeezes it, with a tiny font, the same colour or a clipped box, shows the two halves
 * as one word), and every element that ends in a letter right before a word (fillers glued to its
 * start); a plain element (see clientPieces) looks like the text around it and is never squeezed. It
 * runs over the same stream, after the other choices. Invisible characters and empty pieces are
 * looked through at an edge.
 * A reading is cut into lines at its block boundaries (each block a sentence of its own, so the
 * readings of a long minified mail share their sentences): a spaced reading adds the lines where some
 * piece differs from the first reading. `onLines(n, dirty, line, mode)` gets the lines of every reading
 * (line(k) builds line k)
 * (mode 'spaced', 'joined' or 'both'), to read what crosses a boundary. Linear in the pieces for each
 * of the 16 readings.
 */
function pieceReadings({ text, kind, hidden, elements }, out, onLines = null) {
  const count = text.length;
  const firstWord = new Uint8Array(count);
  const lastWord = new Uint8Array(count);
  const signif = new Uint8Array(count);
  budgetTick(count);
  for (let p = 0; p < count; p += 1) {
    if (kind[p] === PIECE_GAP) {
      signif[p] = 1;
      continue;
    }
    const visible = stripInvisible(text[p]);
    if (!visible) continue;
    signif[p] = 1;
    const first = String.fromCodePoint(visible.codePointAt(0));
    let lastStart = visible.length - 1;
    const low = visible.charCodeAt(lastStart);
    if (low >= 0xdc00 && low <= 0xdfff && lastStart > 0) {
      const high = visible.charCodeAt(lastStart - 1);
      if (high >= 0xd800 && high <= 0xdbff) lastStart -= 1;
    }
    const last = visible.slice(lastStart);
    firstWord[p] = isWordChar(first) ? 1 : 0;
    lastWord[p] = isWordChar(last) ? 1 : 0;
  }
  const anyHidden = hidden.includes(true);
  const anyAlt = kind.includes(PIECE_ALT);
  const anyGap = kind.includes(PIECE_GAP);
  const squeezable = elements.filter((el) => !el.plain && el.start < el.end);
  const included = new Uint8Array(count);
  const prevSig = new Int32Array(count);
  const nextSig = new Int32Array(count);
  // What the first reading (spaced, hidden shown, images off, no squeeze) shows of each piece.
  const baseShown = new Uint8Array(count);
  for (let p = 0; p < count; p += 1) baseShown[p] = kind[p] === PIECE_ALT ? 0 : 1;
  // One reading cut into lines (the text between two block boundaries), each marked dirty when some
  // piece in it differs from the first reading (all lines of the first reading are dirty). A line is
  // built only when asked for. A spaced reading adds its dirty lines; onLines reads the boundaries.
  const shownAt = new Uint8Array(count);
  const isGap = new Uint8Array(count);
  for (let p = 0; p < count; p += 1) isGap[p] = kind[p] === PIECE_GAP ? 1 : 0;
  // (Reused by every reading: a reading has at most count + 1 lines.)
  const starts = new Int32Array(count + 1);
  const ends = new Int32Array(count + 1);
  const dirtyAll = new Uint8Array(count + 1);
  const emit = (mode, base, dropHidden, diff) => {
    budgetTick(count);
    let n = 0;
    let changed = base ? 1 : 0;
    let covered = 0;
    let from = 0;
    for (let p = 0; p < count; p += 1) {
      if (diff) covered += diff[p];
      const gap = isGap[p];
      const shown = covered > 0 ? 0 : gap ? (dropHidden && hidden[p] ? 0 : 1) : included[p];
      shownAt[p] = shown && !gap ? 1 : 0;
      if (shown !== baseShown[p]) changed = 1;
      if (shown && gap) {
        starts[n] = from;
        ends[n] = p;
        dirtyAll[n] = changed;
        n += 1;
        from = p + 1;
        changed = base ? 1 : 0;
      }
    }
    starts[n] = from;
    ends[n] = count;
    dirtyAll[n] = changed;
    n += 1;
    const dirty = dirtyAll.subarray(0, n);
    const lines = new Array(n);
    const line = (k) => {
      let value = lines[k];
      if (value === undefined) {
        value = '';
        budgetTick(ends[k] - starts[k]);
        for (let p = starts[k]; p < ends[k]; p += 1) if (shownAt[p]) value += text[p];
        lines[k] = value;
      }
      return value;
    };
    if (mode !== 'joined') for (let k = 0; k < dirty.length; k += 1) if (dirty[k]) out.add(line(k));
    if (onLines && n > 1) onLines(n, dirty, line, anyGap ? mode : 'spaced');
  };
  for (const dropHidden of anyHidden ? [false, true] : [false]) {
    for (const images of anyAlt ? [false, true] : [false]) {
      for (let p = 0; p < count; p += 1) {
        included[p] = (dropHidden && hidden[p]) || (kind[p] === PIECE_ALT && !images) ? 0 : 1;
      }
      // Without the squeeze a spaced and a joined reading have the same lines.
      emit('both', !dropHidden && !images, dropHidden, null);
      if (!squeezable.length) continue;
      for (const flat of anyGap ? [false, true] : [false]) {
        budgetTick(3 * count + squeezable.length);
        // In a joined reading a block boundary is no gap for the squeeze.
        for (let p = 0; p < count; p += 1) if (kind[p] === PIECE_GAP) included[p] = flat ? 0 : 1;
        for (let p = 0, at = -1; p < count; p += 1) {
          if (included[p] && signif[p]) at = p;
          prevSig[p] = at;
        }
        for (let p = count - 1, at = count; p >= 0; p -= 1) {
          if (included[p] && signif[p]) at = p;
          nextSig[p] = at;
        }
        let diff = null;
        for (const el of squeezable) {
          // Nothing shown inside: dropping it changes nothing.
          if (nextSig[el.start] >= el.end) continue;
          const after = el.end < count ? nextSig[el.end] : count;
          if (after >= count || !firstWord[after] || kind[after] === PIECE_GAP) continue;
          const before = el.start > 0 ? prevSig[el.start - 1] : -1;
          if (before < 0 || !lastWord[before] || kind[before] === PIECE_GAP) {
            // At the start of a word: dropped too when it ends in a letter (a run of fillers glued to the word).
            const own = prevSig[el.end - 1];
            if (own < el.start || !lastWord[own]) continue;
          }
          if (!diff) diff = new Int32Array(count + 1);
          diff[el.start] += 1;
          diff[el.end] -= 1;
        }
        if (diff) emit(flat ? 'joined' : 'spaced', false, dropHidden, diff);
      }
    }
  }
}

/** True when Outlook's stream differs from the browser's: conditional markup, an Outlook hide, or mso-hide:all. */
function outlookDiffers(tokens) {
  for (const tok of tokens) {
    if (tok.mask !== BOTH) return true;
    if (tok.type === 'start' && tok.hide !== 0 && tok.hide !== BOTH) return true;
    // Outlook ignores -webkit-text-fill-color: its letters are drawn in color.
    if (tok.type === 'start' && (tok.fill || tok.bgOutlook)) return true;
  }
  return false;
}

/**
 * The readings of a scanned mail (scanMarkup) the claims check reads, as distinct strings: one
 * stream per client, a browser reading (conditional comments and the elements browsers hide
 * removed) and an Outlook reading (each conditional comment's markup inline, the text after an armed
 * `<!--[if !mso]><!-->` removed, mso-hide:all removed), each read in every combination of
 * pieceReadings. Hidden elements are dropped in the same stream that splices alt text in, joins
 * block tags and squeezes, so two hiding methods combined are read as one. `onLines` reads across
 * the block boundaries of each reading (see pieceReadings); without it nothing is.
 */
export function claimReadings(scanned, streams = claimStreams(scanned), onLines = null) {
  const out = new Set();
  for (const stream of streams) pieceReadings(stream, out, onLines);
  return [...out];
}

/**
 * The piece stream of each client (the browser's, and Outlook's when it differs): { text, kind, hidden,
 * elements }, with text already decoded, `kind` one of PIECE_KIND, `hidden` true inside an element that
 * client hides, and `elements` the piece range [start, end) of every element (its block spaces
 * included) with `hides`, `free` (hidden, faint or pale) and `plain`. Conditional comments no
 * modelled client splices in (scanMarkup's `detached`) are one more stream, each on lines of its own.
 */
export function claimStreams(scanned) {
  applyHidingModel(scanned);
  const memo = scanned.model.colourMemo;
  const streams = [clientPieces(scanned.tokens, BROWSER, memo)];
  if (outlookDiffers(scanned.tokens)) streams.push(clientPieces(scanned.tokens, OUTLOOK, memo));
  if (scanned.detached && scanned.detached.length) streams.push(detachedPieces(scanned.detached, memo));
  return streams;
}

/** The pieces of every detached conditional comment in one stream, a line break between two of them. */
function detachedPieces(lists, memo) {
  const merged = { text: [], kind: [], hidden: [], elements: [] };
  for (const list of lists) {
    const part = clientPieces(list, OUTLOOK, memo);
    if (!part.text.length) continue;
    if (merged.text.length) {
      merged.text.push('\n');
      merged.kind.push(PIECE_TEXT);
      merged.hidden.push(false);
    }
    const shift = merged.text.length;
    for (let p = 0; p < part.text.length; p += 1) {
      merged.text.push(part.text[p]);
      merged.kind.push(part.kind[p]);
      merged.hidden.push(part.hidden[p]);
    }
    for (const el of part.elements) merged.elements.push({ ...el, start: el.start + shift, end: el.end + shift });
  }
  return merged;
}


/**
 * Whether a client's reading gives its real <html> or <body> attributes that hide what is inside
 * (a style or class the check reads as hiding, faint or a layout trick, or `hidden`, `inert` or
 * `popover`), in a way the walk does not see. A browser makes each of the two elements once: from
 * its own start tag, or without one (<html> after any earlier tag or text, <body> after page text,
 * a tag that does not belong in the head, a </br>, </body> or </html>). Every later start tag of
 * the same name, after </html> too but not inside a <template>, adds the attributes the element
 * does not have yet (the first value of a name wins). So the element is judged with its merged
 * attributes and the style rules: a split such as `<body class="a">` ... `<body data-x>` with a
 * `body.a[data-x]` rule hides, and so does a `body` rule on a page written without a <body> tag.
 * The walk judges an element made from its own first tag; this judges the rest.
 */
const PAGE_RAW_TEXT = new Set(['title', 'noscript', 'noframes', 'textarea', 'xmp']);
const HIDING_ATTRS = new Set(['hidden', 'inert', 'popover']);
function pageTagRepeated(tokens, client, model) {
  const page = new Map();
  const make = (name, attrs) => {
    if (!page.has(name)) {
      page.set(name, { attrs: new Map(), own: attrs !== null, added: false });
      if (attrs) for (const [attr, value] of attrs) if (!page.get(name).attrs.has(attr)) page.get(name).attrs.set(attr, value);
      return;
    }
    if (!attrs) return;
    const el = page.get(name);
    for (const [attr, value] of attrs) if (!el.attrs.has(attr)) { el.attrs.set(attr, value); el.added = true; }
  };
  let templates = 0;
  // Text inside <title>, <style> or <script> is not page text and makes no <body>. A browser ignores
  // the slash of <title/> and the like, so the slash does not end it.
  let raw = 0;
  let first = true;
  for (const tok of tokens) {
    budgetTick();
    if (!(tok.mask & client)) continue;
    if (tok.type === 'text') {
      // Only tab, line feed, form feed, carriage return and space are not page text (and a byte
      // order mark at the very start of the mail).
      const text = first ? tok.text.replace(/^\uFEFF/, '') : tok.text;
      if (templates === 0 && raw === 0 && /[^\t\n\f\r ]/.test(text)) { make('html', null); make('body', null); }
      if (text.length) first = false;
      continue;
    }
    first = false;
    if (tok.name === 'template') {
      if (tok.type === 'start') templates += 1;
      else if (tok.type === 'end' && templates > 0) templates -= 1;
      make('html', null);
      continue;
    }
    if (templates > 0) continue;
    if (PAGE_RAW_TEXT.has(tok.name)) {
      if (tok.type === 'start') raw += 1;
      else if (tok.type === 'end' && raw > 0) raw -= 1;
    }
    if (tok.type === 'start' && (tok.name === 'html' || tok.name === 'body')) {
      if (tok.name === 'body') make('html', null);
      make(tok.name, Array.isArray(tok.attrs) ? tok.attrs : []);
      continue;
    }
    make('html', null);
    if (tok.type === 'end' ? tok.name === 'body' || tok.name === 'html' || tok.name === 'br' : !HEAD_ELEMENTS.has(tok.name)) make('body', null);
  }
  for (const [name, el] of page) {
    // An element made from its own first tag that no later tag changed is the walk's to judge.
    if (el.own && !el.added) continue;
    const attrs = [...el.attrs];
    if (attrs.some(([attr]) => HIDING_ATTRS.has(attr))) return true;
    if (!model) { if (attrs.length) return true; continue; }
    const look = elementLook(name, attrs, model.rules, model.cache);
    if ((look & BOTH & client) !== 0 || (((look >> 2) & 3) & FAINT) !== 0) return true;
    if (layoutLook(name, attrs, model.rules, model.cache) === true) return true;
  }
  return false;
}

/**
 * True when the {{unsubscribeUrl}} link of a client's reading is shown with visible text: an <a> with
 * that href in markup that client shows, outside every element that client hides (style blocks and
 * #id/class rules included) and not faint (a font under 8 px, a transparent colour or opacity up to
 * 0.1, inline or from a style block). White text counts as shown. Images in the link do not count.
 */
function unsubscribeShownTo(tokens, client, memo, href = '{{unsubscribeUrl}}', model = null) {
  if (pageTagRepeated(tokens, client, model)) return false;
  const open = [];
  const openCount = new Map();
  let hiddenOpen = 0;
  let linkOpen = 0;
  // The open <p> elements and the elements a <p> is not closed across, innermost last.
  const pScope = [];
  // Per tag name, its open elements (newest last); and the open special and scope-fence elements,
  // so an end tag is decided without searching the stack.
  const byName = new Map();
  const specials = [];
  const fences = [];
  const forget = (el) => {
    el.closed = true;
    openCount.set(el.name, openCount.get(el.name) - 1);
    const same = byName.get(el.name);
    if (same && same[same.length - 1] === el) same.pop();
    if (specials.length && specials[specials.length - 1] === el) specials.pop();
    if (fences.length && fences[fences.length - 1] === el) fences.pop();
    if (el.hidden) hiddenOpen -= 1;
    if (el.link) linkOpen -= 1;
  };
  const closeFrom = (k) => {
    budgetTick(open.length - k);
    const gone = open.splice(k);
    for (let g = gone.length - 1; g >= 0; g -= 1) if (!gone[g].closed) forget(gone[g]);
    // An element removed out of order (a formatting element) may now be on top: drop it.
    while (open.length && open[open.length - 1].closed) open.pop();
    while (pScope.length && pScope[pScope.length - 1].closed) pScope.pop();
  };
  for (const tok of tokens) {
    budgetTick();
    if (!(tok.mask & client)) continue;
    if (tok.type === 'text') {
      // (Text drawn in the colour behind it is not seen either.)
      const top = open.length ? open[open.length - 1] : null;
      if (linkOpen > 0 && hiddenOpen === 0 && !(top && top.sameColour) && /\S/.test(stripInvisible(tok.text))) return true;
      continue;
    }
    if (tok.type === 'end') {
      // A browser closes nothing at </body> or </html>: what follows goes back into the elements still
      // open, so an early </body> does not take the footer out of a hiding element.
      if (tok.name === 'body' || tok.name === 'html') continue;
      const same = byName.get(tok.name);
      const match = same && same.length ? same[same.length - 1] : null;
      if (!match) continue;
      // As a browser: an end tag does not reach across a table cell, caption or other scope fence
      // opened inside its element (it is ignored), unless it is a table part itself.
      // (An element taken out of order, such as a </form>, can sit inside these lists: skip it.)
      while (fences.length && fences[fences.length - 1].closed) fences.pop();
      while (specials.length && specials[specials.length - 1].closed) specials.pop();
      const fenced = fences.length && fences[fences.length - 1].at > match.at && !TABLE_PARTS.has(tok.name);
      if (fenced) continue;
      // A table part's end tag does not reach out of a table opened inside its own element, </p> closes
      // only the innermost open paragraph in scope, and </li> does not reach out of a list opened inside it.
      { const tables = byName.get('table'); if (TABLE_PARTS.has(tok.name) && tok.name !== 'table' && tables && tables.length && tables[tables.length - 1].at > match.at) continue; }
      if (tok.name === 'p' && pScope.length && pScope[pScope.length - 1] !== match) continue;
      if (tok.name === 'li' && ['ul', 'ol'].some((n) => { const lists = byName.get(n); return lists && lists.length && lists[lists.length - 1].at > match.at; })) continue;
      const blockAbove = specials.length && specials[specials.length - 1].at > match.at;
      if (SPECIAL_ELEMENTS.has(tok.name)) {
        // </form> removes only the form; what is open inside it stays open.
        if (tok.name === 'form' && open[open.length - 1] !== match) { forget(match); continue; }
        closeFrom(match.at);
        continue;
      }
      if (blockAbove) {
        // A formatting element (</b>, </a>, </font>) is taken out of the open elements, and what is
        // open inside it stays open; any other end tag (</span>, </o:p>) is ignored. Either way the
        // block element opened inside it, and what hides it, stays.
        if (FORMATTING_ELEMENTS.has(tok.name)) forget(match);
        continue;
      }
      closeFrom(match.at);
      continue;
    }
    let duplicateHead = false;
    if ((openCount.get('head') || 0) > 0) {
      if (tok.name === 'head') duplicateHead = true;
      else if (!HEAD_ELEMENTS.has(tok.name)) {
        const heads = byName.get('head');
        if (heads && heads.length) closeFrom(heads[heads.length - 1].at);
      }
    }
    // A block start tag closes an open <p> (an unclosed small-print paragraph does not swallow the footer).
    if (P_CLOSERS.has(tok.name) && pScope.length && pScope[pScope.length - 1].name === 'p') closeFrom(pScope[pScope.length - 1].at);
    if (VOID_ELEMENTS.has(tok.name) || duplicateHead) continue;
    // An element that moves, clips, masks or scales what is inside it hides the link as far as this
    // check can tell (the relay's footer pins all of that on itself; an ancestor it cannot).
    // (A popover is not shown until a script opens it; an inert footer cannot be clicked.)
    const hidden = (tok.hide & client) !== 0 || (tok.faint & FAINT) !== 0 || tok.layout === true || tok.attrs.some(([attr]) => attr === 'popover' || attr === 'inert')
      // A <details> or <dialog> without `open` shows nothing of what is inside it (but a summary).
      || ((tok.name === 'details' || tok.name === 'dialog') && !tok.attrs.some(([attr]) => attr === 'open'));
    const firstHref = tok.name === 'a' ? tok.attrs.find(([attr]) => attr === 'href') : null;
    const link = Boolean(firstHref) && String(firstHref[1]).trim() === href;
    const parent = open.length ? open[open.length - 1] : null;
    const el = { name: tok.name, hidden, link, at: open.length, closed: false };
    const placed = placedColours(memo, tok, parent, client);
    el.fgKeyed = placed.fg;
    el.bgKeyed = placed.bg;
    el.fg = placed.drawn.list;
    el.bg = placed.bg.list;
    el.fgPaints = placed.fgPaints;
    el.fillPaints = placed.fillPaints;
    el.sameColour = drawnInBackground(placed, client);
    open.push(el);
    if (tok.name === 'p' || P_SCOPE_FENCES.has(tok.name)) pScope.push(el);
    openCount.set(tok.name, (openCount.get(tok.name) || 0) + 1);
    if (!byName.has(tok.name)) byName.set(tok.name, []);
    byName.get(tok.name).push(el);
    if (SPECIAL_ELEMENTS.has(tok.name)) specials.push(el);
    if (SCOPE_FENCES.has(tok.name)) fences.push(el);
    if (hidden) hiddenOpen += 1;
    if (link) linkOpen += 1;
  }
  return false;
}

/**
 * True only when {{unsubscribeUrl}} is the href of an <a> a reader sees with text, in the browser
 * reading AND in the Outlook reading (the same hiding model as the claims check: inline styles,
 * style-block rules, the `hidden` attribute, hidden elements, Outlook's conditional comments and
 * mso-hide:all), and not faint (under 8 px or transparent) or in the colour behind it. A link hidden in either reading, and anything unclear,
 * is false, so the relay adds its own footer. So is any mail with markup the model does not cover
 * (scanMarkup's `unsupported`), unless `allowUnsupported` is set. `scanned` is scanMarkup(html) when the
 * caller already has it (the relay scans a mail once per request); `model` is the hiding model of the
 * same mail without the footer (scanned.model), reused when the style blocks are the same.
 */
export function unsubscribeLinkVisible(html, { allowUnsupported = false, scanned = scanMarkup(html), model = null, href = '{{unsubscribeUrl}}' } = {}) {
  // Markup the hiding model does not cover (refused for marketing kinds): never trusted to show the link.
  if (!allowUnsupported && scanned.unsupported.length) return false;
  applyHidingModel(scanned, model);
  const memo = scanned.model.colourMemo;
  return unsubscribeShownTo(scanned.tokens, BROWSER, memo, href, scanned.model) && unsubscribeShownTo(scanned.tokens, OUTLOOK, memo, href, scanned.model);
}

/** Start tags with their attributes (see scanMarkup). */
export function scanTags(html) {
  return scanMarkup(html).tags;
}

/* ------------------------------------------------------------------ CSS */

/**
 * CSS escapes (\75 rl, \:) decoded, so an escaped url( or scheme reads as written.
 * A backslash at the end of a line is a CSS line continuation and is removed first, so it cannot
 * split a word inside a string.
 */
function cssUnescape(text) {
  const joined = String(text).replace(/\\(?:\r\n|\n|\r|\f)/g, '');
  return joined.replace(/\\(?:([0-9a-fA-F]{1,6})[ \t\n\r\f]?|([^\n\r\f0-9a-fA-F]))/g, (_, hex, ch) => {
    if (ch !== undefined) return ch;
    const code = Number.parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '�';
  });
}

/** CSS comments removed, in linear time (an unclosed comment runs to the end). */
function stripCssComments(text) {
  let out = '';
  let i = 0;
  for (;;) {
    const open = text.indexOf('/*', i);
    if (open < 0) return out + text.slice(i);
    out += text.slice(i, open);
    const close = text.indexOf('*/', open + 2);
    if (close < 0) return out;
    i = close + 2;
  }
}

const CSS_URL_RE = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^"'\s)]+))/gi;
const CSS_IMPORT_RE = /@import\s+(["'])([^"']*)\1/gi;
const CSS_IMAGE_SET_RE = /(?:-webkit-)?image-set\(/gi;

/** Quoted strings inside image-set(...) (nested parentheses followed), each start walked once. */
function imageSetStrings(css) {
  const out = [];
  CSS_IMAGE_SET_RE.lastIndex = 0;
  let match;
  while ((match = CSS_IMAGE_SET_RE.exec(css))) {
    let k = match.index + match[0].length;
    let depth = 1;
    let quote = '';
    let start = 0;
    for (; k < css.length && depth > 0; k += 1) {
      const ch = css[k];
      if (quote) {
        if (ch === '\\') k += 1;
        else if (ch === quote) {
          out.push(css.slice(start, k));
          quote = '';
        }
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        start = k + 1;
      } else if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
    }
    if (quote) out.push(css.slice(start));
    CSS_IMAGE_SET_RE.lastIndex = Math.max(CSS_IMAGE_SET_RE.lastIndex, k);
  }
  return out;
}

/** Image references in CSS anywhere in the HTML: url(), @import and image-set() strings. */
function cssReferences(source) {
  const decoded = cssUnescape(decodeEntities(source));
  const variants = new Set([source, decoded, stripCssComments(decoded)]);
  const urls = new Set();
  for (const css of variants) {
    for (const match of css.matchAll(CSS_URL_RE)) urls.add(match[1] ?? match[2] ?? match[3]);
    for (const match of css.matchAll(CSS_IMPORT_RE)) urls.add(match[2]);
    for (const value of imageSetStrings(css)) urls.add(value);
  }
  return [...urls];
}

/* ------------------------------------------------------------------ the checks */

/**
 * Absolute URLs anywhere in the HTML (also in comments and in text), raw and with character
 * references decoded: every http: or https: run, and '//host' right after '=', a quote, '(' or
 * a space. A backstop for markup a mail client reads differently from the scanner.
 */
function looseUrls(source) {
  const out = new Set();
  for (const text of new Set([source, decodeEntities(source)])) {
    for (const match of text.matchAll(/https?:[^\s"'<>`]*/gi)) out.add(match[0]);
    for (const match of text.matchAll(/(?:^|[=("'\s,])(\/\/[^\s"'<>`/\\?#]+)/g)) out.add(`https:${match[1]}`);
  }
  return out;
}

function identifierHost(raw) {
  try {
    return IDENTIFIER_HOSTS.has(bareHost(new URL(raw).hostname));
  } catch {
    return false;
  }
}

/**
 * Every link and image reference in the HTML (and bare URLs in the text part):
 * [{ kind: 'link'|'image', url, ok, reason, host, tag }]. Refused markup comes first as
 * { kind: 'link', ok: false, reason: 'markup', tag }. Then the attributes of every tag the scanner
 * found (comments and text-only elements included), CSS references, absolute URLs anywhere else in
 * the HTML that no attribute or CSS rule covered (tag 'loose': allowed as a link or as an image),
 * and http(s) URLs in the text part.
 */
export function checkLinks(html, site, { emailSite = null, settings = null, text = '', scanned = null } = {}) {
  const ctx = { site, emailSite, settings };
  const out = [];
  const source = String(html || '');
  const { tags, problems } = scanned || scanMarkup(source);
  for (const problem of problems) out.push({ kind: 'link', url: '', ok: false, reason: 'markup', host: '', tag: problem.tag });
  const seen = new Set();
  const add = (kind, url, tag) => {
    seen.add(url);
    seen.add(decodeEntities(url));
    out.push({ kind, url, ...(kind === 'link' ? checkLinkUrl(url, ctx) : checkImageUrl(url, ctx)), tag });
  };
  for (const tag of tags) {
    for (const [attrName, value] of tag.attrs) {
      if (LINK_ATTRS.has(attrName) || attrName.endsWith(':href')) add('link', value, tag.name);
      else if (IMAGE_ATTRS.has(attrName) || attrName.endsWith(':src')) add('image', value, tag.name);
      else if (LINK_LIST_ATTRS.has(attrName)) {
        // Lists are split after decoding, as a browser does; '&' is escaped again so the check
        // decodes each part exactly once.
        for (const url of decodeEntities(value).split(/[\t\n\f\r ]+/).filter(Boolean)) add('link', url.replace(/&/g, '&amp;'), tag.name);
      } else if (SRCSET_ATTRS.has(attrName)) {
        for (const part of decodeEntities(value).split(',')) {
          const url = part.trim().split(/[\t\n\f\r ]+/)[0];
          if (url) add('image', url.replace(/&/g, '&amp;'), tag.name);
        }
      }
    }
  }
  for (const url of cssReferences(source)) if (url && !seen.has(url)) add('image', url, 'css');
  for (const url of looseUrls(source)) {
    if (seen.has(url) || identifierHost(url)) continue;
    const asLink = checkLinkUrl(url, ctx);
    if (asLink.ok || checkImageUrl(url, ctx).ok) continue;
    seen.add(url);
    out.push({ kind: 'link', url, ...asLink, tag: 'loose' });
  }
  for (const match of String(text || '').matchAll(/https?:\/\/[^\s<>"')]+/gi)) out.push({ kind: 'link', url: match[0], ...checkLinkUrl(match[0], ctx), tag: 'text' });
  return out;
}

/* ------------------------------------------------------------------ body checks */

function consentProblem(kind, consent) {
  if (NO_CONSENT_KINDS.has(kind)) return '';
  if (!isPlainObject(consent) || !clean(consent.basis, 40)) return 'missing';
  if (VERIFIED_CONSENT_KINDS.has(kind) && clean(consent.grade, 40).toLowerCase() === 'unverified') return 'unverified';
  return '';
}

function senderIdentityComplete(sender) {
  if (!isPlainObject(sender)) return false;
  const legal = clean(sender.legalName, 200);
  const id = clean(sender.orgNumber, 40) || clean(sender.personalName, 200);
  return Boolean(legal && id && clean(sender.address, 300) && EMAIL_RE.test(clean(sender.email, 320)));
}

/**
 * Kinds the site may send (legacy flags, or the feature tree through deps.entitledKeys). `campaign`
 * only when the site-config email block would allow campaigns (lib/email-site-config.js): a known
 * plan that is not the free plan (or campaigns on the free plan) and the Brevo terms check recorded.
 */
export function entitledKinds(site, settings, { entitledKeys = null } = {}) {
  let entitled = null;
  if (typeof entitledKeys === 'function') {
    try {
      entitled = entitledKeys(site) || null;
    } catch {
      entitled = null;
    }
  }
  return emailKindsForSite(site, settings, { entitled });
}

function confirmedOwners(site, emailSite, getSalesClients) {
  const owner = resolveOwnerRecipients(site, { emailSite, getSalesClients });
  return owner.source === 'ownerRecipients' || owner.source === 'clientAdmin' ? owner.recipients : [];
}

function suspendedFor(emailSite, cls) {
  const suspended = emailSite?.suspended;
  if (!suspended) return false;
  if (isPlainObject(suspended) && Array.isArray(suspended.classes) && suspended.classes.length) return suspended.classes.includes(cls);
  return true;
}

/* ------------------------------------------------------------------ message building */

export function publicBaseUrl(env = process.env) {
  const raw = clean(env?.APP_URL, 300).replace(/\/+$/, '');
  return /^https:\/\/[^/\s]+$/.test(raw) ? raw : DEFAULT_PUBLIC_BASE;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const FOOTER_REASON = {
  nb: {
    'cart-recovery': 'fordi du startet et kjøp hos oss',
    'back-in-stock': 'fordi du ba om beskjed når varen kom tilbake',
    'review-request': 'fordi du har handlet hos oss',
    winback: 'fordi du har sagt ja til e-post fra oss',
    welcome: 'fordi du meldte deg på nyhetsbrevet vårt',
    campaign: 'fordi du har sagt ja til e-post fra oss',
    'double-opt-in': 'fordi adressen ble meldt på nyhetsbrevet vårt',
    test: 'som en test',
  },
  en: {
    'cart-recovery': 'because you started a purchase with us',
    'back-in-stock': 'because you asked to hear when the item is back',
    'review-request': 'because you shopped with us',
    winback: 'because you agreed to receive email from us',
    welcome: 'because you signed up for our newsletter',
    campaign: 'because you agreed to receive email from us',
    'double-opt-in': 'because this address was signed up for our newsletter',
    test: 'as a test',
  },
};

function senderLines(sender) {
  if (!isPlainObject(sender)) return [];
  const id = clean(sender.orgNumber, 40) ? `Org.nr. ${clean(sender.orgNumber, 40)}` : clean(sender.personalName, 200);
  return [clean(sender.legalName, 200), id, clean(sender.address, 300), clean(sender.email, 320)].filter(Boolean);
}

const SHIELDED = (props) => props.map((prop) => `${prop}!important`).join(';');
// (The leading margin-top, padding and border are what the tests and probes find the footer by; the
// !important list after them pins every paint, size, layout and visibility property a style-sheet rule in
// the mail could use to hide, move, clip, mask, scale or recolour the footer.)
const FOOTER_PINS = [
  'display:block', 'visibility:visible', 'opacity:1', 'position:static', 'float:none', 'transform:none', 'scale:none', 'translate:none',
  'rotate:none', 'zoom:1', 'clip-path:none', 'mask:none', '-webkit-mask:none', 'filter:none', 'mix-blend-mode:normal',
  'content-visibility:visible', 'height:auto', 'max-height:none', 'width:auto', 'max-width:none', 'overflow:visible',
  'pointer-events:auto', 'font-family:Arial,Helvetica,sans-serif', 'font-size:12px', 'font-size-adjust:none', 'line-height:1.4',
  'letter-spacing:normal', 'word-spacing:normal', 'text-indent:0', 'text-shadow:none', '-webkit-text-stroke:0', '-webkit-text-security:none', 'outline:none',
  'mso-hide:none',
];
const FOOTER_STYLE = `margin-top:24px;padding-top:12px;padding-bottom:12px;border-top:1px solid #dddddd;${SHIELDED([
  'background:#ffffff', 'color:#666666', '-webkit-text-fill-color:#666666', ...FOOTER_PINS, 'text-decoration:none',
  'margin-top:24px', 'margin-bottom:0', 'margin-left:0', 'margin-right:0',
  'padding-top:12px', 'padding-right:12px', 'padding-bottom:12px', 'padding-left:12px',
  'border-top:1px solid #dddddd', 'border-right:0 none', 'border-bottom:0 none', 'border-left:0 none',
])}`;
const FOOTER_LINK_STYLE = SHIELDED([
  'color:#666666', '-webkit-text-fill-color:#666666', 'background:transparent',
  ...FOOTER_PINS.map((pin) => (pin === 'display:block' ? 'display:inline' : pin)), 'margin:0', 'padding:0', 'border:0 none',
]);

function footerFor({ kind, shop, unsubUrl, sender, lang }) {
  const nb = lang !== 'en';
  const reason = (nb ? FOOTER_REASON.nb : FOOTER_REASON.en)[kind] || (nb ? 'fordi du har kontakt med oss' : 'because you are in touch with us');
  const lead = nb ? `Du får denne e-posten fra ${shop} ${reason}.` : `You receive this email from ${shop} ${reason}.`;
  const unsub = nb ? 'Meld deg av' : 'Unsubscribe';
  const lines = NO_SENDER_KINDS.has(kind) ? [] : senderLines(sender);
  // Every paint, size and visibility property inline with !important (an inline !important declaration
  // beats any style-sheet rule, !important ones included): the footer shows on whatever the mail
  // paints behind it and whatever its rules say about div and a. inlineShield reads the same set.
  const html = `<div style="${FOOTER_STYLE}">${escapeHtml(lead)} <a href="${escapeHtml(unsubUrl)}" style="${FOOTER_LINK_STYLE}">${escapeHtml(unsub)}</a>${lines.length ? `<br>${lines.map(escapeHtml).join(' · ')}` : ''}</div>`;
  const text = `\n\n--\n${lead}\n${unsub}: ${unsubUrl}${lines.length ? `\n${lines.join(' · ')}` : ''}\n`;
  return { html, text };
}

/**
 * Where the relay's footer goes: the index of the last </body> end tag the tokenizer reads as markup
 * (never one inside a comment, such as an Outlook conditional comment), or -1 (then at the end).
 * `scanned` is scanMarkup(html).
 */
export function footerIndex(scanned) {
  const events = scanned.events;
  for (let k = events.length - 1; k >= 0; k -= 1) {
    if (events[k].type === 'end' && events[k].name === 'body') return events[k].index;
  }
  return -1;
}

/** The html with the footer at footerIndex (`at`, found from `scanned` or a scan of its own when not given). */
/** The footer's markup with a placeholder link, for checking where it would show (the relay's own check). */
export function footerProbeHtml({ kind, sender, href = '{{unsubscribeUrl}}' }) {
  return footerFor({ kind, shop: 'x', unsubUrl: href, sender, lang: 'nb' }).html;
}
/**
 * The href the check gives the footer's link in its probe copy of the mail, so only the relay's own
 * link counts there (a link of the mail's own to {{unsubscribeUrl}} never does).
 */
export const FOOTER_PROBE_HREF = '{{relayFooterUnsubscribeUrl}}';

export function withFooterHtml(html, footer, { scanned = null, at = null } = {}) {
  if (!html) return html;
  const index = Number.isInteger(at) ? at : footerIndex(scanned || scanMarkup(html));
  if (index < 0) return `${html}${footer}`;
  return `${html.slice(0, index)}${footer}${html.slice(index)}`;
}

function replacePlaceholders(value, unsubUrl) {
  return String(value).split('{{unsubscribeUrl}}').join(unsubUrl).split('{{preferencesUrl}}').join(unsubUrl);
}

/* ------------------------------------------------------------------ brand cache */

const brandWrites = new Map();

async function rememberBrand(siteId, { name, accent, lang }, now) {
  const last = brandWrites.get(siteId) || 0;
  if (now - last < BRAND_WRITE_EVERY_MS) return;
  brandWrites.set(siteId, now);
  try {
    await withFileLock(EMAIL_FILES.brandCache, () => {
      const cache = readJson(EMAIL_FILES.brandCache, {}) || {};
      const next = { name: clean(name, 120), accent: /^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(clean(accent, 20)) ? clean(accent, 20) : '', lang: clean(lang, 5) === 'en' ? 'en' : 'nb' };
      const prev = cache[siteId] || {};
      if (prev.name === next.name && prev.accent === next.accent && prev.lang === next.lang) return;
      cache[siteId] = { ...next, updatedAt: new Date(now).toISOString() };
      writeJsonAtomic(EMAIL_FILES.brandCache, cache);
    });
  } catch (error) {
    console.warn('[email-relay] brand cache write failed:', error?.code || 'error');
  }
}

/* ------------------------------------------------------------------ the pipeline */

const inflight = new Set();
/** Dedupe keys of sends in progress in any hub process: { [dedupeKey]: reservedAtMs }. */
export const RELAY_INFLIGHT_FILE = 'email-relay-inflight.json';
/** A reservation older than this is taken to belong to a process that died mid-send. */
export const RELAY_RESERVATION_MS = 10 * 60_000;

function readReservations() {
  try {
    const value = readJson(RELAY_INFLIGHT_FILE, {});
    return isPlainObject(value) ? value : {};
  } catch {
    // A damaged reservation file only holds sends in progress; the message log still dedupes.
    return {};
  }
}

/**
 * Reserves a dedupe key for one send across hub processes (under a file lock): null when another
 * send holds it (a reservation younger than RELAY_RESERVATION_MS) or the message log already has
 * it, else a handle whose release() drops the reservation. The relay releases only after the
 * message's log line is written, so a second process sees either the reservation or the line.
 */
export async function reserveRelayDedupe(key, { now = Date.now(), log = emailLog } = {}) {
  const id = String(key || '');
  if (!id) return null;
  const reserved = await withFileLock(RELAY_INFLIGHT_FILE, () => {
    const live = {};
    for (const [held, at] of Object.entries(readReservations())) {
      const ms = Number(at);
      if (Number.isFinite(ms) && now - ms < RELAY_RESERVATION_MS && ms - now < RELAY_RESERVATION_MS) live[held] = ms;
    }
    if (Object.hasOwn(live, id) || log.hasDedupeKey(id)) return false;
    live[id] = now;
    writeJsonAtomic(RELAY_INFLIGHT_FILE, live);
    return true;
  });
  if (!reserved) return null;
  let released = false;
  return {
    async release() {
      if (released) return;
      released = true;
      await withFileLock(RELAY_INFLIGHT_FILE, () => {
        const current = readReservations();
        if (!Object.hasOwn(current, id)) return;
        delete current[id];
        writeJsonAtomic(RELAY_INFLIGHT_FILE, current);
      });
    },
  };
}

/**
 * True only for a 400 refusal about this recipient (the contact or address is blocked or
 * blacklisted). Account, key, IP, sender or domain blocks and every 401, 403 and 429 are not about
 * the recipient and must never add a global row.
 */
function looksRecipientBlocked(error) {
  if (Number(error?.status) !== 400) return false;
  const text = `${error?.brevoCode || ''} ${error?.brevoMessage || ''}`.toLowerCase();
  if (!/\bblock(ed)?\b|blacklist/.test(text)) return false;
  if (/\b(account|ip|key|api|sender|domain|user|plan|permission|unauthori[sz]ed)\b/.test(text)) return false;
  return /\b(contact|recipient|email|address)\b/.test(text) || /^\s*(blocked|blacklisted)\s*$/.test(text);
}

/**
 * Sends one email for a site. Resolves { status, body } and never throws.
 * options: now, emailKey (the presented x-email-key; checked here unless authenticated:true),
 * deps: { settings, quota, log, brevo, env, entitledKeys, getSalesClients, mintUnsubToken }.
 */
export async function relaySend(site, body = {}, { now = Date.now(), emailKey = '', authenticated = false, deps = {} } = {}) {
  try {
    return await runRelay(site, isPlainObject(body) ? body : {}, { now, emailKey, authenticated, deps });
  } catch (error) {
    console.error('[email-relay] send failed:', error?.code || error?.message || 'error');
    return fail(500, 'internal');
  }
}

async function runRelay(site, body, { now, emailKey, authenticated, deps }) {
  const siteId = clean(site?.id, 80);
  // 1
  if (!authenticated) {
    const match = findSiteByEmailKey(emailKey, { now });
    if (!match || !siteId || match.siteId !== siteId) return fail(401, 'unauthorized');
  }
  // 1b: a site whose client's contract has ended (the cancellation stops, lib/cancellation-stops.js) sends
  // nothing through the hub. Without the lifecycle.cancellation switch this reads nothing.
  if (await hubEmailStopForSite(site, { getSalesClients: deps.getSalesClients, now })) return fail(403, 'contract_ended');
  const settings = deps.settings || readEmailSettings();
  const env = deps.env || process.env;
  const brevo = deps.brevo || brevoClient;
  const log = deps.log || emailLog;
  const quota = deps.quota || createEmailQuota();
  // 2
  if (!brevo.brevoConfigured({ env })) return fail(503, 'not_configured');
  // 3
  if (settings.killSwitch === true) return fail(503, 'paused');
  if (!suppressionsAvailable()) return fail(503, 'suppressions_unavailable');
  let emailSite;
  try {
    emailSite = readEmailSite(siteId);
  } catch {
    return fail(503, 'paused');
  }
  const kind = clean(body.kind, 40);
  const cls = KIND_CLASS[kind] || '';
  // 4
  if (!emailPlatformEnabled(settings) || !siteInRollout(siteId, settings)) return fail(403, 'not_enabled');
  if (kind !== 'test' && !dpaAccepted(emailSite)) return fail(403, 'dpa_missing');
  // 5
  if (cls && suspendedFor(emailSite, cls)) return fail(403, 'suspended');
  // 6
  if (!cls || !entitledKinds(site, settings, { entitledKeys: deps.entitledKeys }).includes(kind)) return fail(403, 'not_entitled');
  // 7
  const to = clean(body.to?.email ?? body.to, 320).toLowerCase();
  if (!EMAIL_RE.test(to)) return fail(400, 'bad_recipient');
  // 8
  const html = typeof body.html === 'string' ? body.html : '';
  const text = typeof body.text === 'string' ? body.text : '';
  if (Buffer.byteLength(html, 'utf8') > MAX_HTML_BYTES || Buffer.byteLength(text, 'utf8') > MAX_HTML_BYTES) return fail(413, 'too_large');
  if (!html.trim() && !text.trim()) return fail(400, 'empty_body');
  // 9
  const subject = typeof body.subject === 'string' ? body.subject.trim() : '';
  if (!subject || subject.length > MAX_SUBJECT) return fail(400, 'bad_subject');
  const ref = clean(withoutControls(body.ref), 120);
  if (kind !== 'test' && !ref) return fail(400, 'bad_ref');
  // 10
  const consentIssue = consentProblem(kind, body.consent);
  if (consentIssue) return fail(409, 'no_consent', { reason: consentIssue });
  // 11
  if (!NO_SENDER_KINDS.has(kind) && !senderIdentityComplete(body.sender)) return fail(422, 'sender_identity_missing');
  // 12-14 and the unsubscribe checks: one job in the check pool (lib/email-check-worker.js), off the
  // event loop and killed past its deadline. Their time counts against the site's check-time window
  // (SITE_CHECK_CAP_MS per SITE_CHECK_WINDOW_MS); a site over it is refused before any of them runs.
  const checked = await runMailCheck(siteId, {
    op: 'relay',
    site,
    emailSite,
    settings,
    kind,
    subject,
    html,
    text,
    brand: body.brand,
    sender: body.sender,
  }, { now, checkLimiter: deps.checkLimiter, checkPool: deps.checkPool, budgetMs: deps.checkBudgetMs });
  if (checked.refusal) return checked.refusal;
  if (checked.answer.failure) return checked.answer.failure;
  const { bodyEnd } = checked.answer;
  const recipientLock = platformTestLock(settings);
  if (recipientLock && !recipientLock.has(to)) return fail(403, 'test_recipients');
  // 15
  if (kind === 'test') {
    const allowed = new Set([
      ...confirmedOwners(site, emailSite, deps.getSalesClients),
      ...(Array.isArray(settings.testRecipients) ? settings.testRecipients : []).map((e) => clean(e, 320).toLowerCase()),
    ]);
    if (!allowed.has(to)) return fail(403, 'test_recipient');
  }
  // 16 (opt-outs recorded while the record was unavailable are merged in first, and count anyway)
  if (pendingSuppressionsExist()) await applyPendingSuppressions({ now }).catch(() => {});
  let suppression;
  try {
    suppression = suppressionFor(siteId, to, kind);
  } catch {
    return fail(503, 'suppressions_unavailable');
  }
  if (suppression.suppressed) {
    if (suppression.where === '*') noteGlobalRowSite(siteId, to).catch(() => {});
    return fail(409, 'suppressed');
  }
  // 17
  const step = Number.isFinite(Number(body.step)) ? Number(body.step) : null;
  const messageId = emailLog.newMessageId(now);
  const dedupeKey = kind === 'test' && !ref ? `${siteId}:test:${messageId}` : `${siteId}:${kind}:${ref}:${step ?? ''}`;
  if (inflight.has(dedupeKey) || log.hasDedupeKey(dedupeKey)) return fail(409, 'duplicate');
  inflight.add(dedupeKey);
  let reservation = null;
  try {
    // Another hub process may be sending the same message right now.
    try {
      reservation = await reserveRelayDedupe(dedupeKey, { now, log });
    } catch {
      return fail(503, 'unavailable');
    }
    if (!reservation) return fail(409, 'duplicate');
    // 18, 19
    let ticket;
    try {
      ticket = await quota.tryAcquire({
        siteId,
        cls,
        now,
        kind,
        recipientHash: emailLog.hashEmail(to),
        marketing: FREQUENCY_KINDS.has(kind),
        campaign: kind === 'campaign',
        campaignCap: isMarketingKind(kind),
      });
    } catch (error) {
      return fail(503, error?.code === 'quota_unavailable' ? 'quota_unavailable' : 'quota_unavailable');
    }
    if (!ticket.ok) return fail(429, ticket.code, { retryAt: ticket.retryAt });

    // Until Brevo has the message, any error gives the quota ticket (and the recipient count) back.
    let payload;
    let logRow;
    let shop;
    let lang;
    try {
      lang = clean(body.lang, 5) === 'en' ? 'en' : 'nb';
      shop = clean(body.brand?.name, 120) || clean(site?.name, 120) || clean(site?.domain, 120);
      const mint = typeof deps.mintUnsubToken === 'function' ? deps.mintUnsubToken : mintUnsubToken;
      const token = mint({ siteId, email: to, kind, messageId, scope: 'marketing' });
      const unsubUrl = `${publicBaseUrl(env)}/api/hub/email/unsubscribe?t=${token}`;
      const footer = footerFor({ kind, shop, unsubUrl, sender: body.sender, lang });
      let htmlOut = html;
      // (The check before the quota already proved the footer is seen where it is added.)
      // (The footer goes where the check put it: bodyEnd is the index of the last </body> in the mail
      // as checked, which a placeholder, holding no '<', can never straddle.)
      if (htmlOut && Number.isInteger(bodyEnd) && bodyEnd >= 0 && bodyEnd < htmlOut.length) htmlOut = `${replacePlaceholders(htmlOut.slice(0, bodyEnd), unsubUrl)}${footer.html}${replacePlaceholders(htmlOut.slice(bodyEnd), unsubUrl)}`;
      else if (htmlOut) htmlOut = `${replacePlaceholders(htmlOut, unsubUrl)}${footer.html}`;
      let textOut = text;
      if (textOut) textOut = textOut.includes('{{unsubscribeUrl}}') ? replacePlaceholders(textOut, unsubUrl) : `${replacePlaceholders(textOut, unsubUrl)}${footer.text}`;
      const replyTo = EMAIL_RE.test(clean(body.replyTo, 320)) ? clean(body.replyTo, 320).toLowerCase() : (confirmedOwners(site, emailSite, deps.getSalesClients)[0] || '');
      payload = {
        sender: { name: senderDisplayName(site, settings), email: fromAddress(emailSite, settings) },
        to: [{ email: to, ...(clean(body.to?.name, 120) ? { name: clean(body.to.name, 120) } : {}) }],
        ...(replyTo ? { replyTo: { email: replyTo } } : {}),
        subject,
        htmlContent: htmlOut,
        textContent: textOut,
        headers: {
          'List-Unsubscribe': `<${unsubUrl}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
          'X-Mailin-custom': `site:${siteId}|${kind}|${messageId}`,
          idempotencyKey: dedupeKey,
        },
        tags: ['cms', siteId, kind],
      };
      logRow = {
        id: messageId,
        siteId,
        kind,
        cls,
        ref,
        step,
        campaignId: body.campaignId ? clean(withoutControls(body.campaignId), 80) : null,
        dedupeKey,
        to,
        provider: 'brevo',
        consent: isPlainObject(body.consent) ? body.consent : null,
        test: kind === 'test',
        createdAt: new Date(now).toISOString(),
      };
    } catch (error) {
      await quota.release(ticket.ticket, { now }).catch(() => {});
      console.error('[email-relay] message not built:', error?.code || 'error');
      return fail(500, 'internal');
    }
    let sent;
    try {
      sent = await brevo.sendBrevoEmail(payload, { settings });
    } catch (error) {
      await quota.release(ticket.ticket, { now }).catch(() => {});
      const code = error?.code || 'provider_unavailable';
      if (code === 'provider_rejected') {
        safeAppend(log, { ...logRow, status: 'rejected', error: error.brevoCode || String(error.status || '') });
        if (looksRecipientBlocked(error)) {
          await addSuppression({ siteId, email: to, global: true, source: 'provider-blocked', now, extra: { brevoReason: clean(error.brevoCode || 'blocked', 60) } }).catch(() => {});
        }
        return fail(502, 'provider_rejected', { brevoCode: error.brevoCode || '' });
      }
      if (code === 'not_configured') return fail(503, 'not_configured');
      if (code === 'one_recipient_per_call' || code === 'bad_recipient') return fail(400, 'bad_recipient');
      safeAppend(log, { ...logRow, status: 'failed', error: code });
      return fail(502, 'provider_unavailable');
    }
    const status = sent.mode === 'outbox' ? 'outbox' : sent.mode === 'sandbox' ? 'sandbox' : 'accepted';
    safeAppend(log, { ...logRow, providerMessageId: sent.providerMessageId || '', status });
    // Delivered mail now carries unsubscribe links: they must keep working (lib/routes/email-hub-routes.js).
    if (status === 'accepted') noteRelaySent(now);
    rememberBrand(siteId, { name: shop, accent: body.brand?.accent, lang }, now);
    return {
      status: 200,
      body: { ok: true, messageId, ...(status !== 'accepted' ? { mode: status } : {}), quota: { siteRemaining: ticket.remaining, pool: ticket.pool } },
    };
  } finally {
    inflight.delete(dedupeKey);
    // After the log line: from here on another process finds the key in the message log.
    if (reservation) await reservation.release().catch(() => {});
  }
}

let sharedCheckPool = null;
export const CHECK_POOL_SIZE = 2;
export const CHECK_POOL_QUEUE = 256;
export const CHECK_POOL_WAIT_MS = 10_000;
export const CHECK_POOL_PER_SITE = 128;

/**
 * The hub's check pool (CHECK_POOL_SIZE worker threads, a hard deadline of CHECK_BUDGET_MS per job),
 * started on first use. Shared by the relay, the lint route and owner notices of every site, so it is
 * also the cap on check work across sites: at most CHECK_POOL_QUEUE jobs wait, at most
 * CHECK_POOL_PER_SITE of them from one site, and none longer than CHECK_POOL_WAIT_MS (then 429 busy).
 * The queue holds a site's burst of ordinary sends (each checks in milliseconds; a campaign batch of
 * a hundred or more at once) with as much room again for every other site, and jobs are taken fairly
 * between sites; the wait cap keeps slow mail from holding a request for long. When worker threads cannot start, only
 * transactional mail and owner notices are checked in the main thread (see createCheckPool).
 */
export function mailCheckPool() {
  if (!sharedCheckPool) {
    sharedCheckPool = createCheckPool({
      size: CHECK_POOL_SIZE,
      queue: CHECK_POOL_QUEUE,
      perKeyQueue: CHECK_POOL_PER_SITE,
      maxWaitMs: CHECK_POOL_WAIT_MS,
      deadlineMs: CHECK_BUDGET_MS,
      fallback: async (job) => (await import('./email-check-worker.js')).runCheckJob(job),
    });
  }
  return sharedCheckPool;
}

/** The shared check pool's counts for the admin status (all zero before its first job). */
export function checkPoolStats() {
  if (sharedCheckPool) return sharedCheckPool.stats();
  return { started: 0, killed: 0, done: 0, busy: 0, inline: 0, inlinePeriods: 0, size: CHECK_POOL_SIZE, queue: CHECK_POOL_QUEUE, perKeyQueue: CHECK_POOL_PER_SITE, workers: 0, ready: 0, running: 0, waiting: 0, inlineMode: false, inlineUntil: null };
}

const TOO_COMPLEX = Object.freeze({ terms: [], reason: 'markup_unsupported', markup: 'too_complex' });

/**
 * The answer for a check job stopped before it finished (by its CPU budget, or killed at the pool's
 * deadline). A marketing kind is refused as too complex. Another kind gets the footer once its links
 * and images passed (stages.links, with stages.bodyEnd where the footer goes), unless it was stopped
 * while the footer was judged (stages.footer: unsubscribe_hidden, reason too_complex); before its
 * links passed it is refused (link_not_allowed, reason too_complex). An owner notice ('links') is
 * refused the same way.
 */
export function stoppedAnswer(job, stages = {}) {
  const linksUnverified = { failure: fail(422, 'link_not_allowed', { host: '', reason: 'too_complex' }) };
  if (job.op === 'links') return linksUnverified;
  if (!isTransactionalKind(job.kind)) {
    if (job.op === 'lint') return { claims: { ok: false, checked: true, ...TOO_COMPLEX } };
    return { failure: fail(422, 'regulated_claims', { ...TOO_COMPLEX }) };
  }
  if (!stages.links) return linksUnverified;
  // Stopped while judging whether the footer is seen: it is not known to be, so the mail is refused.
  if (stages.footer) return { failure: fail(422, 'unsubscribe_hidden', { reason: 'too_complex' }) };
  return { bodyEnd: Number.isInteger(stages.bodyEnd) ? stages.bodyEnd : -1 };
}

/**
 * The answer for a check job that failed with an error (not its budget or deadline): refused for every
 * kind, welcome and other transactional mail included, so nothing goes out unchecked (422 check_failed).
 */
export function failedAnswer(job) {
  if (job.op === 'links') return { bad: { host: '', reason: 'check_failed' } };
  if (job.op === 'lint') return { claims: { ok: false, checked: true, terms: [], reason: 'check_failed' } };
  return { failure: fail(422, 'check_failed') };
}

function plainData(value) {
  return value === undefined || value === null ? null : JSON.parse(JSON.stringify(value));
}

function retryAtIso(now, retryAfter) {
  const at = (Number.isFinite(now) ? now : Date.now()) + retryAfter * 1000;
  return new Date(at).toISOString();
}

/**
 * Runs one request's mail checks (a job for lib/email-check-worker.js) in the check pool, under the
 * site's check-time limit. Resolves { refusal } (429 rate_limited: reason check_budget when the site
 * is over its check time, reason busy when the pool is full; both with retryAfter in seconds and
 * retryAt, and nothing charged for busy) or { answer, stopped } (the job's answer; stopped when the
 * pool killed it, and the answer is stoppedAnswer's). The site is charged the job's time, its whole
 * CPU budget when the budget stopped it, and the pool's whole deadline when it was killed.
 * Options: now (the request time), checkLimiter, checkPool, budgetMs (tests shrink them).
 */
export async function runMailCheck(siteId, job, { now = Date.now(), checkLimiter = null, checkPool = null, budgetMs = null } = {}) {
  const limiter = checkLimiter || siteCheckLimiter;
  const gate = limiter.check(siteId, now);
  if (!gate.ok) return { refusal: fail(429, 'rate_limited', { reason: 'check_budget', retryAfter: gate.retryAfter, retryAt: retryAtIso(now, gate.retryAfter) }) };
  const pool = checkPool || mailCheckPool();
  const budget = Number.isFinite(budgetMs) ? budgetMs : CHECK_BUDGET_MS;
  const sent = {
    ...job,
    site: plainData(job.site),
    emailSite: plainData(job.emailSite),
    settings: plainData(job.settings),
    brand: plainData(job.brand),
    sender: plainData(job.sender),
    budgetMs: budget,
  };
  // Without worker threads only transactional mail and owner notices are checked in this thread.
  const out = await pool.run(sent, { key: siteId, inlineOk: job.op === 'links' || isTransactionalKind(job.kind) });
  if (out.status === 'busy') {
    const retryAfter = Math.max(1, Math.ceil(Number(out.retryAfter) || 1));
    return { refusal: fail(429, 'rate_limited', { reason: 'busy', retryAfter, retryAt: retryAtIso(now, retryAfter) }) };
  }
  if (out.status !== 'done') {
    limiter.charge(siteId, Math.max(Number(out.ms) || 0, Number(pool.deadlineMs) || 0), now);
    // A job that threw (rather than ran out of time) is refused for every kind.
    if (out.error && out.error !== 'no_worker') return { answer: failedAnswer(job), stopped: true };
    return { answer: stoppedAnswer(job, out.stages || {}), stopped: true };
  }
  const result = out.result || {};
  limiter.charge(siteId, result.tooComplex ? Math.max(out.ms, budget) : out.ms, now);
  return { answer: result, stopped: false };
}

function safeAppend(log, row) {
  try {
    log.appendMessage(row);
  } catch (error) {
    console.error('[email-relay] message log append failed:', error?.code || 'error');
  }
}
