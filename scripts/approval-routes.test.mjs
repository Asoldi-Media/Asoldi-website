// Approval routes on an in-process app with stub authentication: the switch answers, the client token
// rules, the refusals that write nothing, the preview push record and the developer routes.
//
// Run: node --test scripts/approval-routes.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-approval-routes-'));
process.env.APP_DATA_DIR = dataDir;
process.env.DATA_DIR = '';
process.env.PERSIST_PRODUCTION_ENV = '0';

const sales = await import('../data/sales.js');
const hosts = await import('../data/maker-hosts.js');
const meta = await import('../lib/maker-host-meta.js');
const settingsStore = await import('../data/automation-settings.js');
const routes = await import('../lib/routes/approval-routes.js');
const approval = await import('../lib/delivery-approval.js');
const jobsLib = await import('../lib/delivery-jobs.js');
const { writeReleasesFile } = await import('./fixtures/test-releases.mjs');
const { clearJsonCacheForTests } = await import('../data/atomic-json.js');

test.after(() => rmSync(dataDir, { recursive: true, force: true }));

const HASH_A = 'a'.repeat(64);
const signed = { meetingHeld: true, offerSent: true, contractSigned: true };

function setSettings(patch) {
  writeReleasesFile(dataDir);
  settingsStore.invalidateAutomationSettingsCache();
  const result = settingsStore.saveAutomationSettings(patch, { by: 'test' });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  settingsStore.invalidateAutomationSettingsCache();
}

const on = (mode = 'auto', extra = {}) => setSettings({ pilotClientIds: ['rt-1'], clientApproval: { enabled: true, mode }, ...extra });

function seed() {
  writeFileSync(join(dataDir, 'sales-clients.json'), JSON.stringify([
    {
      id: 'rt-1', product: 'asoldi', businessName: 'Bakeri Eksempel AS', status: 'active', progression: signed, portalUserId: 'user-1', developerOwnerId: 'admin',
      makerRun: { runId: 'run-routes-0001', dev: { sessionId: 'sess-routes-1', status: 'review' }, previewPush: { at: '2026-11-10T08:00:00.000Z', sha256: HASH_A, sourceStep: '3', runId: 'run-routes-0001', sessionId: '' } },
      delivery: { events: { previewReady: { at: '2026-11-10T08:05:00.000Z', previewHash: HASH_A, jobId: '', variant: 'first' } } },
    },
    { id: 'rt-2', product: 'asoldi', businessName: 'Frisør Eksempel AS', status: 'active', progression: signed, portalUserId: 'user-2' },
  ], null, 2));
  rmSync(join(dataDir, 'client-approvals.json'), { force: true });
  rmSync(jobsLib.jobsPath(), { force: true });
  clearJsonCacheForTests();
}

// Stub authentication: x-client-user names the account of a client token, x-dev marks a developer.
const clientAuth = (req, res, next) => {
  const userId = req.get('x-client-user');
  if (!userId) return res.status(401).json({ message: 'Unauthorized' });
  req.client = { userId, role: 'client', username: `${userId}@example.com` };
  return next();
};
const developmentAuth = (req, res, next) => {
  if (!req.get('x-dev')) return res.status(401).json({ message: 'Unauthorized' });
  req.developmentUser = { isAdmin: true, role: 'admin', username: 'dev-example' };
  return next();
};

