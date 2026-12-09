// SEO health: live noindex probe, ledger burn, stale blog pulls, owner digest.
// Every host is invented (example.invalid). Fetch is injected; nothing is opened on the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const homeHtml = readFileSync(fileURLToPath(new URL('./fixtures/seo-ops/health/alpha-home.html', import.meta.url)), 'utf8');
const robotsTxt = readFileSync(fileURLToPath(new URL('./fixtures/seo-ops/health/robots-with-sitemap.txt', import.meta.url)), 'utf8');

const { probeSeoLive } = await import('../lib/seo-ops/live-probe.js');
const { computeSeoHealth, buildOwnerDigest, runSeoHealthDigest } = await import('../lib/seo-ops/health.js');

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const NOW = Date.parse('2026-06-15T12:00:00.000Z');
const noop = async () => {};

function entitled(extra = {}) {
  return {
    siteKey: 'alpha',
    live: true,
    canonicalHost: 'alpha.example.invalid',
    websitePlan: 'tier-2-seo',
    ...extra,
  };
}

function fakeFetch({ headers = {}, html = homeHtml, robots = robotsTxt, failHosts = new Set() } = {}) {
  const calls = [];
  const impl = async (url, opts = {}) => {
    const href = String(url);
    calls.push({ url: href, respectRobots: opts.respectRobots });
    const host = new URL(href).hostname;
    if (failHosts.has(host)) throw new Error(`down ${host}`);
    if (href.includes('/robots.txt')) {
      return { ok: true, status: 200, headers: { 'content-type': 'text/plain' }, text: () => robots };
    }
    return { ok: true, status: 200, headers: { 'content-type': 'text/html; charset=utf-8', ...headers }, text: () => html };
  };
  return { impl, calls };
}

function delivered(id, at, status = 'delivered') {
  return {
    id,
    siteKey: 'alpha',
    status,
    keyword: 'oppdiktet frase',
    statuses: [{ status: 'queued', at }, { status, at }],
    createdAt: at,
    updatedAt: at,
  };
}

function burnEntries(now) {
  const entries = [];
  for (let i = 0; i < 14; i += 1) entries.push({ at: new Date(now - i * DAY).toISOString(), costUsd: 1 });
  return entries;
}

function codes(alerts, code) {
  return (alerts || []).filter((alert) => alert.code === code);
}

test('a live site that sends X-Robots-Tag noindex raises one live-noindex alert from one probe', async () => {
  const fetched = fakeFetch({ headers: { 'x-robots-tag': 'noindex' } });
  const site = entitled();
  const probe = await probeSeoLive({ site, fetchImpl: fetched.impl, now: NOW });
  assert.equal(probe.ok, false);
  assert.equal(codes(probe.alerts, 'noindex-header').length, 1);
  assert.ok(probe.alerts.every((alert) => alert.detail.length <= 200));
  assert.equal(fetched.calls.find((call) => !call.url.endsWith('/robots.txt')).respectRobots, false);
  assert.equal(fetched.calls.find((call) => call.url.endsWith('/robots.txt')).respectRobots, true);
  const health = computeSeoHealth({
    sites: [{ ...site, probe }],
    ledger: { entries: [], balance: { usd: 100 } },
    settings: { balanceFloorUsd: 5 },
    now: NOW,
  });
  assert.equal(codes(health.alerts, 'live-noindex').length, 1);
  assert.equal(health.alerts.filter((alert) => alert.siteKey === 'alpha' && alert.code === 'live-noindex').length, 1);

  const both = fakeFetch({
    headers: { 'x-robots-tag': `noindex, nofollow ${'x'.repeat(400)}` },
    html: homeHtml.replace('index,follow', 'noindex, nofollow'),
  });
  const probeBoth = await probeSeoLive({ site, fetchImpl: both.impl, now: NOW });
  assert.equal(codes(probeBoth.alerts, 'noindex-header').length, 1);
  assert.equal(codes(probeBoth.alerts, 'noindex-meta').length, 1);
  assert.ok(probeBoth.alerts.every((alert) => alert.detail.length <= 200));
  const collapsed = computeSeoHealth({
    sites: [{ ...site, probe: probeBoth }],
    ledger: { entries: [], balance: { usd: 100 } },
    settings: { balanceFloorUsd: 5 },
    now: NOW,
  });
  assert.equal(codes(collapsed.alerts, 'live-noindex').length, 1);

  const state = {};
  const sent = [];
  const run = await runSeoHealthDigest({
    sites: [site],
    ledger: { entries: [], balance: { usd: 100 } },
    settings: { balanceFloorUsd: 5 },
    safeMode: false,
    fetchImpl: fetched.impl,
    notifyOwner: async (digest) => { sent.push(digest); },
    now: NOW,
    state,
    sleep: noop,
  });
  assert.equal(codes(run.health.alerts, 'live-noindex').length, 1);
  assert.equal(run.probed, 1);
  assert.equal(sent.length, 1);
});

