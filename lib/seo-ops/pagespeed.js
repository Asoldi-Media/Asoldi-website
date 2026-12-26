/**
 * Measurements for one https page.
 *
 * buildPagespeedUrl({ url, strategy, key })
 *   the v5 runPagespeed URL. https only, no credentials in the URL. `key` is appended only when set.
 *   IP literals, localhost, single-label hosts, and .local .internal .localhost .lan hosts are refused.
 *   The port is 443 or absent.
 * parsePagespeed(json, { key })
 *   { strategy, finalUrl, scores, metrics, opportunities }.
 *   A missing or malformed field becomes null (or is left out of opportunities). Never throws.
 *   Each present metric is { value, source } with source `lab` or `field`.
 *   Copied strings are at most 200 characters, contain no control characters, and omit
 *   `key` plus any key= query value.
 * gradePagespeed(scores)
 *   good (performance 90+), needs-work (50 to 89), poor (under 50), otherwise unknown.
 * planPagespeedRuns({ sites, now, minGapMs, lastRunBySite, maxRequests })
 *   { requests: [{ siteKey, url, strategy, at }], skipped: [{ siteKey, reason: 'recent' }] }.
 *   Each site with a homeUrl (and, when different, a moneyPageUrl) is measured mobile then desktop.
 *   Sites stay in the order given. `at` is milliseconds from `now`, minGapMs apart (default 10s,
 *   clamped from 1s to 1h). A missing or invalid `now` yields no requests. Null does not throw.
 *   At most maxRequests rows are returned (default 200). Repeated site keys and URLs are dropped.
 *   A blank site key is dropped. A site whose last measurement is under 20 days before `now`
 *   is skipped with reason `recent`.
 *   Site identity is siteKey, else site_key, else id. lastRunBySite is an object or a Map of
 *   millisecond numbers, Dates or ISO strings.
 * runPagespeed({ url, strategy, fetchFn, key, timeoutMs })
 *   one GET. { ok: true, result } or { ok: false, reason } with reason rate_limited, bad_response,
 *   truncated or network. Never throws, including when called with null.
 *   fetchFn is the GET (tests pass one); otherwise safeFetch is used.
 *   The read stops at 8 MB (truncated) or timeoutMs (default 60s). A fetch or body that never
 *   settles is a network refusal.
 *
 * Nothing here starts a measurement by itself. A caller decides when one is allowed.
 */
import { isIP } from 'node:net';
import { safeFetch } from './safe-fetch.js';

const ENDPOINT = 'https://www.googleapis.com/pagespeedonline/v5/runPagespeed';
const CATEGORIES = ['performance', 'seo', 'accessibility', 'best-practices'];
const REQUEST_TIMEOUT_MS = 60_000;
/** The largest delay a timer accepts; a longer one fires at once with a warning. */
const MAX_TIMER_MS = 2147483647;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const DEFAULT_GAP_MS = 10_000;
const MIN_GAP_MS = 1_000;
const MAX_GAP_MS = 3_600_000;
const DEFAULT_MAX_REQUESTS = 200;
const RECENT_MS = 20 * 24 * 60 * 60 * 1000;
const MAX_TEXT = 200;
const MAX_OPPORTUNITIES = 5;
const BLOCKED_HOST_SUFFIXES = ['.local', '.internal', '.localhost', '.lan'];

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** Strip control characters, trim, and cap. Non-strings become ''. */
function cleanText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, MAX_TEXT);
}

/** Same as cleanText, then drop the api key and any key= query value. */
function copiedText(value, key) {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
  return redactSecrets(cleaned, key).trim().slice(0, MAX_TEXT);
}