async function serve() {
  const app = express();
  app.use(express.json());
  routes.register(app, { developmentAuth, clientAuth, sales, getDataDir: () => dataDir });
  // The Maker's own push handler, as server.js has it, registered after the approval routes.
  app.post(routes.MAKER_PREVIEW_PUSH_PATH, express.raw({ type: 'application/zip', limit: '5mb' }), (req, res) => {
    const client = sales.getSalesClientById(String(req.query.salesClientId || ''));
    if (!client) return res.status(404).json({ message: 'No matching sales client.' });
    return res.json({ ok: true, client, sourceStep: '3' });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function call(base, method, path, { body, headers = {}, raw } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...(raw ? { 'content-type': 'application/zip' } : body ? { 'content-type': 'application/json' } : {}), ...headers },
    body: raw || (body ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text.slice(0, 100) }; }
  return { status: res.status, body: json };
}

const CLIENT = { 'x-client-user': 'user-1', 'user-agent': 'ExampleBrowser/9.1' };
const state = () => JSON.stringify({
  approvals: existsSync(join(dataDir, 'client-approvals.json')) ? readFileSync(join(dataDir, 'client-approvals.json'), 'utf8') : '',
  rt1: [sales.getSalesClientById('rt-1')?.delivery, sales.getSalesClientById('rt-1')?.makerRun],
  jobs: jobsLib.listJobs({ dataDir, fresh: true }).length,
});

test('while the switch is off every route answers 404 disabled (staff routes first ask for credentials) and writes nothing', async () => {
  seed();
  settingsStore.invalidateAutomationSettingsCache();
  const { server, base } = await serve();
  try {
    sales.getSalesClientById('rt-1');
    const before = state();
    let requests = 0;
    const answer = async (method, path, opts) => { requests += 1; return call(base, method, path, opts); };
    for (const [method, path, headers, body] of [
      ['GET', '/api/client/website/approval', CLIENT],
      ['POST', '/api/client/website/approve', CLIENT, { previewHash: HASH_A }],
      ['POST', '/api/client/website/approve', {}, { previewHash: HASH_A }],
      ['POST', '/api/admin/sales/rt-1/preview-ready', { 'x-dev': '1' }, {}],
      ['POST', '/api/admin/sales/rt-1/approval', { 'x-dev': '1' }, { quote: 'ok' }],
      ['POST', '/api/admin/sales/rt-1/dev-accept', { 'x-dev': '1' }, { sessionId: 'sess-routes-1' }],
      ['POST', '/api/admin/sales/rt-1/continue', { 'x-dev': '1' }, {}],
    ]) {
      const result = await answer(method, path, { headers, body });
      assert.equal(result.status, 404, `${method} ${path}`);
      assert.equal(result.body.code, 'disabled');
    }
    for (const path of ['preview-ready', 'approval', 'dev-accept', 'continue']) {
      assert.equal((await answer('POST', `/api/admin/sales/rt-1/${path}`, { body: {} })).status, 401, `${path} without credentials`);
    }
    // The push route is unchanged and records nothing while the switch is off.
    const push = await answer('POST', '/api/admin/sales/maker-preview-push?salesClientId=rt-1', { raw: Buffer.from('zip-bytes') });
    assert.equal(push.status, 200);
    assert.ok(requests > 8);
    assert.equal(state(), before);
  } finally {
    server.close();
  }
});

test('the client route: 401 without a token, 403 for a token of another client, each refusal writes nothing', async () => {
  seed();
  on('auto');
  const { server, base } = await serve();
  try {
    sales.getSalesClientById('rt-1');
    const before = state();
    let requests = 0;
    const cases = [
      ['no token', {}, { previewHash: HASH_A }, 401],
      ['account with no website client', { 'x-client-user': 'user-9' }, { previewHash: HASH_A }, 403],
      ['the token of client rt-2 naming rt-1', { 'x-client-user': 'user-2' }, { previewHash: HASH_A, salesClientId: 'rt-1' }, 403],
      ['the token of client rt-1 naming rt-2', CLIENT, { previewHash: HASH_A, salesClientId: 'rt-2' }, 403],
      ['an older preview', CLIENT, { previewHash: 'b'.repeat(64) }, 409],
      ['a malformed hash', CLIENT, { previewHash: 'nope' }, 400],
    ];
    for (const [label, headers, body, status] of cases) {
      requests += 1;
      const result = await call(base, 'POST', '/api/client/website/approve', { headers, body });
      assert.equal(result.status, status, label);
      assert.equal(state(), before, `${label}: nothing written`);
    }
    assert.equal(requests, cases.length);
    assert.ok(requests > 0);
  } finally {
    server.close();
  }
});

test('the client approves the preview it saw, a second approve is idempotent, and the evidence holds address and agent', async () => {
  seed();
  on('auto');
  const { server, base } = await serve();
  try {
    const status = await call(base, 'GET', '/api/client/website/approval', { headers: CLIENT });
    assert.equal(status.status, 200);
    assert.equal(status.body.previewHash, HASH_A);
    assert.equal(status.body.approved, false);

    const first = await call(base, 'POST', '/api/client/website/approve', { headers: CLIENT, body: { previewHash: HASH_A } });
    assert.equal(first.status, 201);
    const second = await call(base, 'POST', '/api/client/website/approve', { headers: CLIENT, body: { previewHash: HASH_A } });
    assert.equal(second.status, 200);
    assert.equal(second.body.idempotent, true);
    const rows = approval.readApprovals({ dataDir, salesClientId: 'rt-1' });
    assert.equal(rows.length, 1, 'one record');
    assert.equal(rows[0].userAgent, 'ExampleBrowser/9.1');
    assert.match(rows[0].ip, /^(127\.0\.0\.1|::1)$/);
    assert.equal(rows[0].previewHash, HASH_A);
    assert.equal(sales.getSalesClientById('rt-1').delivery.stage, 'approved');
    assert.equal((await call(base, 'GET', '/api/client/website/approval', { headers: CLIENT })).body.approved, true);
  } finally {
    server.close();
  }
});

test('the Maker preview push is recorded with the zip hash and makes an approval stale', async () => {
  seed();
  on('auto');
  const { server, base } = await serve();
  try {
    await call(base, 'POST', '/api/client/website/approve', { headers: CLIENT, body: { previewHash: HASH_A } });
    const zip = Buffer.from('a new preview archive');
    const push = await call(base, 'POST', '/api/admin/sales/maker-preview-push?salesClientId=rt-1', { raw: zip, headers: { 'x-run-id': 'run-routes-0001', 'x-session-id': 'sess-routes-1' } });
    assert.equal(push.status, 200);
    const stored = sales.getSalesClientById('rt-1');
    assert.equal(stored.makerRun.previewPush.sha256, createHash('sha256').update(zip).digest('hex'));
    assert.equal(stored.makerRun.previewPush.sessionId, 'sess-routes-1');
    assert.equal(stored.makerRun.previewPush.sourceStep, '3');
    assert.notEqual(stored.delivery.stage, 'approved', 'the old approval no longer counts');
    const again = await call(base, 'POST', '/api/client/website/approve', { headers: CLIENT, body: { previewHash: HASH_A } });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, 'preview-changed');
  } finally {
    server.close();
  }
});

