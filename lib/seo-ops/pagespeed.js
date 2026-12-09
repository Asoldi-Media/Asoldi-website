/**
 * PageSpeed measurements for one https page.
 *
 * buildPagespeedUrl({ url, strategy, key })
 *   the v5 runPagespeed URL. https only, no credentials in the URL. `key` is appended only when set.
 * parsePagespeed(json)
 *   { strategy, finalUrl, scores, metrics, opportunities }.
 *   A missing or malformed field becomes null (or is left out of opportunities). Never throws.
 *   Copied strings are at most 200 characters and contain no control characters.
 * gradePagespeed(scores)
 *   good (performance 90+), needs-work (50 to 89), poor (under 50), otherwise unknown.
 * planPagespeedRuns({ sites, now, minGapMs, lastRunBySite })
 *   { requests: [{ siteKey, url, strategy, at }], skipped: [{ siteKey, reason: 'recent' }] }.
 *   Each site with a homeUrl (and, when different, a moneyPageUrl) is measured mobile then desktop.
 *   Sites stay in the order given. `at` is milliseconds from `now`, minGapMs apart (default 10s).
 *   A site whose last measurement is under 20 days before `now` is skipped with reason `recent`.
 *   Site identity is siteKey, else site_key, else id. lastRunBySite is an object or a Map of
 *   millisecond numbers, Dates or ISO strings.
 * runPagespeed({ url, strategy, fetchFn, key })
 *   one GET. { ok: true, result } or { ok: false, reason } with reason rate_limited, bad_response
 *   or network. Never throws. fetchFn is the GET (tests pass one); otherwise safeFetch is used,
 *   with a 10s abort either way.
 *
 * Nothing here starts a measurement by itself. A caller decides when one is allowed.
 */
import { safeFetch } from './safe-fetch.js';

const ENDPOINT = 'https://www.googleapis.com/pagespeedonline/v5/runPagespeed';
const CATEGORIES = ['performance', 'seo', 'accessibility', 'best-practices'];
const REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_GAP_MS = 10_000;
const RECENT_MS = 20 * 24 * 60 * 60 * 1000;
const MAX_TEXT = 200;
const MAX_OPPORTUNITIES = 5;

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

