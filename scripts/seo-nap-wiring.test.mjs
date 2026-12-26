// Name, address and phone check: the switch, the staff route, its guards and the one-read promise.
// Every host is invented (example.invalid). The page fetch is a recording stub; nothing is opened on the network.
//
// Run: HUB_SAFE_MODE=1 node --test scripts/seo-nap-wiring.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-nap-wiring-'));
process.env.APP_DATA_DIR = dataDir;
process.env.DATA_DIR = '';
process.env.PERSIST_PRODUCTION_ENV = '0';

const settingsStore = await import('../data/automation-settings.js');
const safeMode = await import('../lib/safe-mode.js');
const routes = await import('../lib/routes/seo-nap-routes.js');
const optional = await import('../lib/routes/optional-routes.js');
const { SafeFetchError } = await import('../lib/seo-ops/safe-fetch.js');

const NOW = Date.parse('2026-12-09T08:00:00.000Z');
const OFF = { enabled: false, mode: 'shadow', paused: null };
const SHADOW = { enabled: true, mode: 'shadow', paused: null };
const AUTO = { enabled: true, mode: 'auto', paused: null };
const PAUSED = { enabled: true, mode: 'auto', paused: { reason: 'checking' } };
const ROUTE = '/api/admin/seo/nap/check';

test.after(() => {
  safeMode.resetSafeModeForTests();
  rmSync(dataDir, { recursive: true, force: true });
});

const LISTING = {
  '@context': 'https://schema.org',
  '@type': 'LocalBusiness',
  name: 'Nordlys Testverksted',
  telephone: '+47 22 33 44 55',
  address: { '@type': 'PostalAddress', streetAddress: 'Storgata 5', postalCode: '0150', addressLocality: 'Oslo' },
};

function ld(value) {
  return `<script type="application/ld+json">${typeof value === 'string' ? value : JSON.stringify(value)}</script>`;
}

function html(...blocks) {
  return `<!doctype html><html><head><title>Nordlys</title>${blocks.join('')}</head><body>PAGE-BODY-MARKER</body></html>`;
}

/** A fetch stub that records every call. `reply` is a function of the call number, or a fixed reply. */
function pageFetch(reply = { status: 200, text: html(ld(LISTING)) }) {
  const calls = [];
  const impl = async (url, options) => {
    calls.push({ url, options });
    const out = typeof reply === 'function' ? await reply(calls.length) : reply;
    return {
      ok: out.status >= 200 && out.status < 300,
      status: out.status,
      url: out.url || url,
      headers: {},
      text() { return out.text ?? ''; },
    };
  };
  return { calls, impl };
}

const CLIENT = {
  id: 'c1',
  businessName: 'Nordlys Testverksted',
  contactPhone: '22 33 44 55',
  businessAddress: 'Storgata 5, 0150 Oslo',
  hubSite: { siteKey: 'alpha' },
};

function alphaSite(extra = {}) {
  return { id: 'site-1', site_key: 'alpha', name: 'Nordlys Testverksted', domain: 'nordlys.example.invalid', ...extra };
}

