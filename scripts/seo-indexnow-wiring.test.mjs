// Search index ping: the switch, the staff route, the pinned POST fetch and its guards.
// Every host is invented (example.invalid) except the fixed search hosts the fetch may talk to.
// The transport, the lookup and the fetch are stubs; nothing is opened on the network.
//
// Run: HUB_SAFE_MODE=1 node --test scripts/seo-indexnow-wiring.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-indexnow-wiring-'));
process.env.APP_DATA_DIR = dataDir;
process.env.DATA_DIR = '';
process.env.PERSIST_PRODUCTION_ENV = '0';

const settingsStore = await import('../data/automation-settings.js');
const safeMode = await import('../lib/safe-mode.js');
const routes = await import('../lib/routes/seo-indexnow-routes.js');
const optional = await import('../lib/routes/optional-routes.js');
const send = await import('../lib/seo-ops/indexnow-send.js');

const KEY = '00112233445566778899aabbccddeeff';
const NOW = Date.parse('2026-12-09T08:00:00.000Z');
const OFF = { enabled: false, mode: 'shadow', paused: null };
const SHADOW = { enabled: true, mode: 'shadow', paused: null };
const LIVE = { enabled: true, mode: 'live', paused: null };
const PAUSED = { enabled: true, mode: 'live', paused: { reason: 'checking' } };
const PUBLIC_IP = '93.184.216.34';

test.after(() => {
  safeMode.resetSafeModeForTests();
  rmSync(dataDir, { recursive: true, force: true });
});

const sw = (node) => ({ seo: { indexNow: node } });

function alphaSite(extra = {}) {
  return { site_key: 'alpha', name: 'Nordlys Testverksted', canonicalHost: 'www.example.invalid', ...extra };
}

/** A store that applies updates and records every call. */
function recordingStore(docs = {}) {
  const calls = [];
  return {
    calls,
    docs,
    readSite(key) { calls.push(`read:${key}`); return docs[key] || { siteKey: key }; },
    async updateSite(key, fn) {
      calls.push(`write:${key}`);
      docs[key] = docs[key] || { siteKey: key };
      fn(docs[key]);
      return docs[key];
    },
    writes() { return calls.filter((row) => row.startsWith('write')); },
  };
}

/** A fetch stub that records each call and answers with a status. */
function fetchStub(status = 200) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    return { status };
  };
  fn.calls = calls;
  return fn;
}

/** Stands in for https.request. Records the options and the body, answers like a server would. */
function fakeTransport({ status = 200, chunks = [], silent = false, location = '', drop = false } = {}) {
  const calls = [];
  const transport = (options, onResponse) => {
    const call = { options, body: null, reqDestroyed: false, resDestroyed: false };
    calls.push(call);
    const req = new EventEmitter();
    req.destroy = () => { call.reqDestroyed = true; };
    req.end = (body) => {
      call.body = body;
      if (silent) return;
      setImmediate(() => {
        const res = new EventEmitter();
        res.statusCode = status;
        res.headers = location ? { location } : {};
        res.destroy = () => { call.resDestroyed = true; };
        onResponse(res);
        for (const chunk of chunks) {
          if (call.resDestroyed) return;
          res.emit('data', Buffer.from(chunk));
        }
        if (drop) {
          // The connection ends before the whole answer arrived.
          res.complete = false;
          res.emit('close');
          return;
        }
        if (!call.resDestroyed) {
          res.complete = true;
          res.emit('end');
          res.emit('close');
        }
      });
    };
    return req;
  };
  transport.calls = calls;
  return transport;
}

const publicLookup = async () => [{ address: PUBLIC_IP, family: 4 }];

async function routeApp({ settings, store = recordingStore(), fetchFn = null, transport, lookup, getSiteByKey = null, adminAuth = true } = {}) {
  const app = express();
  app.use(express.json());
  const admin = (req, res, next) => (req.get('x-test-admin') === 'yes' ? next() : res.status(401).json({ message: 'Unauthorized' }));
  routes.register(app, {
    ...(adminAuth ? { adminAuth: admin } : {}),
    settings: () => settings.current,
    store,
    fetchFn,
    transport,
    lookup,
    getSiteByKey: getSiteByKey || ((key) => (key === 'alpha' || key === 'alpha-old' ? alphaSite() : null)),
    now: NOW,
  });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (body, { admin: signedIn = true } = {}) => {
    const response = await fetch(`${base}/api/admin/seo/indexnow`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(signedIn ? { 'x-test-admin': 'yes' } : {}) },
      body: JSON.stringify(body),
    });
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

const state = (node) => ({ current: sw(node) });
const BODY = { siteKey: 'alpha', key: KEY };

// --- registration and the switch

test('the switch defaults to off, shadow and not paused', () => {
  assert.deepEqual(settingsStore.defaultAutomationSettings().seo.indexNow, OFF);
  assert.deepEqual([...settingsStore.INDEXNOW_SETTING_PATHS], ['seo.indexNow.enabled', 'seo.indexNow.mode']);
});

test('the route module is listed and present in the optional route set', () => {
  assert.ok(optional.OPTIONAL_ROUTE_MODULES.includes('./seo-indexnow-routes.js'));
  assert.equal(optional.PRESENT_ROUTE_MODULES['./seo-indexnow-routes.js'].register, routes.register);
});

test('the staff route is in the route probe list', () => {
  const list = JSON.parse(readFileSync(fileURLToPath(new URL('./ship/probe-routes.json', import.meta.url)), 'utf8'));
  const rows = JSON.stringify(list);
  assert.match(rows, /"method": ?"POST", ?"path": ?"\/api\/admin\/seo\/indexnow"/);
});

