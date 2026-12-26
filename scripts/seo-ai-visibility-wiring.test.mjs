// Assistant-answer check preview: the switch, the staff route, its guards and the read-only promise.
// Every host is invented (example.invalid). The store is a recording stub; nothing is opened on the network.
//
// Run: HUB_SAFE_MODE=1 node --test scripts/seo-ai-visibility-wiring.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-answer-check-wiring-'));
process.env.APP_DATA_DIR = dataDir;
process.env.DATA_DIR = '';
process.env.PERSIST_PRODUCTION_ENV = '0';

const settingsStore = await import('../data/automation-settings.js');
const safeMode = await import('../lib/safe-mode.js');
const routes = await import('../lib/routes/seo-ai-visibility-routes.js');
const optional = await import('../lib/routes/optional-routes.js');
const cycle = await import('../lib/seo-ops/ai-visibility.js');

// 2026-12-09 08:00 UTC is 09:00 in Oslo, month 2026-12 in both calendars.
const NOW = Date.parse('2026-12-09T08:00:00.000Z');
const OFF = { enabled: false, mode: 'shadow', paused: null };
const SHADOW = { enabled: true, mode: 'shadow', paused: null };
const PAUSED = { enabled: true, mode: 'shadow', paused: { reason: 'checking' } };
const KEYWORDS = ['taktekker testby', 'takrenne testby'];

test.after(() => {
  safeMode.resetSafeModeForTests();
  rmSync(dataDir, { recursive: true, force: true });
});

/** A store that records every call. Budget and spend are in dollars, like the stored documents. */
function recordingStore({ docs = { alpha: { siteKey: 'alpha' } }, clients = {}, cap = 3, spent = 0, engines = ['assistant-a'] } = {}) {
  const calls = [];
  return {
    calls,
    docs,
    readSite(key) { calls.push(`read:${key}`); return docs[key] || { siteKey: key }; },
    readClient(id) { calls.push(`client:${id}`); return clients[id] || null; },
    readSeoOpsSettings() {
      calls.push('settings');
      return { aiVisibility: { enabled: false, engines, cadenceDays: 30 }, budgets: { byPurpose: { aiVisibility: cap } } };
    },
    readLedger(month) {
      calls.push(`ledger:${month}`);
      return { totals: { byPurpose: { aiVisibility: spent } } };
    },
    async updateSite(key) { calls.push(`write:${key}`); return docs[key]; },
    async updateGlobal() { calls.push('write-global'); return null; },
    listSites() { calls.push('list'); return Object.keys(docs); },
    writes() { return calls.filter((row) => row.startsWith('write')); },
  };
}

function alphaSite(extra = {}) {
  return { site_key: 'alpha', name: 'Nordlys Testverksted', language: 'nb', location: 'Testby', ...extra };
}

const withKeywords = (list = KEYWORDS) => () => ({ agreedKeywords: list });