async function routeApp({
  settings,
  fetchImpl = pageFetch().impl,
  getSiteByKey = null,
  getClient = () => CLIENT,
  adminAuth = true,
  extra = {},
} = {}) {
  const app = express();
  app.use(express.json());
  const admin = (req, res, next) => {
    if (req.get('x-test-admin') !== 'yes') return res.status(401).json({ message: 'Unauthorized' });
    const who = req.get('x-test-user');
    if (who) req[req.get('x-test-slot') || 'salesUser'] = JSON.parse(who);
    return next();
  };
  routes.register(app, {
    ...(adminAuth ? { adminAuth: admin } : {}),
    settings: () => settings.current,
    fetchImpl,
    getSiteByKey: getSiteByKey || ((key) => (key === 'alpha' ? alphaSite() : null)),
    getClient,
    now: NOW,
    ...extra,
  });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (body = { siteKey: 'alpha' }, { admin: signedIn = true, user = null, raw = null, slot = null } = {}) => {
    const headers = { 'content-type': 'application/json' };
    if (signedIn) headers['x-test-admin'] = 'yes';
    if (user) headers['x-test-user'] = JSON.stringify(user);
    if (slot) headers['x-test-slot'] = slot;
    const response = await fetch(`${base}${ROUTE}`, { method: 'POST', headers, body: raw ?? JSON.stringify(body) });
    const text = await response.text();
    return {
      status: response.status,
      data: (() => { try { return text ? JSON.parse(text) : null; } catch { return null; } })(),
      cache: response.headers.get('cache-control'),
      retryAfter: response.headers.get('retry-after'),
      text,
    };
  };
  return { call, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function withApp(options, fn) {
  const ctx = await routeApp(options);
  try {
    return await fn(ctx);
  } finally {
    await ctx.close();
  }
}

const state = (node) => ({ current: { seo: { napAudit: node } } });

// --- registration and defaults

test('the switch defaults to off, shadow and not paused', () => {
  assert.deepEqual(settingsStore.defaultAutomationSettings().seo.napAudit, OFF);
  assert.deepEqual([...settingsStore.NAP_SETTING_PATHS], ['seo.napAudit.enabled', 'seo.napAudit.mode']);
});

test('the route module is listed and present in the optional route set', () => {
  assert.ok(optional.OPTIONAL_ROUTE_MODULES.includes('./seo-nap-routes.js'));
  assert.equal(optional.PRESENT_ROUTE_MODULES['./seo-nap-routes.js'].register, routes.register);
});

test('the switch takes enabled, mode and a paused reason, and refuses a bad mode', () => {
  const current = settingsStore.defaultAutomationSettings();
  const ok = settingsStore.validateAutomationSettings(
    { seo: { napAudit: { enabled: true, mode: 'auto', paused: { reason: 'checking' } } } },
    { current, by: 'test' },
  );
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.equal(ok.value.seo.napAudit.enabled, true);
  assert.equal(ok.value.seo.napAudit.mode, 'auto');
  assert.equal(ok.value.seo.napAudit.paused.reason, 'checking');
  assert.equal(ok.value.seo.napAudit.paused.by, 'test');
  const bad = settingsStore.validateAutomationSettings({ seo: { napAudit: { mode: 'loud' } } }, { current, by: 'test' });
  assert.equal(bad.ok, false);
  const badPause = settingsStore.validateAutomationSettings({ seo: { napAudit: { paused: 'yes' } } }, { current, by: 'test' });
  assert.equal(badPause.ok, false);
  const badEnabled = settingsStore.validateAutomationSettings({ seo: { napAudit: { enabled: 'yes' } } }, { current, by: 'test' });
  assert.equal(badEnabled.ok, false);
});

test('registering reads nothing: no fetch, no site lookup, no client lookup', async () => {
  const seen = [];
  const app = express();
  routes.register(app, {
    adminAuth: (_req, _res, next) => next(),
    settings: () => state(AUTO).current,
    fetchImpl: async () => { seen.push('fetch'); throw new Error('no'); },
    getSiteByKey: () => { seen.push('site'); return null; },
    getClient: () => { seen.push('client'); return null; },
  });
  assert.deepEqual(seen, []);
});

// --- guards

test('with the switch off or paused, a staff session gets 404 disabled and nothing is read', async () => {
  for (const node of [OFF, PAUSED]) {
    const page = pageFetch();
    const lookups = [];
    await withApp({ settings: state(node), fetchImpl: page.impl, getSiteByKey: (key) => { lookups.push(key); return alphaSite(); } }, async (ctx) => {
      const out = await ctx.call();
      assert.equal(out.status, 404);
      assert.deepEqual(out.data, { code: 'disabled' });
      assert.equal(page.calls.length, 0);
      assert.deepEqual(lookups, []);
    });
  }
});

test('with the switch missing from the settings, the route is disabled', async () => {
  await withApp({ settings: { current: { seo: {} } } }, async (ctx) => {
    assert.deepEqual((await ctx.call()).data, { code: 'disabled' });
  });
  await withApp({ settings: { current: null } }, async (ctx) => {
    assert.deepEqual((await ctx.call()).data, { code: 'disabled' });
  });
});

test('a settings read that throws, or an array carrying the flags, leaves the route disabled', async () => {
  const throwing = { get current() { throw new Error('boom'); } };
  await withApp({ settings: throwing }, async (ctx) => {
    const out = await ctx.call();
    assert.equal(out.status, 404);
    assert.deepEqual(out.data, { code: 'disabled' });
  });
  const arrayNode = Object.assign([], { enabled: true, mode: 'auto', paused: null });
  await withApp({ settings: state(arrayNode) }, async (ctx) => {
    assert.deepEqual((await ctx.call()).data, { code: 'disabled' });
  });
});

test('without a session the route answers 401 whether the switch is off or on, and reads nothing', async () => {
  for (const node of [OFF, PAUSED, SHADOW, AUTO]) {
    const page = pageFetch();
    await withApp({ settings: state(node), fetchImpl: page.impl }, async (ctx) => {
      assert.equal((await ctx.call({ siteKey: 'alpha' }, { admin: false })).status, 401);
      assert.equal((await ctx.call({}, { admin: false })).status, 401);
      assert.equal(page.calls.length, 0);
    });
  }
});

test('without an admin check wired in, the route answers 401 even with the switch on', async () => {
  const page = pageFetch();
  await withApp({ settings: state(AUTO), adminAuth: false, fetchImpl: page.impl }, async (ctx) => {
    assert.equal((await ctx.call()).status, 401);
    assert.equal(page.calls.length, 0);
  });
});

test('the admin check runs before the switch gate', async () => {
  // Off and not signed in is 401, not 404. A signed-in caller with the switch off is 404.
  await withApp({ settings: state(OFF) }, async (ctx) => {
    assert.equal((await ctx.call({ siteKey: 'alpha' }, { admin: false })).status, 401);
    assert.equal((await ctx.call()).status, 404);
  });
});

test('a missing or malformed siteKey is 400, nothing is looked up and nothing is fetched', async () => {
  const lookups = [];
  const page = pageFetch();
  const getSiteByKey = (key) => { lookups.push(key); return alphaSite(); };
  const bad = [
    {},
    { siteKey: '' },
    { siteKey: '   ' },
    { siteKey: 'a/b' },
    { siteKey: 'a b' },
    { siteKey: '../../etc' },
    { siteKey: 'a\u0000b' },
    { siteKey: 'x'.repeat(81) },
    { siteKey: ['alpha'] },
    { siteKey: { a: 1 } },
    { siteKey: 7 },
    { siteKey: null },
  ];
  await withApp({ settings: state(SHADOW), getSiteByKey, fetchImpl: page.impl }, async (ctx) => {
    for (const body of bad) {
      const out = await ctx.call(body);
      assert.equal(out.status, 400, JSON.stringify(body));
      assert.equal(out.cache, 'no-store');
    }
    const notJson = await ctx.call(null, { raw: '[1,2' });
    assert.equal(notJson.status, 400);
    assert.deepEqual(lookups, []);
    assert.equal(page.calls.length, 0);
    const edge = await ctx.call({ siteKey: 'x'.repeat(80) });
    assert.equal(edge.status, 200);
    assert.deepEqual(lookups, ['x'.repeat(80)]);
    const padded = await ctx.call({ siteKey: '  alpha  ' });
    assert.equal(padded.status, 200);
    assert.equal(lookups[1], 'alpha');
  });
});

test('an unknown site is 404 unknown-site and nothing is fetched', async () => {
  const page = pageFetch();
  await withApp({ settings: state(SHADOW), fetchImpl: page.impl }, async (ctx) => {
    const out = await ctx.call({ siteKey: 'nobody' });
    assert.equal(out.status, 404);
    assert.deepEqual(out.data, { code: 'unknown-site' });
    assert.equal(page.calls.length, 0);
  });
});

test('a site lookup that throws is a plain 500 and nothing is fetched', async () => {
  const page = pageFetch();
  await withApp({ settings: state(SHADOW), fetchImpl: page.impl, getSiteByKey: () => { throw new Error('boom'); } }, async (ctx) => {
    const out = await ctx.call();
    assert.equal(out.status, 500);
    assert.deepEqual(out.data, { message: 'Could not run the check.' });
    assert.equal(page.calls.length, 0);
  });
});

test('in safe mode the route answers safe-mode with no fetch and no lookup', async () => {
  safeMode.installSafeMode({ env: { HUB_SAFE_MODE: '1' }, dataDir, log: null, egress: false });
  const page = pageFetch();
  const lookups = [];
  const ctx = await routeApp({ settings: state(AUTO), fetchImpl: page.impl, getSiteByKey: (key) => { lookups.push(key); return alphaSite(); } });
  try {
    const out = await ctx.call();
    assert.equal(out.status, 200);
    assert.deepEqual(out.data, { ok: false, reason: 'safe-mode' });
    assert.equal(page.calls.length, 0);
    assert.deepEqual(lookups, []);
  } finally {
    safeMode.resetSafeModeForTests();
    await ctx.close();
  }
});

test('safe mode does not open the route to a caller without a session or with the switch off', async () => {
  safeMode.installSafeMode({ env: { HUB_SAFE_MODE: '1' }, dataDir, log: null, egress: false });
  const ctx = await routeApp({ settings: state(OFF) });
  try {
    assert.equal((await ctx.call({ siteKey: 'alpha' }, { admin: false })).status, 401);
    assert.equal((await ctx.call()).status, 404);
  } finally {
    safeMode.resetSafeModeForTests();
    await ctx.close();
  }
});

// --- the check

test('with the switch on, one read of the home page gives the comparison and nothing else', async () => {
  for (const node of [SHADOW, AUTO]) {
    const page = pageFetch();
    await withApp({ settings: state(node), fetchImpl: page.impl }, async (ctx) => {
      const out = await ctx.call();
      assert.equal(out.status, 200);
      assert.equal(out.cache, 'no-store');
      assert.deepEqual(Object.keys(out.data).sort(), ['fields', 'mismatches', 'notes', 'ok', 'status']);
      assert.equal(out.data.ok, true);
      assert.equal(out.data.status, 'consistent');
      assert.deepEqual(out.data.fields, { name: 'consistent', address: 'consistent', postalCode: 'consistent' });
      assert.deepEqual(out.data.mismatches, []);
      assert.deepEqual(out.data.notes, []);
      assert.equal(page.calls.length, 1);
      assert.ok(!out.text.includes('PAGE-BODY-MARKER'));
      assert.ok(!out.text.includes('<script'));
    });
  }
});

test('the one fetch goes to the https home page through the shared options', async () => {
  const page = pageFetch();
  await withApp({ settings: state(SHADOW), fetchImpl: page.impl }, async (ctx) => {
    await ctx.call();
    assert.equal(page.calls.length, 1);
    assert.equal(page.calls[0].url, 'https://nordlys.example.invalid/');
    const opts = page.calls[0].options;
    assert.equal(opts.respectRobots, true);
    assert.equal(opts.maxBytes, 2 * 1024 * 1024);
    assert.equal(opts.timeoutMs, 10_000);
    assert.equal(opts.maxRedirects, 5);
    assert.equal(typeof opts.acceptRedirect, 'function');
    const accept = (target) => opts.acceptRedirect(new URL(target));
    // The home host and its www or apex twin, over https on the default port, are followed.
    assert.equal(accept('https://nordlys.example.invalid/om-oss'), true);
    assert.equal(accept('https://www.nordlys.example.invalid/'), true);
    assert.equal(accept('https://NORDLYS.example.invalid:443/'), true);
    // Another host, a downgrade to http, or another port is refused.
    assert.equal(accept('https://other.example.invalid/'), false);
    assert.equal(accept('https://nordlys.example.invalid.other.example.invalid/'), false);
    assert.equal(accept('https://xnordlys.example.invalid/'), false);
    assert.equal(accept('http://nordlys.example.invalid/'), false);
    assert.equal(accept('http://www.nordlys.example.invalid:80/'), false);
    assert.equal(accept('https://nordlys.example.invalid:8443/'), false);
    assert.equal(accept('https://nordlys.example.invalid:80/'), false);
    assert.equal(opts.acceptRedirect({}), false);
    assert.equal(opts.acceptRedirect(null), false);
  });
});

test('a page that shows other details gives mismatches for the fields that differ, and the phone only as a note', async () => {
  const other = {
    ...LISTING,
    telephone: '+47 99 88 77 66',
    address: { '@type': 'PostalAddress', streetAddress: 'Kirkeveien 9', postalCode: '5003', addressLocality: 'Bergen' },
  };
  const page = pageFetch({ status: 200, text: html(ld(other)) });
  await withApp({ settings: state(SHADOW), fetchImpl: page.impl }, async (ctx) => {
    const out = await ctx.call();
    assert.equal(out.data.ok, true);
    assert.equal(out.data.status, 'inconsistent');
    assert.equal(out.data.fields.name, 'consistent');
    assert.equal(out.data.fields.address, 'inconsistent');
    assert.equal(out.data.fields.postalCode, 'inconsistent');
    assert.ok(!('phone' in out.data.fields));
    assert.deepEqual(out.data.mismatches.map((row) => row.field).sort(), ['address', 'postalCode']);
    assert.ok(out.data.mismatches.every((row) => row.source === 'site'));
    assert.equal(out.data.notes.length, 1);
    assert.equal(out.data.notes[0].field, 'phone');
    assert.equal(out.data.notes[0].kind, 'contact-phone-differs');
    assert.ok(out.data.notes[0].found && out.data.notes[0].expected);
  });
});

test('a page without structured data is insufficient, not an error', async () => {
  const page = pageFetch({ status: 200, text: '<html><body>Hei</body></html>' });
  await withApp({ settings: state(SHADOW), fetchImpl: page.impl }, async (ctx) => {
    const out = await ctx.call();
    assert.equal(out.status, 200);
    assert.equal(out.data.ok, true);
    assert.equal(out.data.status, 'insufficient');
    assert.deepEqual(out.data.mismatches, []);
  });
});

test('the business details come from the sales card linked to the site by its key', async () => {
  const page = pageFetch();
  const card = { ...CLIENT, contactPhone: '+47 11 22 33 44' };
  const ctx = await routeApp({
    settings: state(SHADOW),
    fetchImpl: page.impl,
    getClient: null,
    extra: { salesClients: () => [{ id: 'c0', businessName: 'Other', hubSite: { siteKey: 'beta' } }, card] },
  });
  try {
    const out = await ctx.call();
    // The card's phone differs from the page, which is a note, not a mismatch.
    assert.deepEqual(out.data.notes.map((note) => note.field), ['phone']);
    assert.deepEqual(out.data.mismatches, []);
    assert.equal(out.data.status, 'consistent');
    assert.equal(out.data.fields.name, 'consistent');
    assert.equal(out.data.fields.address, 'consistent');
  } finally {
    await ctx.close();
  }
});

test('the default client lookup reads the sales file without changing it', async () => {
  // A stored row that the sales store's own reader would migrate and write back.
  const salesFile = join(dataDir, 'sales-clients.json');
  const raw = JSON.stringify([{ id: 'c0', businessName: 'Nordlys Testverksted', businessAddress: 'Storgata 5, 0150 Oslo', hubSite: { siteKey: 'alpha' }, status: 'won' }]);
  writeFileSync(salesFile, raw);
  try {
    const page = pageFetch();
    const ctx = await routeApp({ settings: state(SHADOW), fetchImpl: page.impl, getClient: null });
    try {
      const out = await ctx.call();
      assert.equal(out.status, 200);
      // The card was found: the name and the address are compared, not insufficient.
      assert.equal(out.data.fields.name, 'consistent');
      assert.equal(out.data.fields.address, 'consistent');
    } finally {
      await ctx.close();
    }
    assert.equal(readFileSync(salesFile, 'utf8'), raw);
    // The sales store's own reader does write here, so the check above is able to fail.
    const sales = await import('../data/sales.js');
    sales.getSalesClients();
    assert.notEqual(readFileSync(salesFile, 'utf8'), raw);
  } finally {
    writeFileSync(salesFile, '[]');
  }
});

test('a site with no sales card has nothing to compare: the name is insufficient, not the site label', async () => {
  for (const getClient of [() => null, () => { throw new Error('boom'); }]) {
    const page = pageFetch();
    await withApp({ settings: state(SHADOW), fetchImpl: page.impl, getClient: () => { try { return getClient(); } catch { return null; } } }, async (ctx) => {
      const out = await ctx.call();
      assert.equal(out.status, 200);
      // The site label is Nordlys Testverksted too, and must not stand in for the business name.
      assert.deepEqual(out.data.fields, { name: 'insufficient', address: 'insufficient', postalCode: 'insufficient' });
      assert.deepEqual(out.data.mismatches, []);
      assert.deepEqual(out.data.notes, []);
      assert.equal(out.data.status, 'insufficient');
    });
  }
  // The default lookup swallows a store that throws.
  const page = pageFetch();
  const ctx = await routeApp({
    settings: state(SHADOW),
    fetchImpl: page.impl,
    getClient: null,
    extra: { salesClients: () => { throw new Error('boom'); } },
  });
  try {
    const out = await ctx.call();
    assert.equal(out.status, 200);
    assert.equal(out.data.fields.name, 'insufficient');
  } finally {
    await ctx.close();
  }
});

test('a reply without a readable body is an empty page, and a stub that edits its options does not break the check', async () => {
  const bare = { calls: 0 };
  const impl = async (_url, options) => {
    bare.calls += 1;
    options.maxBytes = 1;
    return { status: 200 };
  };
  await withApp({ settings: state(SHADOW), fetchImpl: impl }, async (ctx) => {
    const out = await ctx.call();
    assert.equal(out.status, 200);
    assert.equal(out.data.ok, true);
    assert.equal(out.data.status, 'insufficient');
    const again = await ctx.call();
    assert.equal(again.data.ok, true);
  });
  const odd = async () => ({ status: 200, text: () => 42 });
  await withApp({ settings: state(SHADOW), fetchImpl: odd }, async (ctx) => {
    assert.equal((await ctx.call()).data.status, 'insufficient');
  });
});

test('a card lookup that throws gives a plain 500 and frees the slot', async () => {
  await withApp({ settings: state(SHADOW), getClient: () => { throw new Error('boom'); } }, async (ctx) => {
    const first = await ctx.call();
    assert.equal(first.status, 500);
    assert.deepEqual(first.data, { message: 'Could not run the check.' });
    assert.equal((await ctx.call()).status, 500);
  });
});

test('a site with no public host is answered without a fetch', async () => {
  for (const site of [{ site_key: 'alpha', name: 'A' }, { site_key: 'alpha', domain: 'localhost' }, { site_key: 'alpha', domain: '10.0.0.1' }, { site_key: 'alpha', domain: 'bad host.example.invalid' }]) {
    const page = pageFetch();
    await withApp({ settings: state(SHADOW), fetchImpl: page.impl, getSiteByKey: () => site }, async (ctx) => {
      const out = await ctx.call();
      assert.equal(out.status, 200);
      assert.deepEqual(out.data, { ok: false, reason: 'no-domain' });
      assert.equal(page.calls.length, 0);
    });
  }
});

test('the home address is built from the canonical host or the domain and only as https', () => {
  assert.equal(routes.homeUrlForSite({ domain: 'Nordlys.Example.invalid' }), 'https://nordlys.example.invalid/');
  assert.equal(routes.homeUrlForSite({ domain: 'http://nordlys.example.invalid/om-oss?x=1' }), 'https://nordlys.example.invalid/');
  assert.equal(routes.homeUrlForSite({ canonicalHost: 'www.example.invalid', domain: 'nordlys.example.invalid' }), 'https://www.example.invalid/');
  for (const domain of ['-a.example.invalid', 'a-.example.invalid', `${'a'.repeat(64)}.example.invalid`, '', 'localhost', '127.0.0.1', 'a.example.invalid:8443', 'user@host.example.invalid', 'a b.example.invalid', '-.invalid', null, undefined, 7]) {
    assert.equal(routes.homeUrlForSite({ domain }), '', String(domain));
  }
  assert.equal(routes.homeUrlForSite({ domain: `${'a'.repeat(63)}.example.invalid` }), `https://${'a'.repeat(63)}.example.invalid/`);
  assert.equal(routes.homeUrlForSite(null), '');
  assert.equal(routes.homeUrlForSite({ domain: `${'a'.repeat(250)}.example.invalid` }), '');
});

// --- unreadable pages

test('a refused redirect is an unreadable page, whatever its body says', async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    const page = pageFetch({ status, text: html(ld(LISTING)) });
    await withApp({ settings: state(SHADOW), fetchImpl: page.impl }, async (ctx) => {
      const out = await ctx.call();
      assert.equal(out.status, 200);
      assert.deepEqual(out.data, { ok: false, reason: 'redirect-refused' });
      assert.equal(page.calls.length, 1);
    });
  }
});

