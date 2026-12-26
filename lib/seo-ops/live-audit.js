/**
 * Monthly technical audit of one live site: sitemap, robots, the home page
 * and the internal links on it. Nothing here runs, fetches or writes on import,
 * and nothing schedules itself.
 *
 * Every request goes through safeFetch (or an injected function the caller
 * supplies, which tests point at safeFetch) with respectRobots on. Fetched
 * text is stored only as short data, never sent to a prompt.
 */
import net from 'node:net';
import { isSafeModeActive } from '../safe-mode.js';
import { seoJobAllowed } from './features.js';
import { isBlockedAddress, quoteAsData, safeFetch, SafeFetchError } from './safe-fetch.js';

export const OVERSIZED_BYTES = Math.floor(1.5 * 1024 * 1024);
export const STORED_TEXT_MAX = 300;
export const PROPOSAL_MAX = 20;
export const AUDIT_HISTORY_MAX = 3;
export const SITE_CAP = 40;
const REQUEST_GAP_MS = 1000;
const MAX_URLS = 60;
const MAX_REDIRECTS = 5;
const TAG_CAP = 1024;
const HOME_LINK_RESERVE = 15;
const LINK_FAIL = new Set(['timeout', 'dns', 'dns-failed', 'too-many-redirects', 'network']);
const HARD_FAIL = new Set(['private-address', 'blocked-host', 'credentials-in-url', 'unsupported-protocol']);

const FIXABLE = new Set([
  'accidental-noindex',
  'canonical-mismatch',
  'duplicate-title',
  'duplicate-description',
  'missing-h1',
  'sitemap-url-noindex',
]);

const REDIRECT = new Set([301, 302, 303, 307, 308]);

function clipStored(value, max = STORED_TEXT_MAX) {
  const quoted = quoteAsData(value, { label: 'page text', maxChars: max, nonce: 'field' });
  const start = quoted.indexOf('<<<DATA field>>>');
  const end = quoted.indexOf('<<<END DATA field>>>');
  const body = start >= 0 && end > start
    ? quoted.slice(start + '<<<DATA field>>>'.length, end).replace(/^\n/, '').replace(/\n$/, '')
    : String(value ?? '');
  return body.slice(0, max);
}

function pack(code, severity, url, detail) {
  return {
    code,
    severity,
    url: clipStored(url),
    detail: clipStored(detail),
  };
}

function normPath(pathname) {
  const path = String(pathname || '/');
  if (path.length > 1 && path.endsWith('/')) return path.slice(0, -1);
  return path || '/';
}

function normText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function hasNoindexToken(value) {
  return /(^|[\s,])(noindex|none)([\s,]|$)/i.test(String(value || ''));
}

/** The site's canonical origin, or null when the doc has no usable host. */
export function siteOrigin(site) {
  const raw = String(site?.canonicalHost || site?.canonical || site?.domain || site?.url || '').trim();
  if (!raw) return null;
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (!url.hostname) return null;
  url.hash = '';
  url.search = '';
  url.pathname = '/';
  return url;
}

export function brokenLinkFinding({ url, status }) {
  const code = Number(status);
  if (!Number.isInteger(code) || code < 400 || code > 599) return null;
  return pack('broken-link', 'error', url, `HTTP ${code}`);
}

export function sitemapUrlNot200Finding({ url, status }) {
  const code = Number(status);
  if (code === 200) return null;
  return pack('sitemap-url-not-200', 'error', url, `HTTP ${Number.isFinite(code) ? code : 0}`);
}

/**
 * One noindex finding per URL. A sitemap URL is sitemap-url-noindex.
 * The home page (including a home page that is also in the sitemap) is
 * accidental-noindex: noindex on a page that should be indexed.
 */
export function noindexFinding({ url, noindex, inSitemap, isHome, via }) {
  if (!noindex) return null;
  if (!isHome && !inSitemap) return null;
  const how = via || 'robots';
  if (isHome) return pack('accidental-noindex', 'error', url, `noindex (${how}) on the home page`);
  return pack('sitemap-url-noindex', 'error', url, `noindex (${how}) on a sitemap URL`);
}

