// The claims check route: dark by default (404 disabled before any credential check), site credential only,
// 300 checks a day per site, nothing written on any refused answer, and the lexicon check with its boundary controls.
//
// Run: node --test scripts/claims-check-route.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-claims-check-route-'));
process.env.APP_DATA_DIR = dataDir;
process.env.DATA_DIR = '';
process.env.PERSIST_PRODUCTION_ENV = '0';

const { windowsAccountName } = await import('../data/private-dir.js');
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
// Make a folder refuse new files (icacls on Windows, the mode elsewhere); root ignores modes, so those runs skip.
function refuseWrites(folder, file) {
  if (process.platform === 'win32') {
    execFileSync('icacls', [folder, '/deny', `${windowsAccountName()}:(W)`, '/Q'], { stdio: 'ignore' });
    return;
  }
  chmodSync(folder, 0o500);
  if (file) chmodSync(file, 0o400);
}
function allowWrites(folder, file) {
  if (process.platform === 'win32') {
    execFileSync('icacls', [folder, '/remove:d', windowsAccountName(), '/Q'], { stdio: 'ignore' });
    return;
  }
  if (file) chmodSync(file, 0o600);
  chmodSync(folder, 0o700);
}
const hub = await import('../data/hub.js');
const sc = await import('../lib/site-credentials.js');
const { saveAutomationSettings, getAutomationSettings, invalidateAutomationSettingsCache } = await import('../data/automation-settings.js');
const routes = await import('../lib/routes/claims-check-routes.js');

const store = sc.createSiteCredentialStore({ dataDir });
sc.setSiteCredentialStoreForTests(store);
const credential = () => randomBytes(32).toString('base64url');
const site = hub.createSite({ name: 'Eksempel Testbedrift', domain: 'enrolled.example.com' });
const siteCredential = credential();
store.enroll(site.id, siteCredential, { proofDomain: 'enrolled.example.com', proofOrigin: 'https://enrolled.example.com' });
const other = hub.createSite({ name: 'Annen Testbedrift', domain: 'other.example.com' });
const otherCredential = credential();
store.enroll(other.id, otherCredential, { proofDomain: 'other.example.com', proofOrigin: 'https://other.example.com' });
const good = { 'x-site-key': site.site_key, 'x-site-credential': siteCredential };
const otherGood = { 'x-site-key': other.site_key, 'x-site-credential': otherCredential };

function setSwitch(patch) {
  const current = getAutomationSettings();
  saveAutomationSettings({ ...current, claimsCheck: { ...current.claimsCheck, ...patch } }, { by: 'test' });
  invalidateAutomationSettingsCache?.();
}

