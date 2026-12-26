// A staff check of a prospect's public pages, run on request. runPresalesCheck fetches the
// start page, the robots file and the sitemap through safeFetch (lib/seo-ops/safe-fetch.js, so
// private addresses, redirects, size and time are all bounded there), then hands the pages
// to checkProspectPages and scoreProspect (lib/seo-ops/presales-checks.js). Nothing is stored.
// A fetch that fails becomes a page with status 0, so the check reports it as unreachable.
import { checkProspectPages, scoreProspect } from './seo-ops/presales-checks.js';
import { safeFetch } from './seo-ops/safe-fetch.js';

export const MAX_URL_CHARS = 2048;
export const MAX_PAGE_CHARS = 2 * 1024 * 1024;

/** A redirect may only go on to the default web ports, the same rule the entered address follows. `next` is a URL. */
export function redirectPortAllowed(next) {
  return ['', '80', '443'].includes(String(next?.port ?? ''));
}

const FETCH_OPTIONS = Object.freeze({
  maxBytes: MAX_PAGE_CHARS,
  timeoutMs: 10_000,
  maxRedirects: 5,
  acceptRedirect: redirectPortAllowed,
});

/** An http or https address from a staff entry. A bare host name gets https. Returns null when it is not usable. */
export function normalizeProspectUrl(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw || raw.length > MAX_URL_CHARS || /[\s\u0000-\u001f]/.test(raw)) return null;
  const text = /^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (!url.hostname || !url.hostname.includes('.')) return null;
  if (url.port && url.port !== '80' && url.port !== '443') return null;
  url.hash = '';
  return url.href;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

async function fetchPage(fetchImpl, url, kind, options) {
  try {
    const res = await fetchImpl(url, { ...FETCH_OPTIONS, ...options });
    // When acceptRedirect refuses a hop, safeFetch answers with the redirect itself and an empty body
    // instead of throwing. A page that was not read must not count as an answer.
    if (REDIRECT_STATUSES.has(Number(res.status))) {
      return {
        page: { url, status: 0, headers: {}, html: '', kind },
        reason: 'redirect-refused',
      };
    }
    const text = typeof res.text === 'function' ? res.text() : '';
    return {
      page: {
        url: res.url || url,
        status: Number(res.status) || 0,
        headers: res.headers && typeof res.headers === 'object' ? res.headers : {},
        html: String(text || '').slice(0, MAX_PAGE_CHARS),
        kind,
      },
      reason: '',
    };
  } catch (error) {
    return {
      page: { url, status: 0, headers: {}, html: '', kind },
      reason: String(error?.code || 'network').slice(0, 60),
    };
  }
}

/**
 * @param {string} url a normalised address (see normalizeProspectUrl)
 * @param {{ fetchImpl?: Function }} [options] fetchImpl takes the place of safeFetch in tests
 * @returns {Promise<{ url: string, findings: object[], score: number, grade: string, graded: boolean, topIssues: object[], reason: string }>}
 *   `reason` is the short code of why the start page could not be read (for example 'robots-disallowed'), or ''.
 */
export async function runPresalesCheck(url, { fetchImpl = safeFetch } = {}) {
  const start = new URL(url);
  const home = await fetchPage(fetchImpl, start.href, 'home', { respectRobots: true });
  const [robots, sitemap] = await Promise.all([
    fetchPage(fetchImpl, new URL('/robots.txt', start).href, 'robots', { respectRobots: false }),
    fetchPage(fetchImpl, new URL('/sitemap.xml', start).href, 'sitemap', { respectRobots: true }),
  ]);
  const { findings } = checkProspectPages([home.page, robots.page, sitemap.page]);
  const scored = scoreProspect(findings);
  return {
    url: start.href,
    findings,
    score: scored.score,
    grade: scored.grade,
    graded: scored.graded !== false,
    topIssues: scored.topIssues,
    reason: home.reason,
  };
}

/** In-memory limit per staff user: at most `max` checks in `windowMs`, one at a time. */
export function createCheckLimiter({ max = 10, windowMs = 10 * 60 * 1000, maxUsers = 500 } = {}) {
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
