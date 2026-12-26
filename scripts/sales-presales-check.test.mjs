// Staff presales check: route order (401, 403), refuse fallback, safe mode, rate limit,
// bad address, result passthrough with a stubbed fetch, and the sales card. No network.
// node --test scripts/sales-presales-check.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import * as routes from '../lib/routes/sales-presales-check-routes.js';
import * as check from '../lib/sales-presales-check.js';
import * as optionalRoutes from '../lib/routes/optional-routes.js';
import { SafeFetchError } from '../lib/seo-ops/safe-fetch.js';
import { installSafeMode, resetSafeModeForTests } from '../lib/safe-mode.js';

const root = fileURLToPath(new URL('..', import.meta.url));

const ROUTE = '/api/admin/sales/presales-check';
const HOME = 'https://example.com/';

const PAGE = `<!doctype html><html lang="nb"><head><title>Nordlys Verksted lager lamper av tre</title>
<meta name="description" content="Vi lager lamper av tre og messing til stua og kjøkkenet. Hver lampe settes sammen for hånd, og lyset blir mykt om kvelden.">
<meta name="viewport" content="width=device-width, initial-scale=1"><link rel="canonical" href="${HOME}">
<script type="application/ld+json">{"@type":"WebSite"}</script></head><body><h1>Lamper</h1>
<p>Vi lager lamper av tre og messing. Det er lamper som ikke skal ligne hverandre, eller også denne gangen uten å jage trender. Når lyset blir mykt fordi kvelden kommer, ser hele rommet roligere ut.</p></body></html>`;

function answer(url, status, body, headers = {}) {
  return { ok: status >= 200 && status < 300, status, url, headers, text: () => body };
}

/** A stub for safeFetch: serves a small site and counts the calls. */
function stubFetch(overrides = {}) {
  const calls = [];
  const impl = async (url, options) => {
    calls.push({ url, options });
    const path = new URL(url).pathname;
    if (overrides[path] instanceof Error) throw overrides[path];
    if (overrides[path]) return overrides[path](url);
    if (path === '/robots.txt') return answer(url, 200, 'User-agent: *\nAllow: /\nSitemap: https://example.com/sitemap.xml\n');
    if (path === '/sitemap.xml') return answer(url, 200, '<?xml version="1.0"?><urlset></urlset>');
    return answer(url, 200, PAGE);
  };
  return { impl, calls };
}

function staff(user) {
  return (req, res, next) => {
    if (!user) return res.status(401).json({ message: 'Unauthorized' });
    req.salesUser = user;
    return next();
  };
}

