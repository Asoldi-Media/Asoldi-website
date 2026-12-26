/**
 * One live check of a site's canonical host: the home page (robots rules off) and
 * /robots.txt (robots rules on). Alerts stay short. A failure is an alert, never a throw.
 *
 * fetchImpl is the test double. Without it, every request goes through safeFetch.
 * Fetched text is read back through quoteAsData before it is inspected.
 */
import { quoteAsData, safeFetch } from './safe-fetch.js';

const DETAIL_MAX = 200;

function clip(value) {
  return String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, DETAIL_MAX);
}

function alert(code, detail) {
  return { code, detail: clip(detail) };
}

/** The canonical host's home URL, or null when the site has no public host. */
function homeUrl(site) {
  const raw = site?.canonicalHost || site?.canonicalUrl || site?.canonical || site?.host || site?.domain || site?.url || '';
  const text = String(raw).trim();
  if (!text) return null;
  try {
    const url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    url.pathname = '/';
    url.search = '';
    url.hash = '';
    return url;
  } catch {
    return null;
  }
}

function headerValue(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return String(headers.get(name) || '');
  const key = Object.keys(headers).find((item) => item.toLowerCase() === name.toLowerCase());
  if (!key) return '';
  const value = headers[key];
  return Array.isArray(value) ? value.join(', ') : String(value ?? '');
}

function attr(tag, name) {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag);
  return match ? (match[1] ?? match[2] ?? match[3] ?? '') : '';
}

/** Fetched text, after the data-block wrapper, so the page cannot close the block early. */
function dataBlock(raw) {
  const quoted = quoteAsData(raw, { label: 'fetched page', maxChars: 100_000, nonce: 'probe' });
  const startMark = '<<<DATA probe>>>';
  const endMark = '<<<END DATA probe>>>';
  const start = quoted.indexOf(startMark);
  const end = quoted.indexOf(endMark);
  if (start < 0 || end < start) return String(raw ?? '').slice(0, 100_000);
  let inner = quoted.slice(start + startMark.length, end);
  if (inner.startsWith('\n')) inner = inner.slice(1);
  if (inner.endsWith('\n')) inner = inner.slice(0, -1);
  return inner;
}

function hasNoindexMeta(html) {
  const re = /<meta\b[^>]*>/gi;
  let match;
  while ((match = re.exec(html))) {
    const name = attr(match[0], 'name') || attr(match[0], 'property');
    if (!/^(robots|googlebot)$/i.test(name)) continue;
    const tokens = attr(match[0], 'content').toLowerCase().split(/[\s,;]+/).filter(Boolean);
    if (tokens.includes('noindex') || tokens.includes('none')) return true;
  }
  return false;
}

function canonicalHref(html) {
  const re = /<link\b[^>]*>/gi;
  let match;
  while ((match = re.exec(html))) {
    if (!/\bcanonical\b/i.test(attr(match[0], 'rel'))) continue;
    const href = attr(match[0], 'href');
    if (href) return href;
  }
  return '';
}

function hostName(value, base) {
  try {
    return new URL(value, base).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return '';
  }
}

function hasSitemap(text) {
  return /^\s*sitemap\s*:/im.test(String(text || ''));
}

async function readBody(result) {
  if (typeof result?.text === 'function') return String(await result.text());
  if (typeof result?.body === 'string') return result.body;
  if (result?.body && typeof result.body.toString === 'function') return result.body.toString('utf8');
  return '';
}

async function normalize(result, url) {
  const status = Number(result?.status) || 0;
  const ok = typeof result?.ok === 'boolean' ? result.ok : status >= 200 && status < 400;
  return {
    ok,
    status,
    headers: result?.headers || {},
    text: await readBody(result),
    url: result?.url || url,
  };
}

async function fetchOne(url, { fetchImpl, respectRobots, pace }) {
  if (typeof pace === 'function') await pace();
  const result = typeof fetchImpl === 'function'
    ? await fetchImpl(url, { respectRobots })
    : await safeFetch(url, { respectRobots });
  return normalize(result, url);
}

/**
 * @param {{ site?: object, fetchImpl?: Function, now?: Date|number|string, pace?: Function }} [input]
 * @returns {Promise<{ ok: boolean, alerts: { code: string, detail: string }[] }>}
 */
export async function probeSeoLive({ site, fetchImpl, now, pace } = {}) {
  void now;
  try {
    const home = homeUrl(site);
    if (!home) return { ok: false, alerts: [alert('unreachable', 'No canonical host.')] };
    const robotsUrl = new URL('/robots.txt', home).href;
    let page = null;
    let pageError = null;
    let robots = null;
    let robotsError = null;
    try {
      page = await fetchOne(home.href, { fetchImpl, respectRobots: false, pace });
    } catch (error) {
      pageError = error;
    }
    try {
      robots = await fetchOne(robotsUrl, { fetchImpl, respectRobots: true, pace });
    } catch (error) {
      robotsError = error;
    }
    const alerts = [];
    const homeDown = !page || page.status === 0 || page.status >= 400;
    if (homeDown) alerts.push(alert('unreachable', pageError?.message || `Home page status ${page?.status || 0}.`));
    if (page) {
      const robotsHeader = headerValue(page.headers, 'x-robots-tag');
      if (/(?:^|[\s,;:])(?:noindex|none)(?=$|[\s,;])/i.test(robotsHeader)) alerts.push(alert('noindex-header', `X-Robots-Tag: ${robotsHeader}`));
      const html = dataBlock(page.text);
      if (hasNoindexMeta(html)) alerts.push(alert('noindex-meta', 'A robots meta tag sends noindex.'));
      const href = canonicalHref(html);
      const expected = home.hostname.toLowerCase().replace(/\.$/, '');
      const found = href ? hostName(href, home) : '';
      if (found && expected && found !== expected) alerts.push(alert('canonical-mismatch', 'Canonical host does not match the site host.'));
    }
    const homeReached = page && page.status > 0 && page.status < 400;
    if (homeReached && robotsError?.code !== 'robots-disallowed') {
      const robotsReached = robots && robots.status >= 200 && robots.status < 300;
      if (!robotsReached || robotsError || !hasSitemap(dataBlock(robots.text))) {
        alerts.push(alert('robots-no-sitemap', robotsReached ? 'robots.txt has no sitemap.' : 'robots.txt has no sitemap directive.'));
      }
    }
    return { ok: alerts.length === 0, alerts };
  } catch (error) {
    return { ok: false, alerts: [alert('unreachable', error?.message || 'Probe failed.')] };
  }
}
