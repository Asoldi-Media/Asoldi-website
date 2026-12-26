// Page speed run: the switch, the staff routes, their guards and what a run stores.
// Every host is invented (example.invalid). The fetch is injected; nothing is opened on the network.
//
// Run: HUB_SAFE_MODE=1 node --test scripts/seo-pagespeed-wiring.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-pagespeed-wiring-'));
process.env.APP_DATA_DIR = dataDir;
process.env.DATA_DIR = '';
process.env.PERSIST_PRODUCTION_ENV = '0';

const settingsStore = await import('../data/automation-settings.js');
const safeMode = await import('../lib/safe-mode.js');
const routes = await import('../lib/routes/seo-pagespeed-routes.js');
const optional = await import('../lib/routes/optional-routes.js');

const NOW = Date.parse('2026-12-09T08:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const OFF = { enabled: false, mode: 'shadow', paused: null };
const SHADOW = { enabled: true, mode: 'shadow', paused: null };
const AUTO = { enabled: true, mode: 'auto', paused: null };
const PAUSED = { enabled: true, mode: 'auto', paused: { reason: 'checking' } };
const RUN = '/api/admin/seo/pagespeed/run';
const READ = '/api/admin/seo/pagespeed';
const HOME = 'https://alpha.example.invalid/';
const MONEY = 'https://alpha.example.invalid/tak';

const fixture = (name) => JSON.parse(readFileSync(fileURLToPath(new URL(`./fixtures/seo-ops/pagespeed/${name}.json`, import.meta.url)), 'utf8'));
const MOBILE = fixture('mobile');
const DESKTOP = fixture('desktop');

test.after(() => {
  safeMode.resetSafeModeForTests();
  rmSync(dataDir, { recursive: true, force: true });
});

/** A fetch that answers with the fixture for the asked strategy and records every URL. */
function fakeFetch({ fail = null, gate = null } = {}) {
  const urls = [];
  const fn = async (url) => {
    urls.push(String(url));
    if (gate) await gate;
    const kind = fail ? fail(String(url), urls.length) : null;
    if (kind === 'quota') return { ok: false, status: 429, json: async () => ({}) };
    if (kind === 'down') throw new Error('offline');
    if (kind === 'junk') return { ok: true, status: 200, json: async () => ({ unrelated: [] }) };
    const body = String(url).includes('strategy=desktop') ? DESKTOP : MOBILE;
    return { ok: true, status: 200, json: async () => body };
  };
  fn.urls = urls;
  return fn;
}

/** A store that records every call. With keep it also applies writes to its documents. */
function recordingStore(docs = {}, { keep = false } = {}) {
  const calls = [];
  return {
    calls,
    docs,
    readSite(key) { calls.push(`read:${key}`); return docs[key] || { siteKey: key, pagespeed: [] }; },
    async updateSite(key, fn) {
      calls.push(`write:${key}`);
      const draft = structuredClone(docs[key] || { siteKey: key, pagespeed: [] });
      await fn(draft);
      if (keep) docs[key] = draft;
      return draft;
    },
    listSites() { calls.push('list'); return []; },
    readGlobal() { calls.push('read-global'); return null; },
    async updateGlobal() { calls.push('write-global'); return null; },
    writes() { return calls.filter((row) => row.startsWith('write')); },
  };
}

/** Stored rows of one run: every url given, mobile and desktop, stamped at `at`. */
function runRows(at, urls = [HOME], strategies = ['mobile', 'desktop']) {
  return urls.flatMap((url) => strategies.map((strategy) => ({ measuredAt: new Date(at).toISOString(), url, strategy })));
}

function alphaSite(extra = {}) {
  return { site_key: 'alpha', name: 'Nordlys Testverksted', canonicalHost: 'alpha.example.invalid', ...extra };
}

async function routeApp({
  settings,
  store = recordingStore(),
  fetchImpl = fakeFetch(),
  getSiteByKey = null,
  adminAuth = true,
  now = NOW,
  sleep = null,
  minGapMs = 2000,
  rateLimit = { limit: 50, windowMs: 60 * 60 * 1000 },
  identity = null,
  runImpl = undefined,
} = {}) {
  const delays = [];
  const app = express();
  app.use(express.json());
  const admin = (req, res, next) => {
    if (req.get('x-test-admin') !== 'yes') return res.status(401).json({ message: 'Unauthorized' });
    req.admin = identity ? identity(req) : { username: req.get('x-test-user') || 'staff' };
    return next();
  };
  routes.register(app, {
    ...(adminAuth ? { adminAuth: admin } : {}),
    settings: () => settings.current,
    store,
    fetchImpl,
    ...(runImpl ? { runImpl } : {}),
    getSiteByKey: getSiteByKey || ((key) => (key === 'alpha' || key === 'alpha-old' ? alphaSite() : null)),
    now,
    sleep: sleep || (async (ms) => { delays.push(ms); }),
    minGapMs,
    rateLimit,
  });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, { admin: signedIn = true, user = null, body } = {}) => {
    const headers = { ...(signedIn ? { 'x-test-admin': 'yes' } : {}), ...(user ? { 'x-test-user': user } : {}) };
    const init = { method, headers };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = typeof body === 'string' ? body : JSON.stringify(body);
    }
    const response = await fetch(`${base}${path}`, init);
    const text = await response.text();
    return {
      status: response.status,
      data: text ? JSON.parse(text) : null,
      cache: response.headers.get('cache-control'),
      retryAfter: response.headers.get('retry-after'),
    };
  };
  const run = (siteKey = 'alpha', options = {}) => call('POST', RUN, { ...options, body: { siteKey } });
  return { call, run, store, fetchImpl, delays, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function withApp(options, fn) {
  const ctx = await routeApp(options);
  try {
    return await fn(ctx);
  } finally {
    await ctx.close();
  }
}

const state = (node) => ({ current: { seo: { pageSpeed: node } } });

// --- registration and defaults

test('the switch defaults to off, shadow and not paused', () => {
  assert.deepEqual(settingsStore.defaultAutomationSettings().seo.pageSpeed, OFF);
  assert.deepEqual([...settingsStore.PAGESPEED_SETTING_PATHS], ['seo.pageSpeed.enabled', 'seo.pageSpeed.mode']);
});

test('the route module is listed and present in the optional route set', () => {
  assert.ok(optional.OPTIONAL_ROUTE_MODULES.includes('./seo-pagespeed-routes.js'));
  assert.equal(optional.PRESENT_ROUTE_MODULES['./seo-pagespeed-routes.js'].register, routes.register);
});

test('the switch takes enabled, mode and a paused reason, and refuses bad values', () => {
  const current = settingsStore.defaultAutomationSettings();
  const ok = settingsStore.validateAutomationSettings(
    { seo: { pageSpeed: { enabled: true, mode: 'auto', paused: { reason: 'checking' } } } },
    { current, by: 'test' },
  );
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.equal(ok.value.seo.pageSpeed.enabled, true);
  assert.equal(ok.value.seo.pageSpeed.mode, 'auto');
  assert.equal(ok.value.seo.pageSpeed.paused.reason, 'checking');
  assert.equal(ok.value.seo.pageSpeed.paused.by, 'test');
  for (const bad of [{ mode: 'loud' }, { paused: 'yes' }, { enabled: 'yes' }]) {
    assert.equal(settingsStore.validateAutomationSettings({ seo: { pageSpeed: bad } }, { current, by: 'test' }).ok, false, JSON.stringify(bad));
  }
});

test('an unknown mode in the stored settings runs as shadow, and a run reports the mode it ran in', async () => {
  await withApp({ settings: state({ enabled: true, mode: 'loud', paused: null }) }, async (ctx) => {
    assert.equal((await ctx.run('alpha')).data.mode, 'shadow');
    assert.equal((await ctx.call('GET', `${READ}?siteKey=alpha`)).data.mode, 'shadow');
  });
  await withApp({ settings: state(AUTO) }, async (ctx) => {
    assert.equal((await ctx.call('GET', `${READ}?siteKey=alpha`)).data.mode, 'auto');
  });
});

test('the other seo switches keep their defaults', () => {
  const seo = settingsStore.defaultAutomationSettings().seo;
  assert.deepEqual(seo.liveAudit, OFF);
  assert.deepEqual(seo.reportBuilder, OFF);
});

// --- guards

test('with the switch off, paused or missing, a staff session gets 404 disabled and nothing happens', async () => {
  for (const settings of [state(OFF), state(PAUSED), { current: { seo: {} } }, { current: null }, state([]), state({ enabled: 'true', mode: 'auto' })]) {
    await withApp({ settings }, async (ctx) => {
      for (const out of [await ctx.run('alpha'), await ctx.call('GET', `${READ}?siteKey=alpha`)]) {
        assert.equal(out.status, 404);
        assert.deepEqual(out.data, { code: 'disabled' });
      }
      assert.deepEqual(ctx.store.calls, []);
      assert.deepEqual(ctx.fetchImpl.urls, []);
    });
  }
});

test('without a session both routes answer 401 whether the switch is off or on, and nothing happens', async () => {
  for (const node of [OFF, PAUSED, SHADOW, AUTO]) {
    await withApp({ settings: state(node) }, async (ctx) => {
      assert.equal((await ctx.run('alpha', { admin: false })).status, 401);
      assert.equal((await ctx.call('GET', `${READ}?siteKey=alpha`, { admin: false })).status, 401);
      assert.deepEqual(ctx.store.calls, []);
      assert.deepEqual(ctx.fetchImpl.urls, []);
    });
  }
});

test('without an admin check wired in, both routes answer 401 even with the switch on', async () => {
  await withApp({ settings: state(AUTO), adminAuth: false }, async (ctx) => {
    assert.equal((await ctx.run('alpha')).status, 401);
    assert.equal((await ctx.call('GET', `${READ}?siteKey=alpha`)).status, 401);
    assert.deepEqual(ctx.fetchImpl.urls, []);
  });
});

test('the admin check runs before the switch gate', async () => {
  await withApp({ settings: state(OFF) }, async (ctx) => {
    assert.equal((await ctx.run('alpha', { admin: false })).status, 401);
    assert.equal((await ctx.run('alpha')).status, 404);
  });
});

test('a missing or malformed siteKey is 400, and nothing is looked up, read or fetched', async () => {
  const lookups = [];
  const getSiteByKey = (key) => { lookups.push(key); return alphaSite(); };
  const bad = [undefined, '', '   ', 'a/b', 'a b', '../../etc', 'a\u0000b', 'x'.repeat(81), ['a'], { a: 1 }, 7, null];
  await withApp({ settings: state(SHADOW), getSiteByKey }, async (ctx) => {
    for (const value of bad) {
      const out = await ctx.call('POST', RUN, { body: value === undefined ? {} : { siteKey: value } });
      assert.equal(out.status, 400, JSON.stringify(value));
      assert.equal(out.cache, 'no-store');
    }
    const empty = await ctx.call('POST', RUN, { body: '' });
    assert.equal(empty.status, 400);
    for (const path of [
      READ, `${READ}?siteKey=`, `${READ}?siteKey=%20%20`, `${READ}?siteKey=a%2Fb`, `${READ}?siteKey=a%20b`,
      `${READ}?siteKey=${'x'.repeat(81)}`, `${READ}?siteKey=a&siteKey=b`, `${READ}?siteKey[]=a`,
    ]) {
      const out = await ctx.call('GET', path);
      assert.equal(out.status, 400, path);
      assert.equal(out.cache, 'no-store', path);
    }
    assert.deepEqual(lookups, []);
    assert.deepEqual(ctx.store.calls, []);
    assert.deepEqual(ctx.fetchImpl.urls, []);
    // The longest allowed key and a key with surrounding spaces both reach the lookup.
    await ctx.run('x'.repeat(80));
    await ctx.run('  alpha  ');
    assert.deepEqual(lookups, ['x'.repeat(80), 'alpha']);
  });
});

test('an unknown site is 404 unknown-site, with no read, write or fetch', async () => {
  await withApp({ settings: state(SHADOW) }, async (ctx) => {
    const out = await ctx.run('nobody');
    assert.equal(out.status, 404);
    assert.deepEqual(out.data, { code: 'unknown-site' });
    const read = await ctx.call('GET', `${READ}?siteKey=nobody`);
    assert.equal(read.status, 404);
    assert.deepEqual(read.data, { code: 'unknown-site' });
    assert.deepEqual(ctx.store.calls, []);
    assert.deepEqual(ctx.fetchImpl.urls, []);
  });
});

test('a site lookup that throws is a 500 with no detail and no fetch', async () => {
  const getSiteByKey = () => { throw new Error('disk path /secret/place'); };
  await withApp({ settings: state(SHADOW), getSiteByKey }, async (ctx) => {
    const out = await ctx.run('alpha');
    assert.equal(out.status, 500);
    assert.deepEqual(out.data, { message: 'Could not run the page speed check.' });
    assert.deepEqual(ctx.fetchImpl.urls, []);
    // The failed call must not leave the run lock held.
    assert.notEqual((await ctx.run('alpha')).status, 409);
  });
});

// --- safe mode

test('in safe mode a run is refused with 200 safe-mode, and nothing is fetched, read or written', async () => {
  safeMode.installSafeMode({ env: { HUB_SAFE_MODE: '1' }, dataDir, log: null, egress: false });
  try {
    await withApp({ settings: state(AUTO) }, async (ctx) => {
      const out = await ctx.run('alpha');
      assert.equal(out.status, 200);
      assert.deepEqual(out.data, { ok: false, reason: 'safe-mode' });
      assert.deepEqual(ctx.fetchImpl.urls, []);
      assert.deepEqual(ctx.store.calls, []);
      // The read route is read only and still answers.
      const read = await ctx.call('GET', `${READ}?siteKey=alpha`);
      assert.equal(read.status, 200);
      assert.deepEqual(ctx.fetchImpl.urls, []);
    });
  } finally {
    safeMode.resetSafeModeForTests();
  }
});

test('safe mode does not open a switch that is off, and a 401 stays a 401', async () => {
  safeMode.installSafeMode({ env: { HUB_SAFE_MODE: '1' }, dataDir, log: null, egress: false });
  try {
    await withApp({ settings: state(OFF) }, async (ctx) => {
      assert.equal((await ctx.run('alpha')).status, 404);
      assert.equal((await ctx.run('alpha', { admin: false })).status, 401);
    });
  } finally {
    safeMode.resetSafeModeForTests();
  }
});

// --- a run and what it stores

test('a run measures the home page mobile then desktop and stores two rows stamped with the request time', async () => {
  for (const node of [SHADOW, AUTO]) {
    const store = recordingStore();
    await withApp({ settings: state(node), store }, async (ctx) => {
      const out = await ctx.run('alpha');
      assert.equal(out.status, 200);
      assert.equal(out.cache, 'no-store');
      assert.equal(out.data.ok, true);
      assert.equal(out.data.mode, node.mode);
      assert.equal(out.data.measuredAt, new Date(NOW).toISOString());
      assert.equal(out.data.stored, 2);
      assert.deepEqual(out.data.results.map((row) => [row.strategy, row.url, row.ok]), [['mobile', HOME, true], ['desktop', HOME, true]]);
      assert.equal(ctx.fetchImpl.urls.length, 2);
      assert.match(ctx.fetchImpl.urls[0], /strategy=mobile/);
      assert.match(ctx.fetchImpl.urls[1], /strategy=desktop/);
      assert.deepEqual(store.calls, ['read:alpha', 'write:alpha']);
    });
  }
});

test('the stored rows have the parsed shape, a grade and the request time', async () => {
  const store = recordingStore({}, { keep: true });
  await withApp({ settings: state(SHADOW), store }, async (ctx) => {
    await ctx.run('alpha');
    const rows = store.docs.alpha.pagespeed;
    assert.equal(rows.length, 2);
    assert.deepEqual(Object.keys(rows[0]).sort(), ['finalUrl', 'grade', 'measuredAt', 'metrics', 'opportunities', 'scores', 'strategy', 'url']);
    assert.equal(rows[0].measuredAt, new Date(NOW).toISOString());
    assert.equal(rows[0].strategy, 'mobile');
    assert.equal(rows[0].url, HOME);
    assert.equal(rows[0].grade, 'needs-work');
    assert.deepEqual(rows[0].scores, { performance: 61, seo: 92, accessibility: 88, bestPractices: 96 });
    assert.deepEqual(rows[0].metrics.lcpMs, { value: 3820.7, source: 'lab' });
    assert.equal(rows[0].opportunities.length, 5);
    assert.equal(rows[1].strategy, 'desktop');
    assert.equal(rows[1].grade, 'good');
    assert.deepEqual(rows[1].scores, { performance: 94, seo: 100, accessibility: 91, bestPractices: 83 });
    // Only the speed list was written; the rest of the document is as it was.
    assert.deepEqual(Object.keys(store.docs.alpha).sort(), ['pagespeed', 'siteKey']);
    assert.deepEqual(store.writes(), ['write:alpha']);
  });
});

test('a money page that differs is measured too; one that matches, or none, is not', async () => {
  await withApp({ settings: state(SHADOW), getSiteByKey: () => alphaSite({ moneyPageUrl: MONEY }) }, async (ctx) => {
    const out = await ctx.run('alpha');
    assert.equal(out.data.stored, 4);
    assert.deepEqual(out.data.results.map((row) => [row.url, row.strategy]), [
      [HOME, 'mobile'], [HOME, 'desktop'], [MONEY, 'mobile'], [MONEY, 'desktop'],
    ]);
    assert.equal(ctx.fetchImpl.urls.length, 4);
  });
  for (const extra of [{ moneyPageUrl: HOME }, { moneyPageUrl: '' }, { moneyPageUrl: 12 }, {}]) {
    await withApp({ settings: state(SHADOW), getSiteByKey: () => alphaSite(extra) }, async (ctx) => {
      assert.equal((await ctx.run('alpha')).data.stored, 2, JSON.stringify(extra));
    });
  }
});

test('a money page on another host is ignored, with or without a query string that names the home host', async () => {
  const other = [
    'https://other.example.invalid/tak',
    'https://other.example.invalid/?ref=alpha.example.invalid',
    'https://other.example.invalid/tak?next=https://alpha.example.invalid/',
    'https://alpha.example.invalid.other.example.invalid/tak',
    'https://alpha.example.invalid@other.example.invalid/tak',
    'https://other.example.invalid/#alpha.example.invalid',
    'https://alpha.example.invalid:8443/tak',
    'https://sub.alpha.example.invalid/tak',
    'not a url',
  ];
  for (const moneyPageUrl of other) {
    await withApp({ settings: state(SHADOW), getSiteByKey: () => alphaSite({ moneyPageUrl }) }, async (ctx) => {
      const out = await ctx.run('alpha');
      assert.equal(out.data.stored, 2, moneyPageUrl);
      assert.deepEqual(out.data.results.map((row) => row.url), [HOME, HOME], moneyPageUrl);
      assert.ok(ctx.fetchImpl.urls.every((url) => !url.includes('other.example.invalid')), moneyPageUrl);
      assert.equal(ctx.fetchImpl.urls.length, 2, moneyPageUrl);
    });
  }
});

test('a money page on the home host is measured, whatever the letter case, spaces, port form or query string', async () => {
  const same = [
    ' https://alpha.example.invalid/tak ',
    'https://ALPHA.example.invalid/tak',
    'https://alpha.example.invalid:443/tak',
    'https://alpha.example.invalid/tak?utm=1',
  ];
  for (const moneyPageUrl of same) {
    await withApp({ settings: state(SHADOW), getSiteByKey: () => alphaSite({ moneyPageUrl }) }, async (ctx) => {
      const out = await ctx.run('alpha');
      assert.equal(out.data.stored, 4, moneyPageUrl);
      assert.deepEqual([...new Set(out.data.results.map((row) => new URL(row.url).host))], ['alpha.example.invalid'], moneyPageUrl);
      assert.equal(out.data.results[2].url.startsWith('https://alpha.example.invalid/tak'), true, moneyPageUrl);
    });
  }
});

test('a money page is never measured when the record has no home page of its own', async () => {
  await withApp({ settings: state(SHADOW), getSiteByKey: () => ({ site_key: 'alpha', canonicalHost: undefined, moneyPageUrl: MONEY }) }, async (ctx) => {
    assert.deepEqual((await ctx.run('alpha')).data, { ok: false, reason: 'no-page' });
    assert.deepEqual(ctx.fetchImpl.urls, []);
  });
});

test('every address given to the fetch is a call to the measuring service', async () => {
  await withApp({ settings: state(SHADOW), getSiteByKey: () => alphaSite({ moneyPageUrl: `${MONEY}?x=1` }) }, async (ctx) => {
    assert.equal((await ctx.run('alpha')).data.stored, 4);
    assert.equal(ctx.fetchImpl.urls.length, 4);
    for (const url of ctx.fetchImpl.urls) {
      assert.ok(url.startsWith('https://www.googleapis.com/pagespeedonline/v5/runPagespeed?'), url);
    }
  });
});

test('without an injected fetch the route hands the run helper undefined, with one it hands that fetch', async () => {
  const seen = [];
  const spy = async (args) => { seen.push(args); return { ok: false, reason: 'network' }; };
  await withApp({ settings: state(SHADOW), fetchImpl: null, runImpl: spy }, async (ctx) => {
    assert.equal((await ctx.run('alpha')).status, 200);
    assert.equal(seen.length, 2);
    for (const args of seen) {
      assert.equal(args.fetchFn, undefined);
      assert.notEqual(args.fetchFn, globalThis.fetch);
      assert.deepEqual(Object.keys(args).sort(), ['fetchFn', 'strategy', 'url']);
    }
  });
  // Registered with no fetch option at all, as the optional route set does.
  const bare = [];
  const app = express();
  app.use(express.json());
  routes.register(app, {
    adminAuth: (req, _res, next) => { req.admin = { username: 'staff' }; next(); },
    settings: () => state(SHADOW).current,
    store: recordingStore(),
    getSiteByKey: () => alphaSite(),
    runImpl: async (args) => { bare.push(args); return { ok: false, reason: 'network' }; },
    now: NOW,
    sleep: async () => {},
  });
  const server = await new Promise((resolve) => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${RUN}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ siteKey: 'alpha' }) });
    assert.equal(response.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  assert.equal(bare.length, 2);
  assert.ok(bare.every((args) => args.fetchFn === undefined));
  const mine = fakeFetch();
  const seenMine = [];
  const spyMine = async (args) => { seenMine.push(args); return { ok: false, reason: 'network' }; };
  await withApp({ settings: state(SHADOW), fetchImpl: mine, runImpl: spyMine }, async (ctx) => {
    await ctx.run('alpha');
    assert.equal(seenMine.length, 2);
    assert.ok(seenMine.every((args) => args.fetchFn === mine));
  });
});