test('shadow keeps the evidence and leaves the delivery state', async () => {
  seed();
  on('shadow');
  const { server, base } = await serve();
  try {
    sales.getSalesClientById('rt-1');
    const deliveryBefore = JSON.stringify(sales.getSalesClientById('rt-1').delivery);
    const result = await call(base, 'POST', '/api/client/website/approve', { headers: CLIENT, body: { previewHash: HASH_A } });
    assert.equal(result.status, 201);
    assert.equal(approval.readApprovals({ dataDir }).length, 1);
    assert.equal(JSON.stringify(sales.getSalesClientById('rt-1').delivery), deliveryBefore);
  } finally {
    server.close();
  }
});

test('a developer records a spoken approval with a quote, and preview-ready answers 409 with the missing condition', async () => {
  seed();
  on('auto');
  const { server, base } = await serve();
  try {
    const dev = { 'x-dev': '1' };
    assert.equal((await call(base, 'POST', '/api/admin/sales/rt-1/approval', { headers: dev, body: {} })).status, 400, 'a quote is required');
    const ok = await call(base, 'POST', '/api/admin/sales/rt-1/approval', { headers: dev, body: { quote: 'Yes, publish it', by: 'Kari Example' } });
    assert.equal(ok.status, 201);
    const row = approval.readApprovals({ dataDir, salesClientId: 'rt-1' })[0];
    assert.equal(row.source, 'verbal');
    assert.equal(row.quote, 'Yes, publish it');
    assert.equal(row.recordedBy, 'dev-example');
    assert.equal((await call(base, 'POST', '/api/admin/sales/rt-1/approval', { headers: dev, body: { confirmProposed: true } })).status, 409, 'nothing proposed');
    assert.equal((await call(base, 'POST', '/api/admin/sales/nope/approval', { headers: dev, body: { quote: 'x' } })).status, 404);

    // The accepted session is in review: the preview cannot be announced.
    sales.setSalesDelivery('rt-1', { events: { previewReady: { at: '' , previewHash: '', jobId: '', variant: '' } } });
    const ready = await call(base, 'POST', '/api/admin/sales/rt-1/preview-ready', { headers: dev, body: {} });
    assert.equal(ready.status, 409);
    assert.equal(ready.body.code, 'session-in-review');
    sales.setSalesMakerRunDev('rt-1', { sessionId: 'sess-routes-1', status: 'accepted' });
    const second = await call(base, 'POST', '/api/admin/sales/rt-1/preview-ready', { headers: dev, body: {} });
    assert.equal(second.status, 200);
    assert.equal(second.body.previewHash, HASH_A);
    assert.equal(sales.getSalesClientById('rt-1').delivery.events.previewReady.previewHash, HASH_A);
  } finally {
    server.close();
  }
});

