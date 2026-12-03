// Client export routes. Registered through lib/routes/optional-routes.js.
//
// Client portal (clientAuth, a portal user with role 'client'):
//   POST /api/client/export                 build the export of the user's own client
//   POST /api/client/export/:clientId       the same, naming the client; 403 {code:'forbidden'} for any
//                                           client but the user's own
//     200 { ok:true, mode:'auto', link, expiresAt, counts }   the zip is stored behind one link, valid
//                                           7 days and usable once
//     200 { ok:true, mode:'shadow', counts }                  shadow: built and counted, nothing stored
// Link (no session; the token is the credential):
//   GET  /api/client/export/download/:token the zip; 404 unknown token, 410 {code:'used'|'expired'}
// Staff (adminAuth):
//   GET  /api/admin/cancellation-stops      the clients whose stops are in force and the CMS update skip list
//
// While the clientExport switch is off or paused the three client routes answer 404 {code:'disabled'}
// before any credential check and write nothing. The staff route answers 404 {code:'disabled'} while the
// lifecycle.cancellation switch is off, after the admin check (401 without credentials).
// The export data comes from deps.exportSources ({ site, cms, media }, see lib/export-jobs.js); without it a
// request answers 503 {code:'sources-unavailable'}.
import { effectiveSwitchMode, getAutomationSettings } from '../../data/automation-settings.js';
import { getPersistentDataDir } from '../../data/storage-path.js';
import { cmsUpdateSkipList, stopState } from '../cancellation-stops.js';
import { publicBaseUrl } from '../email-relay.js';
import { CANCELLATION_SWITCH } from '../delivery-lifecycle.js';
import { downloadClientExport, requestClientExport } from '../export-jobs.js';

function text(value, max = 200) {
  return String(value ?? '').trim().slice(0, max);
}

function noStore(res) {
  res.set('Cache-Control', 'no-store');
}

function exportMode(settings) {
  const node = settings?.clientExport;
  if (!node || node.enabled !== true) return '';
  if (node.paused && typeof node.paused === 'object') return '';
  return node.mode === 'auto' ? 'auto' : 'shadow';
}

function refuse(_req, res) {
  return res.status(401).json({ message: 'Unauthorized' });
}

export function register(app, deps = {}) {
  const clientAuth = deps.clientAuth || refuse;
  const adminAuth = deps.adminAuth || refuse;
  const sales = deps.sales;
  if (!sales) throw new Error('export-routes: deps.sales is required');
  const dataDir = () => (typeof deps.getDataDir === 'function' ? deps.getDataDir() : getPersistentDataDir());
  const readSettings = () => {
    try {
      return typeof deps.getSettings === 'function' ? deps.getSettings() : getAutomationSettings({ dataDir: dataDir() });
    } catch {
      return null;
    }
  };
  const clockNow = () => (typeof deps.now === 'function' ? deps.now() : Date.now());
  const sourcesOf = () => (typeof deps.exportSources === 'function' ? deps.exportSources() : deps.exportSources || null);

  const gate = (req, res, next) => {
    noStore(res);
    if (!exportMode(readSettings())) return res.status(404).json({ code: 'disabled' });
    return next();
  };

  // The sales client id behind the portal user: the profile the user is active on names its website build.
  async function ownClientId(user) {
    if (typeof deps.clientIdOfUser === 'function') return text(await deps.clientIdOfUser(user), 80);
    const portal = await import('../../data/client-portal.js');
    const profile = portal.getClientProfileByUserId(user.id);
    return text(profile?.websiteBuilder?.salesClientId, 80);
  }

  async function portalUser(req, res) {
    const userId = text(req.client?.userId);
    const findUser = typeof deps.getUserById === 'function' ? deps.getUserById : (await import('../../data/store.js')).getUserById;
    const user = userId ? await findUser(userId) : null;
    if (!user || user.role !== 'client') {
      res.status(401).json({ message: 'Unauthorized' });
      return null;
    }
    return user;
  }

  const requestExport = async (req, res) => {
    const mode = exportMode(readSettings());
    if (!mode) return res.status(404).json({ code: 'disabled' });
    const user = await portalUser(req, res);
    if (!user) return undefined;
    const own = await ownClientId(user);
    const named = text(req.params?.clientId, 80);
    if (!own || (named && named !== own)) return res.status(403).json({ ok: false, code: 'forbidden' });
    const client = sales.getSalesClientById(own);
    if (!client) return res.status(404).json({ ok: false, code: 'client-not-found' });
    if (client.progression?.contractSigned !== true) return res.status(403).json({ ok: false, code: 'no-contract' });
    // The link base is the hub's configured public URL, never the request's Host header (the client sets it, and it reads http behind the proxy).
    const base = text(deps.baseUrl, 300) || publicBaseUrl();
    const result = await requestClientExport({
      clientId: own,
      client,
      now: clockNow(),
      dataDir: dataDir(),
      sources: sourcesOf(),
      baseUrl: base,
      dryRun: mode !== 'auto',
    });
    if (!result.ok) return res.status(result.code === 'sources-unavailable' ? 503 : 400).json({ ok: false, code: result.code });
    if (mode !== 'auto') return res.json({ ok: true, mode, counts: result.counts });
    return res.json({ ok: true, mode, link: result.link, expiresAt: result.expiresAt, counts: result.counts });
  };

  app.post('/api/client/export', gate, clientAuth, requestExport);
  app.post('/api/client/export/:clientId', gate, clientAuth, requestExport);

  app.get('/api/client/export/download/:token', gate, (req, res) => {
    if (exportMode(readSettings()) !== 'auto') return res.status(404).json({ code: 'not-found' });
    const result = downloadClientExport(req.params.token, { now: clockNow(), dataDir: dataDir() });
    if (!result.ok) {
      const status = result.code === 'not-found' ? 404 : 410;
      return res.status(status).json({ ok: false, code: result.code });
    }
    res.set('Content-Type', 'application/zip');
    res.set('Content-Disposition', `attachment; filename="${result.filename}"`);
    return res.send(result.zip);
  });

  app.get('/api/admin/cancellation-stops', adminAuth, async (_req, res) => {
    noStore(res);
    const settings = readSettings();
    let off = true;
    try {
      off = effectiveSwitchMode(CANCELLATION_SWITCH, { settings }) === 'off';
    } catch {
      off = true;
    }
    if (off) return res.status(404).json({ code: 'disabled' });
    const now = clockNow();
    const clients = sales.getSalesClients();
    const stopped = clients
      .map((client) => ({ client, state: stopState(client, { now, settings }) }))
      .filter((row) => row.state.inForce)
      .map((row) => ({ clientId: row.client.id, serviceEndsAt: row.state.serviceEndsAt, deleteNotBefore: row.state.deleteNotBefore }));
    const skipList = await cmsUpdateSkipList({ clients, now, settings });
    return res.json({ ok: true, stopped, cmsUpdateSkipList: skipList });
  });
}
