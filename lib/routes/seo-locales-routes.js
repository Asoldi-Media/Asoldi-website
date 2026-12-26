// Staff preview of the language variants and hreflang sets for one site. Registered through
// lib/routes/optional-routes.js.
//
//   GET /api/admin/seo/locales?siteKey=<key>   { ok, configured, plans, hreflang }
//
// Read only. It reads the site's stored `locales` input (defaultLocale, locales, candidatesByLocale,
// pageMapByLocale, variants), shapes it with lib/seo-ops/locales.js and returns the result. The
// origin for the links comes from the site's own host. Nothing is fetched, sent or stored, no loop
// runs it, and no outbound call is made, so it answers in safe mode too. A site with no stored
// input gets configured: false and empty results. No writer for the `locales` field exists yet,
// so until one is added every site answers configured: false.
// The admin check runs first, so a caller who is not signed in gets 401 whether the switch is on
// or off. With a session the route answers 404 { code: 'disabled' } while seo.localePlans is off
// or paused, and 404 { code: 'unknown-site' } for a key the hub does not know.
// Nothing here is cached.
import * as hubData from '../../data/hub.js';
import { getAutomationSettings } from '../../data/automation-settings.js';
import { buildHreflangSets, buildLocalePlans } from '../seo-ops/locales.js';
import * as seoStore from '../seo-ops/store.js';

const KEY_RE = /^[A-Za-z0-9._:-]{1,80}$/;
const HOST_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;

function readSettings(getSettings) {
  try {
    return typeof getSettings === 'function' ? getSettings() : getSettings;
  } catch {
    return null;
  }
}

/** 'shadow' or 'auto' while the switch is on and not paused; null when it is off or paused. */
function localeMode(settings) {
  const node = settings?.seo?.localePlans;
  if (!node || typeof node !== 'object' || Array.isArray(node) || node.enabled !== true) return null;
  if (node.paused) return null;
  return node.mode === 'auto' ? 'auto' : 'shadow';
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

// Letters, digits, dots and hyphens only: this keeps userinfo, ports, backslashes, whitespace,
// brackets (IPv6) and percent escapes out before the host is converted.
const HOST_CHARS_RE = /^[\p{L}\p{N}.-]+$/u;

/** The ASCII (punycode) form of a stored host, or '' when it is not a plain host name. */
function asciiHost(raw) {
  const host = String(raw || '').trim().toLowerCase().replace(/^https?:\/\//, '').split(/[/?#]/)[0];
  if (!HOST_CHARS_RE.test(host)) return '';
  try {
    const converted = new URL(`https://${host}`).hostname;
    return HOST_RE.test(converted) ? converted : '';
  } catch {
    return '';
  }
}

/** The https origin of the site's own host, or '' when it has none that reads as a host name. */
function originOf(site) {
  const host = asciiHost(site?.canonicalHost || site?.domain);
  return host ? `https://${host}` : '';
}

export function register(app, {
  getSiteByKey = (key) => hubData.getSiteByKey(key),
  settings = getAutomationSettings,
  adminAuth = null,
  store = seoStore,
} = {}) {
  const admin = typeof adminAuth === 'function'
    ? adminAuth
    : (_req, res) => res.status(401).json({ message: 'Unauthorized' });
  const gate = (_req, res, next) => {
    if (!localeMode(readSettings(settings))) return res.status(404).json({ code: 'disabled' });
    return next();
  };

  app.get('/api/admin/seo/locales', admin, gate, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const siteKey = typeof req.query?.siteKey === 'string' ? req.query.siteKey.trim() : '';
    if (!KEY_RE.test(siteKey)) return res.status(400).json({ message: 'siteKey is required.' });
    try {
      const site = getSiteByKey(siteKey);
      if (!site) return res.status(404).json({ code: 'unknown-site' });
      // The stored document is keyed by the site's current key, which differs from an old alias.
      const current = typeof site.site_key === 'string' && KEY_RE.test(site.site_key) ? site.site_key : siteKey;
      const stored = store.readSite(current)?.locales;
      if (!isPlainObject(stored)) {
        return res.json({
          ok: true,
          configured: false,
          plans: { locales: {}, dropped: [], problems: [] },
          hreflang: { sets: [], problems: [] },
        });
      }
      const plans = buildLocalePlans({
        defaultLocale: stored.defaultLocale,
        locales: stored.locales,
        candidatesByLocale: stored.candidatesByLocale,
        pageMapByLocale: stored.pageMapByLocale,
      });
      const hreflang = buildHreflangSets({
        variants: stored.variants,
        defaultLocale: stored.defaultLocale,
        origin: originOf(site),
      });
      return res.json({ ok: true, configured: true, plans, hreflang });
    } catch {
      return res.status(500).json({ message: 'Could not build the language sets.' });
    }
  });
}