test('the measurements are paced by the minimum gap', async () => {
  await withApp({ settings: state(SHADOW), getSiteByKey: () => alphaSite({ moneyPageUrl: MONEY }), minGapMs: 3000 }, async (ctx) => {
    await ctx.run('alpha');
    assert.deepEqual(ctx.delays, [3000, 3000, 3000]);
  });
  await withApp({ settings: state(SHADOW), minGapMs: 5000 }, async (ctx) => {
    await ctx.run('alpha');
    assert.deepEqual(ctx.delays, [5000]);
  });
});

test('the home page comes from the record host fields, as an https origin only', async () => {
  const cases = [
    [{ canonicalHost: 'alpha.example.invalid' }, HOME],
    [{ canonicalHost: '', canonicalUrl: 'http://alpha.example.invalid/om-oss?x=1' }, HOME],
    [{ canonicalHost: undefined, domain: 'ALPHA.example.invalid' }, HOME],
    [{ canonicalHost: undefined, url: 'https://user:pw@alpha.example.invalid/a' }, null],
  ];
  for (const [extra, expected] of cases) {
    await withApp({ settings: state(SHADOW), getSiteByKey: () => ({ site_key: 'alpha', ...extra }) }, async (ctx) => {
      const out = await ctx.run('alpha');
      if (expected) {
        assert.equal(out.data.results[0].url, expected, JSON.stringify(extra));
      } else {
        assert.deepEqual(out.data, { ok: false, reason: 'no-page' });
        assert.deepEqual(ctx.fetchImpl.urls, []);
      }
    });
  }
});

