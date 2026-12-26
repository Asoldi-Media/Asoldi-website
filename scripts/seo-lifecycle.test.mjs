// SEO cancellation, downgrade, retention and deletion. Fixtures are invented.
// Run: node --test scripts/seo-lifecycle.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

// The hub site file for the token revoke test lives in its own data dir.
const hubDir = mkdtempSync(join(tmpdir(), 'asoldi-seo-life-hub-'));
process.env.APP_DATA_DIR = hubDir;
test.after(() => rmSync(hubDir, { recursive: true, force: true }));

const { createSeoOpsStore } = await import('../lib/seo-ops/store.js');
const { newQueuedPost } = await import('../lib/seo-ops/blog-queue.js');
const lifecycle = await import('../lib/seo-ops/lifecycle.js');
const { runBlogQueueTick } = await import('../lib/seo-ops/blog-scheduler.js');
const { decideSeoJob } = await import('../lib/seo-ops/job-gating.js');

const NOW = '2026-06-01T10:00:00.000Z';
const quietRevoke = () => {};

function tempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'asoldi-seo-life-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, store: createSeoOpsStore({ dataDir: dir, backupKeep: 3, now: () => new Date(NOW) }) };
}

function published(siteKey, id, href) {
  return {
    id,
    siteKey,
    status: 'published',
    html: `<p>Les <a href="${href}">mer</a>.</p>`,
    networkLink: { href },
    createdAt: NOW,
    updatedAt: NOW,
    statuses: [{ status: 'published', at: NOW }],
  };
}

function backups(dir, prefix) {
  const folder = join(dir, 'backups');
  if (!existsSync(folder)) return [];
  return readdirSync(folder).filter((name) => name.startsWith(prefix));
}

test('a cancelled site makes no outbound or paid call and leaves the link network', async (t) => {
  const { dir, store } = tempStore(t);
  const siteKey = 'site-fjord';
  const other = 'site-other';
  const queue = [newQueuedPost({ id: 'queued-1', siteKey, keyword: 'takrenne', at: NOW })];
  for (let i = 0; i < 55; i += 1) queue.push(published(siteKey, `pub-${i}`, `https://partner-${i}.example/om`));
  await store.updateSite(siteKey, (doc) => {
    doc.domain = 'fjordverksted.example';
    doc.blogQueue = queue;
  });
  await store.updateGlobal('linkNetwork', () => ({
    version: 1,
    members: [siteKey, other],
    edges: [{ from: siteKey, to: other, fromHost: 'fjordverksted.example', toHost: 'other.example', assignedAt: NOW }],
    history: [{ from: siteKey, to: other, removedAt: NOW }],
  }));

  const result = await lifecycle.applySeoLifecycle({
    siteKey,
    event: 'cancelled',
    now: NOW,
    store,
    safeMode: false,
    revokeLocalBlogToken: quietRevoke,
  });
  assert.deepEqual(result.errors, []);
  assert.equal(result.noop, false);
  const saved = store.readSite(siteKey);
  assert.equal(saved.blogQueue.find((item) => item.id === 'queued-1').status, 'stopped');
  assert.equal(saved.blogQueue.filter((item) => item.status === 'published').length, 55);
  assert.equal(saved.stopped['seo.tracking'], true);
  assert.equal(saved.stopped['seo.reports'], true);
  assert.equal(saved.stopped['blog.autoPosts'], true);
  assert.equal(saved.stopped['seo.tracking.aiAssistants'], true);
  assert.equal(saved.stopped['seo.linkNetwork'], true);
  assert.equal(saved.manualLinkPosts.length, 50);
  const graph = store.readGlobal('linkNetwork');
  assert.deepEqual(graph.members, [other]);
  assert.equal(graph.edges.some((edge) => edge.from === siteKey || edge.to === siteKey), false);
  assert.equal(graph.history.some((edge) => edge.from === siteKey || edge.to === siteKey), false);
  assert.equal(readFileSync(join(dir, 'seo-ops', 'link-network.json'), 'utf8').includes(siteKey), false);

  const gate = decideSeoJob({
    job: 'blog-scheduler',
    site: { websitePlan: 'tier-2-seo', features: { blog: true }, stopped: saved.stopped },
    legacy: true,
  });
  assert.equal(gate.allowed, false);
  assert.equal(gate.reason, 'lifecycle-stopped');
  const maps = decideSeoJob({
    job: 'rank-tracker.maps',
    site: { websitePlan: 'tier-2-seo', stopped: { 'seo.tracking': true } },
    legacy: true,
  });
  assert.equal(maps.allowed, false);
  assert.equal(maps.reason, 'lifecycle-stopped');
  let generated = 0;
  const tick = await runBlogQueueTick({
    store,
    now: NOW,
    settings: { seo: { blogQueue: { enabled: true, mode: 'auto', paused: null }, jobGating: { enabled: false } } },
    seoSettings: { safeMode: { schedulers: { 'blog-scheduler': { allowSites: [siteKey] } } } },
    sites: [{
      id: siteKey,
      site_key: siteKey,
      name: 'Fjordverksted',
      websitePlan: 'tier-2-seo',
      features: { blog: true, analytics: true },
      postsPerWeek: 1,
      keywords: ['takrenne'],
    }],
    clientForSite: () => null,
    generate() { generated += 1; return { title: 'Takk', html: '<p>Hei</p>' }; },
  });
  assert.equal(generated, 0);
  assert.equal(tick.results[0].action, 'lifecycle-stopped');
  assert.equal(tick.wrote, false);
});