test('a page that answers with an error status is unreadable, whatever its body says', async () => {
  for (const status of [0, 199, 300, 304, 403, 404, 500]) {
    const page = pageFetch({ status, text: html(ld(LISTING)) });
    await withApp({ settings: state(SHADOW), fetchImpl: page.impl }, async (ctx) => {
      const out = await ctx.call();
      assert.equal(out.status, 200);
      assert.deepEqual(out.data, { ok: false, reason: 'unreadable' }, String(status));
    });
  }
});

test('a fetch that throws gives its short code, or network, and the slot is freed', async () => {
  const replies = [
    () => { throw new SafeFetchError('blocked-host', 'blocked'); },
    () => { throw new Error('plain'); },
    () => { const e = new Error('long'); e.code = 'x'.repeat(200); throw e; },
    () => { throw null; },
  ];
  const page = pageFetch((n) => replies[n - 1]());
  await withApp({ settings: state(SHADOW), fetchImpl: page.impl }, async (ctx) => {
    const codes = [];
    for (let i = 0; i < replies.length; i += 1) {
      const out = await ctx.call();
      assert.equal(out.status, 200);
      assert.equal(out.data.ok, false);
      codes.push(out.data.reason);
    }
    assert.equal(codes[0], 'blocked-host');
    assert.equal(codes[1], 'network');
    assert.equal(codes[2], 'x'.repeat(60));
    assert.equal(codes[3], 'network');
    assert.equal(page.calls.length, 4);
  });
});