test('a record with no usable page, or only a blocked host, fetches nothing and writes nothing', async () => {
  for (const extra of [{ canonicalHost: undefined }, { canonicalHost: 'localhost' }, { canonicalHost: '192.168.1.5' }, { canonicalHost: 'printer.local' }, { canonicalHost: 'intranet' }, { canonicalHost: { a: 1 } }]) {
    await withApp({ settings: state(SHADOW), getSiteByKey: () => ({ site_key: 'alpha', ...extra }) }, async (ctx) => {
      const out = await ctx.run('alpha');
      assert.equal(out.status, 200, JSON.stringify(extra));
      assert.deepEqual(out.data, { ok: false, reason: 'no-page' });
      assert.deepEqual(ctx.fetchImpl.urls, []);
      assert.deepEqual(ctx.store.writes(), []);
    });
  }
});

test('surrounding spaces on the siteKey are trimmed before the lookup, on both routes', async () => {
  const lookups = [];
  const getSiteByKey = (key) => { lookups.push(key); return alphaSite(); };
  await withApp({ settings: state(SHADOW), getSiteByKey }, async (ctx) => {
    assert.equal((await ctx.call('GET', `${READ}?siteKey=%20alpha%20`)).status, 200);
    assert.equal((await ctx.run('\talpha ')).status, 200);
    assert.deepEqual(lookups, ['alpha', 'alpha']);
  });
});