test('the switch takes shadow or live, a paused reason, and refuses anything else', () => {
  const current = settingsStore.defaultAutomationSettings();
  const ok = settingsStore.validateAutomationSettings(
    { seo: { indexNow: { enabled: true, mode: 'live', paused: { reason: 'checking' } } } },
    { current, by: 'test' },
  );
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.equal(ok.value.seo.indexNow.enabled, true);
  assert.equal(ok.value.seo.indexNow.mode, 'live');
  assert.equal(ok.value.seo.indexNow.paused.reason, 'checking');
  assert.equal(ok.value.seo.indexNow.paused.by, 'test');
  for (const mode of ['auto', 'loud', 'approve']) {
    const bad = settingsStore.validateAutomationSettings({ seo: { indexNow: { mode } } }, { current, by: 'test' });
    assert.equal(bad.ok, false, mode);
  }
  assert.equal(settingsStore.validateAutomationSettings({ seo: { indexNow: { paused: 'yes' } } }, { current, by: 'test' }).ok, false);
  assert.equal(settingsStore.validateAutomationSettings({ seo: { indexNow: { enabled: 'yes' } } }, { current, by: 'test' }).ok, false);
  const resumed = settingsStore.validateAutomationSettings({ seo: { indexNow: { paused: null } } }, { current: ok.value, by: 'test' });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.value.seo.indexNow.paused, null);
});

test('the switch mode reads off, paused, shadow and live, and only the exact word live sends', () => {
  assert.equal(send.indexNowSwitchMode(sw(OFF)), 'off');
  assert.equal(send.indexNowSwitchMode(sw({ ...LIVE, enabled: 'true' })), 'off');
  assert.equal(send.indexNowSwitchMode(sw(PAUSED)), 'paused');
  assert.equal(send.indexNowSwitchMode(sw(SHADOW)), 'shadow');
  assert.equal(send.indexNowSwitchMode(sw(LIVE)), 'live');
  assert.equal(send.indexNowSwitchMode(sw({ enabled: true, mode: 'LIVE', paused: null })), 'shadow');
  assert.equal(send.indexNowSwitchMode(sw({ enabled: true, mode: 'auto', paused: null })), 'shadow');
  assert.equal(send.indexNowSwitchMode(sw([])), 'off');
  assert.equal(send.indexNowSwitchMode(null), 'off');
  assert.equal(send.indexNowSwitchMode({}), 'off');
});

// --- the pinned POST fetch

const GOOD_URL = 'https://api.indexnow.org/indexnow';
const GOOD_INIT = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":1}' };

test('the pinned fetch posts to the checked address with fixed headers and returns the status', async () => {
  const transport = fakeTransport({ status: 202 });
  const post = send.createPinnedPost({ lookup: publicLookup, transport });
  const out = await post(GOOD_URL, { ...GOOD_INIT, headers: { authorization: 'Bearer nope', 'x-extra': '1', host: 'evil.example.invalid' } });
  assert.equal(out.status, 202);
  assert.equal(out.ok, true);
  assert.equal(transport.calls.length, 1);
  const { options, body } = transport.calls[0];
  assert.equal(body, '{"a":1}');
  assert.equal(options.method, 'POST');
  assert.equal(options.protocol, 'https:');
  assert.equal(options.hostname, 'api.indexnow.org');
  assert.equal(options.port, 443);
  assert.equal(options.path, '/indexnow');
  assert.equal(options.servername, 'api.indexnow.org');
  assert.equal(options.agent, false);
  assert.ok(options.signal instanceof AbortSignal);
  assert.deepEqual(Object.keys(options.headers).sort(), ['accept-encoding', 'content-length', 'content-type', 'host', 'user-agent']);
  assert.equal(options.headers.host, 'api.indexnow.org');
  assert.equal(options.headers['content-length'], 7);
  // The socket gets the checked address, never a second lookup.
  const single = await new Promise((resolve) => options.lookup('api.indexnow.org', {}, (_e, address, family) => resolve({ address, family })));
  assert.deepEqual(single, { address: PUBLIC_IP, family: 4 });
  const all = await new Promise((resolve) => options.lookup('api.indexnow.org', { all: true }, (_e, rows) => resolve(rows)));
  assert.deepEqual(all, [{ address: PUBLIC_IP, family: 4 }]);
});

test('the pinned fetch counts the body in bytes, not characters', async () => {
  const transport = fakeTransport();
  const post = send.createPinnedPost({ lookup: publicLookup, transport });
  await post(GOOD_URL, { method: 'POST', body: 'æøå' });
  assert.equal(transport.calls[0].options.headers['content-length'], 6);
});

test('the pinned fetch takes each listed search host and refuses every other host', async () => {
  for (const host of send.ALLOWED_HOSTS) {
    const transport = fakeTransport();
    const out = await send.createPinnedPost({ lookup: publicLookup, transport })(`https://${host}/indexnow`, GOOD_INIT);
    assert.equal(out.status, 200, host);
    assert.equal(transport.calls[0].options.hostname, host);
  }
  assert.deepEqual([...send.ALLOWED_HOSTS], ['api.indexnow.org', 'www.bing.com', 'yandex.com', 'search.seznam.cz']);
  const refused = [
    'https://evil.example.invalid/indexnow',
    'https://api.indexnow.org.example.invalid/indexnow',
    'https://xapi.indexnow.org/indexnow',
    'https://indexnow.org/indexnow',
    'https://bing.com/indexnow',
    'https://sub.api.indexnow.org/indexnow',
    'https://127.0.0.1/indexnow',
    'https://[::1]/indexnow',
    'https://localhost/indexnow',
  ];
  for (const url of refused) {
    const transport = fakeTransport();
    let looked = 0;
    const lookup = async () => { looked += 1; return [{ address: PUBLIC_IP, family: 4 }]; };
    await assert.rejects(send.createPinnedPost({ lookup, transport })(url, GOOD_INIT), (e) => e.code === 'host_not_allowed', url);
    assert.equal(transport.calls.length, 0, url);
    assert.equal(looked, 0, url);
  }
});

test('the pinned fetch refuses http, a port, credentials, a bad URL and a method other than POST', async () => {
  const cases = [
    ['http://api.indexnow.org/indexnow', GOOD_INIT, 'bad_url'],
    ['https://api.indexnow.org:8443/indexnow', GOOD_INIT, 'bad_url'],
    [['https://u:p', 'api.indexnow.org/indexnow'].join('@'), GOOD_INIT, 'bad_url'],
    [['https://u', 'api.indexnow.org/indexnow'].join('@'), GOOD_INIT, 'bad_url'],
    ['ftp://api.indexnow.org/indexnow', GOOD_INIT, 'bad_url'],
    ['not a url', GOOD_INIT, 'bad_url'],
    ['', GOOD_INIT, 'bad_url'],
    [GOOD_URL, { ...GOOD_INIT, method: 'GET' }, 'bad_method'],
    [GOOD_URL, { ...GOOD_INIT, method: undefined }, 'bad_method'],
    [GOOD_URL, { body: '{}' }, 'bad_method'],
  ];
  for (const [url, init, code] of cases) {
    const transport = fakeTransport();
    await assert.rejects(send.createPinnedPost({ lookup: publicLookup, transport })(url, init), (e) => e.code === code, `${url} ${init.method}`);
    assert.equal(transport.calls.length, 0, url);
  }
  const lower = fakeTransport();
  await send.createPinnedPost({ lookup: publicLookup, transport: lower })(GOOD_URL, { ...GOOD_INIT, method: 'post' });
  assert.equal(lower.calls.length, 1);
});

