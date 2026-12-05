// Publish request route and the payments-live route.
// Invented clients only. Temp data dir. No network.
//
// Run: APP_DATA_DIR=$(mktemp -d) node --test scripts/publish-request.test.mjs scripts/publish-request-routes.test.mjs scripts/automation-settings.test.mjs
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-publish-routes-'));
process.env.APP_DATA_DIR = dataDir;
process.env.DATA_DIR = '';
process.env.PERSIST_PRODUCTION_ENV = '0';

const sales = await import('../data/sales.js');
const settingsStore = await import('../data/automation-settings.js');
const jobsLib = await import('../lib/delivery-jobs.js');
const payments = await import('../lib/payments-live.js');
const { readDeliveryAudit } = await import('../lib/delivery-audit.js');
const { evaluatePublishRequest } = await import('../lib/publish-request.js');
const publishRoutes = await import('../lib/routes/publish-request-routes.js');
const paymentsRoutes = await import('../lib/routes/payments-live-routes.js');
const approvalRoutes = await import('../lib/routes/approval-routes.js');
const { writeReleasesFile } = await import('./fixtures/test-releases.mjs');
const { clearJsonCacheForTests } = await import('../data/atomic-json.js');

test.after(() => rmSync(dataDir, { recursive: true, force: true }));

const HASH = 'ab'.repeat(32);
const OTHER = 'cd'.repeat(32);
const RUN = 'run-example-shop';
const ADMIN = { 'x-staff': 'admin' };
const DEVELOPER = { 'x-staff': 'developer' };
const CLIENT = { 'x-staff': 'client' };

const developmentAuth = (req, res, next) => {
  const who = req.get('x-staff');
  if (who !== 'admin' && who !== 'developer') return res.status(401).json({ message: 'Unauthorized' });
  req.developmentUser = who === 'admin'
    ? { isAdmin: true, role: 'admin', username: 'owner-example', accountKey: 'admin' }
    : { isAdmin: false, role: 'developer', username: 'dev-example', userId: 'dev-1', accountKey: 'developer:dev-1' };
  return next();
};
const clientAuth = (req, res, next) => {
  if (req.get('x-staff') !== 'client') return res.status(401).json({ message: 'Unauthorized' });
  req.client = { userId: 'user-1', role: 'client', username: 'owner@example.com' };
  return next();
};

const testHub = {
  getSiteById(id) {
    if (id === 'site-canary') return { id: 'site-canary', domain: 'canary.example.com', isTest: true, site_key: 'site-canary' };
    return null;
  },
};

function resetSettings() {
  rmSync(join(dataDir, settingsStore.AUTOMATION_SETTINGS_FILE), { force: true });
  settingsStore.invalidateAutomationSettingsCache();
}

function enable(publishMode) {
  writeReleasesFile(dataDir);
  settingsStore.invalidateAutomationSettingsCache();
  const saved = settingsStore.saveAutomationSettings({
    pilotClientIds: ['shop-example', 'brochure-example', 'canary-example'],
    delivery: { loop: { enabled: true, mode: 'auto' } },
    publish: { request: { enabled: true, mode: publishMode, paused: null } },
    payments: { live: { enabled: true, mode: 'auto', paused: null } },
  }, { dataDir, by: 'test' });
  assert.equal(saved.ok, true, JSON.stringify(saved.errors));
  settingsStore.invalidateAutomationSettingsCache();
}

function clientRow(id, tierId, extra = {}) {
  return {
    id,
    product: 'asoldi',
    businessName: 'Example Shop',
    status: 'active',
    contactEmail: 'owner@example.com',
    websiteDomain: 'shop.example.com',
    developerOwnerId: 'developer:dev-1',
    salesMigrations: { meetingHeldOrphansV1: true },
    sitePlan: { status: 'active', tierId, services: ['site'] },
    makerRun: {
      runId: RUN,
      previewPush: { at: '2026-12-01T09:00:00.000Z', sha256: HASH, runId: RUN },
    },
    delivery: {
      events: {
        previewReady: { at: '2026-12-01T09:05:00.000Z', previewHash: HASH, variant: 'first' },
        approval: { at: '2026-12-01T09:30:00.000Z', by: 'owner@example.com', source: 'portal', previewHash: HASH },
      },
      gate: { readyComplete: true, missingReady: [], lines: [{ id: 'payment', status: 'have' }] },
    },
    ...extra,
  };
}