test('an old alias reads and writes the document of the current key', async () => {
  const store = recordingStore({}, { keep: true });
  await withApp({ settings: state(SHADOW), store }, async (ctx) => {
    const viaAlias = await ctx.run('alpha-old');
    assert.equal(viaAlias.data.stored, 2);
    assert.deepEqual(store.calls, ['read:alpha', 'write:alpha']);
    assert.deepEqual(Object.keys(store.docs), ['alpha']);
    const read = await ctx.call('GET', `${READ}?siteKey=alpha-old`);
    assert.equal(read.data.results.length, 2);
    assert.deepEqual(store.calls.slice(2), ['read:alpha']);
  });
});

test('a stored key that is not a plain key is ignored, and the requested key is used', async () => {
  for (const bad of ['../other', 'two words', 'x'.repeat(81), 5, '']) {
    const store = recordingStore();
    await withApp({ settings: state(SHADOW), store, getSiteByKey: () => alphaSite({ site_key: bad }) }, async (ctx) => {
      assert.equal((await ctx.run('beta')).data.stored, 2, String(bad));
      assert.deepEqual(store.calls, ['read:beta', 'write:beta'], String(bad));
    });
  }
});

test('a site fully measured in the last 20 days is skipped as recent, with no fetch and no write', async () => {
  const recent = recordingStore({ alpha: { siteKey: 'alpha', pagespeed: runRows(NOW - 19 * DAY) } });
  await withApp({ settings: state(AUTO), store: recent }, async (ctx) => {
    const out = await ctx.run('alpha');
    assert.equal(out.status, 200);
    assert.deepEqual(out.data, { ok: true, mode: 'auto', skipped: 'recent' });
    assert.deepEqual(ctx.fetchImpl.urls, []);
    assert.deepEqual(recent.writes(), []);
  });
  const old = recordingStore({ alpha: { siteKey: 'alpha', pagespeed: runRows(NOW - 21 * DAY) } });
  await withApp({ settings: state(AUTO), store: old }, async (ctx) => {
    assert.equal((await ctx.run('alpha')).data.stored, 2);
  });
  // The newest run decides, wherever it sits in the list.
  const mixed = recordingStore({ alpha: { siteKey: 'alpha', pagespeed: [...runRows(NOW - DAY), ...runRows(NOW - 30 * DAY)] } });
  await withApp({ settings: state(AUTO), store: mixed }, async (ctx) => {
    assert.equal((await ctx.run('alpha')).data.skipped, 'recent');
  });
  const reversed = recordingStore({ alpha: { siteKey: 'alpha', pagespeed: [...runRows(NOW - 30 * DAY), ...runRows(NOW - DAY)] } });
  await withApp({ settings: state(AUTO), store: reversed }, async (ctx) => {
    assert.equal((await ctx.run('alpha')).data.skipped, 'recent');
  });
});