// --- hostile pages

test('structured data that is not valid JSON, or not an object, is skipped and the rest is used', async () => {
  const hostile = [
    ld('{ not json'),
    ld(''),
    ld('null'),
    ld('"text"'),
    ld('12'),
    ld('true'),
    ld(`${'['.repeat(100_000)}${']'.repeat(100_000)}`),
    ld(LISTING),
  ];
  const page = pageFetch({ status: 200, text: html(...hostile) });
  await withApp({ settings: state(SHADOW), fetchImpl: page.impl }, async (ctx) => {
    const out = await ctx.call();
    assert.equal(out.status, 200);
    assert.equal(out.data.status, 'consistent');
  });
});

test('a page made only of bad structured data is insufficient and the route stays up', async () => {
  const page = pageFetch({ status: 200, text: html(ld('{"@type":'), '<script type="application/ld+json">{"@type":"LocalBusiness"', '<script') });
  await withApp({ settings: state(SHADOW), fetchImpl: page.impl }, async (ctx) => {
    const out = await ctx.call();
    assert.equal(out.status, 200);
    assert.equal(out.data.ok, true);
    assert.equal(out.data.status, 'insufficient');
  });
});

test('the block reader reads only ld+json scripts, in any letter case, and objects only', () => {
  const blocks = routes.jsonLdBlocks(html(
    '<script>var a = {"x":1};</script>',
    '<script type="text/javascript">{"y":1}</script>',
    '<script data-type="application/ld+json">{"z":1}</script>',
    '<SCRIPT TYPE="APPLICATION/LD+JSON">{"upper":1}</SCRIPT>',
    "<script id=a type='application/ld+json'>{\"quote\":1}</script>",
    '<script type=application/ld+json>{"bare":1}</script>',
    '<script type="application/ld+json">[1,2]</script>',
    '<script type="application/ld+json">"text"</script>',
    '<script type="application/json">{"plain":1}</script>',
    '<script type="application/ld+jsonp">{"suffix":1}</script>',
  ));
  assert.deepEqual(blocks.map((block) => Object.keys(block)[0]), ['upper', 'quote', 'bare', '0']);
});

test('the block reader keeps at most 20 blocks', () => {
  const many = Array.from({ length: 60 }, (_, i) => ld({ n: i }));
  const blocks = routes.jsonLdBlocks(html(...many));
  assert.equal(blocks.length, routes.NAP_PAGE_LIMITS.maxBlocks);
  assert.deepEqual(blocks.map((block) => block.n), Array.from({ length: 20 }, (_, i) => i));
});