async function routeApp({
  settings,
  store = recordingStore(),
  getSiteByKey = null,
  adminAuth = true,
  clientRecordFor = withKeywords(),
  salesClients = null,
  now = NOW,
} = {}) {
  const app = express();
  app.use(express.json());
  const admin = (req, res, next) => (req.get('x-test-admin') === 'yes' ? next() : res.status(401).json({ message: 'Unauthorized' }));
  routes.register(app, {
    ...(adminAuth ? { adminAuth: admin } : {}),
    settings: () => settings.current,
    store,
    getSiteByKey: getSiteByKey || ((key) => (key === 'alpha' ? alphaSite() : null)),
    clientRecordFor,
    ...(salesClients ? { salesClients } : {}),
    now,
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

const state = (node) => ({ current: { seo: { aiVisibility: node } } });
const URL_OK = '/api/admin/seo/ai-visibility?siteKey=alpha';

// --- registration and defaults

test('the switch defaults to off, shadow and not paused', () => {
  assert.deepEqual(settingsStore.defaultAutomationSettings().seo.aiVisibility, OFF);
  assert.deepEqual([...settingsStore.AI_VISIBILITY_SETTING_PATHS], ['seo.aiVisibility.enabled', 'seo.aiVisibility.mode']);
});

test('the route module is listed and present in the optional route set', () => {
  assert.ok(optional.OPTIONAL_ROUTE_MODULES.includes('./seo-ai-visibility-routes.js'));
  assert.equal(optional.PRESENT_ROUTE_MODULES['./seo-ai-visibility-routes.js'].register, routes.register);
});

test('the switch takes enabled, shadow and a paused reason', () => {
  const current = settingsStore.defaultAutomationSettings();
  const ok = settingsStore.validateAutomationSettings(
    { seo: { aiVisibility: { enabled: true, mode: 'shadow', paused: { reason: 'checking' } } } },
    { current, by: 'test' },
  );
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.equal(ok.value.seo.aiVisibility.enabled, true);
  assert.equal(ok.value.seo.aiVisibility.mode, 'shadow');
  assert.equal(ok.value.seo.aiVisibility.paused.reason, 'checking');
  assert.equal(ok.value.seo.aiVisibility.paused.by, 'test');
});

test('the switch refuses live and auto, and every other bad value', () => {
  const current = settingsStore.defaultAutomationSettings();
  for (const mode of ['live', 'auto', 'LIVE', 'loud', '', null, 1, true]) {
    const out = settingsStore.validateAutomationSettings({ seo: { aiVisibility: { enabled: true, mode } } }, { current, by: 'test' });
    assert.equal(out.ok, false, `mode ${JSON.stringify(mode)}`);
  }
  const badPause = settingsStore.validateAutomationSettings({ seo: { aiVisibility: { paused: 'yes' } } }, { current, by: 'test' });
  assert.equal(badPause.ok, false);
  const badEnabled = settingsStore.validateAutomationSettings({ seo: { aiVisibility: { enabled: 'yes' } } }, { current, by: 'test' });
  assert.equal(badEnabled.ok, false);
  const stillOff = settingsStore.validateAutomationSettings({ seo: { aiVisibility: { enabled: true } } }, { current, by: 'test' });
  assert.equal(stillOff.ok, true);
  assert.equal(stillOff.value.seo.aiVisibility.mode, 'shadow');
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

test('a stored mode other than shadow is treated as off', async () => {
  for (const mode of ['live', 'auto', 'Shadow', '', null, undefined, 1]) {
    await withApp({ settings: state({ enabled: true, mode, paused: null }) }, async (ctx) => {
      const out = await ctx.call(URL_OK);
      assert.equal(out.status, 404, `mode ${JSON.stringify(mode)}`);
      assert.deepEqual(out.data, { code: 'disabled' });
      assert.deepEqual(ctx.store.calls, []);
    });
  }
});

test('a switch that is not on exactly is treated as off', async () => {
  for (const enabled of ['true', 1, 'yes', null, undefined]) {
    await withApp({ settings: state({ enabled, mode: 'shadow', paused: null }) }, async (ctx) => {
      assert.equal((await ctx.call(URL_OK)).status, 404, `enabled ${JSON.stringify(enabled)}`);
      assert.deepEqual(ctx.store.calls, []);
    });
  }
  for (const node of [[], 'shadow', 7, true]) {
    await withApp({ settings: state(node) }, async (ctx) => {
      assert.equal((await ctx.call(URL_OK)).status, 404);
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

test('when the settings cannot be read, the route is disabled', async () => {
  const store = recordingStore();
  const app = express();
  routes.register(app, {
    adminAuth: (_req, _res, next) => next(),
    settings: () => { throw new Error('broken'); },
    store,
    getSiteByKey: () => alphaSite(),
    now: NOW,
  });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${URL_OK}`);
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { code: 'disabled' });
    assert.deepEqual(store.calls, []);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('without a session the route answers 401 whether the switch is off or on, and reads nothing', async () => {
  for (const node of [OFF, PAUSED, SHADOW, { enabled: true, mode: 'live', paused: null }]) {
    await withApp({ settings: state(node) }, async (ctx) => {
      assert.equal((await ctx.call(URL_OK, { admin: false })).status, 401);
      assert.equal((await ctx.call('/api/admin/seo/ai-visibility', { admin: false })).status, 401);
      assert.deepEqual(ctx.store.calls, []);
    });
  }
});

test('without an admin check wired in, the route answers 401 even with the switch on', async () => {
  await withApp({ settings: state(SHADOW), adminAuth: false }, async (ctx) => {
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
  const base = '/api/admin/seo/ai-visibility';
  const bad = [
    base,
    `${base}?siteKey=`,
    `${base}?siteKey=%20%20`,
    `${base}?siteKey=a%2Fb`,
    `${base}?siteKey=a%20b`,
    `${base}?siteKey=..%2F..%2Fetc`,
    `${base}?siteKey=a%00b`,
    `${base}?siteKey=${'x'.repeat(81)}`,
    `${base}?siteKey=a&siteKey=b`,
    `${base}?siteKey[]=a`,
  ];
  await withApp({ settings: state(SHADOW), getSiteByKey }, async (ctx) => {
    for (const path of bad) {
      const out = await ctx.call(path);
      assert.equal(out.status, 400, path);
      assert.equal(out.cache, 'no-store', path);
      assert.deepEqual(out.data, { message: 'siteKey is required.' }, path);
    }
    assert.deepEqual(lookups, []);
    assert.deepEqual(ctx.store.calls, []);
    const edge = await ctx.call(`${base}?siteKey=${'x'.repeat(80)}`);
    assert.equal(edge.status, 200);
    assert.deepEqual(lookups, ['x'.repeat(80)]);
  });
});

test('an unknown site is 404 unknown-site and nothing is read', async () => {
  await withApp({ settings: state(SHADOW) }, async (ctx) => {
    const out = await ctx.call('/api/admin/seo/ai-visibility?siteKey=nobody');
    assert.equal(out.status, 404);
    assert.deepEqual(out.data, { code: 'unknown-site' });
    assert.equal(out.cache, 'no-store');
    assert.deepEqual(ctx.store.calls, []);
  });
});

// --- the preview

test('with the switch on, the route lists one prompt per agreed keyword and asks nothing', async () => {
  await withApp({ settings: state(SHADOW) }, async (ctx) => {
    const out = await ctx.call(URL_OK);
    assert.equal(out.status, 200);
    assert.equal(out.cache, 'no-store');
    assert.equal(out.data.ok, true);
    assert.equal(out.data.mode, 'shadow');
    assert.equal(out.data.month, '2026-12');
    assert.equal(out.data.calls, 0);
    assert.equal(out.data.estimatedCents, 4);
    assert.deepEqual(out.data.skipped, []);
    assert.deepEqual(out.data.checks.map((row) => row.keyword), KEYWORDS);
    for (const row of out.data.checks) {
      assert.equal(row.siteId, 'alpha');
      assert.equal(row.engine, 'assistant-a');
      assert.equal(row.prompt, cycle.buildAiPrompt({ keyword: row.keyword, language: 'nb', location: 'Testby' }));
    }
  });
});

test('the answer is what the pure schedule gives for the same input', async () => {
  await withApp({ settings: state(SHADOW) }, async (ctx) => {
    const out = await ctx.call(URL_OK);
    const expected = cycle.planAiVisibilityCycle({
      sites: [{ siteId: 'alpha', agreedKeywords: KEYWORDS, location: 'Testby', language: 'nb', lastAiCheckMonth: '' }],
      month: '2026-12',
      settings: { aiVisibility: { enabled: true, engines: ['assistant-a'], centsPerCheck: 2 } },
      ledgerSpentCents: 0,
      capCents: 300,
    });
    assert.deepEqual(out.data.checks, JSON.parse(JSON.stringify(expected.checks)));
    assert.deepEqual(out.data.skipped, expected.skipped);
  });
});

test('the engine comes from the stored settings and the place falls back to the client town', async () => {
  const record = () => ({ agreedKeywords: ['rørlegger'], planSummary: { town: 'Fjellvik' } });
  const store = recordingStore({ engines: ['assistant-b'] });
  await withApp({ settings: state(SHADOW), store, clientRecordFor: record, getSiteByKey: () => alphaSite({ location: '', language: 'en' }) }, async (ctx) => {
    const out = await ctx.call(URL_OK);
    assert.equal(out.data.checks.length, 1);
    assert.equal(out.data.checks[0].engine, 'assistant-b');
    assert.equal(out.data.checks[0].prompt, cycle.buildAiPrompt({ keyword: 'rørlegger', language: 'en', location: 'Fjellvik' }));
  });
});

test('a site with no agreed keywords is skipped with no_keywords', async () => {
  for (const clientRecordFor of [withKeywords([]), () => null, () => { throw new Error('gone'); }]) {
    await withApp({ settings: state(SHADOW), clientRecordFor }, async (ctx) => {
      const out = await ctx.call(URL_OK);
      assert.equal(out.status, 200);
      assert.deepEqual(out.data.checks, []);
      assert.deepEqual(out.data.skipped, [{ siteId: 'alpha', reason: 'no_keywords' }]);
      assert.equal(out.data.estimatedCents, 0);
    });
  }
});

test('a check already stored this month in Oslo skips the site, an older one does not', async () => {
  const done = (at) => recordingStore({ docs: { alpha: { siteKey: 'alpha', aiVisibility: { checks: [{ at: '2026-10-02T10:00:00.000Z' }, { at }] } } } });
  await withApp({ settings: state(SHADOW), store: done('2026-12-02T10:00:00.000Z') }, async (ctx) => {
    const out = await ctx.call(URL_OK);
    assert.deepEqual(out.data.checks, []);
    assert.deepEqual(out.data.skipped, [{ siteId: 'alpha', reason: 'already_done' }]);
  });
  // 23:30 UTC on 30 Nov is already 1 Dec in Oslo, so it counts for December.
  await withApp({ settings: state(SHADOW), store: done('2026-11-30T23:30:00.000Z') }, async (ctx) => {
    assert.deepEqual((await ctx.call(URL_OK)).data.skipped, [{ siteId: 'alpha', reason: 'already_done' }]);
  });
  await withApp({ settings: state(SHADOW), store: done('2026-11-30T20:00:00.000Z') }, async (ctx) => {
    const out = await ctx.call(URL_OK);
    assert.equal(out.data.checks.length, 2);
    assert.deepEqual(out.data.skipped, []);
  });
});

test('the newest stored check decides, whatever the order of the rows', async () => {
  const docs = { alpha: { siteKey: 'alpha', aiVisibility: { checks: [{ at: '2026-12-03T10:00:00.000Z' }, { at: '2026-09-01T10:00:00.000Z' }, { at: 'not a date' }, null] } } };
  await withApp({ settings: state(SHADOW), store: recordingStore({ docs }) }, async (ctx) => {
    assert.deepEqual((await ctx.call(URL_OK)).data.skipped, [{ siteId: 'alpha', reason: 'already_done' }]);
  });
});

test('the budget limits the list, and a spent budget skips the site as cap', async () => {
  // 3 cents left at 2 cents a check: one prompt fits.
  await withApp({ settings: state(SHADOW), store: recordingStore({ cap: 0.04, spent: 0.01 }) }, async (ctx) => {
    const out = await ctx.call(URL_OK);
    assert.equal(out.data.checks.length, 1);
    assert.equal(out.data.estimatedCents, 2);
  });
  await withApp({ settings: state(SHADOW), store: recordingStore({ cap: 0.03, spent: 0.03 }) }, async (ctx) => {
    const out = await ctx.call(URL_OK);
    assert.deepEqual(out.data.checks, []);
    assert.deepEqual(out.data.skipped, [{ siteId: 'alpha', reason: 'cap' }]);
  });
  await withApp({ settings: state(SHADOW), store: recordingStore({ cap: 0 }) }, async (ctx) => {
    assert.deepEqual((await ctx.call(URL_OK)).data.skipped, [{ siteId: 'alpha', reason: 'cap' }]);
  });
});

test('the spend is read from the ledger of the current UTC month', async () => {
  await withApp({ settings: state(SHADOW) }, async (ctx) => {
    await ctx.call(URL_OK);
    assert.ok(ctx.store.calls.includes('ledger:2026-12'));
  });
});

test('a budget or ledger that cannot be read skips the site as cap', async () => {
  const noLedger = recordingStore();
  noLedger.readLedger = () => { throw new Error('unreadable'); };
  const noSettings = recordingStore();
  noSettings.readSeoOpsSettings = () => { throw new Error('unreadable'); };
  const noCap = recordingStore();
  noCap.readSeoOpsSettings = () => ({ aiVisibility: { engines: ['assistant-a'] } });
  const junkCap = recordingStore({ cap: 'many' });
  for (const store of [noLedger, noSettings, noCap, junkCap]) {
    await withApp({ settings: state(SHADOW), store }, async (ctx) => {
      const out = await ctx.call(URL_OK);
      assert.equal(out.status, 200);
      assert.deepEqual(out.data.checks, []);
      assert.deepEqual(out.data.skipped, [{ siteId: 'alpha', reason: 'cap' }]);
    });
  }
});

test('a site with no agreed keywords and a budget that cannot be read is skipped as cap, not as no_keywords', async () => {
  const noLedger = recordingStore();
  noLedger.readLedger = () => { throw new Error('unreadable'); };
  await withApp({ settings: state(SHADOW), store: noLedger, clientRecordFor: withKeywords([]) }, async (ctx) => {
    const out = await ctx.call(URL_OK);
    assert.equal(out.status, 200);
    assert.deepEqual(out.data.checks, []);
    assert.deepEqual(out.data.skipped, [{ siteId: 'alpha', reason: 'cap' }]);
  });
  // With a readable budget the same site is skipped as no_keywords, so the case above is able to fail.
  await withApp({ settings: state(SHADOW), clientRecordFor: withKeywords([]) }, async (ctx) => {
    assert.deepEqual((await ctx.call(URL_OK)).data.skipped, [{ siteId: 'alpha', reason: 'no_keywords' }]);
  });
});

test('a missing ledger document counts as nothing spent', async () => {
  const store = recordingStore();
  store.readLedger = () => null;
  await withApp({ settings: state(SHADOW), store }, async (ctx) => {
    assert.equal((await ctx.call(URL_OK)).data.checks.length, 2);
  });
});

test('the client record is looked up for the site and keywords are read from it', async () => {
  const seen = [];
  const clientRecordFor = (site) => { seen.push(site.site_key); return { agreedKeywords: ['maler'] }; };
  await withApp({ settings: state(SHADOW), clientRecordFor }, async (ctx) => {
    const out = await ctx.call(URL_OK);
    assert.deepEqual(seen, ['alpha']);
    assert.deepEqual(out.data.checks.map((row) => row.keyword), ['maler']);
  });
});

test('the route is read only: no write, no list, and it answers in safe mode', async () => {
  const store = recordingStore();
  safeMode.installSafeMode({ env: { HUB_SAFE_MODE: '1' }, dataDir, log: null, egress: false });
  await withApp({ settings: state(SHADOW), store }, async (ctx) => {
    const before = JSON.stringify(store.docs);
    const out = await ctx.call(URL_OK);
    assert.equal(out.status, 200);
    assert.equal(out.data.calls, 0);
    assert.deepEqual(store.writes(), []);
    assert.ok(!store.calls.includes('list'));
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
    assert.equal(out.cache, 'no-store');
    assert.deepEqual(out.data, { message: 'Could not build the preview.' });
  });
});

test('a failing site lookup is a 500 with no detail', async () => {
  const getSiteByKey = () => { throw new Error('disk path /secret/place'); };
  await withApp({ settings: state(SHADOW), getSiteByKey }, async (ctx) => {
    const out = await ctx.call(URL_OK);
    assert.equal(out.status, 500);
    assert.deepEqual(out.data, { message: 'Could not build the preview.' });
  });
});

test('the route module opens no connection, has no timer and never writes', () => {
  const source = readFileSync(fileURLToPath(new URL('../lib/routes/seo-ai-visibility-routes.js', import.meta.url)), 'utf8');
  assert.doesNotMatch(source, /\bfetch\s*\(|setInterval|setTimeout|notify|sendMail|updateSite|updateGlobal|updateClient|updateLedger|updateSeoOpsSettings|writeFile|appendFile|renameSync|unlink|getSalesClients|data\/sales|process\.env|child_process|node:http|node:https/);
});

test('an old alias reads the document of the current key', async () => {
  const store = recordingStore();
  const getSiteByKey = (key) => (key === 'alpha-old' || key === 'alpha' ? alphaSite() : null);
  await withApp({ settings: state(SHADOW), store, getSiteByKey }, async (ctx) => {
    const viaAlias = await ctx.call('/api/admin/seo/ai-visibility?siteKey=alpha-old');
    const direct = await ctx.call(URL_OK);
    assert.equal(viaAlias.status, 200);
    assert.deepEqual(viaAlias.data, direct.data);
    assert.equal(viaAlias.data.checks[0].siteId, 'alpha');
    assert.deepEqual(store.calls.filter((row) => row.startsWith('read:')), ['read:alpha', 'read:alpha']);
  });
});

test('surrounding spaces on the siteKey are trimmed before the lookup', async () => {
  const lookups = [];
  const getSiteByKey = (key) => { lookups.push(key); return alphaSite(); };
  await withApp({ settings: state(SHADOW), getSiteByKey }, async (ctx) => {
    assert.equal((await ctx.call('/api/admin/seo/ai-visibility?siteKey=%20alpha%20')).status, 200);
    assert.deepEqual(lookups, ['alpha']);
  });
});

// --- more inputs

// A store whose settings and ledger are chosen per case. Amounts are in dollars like the stored documents.
function budgetStore({ settings = {}, ledger = { totals: {} } } = {}) {
  const store = recordingStore();
  store.readSeoOpsSettings = () => ({ aiVisibility: { engines: ['assistant-a'] }, ...settings, budgets: { byPurpose: { aiVisibility: 3 }, ...(settings.budgets || {}) } });
  store.readLedger = () => ledger;
  return store;
}

async function planned(store, site = {}) {
  let out = null;
  await withApp({ settings: state(SHADOW), store, getSiteByKey: () => alphaSite(site) }, async (ctx) => { out = (await ctx.call(URL_OK)).data; });
  return out;
}

const CAP_SKIP = [{ siteId: 'alpha', reason: 'cap' }];

test('a budget amount must be a non-negative number or a plain decimal string', async () => {
  for (const junk of [true, false, '', ' ', null, [5], ['5'], '1e2', '0x10', '-1', '1.', '.5', '5 ', 'NaN', 'Infinity', Infinity, NaN, -1, {}, '9'.repeat(400)]) {
    for (const store of [recordingStore({ cap: junk }), recordingStore({ spent: junk })]) {
      const out = await planned(store);
      assert.deepEqual(out.checks, [], `value ${JSON.stringify(junk)}`);
      assert.deepEqual(out.skipped, CAP_SKIP, `value ${JSON.stringify(junk)}`);
    }
  }
  for (const good of [0.06, '0.06', 1, '1', '1.50']) {
    assert.equal((await planned(recordingStore({ cap: good }))).checks.length, 2, `value ${good}`);
  }
  assert.equal((await planned(recordingStore({ cap: 0.04 }))).checks.length, 2);
  assert.equal((await planned(recordingStore({ cap: '0.03' }))).checks.length, 1);
});

test('a ledger total that is there but not a number skips the site; a missing one counts as nothing', async () => {
  for (const spent of [null, '', true, [1]]) {
    const out = await planned(budgetStore({ ledger: { totals: { byPurpose: { aiVisibility: spent } } } }));
    assert.deepEqual(out.skipped, CAP_SKIP, JSON.stringify(spent));
  }
  assert.equal((await planned(budgetStore({ ledger: { totals: {} } }))).checks.length, 2);
  assert.equal((await planned(budgetStore({ ledger: { totals: { byPurpose: {} } } }))).checks.length, 2);
});

test('the monthly cap limits the list by all spend of the month', async () => {
  // Purpose room is 3 dollars, but the month has 4 cents left at 2 cents a check.
  const mk = (usd) => budgetStore({ settings: { budgets: { monthlyUsd: 0.1 } }, ledger: { totals: { usd, byPurpose: { aiVisibility: 0 } } } });
  assert.equal((await planned(mk(0.06))).checks.length, 2);
  assert.equal((await planned(mk(0.08))).checks.length, 1);
  assert.deepEqual((await planned(mk(0.1))).checks.length, 0);
  assert.deepEqual((await planned(mk(0.5))).skipped, CAP_SKIP);
  // No monthly cap set: not applied.
  assert.equal((await planned(budgetStore({ ledger: { totals: { usd: 999, byPurpose: {} } } }))).checks.length, 2);
});

test('a monthly cap or total that cannot be read skips the site as cap', async () => {
  for (const monthlyUsd of [null, '', 'x', -1, true, [3], '1e2']) {
    const out = await planned(budgetStore({ settings: { budgets: { monthlyUsd } } }));
    assert.deepEqual(out.skipped, CAP_SKIP, JSON.stringify(monthlyUsd));
  }
  for (const usd of [null, 'x', -1, true, '0x1']) {
    const out = await planned(budgetStore({ settings: { budgets: { monthlyUsd: 20 } }, ledger: { totals: { usd } } }));
    assert.deepEqual(out.skipped, CAP_SKIP, JSON.stringify(usd));
  }
});

test('the per-site cap of the site tier limits the list by what is booked for the site', async () => {
  const settings = { budgets: { perSiteMonthlyUsd: { 'tier-2-seo': 0.06, 'tier-3-ecommerce': 1 } } };
  const mk = (booked) => budgetStore({ settings, ledger: { totals: { byPurpose: {}, bySite: { alpha: booked } } } });
  const tier = { sitePlan: { tierId: 'tier-2-seo' } };
  assert.equal((await planned(mk(0), tier)).checks.length, 2);
  assert.equal((await planned(mk(0.04), tier)).checks.length, 1);
  assert.deepEqual((await planned(mk(0.06), tier)).skipped, CAP_SKIP);
  // The tier is read from websitePlan too; another site's booking and another tier's cap do not count.
  assert.equal((await planned(mk(0.04), { websitePlan: 'tier-2-seo' })).checks.length, 1);
  assert.equal((await planned(mk(0.04), { sitePlan: { tierId: 'tier-3-ecommerce' } })).checks.length, 2);
  assert.equal((await planned(mk(0.04))).checks.length, 2);
  const other = budgetStore({ settings, ledger: { totals: { byPurpose: {}, bySite: { beta: 5 } } } });
  assert.equal((await planned(other, tier)).checks.length, 2);
  // A tier name that is only a prototype key is not a cap.
  assert.equal((await planned(mk(0.04), { sitePlan: { tierId: 'constructor' } })).checks.length, 2);
  for (const cap of [null, 'x', -1, true]) {
    const bad = budgetStore({ settings: { budgets: { perSiteMonthlyUsd: { 'tier-2-seo': cap } } } });
    assert.deepEqual((await planned(bad, tier)).skipped, CAP_SKIP, JSON.stringify(cap));
  }
  const badSpend = budgetStore({ settings, ledger: { totals: { byPurpose: {}, bySite: { alpha: 'x' } } } });
  assert.deepEqual((await planned(badSpend, tier)).skipped, CAP_SKIP);
});

test('the balance floor limits the list by the last known balance', async () => {
  const mk = (balance, floor = 5) => budgetStore({ settings: { balanceFloorUsd: floor }, ledger: { totals: { byPurpose: {} }, balance } });
  assert.equal((await planned(mk({ usd: 5.06 }))).checks.length, 2);
  assert.equal((await planned(mk({ usd: 5.03 }))).checks.length, 1);
  assert.deepEqual((await planned(mk({ usd: 5 }))).skipped, CAP_SKIP);
  assert.deepEqual((await planned(mk({ usd: 1 }))).skipped, CAP_SKIP);
  // No balance known, or no floor set: not applied.
  assert.equal((await planned(mk(undefined))).checks.length, 2);
  assert.equal((await planned(mk(null))).checks.length, 2);
  assert.equal((await planned(budgetStore({ ledger: { totals: { byPurpose: {} }, balance: { usd: 0 } } }))).checks.length, 2);
  for (const junk of [{ usd: 'x' }, { usd: null }, {}, { usd: -3 }, 5, 'many']) {
    assert.deepEqual((await planned(mk(junk))).skipped, CAP_SKIP, JSON.stringify(junk));
  }
  for (const floor of [null, 'x', -1, true, '1e1']) {
    assert.deepEqual((await planned(mk({ usd: 50 }, floor))).skipped, CAP_SKIP, JSON.stringify(floor));
  }
});

// The same preview for a site that has no agreed keywords.
async function previewWithoutKeywords(store) {
  let out = null;
  await withApp({ settings: state(SHADOW), store, clientRecordFor: withKeywords([]) }, async (ctx) => { out = (await ctx.call(URL_OK)).data; });
  return out;
}

test('a booked amount for the purpose that cannot be read skips the site as cap, with or without keywords', async () => {
  const NO_KEYWORDS = [{ siteId: 'alpha', reason: 'no_keywords' }];
  for (const spent of [null, '', 'x', true, [1], -1, {}, '1e2']) {
    const ledger = { totals: { byPurpose: { aiVisibility: spent } } };
    const withKw = await planned(budgetStore({ ledger }));
    assert.deepEqual(withKw.checks, [], JSON.stringify(spent));
    assert.deepEqual(withKw.skipped, CAP_SKIP, JSON.stringify(spent));
    // The budget is judged before the keywords, so the answer is the same with none.
    assert.deepEqual((await previewWithoutKeywords(budgetStore({ ledger }))).skipped, CAP_SKIP, JSON.stringify(spent));
  }
  // A purpose cap that cannot be read is the same answer.
  for (const cap of [null, '', 'x', true, [1], -1]) {
    assert.deepEqual((await previewWithoutKeywords(recordingStore({ cap }))).skipped, CAP_SKIP, JSON.stringify(cap));
  }
  // A booking that is absent counts as nothing, and then the keywords decide.
  for (const byPurpose of [undefined, {}]) {
    const ledger = { totals: { byPurpose } };
    assert.equal((await planned(budgetStore({ ledger }))).checks.length, 2);
    assert.deepEqual((await previewWithoutKeywords(budgetStore({ ledger }))).skipped, NO_KEYWORDS);
  }
});

test('a last known balance whose amount cannot be read skips the site as cap, with or without keywords', async () => {
  const mk = (balance) => budgetStore({ settings: { balanceFloorUsd: 5 }, ledger: { totals: { byPurpose: {} }, balance } });
  for (const balance of [{ usd: 'x' }, { usd: null }, { usd: undefined }, {}, { usd: -3 }, { usd: true }, { usd: [9] }, { usd: '1e2' }, 5, 'many', []]) {
    assert.deepEqual((await planned(mk(balance))).checks, [], JSON.stringify(balance));
    assert.deepEqual((await planned(mk(balance))).skipped, CAP_SKIP, JSON.stringify(balance));
    assert.deepEqual((await previewWithoutKeywords(mk(balance))).skipped, CAP_SKIP, JSON.stringify(balance));
  }
  // No balance known at all is not an unreadable one.
  for (const balance of [undefined, null]) {
    assert.equal((await planned(mk(balance))).checks.length, 2);
    assert.deepEqual((await previewWithoutKeywords(mk(balance))).skipped, [{ siteId: 'alpha', reason: 'no_keywords' }]);
  }
});

test('a monthly cap that cannot be read gives cap for a site with no keywords, and a readable one gives no_keywords', async () => {
  for (const monthlyUsd of [null, '', 'x', -1, true, [3], '1e2', {}]) {
    const out = await previewWithoutKeywords(budgetStore({ settings: { budgets: { monthlyUsd } } }));
    assert.deepEqual(out.checks, [], JSON.stringify(monthlyUsd));
    assert.deepEqual(out.skipped, CAP_SKIP, JSON.stringify(monthlyUsd));
  }
  // A total of the month that cannot be read against a readable cap is the same answer.
  for (const usd of [null, 'x', -1, true]) {
    const out = await previewWithoutKeywords(budgetStore({ settings: { budgets: { monthlyUsd: 20 } }, ledger: { totals: { usd, byPurpose: {} } } }));
    assert.deepEqual(out.skipped, CAP_SKIP, JSON.stringify(usd));
  }
  for (const monthlyUsd of [undefined, 20, '20']) {
    const out = await previewWithoutKeywords(budgetStore({ settings: { budgets: { monthlyUsd } } }));
    assert.deepEqual(out.skipped, [{ siteId: 'alpha', reason: 'no_keywords' }], String(monthlyUsd));
  }
  // A readable cap that is already used up is not an unreadable one: the keywords still decide.
  const used = budgetStore({ settings: { budgets: { monthlyUsd: 0.1 } }, ledger: { totals: { usd: 5, byPurpose: {} } } });
  assert.deepEqual((await previewWithoutKeywords(used)).skipped, [{ siteId: 'alpha', reason: 'no_keywords' }]);
  assert.deepEqual((await planned(used)).skipped, CAP_SKIP);
});

test('the tightest of the caps decides', async () => {
  const settings = { balanceFloorUsd: 5, budgets: { monthlyUsd: 0.5, perSiteMonthlyUsd: { 'tier-2-seo': 0.5 } } };
  const store = budgetStore({ settings, ledger: { totals: { usd: 0.1, byPurpose: { aiVisibility: 0.1 }, bySite: { alpha: 0.1 } }, balance: { usd: 5.03 } } });
  assert.equal((await planned(store, { sitePlan: { tierId: 'tier-2-seo' } })).checks.length, 1);
});

test('the preview never reads the sales store: without an injected list the site has no client record', async () => {
  // A stored row that the sales reader would migrate and write back. The route must leave the file as it is.
  const salesFile = join(dataDir, 'sales-clients.json');
  const raw = JSON.stringify([{ id: 'client-alpha', hubSite: { siteKey: 'alpha' }, status: 'won' }]);
  writeFileSync(salesFile, raw);
  const store = recordingStore({ clients: { 'client-alpha': { agreedKeywords: ['maler'] } } });
  await withApp({ settings: state(SHADOW), store, clientRecordFor: null }, async (ctx) => {
    const out = await ctx.call(URL_OK);
    assert.equal(out.status, 200);
    assert.deepEqual(out.data.skipped, [{ siteId: 'alpha', reason: 'no_keywords' }]);
    assert.deepEqual(store.calls.filter((row) => row.startsWith('client:')), []);
  });
  assert.equal(readFileSync(salesFile, 'utf8'), raw);
  // The sales reader does write here, so the check above is able to fail.
  const sales = await import('../data/sales.js');
  sales.getSalesClients();
  assert.notEqual(readFileSync(salesFile, 'utf8'), raw);
  writeFileSync(salesFile, '[]');
});

test('the disabled answer is not cached', async () => {
  for (const node of [OFF, PAUSED]) {
    await withApp({ settings: state(node) }, async (ctx) => {
      const out = await ctx.call(URL_OK);
      assert.equal(out.status, 404);
      assert.equal(out.cache, 'no-store');
    });
  }
});

test('paused is only off for null, undefined and false; any other value counts as paused', async () => {
  for (const paused of [null, undefined, false]) {
    await withApp({ settings: state({ enabled: true, mode: 'shadow', paused }) }, async (ctx) => {
      assert.equal((await ctx.call(URL_OK)).status, 200, `paused ${String(paused)}`);
    });
  }
  for (const paused of [0, '', true, 1, 'yes', [], {}, { reason: 'x' }]) {
    await withApp({ settings: state({ enabled: true, mode: 'shadow', paused }) }, async (ctx) => {
      const out = await ctx.call(URL_OK);
      assert.equal(out.status, 404, `paused ${JSON.stringify(paused)}`);
      assert.deepEqual(out.data, { code: 'disabled' });
      assert.deepEqual(ctx.store.calls, []);
    });
  }
});

test('the month follows the Oslo calendar for the schedule and the UTC calendar for the ledger', async () => {
  // 23:30 UTC on 30 Nov is already 1 Dec in Oslo.
  const edge = Date.parse('2026-11-30T23:30:00.000Z');
  await withApp({ settings: state(SHADOW), now: edge }, async (ctx) => {
    const out = await ctx.call(URL_OK);
    assert.equal(out.data.month, '2026-12');
    assert.ok(ctx.store.calls.includes('ledger:2026-11'));
    assert.ok(!ctx.store.calls.includes('ledger:2026-12'));
  });
  // 23:30 UTC on 31 Dec is already 1 Jan in Oslo.
  await withApp({ settings: state(SHADOW), now: Date.parse('2026-12-31T23:30:00.000Z') }, async (ctx) => {
    assert.equal((await ctx.call(URL_OK)).data.month, '2027-01');
  });
});

test('a negative or unreadable amount in the ledger or the budget counts as unreadable', async () => {
  for (const store of [recordingStore({ spent: -1 }), recordingStore({ cap: -1 }), recordingStore({ spent: 'lots' })]) {
    await withApp({ settings: state(SHADOW), store }, async (ctx) => {
      assert.deepEqual((await ctx.call(URL_OK)).data.skipped, [{ siteId: 'alpha', reason: 'cap' }]);
    });
  }
});

test('the place and the language come from the site fields in turn', async () => {
  const keyword = ['rørlegger'];
  const cases = [
    [{ location: '', locationLabel: 'Kystby', language: '', locale: 'en-GB' }, { language: 'en', location: 'Kystby' }],
    [{ location: 'Testby', locationLabel: 'Kystby', language: 'en', locale: 'nb' }, { language: 'en', location: 'Testby' }],
    [{ location: '', locationLabel: '', language: 'nb' }, { language: 'nb', location: 'Fjellvik' }],
  ];
  for (const [fields, want] of cases) {
    const clientRecordFor = () => ({ agreedKeywords: keyword, planSummary: { town: 'Fjellvik' } });
    await withApp({ settings: state(SHADOW), clientRecordFor, getSiteByKey: () => alphaSite(fields) }, async (ctx) => {
      const out = await ctx.call(URL_OK);
      assert.equal(out.data.checks[0].prompt, cycle.buildAiPrompt({ keyword: keyword[0], ...want }), JSON.stringify(fields));
    });
  }
});

test('agreed keywords that are not a list give no checks', async () => {
  for (const agreedKeywords of ['rørlegger, maler', { a: 1 }, null, 5]) {
    await withApp({ settings: state(SHADOW), clientRecordFor: () => ({ agreedKeywords }) }, async (ctx) => {
      assert.deepEqual((await ctx.call(URL_OK)).data.skipped, [{ siteId: 'alpha', reason: 'no_keywords' }]);
    });
  }
});

test('without an injected lookup, the sales client of the site decides which record is read', async () => {
  const clients = [
    { id: 'client-other', hubSite: { siteKey: 'beta' } },
    { id: 'client-alpha', hubSite: { siteKey: 'alpha' } },
  ];
  const store = recordingStore({ clients: { 'client-alpha': { agreedKeywords: ['maler'] }, 'client-other': { agreedKeywords: ['feil'] } } });
  await withApp({ settings: state(SHADOW), store, clientRecordFor: null, salesClients: () => clients }, async (ctx) => {
    const out = await ctx.call(URL_OK);
    assert.deepEqual(out.data.checks.map((row) => row.keyword), ['maler']);
    assert.deepEqual(store.calls.filter((row) => row.startsWith('client:')), ['client:client-alpha']);
  });
  const none = recordingStore();
  await withApp({ settings: state(SHADOW), store: none, clientRecordFor: null, salesClients: () => [] }, async (ctx) => {
    assert.deepEqual((await ctx.call(URL_OK)).data.skipped, [{ siteId: 'alpha', reason: 'no_keywords' }]);
    assert.deepEqual(none.calls.filter((row) => row.startsWith('client:')), []);
  });
  const noId = recordingStore();
  await withApp({ settings: state(SHADOW), store: noId, clientRecordFor: null, salesClients: () => [{ hubSite: { siteKey: 'alpha' } }] }, async (ctx) => {
    assert.deepEqual((await ctx.call(URL_OK)).data.skipped, [{ siteId: 'alpha', reason: 'no_keywords' }]);
    assert.deepEqual(noId.calls.filter((row) => row.startsWith('client:')), []);
  });
  await withApp({ settings: state(SHADOW), clientRecordFor: null, salesClients: () => { throw new Error('gone'); } }, async (ctx) => {
    assert.deepEqual((await ctx.call(URL_OK)).data.skipped, [{ siteId: 'alpha', reason: 'no_keywords' }]);
  });
});

test('the probe list has the staff row for the route', () => {
  const probe = JSON.parse(readFileSync(fileURLToPath(new URL('./ship/probe-routes.json', import.meta.url)), 'utf8'));
  const rows = probe.routes.filter((row) => String(row.path).includes('ai-visibility'));
  assert.deepEqual(rows, [{ method: 'GET', path: '/api/admin/seo/ai-visibility', expect: 'staff' }]);
});