test('a recent run that missed a strategy or a page does not hold back a new try', async () => {
  const partial = {
    'only mobile worked': runRows(NOW - DAY, [HOME], ['mobile']),
    'only desktop worked': runRows(NOW - DAY, [HOME], ['desktop']),
    'a row of another page does not count': runRows(NOW - DAY, [MONEY]),
    'rows without a page or strategy do not count': [{ measuredAt: new Date(NOW - DAY).toISOString() }],
  };
  for (const [name, pagespeed] of Object.entries(partial)) {
    const store = recordingStore({ alpha: { siteKey: 'alpha', pagespeed } }, { keep: true });
    await withApp({ settings: state(SHADOW), store }, async (ctx) => {
      const out = await ctx.run('alpha');
      assert.equal(out.data.skipped, undefined, name);
      assert.equal(out.data.stored, 2, name);
      assert.equal(ctx.fetchImpl.urls.length, 2, name);
      // The new complete run is now the newest, so the next call is skipped.
      assert.equal((await ctx.run('alpha')).data.skipped, 'recent', name);
    });
  }
  // With a money page the home page alone is not enough, and only the newest run counts.
  const home = recordingStore({ alpha: { siteKey: 'alpha', pagespeed: runRows(NOW - DAY) } }, { keep: true });
  await withApp({ settings: state(SHADOW), store: home, getSiteByKey: () => alphaSite({ moneyPageUrl: MONEY }) }, async (ctx) => {
    assert.equal((await ctx.run('alpha')).data.stored, 4);
    assert.equal((await ctx.run('alpha')).data.skipped, 'recent');
  });
  const older = recordingStore({ alpha: { siteKey: 'alpha', pagespeed: [...runRows(NOW - 2 * DAY), ...runRows(NOW - DAY, [HOME], ['mobile'])] } });
  await withApp({ settings: state(SHADOW), store: older }, async (ctx) => {
    assert.equal((await ctx.run('alpha')).data.stored, 2);
  });
});

test('a run that missed a strategy 21 days ago is measured again like a complete old one', async () => {
  const store = recordingStore({ alpha: { siteKey: 'alpha', pagespeed: runRows(NOW - 21 * DAY, [HOME], ['mobile']) } });
  await withApp({ settings: state(SHADOW), store }, async (ctx) => {
    assert.equal((await ctx.run('alpha')).data.stored, 2);
  });
});