async function boot(deps) {
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  routes.register(app, deps);
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function post(base, body) {
  return fetch(`${base}${ROUTE}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

// The admin user the hub's staff check sets: an account key and a username, no id and no e-mail.
const admin = { accountKey: 'admin:alice', isAdmin: true, role: 'admin', username: 'alice' };

test('401 for anonymous and 403 for other staff, before any fetch', async () => {
  const { impl, calls } = stubFetch();
  const shared = { fetchImpl: impl, safeMode: false };
  const anonymous = await boot({ ...shared, salesAuth: staff(null) });
  const seller = await boot({ ...shared, salesAuth: staff({ accountKey: 'sales:sam', role: 'sales', isAdmin: false, username: 'sam' }) });
  try {
    assert.equal((await post(anonymous.base, { url: HOME })).status, 401);
    const res = await post(seller.base, { url: HOME });
    assert.equal(res.status, 403);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(calls.length, 0);
  } finally {
    await anonymous.close();
    await seller.close();
  }
});

test('without a staff check the route refuses with 401 and fetches nothing', async () => {
  const { impl, calls } = stubFetch();
  for (const deps of [{}, { salesAuth: 'not-a-function' }]) {
    const app = await boot({ ...deps, fetchImpl: impl, safeMode: false });
    try {
      const res = await post(app.base, { url: HOME });
      assert.equal(res.status, 401);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await res.json(), { message: 'Unauthorized' });
      assert.equal(calls.length, 0);
    } finally {
      await app.close();
    }
  }
});

test('safe mode answers without fetching', async () => {
  const { impl, calls } = stubFetch();
  const app = await boot({ salesAuth: staff(admin), fetchImpl: impl, safeMode: true });
  try {
    const res = await post(app.base, { url: HOME });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: false, reason: 'safe-mode' });
    assert.equal(calls.length, 0);
  } finally {
    await app.close();
  }
});

test('the production safe mode check answers without fetching when the route is given no safeMode setting', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'presales-safe-mode-'));
  const { impl, calls } = stubFetch();
  installSafeMode({ env: { HUB_SAFE_MODE: '1' }, dataDir, log: null, egress: false });
  const app = await boot({ salesAuth: staff(admin), fetchImpl: impl });
  try {
    const res = await post(app.base, { url: HOME });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: false, reason: 'safe-mode' });
    assert.equal(calls.length, 0);
  } finally {
    resetSafeModeForTests();
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('bad addresses answer 400 and fetch nothing', async () => {
  const { impl, calls } = stubFetch();
  const app = await boot({ salesAuth: staff(admin), fetchImpl: impl, safeMode: false });
  try {
    for (const url of [undefined, '', '   ', 42, 'ftp://example.com', 'javascript:alert(1)', 'https://user:pw@example.com/',
      'https://example.com:8080/', 'localhost', 'https://exa mple.com', `https://example.com/${'a'.repeat(2100)}`]) {
      const res = await post(app.base, { url });
      assert.equal(res.status, 400, String(url).slice(0, 40));
    }
    assert.equal((await fetch(`${app.base}${ROUTE}`, { method: 'POST' })).status, 400);
    assert.equal(calls.length, 0);
  } finally {
    await app.close();
  }
});

test('normalizeProspectUrl adds https to a bare host and drops the fragment', () => {
  assert.equal(check.normalizeProspectUrl('www.example.com'), 'https://www.example.com/');
  assert.equal(check.normalizeProspectUrl(' http://example.com/a#x '), 'http://example.com/a');
  assert.equal(check.normalizeProspectUrl('https://example.com:443/'), 'https://example.com/');
  assert.equal(check.normalizeProspectUrl('file:///etc/passwd'), null);
});

test('a result passes through: pages are fetched through the injected fetch, robots and sitemap included', async () => {
  const { impl, calls } = stubFetch();
  const app = await boot({ salesAuth: staff(admin), fetchImpl: impl, safeMode: false });
  try {
    const res = await post(app.base, { url: 'example.com' });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(body.ok, true);
    assert.equal(body.url, HOME);
    assert.deepEqual(body.findings, []);
    assert.equal(body.score, 100);
    assert.equal(body.grade, 'A');
    assert.equal(body.graded, true);
    assert.deepEqual(body.topIssues, []);
    assert.deepEqual(calls.map((c) => new URL(c.url).pathname).sort(), ['/', '/robots.txt', '/sitemap.xml']);
    const home = calls.find((c) => new URL(c.url).pathname === '/');
    assert.equal(home.options.respectRobots, true);
    assert.equal(home.options.maxBytes, 2 * 1024 * 1024);
    assert.equal(home.options.timeoutMs, 10_000);
  } finally {
    await app.close();
  }
});

test('findings and a score come back for a weak site', async () => {
  const weak = stubFetch({
    '/': (url) => answer(url, 200, '<html><head></head><body><p>Hei</p></body></html>'),
    '/robots.txt': (url) => answer(url, 404, ''),
    '/sitemap.xml': (url) => answer(url, 404, ''),
  });
  const app = await boot({ salesAuth: staff(admin), fetchImpl: weak.impl, safeMode: false });
  try {
    const body = await (await post(app.base, { url: HOME })).json();
    const codes = body.findings.map((f) => f.code);
    for (const code of ['title-missing', 'h1-missing', 'sitemap-missing', 'robots-missing']) assert.ok(codes.includes(code), code);
    assert.ok(body.score < 100);
    assert.ok(body.topIssues.length > 0 && body.topIssues.length <= 5);
    assert.equal(body.topIssues[0].severity, 'high');
    assert.ok(typeof body.findings[0].textNb === 'string' && body.findings[0].textNb.length > 0);
  } finally {
    await app.close();
  }
});