test('the block reader skips a block over the size limit and stops at the total limit', () => {
  const big = ld(`{"pad":"${'a'.repeat(routes.NAP_PAGE_LIMITS.maxBlockChars)}"}`);
  assert.equal(routes.jsonLdBlocks(html(big, ld({ ok: 1 }))).length, 1);
  const justUnder = ld(`{"pad":"${'a'.repeat(routes.NAP_PAGE_LIMITS.maxBlockChars - 20)}"}`);
  assert.equal(routes.jsonLdBlocks(html(justUnder)).length, 1);
  // Five blocks just under the block limit add up past the total limit, so the later ones are not read.
  const filler = Array.from({ length: 10 }, () => justUnder);
  const read = routes.jsonLdBlocks(html(...filler));
  assert.ok(read.length >= 1 && read.length <= 6, String(read.length));
});

test('the block reader counts only ld+json script tags toward the 500 tag limit', () => {
  const bad = '<script type="application/ld+json">{</script>';
  const tags = bad.repeat(routes.NAP_PAGE_LIMITS.maxScriptTags);
  assert.deepEqual(routes.jsonLdBlocks(html(tags, ld({ late: 1 }))), []);
  const fewer = bad.repeat(routes.NAP_PAGE_LIMITS.maxScriptTags - 10);
  assert.equal(routes.jsonLdBlocks(html(fewer, ld({ late: 1 }))).length, 1);
});

test('600 plain scripts before a valid structured data block do not hide it', () => {
  const plain = '<script src="a.js"></script>'.repeat(600);
  const blocks = routes.jsonLdBlocks(html(plain, ld({ late: 1 })));
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].late, 1);
});

test('a page of endless plain scripts is read within a fixed bound and gives nothing', () => {
  const limit = routes.NAP_PAGE_LIMITS.maxTagsLooked;
  const plain = '<script src="a.js"></script>'.repeat(limit);
  assert.deepEqual(routes.jsonLdBlocks(html(plain, ld({ late: 1 }))), []);
  const started = Date.now();
  assert.deepEqual(routes.jsonLdBlocks(`${'<script'.repeat(200_000)}${ld({ late: 1 })}`), []);
  assert.ok(Date.now() - started < 2000);
});

test('the block reader ignores a very long tag and an unclosed one', () => {
  const longTag = `<script type="application/ld+json" data-x="${'a'.repeat(routes.NAP_PAGE_LIMITS.maxTagChars)}">{"long":1}</script>`;
  assert.deepEqual(routes.jsonLdBlocks(html(longTag, ld({ after: 1 }))).map((b) => Object.keys(b)[0]), ['after']);
  assert.deepEqual(routes.jsonLdBlocks('<script type="application/ld+json">{"open":1}'), []);
  assert.deepEqual(routes.jsonLdBlocks('<script type="application/ld+json"'), []);
  assert.deepEqual(routes.jsonLdBlocks('<script'), []);
});

test('the block reader takes anything and never throws', () => {
  for (const value of [undefined, null, 0, 5, {}, [], '', 'x', Symbol.iterator.toString(), '\u0000'.repeat(1000), '<script'.repeat(50_000)]) {
    assert.ok(Array.isArray(routes.jsonLdBlocks(value)));
  }
});

test('an upper-case letter that changes length when lowered does not shift the block positions', () => {
  // U+0130 becomes two code units in a plain toLowerCase(); the reader must still cut the block right.
  const text = `${'İ'.repeat(50)}${ld(LISTING)}`;
  const blocks = routes.jsonLdBlocks(text);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].name, 'Nordlys Testverksted');
});

test('only the first 2 MB of a large page is read', async () => {
  const pad = 'x'.repeat(routes.NAP_PAGE_LIMITS.maxPageChars);
  const late = `<html><head><title>${pad}</title>${ld(LISTING)}</head></html>`;
  assert.deepEqual(routes.jsonLdBlocks(late), []);
  const early = `<html><head>${ld(LISTING)}<title>${pad}</title></head></html>`;
  assert.equal(routes.jsonLdBlocks(early).length, 1);
  const page = pageFetch({ status: 200, text: late });
  await withApp({ settings: state(SHADOW), fetchImpl: page.impl }, async (ctx) => {
    const out = await ctx.call();
    assert.equal(out.status, 200);
    assert.equal(out.data.status, 'insufficient');
    assert.ok(out.text.length < 2000);
  });
});

test('a page that holds a thousand listings still answers with a small, fixed shape', async () => {
  const blocks = Array.from({ length: 1000 }, (_, i) => ld({ ...LISTING, name: `Firma ${i}` }));
  const page = pageFetch({ status: 200, text: html(...blocks) });
  await withApp({ settings: state(SHADOW), fetchImpl: page.impl }, async (ctx) => {
    const out = await ctx.call();
    assert.equal(out.status, 200);
    assert.deepEqual(Object.keys(out.data).sort(), ['fields', 'mismatches', 'notes', 'ok', 'status']);
    assert.ok(out.text.length < 4000);
  });
});

// --- the business details

