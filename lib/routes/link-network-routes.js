// Partner links for a client site, and the superadmin status, kill switch and rebuild.
//
//   GET  /api/hub/sites/me/partner-links   site key + site credential
//   GET  /api/admin/link-network           superadmin status
//   POST /api/admin/link-network/kill      { killed: true|false }
//   POST /api/admin/link-network/rebuild   202 while a long probe pass runs; poll the GET
//
// While seo.linkNetwork is off or paused, the partner route answers 404 before checking the
// site credential. Admin routes check the session first, so a caller who is not signed in
// gets 401 whether the switch is on or off. With the switch on, a partner call without the
// right credential answers 401. The kill switch makes every read { enabled: false, links: [] }.
import * as hubData from '../../data/hub.js';
import { effectiveSwitchMode, getAutomationSettings } from '../../data/automation-settings.js';
import { isSafeModeActive } from '../safe-mode.js';
import { requireSiteCredential } from '../site-credentials.js';
import {
  blogSchedulerAllowSites,
  createNetworkStore,
  linkNetworkOverview,
  linkNetworkRebuildPending,
  loadNetworkMembers,
  partnerLinksFor,
  probeMemberTarget,
  readNetwork,
  rebuildMayBlock,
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
  probe = null,
} = {}) {
  const auth = credentialAuth || requireSiteCredential({ getSiteByKey, policy: 'always' });
  const admin = typeof adminAuth === 'function'
    ? adminAuth
    : (_req, res) => res.status(401).json({ message: 'Unauthorized' });
  const networkStore = () => store || createNetworkStore();
  let rebuildJob = null;
  let rebuildError = null;
  const noteRebuildError = (error) => {
    const code = String(error?.code || error?.message || 'error').slice(0, 200);
    rebuildError = { code, at: new Date().toISOString() };
    console.error('[link-network] rebuild failed:', code);
  };
  const applyRebuildError = (graph, body) => {
    if (!rebuildError) return;
    const builtAt = Date.parse(graph?.builtAt || '');
    const failedAt = Date.parse(rebuildError.at);
    if (Number.isFinite(builtAt) && Number.isFinite(failedAt) && builtAt > failedAt) {
      rebuildError = null;
      return;
    }
    body.error = rebuildError.code;
  };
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
      if (mode !== 'auto' || graph.killed === true || !allowed) return res.json({ enabled: false, links: [] });
      const listed = (graph.members || []).some((key) => String(key) === String(site.site_key));
      if (!listed) return res.json({ enabled: false, links: [] });
      return res.json(partnerLinksFor(site.site_key, {
        members: loadMembers(),
        graph,
        killed: false,
        allowed: true,
        mode,
      }));
    } catch {
      return res.json({ enabled: false, links: [] });
    }
  });

  app.get('/api/admin/link-network', admin, gate, (_req, res) => {
    res.set('Cache-Control', 'no-store');
    const mode = networkMode(readSettings(settings));
    if (!mode) return res.status(404).json({ code: 'disabled' });
    try {
      const graph = readNetwork(networkStore());
      const members = loadMembers();
      const body = linkNetworkOverview({ settings: readSettings(settings), graph, members });
      if (rebuildJob || linkNetworkRebuildPending(networkStore())) body.pending = true;
      applyRebuildError(graph, body);
      return res.json(body);
    } catch {
      return res.json({ enabled: false, killed: false, mode, builtAt: '', members: 0, edges: 0, links: [] });
    }
  });

  app.post('/api/admin/link-network/kill', admin, gate, async (req, res) => {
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

  app.post('/api/admin/link-network/rebuild', admin, gate, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const mode = networkMode(readSettings(settings));
    if (!mode) return res.status(404).json({ code: 'disabled' });
    if (isSafeModeActive()) return res.json({ ok: false, reason: 'safe-mode' });
    try {
      const kept = networkStore();
      const members = loadMembers();
      const probeFn = typeof probe === 'function' ? probe : probeMemberTarget;
      const overview = (graph) => linkNetworkOverview({ settings: readSettings(settings), graph, members });
      if (rebuildMayBlock(members) || linkNetworkRebuildPending(kept)) {
        if (!rebuildJob && !linkNetworkRebuildPending(kept)) {
          rebuildError = null;
          let run;
          run = rebuildStored(members, { store: kept, probe: probeFn })
            .catch((error) => noteRebuildError(error))
            .finally(() => { if (rebuildJob === run) rebuildJob = null; });
          rebuildJob = run;
        }
        const graph = readNetwork(kept);
        return res.status(202).json({ ok: true, pending: true, ...overview(graph) });
      }
      const graph = await rebuildStored(members, { store: kept, probe: probeFn });
      if (graph?.pending) {
        return res.status(202).json({ ok: true, pending: true, ...overview(readNetwork(kept)) });
      }
      rebuildError = null;
      return res.json({ ok: true, ...overview(graph) });
    } catch {
      return res.status(500).json({ message: 'Could not rebuild the link network.' });
    }
  });
}