test('the pinned fetch refuses a missing, non-text or oversized request body', async () => {
  const transport = fakeTransport();
  const post = send.createPinnedPost({ lookup: publicLookup, transport, maxRequestBytes: 10 });
  for (const body of [undefined, null, 5, Buffer.from('x'), 'x'.repeat(11)]) {
    await assert.rejects(post(GOOD_URL, { method: 'POST', body }), (e) => e.code === 'bad_body');
  }
  assert.equal(transport.calls.length, 0);
  assert.equal((await post(GOOD_URL, { method: 'POST', body: 'x'.repeat(10) })).status, 200);
});

test('the pinned fetch refuses a host that resolves to a private or reserved address, if any one is', async () => {
  const bad = ['127.0.0.1', '10.0.0.5', '192.168.1.1', '169.254.169.254', '100.64.0.1', '::1', 'fd00::1', '::ffff:10.0.0.1', '0.0.0.0'];
  for (const address of bad) {
    const transport = fakeTransport();
    const lookup = async () => [{ address, family: address.includes(':') ? 6 : 4 }];
    await assert.rejects(send.createPinnedPost({ lookup, transport })(GOOD_URL, GOOD_INIT), (e) => e.code === 'blocked_address', address);
    assert.equal(transport.calls.length, 0, address);
  }
  const mixed = fakeTransport();
  const lookup = async () => [{ address: PUBLIC_IP, family: 4 }, { address: '10.0.0.5', family: 4 }];
  await assert.rejects(send.createPinnedPost({ lookup, transport: mixed })(GOOD_URL, GOOD_INIT), (e) => e.code === 'blocked_address');
  assert.equal(mixed.calls.length, 0);
});

test('the pinned fetch fails when the lookup fails or finds nothing', async () => {
  for (const lookup of [async () => { throw new Error('nope'); }, async () => [], async () => [null]]) {
    const transport = fakeTransport();
    await assert.rejects(send.createPinnedPost({ lookup, transport })(GOOD_URL, GOOD_INIT), (e) => e.code === 'dns_failed');
    assert.equal(transport.calls.length, 0);
  }
});

test('the pinned fetch does not follow a redirect and does not read its body', async () => {
  const transport = fakeTransport({ status: 301, location: 'https://evil.example.invalid/x', chunks: ['moved'] });
  const out = await send.createPinnedPost({ lookup: publicLookup, transport })(GOOD_URL, GOOD_INIT);
  assert.equal(out.status, 301);
  assert.equal(out.ok, false);
  assert.equal(out.redirected, true);
  assert.equal(transport.calls.length, 1);
  assert.equal(transport.calls[0].resDestroyed, true);
  assert.equal(transport.calls[0].reqDestroyed, true);
  for (const status of [302, 303, 307, 308]) {
    const again = fakeTransport({ status });
    const row = await send.createPinnedPost({ lookup: publicLookup, transport: again })(GOOD_URL, GOOD_INIT);
    assert.equal(row.redirected, true, String(status));
    assert.equal(again.calls.length, 1);
  }
  const plain = fakeTransport({ status: 200 });
  assert.equal((await send.createPinnedPost({ lookup: publicLookup, transport: plain })(GOOD_URL, GOOD_INIT)).redirected, false);
  const notFound = fakeTransport({ status: 404 });
  assert.equal((await send.createPinnedPost({ lookup: publicLookup, transport: notFound })(GOOD_URL, GOOD_INIT)).redirected, false);
});

test('the pinned fetch stops reading an answer at the size cap', async () => {
  const transport = fakeTransport({ chunks: ['a'.repeat(6), 'b'.repeat(6), 'c'.repeat(6)] });
  const out = await send.createPinnedPost({ lookup: publicLookup, transport, maxResponseBytes: 10 })(GOOD_URL, GOOD_INIT);
  assert.equal(out.status, 200);
  assert.equal(out.truncated, true);
  assert.equal(out.bytes, 10);
  assert.equal(transport.calls[0].resDestroyed, true);
  const small = fakeTransport({ chunks: ['a'.repeat(5), 'b'.repeat(5)] });
  const row = await send.createPinnedPost({ lookup: publicLookup, transport: small, maxResponseBytes: 10 })(GOOD_URL, GOOD_INIT);
  assert.equal(row.truncated, false);
  assert.equal(row.bytes, 10);
  assert.equal(small.calls[0].resDestroyed, false);
});

test('the pinned fetch gives up after the time limit and aborts the request', async () => {
  const transport = fakeTransport({ silent: true });
  const started = Date.now();
  await assert.rejects(
    send.createPinnedPost({ lookup: publicLookup, transport, timeoutMs: 30 })(GOOD_URL, GOOD_INIT),
    (e) => e.code === 'timeout',
  );
  assert.ok(Date.now() - started < 2000);
  assert.equal(transport.calls[0].options.signal.aborted, true);
  // A lookup that never answers is cut off too.
  const hung = fakeTransport();
  await assert.rejects(
    send.createPinnedPost({ lookup: () => new Promise(() => {}), transport: hung, timeoutMs: 30 })(GOOD_URL, GOOD_INIT),
    (e) => e.code === 'timeout',
  );
  assert.equal(hung.calls.length, 0);
});