test('a second identical cancellation changes nothing', async (t) => {
  const { dir, store } = tempStore(t);
  const siteKey = 'site-fjord';
  const calls = [];
  await store.updateSite(siteKey, (doc) => {
    doc.blogQueue = [newQueuedPost({ id: 'queued-1', siteKey, keyword: 'takrenne', at: NOW })];
  });
  await store.updateGlobal('linkNetwork', () => ({ version: 1, members: [siteKey], edges: [], history: [] }));
  const input = {
    siteKey,
    event: 'cancelled',
    now: NOW,
    store,
    safeMode: false,
    revokeLocalBlogToken() { calls.push('revoke'); },
  };
  const first = await lifecycle.applySeoLifecycle(input);
  assert.deepEqual(first.errors, []);
  assert.equal(calls.length, 1);
  const siteFile = readFileSync(store.sitePath(siteKey), 'utf8');
  const networkFile = readFileSync(join(dir, 'seo-ops', 'link-network.json'), 'utf8');
  const second = await lifecycle.applySeoLifecycle(input);
  assert.equal(second.noop, true);
  assert.equal(second.changed, false);
  assert.deepEqual(second.errors, []);
  assert.equal(readFileSync(store.sitePath(siteKey), 'utf8'), siteFile);
  assert.equal(readFileSync(join(dir, 'seo-ops', 'link-network.json'), 'utf8'), networkFile);
  assert.equal(calls.length, 1);
});

test('a downgrade stops only the features the new plan drops', async (t) => {
  const { store } = tempStore(t);
  const kept = 'site-kept';
  const dropped = 'site-dropped';
  await store.updateSite(kept, (doc) => {
    doc.blogQueue = [newQueuedPost({ id: 'queued-kept', siteKey: kept, keyword: 'takrenne', at: NOW })];
  });
  await store.updateSite(dropped, (doc) => {
    doc.blogQueue = [newQueuedPost({ id: 'queued-drop', siteKey: dropped, keyword: 'takrenne', at: NOW })];
  });
  await store.updateGlobal('linkNetwork', () => ({
    version: 1,
    members: [kept, dropped],
    edges: [{ from: kept, to: dropped, assignedAt: NOW }],
    history: [],
  }));
  const tier2 = { websitePlan: 'tier-2-seo', sitePlan: { tierId: 'tier-2-seo' } };
  const tier1 = { websitePlan: 'tier-1-standard', sitePlan: { tierId: 'tier-1-standard' } };

  const partial = await lifecycle.applySeoLifecycle({
    siteKey: kept, event: 'downgraded', plan: tier2, now: NOW, store, safeMode: false,
  });
  assert.deepEqual(partial.errors, []);
  const keptDoc = store.readSite(kept);
  assert.equal(keptDoc.stopped?.['seo.reports.advanced'], undefined, 'a child stays unflagged while seo.reports stays on');
  assert.equal(keptDoc.stopped?.['blog.autoPosts'], undefined);
  assert.equal(keptDoc.stopped?.['seo.tracking'], undefined);
  assert.equal(keptDoc.stopped?.['seo.linkNetwork'], undefined);
  assert.equal(keptDoc.blogQueue[0].status, 'queued');

  const full = await lifecycle.applySeoLifecycle({
    siteKey: dropped, event: 'downgraded', plan: tier1, now: NOW, store, safeMode: false, revokeLocalBlogToken: quietRevoke,
  });
  assert.deepEqual(full.errors, []);
  const droppedDoc = store.readSite(dropped);
  assert.equal(droppedDoc.blogQueue[0].status, 'stopped');
  assert.equal(droppedDoc.stopped['blog.autoPosts'], true);
  assert.equal(droppedDoc.stopped['seo.tracking'], true);
  assert.equal(droppedDoc.stopped['seo.linkNetwork'], true);
  assert.equal(droppedDoc.stopped['seo.localPack'], true);
  assert.equal(droppedDoc.stopped['seo.liveAudit'], true);
  assert.equal(droppedDoc.stopped['seo.searchConsole'], true);
  const graph = store.readGlobal('linkNetwork');
  assert.equal(graph.members.includes(kept), true);
  assert.equal(graph.members.includes(dropped), false);
  assert.equal(graph.edges.some((edge) => edge.from === dropped || edge.to === dropped), false);
});

