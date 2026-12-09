// SEO cancellation, downgrade, retention and deletion. Fixtures are invented.
// Run: node --test scripts/seo-lifecycle.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const { createSeoOpsStore } = await import('../lib/seo-ops/store.js');
const { newQueuedPost } = await import('../lib/seo-ops/blog-queue.js');
const lifecycle = await import('../lib/seo-ops/lifecycle.js');

const NOW = '2026-06-01T10:00:00.000Z';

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
  const outbound = [];
  const fetch = async (url) => {
    outbound.push(['fetch', String(url)]);
    return { ok: true };
  };
  const paid = async (body) => {
    outbound.push(['paid', body?.feature || 'paid']);
  };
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
    fetch,
    paid,
    safeMode: false,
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

  await lifecycle.runSeoOutbound(saved, { fetch, paid });
  assert.deepEqual(outbound, []);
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
    tokenStore: { revokeAll() { calls.push('revoke'); } },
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
  assert.equal(keptDoc.stopped?.['seo.reports.advanced'], true);
  assert.equal(keptDoc.stopped?.['blog.autoPosts'], undefined);
  assert.equal(keptDoc.stopped?.['seo.tracking'], undefined);
  assert.equal(keptDoc.stopped?.['seo.linkNetwork'], undefined);
  assert.equal(keptDoc.blogQueue[0].status, 'queued');

  const full = await lifecycle.applySeoLifecycle({
    siteKey: dropped, event: 'downgraded', plan: tier1, now: NOW, store, safeMode: false,
  });
  assert.deepEqual(full.errors, []);
  const droppedDoc = store.readSite(dropped);
  assert.equal(droppedDoc.blogQueue[0].status, 'stopped');
  assert.equal(droppedDoc.stopped['blog.autoPosts'], true);
  assert.equal(droppedDoc.stopped['seo.tracking'], true);
  assert.equal(droppedDoc.stopped['seo.linkNetwork'], true);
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
  const result = await lifecycle.applySeoLifecycle({
    siteKey,
    event: 'paused',
    now: NOW,
    store,
    safeMode: true,
    tokenStore,
  });
  assert.deepEqual(result.errors, []);
  assert.equal(network, 0);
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
    linkNetwork: { removeSite() { throw new Error('disk full'); } },
  });
  assert.equal(result.errors.includes('link-network'), true);
  assert.equal(store.readSite(siteKey).blogQueue[0].status, 'stopped');
  assert.equal(store.readGlobal('linkNetwork').members.includes(siteKey), false);
});

test('retention drops rank snapshots after 24 months, reports after 26 months and AI checks after 12 months', () => {
  const now = new Date('2026-12-01T00:00:00.000Z');
  const doc = {
    siteKey: 'site-fjord',
    ranks: {
      snapshots: [
        { ranAt: '2024-01-01T00:00:00.000Z', keywords: [] },
        { ranAt: '2026-11-01T00:00:00.000Z', keywords: [] },
      ],
      monthly: [],
    },
    reports: [
      { summary: 'old', generatedAt: '2024-01-01T00:00:00.000Z' },
      { summary: 'new', generatedAt: '2026-11-01T00:00:00.000Z' },
    ],
    blogQueue: [],
    aiVisibility: {
      checks: [
        { at: '2025-01-01T00:00:00.000Z', engine: 'chatgpt' },
        { at: '2026-11-01T00:00:00.000Z', engine: 'chatgpt' },
      ],
    },
  };
  lifecycle.applySeoRetention(doc, now);
  assert.deepEqual(doc.ranks.snapshots.map((row) => row.ranAt), ['2026-11-01T00:00:00.000Z']);
  assert.deepEqual(doc.reports.map((row) => row.summary), ['new']);
  assert.deepEqual(doc.aiVisibility.checks.map((row) => row.at), ['2026-11-01T00:00:00.000Z']);
});
