// Blog queue API: dark until seo.blogQueue is on and the site is allow-listed, then the CMS
// can pull ready posts, ack them, and set the weekly cadence. A regulated post stays out of
// that list until a developer or admin signs it. Every business here is made up.
//
// Run: node --test scripts/seo-blog-queue-api.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { createHash, randomBytes } from 'node:crypto';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-blog-queue-api-'));
process.env.APP_DATA_DIR = dataDir;
process.env.DATA_DIR = dataDir;
process.env.PERSIST_PRODUCTION_ENV = '0';

const hub = await import('../data/hub.js');
const sc = await import('../lib/site-credentials.js');
const { saveAutomationSettings, getAutomationSettings } = await import('../data/automation-settings.js');
const { updateGlobal, updateSite, readSite } = await import('../lib/seo-ops/store.js');
const queue = await import('../lib/seo-ops/blog-queue.js');
const { blogPostsPerWeek, blogQueuePublicConfig } = await import('../lib/seo-ops/blog-scheduler.js');
const { runBlogQueueTick } = await import('../lib/seo-ops/blog-scheduler.js');
const { INTERNAL_NOTICE_KINDS, sendOwnerNotice } = await import('../lib/email-owner.js');
const { normalizeSite } = await import('../data/hub-model.js');
const routes = await import('../lib/routes/blog-queue-routes.js');
const { loadClaimsData } = await import('../lib/seo-ops/claims/index.js');

const credentialStore = sc.createSiteCredentialStore({ dataDir });
sc.setSiteCredentialStoreForTests(credentialStore);
const credential = () => randomBytes(32).toString('base64url');