function redactSecrets(text, key) {
  let out = text.replace(/(^|[\s?&#])key=[^&#\s]*/gi, '$1key=');
  if (typeof key !== 'string' || key.length === 0) return out;
  out = out.split(key).join('');
  const encoded = encodeURIComponent(key);
  if (encoded !== key) out = out.split(encoded).join('');
  return out;
}

function strategyName(value) {
  const text = cleanText(value).toLowerCase();
  return text === 'mobile' || text === 'desktop' ? text : null;
}

function normalizedHost(hostname) {
  let host = String(hostname || '').toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (host.endsWith('.')) host = host.slice(0, -1);
  return host;
}

/** True for hosts and ports a measurement must not request. `hostname` is already normalised by URL. */
function pageHostBlocked(url) {
  const host = normalizedHost(url.hostname);
  if (!host || host === 'localhost' || isIP(host) || !host.includes('.')) return true;
  if (BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  return url.port !== '' && url.port !== '443';
}

/** https page URL with no credentials and no fragment. Throws a coded Error. */
function parsePageUrl(raw) {
  const cleaned = typeof raw === 'string' ? raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim() : '';
  let url;
  try {
    url = new URL(cleaned);
  } catch {
    throw coded('invalid-url', 'Invalid URL.');
  }
  if (url.username || url.password) throw coded('credentials-in-url', 'URLs with credentials are not allowed.');
  if (url.protocol !== 'https:') throw coded('unsupported-protocol', 'Only https URLs are allowed.');
  if (pageHostBlocked(url)) throw coded('blocked-host', 'Host is not allowed.');
  url.hash = '';
  return url.href;
}

function tryPageUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    return parsePageUrl(raw);
  } catch {
    return null;
  }
}

export function buildPagespeedUrl(args) {
  const { url, strategy, key } = args ?? {};
  const page = parsePageUrl(url);
  const name = strategyName(strategy);
  if (!name) throw coded('invalid-strategy', 'Strategy must be mobile or desktop.');
  const parts = [`url=${encodeURIComponent(page)}`, `strategy=${name}`, ...CATEGORIES.map((category) => `category=${category}`)];
  if (typeof key === 'string' && key.length > 0) parts.push(`key=${encodeURIComponent(key)}`);
  return `${ENDPOINT}?${parts.join('&')}`;
}

function emptyPagespeed() {
  return {
    strategy: null,
    finalUrl: null,
    scores: { performance: null, seo: null, accessibility: null, bestPractices: null },
    metrics: { lcpMs: null, cls: null, inpMs: null, fcpMs: null, tbtMs: null, ttfbMs: null },
    opportunities: [],
  };
}

/** A category score is a 0–1 fraction. Anything else is missing. */
function score100(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) return null;
  return Math.round(value * 100);
}

function categoryScore(categories, key) {
  if (!categories || typeof categories !== 'object') return null;
  const node = categories[key];
  if (!node || typeof node !== 'object') return null;
  return score100(node.score);
}

function finiteNonNeg(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function auditNumeric(audits, ids) {
  if (!audits || typeof audits !== 'object') return null;
  for (const id of ids) {
    const n = finiteNonNeg(audits[id]?.numericValue);
    if (n !== null) return n;
  }
  return null;
}

function fieldMetric(json, name) {
  for (const source of [json?.loadingExperience, json?.originLoadingExperience]) {
    const metric = source?.metrics?.[name];
    if (metric && typeof metric === 'object' && finiteNonNeg(metric.percentile) !== null) return metric;
  }
  return null;
}

function fieldNumber(json, name) {
  return finiteNonNeg(fieldMetric(json, name)?.percentile);
}

/**
 * Field CLS used to be stored in hundredths (8 means 0.08). Bins above 1, or an integer
 * above 1 when the body has no bins, still use that scale. A decimal percentile is already CLS.
 * An integer of exactly 1 with no bins stays 1.
 */
function fieldCls(json) {
  const metric = fieldMetric(json, 'CUMULATIVE_LAYOUT_SHIFT_SCORE');
  const n = finiteNonNeg(metric?.percentile);
  if (n === null) return null;
  const bins = Array.isArray(metric.distributions) ? metric.distributions : [];
  let hundredths = false;
  for (const bin of bins) {
    const edge = Number(bin?.max ?? bin?.min);
    if (Number.isFinite(edge) && edge > 1) {
      hundredths = true;
      break;
    }
  }
  if (!hundredths && bins.length === 0 && Number.isInteger(n) && n > 1) hundredths = true;
  return hundredths ? n / 100 : n;
}

function metricValue(json, auditIds, fieldName, { cls = false } = {}) {
  const lab = auditNumeric(json?.lighthouseResult?.audits, auditIds);
  if (lab !== null) return { value: lab, source: 'lab' };
  if (!fieldName) return null;
  const field = cls ? fieldCls(json) : fieldNumber(json, fieldName);
  if (field === null) return null;
  return { value: field, source: 'field' };
}

function metricsOf(json) {
  return {
    lcpMs: metricValue(json, ['largest-contentful-paint'], 'LARGEST_CONTENTFUL_PAINT_MS'),
    cls: metricValue(json, ['cumulative-layout-shift'], 'CUMULATIVE_LAYOUT_SHIFT_SCORE', { cls: true }),
    inpMs: metricValue(json, ['interaction-to-next-paint', 'experimental-interaction-to-next-paint'], 'INTERACTION_TO_NEXT_PAINT'),
    fcpMs: metricValue(json, ['first-contentful-paint'], 'FIRST_CONTENTFUL_PAINT_MS'),
    tbtMs: metricValue(json, ['total-blocking-time'], null),
    ttfbMs: metricValue(json, ['server-response-time'], 'EXPERIMENTAL_TIME_TO_FIRST_BYTE'),
  };
}

function strategyOf(json) {
  const settings = json?.lighthouseResult?.configSettings;
  if (!settings || typeof settings !== 'object') return null;
  // A set formFactor decides, even when it is not mobile or desktop. emulatedFormFactor is only the fallback.
  if (settings.formFactor !== undefined && settings.formFactor !== null && settings.formFactor !== '') {
    return strategyName(settings.formFactor);
  }
  return strategyName(settings.emulatedFormFactor);
}

function finalUrlOf(json, key) {
  const lr = json?.lighthouseResult;
  for (const value of [lr?.finalUrl, lr?.finalDisplayedUrl, lr?.requestedUrl, json?.id]) {
    const text = copiedText(value, key);
    if (text) return text;
  }
  return null;
}

function opportunitiesOf(json, key) {
  const audits = json?.lighthouseResult?.audits;
  if (!audits || typeof audits !== 'object') return [];
  const rows = [];
  for (const [name, audit] of Object.entries(audits)) {
    if (!audit || typeof audit !== 'object' || Array.isArray(audit)) continue;
    const details = audit.details;
    if (!details || typeof details !== 'object' || details.type !== 'opportunity') continue;
    const savingsMs = details.overallSavingsMs;
    if (typeof savingsMs !== 'number' || !Number.isFinite(savingsMs) || savingsMs <= 0) continue;
    const id = copiedText(typeof audit.id === 'string' ? audit.id : name, key);
    if (!id) continue;
    rows.push({ id, title: copiedText(audit.title, key), savingsMs });
  }
  rows.sort((a, b) => b.savingsMs - a.savingsMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const seen = new Set();
  const unique = [];
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    unique.push(row);
  }
  return unique.slice(0, MAX_OPPORTUNITIES);
}

function secretKey(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) return undefined;
  return typeof options.key === 'string' ? options.key : undefined;
}

export function parsePagespeed(json, options) {
  const key = secretKey(options);
  try {
    if (!json || typeof json !== 'object' || Array.isArray(json)) return emptyPagespeed();
    const categories = json.lighthouseResult?.categories;
    return {
      strategy: strategyOf(json),
      finalUrl: finalUrlOf(json, key),
      scores: {
        performance: categoryScore(categories, 'performance'),
        seo: categoryScore(categories, 'seo'),
        accessibility: categoryScore(categories, 'accessibility'),
        bestPractices: categoryScore(categories, 'best-practices'),
      },
      metrics: metricsOf(json),
      opportunities: opportunitiesOf(json, key),
    };
  } catch {
    return emptyPagespeed();
  }
}

export function gradePagespeed(scores) {
  const n = scores && typeof scores === 'object' ? scores.performance : undefined;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 100) return 'unknown';
  if (n >= 90) return 'good';
  if (n >= 50) return 'needs-work';
  return 'poor';
}