/** Digest of every file under a folder. The data-dir digest skips daily-limits: accepted checks write only that count file. */
function snapshot(dir = dataDir) {
  const hash = createHash('sha256');
  let files = 0;
  const walk = (folder) => {
    let names;
    try {
      names = readdirSync(folder);
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    for (const name of names.sort()) {
      if (dir === dataDir && folder === dataDir && name === 'daily-limits') continue;
      const path = join(folder, name);
      if (statSync(path).isDirectory()) walk(path);
      else {
        files += 1;
        hash.update(`${path.slice(dir.length)}\0`).update(readFileSync(path));
      }
    }
  };
  walk(dir);
  return { files, digest: hash.digest('hex') };
}

async function listen(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function call(base, method, path, headers = {}, body) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = text;
  try { data = JSON.parse(text); } catch { /* keep text */ }
  return { status: res.status, data, headers: res.headers };
}

process.on('exit', () => rmSync(dataDir, { recursive: true, force: true }));

test('the switch is off by default: shape {enabled:false, mode:shadow, paused:null}', () => {
  assert.deepEqual(getAutomationSettings().claimsCheck, { enabled: false, mode: 'shadow', paused: null });
});

const app = express();
app.use(express.json());
routes.register(app);
const { server, base } = await listen(app);
test.after(() => server.close());
const PATH = '/api/hub/claims/check';
const okBody = { fields: { title: 'Kaffekopp i keramikk', description: 'En fin kopp.' } };

test('while the switch is off every request answers 404 disabled, also with a valid credential, and writes nothing', async () => {
  const before = snapshot();
  let requests = 0;
  for (const headers of [{}, good, { 'x-site-key': site.site_key }]) {
    const res = await call(base, 'POST', PATH, headers, okBody);
    requests += 1;
    assert.equal(res.status, 404);
    assert.deepEqual(res.data, { code: 'disabled' });
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }
  assert.ok(requests > 0);
  assert.deepEqual(snapshot(), before);
});

test('a paused switch counts as off', async () => {
  setSwitch({ enabled: true, paused: { reason: 'test' } });
  const res = await call(base, 'POST', PATH, good, okBody);
  assert.equal(res.status, 404);
  assert.deepEqual(res.data, { code: 'disabled' });
  assert.equal(res.headers.get('cache-control'), 'no-store');
  setSwitch({ enabled: true, paused: null });
});

test('with the switch on, a request without the site credential is 401 and writes nothing', async () => {
  setSwitch({ enabled: true, paused: null });
  const before = snapshot();
  let requests = 0;
  for (const headers of [{}, { 'x-site-key': site.site_key }, { 'x-site-key': site.site_key, 'x-site-credential': credential() }, { 'x-site-key': site.site_key, 'x-site-credential': otherCredential }, { 'x-site-credential': siteCredential }, { cookie: 'asoldi_admin=session-token' }]) {
    const res = await call(base, 'POST', PATH, headers, okBody);
    requests += 1;
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }
  assert.ok(requests > 0);
  assert.deepEqual(snapshot(), before);
});

test('a clean text passes; a regulated substance or a disease phrase in any field is refused with the term and field listed', async () => {
  const clean = await call(base, 'POST', PATH, good, okBody);
  assert.equal(clean.status, 200);
  assert.equal(clean.data.ok, true);
  assert.equal(clean.data.mode, 'shadow');
  assert.equal(clean.headers.get('cache-control'), 'no-store');
  const emptyFields = await call(base, 'POST', PATH, good, { fields: {} });
  assert.equal(emptyFields.status, 200);
  assert.equal(emptyFields.data.ok, true);
  const lex = await import('../lib/seo-ops/claims/index.js');
  const data = lex.loadClaimsData();
  const substance = data.substances.substances[0].terms[0];
  const disease = (data.diseasesEn.diseases || [])[0];
  assert.ok(substance && disease);
  for (const field of ['title', 'description', 'category', 'text']) {
    const a = await call(base, 'POST', PATH, good, { fields: { [field]: `Super ${substance} for deg` } });
    assert.equal(a.data.ok, false, field);
    assert.ok(a.data.reasons.some((r) => r.code === 'regulated-substance' && r.detail === substance && r.field === field), field);
    const b = await call(base, 'POST', PATH, good, { fields: { [field]: `Hjelper mot ${disease}` } });
    assert.equal(b.data.ok, false, field);
    assert.ok(b.data.reasons.some((r) => r.code === 'disease-claim' && r.field === field), field);
  }
});

test('boundary: register wording passes word for word and a one-word change fails; a missed condition of use fails', async () => {
  const lex = await import('../lib/seo-ops/claims/index.js');
  const claim = lex.loadClaimsData().euClaims.claims.find((c) => c.id === 'caffeine-alertness');
  assert.ok(claim);
  const pass = await call(base, 'POST', PATH, good, { statements: [claim.nb], productFacts: { perServingMg: 80 } });
  assert.equal(pass.data.ok, true, JSON.stringify(pass.data));
  assert.equal(pass.data.claims[0].status, 'authorised');
  const changed = claim.nb.replace('økt', 'kraftig økt');
  assert.notEqual(changed, claim.nb);
  const fail = await call(base, 'POST', PATH, good, { statements: [changed], productFacts: { perServingMg: 80 } });
  assert.equal(fail.data.ok, false);
  assert.equal(fail.data.claims[0].status, 'unauthorised');
  const low = await call(base, 'POST', PATH, good, { statements: [claim.nb], productFacts: { perServingMg: 10 } });
  assert.equal(low.data.ok, false);
  assert.equal(low.data.reasons[0].code, 'condition-unmet');
});

test('a malformed body is 400 and writes nothing', async () => {
  const before = snapshot();
  let requests = 0;
  for (const body of [{ fields: { title: 5 } }, { statements: [''] }, { fields: { a: 'x'.repeat(20_001) } }, { fields: ['x'] }, { fields: 'x' }, { title: 'x' }, {}, { statements: 'x' }, { fields: { a: 'ok' }, statements: 'x' }, { fields: { a: 'ok' }, productFacts: 'x' }, { productFacts: {} }]) {
    const res = await call(base, 'POST', PATH, good, body);
    requests += 1;
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }
  assert.ok(requests > 0);
  assert.deepEqual(snapshot(), before);
});

test('the checks write nothing at all, and 429 comes past 300 a day per site, with nothing written', async () => {
  const fresh = hub.createSite({ name: 'Tredje Testbedrift', domain: 'third.example.com' });
  const freshCredential = credential();
  store.enroll(fresh.id, freshCredential, { proofDomain: 'third.example.com', proofOrigin: 'https://third.example.com' });
  const good = { 'x-site-key': fresh.site_key, 'x-site-credential': freshCredential };
  const before = snapshot();
  for (let n = 0; n < 300; n += 1) {
    const res = await call(base, 'POST', PATH, good, okBody);
    assert.equal(res.status, 200);
  }
  assert.deepEqual(snapshot(), before, 'accepted checks wrote nothing');
  const limitPath = join(dataDir, 'daily-limits', 'claims-check.json');
  const saved = JSON.parse(readFileSync(limitPath, 'utf8'));
  assert.equal(saved.counts[String(fresh.id)], 300);
  const limitsBefore = snapshot(join(dataDir, 'daily-limits'));
  let requests = 0;
  for (let n = 0; n < 3; n += 1) {
    const res = await call(base, 'POST', PATH, good, okBody);
    requests += 1;
    assert.equal(res.status, 429);
    assert.equal(res.data.code, 'rate_limited');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.ok(Number(res.headers.get('retry-after')) >= 1);
  }
  assert.ok(requests > 0);
  assert.deepEqual(snapshot(join(dataDir, 'daily-limits')), limitsBefore, 'a 429 leaves the daily limit file unchanged');
  assert.deepEqual(snapshot(), before, 'refused requests wrote nothing');
  const second = await call(base, 'POST', PATH, otherGood, okBody);
  assert.equal(second.status, 200, 'another site has its own count');
});

test('the day rolls over: the count starts again', async () => {
  const { createDailySiteLimit } = await import('../lib/routes/daily-site-limit.js');
  let at = Date.UTC(2026, 0, 1, 12);
  const limit = createDailySiteLimit({ perDay: 2, now: () => at });
  assert.equal(limit.take('a').ok, true);
  assert.equal(limit.take('a').ok, true);
  assert.equal(limit.take('a').ok, false);
  at += 86_400_000;
  assert.equal(limit.take('a').ok, true);
});

test('a file-backed daily limit is shared by two instances and a restart, and a refusal writes nothing', async () => {
  const { createDailySiteLimit } = await import('../lib/routes/daily-site-limit.js');
  const file = join(dataDir, 'daily-limits', 'unit-shared.json');
  let at = Date.UTC(2026, 5, 2, 8);
  const now = () => at;
  const first = createDailySiteLimit({ perDay: 2, now, file });
  assert.equal(first.take('site-a').ok, true);
  assert.equal(first.take('site-a').ok, true);
  const second = createDailySiteLimit({ perDay: 2, now, file });
  const blocked = second.take('site-a');
  assert.equal(blocked.ok, false);
  assert.ok(blocked.retryAfter >= 1);
  const bytes = readFileSync(file);
  assert.equal(second.take('site-a').ok, false);
  assert.deepEqual(readFileSync(file), bytes, 'a refused take leaves the file bytes unchanged');
  const restarted = createDailySiteLimit({ perDay: 2, now, file });
  assert.equal(restarted.take('site-a').ok, false);
  assert.deepEqual(readFileSync(file), bytes, 'a new instance keeps the count');
  at += 86_400_000;
  const nextDay = createDailySiteLimit({ perDay: 2, now, file });
  assert.equal(nextDay.take('site-a').ok, true);
});

test('the file keeps at most maxSites counts by dropping the lowest', async () => {
  const { createDailySiteLimit } = await import('../lib/routes/daily-site-limit.js');
  const file = join(dataDir, 'daily-limits', 'unit-cap.json');
  const limit = createDailySiteLimit({ perDay: 5, maxSites: 2, now: () => Date.UTC(2026, 5, 4, 8), file });
  assert.equal(limit.take('a').ok, true);
  assert.equal(limit.take('a').ok, true);
  assert.equal(limit.take('b').ok, true);
  assert.equal(limit.take('c').ok, true);
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(saved.counts, { a: 2, c: 1 });
});

test('a disk fault fails closed: a site at its cap on disk stays refused, one warning per process', async () => {
  if (isRoot) return; // root ignores folder modes
  const { createDailySiteLimit } = await import('../lib/routes/daily-site-limit.js');
  const folder = join(dataDir, 'daily-limits-fault');
  const file = join(folder, 'count.json');
  const at = Date.UTC(2026, 5, 3, 8);
  const writer = createDailySiteLimit({ perDay: 2, now: () => at, file });
  assert.equal(writer.take('s').ok, true);
  assert.equal(writer.take('s').ok, true);
  assert.equal(writer.take('s').ok, false);
  // Same process, the folder now refuses writes: the cap on disk still holds.
  const warnings = [];
  const realWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    refuseWrites(folder);
    const probe = createDailySiteLimit({ perDay: 2, now: () => at, file });
    // A process that never read the file cannot lock it now: it fails closed instead of giving a fresh allowance.
    assert.equal(probe.take('s').ok, false);
    assert.equal(probe.take('s').ok, false);
    assert.equal(warnings.length, 1, 'one warning for the first process');
    const fresh = createDailySiteLimit({ perDay: 2, now: () => at, file: join(dataDir, 'not-a-directory', 'x.json') });
    writeFileSync(join(dataDir, 'not-a-directory'), 'x');
    assert.equal(fresh.take('s').ok, false, 'no read worked: refuse rather than hand out a fresh allowance');
    assert.equal(fresh.take('t').ok, false);
    assert.equal(warnings.filter((line) => line.includes('daily-site-limit')).length, 2, 'one warning per process, no client data');
    assert.ok(!warnings.join('\n').includes("'s'"));
  } finally {
    console.warn = realWarn;
    allowWrites(folder);
  }
});