function pause(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const site = hub.createSite({ name: 'Eksempel Bakeri', domain: 'bakeri.example', websitePlan: 'tier-2-seo' });
await pause(5);
const other = hub.createSite({ name: 'Eksempel Bakeri To', domain: 'bakeri-to.example', websitePlan: 'tier-2-seo' });
await pause(5);
const openSite = hub.createSite({ name: 'Eksempel Bakeri Tre', domain: 'bakeri-tre.example', websitePlan: 'tier-2-seo' });
await pause(5);
const stopSite = hub.createSite({ name: 'Eksempel Bakeri Fire', domain: 'bakeri-fire.example', websitePlan: 'tier-2-seo' });

const siteCredential = credential();
const otherCredential = credential();
const stopCredential = credential();
for (const [row, secret, domain] of [
  [site, siteCredential, 'bakeri.example'],
  [other, otherCredential, 'bakeri-to.example'],
  [stopSite, stopCredential, 'bakeri-fire.example'],
]) {
  credentialStore.enroll(row.id, secret, { proofDomain: domain, proofOrigin: `https://${domain}` });
}
const good = { 'x-site-key': site.site_key, 'x-site-credential': siteCredential };
const otherGood = { 'x-site-key': other.site_key, 'x-site-credential': otherCredential };
const stopGood = { 'x-site-key': stopSite.site_key, 'x-site-credential': stopCredential };

const notices = [];
const clients = [];
let salesIndexReads = 0;
let clock = Date.now();
function staffAuth(req, res, next) {
  const role = req.get('x-test-role') || '';
  if (role === 'admin') {
    req.developmentUser = { role: 'admin', isAdmin: true, username: 'Ada Kontroll', accountKey: 'admin' };
    return next();
  }
  if (role === 'developer') {
    const userId = req.get('x-test-user') || '201';
    req.developmentUser = { role: 'developer', isAdmin: false, username: 'Ada Kontroll', userId, accountKey: `developer:${userId}` };
    return next();
  }
  return res.status(401).json({ message: 'Unauthorized' });
}

const app = express();
app.use(express.json());
routes.register(app, {
  developmentAuth: staffAuth,
  sales: {
    getSalesClients: () => clients,
    getSalesClientsWithIndex: () => {
      salesIndexReads += 1;
      const byId = new Map();
      for (const row of clients) if (!byId.has(row.id)) byId.set(row.id, row);
      return { clients, byId };
    },
    getSalesClientById: (id) => clients.find((row) => row.id === id) || null,
  },
  now: () => clock,
  notify: async (row, body) => {
    notices.push({ siteId: row.id, body });
    return { status: 200, body: { ok: true } };
  },
  extract: async () => ({ claims: [] }),
});

const server = await new Promise((resolve) => {
  const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
});
const base = `http://127.0.0.1:${server.address().port}`;
test.after(() => {
  server.close();
  rmSync(dataDir, { recursive: true, force: true });
});

async function call(method, path, headers = {}, body) {
  const response = await fetch(base + path, {
    method,
    headers: { connection: 'close', ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let data = text;
  try { data = JSON.parse(text); } catch { /* keep text */ }
  return { status: response.status, data, headers: response.headers };
}

function setSwitch(patch) {
  const saved = saveAutomationSettings({ seo: { blogQueue: { ...getAutomationSettings().seo.blogQueue, ...patch } } }, { by: 'test' });
  assert.equal(saved.ok, true, JSON.stringify(saved.errors));
}

async function allow(keys) {
  await updateGlobal('settings', (doc) => {
    doc.safeMode = {
      ...(doc.safeMode || {}),
      schedulers: { 'blog-scheduler': { allowSites: keys } },
    };
  });
}

// Finished posts older than 90 days are dropped on write. Keep the fixture inside that window.
const AT = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
function readyPost(id, extra = {}) {
  const at = extra.at || AT;
  let item = queue.newQueuedPost({ id, siteKey: extra.siteKey || site.site_key, keyword: extra.keyword || 'blåbær', at, approval: extra.approval || 'auto' });
  item = queue.withBlogStatus(item, 'drafting', { at });
  const html = extra.html || '<p>En rolig kake.</p>';
  item = {
    ...item,
    title: extra.title || 'Blåbærkake',
    html,
    excerpt: extra.excerpt || 'Kake med blåbær',
    slug: extra.slug || '',
    rel: extra.rel ?? 'nofollow',
    allowedExternalDomains: extra.allowedExternalDomains || ['cdn.example.invalid'],
    contentHash: extra.contentHash || 'ab'.repeat(32),
  };
  const next = extra.approval === 'asoldi+client' ? 'pending-asoldi' : 'ready';
  return queue.withBlogStatus(item, next, { at });
}

test('the switch is off by default and a site has no stored cadence until one is set', () => {
  assert.deepEqual(getAutomationSettings().seo.blogQueue, { enabled: false, mode: 'shadow', paused: null });
  assert.equal(normalizeSite({ id: '1', site_key: 'abc', name: 'Eksempel' }).postsPerWeek, undefined);
  assert.equal(normalizeSite({ id: '1', site_key: 'abc', name: 'Eksempel' }).cadence, undefined);
  assert.equal(normalizeSite({ id: '1', site_key: 'abc', name: 'Eksempel', postsPerWeek: 0 }).postsPerWeek, 0);
  assert.equal(normalizeSite({ id: '1', site_key: 'abc', name: 'Eksempel', postsPerWeek: 4 }).postsPerWeek, undefined);
  assert.equal(normalizeSite({ id: '1', site_key: 'abc', name: 'Eksempel', cadence: 0 }).cadence, 0);
  assert.equal(normalizeSite({ id: '1', site_key: 'abc', name: 'Eksempel', cadence: 4 }).cadence, undefined);
  assert.deepEqual(blogQueuePublicConfig(site), { enabled: false });
  assert.ok(INTERNAL_NOTICE_KINDS.includes('post-approval'));
});

test('post-approval is not a kind a client site may send', async () => {
  const refused = await sendOwnerNotice({ id: 'site-x' }, { kind: 'post-approval', subject: 'Hei', text: 'Hei', dedupeKey: 'x' }, { allowInternal: false });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.code, 'bad_kind');
});

test('while the switch is off every route answers 404 disabled, with or without a credential', async () => {
  for (const headers of [{}, good, { 'x-site-key': site.site_key }, { 'x-test-role': 'admin' }]) {
    const queueRes = await call('GET', '/api/hub/sites/me/blog-queue', headers);
    assert.equal(queueRes.status, 404);
    assert.deepEqual(queueRes.data, { code: 'disabled' });
    assert.equal(queueRes.headers.get('cache-control'), 'no-store');
    const ack = await call('POST', '/api/hub/sites/me/blog-queue/post-ready/ack', headers, { status: 'published', slug: 'kake', contentHash: 'a'.repeat(64) });
    assert.equal(ack.status, 404);
    assert.equal(ack.data.code, 'disabled');
    const settings = await call('PUT', '/api/hub/sites/me/blog-settings', headers, { cadence: 1 });
    assert.equal(settings.status, 404);
    assert.equal(settings.data.code, 'disabled');
    const readSettings = await call('GET', '/api/hub/sites/me/blog-settings', headers);
    assert.equal(readSettings.status, 404);
    assert.equal(readSettings.data.code, 'disabled');
    const pending = await call('GET', '/api/admin/seo/blog/pending', headers);
    assert.equal(pending.status, 404);
    assert.equal(pending.data.code, 'disabled');
    const sign = await call('POST', '/api/admin/seo/blog/post-reg/sign', headers, {});
    assert.equal(sign.status, 404);
    assert.equal(sign.data.code, 'disabled');
  }
  const paused = saveAutomationSettings({ seo: { blogQueue: { enabled: true, mode: 'shadow', paused: { reason: 'hold' } } } }, { by: 'test' });
  assert.equal(paused.ok, true, JSON.stringify(paused.errors));
  const held = await call('GET', '/api/hub/sites/me/blog-queue', good);
  assert.equal(held.status, 404);
  assert.equal(held.data.code, 'disabled');
  setSwitch({ enabled: true, mode: 'shadow', paused: null });
});

test('with the switch on, a missing credential or the site key alone is 401, and a site that is not allow-listed is 404', async () => {
  for (const headers of [{}, { 'x-site-key': site.site_key }, { 'x-site-key': site.site_key, 'x-site-credential': credential() }, { 'x-site-credential': siteCredential }]) {
    const res = await call('GET', '/api/hub/sites/me/blog-queue', headers);
    assert.equal(res.status, 401, JSON.stringify(headers));
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const settings = await call('GET', '/api/hub/sites/me/blog-settings', headers);
    assert.equal(settings.status, 401, JSON.stringify(headers));
  }
  const listedOff = await call('GET', '/api/hub/sites/me/blog-queue', good);
  assert.equal(listedOff.status, 404);
  assert.equal(listedOff.data.code, 'disabled');
  const settingsOff = await call('GET', '/api/hub/sites/me/blog-settings', good);
  assert.equal(settingsOff.status, 404);
  assert.equal(settingsOff.data.code, 'disabled');
  assert.deepEqual(blogQueuePublicConfig(site), { enabled: false });
  const pending = await call('GET', '/api/admin/seo/blog/pending');
  assert.equal(pending.status, 401);
  const sales = await call('GET', '/api/admin/seo/blog/pending', { 'x-test-role': 'sales' });
  assert.equal(sales.status, 401);
});

test('an allow-listed site gets the queue, and a regulated post is absent until it is signed', async () => {
  await allow([site.site_key, other.site_key, stopSite.site_key]);
  assert.deepEqual(blogQueuePublicConfig(site), { enabled: true });
  assert.deepEqual(blogQueuePublicConfig(openSite), { enabled: false });
  clients.push({
    id: 'sc-bakeri',
    businessName: 'Eksempel Bakeri',
    developerOwnerId: 'developer:201',
    hubSite: { siteKey: site.site_key, id: site.id },
    industry: 'Bakeri',
  });
  const substance = loadClaimsData().substances.substances[0].terms[0];
  assert.ok(substance);
  await updateSite(site.site_key, (doc) => {
    doc.blogQueue = [
      readyPost('post-ready', { contentHash: 'AB'.repeat(32) }),
      readyPost('post-reg', { approval: 'asoldi+client', title: 'Klinikkens morgen', html: '<p>En rolig tekst.</p>', excerpt: 'Morgen', contentHash: 'cd'.repeat(32) }),
      readyPost('post-bad', { approval: 'asoldi+client', title: 'Tilskudd', html: `<p>Super ${substance} for deg</p>`, excerpt: 'Tilskudd', contentHash: 'ef'.repeat(32) }),
      readyPost('post-race', { contentHash: '12'.repeat(32) }),
    ];
  });
  const emptyOther = await call('GET', '/api/hub/sites/me/blog-queue', otherGood);
  assert.equal(emptyOther.status, 200);
  assert.deepEqual(emptyOther.data, { items: [] });
  const listed = await call('GET', '/api/hub/sites/me/blog-queue', good);
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.data.items.map((item) => item.id), ['post-ready', 'post-race']);
  const row = listed.data.items.find((item) => item.id === 'post-ready');
  assert.equal(row.status, 'ready');
  assert.equal(row.keyword, 'blåbær');
  assert.equal(row.title, 'Blåbærkake');
  assert.equal(row.approval, 'auto');
  assert.equal(row.contentHash, 'ab'.repeat(32));
  assert.equal(row.rel, 'nofollow');
  assert.deepEqual(row.allowedExternalDomains, ['cdn.example.invalid']);
  const delivered = readSite(site.site_key).blogQueue.find((item) => item.id === 'post-ready');
  assert.equal(delivered.status, 'delivered');
  assert.equal(delivered.contentHash, 'ab'.repeat(32));
  assert.equal(delivered.statuses.filter((entry) => entry.status === 'delivered').length, 1);
  assert.equal(readSite(site.site_key).blogQueue.find((item) => item.id === 'post-reg').status, 'pending-asoldi');
  assert.equal(JSON.stringify(listed.data).includes('Ada Kontroll'), false);
  assert.deepEqual(Object.keys(row).sort(), ['allowedExternalDomains', 'approval', 'contentHash', 'createdAt', 'excerpt', 'html', 'id', 'keyword', 'rel', 'slug', 'status', 'title']);

  const hidden = await call('GET', '/api/admin/seo/blog/pending', { 'x-test-role': 'developer', 'x-test-user': '202' });
  assert.equal(hidden.status, 200);
  assert.deepEqual(hidden.data.items, []);
  const pending = await call('GET', '/api/admin/seo/blog/pending', { 'x-test-role': 'developer', 'x-test-user': '201' });
  assert.equal(pending.status, 200);
  assert.deepEqual(pending.data.items.map((item) => item.id).sort(), ['post-bad', 'post-reg']);
  assert.equal(pending.data.items[0].salesClientId, 'sc-bakeri');
  assert.match(pending.data.items.find((item) => item.id === 'post-reg').html, /rolig tekst/);

  const refused = await call('POST', '/api/admin/seo/blog/post-reg/sign', { 'x-test-role': 'developer', 'x-test-user': '202' }, {});
  assert.equal(refused.status, 404);
  const bad = await call('POST', '/api/admin/seo/blog/post-bad/sign', { 'x-test-role': 'developer', 'x-test-user': '201' }, {});
  assert.equal(bad.status, 409);
  assert.equal(bad.data.code, 'claims');
  assert.ok(bad.data.reasons.some((reason) => reason.code === 'regulated-substance'));
  assert.equal(readSite(site.site_key).blogQueue.find((item) => item.id === 'post-bad').status, 'pending-asoldi');

  const signed = await call('POST', '/api/admin/seo/blog/post-reg/sign', { 'x-test-role': 'admin' }, {});
  assert.equal(signed.status, 200, JSON.stringify(signed.data));
  assert.equal(signed.data.status, 'ready-client');
  assert.equal(signed.data.signOff.name, 'Ada Kontroll');
  assert.equal(signed.data.signOff.role, 'admin');
  assert.match(signed.data.signOff.at, /^\d{4}-\d{2}-\d{2}T/);
  const stored = readSite(site.site_key).blogQueue.find((item) => item.id === 'post-reg');
  assert.equal(stored.status, 'ready-client');
  assert.equal(stored.signOff.role, 'admin');
  assert.match(stored.statuses.at(-1).reason, /^sign-off:Ada Kontroll/);
  const again = await call('GET', '/api/hub/sites/me/blog-queue', good);
  assert.ok(again.data.items.some((item) => item.id === 'post-reg' && item.status === 'ready-client' && item.approval === 'asoldi+client'));
  assert.equal(again.data.items.some((item) => item.id === 'post-bad'), false);
});

test('ack is idempotent for the same contentHash, and a pending-client ack sends one notice', async () => {
  const storedQueue = () => readSite(site.site_key).blogQueue;
  const ready = storedQueue().find((item) => item.id === 'post-ready');
  const signed = storedQueue().find((item) => item.id === 'post-reg');
  assert.equal(ready.status, 'delivered');
  assert.equal(signed.status, 'delivered');
  await updateSite(site.site_key, (doc) => {
    doc.blogQueue.push(readyPost('post-held'));
  });
  const heldEarly = await call('POST', '/api/hub/sites/me/blog-queue/post-held/ack', good, {
    status: 'published', slug: 'holdt', contentHash: 'ab'.repeat(32),
  });
  assert.equal(heldEarly.status, 409);
  assert.equal(heldEarly.data.code, 'not_delivered');
  assert.equal(storedQueue().find((item) => item.id === 'post-held').status, 'ready');
  const [leftGet, rightGet] = await Promise.all([
    call('GET', '/api/hub/sites/me/blog-queue', good),
    call('GET', '/api/hub/sites/me/blog-queue', good),
  ]);
  const sawHeld = [leftGet, rightGet].filter((res) => res.data.items.some((item) => item.id === 'post-held'));
  assert.equal(sawHeld.length, 1);
  assert.equal(sawHeld[0].data.items.find((item) => item.id === 'post-held').status, 'ready');
  assert.equal(storedQueue().find((item) => item.id === 'post-held').status, 'delivered');
  assert.equal(storedQueue().find((item) => item.id === 'post-held').statuses.filter((entry) => entry.status === 'delivered').length, 1);
  const wrong = await call('POST', `/api/hub/sites/me/blog-queue/${ready.id}/ack`, good, { status: 'published', slug: 'blåbærkake', contentHash: 'b'.repeat(64) });
  assert.equal(wrong.status, 409);
  assert.equal(wrong.data.code, 'content');
  const outside = await call('POST', '/api/hub/sites/me/blog-queue/post-ready/ack', otherGood, { status: 'published', slug: 'blåbærkake', contentHash: ready.contentHash });
  assert.equal(outside.status, 404);
  const badCadence = await call('POST', `/api/hub/sites/me/blog-queue/${ready.id}/ack`, good, { status: 'elsewhere', slug: 'blåbærkake', contentHash: ready.contentHash });
  assert.equal(badCadence.status, 400);
  const first = await call('POST', `/api/hub/sites/me/blog-queue/${ready.id}/ack`, good, { status: 'published', slug: 'blåbærkake', contentHash: ready.contentHash });
  assert.equal(first.status, 200);
  assert.equal(first.data.status, 'published');
  assert.equal(first.data.idempotent, false);
  const second = await call('POST', `/api/hub/sites/me/blog-queue/${ready.id}/ack`, good, { status: 'pending-client', slug: 'annen', contentHash: ready.contentHash });
  assert.equal(second.status, 200);
  assert.equal(second.data.idempotent, true);
  assert.equal(second.data.status, 'published');
  const saved = readSite(site.site_key).blogQueue.find((item) => item.id === 'post-ready');
  assert.equal(saved.status, 'published');
  assert.equal(saved.slug, 'blåbærkake');
  assert.equal(saved.html, '');
  assert.equal(saved.statuses.filter((entry) => entry.status === 'published').length, 1);
  assert.equal(notices.length, 0);

  const waiting = await call('POST', `/api/hub/sites/me/blog-queue/${signed.id}/ack`, good, {
    status: 'pending-client', slug: 'klinikkens-morgen', contentHash: signed.contentHash,
  });
  assert.equal(waiting.status, 200);
  assert.equal(waiting.data.status, 'pending-client');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].siteId, site.id);
  assert.equal(notices[0].body.kind, 'post-approval');
  assert.equal(notices[0].body.dedupeKey, 'post-approval:post-reg');
  assert.equal(JSON.stringify(notices[0].body).includes('@'), false);
  const repeat = await call('POST', `/api/hub/sites/me/blog-queue/${signed.id}/ack`, good, {
    status: 'pending-client', slug: 'klinikkens-morgen', contentHash: signed.contentHash,
  });
  assert.equal(repeat.status, 200);
  assert.equal(repeat.data.idempotent, true);
  assert.equal(notices.length, 1);

  const race = storedQueue().find((item) => item.id === 'post-race');
  const [left, right] = await Promise.all([
    call('POST', '/api/hub/sites/me/blog-queue/post-race/ack', good, { status: 'published', slug: 'om-igjen', contentHash: race.contentHash }),
    call('POST', '/api/hub/sites/me/blog-queue/post-race/ack', good, { status: 'published', slug: 'om-igjen', contentHash: race.contentHash }),
  ]);
  assert.deepEqual([left.status, right.status], [200, 200]);
  const raced = readSite(site.site_key).blogQueue.find((item) => item.id === 'post-race');
  assert.equal(raced.status, 'published');
  assert.equal(raced.statuses.filter((entry) => entry.status === 'published').length, 1);
});