test('a stored time later than the run start is ignored: it neither blocks a run nor hides a later one', async () => {
  // A complete run stamped ahead of now is not recent: the site is measured again.
  for (const ahead of [1, DAY, 400 * DAY]) {
    const complete = recordingStore({ alpha: { siteKey: 'alpha', pagespeed: runRows(NOW + ahead) } });
    await withApp({ settings: state(SHADOW), store: complete }, async (ctx) => {
      assert.equal((await ctx.run('alpha')).data.stored, 2, String(ahead));
      assert.equal(ctx.fetchImpl.urls.length, 2, String(ahead));
    });
    // A partial run stamped ahead leaves the site open as well.
    const half = recordingStore({ alpha: { siteKey: 'alpha', pagespeed: runRows(NOW + ahead, [HOME], ['mobile']) } });
    await withApp({ settings: state(SHADOW), store: half }, async (ctx) => {
      assert.equal((await ctx.run('alpha')).data.stored, 2, String(ahead));
    });
    // A partial row stamped ahead does not mask a complete run measured in real time.
    const masked = recordingStore({
      alpha: { siteKey: 'alpha', pagespeed: [...runRows(NOW - 2 * DAY), ...runRows(NOW + ahead, [HOME], ['mobile'])] },
    });
    await withApp({ settings: state(SHADOW), store: masked }, async (ctx) => {
      assert.equal((await ctx.run('alpha')).data.skipped, 'recent', String(ahead));
      assert.deepEqual(ctx.fetchImpl.urls, []);
    });
    // A complete run stamped ahead does not hide the real one either: the real one is old, so a new run starts.
    const stale = recordingStore({
      alpha: { siteKey: 'alpha', pagespeed: [...runRows(NOW - 25 * DAY), ...runRows(NOW + ahead)] },
    });
    await withApp({ settings: state(SHADOW), store: stale }, async (ctx) => {
      assert.equal((await ctx.run('alpha')).data.stored, 2, String(ahead));
    });
  }
  // A stamp exactly at the run start is real: a complete run there is recent.
  const same = recordingStore({ alpha: { siteKey: 'alpha', pagespeed: runRows(NOW) } });
  await withApp({ settings: state(SHADOW), store: same }, async (ctx) => {
    assert.equal((await ctx.run('alpha')).data.skipped, 'recent');
    assert.deepEqual(ctx.fetchImpl.urls, []);
  });
  // Once the stamp is in the past, the usual 20 days apply.
  const past = recordingStore({ alpha: { siteKey: 'alpha', pagespeed: runRows(NOW - 25 * DAY) } });
  await withApp({ settings: state(SHADOW), store: past }, async (ctx) => {
    assert.equal((await ctx.run('alpha')).data.stored, 2);
  });
});

test('a stored list with hostile rows or a wrong type is read as empty and does not stop a run', async () => {
  for (const pagespeed of ['text', 7, { a: 1 }, [null, 5, 'x', [], { measuredAt: 5 }, { measuredAt: 'not a date' }]]) {
    const store = recordingStore({ alpha: { siteKey: 'alpha', pagespeed } }, { keep: true });
    await withApp({ settings: state(SHADOW), store }, async (ctx) => {
      const out = await ctx.run('alpha');
      assert.equal(out.status, 200, JSON.stringify(pagespeed));
      assert.equal(out.data.stored, 2);
      assert.equal(store.docs.alpha.pagespeed.length, 2);
    });
  }
});

test('the stored list is capped at the newest 40 rows', async () => {
  const old = Array.from({ length: 60 }, (_, index) => ({ measuredAt: new Date(NOW - (100 + index) * DAY).toISOString(), url: HOME, strategy: 'mobile', mark: index }));
  const store = recordingStore({ alpha: { siteKey: 'alpha', pagespeed: old } }, { keep: true });
  await withApp({ settings: state(SHADOW), store }, async (ctx) => {
    await ctx.run('alpha');
    const rows = store.docs.alpha.pagespeed;
    assert.equal(rows.length, 40);
    assert.deepEqual(rows.slice(-2).map((row) => row.strategy), ['mobile', 'desktop']);
    assert.equal(rows[0].mark, 22);
    assert.equal(rows[37].mark, 59);
  });
});

// --- failures

test('when every fetch fails, nothing is written and each result says why', async () => {
  for (const [kind, reason] of [['down', 'network'], ['junk', 'bad_response']]) {
    await withApp({ settings: state(SHADOW), fetchImpl: fakeFetch({ fail: () => kind }) }, async (ctx) => {
      const out = await ctx.run('alpha');
      assert.equal(out.status, 200);
      assert.equal(out.data.ok, true);
      assert.equal(out.data.stored, 0);
      assert.deepEqual(out.data.results.map((row) => [row.ok, row.reason]), [[false, reason], [false, reason]]);
      assert.deepEqual(ctx.store.writes(), []);
      assert.equal(ctx.fetchImpl.urls.length, 2);
    });
  }
});

test('a quota refusal ends the run at once and writes nothing', async () => {
  await withApp({ settings: state(SHADOW), getSiteByKey: () => alphaSite({ moneyPageUrl: MONEY }), fetchImpl: fakeFetch({ fail: () => 'quota' }) }, async (ctx) => {
    const out = await ctx.run('alpha');
    assert.equal(ctx.fetchImpl.urls.length, 1);
    assert.deepEqual(out.data.results.map((row) => row.reason), ['rate_limited']);
    assert.equal(out.data.stored, 0);
    assert.deepEqual(ctx.store.writes(), []);
  });
});

test('a quota refusal after one good measurement stores only the good one', async () => {
  const store = recordingStore({}, { keep: true });
  await withApp({ settings: state(SHADOW), store, fetchImpl: fakeFetch({ fail: (_url, count) => (count === 2 ? 'quota' : null) }) }, async (ctx) => {
    const out = await ctx.run('alpha');
    assert.equal(out.data.stored, 1);
    assert.deepEqual(out.data.results.map((row) => row.ok), [true, false]);
    assert.deepEqual(store.docs.alpha.pagespeed.map((row) => row.strategy), ['mobile']);
  });
});

test('one failed measurement among good ones does not stop the others', async () => {
  const store = recordingStore({}, { keep: true });
  await withApp({ settings: state(SHADOW), store, fetchImpl: fakeFetch({ fail: (_url, count) => (count === 1 ? 'down' : null) }) }, async (ctx) => {
    const out = await ctx.run('alpha');
    assert.equal(out.data.stored, 1);
    assert.equal(ctx.fetchImpl.urls.length, 2);
    assert.deepEqual(store.docs.alpha.pagespeed.map((row) => row.strategy), ['desktop']);
  });
});

test('a failing store is a 500 with no detail, and the lock is released', async () => {
  const store = recordingStore();
  store.readSite = () => { throw new Error('disk path /secret/place'); };
  await withApp({ settings: state(SHADOW), store }, async (ctx) => {
    for (let index = 0; index < 2; index += 1) {
      const out = await ctx.run('alpha');
      assert.equal(out.status, 500);
      assert.deepEqual(out.data, { message: 'Could not run the page speed check.' });
    }
    assert.deepEqual(ctx.fetchImpl.urls, []);
  });
  const failing = recordingStore();
  failing.updateSite = async () => { throw new Error('disk full'); };
  await withApp({ settings: state(SHADOW), store: failing }, async (ctx) => {
    assert.equal((await ctx.run('alpha')).status, 500);
    assert.equal((await ctx.run('alpha')).status, 500);
  });
});

// --- one run at a time

