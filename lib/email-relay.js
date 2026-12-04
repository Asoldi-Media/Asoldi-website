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
 * Returns { overflow }: true when the cap was passed. (Letters in an attr() value are refused by
 * attrValuesHaveLetters, for every declaration, not only content.)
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
 * or an attr() that names an attribute with a letter in any value).
 */
export function scanMarkup(html) {
  const source = String(html || '');
  const scanned = scanDocument(source, false);
  const content = applyContentDeclarations(scanned.contentDecls, scanned.tags, scanned.segments);
  const contentOverflow = content.overflow;
  if (contentOverflow) scanned.problems.push({ tag: 'style', reason: 'markup' });
  return {
    tags: scanned.tags,
    problems: scanned.problems,
    events: scanned.events,
    tokens: scanned.tokens,
    styles: scanned.styles,
    segments: scanned.segments,
    contentOverflow,
    cssLetters: scanned.cssLetters === true || attrValuesHaveLetters(scanned.tags, scanned.attrNames),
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
  let cssLetters = false;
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
        drop(lt, spanEnd, { type: 'start', name: tag.name, attrs: tag.attrs, alt, mask: maskAt(lt), hide: 0 });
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
          if (sub.cssLetters) cssLetters = true;
          for (const seg of sub.segments) segments.push(seg);
          for (const decl of sub.contentDecls) contentDecls.push(decl);
          for (const name of sub.attrNames) attrNames.add(name);
          const shown = lt >= cursor && lt >= outlookHideUntil && outlookConditionMask(conditional.condition) !== 0;
          drop(lt, conditional.until);
          if (shown) {
            for (const tok of sub.tokens) tokens.push(tok);
            for (const style of sub.styles) styles.push(style);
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
        if (!inner && commentEnd >= 0 && source.slice(lt + 4, lt + 7).toLowerCase() === '[if') {
          const close = source.slice(lt + 7, commentEnd).indexOf(']>');
          if (close >= 0
            && !/<!\[endif\][ \t\n\r\f]*$/i.test(source.slice(Math.max(lt + 7, commentEnd - 64), commentEnd))
            && outlookConditionMask(source.slice(lt + 7, lt + 7 + close)) === 0) armOutlookHide(i);
        }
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
  return { tags, problems, events, segments, contentDecls, attrNames, tokens, styles, cssLetters };
}

const VOID_ELEMENTS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr', 'param']);
/** Elements whose content a mail client does not show. */
const HIDDEN_ELEMENTS = new Set(['head', 'title', 'style', 'textarea', 'template', 'script', 'noscript']);
/** Elements an HTML parser keeps inside <head>. Any other start tag closes it. */
const HEAD_ELEMENTS = new Set(['head', 'html', 'title', 'base', 'link', 'meta', 'style', 'script', 'noscript', 'template', 'basefont', 'bgsound', 'noframes']);

/* ------------------------------------------------------------------ the hiding model */

const ZERO_LENGTH = '(?:0+(?:\\.0*)?|\\.0+)(?:px|pt|pc|em|rem|ex|ch|cm|mm|in|q|vw|vh|vmin|vmax|%)?';
const HIDING_DECLARATION = new RegExp(`(?:^|;)(?:display:none|visibility:(?:hidden|collapse)|opacity:${ZERO_LENGTH}|(?:font-size|max-height|max-width):${ZERO_LENGTH})(?:;|!|$)`);
const HIDING_SIZE = new RegExp(`(?:^|;)(?:width|height):${ZERO_LENGTH}(?:;|!|$)`);
const OUTLOOK_HIDING = /(?:^|;)mso-hide:all(?:;|!|$)/;

/**
 * Which clients a style value hides the element (and what is inside it) for: BOTH for display:none,
 * visibility:hidden, a zero opacity, font size or max size, or a zero box with overflow hidden;
 * OUTLOOK for mso-hide:all (browsers ignore it); 0 otherwise. Whitespace and comments are ignored.
 */
function cssHideMask(css) {
  const flat = stripCssComments(cssUnescape(decodeEntities(String(css || '')))).toLowerCase().replace(/\s+/g, '');
  if (HIDING_DECLARATION.test(flat)) return BOTH;
  if (HIDING_SIZE.test(flat) && /(?:^|;)overflow:hidden/.test(flat)) return BOTH;
  return OUTLOOK_HIDING.test(flat) ? OUTLOOK : 0;
}

/** Most distinct hiding selectors one scan keeps per client. Past this every element counts as hidden (fail closed). */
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
 * has a hiding declaration), in one linear pass with a stack of open blocks, added to the rules of
 * the clients the block applies to (`client`): `rules.both` for a rule both clients apply,
 * `rules.browser` and `rules.outlook` for one only that client applies (mso-hide:all counts for
 * Outlook only). A block's own declarations are the text outside its nested blocks, so
 * `@media { .x { display:none } }` and a nested `.x { display:none; .y { ... } }` both count.
 * Pseudo-classes and ancestors are not evaluated: the element named by the last compound counts as
 * hidden wherever it sits.
 */
function addHiddenRules(css, client, rules) {
  const cleaned = stripCssComments(String(css || ''));
  const n = cleaned.length;
  const stack = [];
  let selectorStart = 0;
  let i = 0;
  const finish = (frame, end) => {
    frame.own += cleaned.slice(frame.ownFrom, end);
    if (!frame.own || !frame.own.includes(':')) return;
    const prelude = cleaned.slice(frame.selStart, frame.bodyStart - 1).trim();
    if (!prelude || prelude[0] === '@') return;
    const mask = cssHideMask(frame.own) & client;
    const target = mask === BOTH ? rules.both : mask === BROWSER ? rules.browser : mask === OUTLOOK ? rules.outlook : null;
    if (target && !target.all) addHidingSelector(target, prelude);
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

function ruleMatches(rule, name, id, classes, attrNames) {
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
    if (list) for (const rule of list) if (ruleMatches(rule, name, id, classes, attrNames)) return true;
    return false;
  };
  if (test(rules.byType.get(name))) return true;
  if (id && test(rules.byId.get(id))) return true;
  for (const cls of classes) if (test(rules.byClass.get(cls))) return true;
  for (const attr of attrNames) if (test(rules.byAttr.get(attr))) return true;
  return false;
}

/**
 * Which clients hide this element and what is inside it: a hidden element (head, template ...), a
 * `hidden` attribute, a hiding inline style (mso-hide:all for Outlook only), or a style-block rule of
 * that client (a style block inside a conditional comment applies to Outlook only, one after
 * `<!--[if !mso]><!-->` to browsers only).
 */
function elementHideMask(name, attrs, rules, cache) {
  if (HIDDEN_ELEMENTS.has(name)) return BOTH;
  let mask = 0;
  let id = '';
  let classText = '';
  const attrNames = new Set();
  for (const [attr, value] of attrs) {
    attrNames.add(attr);
    if (attr === 'hidden') mask = BOTH;
    else if (attr === 'style' && value) mask |= cssHideMask(value);
    else if (attr === 'id') id = String(value).trim().toLowerCase();
    else if (attr === 'class') classText = String(value).toLowerCase();
  }
  if (mask === BOTH || rules.empty) return mask;
  // Elements that look the same to a selector get the same answer: compute it once.
  const key = `${name}\u0000${id}\u0000${classText}\u0000${[...attrNames].join(' ')}`;
  let ruled = cache.get(key);
  if (ruled === undefined) {
    const classes = new Set();
    for (const word of classText.split(/[\t\n\f\r ]+/)) if (word) classes.add(word);
    ruled = 0;
    if (ruleHides(rules.both, name, id, classes, attrNames)) ruled = BOTH;
    else {
      if (ruleHides(rules.browser, name, id, classes, attrNames)) ruled |= BROWSER;
      if (ruleHides(rules.outlook, name, id, classes, attrNames)) ruled |= OUTLOOK;
    }
    cache.set(key, ruled);
  }
  return mask | ruled;
}

/**
 * Fills in `hide` (the clients that hide the element) on every start token, from the inline styles and
 * the style blocks the tokenizer read (never a `<style>` inside an ordinary comment or an attribute
 * value). Done once per scan.
 */
function applyHidingModel(scanned) {
  if (scanned.hidingApplied) return;
  scanned.hidingApplied = true;
  const rules = { both: emptyHidingRules(), browser: emptyHidingRules(), outlook: emptyHidingRules(), empty: false };
  for (const style of scanned.styles) addHiddenRules(style.css, style.mask, rules);
  rules.empty = [rules.both, rules.browser, rules.outlook].every((set) => !set.all && set.size === 0);
  const cache = new Map();
  for (const tok of scanned.tokens) {
    if (tok.type === 'start') tok.hide = elementHideMask(tok.name, tok.attrs, rules, cache);
  }
}

/* ------------------------------------------------------------------ the readings */

const PIECE_TEXT = 0;
const PIECE_GAP = 1;
const PIECE_ALT = 2;
/** The piece kinds of a claim stream (claimStreams): text, a block tag's space, image alt text. */
export const PIECE_KIND = Object.freeze({ text: PIECE_TEXT, gap: PIECE_GAP, alt: PIECE_ALT });
const WORD_CHAR = /[\p{L}\p{M}\p{N}]/u;
const SENTENCE_END = /[.!?]/;

function isWordChar(ch) {
  if (!ch) return false;
  return WORD_CHAR.test(ch) || (ch.charCodeAt(0) > 127 && WORD_CHAR.test(ch.normalize('NFKC')));
}

/**
 * One client's reading as pieces: text (hidden when inside an element that client hides), image alt
 * text, and the space a block tag makes. `elements` holds the piece range of every element (an
 * element's own block spaces included), for the squeeze.
 */
function clientPieces(tokens, client) {
  const text = [];
  const kind = [];
  const hidden = [];
  const elements = [];
  const open = [];
  const openCount = new Map();
  let hideDepth = 0;
  const push = (value, type, isHidden) => {
    text.push(value);
    kind.push(type);
    hidden.push(isHidden);
  };
  const closeFrom = (k) => {
    const removed = open.splice(k);
    for (const el of removed) {
      el.end = text.length;
      openCount.set(el.name, openCount.get(el.name) - 1);
      if (el.hides) hideDepth -= 1;
    }
    return removed;
  };
  for (const tok of tokens) {
    if (!(tok.mask & client)) continue;
    if (tok.type === 'text') {
      if (tok.text) push(tok.text, PIECE_TEXT, hideDepth > 0);
      continue;
    }
    const block = BLOCK_TAGS.has(tok.name);
    if (tok.type === 'start') {
      // An element that does not belong in <head> closes it, so an omitted </head> hides nothing.
      let duplicateHead = false;
      if ((openCount.get('head') || 0) > 0) {
        if (tok.name === 'head') duplicateHead = true;
        else if (!HEAD_ELEMENTS.has(tok.name)) {
          for (let k = open.length - 1; k >= 0; k -= 1) {
            if (open[k].name === 'head') { closeFrom(k); break; }
          }
        }
      }
      const hides = (tok.hide & client) !== 0;
      const gapHidden = hides || hideDepth > 0;
      if (VOID_ELEMENTS.has(tok.name) || duplicateHead) {
        if (tok.alt) push(tok.alt, PIECE_ALT, gapHidden);
        if (block) push(' ', PIECE_GAP, gapHidden);
        continue;
      }
      const el = { name: tok.name, hides, start: text.length, end: -1 };
      elements.push(el);
      open.push(el);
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
  return { text, kind, hidden, elements };
}

/**
 * Every reading of one client's pieces: each combination of hidden elements shown or dropped, images
 * on or off (alt text spliced in with no gap), block tags spaced or joined with nothing (a new line
 * after a sentence end, so a sentence is never glued onto the next one), each with and without the
 * squeeze. The squeeze drops every element that sits between two word characters (a client that
 * squeezes it, with a tiny font, the same colour or a clipped box, shows the two halves as one
 * word), and every element that ends in a letter right before a word (fillers glued to its start);
 * it runs over the same stream, after the other choices. Invisible characters and empty
 * pieces are looked through at an edge. Linear in the pieces for each of the 16 readings.
 */
function pieceReadings({ text, kind, hidden, elements }, out) {
  const count = text.length;
  const firstWord = new Uint8Array(count);
  const lastWord = new Uint8Array(count);
  const signif = new Uint8Array(count);
  const lastChar = new Array(count);
  for (let p = 0; p < count; p += 1) {
    if (kind[p] === PIECE_GAP) {
      signif[p] = 1;
      lastChar[p] = ' ';
      continue;
    }
    const visible = stripInvisible(text[p]);
    if (!visible) { lastChar[p] = ''; continue; }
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
    lastChar[p] = last;
  }
  const anyHidden = hidden.includes(true);
  const anyAlt = kind.includes(PIECE_ALT);
  const anyGap = kind.includes(PIECE_GAP);
  const included = new Uint8Array(count);
  const prevSig = new Int32Array(count);
  const nextSig = new Int32Array(count);
  const emit = (flat, dropHidden, diff) => {
    const parts = [];
    let covered = 0;
    let lastEmitted = '';
    let broke = false;
    for (let p = 0; p < count; p += 1) {
      if (diff) covered += diff[p];
      if (covered > 0) continue;
      if (!included[p]) {
        // A joined block boundary right after a sentence end becomes a line break.
        if (flat && kind[p] === PIECE_GAP && !(dropHidden && hidden[p]) && !broke && SENTENCE_END.test(lastEmitted)) {
          parts.push('\n');
          broke = true;
        }
        continue;
      }
      parts.push(text[p]);
      if (signif[p]) {
        lastEmitted = lastChar[p];
        broke = false;
      }
    }
    out.add(parts.join(''));
  };
  for (const dropHidden of anyHidden ? [false, true] : [false]) {
    for (const images of anyAlt ? [false, true] : [false]) {
      for (const flat of anyGap ? [false, true] : [false]) {
        for (let p = 0; p < count; p += 1) {
          included[p] = (dropHidden && hidden[p]) || (kind[p] === PIECE_ALT && !images) || (flat && kind[p] === PIECE_GAP) ? 0 : 1;
        }
        emit(flat, dropHidden, null);
        if (!elements.length) continue;
        for (let p = 0, at = -1; p < count; p += 1) {
          if (included[p] && signif[p]) at = p;
          prevSig[p] = at;
        }
        for (let p = count - 1, at = count; p >= 0; p -= 1) {
          if (included[p] && signif[p]) at = p;
          nextSig[p] = at;
        }
        let diff = null;
        for (const el of elements) {
          if (el.start >= el.end) continue;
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
        if (diff) emit(flat, dropHidden, diff);
      }
    }
  }
}

/** True when Outlook's stream differs from the browser's: conditional markup, an Outlook hide, or mso-hide:all. */
function outlookDiffers(tokens) {
  for (const tok of tokens) {
    if (tok.mask !== BOTH) return true;
    if (tok.type === 'start' && tok.hide !== 0 && tok.hide !== BOTH) return true;
  }
  return false;
}

/**
 * The readings of a scanned mail (scanMarkup) the claims check reads, as distinct strings: one
 * stream per client, a browser reading (conditional comments and the elements browsers hide
 * removed) and an Outlook reading (each conditional comment's markup inline, the text after an armed
 * `<!--[if !mso]><!-->` removed, mso-hide:all removed), each read in every combination of
 * pieceReadings. Hidden elements are dropped in the same stream that splices alt text in, joins
 * block tags and squeezes, so two hiding methods combined are read as one.
 */
export function claimReadings(scanned, streams = claimStreams(scanned)) {
  const out = new Set();
  for (const stream of streams) pieceReadings(stream, out);
  return [...out];
}

/**
 * The piece stream of each client (the browser's, and Outlook's when it differs): { text, kind, hidden,
 * elements }, with text already decoded, `kind` one of PIECE_KIND, `hidden` true inside an element that
 * client hides, and `elements` the piece range [start, end) of every element (its block spaces included).
 */
export function claimStreams(scanned) {
  applyHidingModel(scanned);
  const streams = [clientPieces(scanned.tokens, BROWSER)];
  if (outlookDiffers(scanned.tokens)) streams.push(clientPieces(scanned.tokens, OUTLOOK));
  return streams;
}

/** A font size small enough that a reader cannot read the text (under 8 px), in a style value. */
function tinyFontStyle(css) {
  const flat = stripCssComments(cssUnescape(decodeEntities(String(css || '')))).toLowerCase();
  const re = /(?:^|;)\s*(?:font-size\s*:\s*|font\s*:\s*(?:[a-z-]+\s+)*)(\d*\.?\d+)\s*(px|pt|pc|em|rem|ex|ch|%|vw|vh|vmin|vmax)?/g;
  for (const match of flat.matchAll(re)) {
    const value = Number(match[1]);
    const unit = match[2] || 'px';
    const px = unit === 'pt' ? value * 4 / 3 : unit === 'pc' ? value * 16 : unit === '%' ? value * 0.16
      : unit === 'em' || unit === 'rem' ? value * 16 : unit === 'ex' || unit === 'ch' ? value * 8 : unit === 'px' ? value : value * 4;
    if (px < 8) return true;
  }
  return false;
}

/**
 * True when the {{unsubscribeUrl}} link of a client's reading is shown with visible text: an <a> with
 * that href in markup that client shows, outside every element that client hides (style blocks and
 * #id/class rules included) and not in a tiny font. Images in the link do not count.
 */
function unsubscribeShownTo(tokens, client) {
  const open = [];
  const openCount = new Map();
  let hiddenOpen = 0;
  let linkOpen = 0;
  const closeFrom = (k) => {
    for (const el of open.splice(k)) {
      openCount.set(el.name, openCount.get(el.name) - 1);
      if (el.hidden) hiddenOpen -= 1;
      if (el.link) linkOpen -= 1;
    }
  };
  for (const tok of tokens) {
    if (!(tok.mask & client)) continue;
    if (tok.type === 'text') {
      if (linkOpen > 0 && hiddenOpen === 0 && /\S/.test(stripInvisible(tok.text))) return true;
      continue;
    }
    if (tok.type === 'end') {
      if ((openCount.get(tok.name) || 0) > 0) {
        for (let k = open.length - 1; k >= 0; k -= 1) {
          if (open[k].name === tok.name) { closeFrom(k); break; }
        }
      }
      continue;
    }
    let duplicateHead = false;
    if ((openCount.get('head') || 0) > 0) {
      if (tok.name === 'head') duplicateHead = true;
      else if (!HEAD_ELEMENTS.has(tok.name)) {
        for (let k = open.length - 1; k >= 0; k -= 1) {
          if (open[k].name === 'head') { closeFrom(k); break; }
        }
      }
    }
    if (VOID_ELEMENTS.has(tok.name) || duplicateHead) continue;
    const hidden = (tok.hide & client) !== 0 || tok.attrs.some(([attr, value]) => attr === 'style' && tinyFontStyle(value));
    const link = tok.name === 'a' && tok.attrs.some(([attr, value]) => attr === 'href' && value.trim() === '{{unsubscribeUrl}}');
    open.push({ name: tok.name, hidden, link });
    openCount.set(tok.name, (openCount.get(tok.name) || 0) + 1);
    if (hidden) hiddenOpen += 1;
    if (link) linkOpen += 1;
  }
  return false;
}

/**
 * True only when {{unsubscribeUrl}} is the href of an <a> a reader sees with text, in the browser
 * reading AND in the Outlook reading (the same hiding model as the claims check: inline styles,
 * style-block rules, the `hidden` attribute, hidden elements, Outlook's conditional comments and
 * mso-hide:all), and not in a font under 8 px. A link hidden in either reading, and anything unclear,
 * is false, so the relay adds its own footer.
 */
export function unsubscribeLinkVisible(html) {
  const scanned = scanMarkup(html);
  applyHidingModel(scanned);
  return unsubscribeShownTo(scanned.tokens, BROWSER) && unsubscribeShownTo(scanned.tokens, OUTLOOK);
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