/** Canonical on another host or another path than the final page URL. */
export function canonicalMismatchFinding({ pageUrl, canonicalHref, finalUrl }) {
  if (!canonicalHref) return null;
  let page;
  let canonical;
  try {
    page = new URL(finalUrl || pageUrl);
    canonical = new URL(canonicalHref, page);
  } catch {
    return pack('canonical-mismatch', 'warning', pageUrl, 'Canonical URL is not usable.');
  }
  if (canonical.protocol !== 'http:' && canonical.protocol !== 'https:') {
    return pack('canonical-mismatch', 'warning', pageUrl, 'Canonical URL is not http(s).');
  }
  const hostDiff = canonical.hostname.toLowerCase() !== page.hostname.toLowerCase();
  const pathDiff = normPath(canonical.pathname) !== normPath(page.pathname);
  if (!hostDiff && !pathDiff) return null;
  return pack('canonical-mismatch', 'warning', pageUrl, `Canonical points to ${canonical.href}`);
}

/** One finding per extra page that repeats a title or description. */
export function duplicateFindings(pages, field, code) {
  const groups = new Map();
  for (const page of pages || []) {
    const value = normText(page?.[field]);
    if (!value) continue;
    const list = groups.get(value) || [];
    list.push(page.url);
    groups.set(value, list);
  }
  const out = [];
  for (const urls of groups.values()) {
    for (let i = 1; i < urls.length; i += 1) {
      out.push(pack(code, 'warning', urls[i], `Same ${field} as ${urls[0]}`));
    }
  }
  return out;
}

export function missingH1Finding({ url, html, status }) {
  if (Number(status) !== 200) return null;
  if (/<h1[\s>]/i.test(String(html || ''))) return null;
  return pack('missing-h1', 'warning', url, 'Page has no h1.');
}

export function oversizedFinding({ url, bytes }) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= OVERSIZED_BYTES) return null;
  return pack('oversized-page', 'warning', url, `${Math.round(n)} bytes`);
}

export function robotsNoSitemapFinding({ url, text, status }) {
  if (Number(status) === 200 && /^\s*sitemap\s*:/im.test(String(text || ''))) return null;
  return pack('robots-no-sitemap-line', 'warning', url, 'robots.txt has no Sitemap line.');
}