test('a second run while one is going is 409 busy, and the lock is released afterwards', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const fetchImpl = fakeFetch({ gate });
  await withApp({ settings: state(SHADOW), fetchImpl }, async (ctx) => {
    const first = ctx.run('alpha');
    try {
      for (let waited = 0; fetchImpl.urls.length === 0; waited += 5) {
        assert.ok(waited < 2000, 'the first run never reached the fetch');
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      // Without the lock a second run would wait on the held fetch too, so give it a short time to answer.
      const answer = async (promise) => {
        let timer;
        const late = new Promise((resolve) => { timer = setTimeout(() => resolve({ status: 'no answer while the first run is held' }), 1000); });
        try {
          return await Promise.race([promise, late]);
        } finally {
          clearTimeout(timer);
        }
      };
      const second = await answer(ctx.run('alpha'));
      assert.equal(second.status, 409);
      assert.deepEqual(second.data, { ok: false, code: 'busy' });
      // Another site is refused too: the lock is per process.
      assert.equal((await answer(ctx.run('alpha-old'))).status, 409);
      assert.equal(fetchImpl.urls.length, 1);
    } finally {
      // Always let the held fetch go, so a failed assertion above ends at once instead of waiting for the server to close.
      release();
    }
    assert.equal((await first).data.stored, 2);
    assert.equal((await ctx.run('alpha')).status, 200);
  });
});

test('the lock is released after a failed run and after a rate limit refusal', async () => {
  await withApp({ settings: state(SHADOW), fetchImpl: fakeFetch({ fail: () => 'down' }) }, async (ctx) => {
    assert.equal((await ctx.run('alpha')).status, 200);
    assert.equal((await ctx.run('alpha')).status, 200);
  });
  await withApp({ settings: state(SHADOW), rateLimit: { limit: 1, windowMs: 60_000 } }, async (ctx) => {
    assert.equal((await ctx.run('alpha')).status, 200);
    assert.equal((await ctx.run('alpha')).status, 429);
    assert.equal((await ctx.run('alpha')).status, 429);
  });
});

// --- rate limit

test('each user may start the limit and no more inside the window; the next is 429 with Retry-After', async () => {
  let at = NOW;
  await withApp({ settings: state(SHADOW), now: () => at, rateLimit: { limit: 2, windowMs: 60_000 } }, async (ctx) => {
    assert.equal((await ctx.run('alpha', { user: 'anna' })).status, 200);
    at = NOW + 10_000;
    assert.equal((await ctx.run('alpha', { user: 'anna' })).status, 200);
    at = NOW + 20_000;
    const refused = await ctx.run('alpha', { user: 'anna' });
    assert.equal(refused.status, 429);
    assert.deepEqual(refused.data, { ok: false, code: 'rate_limited' });
    assert.equal(refused.cache, 'no-store');
    assert.equal(refused.retryAfter, '40');
    assert.equal(ctx.fetchImpl.urls.length, 4);
    // Another user has their own count.
    assert.equal((await ctx.run('alpha', { user: 'bo' })).status, 200);
    // The first run leaves the window after 60 s, which frees one place.
    at = NOW + 60_000;
    assert.equal((await ctx.run('alpha', { user: 'anna' })).status, 200);
    assert.equal((await ctx.run('alpha', { user: 'anna' })).status, 429);
    at = NOW + 70_000;
    assert.equal((await ctx.run('alpha', { user: 'anna' })).status, 200);
  });
});

test('a refused or skipped call does not use up a place', async () => {
  const store = recordingStore({ alpha: { siteKey: 'alpha', pagespeed: runRows(NOW - DAY) } });
  await withApp({ settings: state(SHADOW), store, rateLimit: { limit: 1, windowMs: 60_000 } }, async (ctx) => {
    for (let index = 0; index < 3; index += 1) assert.equal((await ctx.run('alpha')).data.skipped, 'recent');
    assert.equal((await ctx.run('nobody')).status, 404);
    assert.equal((await ctx.call('POST', RUN, { body: {} })).status, 400);
    delete store.docs.alpha;
    assert.equal((await ctx.run('alpha')).status, 200);
    assert.equal((await ctx.run('alpha')).status, 429);
  });
});

test('the limiter remembers 200 users and drops the one it has not seen for longest after that', async () => {
  const oneEach = { limit: 1, windowMs: 60 * 60 * 1000 };
  await withApp({ settings: state(SHADOW), rateLimit: oneEach }, async (ctx) => {
    for (let index = 0; index < 200; index += 1) assert.equal((await ctx.run('alpha', { user: `u${index}` })).status, 200, `u${index}`);
    // All 200 are still counted.
    assert.equal((await ctx.run('alpha', { user: 'u0' })).status, 429);
    assert.equal((await ctx.run('alpha', { user: 'u199' })).status, 429);
    // One more user pushes out u0 only.
    assert.equal((await ctx.run('alpha', { user: 'u200' })).status, 200);
    assert.equal((await ctx.run('alpha', { user: 'u1' })).status, 429);
    assert.equal((await ctx.run('alpha', { user: 'u200' })).status, 429);
    assert.equal((await ctx.run('alpha', { user: 'u0' })).status, 200);
  });
});

test('the limiter drops the user not seen for longest, not the one added first', async () => {
  const twoEach = { limit: 2, windowMs: 60 * 60 * 1000 };
  await withApp({ settings: state(SHADOW), rateLimit: twoEach }, async (ctx) => {
    for (let index = 0; index < 200; index += 1) assert.equal((await ctx.run('alpha', { user: `u${index}` })).status, 200, `u${index}`);
    // u0 is seen again, so it is now the newest and u1 the oldest.
    assert.equal((await ctx.run('alpha', { user: 'u0' })).status, 200);
    assert.equal((await ctx.run('alpha', { user: 'u200' })).status, 200);
    // u0 has used both places and is still counted; u1 was dropped and starts over.
    assert.equal((await ctx.run('alpha', { user: 'u0' })).status, 429);
    assert.equal((await ctx.run('alpha', { user: 'u1' })).status, 200);
    assert.equal((await ctx.run('alpha', { user: 'u1' })).status, 200);
    assert.equal((await ctx.run('alpha', { user: 'u1' })).status, 429);
  });
});

