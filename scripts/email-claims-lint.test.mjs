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
const { checkCampaignClaims, lintEmailClaims, visibleEmailText } = await import('../lib/email-claims.js');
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
  app.use(express.json({ limit: '1mb' }));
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
    assert.equal(badBody.code, 'regulated_claims');
    assert.equal(Object.hasOwn(badBody, 'links'), false);
    assert.ok(badBody.terms.some((term) => term.term.toLowerCase() === 'cancer'));
    const ok = await post(EXACT);
    assert.equal(ok.status, 200);
    const okBody = await ok.json();
    assert.equal(okBody.claimsChecked, true);
    assert.deepEqual(okBody.claims, []);
    assert.ok(Array.isArray(okBody.links));
    const skipped = await fetch(`${base}/api/hub/email/lint`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-site-key': site.site_key, 'x-email-key': key },
      body: JSON.stringify({ kind: 'welcome', subject: 'Nå med melatonin', html: '<p>Nå med melatonin</p>', text: 'Nå med melatonin' }),
    });
    assert.equal(skipped.status, 200);
    assert.equal((await skipped.json()).claimsChecked, false);
    const unknown = await fetch(`${base}/api/hub/email/lint`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-site-key': site.site_key, 'x-email-key': key },
      body: JSON.stringify({ kind: 'newsletter', subject: 'Nå med melatonin', html: '<p>Nå med melatonin</p>', text: 'Nå med melatonin' }),
    });
    assert.equal(unknown.status, 422);
    const huge = await fetch(`${base}/api/hub/email/lint`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-site-key': site.site_key, 'x-email-key': key },
      body: JSON.stringify({ subject: 'A note', html: 'x'.repeat(200 * 1024 + 1), text: 'Hei' }),
    });
    assert.equal(huge.status, 413);
    assert.equal((await huge.json()).code, 'too_large');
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
  ]) {
    assert.equal(lintEmailClaims({ html: `<p>${variant}</p>` }, site).ok, false, variant);
  }
  // One decode, as a mail client does: "&oslash;" stays written and does not spell "høyt".
  // The subject and the plain-text part are not decoded at all.
  assert.equal(lintEmailClaims({ html: '<p>Mot h&amp;oslash;yt blodtrykk</p>' }, site).ok, true);
  assert.equal(lintEmailClaims({ subject: 'Mot h&oslash;yt blodtrykk' }, site).ok, true);
  assert.equal(lintEmailClaims({ text: 'Mot h&oslash;yt blodtrykk' }, site).ok, true);
  assert.equal(checkCampaignClaims('Mot h​yt blodtrykk'.replace('h​y', 'hø​y'), site).ok, false);
  assert.equal(checkCampaignClaims('<p>c&#117;res cancer</p>', { regulatedClaims: true }).ok, false);
  assert.equal(checkCampaignClaims('c​ancer', { regulatedClaims: true }).ok, false);
  const html = checkCampaignClaims(visibleEmailText({ html: '<p>h&oslash;yt blodtrykk</p>' }), site);
  assert.equal(html.ok, false);
  assert.equal(checkCampaignClaims('Hello &oslash; world', site).ok, true);
});

test('a word split by inline markup, a comment or a stray "<" is still one word', () => {
  const site = { regulatedClaims: true };
  const caught = [
    'Prøv mela<b>to</b>nin i kveld',
    'Prøv mela<span></span>tonin i kveld',
    'Prøv mela<wbr>tonin i kveld',
    'Prøv mela<!-- x -->tonin i kveld',
    'Mot høyt blod<i>trykk</i>',
    'Hjelper mot kre<u>ft</u>',
    'Sov godt <3 Melatonin i kveld',
    'Pris < 100 kr for melatonin',
  ];
  for (const html of caught) {
    const result = lintEmailClaims({ html: `<p>${html}</p>` }, site);
    assert.equal(result.ok, false, html);
  }
  assert.equal(lintEmailClaims({ html: '<img alt="Melatonin 5 mg">' }, site).ok, false);
  assert.equal(lintEmailClaims({ html: '<a title="Melatonin" href="https://shop.example.com/x">x</a>' }, site).ok, false);
});

test('invisible named entities and U+034F do not split a word', () => {
  const site = { regulatedClaims: true };
  for (const html of [
    'Prøv mela&ZeroWidthSpace;tonin i kveld',
    'Prøv mela&NoBreak;tonin i kveld',
    'Prøv mela&NegativeThinSpace;tonin i kveld',
    'Prøv mela&InvisibleTimes;tonin i kveld',
    'Prøv mela&ic;tonin i kveld',
    'Prøv mela\u034Ftonin i kveld',
  ]) {
    assert.equal(lintEmailClaims({ html }, site).ok, false, html);
  }
});