export function proposalsForFindings(findings) {
  const seen = new Set();
  const out = [];
  for (const finding of Array.isArray(findings) ? findings : []) {
    if (!finding || !FIXABLE.has(finding.code)) continue;
    const url = clipStored(finding.url);
    const key = `${finding.code}\n${url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (out.length >= PROPOSAL_MAX) break;
    out.push({
      kind: 'seo-fix',
      code: finding.code,
      url,
      hint: clipStored(finding.detail || finding.code),
    });
  }
  return out;
}

function shortCode(value) {
  const code = String(value || 'error').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return code || 'error';
}

function headerValue(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return String(headers.get(name) || '');
  const value = headers[name.toLowerCase()] ?? headers[name];
  if (Array.isArray(value)) return value.join(', ');
  return value == null ? '' : String(value);
}

function responseText(res) {
  if (!res) return '';
  if (typeof res.text === 'function') return String(res.text());
  if (typeof res.body === 'string') return res.body;
  if (res.body && typeof res.body === 'object' && typeof res.body.toString === 'function') return res.body.toString('utf8');
  return '';
}

function responseBytes(res, text) {
  if (res && res.bytes != null && Number.isFinite(Number(res.bytes))) return Number(res.bytes);
  if (Buffer.isBuffer(res?.body)) return res.body.length;
  return Buffer.byteLength(String(text || ''));
}

function literalRefusal(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return 'invalid-url';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'unsupported-protocol';
  if (parsed.username || parsed.password) return 'credentials-in-url';
  const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!host) return 'invalid-url';
  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
    || host === 'metadata'
    || host === 'metadata.google.internal'
  ) return 'blocked-host';
  if (net.isIP(host) && isBlockedAddress(host)) return 'private-address';
  return '';
}

/** Private, loopback and blocked hosts are refused by safeFetch itself, before any byte is read. */
async function refuseBlockedTarget(url) {
  const code = literalRefusal(url);
  if (!code) return;
  try {
    await safeFetch(url, { respectRobots: false, timeoutMs: 2000, maxRedirects: 0 });
  } catch (error) {
    if (error instanceof SafeFetchError) throw error;
    throw new SafeFetchError(code, 'Fetch refused.');
  }
  throw new SafeFetchError(code, 'Fetch refused.');
}

function sameHostHref(raw, origin, base) {
  let url;
  try {
    url = new URL(raw, base || origin.href);
  } catch {
    return '';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
  if (!sameAuditHost(url.hostname, origin.hostname)) return '';
  // Apex and www are one host: every accepted URL takes the audited origin's form.
  url.hostname = origin.hostname;
  url.protocol = origin.protocol;
  url.username = '';
  url.password = '';
  url.hash = '';
  url.pathname = normPath(url.pathname);
  if ((url.protocol === 'https:' && url.port === '443') || (url.protocol === 'http:' && url.port === '80')) url.port = '';
  return url.href;
}

/** Key that treats the apex and www forms of one page as the same page. */
function pageKey(href) {
  try {
    const url = new URL(href);
    url.hostname = bareHost(url.hostname);
    return url.href;
  } catch {
    return String(href || '');
  }
}

function bareHost(hostname) {
  const host = String(hostname || '').replace(/\.$/, '').toLowerCase();
  return host.startsWith('www.') ? host.slice(4) : host;
}

function sameAuditHost(a, b) {
  const left = bareHost(a);
  return left !== '' && left === bareHost(b);
}

function landedOffHost(res, current, origin) {
  if (!res?.url) return false;
  let landed;
  try {
    landed = new URL(res.url, current);
  } catch {
    return false;
  }
  if (landed.protocol !== 'http:' && landed.protocol !== 'https:') return false;
  return !sameAuditHost(landed.hostname, origin.hostname);
}

function isHomeHref(href, origin) {
  try {
    const url = new URL(href);
    return url.hostname.toLowerCase() === origin.hostname.toLowerCase() && normPath(url.pathname) === '/';
  } catch {
    return false;
  }
}

/** The home page's final URL wins when the only host change is a www prefix. */
function adoptLandedHome(origin, requestedHref, res, current) {
  if (!isHomeHref(requestedHref, origin)) return;
  let landed;
  try {
    landed = new URL(res?.url || current, current);
  } catch {
    return;
  }
  if (landed.protocol !== 'http:' && landed.protocol !== 'https:') return;
  if (!sameAuditHost(landed.hostname, origin.hostname)) return;
  if (landed.hostname.toLowerCase() === origin.hostname.toLowerCase()) return;
  origin.protocol = landed.protocol;
  origin.hostname = landed.hostname;
  origin.port = landed.port;
  if ((origin.protocol === 'https:' && origin.port === '443') || (origin.protocol === 'http:' && origin.port === '80')) origin.port = '';
}

function isAttrNameChar(ch) {
  return Boolean(ch) && !/\s/.test(ch) && ch !== '=' && ch !== '/' && ch !== '>';
}

/** First 1 KB of the tag only. A longer tag is not scanned with a regex: that was quadratic. */
function attributes(tag) {
  const attrs = {};
  const src = String(tag || '').slice(0, TAG_CAP);
  const n = src.length;
  let i = 0;
  while (i < n) {
    if (!isAttrNameChar(src[i])) {
      i += 1;
      continue;
    }
    const nameStart = i;
    i += 1;
    while (i < n && isAttrNameChar(src[i])) i += 1;
    const name = src.slice(nameStart, i);
    while (i < n && /\s/.test(src[i])) i += 1;
    if (src[i] !== '=') continue;
    i += 1;
    while (i < n && /\s/.test(src[i])) i += 1;
    let value = '';
    const quote = src[i];
    if (quote === '"' || quote === "'") {
      const end = src.indexOf(quote, i + 1);
      if (end < 0) {
        value = src.slice(i + 1);
        i = n;
      } else {
        value = src.slice(i + 1, end);
        i = end + 1;
      }
    } else {
      const start = i;
      while (i < n && !/[\s"'=<>`]/.test(src[i])) i += 1;
      value = src.slice(start, i);
    }
    attrs[name.toLowerCase()] = decodeBasic(value);
  }
  return attrs;
}