test('a user without a name or e-mail shares one fallback bucket, and a long name is cut at 80 characters', async () => {
  const oneEach = { limit: 1, windowMs: 60 * 60 * 1000 };
  const people = new Map();
  const identity = (req) => (people.has(req.get('x-test-user')) ? people.get(req.get('x-test-user')) : { username: req.get('x-test-user') });
  people.set('nobody', undefined);
  people.set('empty', {});
  people.set('mail-a', { email: 'a@example.invalid' });
  people.set('mail-b', { email: 'b@example.invalid' });
  await withApp({ settings: state(SHADOW), rateLimit: oneEach, identity }, async (ctx) => {
    assert.equal((await ctx.run('alpha', { user: 'nobody' })).status, 200);
    assert.equal((await ctx.run('alpha', { user: 'empty' })).status, 429);
    assert.equal((await ctx.run('alpha', { user: 'nobody' })).status, 429);
    // A named user is not in the fallback bucket, and an e-mail names a user.
    assert.equal((await ctx.run('alpha', { user: 'anna' })).status, 200);
    assert.equal((await ctx.run('alpha', { user: 'mail-a' })).status, 200);
    assert.equal((await ctx.run('alpha', { user: 'mail-b' })).status, 200);
    assert.equal((await ctx.run('alpha', { user: 'mail-a' })).status, 429);
    // A person literally called admin is the same bucket as the fallback.
    assert.equal((await ctx.run('alpha', { user: 'admin' })).status, 429);
    const base = 'n'.repeat(80);
    assert.equal((await ctx.run('alpha', { user: `${base}1` })).status, 200);
    assert.equal((await ctx.run('alpha', { user: `${base}2` })).status, 429);
  });
});

test('the default limit lets a user start six runs an hour', async () => {
  await withApp({ settings: state(SHADOW), rateLimit: null }, async (ctx) => {
    for (let index = 0; index < 6; index += 1) assert.equal((await ctx.run('alpha')).status, 200, String(index));
    assert.equal((await ctx.run('alpha')).status, 429);
  });
});

// --- reading the last measurement

test('the read route returns the rows of the newest run, and nothing before any run', async () => {
  const store = recordingStore({}, { keep: true });
  let at = NOW;
  await withApp({ settings: state(AUTO), store, now: () => at }, async (ctx) => {
    const none = await ctx.call('GET', `${READ}?siteKey=alpha`);
    assert.equal(none.status, 200);
    assert.equal(none.cache, 'no-store');
    assert.deepEqual(none.data, { ok: true, mode: 'auto', measuredAt: null, results: [] });
    await ctx.run('alpha');
    at = NOW + 30 * DAY;
    await ctx.run('alpha');
    const out = await ctx.call('GET', `${READ}?siteKey=alpha`);
    assert.equal(out.data.ok, true);
    assert.equal(out.data.measuredAt, new Date(NOW + 30 * DAY).toISOString());
    assert.equal(out.data.results.length, 2);
    assert.ok(out.data.results.every((row) => row.measuredAt === out.data.measuredAt));
    assert.equal(store.docs.alpha.pagespeed.length, 4);
    assert.deepEqual(ctx.fetchImpl.urls.length, 4);
  });
});

test('the read route ignores a row stamped after the clock, and a row stamped exactly now counts', async () => {
  const stamp = (at) => new Date(at).toISOString();
  const read = async (pagespeed) => {
    const store = recordingStore({ alpha: { siteKey: 'alpha', pagespeed } });
    let out;
    await withApp({ settings: state(SHADOW), store }, async (ctx) => {
      out = await ctx.call('GET', `${READ}?siteKey=alpha`);
      assert.deepEqual(store.calls, ['read:alpha']);
    });
    return out;
  };
  // A future row does not hide the newest real run.
  for (const ahead of [1, DAY, 400 * DAY]) {
    const out = await read([...runRows(NOW - DAY), ...runRows(NOW + ahead, [HOME], ['mobile'])]);
    assert.equal(out.data.measuredAt, stamp(NOW - DAY), String(ahead));
    assert.equal(out.data.results.length, 2, String(ahead));
    assert.ok(out.data.results.every((row) => row.measuredAt === stamp(NOW - DAY)), String(ahead));
  }
  // A row stamped exactly at the clock is real.
  const exact = await read([...runRows(NOW - DAY), ...runRows(NOW)]);
  assert.equal(exact.data.measuredAt, stamp(NOW));
  assert.equal(exact.data.results.length, 2);
  // A site with only future rows shows nothing.
  const only = await read(runRows(NOW + DAY));
  assert.deepEqual(only.data, { ok: true, mode: 'shadow', measuredAt: null, results: [] });
});

test('the read route never writes or fetches, and a hostile stored list does not break it', async () => {
  for (const pagespeed of ['text', 7, null, [null, 'x', { measuredAt: 5 }]]) {
    const store = recordingStore({ alpha: { siteKey: 'alpha', pagespeed } });
    await withApp({ settings: state(SHADOW), store }, async (ctx) => {
      const out = await ctx.call('GET', `${READ}?siteKey=alpha`);
      assert.equal(out.status, 200, JSON.stringify(pagespeed));
      assert.deepEqual(out.data.results, []);
      assert.deepEqual(store.calls, ['read:alpha']);
      assert.deepEqual(ctx.fetchImpl.urls, []);
    });
  }
});

test('the read route is a 500 with no detail when the store fails', async () => {
  const store = recordingStore();
  store.readSite = () => { throw new Error('disk path /secret/place'); };
  await withApp({ settings: state(SHADOW), store }, async (ctx) => {
    const out = await ctx.call('GET', `${READ}?siteKey=alpha`);
    assert.equal(out.status, 500);
    assert.deepEqual(out.data, { message: 'Could not read the page speed result.' });
  });
});

// --- the module

test('the route module reads no environment, starts nothing at load and fetches only through the run helper', () => {
  const source = readFileSync(fileURLToPath(new URL('../lib/routes/seo-pagespeed-routes.js', import.meta.url)), 'utf8');
  assert.doesNotMatch(source, /process\.env|setInterval|\bfetch\s*\(|safeFetch|^await\s|updateGlobal|updateClient/m);
  assert.match(source, /runImpl\(/);
  assert.match(source, /runImpl = runPagespeed,/);
  assert.match(source, /isSafeModeActive\(\)/);
  const loaded = source.split('\n').filter((line) => /^[a-zA-Z]/.test(line) && !/^(import|export|const|function|\}|\/\/)/.test(line));
  assert.deepEqual(loaded, []);
});

test('no new environment variable name is read by the settings or the route', () => {
  const route = readFileSync(fileURLToPath(new URL('../lib/routes/seo-pagespeed-routes.js', import.meta.url)), 'utf8');
  assert.equal((route.match(/process\.env/g) || []).length, 0);
});