test('the limits can be lowered by the caller but never raised past the fixed ceilings', async () => {
  const delays = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...rest) => { delays.push(ms); return realSetTimeout(fn, ms, ...rest); };
  try {
    await send.createPinnedPost({ lookup: publicLookup, transport: fakeTransport(), timeoutMs: 10 ** 9 })(GOOD_URL, GOOD_INIT);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  assert.ok(send.SEND_LIMITS.pinnedTimeoutMs < send.SEND_LIMITS.timeoutMs);
  assert.ok(delays.includes(send.SEND_LIMITS.pinnedTimeoutMs));
  assert.ok(!delays.some((ms) => ms > send.SEND_LIMITS.pinnedTimeoutMs));
  const big = fakeTransport({ chunks: ['a'.repeat(send.SEND_LIMITS.maxResponseBytes + 1)] });
  const out = await send.createPinnedPost({ lookup: publicLookup, transport: big, maxResponseBytes: 10 ** 9 })(GOOD_URL, GOOD_INIT);
  assert.equal(out.truncated, true);
  assert.equal(out.bytes, send.SEND_LIMITS.maxResponseBytes);
  await assert.rejects(
    send.createPinnedPost({ lookup: publicLookup, transport: fakeTransport(), maxRequestBytes: 10 ** 9 })(GOOD_URL, { method: 'POST', body: 'x'.repeat(send.SEND_LIMITS.maxRequestBytes + 1) }),
    (e) => e.code === 'bad_body',
  );
});

test('the pinned fetch connects to the first IPv4 address, else the first address', async () => {
  const pick = async (rows) => {
    const transport = fakeTransport();
    await send.createPinnedPost({ lookup: async () => rows, transport })(GOOD_URL, GOOD_INIT);
    const { options } = transport.calls[0];
    return new Promise((resolve) => options.lookup('api.indexnow.org', {}, (_e, address, family) => resolve({ address, family })));
  };
  const v6a = { address: '2606:4700:4700::1111', family: 6 };
  const v6b = { address: '2606:4700:4700::1001', family: 6 };
  const v4a = { address: '93.184.216.34', family: 4 };
  const v4b = { address: '93.184.216.35', family: 4 };
  assert.deepEqual(await pick([v6a, v4a]), { address: v4a.address, family: 4 });
  assert.deepEqual(await pick([v4a, v6a]), { address: v4a.address, family: 4 });
  assert.deepEqual(await pick([v6a, v4a, v4b]), { address: v4a.address, family: 4 });
  assert.deepEqual(await pick([v6a, v6b]), { address: v6a.address, family: 6 });
  // A row with no family is read from the address.
  assert.deepEqual(await pick([v6a, { address: '93.184.216.36' }]), { address: '93.184.216.36', family: 4 });
  // A blocked address anywhere in the answer still refuses the whole host.
  await assert.rejects(
    send.createPinnedPost({ lookup: async () => [v6a, v4a, { address: '10.0.0.5', family: 4 }], transport: fakeTransport() })(GOOD_URL, GOOD_INIT),
    (e) => e.code === 'blocked_address',
  );
});

test('the pinned fetch leaves TLS checks at their defaults and names the host for them', async () => {
  for (const host of send.ALLOWED_HOSTS) {
    const transport = fakeTransport();
    await send.createPinnedPost({ lookup: publicLookup, transport })(`https://${host}/indexnow`, GOOD_INIT);
    const { options } = transport.calls[0];
    assert.equal(options.servername, host);
    assert.equal(options.hostname, host);
    for (const name of ['rejectUnauthorized', 'checkServerIdentity', 'ca', 'secureContext', 'minVersion', 'ciphers']) {
      assert.equal(Object.hasOwn(options, name), false, `${host} ${name}`);
    }
    assert.equal(options.agent, false);
  }
});

test('a connection that drops after a 2xx status line is not an ok answer', async () => {
  const transport = fakeTransport({ status: 200, chunks: ['par'], drop: true });
  await assert.rejects(
    send.createPinnedPost({ lookup: publicLookup, transport })(GOOD_URL, GOOD_INIT),
    (e) => e.code === 'network',
  );
  // Through the submit function it is a failed call, not a success, and it is not kept in the history.
  const store = recordingStore();
  const out = await submit({ settings: sw(LIVE), safeMode: false, store, transport: fakeTransport({ status: 202, drop: true }), lookup: publicLookup });
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'network');
  assert.equal(store.docs.alpha.indexNow.history ?? undefined, undefined);
  assert.equal(store.docs.alpha.indexNow.last.ok, false);
});

test('a complete answer that ends and then closes is ok once', async () => {
  const transport = fakeTransport({ status: 200, chunks: ['{}'] });
  const out = await send.createPinnedPost({ lookup: publicLookup, transport })(GOOD_URL, GOOD_INIT);
  assert.equal(out.ok, true);
  assert.equal(out.bytes, 2);
});

test('an error on the answer after the status line is a failure', async () => {
  const transport = (_options, onResponse) => {
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = () => setImmediate(() => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.headers = {};
      res.destroy = () => {};
      onResponse(res);
      res.emit('error', new Error('reset'));
    });
    return req;
  };
  await assert.rejects(send.createPinnedPost({ lookup: publicLookup, transport })(GOOD_URL, GOOD_INIT), (e) => e.code === 'network');
});

test('the pinned fetch reports a request error as a network failure', async () => {
  const transport = (_options, _cb) => {
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = () => setImmediate(() => req.emit('error', Object.assign(new Error('boom /secret/path'), { code: 'ECONNRESET' })));
    return req;
  };
  await assert.rejects(
    send.createPinnedPost({ lookup: publicLookup, transport })(GOOD_URL, GOOD_INIT),
    (e) => e.code === 'network' && !/secret/.test(e.message),
  );
});

// --- submit: switch, safe mode, shadow, live

async function submit(extra = {}) {
  return send.submitIndexNow({ site: alphaSite(), siteKey: 'alpha', key: KEY, now: NOW, state: new Map(), ...extra });
}

test('safe mode sends nothing and records nothing, in every switch state', async () => {
  for (const node of [SHADOW, LIVE]) {
    const fetchFn = fetchStub();
    const store = recordingStore();
    const out = await submit({ settings: sw(node), safeMode: true, fetchFn, store });
    assert.deepEqual(out, { ok: false, mode: 'off', reason: 'safe-mode', sent: 0 });
    assert.equal(fetchFn.calls.length, 0);
    assert.deepEqual(store.calls, []);
  }
});

