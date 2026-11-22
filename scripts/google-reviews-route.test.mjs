// The Google reviews route: dark by default, site credential only, 300 calls a day per site, nothing written on a
// refused answer, Places text passed through and never kept (no file, no log line after 50 loads).
//
// Run: node --test scripts/google-reviews-route.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-google-reviews-route-'));
process.env.APP_DATA_DIR = dataDir;
process.env.DATA_DIR = '';
process.env.PERSIST_PRODUCTION_ENV = '0';

const hub = await import('../data/hub.js');
const sc = await import('../lib/site-credentials.js');
const { saveAutomationSettings, getAutomationSettings, invalidateAutomationSettingsCache } = await import('../data/automation-settings.js');
const routes = await import('../lib/routes/google-reviews-routes.js');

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
  saveAutomationSettings({ ...current, googleReviews: { ...current.googleReviews, ...patch } }, { by: 'test' });
  invalidateAutomationSettingsCache?.();
}

/** Digest of every file under a folder. The data-dir digest skips daily-limits: accepted calls write only that count file. */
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
  assert.deepEqual(getAutomationSettings().googleReviews, { enabled: false, mode: 'shadow', paused: null });
});

const SENTENCE = 'Planted anmeldelse zq7: kaffen var uvanlig god og servicen rask';
const calls = [];
const stubFetch = async (url, init) => {
  calls.push({ url: String(url), init });
  return new Response(JSON.stringify({
    rating: 4.6,
    userRatingCount: 128,
    googleMapsUri: 'https://maps.google.com/?cid=1',
    reviews: [{ rating: 5, text: { text: SENTENCE }, authorAttribution: { displayName: 'Test Person' }, publishTime: '2026-01-01T00:00:00Z' }],
  }), { status: 200, headers: { 'content-type': 'application/json' } });
};
const PLACE = 'ChIJtestplaceid0001';
const state = { place: PLACE };
const logged = [];
const realConsole = { log: console.log, warn: console.warn, error: console.error, info: console.info };
for (const name of Object.keys(realConsole)) console[name] = (...args) => { logged.push(args.map(String).join(' ')); };
test.after(() => { Object.assign(console, realConsole); });

const app = express();
app.use(express.json());
routes.register(app, { resolvePlace: () => state.place, fetchImpl: stubFetch, env: { GOOGLE_MAPS_API_KEY: 'test-key' } });
const { server, base } = await listen(app);
test.after(() => server.close());
const PATH = '/api/hub/google/reviews';

test('while the switch is off every request answers 404 disabled, calls nobody and writes nothing', async () => {
  const before = snapshot();
  let requests = 0;
  for (const headers of [{}, good, { 'x-site-key': site.site_key }]) {
    const res = await call(base, 'GET', PATH, headers);
    requests += 1;
    assert.equal(res.status, 404);
    assert.deepEqual(res.data, { code: 'disabled' });
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }
  assert.ok(requests > 0);
  assert.equal(calls.length, 0);
  assert.deepEqual(snapshot(), before);
});

test('with the switch on, a request without the site credential is 401, calls nobody and writes nothing', async () => {
  setSwitch({ enabled: true, paused: null });
  const before = snapshot();
  let requests = 0;
  for (const headers of [{}, { 'x-site-key': site.site_key }, { 'x-site-key': site.site_key, 'x-site-credential': credential() }, { 'x-site-key': site.site_key, 'x-site-credential': otherCredential }, { cookie: 'asoldi_admin=session-token' }]) {
    const res = await call(base, 'GET', PATH, headers);
    requests += 1;
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }
  assert.ok(requests > 0);
  assert.equal(calls.length, 0);
  assert.deepEqual(snapshot(), before);
});

test('a live answer carries the rating, count, link and the reviews, uncached, from the Places API (New)', async () => {
  const res = await call(base, 'GET', PATH, good);
  assert.equal(res.status, 200);
  assert.equal(res.data.live, true);
  assert.equal(res.data.rating, 4.6);
  assert.equal(res.data.count, 128);
  assert.equal(res.data.reviews[0].text, SENTENCE);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.startsWith(`https://places.googleapis.com/v1/places/${PLACE}`));
});