test('a blog pull without an ack older than 48 hours raises one stale-pull alert and a 47 hour pull raises none', () => {
  const oldAt = new Date(NOW - 49 * HOUR).toISOString();
  const freshAt = new Date(NOW - 47 * HOUR).toISOString();
  const health = computeSeoHealth({
    sites: [{
      siteKey: 'alpha',
      blogQueue: [
        delivered('old', oldAt),
        delivered('fresh', freshAt),
        delivered('done', oldAt, 'published'),
        delivered('waiting', oldAt, 'pending-client'),
      ],
    }],
    ledger: { entries: [], balance: { usd: 100 } },
    settings: { balanceFloorUsd: 5 },
    now: NOW,
  });
  assert.equal(codes(health.alerts, 'stale-pull').length, 1);
  assert.equal(health.alerts.find((alert) => alert.code === 'stale-pull').siteKey, 'alpha');

  const none = computeSeoHealth({
    sites: [{ siteKey: 'beta', blogQueue: [delivered('only-fresh', freshAt)] }],
    ledger: { entries: [], balance: { usd: 100 } },
    settings: { balanceFloorUsd: 5 },
    now: NOW,
  });
  assert.equal(codes(none.alerts, 'stale-pull').length, 0);
});

test('a burn series projects the floor date and alerts at 7 days but not at 8', () => {
  const now = Date.parse('2026-06-01T00:00:00.000Z');
  const entries = burnEntries(now);
  const at7 = computeSeoHealth({
    sites: [],
    ledger: { entries, balance: { usd: 7, at: new Date(now).toISOString() } },
    settings: { balanceFloorUsd: 0 },
    now,
  });
  assert.equal(at7.ledger.burnPerDay, 1);
  assert.equal(at7.ledger.projectedFloorDate, '2026-06-08');
  assert.equal(codes(at7.alerts, 'balance-projected-floor').length, 1);
  assert.equal(at7.alerts.find((alert) => alert.code === 'balance-projected-floor').siteKey, null);

  const at8 = computeSeoHealth({
    sites: [],
    ledger: { entries, balance: { usd: 8, at: new Date(now).toISOString() } },
    settings: { balanceFloorUsd: 0 },
    now,
  });
  assert.equal(at8.ledger.projectedFloorDate, '2026-06-09');
  assert.equal(codes(at8.alerts, 'balance-projected-floor').length, 0);

  const idle = computeSeoHealth({
    sites: [],
    ledger: { entries: [{ at: new Date(now - 20 * DAY).toISOString(), costUsd: 9 }], balance: { usd: 1 } },
    settings: { balanceFloorUsd: 0 },
    now,
  });
  assert.equal(idle.ledger.burnPerDay, 0);
  assert.equal(idle.ledger.projectedFloorDate, null);
  assert.equal(codes(idle.alerts, 'balance-projected-floor').length, 0);
});

test('the digest is null when there are no alerts', async () => {
  const health = computeSeoHealth({
    sites: [entitled()],
    ledger: { entries: [], balance: { usd: 100 } },
    settings: { balanceFloorUsd: 5 },
    now: NOW,
  });
  assert.equal(health.alerts.length, 0);
  assert.equal(buildOwnerDigest(health), null);
  const sent = [];
  const fetched = fakeFetch();
  const run = await runSeoHealthDigest({
    sites: [entitled()],
    ledger: { entries: [], balance: { usd: 100 } },
    settings: { balanceFloorUsd: 5 },
    safeMode: false,
    fetchImpl: fetched.impl,
    notifyOwner: async (digest) => { sent.push(digest); },
    now: NOW,
    state: {},
    sleep: noop,
  });
  assert.equal(run.digest, null);
  assert.equal(sent.length, 0);
  assert.equal(run.notified, false);
});

test('two runs on the same day send one digest', async () => {
  const fetched = fakeFetch({ headers: { 'x-robots-tag': 'noindex' } });
  const state = {};
  const sent = [];
  const input = {
    sites: [entitled()],
    ledger: { entries: [], balance: { usd: 100 } },
    settings: { balanceFloorUsd: 5 },
    safeMode: false,
    fetchImpl: fetched.impl,
    notifyOwner: async (digest) => { sent.push(digest); },
    now: NOW,
    state,
    sleep: noop,
  };
  const first = await runSeoHealthDigest(input);
  const second = await runSeoHealthDigest(input);
  assert.equal(sent.length, 1);
  assert.equal(first.notified, true);
  assert.equal(second.notified, false);
  assert.equal(typeof sent[0].subject, 'string');
  assert.equal(typeof sent[0].text, 'string');
  assert.match(sent[0].subject, /SEO-helse/);
  assert.match(sent[0].text, /alpha/);
  assert.equal(sent[0].text.includes('example.invalid'), false);
  assert.ok(sent[0].text.split('\n').length <= 40);
  assert.equal(state.lastDigestDay, '2026-06-15');
});