test('cadence outside 0-3 is 400, and 0 stops generation on the next tick', async () => {
  for (const cadence of [-1, 4, 1.5, '2', null, true]) {
    const res = await call('PUT', '/api/hub/sites/me/blog-settings', stopGood, { cadence });
    assert.equal(res.status, 400, String(cadence));
    assert.equal(res.data.code, 'bad_request');
  }
  const missing = await call('PUT', '/api/hub/sites/me/blog-settings', stopGood, {});
  assert.equal(missing.status, 400);
  const zero = await call('PUT', '/api/hub/sites/me/blog-settings', stopGood, { cadence: 0 });
  assert.equal(zero.status, 200);
  assert.deepEqual(zero.data, { cadence: 0 });
  assert.equal(hub.getSiteById(stopSite.id).cadence, 0);
  assert.equal(hub.getSiteById(stopSite.id).postsPerWeek, 0);
  assert.equal(hub.getAllSites().find((row) => row.id === stopSite.id).cadence, 0);
  const readZero = await call('GET', '/api/hub/sites/me/blog-settings', stopGood);
  assert.equal(readZero.status, 200);
  assert.deepEqual(readZero.data, { cadence: blogPostsPerWeek(hub.getSiteById(stopSite.id), null) });
  assert.equal(readZero.data.cadence, 0);
  assert.equal(readZero.headers.get('cache-control'), 'no-store');
  const three = await call('PUT', '/api/hub/sites/me/blog-settings', good, { cadence: 3 });
  assert.equal(three.status, 200);
  assert.equal(hub.getSiteById(site.id).cadence, 3);
  assert.equal(hub.getSiteById(site.id).postsPerWeek, 3);
  const readThree = await call('GET', '/api/hub/sites/me/blog-settings', good);
  assert.deepEqual(readThree.data, { cadence: 3 });
  const back = await call('PUT', '/api/hub/sites/me/blog-settings', good, { cadence: 1 });
  assert.equal(back.status, 200);

  const tick = await runBlogQueueTick({
    settings: {
      seo: {
        jobGating: { enabled: false, mode: 'shadow', paused: null },
        blogQueue: { enabled: true, mode: 'auto', paused: null },
      },
    },
    seoSettings: { safeMode: { schedulers: { 'blog-scheduler': { allowSites: [openSite.site_key, stopSite.site_key] } } } },
    sites: [
      { ...hub.getSiteById(openSite.id), keywords: ['kafé'] },
      // A stale postsPerWeek must not override the cadence the PUT just stored.
      { ...hub.getSiteById(stopSite.id), postsPerWeek: 3, keywords: ['kafé'] },
    ],
    clientForSite: () => null,
    generate: () => ({ ok: true, title: 'Morgenkaffe', html: '<p>Nytraktet.</p>', excerpt: 'Kaffe' }),
    now: '2026-06-01T08:30:00.000Z',
  });
  const openRow = tick.results.find((row) => row.siteKey === openSite.site_key);
  const stopRow = tick.results.find((row) => row.siteKey === stopSite.site_key);
  assert.equal(openRow.action, 'queued', JSON.stringify(tick.results));
  assert.equal(readSite(openSite.site_key).blogQueue.length, 1);
  assert.notEqual(stopRow.action, 'queued', JSON.stringify(stopRow));
  assert.equal(readSite(stopSite.site_key).blogQueue.length, 0);
});