function decodeBasic(value) {
  return String(value || '')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'");
}

function tagsNamed(html, name) {
  const src = String(html || '');
  const lower = src.toLowerCase();
  const needle = `<${name}`;
  const out = [];
  let from = 0;
  while (out.length < 500 && from < src.length) {
    const at = lower.indexOf(needle, from);
    if (at < 0) break;
    const next = lower.charAt(at + needle.length);
    if (next && !/[\s>/]/.test(next)) {
      from = at + needle.length;
      continue;
    }
    const window = src.slice(at, at + TAG_CAP);
    const rel = window.indexOf('>');
    if (rel < 0) {
      out.push(window);
      from = at + window.length;
      continue;
    }
    out.push(window.slice(0, rel + 1));
    from = at + rel + 1;
  }
  return out;
}

/**
 * Drop script and style so URL and heading checks read markup, not code.
 * The next script and style hits are cached; only a consumed (or swallowed) hit is searched again.
 */
function visibleHtml(html) {
  const src = String(html || '').slice(0, 500_000);
  const lower = src.toLowerCase();
  const parts = [];
  let i = 0;
  let scriptAt = lower.indexOf('<script', 0);
  let styleAt = lower.indexOf('<style', 0);
  let scriptDone = scriptAt < 0;
  let styleDone = styleAt < 0;
  while (i < src.length) {
    if (!scriptDone && scriptAt < i) {
      scriptAt = lower.indexOf('<script', i);
      scriptDone = scriptAt < 0;
    }
    if (!styleDone && styleAt < i) {
      styleAt = lower.indexOf('<style', i);
      styleDone = styleAt < 0;
    }
    const scriptReady = !scriptDone && scriptAt >= i;
    const styleReady = !styleDone && styleAt >= i;
    let at = -1;
    let close = '';
    let kind = '';
    if (scriptReady && (!styleReady || scriptAt <= styleAt)) {
      at = scriptAt;
      close = '</script';
      kind = 'script';
    } else if (styleReady) {
      at = styleAt;
      close = '</style';
      kind = 'style';
    }
    if (at < 0) {
      parts.push(src.slice(i));
      break;
    }
    parts.push(src.slice(i, at));
    const end = lower.indexOf(close, at);
    if (end < 0) break;
    const after = lower.indexOf('>', end);
    i = after < 0 ? src.length : after + 1;
    if (kind === 'script') scriptAt = -1;
    else styleAt = -1;
  }
  return parts.join('');
}

function titleOf(html) {
  const src = String(html || '');
  const lower = src.toLowerCase();
  const at = lower.indexOf('<title');
  if (at < 0) return '';
  const titleNext = lower.charAt(at + 6);
  if (titleNext && !/[\s>/]/.test(titleNext)) return '';
  const start = lower.indexOf('>', at);
  const end = lower.indexOf('</title', start + 1);
  if (start < 0 || end < 0 || end - start > 2000) return '';
  return decodeBasic(src.slice(start + 1, end)).replace(/\s+/g, ' ').trim();
}

function descriptionOf(html) {
  for (const tag of tagsNamed(html, 'meta')) {
    const attrs = attributes(tag);
    if ((attrs.name || '').toLowerCase() !== 'description') continue;
    return String(attrs.content || '').replace(/\s+/g, ' ').trim();
  }
  return '';
}

function canonicalHrefOf(html) {
  for (const tag of tagsNamed(html, 'link')) {
    const attrs = attributes(tag);
    const rel = String(attrs.rel || '').toLowerCase().split(/\s+/);
    if (!rel.includes('canonical')) continue;
    return String(attrs.href || '').trim();
  }
  return '';
}

