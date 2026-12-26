// Presales check of a prospect's public pages. register(app, deps) is what
// lib/routes/optional-routes.js calls.
//
//   POST /api/admin/sales/presales-check   body { url }
//
// Admin staff only (salesAuth, then isAdmin or role admin): 401 without staff credentials,
// 403 for any other staff role. In safe mode nothing is fetched and the answer is
// { ok: false, reason: 'safe-mode' }. A staff user may run ten checks in ten minutes, one at
// a time (429 with Retry-After otherwise). The one request that leaves the hub goes through
// safeFetch; when the start page cannot be read the answer carries ungraded `reason` (for
// example 'robots-disallowed'). deps.runCheck replaces the check in tests. Nothing is stored and nothing runs at start-up.
import { isSafeModeActive } from '../safe-mode.js';
import { createCheckLimiter, normalizeProspectUrl, runPresalesCheck } from '../sales-presales-check.js';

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

function staffKey(user) {
  return String(user?.accountKey || user?.id || user?.username || user?.email || 'staff');
}

export function register(app, deps = {}) {
  const salesAuth = typeof deps.salesAuth === 'function' ? deps.salesAuth : refuse;
  const limiter = deps.limiter || createCheckLimiter();
  const safeMode = () => (typeof deps.safeMode === 'function' ? deps.safeMode() : (typeof deps.safeMode === 'boolean' ? deps.safeMode : isSafeModeActive()));
  const fetchImpl = typeof deps.fetchImpl === 'function' ? deps.fetchImpl : undefined;
  const runCheck = typeof deps.runCheck === 'function' ? deps.runCheck : runPresalesCheck;
  const clock = () => (typeof deps.now === 'function' ? deps.now() : Date.now());

  app.post('/api/admin/sales/presales-check', salesAuth, adminStaff, async (req, res) => {
    noStore(res);
    if (safeMode()) return res.json({ ok: false, reason: 'safe-mode' });
    const url = normalizeProspectUrl(req.body?.url);
    if (!url) return res.status(400).json({ message: 'Send a web address that starts with http or https.' });
    const slot = limiter.take(staffKey(req.salesUser), clock());
    if (!slot.ok) {
      res.set('Retry-After', String(slot.retryAfterSec));
      return res.status(429).json({ message: 'Wait a moment before the next check.' });
    }
    try {
      const result = await runCheck(url, fetchImpl ? { fetchImpl } : {});
      return res.json({ ok: true, ...result });
    } catch {
      return res.status(500).json({ message: 'Failed' });
    } finally {
      slot.release();
    }
  });
}