function strategyName(value) {
  const text = cleanText(value).toLowerCase();
  return text === 'mobile' || text === 'desktop' ? text : null;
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

export function buildPagespeedUrl({ url, strategy, key } = {}) {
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
  if (lab !== null) return lab;
  if (!fieldName) return null;
  return cls ? fieldCls(json) : fieldNumber(json, fieldName);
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

function finalUrlOf(json) {
  const lr = json?.lighthouseResult;
  for (const value of [lr?.finalUrl, lr?.finalDisplayedUrl, lr?.requestedUrl, json?.id]) {
    const text = cleanText(value);
    if (text) return text;
  }
  return null;
}

function opportunitiesOf(json) {
  const audits = json?.lighthouseResult?.audits;
  if (!audits || typeof audits !== 'object') return [];
  const rows = [];
  for (const [key, audit] of Object.entries(audits)) {
    if (!audit || typeof audit !== 'object' || Array.isArray(audit)) continue;
    const details = audit.details;
    if (!details || typeof details !== 'object' || details.type !== 'opportunity') continue;
    const savingsMs = details.overallSavingsMs;
    if (typeof savingsMs !== 'number' || !Number.isFinite(savingsMs) || savingsMs <= 0) continue;
    const id = cleanText(typeof audit.id === 'string' ? audit.id : key);
    if (!id) continue;
    rows.push({ id, title: cleanText(audit.title), savingsMs });
  }
  rows.sort((a, b) => b.savingsMs - a.savingsMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return rows.slice(0, MAX_OPPORTUNITIES);
}

export function parsePagespeed(json) {
  try {
    if (!json || typeof json !== 'object' || Array.isArray(json)) return emptyPagespeed();
    const categories = json.lighthouseResult?.categories;
    return {
      strategy: strategyOf(json),
      finalUrl: finalUrlOf(json),
      scores: {
        performance: categoryScore(categories, 'performance'),
        seo: categoryScore(categories, 'seo'),
        accessibility: categoryScore(categories, 'accessibility'),
        bestPractices: categoryScore(categories, 'best-practices'),
      },
      metrics: metricsOf(json),
      opportunities: opportunitiesOf(json),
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

function clockMs(value, fallback) {
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : fallback;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const t = Date.parse(value);
    if (Number.isFinite(t)) return t;
  }
  return fallback;
}

function gapOf(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_GAP_MS;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_GAP_MS;
}

function lookupLast(map, key) {
  if (!map || !key) return null;
  const raw = typeof map.get === 'function' ? map.get(key) : map[key];
  if (raw === undefined || raw === null || raw === '') return null;
  const t = clockMs(raw, NaN);
  return Number.isFinite(t) ? t : null;
}

function siteKeyOf(site) {
  return cleanText(site.siteKey) || cleanText(site.site_key) || cleanText(site.id);
}

function pageUrls(site) {
  const home = tryPageUrl(site.homeUrl);
  if (!home) return [];
  const money = tryPageUrl(site.moneyPageUrl);
  return money && money !== home ? [home, money] : [home];
}

export function planPagespeedRuns({ sites, now, minGapMs, lastRunBySite } = {}) {
  const at0 = clockMs(now, Date.now());
  const gap = gapOf(minGapMs);
  const requests = [];
  const skipped = [];
  const list = Array.isArray(sites) ? sites : [];
  let at = at0;
  for (const site of list) {
    if (!site || typeof site !== 'object') continue;
    const siteKey = siteKeyOf(site);
    const last = lookupLast(lastRunBySite, siteKey);
    if (last !== null && at0 - last < RECENT_MS) {
      skipped.push({ siteKey, reason: 'recent' });
      continue;
    }
    for (const page of pageUrls(site)) {
      for (const strategy of ['mobile', 'desktop']) {
        requests.push({ siteKey, url: page, strategy, at });
        at += gap;
      }
    }
  }
  return { requests, skipped };
}

function failureReason(response) {
  if (!response || typeof response !== 'object') return 'bad_response';
  const status = Number(response.status);
  if (status === 429) return 'rate_limited';
  if (response.ok === true) return null;
  if (Number.isFinite(status) && status >= 200 && status < 300) return null;
  return 'bad_response';
}

async function readJson(response) {
  if (typeof response.json === 'function') return await response.json();
  if (typeof response.text === 'function') return JSON.parse(String(await response.text()));
  if (typeof response.body === 'string') return JSON.parse(response.body);
  if (response.body && typeof response.body.toString === 'function') return JSON.parse(response.body.toString('utf8'));
  throw new Error('unreadable');
}

export async function runPagespeed({ url, strategy, fetchFn, key } = {}) {
  let requestUrl;
  try {
    requestUrl = buildPagespeedUrl({ url, strategy, key });
  } catch {
    return { ok: false, reason: 'bad_response' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const fetchImpl = typeof fetchFn === 'function' ? fetchFn : safeFetch;
  try {
    const response = await fetchImpl(requestUrl, {
      method: 'GET',
      signal: controller.signal,
      timeoutMs: REQUEST_TIMEOUT_MS,
    });
    const reason = failureReason(response);
    if (reason) return { ok: false, reason };
    let json;
    try {
      json = await readJson(response);
    } catch {
      return { ok: false, reason: 'bad_response' };
    }
    if (!json || typeof json !== 'object' || Array.isArray(json)) return { ok: false, reason: 'bad_response' };
    const runtimeError = json.lighthouseResult?.runtimeError;
    if (runtimeError && typeof runtimeError === 'object') return { ok: false, reason: 'bad_response' };
    return { ok: true, result: parsePagespeed(json) };
  } catch {
    return { ok: false, reason: 'network' };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