test('a refused or failed fetch of the start page gives an ungraded result, not an error', async () => {
  const refused = stubFetch({ '/': new SafeFetchError('blocked-address', 'Blocked.') });
  const app = await boot({ salesAuth: staff(admin), fetchImpl: refused.impl, safeMode: false });
  try {
    const res = await post(app.base, { url: HOME });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.graded, false);
    assert.equal(body.grade, 'D');
    assert.equal(body.score, 0);
    assert.equal(body.reason, 'blocked-address');
    assert.ok(body.findings.some((f) => f.code === 'page-unreachable'));
  } finally {
    await app.close();
  }
});

test('http without a redirect to https is reported', async () => {
  const plain = stubFetch();
  const app = await boot({ salesAuth: staff(admin), fetchImpl: plain.impl, safeMode: false });
  try {
    const body = await (await post(app.base, { url: 'http://example.com/' })).json();
    assert.ok(body.findings.some((f) => f.code === 'http-no-https-redirect'));
  } finally {
    await app.close();
  }
});

test('rate limit: ten checks in ten minutes per staff user, others are not held back', async () => {
  const { impl } = stubFetch();
  let now = 1_000_000;
  let user = admin;
  const app = await boot({
    salesAuth: (req, _res, next) => { req.salesUser = user; next(); },
    fetchImpl: impl,
    safeMode: false,
    now: () => now,
  });
  try {
    for (let i = 0; i < 10; i += 1) assert.equal((await post(app.base, { url: HOME })).status, 200, `call ${i}`);
    const blocked = await post(app.base, { url: HOME });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
    // Another account has its own allowance, even with the same user name.
    user = { accountKey: 'admin:bob', isAdmin: true, role: 'admin', username: 'alice' };
    assert.equal((await post(app.base, { url: HOME })).status, 200);
    // The same account key shares one allowance, whatever else the object holds.
    user = { ...admin };
    assert.equal((await post(app.base, { url: HOME })).status, 429);
    user = admin;
    now += 9 * 60 * 1000;
    assert.equal((await post(app.base, { url: HOME })).status, 429);
    now += 60 * 1000;
    assert.equal((await post(app.base, { url: HOME })).status, 200);
  } finally {
    await app.close();
  }
});

test('a bad address does not use up a slot, and a second call while one runs is refused', async () => {
  let release;
  let markStarted;
  const gate = new Promise((resolve) => { release = resolve; });
  const started = new Promise((resolve) => { markStarted = resolve; });
  const { impl } = stubFetch({ '/': async (url) => { markStarted(); await gate; return answer(url, 200, PAGE); } });
  const limiter = check.createCheckLimiter({ max: 2 });
  const app = await boot({ salesAuth: staff(admin), fetchImpl: impl, safeMode: false, limiter });
  try {
    for (let i = 0; i < 5; i += 1) assert.equal((await post(app.base, { url: 'nope' })).status, 400);
    const first = post(app.base, { url: HOME });
    await started;
    const second = await Promise.race([
      post(app.base, { url: HOME }),
      new Promise((resolve) => setTimeout(() => resolve(null), 2000)),
    ]);
    assert.ok(second, 'the second call was not answered while the first was running');
    assert.equal(second.status, 429);
    release();
    assert.equal((await first).status, 200);
    assert.equal((await post(app.base, { url: HOME })).status, 200);
  } finally {
    release();
    await app.close();
  }
});

test('the limiter keeps a bounded number of users: an evicted user starts over, a newer one keeps the count', () => {
  const limiter = check.createCheckLimiter({ max: 1, maxUsers: 2 });
  for (const id of ['u0', 'u1', 'u2']) {
    const slot = limiter.take(id, 1);
    assert.equal(slot.ok, true, id);
    slot.release();
  }
  // u0 was the oldest of three with a cap of two, so it was dropped and has a full allowance again.
  // Without the cap u0 would still be at its limit here and this would be refused.
  const again = limiter.take('u0', 2);
  assert.equal(again.ok, true);
  again.release();
  // u2 is newer, was not dropped, and has used its one check in the window.
  assert.equal(limiter.take('u2', 2).ok, false);
});