export function noindexSignal({ html, headers }) {
  if (hasNoindexToken(headerValue(headers, 'x-robots-tag'))) return 'x-robots-tag';
  for (const tag of tagsNamed(html, 'meta')) {
    const attrs = attributes(tag);
    const name = String(attrs.name || '').toLowerCase();
    const httpEquiv = String(attrs['http-equiv'] || '').toLowerCase();
    if (name === 'robots' && hasNoindexToken(attrs.content || '')) return 'meta';
    if (httpEquiv === 'x-robots-tag' && hasNoindexToken(attrs.content || '')) return 'x-robots-tag';
  }
  return '';
}

function linksOf(html, base) {
  const out = [];
  for (const tag of tagsNamed(html, 'a')) {
    const href = attributes(tag).href;
    if (!href) continue;
    const trimmed = href.trim();
    if (!trimmed || trimmed.startsWith('#') || /^(javascript|mailto|tel|data):/i.test(trimmed)) continue;
    out.push(trimmed);
    if (out.length >= MAX_URLS) break;
  }
  return out.map((href) => ({ href, base }));
}

function locsOf(xml) {
  const src = String(xml || '');
  const lower = src.toLowerCase();
  const out = [];
  let from = 0;
  while (out.length < MAX_URLS && from < src.length) {
    const at = lower.indexOf('<loc>', from);
    if (at < 0) break;
    const start = at + '<loc>'.length;
    const end = lower.indexOf('</loc>', start);
    if (end < 0) break;
    const value = src.slice(start, end).trim();
    if (value) out.push(decodeBasic(value));
    from = end + '</loc>'.length;
  }
  return out;
}

function isXmlResponse(res, text) {
  const type = headerValue(res?.headers, 'content-type').toLowerCase();
  if (type.includes('xml') || type.includes('text/plain')) return type.includes('xml') || /^\s*<\?xml|^\s*<urlset|^\s*<sitemapindex/i.test(text);
  return /^\s*<\?xml|^\s*<urlset|^\s*<sitemapindex/i.test(String(text || '').slice(0, 200));
}

function failed(siteKey, checkedAt, error) {
  return {
    ok: false,
    siteKey,
    checkedAt,
    urlsChecked: 0,
    findings: [],
    proposals: [],
    cost: 0,
    error: shortCode(error?.code || error),
  };
}

function instantMs(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  return Date.parse(String(value ?? ''));
}

function resolvedNow(now) {
  const ms = instantMs(now);
  if (now !== undefined && Number.isFinite(ms)) return new Date(ms);
  return new Date();
}

function atIso(now) {
  return resolvedNow(now).toISOString();
}

function monthOf(value) {
  if (value == null || value === '') return '';
  const ms = instantMs(value);
  if (!Number.isFinite(ms)) return '';
  return new Date(ms).toISOString().slice(0, 7);
}

/**
 * Fetch and judge one live site.
 * Sleeps `requestGapMs` (default 1s) between requests. `sleep` is injectable.
 */
