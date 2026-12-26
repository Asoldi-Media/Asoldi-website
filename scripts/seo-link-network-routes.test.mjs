// Partner-link routes: dark by default, site credential, kill switch, and a member who
// leaves is gone on the next read.
//
// Run: node --test scripts/seo-link-network-routes.test.mjs
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-link-network-routes-'));
process.env.APP_DATA_DIR = dataDir;
process.env.DATA_DIR = '';
process.env.PERSIST_PRODUCTION_ENV = '0';

const hub = await import('../data/hub.js');
const sc = await import('../lib/site-credentials.js');
const settingsStore = await import('../data/automation-settings.js');
const routes = await import('../lib/routes/link-network-routes.js');
const net = await import('../lib/seo-ops/link-network.js');
const safeMode = await import('../lib/safe-mode.js');

const credentialStore = sc.createSiteCredentialStore({ dataDir });
sc.setSiteCredentialStoreForTests(credentialStore);

const enrolled = hub.createSite({
  name: 'Nordvik Bakeri',
  domain: 'nordvik.example',
  site_key: 'a-nordvik',
  websitePlan: 'tier-2-seo',
});
const enrolledCredential = randomBytes(32).toString('base64url');
credentialStore.enroll(enrolled.id, enrolledCredential, { proofDomain: 'nordvik.example', proofOrigin: 'https://nordvik.example' });

const members = [
  {
    siteKey: 'a-nordvik', salesClientId: 'c-nord', businessName: 'Nordvik Bakeri AS',
    industry: 'bakeri', town: 'Nordvik', region: 'fjord', domain: 'nordvik.example', hasLinkNetwork: true,
  },
  {
    siteKey: 'b-ror', salesClientId: 'c-ror', businessName: 'Sørhavn Rør AS',
    industry: 'rørlegger', town: 'Nordvik', region: 'fjord', domain: 'sorhavn.example', hasLinkNetwork: true,
  },
];

const networkStore = net.createNetworkStore();
await networkStore.updateGlobal('settings', (doc) => {
  doc.safeMode.schedulers = { 'blog-scheduler': { allowSites: ['a-nordvik'] } };
});

function adminAuth(req, res, next) {
  if (req.get('x-test-admin') === 'yes') return next();
  return res.status(401).json({ message: 'Unauthorized' });
}

const app = express();
app.use(express.json());
let memberLoads = 0;
let probeCalls = 0;
let roster = members;
routes.register(app, {
  adminAuth,
  store: networkStore,
  loadMembers: () => {
    memberLoads += 1;
    return roster.map((row) => ({ ...row }));
  },
  probe: async () => {
    probeCalls += 1;
    return true;
  },
});
const server = await new Promise((resolve) => {
  const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
});
const base = `http://127.0.0.1:${server.address().port}`;

test.after(() => {
  server.close();
  sc.setSiteCredentialStoreForTests(null);
  rmSync(dataDir, { recursive: true, force: true });
});

function setSwitch(patch) {
  const current = settingsStore.getAutomationSettings();
  settingsStore.saveAutomationSettings({
    ...current,
    seo: { ...current.seo, linkNetwork: { ...current.seo.linkNetwork, ...patch } },
  }, { by: 'test' });
  settingsStore.invalidateAutomationSettingsCache();
}

async function call(method, path, { headers = {}, body = null } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = text;
  try {
    data = JSON.parse(text);
  } catch {
    /* keep text */
  }
  return { status: res.status, data };
}

const withCredential = { 'x-site-key': enrolled.site_key, 'x-site-credential': enrolledCredential };
const admin = { 'x-test-admin': 'yes' };

