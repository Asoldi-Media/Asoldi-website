import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = mkdtempSync(join(tmpdir(), 'cms-rollout-'));
process.env.APP_DATA_DIR = dataDir;
process.env.PERSIST_PRODUCTION_ENV = '0';

const { saveAutomationSettings, getAutomationSettings, defaultAutomationSettings, invalidateAutomationSettingsCache } = await import('../data/automation-settings.js');
const routes = await import('../lib/routes/cms-fleet-routes.js');
const { rolloutRecordPath, normalizeRolloutJob, readRolloutRecord, ROLLOUT_JOBS_KEPT } = routes;
const { fleetStatePath } = await import('../lib/cms-fleet-monitor.js');

const KAZAL = 'Asoldi-Media/website---canary';
const REPOS = Array.from({ length: 7 }, (_, i) => `Asoldi-Media/website---s${i}`);
const sites = [
  { id: 'site-1', cms: { githubRepo: KAZAL } },
  { id: 'site-2', cms: { githubRepo: REPOS[0] } },
];
const hub = { getAllSites: () => sites, getSiteById: (id) => sites.find((s) => s.id === id) || null };

function app() {
  const adminAuth = (req, res, next) => {
    if (req.headers.authorization === 'Bearer staff') {
      req.admin = { username: 'tester' };
      return next();
    }
    return res.status(401).json({ message: 'Unauthorized' });
  };
  const a = express();
  a.use(express.json());
  routes.register(a, { adminAuth, hub, getDataDir: () => dataDir });
  return a;
}

async function withServer(fn) {
  const server = app().listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const staff = { authorization: 'Bearer staff', 'content-type': 'application/json' };
const getRollout = (base, headers = staff) => fetch(`${base}/api/admin/cms-fleet/rollout`, { headers });
const record = (base, body, headers = staff) => fetch(`${base}/api/admin/cms-fleet/rollout/record`, { method: 'POST', headers, body: JSON.stringify(body) });

function setSwitch(patch) {
  const result = saveAutomationSettings({ cmsFleetRollout: patch }, { dataDir, by: 'test' });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  invalidateAutomationSettingsCache();
}

function job(over = {}) {
  return {
    jobId: 'job-1', state: 'batch', sha: 'a'.repeat(40), targetVersion: '2.4.0', revertTarget: '2.3.1',
    canary: { repo: KAZAL, state: 'completed' },
    batches: [
      { index: 1, state: 'completed', repos: REPOS.slice(0, 3), firstBackup: '2026-11-22T08:00:00Z' },
      { index: 2, state: 'running', repos: REPOS.slice(3, 6) },
      { index: 3, state: 'queued', repos: REPOS.slice(6) },
    ],
    updatedAt: '2026-11-22T09:00:00Z',
    ...over,
  };
}

test('the switch is dark by default: {enabled:false, mode:shadow, paused:null}', () => {
  assert.deepEqual(defaultAutomationSettings().cmsFleetRollout, { enabled: false, mode: 'shadow', paused: null });
  assert.deepEqual(getAutomationSettings({ dataDir, fresh: true }).cmsFleetRollout, { enabled: false, mode: 'shadow', paused: null });
});

test('off: both routes answer 401 without credentials, 404 disabled with them, and nothing is written', async () => {
  await withServer(async (base) => {
    assert.equal((await getRollout(base, {})).status, 401);
    assert.equal((await record(base, { job: job() }, { 'content-type': 'application/json' })).status, 401);
    const res = await getRollout(base);
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { code: 'disabled' });
    const rec = await record(base, { job: job() });
    assert.equal(rec.status, 404);
    assert.deepEqual(await rec.json(), { code: 'disabled' });
  });
  assert.equal(existsSync(rolloutRecordPath({ dataDir })), false);
});

test('a paused switch counts as off', async () => {
  setSwitch({ enabled: true, paused: { reason: 'hold' } });
  await withServer(async (base) => {
    assert.equal((await getRollout(base)).status, 404);
    assert.equal((await record(base, { job: job() })).status, 404);
  });
  assert.equal(existsSync(rolloutRecordPath({ dataDir })), false);
});

test('shadow: the card data is served read only (controls false); a malformed job is refused and writes nothing', async () => {
  setSwitch({ enabled: true, mode: 'shadow', paused: null });
  await withServer(async (base) => {
    let body = await (await getRollout(base)).json();
    assert.equal(body.switch, 'shadow');
    assert.equal(body.controls, false);
    assert.equal(body.current, null);
    for (const bad of [{}, { job: null }, { job: { state: 'batch' } }, { job: { jobId: '../x' } }, { job: [] }]) {
      const res = await record(base, bad);
      assert.equal(res.status, 400, JSON.stringify(bad));
      assert.equal((await res.json()).code, 'bad-job');
    }
    assert.equal(existsSync(rolloutRecordPath({ dataDir })), false);
    assert.equal((await record(base, { job: job() })).status, 200);
    body = await (await getRollout(base)).json();
    assert.equal(body.current.jobId, 'job-1');
    assert.equal(body.current.batches.length, 3);
    assert.deepEqual(body.current.batches.map((b) => b.repos.length), [3, 3, 1]);
    assert.equal(body.history.length, 0);
  });
});

