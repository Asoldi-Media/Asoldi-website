// Superadmin DNS check and warmup simulation for the email card.
// Registered through lib/routes/optional-routes.js. Read-only: no DNS write and no Brevo call.
import { readEmailSite } from '../../data/email-store.js';
import { emailStaffGuard } from '../email-admin-guard.js';
import { checkSenderDns, simulateWarmup } from '../email-dns-check.js';

function clean(value, max = 80) {
  return String(value ?? '').trim().slice(0, max);
}

function createDnsLimit({ limit = 10, windowMs = 60_000, now = () => Date.now() } = {}) {
  const hits = [];
  return function limitDns(_req, res, next) {
    const at = now();
    while (hits.length && at - hits[0] >= windowMs) hits.shift();
    if (hits.length >= limit) {
      res.set('Cache-Control', 'no-store').set('Retry-After', '60');
      res.status(429).json({ message: 'Too many DNS checks.' });
      return;
    }
    hits.push(at);
    next();
  };
}

/**
 * @param {import('express').Express} app
 * @param {{ adminAuth?: Function, salesAuth?: Function, dnsResolvers?: object, now?: () => number }} deps
 */
export function register(app, deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const guard = emailStaffGuard({ adminAuth: deps.adminAuth, salesAuth: deps.salesAuth });
  const limitDns = createDnsLimit({ now });

  app.post('/api/admin/email/dns-check', guard, limitDns, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const domain = body.domain == null || body.domain === '' ? 'asoldi.com' : body.domain;
    try {
      const result = await checkSenderDns({ domain, resolvers: deps.dnsResolvers });
      if (result.rejected) {
        res.status(400).json({ message: 'Bad domain.' });
        return;
      }
      res.json(result);
    } catch {
      if (!res.headersSent) res.status(500).json({ message: 'DNS check failed.' });
    }
  });

  app.get('/api/admin/email/warmup', guard, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const siteId = clean(req.query?.siteId, 80);
    if (!siteId) {
      res.json({ day: null, cap: null });
      return;
    }
    let row;
    try {
      row = readEmailSite(siteId);
    } catch {
      res.json({ day: null, cap: null });
      return;
    }
    const sender = row?.sender || {};
    if (sender.mode !== 'client-domain') {
      res.json({ day: null, cap: null });
      return;
    }
    const wanted = req.query?.wanted == null || req.query.wanted === '' ? 0 : Number(req.query.wanted);
    res.json(simulateWarmup({ startedAt: sender.warmupStartedAt, now: now(), wanted }));
  });
}