export async function auditLiveSite({
  site,
  siteKey,
  fetchImpl,
  now,
  maxUrls = MAX_URLS,
  requestGapMs = REQUEST_GAP_MS,
  sleep,
} = {}) {
  const key = String(siteKey || site?.site_key || site?.siteKey || site?.id || '').trim().slice(0, 80);
  const checkedAt = atIso(now);
  const origin = siteOrigin(site);
  if (!origin) return failed(key, checkedAt, 'no-host');
  try {
    await refuseBlockedTarget(origin.href);
  } catch (error) {
    return failed(key, checkedAt, error);
  }

  const limit = Number.isFinite(Number(maxUrls)) ? Math.max(1, Math.floor(Number(maxUrls))) : MAX_URLS;
  const gap = Number.isFinite(Number(requestGapMs)) ? Math.max(0, Number(requestGapMs)) : REQUEST_GAP_MS;
  const wait = typeof sleep === 'function' ? sleep : (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  const impl = typeof fetchImpl === 'function' ? fetchImpl : safeFetch;
  const fetchOptions = {
    respectRobots: true,
    robotsCache: new Map(),
    maxBytes: OVERSIZED_BYTES + 1,
    maxRedirects: MAX_REDIRECTS,
  };
  const queue = [];
  const seen = new Set();
  const fromHome = new Set();
  const inSitemap = new Set();
  const sitemapDocs = new Set();

  function enqueue(raw, flags = {}) {
    const href = sameHostHref(raw, origin, flags.base);
    if (!href) return;
    // Flags still apply when the URL was already queued from somewhere else.
    if (flags.home) fromHome.add(pageKey(href));
    if (flags.sitemap) inSitemap.add(pageKey(href));
    if (flags.asSitemap) sitemapDocs.add(pageKey(href));
    if (seen.has(pageKey(href))) return;
    const reserve = Math.min(HOME_LINK_RESERVE, limit);
    // Sitemap URLs stop early so home-page links still have reserved slots.
    if (flags.sitemap && queue.length >= Math.max(0, limit - reserve)) return;
    if (queue.length >= limit) return;
    seen.add(pageKey(href));
    queue.push(href);
  }

  enqueue('/robots.txt');
  enqueue('/sitemap.xml', { asSitemap: true });
  enqueue('/');

  const pages = [];
  const fetchBreaks = [];
  let robots = null;
  let requests = 0;
  let urlsChecked = 0;

  async function fetchOne(url) {
    let current = url;
    const chain = [];
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      await refuseBlockedTarget(current);
      if (requests > 0 && gap > 0) await wait(gap);
      requests += 1;
      // safe-fetch has no host pinning, so an off-host hop is requested (SSRF and robots checked) before it is rejected.
      const res = await impl(current, fetchOptions);
      if (landedOffHost(res, current, origin)) {
        throw new SafeFetchError('off-host', 'Final URL left the audited host.');
      }
      const status = Number(res?.status) || 0;
      const location = headerValue(res?.headers, 'location');
      if (REDIRECT.has(status) && location) {
        if (hop >= MAX_REDIRECTS) throw new SafeFetchError('too-many-redirects', 'More than 5 redirects.');
        let next;
        try {
          next = new URL(location, current);
        } catch {
          next = null;
        }
        if (next && (next.protocol === 'http:' || next.protocol === 'https:')) {
          chain.push(next.href);
          const offHost = !sameAuditHost(next.hostname, origin.hostname);
          // Follow a private or blocked target so safeFetch can refuse it.
          // Any other host is not crawled.
          if (!offHost || literalRefusal(next.href)) {
            current = next.href;
            continue;
          }
        }
      }
      adoptLandedHome(origin, url, res, current);
      const text = responseText(res);
      const finalUrl = sameHostHref(res?.url || current, origin, origin.href) || url;
      return {
        status,
        headers: res?.headers,
        text,
        bytes: responseBytes(res, text),
        truncated: Boolean(res?.truncated),
        finalUrl,
        redirects: chain,
      };
    }
    throw new SafeFetchError('too-many-redirects', 'More than 5 redirects.');
  }

  try {
    for (let i = 0; i < queue.length && i < limit; i += 1) {
      const url = queue[i];
      let res;
      try {
        res = await fetchOne(url);
        urlsChecked += 1;
      } catch (error) {
        const code = shortCode(error?.code || error);
        if (error instanceof SafeFetchError && HARD_FAIL.has(code)) throw error;
        if (i === 0) throw error;
        if (LINK_FAIL.has(code)) fetchBreaks.push({ url, code });
        continue;
      }
      const finalHref = res.finalUrl || url;
      const sameLanding = pageKey(finalHref) === pageKey(url);
      if (fromHome.has(pageKey(url))) fromHome.add(pageKey(finalHref));
      if (inSitemap.has(pageKey(url))) inSitemap.add(pageKey(finalHref));
      const duplicateLanding = !sameLanding && seen.has(pageKey(finalHref));
      if (!duplicateLanding && !sameLanding) seen.add(pageKey(finalHref));
      const path = new URL(url).pathname;
      if (path === '/robots.txt') {
        robots = { url, status: res.status, text: res.text };
        // Crawl the sitemap the site names, as well as /sitemap.xml.
        const declared = String(res.text || '').matchAll(/^\s*sitemap\s*:\s*(\S+)/gim);
        for (const match of declared) enqueue(match[1], { asSitemap: true, base: url });
        continue;
      }
      const xml = sitemapDocs.has(pageKey(url)) || (path.endsWith('.xml') && isXmlResponse(res, res.text));
      if (xml) {
        const index = /<sitemapindex[\s>]/i.test(res.text);
        for (const loc of locsOf(res.text)) {
          if (index) enqueue(loc, { asSitemap: true, base: url });
          else enqueue(loc, { sitemap: true, base: url });
        }
        continue;
      }
      if (isHomeHref(url, origin) || isHomeHref(res.finalUrl, origin)) {
        const markup = visibleHtml(res.text);
        for (const link of linksOf(markup, res.finalUrl || url)) enqueue(link.href, { home: true, base: link.base });
      }
      if (!duplicateLanding) {
        pages.push({
          url: finalHref,
          finalUrl: finalHref,
          status: res.status,
          html: res.text,
          bytes: res.bytes,
          headers: res.headers,
          contentType: headerValue(res.headers, 'content-type'),
        });
      }
    }
  } catch (error) {
    return failed(key, checkedAt, error);
  }

  const findings = [];
  for (const row of fetchBreaks) findings.push(pack('broken-link', 'error', row.url, row.code));
  if (robots) {
    const row = robotsNoSitemapFinding(robots);
    if (row) findings.push(row);
  }
  const htmlPages = [];
  for (const page of pages) {
    if (fromHome.has(pageKey(page.url))) {
      const broken = brokenLinkFinding({ url: page.url, status: page.status });
      if (broken) findings.push(broken);
    }
    if (inSitemap.has(pageKey(page.url))) {
      const missing = sitemapUrlNot200Finding({ url: page.url, status: page.status });
      if (missing) findings.push(missing);
    }
    const over = oversizedFinding({ url: page.url, bytes: page.bytes });
    if (over) findings.push(over);
    const raw = String(page.html || '');
    const type = page.contentType.toLowerCase();
    const markup = visibleHtml(raw);
    const html = type.includes('html') || /<html|<title|<body|<h1/i.test(markup.slice(0, 2000));
    if (!html || page.status !== 200) continue;
    htmlPages.push({
      url: page.url,
      title: titleOf(markup),
      description: descriptionOf(markup),
    });
    const via = noindexSignal({ html: markup, headers: page.headers });
    const noindex = noindexFinding({
      url: page.url,
      noindex: Boolean(via),
      inSitemap: inSitemap.has(pageKey(page.url)),
      isHome: isHomeHref(page.url, origin),
      via,
    });
    if (noindex) findings.push(noindex);
    const canonical = canonicalMismatchFinding({
      pageUrl: page.url,
      canonicalHref: canonicalHrefOf(markup),
      finalUrl: page.finalUrl,
    });
    if (canonical) findings.push(canonical);
    const h1 = missingH1Finding({ url: page.url, html: markup, status: page.status });
    if (h1) findings.push(h1);
  }
  findings.push(...duplicateFindings(htmlPages, 'title', 'duplicate-title'));
  findings.push(...duplicateFindings(htmlPages, 'description', 'duplicate-description'));
  const proposals = proposalsForFindings(findings);
  return {
    ok: true,
    siteKey: key,
    checkedAt,
    urlsChecked,
    findings,
    proposals,
    cost: 0,
  };
}