test('safe mode fetches nothing and sends nothing', async () => {
  let fetched = 0;
  let sent = 0;
  const result = await runSeoHealthDigest({
    sites: [entitled()],
    ledger: { entries: burnEntries(NOW), balance: { usd: 1 } },
    settings: { balanceFloorUsd: 0 },
    safeMode: true,
    fetchImpl: async () => { fetched += 1; return { ok: true, status: 200, headers: { 'x-robots-tag': 'noindex' }, text: () => homeHtml }; },
    notifyOwner: async () => { sent += 1; },
    now: NOW,
    state: {},
    sleep: noop,
  });
  assert.deepEqual(result, { skipped: 'safe-mode' });
  assert.equal(fetched, 0);
  assert.equal(sent, 0);
});

test('a failing probe on one site does not stop the others', async () => {
  const fetched = fakeFetch({
    headers: { 'x-robots-tag': 'noindex' },
    failHosts: new Set(['down.example.invalid']),
  });
  const run = await runSeoHealthDigest({
    sites: [
      entitled({ siteKey: 'down', canonicalHost: 'down.example.invalid' }),
      entitled({ siteKey: 'beta', canonicalHost: 'beta.example.invalid' }),
    ],
    ledger: { entries: [], balance: { usd: 100 } },
    settings: { balanceFloorUsd: 5 },
    safeMode: false,
    fetchImpl: fetched.impl,
    notifyOwner: async () => {},
    now: NOW,
    state: {},
    sleep: noop,
  });
  assert.equal(run.probed, 2);
  assert.ok(fetched.calls.some((call) => call.url.includes('beta.example.invalid')));
  const live = codes(run.health.alerts, 'live-noindex');
  assert.equal(live.length, 1);
  assert.equal(live[0].siteKey, 'beta');
  const down = run.health.sites.find((row) => row.siteKey === 'down');
  assert.equal(down.probe.alerts[0].code, 'unreachable');
});

test('a site without the live audit feature is not fetched and the digest is not sent', async () => {
  let fetched = 0;
  let sent = 0;
  const result = await runSeoHealthDigest({
    sites: [{ siteKey: 'alpha', live: true, canonicalHost: 'alpha.example.invalid', websitePlan: 'tier-1-standard' }],
    ledger: { entries: [], balance: { usd: 1 } },
    settings: { balanceFloorUsd: 0 },
    safeMode: false,
    fetchImpl: async () => { fetched += 1; throw new Error('should not fetch'); },
    notifyOwner: async () => { sent += 1; },
    now: NOW,
    state: {},
    sleep: noop,
  });
  assert.deepEqual(result, { skipped: 'feature-off' });
  assert.equal(fetched, 0);
  assert.equal(sent, 0);
});

test('probe detail stays within 200 characters and a thrown fetch does not escape the probe', async () => {
  const huge = fakeFetch({ headers: { 'x-robots-tag': `noindex ${'y'.repeat(500)}` } });
  const probe = await probeSeoLive({ site: entitled(), fetchImpl: huge.impl, now: NOW });
  assert.ok(probe.alerts.every((alert) => typeof alert.detail === 'string' && alert.detail.length <= 200));
  const thrown = await probeSeoLive({
    site: entitled(),
    fetchImpl: async () => { throw new Error(`boom ${'z'.repeat(400)}`); },
    now: NOW,
  });
  assert.equal(thrown.ok, false);
  assert.equal(thrown.alerts[0].code, 'unreachable');
  assert.ok(thrown.alerts[0].detail.length <= 200);
  const missing = await probeSeoLive({ site: { siteKey: 'alpha' }, fetchImpl: async () => { throw new Error('no'); }, now: NOW });
  assert.equal(missing.alerts[0].code, 'unreachable');
});