test('an unknown name stays as written, and a legacy name without a semicolon still decodes', () => {
  const site = { regulatedClaims: true };
  assert.equal(lintEmailClaims({ html: '<p>Prøv mela&NotARealEntityName;tonin i kveld</p>' }, site).ok, true);
  assert.equal(lintEmailClaims({ html: '<p>Prøv &Melatonin; i kveld</p>' }, site).ok, false);
  assert.equal(lintEmailClaims({ html: '<p>Prøv &notmelatonin; i kveld</p>' }, site).ok, false);
  assert.equal(lintEmailClaims({ text: 'Prøv &Melatonin; i kveld' }, site).ok, false);
  assert.equal(lintEmailClaims({ subject: '&Melatonin; i kveld' }, site).ok, false);
});

test('a Cyrillic or Greek look-alike letter does not hide the word', () => {
  const site = { regulatedClaims: true };
  assert.equal(lintEmailClaims({ text: 'Prøv mel\u0430tonin i kveld' }, site).ok, false);
  assert.equal(lintEmailClaims({ text: 'Prøv mel\u03b1tonin i kveld' }, site).ok, false);
});

test('an ordinary shop is not refused for treat wording; a disease name and a substance still count', () => {
  const shop = { regulatedClaims: false };
  assert.equal(lintEmailClaims({ text: 'Weekend treats for your dog' }, shop).ok, true);
  assert.equal(lintEmailClaims({ text: 'Vi behandler bestillingen din samme dag' }, shop).ok, true);
  assert.equal(lintEmailClaims({ text: 'Nå med melatonin' }, shop).ok, false);
  assert.equal(lintEmailClaims({ text: 'Mot høyt blodtrykk' }, shop).ok, false);
  assert.equal(lintEmailClaims({ text: 'Mot høyt blodtrykk', kind: 'welcome' }, shop).ok, true);
  assert.equal(lintEmailClaims({ text: 'Vi behandler bestillingen', kind: 'winback' }, { regulatedClaims: true }).ok, false);
});

test('a named character that renders a look-alike letter does not hide the word', () => {
  const site = { regulatedClaims: true };
  const variants = [
    'Prøv mel&acy;tonin i kveld',
    'Prøv melat&ocy;nin i kveld',
    'Prøv melat&omicron;nin i kveld',
    'Prøv mel&alpha;tonin i kveld',
    'Prøv &mscr;elatonin i kveld',
    'Hjelper mot d&iukcy;abetes',
  ];
  for (const html of variants) {
    assert.equal(lintEmailClaims({ html: `<p>${html}</p>` }, site).ok, false, html);
  }
});

test('look-alike letters that are not cyrillic or greek do not hide the word', () => {
  const site = { regulatedClaims: true };
  const words = [
    'melaton\u0131n',
    'melaton\u04CFn',
    'mel\u0251tonin',
    'melatoni\u0578',
    'h\u0237erteinfarkt',
    'mi\u0261rene',
    '\u0501iabetes',
    'diabete\u0455',
    'infl\u057Densa',
    're\u03BDmatisme',
    'melaton\u04C0n',
  ];
  for (const word of words) {
    assert.equal(lintEmailClaims({ text: word }, site).ok, false, word);
  }
});

test('extra text is not inserted into the word a browser shows, and Outlook still joins its own text', () => {
  const site = { regulatedClaims: true };
  const caught = [
    '<p>Prøv mela<style>.x::after{content:"z"}</style>tonin i kveld</p>',
    '<p>Prøv mela<!--[if mso]>&nbsp;<![endif]-->tonin i kveld</p>',
    '<p>Prøv mela<span value="x">tonin</span> i kveld</p>',
    '<p>Prøv mela<b placeholder="x">tonin</b> i kveld</p>',
    '<p>Prøv mela<!--[if mso]>tonin<![endif]--> i kveld</p>',
    '<style>.x::after{content:"Mela" "tonin"}</style><p class="x">Sov godt</p>',
    '<style>.x::after{c\\6f ntent:"Melatonin"}</style><p class="x">Sov godt</p>',
    '<style>.x::after{content:attr(data-t)}</style><p class="x" data-t="Melatonin">Sov godt</p>',
    '<style>.x::after{content:"Mela" attr(data-t)}</style><p data-t="tonin">Sov godt</p>',
    '<style>.x::after{content:attr(data-t, "Melatonin")}</style><p class="x">Sov godt</p>',
    '<p>Prøv mela<!--[if mso]>tonin<![endif]--!> i kveld</p>',
  ];
  for (const html of caught) assert.equal(lintEmailClaims({ html }, site).ok, false, html);
  assert.equal(lintEmailClaims({ html: '<b value="&ltmelatonin"></b>' }, site).ok, true);
  assert.equal(lintEmailClaims({ html: '<b value="&lt;melatonin"></b>' }, site).ok, false);
  assert.equal(visibleEmailText({ html: '<p>&#131;</p>' }).includes('\u0192'), true);
  for (const ch of ['\uFFFA', '\u0600', '\u{13430}']) {
    assert.equal(lintEmailClaims({ text: `Prøv mela${ch}tonin i kveld` }, site).ok, false, ch.codePointAt(0).toString(16));
    assert.equal(lintEmailClaims({ html: `<p>Prøv mela${ch}tonin i kveld</p>` }, site).ok, false, ch.codePointAt(0).toString(16));
  }
});