test('a check that throws answers 500 and frees the slot', async () => {
  const { impl } = stubFetch();
  let calls = 0;
  const runCheck = async (url, options) => {
    calls += 1;
    if (calls === 1) throw new Error('boom');
    return check.runPresalesCheck(url, options);
  };
  const app = await boot({ salesAuth: staff(admin), fetchImpl: impl, runCheck, safeMode: false });
  try {
    const failed = await post(app.base, { url: HOME });
    assert.equal(failed.status, 500);
    assert.equal(failed.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await failed.json(), { message: 'Failed' });
    const next = await post(app.base, { url: HOME });
    assert.equal(next.status, 200);
    assert.equal((await next.json()).ok, true);
    assert.equal(calls, 2);
  } finally {
    await app.close();
  }
});

test('a redirect may only go on to the default web ports', async () => {
  const allowed = ['https://example.com/a', 'http://example.com:80/', 'https://example.com:443/', 'https://cdn.example.net/'];
  const refused = ['https://example.com:8080/', 'http://example.com:3000/', 'https://example.com:22/'];
  for (const href of allowed) assert.equal(check.redirectPortAllowed(new URL(href)), true, href);
  for (const href of refused) assert.equal(check.redirectPortAllowed(new URL(href)), false, href);
  const { impl, calls } = stubFetch();
  const app = await boot({ salesAuth: staff(admin), fetchImpl: impl, safeMode: false });
  try {
    await post(app.base, { url: HOME });
    assert.equal(calls.length, 3);
    for (const call of calls) {
      assert.equal(call.options.maxRedirects, 5, call.url);
      assert.equal(typeof call.options.acceptRedirect, 'function', call.url);
      assert.equal(call.options.acceptRedirect(new URL('https://example.com:8080/')), false);
      assert.equal(call.options.acceptRedirect(new URL('https://example.com/')), true);
    }
  } finally {
    await app.close();
  }
});

test('a robots.txt refusal of the start page is reported as a refusal, not an outage', async () => {
  const blocked = stubFetch({ '/': new SafeFetchError('robots-disallowed', 'robots.txt disallows /.') });
  const app = await boot({ salesAuth: staff(admin), fetchImpl: blocked.impl, safeMode: false });
  try {
    const res = await post(app.base, { url: HOME });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.graded, false);
    assert.equal(body.reason, 'robots-disallowed');
  } finally {
    await app.close();
  }
  const card = readFileSync(join(root, 'app/pages/sales/PresalesCheckCard.tsx'), 'utf8');
  assert.match(card, /result\.reason === 'robots-disallowed'/);
  assert.match(card, /ikke lest nettstedets regler for automatiske besøk \(robots\.txt\)/);
  assert.doesNotMatch(card, /blokkerer automatiske besøk/);
});

test('a redirect that safeFetch refuses is reported as not read, not graded', async () => {
  // safeFetch answers with the redirect itself and an empty body when acceptRedirect refuses a hop.
  const refused = stubFetch({ '/': (url) => answer(url, 301, '', { location: 'https://example.com:8443/' }) });
  const app = await boot({ salesAuth: staff(admin), fetchImpl: refused.impl, safeMode: false });
  try {
    const res = await post(app.base, { url: HOME });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.graded, false);
    assert.equal(body.reason, 'redirect-refused');
    assert.equal(body.score, 0);
    assert.ok(body.findings.some((f) => f.code === 'page-unreachable'));
  } finally {
    await app.close();
  }
  for (const status of [302, 303, 307, 308]) {
    const page = await check.runPresalesCheck(HOME, { fetchImpl: stubFetch({ '/': (url) => answer(url, status, '') }).impl });
    assert.equal(page.graded, false, String(status));
    assert.equal(page.reason, 'redirect-refused', String(status));
  }
  const card = readFileSync(join(root, 'app/pages/sales/PresalesCheckCard.tsx'), 'utf8');
  assert.match(card, /result\.reason === 'redirect-refused'/);
});

