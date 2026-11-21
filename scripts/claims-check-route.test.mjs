// The claims check route: dark by default (404 disabled before any credential check), site credential only,
// 300 checks a day per site, nothing written on any refused answer, and the lexicon check with its boundary controls.
//
// Run: node --test scripts/claims-check-route.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-claims-check-route-'));
process.env.APP_DATA_DIR = dataDir;
process.env.DATA_DIR = '';
process.env.PERSIST_PRODUCTION_ENV = '0';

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

/** Digest of every file under a folder: a refused request must leave it as it was. */
function snapshot(dir = dataDir) {
  const hash = createHash('sha256');
  let files = 0;
  const walk = (folder) => {
    for (const name of readdirSync(folder).sort()) {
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
  }
  assert.ok(requests > 0);
  assert.deepEqual(snapshot(), before);
});

test('a paused switch counts as off', async () => {
  setSwitch({ enabled: true, paused: { reason: 'test' } });
  const res = await call(base, 'POST', PATH, good, okBody);
  assert.equal(res.status, 404);
  assert.deepEqual(res.data, { code: 'disabled' });
  setSwitch({ enabled: true, paused: null });
});

test('with the switch on, a request without the site credential is 401 and writes nothing', async () => {
  setSwitch({ enabled: true, paused: null });
  const before = snapshot();
  let requests = 0;
  for (const headers of [{}, { 'x-site-key': site.site_key }, { 'x-site-key': site.site_key, 'x-site-credential': credential() }, { 'x-site-credential': siteCredential }, { cookie: 'asoldi_admin=session-token' }]) {
    const res = await call(base, 'POST', PATH, headers, okBody);
    requests += 1;
    assert.equal(res.status, 401);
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
  for (const body of [{ fields: { title: 5 } }, { statements: [''] }, { fields: { a: 'x'.repeat(20_001) } }]) {
    const res = await call(base, 'POST', PATH, good, body);
    requests += 1;
    assert.equal(res.status, 400);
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
  let requests = 0;
  for (let n = 0; n < 3; n += 1) {
    const res = await call(base, 'POST', PATH, good, okBody);
    requests += 1;
    assert.equal(res.status, 429);
    assert.equal(res.data.code, 'rate_limited');
    assert.ok(Number(res.headers.get('retry-after')) >= 1);
  }
  assert.ok(requests > 0);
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