test('safe mode makes no network call and does not revoke tokens over the network', async (t) => {
  const { store } = tempStore(t);
  const siteKey = 'site-fjord';
  let network = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    network += 1;
    throw new Error('network');
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  await store.updateSite(siteKey, (doc) => {
    doc.blogQueue = [newQueuedPost({ id: 'queued-1', siteKey, keyword: 'takrenne', at: NOW })];
  });
  const tokenStore = {
    revokeAll() { network += 1; },
    revokeForSite() { network += 1; },
    revokeBlogQueueTokens() { network += 1; },
  };
  let localRevokes = 0;
  const result = await lifecycle.applySeoLifecycle({
    siteKey,
    event: 'paused',
    now: NOW,
    store,
    safeMode: true,
    tokenStore,
    revokeLocalBlogToken() { localRevokes += 1; },
  });
  assert.deepEqual(result.errors, []);
  assert.equal(network, 0);
  assert.equal(localRevokes, 1);
  assert.equal(store.readSite(siteKey).stopped['blog.autoPosts'], true);
  assert.equal(store.readSite(siteKey).blogQueue[0].status, 'stopped');
});

test('deletion removes the client file, the site file and their backups once each', async (t) => {
  const { dir, store } = tempStore(t);
  const id = 'sc-fjord';
  const otherId = 'sc-other';
  const siteKey = 'site-fjord';
  const otherSite = 'site-other';
  await store.updateClient(id, (doc) => { doc.note = 'first'; });
  await store.updateClient(id, (doc) => { doc.note = 'second'; });
  await store.updateSite(siteKey, (doc) => {
    doc.salesClientId = id;
    doc.reports.push({ summary: 'one' });
  });
  await store.updateSite(siteKey, (doc) => { doc.reports.push({ summary: 'two' }); });
  await store.updateClient(otherId, (doc) => { doc.note = 'keep'; });
  await store.updateSite(otherSite, (doc) => {
    doc.salesClientId = otherId;
    doc.reports.push({ summary: 'keep' });
  });
  assert.ok(backups(dir, `seo-ops__clients__${id}.json.`).length > 0);
  assert.ok(backups(dir, `seo-ops__sites__${siteKey}.json.`).length > 0);

  const result = await lifecycle.deleteClientSeoData(id, { store, dataDir: dir });
  assert.equal(result.status, 'complete');
  assert.equal(existsSync(store.clientPath(id)), false);
  assert.equal(existsSync(store.sitePath(siteKey)), false);
  assert.deepEqual(backups(dir, `seo-ops__clients__${id}.json`), []);
  assert.deepEqual(backups(dir, `seo-ops__sites__${siteKey}.json`), []);
  assert.equal(existsSync(store.clientPath(otherId)), true);
  assert.equal(store.readSite(otherSite).salesClientId, otherId);
  assert.ok(result.files.includes(`seo-ops/clients/${id}.json`));
  assert.ok(result.files.includes(`seo-ops/sites/${siteKey}.json`));
  assert.ok(result.files.some((file) => file.startsWith(`backups/seo-ops__clients__${id}.json.`)));
  assert.ok(result.files.some((file) => file.startsWith(`backups/seo-ops__sites__${siteKey}.json.`)));
  assert.equal(new Set(result.files).size, result.files.length);
  assert.equal(result.files.some((file) => file.includes(otherId) || file.includes(otherSite)), false);
});