test('a redirect that safeFetch followed to a final answer is graded as before', async () => {
  const followed = stubFetch({ '/': () => answer('https://www.example.com/', 200, PAGE) });
  const result = await check.runPresalesCheck(HOME, { fetchImpl: followed.impl });
  assert.equal(result.reason, '');
  assert.equal(result.graded, true);
  assert.equal(result.url, HOME);
});

test('IP literals and a trailing-dot local name are accepted as entered but refused by safeFetch; IPv6 literals are invalid', async () => {
  for (const value of ['http://[::1]/', '[::1]', 'https://[2001:db8::1]/', 'http://[::ffff:127.0.0.1]/']) {
    assert.equal(check.normalizeProspectUrl(value), null, value);
  }
  assert.equal(check.normalizeProspectUrl('127.0.0.1'), 'https://127.0.0.1/');
  assert.equal(check.normalizeProspectUrl('localhost.'), 'https://localhost./');
  // These two stop inside safeFetch before any request or name lookup, so no network is used.
  const app = await boot({ salesAuth: staff(admin), safeMode: false, limiter: check.createCheckLimiter({ max: 100 }) });
  try {
    for (const [value, reason] of [['127.0.0.1', 'private-address'], ['localhost.', 'blocked-host']]) {
      const res = await post(app.base, { url: value });
      const body = await res.json();
      assert.equal(res.status, 200, value);
      assert.equal(body.graded, false, value);
      assert.equal(body.reason, reason, value);
    }
    for (const value of ['http://[::1]/', '[2001:db8::1]']) assert.equal((await post(app.base, { url: value })).status, 400, value);
  } finally {
    await app.close();
  }
});

test('the route registers through the optional routes list', async () => {
  assert.ok(optionalRoutes.OPTIONAL_ROUTE_MODULES.includes('./sales-presales-check-routes.js'));
  assert.equal(optionalRoutes.PRESENT_ROUTE_MODULES['./sales-presales-check-routes.js'], routes);
  const app = express();
  app.use(express.json());
  const { registered, ready } = optionalRoutes.registerOptionalRoutes(app, { salesAuth: staff(null) }, { modules: ['./sales-presales-check-routes.js'] });
  assert.deepEqual(registered, ['./sales-presales-check-routes.js']);
  assert.deepEqual(await ready, ['./sales-presales-check-routes.js']);
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  try {
    const res = await post(`http://127.0.0.1:${server.address().port}`, { url: HOME });
    assert.equal(res.status, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('the probe list names the route as a staff route', () => {
  const list = JSON.parse(readFileSync(join(root, 'scripts/ship/probe-routes.json'), 'utf8')).routes;
  const row = list.find((r) => r.path === ROUTE);
  assert.ok(row);
  assert.equal(row.method, 'POST');
  assert.equal(row.expect, 'staff');
});

test('fetching goes only through safeFetch, and nothing is written', () => {
  const lib = readFileSync(join(root, 'lib/sales-presales-check.js'), 'utf8');
  const route = readFileSync(join(root, 'lib/routes/sales-presales-check-routes.js'), 'utf8');
  assert.match(lib, /import \{ safeFetch \} from '\.\/seo-ops\/safe-fetch\.js'/);
  for (const source of [lib, route]) {
    assert.doesNotMatch(source, /node:(?:http|https|net|dns)|\bfetch\(|axios|undici|XMLHttpRequest/);
    assert.doesNotMatch(source, /writeFile|appendFile|mkdir|process\.env/);
  }
});

test('the sales card posts to the route with the staff token, and the workspace mounts it for admins only', () => {
  const card = readFileSync(join(root, 'app/pages/sales/PresalesCheckCard.tsx'), 'utf8');
  assert.match(card, /\/admin\/sales\/presales-check/);
  assert.match(card, /salesAuthHeaders\(\)/);
  assert.match(card, /method: 'POST'/);
  assert.match(card, /textNb/);
  const workspace = readFileSync(join(root, 'app/pages/sales/SalesWorkspace.tsx'), 'utf8');
  assert.match(workspace, /import \{ PresalesCheckCard \}/);
  assert.match(workspace, /isAdmin \? <PresalesCheckCard \/> : null/);
  assert.match(workspace, /<SocialProofCard \/>/);
});
