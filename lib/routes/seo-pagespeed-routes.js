// Staff-started page speed measurement of one site. Registered through lib/routes/optional-routes.js.
//
//   POST /api/admin/seo/pagespeed/run          { siteKey } measures that site's pages now
//   GET  /api/admin/seo/pagespeed?siteKey=...  the last stored measurement of that site
//
// Admin routes check the session first, so a caller who is not signed in gets 401 whether the switch
// is on or off. With a session, both routes answer 404 { code: 'disabled' } while seo.pageSpeed is off
// or paused. No loop starts a measurement; only a staff call does.
//
// A run measures the home page (and the money page when the record has a different one), mobile and
// then desktop, through runPagespeed, which fetches through the hub's guarded fetch. Shadow and auto
// both make these real calls to the measuring service; the mode only labels the answer. In safe mode the
// run answers 200 { ok: false, reason: 'safe-mode' } and fetches nothing. One run goes at a time in
// this process (409 busy), each signed-in user may start a few runs an hour (429 rate_limited), and a
// site is not measured again for 20 days after a run that held every page and both strategies
// ({ ok: true, skipped: 'recent' }); a run that missed some of them does not hold a retry back. A money
// page is measured only when it sits on the same host as the home page. A quota refusal from the
// measuring service ends the run at once.
// The result goes into the site's seo-ops document as a short capped list, and nothing else is written.
// A run in which no measurement worked writes nothing. Nothing here is cached.
import * as hubData from '../../data/hub.js';
import { getAutomationSettings } from '../../data/automation-settings.js';
import { isSafeModeActive } from '../safe-mode.js';
import { gradePagespeed, planPagespeedRuns, runPagespeed } from '../seo-ops/pagespeed.js';
import * as seoStore from '../seo-ops/store.js';

const KEY_RE = /^[A-Za-z0-9._:-]{1,80}$/;
const KEEP_ROWS = 40;
const SHOWN_ROWS = 8;
const USER_MAX = 200;
const DEFAULT_LIMIT = 6;
const DEFAULT_WINDOW_MS = 60 * 60 * 1000;
const HOST_FIELDS = ['canonicalHost', 'canonicalUrl', 'canonical', 'host', 'domain', 'url'];

function readSettings(getSettings) {
  try {
    return typeof getSettings === 'function' ? getSettings() : getSettings;
  } catch {
    return null;
  }
}

/** 'shadow' or 'auto' while the switch is on and not paused; null when it is off or paused. */
function speedMode(settings) {
  const node = settings?.seo?.pageSpeed;
  if (node?.enabled !== true) return null;
  if (node.paused) return null;
  return node.mode === 'auto' ? 'auto' : 'shadow';
}

function clockOf(now) {
  const value = typeof now === 'function' ? now() : now;
  const ms = typeof value === 'number' ? value : (value instanceof Date ? value.getTime() : NaN);
  return Number.isFinite(ms) ? ms : Date.now();
}

/** The https origin of the site's public host, or '' when the record has none. */
function homeUrlOf(site) {
  for (const field of HOST_FIELDS) {
    const text = typeof site?.[field] === 'string' ? site[field].trim() : '';
    if (!text) continue;
    try {
      const url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
      if (url.username || url.password || !url.hostname) continue;
      return `https://${url.host}/`;
    } catch {
      // try the next field
    }
  }
  return '';
}

function rowsOf(doc) {
  const rows = Array.isArray(doc?.pagespeed) ? doc.pagespeed : [];
  return rows.filter((row) => row && typeof row === 'object' && typeof row.measuredAt === 'string' && Number.isFinite(Date.parse(row.measuredAt)));
}

/**
 * The rows of the newest stored run (the rows that share the newest stamp), with that stamp. A row
 * stamped after `nowMs` is ignored: a clock that once ran ahead must not hide a later real run or
 * hold the site back.
 */