test('a disk fault after a good read counts on from the last count read', async () => {
  if (isRoot) return; // root ignores folder modes
  const { createDailySiteLimit } = await import('../lib/routes/daily-site-limit.js');
  const folder = join(dataDir, 'daily-limits-fault2');
  const file = join(folder, 'count.json');
  const at = Date.UTC(2026, 5, 3, 8);
  const limit = createDailySiteLimit({ perDay: 3, now: () => at, file });
  assert.equal(limit.take('s').ok, true);
  const realWarn = console.warn;
  console.warn = () => {};
  try {
    refuseWrites(folder, file);
    // The lock file cannot be made, so the call falls back; one used already, two left.
    assert.equal(limit.take('s').ok, true);
    assert.equal(limit.take('s').ok, true);
    assert.equal(limit.take('s').ok, false);
  } finally {
    console.warn = realWarn;
    allowWrites(folder, file);
  }
});

test('a fault counts from the higher of the memory count and the count last read from the file', async () => {
  if (isRoot) return; // root ignores folder modes
  const { createDailySiteLimit } = await import('../lib/routes/daily-site-limit.js');
  const folder = join(dataDir, 'daily-limits-fault3');
  const file = join(folder, 'count.json');
  const at = Date.UTC(2026, 5, 3, 8);
  const limit = createDailySiteLimit({ perDay: 3, now: () => at, file });
  assert.equal(limit.take('s').ok, true); // disk 1
  const realWarn = console.warn;
  console.warn = () => {};
  try {
    refuseWrites(folder, file);
    assert.equal(limit.take('s').ok, true); // fault: memory 2
    allowWrites(folder, file);
    assert.equal(limit.take('s').ok, true); // disk 2
    assert.equal(limit.take('s').ok, true); // disk 3
    refuseWrites(folder, file);
    // The memory count (2) is stale; the file said 3, so the site is at its cap.
    assert.equal(limit.take('s').ok, false);
    assert.equal(limit.take('s').ok, false);
  } finally {
    console.warn = realWarn;
    allowWrites(folder, file);
  }
});