test('the developer panel lists posts waiting for approval, and the probe lists the new routes as dark', () => {
  const panel = readFileSync(new URL('../app/pages/developer/DeveloperSeoPanel.tsx', import.meta.url), 'utf8');
  assert.match(panel, /Innlegg som venter på Asoldi-godkjenning/);
  assert.match(panel, /Godkjenn/);
  assert.match(panel, /\/admin\/seo\/blog\/pending/);
  assert.match(panel, /\/admin\/seo\/blog\//);
  assert.doesNotMatch(panel, /dangerouslySetInnerHTML|innerHTML/);
  const probe = JSON.parse(readFileSync(new URL('./ship/probe-routes.json', import.meta.url), 'utf8'));
  const paths = probe.routes.filter((row) => String(row.path).includes('blog')).map((row) => `${row.method} ${row.path} ${row.expect}`);
  assert.deepEqual(paths, [
    'GET /api/hub/sites/me/blog-queue dark',
    'POST /api/hub/sites/me/blog-queue/post-x/ack dark',
    'GET /api/hub/sites/me/blog-settings dark',
    'PUT /api/hub/sites/me/blog-settings dark',
    'GET /api/admin/seo/blog/pending dark',
    'POST /api/admin/seo/blog/post-x/sign dark',
  ]);
  const serverSource = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  assert.match(serverSource, /blogQueue: blogQueuePublicConfig\(site\)/);
});

test('a lost ack is served again after 60 minutes, not before, and two pulls cannot both take it', async () => {
  const id = 'post-lease';
  await updateSite(site.site_key, (doc) => {
    doc.blogQueue.push(readyPost(id, { at: new Date(Date.now() - 1000).toISOString() }));
  });
  clock = Date.now();
  const stored = () => readSite(site.site_key).blogQueue.find((item) => item.id === id);
  const first = await call('GET', '/api/hub/sites/me/blog-queue', good);
  assert.equal(first.status, 200);
  assert.equal(first.data.items.some((item) => item.id === id), true);
  assert.equal(stored().status, 'delivered');
  assert.equal(stored().serveCount, 1);
  assert.equal(stored().statuses.filter((entry) => entry.status === 'delivered').length, 1);

  clock += 59 * 60 * 1000;
  const early = await call('GET', '/api/hub/sites/me/blog-queue', good);
  assert.equal(early.data.items.some((item) => item.id === id), false);
  assert.equal(stored().serveCount, 1);

  clock += 60 * 1000;
  const [left, right] = await Promise.all([
    call('GET', '/api/hub/sites/me/blog-queue', good),
    call('GET', '/api/hub/sites/me/blog-queue', good),
  ]);
  const saw = [left, right].filter((res) => res.data.items.some((item) => item.id === id));
  assert.equal(saw.length, 1);
  assert.equal(stored().status, 'delivered');
  assert.equal(stored().serveCount, 2);
  assert.equal(stored().statuses.filter((entry) => entry.status === 'delivered').length, 1);

  for (let n = 0; n < 9; n += 1) {
    clock += 60 * 60 * 1000;
    const again = await call('GET', '/api/hub/sites/me/blog-queue', good);
    assert.equal(again.status, 200);
    assert.equal(again.data.items.some((item) => item.id === id), true, `re-serve ${n + 2}`);
  }
  assert.equal(stored().serveCount, 11);
  clock += 60 * 60 * 1000;
  const capped = await call('GET', '/api/hub/sites/me/blog-queue', good);
  assert.equal(capped.data.items.some((item) => item.id === id), false);
  assert.equal(stored().serveCount, 11);
  assert.equal(stored().status, 'delivered');
});

test('a pull returns at most 20 items or about 900 KB, and only those are marked delivered', async () => {
  const base = Date.parse('2026-06-10T00:00:00.000Z');
  const ids = Array.from({ length: 21 }, (_unused, i) => `post-cap-${i}`);
  await updateSite(site.site_key, (doc) => {
    for (let i = 0; i < ids.length; i += 1) {
      doc.blogQueue.push(readyPost(ids[i], {
        at: new Date(base + i * 1000).toISOString(),
        title: `Innlegg ${i}`,
        html: '<p>Liten.</p>',
      }));
    }
  });
  const pulled = await call('GET', '/api/hub/sites/me/blog-queue', good);
  assert.equal(pulled.status, 200);
  assert.equal(pulled.data.items.length, 20);
  assert.equal(pulled.data.items.some((item) => item.id === ids[20]), false);
  const saved = readSite(site.site_key).blogQueue;
  assert.equal(saved.find((item) => item.id === ids[0]).status, 'delivered');
  assert.equal(saved.find((item) => item.id === ids[19]).status, 'delivered');
  assert.equal(saved.find((item) => item.id === ids[20]).status, 'ready');

  const big = `<p>${'x'.repeat(500 * 1024)}</p>`;
  await updateSite(stopSite.site_key, (doc) => {
    doc.blogQueue = [
      readyPost('post-big-a', { siteKey: stopSite.site_key, at: '2026-06-11T00:00:00.000Z', html: big, title: 'Stor A' }),
      readyPost('post-big-b', { siteKey: stopSite.site_key, at: '2026-06-11T00:00:01.000Z', html: big, title: 'Stor B' }),
    ];
  });
  const sized = await call('GET', '/api/hub/sites/me/blog-queue', stopGood);
  assert.equal(sized.status, 200);
  assert.equal(sized.data.items.length, 1);
  assert.equal(sized.data.items[0].id, 'post-big-a');
  assert.ok(Buffer.byteLength(JSON.stringify(sized.data), 'utf8') <= 900 * 1024);
  const stopQueue = readSite(stopSite.site_key).blogQueue;
  assert.equal(stopQueue.find((item) => item.id === 'post-big-a').status, 'delivered');
  assert.equal(stopQueue.find((item) => item.id === 'post-big-b').status, 'ready');
});

test('publishing a pending-client post is a real ack, and a failed ack keeps an empty slug off the stored one', async () => {
  await updateSite(site.site_key, (doc) => {
    doc.blogQueue.push(readyPost('post-publish', { slug: 'forst' }));
    doc.blogQueue.push(readyPost('post-keep-slug', { slug: 'behold-meg' }));
  });
  const pulled = await call('GET', '/api/hub/sites/me/blog-queue', good);
  assert.equal(pulled.status, 200);
  const hash = 'ab'.repeat(32);
  const waiting = await call('POST', '/api/hub/sites/me/blog-queue/post-publish/ack', good, {
    status: 'pending-client', slug: 'forst', contentHash: hash,
  });
  assert.equal(waiting.status, 200);
  assert.equal(waiting.data.idempotent, false);
  const published = await call('POST', '/api/hub/sites/me/blog-queue/post-publish/ack', good, {
    status: 'published', slug: 'forst', contentHash: hash,
  });
  assert.equal(published.status, 200);
  assert.equal(published.data.idempotent, false);
  assert.equal(published.data.status, 'published');
  const saved = readSite(site.site_key).blogQueue.find((item) => item.id === 'post-publish');
  assert.equal(saved.status, 'published');
  assert.equal(saved.statuses.filter((entry) => entry.status === 'published').length, 1);
  const repeat = await call('POST', '/api/hub/sites/me/blog-queue/post-publish/ack', good, {
    status: 'published', slug: 'annen', contentHash: hash,
  });
  assert.equal(repeat.status, 200);
  assert.equal(repeat.data.idempotent, true);
  assert.equal(repeat.data.status, 'published');
  assert.equal(readSite(site.site_key).blogQueue.find((item) => item.id === 'post-publish').slug, 'forst');

  const failed = await call('POST', '/api/hub/sites/me/blog-queue/post-keep-slug/ack', good, {
    status: 'ack-failed', slug: '', contentHash: hash,
  });
  assert.equal(failed.status, 200);
  assert.equal(failed.data.status, 'ack-failed');
  const kept = readSite(site.site_key).blogQueue.find((item) => item.id === 'post-keep-slug');
  assert.equal(kept.slug, 'behold-meg');
});

test('saving cadence is limited to 50 times a day for one site', async () => {
  clock = Date.now() + 3 * 24 * 60 * 60 * 1000;
  for (let i = 0; i < 50; i += 1) {
    const res = await call('PUT', '/api/hub/sites/me/blog-settings', stopGood, { cadence: i % 2 });
    assert.equal(res.status, 200, String(i));
  }
  const blocked = await call('PUT', '/api/hub/sites/me/blog-settings', stopGood, { cadence: 1 });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.data.code, 'rate_limited');
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  const otherSite = await call('PUT', '/api/hub/sites/me/blog-settings', good, { cadence: 1 });
  assert.equal(otherSite.status, 200);
});

