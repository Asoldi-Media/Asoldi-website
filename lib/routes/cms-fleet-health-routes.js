// CMS fleet health routes (Superadmin). Registered through lib/routes/optional-routes.js.
//
//   GET /api/admin/cms-fleet/health           every monitored site: latest ping, flags, 24 h up-ratio
//   GET /api/admin/cms-fleet/health/:siteId   that site's history rows
//
// Both need the Superadmin token (401 without it). While cmsFleet.health is off or paused they
// answer 404 { code: 'disabled' } and write nothing. They only read.
import { getAutomationSettings } from '../../data/automation-settings.js';
import { fleetSettings, healthDetail, healthOverview } from '../cms-fleet-monitor.js';

function text(value, max = 200) {
  return String(value ?? '').trim().slice(0, max);
}

function healthOn(dataDir) {
  try {
    return fleetSettings(getAutomationSettings({ dataDir })).health === 'on';
  } catch {
    return false;
  }
}

function readOnly(handler) {
  return (req, res) => {
    try {
      handler(req, res);
    } catch (error) {
      res.status(500).json({ message: text(error?.message || error) || 'Failed' });
    }
  };
}

/**
 * @param {import('express').Express} app
 * @param {{ adminAuth: Function, hub: object, getDataDir?: () => string }} deps
 */
export function register(app, { adminAuth, hub, getDataDir = null } = {}) {
  const dataDir = () => (typeof getDataDir === 'function' ? getDataDir() : undefined);
  const open = (res) => {
    res.set('Cache-Control', 'no-store');
    if (!healthOn(dataDir())) {
      res.status(404).json({ code: 'disabled' });
      return false;
    }
    return true;
  };

  app.get('/api/admin/cms-fleet/health', adminAuth, readOnly((_req, res) => {
    if (!open(res)) return;
    res.json(healthOverview({ hub, dataDir: dataDir() }));
  }));

  app.get('/api/admin/cms-fleet/health/:siteId', adminAuth, readOnly((req, res) => {
    if (!open(res)) return;
    const detail = healthDetail({ hub, siteId: req.params.siteId, dataDir: dataDir() });
    if (!detail) return res.status(404).json({ message: 'Site not found' });
    res.json(detail);
  }));
}