test('with no safeMode argument the function asks the hub, and sends nothing in safe mode', async () => {
  safeMode.installSafeMode({ env: { HUB_SAFE_MODE: '1' }, dataDir, log: null, egress: false });
  try {
    const fetchFn = fetchStub();
    const out = await submit({ settings: sw(LIVE), fetchFn, store: recordingStore() });
    assert.equal(out.reason, 'safe-mode');
    assert.equal(fetchFn.calls.length, 0);
  } finally {
    safeMode.resetSafeModeForTests();
  }
});

test('an off or paused switch sends nothing and records nothing', async () => {
  for (const [node, reason] of [[OFF, 'off'], [PAUSED, 'paused'], [{ ...LIVE, enabled: false }, 'off']]) {
    const fetchFn = fetchStub();
    const store = recordingStore();
    const out = await submit({ settings: sw(node), safeMode: false, fetchFn, store });
    assert.deepEqual(out, { ok: false, mode: reason, reason, sent: 0 });
    assert.equal(fetchFn.calls.length, 0);
    assert.deepEqual(store.calls, []);
  }
  const none = await submit({ settings: null, safeMode: false, fetchFn: fetchStub() });
  assert.equal(none.reason, 'off');
});

test('shadow records what would be sent and makes no call, not even a lookup', async () => {
  const fetchFn = fetchStub();
  const store = recordingStore();
  let looked = 0;
  const transport = fakeTransport();
  const out = await submit({
    settings: sw(SHADOW),
    safeMode: false,
    fetchFn,
    store,
    lookup: async () => { looked += 1; return []; },
    transport,
    urls: ['https://www.example.invalid/a', 'https://www.example.invalid/a', 'https://other.example.invalid/b', 'http://www.example.invalid/c'],
  });
  assert.deepEqual(out, { ok: true, mode: 'shadow', sent: 0, wouldSend: 1, dropped: 3, recorded: true });
  assert.equal(fetchFn.calls.length, 0);
  assert.equal(transport.calls.length, 0);
  assert.equal(looked, 0);
  const entry = store.docs.alpha.indexNow.last;
  assert.deepEqual(entry, {
    at: '2026-12-09T08:00:00.000Z',
    mode: 'shadow',
    host: 'www.example.invalid',
    keyPresent: true,
    wouldSend: 1,
    dropped: 3,
    urls: ['https://www.example.invalid/a'],
  });
  assert.equal(JSON.stringify(store.docs).includes('"key"'), false);
  // The record carries no key value and no key file address, and the answer does not either.
  assert.equal(JSON.stringify(store.docs).includes(KEY), false);
  assert.equal(JSON.stringify(out).includes(KEY), false);
});

test('shadow without a pinned-fetch stub still never reaches a transport', async () => {
  const transport = fakeTransport();
  const out = await submit({ settings: sw(SHADOW), safeMode: false, store: recordingStore(), transport, lookup: publicLookup });
  assert.equal(out.mode, 'shadow');
  assert.equal(transport.calls.length, 0);
});

test('an unknown mode word is held as shadow and sends nothing', async () => {
  const fetchFn = fetchStub();
  const out = await submit({ settings: sw({ enabled: true, mode: 'auto', paused: null }), safeMode: false, fetchFn, store: recordingStore() });
  assert.equal(out.mode, 'shadow');
  assert.equal(fetchFn.calls.length, 0);
});

test('shadow keeps the last ten entries and the stored key', async () => {
  const store = recordingStore({ alpha: { siteKey: 'alpha', indexNow: { key: KEY, history: Array.from({ length: 12 }, (_v, i) => ({ n: i })) } } });
  await submit({ settings: sw(SHADOW), safeMode: false, store, key: '' });
  const doc = store.docs.alpha.indexNow;
  assert.equal(doc.key, KEY);
  assert.equal(doc.history.length, 10);
  assert.equal(doc.history.at(-1).mode, 'shadow');
  assert.equal(doc.history[0].n, 3);
  assert.deepEqual(doc.last, doc.history.at(-1));
});

test('shadow caps the recorded sample at exactly five urls', async () => {
  for (const [count, kept] of [[4, 4], [5, 5], [6, 5], [30, 5]]) {
    const urls = Array.from({ length: count }, (_v, i) => `https://www.example.invalid/p${i}`);
    const store = recordingStore();
    const out = await submit({ settings: sw(SHADOW), safeMode: false, store, urls });
    assert.equal(out.wouldSend, count);
    const sample = store.docs.alpha.indexNow.last.urls;
    assert.equal(sample.length, kept, `count ${count}`);
    assert.deepEqual(sample, urls.slice(0, kept));
  }
});

test('shadow cuts each recorded url at exactly two hundred characters', async () => {
  const base = 'https://www.example.invalid/';
  const make = (total) => `${base}${'a'.repeat(total - base.length)}`;
  const urls = [make(199), make(200), make(201), make(2000)];
  const store = recordingStore();
  const out = await submit({ settings: sw(SHADOW), safeMode: false, store, urls });
  assert.equal(out.wouldSend, 4);
  const sample = store.docs.alpha.indexNow.last.urls;
  assert.deepEqual(sample.map((row) => row.length), [199, 200, 200, 200]);
  assert.equal(sample[2], make(201).slice(0, 200));
});

test('a full shadow record stays small: at most ten entries of five short urls', async () => {
  const store = recordingStore();
  const base = 'https://www.example.invalid/';
  const urls = Array.from({ length: 50 }, (_v, i) => `${base}${String(i).padStart(3, '0')}${'x'.repeat(1900)}`);
  for (let i = 0; i < 12; i += 1) await submit({ settings: sw(SHADOW), safeMode: false, store, urls });
  const doc = store.docs.alpha.indexNow;
  assert.equal(doc.history.length, 10);
  assert.ok(JSON.stringify(doc).length < 14_000);
});

test('live makes one call to the default endpoint with the site host in the body only', async () => {
  const fetchFn = fetchStub(200);
  const store = recordingStore();
  const out = await submit({ settings: sw(LIVE), safeMode: false, fetchFn, store, urls: ['https://www.example.invalid/a'] });
  assert.equal(out.ok, true);
  assert.equal(out.mode, 'live');
  assert.equal(out.status, 200);
  assert.equal(out.sent, 1);
  assert.equal(out.recorded, true);
  assert.equal(fetchFn.calls.length, 1);
  assert.equal(fetchFn.calls[0].url, 'https://api.indexnow.org/indexnow');
  assert.equal(fetchFn.calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(fetchFn.calls[0].init.body), {
    host: 'www.example.invalid',
    key: KEY,
    keyLocation: `https://www.example.invalid/${KEY}.txt`,
    urlList: ['https://www.example.invalid/a'],
  });
  assert.deepEqual(store.docs.alpha.indexNow.last, {
    at: '2026-12-09T08:00:00.000Z', mode: 'live', host: 'www.example.invalid', ok: true, status: 200, sent: 1, dropped: 0, reason: null,
  });
});

