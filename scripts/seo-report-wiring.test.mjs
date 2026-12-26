// Rank report preview: the switch, the staff route, its guards and the read-only promise.
// Every host is invented (example.invalid). The store is a recording stub; nothing is opened on the network.
//
// Run: HUB_SAFE_MODE=1 node --test scripts/seo-report-wiring.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-report-wiring-'));
process.env.APP_DATA_DIR = dataDir;
process.env.DATA_DIR = '';
process.env.PERSIST_PRODUCTION_ENV = '0';

const settingsStore = await import('../data/automation-settings.js');
const safeMode = await import('../lib/safe-mode.js');
const routes = await import('../lib/routes/seo-report-routes.js');
const optional = await import('../lib/routes/optional-routes.js');
const builder = await import('../lib/seo-ops/report-builder.js');

const NOW = Date.parse('2026-12-09T08:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const OFF = { enabled: false, mode: 'shadow', paused: null };
const SHADOW = { enabled: true, mode: 'shadow', paused: null };
const AUTO = { enabled: true, mode: 'auto', paused: null };
const PAUSED = { enabled: true, mode: 'auto', paused: { reason: 'checking' } };

test.after(() => {
  safeMode.resetSafeModeForTests();
  rmSync(dataDir, { recursive: true, force: true });
});

function kw(keyword, organic, maps) {
  return { keyword, organic: { position: organic }, maps: { position: maps }, aiOverview: { present: false, cited: false } };
}

function rankedDoc(extra = {}) {
  return {
    siteKey: 'alpha',
    ranks: {
      snapshots: [
        { ranAt: new Date(NOW - 7 * DAY).toISOString(), keywords: [kw('taktekker testby', 8, 5)] },
        { ranAt: new Date(NOW - DAY).toISOString(), keywords: [kw('taktekker testby', 3, 2)] },
      ],
      monthly: [],
    },
    reports: [],
    ...extra,
  };
}

/** A store that records every call. */
function recordingStore(docs = {}) {
  const calls = [];
  return {
    calls,
    docs,
    readSite(key) { calls.push(`read:${key}`); return docs[key] || { siteKey: key }; },
    async updateSite(key) { calls.push(`write:${key}`); return docs[key]; },
    listSites() { calls.push('list'); return Object.keys(docs); },
    readGlobal() { calls.push('read-global'); return null; },
    async updateGlobal() { calls.push('write-global'); return null; },
    writes() { return calls.filter((row) => row.startsWith('write')); },
  };
}

function alphaSite(extra = {}) {
  return { site_key: 'alpha', name: 'Nordlys Testverksted', websitePlan: 'tier-2-seo', ...extra };
}

async function routeApp({ settings, store = recordingStore({ alpha: rankedDoc() }), getSiteByKey = null, adminAuth = true } = {}) {
  const app = express();
  app.use(express.json());
  const admin = (req, res, next) => (req.get('x-test-admin') === 'yes' ? next() : res.status(401).json({ message: 'Unauthorized' }));
  routes.register(app, {
    ...(adminAuth ? { adminAuth: admin } : {}),
    settings: () => settings.current,
    store,
    getSiteByKey: getSiteByKey || ((key) => (key === 'alpha' ? alphaSite() : null)),
    now: NOW,
  });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { admin: signedIn = true } = {}) => {
    const response = await fetch(`${base}${path}`, { headers: signedIn ? { 'x-test-admin': 'yes' } : {} });
    const text = await response.text();
    return { status: response.status, data: text ? JSON.parse(text) : null, cache: response.headers.get('cache-control') };
  };
  return { call, store, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function withApp(options, fn) {
  const ctx = await routeApp(options);
  try {
    return await fn(ctx);
  } finally {
    await ctx.close();
  }
}

const state = (node) => ({ current: { seo: { reportBuilder: node } } });
const URL_OK = '/api/admin/seo/report?siteKey=alpha';

// --- registration and defaults

test('the switch defaults to off, shadow and not paused', () => {
  assert.deepEqual(settingsStore.defaultAutomationSettings().seo.reportBuilder, OFF);
  assert.deepEqual([...settingsStore.REPORT_SETTING_PATHS], ['seo.reportBuilder.enabled', 'seo.reportBuilder.mode']);
});

test('the route module is listed and present in the optional route set', () => {
  assert.ok(optional.OPTIONAL_ROUTE_MODULES.includes('./seo-report-routes.js'));
  assert.equal(optional.PRESENT_ROUTE_MODULES['./seo-report-routes.js'].register, routes.register);
});

test('the switch takes enabled, mode and a paused reason, and refuses a bad mode', () => {
  const current = settingsStore.defaultAutomationSettings();
  const ok = settingsStore.validateAutomationSettings(
    { seo: { reportBuilder: { enabled: true, mode: 'auto', paused: { reason: 'checking' } } } },
    { current, by: 'test' },
  );
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.equal(ok.value.seo.reportBuilder.enabled, true);
  assert.equal(ok.value.seo.reportBuilder.mode, 'auto');
  assert.equal(ok.value.seo.reportBuilder.paused.reason, 'checking');
  assert.equal(ok.value.seo.reportBuilder.paused.by, 'test');
  const bad = settingsStore.validateAutomationSettings({ seo: { reportBuilder: { mode: 'loud' } } }, { current, by: 'test' });
  assert.equal(bad.ok, false);
  const badPause = settingsStore.validateAutomationSettings({ seo: { reportBuilder: { paused: 'yes' } } }, { current, by: 'test' });
  assert.equal(badPause.ok, false);
  const badEnabled = settingsStore.validateAutomationSettings({ seo: { reportBuilder: { enabled: 'yes' } } }, { current, by: 'test' });
  assert.equal(badEnabled.ok, false);
});

// --- guards

test('with the switch off or paused, a staff session gets 404 disabled and nothing is read', async () => {
  for (const node of [OFF, PAUSED]) {
    await withApp({ settings: state(node) }, async (ctx) => {
      const out = await ctx.call(URL_OK);
      assert.equal(out.status, 404);
      assert.deepEqual(out.data, { code: 'disabled' });
      assert.deepEqual(ctx.store.calls, []);
    });
  }
});

test('with the switch missing from the settings, the route is disabled', async () => {
  await withApp({ settings: { current: { seo: {} } } }, async (ctx) => {
    assert.deepEqual((await ctx.call(URL_OK)).data, { code: 'disabled' });
  });
  await withApp({ settings: { current: null } }, async (ctx) => {
    assert.deepEqual((await ctx.call(URL_OK)).data, { code: 'disabled' });
  });
});

test('without a session the route answers 401 whether the switch is off or on, and reads nothing', async () => {
  for (const node of [OFF, PAUSED, SHADOW, AUTO]) {
    await withApp({ settings: state(node) }, async (ctx) => {
      assert.equal((await ctx.call(URL_OK, { admin: false })).status, 401);
      assert.equal((await ctx.call('/api/admin/seo/report', { admin: false })).status, 401);
      assert.deepEqual(ctx.store.calls, []);
    });
  }
});

test('without an admin check wired in, the route answers 401 even with the switch on', async () => {
  await withApp({ settings: state(AUTO), adminAuth: false }, async (ctx) => {
    assert.equal((await ctx.call(URL_OK)).status, 401);
    assert.deepEqual(ctx.store.calls, []);
  });
});

test('the admin check runs before the switch gate', async () => {
  // Off and not signed in is 401, not 404. A signed-in caller with the switch off is 404.
  await withApp({ settings: state(OFF) }, async (ctx) => {
    assert.equal((await ctx.call(URL_OK, { admin: false })).status, 401);
    assert.equal((await ctx.call(URL_OK)).status, 404);
  });
});

test('a missing or malformed siteKey is 400 and nothing is looked up', async () => {
  const lookups = [];
  const getSiteByKey = (key) => { lookups.push(key); return alphaSite(); };
  const bad = [
    '/api/admin/seo/report',
    '/api/admin/seo/report?siteKey=',
    '/api/admin/seo/report?siteKey=%20%20',
    '/api/admin/seo/report?siteKey=a%2Fb',
    '/api/admin/seo/report?siteKey=a%20b',
    '/api/admin/seo/report?siteKey=..%2F..%2Fetc',
    '/api/admin/seo/report?siteKey=a%00b',
    `/api/admin/seo/report?siteKey=${'x'.repeat(81)}`,
    '/api/admin/seo/report?siteKey=a&siteKey=b',
    '/api/admin/seo/report?siteKey[]=a',
  ];
  await withApp({ settings: state(SHADOW), getSiteByKey }, async (ctx) => {
    for (const path of bad) {
      const out = await ctx.call(path);
      assert.equal(out.status, 400, path);
      assert.equal(out.cache, 'no-store', path);
    }
    assert.deepEqual(lookups, []);
    assert.deepEqual(ctx.store.calls, []);
    const edge = await ctx.call(`/api/admin/seo/report?siteKey=${'x'.repeat(80)}`);
    assert.equal(edge.status, 200);
    assert.deepEqual(lookups, ['x'.repeat(80)]);
  });
});

test('an unknown site is 404 unknown-site and its record is not read', async () => {
  await withApp({ settings: state(SHADOW) }, async (ctx) => {
    const out = await ctx.call('/api/admin/seo/report?siteKey=nobody');
    assert.equal(out.status, 404);
    assert.deepEqual(out.data, { code: 'unknown-site' });
    assert.deepEqual(ctx.store.calls, []);
  });
});

// --- the preview

test('with the switch on, the route returns the block, the text and whether a report is due', async () => {
  for (const node of [SHADOW, AUTO]) {
    await withApp({ settings: state(node) }, async (ctx) => {
      const out = await ctx.call(URL_OK);
      assert.equal(out.status, 200);
      assert.equal(out.cache, 'no-store');
      assert.equal(out.data.ok, true);
      assert.equal(out.data.due, true);
      assert.equal(out.data.block.empty, false);
      assert.deepEqual(out.data.block.keywords.map((row) => row.keyword), ['taktekker testby']);
      assert.equal(out.data.block.keywords[0].organic.now, 3);
      assert.equal(out.data.block.keywords[0].organic.before, 8);
      assert.equal(out.data.block.summary.improved, 1);
      assert.match(out.data.text, /^Måling for Nordlys Testverksted/);
      assert.match(out.data.text, /taktekker testby: søk 3 \(før 8, bedre\)/);
    });
  }
});

test('the answer is what the builder gives for the same document and request time', async () => {
  const doc = rankedDoc();
  await withApp({ settings: state(SHADOW), store: recordingStore({ alpha: doc }) }, async (ctx) => {
    const out = await ctx.call(URL_OK);
    const block = builder.buildSeoBlock({ siteDoc: doc, now: NOW });
    assert.deepEqual(out.data.block, JSON.parse(JSON.stringify(block)));
    assert.equal(out.data.text, builder.renderReportText(block, { siteName: 'Nordlys Testverksted' }).text);
  });
});

test('due follows the tier and the newest stored report', async () => {
  const recent = rankedDoc({ reports: [{ id: 'r1', generatedAt: new Date(NOW - DAY).toISOString() }] });
  const old = rankedDoc({ reports: [{ id: 'r0', generatedAt: new Date(NOW - 40 * DAY).toISOString() }, { id: 'r1', generatedAt: new Date(NOW - DAY).toISOString() }] });
  const stale = rankedDoc({ reports: [{ id: 'r0', generatedAt: new Date(NOW - 20 * DAY).toISOString() }] });
  for (const [doc, tier, expected] of [
    [recent, 'tier-2-seo', false],
    [old, 'tier-2-seo', false],
    [stale, 'tier-2-seo', true],
    [stale, 'tier-1-standard', false],
    [recent, 'tier-3-ecommerce', false],
    [rankedDoc({ reports: [{ id: 'r0', generatedAt: new Date(NOW - 8 * DAY).toISOString() }] }), 'tier-3-ecommerce', true],
  ]) {
    await withApp({
      settings: state(SHADOW),
      store: recordingStore({ alpha: doc }),
      getSiteByKey: () => alphaSite({ websitePlan: tier }),
    }, async (ctx) => {
      assert.equal((await ctx.call(URL_OK)).data.due, expected, tier);
    });
  }
});

test('a site with no stored ranks gets an empty block and a short notice', async () => {
  await withApp({ settings: state(SHADOW), store: recordingStore({ alpha: { siteKey: 'alpha', ranks: { snapshots: [], monthly: [] }, reports: [] } }) }, async (ctx) => {
    const out = await ctx.call(URL_OK);
    assert.equal(out.status, 200);
    assert.equal(out.data.block.empty, true);
    assert.match(out.data.text, /Ingen måling/);
  });
});

test('the route is read only: no write, no list, and it answers in safe mode', async () => {
  const store = recordingStore({ alpha: rankedDoc() });
  safeMode.installSafeMode({ env: { HUB_SAFE_MODE: '1' }, dataDir, log: null, egress: false });
  await withApp({ settings: state(AUTO), store }, async (ctx) => {
    const before = JSON.stringify(store.docs);
    const out = await ctx.call(URL_OK);
    assert.equal(out.status, 200);
    assert.deepEqual(store.calls, ['read:alpha']);
    assert.deepEqual(store.writes(), []);
    assert.equal(JSON.stringify(store.docs), before);
    assert.equal(safeMode.isSafeModeActive(), true);
  });
});

test('a failing store is a 500 with no detail', async () => {
  const store = recordingStore();
  store.readSite = () => { throw new Error('disk path /secret/place'); };
  await withApp({ settings: state(SHADOW), store }, async (ctx) => {
    const out = await ctx.call(URL_OK);
    assert.equal(out.status, 500);
    assert.deepEqual(out.data, { message: 'Could not build the report.' });
  });
});

test('the route module opens no connection and has no timer', () => {
  const source = readFileSync(fileURLToPath(new URL('../lib/routes/seo-report-routes.js', import.meta.url)), 'utf8');
  assert.doesNotMatch(source, /\bfetch\s*\(|setInterval|setTimeout|notify|sendMail|updateSite|updateGlobal|updateClient/);
});

test('an old alias reads the document of the current key', async () => {
  const store = recordingStore({ alpha: rankedDoc() });
  const getSiteByKey = (key) => (key === 'alpha-old' || key === 'alpha' ? alphaSite() : null);
  await withApp({ settings: state(SHADOW), store, getSiteByKey }, async (ctx) => {
    const viaAlias = await ctx.call('/api/admin/seo/report?siteKey=alpha-old');
    const direct = await ctx.call('/api/admin/seo/report?siteKey=alpha');
    assert.equal(viaAlias.status, 200);
    assert.deepEqual(viaAlias.data, direct.data);
    assert.deepEqual(store.calls, ['read:alpha', 'read:alpha']);
  });
});

test('surrounding spaces on the siteKey are trimmed before the lookup', async () => {
  const lookups = [];
  const getSiteByKey = (key) => { lookups.push(key); return alphaSite(); };
  await withApp({ settings: state(SHADOW), getSiteByKey }, async (ctx) => {
    assert.equal((await ctx.call('/api/admin/seo/report?siteKey=%20alpha%20')).status, 200);
    assert.deepEqual(lookups, ['alpha']);
  });
});

test('a stored key that is not a plain key is ignored, and the requested key is read', async () => {
  for (const bad of ['../other', 'two words', 'x'.repeat(81), 5, '']) {
    const store = recordingStore({ beta: rankedDoc() });
    await withApp({ settings: state(SHADOW), store, getSiteByKey: () => alphaSite({ site_key: bad }) }, async (ctx) => {
      const out = await ctx.call('/api/admin/seo/report?siteKey=beta');
      assert.equal(out.status, 200, String(bad));
      assert.deepEqual(store.calls, ['read:beta'], String(bad));
    });
  }
});