test('the business address line is split into street, postal code and place', () => {
  const site = { name: 'Site name' };
  const cases = [
    ['Storgata 5, 0150 Oslo', { street: 'Storgata 5', postalCode: '0150', city: 'Oslo' }],
    ['Storgata 5 0150 Oslo', { street: 'Storgata 5', postalCode: '0150', city: 'Oslo' }],
    ['Postboks 1234, 0150 Oslo', { street: 'Postboks 1234', postalCode: '0150', city: 'Oslo' }],
    ['Kirkeveien 9; 5003 Bergen', { street: 'Kirkeveien 9', postalCode: '5003', city: 'Bergen' }],
    ['Storgata 5, 0182 Oslo, Norge', { street: 'Storgata 5', postalCode: '0182', city: 'Oslo' }],
    ['Storgata 5, 0182 Oslo, Norway', { street: 'Storgata 5', postalCode: '0182', city: 'Oslo' }],
    ['Storgata 5, 0182 Oslo NO', { street: 'Storgata 5', postalCode: '0182', city: 'Oslo' }],
    ['Storgata 5, 0182 Oslo, norge ', { street: 'Storgata 5', postalCode: '0182', city: 'Oslo' }],
    ['Storgata 5, N-0182 Oslo', { street: 'Storgata 5', postalCode: '0182', city: 'Oslo' }],
    ['Storgata 5, NO-0182 Oslo', { street: 'Storgata 5', postalCode: '0182', city: 'Oslo' }],
    ['Storgata 5 n - 0182 Oslo', { street: 'Storgata 5', postalCode: '0182', city: 'Oslo' }],
    ['Storgata 5, N-0182 Oslo, Norge', { street: 'Storgata 5', postalCode: '0182', city: 'Oslo' }],
    ['0182 Oslo Norway', { street: '', postalCode: '0182', city: 'Oslo' }],
    ['N-0182 Oslo', { street: '', postalCode: '0182', city: 'Oslo' }],
    ['Storgata 5, NO 0182 Oslo', { street: 'Storgata 5', postalCode: '0182', city: 'Oslo' }],
    ['Storgata 5 no 0182 Oslo, Norge', { street: 'Storgata 5', postalCode: '0182', city: 'Oslo' }],
    ['Storgata 5, Sanno 0182 Oslo', { street: 'Storgata 5, Sanno', postalCode: '0182', city: 'Oslo' }],
    ['Storgata 5, NO0182 Oslo', { street: 'Storgata 5, NO0182 Oslo', postalCode: '', city: '' }],
    ['Storgata 5, 0182 Oslo 2', { street: 'Storgata 5', postalCode: '0182', city: 'Oslo' }],
    ['Storgata 5, 0182 Oslo 2, Norge', { street: 'Storgata 5', postalCode: '0182', city: 'Oslo' }],
    // A five-digit code is not a Norwegian code: street only, nothing guessed.
    ['Storgata 5, 01820 Oslo', { street: 'Storgata 5', postalCode: '', city: '' }],
    ['Storgata 5, N-01820 Oslo, Norge', { street: 'Storgata 5', postalCode: '', city: '' }],
    // A code with no readable place is not split either.
    ['Storgata 5, 0182', { street: 'Storgata 5', postalCode: '', city: '' }],
    ['Storgata 5, 0182 Oslo 7 8', { street: 'Storgata 5', postalCode: '', city: '' }],
    ['Storgata 5', { street: 'Storgata 5', postalCode: '', city: '' }],
    ['Storgata 5, Norge', { street: 'Storgata 5', postalCode: '', city: '' }],
    ['Kano 5', { street: 'Kano 5', postalCode: '', city: '' }],
    // A place that merely ends in the letters of a country word keeps them.
    ['Storgata 5, 4321 Sanno', { street: 'Storgata 5', postalCode: '4321', city: 'Sanno' }],
    ['Storgata 5, 4321 Lillenorge', { street: 'Storgata 5', postalCode: '4321', city: 'Lillenorge' }],
    ['Storgata 5, 4321 Hvitnorway', { street: 'Storgata 5', postalCode: '4321', city: 'Hvitnorway' }],
    ['Norge', { street: '', postalCode: '', city: '' }],
    ['', { street: '', postalCode: '', city: '' }],
  ];
  for (const [businessAddress, want] of cases) {
    const got = routes.businessDetails(site, { businessAddress });
    assert.equal(got.street, want.street, businessAddress);
    assert.equal(got.postalCode, want.postalCode, businessAddress);
    assert.equal(got.city, want.city, businessAddress);
    assert.equal(got.source, 'bank');
  }
});

test('an address line that cannot be read in full gives no false mismatch against the page', async () => {
  // The page shows the same street, a code and a place; the card's line has a five-digit code.
  for (const businessAddress of ['Storgata 5, 01820 Oslo', 'Storgata 5, 0182']) {
    const card = { ...CLIENT, businessAddress };
    const page = pageFetch({ status: 200, text: html(ld({ ...LISTING, address: { '@type': 'PostalAddress', streetAddress: 'Storgata 5', postalCode: '0182', addressLocality: 'Oslo' } })) });
    await withApp({ settings: state(SHADOW), fetchImpl: page.impl, getClient: () => card }, async (ctx) => {
      const out = await ctx.call();
      assert.equal(out.data.fields.address, 'consistent', businessAddress);
      assert.equal(out.data.fields.postalCode, 'insufficient', businessAddress);
      assert.deepEqual(out.data.mismatches, [], businessAddress);
      assert.equal(out.data.status, 'insufficient');
    });
  }
});

test('a card line with a code and a place but no street gives no false address mismatch', async () => {
  for (const businessAddress of ['N-0150 Oslo', '0150 Oslo Norway', '0150 Oslo']) {
    const page = pageFetch();
    await withApp({ settings: state(SHADOW), fetchImpl: page.impl, getClient: () => ({ ...CLIENT, businessAddress }) }, async (ctx) => {
      const out = await ctx.call();
      assert.equal(out.data.fields.address, 'insufficient', businessAddress);
      assert.equal(out.data.fields.postalCode, 'consistent', businessAddress);
      assert.deepEqual(out.data.mismatches, [], businessAddress);
      assert.equal(out.data.status, 'insufficient', businessAddress);
    });
  }
  // The postal code is still compared when the page shows another one.
  const other = { ...LISTING, address: { ...LISTING.address, postalCode: '5003' } };
  await withApp({ settings: state(SHADOW), fetchImpl: pageFetch({ status: 200, text: html(ld(other)) }).impl, getClient: () => ({ ...CLIENT, businessAddress: '0150 Oslo' }) }, async (ctx) => {
    const out = await ctx.call();
    assert.deepEqual(out.data.mismatches.map((row) => row.field), ['postalCode']);
    assert.equal(out.data.fields.address, 'insufficient');
  });
});

test('the address forms with a country word or an N- mark match the page they describe', async () => {
  for (const businessAddress of ['Storgata 5, 0150 Oslo, Norge', 'Storgata 5, N-0150 Oslo', 'Storgata 5, 0150 Oslo Norway', 'Storgata 5, 0150 Oslo 1']) {
    const page = pageFetch();
    await withApp({ settings: state(SHADOW), fetchImpl: page.impl, getClient: () => ({ ...CLIENT, businessAddress }) }, async (ctx) => {
      const out = await ctx.call();
      assert.equal(out.data.status, 'consistent', businessAddress);
      assert.deepEqual(out.data.mismatches, [], businessAddress);
    });
  }
});

test('the address parse is linear on hostile lines', () => {
  const started = Date.now();
  for (const line of [
    '1234 '.repeat(5000),
    `${'N-'.repeat(5000)}1234`,
    `${' '.repeat(5000)}Norge`,
    `${',Norge'.repeat(2000)}`,
    `Storgata ${'0'.repeat(5000)} Oslo`,
    `${'no- '.repeat(3000)}0182 Oslo`,
    '\u0000'.repeat(5000),
  ]) {
    const got = routes.parseAddressLine(line);
    assert.equal(typeof got.street, 'string');
  }
  assert.deepEqual(routes.parseAddressLine(undefined), { street: '', postalCode: '', city: '' });
  assert.deepEqual(routes.parseAddressLine({}), { street: '', postalCode: '', city: '' });
  assert.ok(Date.now() - started < 2000);
});

test('the business name comes from the card only: no card or an empty name gives no name, and values are bounded', () => {
  assert.equal(routes.businessDetails({ name: 'Site name' }, { businessName: 'Card name' }).name, 'Card name');
  assert.equal(routes.businessDetails({ name: 'Site name' }, null).name, '');
  assert.equal(routes.businessDetails({ name: 'Site name' }, { businessName: '  ' }).name, '');
  assert.equal(routes.businessDetails({ name: 'Unnamed site' }, null).name, '');
  assert.equal(routes.businessDetails(null, null).name, '');
  const long = routes.businessDetails({ name: 'n'.repeat(5000) }, { businessName: 'n'.repeat(5000), contactPhone: '1'.repeat(5000), businessAddress: 'a'.repeat(5000) });
  assert.ok(long.name.length <= 200);
  assert.ok(long.phone.length <= 60);
  assert.ok(long.street.length <= 300);
  const odd = routes.businessDetails({ name: 7 }, { businessName: 7, contactPhone: {}, businessAddress: [] });
  assert.deepEqual(odd, { source: 'bank', name: '', phone: '', street: '', postalCode: '', city: '' });
  const slow = routes.businessDetails({}, { businessAddress: `${'1234 '.repeat(60)}x` });
  assert.equal(typeof slow.street, 'string');
});

