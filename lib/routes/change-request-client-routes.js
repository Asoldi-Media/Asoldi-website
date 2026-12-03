// Client list of change requests. Closed while changeRequests is off or paused: 404 {code:'disabled'}
// and nothing is written. The list needs the site credential; a site key alone is not enough.
//
//   GET /api/hub/change-requests/mine
import { getAutomationSettings } from '../../data/automation-settings.js';
import { changeRequestsEnabled, listForClient } from '../change-requests.js';
import { siteCredentialState, siteCredentialStore } from '../site-credentials.js';

const STATUS_LABELS = Object.freeze({
  received: 'Mottatt',
  accepted: 'Godkjent',
  'in-progress': 'I arbeid',
  done: 'Ferdig',
  rejected: 'Avvist',
});

function text(value, max = 200) {
  return String(value ?? '').trim().slice(0, max);
}

function header(req, name) {
  const value = typeof req.get === 'function' ? req.get(name) : req.headers?.[name];
  return text(value, 300);
}

function fail(res, status, code, extra = {}) {
  res.set('Cache-Control', 'no-store');
  return res.status(status).json({ ok: false, code, ...extra });
}

function dataDirOf(getDataDir) {
  return typeof getDataDir === 'function' ? getDataDir() : undefined;
}

function switchOn(dataDir) {
  try {
    return changeRequestsEnabled(getAutomationSettings({ dataDir }));
  } catch {
    return false;
  }
}

function listLimit(raw) {
  if (raw === undefined || raw === null || raw === '') return 50;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 100) return null;
  return value;
}

function mineItem(record) {
  return {
    id: record.id,
    title: record.title,
    status: record.status,
    statusLabel: STATUS_LABELS[record.status] || '',
    createdAt: record.createdAt,
    dueAt: record.dueAt || '',
    doneAt: record.doneAt || '',
  };
}

function credentialMatchesOtherSite(store, siteId, credential) {
  if (!credential || typeof store?.list !== 'function' || typeof store?.state !== 'function') return false;
  let rows = [];
  try {
    rows = store.list() || [];
  } catch {
    return false;
  }
  for (const row of rows) {
    const id = row?.siteId || row?.id;
    if (!id || id === siteId) continue;
    try {
      if (store.state(id, credential) === 'valid') return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * @param {import('express').Express} app
 * @param {{ hub: { getSiteByKey: Function }, sales: { getSalesClientById: Function }, getDataDir?: Function, credentialStore?: object }} deps
 */
export function register(app, deps = {}) {
  const { hub, sales } = deps;
  if (typeof hub?.getSiteByKey !== 'function' || typeof sales?.getSalesClientById !== 'function') {
    throw new Error('change-request-client-routes: hub.getSiteByKey and sales.getSalesClientById are required');
  }
  const dir = () => dataDirOf(deps.getDataDir);
  const credentials = () => deps.credentialStore || siteCredentialStore();

  app.get('/api/hub/change-requests/mine', (req, res) => {
    if (!switchOn(dir())) return fail(res, 404, 'disabled');
    const siteKey = header(req, 'x-site-key');
    const credential = header(req, 'x-site-credential');
    if (!siteKey && !credential) return fail(res, 401, 'unauthorized');
    if (!siteKey) return fail(res, 401, 'unauthorized');
    const site = hub.getSiteByKey(siteKey);
    if (!site?.id) return fail(res, 404, 'unknown-site');
    const store = credentials();
    const state = siteCredentialState(req, site, { store, res });
    if (state === 'unavailable') return fail(res, 503, 'credential-store-unavailable');
    if (state !== 'valid') {
      if (credentialMatchesOtherSite(store, site.id, credential)) return fail(res, 403, 'forbidden');
      return fail(res, 401, 'unauthorized');
    }
    const clientId = text(site.planSource?.salesClientId || site.salesClientId, 80);
    const client = clientId ? sales.getSalesClientById(clientId) : null;
    if (!client?.id) return fail(res, 404, 'not-found');
    const limit = listLimit(req.query?.limit);
    if (limit === null) return fail(res, 400, 'bad-request', { field: 'limit' });
    const items = listForClient(client.id, { dataDir: dir() }).slice(0, limit).map(mineItem);
    res.set('Cache-Control', 'no-store');
    return res.json({ ok: true, items });
  });
}
