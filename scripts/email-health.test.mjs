// Bounce-rate suspension, the unsuspend route, alerts (one per window, sendEmail only) and the
// CMS heartbeat email block. The platform starts off; a test that needs it switches it on.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-email-health-'));
process.env.APP_DATA_DIR = dataDir;

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const store = await import('../data/email-store.js');
const { createEmailLog } = await import('../lib/email-log.js');
const health = await import('../lib/email-health.js');
const alerts = await import('../lib/email-alerts.js');
const auth = await import('../lib/email-site-auth.js');
const { registerEmailHubRoutes } = await import('../lib/routes/email-hub-routes.js');
const { getStore, retentionText } = await import('../lib/personal-data.js');

const T0 = Date.parse('2026-11-06T08:00:00.000Z');
const log = createEmailLog({ flushMs: 0, dir: join(dataDir, 'email-log'), now: () => T0 });
health.setEmailHealthLog(log);
health.useEmailHealthClock(() => T0);

const SITES = [
  { id: 'site_hot', site_key: 'pk-hot' },
  { id: 'site_cool', site_key: 'pk-cool' },
  { id: 'site_beat', site_key: 'pk-beat' },
];
const hub = {
  getSiteById: (id) => SITES.find((site) => site.id === id) || null,
  getSiteByKey: (key) => SITES.find((site) => site.site_key === key) || null,
  getAllSites: () => SITES,
};

function seed(siteId, sent, bounces) {
  for (let i = 0; i < sent; i += 1) {
    log.appendMessage({
      id: `${siteId}-m${i}`,
      siteId,
      kind: 'welcome',
      to: `p${i}@example.com`,
      status: 'accepted',
      createdAt: new Date(T0).toISOString(),
    });
  }
  for (let i = 0; i < bounces; i += 1) {
    log.appendEvent({
      messageId: `${siteId}-m${i}`,
      t: 'hardBounce',
      at: new Date(T0).toISOString(),
      siteId,
    });
  }
}