test('conditional comments, form text and CSS content are visible', () => {
  const site = { regulatedClaims: true };
  assert.equal(lintEmailClaims({ html: '<!-- melatonin --><p>Butikken</p>' }, site).ok, true);
  assert.equal(lintEmailClaims({ html: '<!--[if mso]><p>Melatonin 5 mg hjelper deg å sove</p><![endif]--><p>Sov godt</p>' }, site).ok, false);
  assert.equal(lintEmailClaims({ html: '<input type="text" value="Melatonin 5 mg" readonly>' }, site).ok, false);
  assert.equal(lintEmailClaims({ html: '<input type="text" placeholder="Melatonin 5 mg">' }, site).ok, false);
  assert.equal(lintEmailClaims({ html: '<select><option label="Melatonin 5 mg">x</option></select>' }, site).ok, false);
  assert.equal(lintEmailClaims({ html: '<style>.x::after{content:"Melatonin 5 mg"}</style><p class="x">Sov godt</p>' }, site).ok, false);
});

test('disease names follow the site flag for product mail and always count for a written campaign', () => {
  const shop = { regulatedClaims: false };
  for (const kind of ['cart-recovery', 'back-in-stock', 'review-request']) {
    assert.equal(lintEmailClaims({ kind, text: 'Du glemte Diabetessokker i handlekurven' }, shop).ok, true, kind);
    assert.equal(lintEmailClaims({ kind, text: 'Nå med melatonin' }, shop).ok, false, kind);
  }
  assert.equal(lintEmailClaims({ kind: 'campaign', text: 'Du glemte Diabetessokker i handlekurven' }, shop).ok, false);
  assert.equal(lintEmailClaims({ kind: 'winback', text: 'Mot høyt blodtrykk' }, shop).ok, false);
  assert.equal(lintEmailClaims({ kind: 'review-request', text: 'Mot høyt blodtrykk' }, { regulatedClaims: true }).ok, false);
  for (const kind of ['Campaign', 'newsletter', 'kampanje', {}, 42]) {
    assert.equal(lintEmailClaims({ kind, text: 'Nå med melatonin' }, shop).ok, false, JSON.stringify(kind));
  }
  assert.equal(lintEmailClaims({ kind: 'welcome', text: 'Nå med melatonin' }, shop).checked, false);
  assert.equal(lintEmailClaims({ kind: 'test', text: 'Mot høyt blodtrykk' }, shop).ok, true);
});

test('the shop name and sender lines in the footer are part of the check', () => {
  const shop = { regulatedClaims: false };
  assert.equal(lintEmailClaims({
    kind: 'campaign',
    text: 'Hei fra butikken',
    brand: { name: 'Melatonin 5 mg gir bedre søvn' },
    shop: { name: 'Butikken' },
  }, shop).ok, false);
  assert.equal(lintEmailClaims({
    kind: 'campaign',
    text: 'Hei fra butikken',
    sender: { address: 'Hjelper mot høyt blodtrykk, Kai 1' },
  }, shop).ok, false);
  assert.equal(lintEmailClaims({
    kind: 'cart-recovery',
    text: 'Hei fra butikken',
    sender: { address: 'Hjelper mot høyt blodtrykk, Kai 1' },
  }, shop).ok, true);
});

test('an unclosed script repeated over 200 KB is checked in under 500 ms', () => {
  const html = '<script>'.repeat(25_000);
  lintEmailClaims({ subject: 'warm' }, {});
  const t0 = performance.now();
  lintEmailClaims({ subject: 'Hei', html, text: '' }, {});
  const ms = performance.now() - t0;
  assert.ok(ms < 500, `took ${ms.toFixed(0)} ms`);
});

test('a 200 KB body with one hit at the end is checked in under 500 ms', () => {
  const html = `${'Ok. '.repeat(51_000)}Melatonin.`;
  lintEmailClaims({ subject: 'warm' }, {});
  const t0 = performance.now();
  const result = lintEmailClaims({ subject: 'Hei', html, text: '' }, {});
  const ms = performance.now() - t0;
  assert.equal(result.ok, false);
  assert.ok(ms < 500, `took ${ms.toFixed(0)} ms`);
});

test('a 200 KB body with no hit is checked in under 50 ms', () => {
  const html = 'Ok. '.repeat(51_000);
  lintEmailClaims({ subject: 'warm' }, { regulatedClaims: true });
  const t0 = performance.now();
  const result = lintEmailClaims({ subject: 'Hei', html, text: '' }, { regulatedClaims: true });
  const ms = performance.now() - t0;
  assert.equal(result.ok, true);
  assert.ok(ms < 50, `took ${ms.toFixed(0)} ms`);
});