/** Milliseconds, or null when the value is missing or not a time. No clock is read here. */
function clockMs(value) {
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const t = Date.parse(value);
    if (Number.isFinite(t)) return t;
  }
  return null;
}

function gapOf(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_GAP_MS;
  const n = numberOf(value);
  if (!Number.isFinite(n)) return DEFAULT_GAP_MS;
  return Math.min(MAX_GAP_MS, Math.max(MIN_GAP_MS, n));
}

/** Number(value), or NaN when the value cannot be converted (a Symbol, a throwing valueOf). */
function numberOf(value) {
  try {
    return Number(value);
  } catch {
    return NaN;
  }
}

function maxRequestsOf(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_MAX_REQUESTS;
  const n = numberOf(value);
  if (n === -Infinity) return 0;
  if (!Number.isFinite(n)) return DEFAULT_MAX_REQUESTS;
  return Math.max(0, Math.floor(n));
}

function timeoutOf(value) {
  if (value === undefined || value === null || value === '' || typeof value === 'boolean') return REQUEST_TIMEOUT_MS;
  const n = numberOf(value);
  if (!Number.isFinite(n) || n <= 0) return REQUEST_TIMEOUT_MS;
  return Math.min(MAX_TIMER_MS, Math.max(1, Math.floor(n)));
}

