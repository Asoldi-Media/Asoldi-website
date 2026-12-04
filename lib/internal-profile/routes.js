// Admin-only internal profile. Not mounted on the sales client JSON.
import { loadInternalProfile } from './index.js';
import { saveInternalProfilePatch as writeInternalProfilePatch } from './store.js';

/**
 * GET and PATCH /api/admin/sales/:id/internal-profile.
 * salesAuth runs first; a non-admin gets 403; an unknown client gets 404.
 */
export function registerInternalProfileRoutes(app, { salesAuth, sales, getDataDir } = {}) {
  if (typeof salesAuth !== 'function' || typeof sales?.getSalesClientById !== 'function') {
    throw new Error('internal-profile routes: missing salesAuth or sales');
  }
  const dataDir = () => (typeof getDataDir === 'function' ? getDataDir() : undefined);

  const open = (req, res) => {
    if (!req.salesUser?.isAdmin) {
      res.status(403).json({ message: 'Only admin can open the internal profile.' });
      return null;
    }
    const client = sales.getSalesClientById(req.params.id);
    if (!client) {
      res.status(404).json({ message: 'Sales client not found.' });
      return null;
    }
    return client;
  };

  app.get('/api/admin/sales/:id/internal-profile', salesAuth, (req, res) => {
    const client = open(req, res);
    if (!client) return;
    try {
      res.json(loadInternalProfile(client, { dataDir: dataDir() }));
    } catch (error) {
      res.status(error.status || 500).json({ message: error.message || 'Failed to load the internal profile.' });
    }
  });

  app.patch('/api/admin/sales/:id/internal-profile', salesAuth, (req, res) => {
    const client = open(req, res);
    if (!client) return;
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    try {
      const by = textBy(req);
      writeInternalProfilePatch(client.id, { path: body.path, value: body.value }, { by, dataDir: dataDir() });
      res.json(loadInternalProfile(client, { dataDir: dataDir() }));
    } catch (error) {
      if (error?.code === 'bad-profile-path' || error?.code === 'bad-client-id' || error?.code === 'bad-value') {
        res.status(400).json({ message: error.message, code: error.code });
        return;
      }
      res.status(error.status || 500).json({ message: error.message || 'Failed to update the internal profile.' });
    }
  });
}

function textBy(req) {
  const user = req.salesUser || {};
  return String(user.username || user.accountKey || user.id || 'admin').slice(0, 120);
}