test('a damaged count file does not reopen a site at its cap, and warns once', async () => {
  const { createDailySiteLimit } = await import('../lib/routes/daily-site-limit.js');
  const { clearJsonCacheForTests } = await import('../data/atomic-json.js');
  const file = join(dataDir, 'daily-limits-damaged', 'count.json');
  const at = Date.UTC(2026, 5, 3, 8);
  const limit = createDailySiteLimit({ perDay: 2, now: () => at, file });
  assert.equal(limit.take('s').ok, true);
  assert.equal(limit.take('s').ok, true);
  writeFileSync(file, '{ damaged');
  clearJsonCacheForTests();
  const warnings = [];
  const realWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    assert.equal(limit.take('s').ok, false);
    assert.equal(limit.take('s').ok, false);
    assert.equal(limit.take('other').ok, true);
    assert.equal(warnings.filter((line) => line.includes('daily-site-limit')).length, 1);
  } finally {
    console.warn = realWarn;
  }
});

test('above the site cap the site just counted is never the one pruned', async () => {
  const { createDailySiteLimit } = await import('../lib/routes/daily-site-limit.js');
  const file = join(dataDir, 'daily-limits', 'unit-prune.json');
  const limit = createDailySiteLimit({ perDay: 5, maxSites: 2, now: () => Date.UTC(2026, 5, 4, 8), file });
  assert.equal(limit.take('b').ok, true);
  assert.equal(limit.take('b').ok, true);
  assert.equal(limit.take('c').ok, true);
  assert.equal(limit.take('a').ok, true);
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(saved.counts.a, 1, 'the new site, with the smallest count and the first name, is kept');
  assert.equal(Object.keys(saved.counts).length, 2);
});

test('an unreadable credential store answers 503 with no-store', async () => {
  setSwitch({ enabled: true, paused: null });
  const dir = mkdtempSync(join(tmpdir(), 'asoldi-claims-cred-503-'));
  const local = sc.createSiteCredentialStore({ dataDir: dir });
  writeFileSync(local.credentialsPath(), '{ damaged');
  const { clearJsonCacheForTests } = await import('../data/atomic-json.js');
  clearJsonCacheForTests();
  sc.setSiteCredentialStoreForTests(local);
  try {
    const res = await call(base, 'POST', PATH, good, okBody);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  } finally {
    sc.setSiteCredentialStoreForTests(store);
    clearJsonCacheForTests();
    rmSync(dir, { recursive: true, force: true });
  }
});