test('dev-accept: a session of another run is refused, only a session in review is accepted, and no handler means no job', async () => {
  seed();
  on('auto', { delivery: { loop: { enabled: true, mode: 'auto' } } });
  const { server, base } = await serve();
  try {
    const dev = { 'x-dev': '1' };
    const accept = (sessionId) => call(base, 'POST', '/api/admin/sales/rt-1/dev-accept', { headers: dev, body: { sessionId } });
    assert.equal((await accept('x')).status, 400);
    assert.equal((await accept('sess-other-9')).status, 403, 'another session');
    assert.equal((await accept('sess-routes-1')).status, 409, 'no host reports the handler');
    assert.equal((await accept('sess-routes-1')).body.code, 'no-handler');
    assert.equal(jobsLib.listJobs({ dataDir, fresh: true }).length, 0);

    const { host } = hosts.createMakerHost({ label: 'proof' }, { dataDir });
    meta.recordHostHeartbeat(host.hostId, { runIds: ['run-routes-0001'], capabilities: { handlers: ['dev_accept', 'continue'] } }, { dataDir });
    const queued = await accept('sess-routes-1');
    assert.equal(queued.status, 201, JSON.stringify(queued.body));
    assert.equal(queued.body.job.kind, 'dev_accept');
    const listed = jobsLib.listJobs({ dataDir, fresh: true, kind: 'dev_accept' });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].input.sessionId, 'sess-routes-1');
    assert.equal((await accept('sess-routes-1')).status, 409, 'a second accept while one is queued');

    // Not in review: refused.
    sales.setSalesMakerRunDev('rt-1', { sessionId: 'sess-routes-1', status: 'accepted' });
    assert.equal((await accept('sess-routes-1')).body.code, 'not-in-review');

    const cont = await call(base, 'POST', '/api/admin/sales/rt-1/continue', { headers: dev, body: {} });
    assert.equal(cont.status, 201);
    assert.equal(cont.body.job.kind, 'continue');
    // The manual continue leaves the durable record the automatic step reads after the job store prunes it.
    const record = sales.getSalesClientById('rt-1').delivery.autoContinue;
    assert.deepEqual([record.runId, record.jobId, record.by], ['run-routes-0001', cont.body.job.id, 'developer:dev-example']);
  } finally {
    server.close();
  }
});

test('in shadow the job routes record nothing in the queue', async () => {
  seed();
  on('shadow', { delivery: { loop: { enabled: true, mode: 'auto' } } });
  const { server, base } = await serve();
  try {
    const { host } = hosts.createMakerHost({ label: 'proof-shadow' }, { dataDir });
    meta.recordHostHeartbeat(host.hostId, { runIds: ['run-routes-0001'], capabilities: { handlers: ['dev_accept'] } }, { dataDir });
    const result = await call(base, 'POST', '/api/admin/sales/rt-1/dev-accept', { headers: { 'x-dev': '1' }, body: { sessionId: 'sess-routes-1' } });
    assert.equal(result.status, 202);
    assert.equal(result.body.shadow, true);
    assert.equal(jobsLib.listJobs({ dataDir, fresh: true }).length, 0);
  } finally {
    server.close();
  }
});
