// The Google reviews route for client CMS sites. Registered through lib/routes/optional-routes.js.
//
//   GET /api/hub/google/reviews
//
// Gives a client CMS the live Google rating, review count and recent reviews of the site's place, for
// the Google tab of its reviews panel. The place is the one the site's client profile names (the
// Business Profile connection found through findProfileForSiteKey, else the Place ID of the client
// data bank). Google's terms forbid keeping review text, so it is passed through and never kept:
// no cache, no file, no log line, no store; every answer is Cache-Control: no-store; a failed Places
// call is logged by class only (never its body); the CMS shows the text and does not keep it either.
//
// While the googleReviews switch is off (the default) or paused the route answers 404 { code: 'disabled' }
// before any credential check. Otherwise it needs the site key and the site credential (401 without). At most
// 300 calls a day per site (UTC day; each answer, live or not, counts once), then 429 { code: 'rate_limited' }.
// The count lives in a small file under the data dir, shared by all hub processes and restarts.
// A refused request writes nothing and calls nobody.
//   200 { ok: true, live: true, mode, rating, count, url, reviews: [{ rating, text, author, publishedAt }] }
//   200 { ok: true, live: false, reason: 'no_place' | 'not_configured' | 'unavailable', mode } (the CMS shows the place link)
import { join } from 'node:path';
import * as hubData from '../../data/hub.js';
import { getAutomationSettings } from '../../data/automation-settings.js';
import { getGoogleBusinessConnection } from '../../data/client-analytics.js';
import { getPersistentDataDir } from '../../data/storage-path.js';
import { findProfileForSiteKey } from '../client-analytics-service.js';
import { googleMapsApiKey } from '../google-places-search.js';
import { requireSiteCredential } from '../site-credentials.js';
import { createDailySiteLimit } from './daily-site-limit.js';

export const GOOGLE_REVIEWS_DAILY_LIMIT = 300;
const PLACE_ID_RE = /^[A-Za-z0-9_-]{10,200}$/;
const FIELD_MASK = 'rating,userRatingCount,googleMapsUri,reviews.rating,reviews.text.text,reviews.authorAttribution.displayName,reviews.publishTime';
const MAX_REVIEWS = 5;
const TIMEOUT_MS = 8000;

function reviewsSwitch(settings) {
  const node = settings?.googleReviews;
  if (!node || node.enabled !== true || (node.paused && typeof node.paused === 'object')) return null;
  return { mode: node.mode === 'auto' ? 'auto' : 'shadow' };
}

function readSettings(getSettings) {
  try {
    return getSettings();
  } catch {
    return null;
  }
}

function hostOf(value) {
  return String(value ?? '').trim().replace(/^https?:\/\//i, '').split('/')[0].replace(/^www\./i, '').toLowerCase();
}

/** The site's Place ID: its Business Profile connection first, else the client data bank. '' when none. */
export function placeIdForSite(siteKey, { find = findProfileForSiteKey, connection = getGoogleBusinessConnection } = {}) {
  try {
    // A cleared domain must not inherit a client profile that has no website of its own.
    const site = hubData.getSiteByKey(siteKey);
    if (site && !hostOf(site.domain)) return '';
    const { profile } = find(siteKey);
    if (!profile) return '';
    const businessId = String(profile.businessId || profile.userId || '').trim();
    const fromGbp = businessId ? String(connection(businessId)?.placeId || '').trim() : '';
    const fromBank = String(profile.clientDataBank?.generalInfo?.googlePlaceId || '').trim();
    const id = fromGbp || fromBank;
    return PLACE_ID_RE.test(id) ? id : '';
  } catch {
    return '';
  }
}

/** The answer shape from a Places (New) place payload. The review text is copied into the answer only. */
export function mapPlace(payload) {
  const rating = Number(payload?.rating);
  const count = Number(payload?.userRatingCount);
  const reviews = (Array.isArray(payload?.reviews) ? payload.reviews : []).slice(0, MAX_REVIEWS).map((row) => ({
    rating: Number(row?.rating) || 0,
    text: String(row?.text?.text ?? row?.originalText?.text ?? '').slice(0, 2000),
    author: String(row?.authorAttribution?.displayName ?? '').slice(0, 120),
    publishedAt: String(row?.publishTime ?? '').slice(0, 40),
  }));
  const url = String(payload?.googleMapsUri ?? '');
  return {
    rating: Number.isFinite(rating) ? rating : null,
    count: Number.isFinite(count) ? count : 0,
    url: /^https:\/\//.test(url) ? url.slice(0, 500) : '',
    reviews,
  };
}

async function fetchPlace(placeId, apiKey, fetchImpl) {
  const response = await fetchImpl(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`, {
    method: 'GET',
    headers: { 'X-Goog-Api-Key': apiKey, 'X-Goog-FieldMask': FIELD_MASK },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error('places-status');
  return response.json();
}

export function register(app, {
  getSiteByKey = (key) => hubData.getSiteByKey(key),
  settings = getAutomationSettings,
  credentialAuth = null,
  now = () => Date.now(),
  limit = null,
  resolvePlace = placeIdForSite,
  fetchImpl = (...args) => globalThis.fetch(...args),
  env = process.env,
} = {}) {
  const auth = credentialAuth || requireSiteCredential({ getSiteByKey, policy: 'always' });
  const daily = limit || createDailySiteLimit({
    perDay: GOOGLE_REVIEWS_DAILY_LIMIT,
    now,
    file: join(getPersistentDataDir(), 'daily-limits', 'google-reviews.json'),
  });
  const gate = (req, res, next) => {
    if (!reviewsSwitch(readSettings(settings))) return res.status(404).json({ code: 'disabled' });
    return next();
  };
  const siteLimit = (req, res, next) => {
    const siteId = String(req.siteAuth?.site?.id || '');
    if (!siteId) return res.status(401).json({ message: 'Unknown site.' });
    const verdict = daily.take(siteId);
    if (!verdict.ok) {
      res.set('Retry-After', String(verdict.retryAfter));
      return res.status(429).json({ ok: false, code: 'rate_limited' });
    }
    return next();
  };
  app.get('/api/hub/google/reviews', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); }, gate, auth, siteLimit, async (req, res) => {
    const state = reviewsSwitch(readSettings(settings));
    if (!state) return res.status(404).json({ code: 'disabled' });
    res.set('Cache-Control', 'no-store');
    const notLive = (reason) => res.json({ ok: true, live: false, reason, mode: state.mode });
    const placeId = resolvePlace(String(req.siteAuth?.site?.site_key || req.get('x-site-key') || '').trim());
    if (!placeId) return notLive('no_place');
    const apiKey = googleMapsApiKey(env);
    if (!apiKey) return notLive('not_configured');
    try {
      const payload = await fetchPlace(placeId, apiKey, fetchImpl);
      return res.json({ ok: true, live: true, mode: state.mode, ...mapPlace(payload) });
    } catch {
      return notLive('unavailable');
    }
  });
}