test('a file that cannot be parsed makes deletion incomplete and is not replaced', async (t) => {
  const { dir, store } = tempStore(t);
  const id = 'sc-fjord';
  const siteKey = 'site-fjord';
  const clientFile = store.clientPath(id);
  const siteFile = store.sitePath(siteKey);
  mkdirSync(dirname(clientFile), { recursive: true });
  mkdirSync(dirname(siteFile), { recursive: true });
  const clientBytes = '{not-json';
  const siteBytes = `{"salesClientId":"${id}","blogQueue":[`;
  writeFileSync(clientFile, clientBytes);
  writeFileSync(siteFile, siteBytes);

  const result = await lifecycle.deleteClientSeoData(id, { store, dataDir: dir });
  assert.equal(result.status, 'incomplete');
  assert.equal(readFileSync(clientFile, 'utf8'), clientBytes);
  assert.equal(readFileSync(siteFile, 'utf8'), siteBytes);
  assert.deepEqual(result.files, []);
});

test('one failing step is recorded and the others still run', async (t) => {
  const { store } = tempStore(t);
  const siteKey = 'site-fjord';
  await store.updateSite(siteKey, (doc) => {
    doc.blogQueue = [newQueuedPost({ id: 'queued-1', siteKey, keyword: 'takrenne', at: NOW })];
  });
  await store.updateGlobal('linkNetwork', () => ({ version: 1, members: [siteKey], edges: [], history: [] }));
  const result = await lifecycle.applySeoLifecycle({
    siteKey,
    event: 'cancelled',
    now: NOW,
    store,
    safeMode: false,
    revokeLocalBlogToken: quietRevoke,
    linkNetwork: { removeSite() { throw new Error('disk full'); } },
  });
  assert.equal(result.errors.includes('link-network'), true);
  assert.equal(store.readSite(siteKey).blogQueue[0].status, 'stopped');
  assert.equal(store.readGlobal('linkNetwork').members.includes(siteKey), false);
});

test('retention drops rank snapshots after 24 months, reports after 26 months and AI checks after 12 months, and keeps rows without a date', () => {
  const now = new Date('2026-12-01T00:00:00.000Z');
  const doc = {
    siteKey: 'site-fjord',
    ranks: {
      snapshots: [
        { ranAt: '2024-01-01T00:00:00.000Z', keywords: [] },
        { ranAt: '2026-11-01T00:00:00.000Z', keywords: [] },
        { keywords: [], note: 'undated' },
      ],
      monthly: [],
    },
    reports: [
      { summary: 'old', generatedAt: '2024-01-01T00:00:00.000Z' },
      { summary: 'new', generatedAt: '2026-11-01T00:00:00.000Z' },
      { summary: 'undated' },
    ],
    blogQueue: [],
    aiVisibility: {
      checks: [
        { at: '2025-01-01T00:00:00.000Z', engine: 'chatgpt' },
        { at: '2026-11-01T00:00:00.000Z', engine: 'chatgpt' },
        { engine: 'undated' },
      ],
    },
  };
  lifecycle.applySeoRetention(doc, now);
  assert.deepEqual(doc.ranks.snapshots.map((row) => row.ranAt || row.note), ['2026-11-01T00:00:00.000Z', 'undated']);
  assert.deepEqual(doc.reports.map((row) => row.summary), ['new', 'undated']);
  assert.deepEqual(doc.aiVisibility.checks.map((row) => row.at || row.engine), ['2026-11-01T00:00:00.000Z', 'undated']);
});