test('live goes through the pinned fetch by default, to a listed host', async () => {
  const transport = fakeTransport({ status: 200 });
  const out = await submit({ settings: sw(LIVE), safeMode: false, store: recordingStore(), transport, lookup: publicLookup });
  assert.equal(out.ok, true);
  assert.equal(transport.calls.length, 1);
  assert.equal(transport.calls[0].options.hostname, 'api.indexnow.org');
  assert.equal(JSON.parse(transport.calls[0].body).host, 'www.example.invalid');
});

test('live with a private lookup answer fails as a network error and records it', async () => {
  const transport = fakeTransport();
  const store = recordingStore();
  const out = await submit({ settings: sw(LIVE), safeMode: false, store, transport, lookup: async () => [{ address: '10.0.0.5', family: 4 }] });
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'blocked_address');
  assert.equal(transport.calls.length, 0);
  assert.equal(store.docs.alpha.indexNow.last.ok, false);
  assert.equal(store.docs.alpha.indexNow.last.reason, 'blocked_address');
});

test('the reason keeps the code the pinned fetch raised, and a plain failure stays network', async () => {
  const cases = [
    [async () => { throw new Error('x'); }, 'dns_failed'],
    [async () => [], 'dns_failed'],
    [async () => [{ address: '127.0.0.1', family: 4 }], 'blocked_address'],
  ];
  for (const [lookup, reason] of cases) {
    const out = await submit({ settings: sw(LIVE), safeMode: false, store: recordingStore(), transport: fakeTransport(), lookup });
    assert.equal(out.reason, reason);
    assert.equal(out.ok, false);
  }
  const refused = await submit({ settings: sw(LIVE), safeMode: false, store: recordingStore(), transport: fakeTransport({ status: 202, drop: true }), lookup: publicLookup });
  assert.equal(refused.reason, 'network');
});

test('a fetch that fails with a code not on the list shows as network', async () => {
  const fetchFn = async () => { throw Object.assign(new Error('x'), { code: 'EWHATEVER' }); };
  const out = await submit({ settings: sw(LIVE), safeMode: false, store: recordingStore(), fetchFn });
  assert.equal(out.reason, 'network');
  for (const code of ['host_not_allowed', 'timeout', 'blocked_address', 'dns_failed']) {
    const named = async () => { throw Object.assign(new Error('x'), { code }); };
    const named2 = await submit({ settings: sw(LIVE), safeMode: false, store: recordingStore(), fetchFn: named });
    assert.equal(named2.reason, code);
  }
});

test('a refused status is recorded with its reason', async () => {
  const store = recordingStore();
  const out = await submit({ settings: sw(LIVE), safeMode: false, store, fetchFn: fetchStub(403) });
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'key_rejected');
  assert.equal(store.docs.alpha.indexNow.last.status, 403);
});

test('without urls the home page is submitted, and urls of another host are dropped', async () => {
  const home = fetchStub();
  await submit({ settings: sw(LIVE), safeMode: false, fetchFn: home, store: recordingStore() });
  assert.deepEqual(JSON.parse(home.calls[0].init.body).urlList, ['https://www.example.invalid/']);
  const only = fetchStub();
  const out = await submit({ settings: sw(LIVE), safeMode: false, fetchFn: only, store: recordingStore(), urls: ['https://elsewhere.example.invalid/a'] });
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'no_urls');
  assert.equal(only.calls.length, 0);
});

test('a site without a public host, and a bad or missing key, send nothing', async () => {
  const fetchFn = fetchStub();
  const store = recordingStore();
  const noHost = await submit({ settings: sw(LIVE), safeMode: false, fetchFn, store, site: { site_key: 'alpha' } });
  assert.equal(noHost.ok, false);
  assert.equal(noHost.reason, 'no-host');
  for (const key of ['', 'short', 'has space!!', 12345678, null]) {
    const out = await submit({ settings: sw(LIVE), safeMode: false, fetchFn, store, key });
    assert.equal(out.ok, false, String(key));
    assert.equal(out.reason, 'no-key', String(key));
  }
  assert.equal(fetchFn.calls.length, 0);
  assert.deepEqual(store.calls.filter((row) => row.startsWith('write')), []);
});

test('the key can come from the stored document', async () => {
  const fetchFn = fetchStub();
  const store = recordingStore({ alpha: { siteKey: 'alpha', indexNow: { key: KEY } } });
  const out = await submit({ settings: sw(LIVE), safeMode: false, fetchFn, store, key: undefined });
  assert.equal(out.ok, true);
  assert.equal(JSON.parse(fetchFn.calls[0].init.body).key, KEY);
  assert.equal(store.docs.alpha.indexNow.key, KEY);
});

test('a store that fails does not fail the call, and says it did not record', async () => {
  const store = { readSite: () => ({ siteKey: 'alpha' }), async updateSite() { throw new Error('disk /secret/place'); } };
  const out = await submit({ settings: sw(LIVE), safeMode: false, fetchFn: fetchStub(), store });
  assert.equal(out.ok, true);
  assert.equal(out.recorded, false);
});

// --- only a live site is pinged

const NOT_LIVE_CASES = [
  ['a test site', { site: alphaSite({ isTest: true }) }],
  ['a site in development', { site: alphaSite({ deliveryPhase: 'development' }) }],
  ['a site whose hub services are off', { site: alphaSite({ hubServicesActive: false }) }],
  ['a site with a lifecycle stop', { store: recordingStore({ alpha: { siteKey: 'alpha', stopped: { 'seo.liveAudit': true } } }) }],
  ['a site whose stop file cannot be read', { store: { readSite() { throw new Error('disk'); }, async updateSite() { throw new Error('disk'); } } }],
  ['a site that carries the stop itself', { site: alphaSite({ stopped: { seo: true } }) }],
];

