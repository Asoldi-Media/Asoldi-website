// Live audit and site health digest: loop wiring, switch guards, shadow behaviour and staff routes.
// Every host is invented (example.invalid). Fetch is injected; nothing is opened on the network.
//
// Run: HUB_SAFE_MODE=1 node --test scripts/seo-live-wiring.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-live-wiring-'));
process.env.APP_DATA_DIR = dataDir;
process.env.DATA_DIR = '';
process.env.PERSIST_PRODUCTION_ENV = '0';

const settingsStore = await import('../data/automation-settings.js');
const runtime = await import('../lib/runtime-mode.js');
const safeMode = await import('../lib/safe-mode.js');
const loop = await import('../lib/seo-ops/live-audit-loop.js');
const routes = await import('../lib/routes/seo-live-routes.js');
const { normalizeSite } = await import('../data/hub-model.js');
const optional = await import('../lib/routes/optional-routes.js');
const { createSeoOpsStore } = await import('../lib/seo-ops/store.js');
const { runSeoHealthDigest } = await import('../lib/seo-ops/health.js');
const hubData = await import('../data/hub.js');
const seoStore = await import('../lib/seo-ops/store.js');

const NOW = Date.parse('2026-06-15T12:00:00.000Z');
const OFF = { enabled: false, mode: 'shadow', paused: null };
const SHADOW = { enabled: true, mode: 'shadow', paused: null };
const AUTO = { enabled: true, mode: 'auto', paused: null };
const PAUSED = { enabled: true, mode: 'auto', paused: { reason: 'checking' } };

test.after(() => {
  safeMode.resetSafeModeForTests();
  rmSync(dataDir, { recursive: true, force: true });
});

async function setSwitches({ liveAudit = OFF, healthDigest = OFF } = {}) {
  const current = settingsStore.getAutomationSettings({ fresh: true });
  settingsStore.saveAutomationSettings({ ...current, seo: { ...current.seo, liveAudit, healthDigest } }, { by: 'test' });
  settingsStore.invalidateAutomationSettingsCache();
}

/** A store that records every call. */
function recordingStore() {
  const calls = [];
  const globals = {};
  const docs = {};
  return {
    calls,
    globals,
    docs,
    readSite(key) { calls.push(`read:${key}`); return docs[key] || { siteKey: key }; },
    async updateSite(key, fn) { calls.push(`write:${key}`); docs[key] = docs[key] || { siteKey: key }; fn(docs[key]); return docs[key]; },
    listSites() { calls.push('list'); return Object.keys(docs); },
    readGlobal(name) { calls.push(`read-global:${name}`); return globals[name] || null; },
    async updateGlobal(name, fn) { calls.push(`write-global:${name}`); globals[name] = globals[name] || {}; fn(globals[name]); return globals[name]; },
    readLedger() { calls.push('ledger'); return null; },
    writes() { return calls.filter((row) => row.startsWith('write')); },
  };
}

/** Runners that count their calls. The digest stub mails the way the real runner does when it is handed a notifier. */
function countingParts() {
  const counts = { audit: 0, digest: 0, mail: 0, fetch: 0 };
  return {
    counts,
    runAudit: async () => { counts.audit += 1; return { results: [] }; },
    runDigest: async ({ notifyOwner, state }) => {
      counts.digest += 1;
      if (typeof notifyOwner === 'function') await notifyOwner({ subject: 's', text: 't' });
      return { probed: 1, notified: typeof notifyOwner === 'function', state };
    },
    notifyOwner: async () => { counts.mail += 1; },
    fetchImpl: async () => { counts.fetch += 1; throw new Error('no network in this test'); },
  };
}

function liveSite(extra = {}) {
  return { siteKey: 'alpha', live: true, canonicalHost: 'alpha.example.invalid', websitePlan: 'tier-2-seo', ...extra };
}

function pageFetch({ headers = {} } = {}) {
  const calls = [];
  const impl = async (url, opts = {}) => {
    const href = String(url);
    calls.push({ url: href, respectRobots: opts.respectRobots });
    if (href.includes('/robots.txt')) {
      return { ok: true, status: 200, headers: { 'content-type': 'text/plain' }, text: () => 'User-agent: *\nAllow: /\n' };
    }
    return {
      ok: true,
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8', ...headers },
      text: () => '<!doctype html><html lang="en"><head><title>Alpha</title></head><body><h1>Alpha</h1></body></html>',
    };
  };
  return { impl, calls };
}

// --- registration and defaults

test('both switches default to off, shadow and not paused', () => {
  const defaults = settingsStore.defaultAutomationSettings();
  assert.deepEqual(defaults.seo.liveAudit, OFF);
  assert.deepEqual(defaults.seo.healthDigest, OFF);
});

test('the loop is a known loop and a safe-mode background job that stays off', () => {
  assert.ok(runtime.KNOWN_LOOPS.includes('liveAudit'));
  assert.equal(safeMode.BACKGROUND_JOBS.liveAudit.safe, 'off');
});

test('the route module is listed and present in the optional route set', () => {
  assert.ok(optional.OPTIONAL_ROUTE_MODULES.includes('./seo-live-routes.js'));
  assert.equal(optional.PRESENT_ROUTE_MODULES['./seo-live-routes.js'].register, routes.register);
});

test('a switch takes enabled, mode and a paused reason, and refuses a bad mode', async () => {
  await setSwitches({ liveAudit: PAUSED, healthDigest: SHADOW });
  const saved = settingsStore.getAutomationSettings({ fresh: true });
  assert.deepEqual(saved.seo.liveAudit.paused?.reason, 'checking');
  assert.equal(saved.seo.healthDigest.mode, 'shadow');
  const current = settingsStore.getAutomationSettings({ fresh: true });
  const bad = settingsStore.validateAutomationSettings(
    { seo: { liveAudit: { enabled: true, mode: 'sideways' } } },
    { current, by: 'test' },
  );
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((row) => row.path === 'seo.liveAudit.mode'));
  await setSwitches();
});

