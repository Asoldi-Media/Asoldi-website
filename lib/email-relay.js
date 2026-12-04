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
 *   12 subject, html, text and the footer fields (shop name and sender lines) for every
 *      kind except welcome, double-opt-in and test. Disease names always count for a
 *      campaign or win-back; cart recovery, back-in-stock and review request follow the
 *      site's regulatedClaims flag. Treat wording follows that flag. An unknown kind is
 *      checked. The lint route uses the same rule.                                  422 regulated_claims
 *   13 no script, noscript, iframe, SVG, MathML, plug-in or other refused element and no
 *      meta refresh (the markup a tokenizer could read differently)                      422 link_not_allowed (reason markup)
 *      every image is https on the site's hosts or an approved image host                422 image_not_allowed
 *   14 every link is mailto:/tel:, on the site's hosts or a path rule; no redirector and
 *      no nested http(s) URL anywhere in it. Tags inside comments, style, title and
 *      textarea are checked too, and so is every absolute URL anywhere in the HTML       422 link_not_allowed
 *   15 test sends go only to a confirmed owner or a listed test recipient                403 test_recipient
 *      testRecipientLock true, or a testRecipients list other than empty or the built-in default, locks every send   403 test_recipients
 *   16 the address is not suppressed for this site and kind                              409 suppressed
 *   17 not a duplicate of siteId:kind:ref:step                                           409 duplicate
 *   18 per-recipient frequency (per site)                                                429 recipient_rate
 *   19 quota                                                                             429 quota / 503 quota_unavailable
 * Then the message gets its unsubscribe token, the footer unless the template shows a visible
 * {{unsubscribeUrl}} link (unsubscribeLinkVisible), https-only List-Unsubscribe plus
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
import { decodeHtmlEntities } from './html-entities.js';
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
const TRANSACTIONAL_KINDS = new Set(['welcome', 'double-opt-in', 'test']);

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
  while (j < n && source[j] !== '>') {
    if (SPACE.has(source[j]) || source[j] === '/') {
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
  return { name, attrs, end: j };
}

function indexOrEnd(source, needle, from) {
  const at = source.indexOf(needle, from);
  return at < 0 ? source.length : at;
}

/** Start tags in a stretch the tokenizer reads as text (a comment, a style block): no states. */
function scanFlat(text, out) {
  let i = 0;
  while (i < text.length) {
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

/** Block tags become a space in the visible text; every other tag joins with nothing. */
const BLOCK_TAGS = new Set(['p', 'div', 'br', 'li', 'tr', 'td', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);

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
 * Declarations whose quoted strings a client never paints: font names and feature tags, font
 * sources, Outlook/IE filters. A quoted string with a letter in any other declaration is refused
 * (content, quotes, list-style, @counter-style symbols/prefix/suffix, text-overflow ...).
 */
const CSS_STRING_SAFE_PROPS = new Set([
  'font', 'font-family', 'font-feature-settings', 'font-variation-settings', 'font-language-override',
  'src', 'filter', 'mso-font-alt',
]);
/** Functions whose string argument is a name or a location, never painted text. */
const CSS_STRING_SAFE_FUNCTIONS = new Set(['url', 'src', 'image-set', 'format', 'local', 'tech']);
const CSS_LETTER = /\p{L}/u;

function cssPropName(raw) {
  return cssUnescape(raw).toLowerCase().replace(/^-(?:webkit|moz|ms|o)-/, '');
}

/** Quoted strings in one CSS value that a client can paint (CSS-unescaped), skipping url(), image-set(), format(), local(). */
function cssPaintedStrings(value) {
  const out = [];
  const stack = [];
  let safe = 0;
  let i = 0;
  const n = value.length;
  while (i < n) {
    const ch = value[i];
    if (ch === '"' || ch === "'") {
      const end = endOfCssString(value, i);
      const closed = end > i && value[end - 1] === ch;
      if (safe === 0) out.push(cssUnescape(value.slice(i + 1, closed ? end - 1 : end)));
      i = end;
      continue;
    }
    if (ch === '(') {
      stack.push(false);
      i += 1;
      continue;
    }
    if (ch === ')') {
      if (stack.pop()) safe -= 1;
      i += 1;
      continue;
    }
    if (isIdentStart(value, i)) {
      const ident = readCssIdent(value, i);
      if (value[ident.end] === '(') {
        const safeFn = CSS_STRING_SAFE_FUNCTIONS.has(cssPropName(ident.raw));
        stack.push(safeFn);
        if (safeFn) safe += 1;
        i = ident.end + 1;
      } else {
        i = ident.end;
      }
      continue;
    }
    i += 1;
  }
  return out;
}

/**
 * `content` declarations (one entry each; the property name is unescaped first, so `c\6f ntent` counts)
 * and whether any painted quoted string of a declaration contains a letter. Declarations are read inside
 * a rule body (or everywhere when `inline`, for a style attribute); strings in selectors, @import and
 * the like are not painted.
 */
function readCssGenerated(css, { inline = false } = {}) {
  const cleaned = stripCssComments(String(css || ''));
  const decls = [];
  let letters = false;
  let depth = 0;
  let i = 0;
  const n = cleaned.length;
  while (i < n) {
    const ch = cleaned[i];
    if (ch === '"' || ch === "'") { i = endOfCssString(cleaned, i); continue; }
    if (ch === '{') { depth += 1; i += 1; continue; }
    if (ch === '}') { if (depth > 0) depth -= 1; i += 1; continue; }
    if (!isIdentStart(cleaned, i)) { i += 1; continue; }
    const ident = readCssIdent(cleaned, i);
    let k = ident.end;
    while (k < n && isCssSpace(cleaned[k])) k += 1;
    if (cleaned[k] !== ':' || !(inline || depth > 0)) { i = ident.end; continue; }
    const value = readCssValue(cleaned, k + 1);
    // A value that ends at '{' was a nested selector (`a:hover {`), not a declaration.
    if (cleaned[value.end] === '{') { i = value.end; continue; }
    const prop = cssUnescape(ident.raw).toLowerCase();
    if (!CSS_STRING_SAFE_PROPS.has(cssPropName(ident.raw))) {
      for (const text of cssPaintedStrings(value.text)) if (CSS_LETTER.test(text)) letters = true;
    }
    if (prop === 'content') {
      const parts = contentParts(value.text);
      if (parts.length) decls.push(parts);
    }
    i = value.end;
  }
  return { decls, letters };
}

/** How many distinct attribute values, and how much joined text, one scan will read. Past this, refuse. */
const CONTENT_VALUE_CAP = 256;
const CONTENT_JOIN_CAP = 64;
const CONTENT_JOIN_BYTES = 32 * 1024;

function contentDeclKey(parts) {
  let key = '';
  for (const part of parts) {
    if (part.attr) key += `\u0001a${part.attr}\u0002${(part.fallbacks || []).join('\u0002')}`;
    else key += `\u0001t${part.text}`;
  }
  return key;
}

/**
 * One map of attribute name to its values for the whole scan. Identical declarations are read once.
 * Each value is pushed once per name. Joins are capped; past the cap the scan overflows and the
 * message is refused (a client could still paint a word we did not read). The empty string is always
 * one attr() value, because a client that ignores the attribute paints nothing there.
 * Returns { overflow, letters }: overflow is true when the cap was passed; letters is true when a
 * content attr() names an attribute that has a letter in any value (a client paints it, and joins
 * it with the text next to it, in ways this scan cannot enumerate).
 */
function applyContentDeclarations(decls, tags, segments) {
  const seen = new Set();
  const unique = [];
  for (const decl of decls) {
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
  let letters = false;
  for (const set of map.values()) {
    for (const value of set) if (CSS_LETTER.test(value)) { letters = true; break; }
    if (letters) break;
  }
  const pushed = new Set();
  let joinCount = 0;
  let joinBytes = 0;
  const pushJoin = (parts) => {
    if (overflow) return;
    let bytes = 0;
    for (const part of parts) bytes += String(part.attr || part.css || '').length;
    joinCount += 1;
    joinBytes += bytes;
    if (joinCount > CONTENT_JOIN_CAP || joinBytes > CONTENT_JOIN_BYTES) {
      overflow = true;
      return;
    }
    segments.push({ kind: 'join', parts });
  };
  for (const parts of unique) {
    const used = [];
    for (const part of parts) {
      if (!part.attr || used.includes(part.attr)) continue;
      used.push(part.attr);
      if (pushed.has(part.attr)) continue;
      pushed.add(part.attr);
      if (truncated.has(part.attr)) continue;
      const set = map.get(part.attr);
      if (!set) continue;
      for (const value of set) if (value) segments.push({ kind: 'attr', value });
    }
    // A missing attribute paints the fallback string, so that string is its own segment.
    for (const part of parts) {
      for (const fb of part.fallbacks || []) {
        const joined = parts.map((item) => (item.attr ? (item === part ? fb : '') : item.text)).join('');
        if (joined) segments.push({ kind: 'css', value: joined });
      }
    }
    const staticText = parts.filter((part) => !part.attr).map((part) => part.text).join('');
    if (used.length !== 1) {
      if (staticText) segments.push({ kind: 'css', value: staticText });
      continue;
    }
    if (truncated.has(used[0])) continue;
    const vals = new Set(map.get(used[0]) || []);
    vals.add('');
    for (const value of vals) {
      const joined = parts.map((part) => (part.attr ? value : part.text)).join('');
      if (!joined || joined === value) continue;
      pushJoin(parts.map((part) => (part.attr ? { attr: value } : { css: part.text })));
      if (overflow) break;
    }
  }
  return { overflow, letters };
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
  return { innerStart: lt + 7 + rel + 2, innerEnd: markerAt, until: endAt + end[0].length };
}

/**
 * The markup as an HTML tokenizer reads it, in one linear pass: start tags with their attributes;
 * end tags (attributes read, so their quotes count, then dropped); comments ending at the first
 * '-->' or '--!>' ('<!-->' and '<!--->' end at once); '<!...>', '<?...>' and '</' + non-letter as
 * bogus comments ending at the first '>'; style, title and textarea as text up to their end tag.
 * The text of every comment and text-only element is then scanned for tags as well (Outlook
 * renders the markup inside conditional comments), marked hidden. Returns
 * { tags, problems, events, visible, outlook, segments }:
 * problems lists refused elements and meta refresh, each { tag, reason: 'markup' }; events lists, in
 * document order, the start and end tags the tokenizer reads as markup (never those inside a
 * comment or a text-only element), each { type: 'start'|'end', name, attrs, index } with index at
 * its '<'. `visible` is the text a browser shows: inline tags join with nothing, block tags
 * with a space, and only a '<' followed by a letter, '/', '!' or '?' starts a tag. Comments and
 * style contents stay hidden, and nothing else is inserted. `outlook` is that text with each
 * conditional comment's rendered text spliced in with no gap. `segments` lists the other text a
 * client can paint on its own: alt, title, value, placeholder, label, CSS content, and each
 * conditional comment's own text. `droppedHidden` drops elements that hide their content (and a
 * class a style block hides). `droppedInline` drops an inline element sitting inside a word.
 * `imagesOff` splices each image's alt text in with no gap. `blocksFlat` joins block tags with
 * nothing. `contentOverflow` is set when CSS attr() expansion passes the cap (the message is refused).
 * `cssLetters` is set when a content, quotes or list-style string contains a letter.
 */
export function scanMarkup(html) {
  const source = String(html || '');
  const scanned = scanDocument(source, collectHiddenRules(source));
  const content = applyContentDeclarations(scanned.contentDecls, scanned.tags, scanned.segments);
  const contentOverflow = content.overflow;
  if (contentOverflow) scanned.problems.push({ tag: 'style', reason: 'markup' });
  const views = renderClaimViews(scanned.tokens, scanned.visible);
  return {
    tags: scanned.tags,
    problems: scanned.problems,
    events: scanned.events,
    visible: scanned.visible,
    outlook: scanned.outlook,
    segments: scanned.segments,
    droppedHidden: views.hidden,
    droppedInline: views.squeeze,
    imagesOff: views.images,
    blocksFlat: views.flat,
    contentOverflow,
    cssLetters: scanned.cssLetters === true || content.letters,
  };
}

function scanDocument(source, hiddenRules) {
  const n = source.length;
  // The Outlook view differs only where a conditional comment is spliced in. Skip the second copy otherwise.
  const trackOutlook = /<!--\[if/i.test(source);
  const tags = [];
  const regions = [];
  const events = [];
  const parts = [];
  const outlookParts = trackOutlook ? [] : null;
  const segments = [];
  const contentDecls = [];
  const tokens = [];
  let cssLetters = false;
  let outlookHideUntil = 0;
  let outlookSearchFrom = 0;
  const elStack = [];
  let hideDepth = 0;
  let cursor = 0;
  const absorbCss = (css, inline = false) => {
    const read = readCssGenerated(css, { inline });
    for (const decl of read.decls) contentDecls.push(decl);
    if (read.letters) cssLetters = true;
  };
  const openCount = new Map();
  const closeElements = (k) => {
    const removed = elStack.splice(k);
    for (const el of removed) {
      openCount.set(el.name, (openCount.get(el.name) || 0) - 1);
      if (el.hides) hideDepth -= 1;
    }
    return removed;
  };
  const noteStart = (tag) => {
    // An element that does not belong in <head> closes it, so an omitted </head> hides nothing.
    let duplicateHead = false;
    if ((openCount.get('head') || 0) > 0) {
      if (tag.name === 'head') duplicateHead = true;
      else if (!HEAD_ELEMENTS.has(tag.name)) {
        for (let k = elStack.length - 1; k >= 0; k -= 1) {
          if (elStack[k].name === 'head') { closeElements(k); break; }
        }
      }
    }
    const hides = elementHides(tag, hiddenRules);
    const gapHidden = hides || hideDepth > 0;
    const isVoid = VOID_ELEMENTS.has(tag.name) || duplicateHead;
    if (!isVoid) {
      elStack.push({ name: tag.name, hides });
      openCount.set(tag.name, (openCount.get(tag.name) || 0) + 1);
      if (hides) hideDepth += 1;
    }
    let alt = '';
    if (tag.name === 'img') {
      const found = tag.attrs.find(([name]) => name === 'alt');
      if (found) alt = found[1];
    }
    return {
      type: 'start', name: tag.name, hides, block: BLOCK_TAGS.has(tag.name), void: isVoid, alt, gapHidden,
    };
  };
  const noteEnd = (name) => {
    let gapHidden = hideDepth > 0;
    // Only search the open elements when one with this name is open: an unmatched end tag costs nothing.
    if ((openCount.get(name) || 0) > 0) {
      for (let k = elStack.length - 1; k >= 0; k -= 1) {
        if (elStack[k].name !== name) continue;
        const removed = closeElements(k);
        gapHidden = removed[0].hides || hideDepth > 0;
        break;
      }
    }
    return { type: 'end', name, gapHidden };
  };
  // Outlook hides the text after any `<!--[if …]>` that its own comment does not close, up to the next
  // `<![endif]` (`<!--<![endif]-->`, `<!-- <![endif]-->` or a bare `<![endif]-->`). Search from the last hit.
  const armOutlookHide = (commentEnd) => {
    OUTLOOK_ENDIF.lastIndex = Math.max(commentEnd, outlookSearchFrom);
    const found = OUTLOOK_ENDIF.exec(source);
    outlookSearchFrom = found ? found.index + found[0].length : n;
    const hideEnd = found ? found.index : n;
    if (hideEnd > outlookHideUntil) outlookHideUntil = hideEnd;
  };
  const pushOutlook = (chunk, from) => {
    if (!trackOutlook || !chunk) return;
    if (from >= outlookHideUntil) {
      outlookParts.push(chunk);
      return;
    }
    const skip = outlookHideUntil - from;
    if (skip < chunk.length) outlookParts.push(chunk.slice(skip));
  };
  const take = (until) => {
    if (until > cursor) {
      const chunk = source.slice(cursor, until);
      parts.push(chunk);
      tokens.push({ type: 'text', text: chunk });
      pushOutlook(chunk, cursor);
      cursor = until;
    }
  };
  // A '<' that is not a tag stays in the text. Markup already passed (a script or style we hid) is not visited again.
  // `gap` is inserted in both views (a block tag's space). `outlookInsert` is spliced only into the Outlook view.
  const drop = (start, until, gap = '', outlookInsert = '', tok = null) => {
    if (start < cursor) {
      if (until > cursor) cursor = until;
      return;
    }
    take(start);
    if (tok) tokens.push({ type: tok.type, name: tok.name, hides: tok.hides === true, block: tok.block === true, void: tok.void === true, alt: tok.alt || '' });
    if (gap) {
      parts.push(gap);
      tokens.push({ type: 'gap', hidden: tok?.gapHidden === true });
      pushOutlook(gap, start);
    }
    if (outlookInsert && start >= outlookHideUntil) outlookParts.push(outlookInsert);
    cursor = until;
  };
  let i = 0;
  while (i < n) {
    const lt = source.indexOf('<', i);
    if (lt < 0) break;
    const next = source[lt + 1] || '';
    if (isAsciiAlpha(next)) {
      const tag = readTag(source, lt + 1);
      tags.push({ name: tag.name, attrs: tag.attrs });
      events.push({ type: 'start', name: tag.name, attrs: tag.attrs, index: lt });
      const spanEnd = tagSpanEnd(source, tag);
      for (const [name, value] of tag.attrs) {
        if (VISIBLE_ATTRS.has(name) && value) segments.push({ kind: 'attr', value });
      }
      // A mail client does not show the contents of script or style. Title and textarea text stays.
      // The scan index moves to the end tag (as it already does for style, title and textarea).
      if (tag.name === 'script' || tag.name === 'style') {
        const bounds = rawElementBounds(source, tag.name, spanEnd);
        if (tag.name === 'style') absorbCss(source.slice(spanEnd, bounds.close));
        drop(lt, bounds.end);
        i = tag.name === 'script' ? bounds.close : spanEnd;
      } else {
        const tok = noteStart(tag);
        drop(lt, spanEnd, BLOCK_TAGS.has(tag.name) ? ' ' : '', '', tok);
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
        const tok = noteEnd(tag.name);
        drop(lt, spanEnd, BLOCK_TAGS.has(tag.name) ? ' ' : '', '', tok);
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
        const conditional = conditionalCommentSpan(source, lt);
        if (conditional) {
          regions.push([conditional.innerStart, conditional.innerEnd]);
          const inner = scanDocument(source.slice(conditional.innerStart, conditional.innerEnd), hiddenRules);
          if (inner.cssLetters) cssLetters = true;
          for (const seg of inner.segments) segments.push(seg);
          for (const decl of inner.contentDecls) contentDecls.push(decl);
          if (inner.outlook) segments.push({ kind: 'html', value: inner.outlook });
          // Outlook renders the inner markup, so each other reading of it (hidden elements dropped, an
          // inline element inside a word dropped, images off, block tags flat) is its own segment too.
          const innerViews = renderClaimViews(inner.tokens, inner.visible);
          for (const view of [innerViews.hidden, innerViews.squeeze, innerViews.images, innerViews.flat]) {
            if (view && view !== inner.visible && view !== inner.outlook) segments.push({ kind: 'html', value: view });
          }
          drop(lt, conditional.until, '', inner.outlook);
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
        // Outlook hides what follows until the next endif. A comment that ends in `<![endif]` closes itself.
        if (trackOutlook && commentEnd >= 0 && source.slice(lt + 4, lt + 7).toLowerCase() === '[if'
          && source.slice(lt + 7, commentEnd).includes(']>')
          && !/<!\[endif\][ \t\n\r\f]*$/i.test(source.slice(Math.max(lt + 7, commentEnd - 64), commentEnd))) armOutlookHide(i);
        continue;
      }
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
  const visible = parts.join('');
  return {
    tags,
    problems,
    events,
    visible,
    outlook: trackOutlook ? outlookParts.join('') : visible,
    segments,
    contentDecls,
    tokens,
    cssLetters,
  };
}

const VOID_ELEMENTS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr', 'param']);
/** Elements whose content a mail client does not show. */
const HIDDEN_ELEMENTS = new Set(['head', 'title', 'style', 'textarea', 'template', 'script', 'noscript']);

const ZERO_LENGTH = '(?:0+(?:\\.0*)?|\\.0+)(?:px|pt|pc|em|rem|ex|ch|cm|mm|in|q|vw|vh|vmin|vmax|%)?';
const HIDING_DECLARATION = new RegExp(`(?:^|;)(?:display:none|visibility:(?:hidden|collapse)|mso-hide:all|opacity:${ZERO_LENGTH}|(?:font-size|max-height|max-width):${ZERO_LENGTH})(?:;|!|$)`);
const HIDING_SIZE = new RegExp(`(?:^|;)(?:width|height):${ZERO_LENGTH}(?:;|!|$)`);

/** True when a style value hides the element and what is inside it. Whitespace and comments are ignored. */
function cssHidesText(css) {
  const flat = stripCssComments(cssUnescape(decodeEntities(String(css || '')))).toLowerCase().replace(/\s+/g, '');
  if (HIDING_DECLARATION.test(flat)) return true;
  return HIDING_SIZE.test(flat) && /(?:^|;)overflow:hidden/.test(flat);
}

/** Most distinct hiding selectors one scan keeps. Past this every element counts as hidden (fail closed). */
const HIDING_RULE_CAP = 256;
const PSEUDO_ELEMENTS = new Set(['before', 'after', 'first-line', 'first-letter', 'selection', 'placeholder', 'marker', 'backdrop']);

function emptyHidingRules() {
  return { all: false, size: 0, keys: new Set(), byType: new Map(), byId: new Map(), byClass: new Map(), byAttr: new Map() };
}

/** Top-level comma-separated parts of a selector list (strings, () and [] kept whole). */
function splitSelectorList(text) {
  const out = [];
  let depth = 0;
  let from = 0;
  let i = 0;
  while (i < text.length) {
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
    const ch = text[i];
    if (ch === '.' || ch === '#') {
      const ident = readCssIdent(text, i + 1);
      const name = cssUnescape(ident.raw).toLowerCase();
      if (isIdentStart(text, i + 1) && name) (ch === '.' ? out.classes : out.ids).push(name);
      i = Math.max(ident.end, i + 1);
    } else if (ch === '[') {
      let j = i + 1;
      while (j < n && text[j] !== ']') j = (text[j] === '"' || text[j] === "'") ? endOfCssString(text, j) : j + 1;
      const name = /^\s*([^\s=~|^$*\]"']+)/.exec(text.slice(i + 1, j));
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
      if (!out.type) out.type = cssUnescape(ident.raw).toLowerCase();
      i = ident.end;
    } else {
      i += 1;
    }
  }
  return out;
}

function addHidingSelector(rules, selectorList) {
  for (const selector of splitSelectorList(selectorList)) {
    if (rules.all) return;
    const rule = parseCompound(lastCompound(selector.trim()));
    // A hidden ::before hides generated text, not the element.
    if (rule.pseudoElement) continue;
    const key = `${rule.type}|${rule.ids.join(' ')}|${rule.classes.join(' ')}|${rule.attrs.join(' ')}`;
    if (key === '|||') { rules.all = true; continue; }
    if (rules.keys.has(key)) continue;
    if (rules.size >= HIDING_RULE_CAP) { rules.all = true; continue; }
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
 * Selectors a style block hides (`#a`, `.a`, `h6`, `[data-x]`, any compound selector whose block
 * has a hiding declaration), in one linear pass with a stack of open blocks. A block's own
 * declarations are the text outside its nested blocks, so `@media { .x { display:none } }` and a
 * nested `.x { display:none; .y { ... } }` both count. Pseudo-classes and ancestors are not
 * evaluated: the element named by the last compound counts as hidden wherever it sits.
 */
function addHiddenRules(css, rules) {
  const cleaned = stripCssComments(String(css || ''));
  const n = cleaned.length;
  const stack = [];
  let selectorStart = 0;
  let i = 0;
  const finish = (frame, end) => {
    frame.own += cleaned.slice(frame.ownFrom, end);
    if (!frame.own || rules.all) return;
    const prelude = cleaned.slice(frame.selStart, frame.bodyStart - 1).trim();
    if (!prelude || prelude[0] === '@') return;
    if (frame.own.includes(':') && cssHidesText(frame.own)) addHidingSelector(rules, prelude);
  };
  while (i < n) {
    const ch = cleaned[i];
    if (ch === '"' || ch === "'") { i = endOfCssString(cleaned, i); continue; }
    if (ch === ';') { selectorStart = i + 1; i += 1; continue; }
    if (ch === '{') {
      const parent = stack[stack.length - 1];
      if (parent) parent.own += cleaned.slice(parent.ownFrom, selectorStart);
      stack.push({ selStart: selectorStart, bodyStart: i + 1, ownFrom: i + 1, own: '' });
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

/** Hiding rules of every `<style>` block in the document, including one inside a comment. */
function collectHiddenRules(source) {
  const rules = emptyHidingRules();
  let i = 0;
  while (i < source.length) {
    const lt = source.indexOf('<', i);
    if (lt < 0) break;
    if (!/^style(?:[\t\n\f\r />]|$)/i.test(source.slice(lt + 1, lt + 8))) { i = lt + 1; continue; }
    const tag = readTag(source, lt + 1);
    if (tag.name !== 'style') { i = lt + 1; continue; }
    const spanEnd = tagSpanEnd(source, tag);
    const bounds = rawElementBounds(source, 'style', spanEnd);
    addHiddenRules(source.slice(spanEnd, bounds.close), rules);
    i = Math.max(bounds.end, lt + 1);
  }
  return rules;
}

function ruleMatches(rule, name, id, classes, attrNames) {
  if (rule.type && rule.type !== name) return false;
  for (const want of rule.ids) if (want !== id) return false;
  for (const want of rule.classes) if (!classes.has(want)) return false;
  for (const want of rule.attrs) if (!attrNames.has(want)) return false;
  return true;
}

function elementHides(tag, rules) {
  if (hidesContent(tag.name, tag.attrs)) return true;
  if (!rules) return false;
  if (rules.all) return true;
  if (rules.size === 0) return false;
  let id = '';
  const classes = new Set();
  const attrNames = new Set();
  for (const [name, value] of tag.attrs) {
    attrNames.add(name);
    if (name === 'id') id = String(value).trim().toLowerCase();
    else if (name === 'class') for (const word of String(value).toLowerCase().split(/[\t\n\f\r ]+/)) if (word) classes.add(word);
  }
  const test = (list) => {
    if (list) for (const rule of list) if (ruleMatches(rule, tag.name, id, classes, attrNames)) return true;
    return false;
  };
  if (test(rules.byType.get(tag.name))) return true;
  if (id && test(rules.byId.get(id))) return true;
  for (const name of classes) if (test(rules.byClass.get(name))) return true;
  for (const name of attrNames) if (test(rules.byAttr.get(name))) return true;
  return false;
}

/** Elements an HTML parser keeps inside <head>. Any other start tag closes it. */
const HEAD_ELEMENTS = new Set(['head', 'html', 'title', 'base', 'link', 'meta', 'style', 'script', 'noscript', 'template', 'basefont', 'bgsound', 'noframes']);

/** Characters a client draws with no width: they cannot separate two letters. */
const INVISIBLE = /[\u0000\p{Default_Ignorable_Code_Point}\p{Cf}]/gu;
const WORD_CHAR = /[\p{L}\p{M}\p{N}]/u;

/** First and last visible character of a text piece (references decoded, invisible characters removed). '' when none. */
function pieceEdges(piece) {
  const text = decodeHtmlEntities(piece).replace(INVISIBLE, '');
  if (!text) return ['', ''];
  const first = String.fromCodePoint(text.codePointAt(0));
  let lastStart = text.length - 1;
  const low = text.charCodeAt(lastStart);
  if (low >= 0xdc00 && low <= 0xdfff && lastStart > 0) {
    const high = text.charCodeAt(lastStart - 1);
    if (high >= 0xd800 && high <= 0xdbff) lastStart -= 1;
  }
  return [first, text.slice(lastStart)];
}

/** The extra claim views. With no tags, every view is the visible text. */
function renderClaimViews(tokens, visible) {
  if (!tokens.some((tok) => tok.type !== 'text')) {
    return { hidden: visible, squeeze: visible, images: visible, flat: visible };
  }
  const hidden = [];
  const images = [];
  const flat = [];
  const pieces = [];
  const elements = [];
  const open = [];
  const openCount = new Map();
  let skip = 0;
  let last = null;
  const closeOpen = (idx) => {
    const closed = open.splice(idx);
    for (const el of closed) {
      el.end = pieces.length;
      openCount.set(el.name, (openCount.get(el.name) || 0) - 1);
      if (el.hides) skip -= 1;
    }
    return closed;
  };
  for (const tok of tokens) {
    if (tok.type === 'start') {
      last = null;
      if (!tok.void) {
        if (!HEAD_ELEMENTS.has(tok.name) && (openCount.get('head') || 0) > 0) {
          let idx = open.length - 1;
          while (idx >= 0 && open[idx].name !== 'head') idx -= 1;
          if (idx >= 0) closeOpen(idx);
        }
        const el = { name: tok.name, block: tok.block, hides: tok.hides, start: pieces.length, end: -1, endGap: -1 };
        elements.push(el);
        open.push(el);
        openCount.set(el.name, (openCount.get(el.name) || 0) + 1);
        if (tok.hides) skip += 1;
        last = { kind: 'start' };
      }
      if (tok.alt) images.push(tok.alt);
      continue;
    }
    if (tok.type === 'end') {
      last = null;
      if ((openCount.get(tok.name) || 0) > 0) {
        let idx = open.length - 1;
        while (idx >= 0 && open[idx].name !== tok.name) idx -= 1;
        if (idx >= 0) last = { kind: 'end', el: closeOpen(idx)[0] };
      }
      continue;
    }
    if (tok.type === 'gap') {
      if (last && last.kind === 'end') last.el.endGap = pieces.length;
      last = null;
      if (skip === 0 && !tok.hidden) hidden.push(' ');
      images.push(' ');
      pieces.push(' ');
      continue;
    }
    if (tok.type === 'text') {
      last = null;
      if (skip === 0) hidden.push(tok.text);
      images.push(tok.text);
      flat.push(tok.text);
      pieces.push(tok.text);
    }
  }
  // An element (inline, or a block tag turned inline by CSS) between two word characters is dropped
  // in one view: a client that squeezes it (tiny font, same colour, clipped) shows the two halves joined.
  // The element's own block gap is ignored when looking at its edges. Pieces with no visible character
  // (a soft hyphen, a zero-width joiner) are looked through. Marks go on a difference array, so nested
  // elements cost nothing extra.
  const edges = pieces.length && elements.length ? pieces.map(pieceEdges) : [];
  const prevSig = new Array(edges.length);
  const nextSig = new Array(edges.length);
  for (let p = 0, at = -1; p < edges.length; p += 1) {
    if (edges[p][1]) at = p;
    prevSig[p] = at;
  }
  for (let p = edges.length - 1, at = edges.length; p >= 0; p -= 1) {
    if (edges[p][0]) at = p;
    nextSig[p] = at;
  }
  const diff = new Int32Array(pieces.length + 1);
  for (const el of elements) {
    const end = el.end < 0 ? pieces.length : el.end;
    if (el.start >= end) continue;
    const before = el.start > 0 ? prevSig[el.start - 1] : -1;
    if (before < 0 || !WORD_CHAR.test(edges[before][1])) continue;
    let from = end;
    if (el.endGap === end) from += 1;
    const after = from < edges.length ? nextSig[from] : edges.length;
    if (after >= edges.length || !WORD_CHAR.test(edges[after][0])) continue;
    // The element's own closing gap goes with it, or the two halves would still be a space apart.
    diff[el.start] += 1;
    diff[from] -= 1;
  }
  const kept = [];
  let covered = 0;
  for (let p = 0; p < pieces.length; p += 1) {
    covered += diff[p];
    if (covered <= 0) kept.push(pieces[p]);
  }
  const hiddenText = hidden.join('');
  const imagesText = images.join('');
  const flatText = flat.join('');
  const squeeze = kept.join('');
  return {
    hidden: hiddenText === visible ? visible : hiddenText,
    squeeze: squeeze === visible ? visible : squeeze,
    images: imagesText === visible ? visible : imagesText,
    flat: flatText === visible ? visible : flatText,
  };
}

/** True when the element hides itself and its content: a hidden element, a `hidden` attribute or a hiding style. */
function hidesContent(name, attrs) {
  if (HIDDEN_ELEMENTS.has(name)) return true;
  for (const [attr, value] of attrs) {
    if (attr === 'hidden') return true;
    if (attr === 'style' && cssHidesText(value)) return true;
  }
  return false;
}

/**
 * True only when {{unsubscribeUrl}} is the href of an <a> a reader sees: in markup (not in a
 * comment, an Outlook conditional comment or a text-only element), outside <head>, <title> and
 * <template>, and with no open ancestor (or the link itself) hidden by a `hidden` attribute or a
 * display:none, visibility:hidden or mso-hide:all style. Anything else, and anything unclear, is
 * false, so the relay adds its own footer.
 */
export function unsubscribeLinkVisible(html) {
  const stack = [];
  const openCount = new Map();
  let hiddenOpen = 0;
  const popTo = (k) => {
    for (const element of stack.splice(k)) {
      openCount.set(element.name, (openCount.get(element.name) || 0) - 1);
      if (element.hidden) hiddenOpen -= 1;
    }
  };
  for (const event of scanMarkup(html).events) {
    if (event.type === 'end') {
      if ((openCount.get(event.name) || 0) > 0) {
        for (let k = stack.length - 1; k >= 0; k -= 1) {
          if (stack[k].name === event.name) {
            popTo(k);
            break;
          }
        }
      }
      continue;
    }
    // An element that does not belong in <head> closes it.
    let duplicateHead = false;
    if ((openCount.get('head') || 0) > 0) {
      if (event.name === 'head') duplicateHead = true;
      else if (!HEAD_ELEMENTS.has(event.name)) {
        for (let k = stack.length - 1; k >= 0; k -= 1) {
          if (stack[k].name === 'head') {
            popTo(k);
            break;
          }
        }
      }
    }
    const hidden = hidesContent(event.name, event.attrs);
    if (event.name === 'a' && !hidden && hiddenOpen === 0
      && event.attrs.some(([attr, value]) => attr === 'href' && value.trim() === '{{unsubscribeUrl}}')) return true;
    if (VOID_ELEMENTS.has(event.name) || duplicateHead) continue;
    stack.push({ name: event.name, hidden });
    openCount.set(event.name, (openCount.get(event.name) || 0) + 1);
    if (hidden) hiddenOpen += 1;
  }
  return false;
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
export function checkLinks(html, site, { emailSite = null, settings = null, text = '' } = {}) {
  const ctx = { site, emailSite, settings };
  const out = [];
  const source = String(html || '');
  const { tags, problems } = scanMarkup(source);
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

function footerFor({ kind, shop, unsubUrl, sender, lang }) {
  const nb = lang !== 'en';
  const reason = (nb ? FOOTER_REASON.nb : FOOTER_REASON.en)[kind] || (nb ? 'fordi du har kontakt med oss' : 'because you are in touch with us');
  const lead = nb ? `Du får denne e-posten fra ${shop} ${reason}.` : `You receive this email from ${shop} ${reason}.`;
  const unsub = nb ? 'Meld deg av' : 'Unsubscribe';
  const lines = NO_SENDER_KINDS.has(kind) ? [] : senderLines(sender);
  const html = `<div style="margin-top:24px;padding-top:12px;border-top:1px solid #ddd;font:12px/1.5 sans-serif;color:#666">${escapeHtml(lead)} <a href="${escapeHtml(unsubUrl)}" style="color:#666">${escapeHtml(unsub)}</a>${lines.length ? `<br>${lines.map(escapeHtml).join(' · ')}` : ''}</div>`;
  const text = `\n\n--\n${lead}\n${unsub}: ${unsubUrl}${lines.length ? `\n${lines.join(' · ')}` : ''}\n`;
  return { html, text };
}

/**
 * The footer goes right before the last </body> end tag the tokenizer reads as markup (never one
 * inside a comment, such as an Outlook conditional comment), or at the end without one.
 */
export function withFooterHtml(html, footer) {
  if (!html) return html;
  const ends = scanMarkup(html).events.filter((event) => event.type === 'end' && event.name === 'body');
  if (!ends.length) return `${html}${footer}`;
  const at = ends[ends.length - 1].index;
  return `${html.slice(0, at)}${footer}${html.slice(at)}`;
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
  // 12. The lint route calls the same function with the same site row, so a preflight and the
  // send agree. Welcome, double-opt-in and test return ok without reading the body.
  {
    const { lintEmailClaims } = await import('./email-claims.js');
    const claims = lintEmailClaims({
      subject,
      html,
      text,
      kind,
      brand: body.brand,
      sender: body.sender,
      shop: site,
    }, emailSite);
    if (!claims.ok) return fail(422, 'regulated_claims', { terms: claims.terms, ...(claims.reason ? { reason: claims.reason } : {}) });
  }
  // 13, 14
  const verdicts = checkLinks(html, site, { emailSite, settings, text });
  const badMarkup = verdicts.find((v) => v.reason === 'markup');
  if (badMarkup) return fail(422, 'link_not_allowed', { host: '', reason: 'markup', tag: badMarkup.tag });
  const badImage = verdicts.find((v) => v.kind === 'image' && !v.ok);
  if (badImage) return fail(422, 'image_not_allowed', { host: badImage.host, reason: badImage.reason });
  const badLink = verdicts.find((v) => v.kind === 'link' && !v.ok);
  if (badLink) return fail(422, 'link_not_allowed', { host: badLink.host, reason: badLink.reason });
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
      if (htmlOut) htmlOut = unsubscribeLinkVisible(htmlOut) ? replacePlaceholders(htmlOut, unsubUrl) : withFooterHtml(replacePlaceholders(htmlOut, unsubUrl), footer.html);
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

function safeAppend(log, row) {
  try {
    log.appendMessage(row);
  } catch (error) {
    console.error('[email-relay] message log append failed:', error?.code || 'error');
  }
}
