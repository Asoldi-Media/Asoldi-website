// Client export routes and jobs (lib/routes/export-routes.js, lib/export-jobs.js) with a synthetic shop:
// 404 disabled while off, 401 without the client token, 403 for another client, one link that works once and
// for 7 days, the zip holds only the client's data and no server code, the export folder is emptied by the
// first download or the expiry (stub clock) and registered with its retention rule, and the staff view.
//
// node --test scripts/export-routes.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import AdmZip from 'adm-zip';

const DATA_DIR = mkdtempSync(join(tmpdir(), 'asoldi-export-routes-'));
process.env.APP_DATA_DIR = DATA_DIR;
delete process.env.DATA_DIR;
test.after(() => rmSync(DATA_DIR, { recursive: true, force: true }));

const exportRoutes = await import('../lib/routes/export-routes.js');
const jobs = await import('../lib/export-jobs.js');
const personalData = await import('../lib/personal-data.js');
const { verifyExportPackage } = await import('../lib/export-package.js');
const { syntheticShop, FIXTURE_CLIENT, OTHER_CLIENT } = await import('./fixtures/export-package-shop.mjs');

const DAY = 24 * 60 * 60 * 1000;
let clock = Date.parse('2026-11-21T12:00:00Z');
let settings = { clientExport: { enabled: false, mode: 'auto', paused: null }, lifecycle: { cancellation: { enabled: false, mode: 'auto', paused: null } } };
const CLIENTS = {
  [FIXTURE_CLIENT]: { id: FIXTURE_CLIENT, progression: { contractSigned: true }, businessName: 'Testbutikken AS' },
  [OTHER_CLIENT]: { id: OTHER_CLIENT, progression: { contractSigned: true }, businessName: 'Annen Butikk AS' },
};
const USERS = { 'u-a': FIXTURE_CLIENT, 'u-b': OTHER_CLIENT };
const shop = syntheticShop();
const sources = {
  site: async () => [...shop.site, shop.plantedServerFile],
  cms: async () => shop.cms,
  media: async () => shop.media,
};

async function boot(extra = {}) {
  const app = express();
  app.use(express.json());
  exportRoutes.register(app, {
    clientAuth: (req, res, next) => {
      const user = req.headers['x-test-user'];
      if (!user) return res.status(401).json({ message: 'Unauthorized' });
      req.client = { userId: user, role: 'client' };
      return next();
    },
    adminAuth: (req, res, next) => (req.headers['x-test-admin'] ? next() : res.status(401).json({ message: 'Unauthorized' })),
    sales: { getSalesClientById: (id) => CLIENTS[id] || null, getSalesClients: () => Object.values(CLIENTS) },
    getUserById: async (id) => (USERS[id] ? { id, role: 'client' } : null),
    clientIdOfUser: (user) => USERS[user.id] || '',
    getDataDir: () => DATA_DIR,
    getSettings: () => settings,
    now: () => clock,
    baseUrl: 'https://hub.example.test',
    exportSources: () => sources,
    ...extra,
  });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise((r) => server.close(r)) };
}
async function call(base, method, path, headers = {}) {
  const res = await fetch(`${base}${path}`, { method, headers });
  const buf = Buffer.from(await res.arrayBuffer());
  let json = null;
  try { json = JSON.parse(buf.toString('utf8')); } catch { json = null; }
  return { status: res.status, json, buf, type: res.headers.get('content-type') };
}
const exportFiles = () => (existsSync(join(DATA_DIR, 'client-exports')) ? readdirSync(join(DATA_DIR, 'client-exports')).filter((f) => f.endsWith('.zip')) : []);
const tokenOf = (link) => link.split('/').pop();

test('switch off: every client route answers 404 disabled before any credential check and nothing is written', async () => {
  settings.clientExport.enabled = false;
  const hub = await boot();
  try {
    for (const [method, path] of [['POST', '/api/client/export'], ['POST', `/api/client/export/${FIXTURE_CLIENT}`], ['GET', `/api/client/export/download/${'a'.repeat(43)}`]]) {
      const res = await call(hub.base, method, path);
      assert.equal(res.status, 404, path);
      assert.equal(res.json.code, 'disabled');
    }
    const authed = await call(hub.base, 'POST', '/api/client/export', { 'x-test-user': 'u-a' });
    assert.equal(authed.status, 404);
    assert.equal(existsSync(join(DATA_DIR, 'client-exports')), false);
    settings.clientExport.paused = { reason: 'test' };
    settings.clientExport.enabled = true;
    assert.equal((await call(hub.base, 'POST', '/api/client/export', { 'x-test-user': 'u-a' })).status, 404, 'paused counts as off');
    settings.clientExport.paused = null;
  } finally { await hub.close(); }
});

