// Site health history on the CMS fleet ping: flags, the allow-list, the off switch,
// retention, the admin routes and the personal-data registration.
//
// Run: node --test --test-concurrency=1 scripts/cms-fleet-health.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DATA_DIR = mkdtempSync(join(tmpdir(), 'asoldi-cms-health-'));
process.env.APP_DATA_DIR = DATA_DIR;
process.env.DATA_DIR = '';
process.env.PERSIST_PRODUCTION_ENV = '0';

const express = (await import('express')).default;
const hub = await import('../data/hub.js');
const monitor = await import('../lib/cms-fleet-monitor.js');
const healthRoutes = await import('../lib/routes/cms-fleet-health-routes.js');
const settingsStore = await import('../data/automation-settings.js');
const personalData = await import('../lib/personal-data.js');
const { installSafeMode, resetSafeModeForTests } = await import('../lib/safe-mode.js');

const root = dirname(fileURLToPath(import.meta.url));
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-06-01T12:00:00.000Z');
const STATE = join(DATA_DIR, monitor.CMS_FLEET_FILE);
const SITES = join(DATA_DIR, 'sites.json');
const DOWN = '127.0.0.1:4101';
const UP = '127.0.0.1:4102';

function iso(ms) {
  return new Date(ms).toISOString();
}

function writeSites(list) {
  writeFileSync(SITES, JSON.stringify(list, null, 2));
}

function cms(id, domain, name) {
  return {
    id,
    site_key: `key-${id}-0001`,
    domain,
    name,
    websitePlan: 'tier-1-standard',
    features: { users: true },
    cms: { packageVersion: '2.3.0', lastSeenAt: iso(NOW) },
  };
}

function fleetSettings(health) {
  const value = settingsStore.defaultAutomationSettings();
  value.alerts.to = 'ops@example.test';
  value.cmsFleet.wakePing = { enabled: true, paused: null };
  value.cmsFleet.health = health;
  return value;
}

const ON = () => fleetSettings({ enabled: true, mode: 'shadow', paused: null });
const OFF = () => fleetSettings({ enabled: false, mode: 'shadow', paused: null });

function reset() {
  rmSync(STATE, { force: true });
  monitor.resetCmsFleetMemoryForTests();
}

function stored() {
  return JSON.parse(readFileSync(STATE, 'utf8'));
}

function fetchFor(map) {
  return async (url) => {
    const spec = map[new URL(url).host];
    if (!spec || spec.refuse) {
      const error = new Error('connect ECONNREFUSED');
      error.code = 'ECONNREFUSED';
      throw error;
    }
    return new Response('{}', { status: spec.status || 200 });
  };
}

const quiet = { warn() {}, error() {}, log() {} };
const app = express();
app.use(express.json());
const adminAuth = (req, res, next) => {
  if (req.get('authorization') !== 'Bearer admin') return res.status(401).json({ message: 'Unauthorized' });
  req.admin = { username: 'superadmin' };
  next();
};
healthRoutes.register(app, { adminAuth, hub, getDataDir: () => DATA_DIR });
const server = await new Promise((resolve) => {
  const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
});
const base = `http://127.0.0.1:${server.address().port}`;