test('auto: controls are on; a later report of the same job replaces it, a new job becomes current and the old one history', async () => {
  setSwitch({ enabled: true, mode: 'auto', paused: null });
  await withServer(async (base) => {
    assert.equal((await record(base, { job: job({ state: 'completed' }) })).status, 200);
    assert.equal((await record(base, { job: job({ jobId: 'job-2', state: 'canary' }) })).status, 200);
    const body = await (await getRollout(base)).json();
    assert.equal(body.controls, true);
    assert.equal(body.current.jobId, 'job-2');
    assert.deepEqual(body.history.map((j) => j.jobId), ['job-1']);
    assert.equal(body.history[0].state, 'completed');
  });
});

test('the record keeps only the fixed fields, valid repo names and at most the last jobs', () => {
  const n = normalizeRolloutJob({
    ...job(), email: 'someone@example.com', token: 'secret',
    batches: [{ index: 1, state: 'Running', repos: ['Asoldi-Media/ok-1', 'not a repo', '../../etc/passwd', { x: 1 }], note: 'x' }],
    stopReason: 'line one\nline two', sha: 'not-a-sha', targetVersion: 'banana',
  });
  assert.equal(n.email, undefined);
  assert.equal(n.token, undefined);
  assert.equal(n.sha, undefined);
  assert.equal(n.targetVersion, undefined);
  assert.deepEqual(n.batches[0].repos, ['Asoldi-Media/ok-1']);
  assert.equal(n.batches[0].state, 'running');
  assert.equal(n.batches[0].note, undefined);
  assert.equal(n.stopReason, 'line one line two');
  assert.equal(normalizeRolloutJob({ jobId: '' }), null);
  const file = rolloutRecordPath({ dataDir });
  writeFileSync(file, JSON.stringify({ jobs: Array.from({ length: ROLLOUT_JOBS_KEPT + 5 }, (_, i) => ({ jobId: `j${i}`, state: 'completed' })) }));
  assert.equal(readRolloutRecord({ dataDir }).jobs.length, ROLLOUT_JOBS_KEPT);
  writeFileSync(file, '{broken');
  assert.deepEqual(readRolloutRecord({ dataDir }), { version: 1, jobs: [] });
});

test('a rollback below 2.3.0 that needs a restore is recorded with its flag and no revert target is invented', async () => {
  setSwitch({ enabled: true, mode: 'auto', paused: null });
  rmSync(rolloutRecordPath({ dataDir }), { force: true });
  await withServer(async (base) => {
    assert.equal((await record(base, { job: job({ jobId: 'job-9', state: 'needs_restore', revertTarget: '2.2.0', needsDeveloperRestore: true, stopReason: 'migration damage below 2.3.0' }) })).status, 200);
    const body = await (await getRollout(base)).json();
    assert.equal(body.current.needsDeveloperRestore, true);
    assert.equal(body.current.state, 'needs_restore');
  });
});

test('health: the card reads the last wake ping of each repo and the hub never calls a site or the Maker', async () => {
  rmSync(rolloutRecordPath({ dataDir }), { force: true });
  writeFileSync(fleetStatePath({ dataDir }), JSON.stringify({ version: 1, sites: { 'site-1': { wake: { at: '2026-11-22T08:30:00Z', ok: true, status: 200, ms: 90 } }, 'site-2': { wake: { at: '2026-11-22T08:30:00Z', ok: false, status: 503, ms: 90 } } } }));
  const realFetch = globalThis.fetch;
  await withServer(async (base) => {
    assert.equal((await record(base, { job: job() })).status, 200);
    const calls = [];
    globalThis.fetch = (url, ...rest) => { calls.push(String(url)); return realFetch(url, ...rest); };
    const body = await (await getRollout(base)).json();
    globalThis.fetch = realFetch;
    assert.equal(calls.filter((u) => !u.startsWith(base)).length, 0, 'no outbound request');
    assert.equal(body.health[KAZAL].badge, 'ok');
    assert.equal(body.health[REPOS[0]].badge, 'failing');
    assert.equal(body.health[REPOS[4]].badge, 'unknown');
  });
});

test('the routes write nothing but their own record file and never touch a Hostinger env or build setting', () => {
  assert.deepEqual(readdirSync(dataDir).filter((f) => /hostinger|\.env/i.test(f)), []);
  const source = readFileSync(join(here, '../lib/routes/cms-fleet-routes.js'), 'utf8');
  assert.doesNotMatch(source, /hostinger|process\.env|child_process|\bgit push\b/i);
});

