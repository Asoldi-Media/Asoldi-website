// Owner choice to leave payment test mode for one client. Registered through lib/routes/optional-routes.js.
//
// GET /api/admin/sales/:id/payments-live    the stored record (history included; no secrets)
// PUT /api/admin/sales/:id/payments-live    { live, reason }
//
// payments.live off or paused: 404 { code: 'disabled' } and nothing is written. That check happens
// after a missing credential has already answered 401, and before any other refusal.
// payments.live shadow: a PUT answers { ok, shadow, live } and writes an audit line only. The record
// is stored only while the switch is auto.
// No staff credentials: 401. A client portal token: 403. A developer who is not the owner
// (the admin role; the same split developmentAuth uses): 403. Each refusal writes nothing.
// A test client or a test site: 409 { code: 'test-site', reason } and nothing is written.
import { effectiveSwitchMode, getAutomationSettings } from '../../data/automation-settings.js';
import { getPersistentDataDir } from '../../data/storage-path.js';
import { appendDeliveryAudit } from '../delivery-audit.js';
import { readPaymentsLive, setPaymentsLive } from '../payments-live.js';
import { isTestClient, isTestSite } from '../test-clients.js';

const SWITCH = 'payments.live';
const TEST_SITE_REASON = 'A test client or a test site stays on test payments.';

function text(value, max = 200) {
  return String(value ?? '').trim().slice(0, max);
}

function bodyOf(req) {
  return req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
}

function noStore(res) {
  res.set('Cache-Control', 'no-store');
}

function fail(res, status, code, extra = {}) {
  noStore(res);
  const body = code === 'disabled' || code === 'test-site' ? { code, ...extra } : { ok: false, code, ...extra };
  res.status(status).json(body);
  return null;
}

function isOwner(user) {
  return Boolean(user && (user.isAdmin === true || text(user.role).toLowerCase() === 'admin'));
}

function isWebsiteClient(client) {
  const product = text(client?.product, 40).toLowerCase();
  return !product || product === 'asoldi';
}

function probe(auth, req) {
  if (typeof auth !== 'function') return Promise.resolve(false);
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (!done) {
        done = true;
        resolve(ok);
      }
    };
    const fake = {
      status() { return this; },
      json() { finish(false); return this; },
      set() { return this; },
      setHeader() { return this; },
      end() { finish(false); return this; },
      getHeader() { return undefined; },
    };
    try {
      const result = auth(req, fake, () => finish(true));
      if (result && typeof result.then === 'function') result.then(() => finish(false), () => finish(false));
      else finish(false);
    } catch {
      finish(false);
    }
  });
}

/**
 * @param {import('express').Express} app
 * @param {{ developmentAuth: Function, clientAuth: Function, sales: { getSalesClientById: Function }, hub?: object, getDataDir?: Function }} deps
 */
export function register(app, deps = {}) {
  const { developmentAuth, clientAuth, sales } = deps;
  if (typeof developmentAuth !== 'function' || typeof clientAuth !== 'function' || typeof sales?.getSalesClientById !== 'function') {
    throw new Error('payments-live-routes: developmentAuth, clientAuth and sales are required');
  }
  const dir = () => (typeof deps.getDataDir === 'function' ? deps.getDataDir() : getPersistentDataDir());
  const settingsOf = () => getAutomationSettings({ dataDir: dir() });
  const closed = () => {
    try {
      const mode = effectiveSwitchMode(SWITCH, { settings: settingsOf() });
      return mode === 'off' || mode === 'paused';
    } catch {
      return true;
    }
  };

  async function admit(req, res) {
    const staff = await probe(developmentAuth, req);
    const asClient = !staff && await probe(clientAuth, req) && req.client?.role === 'client';
    if (!staff && !asClient) return fail(res, 401, 'unauthorized');
    if (closed()) return fail(res, 404, 'disabled');
    if (asClient) return fail(res, 403, 'forbidden');
    if (!isOwner(req.developmentUser)) return fail(res, 403, 'forbidden');
    return req.developmentUser;
  }

  function clientOf(req, res) {
    const client = sales.getSalesClientById(text(req.params.id, 80));
    if (!client || !isWebsiteClient(client)) return fail(res, 404, 'not-found');
    return client;
  }

  // The hub site, when this client is linked to one, so a test site is refused even if the link copy omits the flag.
  function siteFor(client) {
    const hub = deps.hub;
    const link = client?.hubSite && typeof client.hubSite === 'object' ? client.hubSite : null;
    const id = text(link?.id, 80);
    if (id && typeof hub?.getSiteById === 'function') {
      const found = hub.getSiteById(id);
      if (found) return found;
    }
    const domain = text(client?.websiteDomain || link?.domain, 200).toLowerCase();
    const key = text(link?.siteKey || link?.site_key, 80);
    if (typeof hub?.getAllSites === 'function') {
      const found = (hub.getAllSites() || []).find((site) => (id && site?.id === id)
        || (key && (site?.site_key === key || site?.siteKey === key))
        || (domain && text(site?.domain, 200).toLowerCase() === domain));
      if (found) return found;
    }
    return client?.site || null;
  }

  function sendRecord(res, record) {
    noStore(res);
    return res.json({ ok: true, ...record });
  }

  function refusedTest(client) {
    const site = siteFor(client);
    return isTestClient(client) || isTestSite(site) || isTestSite(client?.hubSite) || isTestSite(client?.site);
  }

  const handle = (method) => (req, res) => {
    Promise.resolve(run(method, req, res)).catch((error) => {
      console.error('[payments-live]', error?.message || error);
      if (!res.headersSent) fail(res, 500, 'error');
    });
  };

  async function run(method, req, res) {
    const user = await admit(req, res);
    if (!user) return undefined;
    const client = clientOf(req, res);
    if (!client) return undefined;
    if (method === 'GET') return sendRecord(res, readPaymentsLive(client.id, { dataDir: dir() }));
    const body = bodyOf(req);
    if (typeof body.live !== 'boolean') return fail(res, 400, 'bad-live');
    if (refusedTest(client)) return fail(res, 409, 'test-site', { reason: TEST_SITE_REASON });
    const payMode = effectiveSwitchMode(SWITCH, { settings: settingsOf() });
    if (payMode !== 'auto') {
      appendDeliveryAudit({ kind: 'payments-live', clientId: client.id, code: 'shadow', live: body.live }, { dataDir: dir() });
      noStore(res);
      return res.status(200).json({ ok: true, shadow: true, live: body.live });
    }
    const result = setPaymentsLive(client.id, {
      live: body.live,
      reason: text(body.reason, 300),
      by: text(user.username || user.accountKey || 'owner', 120),
      now: Date.now(),
      client,
      site: siteFor(client),
      dataDir: dir(),
    });
    if (!result.ok) {
      if (result.code === 'test-site') return fail(res, 409, 'test-site', { reason: TEST_SITE_REASON });
      return fail(res, 400, result.code || 'error');
    }
    return sendRecord(res, result.record);
  }

  app.get('/api/admin/sales/:id/payments-live', handle('GET'));
  app.put('/api/admin/sales/:id/payments-live', handle('PUT'));
}