test('the pending list is read once and a sales client filter applies before the cap', async () => {
  const odd = hub.createSite({ name: 'Eksempel Nokkel', domain: 'nokkel.example', site_key: 'BakeriKey', websitePlan: 'tier-2-seo' });
  clients.push({
    id: 'sc-bakerikey',
    businessName: 'Eksempel Nokkel',
    developerOwnerId: 'developer:201',
    hubSite: { siteKey: 'BakeriKey', id: odd.id },
  });
  clients.push({
    id: 'sc-other',
    businessName: 'Eksempel Bakeri To',
    developerOwnerId: 'developer:201',
    hubSite: { siteKey: other.site_key, id: other.id },
  });
  let oddItem = queue.newQueuedPost({ id: 'post-odd-key', siteKey: 'BakeriKey', keyword: 'rundstykke', at: AT, approval: 'asoldi+client' });
  oddItem = queue.withBlogStatus(oddItem, 'drafting', { at: AT });
  oddItem = { ...oddItem, title: 'Rundstykke', html: '<p>Lunt.</p>', excerpt: 'Brød', contentHash: 'aa'.repeat(32) };
  oddItem = queue.withBlogStatus(oddItem, 'pending-asoldi', { at: AT });
  await updateSite('BakeriKey', (doc) => { doc.blogQueue = [oddItem]; });

  const base = Date.parse('2026-06-20T00:00:00.000Z');
  await updateSite(site.site_key, (doc) => {
    for (let i = 0; i < 51; i += 1) {
      doc.blogQueue.push(readyPost(`post-wait-${i}`, {
        approval: 'asoldi+client',
        at: new Date(base + i * 1000).toISOString(),
        title: `Venter ${i}`,
      }));
    }
  });
  await updateSite(other.site_key, (doc) => {
    doc.blogQueue = [readyPost('post-other-wait', {
      siteKey: other.site_key,
      approval: 'asoldi+client',
      at: '2026-12-01T00:00:00.000Z',
      title: 'Den andre',
    })];
  });

  const before = salesIndexReads;
  const headers = { 'x-test-role': 'developer', 'x-test-user': '201' };
  const all = await call('GET', '/api/admin/seo/blog/pending', headers);
  assert.equal(all.status, 200);
  assert.equal(all.data.items.length, 50);
  assert.equal(all.data.items.some((item) => item.id === 'post-other-wait'), false);
  assert.equal(salesIndexReads - before, 1);
  const filtered = await call('GET', '/api/admin/seo/blog/pending?salesClientId=sc-other', headers);
  assert.equal(filtered.status, 200);
  assert.deepEqual(filtered.data.items.map((item) => item.id), ['post-other-wait']);
  const oddList = await call('GET', '/api/admin/seo/blog/pending?salesClientId=sc-bakerikey', headers);
  assert.equal(oddList.status, 200);
  assert.equal(oddList.data.items.length, 1);
  assert.equal(oddList.data.items[0].id, 'post-odd-key');
  assert.equal(oddList.data.items[0].siteKey, 'BakeriKey');
  assert.equal(oddList.data.items[0].salesClientId, 'sc-bakerikey');
});