test('an unknown or empty plan records plan and stops nothing', async (t) => {
  const { store } = tempStore(t);
  const queued = (siteKey) => {
    return store.updateSite(siteKey, (doc) => {
      doc.blogQueue = [newQueuedPost({ id: 'queued-1', siteKey, keyword: 'takrenne', at: NOW })];
    });
  };
  await queued('site-empty');
  await queued('site-typo');
  await queued('site-ok');
  const empty = await lifecycle.applySeoLifecycle({
    siteKey: 'site-empty', event: 'downgraded', plan: {}, now: NOW, store, safeMode: false,
  });
  const typo = await lifecycle.applySeoLifecycle({
    siteKey: 'site-typo', event: 'downgraded', plan: 'tier-9-typo', now: NOW, store, safeMode: false,
  });
  const valid = await lifecycle.applySeoLifecycle({
    siteKey: 'site-ok', event: 'downgraded', plan: 'tier-2-seo', now: NOW, store, safeMode: false,
  });
  assert.equal(empty.errors.includes('plan'), true);
  assert.deepEqual(empty.stopped, []);
  assert.equal(store.readSite('site-empty').blogQueue[0].status, 'queued');
  assert.equal(store.readSite('site-empty').stopped?.['blog.autoPosts'], undefined);
  assert.equal(typo.errors.includes('plan'), true);
  assert.deepEqual(typo.stopped, []);
  assert.equal(store.readSite('site-typo').blogQueue[0].status, 'queued');
  assert.deepEqual(valid.errors, []);
  assert.equal(store.readSite('site-ok').stopped?.['blog.autoPosts'], undefined);
  assert.equal(store.readSite('site-ok').stopped?.['seo.reports.advanced'], undefined);
});

test('a truncated site file makes deletion incomplete and is left in place', async (t) => {
  const { dir, store } = tempStore(t);
  const id = 'sc-fjord';
  const siteKey = 'site-gap';
  await store.updateClient(id, (doc) => { doc.note = 'keep-the-name'; });
  const siteFile = store.sitePath(siteKey);
  mkdirSync(dirname(siteFile), { recursive: true });
  const siteBytes = '{"blogQueue":[';
  writeFileSync(siteFile, siteBytes);
  const result = await lifecycle.deleteClientSeoData(id, { store, dataDir: dir });
  assert.equal(result.status, 'incomplete');
  assert.equal(readFileSync(siteFile, 'utf8'), siteBytes);
  assert.equal(existsSync(store.clientPath(id)), false);
  assert.ok(result.kept.includes(`seo-ops/sites/${siteKey}.json`));
});

test('client backups are removed after the client file is already gone', async (t) => {
  const { dir, store } = tempStore(t);
  const id = 'sc-fjord';
  const backupDir = join(dir, 'backups');
  mkdirSync(backupDir, { recursive: true });
  const older = join(backupDir, `seo-ops__clients__${id}.json.2026-05-01T10-00-00-000Z.json`);
  const newer = join(backupDir, `seo-ops__clients__${id}.json.2026-06-01T10-00-00-000Z.json`);
  writeFileSync(older, JSON.stringify({ salesClientId: id, note: 'older' }));
  writeFileSync(newer, JSON.stringify({ salesClientId: id, note: 'newer' }));
  const result = await lifecycle.deleteClientSeoData(id, { store, dataDir: dir });
  assert.equal(result.status, 'complete');
  assert.equal(existsSync(older), false);
  assert.equal(existsSync(newer), false);
  assert.equal(backups(dir, `seo-ops__clients__${id}.json`).length, 0);
  const owned = join(backupDir, 'seo-ops__sites__site-old.json.2026-06-01T10-00-00-000Z.json');
  const torn = join(backupDir, 'seo-ops__sites__site-torn.json.2026-06-01T10-00-00-000Z.json');
  writeFileSync(owned, JSON.stringify({ salesClientId: id, note: 'left behind' }));
  writeFileSync(torn, '{"salesClientId":');
  const again = await lifecycle.deleteClientSeoData(id, { store, dataDir: dir });
  assert.equal(again.status, 'incomplete');
  assert.equal(existsSync(owned), false);
  assert.equal(existsSync(torn), true);
  assert.ok(again.kept.includes('backups/seo-ops__sites__site-torn.json.2026-06-01T10-00-00-000Z.json'));
});