function newestRun(rows, nowMs) {
  const stamped = rows.map((row) => ({ row, at: Date.parse(row.measuredAt) })).filter((entry) => entry.at <= nowMs);
  if (!stamped.length) return null;
  const at = stamped.reduce((best, entry) => (entry.at > best ? entry.at : best), -Infinity);
  const pairs = new Set(stamped.filter((entry) => entry.at === at).map((entry) => pairKey(entry.row.url, entry.row.strategy)));
  return { at, pairs };
}

function pairKey(url, strategy) {
  return `${strategy} ${url}`;
}

/** The money page, kept only when it is on the host of the home page; otherwise ''. */
function moneyUrlOf(site, homeUrl) {
  const text = typeof site?.moneyPageUrl === 'string' ? site.moneyPageUrl.trim() : '';
  if (!text || !homeUrl) return '';
  try {
    return new URL(text).host === new URL(homeUrl).host ? text : '';
  } catch {
    return '';
  }
}

function userOf(req) {
  return String(req.admin?.username || req.admin?.email || 'admin').slice(0, 80);
}

/** A sliding window per user: full(user, at), retryAfterSeconds(user, at) and record(user, at). */
function createUserLimit({ limit = DEFAULT_LIMIT, windowMs = DEFAULT_WINDOW_MS } = {}) {
  const hits = new Map();
  const fresh = (user, at) => (hits.get(user) || []).filter((when) => at - when < windowMs);
  return {
    full(user, at) {
      return fresh(user, at).length >= limit;
    },
    retryAfterSeconds(user, at) {
      const list = fresh(user, at);
      if (!list.length) return 1;
      return Math.max(1, Math.ceil((list[0] + windowMs - at) / 1000));
    },
    record(user, at) {
      const list = fresh(user, at);
      list.push(at);
      hits.delete(user);
      hits.set(user, list);
      while (hits.size > USER_MAX) hits.delete(hits.keys().next().value);
    },
  };
}

function storedRow(request, result, measuredAt) {
  return {
    measuredAt,
    url: request.url,
    strategy: request.strategy,
    grade: gradePagespeed(result.scores),
    finalUrl: result.finalUrl,
    scores: result.scores,
    metrics: result.metrics,
    opportunities: result.opportunities,
  };
}

/** The rows of the newest run that is not stamped after `nowMs` (the same clock as newestRun). */
function shownRows(rows, nowMs) {
  const past = rows.filter((row) => Date.parse(row.measuredAt) <= nowMs);
  if (!past.length) return { measuredAt: null, results: [] };
  const newest = Math.max(...past.map((row) => Date.parse(row.measuredAt)));
  const results = past.filter((row) => Date.parse(row.measuredAt) === newest).slice(0, SHOWN_ROWS);
  return { measuredAt: results[0]?.measuredAt ?? null, results };
}