function siteKeyOf(site, siteKey) {
  return String(siteKey || site?.site_key || site?.siteKey || site?.id || '').trim().slice(0, 80);
}

function skipReason(site) {
  const phase = String(site?.deliveryPhase || '').toLowerCase();
  if (phase === 'cancelled' || phase === 'canceled') return 'cancelled';
  const license = String(site?.license || site?.licence || '').toLowerCase();
  if (site?.licensed === false || site?.unlicensed === true || license === 'unlicensed') return 'unlicensed';
  if (site?.hubServicesActive === false) return 'cancelled';
  const gate = seoJobAllowed(site, 'live-audit');
  if (!gate.allowed) return 'unlicensed';
  return '';
}

function latestCheckedAt(liveAudit) {
  if (!liveAudit) return '';
  if (Array.isArray(liveAudit)) return String(liveAudit.at(-1)?.checkedAt || '');
  return String(liveAudit.checkedAt || '');
}

function slimAudit(entry) {
  return {
    checkedAt: String(entry?.checkedAt || ''),
    findings: Array.isArray(entry?.findings) ? entry.findings : [],
    proposals: Array.isArray(entry?.proposals) ? entry.proposals : [],
  };
}

function withHistory(previous, entry) {
  const prior = [];
  const seenAt = new Set();
  const push = (row) => {
    const slim = slimAudit(row);
    if (!slim.checkedAt || seenAt.has(slim.checkedAt)) return;
    seenAt.add(slim.checkedAt);
    prior.push(slim);
  };
  const rows = Array.isArray(previous?.history) ? previous.history : (Array.isArray(previous) ? previous : []);
  for (const row of rows) push(row);
  if (!Array.isArray(previous)) push(previous);
  const latest = slimAudit(entry);
  // The latest audit is the top-level fields. History is earlier audits only, and three audits stay in total.
  const history = prior.filter((row) => row.checkedAt !== latest.checkedAt).slice(-(AUDIT_HISTORY_MAX - 1));
  return { ...latest, history };
}