test('the strict switch reading treats a missing node as off', () => {
  assert.equal(loop.liveAuditSwitchMode({}, 'liveAudit'), 'off');
  assert.equal(loop.liveAuditSwitchMode({ seo: {} }, 'healthDigest'), 'off');
  assert.equal(loop.liveAuditSwitchMode({ seo: { liveAudit: OFF } }, 'liveAudit'), 'off');
  assert.equal(loop.liveAuditSwitchMode({ seo: { liveAudit: PAUSED } }, 'liveAudit'), 'paused');
  assert.equal(loop.liveAuditSwitchMode({ seo: { liveAudit: SHADOW } }, 'liveAudit'), 'shadow');
  assert.equal(loop.liveAuditSwitchMode({ seo: { liveAudit: AUTO } }, 'liveAudit'), 'auto');
});

// --- tick guards

test('a tick with both switches off does nothing and writes nothing', async () => {
  await setSwitches();
  const store = recordingStore();
  const parts = countingParts();
  const result = await loop.runLiveAuditTick({ store, sites: [liveSite()], now: NOW, ...parts });
  assert.deepEqual(result, { ran: false, reason: 'off' });
  assert.equal(parts.counts.audit, 0);
  assert.equal(parts.counts.digest, 0);
  assert.equal(parts.counts.mail, 0);
  assert.deepEqual(store.calls, []);
});

test('a tick with the switches paused does nothing and writes nothing', async () => {
  await setSwitches({ liveAudit: PAUSED, healthDigest: PAUSED });
  try {
    const store = recordingStore();
    const parts = countingParts();
    const result = await loop.runLiveAuditTick({ store, sites: [liveSite()], now: NOW, ...parts });
    assert.deepEqual(result, { ran: false, reason: 'paused' });
    assert.equal(parts.counts.audit, 0);
    assert.equal(parts.counts.digest, 0);
    assert.deepEqual(store.calls, []);
  } finally {
    await setSwitches();
  }
});

test('a tick in safe mode does nothing even with both switches on', async () => {
  await setSwitches({ liveAudit: AUTO, healthDigest: AUTO });
  safeMode.installSafeMode({ env: { HUB_SAFE_MODE: '1' }, dataDir, log: null, egress: false });
  try {
    const store = recordingStore();
    const parts = countingParts();
    const result = await loop.runLiveAuditTick({ store, sites: [liveSite()], now: NOW, ...parts });
    assert.deepEqual(result, { ran: false, reason: 'safe-mode' });
    assert.equal(parts.counts.audit, 0);
    assert.equal(parts.counts.digest, 0);
    assert.equal(parts.counts.mail, 0);
    assert.deepEqual(store.calls, []);
  } finally {
    safeMode.resetSafeModeForTests();
    await setSwitches();
  }
});

test('one switch on and the other off runs only the switch that is on', async () => {
  await setSwitches({ liveAudit: SHADOW, healthDigest: OFF });
  try {
    const parts = countingParts();
    const result = await loop.runLiveAuditTick({ store: recordingStore(), sites: [liveSite()], now: NOW, ...parts });
    assert.equal(result.ran, true);
    assert.equal(parts.counts.audit, 1);
    assert.equal(parts.counts.digest, 0);
  } finally {
    await setSwitches();
  }
});

// --- shadow and live

test('shadow computes and records, and sends no owner mail', async () => {
  await setSwitches({ liveAudit: SHADOW, healthDigest: SHADOW });
  try {
    const store = recordingStore();
    const parts = countingParts();
    const result = await loop.runLiveAuditTick({ store, sites: [liveSite()], now: NOW, ...parts });
    assert.equal(result.ran, true);
    assert.equal(parts.counts.audit, 1);
    assert.equal(parts.counts.digest, 1);
    assert.equal(parts.counts.mail, 0);
    assert.equal(store.globals.health.lastShadowDay, '2026-06-15');
    assert.equal(store.globals.health.lastDigestDay, undefined);
    assert.equal(store.globals.health.lastRun.notified, false);
  } finally {
    await setSwitches();
  }
});

test('shadow with the real runners records the audit, probes the site and mails nobody', async () => {
  await setSwitches({ liveAudit: SHADOW, healthDigest: SHADOW });
  try {
    const store = recordingStore();
    const page = pageFetch({ headers: { 'x-robots-tag': 'noindex' } });
    let mails = 0;
    const result = await loop.runLiveAuditTick({
      store,
      sites: [liveSite()],
      now: NOW,
      fetchImpl: page.impl,
      sleep: async () => {},
      notifyOwner: async () => { mails += 1; },
    });
    assert.equal(result.ran, true);
    assert.equal(result.audit.results.length, 1);
    assert.equal(result.health.probed, 1);
    assert.ok(page.calls.length > 0);
    assert.ok(page.calls.every((row) => new URL(row.url).hostname.endsWith('.example.invalid')));
    assert.ok(store.writes().includes('write:alpha'));
    assert.equal(typeof store.docs.alpha.liveAudit.checkedAt, 'string');
    assert.equal(mails, 0);
  } finally {
    await setSwitches();
  }
});