test('a site at or above the bounce rate is suspended, and unsuspend keeps the old window from putting it back', async () => {
  await store.saveEmailSettings({ enabled: true });
  seed('site_hot', 100, 5);
  seed('site_cool', 100, 4);
  await health.emailHealthSettled();
  assert.equal(store.readEmailSite('site_hot').suspended?.reason, 'bounce-rate');
  assert.equal(store.readEmailSite('site_cool').suspended, null);
  assert.equal(store.readEmailSite('site_other').suspended, null);
  const sitesPath = join(dataDir, 'email-sites.json');
  const suspendedFile = readFileSync(sitesPath, 'utf8');
  await store.saveEmailSettings({ enabled: false });
  const app = express();
  app.use(express.json());
  const adminAuth = (req, res, next) => (req.get('authorization') === 'Bearer staff' ? next() : res.status(401).json({ message: 'Unauthorized' }));
  registerEmailHubRoutes(app, { adminAuth, hub }, { now: () => T0 + 1000, startJobs: false });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (headers) => fetch(`${base}/api/admin/email/sites/site_hot/unsuspend`, { method: 'POST', headers });
  try {
    const off = await post({ authorization: 'Bearer staff' });
    assert.equal(off.status, 404);
    assert.equal((await off.json()).code, 'disabled');
    assert.equal(readFileSync(sitesPath, 'utf8'), suspendedFile, 'off: the site row is not written');

    await store.saveEmailSettings({ enabled: true });
    const anonymous = await post({});
    assert.equal(anonymous.status, 401);
    assert.equal(store.readEmailSite('site_hot').suspended?.reason, 'bounce-rate', '401 writes nothing');

    const lifted = await post({ authorization: 'Bearer staff' });
    assert.equal(lifted.status, 200);
    const body = await lifted.json();
    assert.equal(body.suspended, null);
    assert.equal(body.suspendClearedAt, new Date(T0 + 1000).toISOString());

    for (let i = 0; i < 100; i += 1) {
      log.appendMessage({
        id: `site_hot-later-${i}`,
        siteId: 'site_hot',
        kind: 'welcome',
        to: `later${i}@example.com`,
        status: 'accepted',
        createdAt: new Date(T0 + 2000).toISOString(),
      });
    }
    health.useEmailHealthClock(() => T0 + 2000);
    const sweep = await health.sweepEmailHealth();
    assert.equal(sweep.ran, true);
    assert.equal(store.readEmailSite('site_hot').suspended, null, 'the old bounces do not suspend the site again');
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('each alert is mailed once per window, and only through the stub, and not while the platform is off', async () => {
  const settings = {
    enabled: true,
    alerts: { recipients: ['ops@example.invalid'], staleTickMinutes: 30, webhookSilenceHours: 24, quotaWarnRatio: 0.7 },
    health: { bounceRate: 0.05, complaintRate: 0.003, minSent: 50, windowHours: 24 },
  };
  const cases = [
    { name: 'stalled-engine', heartbeats: { site_hot: { lastTickAt: new Date(T0 - 31 * 60 * 1000).toISOString() } }, signals: {}, window: 30 * 60 * 1000 },
    { name: 'stale-webhook', heartbeats: {}, signals: { sentWhileQuiet: true, lastEventAt: new Date(T0 - 25 * 60 * 60 * 1000).toISOString() }, window: 24 * 60 * 60 * 1000 },
    { name: 'quota-warning', heartbeats: {}, signals: { quotaUsed: 80, quotaLimit: 100 }, window: 24 * 60 * 60 * 1000 },
    { name: 'suspension', heartbeats: {}, signals: { suspendedSiteIds: ['site_hot'] }, window: 24 * 60 * 60 * 1000 },
  ];
  let calls = 0;
  const send = async (message) => {
    calls += 1;
    assert.equal(message.to[0], 'ops@example.invalid');
    assert.equal(message.html, undefined);
  };
  const off = await alerts.sweepEmailAlerts({
    now: T0,
    settings: { ...settings, enabled: false },
    send,
    heartbeats: cases[0].heartbeats,
    signals: {},
  });
  assert.equal(off.skipped, true);
  assert.equal(calls, 0, 'nothing is sent while the platform is off');

  for (const item of cases) {
    const before = calls;
    const first = await alerts.sweepEmailAlerts({ now: T0, settings, send, heartbeats: item.heartbeats, signals: item.signals });
    const second = await alerts.sweepEmailAlerts({ now: T0 + 1000, settings, send, heartbeats: item.heartbeats, signals: item.signals });
    assert.equal(first.mailed.length, 1, item.name);
    assert.equal(first.mailed[0].kind, item.name);
    assert.equal(second.mailed.length, 0, `${item.name} stays one inside the window`);
    assert.equal(calls, before + 1, item.name);
    const later = await alerts.sweepEmailAlerts({ now: T0 + item.window + 1000, settings, send, heartbeats: item.heartbeats, signals: item.signals });
    assert.equal(later.mailed.length, 1, `${item.name} can fire again after the window`);
    assert.equal(calls, before + 2, item.name);
  }
  const history = alerts.readEmailAlertState().history;
  assert.ok(history.length >= 1);
  for (const row of history) assert.deepEqual(Object.keys(row).sort(), ['at', 'kind', 'siteId']);
});

test('the heartbeat email block is stored only with that site\'s emailKey, and not while the platform is off', async () => {
  const site = { id: 'site_beat', site_key: 'pk-beat' };
  await auth.issuePending(site.id, { now: T0 });
  const key = store.readEmailSiteKeys()[site.id].pending.key;
  await auth.confirmProvision(key, { now: T0 });
  const block = { mode: 'auto', provisioned: true, keyId: 'k1', lastTickAt: '2026-11-06T07:00:00.000Z', dueSteps: 2, lastError: 'none', ignored: 'nope' };
  await store.saveEmailSettings({ enabled: false });
  assert.equal(alerts.storeEmailHeartbeat(site.id, block, { presented: key, now: T0 }), false);
  assert.deepEqual(alerts.readEmailHeartbeats(), {});
  await store.saveEmailSettings({ enabled: true });
  const req = { get: (name) => (name === 'x-email-key' ? '' : ''), body: { email: block } };
  assert.equal(alerts.noteCmsEmailHeartbeat(req, site, { now: T0 }), false);
  assert.deepEqual(alerts.readEmailHeartbeats(), {}, 'a missing key leaves the store unchanged');
  assert.equal(alerts.storeEmailHeartbeat(site.id, block, { presented: 'not-a-key', now: T0 }), false);
  assert.deepEqual(alerts.readEmailHeartbeats(), {});
  assert.equal(alerts.storeEmailHeartbeat(site.id, block, { presented: key, now: T0 }), true);
  const stored = alerts.readEmailHeartbeats()[site.id];
  assert.equal(stored.mode, 'auto');
  assert.equal(stored.provisioned, true);
  assert.equal(stored.dueSteps, 2);
  assert.equal(stored.ignored, undefined);
});

test('suppression rows and alert history are in the personal-data registry', () => {
  for (const id of ['email-log', 'email-suppressions', 'email-alert-history']) {
    assert.ok(getStore(id), id);
  }
  assert.match(retentionText('email-alert-history'), /90/);
  const ids = ['email-log', 'email-suppressions', 'email-alert-history'];
  const check = (present) => {
    for (const id of ids) if (!present.includes(id)) throw new Error(`missing ${id}`);
  };
  check(ids);
  assert.throws(() => check(ids.filter((id) => id !== 'email-suppressions')));
  assert.throws(() => check(ids.filter((id) => id !== 'email-alert-history')));
  assert.throws(() => check(ids.filter((id) => id !== 'email-log')));
});

test('the new e-mail modules have no top-level await', () => {
  const files = ['lib/email-webhook.js', 'lib/email-health.js', 'lib/email-alerts.js', 'lib/email-account-sync.js', 'lib/email-claims.js'];
  for (const file of files) {
    for (const line of readFileSync(join(root, file), 'utf8').split('\n')) {
      assert.doesNotMatch(line, /^await\b/, file);
      assert.doesNotMatch(line, /^(?:export\s+)?(?:const|let|var)\s+\S+\s*=\s*await\b/, file);
    }
  }
});

test('a failed alert mail does not stop the others and is not recorded as sent', async () => {
  const settings = {
    enabled: true,
    alerts: { recipients: ['ops@example.invalid'], staleTickMinutes: 30, webhookSilenceHours: 24, quotaWarnRatio: 0.7 },
    health: { bounceRate: 0.05, complaintRate: 0.003, minSent: 50, windowHours: 24 },
  };
  const old = new Date(T0 - 2 * 60 * 60 * 1000).toISOString();
  const heartbeats = { fail_s1: { lastTickAt: old }, fail_s2: { lastTickAt: old }, fail_s3: { lastTickAt: old, provisioned: false } };
  let calls = 0;
  const send = async () => {
    calls += 1;
    if (calls === 2) throw new Error('mail down');
  };
  const first = await alerts.sweepEmailAlerts({ now: T0 + 5_000_000, settings, send, heartbeats, signals: {} });
  assert.equal(first.mailed.length, 1);
  assert.equal(first.failed.length, 1);
  assert.ok(alerts.readEmailAlertState().sent['stalled:fail_s1'], 'the mailed one is recorded');
  assert.equal(alerts.readEmailAlertState().sent['stalled:fail_s2'], undefined);
  assert.equal(JSON.stringify(first.conditions).includes('fail_s3'), false, 'a site that is not provisioned raises no alert');
  const second = await alerts.sweepEmailAlerts({ now: T0 + 5_001_000, settings, send, heartbeats, signals: {} });
  assert.deepEqual(second.mailed.map((c) => c.key), ['stalled:fail_s2'], 'only the failed one is tried again');
});

test('stored heartbeat blocks of a site without an e-mail key raise no alert', () => {
  writeFileSync(alerts.emailHeartbeatPath(), JSON.stringify({ gone_site: { lastTickAt: '2020-01-01T00:00:00.000Z' } }));
  const found = alerts.currentEmailAlerts({ now: T0, settings: { alerts: {}, health: {} }, signals: {} });
  assert.equal(found.some((c) => c.key === 'stalled:gone_site'), false);
});

test('opened and delivered events do not push bounces out of the record, and complaints suspend at their own rate', async () => {
  await store.saveEmailSettings({ enabled: true });
  health.useEmailHealthClock(() => T0);
  seed('site_flood', 100, 0);
  for (let i = 0; i < 4; i += 1) log.appendEvent({ messageId: `site_flood-m${i}`, t: 'hardBounce', at: new Date(T0).toISOString(), siteId: 'site_flood' });
  for (let i = 0; i < 6000; i += 1) {
    log.appendEvent({ messageId: `site_flood-m${i % 100}`, t: i % 2 ? 'opened' : 'delivered', at: new Date(T0 + 1 + i).toISOString(), siteId: 'site_flood' });
  }
  await health.emailHealthSettled();
  assert.equal(health.healthCounts('site_flood', { now: T0 + 10_000 }).bounces, 4, 'the four bounces are still counted');
  assert.equal(store.readEmailSite('site_flood').suspended, null, 'under the rate');
  log.appendEvent({ messageId: 'site_flood-m50', t: 'hardBounce', at: new Date(T0 + 7000).toISOString(), siteId: 'site_flood' });
  await health.emailHealthSettled();
  assert.equal(store.readEmailSite('site_flood').suspended?.reason, 'bounce-rate', 'the fifth bounce reaches 5 percent');
  const rows = health.readEmailHealthState().events.site_flood;
  assert.ok(rows.length <= 5 && rows.every((row) => row.t === 'hardBounce'), 'only bounce rows are stored');

  seed('site_spam', 100, 0);
  log.appendEvent({ messageId: 'site_spam-m1', t: 'softBounce', at: new Date(T0).toISOString(), siteId: 'site_spam' });
  await health.emailHealthSettled();
  assert.equal(store.readEmailSite('site_spam').suspended, null, 'a soft bounce is transient and does not count');
  log.appendEvent({ messageId: 'site_spam-m2', t: 'spam', at: new Date(T0).toISOString(), siteId: 'site_spam' });
  await health.emailHealthSettled();
  assert.equal(store.readEmailSite('site_spam').suspended?.reason, 'complaint-rate');
});
