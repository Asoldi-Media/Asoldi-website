// Sales social proof. register(app, deps) is what lib/routes/optional-routes.js calls.
//
//   GET /api/admin/sales/social-proof
//
// Admin staff only (salesAuth, then isAdmin or role admin): 401 without staff credentials,
// 403 for any other staff role. The body is computeSocialProof: live sites, signed clients
// and consented rows from <dataDir>/testimonials.json. Rank stats are included only when
// deps.portfolioStats is set. The result is cached for one day on deps.cache (or the
// process cache). Nothing here is written.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getPersistentDataDir } from '../../data/storage-path.js';
import { computeSocialProof } from '../sales-social-proof.js';

const sharedCache = new Map();

function noStore(res) {
  res.set('Cache-Control', 'no-store');
}

function refuse(_req, res) {
  noStore(res);
  return res.status(401).json({ message: 'Unauthorized' });
}

function adminStaff(req, res, next) {
  const user = req.salesUser;
  if (user?.isAdmin === true || user?.role === 'admin') return next();
  noStore(res);
  return res.status(403).json({ message: 'Admin only.' });
}

export function readTestimonialsFile(dataDir) {
  try {
    const raw = JSON.parse(readFileSync(join(dataDir, 'testimonials.json'), 'utf8'));
    if (Array.isArray(raw)) return raw;
    if (raw && typeof raw === 'object' && Array.isArray(raw.testimonials)) return raw.testimonials;
    return [];
  } catch {
    return [];
  }
}

export function register(app, deps = {}) {
  const salesAuth = typeof deps.salesAuth === 'function' ? deps.salesAuth : refuse;
  const cache = deps.cache || sharedCache;
  const dataDir = () => (typeof deps.getDataDir === 'function' ? deps.getDataDir() : getPersistentDataDir());

  const clientsOf = () => (typeof deps.clients === 'function'
    ? deps.clients()
    : (typeof deps.sales?.getSalesClients === 'function' ? deps.sales.getSalesClients() : []));
  const sitesOf = () => (typeof deps.sites === 'function'
    ? deps.sites()
    : (typeof deps.hub?.getAllSites === 'function' ? deps.hub.getAllSites() : []));
  const testimonialsOf = () => (typeof deps.testimonials === 'function'
    ? deps.testimonials()
    : readTestimonialsFile(dataDir()));
  const portfolioOf = () => {
    if (typeof deps.portfolioStats === 'function') return deps.portfolioStats();
    if (deps.portfolioStats && typeof deps.portfolioStats === 'object') return deps.portfolioStats;
    return undefined;
  };

  app.get('/api/admin/sales/social-proof', salesAuth, adminStaff, (req, res) => {
    noStore(res);
    try {
      const input = {
        clients: clientsOf(),
        sites: sitesOf(),
        testimonials: testimonialsOf(),
        portfolioStats: portfolioOf(),
        cache,
      };
      if (typeof deps.now === 'function' || typeof deps.now === 'number') input.now = deps.now;
      return res.json(computeSocialProof(input));
    } catch {
      return res.status(500).json({ message: 'Failed' });
    }
  });
}
