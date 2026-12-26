// Language variant preview: the switch, the staff route, its guards and the read-only promise.
// Every host is invented (example.invalid). The store is a recording stub; nothing is opened on the network.
//
// Run: HUB_SAFE_MODE=1 node --test scripts/seo-locales-wiring.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-locales-wiring-'));
process.env.APP_DATA_DIR = dataDir;
process.env.DATA_DIR = '';
process.env.PERSIST_PRODUCTION_ENV = '0';

const settingsStore = await import('../data/automation-settings.js');
const safeMode = await import('../lib/safe-mode.js');
const routes = await import('../lib/routes/seo-locales-routes.js');
const optional = await import('../lib/routes/optional-routes.js');
const locales = await import('../lib/seo-ops/locales.js');

const OFF = { enabled: false, mode: 'shadow', paused: null };
const SHADOW = { enabled: true, mode: 'shadow', paused: null };
const AUTO = { enabled: true, mode: 'auto', paused: null };
const PAUSED = { enabled: true, mode: 'auto', paused: { reason: 'checking' } };

test.after(() => {
  safeMode.resetSafeModeForTests();
  rmSync(dataDir, { recursive: true, force: true });
});

function storedLocales(extra = {}) {
  return {
    defaultLocale: 'nb',
    locales: ['en', 'nb'],
    candidatesByLocale: {
      nb: ['rørlegger og bad', 'the plumber and bath', 'kjøkken hos oss'],
      en: ['The Plumber and Bath', 'kitchen with us', 'rørlegger og bad'],
    },
    pageMapByLocale: {
      nb: [{ route: '/', primary: 'rørlegger og bad' }, { route: '/kjokken', primary: 'kjøkken hos oss' }],
      en: [{ route: '/en', primary: 'The Plumber and Bath' }, { route: '/en/kitchen', primary: 'kitchen with us' }],
    },
    variants: [
      { group: 'home', locale: 'nb', path: '/' },
      { group: 'home', locale: 'en', path: '/en' },
      { group: 'kitchen', locale: 'nb', path: '/kjokken' },
      { group: 'kitchen', locale: 'en', path: '/en/kitchen' },
    ],
    ...extra,
  };
}

function alphaDoc(extra = {}) {
  return { siteKey: 'alpha', locales: storedLocales(), ...extra };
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
  return { site_key: 'alpha', name: 'Nordlys Testverksted', domain: 'example.invalid', ...extra };
}