test('401 without the client token, 403 for another client, 200 with a link for the own client', async () => {
  settings.clientExport.enabled = true;
  const hub = await boot();
  try {
    assert.equal((await call(hub.base, 'POST', '/api/client/export')).status, 401);
    const other = await call(hub.base, 'POST', `/api/client/export/${OTHER_CLIENT}`, { 'x-test-user': 'u-a' });
    assert.equal(other.status, 403);
    assert.equal(other.json.code, 'forbidden');
    assert.equal(exportFiles().length, 0, 'a refused request builds nothing');
    const unknownUser = await call(hub.base, 'POST', '/api/client/export', { 'x-test-user': 'u-zz' });
    assert.equal(unknownUser.status, 401);
    const own = await call(hub.base, 'POST', '/api/client/export', { 'x-test-user': 'u-a' });
    assert.equal(own.status, 200);
    assert.match(own.json.link, /^https:\/\/hub\.example\.test\/api\/client\/export\/download\/[A-Za-z0-9_-]{43}$/);
    assert.equal(own.json.expiresAt, new Date(clock + 7 * DAY).toISOString());
    assert.equal(own.json.counts.products, 2);
    assert.equal(exportFiles().length, 1);
  } finally { await hub.close(); jobs.purgeClientExports({ now: clock + 40 * DAY, dataDir: DATA_DIR }); }
});