function lookupLast(map, key) {
  if (!map || !key) return null;
  const raw = typeof map.get === 'function' ? map.get(key) : map[key];
  if (raw === undefined || raw === null || raw === '') return null;
  return clockMs(raw);
}

function keyText(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return cleanText(String(value));
  return cleanText(value);
}

function siteKeyOf(site) {
  return keyText(site.siteKey) || keyText(site.site_key) || keyText(site.id);
}

function pageUrls(site) {
  const home = tryPageUrl(site.homeUrl);
  if (!home) return [];
  const money = tryPageUrl(site.moneyPageUrl);
  return money && money !== home ? [home, money] : [home];
}

export function planPagespeedRuns(args) {
  const { sites, now, minGapMs, lastRunBySite, maxRequests } = args ?? {};
  const at0 = clockMs(now);
  if (at0 === null) return { requests: [], skipped: [] };
  const gap = gapOf(minGapMs);
  const cap = maxRequestsOf(maxRequests);
  const requests = [];
  const skipped = [];
  const seenSites = new Set();
  const seenUrls = new Set();
  const list = Array.isArray(sites) ? sites : [];
  let at = at0;
  for (const site of list) {
    if (!site || typeof site !== 'object') continue;
    const siteKey = siteKeyOf(site);
    if (!siteKey || seenSites.has(siteKey)) continue;
    seenSites.add(siteKey);
    const last = lookupLast(lastRunBySite, siteKey);
    if (last !== null && at0 - last < RECENT_MS) {
      skipped.push({ siteKey, reason: 'recent' });
      continue;
    }
    for (const page of pageUrls(site)) {
      if (seenUrls.has(page)) continue;
      seenUrls.add(page);
      for (const strategy of ['mobile', 'desktop']) {
        if (requests.length >= cap) continue;
        requests.push({ siteKey, url: page, strategy, at });
        at += gap;
      }
    }
  }
  return { requests, skipped };
}