async function routeApp({ settings, store = recordingStore({ alpha: alphaDoc() }), getSiteByKey = null, adminAuth = true } = {}) {
  const app = express();
  app.use(express.json());
  const admin = (req, res, next) => (req.get('x-test-admin') === 'yes' ? next() : res.status(401).json({ message: 'Unauthorized' }));
  routes.register(app, {
    ...(adminAuth ? { adminAuth: admin } : {}),
    settings: () => settings.current,
    store,
    getSiteByKey: getSiteByKey || ((key) => (key === 'alpha' ? alphaSite() : null)),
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
  return { call, base, store, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function withApp(options, fn) {
  const ctx = await routeApp(options);
  try {
    return await fn(ctx);
  } finally {
    await ctx.close();
  }
}

const state = (node) => ({ current: { seo: { localePlans: node } } });
const URL_OK = '/api/admin/seo/locales?siteKey=alpha';
const json = (value) => JSON.parse(JSON.stringify(value));

// --- registration and defaults

test('the switch defaults to off, shadow and not paused', () => {
  assert.deepEqual(settingsStore.defaultAutomationSettings().seo.localePlans, OFF);
  assert.deepEqual([...settingsStore.LOCALE_SETTING_PATHS], ['seo.localePlans.enabled', 'seo.localePlans.mode']);
});

test('the route module is listed and present in the optional route set', () => {
  assert.ok(optional.OPTIONAL_ROUTE_MODULES.includes('./seo-locales-routes.js'));
  assert.equal(optional.PRESENT_ROUTE_MODULES['./seo-locales-routes.js'].register, routes.register);
});

test('the switch takes enabled, mode and a paused reason, and refuses a bad mode', () => {
  const current = settingsStore.defaultAutomationSettings();
  const ok = settingsStore.validateAutomationSettings(
    { seo: { localePlans: { enabled: true, mode: 'auto', paused: { reason: 'checking' } } } },
    { current, by: 'test' },
  );
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.equal(ok.value.seo.localePlans.enabled, true);
  assert.equal(ok.value.seo.localePlans.mode, 'auto');
  assert.equal(ok.value.seo.localePlans.paused.reason, 'checking');
  assert.equal(ok.value.seo.localePlans.paused.by, 'test');
  const bad = settingsStore.validateAutomationSettings({ seo: { localePlans: { mode: 'loud' } } }, { current, by: 'test' });
  assert.equal(bad.ok, false);
  const badPause = settingsStore.validateAutomationSettings({ seo: { localePlans: { paused: 'yes' } } }, { current, by: 'test' });
  assert.equal(badPause.ok, false);
  const badEnabled = settingsStore.validateAutomationSettings({ seo: { localePlans: { enabled: 'yes' } } }, { current, by: 'test' });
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
  await withApp({ settings: { current: { seo: { localePlans: [] } } } }, async (ctx) => {
    assert.deepEqual((await ctx.call(URL_OK)).data, { code: 'disabled' });
  });
});

test('a switch that is not enabled with true is disabled', async () => {
  for (const enabled of ['true', 1, undefined]) {
    await withApp({ settings: state({ enabled, mode: 'shadow', paused: null }) }, async (ctx) => {
      assert.equal((await ctx.call(URL_OK)).status, 404);
    });
  }
});

test('without a session the route answers 401 whether the switch is off or on, and reads nothing', async () => {
  for (const node of [OFF, PAUSED, SHADOW, AUTO]) {
    await withApp({ settings: state(node) }, async (ctx) => {
      assert.equal((await ctx.call(URL_OK, { admin: false })).status, 401);
      assert.equal((await ctx.call('/api/admin/seo/locales', { admin: false })).status, 401);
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
  await withApp({ settings: state(OFF) }, async (ctx) => {
    assert.equal((await ctx.call(URL_OK, { admin: false })).status, 401);
    assert.equal((await ctx.call(URL_OK)).status, 404);
  });
});

test('a missing or malformed siteKey is 400 and nothing is looked up', async () => {
  const lookups = [];
  const getSiteByKey = (key) => { lookups.push(key); return alphaSite(); };
  const bad = [
    '/api/admin/seo/locales',
    '/api/admin/seo/locales?siteKey=',
    '/api/admin/seo/locales?siteKey=%20%20',
    '/api/admin/seo/locales?siteKey=a%2Fb',
    '/api/admin/seo/locales?siteKey=a%20b',
    '/api/admin/seo/locales?siteKey=..%2F..%2Fetc',
    '/api/admin/seo/locales?siteKey=a%00b',
    `/api/admin/seo/locales?siteKey=${'x'.repeat(81)}`,
    '/api/admin/seo/locales?siteKey=a&siteKey=b',
    '/api/admin/seo/locales?siteKey[]=a',
  ];
  await withApp({ settings: state(SHADOW), getSiteByKey }, async (ctx) => {
    for (const path of bad) {
      const out = await ctx.call(path);
      assert.equal(out.status, 400, path);
      assert.equal(out.cache, 'no-store', path);
    }
    assert.deepEqual(lookups, []);
    assert.deepEqual(ctx.store.calls, []);
    const edge = await ctx.call(`/api/admin/seo/locales?siteKey=${'x'.repeat(80)}`);
    assert.equal(edge.status, 200);
    assert.deepEqual(lookups, ['x'.repeat(80)]);
  });
});

test('an unknown site is 404 unknown-site and its record is not read', async () => {
  await withApp({ settings: state(SHADOW) }, async (ctx) => {
    const out = await ctx.call('/api/admin/seo/locales?siteKey=nobody');
    assert.equal(out.status, 404);
    assert.deepEqual(out.data, { code: 'unknown-site' });
    assert.deepEqual(ctx.store.calls, []);
  });
});

// --- the preview

test('with the switch on, the route returns the per-language keyword sets and the hreflang sets', async () => {
  for (const node of [SHADOW, AUTO]) {
    await withApp({ settings: state(node) }, async (ctx) => {
      const out = await ctx.call(URL_OK);
      assert.equal(out.status, 200);
      assert.equal(out.cache, 'no-store');
      assert.equal(out.data.ok, true);
      assert.equal(out.data.configured, true);
      assert.deepEqual(Object.keys(out.data.plans.locales), ['nb', 'en']);
      assert.equal(out.data.plans.locales.nb.isDefault, true);
      assert.deepEqual(out.data.plans.locales.nb.candidates, ['rørlegger og bad', 'kjøkken hos oss']);
      assert.deepEqual(out.data.plans.locales.en.candidates, ['The Plumber and Bath', 'kitchen with us']);
      assert.deepEqual(out.data.hreflang.problems, []);
      assert.deepEqual(out.data.hreflang.sets.map((set) => set.group), ['home', 'kitchen']);
      assert.deepEqual(out.data.hreflang.sets[0].links, [
        { hreflang: 'nb', href: 'https://example.invalid/' },
        { hreflang: 'en', href: 'https://example.invalid/en' },
        { hreflang: 'x-default', href: 'https://example.invalid/' },
      ]);
    });
  }
});

test('the answer is what the builders give for the same stored input', async () => {
  const doc = alphaDoc();
  await withApp({ settings: state(SHADOW), store: recordingStore({ alpha: doc }) }, async (ctx) => {
    const out = await ctx.call(URL_OK);
    const input = doc.locales;
    assert.deepEqual(out.data.plans, json(locales.buildLocalePlans(input)));
    assert.deepEqual(out.data.hreflang, json(locales.buildHreflangSets({ variants: input.variants, defaultLocale: input.defaultLocale, origin: 'https://example.invalid' })));
  });
});

test('the links use the site\'s own host, and a site with no usable host gets no sets', async () => {
  const cases = [
    [{ domain: undefined, canonicalHost: 'https://Shop.Example.invalid/path' }, 'https://shop.example.invalid/'],
    [{ domain: 'plain.example.invalid', canonicalHost: undefined }, 'https://plain.example.invalid/'],
    [{ domain: 'preferred.example.invalid', canonicalHost: 'canonical.example.invalid' }, 'https://canonical.example.invalid/'],
  ];
  for (const [extra, href] of cases) {
    await withApp({ settings: state(SHADOW), getSiteByKey: () => alphaSite(extra) }, async (ctx) => {
      assert.equal((await ctx.call(URL_OK)).data.hreflang.sets[0].links[0].href, href);
    });
  }
  for (const domain of [undefined, '', 'localhost', 'not a host', 'a.b/../c d', 'http://']) {
    await withApp({ settings: state(SHADOW), getSiteByKey: () => alphaSite({ domain, canonicalHost: undefined }) }, async (ctx) => {
      const out = await ctx.call(URL_OK);
      assert.equal(out.status, 200, String(domain));
      assert.deepEqual(out.data.hreflang.sets, [], String(domain));
      assert.equal(out.data.configured, true);
    });
  }
});

test('a problem in the stored input is reported and the group is withheld', async () => {
  const doc = alphaDoc({
    locales: storedLocales({
      variants: [
        { group: 'home', locale: 'nb', path: '/' },
        { group: 'home', locale: 'nb', path: '/en' },
        { group: 'lonely', locale: 'nb', path: '/alene' },
      ],
    }),
  });
  await withApp({ settings: state(SHADOW), store: recordingStore({ alpha: doc }) }, async (ctx) => {
    const out = await ctx.call(URL_OK);
    assert.deepEqual(out.data.hreflang.sets, []);
    assert.deepEqual(out.data.hreflang.problems, [
      { group: 'home', code: 'duplicate_locale' },
      { group: 'lonely', code: 'single_member' },
    ]);
  });
});

test('a site with no stored locale input gets configured false and empty results', async () => {
  const empties = [{ siteKey: 'alpha' }, { siteKey: 'alpha', locales: null }, { siteKey: 'alpha', locales: [] }, { siteKey: 'alpha', locales: 'nb' }];
  for (const doc of empties) {
    await withApp({ settings: state(SHADOW), store: recordingStore({ alpha: doc }) }, async (ctx) => {
      const out = await ctx.call(URL_OK);
      assert.equal(out.status, 200);
      assert.equal(out.cache, 'no-store');
      assert.deepEqual(out.data, {
        ok: true,
        configured: false,
        plans: { locales: {}, dropped: [], problems: [] },
        hreflang: { sets: [], problems: [] },
      });
    });
  }
});

test('the route is read only: no write, no list, and it answers in safe mode', async () => {
  const store = recordingStore({ alpha: alphaDoc() });
  safeMode.installSafeMode({ env: { HUB_SAFE_MODE: '1' }, dataDir, log: null, egress: false });
  await withApp({ settings: state(AUTO), store }, async (ctx) => {
    const before = JSON.stringify(store.docs);
    const out = await ctx.call(URL_OK);
    assert.equal(out.status, 200);
    assert.equal(out.data.configured, true);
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
    assert.deepEqual(out.data, { message: 'Could not build the language sets.' });
  });
});

test('the route module opens no connection and has no timer', () => {
  const source = readFileSync(fileURLToPath(new URL('../lib/routes/seo-locales-routes.js', import.meta.url)), 'utf8');
  assert.doesNotMatch(source, /\bfetch\s*\(|setInterval|setTimeout|notify|sendMail|updateSite|updateGlobal|updateClient/);
});

test('an old alias reads the document of the current key', async () => {
  const store = recordingStore({ alpha: alphaDoc() });
  const getSiteByKey = (key) => (key === 'alpha-old' || key === 'alpha' ? alphaSite() : null);
  await withApp({ settings: state(SHADOW), store, getSiteByKey }, async (ctx) => {
    const viaAlias = await ctx.call('/api/admin/seo/locales?siteKey=alpha-old');
    const direct = await ctx.call('/api/admin/seo/locales?siteKey=alpha');
    assert.equal(viaAlias.status, 200);
    assert.equal(viaAlias.data.configured, true);
    assert.deepEqual(viaAlias.data, direct.data);
    assert.deepEqual(store.calls, ['read:alpha', 'read:alpha']);
  });
});

test('surrounding spaces on the siteKey are trimmed before the lookup', async () => {
  const lookups = [];
  const getSiteByKey = (key) => { lookups.push(key); return alphaSite(); };
  await withApp({ settings: state(SHADOW), getSiteByKey }, async (ctx) => {
    assert.equal((await ctx.call('/api/admin/seo/locales?siteKey=%20alpha%20')).status, 200);
    assert.deepEqual(lookups, ['alpha']);
  });
});

// --- hostile stored input

const bodyOf = async (ctx, path = URL_OK) => {
  const response = await fetch(`${ctx.base}${path}`, { headers: { 'x-test-admin': 'yes' } });
  return { status: response.status, text: await response.text() };
};

test('hostile stored input gives no prototype keys, capped locales and rows, and a bounded body', async () => {
  const many = Array.from({ length: 300 }, (_unused, index) => `en-${String(index + 1).padStart(3, '0')}`);
  const phrases = Array.from({ length: 700 }, (_unused, index) => `phrase number ${index} for the shop`);
  const variants = [
    null, 3, 'text', [], { group: ['junk'], locale: {}, path: [] },
    ...Array.from({ length: 600 }, (_unused, index) => ({
      group: `g${Math.floor(index / 2)}`,
      locale: index % 2 ? 'en' : 'nb',
      path: index % 2 ? `/en/p${Math.floor(index / 2)}` : `/p${Math.floor(index / 2)}`,
    })),
  ];
  // JSON.parse makes __proto__ and constructor ordinary own keys, as a stored document read back would.
  const hostile = JSON.parse(JSON.stringify({
    defaultLocale: 'nb',
    locales: ['__proto__', 'constructor', 'toString', ...many, 'nb'],
    candidatesByLocale: { nb: [null, 5, true, {}, ['x'], ...phrases], en: 'text' },
    pageMapByLocale: { nb: [null, 7, 'x', [], { route: '/', primary: 'phrase number 1 for the shop' }] },
    variants,
  }).replace('"candidatesByLocale":{', '"candidatesByLocale":{"__proto__":{"polluted":true},"constructor":["x"],'));
  assert.equal(Object.hasOwn(hostile.candidatesByLocale, '__proto__'), true);
  await withApp({ settings: state(SHADOW), store: recordingStore({ alpha: { siteKey: 'alpha', locales: hostile } }) }, async (ctx) => {
    const { status, text } = await bodyOf(ctx);
    assert.equal(status, 200);
    const data = JSON.parse(text);
    assert.equal(data.configured, true);
    assert.equal(Object.hasOwn(data.plans.locales, '__proto__'), false);
    assert.equal(Object.hasOwn(data.plans.locales, 'constructor'), false);
    assert.equal(Object.hasOwn(data.plans.locales, 'toString'), false);
    assert.equal(({}).polluted, undefined);
    assert.doesNotMatch(text, /__proto__|"constructor"|polluted/);
    const tags = Object.keys(data.plans.locales);
    assert.equal(tags.length, 200);
    assert.equal(tags[0], 'nb');
    assert.ok(data.plans.problems.some((problem) => problem.code === 'too_many_locales'));
    // The first 500 rows are read: five of them are not phrases, so 495 phrases remain.
    assert.equal(data.plans.locales.nb.candidates.length, 495);
    assert.equal(data.plans.problems.filter((problem) => problem.code === 'too_many_rows').length, 1);
    assert.deepEqual(data.plans.locales.nb.pageMap.map((page) => page.route), ['/']);
    assert.ok(data.hreflang.problems.some((problem) => problem.code === 'too_many_rows'));
    // 600 two-row groups after five rows that are not variants: the first 500 rows are read,
    // and a group that lost a row to the cap is withheld whole (g0 to g246 are complete).
    assert.equal(data.hreflang.sets.length, 247);
    assert.ok(data.hreflang.sets.every((set) => /^g\d+$/.test(set.group) && Number(set.group.slice(1)) < 247));
    assert.ok(text.length < 200000, `body is ${text.length} bytes`);
    assert.deepEqual(data.plans, json(locales.buildLocalePlans(hostile)));
  });
});

// --- the stored document is read under the site's current key

test('a malformed site_key on the site record falls back to the key that was asked for', async () => {
  for (const siteKeyValue of ['bad key!', 'a/b', '', 'x'.repeat(81), 42, null, { toString: 'x' }]) {
    const store = recordingStore({ alpha: alphaDoc() });
    const getSiteByKey = () => alphaSite({ site_key: siteKeyValue });
    await withApp({ settings: state(SHADOW), store, getSiteByKey }, async (ctx) => {
      const out = await ctx.call(URL_OK);
      assert.equal(out.status, 200);
      assert.equal(out.data.configured, true);
      assert.deepEqual(store.calls, ['read:alpha'], JSON.stringify(siteKeyValue));
    });
  }
});

test('a well formed site_key is the key the document is read under', async () => {
  const store = recordingStore({ 'beta.1:x': alphaDoc() });
  await withApp({ settings: state(SHADOW), store, getSiteByKey: () => alphaSite({ site_key: 'beta.1:x' }) }, async (ctx) => {
    assert.equal((await ctx.call(URL_OK)).data.configured, true);
    assert.deepEqual(store.calls, ['read:beta.1:x']);
  });
});

// --- a settings getter that throws

test('a settings getter that throws leaves the route answering as switched off', async () => {
  const throwing = { get current() { throw new Error('settings are not readable'); } };
  const store = recordingStore({ alpha: alphaDoc() });
  await withApp({ settings: throwing, store }, async (ctx) => {
    const out = await ctx.call(URL_OK);
    assert.equal(out.status, 404);
    assert.deepEqual(out.data, { code: 'disabled' });
    assert.deepEqual(store.calls, []);
    const anonymous = await ctx.call(URL_OK, { admin: false });
    assert.equal(anonymous.status, 401);
  });
});

test('a switch node that is an array is disabled even when it carries an enabled property', async () => {
  const node = Object.assign([], { enabled: true, mode: 'shadow', paused: null });
  const store = recordingStore({ alpha: alphaDoc() });
  await withApp({ settings: state(node), store }, async (ctx) => {
    const out = await ctx.call(URL_OK);
    assert.equal(out.status, 404);
    assert.deepEqual(out.data, { code: 'disabled' });
    assert.deepEqual(store.calls, []);
  });
});

// --- hosts

const hrefOf = async (site) => {
  let href = null;
  await withApp({ settings: state(SHADOW), getSiteByKey: () => alphaSite(site) }, async (ctx) => {
    const out = await ctx.call(URL_OK);
    assert.equal(out.status, 200);
    href = out.data.hreflang.sets.length ? out.data.hreflang.sets[0].links[0].href : null;
  });
  return href;
};

test('a stored host with non-ASCII letters is converted to its ASCII form', async () => {
  assert.equal(await hrefOf({ domain: 'kasalfrisør.no', canonicalHost: undefined }), 'https://xn--kasalfrisr-8cb.no/');
  assert.equal(await hrefOf({ domain: undefined, canonicalHost: 'https://KASALFRISØR.NO/om-oss?x=1' }), 'https://xn--kasalfrisr-8cb.no/');
  assert.equal(await hrefOf({ domain: 'blå.example.invalid', canonicalHost: undefined }), 'https://xn--bl-zia.example.invalid/');
  // An already converted host is kept as it is.
  assert.equal(await hrefOf({ domain: 'xn--kasalfrisr-8cb.no', canonicalHost: undefined }), 'https://xn--kasalfrisr-8cb.no/');
});

test('a lookalike host is never the plain host it imitates', async () => {
  const href = await hrefOf({ domain: 'exаmple.invalid', canonicalHost: undefined });
  assert.equal(href, 'https://xn--exmple-4nf.invalid/');
  assert.notEqual(href, 'https://example.invalid/');
});

test('a host label of 63 letters is kept', async () => {
  const label = 'a'.repeat(63);
  assert.equal(await hrefOf({ domain: `${label}.invalid`, canonicalHost: undefined }), `https://${label}.invalid/`);
});

test('a group that lost a row to the variant cap is withheld whole', async () => {
  const filler = Array.from({ length: 498 }, (_unused, index) => ({ group: `s${index}`, locale: 'nb', path: `/s${index}` }));
  const cut = [
    { group: 'last', locale: 'nb', path: '/last' },
    { group: 'last', locale: 'en', path: '/en/last' },
    { group: 'last', locale: 'de', path: '/de/last' },
  ];
  const doc = { siteKey: 'alpha', locales: storedLocales({ variants: [...filler, ...cut] }) };
  await withApp({ settings: state(SHADOW), store: recordingStore({ alpha: doc }) }, async (ctx) => {
    const out = await ctx.call(URL_OK);
    assert.ok(out.data.hreflang.problems.some((problem) => problem.code === 'too_many_rows'));
    assert.equal(out.data.hreflang.sets.some((set) => set.group === 'last'), false);
  });
});

test('a host with userinfo, a port, a backslash, whitespace, brackets or an escape gives no sets', async () => {
  const bad = [
    'user@example.invalid',
    'user:pass@example.invalid',
    'example.invalid:8080',
    'https://example.invalid:8080/',
    'example.invalid\\@other.invalid',
    'example.invalid\\other.invalid',
    'exa mple.invalid',
    'example.invalid\tother.invalid',
    'example.invalid\nother.invalid',
    '[::1]',
    '[2001:db8::1]',
    'example.invalid%2Fother.invalid',
    'kasalfris%C3%B8r.no',
    'example.invalid.',
    'a..invalid',
    '-bad.invalid',
    'bad-.invalid',
    `${'a.'.repeat(130)}no`,
    `${'a'.repeat(64)}.invalid`,
    '127.0.0.1',
    'localhost',
    // converted, but the result is not a plain host name
    'kasalfrisør.nø',
    // a character the conversion refuses: the answer is the empty result, not an error
    'ab⒈.invalid',
    '٣.invalid',
  ];
  for (const domain of bad) {
    assert.equal(await hrefOf({ domain, canonicalHost: undefined }), null, JSON.stringify(domain));
  }
});