test('a site is removed when the client lists its key or the site names the client', async (t) => {
  const { dir, store } = tempStore(t);
  const id = 'sc-fjord';
  const messy = 'Fjord Site';
  const safe = store.sanitizeKey(messy);
  await store.updateClient(id, (doc) => { doc.siteKeys = [messy]; });
  await store.updateSite(safe, (doc) => { doc.note = 'listed by the client'; });
  await store.updateSite('site-by-id', (doc) => { doc.client = { id }; });
  await store.updateSite('site-by-client', (doc) => { doc.clientId = id; });
  const result = await lifecycle.deleteClientSeoData(id, { store, dataDir: dir });
  assert.equal(result.status, 'complete');
  assert.equal(existsSync(store.sitePath(safe)), false);
  assert.equal(existsSync(store.sitePath('site-by-id')), false);
  assert.equal(existsSync(store.sitePath('site-by-client')), false);
  await lifecycle.linkSiteToClient('site-link', id, store);
  assert.equal(store.readSite('site-link').salesClientId, id);
});

test('a missing token revoke stays partial and the next run retries it', async (t) => {
  const { store } = tempStore(t);
  const siteKey = 'site-fjord';
  await store.updateSite(siteKey, (doc) => {
    doc.blogQueue = [newQueuedPost({ id: 'queued-1', siteKey, keyword: 'takrenne', at: NOW })];
  });
  const input = { siteKey, event: 'cancelled', now: NOW, store, safeMode: false, revokeLocalBlogToken: null };
  const first = await lifecycle.applySeoLifecycle(input);
  assert.equal(first.errors.includes('tokens-pending'), true);
  assert.notEqual(store.readSite(siteKey).seoLifecycle.status, 'done');
  assert.equal(store.readSite(siteKey).seoLifecycle.status, 'partial');
  let revoked = 0;
  const second = await lifecycle.applySeoLifecycle({ ...input, revokeLocalBlogToken() { revoked += 1; } });
  assert.equal(revoked, 1);
  assert.equal(second.errors.includes('tokens-pending'), false);
  assert.equal(store.readSite(siteKey).seoLifecycle.status, 'done');
});

test('cancellation does not create a site file that was never there', async (t) => {
  const { store } = tempStore(t);
  const siteKey = 'site-never';
  const result = await lifecycle.applySeoLifecycle({
    siteKey, event: 'cancelled', now: NOW, store, safeMode: false, revokeLocalBlogToken: quietRevoke,
  });
  assert.equal(result.errors.includes('site'), false);
  assert.equal(existsSync(store.sitePath(siteKey)), false);
});

test('an ordinary citation is not a link-network post', async (t) => {
  const { store } = tempStore(t);
  const siteKey = 'site-fjord';
  const other = 'site-other';
  await store.updateSite(siteKey, (doc) => {
    doc.blogQueue = [
      {
        id: 'cite', status: 'published', createdAt: NOW, updatedAt: NOW,
        html: '<p>Kilde <a href="https://news.example.invalid/story">her</a>.</p>',
        links: ['https://news.example.invalid/story'],
      },
      {
        id: 'marked', status: 'published', createdAt: NOW, updatedAt: NOW,
        html: '<p>Partner.</p>', networkLink: { href: 'https://partner.example.invalid/om' },
      },
      {
        id: 'host', status: 'published', createdAt: NOW, updatedAt: NOW,
        html: '<p>Nabo <a href="https://other.example.invalid/om">der</a>.</p>',
        links: ['https://other.example.invalid/om'],
      },
    ];
  });
  await store.updateGlobal('linkNetwork', () => ({
    version: 1,
    members: [siteKey, other],
    edges: [{ from: siteKey, to: other, fromHost: 'fjord.example.invalid', toHost: 'other.example.invalid', assignedAt: NOW }],
    history: [],
  }));
  const result = await lifecycle.applySeoLifecycle({
    siteKey, event: 'cancelled', now: NOW, store, safeMode: false, revokeLocalBlogToken: quietRevoke,
  });
  assert.deepEqual(result.errors, []);
  const ids = store.readSite(siteKey).manualLinkPosts.map((row) => row.postId);
  assert.equal(ids.includes('cite'), false);
  assert.equal(ids.includes('marked'), true);
  assert.equal(ids.includes('host'), true);
});