function httpStatus(value) {
  const n = typeof value === 'number' ? value : (typeof value === 'string' && /^\d{3}$/.test(value.trim()) ? Number(value.trim()) : NaN);
  if (!Number.isInteger(n) || n < 100 || n > 599) return null;
  return n;
}

function bodyStatusCode(json) {
  if (!json || typeof json !== 'object') return null;
  const error = json.error;
  if (error && typeof error === 'object' && !Array.isArray(error)) {
    const fromError = httpStatus(error.code);
    if (fromError !== null) return fromError;
  }
  return httpStatus(json.status);
}

function failureReason(response) {
  if (!response || typeof response !== 'object') return 'bad_response';
  const status = Number(response.status);
  if (status === 429 || status === 403) return 'rate_limited';
  if (response.truncated === true) return 'truncated';
  if (response.ok === true) return null;
  if (Number.isFinite(status) && status >= 200 && status < 300) return null;
  return 'bad_response';
}

const LAB_METRIC_IDS = [
  'largest-contentful-paint',
  'cumulative-layout-shift',
  'interaction-to-next-paint',
  'experimental-interaction-to-next-paint',
  'first-contentful-paint',
  'total-blocking-time',
  'server-response-time',
];

function hasLabMetric(audits) {
  return auditNumeric(audits, LAB_METRIC_IDS) !== null;
}

/** Null when the body is a usable result. 403 and 429 are quota refusals. */
function answerFailure(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return 'bad_response';
  const code = bodyStatusCode(json);
  if (code !== null && (code < 200 || code >= 300)) return code === 403 || code === 429 ? 'rate_limited' : 'bad_response';
  const lr = json.lighthouseResult;
  if (!lr || typeof lr !== 'object' || Array.isArray(lr)) return 'bad_response';
  if (lr.runtimeError && typeof lr.runtimeError === 'object') return 'bad_response';
  const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  if (!isObject(lr.categories) && !isObject(lr.audits)) return 'bad_response';
  // A body with no performance score and no lab metric holds nothing to record.
  if (categoryScore(lr.categories, 'performance') === null && !hasLabMetric(lr.audits)) return 'bad_response';
  return null;
}

async function readJson(response) {
  if (typeof response.json === 'function') return await response.json();
  if (typeof response.text === 'function') return JSON.parse(String(await response.text()));
  if (typeof response.body === 'string') return JSON.parse(response.body);
  if (response.body && typeof response.body.toString === 'function') return JSON.parse(response.body.toString('utf8'));
  throw new Error('unreadable');
}

export async function runPagespeed(args) {
  const { url, strategy, fetchFn, key, timeoutMs } = args ?? {};
  let requestUrl;
  try {
    requestUrl = buildPagespeedUrl({ url, strategy, key });
  } catch {
    return { ok: false, reason: 'bad_response' };
  }
  const limit = timeoutOf(timeoutMs);
  const controller = new AbortController();
  const fetchImpl = typeof fetchFn === 'function' ? fetchFn : safeFetch;
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ ok: false, reason: 'network' });
    }, limit);
  });
  const attempt = (async () => {
    try {
      const response = await fetchImpl(requestUrl, {
        method: 'GET',
        signal: controller.signal,
        timeoutMs: limit,
        maxBytes: MAX_RESPONSE_BYTES,
        // The measuring service answers directly; a redirect is not followed.
        maxRedirects: 0,
      });
      const reason = failureReason(response);
      if (reason) return { ok: false, reason };
      let json;
      try {
        json = await readJson(response);
      } catch {
        return { ok: false, reason: 'bad_response' };
      }
      const answer = answerFailure(json);
      if (answer) return { ok: false, reason: answer };
      return { ok: true, result: parsePagespeed(json, { key }) };
    } catch {
      return { ok: false, reason: 'network' };
    }
  })();
  try {
    return await Promise.race([attempt, deadline]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