test('a tick, a pull and an ack agree on the sha256 of the html', async () => {
  const html = '<p>Lang heving.</p>';
  const tick = await runBlogQueueTick({
    settings: {
      seo: {
        jobGating: { enabled: false, mode: 'shadow', paused: null },
        blogQueue: { enabled: true, mode: 'auto', paused: null },
      },
    },
    seoSettings: { safeMode: { schedulers: { 'blog-scheduler': { allowSites: [other.site_key] } } } },
    sites: [{ ...hub.getSiteById(other.id), keywords: ['surdeig'] }],
    clientForSite: () => null,
    generate: () => ({ ok: true, title: 'Surdeig', html, excerpt: 'Brød' }),
    // After the waiting post of this site, which is dated 2026-12-01; a post dated later than the tick holds a slot.
    now: '2026-12-09T08:30:00.000Z',
  });
  const row = tick.results.find((item) => item.siteKey === other.site_key);
  assert.equal(row.status, 'ready', JSON.stringify(row));
  const pulled = await call('GET', '/api/hub/sites/me/blog-queue', otherGood);
  assert.equal(pulled.status, 200);
  const item = pulled.data.items.find((entry) => entry.id === row.id);
  assert.ok(item);
  assert.equal(item.contentHash, createHash('sha256').update(item.html, 'utf8').digest('hex'));
  assert.equal(item.html, html);
  const acked = await call('POST', `/api/hub/sites/me/blog-queue/${item.id}/ack`, otherGood, {
    status: 'published', slug: 'surdeig', contentHash: item.contentHash,
  });
  assert.equal(acked.status, 200, JSON.stringify(acked.data));
  assert.equal(acked.data.status, 'published');
  assert.equal(acked.data.idempotent, false);
});

