// Regulated-claims lint for e-mail. A clean authorised sentence passes. The same sentence with
// one word changed, when it still names a regulated term, is refused. No approve route is registered.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-email-claims-'));
process.env.APP_DATA_DIR = dataDir;

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const store = await import('../data/email-store.js');
const auth = await import('../lib/email-site-auth.js');
const { checkCampaignClaims, visibleEmailText } = await import('../lib/email-claims.js');
const { registerEmailSiteRoutes } = await import('../lib/routes/email-site-routes.js');

const EXACT = 'Vitamin C contributes to the normal function of the immune system';
const CHANGED = 'Vitamin C contributes to the normal function of the cancer system';
const NOW = Date.parse('2026-11-07T10:00:00Z');
const site = { id: 'site_shop', site_key: 'pk-shop', domain: 'shop.example.com', name: 'Example Shop' };
const hub = {
  getSiteById: (id) => (id === site.id ? site : null),
  getSiteByKey: (key) => (key === site.site_key ? site : null),
  getAllSites: () => [site],
};

test('the authorised wording passes and a one-word change is a regulated claim', () => {
  const clean = checkCampaignClaims(EXACT, { regulatedClaims: true });
  assert.equal(clean.ok, true);
  assert.deepEqual(clean.terms, []);
  const hit = checkCampaignClaims(CHANGED, { regulatedClaims: true });
  assert.equal(hit.ok, false);
  assert.ok(hit.terms.some((term) => term.term.toLowerCase() === 'cancer'));
  const ignored = checkCampaignClaims(CHANGED, { regulatedClaims: false });
  assert.equal(ignored.terms.some((term) => term.term.toLowerCase() === 'cancer'), false);
});

test('POST /api/hub/email/lint returns 422 for a hit and 200 when the text is clean', async () => {
  await store.saveEmailSettings({ enabled: true, rollout: { mode: 'allowlist', siteIds: [site.id] } });
  await auth.issuePending(site.id, { now: NOW });
  const key = store.readEmailSiteKeys()[site.id].pending.key;
  await auth.confirmProvision(key, { now: NOW });
  await store.patchEmailSite(site.id, { regulatedClaims: true });
  const app = express();
  app.use(express.json());
  const adminAuth = (_req, _res, next) => next();
  registerEmailSiteRoutes(app, { adminAuth, hub, sales: { getSalesClients: () => [] } }, { now: () => NOW, startJobs: false });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (html) => fetch(`${base}/api/hub/email/lint`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-site-key': site.site_key, 'x-email-key': key },
    body: JSON.stringify({ subject: 'A note', html: `<p>${html}</p>`, text: html }),
  });
  try {
    const bad = await post(CHANGED);
    assert.equal(bad.status, 422);
    const badBody = await bad.json();
    assert.equal(badBody.code, 'regulated_claim');
    assert.equal(Object.hasOwn(badBody, 'links'), false);
    assert.ok(badBody.terms.some((term) => term.term.toLowerCase() === 'cancer'));
    const ok = await post(EXACT);
    assert.equal(ok.status, 200);
    const okBody = await ok.json();
    assert.equal(okBody.claimsChecked, true);
    assert.deepEqual(okBody.claims, []);
    assert.ok(Array.isArray(okBody.links));
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('no email route path contains approve', () => {
  const source = [
    readFileSync(join(root, 'lib/routes/email-site-routes.js'), 'utf8'),
    readFileSync(join(root, 'lib/routes/email-hub-routes.js'), 'utf8'),
    readFileSync(join(root, 'server.js'), 'utf8'),
  ].join('\n');
  const paths = [...source.matchAll(/['"`](\/api\/(?:hub|admin)\/email[^'"`]*)['"`]/g)].map((match) => match[1]);
  assert.ok(paths.length > 0);
  assert.equal(paths.some((path) => path.toLowerCase().includes('approve')), false);
});

test('entity-encoded and zero-width variants of a regulated term are still found', () => {
  const site = { regulatedClaims: true };
  const plain = checkCampaignClaims('Mot høyt blodtrykk', site);
  assert.equal(plain.ok, false);
  for (const variant of [
    'Mot h&oslash;yt blodtrykk',
    'Mot h&#248;yt blodtrykk',
    'Mot h&#xF8;yt blodtrykk',
    'Mot h&amp;oslash;yt blodtrykk',
    'Mot h​yt blodtrykk'.replace('h​y', 'hø​y'),
  ]) {
    assert.equal(checkCampaignClaims(variant, site).ok, false, variant);
  }
  assert.equal(checkCampaignClaims('<p>c&#117;res cancer</p>', { regulatedClaims: true }).ok, false);
  assert.equal(checkCampaignClaims('c​ancer', { regulatedClaims: true }).ok, false);
  const html = checkCampaignClaims(visibleEmailText({ html: '<p>h&oslash;yt blodtrykk</p>' }), site);
  assert.equal(html.ok, false);
  assert.equal(checkCampaignClaims('Hello &oslash; world', site).ok, true);
});