test('the card: hidden while the hub answers 404, controls only in auto, one confirm per action, no Maker call from the hub server', () => {
  const tsx = readFileSync(join(here, '../app/pages/Admin/sections/CmsFleetSection.tsx'), 'utf8');
  assert.match(tsx, /export function CmsRolloutCard/);
  assert.match(tsx, /if \(!view\) return null;/);
  assert.match(tsx, /if \(!res\.ok\) \{\s*setView\(null\)/);
  assert.match(tsx, /view\.controls \?/);
  assert.match(tsx, /window\.confirm\(confirmText\)/);
  assert.match(tsx, /fetchLocalMakerJson\('\/api\/cms-fleet\/rollout'\)/);
  assert.match(tsx, /<CmsRolloutCard targets=\{fleet\.rolloutTargets\} \/>/);
  assert.match(tsx, /No site is pushed twice/);
});

test('the card helpers: which controls each state offers', async () => {
  const src = readFileSync(join(here, '../app/pages/Admin/sections/CmsFleetSection.tsx'), 'utf8');
  const start = src.indexOf('export function rolloutAllowed');
  assert.ok(start > 0);
  // The helpers are plain TypeScript; strip the types and run them.
  const pick = (name) => {
    const i = src.indexOf(`export function ${name}`);
    let depth = 0; let j = src.indexOf('{', src.indexOf(')', i)); const k = j;
    for (; j < src.length; j++) { if (src[j] === '{') depth++; else if (src[j] === '}' && --depth === 0) break; }
    return src.slice(i, j + 1);
  };
  const strip = (code) => code
    .replace(/export function (\w+)\(([^)]*)\)(: [^{]+)?\s*\{/, (m, n, args) => `function ${n}(${args.replace(/\?:\s*[^,)=]+|:\s*[^,)=]+(?==|,|$)/g, '').replace(/\s*=\s*''/, " = ''")}) {`);
  const active = strip(pick('rolloutActive'));
  const allowed = strip(pick('rolloutAllowed')).replace(/const active =/, 'const active =');
  const fn = new Function(`${active}\n${allowed}\nreturn rolloutAllowed;`)();
  assert.deepEqual(fn(null), { start: true, resume: false, stop: false, rollback: false });
  assert.equal(fn({ state: 'canary' }).stop, true);
  assert.equal(fn({ state: 'canary' }).start, false, 'no second Start while one runs');
  assert.equal(fn({ state: 'rolled_back' }).start, true, 'a rolled back rollout needs a manual Start again');
  assert.equal(fn({ state: 'paused' }).resume, true);
  const restore = fn({ state: 'needs_restore', needsDeveloperRestore: true });
  assert.equal(restore.rollback, false, 'no automatic revert when a developer restore is needed');
  assert.equal(restore.start, false);
});

test('the card sends the inventory targets with Start, relays signals on every poll, and Resume is offered for a running job', () => {
  const tsx = readFileSync(join(here, '../app/pages/Admin/sections/CmsFleetSection.tsx'), 'utf8');
  assert.match(tsx, /action === 'start' \? \{ action, targets \} : \{ action \}/);
  assert.match(tsx, /action: 'signals', signals: rolloutSignalsOf\(healthRef\.current\)/);
  assert.match(tsx, /const rolloutTargets = useMemo\(\(\) => rolloutTargetsOf\(withRepo\)/);
  assert.match(tsx, /\(active && state !== 'rolling_back'\)/);
});

test('rolloutTargetsOf keeps sites with a repo and a domain; rolloutSignalsOf relays only failing pings', () => {
  const src = readFileSync(join(here, '../app/pages/Admin/sections/CmsFleetSection.tsx'), 'utf8');
  const pick = (name) => {
    const i = src.indexOf(`export function ${name}`);
    let depth = 0; let j = src.indexOf('{', src.indexOf(')', i)); 
    for (; j < src.length; j++) { if (src[j] === '{') depth++; else if (src[j] === '}' && --depth === 0) break; }
    return src.slice(i, j + 1);
  };
  const plain = (code) => code
    .replace(/export function (\w+)\(([^)]*)\)[^{]*\{/, (m, n, args) => `function ${n}(${args.replace(/\??:\s*[^,)=]+/g, '').replace(/\s*=\s*\[\]/, '')}) {`)
    .replace(/const (\w+): [^=]+=/g, 'const $1 =');
  const fn = new Function(`const siteGithubRepo = (s) => String(s.cms?.githubRepo || '').trim();\n${plain(pick('rolloutTargetsOf'))}\n${plain(pick('rolloutSignalsOf'))}\nreturn { rolloutTargetsOf, rolloutSignalsOf };`)();
  assert.deepEqual(fn.rolloutTargetsOf([
    { cms: { githubRepo: 'o/a' }, domain: 'https://a.example.test/' },
    { cms: { githubRepo: 'o/b' }, domain: '' },
    { cms: {}, domain: 'c.example.test' },
  ]), [{ repo: 'o/a', url: 'https://a.example.test' }]);
  const signals = fn.rolloutSignalsOf({ 'o/a': { badge: 'failing', at: '2026-12-01T00:00:00Z' }, 'o/b': { badge: 'ok', at: 'x' }, 'o/c': { badge: 'unknown' } });
  assert.deepEqual(Object.keys(signals.health), ['o/a']);
  assert.equal(signals.health['o/a'][0].flag, 'health-failing');
});