describe('link network routes', { concurrency: false }, () => {

test('the switch is off by default', () => {
  assert.deepEqual(settingsStore.getAutomationSettings().seo.linkNetwork, { enabled: false, mode: 'shadow', paused: null });
});

test('while the switch is off the partner route answers 404, and a signed-in admin gets 404', async () => {
  for (const headers of [{}, withCredential, admin]) {
    const partner = await call('GET', '/api/hub/sites/me/partner-links', { headers });
    assert.equal(partner.status, 404);
    assert.deepEqual(partner.data, { code: 'disabled' });
  }
  const status = await call('GET', '/api/admin/link-network', { headers: admin });
  assert.equal(status.status, 404);
  assert.deepEqual(status.data, { code: 'disabled' });
  const kill = await call('POST', '/api/admin/link-network/kill', { headers: admin, body: { killed: true } });
  assert.equal(kill.status, 404);
  const rebuild = await call('POST', '/api/admin/link-network/rebuild', { headers: admin });
  assert.equal(rebuild.status, 404);
});

test('an admin route without a session is 401 while the switch is off', async () => {
  const status = await call('GET', '/api/admin/link-network');
  assert.equal(status.status, 401);
  const kill = await call('POST', '/api/admin/link-network/kill', { body: { killed: true } });
  assert.equal(kill.status, 401);
  const rebuild = await call('POST', '/api/admin/link-network/rebuild');
  assert.equal(rebuild.status, 401);
  const partner = await call('GET', '/api/hub/sites/me/partner-links');
  assert.equal(partner.status, 404);
  assert.deepEqual(partner.data, { code: 'disabled' });
});

test('with the switch on, a call without the right credential is refused', async () => {
  setSwitch({ enabled: true, mode: 'auto', paused: null });
  const partner = await call('GET', '/api/hub/sites/me/partner-links', { headers: { 'x-site-key': enrolled.site_key } });
  assert.equal(partner.status, 401);
  const staff = await call('GET', '/api/hub/sites/me/partner-links', { headers: { cookie: 'asoldi_admin=session' } });
  assert.equal(staff.status, 401);
  const noAdmin = await call('GET', '/api/admin/link-network');
  assert.equal(noAdmin.status, 401);
  const kill = await call('POST', '/api/admin/link-network/kill', { body: { killed: true } });
  assert.equal(kill.status, 401);
  const rebuild = await call('POST', '/api/admin/link-network/rebuild');
  assert.equal(rebuild.status, 401);
});

test('an allow-listed site gets business-name anchors, and a cancelled partner is gone on the next read', async () => {
  setSwitch({ enabled: true, mode: 'auto', paused: null });
  await net.rebuildStored(members, { store: networkStore, now: new Date('2026-03-02T00:00:00.000Z'), probe: async () => true });
  memberLoads = 0;
  const page = await call('GET', '/api/hub/sites/me/partner-links', { headers: withCredential });
  assert.ok(memberLoads >= 1);
  assert.equal(page.status, 200);
  assert.equal(page.data.enabled, true);
  assert.equal(page.data.links.length, 1);
  assert.equal(page.data.links[0].anchor, 'Sørhavn Rør AS');
  assert.equal(page.data.links[0].href, 'https://sorhavn.example/');
  members[1].cancelled = true;
  const next = await call('GET', '/api/hub/sites/me/partner-links', { headers: withCredential });
  assert.equal(next.data.enabled, true);
  assert.deepEqual(next.data.links, []);
  members[1].cancelled = false;
});

test('kill switch on: every read answers enabled false and no links', async () => {
  setSwitch({ enabled: true, mode: 'auto', paused: null });
  await net.rebuildStored(members, { store: networkStore, now: new Date('2026-03-02T00:00:00.000Z'), probe: async () => true });
  const killed = await call('POST', '/api/admin/link-network/kill', { headers: admin, body: { killed: true } });
  assert.equal(killed.status, 200);
  assert.equal(killed.data.enabled, false);
  assert.deepEqual(killed.data.links, []);
  const page = await call('GET', '/api/hub/sites/me/partner-links', { headers: withCredential });
  assert.deepEqual(page.data, { enabled: false, links: [] });
  const status = await call('GET', '/api/admin/link-network', { headers: admin });
  assert.equal(status.data.enabled, false);
  assert.deepEqual(status.data.links, []);
  await call('POST', '/api/admin/link-network/kill', { headers: admin, body: { killed: false } });
});

test('a site that is not allow-listed gets no links', async () => {
  setSwitch({ enabled: true, mode: 'auto', paused: null });
  await networkStore.updateGlobal('settings', (doc) => {
    doc.safeMode.schedulers = { 'blog-scheduler': { allowSites: [] } };
  });
  memberLoads = 0;
  const page = await call('GET', '/api/hub/sites/me/partner-links', { headers: withCredential });
  assert.deepEqual(page.data, { enabled: false, links: [] });
  assert.equal(memberLoads, 0, 'allow-list is checked before members are loaded');
  await networkStore.updateGlobal('settings', (doc) => {
    doc.safeMode.schedulers = { 'blog-scheduler': { allowSites: ['a-nordvik'] } };
  });
});

test('a paused switch is off', async () => {
  setSwitch({ enabled: true, mode: 'auto', paused: { reason: 'hold the partner links' } });
  const partner = await call('GET', '/api/hub/sites/me/partner-links', { headers: withCredential });
  assert.equal(partner.status, 404);
  assert.deepEqual(partner.data, { code: 'disabled' });
  setSwitch({ enabled: false, mode: 'shadow', paused: null });
});

test('superadmin can rebuild', async () => {
  setSwitch({ enabled: true, mode: 'auto', paused: null });
  probeCalls = 0;
  const rebuilt = await call('POST', '/api/admin/link-network/rebuild', { headers: admin });
  assert.equal(rebuilt.status, 200);
  assert.equal(rebuilt.data.ok, true);
  assert.ok(probeCalls >= members.length, 'the rebuild probes every member');
  assert.ok(rebuilt.data.edges >= 1);
  assert.equal(rebuilt.data.links[0].anchor, 'Sørhavn Rør AS');
});

test('a long rebuild answers 202 and the status poll shows the finished graph', async () => {
  setSwitch({ enabled: true, mode: 'auto', paused: null });
  const industries = ['bakeri', 'rorlegger', 'elektriker', 'maler', 'snekker'];
  const towns = ['Nordvik', 'Sorhavn', 'Ostli', 'Vestby'];
  roster = Array.from({ length: 21 }, (_, i) => ({
    siteKey: `bulk-${i}`,
    salesClientId: `c-bulk-${i}`,
    businessName: `Bulk ${i} AS`,
    industry: industries[i % industries.length],
    town: towns[i % towns.length],
    region: 'fjord',
    domain: `bulk-${i}.example`,
    hasLinkNetwork: true,
  }));
  try {
    const started = await call('POST', '/api/admin/link-network/rebuild', { headers: admin });
    assert.equal(started.status, 202);
    assert.equal(started.data.pending, true);
    assert.equal(net.rebuildMayBlock(roster), true);
    let status = null;
    for (let i = 0; i < 50; i += 1) {
      status = await call('GET', '/api/admin/link-network', { headers: admin });
      if (status.data.pending !== true && status.data.edges >= 1) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(status.data.pending, undefined);
    assert.ok(status.data.edges >= 1);
  } finally {
    roster = members;
  }
});

test('a background rebuild logs a failure and the status shows that error', async () => {
  setSwitch({ enabled: true, mode: 'auto', paused: null });
  const industries = ['bakeri', 'rorlegger', 'elektriker', 'maler', 'snekker'];
  const towns = ['Nordvik', 'Sorhavn', 'Ostli', 'Vestby'];
  const bulk = Array.from({ length: 21 }, (_, i) => ({
    siteKey: `fail-${i}`,
    salesClientId: `c-fail-${i}`,
    businessName: `Fail ${i} AS`,
    industry: industries[i % industries.length],
    town: towns[i % towns.length],
    region: 'fjord',
    domain: `fail-${i}.example`,
    hasLinkNetwork: true,
  }));
  const failing = {
    readGlobal: (name) => networkStore.readGlobal(name),
    readSettings: () => networkStore.readSettings(),
    updateGlobal: () => Promise.reject(Object.assign(new Error('disk full'), { code: 'ENOSPC' })),
  };
  const app2 = express();
  app2.use(express.json());
  routes.register(app2, {
    adminAuth,
    store: failing,
    loadMembers: () => bulk,
    probe: async () => true,
  });
  const server2 = await new Promise((resolve) => {
    const listening = app2.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const root = `http://127.0.0.1:${server2.address().port}`;
  const lines = [];
  const orig = console.error;
  console.error = (...args) => { lines.push(args.map((part) => String(part)).join(' ')); };
  try {
    const started = await fetch(`${root}/api/admin/link-network/rebuild`, {
      method: 'POST',
      headers: { ...admin, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(started.status, 202);
    let body = null;
    for (let i = 0; i < 50; i += 1) {
      const res = await fetch(`${root}/api/admin/link-network`, { headers: admin });
      body = await res.json();
      if (body.pending !== true && body.error) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(body.error, 'ENOSPC');
    assert.equal(body.pending, undefined);
    assert.match(lines.join('\n'), /ENOSPC/);
  } finally {
    console.error = orig;
    server2.close();
  }
});

test('a rebuild error keeps a short code and drops once the graph is newer', async () => {
  setSwitch({ enabled: true, mode: 'auto', paused: null });
  const industries = ['bakeri', 'rorlegger', 'elektriker', 'maler', 'snekker'];
  const towns = ['Nordvik', 'Sorhavn', 'Ostli', 'Vestby'];
  const bulk = Array.from({ length: 21 }, (_, i) => ({
    siteKey: `err-${i}`,
    salesClientId: `c-err-${i}`,
    businessName: `Err ${i} AS`,
    industry: industries[i % industries.length],
    town: towns[i % towns.length],
    region: 'fjord',
    domain: `err-${i}.example`,
    hasLinkNetwork: true,
  }));
  const long = `E-${'n'.repeat(250)}`;
  const graph = {
    version: 1,
    killed: false,
    builtAt: '2020-01-01T00:00:00.000Z',
    members: [],
    edges: [],
    history: [],
  };
  const failing = {
    readGlobal: () => graph,
    readSettings: () => networkStore.readSettings(),
    updateGlobal: () => Promise.reject(Object.assign(new Error('disk full'), { code: long })),
  };
  const app2 = express();
  app2.use(express.json());
  routes.register(app2, {
    adminAuth,
    store: failing,
    loadMembers: () => bulk,
    probe: async () => true,
  });
  const server2 = await new Promise((resolve) => {
    const listening = app2.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const root = `http://127.0.0.1:${server2.address().port}`;
  try {
    const started = await fetch(`${root}/api/admin/link-network/rebuild`, {
      method: 'POST',
      headers: { ...admin, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(started.status, 202);
    let body = null;
    for (let i = 0; i < 50; i += 1) {
      const res = await fetch(`${root}/api/admin/link-network`, { headers: admin });
      body = await res.json();
      if (body.pending !== true && body.error) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(body.error, long.slice(0, 200));
    assert.equal(body.error.length, 200);
    graph.builtAt = '2099-06-01T00:00:00.000Z';
    const again = await fetch(`${root}/api/admin/link-network`, { headers: admin });
    const dropped = await again.json();
    assert.equal(dropped.error, undefined);
    assert.equal(dropped.builtAt, '2099-06-01T00:00:00.000Z');
  } finally {
    server2.close();
  }
});

test('a rebuild in safe mode does not probe', async () => {
  setSwitch({ enabled: true, mode: 'auto', paused: null });
  safeMode.installSafeMode({ env: { HUB_SAFE_MODE: '1' }, dataDir, log: null, egress: false });
  probeCalls = 0;
  try {
    const rebuilt = await call('POST', '/api/admin/link-network/rebuild', { headers: admin });
    assert.equal(rebuilt.status, 200);
    assert.deepEqual(rebuilt.data, { ok: false, reason: 'safe-mode' });
    assert.equal(probeCalls, 0);
  } finally {
    safeMode.resetSafeModeForTests();
  }
});

test('a second rebuild does not start while one is running', async () => {
  setSwitch({ enabled: true, mode: 'auto', paused: null });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let open;
  const entered = new Promise((resolve) => { open = resolve; });
  let calls = 0;
  const app2 = express();
  app2.use(express.json());
  routes.register(app2, {
    adminAuth,
    store: networkStore,
    loadMembers: () => members.map((row) => ({ ...row })),
    probe: async () => {
      calls += 1;
      if (calls === 1) {
        open();
        await gate;
      }
      return true;
    },
  });
  const server2 = await new Promise((resolve) => {
    const listening = app2.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const root = `http://127.0.0.1:${server2.address().port}`;
  const post = () => fetch(`${root}/api/admin/link-network/rebuild`, {
    method: 'POST',
    headers: { ...admin, 'content-type': 'application/json' },
    body: '{}',
  });
  try {
    const firstPromise = post();
    await entered;
    const second = await post();
    const body = await second.json();
    assert.equal(second.status, 202);
    assert.equal(body.pending, true);
    assert.equal(calls, members.length);
    release();
    const first = await firstPromise;
    assert.equal(first.status, 200);
    assert.equal(calls, members.length);
  } finally {
    release();
    server2.close();
  }
});

test('kill switch is checked before members are loaded', async () => {
  setSwitch({ enabled: true, mode: 'auto', paused: null });
  await call('POST', '/api/admin/link-network/kill', { headers: admin, body: { killed: true } });
  memberLoads = 0;
  const page = await call('GET', '/api/hub/sites/me/partner-links', { headers: withCredential });
  assert.deepEqual(page.data, { enabled: false, links: [] });
  assert.equal(memberLoads, 0);
  await call('POST', '/api/admin/link-network/kill', { headers: admin, body: { killed: false } });
});

});