test('a refusal ack with a long reason and many long terms is cut to the limits, not refused', async () => {
  const { cleanReason, cleanBlockedTerms } = await import('../lib/routes/blog-queue-routes.js');
  assert.equal(cleanReason('x'.repeat(500)).length, 200);
  assert.equal(cleanReason('a\u0000b'), 'ab');
  const terms = cleanBlockedTerms(Array.from({ length: 50 }, (_, i) => `term ${i} ` + 'y'.repeat(120)));
  assert.equal(terms.length, 20);
  assert.ok(terms.every((t) => t.length <= 80));
  assert.deepEqual(cleanBlockedTerms(['a', 'a', '', 5, ' b ']), ['a', 'b']);
  assert.equal(cleanBlockedTerms('nope'), null);
});

test('a client-approved post that lost its sign-off is not served again, and one with its sign-off is', async () => {
  const id = 'post-lost-signoff';
  await updateSite(site.site_key, (doc) => {
    const pending = readyPost(id, { approval: 'asoldi+client', at: new Date(Date.now() - 2000).toISOString() });
    doc.blogQueue.push(queue.signOffBlogPost(pending, { at: new Date(Date.now() - 1000).toISOString(), name: 'Eksempel Person', role: 'redaktør' }));
  });
  clock = Date.now();
  const stored = () => readSite(site.site_key).blogQueue.find((item) => item.id === id);
  const first = await call('GET', '/api/hub/sites/me/blog-queue', good);
  assert.equal(first.data.items.some((item) => item.id === id), true);
  assert.equal(stored().status, 'delivered');
  const signOff = stored().signOff;
  assert.ok(signOff);

  await updateSite(site.site_key, (doc) => {
    const row = doc.blogQueue.find((item) => item.id === id);
    delete row.signOff;
  });
  clock += 61 * 60 * 1000;
  const lost = await call('GET', '/api/hub/sites/me/blog-queue', good);
  assert.equal(lost.data.items.some((item) => item.id === id), false);
  assert.equal(stored().serveCount, 1);

  await updateSite(site.site_key, (doc) => {
    doc.blogQueue.find((item) => item.id === id).signOff = signOff;
  });
  const back = await call('GET', '/api/hub/sites/me/blog-queue', good);
  assert.equal(back.data.items.some((item) => item.id === id), true);
  assert.equal(stored().serveCount, 2);
});
