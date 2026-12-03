// Superadmin email card routes: status never contains the Brevo key, sales staff get 403 on writes,
// DNS check and warmup are read-only, and the card is mounted on System safety.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-email-admin-'));
process.env.APP_DATA_DIR = dataDir;

const PLANTED = 'xkeysib-TESTPLANTED0123456789abcdef';
const store = await import('../data/email-store.js');
const { registerEmailHubRoutes } = await import('../lib/routes/email-hub-routes.js');
const adminRoutes = await import('../lib/routes/email-admin-routes.js');

const sites = [{ id: 'site_shop', name: 'Eksempelbutikken', domain: 'shop.example.com' }];
const hub = {
  getSiteById: (id) => sites.find((site) => site.id === id) || null,
  getSiteByKey: () => null,
  getAllSites: () => sites,
};

function adminAuth(req, res, next) {
  if (req.get('authorization') === 'Bearer admin-token') {
    req.admin = { username: 'admin' };
    next();
    return;
  }
  res.status(401).json({ message: 'Unauthorized' });
}

function salesAuth(req, res, next) {
  if (req.get('authorization') === 'Bearer sales-token') {
    req.salesUser = { role: 'sales', isAdmin: false };
    next();
    return;
  }
  res.status(401).json({ message: 'Unauthorized' });
}

const admin = { authorization: 'Bearer admin-token' };
const sales = { authorization: 'Bearer sales-token' };
let clock = Date.parse('2026-03-01T00:00:00.000Z');

function goodResolvers() {
  return {
    resolveTxt: async (name) => {
      if (name === 'example.com') return [['v=spf1 include:spf.brevo.com -all']];
      if (name === '_dmarc.example.com') return [['v=DMARC1; p=reject']];
      const error = new Error('none');
      error.code = 'ENODATA';
      throw error;
    },
    resolveCname: async (name) => {
      if (name.endsWith('._domainkey.example.com')) return ['b.example.net'];
      const error = new Error('none');
      error.code = 'ENODATA';
      throw error;
    },
    update() { throw new Error('dns write'); },
    set() { throw new Error('dns write'); },
    create() { throw new Error('dns write'); },
    delete() { throw new Error('dns write'); },
  };
}

const brevo = { calls: 0, getSenderDomain() { this.calls += 1; return { verified: true }; } };

function appWith({ salesProbe = salesAuth, env = { BREVO_API_KEY: PLANTED, HUB_SAFE_MODE: '1' } } = {}) {
  const app = express();
  app.use(express.json());
  const handle = registerEmailHubRoutes(app, { adminAuth, salesAuth: salesProbe, hub }, { now: () => clock, env, startJobs: false });
  adminRoutes.register(app, { adminAuth, salesAuth: salesProbe, dnsResolvers: goodResolvers(), brevo, now: () => clock });
  return { app, handle };
}

let base = '';
let server;
let handle;

function listen(app) {
  return new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
}