test('a site without a place, a missing key and a failing Places call degrade to live:false with no text', async () => {
  state.place = '';
  const none = await call(base, 'GET', PATH, good);
  assert.deepEqual([none.status, none.data.live, none.data.reason], [200, false, 'no_place']);
  state.place = PLACE;
  const app2 = express();
  routes.register(app2, { resolvePlace: () => PLACE, fetchImpl: stubFetch, env: {} });
  const two = await listen(app2);
  const nokey = await call(two.base, 'GET', PATH, good);
  assert.equal(nokey.data.reason, 'not_configured');
  two.server.close();
  const app3 = express();
  routes.register(app3, { resolvePlace: () => PLACE, fetchImpl: async () => new Response('{"error":"x"}', { status: 500 }), env: { GOOGLE_MAPS_API_KEY: 'k' } });
  const three = await listen(app3);
  const failed = await call(three.base, 'GET', PATH, good);
  assert.equal(failed.data.reason, 'unavailable');
  assert.equal(JSON.stringify(failed.data).includes('Planted'), false);
  three.server.close();
});

test('the place id comes from the Business Profile connection first, else the client data bank, and must be well formed', async () => {
  const find = () => ({ profile: { businessId: 'b1', clientDataBank: { generalInfo: { googlePlaceId: 'ChIJbankplaceid0002' } } } });
  assert.equal(routes.placeIdForSite('k', { find, connection: () => ({ placeId: 'ChIJgbpplaceid00003' }) }), 'ChIJgbpplaceid00003');
  assert.equal(routes.placeIdForSite('k', { find, connection: () => null }), 'ChIJbankplaceid0002');
  assert.equal(routes.placeIdForSite('k', { find: () => ({ profile: null }), connection: () => null }), '');
  assert.equal(routes.placeIdForSite('k', { find: () => ({ profile: { clientDataBank: { generalInfo: { googlePlaceId: '../x' } } } }), connection: () => null }), '');
});

function scanFor(sentence, dirs, logs) {
  let scanned = 0;
  let found = 0;
  const walk = (folder) => {
    for (const name of readdirSync(folder)) {
      const path = join(folder, name);
      if (statSync(path).isDirectory()) walk(path);
      else {
        scanned += 1;
        if (readFileSync(path, 'utf8').includes(sentence)) found += 1;
      }
    }
  };
  for (const dir of dirs) walk(dir);
  for (const line of logs) {
    scanned += 1;
    if (line.includes(sentence)) found += 1;
  }
  return { scanned, found };
}

test('after 50 loads no file in the data dir and no log line holds the Places review text (planted control found exactly once)', async () => {
  const startCalls = calls.length;
  for (let n = 0; n < 50; n += 1) {
    const res = await call(base, 'GET', PATH, n % 2 ? good : otherGood);
    assert.equal(res.status, 200);
    assert.equal(res.data.reviews[0].text, SENTENCE);
  }
  assert.equal(calls.length - startCalls, 50);
  const result = scanFor(SENTENCE, [dataDir], logged);
  assert.ok(result.scanned > 0, 'files and lines scanned > 0');
  assert.equal(result.found, 0);
  // control: the same scan finds a planted copy exactly once
  const copy = mkdtempSync(join(tmpdir(), 'asoldi-reviews-control-'));
  cpSync(dataDir, copy, { recursive: true });
  writeFileSync(join(copy, 'planted.txt'), SENTENCE);
  const control = scanFor(SENTENCE, [copy], logged);
  assert.equal(control.found, 1);
  rmSync(copy, { recursive: true, force: true });
});

test('429 comes past 300 calls a day per site; refused requests call nobody and write nothing', async () => {
  const fresh = hub.createSite({ name: 'Tredje Testbedrift', domain: 'third.example.com' });
  const freshCredential = credential();
  store.enroll(fresh.id, freshCredential, { proofDomain: 'third.example.com', proofOrigin: 'https://third.example.com' });
  const headers = { 'x-site-key': fresh.site_key, 'x-site-credential': freshCredential };
  for (let n = 0; n < 300; n += 1) assert.equal((await call(base, 'GET', PATH, headers)).status, 200);
  const before = snapshot();
  const limitPath = join(dataDir, 'daily-limits', 'google-reviews.json');
  const saved = JSON.parse(readFileSync(limitPath, 'utf8'));
  assert.equal(saved.counts[String(fresh.id)], 300);
  const limitsBefore = snapshot(join(dataDir, 'daily-limits'));
  const callsBefore = calls.length;
  let requests = 0;
  for (let n = 0; n < 3; n += 1) {
    const res = await call(base, 'GET', PATH, headers);
    requests += 1;
    assert.equal(res.status, 429);
    assert.equal(res.data.code, 'rate_limited');
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }
  assert.ok(requests > 0);
  assert.equal(calls.length, callsBefore);
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(snapshot(join(dataDir, 'daily-limits')), limitsBefore, 'a 429 leaves the daily limit file unchanged');
});