function heldBySettings(settings) {
  const node = settings?.seo?.liveAudit;
  if (!node || typeof node !== 'object' || Array.isArray(node) || node.enabled !== true) return 'off';
  if (node.paused) return 'off';
  if (node.mode === 'shadow') return 'shadow';
  return '';
}

/**
 * Audits sites that are entitled and have no audit yet this UTC calendar month.
 * Stays off unless settings.seo.liveAudit.enabled is true. Shadow and paused
 * stay off. Safe mode does nothing and fetches nothing. One bad site is
 * recorded and the rest continue. At most 40 sites are fetched per call.
 * The latest audit is stored at the top of liveAudit. Earlier audits sit in
 * history. Three audits are kept in total. checkedAt and history stay on the doc.
 */
export async function runLiveAuditForSites({
  sites,
  settings,
  safeMode,
  fetchImpl,
  now,
  store,
  maxUrls,
  requestGapMs,
  sleep,
} = {}) {
  const safe = typeof safeMode === 'boolean' ? safeMode : isSafeModeActive();
  if (safe) return { skipped: 'safe-mode' };
  const held = heldBySettings(settings);
  if (held) return { skipped: held };
  const list = Array.isArray(sites) ? sites : [];
  const results = [];
  let fetched = 0;
  const when = resolvedNow(now);
  for (const site of list) {
    const siteKey = siteKeyOf(site);
    if (fetched >= SITE_CAP) {
      results.push({ ok: false, siteKey, error: 'cap' });
      continue;
    }
    const reason = skipReason(site);
    if (reason) {
      results.push({ ok: true, siteKey, skipped: reason });
      continue;
    }
    let previous = null;
    if (store && typeof store.readSite === 'function' && siteKey) {
      try {
        previous = store.readSite(siteKey);
      } catch (error) {
        results.push({ ok: false, siteKey, error: shortCode(error?.code || 'unreadable') });
        continue;
      }
    }
    const auditedMonth = monthOf(latestCheckedAt(previous?.liveAudit));
    if (auditedMonth && auditedMonth === monthOf(when)) {
      results.push({ ok: true, siteKey, skipped: 'already-audited' });
      continue;
    }
    fetched += 1;
    try {
      const result = await auditLiveSite({ site, siteKey, fetchImpl, now: when, maxUrls, requestGapMs, sleep });
      if (result.ok === false) {
        results.push({ ok: false, siteKey, error: result.error || 'error' });
        continue;
      }
      if (store && typeof store.updateSite === 'function' && siteKey) {
        await store.updateSite(siteKey, (doc) => {
          doc.liveAudit = withHistory(doc.liveAudit, result);
        });
      }
      results.push(result);
    } catch (error) {
      results.push({ ok: false, siteKey, error: shortCode(error?.code || 'error') });
    }
  }
  return { results };
}
