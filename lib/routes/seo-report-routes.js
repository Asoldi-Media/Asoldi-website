// Staff preview of the rank report for one site. Registered through lib/routes/optional-routes.js.
//
//   GET /api/admin/seo/report?siteKey=<key>   { ok, due, block, text }
//
// Read only. It builds the search block and the notice from the ranks already stored for the
// site and returns them. Nothing is sent, nothing is stored, no loop runs it, and no outbound
// call is made, so it answers in safe mode too.
// The admin check runs first, so a caller who is not signed in gets 401 whether the switch is on
// or off. With a session the route answers 404 { code: 'disabled' } while seo.reportBuilder is
// off or paused, and 404 { code: 'unknown-site' } for a key the hub does not know.
// Nothing here is cached.
import * as hubData from '../../data/hub.js';
import { getAutomationSettings } from '../../data/automation-settings.js';
import { buildSeoBlock, renderReportText, reportDue } from '../seo-ops/report-builder.js';
import * as seoStore from '../seo-ops/store.js';

const KEY_RE = /^[A-Za-z0-9._:-]{1,80}$/;

function readSettings(getSettings) {
  try {
    return typeof getSettings === 'function' ? getSettings() : getSettings;
  } catch {
    return null;
  }
}

/** 'shadow' or 'auto' while the switch is on and not paused; null when it is off or paused. */
function reportMode(settings) {
  const node = settings?.seo?.reportBuilder;
  if (!node || typeof node !== 'object' || Array.isArray(node) || node.enabled !== true) return null;
  if (node.paused) return null;
  return node.mode === 'auto' ? 'auto' : 'shadow';
}

function lastReportAt(doc) {
  const rows = Array.isArray(doc?.reports) ? doc.reports : [];
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    const at = row && typeof row === 'object' ? (row.generatedAt || row.sentAt) : null;
    if (at) return at;
  }
  return undefined;
}

function clockOf(now) {
  const value = typeof now === 'function' ? now() : now;
  return value ?? Date.now();
}

export function register(app, {
  getSiteByKey = (key) => hubData.getSiteByKey(key),
  settings = getAutomationSettings,
  adminAuth = null,
  store = seoStore,
  now = null,
} = {}) {
  const admin = typeof adminAuth === 'function'
    ? adminAuth
    : (_req, res) => res.status(401).json({ message: 'Unauthorized' });
  const gate = (_req, res, next) => {
    if (!reportMode(readSettings(settings))) return res.status(404).json({ code: 'disabled' });
    return next();
  };

  app.get('/api/admin/seo/report', admin, gate, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const siteKey = typeof req.query?.siteKey === 'string' ? req.query.siteKey.trim() : '';
    if (!KEY_RE.test(siteKey)) return res.status(400).json({ message: 'siteKey is required.' });
    try {
      const site = getSiteByKey(siteKey);
      if (!site) return res.status(404).json({ code: 'unknown-site' });
      const at = clockOf(now);
      // The stored document is keyed by the site's current key, which differs from an old alias.
      const current = typeof site.site_key === 'string' && KEY_RE.test(site.site_key) ? site.site_key : siteKey;
      const siteDoc = store.readSite(current);
      const due = reportDue({ plan: site.websitePlan, lastReportAt: lastReportAt(siteDoc), now: at }).due;
      const block = buildSeoBlock({ siteDoc, now: at });
      const { text } = renderReportText(block, { siteName: site.name || site.businessName || siteKey });
      return res.json({ ok: true, due, block, text });
    } catch {
      return res.status(500).json({ message: 'Could not build the report.' });
    }
  });
}