test('canonical host mismatch and a robots file without a sitemap are probe alerts', async () => {
  const html = homeHtml.replace('https://alpha.example.invalid/', 'https://other.example.invalid/');
  const fetched = fakeFetch({ html, robots: 'User-agent: *\nDisallow:\n' });
  const probe = await probeSeoLive({ site: entitled(), fetchImpl: fetched.impl, now: NOW });
  assert.equal(codes(probe.alerts, 'canonical-mismatch').length, 1);
  assert.equal(codes(probe.alerts, 'robots-no-sitemap').length, 1);
  const health = computeSeoHealth({
    sites: [{ ...entitled(), probe }],
    ledger: { entries: [], balance: { usd: 100 } },
    settings: { balanceFloorUsd: 5 },
    now: NOW,
  });
  assert.equal(codes(health.alerts, 'live-noindex').length, 0);
});

test('cap hits and a failed report each raise an alert', () => {
  const health = computeSeoHealth({
    sites: [{
      siteKey: 'alpha',
      websitePlan: 'tier-2-seo',
      reports: [{ status: 'failed', generatedAt: new Date(NOW - DAY).toISOString() }, { status: 'ok', generatedAt: new Date(NOW - DAY).toISOString() }],
      llmCapHits: [{ at: new Date(NOW - HOUR).toISOString() }],
    }],
    ledger: {
      entries: [],
      balance: { usd: 100 },
      alerts: [{ key: 'monthly', kind: 'monthly', at: new Date(NOW - HOUR).toISOString() }],
    },
    settings: { balanceFloorUsd: 5 },
    now: NOW,
  });
  assert.equal(codes(health.alerts, 'report-failed').length, 1);
  assert.equal(codes(health.alerts, 'cap-hit').length, 2);
  assert.equal(health.capHits.length, 2);
});

test('job rows record the last success and how many runs were due in 30 days', () => {
  const ran = new Date(NOW - 10 * DAY).toISOString();
  const health = computeSeoHealth({
    sites: [{
      siteKey: 'alpha',
      websitePlan: 'tier-2-seo',
      ranks: { snapshots: [{ ranAt: ran, keywords: [{ organic: { position: 3 }, maps: { position: 1 } }] }] },
    }],
    ledger: { entries: [], balance: { usd: 100 } },
    settings: { balanceFloorUsd: 5, rankCadenceDays: { 'tier-2-seo': 14 } },
    now: NOW,
  });
  const jobs = health.sites[0].jobs;
  assert.equal(jobs['rank-tracker.organic'].lastSuccess, ran);
  assert.equal(jobs['rank-tracker.organic'].done, 1);
  assert.equal(jobs['rank-tracker.organic'].due, 2);
  assert.equal(jobs.report.done, 0);
  assert.equal(jobs.report.lastSuccess, null);
});

test('the digest groups alerts and stays within 40 lines without copying a name or address', () => {
  const pulls = Array.from({ length: 45 }, (_, i) => delivered(`p${i}`, new Date(NOW - 50 * HOUR).toISOString()));
  const health = computeSeoHealth({
    sites: [{
      siteKey: 'alpha',
      name: 'Ada Eksempel',
      email: 'ada@example.invalid',
      blogQueue: pulls,
    }],
    ledger: { entries: [], balance: { usd: 100 } },
    settings: { balanceFloorUsd: 5 },
    now: NOW,
  });
  const digest = buildOwnerDigest(health);
  assert.equal(codes(health.alerts, 'stale-pull').length, 45);
  const lines = digest.text.split('\n');
  assert.ok(lines.length <= 40);
  assert.ok(lines.length >= 2);
  assert.match(digest.text, /Middels/);
  assert.match(digest.text, /alpha/);
  assert.equal(digest.text.includes('Ada'), false);
  assert.equal(digest.text.includes('ada@example.invalid'), false);
  assert.equal(digest.text.includes('oppdiktet'), false);
  assert.match(digest.subject, /45 varsler/);
});

test('at most 60 live sites are probed, one request apart', async () => {
  const sites = Array.from({ length: 61 }, (_, i) => entitled({
    siteKey: `s${i}`,
    canonicalHost: `s${i}.example.invalid`,
  }));
  const calls = [];
  let gaps = 0;
  await runSeoHealthDigest({
    sites,
    ledger: { entries: [], balance: { usd: 100 } },
    settings: { balanceFloorUsd: 5 },
    safeMode: false,
    fetchImpl: async (url) => {
      calls.push(String(url));
      return { ok: true, status: 200, headers: {}, text: () => (String(url).includes('/robots.txt') ? robotsTxt : homeHtml) };
    },
    notifyOwner: async () => {},
    now: NOW,
    state: {},
    sleep: async () => { gaps += 1; },
  });
  const hosts = new Set(calls.map((url) => new URL(url).hostname));
  assert.equal(hosts.size, 60);
  assert.equal(hosts.has('s60.example.invalid'), false);
  assert.equal(calls.length, 120);
  assert.equal(gaps, 119);
});