test('a second shadow tick on the same Oslo day probes nothing more', async () => {
  await setSwitches({ healthDigest: SHADOW });
  try {
    const store = recordingStore();
    const page = pageFetch({ headers: { 'x-robots-tag': 'noindex' } });
    const run = (now) => loop.runLiveAuditTick({ store, sites: [liveSite()], now, fetchImpl: page.impl, sleep: async () => {} });
    const first = await run(NOW);
    const probesAfterFirst = page.calls.length;
    assert.equal(first.health.probed, 1);
    assert.ok(probesAfterFirst > 0);
    const second = await run(NOW + 60 * 60 * 1000);
    assert.equal(second.health.skipped, 'already-sent');
    assert.equal(page.calls.length, probesAfterFirst);
  } finally {
    await setSwitches();
  }
});

test('auto mails the owner once for a day with a finding, and not again that day', async () => {
  await setSwitches({ healthDigest: AUTO });
  try {
    const store = recordingStore();
    const page = pageFetch({ headers: { 'x-robots-tag': 'noindex' } });
    const mails = [];
    const run = (now) => loop.runLiveAuditTick({
      store,
      sites: [liveSite()],
      now,
      fetchImpl: page.impl,
      sleep: async () => {},
      notifyOwner: async (mail) => { mails.push(mail); },
    });
    const first = await run(NOW);
    assert.equal(first.health.notified, true);
    assert.equal(mails.length, 1);
    assert.equal(store.globals.health.lastDigestDay, '2026-06-15');
    const second = await run(NOW + 60 * 60 * 1000);
    assert.equal(second.health.skipped, 'already-sent');
    assert.equal(mails.length, 1);
  } finally {
    await setSwitches();
  }
});

// --- live sites from real records

function rawHubSite(key, extra = {}) {
  return { id: `id-${key}`, site_key: key, name: `Site ${key}`, domain: `${key}.example.invalid`, websitePlan: 'tier-2-seo', deliveryPhase: 'client', ...extra };
}

test('the loader picks up live sites built by the real normalizer and leaves out the rest', () => {
  const raw = [
    rawHubSite('alpha'),
    rawHubSite('devsite', { deliveryPhase: 'development' }),
    rawHubSite('testsite', { isTest: true }),
    rawHubSite('nodomain', { domain: '' }),
    rawHubSite('ended', { deliveryPhase: 'cancelled' }),
  ];
  const records = raw.map(normalizeSite);
  assert.ok(records.every((row) => row.live === undefined && row.status === undefined));
  const loaded = loop.loadLiveSites({ store: recordingStore(), hubSites: records });
  assert.deepEqual(loaded.map((row) => row.site_key), ['alpha']);
  assert.equal(loaded[0].live, true);
  // A staff run on one named site keeps it, and still marks what it is.
  const named = loop.loadLiveSites({ store: recordingStore(), hubSites: [records[1]], liveOnly: false });
  assert.equal(named.length, 1);
  assert.equal(named[0].live, false);
});

test('development and test sites do not use up the site cap, and a live record is probed', async () => {
  await setSwitches({ healthDigest: SHADOW });
  try {
    const raw = [];
    for (let i = 0; i < 60; i += 1) raw.push(rawHubSite(`dev${i}`, { deliveryPhase: 'development' }));
    for (let i = 0; i < 10; i += 1) raw.push(rawHubSite(`tst${i}`, { isTest: true }));
    raw.push(rawHubSite('alpha'));
    const store = recordingStore();
    const list = loop.loadLiveSites({ store, hubSites: raw.map(normalizeSite) });
    assert.equal(list.length, 1);
    const page = pageFetch({ headers: { 'x-robots-tag': 'noindex' } });
    const result = await loop.runLiveAuditTick({ store, sites: list, now: NOW, fetchImpl: page.impl, sleep: async () => {} });
    assert.equal(result.health.probed, 1);
    assert.ok(page.calls.every((row) => new URL(row.url).hostname === 'alpha.example.invalid'));
  } finally {
    await setSwitches();
  }
});

// --- busy guard and isolation

test('a tick that starts while another is still running is held and does no work', async () => {
  await setSwitches({ liveAudit: SHADOW, healthDigest: OFF });
  try {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let audits = 0;
    let started;
    const auditStarted = new Promise((resolve) => { started = resolve; });
    const runAudit = async () => { audits += 1; started(); await gate; return { results: [] }; };
    const store = recordingStore();
    const first = loop.runLiveAuditTick({ store, sites: [liveSite()], now: NOW, runAudit });
    await auditStarted;
    const second = await loop.runLiveAuditTick({ store, sites: [liveSite()], now: NOW, runAudit });
    assert.deepEqual(second, { ran: false, reason: 'busy' });
    assert.equal(audits, 1);
    release();
    assert.equal((await first).ran, true);
    const third = await loop.runLiveAuditTick({ store, sites: [liveSite()], now: NOW, runAudit });
    assert.equal(third.ran, true);
    assert.equal(audits, 2);
  } finally {
    await setSwitches();
  }
});

test('a tick that fails in its audit part still runs the health part, and the other way round', async () => {
  await setSwitches({ liveAudit: SHADOW, healthDigest: SHADOW });
  try {
    const parts = countingParts();
    const auditThrows = await loop.runLiveAuditTick({
      store: recordingStore(), sites: [liveSite()], now: NOW, ...parts,
      runAudit: async () => { throw new Error('audit broke'); },
    });
    assert.equal(auditThrows.ran, true);
    assert.deepEqual(auditThrows.audit, { skipped: 'error' });
    assert.equal(auditThrows.health.skipped, null);
    assert.equal(parts.counts.digest, 1);

    const healthThrows = await loop.runLiveAuditTick({
      store: recordingStore(), sites: [liveSite()], now: NOW, ...parts,
      runDigest: async () => { throw new Error('digest broke'); },
    });
    assert.equal(healthThrows.ran, true);
    assert.equal(healthThrows.health.skipped, 'error');
    assert.deepEqual(healthThrows.audit, { results: [] });
    // The guard was released by both failures.
    const after = await loop.runLiveAuditTick({ store: recordingStore(), sites: [liveSite()], now: NOW, ...parts });
    assert.equal(after.ran, true);
  } finally {
    await setSwitches();
  }
});

