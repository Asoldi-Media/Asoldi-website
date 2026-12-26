// Staff trigger for the search index ping of one site. Registered through lib/routes/optional-routes.js.
//
//   POST /api/admin/seo/indexnow    { siteKey, urls?, key? }
//
// Nothing publishes through here and nothing calls it on its own: no timer, nothing at boot, and the
// publish path is not changed. Staff (or a later publish hook) calls it after a site went live.
// The admin check runs first, so a caller who is not signed in gets 401 whether the switch is on or
// off. With a session the route answers 404 { code: 'disabled' } while seo.indexNow is off or paused,
// and 404 { code: 'unknown-site' } for a key the hub does not know. In safe mode it sends and records
// nothing and answers { ok: false, reason: 'safe-mode' }. Shadow records what would be sent and makes
// no call; live sends once to the fixed list of search hosts (lib/seo-ops/indexnow-send.js).
// The stored record holds no key value, and only a call that got an answer is added to the history.
// The host always comes from the site record. The body never names a host or an endpoint.
// Nothing here is cached. Two staff clicks in a row make one call: the hold is the stored claim in
// lib/seo-ops/indexnow-send.js, not memory in this server.
import * as hubData from '../../data/hub.js';
import { getAutomationSettings } from '../../data/automation-settings.js';
import { isSafeModeActive } from '../safe-mode.js';
import { indexNowSwitchMode, submitIndexNow } from '../seo-ops/indexnow-send.js';
import * as seoStore from '../seo-ops/store.js';

const KEY_RE = /^[A-Za-z0-9._:-]{1,80}$/;
const MAX_URLS = 10_000;

function readSettings(getSettings) {
  try {
    return typeof getSettings === 'function' ? getSettings() : getSettings;
  } catch {
    return null;
  }
}

function activeMode(settings) {
  const mode = indexNowSwitchMode(settings);
  return mode === 'off' || mode === 'paused' ? null : mode;
}

export function register(app, {
  getSiteByKey = (key) => hubData.getSiteByKey(key),
  settings = getAutomationSettings,
  adminAuth = null,
  store = seoStore,
  fetchFn = null,
  lookup = undefined,
  transport = undefined,
  now = null,
} = {}) {
  const admin = typeof adminAuth === 'function'
    ? adminAuth
    : (_req, res) => res.status(401).json({ message: 'Unauthorized' });
  const gate = (_req, res, next) => {
    if (!activeMode(readSettings(settings))) return res.status(404).json({ code: 'disabled' });
    return next();
  };
  app.post('/api/admin/seo/indexnow', admin, gate, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const current = readSettings(settings);
    if (!activeMode(current)) return res.status(404).json({ code: 'disabled' });
    if (isSafeModeActive()) return res.json({ ok: false, reason: 'safe-mode' });
    const siteKey = typeof req.body?.siteKey === 'string' ? req.body.siteKey.trim() : '';
    if (!KEY_RE.test(siteKey)) return res.status(400).json({ message: 'siteKey is required.' });
    const urls = req.body?.urls;
    if (urls !== undefined && (!Array.isArray(urls) || urls.length > MAX_URLS || urls.some((row) => typeof row !== 'string'))) {
      return res.status(400).json({ message: 'urls must be a list of text.' });
    }
    try {
      const site = getSiteByKey(siteKey);
      if (!site) return res.status(404).json({ code: 'unknown-site' });
      // The stored document is keyed by the site's current key, which differs from an old alias.
      const storeKey = typeof site.site_key === 'string' && KEY_RE.test(site.site_key) ? site.site_key : siteKey;
      const out = await submitIndexNow({
        site,
        siteKey: storeKey,
        key: typeof req.body?.key === 'string' ? req.body.key.trim() : '',
        urls,
        settings: current,
        safeMode: isSafeModeActive(),
        store,
        fetchFn,
        lookup,
        transport,
        now: now ?? undefined,
      });
      return res.json(out);
    } catch {
      return res.status(500).json({ message: 'Could not send the index ping.' });
    }
  });
}