async function call(path, headers = { authorization: 'Bearer admin' }) {
  const res = await fetch(`${base}${path}`, { headers });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

function save(health) {
  const saved = settingsStore.saveAutomationSettings(
    { alerts: { to: 'ops@example.test' }, cmsFleet: { wakePing: { enabled: true, paused: null }, health } },
    { dataDir: DATA_DIR, by: 'test' },
  );
  assert.equal(saved.ok, true, JSON.stringify(saved.errors));
  return saved.settings;
}

test('cms fleet site health', async (t) => {
  t.after(() => {
    resetSafeModeForTests();
    server.close();
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  await t.test('three missed hourly pings flag that site, the next ok ping clears it, and the other site is untouched', async () => {
    reset();
    writeSites([
      cms('site-lumen', DOWN, 'Lumen Atelier'),
      cms('site-harbor', UP, 'Harbor Press'),
    ]);
    const mails = [];
    const sendMail = async (message) => {
      mails.push(message);
    };
    const down = { [DOWN]: { refuse: true }, [UP]: { status: 200 } };
    const ping = (now, map = down) => monitor.wakePing({
      hub,
      settings: ON(),
      now,
      fetchImpl: fetchFor(map),
      sendMail,
      log: quiet,
    });

    await ping(NOW);
    await ping(NOW + HOUR);
    let health = stored().sites['site-lumen'].health;
    assert.equal(health.down3, undefined, 'two misses are not a flag');
    assert.equal(mails.length, 0);
    assert.equal(stored().sites['site-harbor'].health.down3, undefined);

    await ping(NOW + 2 * HOUR);
    health = stored().sites['site-lumen'].health;
    assert.equal(health.rows.length, 3);
    assert.ok(health.down3.flaggedAt);
    assert.equal(health.down3.clearedAt, undefined);
    assert.equal(stored().sites['site-harbor'].health.down3, undefined, 'the other site is not flagged');
    assert.equal(mails.length, 1);
    assert.equal(mails[0].to, 'ops@example.test');
    assert.match(mails[0].text, /site-lumen/);
    assert.match(mails[0].text, /127\.0\.0\.1:4101/);
    assert.doesNotMatch(mails[0].text, /@/);

    await ping(NOW + 2 * HOUR);
    await ping(NOW + 3 * HOUR);
    assert.equal(mails.length, 1, 'the same flag does not send again');
    assert.equal(stored().sites['site-lumen'].health.down3.flaggedAt, health.down3.flaggedAt);

    await ping(NOW + 4 * HOUR, { [DOWN]: { status: 200 }, [UP]: { status: 200 } });
    const cleared = stored().sites['site-lumen'].health.down3;
    assert.equal(cleared.flaggedAt, health.down3.flaggedAt);
    assert.equal(cleared.clearedAt, iso(NOW + 4 * HOUR));
    assert.equal(mails.length, 1);
    assert.equal(stored().sites['site-harbor'].health.rows.every((row) => row.ok === true), true);
  });

  await t.test('a gap over 2.5 hours resets the run, and three slow ok pings set slow', () => {
    let health = null;
    for (const at of [NOW, NOW + 3 * HOUR, NOW + 6 * HOUR]) {
      health = monitor.applyHealthSample(health, { at: iso(at), ok: false, status: 0, ms: 8, error: 'ECONNREFUSED' }, at).health;
    }
    assert.equal(health.down3, undefined, 'a 3 hour gap is not three hourly pings');

    health = null;
    for (let i = 0; i < 3; i += 1) {
      const at = NOW + i * HOUR;
      health = monitor.applyHealthSample(health, { at: iso(at), ok: true, status: 200, ms: 3000 }, at).health;
    }
    assert.equal(health.slow, undefined, '3000 ms is not above the line');

    health = null;
    let notify = false;
    for (let i = 0; i < 3; i += 1) {
      const at = NOW + i * HOUR;
      const applied = monitor.applyHealthSample(health, { at: iso(at), ok: true, status: 200, ms: 3001 }, at);
      health = applied.health;
      notify = notify || applied.notify;
    }
    assert.equal(notify, false, 'a slow run is not a down notice');
    assert.ok(health.slow.flaggedAt);
    assert.equal(health.down3, undefined);
    const cleared = monitor.applyHealthSample(health, { at: iso(NOW + 3 * HOUR), ok: true, status: 200, ms: 40 }, NOW + 3 * HOUR).health;
    assert.ok(cleared.slow.clearedAt);
  });

  await t.test('a skipped ping writes nothing to the history and does not count', async () => {
    reset();
    writeSites([cms('site-lumen', DOWN, 'Lumen Atelier')]);
    const sendMail = async () => {
      throw new Error('skipped ping mailed');
    };
    await monitor.wakePing({
      hub,
      settings: ON(),
      now: NOW,
      fetchImpl: fetchFor({ [DOWN]: { refuse: true } }),
      sendMail,
      log: quiet,
    });
    await monitor.wakePing({
      hub,
      settings: ON(),
      now: NOW + HOUR,
      fetchImpl: fetchFor({ [DOWN]: { refuse: true } }),
      sendMail,
      log: quiet,
    });
    writeSites([cms('site-lumen', '', 'Lumen Atelier')]);
    const before = stored().sites['site-lumen'].health.rows;
    await monitor.wakePing({ hub, settings: ON(), now: NOW + 2 * HOUR, fetchImpl: fetchFor({}), sendMail, log: quiet });
    const after = stored().sites['site-lumen'];
    assert.equal(after.wake.skipped, 'no-domain');
    assert.deepEqual(after.health.rows, before, 'a skip adds no row');
    assert.equal(after.health.down3, undefined, 'the skip is not the third miss');
  });

  await t.test('the stored row keeps only the allow-listed fields; a planted field survives a plain copy and is dropped on read and on write', async () => {
    const planted = {
      at: iso(NOW),
      ok: false,
      status: 500,
      ms: 12,
      error: 'ECONNREFUSED',
      email: 'ada@example.test',
      ip: '203.0.113.8',
      userAgent: 'Spy/1.0',
      name: 'Ada',
    };
    const copied = { ...planted };
    assert.equal(copied.email, 'ada@example.test', 'without the allow-list the planted field stays');
    assert.equal(copied.ip, planted.ip);
    const clean = monitor.normalizeHealthRow(planted);
    assert.equal(clean.email, undefined);
    assert.equal(clean.ip, undefined);
    assert.equal(clean.userAgent, undefined);
    assert.equal(clean.name, undefined);
    assert.equal(clean.error, 'refused');
    assert.deepEqual(Object.keys(clean), ['at', 'ok', 'status', 'ms', 'error']);

    reset();
    writeFileSync(STATE, JSON.stringify({
      version: 1,
      sites: {
        'site-lumen': {
          health: {
            email: 'ada@example.test',
            rows: [planted],
            down3: { flaggedAt: iso(NOW), email: 'ada@example.test', name: 'Ada' },
          },
        },
      },
    }));
    const raw = JSON.parse(readFileSync(STATE, 'utf8'));
    assert.equal(raw.sites['site-lumen'].health.rows[0].email, 'ada@example.test');
    const read = monitor.readFleetState({ dataDir: DATA_DIR }).sites['site-lumen'].health;
    assert.equal(JSON.stringify(read).includes('ada@example.test'), false);
    assert.equal(JSON.stringify(read).includes('203.0.113.8'), false);
    assert.equal(JSON.stringify(read).includes('Spy/1.0'), false);
    assert.deepEqual(Object.keys(read.down3), ['flaggedAt']);

    writeSites([cms('site-lumen', UP, 'Lumen Atelier')]);
    await monitor.wakePing({
      hub,
      settings: ON(),
      now: NOW + HOUR,
      fetchImpl: fetchFor({ [UP]: { status: 200 } }),
      sendMail: async () => {},
      log: quiet,
    });
    const written = stored().sites['site-lumen'].health;
    assert.equal(JSON.stringify(written).includes('ada@example.test'), false, 'the write drops the planted field');
    assert.equal(JSON.stringify(written).includes('203.0.113.8'), false);
    const fresh = written.rows[written.rows.length - 1];
    assert.deepEqual(Object.keys(fresh), ['at', 'ok', 'status', 'ms']);
    assert.equal(fresh.ok, true);
    assert.equal(fresh.status, 200);
  });

  await t.test('with the health switch off the ping file matches the wake-only state, the route is 404 and no health file appears', async () => {
    reset();
    writeSites([cms('site-lumen', UP, 'Lumen Atelier')]);
    const before = existsSync(STATE) ? readFileSync(STATE) : null;
    let mailed = 0;
    const result = await monitor.wakePing({
      hub,
      settings: OFF(),
      now: NOW,
      fetchImpl: fetchFor({ [UP]: { status: 200 } }),
      sendMail: async () => {
        mailed += 1;
      },
      log: quiet,
    });
    const expected = {
      version: 1,
      sites: { 'site-lumen': { wake: result.results['site-lumen'] } },
      lastReviewDay: '',
      lastReviewAt: '',
      lastDigest: null,
      flips: [],
    };
    const bytes = readFileSync(STATE, 'utf8');
    assert.equal(bytes, `${JSON.stringify(expected, null, 2)}\n`);
    assert.equal(bytes.includes('"health"'), false);
    assert.equal(mailed, 0);
    assert.equal(existsSync(join(DATA_DIR, 'cms-fleet-health.json')), false);

    reset();
    const bare = settingsStore.defaultAutomationSettings();
    bare.alerts.to = 'ops@example.test';
    bare.cmsFleet.wakePing = { enabled: true, paused: null };
    delete bare.cmsFleet.health;
    const again = await monitor.wakePing({
      hub,
      settings: bare,
      now: NOW,
      fetchImpl: fetchFor({ [UP]: { status: 200 } }),
      sendMail: async () => {
        mailed += 1;
      },
      log: quiet,
    });
    const bareExpected = {
      version: 1,
      sites: { 'site-lumen': { wake: again.results['site-lumen'] } },
      lastReviewDay: '',
      lastReviewAt: '',
      lastDigest: null,
      flips: [],
    };
    assert.equal(readFileSync(STATE, 'utf8'), `${JSON.stringify(bareExpected, null, 2)}\n`);
    assert.equal(before, null);

    save({ enabled: false, mode: 'shadow', paused: null });
    const fileBefore = readFileSync(STATE);
    const noAuth = await call('/api/admin/cms-fleet/health', {});
    assert.equal(noAuth.status, 401);
    assert.ok(readFileSync(STATE).equals(fileBefore), '401 writes nothing');
    const disabled = await call('/api/admin/cms-fleet/health');
    assert.equal(disabled.status, 404);
    assert.deepEqual(disabled.body, { code: 'disabled' });
    const disabledOne = await call('/api/admin/cms-fleet/health/site-lumen');
    assert.equal(disabledOne.status, 404);
    assert.deepEqual(disabledOne.body, { code: 'disabled' });
    assert.ok(readFileSync(STATE).equals(fileBefore));

    const paused = save({ enabled: true, mode: 'shadow', paused: { reason: 'hold' } });
    assert.equal(monitor.fleetSettings(paused).health, 'paused');
    const pausedRoute = await call('/api/admin/cms-fleet/health');
    assert.deepEqual(pausedRoute.body, { code: 'disabled' });
    const bad = settingsStore.saveAutomationSettings(
      { cmsFleet: { health: { mode: 'always' } } },
      { dataDir: DATA_DIR, by: 'test' },
    );
    assert.equal(bad.ok, false);
  });

  await t.test('rows from 29 days ago stay and rows from 31 days ago are gone after the next trim', async () => {
    reset();
    writeSites([cms('site-lumen', UP, 'Lumen Atelier')]);
    await monitor.wakePing({
      hub,
      settings: ON(),
      now: NOW,
      fetchImpl: fetchFor({ [UP]: { status: 200 } }),
      sendMail: async () => {},
      log: quiet,
    });
    assert.ok(stored().sites['site-lumen'].health.rows.length > 0);

    writeSites([cms('site-lumen', '', 'Lumen Atelier')]);
    await monitor.wakePing({
      hub,
      settings: ON(),
      now: NOW + 29 * DAY,
      fetchImpl: fetchFor({}),
      sendMail: async () => {},
      log: quiet,
    });
    assert.ok(stored().sites['site-lumen'].health.rows.length > 0, 'day 29 still has the row');
    assert.equal(stored().sites['site-lumen'].health.rows[0].at, iso(NOW));

    await monitor.wakePing({
      hub,
      settings: ON(),
      now: NOW + 31 * DAY,
      fetchImpl: fetchFor({}),
      sendMail: async () => {},
      log: quiet,
    });
    assert.equal(stored().sites['site-lumen'].health.rows.length, 0, 'a site that last answered 31 days ago has no rows left');

    let health = null;
    for (let i = 0; i < 801; i += 1) {
      const at = NOW + i * 60 * 1000;
      health = monitor.applyHealthSample(health, { at: iso(at), ok: true, status: 200, ms: 15 }, at).health;
    }
    assert.equal(health.rows.length, 800);
    assert.equal(health.rows[0].at, iso(NOW + 60 * 1000));
  });

  await t.test('the health routes refuse anonymous callers, stay disabled while off, and return the summary when on', async () => {
    reset();
    writeSites([
      cms('site-lumen', DOWN, 'Lumen Atelier'),
      cms('site-harbor', UP, 'Harbor Press'),
    ]);
    save({ enabled: true, mode: 'shadow', paused: null });
    const map = { [DOWN]: { refuse: true }, [UP]: { status: 200 } };
    const clock = Date.now() - 2 * HOUR;
    for (let i = 0; i < 3; i += 1) {
      await monitor.wakePing({
        hub,
        settings: ON(),
        now: clock + i * HOUR,
        fetchImpl: fetchFor(map),
        sendMail: async () => {},
        log: quiet,
      });
    }
    const fileBefore = readFileSync(STATE);
    const anonymous = await call('/api/admin/cms-fleet/health', {});
    assert.equal(anonymous.status, 401);
    assert.ok(readFileSync(STATE).equals(fileBefore), '401 writes nothing');

    const list = await call('/api/admin/cms-fleet/health');
    assert.equal(list.status, 200);
    const byId = Object.fromEntries(list.body.sites.map((row) => [row.siteId, row]));
    assert.equal(byId['site-lumen'].latest.ok, false);
    assert.equal(byId['site-lumen'].latest.error, 'refused');
    assert.ok(byId['site-lumen'].down3.flaggedAt);
    assert.equal(byId['site-lumen'].down3.clearedAt, undefined);
    assert.equal(byId['site-lumen'].slow, null);
    assert.equal(byId['site-lumen'].upRatio24h, 0);
    assert.equal(byId['site-harbor'].latest.ok, true);
    assert.equal(byId['site-harbor'].down3, null);
    assert.equal(byId['site-harbor'].upRatio24h, 1);
    assert.equal(byId['site-harbor'].rows, undefined, 'the list does not dump the history');

    const one = await call('/api/admin/cms-fleet/health/site-lumen');
    assert.equal(one.status, 200);
    assert.equal(one.body.siteId, 'site-lumen');
    assert.equal(one.body.rows.length, 3);
    assert.equal(one.body.rows.every((row) => row.email === undefined && row.ip === undefined), true);
    const missing = await call('/api/admin/cms-fleet/health/no-such-site');
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, undefined);
    assert.ok(readFileSync(STATE).equals(fileBefore), 'a read writes nothing');
  });

  await t.test('a down flag is not mailed while safe mode is on', async () => {
    reset();
    writeSites([cms('site-lumen', DOWN, 'Lumen Atelier')]);
    const mails = [];
    installSafeMode({
      env: { HUB_SAFE_MODE: '1' },
      ctx: { cwd: '/tmp', home: '/tmp' },
      dataDir: DATA_DIR,
      egress: false,
      log: quiet,
    });
    try {
      assert.equal((await import('../lib/safe-mode.js')).isSafeModeActive(), true);
      for (let i = 0; i < 3; i += 1) {
        await monitor.wakePing({
          hub,
          settings: ON(),
          now: NOW + i * HOUR,
          fetchImpl: fetchFor({ [DOWN]: { refuse: true } }),
          sendMail: async (message) => {
            mails.push(message);
          },
          log: quiet,
        });
      }
      assert.ok(stored().sites['site-lumen'].health.down3.flaggedAt);
      assert.equal(mails.length, 0);
    } finally {
      resetSafeModeForTests();
    }
  });

  await t.test('the health history is registered for 30 days, and a registry without it fails the check', async () => {
    const stores = await personalData.loadStoreModules();
    const ids = stores.map((store) => store.id);
    const check = (present) => {
      if (!present.includes('cms-fleet-health')) throw new Error('missing cms-fleet-health');
    };
    check(ids);
    assert.throws(() => check(ids.filter((id) => id !== 'cms-fleet-health')), /missing cms-fleet-health/);
    const store = personalData.getStore('cms-fleet-health');
    assert.ok(store);
    assert.match(personalData.retentionText('cms-fleet-health'), /30/);
    assert.ok(personalData.retentionText('cms-fleet-health').length > 20);
    assert.equal(store.files.includes('cms-fleet-monitor.json'), true);
  });

  await t.test('with the switch off, the ping still trims history older than 30 days and adds none', async () => {
    reset();
    const old = new Date(NOW - 40 * 24 * 3600 * 1000).toISOString();
    const recent = new Date(NOW - 3600 * 1000).toISOString();
    const sample = (at) => ({ at, ok: true, status: 200, ms: 20 });
    writeFileSync(STATE, `${JSON.stringify({
      version: 1,
      sites: { 'site-lumen': { health: { rows: [sample(old), sample(recent)] } } },
      lastReviewDay: '', lastReviewAt: '', lastDigest: null, flips: [],
    }, null, 2)}\n`);
    const off = settingsStore.defaultAutomationSettings();
    off.cmsFleet.wakePing = { enabled: true, paused: null };
    off.cmsFleet.health = { enabled: false, mode: 'shadow', paused: null };
    await monitor.wakePing({ hub, settings: off, now: NOW, fetchImpl: fetchFor({ [UP]: { status: 200 } }), sendMail: async () => {}, log: quiet });
    const rows = stored().sites['site-lumen'].health.rows;
    assert.equal(rows.length, 1, 'the 40 day old row is gone and no new row was added');
    assert.equal(rows[0].at, recent);
  });

  await t.test('the health route module and the monitor have no top-level await', () => {
    for (const file of ['lib/cms-fleet-monitor.js', 'lib/routes/cms-fleet-health-routes.js']) {
      const source = readFileSync(join(root, '..', file), 'utf8');
      for (const line of source.split('\n')) {
        assert.equal(line.startsWith('await '), false, `${file}: ${line}`);
        assert.equal(line.startsWith('for await'), false, `${file}: ${line}`);
        assert.doesNotMatch(line, /^(?:export\s+)?(?:const|let|var)\s+\S+\s*=\s*await\b/, file);
      }
    }
  });
});