test('a site that is not live is not pinged, in live and in shadow mode', async () => {
  for (const [label, extra] of NOT_LIVE_CASES) {
    for (const node of [LIVE, SHADOW]) {
      const fetchFn = fetchStub();
      const store = extra.store || recordingStore();
      const out = await submit({ settings: sw(node), safeMode: false, fetchFn, ...extra, store });
      assert.deepEqual(out, { ok: false, mode: node.mode, reason: 'not-live', sent: 0 }, `${label} ${node.mode}`);
      assert.equal(fetchFn.calls.length, 0, `${label} ${node.mode}`);
      if (store.writes) assert.deepEqual(store.writes(), [], `${label} ${node.mode}`);
    }
  }
});

test('a stop on an unrelated feature does not hold a live site', async () => {
  const store = recordingStore({ alpha: { siteKey: 'alpha', stopped: { 'seo.keywords': true } } });
  const fetchFn = fetchStub();
  const out = await submit({ settings: sw(LIVE), safeMode: false, fetchFn, store });
  assert.equal(out.ok, true);
  assert.equal(fetchFn.calls.length, 1);
});

test('the staff route refuses a site that is not live and sends and records nothing', async () => {
  for (const node of [LIVE, SHADOW]) {
    for (const site of [alphaSite({ isTest: true }), alphaSite({ deliveryPhase: 'development' }), alphaSite({ hubServicesActive: false })]) {
      const fetchFn = fetchStub();
      await withApp({ settings: state(node), fetchFn, getSiteByKey: () => site }, async (ctx) => {
        const res = await ctx.call(BODY);
        assert.equal(res.status, 200);
        assert.equal(res.data.ok, false);
        assert.equal(res.data.reason, 'not-live');
        assert.equal(fetchFn.calls.length, 0);
        assert.deepEqual(ctx.store.writes(), []);
      });
    }
  }
});