test('the link works once: the zip holds only the client\'s data, no server code; a second use fails and the folder is empty', async () => {
  const hub = await boot();
  try {
    const own = await call(hub.base, 'POST', `/api/client/export/${FIXTURE_CLIENT}`, { 'x-test-user': 'u-a' });
    assert.equal(own.status, 200);
    assert.equal(exportFiles().length, 1, 'denominator: one file before the download');
    const path = new URL(own.json.link).pathname;
    const first = await call(hub.base, 'GET', path);
    assert.equal(first.status, 200);
    assert.equal(first.type, 'application/zip');
    const zip = new AdmZip(first.buf);
    const names = zip.getEntries().map((e) => e.entryName);
    assert.ok(names.includes('data/customers.csv') && names.includes('manifest.json') && names.includes('site/index.html') && names.includes('media/logo.png'));
    assert.equal(names.filter((n) => /(^|\/)server\//.test(n)).length, 0, 'no CMS server file');
    const manifest = JSON.parse(zip.readAsText('manifest.json'));
    assert.deepEqual(manifest.refused, ['site/server/capabilities.js']);
    assert.equal(verifyExportPackage(first.buf, manifest).ok, true);
    const everything = zip.getEntries().map((e) => e.getData().toString('utf8')).join('\n');
    assert.equal(everything.split('other@example.com').length - 1, 0, 'the other client\'s record is found 0 times');
    assert.match(zip.readAsText('data/customers.csv'), /consentSource,consentTextShown,consentTime,doubleOptInState/);
    assert.equal(exportFiles().length, 0, 'the first download deleted the file');
    const second = await call(hub.base, 'GET', path);
    assert.equal(second.status, 410);
    assert.equal(second.json.code, 'used');
    const unknown = await call(hub.base, 'GET', `/api/client/export/download/${'b'.repeat(43)}`);
    assert.equal(unknown.status, 404);
    assert.equal((await call(hub.base, 'GET', '/api/client/export/download/not-a-token')).status, 404);
  } finally { await hub.close(); }
});

test('the link fails after 7 days (stub clock) and the expired file is deleted; an unused zip is purged at the expiry', async () => {
  const hub = await boot();
  try {
    const a = await call(hub.base, 'POST', '/api/client/export', { 'x-test-user': 'u-a' });
    const pathA = new URL(a.json.link).pathname;
    clock += 7 * DAY - 1000;
    assert.equal(exportFiles().length, 1);
    clock += 2000;
    const late = await call(hub.base, 'GET', pathA);
    assert.equal(late.status, 410);
    assert.equal(late.json.code, 'expired');
    assert.equal(exportFiles().length, 0);
    // An unused zip is removed by the purge at the expiry.
    const b = await call(hub.base, 'POST', '/api/client/export', { 'x-test-user': 'u-a' });
    assert.equal(exportFiles().length, 1);
    clock += 7 * DAY + 1000;
    assert.deepEqual(jobs.purgeClientExports({ now: clock, dataDir: DATA_DIR }), { removed: 2 });
    assert.equal(exportFiles().length, 0);
    assert.ok(b.json.ok);
  } finally { await hub.close(); }
});

test('the job log holds no customer data and no token; a new request replaces the unused earlier zip', async () => {
  const hub = await boot();
  try {
    const first = await call(hub.base, 'POST', '/api/client/export', { 'x-test-user': 'u-a' });
    const second = await call(hub.base, 'POST', '/api/client/export', { 'x-test-user': 'u-a' });
    assert.equal(exportFiles().length, 1, 'one live link per client');
    assert.equal((await call(hub.base, 'GET', new URL(first.json.link).pathname)).status, 404, 'the replaced link is gone');
    const log = readFileSync(join(DATA_DIR, 'client-exports', 'index.json'), 'utf8');
    for (const secret of ['kari@example.com', 'Kari', 'Testbutikken', tokenOf(second.json.link), 'Jeg vil motta']) assert.equal(log.includes(secret), false, secret);
    assert.deepEqual(jobs.exportJobsFor(FIXTURE_CLIENT, { dataDir: DATA_DIR }).map((j) => Object.keys(j).sort()).pop(), ['bytes', 'clientId', 'counts', 'createdAt', 'expiresAt', 'id', 'usedAt']);
  } finally { await hub.close(); }
});

test('shadow builds and counts but stores nothing; missing sources answer 503', async () => {
  settings.clientExport.mode = 'shadow';
  jobs.purgeClientExports({ now: clock + 40 * DAY, dataDir: DATA_DIR });
  const before = exportFiles().length;
  const hub = await boot();
  try {
    const res = await call(hub.base, 'POST', '/api/client/export', { 'x-test-user': 'u-a' });
    assert.equal(res.status, 200);
    assert.equal(res.json.mode, 'shadow');
    assert.equal(res.json.link, undefined);
    assert.equal(res.json.counts.customers, 2);
    assert.equal(exportFiles().length, before);
  } finally { await hub.close(); }
  settings.clientExport.mode = 'auto';
  const bare = await boot({ exportSources: () => null });
  try {
    const res = await call(bare.base, 'POST', '/api/client/export', { 'x-test-user': 'u-a' });
    assert.equal(res.status, 503);
    assert.equal(res.json.code, 'sources-unavailable');
  } finally { await bare.close(); }
});

test('the export folder is registered with a retention rule and the erase path removes the client\'s zips and rows', async () => {
  const stores = await personalData.loadStoreModules();
  const store = stores.find((row) => row.id === 'client-exports');
  assert.ok(store, 'registered');
  assert.ok(personalData.retentionText('client-exports').length > 40);
  assert.match(personalData.retentionText('client-exports'), /7 dager/);
  const made = await jobs.requestClientExport({ clientId: FIXTURE_CLIENT, client: CLIENTS[FIXTURE_CLIENT], now: clock, dataDir: DATA_DIR, sources, baseUrl: 'https://hub.example.test' });
  assert.ok(made.ok);
  assert.equal(exportFiles().length, 1);
  const plan = store.erase(FIXTURE_CLIENT, { dataDir: DATA_DIR, dryRun: true });
  assert.equal(plan.action, 'delete');
  assert.equal(exportFiles().length, 1, 'a dry run deletes nothing');
  store.erase(FIXTURE_CLIENT, { dataDir: DATA_DIR, dryRun: false });
  assert.equal(exportFiles().length, 0);
  assert.equal(jobs.exportJobsFor(FIXTURE_CLIENT, { dataDir: DATA_DIR }).length, 0);
  assert.equal(store.erase(FIXTURE_CLIENT, { dataDir: DATA_DIR, dryRun: false }).action, 'none');
});

test('the staff view answers 401 without credentials, 404 disabled while the cancellation switch is off, and lists the stops', async () => {
  const hub = await boot();
  try {
    assert.equal((await call(hub.base, 'GET', '/api/admin/cancellation-stops')).status, 401);
    const off = await call(hub.base, 'GET', '/api/admin/cancellation-stops', { 'x-test-admin': '1' });
    assert.equal(off.status, 404);
    assert.equal(off.json.code, 'disabled');
    settings.lifecycle.cancellation.enabled = true;
    const on = await call(hub.base, 'GET', '/api/admin/cancellation-stops', { 'x-test-admin': '1' });
    assert.equal(on.status, 200);
    assert.deepEqual(on.json.stopped, []);
    assert.deepEqual(on.json.cmsUpdateSkipList, []);
  } finally { await hub.close(); }
});

test('without a configured base the link uses the hub public URL, never the Host header', async () => {
  settings.clientExport.enabled = true;
  const hub = await boot({ baseUrl: '' });
  try {
    const res = await fetch(`${hub.base}/api/client/export`, { method: 'POST', headers: { 'x-test-user': 'u-a', host: 'evil.example.test' } }).catch(() => null);
    const json = res ? await res.json() : null;
    // node fetch refuses a custom Host; the link must in any case not carry the request host.
    const own = json?.link ? json : (await call(hub.base, 'POST', '/api/client/export', { 'x-test-user': 'u-a' })).json;
    assert.match(own.link, /^https:\/\/[^/]+\/api\/client\/export\/download\//);
    assert.doesNotMatch(own.link, /127\.0\.0\.1|evil\.example\.test/);
  } finally { await hub.close(); jobs.purgeClientExports({ now: clock + 40 * DAY, dataDir: DATA_DIR }); }
});