test('auto: a failed owner mail is retried alone, and the sites are not probed again', async () => {
  await setSwitches({ healthDigest: AUTO });
  try {
    const store = recordingStore();
    const page = pageFetch({ headers: { 'x-robots-tag': 'noindex' } });
    const mails = [];
    let failing = true;
    const notifyOwner = async (mail) => {
      if (failing) throw new Error('mail down');
      mails.push(mail);
    };
    const run = (now) => loop.runLiveAuditTick({ store, sites: [liveSite()], now, fetchImpl: page.impl, sleep: async () => {}, notifyOwner });
    const first = await run(NOW);
    assert.equal(first.health.probed, 1);
    assert.equal(first.health.notified, false);
    const probesAfterFirst = page.calls.length;
    assert.ok(probesAfterFirst > 0);
    assert.equal(store.globals.health.lastProbeDay, '2026-06-15');
    assert.notEqual(store.globals.health.lastDigestDay, '2026-06-15');

    // Still failing: no new probe, the mail is tried again and stays pending.
    const second = await run(NOW + 60 * 60 * 1000);
    assert.equal(second.health.probed, 0);
    assert.equal(second.health.notified, false);
    assert.equal(page.calls.length, probesAfterFirst);
    assert.ok(store.globals.health.pendingMail);

    failing = false;
    const third = await run(NOW + 2 * 60 * 60 * 1000);
    assert.equal(third.health.probed, 0);
    assert.equal(third.health.notified, true);
    assert.equal(page.calls.length, probesAfterFirst);
    assert.equal(mails.length, 1);
    assert.equal(store.globals.health.lastDigestDay, '2026-06-15');
    assert.equal(store.globals.health.pendingMail, null);

    const fourth = await run(NOW + 3 * 60 * 60 * 1000);
    assert.equal(fourth.health.skipped, 'already-sent');
    assert.equal(mails.length, 1);
  } finally {
    await setSwitches();
  }
});

// --- starter

test('the starter waits several minutes, runs nothing at boot and stops cleanly', async () => {
  let ticks = 0;
  const handle = loop.startLiveAuditLoop({ tickImpl: async () => { ticks += 1; }, logger: null });
  assert.equal(ticks, 0);
  assert.equal(typeof handle.stop, 'function');
  handle.stop();
  const quick = loop.startLiveAuditLoop({ firstDelayMs: 5, everyMs: 1000, tickImpl: async () => { ticks += 1; }, logger: null });
  await new Promise((resolve) => setTimeout(resolve, 60));
  quick.stop();
  assert.equal(ticks, 1);
});

// --- staff routes