export function register(app, {
  getSiteByKey = (key) => hubData.getSiteByKey(key),
  settings = getAutomationSettings,
  adminAuth = null,
  store = seoStore,
  fetchImpl = null,
  runImpl = runPagespeed,
  now = null,
  sleep = null,
  minGapMs = undefined,
  rateLimit = null,
} = {}) {
  const admin = typeof adminAuth === 'function'
    ? adminAuth
    : (_req, res) => res.status(401).json({ message: 'Unauthorized' });
  const gate = (_req, res, next) => {
    if (!speedMode(readSettings(settings))) return res.status(404).json({ code: 'disabled' });
    return next();
  };
  const wait = typeof sleep === 'function' ? sleep : (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  const limiter = createUserLimit(rateLimit || {});
  let running = false;

  /** The stored document is keyed by the site's current key, which differs from an old alias. */
  const documentKey = (site, siteKey) => (typeof site.site_key === 'string' && KEY_RE.test(site.site_key) ? site.site_key : siteKey);

  app.get('/api/admin/seo/pagespeed', admin, gate, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const siteKey = typeof req.query?.siteKey === 'string' ? req.query.siteKey.trim() : '';
    if (!KEY_RE.test(siteKey)) return res.status(400).json({ message: 'siteKey is required.' });
    try {
      const site = getSiteByKey(siteKey);
      if (!site) return res.status(404).json({ code: 'unknown-site' });
      const doc = store.readSite(documentKey(site, siteKey));
      return res.json({ ok: true, mode: speedMode(readSettings(settings)), ...shownRows(rowsOf(doc), clockOf(now)) });
    } catch {
      return res.status(500).json({ message: 'Could not read the page speed result.' });
    }
  });

  app.post('/api/admin/seo/pagespeed/run', admin, gate, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const mode = speedMode(readSettings(settings));
    if (isSafeModeActive()) return res.json({ ok: false, reason: 'safe-mode' });
    const siteKey = typeof req.body?.siteKey === 'string' ? req.body.siteKey.trim() : '';
    if (!KEY_RE.test(siteKey)) return res.status(400).json({ message: 'siteKey is required.' });
    let site;
    try {
      site = getSiteByKey(siteKey);
    } catch {
      return res.status(500).json({ message: 'Could not run the page speed check.' });
    }
    if (!site) return res.status(404).json({ code: 'unknown-site' });
    if (running) return res.status(409).json({ ok: false, code: 'busy' });
    running = true;
    try {
      const current = documentKey(site, siteKey);
      const startedMs = clockOf(now);
      const measuredAt = new Date(startedMs).toISOString();
      const before = rowsOf(store.readSite(current));
      const homeUrl = homeUrlOf(site);
      const sites = [{ siteKey: current, homeUrl, moneyPageUrl: moneyUrlOf(site, homeUrl) }];
      const queue = planPagespeedRuns({ sites, now: startedMs, minGapMs });
      if (!queue.requests.length) return res.json({ ok: false, reason: 'no-page' });
      // A run counts as recent only when it measured every page and strategy asked for now. A run that
      // missed some leaves the site open for a new try. A stamp later than this run's start is ignored.
      const newest = newestRun(before, startedMs);
      if (newest && queue.requests.every((request) => newest.pairs.has(pairKey(request.url, request.strategy)))) {
        const held = planPagespeedRuns({ sites, now: startedMs, minGapMs, lastRunBySite: { [current]: newest.at } });
        if (held.skipped.length) return res.json({ ok: true, mode, skipped: 'recent' });
      }
      const user = userOf(req);
      if (limiter.full(user, startedMs)) {
        res.set('Retry-After', String(limiter.retryAfterSeconds(user, startedMs)));
        return res.status(429).json({ ok: false, code: 'rate_limited' });
      }
      limiter.record(user, startedMs);

      const results = [];
      const rows = [];
      let previousAt = null;
      for (const request of queue.requests) {
        if (previousAt !== null && request.at > previousAt) await wait(request.at - previousAt);
        previousAt = request.at;
        const out = await runImpl({ url: request.url, strategy: request.strategy, fetchFn: fetchImpl || undefined });
        if (out?.ok === true && out.result) {
          const row = storedRow(request, out.result, measuredAt);
          rows.push(row);
          results.push({ ok: true, ...row });
          continue;
        }
        const reason = typeof out?.reason === 'string' ? out.reason : 'bad_response';
        results.push({ ok: false, url: request.url, strategy: request.strategy, reason });
        // A quota refusal means every further call would fail the same way.
        if (reason === 'rate_limited') break;
      }
      if (rows.length) {
        await store.updateSite(current, (doc) => {
          doc.pagespeed = [...rowsOf(doc), ...rows].slice(-KEEP_ROWS);
        });
      }
      return res.json({ ok: true, mode, measuredAt, stored: rows.length, results });
    } catch {
      return res.status(500).json({ message: 'Could not run the page speed check.' });
    } finally {
      running = false;
    }
  });
}
