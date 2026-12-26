// Staff view of the live-site audit, and a staff-triggered audit of one site.
// Registered through lib/routes/optional-routes.js.
//
//   GET  /api/admin/seo/live-audit        the latest stored audit of each site
//   POST /api/admin/seo/live-audit/run    { siteKey } audits that one site now
//
// Admin routes check the session first, so a caller who is not signed in gets 401 whether the
// switch is on or off. With a session, both routes answer 404 { code: 'disabled' } while
// seo.liveAudit is off or paused. In safe mode the run route fetches nothing and answers
// { ok: false, reason: 'safe-mode' }, and for a site with a lifecycle stop it answers { ok: false, reason: 'lifecycle-stopped' }
// without fetching. A site audited earlier in the same month is not fetched again.
// Nothing here is cached.
import * as hubData from '../../data/hub.js';
import { getAutomationSettings } from '../../data/automation-settings.js';
import { isSafeModeActive } from '../safe-mode.js';
import { lifecycleStopReason } from '../seo-ops/job-gating.js';
import { liveAuditSwitchMode, loadLiveSites } from '../seo-ops/live-audit-loop.js';
import { runLiveAuditForSites } from '../seo-ops/live-audit.js';
import * as seoStore from '../seo-ops/store.js';

const LIST_MAX = 500;
const KEY_RE = /^[A-Za-z0-9._:-]{1,80}$/;

function readSettings(getSettings) {
  try {
    return typeof getSettings === 'function' ? getSettings() : getSettings;
  } catch {
    return null;
  }
}

function auditMode(settings) {
  const mode = liveAuditSwitchMode(settings, 'liveAudit');
  return mode === 'off' || mode === 'paused' ? null : mode;
}

function latestOf(doc) {
  const audit = doc?.liveAudit;
  if (!audit || Array.isArray(audit) || typeof audit !== 'object') return null;
  return {
    checkedAt: String(audit.checkedAt || ''),
    findings: Array.isArray(audit.findings) ? audit.findings : [],
    proposals: Array.isArray(audit.proposals) ? audit.proposals : [],
  };
}

export function register(app, {
  getSiteByKey = (key) => hubData.getSiteByKey(key),
  settings = getAutomationSettings,
  adminAuth = null,
  store = seoStore,
  fetchImpl = null,
  now = null,
  sleep = null,
} = {}) {
  const admin = typeof adminAuth === 'function'
    ? adminAuth
    : (_req, res) => res.status(401).json({ message: 'Unauthorized' });
  const gate = (_req, res, next) => {
    if (!auditMode(readSettings(settings))) return res.status(404).json({ code: 'disabled' });
    return next();
  };

  app.get('/api/admin/seo/live-audit', admin, gate, (_req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const sites = [];
      for (const siteKey of store.listSites().slice(0, LIST_MAX)) {
        const latest = latestOf(store.readSite(siteKey));
        if (latest) sites.push({ siteKey, ...latest });
      }
      return res.json({ mode: auditMode(readSettings(settings)), sites });
    } catch {
      return res.status(500).json({ message: 'Could not read the live audits.' });
    }
  });

  app.post('/api/admin/seo/live-audit/run', admin, gate, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const mode = auditMode(readSettings(settings));
    if (!mode) return res.status(404).json({ code: 'disabled' });
    if (isSafeModeActive()) return res.json({ ok: false, reason: 'safe-mode' });
    const siteKey = typeof req.body?.siteKey === 'string' ? req.body.siteKey.trim() : '';
    if (!KEY_RE.test(siteKey)) return res.status(400).json({ message: 'siteKey is required.' });
    try {
      const site = getSiteByKey(siteKey);
      if (!site) return res.status(404).json({ code: 'unknown-site' });
      const sites = loadLiveSites({ store, hubSites: [site], liveOnly: false });
      // A stored lifecycle stop holds this site as it holds the loop. The reply carries the stop reason:
      // 'lifecycle-stopped' or 'lifecycle-unreadable'.
      const stop = lifecycleStopReason(sites[0], 'live-audit');
      if (stop) return res.json({ ok: false, reason: stop });
      // Shadow records too, so the runner gets an open switch. The guards above already held the call.
      const open = { seo: { liveAudit: { enabled: true, mode: 'auto', paused: null } } };
      const out = await runLiveAuditForSites({ sites, settings: open, safeMode: false, fetchImpl, store, now: now ?? undefined, sleep: sleep ?? undefined });
      return res.json({ ok: true, mode, result: out?.results?.[0] || null });
    } catch {
      return res.status(500).json({ message: 'Could not run the live audit.' });
    }
  });
}
