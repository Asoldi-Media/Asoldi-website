// Delivery admin routes, batch 0 (automation settings, forward compatibility, test-client flag) and the delivery backfill.
// Registered from server.js with registerDeliveryRoutes(app, {...}) so server.js only gains an
// import and one call. Every route here is superadmin only (adminAuth = the admin role).
import {
  automationSettingsView,
  getAutomationSettings,
  saveAutomationSettings,
  salesClientLookup,
  invalidateAutomationSettingsCache,
} from '../../data/automation-settings.js';
import {
  createDeliverySnapshot,
  DELIVERY_SCHEMA_VERSION,
  isValidSnapshotId,
  listDeliverySnapshots,
  readStoredSchemaVersion,
  restoreDeliverySnapshot,
} from '../delivery-snapshots.js';
import {
  listBackfillReports,
  readBackfillReport,
  runDeliveryBackfill,
} from '../delivery-backfill.js';

function actorOf(req) {
  return String(req.admin?.username || req.admin?.email || 'admin').slice(0, 120);
}

function bodyOf(req) {
  return req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
}

/**
 * @param {import('express').Express} app
 * @param {{ adminAuth: Function, sales: object, hub: object, salesOffers?: object, getDataDir?: () => string }} deps
 */
export function registerDeliveryRoutes(app, { adminAuth, sales, hub, salesOffers = null, getDataDir = null }) {
  const dataDir = () => (typeof getDataDir === 'function' ? getDataDir() : undefined);

  // --- Automation settings
  app.get('/api/admin/automation-settings', adminAuth, (_req, res) => {
    res.set('Cache-Control', 'no-store');
    // Pilot ids are sales card ids; one read of the sales store per request (null: no check).
    const pilots = getAutomationSettings({ dataDir: dataDir() }).pilotClientIds;
    res.json(automationSettingsView({ dataDir: dataDir(), knownClient: salesClientLookup(sales, { pilots }) }));
  });

  // Body: a (partial) settings object, or {settings, reason}. Partial objects deep-merge, except the
  // per-mailbox maps and pauses, which replace as a whole. Changing inbox.mailboxes drops the map
  // entries of a mailbox that is no longer listed.
  app.put('/api/admin/automation-settings', adminAuth, (req, res) => {
    const body = bodyOf(req);
    const wrapped = body.settings && typeof body.settings === 'object' && !Array.isArray(body.settings);
    const patch = wrapped ? body.settings : body;
    const stored = getAutomationSettings({ dataDir: dataDir() }).pilotClientIds;
    const pilots = [...(Array.isArray(stored) ? stored : []), ...(Array.isArray(patch?.pilotClientIds) ? patch.pilotClientIds : [])];
    const knownClient = salesClientLookup(sales, { pilots });
    const result = saveAutomationSettings(patch, {
      dataDir: dataDir(),
      by: actorOf(req),
      reason: wrapped ? String(body.reason || '') : '',
      knownClient,
    });
    if (!result.ok) {
      const unknownPilots = result.errors.find((error) => error.code === 'pilot-unknown');
      if (unknownPilots) return res.status(422).json({ message: unknownPilots.message, errors: result.errors });
      return res.status(400).json({ message: 'Invalid automation settings.', errors: result.errors });
    }
    res.json({ ...automationSettingsView({ dataDir: dataDir(), knownClient }), changes: result.changes });
  });

  // --- Delivery snapshots (forward compatibility)
  app.get('/api/admin/system/delivery-snapshots', adminAuth, (_req, res) => {
    const schema = readStoredSchemaVersion({ dataDir: dataDir() });
    res.json({
      codeSchemaVersion: DELIVERY_SCHEMA_VERSION,
      storedSchemaVersion: schema.version,
      snapshots: listDeliverySnapshots({ dataDir: dataDir() }),
    });
  });

  app.post('/api/admin/system/delivery-snapshots', adminAuth, (req, res) => {
    const body = bodyOf(req);
    const snapshot = createDeliverySnapshot({
      dataDir: dataDir(),
      label: String(body.label || 'manual'),
      reason: String(body.reason || `manual snapshot by ${actorOf(req)}`),
    });
    const { dir: _dir, ...publicSnapshot } = snapshot;
    res.status(201).json(publicSnapshot);
  });

  // Dry run unless the body says {dryRun:false}.
  app.post('/api/admin/system/delivery-snapshots/:id/restore', adminAuth, (req, res) => {
    const id = String(req.params.id || '');
    if (!isValidSnapshotId(id)) return res.status(400).json({ message: 'Invalid snapshot id.' });
    const dryRun = bodyOf(req).dryRun !== false;
    const result = restoreDeliverySnapshot({ dataDir: dataDir(), id, dryRun, by: actorOf(req) });
    if (!result.ok) {
      return res.status(result.status || 500).json({ message: result.error, errors: result.errors || [], diff: result.diff || null });
    }
    if (!dryRun) {
      sales?.noteSalesStoreReplaced?.();
      salesOffers?.noteOffersStoreReplaced?.();
      invalidateAutomationSettingsCache();
      console.warn(`[delivery] snapshot ${id} restored by ${actorOf(req)}: ${result.restored.join(', ') || 'no files changed'}; previous state ${result.preRestoreSnapshotId}`);
    }
    res.json(result);
  });

  // --- Delivery backfill. Dry run unless the body says {dryRun:false}.
  app.get('/api/admin/system/delivery-backfill', adminAuth, (_req, res) => {
    res.set('Cache-Control', 'no-store');
    const reports = listBackfillReports({ dataDir: dataDir() });
    res.json({ reports, latest: reports[0] ? readBackfillReport(reports[0], { dataDir: dataDir() }) : null });
  });

  app.get('/api/admin/system/delivery-backfill/reports/:name', adminAuth, (req, res) => {
    const report = readBackfillReport(String(req.params.name || ''), { dataDir: dataDir() });
    if (!report) return res.status(404).json({ message: 'Report not found.' });
    res.json(report);
  });

  app.post('/api/admin/system/delivery-backfill', adminAuth, (req, res) => {
    const dryRun = bodyOf(req).dryRun !== false;
    const report = runDeliveryBackfill({ mode: dryRun ? 'dry-run' : 'apply', dataDir: dataDir(), by: actorOf(req) });
    if (!dryRun) {
      console.warn(`[delivery] backfill applied by ${actorOf(req)}: ${JSON.stringify(report.applied || {})}`);
    }
    res.json(report);
  });

  // --- Test-client flag. Sites use PUT /api/hub/sites/:id {isTest}.
  app.patch('/api/admin/sales/:id/test-flag', adminAuth, (req, res) => {
    const value = bodyOf(req).isTest;
    if (typeof value !== 'boolean') return res.status(400).json({ message: 'isTest must be true or false.' });
    const client = sales.setSalesTestFlag(String(req.params.id || ''), value);
    if (!client) return res.status(404).json({ message: 'Sales client not found.' });
    res.json({ id: client.id, isTest: client.isTest === true });
  });

  app.patch('/api/hub/sites/:id/test-flag', adminAuth, (req, res) => {
    const value = bodyOf(req).isTest;
    if (typeof value !== 'boolean') return res.status(400).json({ message: 'isTest must be true or false.' });
    const result = hub.updateSite(String(req.params.id || ''), { isTest: value });
    if (!result.ok) return res.status(404).json({ message: result.error });
    res.json({ id: result.site.id, isTest: result.site.isTest === true });
  });
}