test('pause leaves the link history and resume clears the flags the plan includes', async (t) => {
  const { dir, store } = tempStore(t);
  const siteKey = 'site-fjord';
  const other = 'site-other';
  await store.updateSite(siteKey, (doc) => {
    doc.blogQueue = [newQueuedPost({ id: 'queued-1', siteKey, keyword: 'takrenne', at: NOW })];
  });
  await store.updateGlobal('linkNetwork', () => ({
    version: 1,
    members: [siteKey, other],
    edges: [{ from: siteKey, to: other, fromHost: 'fjord.example.invalid', toHost: 'other.example.invalid', assignedAt: NOW }],
    history: [{ from: siteKey, to: other, removedAt: '2026-01-01T00:00:00.000Z' }],
  }));
  const paused = await lifecycle.applySeoLifecycle({
    siteKey, event: 'paused', now: NOW, store, safeMode: false, revokeLocalBlogToken: quietRevoke,
  });
  assert.deepEqual(paused.errors, []);
  const graph = store.readGlobal('linkNetwork');
  assert.equal(graph.members.includes(siteKey), false);
  assert.equal(graph.members.includes(other), true);
  assert.equal(graph.edges.some((edge) => edge.from === siteKey || edge.to === siteKey), false);
  assert.equal(graph.history.some((edge) => edge.from === siteKey), true);
  assert.equal(existsSync(join(dir, 'seo-ops', 'link-network.json')), true);
  assert.equal(store.readSite(siteKey).stopped['blog.autoPosts'], true);
  const bad = await lifecycle.applySeoLifecycle({
    siteKey, event: 'resumed', plan: {}, now: NOW, store, safeMode: false,
  });
  assert.equal(bad.errors.includes('plan'), true);
  assert.equal(store.readSite(siteKey).stopped['blog.autoPosts'], true);
  const resumed = await lifecycle.applySeoLifecycle({
    siteKey, event: 'resumed', plan: 'tier-2-seo', now: NOW, store, safeMode: false,
  });
  assert.deepEqual(resumed.errors, []);
  const after = store.readSite(siteKey);
  assert.equal(after.seoLifecycle, undefined);
  assert.equal(after.stopped['blog.autoPosts'], undefined);
  assert.equal(after.stopped['seo.tracking'], undefined);
  assert.equal(after.stopped['seo.reports.advanced'], true);
  const upgraded = await lifecycle.applySeoLifecycle({
    siteKey, event: 'upgraded', plan: 'tier-3-ecommerce', now: NOW, store, safeMode: false,
  });
  assert.deepEqual(upgraded.errors, []);
  assert.equal(store.readSite(siteKey).stopped['seo.reports.advanced'], undefined);
  assert.equal(store.readSite(siteKey).seoLifecycle, undefined);
});

test('retention keeps the last day of a short month', () => {
  const now = new Date('2026-04-30T00:00:00.000Z');
  const doc = {
    reports: [
      { summary: 'edge', generatedAt: '2024-02-29T00:00:00.000Z' },
      { summary: 'old', generatedAt: '2024-02-28T00:00:00.000Z' },
      { summary: 'new', generatedAt: '2026-04-01T00:00:00.000Z' },
    ],
    ranks: { snapshots: [], monthly: [] },
    aiVisibility: { checks: [] },
  };
  lifecycle.applySeoRetention(doc, now);
  assert.deepEqual(doc.reports.map((row) => row.summary), ['edge', 'new']);
});

test('a site write drops reports older than 26 months', async (t) => {
  const { store } = tempStore(t);
  await store.updateSite('site-fjord', (doc) => {
    doc.reports.push({ summary: 'old', generatedAt: '2020-01-01T00:00:00.000Z' });
    doc.reports.push({ summary: 'new', generatedAt: '2026-05-01T00:00:00.000Z' });
  });
  assert.deepEqual(store.readSite('site-fjord').reports.map((row) => row.summary), ['new']);
});