async function call(method, path, headers = {}, body, root = base) {
  const res = await fetch(`${root}${path}`, {
    method,
    headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let data = text;
  try { data = JSON.parse(text); } catch { /* keep text */ }
  return { status: res.status, data, text, headers: res.headers };
}

function secretHits(text, key) {
  const prefix = key.slice(0, 8);
  const re = new RegExp(prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
  return (text.match(re) || []).length;
}

function fileList(dir) {
  const out = [];
  const walk = (current) => {
    let entries = [];
    try { entries = readdirSync(current); } catch { return; }
    for (const name of entries) {
      const full = join(current, name);
      if (statSync(full).isDirectory()) walk(full);
      else out.push(full.slice(dir.length));
    }
  };
  walk(dir);
  return out.sort();
}

test.before(async () => {
  const built = appWith();
  handle = built.handle;
  server = await listen(built.app);
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => {
  handle?.stop();
  server?.closeAllConnections?.();
  server?.close();
});

test('status returns key source and last 4, and the planted key never appears in the body or the log', async () => {
  const lines = [];
  const originals = { log: console.log, warn: console.warn, error: console.error };
  for (const level of Object.keys(originals)) {
    console[level] = (...args) => {
      lines.push(args.map((part) => (typeof part === 'string' ? part : JSON.stringify(part))).join(' '));
      originals[level](...args);
    };
  }
  try {
    const res = await call('GET', '/api/admin/email/status', admin);
    assert.equal(res.status, 200);
    assert.equal(res.data.brevo.keySource, 'env');
    assert.equal(res.data.brevo.keyLast4, PLANTED.slice(-4));
    assert.equal(secretHits(res.text, PLANTED), 0);
    assert.equal(res.text.includes(PLANTED), false);
    assert.equal(res.text.includes(PLANTED.slice(0, -4)), false);
    assert.equal(secretHits(lines.join('\n'), PLANTED), 0);
    const spliced = `${res.text.slice(0, 20)}${PLANTED}${res.text.slice(20)}`;
    assert.equal(secretHits(spliced, PLANTED), 1);
  } finally {
    Object.assign(console, originals);
  }
});

test('a missing key and a short key expose no characters', async () => {
  const none = appWith({ env: { HUB_SAFE_MODE: '1' } });
  const noneServer = await listen(none.app);
  const noneBase = `http://127.0.0.1:${noneServer.address().port}`;
  const short = appWith({ env: { BREVO_API_KEY: 'short', HUB_SAFE_MODE: '1' } });
  const shortServer = await listen(short.app);
  const shortBase = `http://127.0.0.1:${shortServer.address().port}`;
  try {
    const empty = await call('GET', '/api/admin/email/status', admin, undefined, noneBase);
    assert.equal(empty.data.brevo.keySource, null);
    assert.equal(empty.data.brevo.keyLast4, '');
    const brief = await call('GET', '/api/admin/email/status', admin, undefined, shortBase);
    assert.equal(brief.data.brevo.keySource, 'env');
    assert.equal(brief.data.brevo.keyLast4, '');
    assert.equal(brief.text.includes('short'), false);
  } finally {
    none.handle.stop();
    short.handle.stop();
    noneServer.close();
    shortServer.close();
  }
});

test('settings PUT is 401 without credentials, 403 for a sales token, 200 for admin, and 401/403 write nothing', async () => {
  await store.saveEmailSettings({ killSwitch: false });
  const path = join(dataDir, 'email-settings.json');
  const before = readFileSync(path, 'utf8');
  const anon = await call('PUT', '/api/admin/email/settings', {}, { killSwitch: true });
  assert.equal(anon.status, 401);
  const bad = await call('PUT', '/api/admin/email/settings', { authorization: 'Bearer nope' }, { killSwitch: true });
  assert.equal(bad.status, 401);
  const staff = await call('PUT', '/api/admin/email/settings', sales, { killSwitch: true });
  assert.equal(staff.status, 403);
  assert.deepEqual(staff.data, { message: 'Forbidden' });
  assert.equal(readFileSync(path, 'utf8'), before);
  const saved = await call('PUT', '/api/admin/email/settings', admin, { killSwitch: false });
  assert.equal(saved.status, 200, saved.text);

  const plain = express();
  plain.use(express.json());
  registerEmailHubRoutes(plain, { adminAuth, hub }, { now: () => clock, env: { HUB_SAFE_MODE: '1' }, startJobs: false });
  const plainServer = await listen(plain);
  try {
    const still = await call('PUT', '/api/admin/email/settings', sales, { killSwitch: true }, `http://127.0.0.1:${plainServer.address().port}`);
    assert.equal(still.status, 401);
  } finally {
    plainServer.close();
  }
});

test('a suspended site is flagged Stoppet and unsuspend clears it', async () => {
  await store.saveEmailSettings({ enabled: true, rollout: { mode: 'allowlist', siteIds: ['site_shop'] } });
  await store.patchEmailSite('site_shop', { suspended: { at: '2026-03-01T00:00:00.000Z', reason: 'bounce-rate', by: 'email-health' } });
  const status = await call('GET', '/api/admin/email/status', admin);
  const site = status.data.sites.find((row) => row.siteId === 'site_shop');
  assert.equal(site.suspended.reason, 'bounce-rate');
  const stopped = status.data.alerts.find((row) => row.kind === 'suspension');
  assert.deepEqual(stopped, { kind: 'suspension', siteId: 'site_shop', key: 'suspended:site_shop', stopped: true });
  assert.equal(JSON.stringify(status.data.alerts).includes('@'), false);
  const sitesPath = join(dataDir, 'email-sites.json');
  const before = readFileSync(sitesPath, 'utf8');
  const refused = await call('POST', '/api/admin/email/sites/site_shop/unsuspend', sales, {});
  assert.equal(refused.status, 403);
  assert.equal(readFileSync(sitesPath, 'utf8'), before);
  const lifted = await call('POST', '/api/admin/email/sites/site_shop/unsuspend', admin, {});
  assert.equal(lifted.status, 200, lifted.text);
  assert.equal(lifted.data.suspended, null);
  const after = await call('GET', '/api/admin/email/status', admin);
  assert.equal(after.data.sites.find((row) => row.siteId === 'site_shop').suspended, null);
  assert.equal(after.data.alerts.some((row) => row.kind === 'suspension'), false);
});

test('DNS check is 401, 403, then 200, makes no Brevo call, and the 11th call in a minute is 429', async () => {
  const source = readFileSync(new URL('../lib/routes/email-admin-routes.js', import.meta.url), 'utf8');
  assert.equal(/brevo|getSenderDomain|fetch\(/.test(source), false);
  const anon = await call('POST', '/api/admin/email/dns-check', {}, { domain: 'example.com' });
  assert.equal(anon.status, 401);
  const staff = await call('POST', '/api/admin/email/dns-check', sales, { domain: 'example.com' });
  assert.equal(staff.status, 403);
  assert.equal(brevo.calls, 0);
  const ok = await call('POST', '/api/admin/email/dns-check', admin, { domain: 'example.com' });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.data.status, 'pass');
  assert.equal(ok.data.readOnly, true);
  assert.equal(ok.headers.get('cache-control'), 'no-store');
  assert.equal(brevo.calls, 0);

  const limited = express();
  limited.use(express.json());
  adminRoutes.register(limited, { adminAuth, salesAuth, dnsResolvers: goodResolvers(), brevo, now: () => clock });
  const limitedServer = await listen(limited);
  const root = `http://127.0.0.1:${limitedServer.address().port}`;
  try {
    for (let i = 0; i < 10; i += 1) {
      const res = await call('POST', '/api/admin/email/dns-check', admin, { domain: 'example.com' }, root);
      assert.equal(res.status, 200, `check ${i + 1}`);
    }
    const over = await call('POST', '/api/admin/email/dns-check', admin, { domain: 'example.com' }, root);
    assert.equal(over.status, 429);
    assert.equal(brevo.calls, 0);
  } finally {
    limitedServer.close();
  }
});

test('warmup follows the site sender block and is empty outside client-domain mode', async () => {
  const start = new Date(clock).toISOString();
  await store.patchEmailSite('site_shop', { sender: { mode: 'client-domain', domain: 'shop.example.com', address: 'post@shop.example.com', warmupStartedAt: start } });
  const day = await call('GET', '/api/admin/email/warmup?siteId=site_shop&wanted=80', admin);
  assert.deepEqual(day.data, { day: 1, cap: 50, allowed: 50 });
  const other = await call('GET', '/api/admin/email/warmup?siteId=site_plain', admin);
  assert.deepEqual(other.data, { day: null, cap: null });
  const none = await call('GET', '/api/admin/email/warmup', admin);
  assert.deepEqual(none.data, { day: null, cap: null });
  const anon = await call('GET', '/api/admin/email/warmup?siteId=site_shop');
  assert.equal(anon.status, 401);
  const staff = await call('GET', '/api/admin/email/warmup?siteId=site_shop', sales);
  assert.equal(staff.status, 403);
});

test('the DNS check and the warmup route write no file in the data dir', async () => {
  const before = fileList(dataDir);
  await call('POST', '/api/admin/email/dns-check', admin, { domain: 'example.com' });
  await call('GET', '/api/admin/email/warmup?siteId=site_shop', admin);
  await call('GET', '/api/admin/email/status', admin);
  assert.deepEqual(fileList(dataDir), before);
  assert.equal(existsSync(join(dataDir, 'email-dns.json')), false);
});

test('the email card is mounted on System safety and has no key paste field', () => {
  const section = readFileSync(new URL('../app/pages/Admin/sections/SystemSafetySection.tsx', import.meta.url), 'utf8');
  const card = readFileSync(new URL('../app/pages/Admin/sections/EmailCard.tsx', import.meta.url), 'utf8');
  assert.equal((section.match(/import \{ EmailCard \} from '\.\/EmailCard';/g) || []).length, 1);
  assert.equal((section.match(/<EmailCard \/>/g) || []).length, 1);
  for (const path of ['/admin/email/status', '/admin/email/settings', '/admin/email/dns-check', '/admin/email/warmup', '/unsuspend']) {
    assert.ok(card.includes(path), path);
  }
  for (const label of ['Stoppet', 'Opphev blokkering', 'Sjekk DNS', 'Nødstopp']) assert.ok(card.includes(label), label);
  assert.equal(/brevoApiKey|type="password"|paste/i.test(card), false);
  assert.equal(/dangerouslySetInnerHTML|innerHTML/.test(card), false);
});

test('every /api/admin/email/ route from the hub and admin modules is named in a test', () => {
  const routes = [];
  const app = Object.fromEntries(['get', 'post', 'put', 'delete', 'patch'].map((method) => [method, (path) => routes.push(`${method.toUpperCase()} ${path}`)]));
  const hubHandle = registerEmailHubRoutes(app, { adminAuth, hub }, { startJobs: false });
  hubHandle.stop();
  adminRoutes.register(app, { adminAuth });
  const adminRoutesOnly = routes.filter((route) => route.split(' ')[1].startsWith('/api/admin/email/'));
  const dir = dirname(fileURLToPath(import.meta.url));
  const sources = readdirSync(dir).filter((name) => name.endsWith('.test.mjs')).map((name) => readFileSync(join(dir, name), 'utf8')).join('\n');
  const missing = adminRoutesOnly.filter((route) => {
    const pattern = route.split(' ')[1].split(/(:[A-Za-z_]+)/).map((part) => (part.startsWith(':') ? '[^/\'"`\\s?]+' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('');
    return !new RegExp(`${pattern}(?=[^A-Za-z0-9_\\-/.]|$)`, 'm').test(sources);
  });
  assert.deepEqual(missing, []);
});

test('the test-recipient lock is set through the settings route and shown in the status', async () => {
  const off = await call('GET', '/api/admin/email/status', admin);
  assert.equal(off.data.testRecipientLock, false);
  assert.ok(Array.isArray(off.data.testRecipients));
  const bad = await call('PUT', '/api/admin/email/settings', admin, { testRecipientLock: 'yes' });
  assert.equal(bad.status, 400);
  const denied = await call('PUT', '/api/admin/email/settings', sales, { testRecipientLock: true });
  assert.equal(denied.status, 403);
  const on = await call('PUT', '/api/admin/email/settings', admin, { testRecipientLock: true });
  assert.equal(on.status, 200, on.text);
  assert.equal(on.data.testRecipientLock, true);
  const status = await call('GET', '/api/admin/email/status', admin);
  assert.equal(status.data.testRecipientLock, true);
  await call('PUT', '/api/admin/email/settings', admin, { testRecipientLock: false });
});