test('a timeout in the pinned fetch is reported as a timeout, not as network', async () => {
  const realSetTimeout = globalThis.setTimeout;
  // Shorten the two limits and keep their order: the pinned fetch gives up before the ping does.
  globalThis.setTimeout = (fn, ms, ...rest) => {
    const shortened = ms === send.SEND_LIMITS.pinnedTimeoutMs ? 5 : ms === send.SEND_LIMITS.timeoutMs ? 60 : ms;
    return realSetTimeout(fn, shortened, ...rest);
  };
  try {
    const out = await submit({ settings: sw(LIVE), safeMode: false, store: recordingStore(), lookup: publicLookup, transport: fakeTransport({ silent: true }) });
    assert.equal(out.ok, false);
    assert.equal(out.reason, 'timeout');
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test('a second call for the same host inside a minute is held back', async () => {
  const fetchFn = fetchStub();
  const stateMap = new Map();
  const first = await submit({ settings: sw(LIVE), safeMode: false, fetchFn, store: recordingStore(), state: stateMap });
  const second = await submit({ settings: sw(LIVE), safeMode: false, fetchFn, store: recordingStore(), state: stateMap });
  assert.equal(first.ok, true);
  assert.equal(second.reason, 'throttled');
  assert.equal(fetchFn.calls.length, 1);
});

test('the hold-back lasts exactly sixty seconds', async () => {
  const fetchFn = fetchStub();
  const stateMap = new Map();
  const at = (ms) => submit({ settings: sw(LIVE), safeMode: false, fetchFn, store: recordingStore(), state: stateMap, now: NOW + ms });
  assert.equal((await at(0)).ok, true);
  assert.equal((await at(59_999)).reason, 'throttled');
  assert.equal(fetchFn.calls.length, 1);
  assert.equal((await at(60_000)).ok, true);
  assert.equal(fetchFn.calls.length, 2);
});

test('only calls that got an answer enter the history; a held-back or failed call shows in last alone', async () => {
  const store = recordingStore();
  const stateMap = new Map();
  const live = (extra = {}) => submit({ settings: sw(LIVE), safeMode: false, store, state: stateMap, ...extra });
  await live({ fetchFn: fetchStub(200) });
  const real = store.docs.alpha.indexNow.history.slice();
  assert.equal(real.length, 1);
  // Held back: no new history entry, `last` shows it.
  const held = await live({ fetchFn: fetchStub(200) });
  assert.equal(held.reason, 'throttled');
  assert.equal(held.recorded, true);
  assert.deepEqual(store.docs.alpha.indexNow.history, real);
  assert.equal(store.docs.alpha.indexNow.last.reason, 'throttled');
  assert.equal(store.docs.alpha.indexNow.last.sent, 0);
  // Failed before an answer: same.
  const failed = await live({ state: new Map(), transport: fakeTransport(), lookup: async () => { throw new Error('x'); } });
  assert.equal(failed.reason, 'dns_failed');
  assert.deepEqual(store.docs.alpha.indexNow.history, real);
  assert.equal(store.docs.alpha.indexNow.last.reason, 'dns_failed');
  // A refused status did get an answer, so it is kept.
  await live({ state: new Map(), fetchFn: fetchStub(403) });
  assert.equal(store.docs.alpha.indexNow.history.length, 2);
  assert.deepEqual(store.docs.alpha.indexNow.history.at(-1), store.docs.alpha.indexNow.last);
});

test('repeated held-back calls do not push real results out of a full history', async () => {
  const history = Array.from({ length: 10 }, (_v, i) => ({ n: i }));
  const store = recordingStore({ alpha: { siteKey: 'alpha', indexNow: { history } } });
  const stateMap = new Map([['www.example.invalid', NOW]]);
  for (let i = 0; i < 5; i += 1) {
    const out = await submit({ settings: sw(LIVE), safeMode: false, store, state: stateMap, fetchFn: fetchStub() });
    assert.equal(out.reason, 'throttled');
  }
  assert.deepEqual(store.docs.alpha.indexNow.history, history);
});

test('the live record carries no key value and the answer does not echo it', async () => {
  const store = recordingStore();
  const out = await submit({ settings: sw(LIVE), safeMode: false, store, fetchFn: fetchStub() });
  assert.equal(JSON.stringify(store.docs).includes(KEY), false);
  assert.equal(JSON.stringify(out).includes(KEY), false);
});

// --- the route

test('a caller who is not signed in gets 401, whether the switch is on or off', async () => {
  for (const node of [OFF, LIVE]) {
    const fetchFn = fetchStub();
    await withApp({ settings: state(node), fetchFn }, async (ctx) => {
      const out = await ctx.call(BODY, { admin: false });
      assert.equal(out.status, 401);
      assert.equal(fetchFn.calls.length, 0);
    });
  }
  await withApp({ settings: state(LIVE), adminAuth: false }, async (ctx) => {
    assert.equal((await ctx.call(BODY)).status, 401);
  });
});

test('off or paused answers 404 disabled and touches nothing', async () => {
  for (const node of [OFF, PAUSED, undefined]) {
    const fetchFn = fetchStub();
    const store = recordingStore();
    await withApp({ settings: state(node), fetchFn, store }, async (ctx) => {
      const out = await ctx.call(BODY);
      assert.equal(out.status, 404);
      assert.deepEqual(out.data, { code: 'disabled' });
      assert.equal(fetchFn.calls.length, 0);
      assert.deepEqual(store.calls, []);
    });
  }
});

test('the route checks the body: a missing key is 400, an unknown site is 404, bad urls are 400', async () => {
  const fetchFn = fetchStub();
  await withApp({ settings: state(LIVE), fetchFn }, async (ctx) => {
    assert.equal((await ctx.call({})).status, 400);
    assert.equal((await ctx.call({ siteKey: 'bad key!' })).status, 400);
    assert.equal((await ctx.call({ siteKey: 5 })).status, 400);
    const unknown = await ctx.call({ siteKey: 'nobody', key: KEY });
    assert.equal(unknown.status, 404);
    assert.deepEqual(unknown.data, { code: 'unknown-site' });
    assert.equal((await ctx.call({ ...BODY, urls: 'https://www.example.invalid/' })).status, 400);
    assert.equal((await ctx.call({ ...BODY, urls: [5] })).status, 400);
    assert.equal(fetchFn.calls.length, 0);
  });
});

test('in safe mode the route sends nothing and records nothing', async () => {
  safeMode.installSafeMode({ env: { HUB_SAFE_MODE: '1' }, dataDir, log: null, egress: false });
  try {
    for (const node of [SHADOW, LIVE]) {
      const fetchFn = fetchStub();
      const store = recordingStore();
      const transport = fakeTransport();
      await withApp({ settings: state(node), fetchFn, store, transport, lookup: publicLookup }, async (ctx) => {
        const out = await ctx.call(BODY);
        assert.equal(out.status, 200);
        assert.deepEqual(out.data, { ok: false, reason: 'safe-mode' });
        assert.equal(out.cache, 'no-store');
        assert.equal(fetchFn.calls.length, 0);
        assert.equal(transport.calls.length, 0);
        assert.deepEqual(store.calls, []);
      });
    }
    assert.equal(safeMode.isSafeModeActive(), true);
  } finally {
    safeMode.resetSafeModeForTests();
  }
});

test('the route in shadow records and sends nothing', async () => {
  const fetchFn = fetchStub();
  const store = recordingStore();
  const transport = fakeTransport();
  await withApp({ settings: state(SHADOW), fetchFn, store, transport, lookup: publicLookup }, async (ctx) => {
    const out = await ctx.call({ ...BODY, urls: ['https://www.example.invalid/a'] });
    assert.equal(out.status, 200);
    assert.equal(out.cache, 'no-store');
    assert.deepEqual(out.data, { ok: true, mode: 'shadow', sent: 0, wouldSend: 1, dropped: 0, recorded: true });
    assert.equal(fetchFn.calls.length, 0);
    assert.equal(transport.calls.length, 0);
    assert.deepEqual(store.writes(), ['write:alpha']);
  });
});

test('the route in live sends once, and the body can not name a host or an endpoint', async () => {
  const fetchFn = fetchStub(200);
  const store = recordingStore();
  await withApp({ settings: state(LIVE), fetchFn, store }, async (ctx) => {
    const out = await ctx.call({
      ...BODY,
      host: 'evil.example.invalid',
      endpoint: 'https://evil.example.invalid/x',
      canonicalHost: 'evil.example.invalid',
      urls: ['https://www.example.invalid/a', 'https://evil.example.invalid/b'],
    });
    assert.equal(out.status, 200);
    assert.equal(out.data.ok, true);
    assert.equal(out.data.mode, 'live');
    assert.equal(out.data.sent, 1);
    assert.equal(out.data.dropped, 1);
    assert.equal(fetchFn.calls.length, 1);
    assert.equal(fetchFn.calls[0].url, 'https://api.indexnow.org/indexnow');
    const sent = JSON.parse(fetchFn.calls[0].init.body);
    assert.equal(sent.host, 'www.example.invalid');
    assert.deepEqual(sent.urlList, ['https://www.example.invalid/a']);
    assert.ok(!fetchFn.calls[0].init.body.includes('evil'));
    const again = await ctx.call(BODY);
    assert.equal(again.data.reason, 'throttled');
    assert.equal(fetchFn.calls.length, 1);
  });
});

test('an old alias stores under the current key of the site', async () => {
  const store = recordingStore();
  await withApp({ settings: state(SHADOW), store }, async (ctx) => {
    const out = await ctx.call({ siteKey: 'alpha-old', key: KEY });
    assert.equal(out.status, 200);
    assert.deepEqual(store.writes(), ['write:alpha']);
  });
});

test('a failing lookup of the site is a 500 with no detail', async () => {
  await withApp({ settings: state(LIVE), getSiteByKey: () => { throw new Error('disk /secret/place'); } }, async (ctx) => {
    const out = await ctx.call(BODY);
    assert.equal(out.status, 500);
    assert.deepEqual(out.data, { message: 'Could not send the index ping.' });
  });
});

test('the route runs nothing at import and has no timer', () => {
  const route = readFileSync(fileURLToPath(new URL('../lib/routes/seo-indexnow-routes.js', import.meta.url)), 'utf8');
  assert.doesNotMatch(route, /\bfetch\s*\(|setInterval|setTimeout|https\.request|sendMail/);
  const sender = readFileSync(fileURLToPath(new URL('../lib/seo-ops/indexnow-send.js', import.meta.url)), 'utf8');
  assert.doesNotMatch(sender, /setInterval|\bfetch\s*\(|redirect:\s*['"]follow|maxRedirects/);
  assert.doesNotMatch(sender, /process\.env/);
});