function writeClients(rows) {
  writeFileSync(join(dataDir, 'sales-clients.json'), JSON.stringify(rows, null, 2));
  clearJsonCacheForTests();
}

function patchShop(patch) {
  const rows = JSON.parse(readFileSync(join(dataDir, 'sales-clients.json'), 'utf8'));
  const next = rows.map((row) => (row.id === 'shop-example' ? { ...row, ...patch, delivery: patch.delivery || row.delivery } : row));
  writeClients(next);
}

function clearJobs() {
  rmSync(jobsLib.jobsPath({ dataDir }), { force: true });
  clearJsonCacheForTests();
}

function filesOf(dir) {
  const out = [];
  const walk = (rel) => {
    const abs = join(dir, rel);
    const st = statSync(abs, { throwIfNoEntry: false });
    if (!st) return;
    if (st.isDirectory()) {
      for (const name of readdirSync(abs)) walk(rel ? join(rel, name) : name);
      return;
    }
    out.push([rel, readFileSync(abs).toString('hex')]);
  };
  walk('');
  out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return out;
}

function watchOutbound() {
  let outbound = 0;
  const origHttp = http.request;
  const origHttps = https.request;
  const origFetch = globalThis.fetch;
  const loopback = (value) => /localhost|127\.0\.0\.1|\[::1\]/i.test(String(value ?? ''));
  const hostOf = (target) => (typeof target === 'string' ? target : `${target?.hostname || target?.host || ''}`);
  http.request = (...args) => {
    if (!loopback(hostOf(args[0]))) outbound += 1;
    return origHttp.apply(http, args);
  };
  https.request = (...args) => {
    if (!loopback(hostOf(args[0]))) outbound += 1;
    return origHttps.apply(https, args);
  };
  globalThis.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input?.url || '';
    if (!loopback(url)) outbound += 1;
    return origFetch(input, init);
  };
  return {
    get outbound() { return outbound; },
    stop() {
      http.request = origHttp;
      https.request = origHttps;
      globalThis.fetch = origFetch;
    },
  };
}

let evaluatorCalls = 0;
function deps(extra = {}) {
  return {
    developmentAuth,
    clientAuth,
    sales,
    hub: testHub,
    getDataDir: () => dataDir,
    evaluate: (input) => {
      evaluatorCalls += 1;
      return evaluatePublishRequest(input);
    },
    ...extra,
  };
}

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function serve() {
  const app = express();
  app.use(express.json());
  publishRoutes.register(app, deps());
  paymentsRoutes.register(app, deps());
  return listen(app);
}

async function call(base, method, path, { body, headers = {} } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text.slice(0, 120) }; }
  return { status: res.status, body: json, text };
}

function assertNoPersonal(row) {
  const dumped = JSON.stringify(row);
  assert.equal(dumped.includes('owner@example.com'), false);
  assert.equal(dumped.includes('Example Shop'), false);
  assert.equal(dumped.includes('shop.example.com'), false);
}

