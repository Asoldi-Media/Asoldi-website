// Partner links for a client site, and the superadmin status, kill switch and rebuild.
//
//   GET  /api/hub/sites/me/partner-links   site key + site credential
//   GET  /api/admin/link-network           superadmin status
//   POST /api/admin/link-network/kill      { killed: true|false }
//   POST /api/admin/link-network/rebuild
//
// While seo.linkNetwork is off or paused every route answers 404 before any credential check.
// With the switch on, a call without the right credential answers 401. The kill switch makes
// every read { enabled: false, links: [] }.
import * as hubData from '../../data/hub.js';
import { effectiveSwitchMode, getAutomationSettings } from '../../data/automation-settings.js';
import { requireSiteCredential } from '../site-credentials.js';
import {
  blogSchedulerAllowSites,
  createNetworkStore,
  linkNetworkOverview,
  loadNetworkMembers,
  partnerLinksFor,
  readNetwork,
  rebuildStored,
  setNetworkKilled,
} from '../seo-ops/link-network.js';

function readSettings(getSettings) {
  try {
    return typeof getSettings === 'function' ? getSettings() : getSettings;
  } catch {
    return null;
  }
}

function networkMode(settings) {
  try {
    const mode = effectiveSwitchMode('seo.linkNetwork', { settings });
    if (!mode || mode === 'off' || mode === 'paused') return null;
    return mode;
  } catch {
    return null;
  }
}

export function register(app, {
  getSiteByKey = (key) => hubData.getSiteByKey(key),
  settings = getAutomationSettings,
  credentialAuth = null,
  adminAuth = null,
  loadMembers = () => loadNetworkMembers(),
  store = null,
} = {}) {
  const auth = credentialAuth || requireSiteCredential({ getSiteByKey, policy: 'always' });
  const admin = typeof adminAuth === 'function'
    ? adminAuth
    : (_req, res) => res.status(401).json({ message: 'Unauthorized' });
  const networkStore = () => store || createNetworkStore();
  const gate = (req, res, next) => {
    if (!networkMode(readSettings(settings))) return res.status(404).json({ code: 'disabled' });
    return next();
  };

  app.get('/api/hub/sites/me/partner-links', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  }, gate, auth, (req, res) => {
    const mode = networkMode(readSettings(settings));
    if (!mode) return res.status(404).json({ code: 'disabled' });
    const site = req.siteAuth?.site;
    if (!site?.site_key) return res.status(401).json({ message: 'Unauthorized' });
    try {
      const kept = networkStore();
      const graph = readNetwork(kept);
      const seoSettings = kept.readSettings();
      const allowed = blogSchedulerAllowSites(seoSettings).includes(String(site.site_key));
      return res.json(partnerLinksFor(site.site_key, {
        members: loadMembers(),
        graph,
        killed: graph.killed === true,
        allowed,
        mode,
      }));
    } catch {
      return res.json({ enabled: false, links: [] });
    }
  });

  app.get('/api/admin/link-network', gate, admin, (_req, res) => {
    res.set('Cache-Control', 'no-store');
    const mode = networkMode(readSettings(settings));
    if (!mode) return res.status(404).json({ code: 'disabled' });
    try {
      const graph = readNetwork(networkStore());
      const members = loadMembers();
      return res.json(linkNetworkOverview({ settings: readSettings(settings), graph, members }));
    } catch {
      return res.json({ enabled: false, killed: false, mode, builtAt: '', members: 0, edges: 0, links: [] });
    }
  });

  app.post('/api/admin/link-network/kill', gate, admin, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const mode = networkMode(readSettings(settings));
    if (!mode) return res.status(404).json({ code: 'disabled' });
    if (typeof req.body?.killed !== 'boolean') return res.status(400).json({ message: 'Send killed: true or false.' });
    try {
      const kept = networkStore();
      const who = req.admin?.username || req.admin?.email || '';
      const graph = await setNetworkKilled(req.body.killed, { store: kept, by: who, at: new Date().toISOString() });
      const members = loadMembers();
      return res.json(linkNetworkOverview({ settings: readSettings(settings), graph, members }));
    } catch {
      return res.status(500).json({ message: 'Could not update the kill switch.' });
    }
  });

  app.post('/api/admin/link-network/rebuild', gate, admin, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const mode = networkMode(readSettings(settings));
    if (!mode) return res.status(404).json({ code: 'disabled' });
    try {
      const kept = networkStore();
      const members = loadMembers();
      const graph = await rebuildStored(members, { store: kept });
      return res.json({ ok: true, ...linkNetworkOverview({ settings: readSettings(settings), graph, members }) });
    } catch {
      return res.status(500).json({ message: 'Could not rebuild the link network.' });
    }
  });
}