test('a refused token revoke stays partial with the tokens code and the next run retries it', async (t) => {
  const { store } = tempStore(t);
  const siteKey = 'site-fjord';
  await store.updateSite(siteKey, (doc) => {
    doc.blogQueue = [newQueuedPost({ id: 'queued-1', siteKey, keyword: 'takrenne', at: NOW })];
  });
  const input = { siteKey, event: 'cancelled', now: NOW, store, safeMode: false };
  const first = await lifecycle.applySeoLifecycle({
    ...input, revokeLocalBlogToken() { return { ok: false, error: 'Site not found' }; },
  });
  assert.equal(first.errors.includes('tokens'), true);
  assert.equal(store.readSite(siteKey).seoLifecycle.status, 'partial');
  let revoked = 0;
  const second = await lifecycle.applySeoLifecycle({
    ...input, revokeLocalBlogToken() { revoked += 1; return { ok: true, revoked: true }; },
  });
  assert.equal(revoked, 1);
  assert.deepEqual(second.errors, []);
  assert.equal(store.readSite(siteKey).seoLifecycle.status, 'done');
});

test('a token revoke that throws stays partial too', async (t) => {
  const { store } = tempStore(t);
  const siteKey = 'site-fjord';
  await store.updateSite(siteKey, (doc) => { doc.note = 'there'; });
  const result = await lifecycle.applySeoLifecycle({
    siteKey, event: 'cancelled', now: NOW, store, safeMode: false,
    revokeLocalBlogToken() { throw new Error('hub offline'); },
  });
  assert.equal(result.errors.includes('tokens'), true);
  assert.equal(store.readSite(siteKey).seoLifecycle.status, 'partial');
});

test('revokeLocalBlogToken: a missing site is refused and a real site loses its token hash', async () => {
  writeFileSync(join(hubDir, 'sites.json'), JSON.stringify([
    { id: 'hub-id-1', site_key: 'site-fjord', name: 'Eksempel Verksted', domain: 'fjordverksted.example' },
  ]));
  const hub = await import('../data/hub.js');
  assert.deepEqual(hub.revokeLocalBlogToken('site-nowhere'), { ok: false, error: 'Site not found' });
  assert.deepEqual(hub.revokeLocalBlogToken(''), { ok: false, error: 'Site not found' });
  const issued = hub.issueLocalBlogToken('hub-id-1');
  assert.equal(issued.ok, true);
  assert.ok(hub.findSiteByLocalBlogToken(issued.token));
  assert.deepEqual(hub.revokeLocalBlogToken('site-fjord'), { ok: true, revoked: true });
  assert.equal(hub.findSiteByLocalBlogToken(issued.token), null);
  assert.equal(hub.getSiteById('hub-id-1').localBlog.tokenHash, '');
  assert.deepEqual(hub.revokeLocalBlogToken('hub-id-1'), { ok: true, revoked: false });
});

test('deletion keeps the client file until its sites are gone, so a retry removes everything', async (t) => {
  const { dir, store } = tempStore(t);
  const id = 'sc-fjord';
  const siteKey = 'site-listed';
  // Only the client file names this site: the site document carries no client id.
  await store.updateClient(id, (doc) => { doc.siteKeys = [siteKey]; });
  await store.updateSite(siteKey, (doc) => { doc.note = 'named by the client only'; });
  let fail = true;
  const flaky = {
    ...store,
    async deleteSite(key) {
      if (fail) throw new Error('disk busy');
      return store.deleteSite(key);
    },
  };
  const first = await lifecycle.deleteClientSeoData(id, { store: flaky, dataDir: dir });
  assert.equal(first.status, 'incomplete');
  assert.equal(existsSync(store.sitePath(siteKey)), true);
  assert.equal(existsSync(store.clientPath(id)), true, 'the client file still names the site');
  assert.ok(first.kept.includes(`seo-ops/clients/${id}.json`));
  fail = false;
  const second = await lifecycle.deleteClientSeoData(id, { store: flaky, dataDir: dir });
  assert.equal(second.status, 'complete');
  assert.equal(existsSync(store.sitePath(siteKey)), false);
  assert.equal(existsSync(store.clientPath(id)), false);
  assert.deepEqual(backups(dir, `seo-ops__clients__${id}.json`), []);
  assert.deepEqual(backups(dir, `seo-ops__sites__${siteKey}.json`), []);
});

test('the shared month helper keeps the last day of a short month', async () => {
  const { monthsBefore } = await import('../lib/seo-ops/store.js');
  assert.equal(new Date(monthsBefore(Date.parse('2026-03-31T00:00:00.000Z'), 1)).toISOString(), '2026-02-28T00:00:00.000Z');
  assert.equal(Object.prototype.hasOwnProperty.call(lifecycle, 'monthsBefore'), false);
});