// --- the phone is advisory

test('a different phone is a note only: no mismatch, no inconsistent field, and the status stays consistent', async () => {
  const other = { ...LISTING, telephone: '+47 99 88 77 66' };
  const page = pageFetch({ status: 200, text: html(ld(other)) });
  await withApp({ settings: state(SHADOW), fetchImpl: page.impl }, async (ctx) => {
    const out = await ctx.call();
    assert.equal(out.data.status, 'consistent');
    assert.deepEqual(out.data.mismatches, []);
    assert.deepEqual(out.data.fields, { name: 'consistent', address: 'consistent', postalCode: 'consistent' });
    assert.equal(out.data.notes.length, 1);
    assert.deepEqual(Object.keys(out.data.notes[0]).sort(), ['expected', 'field', 'found', 'kind']);
    assert.equal(out.data.notes[0].field, 'phone');
    assert.equal(out.data.notes[0].kind, 'contact-phone-differs');
  });
});

test('a different phone does not hide a real mismatch, and a real mismatch is not turned into a note', async () => {
  const other = { ...LISTING, name: 'Helt Annen Bedrift', telephone: '+47 99 88 77 66' };
  const page = pageFetch({ status: 200, text: html(ld(other)) });
  await withApp({ settings: state(SHADOW), fetchImpl: page.impl }, async (ctx) => {
    const out = await ctx.call();
    assert.equal(out.data.status, 'inconsistent');
    assert.deepEqual(out.data.mismatches.map((row) => row.field), ['name']);
    assert.deepEqual(out.data.notes.map((note) => note.field), ['phone']);
  });
});

test('a matching phone, or a page without one, gives no note', async () => {
  const { telephone: _telephone, ...noPhone } = LISTING;
  for (const listing of [LISTING, noPhone]) {
    const page = pageFetch({ status: 200, text: html(ld(listing)) });
    await withApp({ settings: state(SHADOW), fetchImpl: page.impl }, async (ctx) => {
      const out = await ctx.call();
      assert.deepEqual(out.data.notes, []);
      assert.equal(out.data.status, 'consistent');
    });
  }
});

// --- the answer shape

test('the answer carries only ok, status, fields, mismatches and notes, never the page', async () => {
  const noisy = { ...LISTING, raw: 'RAW-FIELD-MARKER', description: 'DESC-MARKER', telephone: '+47 99 88 77 66' };
  const page = pageFetch({ status: 200, text: html(ld(noisy)) });
  await withApp({ settings: state(SHADOW), fetchImpl: page.impl }, async (ctx) => {
    const out = await ctx.call();
    assert.deepEqual(Object.keys(out.data).sort(), ['fields', 'mismatches', 'notes', 'ok', 'status']);
    assert.ok(!('raw' in out.data));
    for (const marker of ['RAW-FIELD-MARKER', 'DESC-MARKER', 'PAGE-BODY-MARKER', '<script', '<html']) assert.ok(!out.text.includes(marker), marker);
  });
  const differs = { ...LISTING, name: 'Annen Bedrift', address: { '@type': 'PostalAddress', streetAddress: 'Kirkeveien 9', postalCode: '5003', addressLocality: 'Bergen' }, telephone: '+47 99 88 77 66' };
  await withApp({ settings: state(SHADOW), fetchImpl: pageFetch({ status: 200, text: html(ld(differs)) }).impl }, async (ctx) => {
    const out = await ctx.call();
    for (const row of out.data.mismatches) assert.deepEqual(Object.keys(row).sort(), ['expected', 'field', 'found', 'source']);
    for (const row of out.data.notes) assert.deepEqual(Object.keys(row).sort(), ['expected', 'field', 'found', 'kind']);
    assert.ok(out.data.mismatches.length >= 3);
  });
});

// --- a reply that cannot be written

function fakeApp() {
  const handlers = {};
  return { post(path, ...fns) { handlers[path] = fns; }, handlers };
}

function fakeRes({ jsonThrows = 0, headersSent = false } = {}) {
  const out = { headers: {}, statuses: [], bodies: [], throws: jsonThrows, headersSent };
  out.set = (key, value) => { out.headers[key] = value; return out; };
  out.status = (code) => { out.statuses.push(code); return out; };
  out.json = (body) => {
    if (out.throws > 0) {
      out.throws -= 1;
      throw new Error('write failed');
    }
    out.bodies.push(body);
    return out;
  };
  return out;
}

async function directHandler() {
  const app = fakeApp();
  routes.register(app, {
    adminAuth: (_req, _res, next) => next(),
    settings: () => state(SHADOW).current,
    fetchImpl: pageFetch().impl,
    getSiteByKey: () => alphaSite(),
    getClient: () => CLIENT,
    now: NOW,
  });
  const fns = app.handlers[ROUTE];
  return fns[fns.length - 1];
}

test('a reply that fails to write once is answered with a plain 500 and nothing throws', async () => {
  const handler = await directHandler();
  const res = fakeRes({ jsonThrows: 1 });
  await handler({ body: { siteKey: 'alpha' } }, res);
  assert.deepEqual(res.statuses, [500]);
  assert.deepEqual(res.bodies, [{ message: 'Could not run the check.' }]);
});

test('a reply that cannot be written at all does not throw out of the handler', async () => {
  const handler = await directHandler();
  const res = fakeRes({ jsonThrows: 10 });
  await handler({ body: { siteKey: 'alpha' } }, res);
  assert.deepEqual(res.bodies, []);
  // The slot was freed: the next check from the same caller is not held up.
  const next = fakeRes();
  await handler({ body: { siteKey: 'alpha' } }, next);
  assert.equal(next.bodies[0].ok, true);
});

test('a failure before the fetch, such as a reply that throws on the first write, does not throw out of the handler', async () => {
  const handler = await directHandler();
  // A bad key answers 400 through res.json, which throws here; the handler must still end quietly.
  const bad = fakeRes({ jsonThrows: 1 });
  await handler({ body: {} }, bad);
  assert.deepEqual(bad.bodies, [{ message: 'Could not run the check.' }]);
  // A reply object whose header call throws.
  const noHeaders = fakeRes();
  noHeaders.set = () => { throw new Error('closed'); };
  await handler({ body: { siteKey: 'alpha' } }, noHeaders);
  assert.deepEqual(noHeaders.bodies, [{ message: 'Could not run the check.' }]);
});

test('when the reply was already sent, the failure path writes nothing more', async () => {
  const handler = await directHandler();
  const res = fakeRes({ jsonThrows: 1, headersSent: true });
  await handler({ body: { siteKey: 'alpha' } }, res);
  assert.deepEqual(res.statuses, []);
  assert.deepEqual(res.bodies, []);
  // A res whose status throws does not make the handler throw either.
  const broken = fakeRes({ jsonThrows: 1 });
  broken.status = () => { throw new Error('closed'); };
  await handler({ body: { siteKey: 'alpha' } }, broken);
  assert.deepEqual(broken.bodies, []);
});

// --- the rate limit