describe('publish request routes', { concurrency: false }, () => {
  test('both switches default off, and a mode outside shadow or auto is refused', () => {
    resetSettings();
    const settings = settingsStore.getAutomationSettings({ dataDir, fresh: true });
    assert.equal(settingsStore.effectiveSwitchMode('publish.request', { settings }), 'off');
    assert.equal(settingsStore.effectiveSwitchMode('payments.live', { settings }), 'off');
    const bad = settingsStore.saveAutomationSettings({ publish: { request: { mode: 'sometimes' } } }, { dataDir, by: 'test' });
    assert.equal(bad.ok, false);
    const paused = settingsStore.saveAutomationSettings({ payments: { live: { paused: 'hold' } } }, { dataDir, by: 'test' });
    assert.equal(paused.ok, false);
    resetSettings();
  });

  test('while the switches are off or paused both routes answer 404 disabled and the data dir bytes stay the same', async () => {
    resetSettings();
    clearJobs();
    writeClients([clientRow('shop-example', 'tier-3-ecommerce')]);
    const { server, base } = await serve();
    try {
      const before = filesOf(dataDir);
      const paths = [
        ['POST', '/api/admin/sales/shop-example/publish-request', ADMIN, {}],
        ['GET', '/api/admin/sales/shop-example/payments-live', ADMIN],
        ['PUT', '/api/admin/sales/shop-example/payments-live', ADMIN, { live: true, reason: 'should not stick' }],
        ['POST', '/api/admin/sales/shop-example/publish-request', CLIENT, {}],
        ['PUT', '/api/admin/sales/shop-example/payments-live', CLIENT, { live: true }],
      ];
      for (const [method, path, headers, body] of paths) {
        const result = await call(base, method, path, { headers, body });
        assert.equal(result.status, 404, `${method} ${path}`);
        assert.deepEqual(result.body, { code: 'disabled' });
      }
      for (const [method, path, body] of [
        ['POST', '/api/admin/sales/shop-example/publish-request', {}],
        ['GET', '/api/admin/sales/shop-example/payments-live'],
        ['PUT', '/api/admin/sales/shop-example/payments-live', { live: true }],
      ]) {
        const result = await call(base, method, path, { body });
        assert.equal(result.status, 401, `${method} ${path}`);
      }
      assert.deepEqual(filesOf(dataDir), before);

      const held = settingsStore.saveAutomationSettings({
        publish: { request: { enabled: true, mode: 'auto', paused: { reason: 'hold' } } },
        payments: { live: { enabled: true, mode: 'auto', paused: { reason: 'hold' } } },
      }, { dataDir, by: 'test' });
      assert.equal(held.ok, true, JSON.stringify(held.errors));
      settingsStore.invalidateAutomationSettingsCache();
      const pausedBefore = filesOf(dataDir);
      const paused = await call(base, 'POST', '/api/admin/sales/shop-example/publish-request', { headers: ADMIN, body: {} });
      const pausedPay = await call(base, 'PUT', '/api/admin/sales/shop-example/payments-live', { headers: ADMIN, body: { live: true, reason: 'no' } });
      assert.equal(paused.status, 404);
      assert.deepEqual(paused.body, { code: 'disabled' });
      assert.equal(pausedPay.status, 404);
      assert.deepEqual(pausedPay.body, { code: 'disabled' });
      assert.deepEqual(filesOf(dataDir), pausedBefore);
    } finally {
      server.close();
    }
  });

  test('401 without credentials, 403 for a client token, 403 for a developer on payments-live, and each writes nothing', async () => {
    enable('auto');
    clearJobs();
    writeClients([clientRow('shop-example', 'tier-3-ecommerce')]);
    const { server, base } = await serve();
    try {
      const before = filesOf(dataDir);
      const cases = [
        ['POST', '/api/admin/sales/shop-example/publish-request', {}, 401],
        ['GET', '/api/admin/sales/shop-example/payments-live', {}, 401],
        ['PUT', '/api/admin/sales/shop-example/payments-live', {}, 401],
        ['POST', '/api/admin/sales/shop-example/publish-request', CLIENT, 403],
        ['GET', '/api/admin/sales/shop-example/payments-live', CLIENT, 403],
        ['PUT', '/api/admin/sales/shop-example/payments-live', CLIENT, 403],
        ['GET', '/api/admin/sales/shop-example/payments-live', DEVELOPER, 403],
        ['PUT', '/api/admin/sales/shop-example/payments-live', DEVELOPER, 403],
      ];
      for (const [method, path, headers, status] of cases) {
        const result = await call(base, method, path, { headers, body: method === 'GET' ? undefined : { live: true, reason: 'no' } });
        assert.equal(result.status, status, `${method} ${path} ${headers['x-staff'] || 'none'}`);
        assert.deepEqual(filesOf(dataDir), before, `${method} ${path}`);
      }
    } finally {
      server.close();
    }
  });

  test('tier 3: staging, a stale approval, an open payment, then one production job; the handler makes no outbound request', async () => {
    enable('auto');
    clearJobs();
    writeClients([clientRow('shop-example', 'tier-3-ecommerce')]);
    evaluatorCalls = 0;
    const watch = watchOutbound();
    const { server, base } = await serve();
    const post = (body) => call(base, 'POST', '/api/admin/sales/shop-example/publish-request', { headers: ADMIN, body: body || {} });
    try {
      const staging = await post();
      assert.equal(staging.status, 409);
      assert.equal(staging.body.ok, false);
      assert.equal(staging.body.code, 'missing');
      assert.deepEqual(staging.body.missing, ['staging']);
      assert.equal(staging.body.target, 'staging');
      assert.equal(staging.body.reasons.next, 'staging');
      assert.equal(jobsLib.listJobs({ dataDir, fresh: true }).length, 0);
      assertNoPersonal(readDeliveryAudit({ dataDir }).at(-1));

      patchShop({
        delivery: {
          events: {
            previewReady: { at: '2026-12-01T09:05:00.000Z', previewHash: HASH, variant: 'first' },
            approval: {},
          },
          gate: { readyComplete: true, missingReady: [], lines: [{ id: 'payment', status: 'have' }] },
        },
      });
      const early = await post({ target: 'staging' });
      assert.equal(early.status, 409);
      assert.equal(early.body.code, 'missing');
      assert.ok(early.body.missing.includes('staging'));
      assert.ok(early.body.missing.includes('approval'));
      assert.equal(jobsLib.listJobs({ dataDir, fresh: true }).length, 0);

      patchShop({
        delivery: {
          events: {
            previewReady: { at: '2026-12-01T09:05:00.000Z', previewHash: HASH, variant: 'first' },
            approval: { at: '2026-12-01T09:30:00.000Z', by: 'owner@example.com', source: 'portal', previewHash: HASH },
          },
          gate: { readyComplete: true, missingReady: [], lines: [{ id: 'payment', status: 'have' }] },
        },
      });
      const staged = await post({ target: 'staging' });
      assert.equal(staged.status, 202, JSON.stringify(staged.body));
      assert.equal(staged.body.ok, true);
      assert.equal(staged.body.target, 'staging');
      const stagedJobs = jobsLib.listJobs({ dataDir, fresh: true });
      assert.equal(stagedJobs.length, 1);
      assert.equal(stagedJobs[0].id, staged.body.jobId);
      assert.equal(stagedJobs[0].kind, 'publish');
      assert.equal(stagedJobs[0].input.target, 'staging');
      assert.equal(stagedJobs[0].input.paymentsLive, false);
      assert.equal(stagedJobs[0].input.previewHash, HASH);
      assert.equal(stagedJobs[0].input.gate && typeof stagedJobs[0].input.gate === 'object' && !Array.isArray(stagedJobs[0].input.gate) && stagedJobs[0].input.gate.ok, true);
      const again = await post({ target: 'staging' });
      assert.equal(again.status, 409);
      assert.deepEqual(again.body, { code: 'already-queued', jobId: staged.body.jobId });
      assert.equal(jobsLib.listJobs({ dataDir, fresh: true }).length, 1);

      const stored = JSON.parse(readFileSync(jobsLib.jobsPath({ dataDir }), 'utf8'));
      stored.jobs[0].status = 'done';
      stored.jobs[0].result = { ok: true, target: 'staging' };
      writeFileSync(jobsLib.jobsPath({ dataDir }), JSON.stringify(stored));
      clearJsonCacheForTests();

      patchShop({
        delivery: {
          events: {
            previewReady: { at: '2026-12-01T09:05:00.000Z', previewHash: HASH, variant: 'first' },
            approval: { at: '2026-12-01T08:00:00.000Z', by: 'owner@example.com', source: 'portal', previewHash: OTHER },
          },
          gate: { readyComplete: true, missingReady: [], lines: [{ id: 'payment', status: 'have' }] },
        },
      });
      const stale = await post();
      assert.equal(stale.status, 409);
      assert.deepEqual(stale.body.missing, ['approval']);
      assert.equal(stale.body.reasons.approval.stale, true);

      patchShop({
        delivery: {
          events: {
            previewReady: { at: '2026-12-01T09:05:00.000Z', previewHash: HASH, variant: 'first' },
            approval: { at: '2026-12-01T09:30:00.000Z', by: 'owner@example.com', source: 'portal', previewHash: HASH },
          },
          gate: { readyComplete: true, missingReady: [], lines: [{ id: 'payment', status: 'missing' }] },
        },
      });
      const unpaid = await post();
      assert.equal(unpaid.status, 409);
      assert.deepEqual(unpaid.body.missing, ['payment']);

      patchShop({
        delivery: {
          events: {
            previewReady: { at: '2026-12-01T09:05:00.000Z', previewHash: HASH, variant: 'first' },
            approval: { at: '2026-12-01T09:30:00.000Z', by: 'owner@example.com', source: 'portal', previewHash: HASH },
          },
          gate: { readyComplete: true, missingReady: [], lines: [{ id: 'payment', status: 'have' }] },
        },
      });
      const before = jobsLib.listJobs({ dataDir, fresh: true }).length;
      const published = await post();
      assert.equal(published.status, 202, JSON.stringify(published.body));
      assert.equal(published.body.ok, true);
      assert.equal(published.body.target, 'production');
      const jobs = jobsLib.listJobs({ dataDir, fresh: true });
      assert.equal(jobs.length, before + 1);
      const job = jobs.find((row) => row.id === published.body.jobId);
      assert.equal(job.kind, 'publish');
      assert.equal(job.input.target, 'production');
      assert.equal(job.input.paymentsLive, false);
      assert.equal(job.input.previewHash, undefined);
      assert.equal(job.input.gate && job.input.gate.ok, true);
      assert.equal(jobs.filter((row) => row.input?.target === 'production').length, 1);
      const queued = readDeliveryAudit({ dataDir }).filter((row) => row.kind === 'publish-request' && row.code === 'enqueued');
      assert.ok(queued.length >= 1);
      assertNoPersonal(queued.at(-1));
      console.log(`requests observed ${watch.outbound}; evaluator calls ${evaluatorCalls}`);
      assert.equal(watch.outbound, 0);
      assert.ok(evaluatorCalls > 0);
    } finally {
      watch.stop();
      server.close();
    }
  });

  test('shadow answers what it would queue and enqueues nothing', async () => {
    enable('shadow');
    clearJobs();
    writeClients([clientRow('shop-example', 'tier-2-seo')]);
    const { server, base } = await serve();
    try {
      const audits = readDeliveryAudit({ dataDir }).length;
      const result = await call(base, 'POST', '/api/admin/sales/shop-example/publish-request', { headers: ADMIN, body: {} });
      assert.equal(result.status, 200);
      assert.deepEqual(result.body, { ok: true, shadow: true, wouldEnqueue: { kind: 'publish', target: 'production' } });
      assert.equal(jobsLib.listJobs({ dataDir, fresh: true }).length, 0);
      assert.equal(readDeliveryAudit({ dataDir }).length, audits);
    } finally {
      server.close();
    }
  });

  test('tier 2 publishes straight to production, and a second request is already queued', async () => {
    enable('auto');
    clearJobs();
    writeClients([clientRow('brochure-example', 'tier-2-seo')]);
    const { server, base } = await serve();
    try {
      const first = await call(base, 'POST', '/api/admin/sales/brochure-example/publish-request', { headers: ADMIN, body: {} });
      assert.equal(first.status, 202, JSON.stringify(first.body));
      assert.equal(first.body.target, 'production');
      const jobs = jobsLib.listJobs({ dataDir, clientId: 'brochure-example', fresh: true });
      assert.equal(jobs.length, 1);
      assert.equal(jobs[0].input.target, 'production');
      assert.equal(jobs[0].input.paymentsLive, false);
      assert.equal(jobs[0].input.gate && jobs[0].input.gate.ok, true);
      const second = await call(base, 'POST', '/api/admin/sales/brochure-example/publish-request', { headers: ADMIN, body: {} });
      assert.equal(second.status, 409);
      assert.deepEqual(second.body, { code: 'already-queued', jobId: first.body.jobId });
      assert.equal(jobsLib.listJobs({ dataDir, clientId: 'brochure-example', fresh: true }).length, 1);
    } finally {
      server.close();
    }
  });

  test('a staging request for a tier that does not need staging is refused and queues nothing', async () => {
    enable('auto');
    clearJobs();
    writeClients([clientRow('brochure-example', 'tier-2-seo')]);
    const { server, base } = await serve();
    try {
      const answer = await call(base, 'POST', '/api/admin/sales/brochure-example/publish-request', { headers: ADMIN, body: { target: 'staging' } });
      assert.equal(answer.status, 409, JSON.stringify(answer.body));
      assert.equal(answer.body.code, 'staging-not-needed');
      assert.equal(jobsLib.listJobs({ dataDir, clientId: 'brochure-example', fresh: true }).length, 0);
    } finally {
      server.close();
    }
  });

  test('the owner turns payments live and the next publish job carries it; a test site is refused', async () => {
    enable('auto');
    clearJobs();
    rmSync(join(dataDir, payments.PAYMENTS_LIVE_FILE), { force: true });
    writeClients([
      clientRow('shop-example', 'tier-2-seo'),
      clientRow('canary-example', 'tier-2-seo', { isTest: true, businessName: 'Example Canary' }),
      clientRow('linked-example', 'tier-2-seo', {
        businessName: 'Example Linked',
        hubSite: { id: 'site-canary', siteKey: 'site-canary', domain: 'canary.example.com' },
      }),
    ]);
    const { server, base } = await serve();
    try {
      const put = await call(base, 'PUT', '/api/admin/sales/shop-example/payments-live', {
        headers: ADMIN,
        body: { live: true, reason: 'Example shop can take real charges' },
      });
      assert.equal(put.status, 200, JSON.stringify(put.body));
      assert.equal(put.body.live, true);
      assert.equal(put.body.history.length, 1);
      assert.equal(put.body.history[0].live, true);
      assert.equal(JSON.stringify(put.body).includes('password'), false);
      assert.equal(JSON.stringify(put.body).includes('secret'), false);

      const published = await call(base, 'POST', '/api/admin/sales/shop-example/publish-request', { headers: ADMIN, body: {} });
      assert.equal(published.status, 202, JSON.stringify(published.body));
      assert.equal(published.body.target, 'production');
      const job = jobsLib.listJobs({ dataDir, clientId: 'shop-example', fresh: true }).find((row) => row.id === published.body.jobId);
      assert.equal(job.input.paymentsLive, true);
      assert.equal(job.input.target, 'production');

      const file = join(dataDir, payments.PAYMENTS_LIVE_FILE);
      const before = readFileSync(file);
      const testClient = await call(base, 'PUT', '/api/admin/sales/canary-example/payments-live', {
        headers: ADMIN,
        body: { live: true, reason: 'should not stick' },
      });
      assert.equal(testClient.status, 409);
      assert.equal(testClient.body.code, 'test-site');
      assert.equal(typeof testClient.body.reason, 'string');
      assert.ok(testClient.body.reason.length > 0);
      const testSite = await call(base, 'PUT', '/api/admin/sales/linked-example/payments-live', {
        headers: ADMIN,
        body: { live: true, reason: 'should not stick' },
      });
      assert.equal(testSite.status, 409);
      assert.equal(testSite.body.code, 'test-site');
      assert.deepEqual(readFileSync(file), before);
      const got = await call(base, 'GET', '/api/admin/sales/shop-example/payments-live', { headers: ADMIN });
      assert.equal(got.status, 200);
      assert.equal(got.body.live, true);
      assert.equal(got.body.history.length, 1);
    } finally {
      server.close();
    }
  });

  test('a staging request needs only the approval, and that job carries the preview hash and a passing gate', async () => {
    enable('auto');
    clearJobs();
    writeClients([clientRow('shop-example', 'tier-3-ecommerce', {
      delivery: {
        events: {
          previewReady: { at: '2026-12-01T09:05:00.000Z', previewHash: HASH, variant: 'first' },
          approval: { at: '2026-12-01T09:30:00.000Z', by: 'owner@example.com', source: 'portal', previewHash: HASH },
        },
        gate: { readyComplete: false, missingReady: ['products'], lines: [{ id: 'payment', status: 'missing' }] },
      },
    })]);
    const { server, base } = await serve();
    const post = (body) => call(base, 'POST', '/api/admin/sales/shop-example/publish-request', { headers: ADMIN, body });
    try {
      const blocked = await post({});
      assert.equal(blocked.status, 409);
      assert.ok(blocked.body.missing.includes('payment'));
      assert.ok(blocked.body.missing.includes('gate'));
      assert.deepEqual(blocked.body.reasons.gate.missingReady, ['products']);
      assert.equal(jobsLib.listJobs({ dataDir, fresh: true }).length, 0);

      const staged = await post({ target: 'staging' });
      assert.equal(staged.status, 202, JSON.stringify(staged.body));
      assert.equal(staged.body.target, 'staging');
      const job = jobsLib.listJobs({ dataDir, fresh: true }).find((row) => row.id === staged.body.jobId);
      assert.equal(job.input.target, 'staging');
      assert.equal(job.input.previewHash, HASH);
      assert.equal(job.input.gate && typeof job.input.gate === 'object' && !Array.isArray(job.input.gate) && job.input.gate.ok, true);
    } finally {
      server.close();
    }
  });

  test('production stays blocked while the stored gate is not ready', async () => {
    enable('auto');
    clearJobs();
    writeClients([clientRow('brochure-example', 'tier-2-seo', {
      delivery: {
        events: {
          previewReady: { at: '2026-12-01T09:05:00.000Z', previewHash: HASH, variant: 'first' },
          approval: { at: '2026-12-01T09:30:00.000Z', by: 'owner@example.com', source: 'portal', previewHash: HASH },
        },
        gate: { readyComplete: false, missingReady: ['logo'], lines: [{ id: 'payment', status: 'have' }] },
      },
    })]);
    const { server, base } = await serve();
    try {
      const result = await call(base, 'POST', '/api/admin/sales/brochure-example/publish-request', { headers: ADMIN, body: {} });
      assert.equal(result.status, 409);
      assert.deepEqual(result.body.missing, ['gate']);
      assert.deepEqual(result.body.reasons.gate.missingReady, ['logo']);
      assert.equal(jobsLib.listJobs({ dataDir, fresh: true }).length, 0);
    } finally {
      server.close();
    }
  });

  test('the delivery loop in shadow answers loop-shadow and queues nothing', async () => {
    enable('auto');
    const saved = settingsStore.saveAutomationSettings({
      delivery: { loop: { enabled: true, mode: 'shadow' } },
    }, { dataDir, by: 'test' });
    assert.equal(saved.ok, true, JSON.stringify(saved.errors));
    settingsStore.invalidateAutomationSettingsCache();
    clearJobs();
    writeClients([clientRow('brochure-example', 'tier-2-seo')]);
    const { server, base } = await serve();
    try {
      const result = await call(base, 'POST', '/api/admin/sales/brochure-example/publish-request', { headers: ADMIN, body: {} });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.deepEqual(result.body, { ok: true, shadow: true, reason: 'loop-shadow' });
      assert.equal(jobsLib.listJobs({ dataDir, fresh: true }).length, 0);
      const rows = readDeliveryAudit({ dataDir }).filter((row) => row.kind === 'publish-request' && row.code === 'loop-shadow');
      assert.equal(rows.length, 1);
      assert.equal(rows[0].clientId, 'brochure-example');
    } finally {
      server.close();
    }
  });

  test('the delivery loop off is 409 loop-off, distinct from the switch answering 404 disabled', async () => {
    enable('auto');
    const saved = settingsStore.saveAutomationSettings({
      delivery: { loop: { enabled: false } },
    }, { dataDir, by: 'test' });
    assert.equal(saved.ok, true, JSON.stringify(saved.errors));
    settingsStore.invalidateAutomationSettingsCache();
    clearJobs();
    writeClients([clientRow('brochure-example', 'tier-2-seo')]);
    const { server, base } = await serve();
    try {
      const result = await call(base, 'POST', '/api/admin/sales/brochure-example/publish-request', { headers: ADMIN, body: {} });
      assert.equal(result.status, 409, JSON.stringify(result.body));
      assert.deepEqual(result.body, { code: 'loop-off' });
      assert.equal(jobsLib.listJobs({ dataDir, fresh: true }).length, 0);
      const rows = readDeliveryAudit({ dataDir }).filter((row) => row.kind === 'publish-request' && row.code === 'loop-off');
      assert.equal(rows.length, 1);
      assert.equal(rows[0].clientId, 'brochure-example');
    } finally {
      server.close();
    }
  });

  test('payments-live shadow answers and audits without storing the record', async () => {
    enable('auto');
    const saved = settingsStore.saveAutomationSettings({
      payments: { live: { enabled: true, mode: 'shadow', paused: null } },
    }, { dataDir, by: 'test' });
    assert.equal(saved.ok, true, JSON.stringify(saved.errors));
    settingsStore.invalidateAutomationSettingsCache();
    const file = join(dataDir, payments.PAYMENTS_LIVE_FILE);
    rmSync(file, { force: true });
    writeClients([
      clientRow('shop-example', 'tier-2-seo'),
      clientRow('canary-example', 'tier-2-seo', { isTest: true, businessName: 'Example Canary' }),
    ]);
    const { server, base } = await serve();
    try {
      const put = await call(base, 'PUT', '/api/admin/sales/shop-example/payments-live', {
        headers: ADMIN,
        body: { live: true, reason: 'Example shop can take real charges' },
      });
      assert.equal(put.status, 200, JSON.stringify(put.body));
      assert.deepEqual(put.body, { ok: true, shadow: true, live: true });
      assert.equal(statSync(file, { throwIfNoEntry: false }), undefined);
      assert.equal(payments.readPaymentsLive('shop-example', { dataDir }).live, false);
      const rows = readDeliveryAudit({ dataDir }).filter((row) => row.kind === 'payments-live' && row.code === 'shadow');
      assert.equal(rows.length, 1);
      assert.equal(rows[0].live, true);
      assert.equal(rows[0].clientId, 'shop-example');
      assert.equal(JSON.stringify(rows[0]).includes('Example'), false);

      const testClient = await call(base, 'PUT', '/api/admin/sales/canary-example/payments-live', {
        headers: ADMIN,
        body: { live: true, reason: 'should not stick' },
      });
      assert.equal(testClient.status, 409);
      assert.equal(testClient.body.code, 'test-site');
      assert.equal(statSync(file, { throwIfNoEntry: false }), undefined);
    } finally {
      server.close();
    }
  });

  test('with both switches at their defaults the new paths answer 404 and an existing admin route is unchanged', async () => {
    resetSettings();
    clearJobs();
    writeClients([clientRow('shop-example', 'tier-3-ecommerce')]);
    const left = express();
    left.use(express.json());
    approvalRoutes.register(left, deps());
    const right = express();
    right.use(express.json());
    approvalRoutes.register(right, deps());
    publishRoutes.register(right, deps());
    paymentsRoutes.register(right, deps());
    const a = await listen(left);
    const b = await listen(right);
    try {
      const before = filesOf(dataDir);
      for (const [headers, label] of [[ADMIN, 'staff'], [{}, 'anonymous']]) {
        const one = await call(a.base, 'POST', '/api/admin/sales/shop-example/preview-ready', { headers, body: {} });
        const two = await call(b.base, 'POST', '/api/admin/sales/shop-example/preview-ready', { headers, body: {} });
        assert.equal(two.status, one.status, label);
        assert.equal(two.text, one.text, label);
      }
      const publish = await call(b.base, 'POST', '/api/admin/sales/shop-example/publish-request', { headers: ADMIN, body: {} });
      const pay = await call(b.base, 'GET', '/api/admin/sales/shop-example/payments-live', { headers: ADMIN });
      assert.equal(publish.status, 404);
      assert.deepEqual(publish.body, { code: 'disabled' });
      assert.equal(pay.status, 404);
      assert.deepEqual(pay.body, { code: 'disabled' });
      assert.deepEqual(filesOf(dataDir), before);
    } finally {
      a.server.close();
      b.server.close();
    }
  });
});