async function routeApp({ settings, store = recordingStore(), fetchImpl = null, getSiteByKey = null } = {}) {
  const app = express();
  app.use(express.json());
  const adminAuth = (req, res, next) => (req.get('x-test-admin') === 'yes' ? next() : res.status(401).json({ message: 'Unauthorized' }));
  routes.register(app, {
    adminAuth,
    settings: () => settings.current,
    store,
    fetchImpl,
    sleep: async () => {},
    getSiteByKey: getSiteByKey || ((key) => (key === 'alpha' ? liveSite() : null)),
    now: NOW,
  });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, { admin = true, body } = {}) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(admin ? { 'x-test-admin': 'yes' } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, data: text ? JSON.parse(text) : null, cache: response.headers.get('cache-control') };
  };
  return { call, store, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('with the switch off, a staff session gets 404 disabled and nothing is read or written', async () => {
  const settings = { current: { seo: { liveAudit: OFF } } };
  const ctx = await routeApp({ settings, fetchImpl: async () => { throw new Error('no network'); } });
  try {
    const list = await ctx.call('GET', '/api/admin/seo/live-audit');
    assert.equal(list.status, 404);
    assert.deepEqual(list.data, { code: 'disabled' });
    const run = await ctx.call('POST', '/api/admin/seo/live-audit/run', { body: { siteKey: 'alpha' } });
    assert.equal(run.status, 404);
    assert.deepEqual(run.data, { code: 'disabled' });
    assert.deepEqual(ctx.store.calls, []);
  } finally {
    await ctx.close();
  }
});

test('with the switch paused, a staff session gets 404 disabled', async () => {
  const settings = { current: { seo: { liveAudit: PAUSED } } };
  const ctx = await routeApp({ settings });
  try {
    assert.deepEqual((await ctx.call('GET', '/api/admin/seo/live-audit')).data, { code: 'disabled' });
    assert.deepEqual((await ctx.call('POST', '/api/admin/seo/live-audit/run', { body: { siteKey: 'alpha' } })).data, { code: 'disabled' });
    assert.deepEqual(ctx.store.calls, []);
  } finally {
    await ctx.close();
  }
});

test('without a session both routes answer 401, whether the switch is off or on', async () => {
  for (const node of [OFF, SHADOW, AUTO]) {
    const ctx = await routeApp({ settings: { current: { seo: { liveAudit: node } } } });
    try {
      assert.equal((await ctx.call('GET', '/api/admin/seo/live-audit', { admin: false })).status, 401);
      assert.equal((await ctx.call('POST', '/api/admin/seo/live-audit/run', { admin: false, body: { siteKey: 'alpha' } })).status, 401);
      assert.deepEqual(ctx.store.calls, []);
    } finally {
      await ctx.close();
    }
  }
});

test('without an admin check wired in, the routes answer 401', async () => {
  const app = express();
  routes.register(app, { settings: () => ({ seo: { liveAudit: AUTO } }), store: recordingStore() });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/seo/live-audit`);
    assert.equal(response.status, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('with the switch on, the list shows the latest stored audit of each site', async () => {
  const store = recordingStore();
  store.docs.alpha = { siteKey: 'alpha', liveAudit: { checkedAt: '2026-06-01T00:00:00.000Z', findings: [{ code: 'x' }], proposals: [], history: [] } };
  store.docs.beta = { siteKey: 'beta' };
  const ctx = await routeApp({ settings: { current: { seo: { liveAudit: SHADOW } } }, store });
  try {
    const list = await ctx.call('GET', '/api/admin/seo/live-audit');
    assert.equal(list.status, 200);
    assert.equal(list.cache, 'no-store');
    assert.equal(list.data.mode, 'shadow');
    assert.deepEqual(list.data.sites.map((row) => row.siteKey), ['alpha']);
    assert.equal(list.data.sites[0].findings[0].code, 'x');
  } finally {
    await ctx.close();
  }
});

test('a staff run audits one site and stores the result, also in shadow', async () => {
  const page = pageFetch();
  const ctx = await routeApp({ settings: { current: { seo: { liveAudit: SHADOW } } }, fetchImpl: page.impl });
  try {
    const bad = await ctx.call('POST', '/api/admin/seo/live-audit/run', { body: {} });
    assert.equal(bad.status, 400);
    const unknown = await ctx.call('POST', '/api/admin/seo/live-audit/run', { body: { siteKey: 'nobody' } });
    assert.equal(unknown.status, 404);
    assert.deepEqual(unknown.data, { code: 'unknown-site' });
    assert.equal(page.calls.length, 0);
    const run = await ctx.call('POST', '/api/admin/seo/live-audit/run', { body: { siteKey: 'alpha' } });
    assert.equal(run.status, 200);
    assert.equal(run.data.ok, true);
    assert.equal(run.data.result.siteKey, 'alpha');
    assert.ok(page.calls.length > 0);
    assert.ok(ctx.store.writes().includes('write:alpha'));
  } finally {
    await ctx.close();
  }
});

test('a staff run in safe mode fetches nothing and writes nothing', async () => {
  safeMode.installSafeMode({ env: { HUB_SAFE_MODE: '1' }, dataDir, log: null, egress: false });
  const page = pageFetch();
  const ctx = await routeApp({ settings: { current: { seo: { liveAudit: AUTO } } }, fetchImpl: page.impl });
  try {
    const run = await ctx.call('POST', '/api/admin/seo/live-audit/run', { body: { siteKey: 'alpha' } });
    assert.deepEqual(run.data, { ok: false, reason: 'safe-mode' });
    assert.equal(page.calls.length, 0);
    assert.deepEqual(ctx.store.writes(), []);
  } finally {
    safeMode.resetSafeModeForTests();
    await ctx.close();
  }
});

// --- follow-up: the digest reads the search-optimisation settings

test('the health digest follows the stored search-optimisation settings, not the hub automation settings', async () => {
  await setSwitches({ healthDigest: SHADOW });
  try {
    const store = createSeoOpsStore({ dataDir: mkdtempSync(join(tmpdir(), 'asoldi-live-seoops-')) });
    await store.updateGlobal('settings', (doc) => {
      doc.balanceFloorUsd = 100;
      doc.rankCadenceDays = { ...(doc.rankCadenceDays || {}), 'tier-2-seo': 30 };
    });
    let handed = null;
    let computed = null;
    const runDigest = async (args) => {
      handed = args.settings;
      computed = await runSeoHealthDigest(args);
      return computed;
    };
    const page = pageFetch();
    const result = await loop.runLiveAuditTick({ store, sites: [liveSite()], now: NOW, fetchImpl: page.impl, sleep: async () => {}, runDigest });
    assert.equal(result.ran, true);
    assert.equal(handed.balanceFloorUsd, 100);
    assert.equal(handed.rankCadenceDays['tier-2-seo'], 30);
    assert.deepEqual(handed.seo.health, { enabled: true, mode: 'auto', paused: null });
    assert.equal(computed.health.ledger.floorUsd, 100);
    // A 30 day cadence is due once in 30 days; the stock 14 day cadence would be due twice.
    assert.equal(computed.health.sites[0].jobs['rank-tracker.organic'].due, 1);
  } finally {
    await setSwitches();
  }
});

test('the default store hands the digest the stored search-optimisation settings too', async () => {
  await setSwitches({ healthDigest: SHADOW });
  const before = seoStore.readSeoOpsSettings();
  try {
    await seoStore.updateGlobal('settings', (doc) => {
      doc.balanceFloorUsd = 100;
      doc.rankCadenceDays = { ...(doc.rankCadenceDays || {}), 'tier-2-seo': 30 };
    });
    let handed = null;
    let computed = null;
    const runDigest = async (args) => {
      handed = args.settings;
      computed = await runSeoHealthDigest(args);
      return computed;
    };
    const page = pageFetch();
    // No store is passed: the tick uses its default, the shared module store.
    const result = await loop.runLiveAuditTick({ sites: [liveSite()], now: NOW, fetchImpl: page.impl, sleep: async () => {}, runDigest });
    assert.equal(result.ran, true);
    assert.equal(handed.balanceFloorUsd, 100);
    assert.equal(handed.rankCadenceDays['tier-2-seo'], 30);
    assert.equal(computed.health.ledger.floorUsd, 100);
    assert.equal(computed.health.sites[0].jobs['rank-tracker.organic'].due, 1);
  } finally {
    await seoStore.updateGlobal('settings', (doc) => {
      doc.balanceFloorUsd = before.balanceFloorUsd;
      doc.rankCadenceDays = before.rankCadenceDays;
    });
    await setSwitches();
  }
});

test('a store that cannot give its settings leaves the digest on the defaults', async () => {
  await setSwitches({ healthDigest: SHADOW });
  try {
    const store = recordingStore();
    store.readSettings = () => { throw new Error('unreadable'); };
    let handed = null;
    const runDigest = async (args) => { handed = args.settings; return { probed: 0, notified: false, state: args.state }; };
    const result = await loop.runLiveAuditTick({ store, sites: [liveSite()], now: NOW, runDigest });
    assert.equal(result.health.skipped, null);
    assert.deepEqual(handed.seo.health, { enabled: true, mode: 'auto', paused: null });
    assert.equal(handed.balanceFloorUsd, undefined);
  } finally {
    await setSwitches();
  }
});

// --- follow-up: lifecycle stops

test('a site with a lifecycle stop is neither fetched nor written, in the loop', async () => {
  await setSwitches({ liveAudit: SHADOW, healthDigest: SHADOW });
  try {
    const store = recordingStore();
    store.docs.alpha = { siteKey: 'alpha', stopped: { seo: true } };
    store.docs.beta = { siteKey: 'beta' };
    const raw = [rawHubSite('alpha'), rawHubSite('beta')].map(normalizeSite);
    const loaded = loop.loadLiveSites({ store, hubSites: raw });
    assert.deepEqual(loaded.map((row) => row.site_key), ['beta']);
    const page = pageFetch();
    const result = await loop.runLiveAuditTick({ store, sites: loaded, now: NOW, fetchImpl: page.impl, sleep: async () => {} });
    assert.equal(result.ran, true);
    assert.ok(page.calls.length > 0);
    assert.ok(page.calls.every((row) => new URL(row.url).hostname === 'beta.example.invalid'));
    assert.ok(!store.writes().includes('write:alpha'));
  } finally {
    await setSwitches();
  }
});

test('a stop on one feature below the search feature holds the audit as well, and an unrelated stop does not', () => {
  const store = recordingStore();
  store.docs.alpha = { siteKey: 'alpha', stopped: { 'seo.liveAudit': true } };
  store.docs.beta = { siteKey: 'beta', stopped: { 'blog.autoPosts': true } };
  const loaded = loop.loadLiveSites({ store, hubSites: [rawHubSite('alpha'), rawHubSite('beta')].map(normalizeSite) });
  assert.deepEqual(loaded.map((row) => row.site_key), ['beta']);
});

test('a stop file that cannot be read holds the site, and the staff run answers it without fetching', async () => {
  const store = recordingStore();
  store.readSite = (key) => { store.calls.push(`read:${key}`); throw new Error('unreadable'); };
  const loaded = loop.loadLiveSites({ store, hubSites: [normalizeSite(rawHubSite('alpha'))] });
  assert.deepEqual(loaded, []);
  const named = loop.loadLiveSites({ store, hubSites: [normalizeSite(rawHubSite('alpha'))], liveOnly: false });
  assert.equal(named.length, 1);
  assert.equal(named[0].live, false);
  assert.equal(named[0].seoLifecycleUnreadable, true);
  const page = pageFetch();
  const ctx = await routeApp({ settings: { current: { seo: { liveAudit: AUTO } } }, store, fetchImpl: page.impl });
  try {
    const run = await ctx.call('POST', '/api/admin/seo/live-audit/run', { body: { siteKey: 'alpha' } });
    assert.deepEqual(run.data, { ok: false, reason: 'lifecycle-unreadable' });
    assert.equal(page.calls.length, 0);
    assert.deepEqual(store.writes(), []);
  } finally {
    await ctx.close();
  }
});

test('the staff run refuses a site with a lifecycle stop: nothing is fetched or written', async () => {
  const store = recordingStore();
  store.docs.alpha = { siteKey: 'alpha', stopped: { seo: true } };
  const page = pageFetch();
  const ctx = await routeApp({ settings: { current: { seo: { liveAudit: SHADOW } } }, store, fetchImpl: page.impl });
  try {
    const run = await ctx.call('POST', '/api/admin/seo/live-audit/run', { body: { siteKey: 'alpha' } });
    assert.equal(run.status, 200);
    assert.deepEqual(run.data, { ok: false, reason: 'lifecycle-stopped' });
    assert.equal(run.cache, 'no-store');
    assert.equal(page.calls.length, 0);
    assert.deepEqual(store.writes(), []);
  } finally {
    await ctx.close();
  }
});

test('a stopped site stays marked not live even when its hub row says live', () => {
  const store = recordingStore();
  store.docs.alpha = { siteKey: 'alpha', stopped: { seo: true } };
  const loaded = loop.loadLiveSites({ store, hubSites: [liveSite({ live: true })], liveOnly: false });
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].live, false);
  assert.deepEqual(loop.loadLiveSites({ store, hubSites: [liveSite({ live: true })] }), []);
});

// --- follow-up: the cross-process lease

function fakeLease() {
  const state = { taken: 0, released: 0, names: [], ttls: [] };
  const acquire = async (name, ttl) => {
    state.taken += 1;
    state.names.push(name);
    state.ttls.push(ttl);
    return { release: async () => { state.released += 1; } };
  };
  return { state, acquire };
}

test('a pass takes the audit lease for about two hours and releases it afterwards', async () => {
  await setSwitches({ liveAudit: SHADOW });
  try {
    const { state, acquire } = fakeLease();
    const parts = countingParts();
    const result = await loop.runLiveAuditTick({ store: recordingStore(), sites: [liveSite()], now: NOW, acquire, ...parts });
    assert.equal(result.ran, true);
    assert.equal(parts.counts.audit, 1);
    assert.deepEqual(state.names, ['seo-live-audit']);
    assert.deepEqual(state.ttls, [2 * 60 * 60 * 1000]);
    assert.equal(state.released, 1);
  } finally {
    await setSwitches();
  }
});

test('a lease held by another process holds the pass: no work, no reads, and no release', async () => {
  await setSwitches({ liveAudit: SHADOW, healthDigest: SHADOW });
  try {
    const store = recordingStore();
    const parts = countingParts();
    const result = await loop.runLiveAuditTick({ store, sites: [liveSite()], now: NOW, acquire: async () => null, ...parts });
    assert.deepEqual(result, { ran: false, busy: true });
    assert.equal(parts.counts.audit, 0);
    assert.equal(parts.counts.digest, 0);
    assert.deepEqual(store.calls, []);
    // The in-process flag was cleared: the next pass can run.
    const again = await loop.runLiveAuditTick({ store, sites: [liveSite()], now: NOW, acquire: fakeLease().acquire, ...parts });
    assert.equal(again.ran, true);
  } finally {
    await setSwitches();
  }
});

test('the lease is released when a part throws, and when the lease call itself fails the pass is held', async () => {
  await setSwitches({ liveAudit: SHADOW });
  try {
    const { state, acquire } = fakeLease();
    const result = await loop.runLiveAuditTick({ store: recordingStore(), sites: [liveSite()], now: NOW, acquire, runAudit: async () => { throw new Error('boom'); } });
    assert.deepEqual(result.audit, { skipped: 'error' });
    assert.equal(state.released, 1);
    const failed = await loop.runLiveAuditTick({ store: recordingStore(), sites: [liveSite()], now: NOW, acquire: async () => { throw new Error('no lock'); }, ...countingParts() });
    assert.deepEqual(failed, { ran: false, busy: true });
  } finally {
    await setSwitches();
  }
});

test('the real lease keeps a second pass out while the first one runs', async () => {
  await setSwitches({ liveAudit: SHADOW });
  try {
    const emailStore = await import('../data/email-store.js');
    const held = await emailStore.acquireLease('seo-live-audit', 60_000);
    assert.ok(held);
    const parts = countingParts();
    const blocked = await loop.runLiveAuditTick({ store: recordingStore(), sites: [liveSite()], now: NOW, ...parts });
    assert.deepEqual(blocked, { ran: false, busy: true });
    assert.equal(parts.counts.audit, 0);
    await held.release();
    const free = await loop.runLiveAuditTick({ store: recordingStore(), sites: [liveSite()], now: NOW, ...parts });
    assert.equal(free.ran, true);
    // It was released after the pass, so a new holder gets it at once.
    const after = await emailStore.acquireLease('seo-live-audit', 60_000);
    assert.ok(after);
    await after.release();
  } finally {
    await setSwitches();
  }
});

// --- follow-up: an unsent digest is kept

test('the owner notifier throws while mail is not set up, so the digest stays pending and is retried', async () => {
  await setSwitches({ healthDigest: AUTO });
  try {
    const sent = [];
    let ready = false;
    const notifier = loop.createHealthDigestNotifier({
      canSend: () => ready,
      send: async (mail) => { sent.push(mail); },
      to: () => 'owner@example.invalid',
    });
    await assert.rejects(() => notifier({ subject: 's', text: 't' }), (error) => error.code === 'mail-not-configured');
    assert.deepEqual(sent, []);
    const store = recordingStore();
    const page = pageFetch({ headers: { 'x-robots-tag': 'noindex' } });
    const run = (now) => loop.runLiveAuditTick({ store, sites: [liveSite()], now, fetchImpl: page.impl, sleep: async () => {}, notifyOwner: notifier });
    const first = await run(NOW);
    assert.equal(first.health.notified, false);
    assert.equal(store.globals.health.pendingMail.day, '2026-06-15');
    assert.notEqual(store.globals.health.lastDigestDay, '2026-06-15');
    const probes = page.calls.length;
    ready = true;
    const second = await run(NOW + 60 * 60 * 1000);
    assert.equal(second.health.notified, true);
    assert.equal(page.calls.length, probes, 'the retry does not probe again');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, 'owner@example.invalid');
    assert.equal(sent[0].bcc, false);
    assert.equal(store.globals.health.lastDigestDay, '2026-06-15');
    assert.equal(store.globals.health.pendingMail, null);
  } finally {
    await setSwitches();
  }
});

test('the owner notifier sends the digest with a default subject and no bcc when mail is ready', async () => {
  const sent = [];
  const notifier = loop.createHealthDigestNotifier({ canSend: () => true, send: async (mail) => { sent.push(mail); }, to: 'owner@example.invalid' });
  await notifier({ text: 'body' });
  assert.deepEqual(sent, [{ to: 'owner@example.invalid', subject: 'Nettsteder: daglig status', text: 'body', bcc: false }]);
});

test('server.js builds its digest sender from the notifier and keeps no silent return', () => {
  const source = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  assert.match(source, /const notifyOwnerOfSeoHealth = createHealthDigestNotifier\(/);
  assert.doesNotMatch(source, /async function notifyOwnerOfSeoHealth/);
  assert.match(source, /canSend: \(\) => emailLib\.canSendEmail\(\)/);
});

// --- follow-up: more pins

test('the loader reads the production hub when no list is passed, and keeps only live sites', async () => {
  hubData.createSite({ name: 'Prod Alpha', domain: 'prodalpha.example.invalid', site_key: 'prodalpha', websitePlan: 'tier-2-seo', deliveryPhase: 'client' });
  hubData.createSite({ name: 'Prod Dev', domain: 'proddev.example.invalid', site_key: 'proddev', websitePlan: 'tier-2-seo', deliveryPhase: 'development' });
  const store = recordingStore();
  const loaded = loop.loadLiveSites({ store });
  assert.ok(loaded.some((row) => row.site_key === 'prodalpha' && row.live === true));
  assert.ok(!loaded.some((row) => row.site_key === 'proddev'));
  assert.ok(store.calls.includes('read:prodalpha'));
  // The tick reaches the same loader when it is not handed a list.
  await setSwitches({ liveAudit: SHADOW });
  try {
    let seen = null;
    const result = await loop.runLiveAuditTick({ store, now: NOW, runAudit: async ({ sites }) => { seen = sites; return { results: [] }; }, acquire: fakeLease().acquire });
    assert.equal(result.ran, true);
    assert.ok(seen.some((row) => row.site_key === 'prodalpha'));
    assert.ok(!seen.some((row) => row.site_key === 'proddev'));
  } finally {
    await setSwitches();
  }
});

test('the starter hands the owner notifier to every tick, and the boot delay and interval are 7 minutes and 6 hours', async () => {
  const seen = [];
  const notifyOwner = async () => {};
  const quick = loop.startLiveAuditLoop({ firstDelayMs: 5, everyMs: 20, notifyOwner, tickImpl: async (args) => { seen.push(args); }, logger: null });
  await new Promise((resolve) => setTimeout(resolve, 80));
  quick.stop();
  assert.ok(seen.length >= 2, 'the interval keeps ticking');
  assert.ok(seen.every((args) => args.notifyOwner === notifyOwner));
  const timers = [];
  const realSet = globalThis.setTimeout;
  const realSetInterval = globalThis.setInterval;
  const realClear = globalThis.clearTimeout;
  const realClearInterval = globalThis.clearInterval;
  globalThis.setTimeout = (fn, ms) => { const t = { fn, ms, kind: 'timeout', unref() {} }; timers.push(t); return t; };
  globalThis.setInterval = (fn, ms) => { const t = { fn, ms, kind: 'interval', unref() {} }; timers.push(t); return t; };
  globalThis.clearTimeout = () => {};
  globalThis.clearInterval = () => {};
  try {
    const handle = loop.startLiveAuditLoop({ tickImpl: async () => {}, logger: null });
    assert.equal(timers[0].kind, 'timeout');
    assert.equal(timers[0].ms, 7 * 60 * 1000);
    timers[0].fn();
    const interval = timers.find((row) => row.kind === 'interval');
    assert.equal(interval.ms, 6 * 60 * 60 * 1000);
    handle.stop();
  } finally {
    globalThis.setTimeout = realSet;
    globalThis.setInterval = realSetInterval;
    globalThis.clearTimeout = realClear;
    globalThis.clearInterval = realClearInterval;
  }
});

test('a held pass answers busy at once, without waiting for the running pass', async () => {
  await setSwitches({ liveAudit: SHADOW });
  try {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const runAudit = async () => { await gate; return { results: [] }; };
    const first = loop.runLiveAuditTick({ store: recordingStore(), sites: [liveSite()], now: NOW, runAudit, acquire: fakeLease().acquire });
    const quick = await Promise.race([
      loop.runLiveAuditTick({ store: recordingStore(), sites: [liveSite()], now: NOW, runAudit, acquire: fakeLease().acquire }),
      new Promise((resolve) => setTimeout(() => resolve('slow'), 1500)),
    ]);
    assert.deepEqual(quick, { ran: false, reason: 'busy' });
    release();
    await first;
  } finally {
    await setSwitches();
  }
});

test('the run route answers no-store and audits a named site that is not live', async () => {
  const page = pageFetch();
  const devSite = liveSite({ siteKey: 'devsite', canonicalHost: 'devsite.example.invalid', deliveryPhase: 'development' });
  const ctx = await routeApp({
    settings: { current: { seo: { liveAudit: SHADOW } } },
    fetchImpl: page.impl,
    getSiteByKey: (key) => (key === 'devsite' ? devSite : null),
  });
  try {
    const run = await ctx.call('POST', '/api/admin/seo/live-audit/run', { body: { siteKey: 'devsite' } });
    assert.equal(run.status, 200);
    assert.equal(run.cache, 'no-store');
    assert.equal(run.data.ok, true);
    assert.equal(run.data.mode, 'shadow');
    assert.equal(run.data.result.siteKey, 'devsite');
    assert.ok(page.calls.length > 0);
    const refused = await ctx.call('POST', '/api/admin/seo/live-audit/run', { body: { siteKey: 'devsite!' } });
    assert.equal(refused.status, 400);
    assert.equal(refused.cache, 'no-store');
  } finally {
    await ctx.close();
  }
});

test('both switches validate their paused reason and mode through the same loop', async () => {
  const current = settingsStore.getAutomationSettings({ fresh: true });
  for (const name of ['liveAudit', 'healthDigest']) {
    const bad = settingsStore.validateAutomationSettings({ seo: { [name]: { paused: 'yes' } } }, { current, by: 'test' });
    assert.equal(bad.ok, false, name);
    assert.deepEqual(bad.errors.map((row) => row.path), [`seo.${name}.paused`]);
    const paused = settingsStore.validateAutomationSettings({ seo: { [name]: { enabled: true, paused: { reason: 'checking' } } } }, { current, by: 'test' });
    assert.equal(paused.ok, true, JSON.stringify(paused.errors));
    assert.equal(paused.value.seo[name].paused.reason, 'checking');
    assert.equal(paused.value.seo[name].paused.by, 'test');
    assert.equal(loop.liveAuditSwitchMode(paused.value, name), 'paused');
    const resumed = settingsStore.validateAutomationSettings({ seo: { [name]: { paused: null } } }, { current: paused.value, by: 'test' });
    assert.equal(resumed.value.seo[name].paused, null);
    assert.equal(loop.liveAuditSwitchMode(resumed.value, name), 'shadow');
  }
});