test('a staff user gets 10 checks in 10 minutes, then 429 with Retry-After, and the next window opens again', async () => {
  const page = pageFetch();
  let clock = NOW;
  await withApp({ settings: state(SHADOW), fetchImpl: page.impl, extra: { now: () => clock } }, async (ctx) => {
    const user = { accountKey: 'k1' };
    for (let i = 0; i < 10; i += 1) {
      assert.equal((await ctx.call(undefined, { user })).status, 200, `check ${i + 1}`);
    }
    const blocked = await ctx.call(undefined, { user });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.cache, 'no-store');
    assert.equal(blocked.retryAfter, '600');
    clock += 100 * 1000;
    assert.equal((await ctx.call(undefined, { user })).retryAfter, '500');
    clock -= 100 * 1000;
    assert.equal(page.calls.length, 10);
    clock += 10 * 60 * 1000 + 1;
    assert.equal((await ctx.call(undefined, { user })).status, 200);
    assert.equal(page.calls.length, 11);
  });
});

test('the limit is kept per staff user and the account key comes before the other identifiers', async () => {
  const page = pageFetch();
  await withApp({ settings: state(SHADOW), fetchImpl: page.impl }, async (ctx) => {
    const first = { accountKey: 'k1', id: 'same', username: 'same' };
    for (let i = 0; i < 10; i += 1) await ctx.call(undefined, { user: first });
    assert.equal((await ctx.call(undefined, { user: first })).status, 429);
    // Same id and username, another account key: its own allowance.
    assert.equal((await ctx.call(undefined, { user: { accountKey: 'k2', id: 'same', username: 'same' } })).status, 200);
    // Without an account key the id is the key.
    assert.equal((await ctx.call(undefined, { user: { id: 'same' } })).status, 200);
    assert.equal((await ctx.call(undefined, { user: { username: 'solo' } })).status, 200);
    assert.equal((await ctx.call(undefined, { user: { email: 'solo@example.invalid' } })).status, 200);
    // No user at all falls back to one shared key.
    for (let i = 0; i < 10; i += 1) assert.equal((await ctx.call()).status, 200);
    assert.equal((await ctx.call()).status, 429);
  });
});

test('the user is read from salesUser, then user, then admin', async () => {
  const page = pageFetch();
  await withApp({ settings: state(SHADOW), fetchImpl: page.impl }, async (ctx) => {
    for (const slot of ['user', 'admin']) {
      const who = { accountKey: `k-${slot}` };
      for (let i = 0; i < 10; i += 1) assert.equal((await ctx.call(undefined, { user: who, slot })).status, 200);
      assert.equal((await ctx.call(undefined, { user: who, slot })).status, 429, slot);
    }
    // The three slots are three different people here, so the shared fallback key is still free.
    assert.equal((await ctx.call()).status, 200);
  });
});

test('one check runs at a time per user: a second one while the first reads is 429 with Retry-After', async () => {
  let open;
  const hold = new Promise((resolve) => { open = resolve; });
  let started;
  const begun = new Promise((resolve) => { started = resolve; });
  const page = pageFetch(async (n) => {
    if (n === 1) {
      started();
      await hold;
    }
    return { status: 200, text: html(ld(LISTING)) };
  });
  await withApp({ settings: state(SHADOW), fetchImpl: page.impl }, async (ctx) => {
    const user = { accountKey: 'k1' };
    const running = ctx.call(undefined, { user });
    try {
      await begun;
      const second = await ctx.call(undefined, { user });
      assert.equal(second.status, 429);
      assert.equal(second.retryAfter, '5');
      // Another user is not held up by it.
      assert.equal((await ctx.call(undefined, { user: { accountKey: 'k2' } })).status, 200);
    } finally {
      // Release the held fetch whatever happened above, so a failed guard fails the test instead of hanging it.
      open();
    }
    assert.equal((await running).status, 200);
    assert.equal((await ctx.call(undefined, { user })).status, 200);
    assert.equal(page.calls.length, 3);
  });
});

test('a request that fails before the fetch does not use up the allowance', async () => {
  const page = pageFetch();
  await withApp({ settings: state(SHADOW), fetchImpl: page.impl }, async (ctx) => {
    const user = { accountKey: 'k1' };
    for (let i = 0; i < 15; i += 1) {
      assert.equal((await ctx.call({ siteKey: 'nobody' }, { user })).status, 404);
      assert.equal((await ctx.call({ siteKey: '' }, { user })).status, 400);
    }
    for (let i = 0; i < 10; i += 1) assert.equal((await ctx.call(undefined, { user })).status, 200);
    assert.equal((await ctx.call(undefined, { user })).status, 429);
  });
});

test('the limiter counts, releases and bounds its table', () => {
  const bounded = routes.createNapLimiter({ max: 1, windowMs: 1_000_000, maxUsers: 2 });
  for (const key of ['a', 'b', 'c', 'd']) bounded.take(key, 1).release();
  // Only the two newest keys are kept, so the oldest starts over.
  assert.equal(bounded.take('a', 2).ok, true);
  assert.equal(bounded.take('d', 3).ok, false);
  const shared = routes.createNapLimiter({ max: 1, windowMs: 1000 });
  shared.take('staff', 1).release();
  assert.equal(shared.take(undefined, 2).ok, false);
  assert.equal(shared.take('', 2).ok, false);
  const limiter = routes.createNapLimiter({ max: 2, windowMs: 1000, maxUsers: 2 });
  const a = limiter.take('a', 0);
  assert.equal(a.ok, true);
  assert.equal(limiter.take('a', 1).ok, false);
  a.release();
  const b = limiter.take('a', 2);
  assert.equal(b.ok, true);
  b.release();
  const full = limiter.take('a', 3);
  assert.equal(full.ok, false);
  assert.equal(full.retryAfterSec, 1);
  assert.equal(limiter.take('a', 1001).ok, true);
  limiter.take('b', 5).release();
  limiter.take('c', 6).release();
  limiter.take('d', 7).release();
  // The oldest keys were dropped, so 'b' starts over.
  assert.equal(limiter.take('b', 8).ok, true);
});

// --- source scan

test('the route file reads the page only through safeFetch, stores nothing and starts nothing', () => {
  const file = fileURLToPath(new URL('../lib/routes/seo-nap-routes.js', import.meta.url));
  const text = readFileSync(file, 'utf8');
  assert.match(text, /import \{ safeFetch \} from '\.\.\/seo-ops\/safe-fetch\.js'/);
  assert.doesNotMatch(text, /\bfetch\(/);
  assert.doesNotMatch(text, /node:(http|https|net|dns|child_process|fs)/);
  assert.doesNotMatch(text, /\b(XMLHttpRequest|axios|undici|got)\b/);
  assert.doesNotMatch(text, /\b(setInterval|setTimeout|setImmediate|cron|schedule)\b/i);
  assert.doesNotMatch(text, /\b(updateSite|updateGlobal|writeFile|appendFile|writeSite|saveSite|updateSiteRecord|setAutomationSettings)\b/);
  assert.doesNotMatch(text, /process\.env/);
  assert.doesNotMatch(text, /^await /m);
  assert.doesNotMatch(text, /\bimport\(/);
  assert.doesNotMatch(text, /\bapp\.(get|put|patch|delete|use)\(/);
  assert.equal((text.match(/\bapp\.post\(/g) || []).length, 1);
});