test('an unreadable credential store answers 503 with no-store and calls nobody', async () => {
  setSwitch({ enabled: true, paused: null });
  const dir = mkdtempSync(join(tmpdir(), 'asoldi-reviews-cred-503-'));
  const local = sc.createSiteCredentialStore({ dataDir: dir });
  writeFileSync(local.credentialsPath(), '{ damaged');
  const { clearJsonCacheForTests } = await import('../data/atomic-json.js');
  clearJsonCacheForTests();
  const callsBefore = calls.length;
  sc.setSiteCredentialStoreForTests(local);
  try {
    const res = await call(base, 'GET', PATH, good);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(calls.length, callsBefore);
  } finally {
    sc.setSiteCredentialStoreForTests(store);
    clearJsonCacheForTests();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a site with an empty domain does not inherit a profile that has no website', async () => {
  setSwitch({ enabled: true, paused: null });
  const blank = hub.createSite({ name: 'Tomt Domene Testbedrift', domain: '' });
  const cred = credential();
  store.enroll(blank.id, cred, { proofDomain: 'blank.example.com', proofOrigin: 'https://blank.example.com' });
  const portal = await import('../data/client-portal.js');
  portal.upsertClientProfile('user-blank-domain', {
    businessName: 'Fjellkafe Uten Nettsted',
    clientDataBank: { generalInfo: { googlePlaceId: 'ChIJblankplaceid001', websiteUrl: '' } },
  }, { businessId: 'biz-blank-domain', ownerUserId: 'user-blank-domain', syncPortalState: false });
  const { findProfileForSiteKey } = await import('../lib/client-analytics-service.js');
  assert.equal(findProfileForSiteKey(blank.site_key).profile, null, 'an empty host never matches a profile without a website');
  assert.equal(routes.placeIdForSite(blank.site_key), '');
  const seen = [];
  const appBlank = express();
  routes.register(appBlank, {
    fetchImpl: async (url) => {
      seen.push(String(url));
      return new Response(JSON.stringify({ rating: 5, userRatingCount: 1, googleMapsUri: 'https://maps.google.com/?cid=9', reviews: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
    env: { GOOGLE_MAPS_API_KEY: 'test-key' },
  });
  const listener = await listen(appBlank);
  try {
    const res = await call(listener.base, 'GET', PATH, { 'x-site-key': blank.site_key, 'x-site-credential': cred });
    assert.equal(res.status, 200);
    assert.equal(res.data.live, false);
    assert.equal(res.data.reason, 'no_place');
    assert.equal(seen.length, 0);
  } finally {
    listener.server.close();
  }
});

test('a site with an empty domain still finds a profile by the same business name', async () => {
  const named = hub.createSite({ name: 'Fjellbakeri Test', domain: '' });
  const portal = await import('../data/client-portal.js');
  portal.upsertClientProfile('user-name-match', {
    businessName: 'Fjellbakeri Test',
    clientDataBank: { generalInfo: { googlePlaceId: 'ChIJnamematch00001', websiteUrl: 'https://fjellbakeri.example.com' } },
  }, { businessId: 'biz-name-match', ownerUserId: 'user-name-match', syncPortalState: false });
  const { findProfileForSiteKey } = await import('../lib/client-analytics-service.js');
  const found = findProfileForSiteKey(named.site_key).profile;
  assert.ok(found);
  assert.equal(found.businessName, 'Fjellbakeri Test');
  assert.equal(routes.placeIdForSite(named.site_key, { connection: () => null }), 'ChIJnamematch00001');
});
