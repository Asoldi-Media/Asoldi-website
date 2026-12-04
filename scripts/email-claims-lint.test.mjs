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
    const hugeText = await fetch(`${base}/api/hub/email/lint`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-site-key': site.site_key, 'x-email-key': key },
      body: JSON.stringify({ subject: 'A note', html: '<p>Hei</p>', text: 'x'.repeat(200 * 1024 + 1) }),
    });
    assert.equal(hugeText.status, 413);
    assert.equal((await hugeText.json()).code, 'too_large');
    const longSubject = await fetch(`${base}/api/hub/email/lint`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-site-key': site.site_key, 'x-email-key': key },
      body: JSON.stringify({ subject: 'S'.repeat(201), html: '<p>Hei</p>', text: 'Hei' }),
    });
    assert.equal(longSubject.status, 400);
    assert.equal((await longSubject.json()).code, 'bad_subject');
    const maxSubject = await fetch(`${base}/api/hub/email/lint`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-site-key': site.site_key, 'x-email-key': key },
      body: JSON.stringify({ subject: 'S'.repeat(200), html: '<p>Hei</p>', text: 'Hei' }),
    });
    assert.equal(maxSubject.status, 200);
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

test('ordinary Norwegian marketing mail still passes, and a combining dot does not split a word', () => {
  const shop = { regulatedClaims: false };
  const html = '<html><body><p>Hei fra butikken</p><p>Se ukens tilbud på kaffe og blåbær.</p><a href="https://shop.example.com/kasse">Til butikken</a></body></html>';
  assert.equal(lintEmailClaims({
    kind: 'campaign',
    subject: 'Nytt fra butikken',
    html,
    text: 'Hei fra butikken. Se ukens tilbud på kaffe og blåbær. En kafé på hjørnet.',
  }, shop).ok, true);
  assert.equal(lintEmailClaims({ text: 'blåbær og kafé' }, { regulatedClaims: true }).ok, true);
  assert.equal(lintEmailClaims({ text: 'melatoni\u0307n' }, { regulatedClaims: true }).ok, false);
  assert.equal(lintEmailClaims({ html: '<p>melatoni\u0307n</p>' }, { regulatedClaims: true }).ok, false);
});

test('a NUL does not split a word', () => {
  const site = { regulatedClaims: true };
  assert.equal(lintEmailClaims({ text: 'mela\u0000tonin' }, site).ok, false);
  assert.equal(lintEmailClaims({ html: '<p>mela\u0000tonin</p>' }, site).ok, false);
});

test('hidden filler inside a word is still one word', () => {
  const site = { regulatedClaims: true };
  const cases = [
    'mela<span style="display:none">zz</span>tonin',
    'mela<span style="font-size:0">zz</span>tonin',
    'mela<span hidden>zz</span>tonin',
    '<style>.h{display:none}</style>mela<span class="h">zz</span>tonin',
    'mela<span style="mso-hide:all">zz</span>tonin',
  ];
  for (const html of cases) assert.equal(lintEmailClaims({ html: `<p>${html}</p>` }, site).ok, false, html);
});

test('an inline element inside a word is dropped, and so is alt text when images are off', () => {
  const site = { regulatedClaims: true };
  // A styled element can be squeezed (a style the check does not model: letter-spacing, a clipped box).
  assert.equal(lintEmailClaims({ html: '<p>mela<span style="letter-spacing:-1em">zz</span>tonin</p>' }, site).ok, false);
  assert.equal(lintEmailClaims({ html: '<style>.x{color:#123}</style><p>mela<span class="x">zz</span>tonin</p>' }, site).ok, false);
  assert.equal(lintEmailClaims({ html: '<p>mela<img alt="tonin"></p>' }, site).ok, false);
  // A bare <span> nothing styles looks like the text around it, but a run of at most three letters
  // inside a word is dropped whatever it looks like: "mela<span>zz</span>tonin" is refused.
  assert.equal(lintEmailClaims({ html: '<p>mela<span>zz</span>tonin</p>' }, site).ok, false);
  // A longer bare run is read as written.
  assert.equal(lintEmailClaims({ html: '<p>mela<span>zzzz</span>tonin</p>' }, site).ok, true);
  // ... unless a style rule names its type.
  assert.equal(lintEmailClaims({ html: '<style>span{font-size:9px}</style><p>mela<span>zz</span>tonin</p>' }, site).ok, false);
});

test('Outlook hides the downlevel-revealed conditional, and block tags can join with nothing', () => {
  const site = { regulatedClaims: true };
  assert.equal(lintEmailClaims({ html: '<p>Prøv mela<!--[if !mso]><!-->zz<!--<![endif]-->tonin i kveld</p>' }, site).ok, false);
  assert.equal(lintEmailClaims({ html: '<style>p{display:inline}</style><p>mela</p><p>tonin</p>' }, site).ok, false);
  assert.equal(lintEmailClaims({ html: '<style>br{display:none}</style><p>mela<br>tonin</p>' }, site).ok, false);
});

test('CSS content, quotes and list-style strings with letters are refused, including a split and a line continuation', () => {
  const site = { regulatedClaims: true };
  const cases = [
    '<style>b::before{content:"mela"}b::after{content:"tonin"}</style><b>i kveld</b>',
    '<style>q{quotes:"mela" "tonin"}</style><q>x</q>',
    '<p style="list-style-type:\'mela\'">tonin</p>',
    '<style>.x::after{content:"mela\\\ntonin"}</style><p class="x">x</p>',
    '<style>.x::after{content:"mela" attr(t) "tonin"}</style><b t="ZZ">x</b>',
  ];
  for (const html of cases) assert.equal(lintEmailClaims({ kind: 'campaign', html }, site).ok, false, html);
  assert.equal(lintEmailClaims({ kind: 'welcome', html: '<style>.x::before{content:"mela"}</style><p>Hei</p>' }, site).ok, true);
});

test('repeated content:attr and thousands of values finish quickly and are not accepted', () => {
  let html = `<style>${'a::after{content:attr(t)}'.repeat(2000)}</style>`;
  for (let i = 0; i < 5000; i += 1) html += `<b t="k${i}"></b>`;
  lintEmailClaims({ subject: 'warm' }, {});
  const t0 = performance.now();
  const result = lintEmailClaims({ kind: 'campaign', subject: 'Hei', html, text: '' }, {});
  const ms = performance.now() - t0;
  assert.equal(result.ok, false);
  assert.ok(ms < 500, `took ${ms.toFixed(0)} ms`);
});

test('a 200 KB body with no hit is checked in under 50 ms', () => {
  const html = 'Ok. '.repeat(51_000);
  lintEmailClaims({ subject: 'warm' }, { regulatedClaims: true });
  // The better of two runs (a busy machine slows one run, not the shape).
  let ms = Infinity;
  for (let run = 0; run < 2; run += 1) {
    const t0 = performance.now();
    const result = lintEmailClaims({ subject: 'Hei', html, text: '' }, { regulatedClaims: true });
    ms = Math.min(ms, performance.now() - t0);
    assert.equal(result.ok, true);
  }
  assert.ok(ms < 50, `took ${ms.toFixed(0)} ms`);
});

// ---- round 5: linear scans, more hidden-content and Outlook forms, CSS strings, controls

const relay = await import('../lib/email-relay.js');
const LIMIT = 200 * 1024;
const fillTo = (unit, bytes) => unit.repeat(Math.floor(bytes / unit.length));

// The better of two runs: a quadratic shape takes seconds in both, a busy machine slows only one.
function lintMs(full, site = {}) {
  return Math.min(lintMsOnce(full, site), lintMsOnce(full, site));
}

function lintMsOnce(full, site = {}) {
  const html = Buffer.byteLength(full) > LIMIT ? Buffer.from(full).subarray(0, LIMIT).toString() : full;
  const t0 = performance.now();
  lintEmailClaims({ kind: 'campaign', subject: 'Hei', html, text: '' }, site);
  const lint = performance.now() - t0;
  const t1 = performance.now();
  relay.checkLinks(html, { domain: 'shop.example.com' });
  const links = performance.now() - t1;
  const t2 = performance.now();
  relay.unsubscribeLinkVisible(html);
  const unsub = performance.now() - t2;
  return Math.max(lint, links, unsub);
}

test('every scan is linear: nested braces, edge windows, unmatched end tags, nested ranges (200 KB, under 500 ms)', () => {
  lintEmailClaims({ subject: 'warm' }, {});
  const cases = {
    'unclosed a{ blocks': `<style>${fillTo('a{', LIMIT - 20)}</style>`,
    'unclosed .h{ blocks': `<style>${fillTo('.h{', LIMIT - 20)}</style>`,
    'bare { run': `<style>${'{'.repeat(100 * 1024)}</style>`,
    'balanced nested braces': `<style>${'{'.repeat(50000)}${'}'.repeat(50000)}</style>`,
    'nested braces with hiding declaration': `<style>${fillTo('a{display:none;', LIMIT - 20)}</style>`,
    'letters then unclosed <i>': `${'a'.repeat(100 * 1024)}${fillTo('<i>', 99 * 1024)}`,
    'letters, unclosed <i> and soft hyphens': `${'a'.repeat(50 * 1024)}${fillTo('&shy;<i>', 149 * 1024)}`,
    'letters then <i></i>': `${'a'.repeat(100 * 1024)}${fillTo('<i></i>', 99 * 1024)}`,
    'unmatched end tags': `${fillTo('<b>', 100 * 1024)}${fillTo('</i>', 99 * 1024)}`,
    'unmatched end tags, reversed': `${fillTo('<b>', 100 * 1024)}${fillTo('</b>', 99 * 1024)}`,
    'nested inline range marking': `a${'<b>'.repeat(12000)}${'a<br>'.repeat(14000)}${'</b>a'.repeat(12000)}`,
    'unclosed head, many start tags': `<head>${fillTo('<p>', 100 * 1024)}${fillTo('<head>', 90 * 1024)}`,
    'many hiding selectors': `<style>${Array.from({ length: 6000 }, (_, k) => `.c${k}{display:none}`).join('')}</style>${fillTo('<p class="c1 c2 c3">a</p>', 100 * 1024)}`,
    'many attribute selectors': `<style>${Array.from({ length: 6000 }, (_, k) => `[d${k}]{display:none}`).join('')}</style>${fillTo('<p d1 d2 d3>a</p>', 100 * 1024)}`,
    'many conditional comments with inline filler': fillTo('<!--[if mso]>mela<span style="font-size:1px">z</span>tonin<![endif]-->', LIMIT - 20),
    'many armed Outlook hides': fillTo('<!--[if !mso]><!-- -->a', LIMIT - 20),
    // Round 8: simple bodies whose readings differ (a hidden span, an image, Outlook and IE blocks).
    ...Object.fromEntries(['og<br>', '<p>og', '<li>og', '<p>og</p>', '<td>og</td>'].map((unit) => [
      `${unit} with readings that differ`,
      '<span style="display:none">h</span><img alt="a" src="https://shop.example.com/a.png"><!--[if mso]><p>o</p><![endif]--><!--[if IE]><p>ie</p><![endif]-->' + fillTo(unit, LIMIT - 300),
    ])),
  };
  for (const [label, html] of Object.entries(cases)) {
    const ms = lintMs(html, { regulatedClaims: true });
    assert.ok(ms < 500, `${label}: ${ms.toFixed(0)} ms`);
  }
});

test('Outlook hides every downlevel-revealed form up to the next endif', () => {
  const site = { regulatedClaims: true };
  const forms = [
    '<!--[if !mso]><!-->zz<!--<![endif]-->',
    '<!--[if !mso]><!-- -->zz<!--<![endif]-->',
    '<!--[if !mso]><!---->zz<!--<![endif]-->',
    '<!--[if !mso]><!-->zz<![endif]-->',
    '<!--[if !mso]><!-->zz<!-- <![endif]-->',
    '<!--[IF !MSO]><!-->zz<!--<![ENDIF]-->',
  ];
  for (const form of forms) {
    assert.equal(lintEmailClaims({ html: `<p>Prøv mela${form}tonin i kveld</p>` }, site).ok, false, form);
  }
  // Both patterns of a normal template stay accepted.
  const ok = '<!--[if mso]><table><tr><td><![endif]--><div>Hei</div><!--[if mso]></td></tr></table><![endif]-->'
    + '<!--[if !mso]><!--><div>Kaffe</div><!--<![endif]-->';
  assert.equal(lintEmailClaims({ html: ok }, site).ok, true);
});

test('views also run inside conditional comments', () => {
  const site = { regulatedClaims: true };
  const cases = [
    '<p>Prøv <!--[if mso]>mela<span style="mso-hide:all">zz</span>tonin<![endif]--> i kveld</p>',
    '<p>Prøv <!--[if mso]>mela<span style="font-size:1px">zz</span>tonin<![endif]--> i kveld</p>',
    '<p>Prøv <!--[if mso]>mela<img alt="tonin"><![endif]--> i kveld</p>',
    '<p>Prøv <!--[if mso]>mela<span hidden>zz</span>tonin<![endif]--> i kveld</p>',
  ];
  for (const html of cases) assert.equal(lintEmailClaims({ html }, site).ok, false, html);
});

test('an omitted </head> does not hide the body', () => {
  const site = { regulatedClaims: true };
  const body = '<table><tr><td>Prøv mela<div style="display:none">zz</div>tonin i kveld</td></tr></table>';
  assert.equal(lintEmailClaims({ html: `<html><head><meta charset="utf-8"><title>Hei</title><body>${body}</body></html>` }, site).ok, false);
  assert.equal(lintEmailClaims({ html: `<html><head><title>Hei</title>${body}` }, site).ok, false);
  assert.equal(relay.unsubscribeLinkVisible('<html><head><title>x</title><body><a href="{{unsubscribeUrl}}">Meld av</a></body>'), true);
  assert.equal(relay.unsubscribeLinkVisible('<head><title>x</title><p><a href="{{unsubscribeUrl}}">Meld av</a></p>'), true);
});

test('invisible characters and combining marks at the edge of a filler element do not stop the squeeze', () => {
  const site = { regulatedClaims: true };
  const cases = [
    '<p>Prøv mela&zwj;<span style="font-size:1px">zz</span>tonin i kveld</p>',
    '<p>Prøv mela<span style="font-size:1px">zz</span>​tonin i kveld</p>',
    '<p>Prøv mela&shy;<span style="font-size:1px">zz</span>tonin i kveld</p>',
    '<p>Prøv mela<span style="font-size:1px">zz</span>&shy;&zwj;<b></b>tonin i kveld</p>',
    '<p>Prøv melatoni̇<span style="font-size:1px">zz</span>n i kveld</p>',
    '<p>Prøv mela<span style="font-size:1px">zz</span><b></b>tonin i kveld</p>',
    `<p>Prøv mela${'&shy;'.repeat(40)}<span style="font-size:1px">zz</span>tonin i kveld</p>`,
  ];
  for (const html of cases) assert.equal(lintEmailClaims({ html }, site).ok, false, html);
});

test('a hidden or squeezed block tag between two halves of a word is dropped', () => {
  const site = { regulatedClaims: true };
  const td = (inner) => `<table><tr><td>Prøv mela${inner}tonin i kveld</td></tr></table>`;
  const cases = [
    td('<div style="display:inline;font-size:0.0px">zz</div>'),
    td('<div style="display:inline;font-size:0vw">zz</div>'),
    td('<div style="display:inline;font-size:0em">zz</div>'),
    td('<div style="display:inline;font-size:0%">zz</div>'),
    td('<div style="display:inline;font-size:.0px">zz</div>'),
    td('<div style="display:inline;opacity:0.0">zz</div>'),
    td('<div style="display:inline;font-size:1px;color:#ffffff">zz</div>'),
    `<style>h6{display:none}</style>${td('<h6>zz</h6>')}`,
    `<style>#f{display:none}</style>${td('<div id="f">zz</div>')}`,
    `<style>[data-h]{display:none}</style>${td('<div data-h>zz</div>')}`,
    `<style>div[data-h="x"]{display:none}</style>${td('<div data-h="x">zz</div>')}`,
    `<style>td div:first-child{display:none}</style>${td('<div>zz</div>')}`,
    `<style>:not(.keep){display:none}</style>${td('<div>zz</div>')}`,
    `<style>*{display:none}</style>${td('<div>zz</div>')}`,
    `<style>.h{display:none;color:red}</style>${td('<div class="h">zz</div>')}`,
    `<style>@media screen{#f{display:none!important}}</style>${td('<div id="f">zz</div>')}`,
    `<style>.a{display:none;.b{color:red}}</style>${td('<div class="a">zz</div>')}`,
  ];
  for (const html of cases) assert.equal(lintEmailClaims({ html }, site).ok, false, html);
  // An ordinary block layout is not a squeeze.
  assert.equal(lintEmailClaims({ html: '<table><tr><td>Sov</td><td>godt</td></tr></table><p>Prøv</p><p>kaffe</p>' }, site).ok, true);
});

test('CSS attr() with letters in any value is refused, and the reason says so', () => {
  const site = { regulatedClaims: true };
  const cases = [
    '<style>.x::after{content:attr(data-a) attr(data-b)}</style><p class="x" data-a="mela" data-b="tonin"></p>',
    '<style>.x::before{content:attr(data-a)}</style><p class="x" data-a="Mela">tonin hjelper deg</p>',
  ];
  for (const html of cases) {
    const result = lintEmailClaims({ kind: 'campaign', html }, site);
    assert.equal(result.ok, false, html);
    assert.equal(result.reason, 'css_text');
  }
  const numeric = '<style>.x::after{content:attr(data-n)}</style><p class="x" data-n="49"></p>';
  assert.equal(lintEmailClaims({ kind: 'campaign', html: numeric }, site).ok, true);
});

test('letters in any quoted CSS string are refused except font names, url(), image-set(), format() and local()', () => {
  const site = { regulatedClaims: true };
  const refused = [
    '<style>@counter-style m{system:cyclic;symbols:"Melatonin";suffix:" "}</style><ul style="list-style:m"><li>Sov</li></ul>',
    '<style>@counter-style m{system:cyclic;symbols:"\\2022";prefix:"Mela";suffix:"tonin "}</style><ul style="list-style-type:m"><li>Sov</li></ul>',
    '<p style="text-overflow:\'mela\'">tonin</p>',
    '<style>@media (max-width:600px){q{quotes:"mela" "tonin"}}</style><q>x</q>',
    '<p style="list-style:symbols(cyclic \'Melatonin\')">x</p>',
  ];
  for (const html of refused) {
    const result = lintEmailClaims({ kind: 'campaign', html }, site);
    assert.equal(result.ok, false, html);
    assert.equal(result.reason, 'css_text');
  }
  const accepted = [
    '<ul style="list-style:square url(\'https://shop.example.com/b.png\')"><li>Kaffe</li></ul>',
    '<style>.logo::before{content:url("https://shop.example.com/i.png")}</style><p class="logo">Kaffe</p>',
    '<style>.bg{background-image:image-set("https://shop.example.com/a.png" 1x, "https://shop.example.com/b.png" 2x)}</style><p class="bg">Kaffe</p>',
    '<style>@font-face{font-family:"Brand Sans";src:url("https://shop.example.com/f.woff2") format("woff2"),local("Brand Sans")}p{font-family:"Brand Sans",Arial,sans-serif}</style><p>Kaffe</p>',
    '<style>a[x-apple-data-detectors="true"]{color:inherit}a[href^="https"]:hover{color:red}@media (max-width:600px){li:not([type="a"]){color:red}}</style><p>Kaffe</p>',
    '<p style="font:12px \'Helvetica Neue\',Arial">Kaffe</p>',
    '<style>q{quotes:"«" "»"}li::before{content:"\\2022  "}</style><q>Kaffe</q>',
  ];
  for (const html of accepted) {
    assert.equal(lintEmailClaims({ kind: 'campaign', html }, site).ok, true, html);
    assert.equal(lintEmailClaims({ kind: 'campaign', html }, {}).ok, true, html);
  }
});

test('an attr() overflow is refused with its own reason', () => {
  let html = `<style>${'a::after{content:attr(t)}'}</style>`;
  for (let i = 0; i < 400; i += 1) html += `<b t="${i}"></b>`;
  const result = lintEmailClaims({ kind: 'campaign', subject: 'Hei', html }, {});
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'css_attr_overflow');
});

test('control characters do not split a word, raw or as a numeric reference', () => {
  const site = { regulatedClaims: true };
  const cases = [
    '<p>Prøv mela\u0001tonin i kveld</p>',
    '<p>Prøv mela&#1;tonin i kveld</p>',
    '<p>Prøv mela\u007ftonin i kveld</p>',
    '<p>Prøv mela\u0081tonin i kveld</p>',
    '<p>Prøv mela&#129;tonin i kveld</p>',
    '<p>Prøv mela&#x8d;tonin i kveld</p>',
  ];
  for (const html of cases) assert.equal(lintEmailClaims({ html }, site).ok, false, html);
  assert.equal(lintEmailClaims({ text: 'Prøv mela\u0001tonin i kveld' }, site).ok, false);
  assert.equal(lintEmailClaims({ subject: 'Prøv mela\u009ftonin' }, site).ok, false);
  assert.equal(lintEmailClaims({ html: '<p>Prøv\tkaffe\nog\r\nte</p>' }, site).ok, true);
});

const NEWSLETTER = `<!DOCTYPE html><html lang="nb"><head><meta charset="utf-8"><title>Ukens tilbud</title>
<style>body{font-family:'Helvetica Neue',Arial,sans-serif}.preheader{display:none!important}@media (max-width:600px){.mobile-hide{display:none!important}.col{width:100%!important}}
a[x-apple-data-detectors]{color:inherit!important}q{quotes:"«" "»"}li::before{content:"\\2022  "}</style>
<!--[if mso]><style>table{border-collapse:collapse}</style><![endif]--></head>
<body><div class="preheader" style="display:none;max-height:0;overflow:hidden">Ukens tilbud på kaffe&zwnj;&nbsp;&zwnj;&nbsp;</div>
<!--[if mso]><table role="presentation" width="600"><tr><td><![endif]-->
<!--[if !mso]><!-- --><div class="col" style="max-width:600px"><!--<![endif]-->
<table role="presentation"><tr><td><h1>Hei, Kari!</h1><p>Denne uken har vi <b>blåbær</b>, <i>bringebær</i> og kaffe fra Brasil. Kafé&shy;en vår på hjørnet er åpen.</p>
<p>Prisen er kr&nbsp;49,-. <a href="https://shop.example.com/tilbud">Se alle tilbud</a></p><ul><li>Økologisk</li><li>Fair&nbsp;trade</li></ul>
<img src="https://shop.example.com/logo.png" alt="Butikken" width="120"><p><q>Beste kaffen i byen</q></p>
<p class="mobile-hide">Gjelder så lenge lageret rekker.</p><p>Hilsen<br>Butikken</p></td></tr></table>
<!--[if !mso]><!-- --></div><!--<![endif]--><!--[if mso]></td></tr></table><![endif]-->
<p><a href="{{unsubscribeUrl}}">Meld deg av</a></p></body></html>`;

test('a realistic Norwegian newsletter is accepted on a health site and on an ordinary shop', () => {
  const text = 'Hei Kari! Ukens tilbud på blåbær og kaffe.';
  for (const site of [{ regulatedClaims: true }, {}]) {
    const result = lintEmailClaims({ kind: 'campaign', subject: 'Ukens tilbud: blåbær og kaffe', html: NEWSLETTER, text }, site);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.reason, undefined);
  }
  assert.equal(relay.unsubscribeLinkVisible(NEWSLETTER), true);
  const ms = lintMs(NEWSLETTER.repeat(100).slice(0, LIMIT), { regulatedClaims: true });
  assert.ok(ms < 500, `${ms.toFixed(0)} ms`);
});

// ---- round 6: one combined reading per client, Outlook conditions, CSS letters without strings

const IMG = 'src="https://shop.example.com/a.png"';
const refusedHtml = (html, site = { regulatedClaims: true }) => lintEmailClaims({ kind: 'campaign', subject: 'Hei', html }, site);

test('Outlook hides a downlevel-revealed branch only when its condition is false in every Outlook', () => {
  const caught = [
    // Outlook shows `[if mso]><!-->`, so its reading joins both halves.
    '<p>Prøv mela<!--[if mso]>to<![endif]--><!--[if mso]><!-->nin<!--<![endif]--> i kveld</p>',
    '<p>Prøv mela<!--[if mso | IE]>to<![endif]--><!--[if mso | IE]><!-->nin<!--<![endif]--> i kveld</p>',
    // `!mso | IE` and `!mso` are false in every Outlook: hidden there, so the halves join.
    '<p>Prøv mela<!--[if !mso | IE]><!-->zz<!--<![endif]-->tonin i kveld</p>',
    '<p>Prøv mela<!--[if !mso]><!-->zz<!--<![endif]-->tonin i kveld</p>',
    '<p>Prøv mela<!--[IF  !MSO ]><!-->zz<!--<![endif]-->tonin i kveld</p>',
  ];
  for (const html of caught) {
    const result = refusedHtml(html);
    assert.equal(result.ok, false, html);
    assert.equal(result.reason, undefined, html);
  }
});

test('two hiding methods combined, and a word split across a conditional comment, are read as one word', () => {
  const caught = {
    'display:none filler + img alt': `<p>Prøv mela<span style="display:none">x</span><img ${IMG} alt="tonin"> i kveld</p>`,
    'tiny filler + img alt': `<p>Prøv mela<span style="font-size:1px">x</span><img ${IMG} alt="tonin"> i kveld</p>`,
    'Outlook hide + img alt': `<p>Prøv mela<!--[if !mso]><!-->zz<!--<![endif]--><img ${IMG} alt="tonin"> i kveld</p>`,
    'inline p + display:none filler': '<style>p{display:inline;margin:0}</style><p>Prøv mela<span style="display:none">zz</span></p><p>tonin i kveld</p>',
    'inline p + tiny filler': '<style>p{display:inline;margin:0}</style><p>Prøv mela<span style="font-size:1px">zz</span></p><p>tonin i kveld</p>',
    'Outlook hide + mso-hide:all': '<p>Prøv mela<!--[if !mso]><!-->zz<!--<![endif]--><span style="mso-hide:all">yy</span>tonin i kveld</p>',
    'Outlook hide + [if mso] tiny filler': '<p>Prøv mela<!--[if !mso]><!-->zz<!--<![endif]--><!--[if mso]><span style="font-size:1px">yy</span><![endif]-->tonin i kveld</p>',
    'hidden + tiny + alt + inline p': `<style>p{display:inline;margin:0}</style><p>Prøv me<span style="display:none">a</span>la</p><p><span style="font-size:1px">b</span><img ${IMG} alt="to">nin i kveld</p>`,
    'images on + hidden filler': `<p>Prøv <img ${IMG} alt="x">mela<span hidden>zz</span>tonin i kveld</p>`,
    'tiny filler in a block hidden only on small screens': '<style>@media (max-width:600px){.m{display:none}}</style><p class="m">Prøv mela<span style="font-size:1px">zz</span>tonin i kveld</p>',
    '[if mso] mso-hide filler + half word, other half outside': '<p>Prøv mela<!--[if mso]><span style="mso-hide:all">zz</span>to<![endif]-->nin i kveld</p>',
    '[if mso] img alt half word': `<p>Prøv mela<!--[if mso]><img ${IMG} alt="to"><![endif]-->nin i kveld</p>`,
    '[if mso] tiny filler at the edge': '<p>Prøv mela<!--[if mso]><span style="font-size:1px">zz</span>to<![endif]-->nin i kveld</p>',
    'mso-hide for Outlook, display:none for browsers': '<p>Prøv mela<span style="mso-hide:all">to</span><span style="display:none">zz</span>nin i kveld</p>',
    '<style> in a decoy alt before the real style block': `<img ${IMG} alt='<style>"'><style>.h{display:none}</style><p>Prøv mela<span class="h">x</span><img ${IMG} alt="tonin"> i kveld</p>`,
    'centered block before the word (a block tag outside the old list)': '<center>Kjøp</center>melatonin i kveld',
  };
  for (const [label, html] of Object.entries(caught)) assert.equal(refusedHtml(html).ok, false, label);
  // A sentence that ends a block is not glued onto the next block's sentence by the joined reading.
  assert.equal(visibleEmailText({ html: '<p>Kaffe.</p><p>Te</p>' }).split('\n').includes('Kaffe.'), true);
  // Ordinary layout is not a claim.
  assert.equal(refusedHtml('<table><tr><td>Sov</td><td>godt</td></tr></table><p>Prøv <b>kaffe</b> og <i>te</i>.</p><img alt="Kopp" src="https://shop.example.com/k.png"><p>Ha en fin dag!</p>').ok, true);
});

test('control characters next to a filler element do not stop the squeeze (the scanner and the matcher share one list)', () => {
  const cases = [
    '<p>Prøv mela\u0001<span style="font-size:1px">zz</span>tonin i kveld</p>',
    '<p>Prøv mela&#1;<span style="font-size:1px">zz</span>tonin i kveld</p>',
    '<p>Prøv mela<span style="font-size:1px">zz</span>&#129;tonin i kveld</p>',
    '<p>Prøv mela<span style="font-size:1px">zz</span>\u007ftonin i kveld</p>',
  ];
  for (const html of cases) assert.equal(refusedHtml(html).ok, false, JSON.stringify(html));
});

test('CSS that paints letters without a quoted string is refused for marketing mail', () => {
  const cases = {
    'counter with lower-alpha': '<style>.x::before{counter-reset:m 13;content:counter(m,lower-alpha)}</style><p class="x">elatonin hjelper deg å sove</p>',
    'counters with upper-roman': '<style>.x::before{content:counters(m,".",upper-roman)}</style><p class="x">Sov</p>',
    'counter style through var()': '<style>.x::before{content:counter(m,var(--s))}</style><p class="x">Sov</p>',
    '@counter-style': '<style>@counter-style z{system:extends lower-alpha;suffix:""}</style><ol style="list-style:z inside;padding:0"><li value="13">elatonin</li></ol>',
    'attr() through a custom property': '<style>.x::before{--a:attr(data-m);content:var(--a)}</style><p class="x" data-m="Mela">tonin hjelper</p>',
    'escaped attr()': '<style>.x::before{content:\\61 ttr(data-m)}</style><p class="x" data-m="Mela">tonin hjelper</p>',
    'attr() in quotes': '<style>q{quotes:attr(data-o) attr(data-c)}</style><p>Prøv <q data-o="mela" data-c="">tonin</q> i kveld</p>',
    'escaped counter()': '<style>.x::before{counter-reset:m 13;content:\\63 ounter(m,lower-alpha)}</style><p class="x">elatonin</p>',
    'circled letters in content': '<style>.x::before{content:"\\24DC\\24D4\\24DB\\24D0"}</style><p class="x">tonin hjelper</p>',
    'attr() value as a character reference': '<style>.x::before{content:attr(data-m)}</style><p class="x" data-m="&#109;">elatonin</p>',
  };
  for (const [label, html] of Object.entries(cases)) {
    const result = refusedHtml(html, {});
    assert.equal(result.ok, false, label);
    assert.equal(result.reason, 'css_text', label);
  }
  const accepted = {
    'decimal counter': '<style>ol{counter-reset:item}li.n::before{counter-increment:item;content:counter(item) ". "}</style><ol><li class="n">Kaffe</li></ol>',
    'lettered list': '<ol style="list-style-type:lower-alpha"><li>Kaffe</li><li>Te</li></ol>',
    'print link address (Bootstrap)': '<style>@media print{a[href]::after{content:" (" attr(href) ")"}}</style><p><a href="https://shop.example.com/">Butikken</a></p>',
    'Word font names': '<p class="MsoNormal" style="font-family:&quot;Calibri&quot;,sans-serif;mso-fareast-font-family:Calibri;mso-bidi-font-family:&quot;Times New Roman&quot;">Hei</p>',
    'Word style names': '<style>p.MsoNormal{mso-style-unhide:no;mso-style-parent:"";mso-style-name:"Normal \\(Web\\)";font-family:"Calibri",sans-serif}</style><p class="MsoNormal">Hei</p>',
    'grid areas': '<style>.g{display:grid;grid-template-areas:"head head" "main side"}</style><div class="g">Hei</div>',
    'animation name': '<style>.a{animation-name:"fade"}</style><p class="a">Hei</p>',
  };
  for (const [label, html] of Object.entries(accepted)) {
    assert.equal(refusedHtml(html).ok, true, label);
    assert.equal(refusedHtml(html, {}).ok, true, label);
  }
  // attr() outside @media print still counts, also for href.
  assert.equal(refusedHtml('<style>a::after{content:" (" attr(href) ")"}</style><p><a href="https://shop.example.com/">Butikken</a></p>', {}).reason, 'css_text');
});

test('Latin small capitals fold like the other look-alike letters', () => {
  assert.equal(refusedHtml('<p>Prøv ᴍᴇʟᴀᴛᴏɴɪɴ i kveld</p>').ok, false);
  assert.equal(refusedHtml('<p>Prøv ᴍelatonin i kveld</p>').ok, false);
  assert.equal(lintEmailClaims({ subject: 'ᴍᴇʟᴀᴛᴏɴɪɴ' }, { regulatedClaims: true }).ok, false);
});

test('the unsubscribe link counts as visible only when both readings show it with text', () => {
  const hidden = {
    'class hidden by a style block': '<style>.x{display:none}</style><p class="x"><a href="{{unsubscribeUrl}}">Meld deg av</a></p>',
    'id hidden by a style block': '<style>#f{display:none}</style><div id="f"><a href="{{unsubscribeUrl}}">Meld deg av</a></div>',
    'inline display:none': '<p style="display:none"><a href="{{unsubscribeUrl}}">Meld deg av</a></p>',
    'a 1px font': '<p style="font-size:1px;color:#fff"><a href="{{unsubscribeUrl}}" style="color:#fff">x</a></p>',
    'only in the branch Outlook hides': '<!--[if !mso]><!--><p><a href="{{unsubscribeUrl}}">Meld deg av</a></p><!--<![endif]-->',
    'only in an Outlook conditional': '<!--[if mso]><p><a href="{{unsubscribeUrl}}">Meld deg av</a></p><![endif]-->',
    'mso-hide:all': '<p style="mso-hide:all"><a href="{{unsubscribeUrl}}">Meld deg av</a></p>',
    'a style block only Outlook applies': '<!--[if mso]><style>.f{display:none}</style><![endif]--><p class="f"><a href="{{unsubscribeUrl}}">Meld deg av</a></p>',
    'no text': '<p><a href="{{unsubscribeUrl}}"></a></p>',
  };
  for (const [label, html] of Object.entries(hidden)) assert.equal(relay.unsubscribeLinkVisible(html), false, label);
  const shown = {
    'omitted </head>': '<html><head><title>x</title><body><p><a href="{{unsubscribeUrl}}">Meld deg av</a></p>',
    'one link per branch': '<!--[if mso]><a href="{{unsubscribeUrl}}">Meld deg av</a><![endif]--><!--[if !mso]><!--><a href="{{unsubscribeUrl}}">Meld deg av</a><!--<![endif]-->',
    'a style block in a decoy comment hides nothing': '<!-- <style>.f{display:none}</style> --><p class="f"><a href="{{unsubscribeUrl}}">Meld deg av</a></p>',
    'a 12px footer': '<p style="font-size:12px;color:#777">Du får denne e-posten. <a href="{{unsubscribeUrl}}">Meld deg av</a></p>',
  };
  for (const [label, html] of Object.entries(shown)) assert.equal(relay.unsubscribeLinkVisible(html), true, label);
});

const CLAIM_TERMS = (() => {
  const read = (file) => JSON.parse(readFileSync(join(root, 'lib/seo-ops/claims', file), 'utf8'));
  const nb = read('disease-terms.nb.json');
  const en = read('disease-terms.en.json');
  return [...read('regulated-substances.json').substances.flatMap((s) => s.terms || []), ...(nb.diseases || []), ...(en.diseases || []), ...(nb.treatWording || [])];
})();

test('200 KB of hit-dense mail is checked in under 500 ms by the lint, checkLinks and the unsubscribe check', () => {
  lintEmailClaims({ subject: 'warm' }, { regulatedClaims: true });
  const views = '<!--[if !mso]><!-->q<!--<![endif]--><p>a<span hidden>h</span>b<img alt="z">c</p><p>x<b>y</b>z</p>';
  const unique = (unit) => {
    let html = views;
    for (let k = 0; Buffer.byteLength(html) < LIMIT - 600; k += 1) html += unit(k);
    return html;
  };
  const cases = {
    'every term as its own sentence': views + fillTo(CLAIM_TERMS.map((term) => `${term}. `).join(''), LIMIT - 400),
    'every term in its own block': views + fillTo(CLAIM_TERMS.map((term) => `<p>${term}.</p>`).join(''), LIMIT - 400),
    'melatonin. Sov<i>x</i>godt. repeated': views + fillTo('<p>melatonin. Sov<i>x</i>godt. </p>', LIMIT - 400),
    'many small conditionals with hits': fillTo(`<!--[if mso]><p>${CLAIM_TERMS.slice(0, 8).join(' ')}. <span hidden>x</span>a<b>c</b>d<img alt="e"></p><![endif]-->`, LIMIT - 400),
    'mela<i>x</i>tonin. repeated': fillTo('mela<i>x</i>tonin. ', LIMIT - 400),
    'every reading differs in every sentence': unique((k) => `<p>${CLAIM_TERMS[k % CLAIM_TERMS.length]} ${k}<span hidden>h</span>k<img alt="z">x</p><p>y<b>q</b>w${k}. </p>`),
    'every reading differs, Outlook too, no hit': unique((k) => `<p>Sov${k}<!--[if !mso]><!-->q<!--<![endif]--><span style="mso-hide:all">m</span><span hidden>h</span>k<img alt="z">x</p><p>y<b>q</b>w${k}<!--[if mso]>o<![endif]-->. </p>`),
  };
  for (const [label, html] of Object.entries(cases)) {
    const ms = lintMs(html, { regulatedClaims: true });
    assert.ok(ms < 500, `${label}: ${ms.toFixed(0)} ms`);
  }
});

test('a mail with more distinct text than the check reads is refused with claims_overflow', async () => {
  const { CLAIM_TEXT_CAP } = await import('../lib/email-claims.js');
  assert.equal(CLAIM_TEXT_CAP >= 1_000_000, true);
  // Every line unique, and a hidden element, an image, an inline element, a conditional comment and a
  // block tag on each make every reading of it different: past the cap the check refuses instead of
  // reading on, and it still finishes quickly.
  let html = '<style>.c{color:#123}</style>';
  const words = 'kaffe te kakao sukker melk fløte kanel vanilje '.repeat(2);
  for (let k = 0; Buffer.byteLength(html) < LIMIT - 400; k += 1) html += `<p>${k} ${words}${k}<i hidden>h</i>${k}<img alt=z>${k}<b class="c">e</b>${k}<!--[if mso]>o<![endif]-->${k}</p>\n`;
  let text = '';
  for (let k = 0; Buffer.byteLength(text) < LIMIT - 40; k += 1) text += `Linje ${k} i teksten.\n`;
  const t0 = performance.now();
  const result = lintEmailClaims({ kind: 'campaign', subject: 'Hei', html, text }, {});
  const ms = performance.now() - t0;
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'claims_overflow');
  assert.ok(ms < 500, `${ms.toFixed(0)} ms`);
  // The same body without the text part stays under the cap and is read in full.
  assert.equal(lintEmailClaims({ kind: 'campaign', subject: 'Hei', html }, {}).ok, true);
});

test('inside one word, each element can be shown or dropped on its own (fillers next to styled parts, at an edge)', () => {
  const tiny = 'style="font-size:1px"';
  const caught = {
    'filler next to a bold part': `<p>Prøv mela<span ${tiny}>zz</span><b>to</b>nin i kveld</p>`,
    'filler at the word start': `<p>Prøv <span ${tiny}>x</span>melatonin i kveld</p>`,
    'two fillers at the word start': `<p>Prøv <span ${tiny}>x</span><span ${tiny}>y</span>melatonin i kveld</p>`,
    'filler at the start + a bold part': `<p>Prøv <span ${tiny}>x</span>mela<b>to</b>nin i kveld</p>`,
    'whole-word term + a trailing filler': `<p>Hjelper mot kreft<span ${tiny}>x</span> i dag</p>`,
    'hidden + tiny + bold': `<p>Prøv mela<span hidden>x</span><span ${tiny}>y</span><b>to</b>nin</p>`,
    'two-word term, one word with a filler and a bold part': `<p>Mot høyt blod<i ${tiny}>y</i><b>tr</b>ykk</p>`,
    'alt part + filler + bold part': `<p>Prøv <img alt="me" ${IMG}>la<i ${tiny}>x</i><b>to</b>nin</p>`,
    'image on before the word + tiny filler': `<p>Prøv <img alt="x" ${IMG}><span ${tiny}>y</span>melatonin</p>`,
    'tiny space between two halves': `<p>Prøv mela<span ${tiny}> </span>tonin i kveld</p>`,
  };
  for (const [label, html] of Object.entries(caught)) assert.equal(refusedHtml(html).ok, false, label);
});

test('words in per-letter coloured spans and words with bold parts are not read as other words', () => {
  const rainbow = (word) => [...word].map((ch, k) => `<span style="color:hsl(${k * 40},80%,40%)">${ch}</span>`).join('');
  const accepted = [
    `<h1>${rainbow('SUPERTILBUD')} på ${rainbow('KOSTTILSKUDD')}</h1>`,
    `<h1>${rainbow('Vitaminer mineraler omega og proteinpulver for trening')}</h1>`,
    `<p>${rainbow('Bekreft')} bestillingen din</p>`,
    '<p><b>Super</b>tilbud på <b>vit</b>aminer, <i>mag</i>nesium og <u>sink</u>tabletter. <b>Fri</b>frakt over kr&nbsp;500,-.</p>',
    '<p class=MsoNormal><span class=SpellE>Kosttilskudd</span> med vit<span class=SpellE>amin</span> D og <span lang=EN-US>omega</span>-3.</p>',
    '<p>Hei<img alt="👋" src="https://shop.example.com/e.png">! Sommer<img alt="☀️" src="https://shop.example.com/s.png">salg på <b>blå</b>bær.</p>',
    '<p><b>Free</b>shipping on <i>multi</i>vitamins and <b>pro</b>biotics.</p>',
  ];
  for (const html of accepted) {
    assert.equal(refusedHtml(html).ok, true, html);
    assert.equal(refusedHtml(html, {}).ok, true, html);
  }
});

// ---- round 7: exotic markup refused, conditionals read on their own, faint fillers, block lines, plain elements

const markupOf = (html, kind = 'campaign', site = { regulatedClaims: true }) => {
  const result = lintEmailClaims({ kind, subject: 'Hei', html }, site);
  return result.reason === 'markup_unsupported' ? result.markup : '';
};

test('markup the check does not model is refused for marketing kinds (markup_unsupported with a code)', () => {
  const refused = {
    outlook_condition: [
      '<p>Hei<!--[if gte mso 15]>x<![endif]--></p>',
      '<p>Hei<!--[if lt mso 12]><!-->x<!--<![endif]--></p>',
      '<p>Hei<!--[if mso 12]>x<![endif]--></p>',
      '<p>Hei<!--[if !vml]><!-->x<!--<![endif]--></p>',
      '<p>Hei<!--[if gte vml 1]>x<![endif]--></p>',
      '<p>Hei<!--[if foo]>x<![endif]--></p>',
      '<p>Hei<!--[if mso & foo]><!-->x<!--<![endif]--></p>',
      '<p>Hei<!--[if (!mso]><!-->x<!--<![endif]--></p>',
      '<p>Hei<!--[if mso]>x--></p>',
      '<p>Hei<!--[if mso]><!--[if gte mso 9]>x<![endif]--><![endif]--></p>',
      '<p>Hei<!--[if !mso]><!-->a<!--[if mso]>q<![endif]-->b<!--<![endif]--></p>',
      // A version test around anything but style blocks.
      '<!--[if lte mso 11]><style>.x{width:100%}</style><p>Hei</p><![endif]-->',
    ],
    word_conditional: ['<p>Hei<![if !supportLists]>x<![endif]></p>', '<p>Hei<![if !mso]>x<![endif]></p>'],
    bidi_override: [
      '<p>Prøv <bdo dir="rtl">ninotalem</bdo></p>',
      '<p>Prøv <span style="direction:rtl;unicode-bidi:bidi-override">ninotalem</span></p>',
      '<style>.r{unicode-bidi: isolate-override}</style><p class="r">Hei</p>',
      '<p style="unicode-bidi:bidi-overrid\\65">Hei</p>',
    ],
    bidi_control: ['<p>Prøv ‮ninotalem‬</p>', '<p>Prøv &#x202e;ninotalem</p>', '<p>Prøv &#8238;ninotalem</p>', '<p>Prøv ⁧x⁩</p>'],
    first_letter: [
      '<style>p.x::first-letter{font-size:0}</style><p class="x">Xmelatonin</p>',
      '<style>p::first-letter{color:transparent;font-size:1px}</style><p>Xkreft</p>',
      '<style>p:first-line{display:none}</style><p>Hei</p>',
    ],
  };
  for (const [code, list] of Object.entries(refused)) {
    for (const html of list) {
      assert.equal(markupOf(html), code, html);
      assert.equal(markupOf(html, 'campaign', {}), code, `${html} (ordinary shop)`);
      assert.equal(markupOf(html, 'cart-recovery', {}), code, `${html} (cart recovery)`);
    }
  }
  // Non-marketing kinds keep their behaviour (not checked).
  for (const kind of ['welcome', 'double-opt-in', 'test']) {
    assert.equal(lintEmailClaims({ kind, subject: 'Hei', html: refused.outlook_condition[0] }, {}).ok, true, kind);
  }
  // A bidi control in the subject, the text part or the footer fields counts too.
  assert.equal(lintEmailClaims({ kind: 'campaign', subject: 'Hei ‮ninotalem' }, {}).markup, 'bidi_control');
  assert.equal(lintEmailClaims({ kind: 'campaign', subject: 'Hei', text: 'Prøv ‭melatonin' }, {}).markup, 'bidi_control');
  // A ::first-letter drop cap that only grows the letter is fine; <bdi> reorders text (round 8).
  assert.equal(markupOf('<style>p::first-letter{font-size:40px;float:left}</style><p>Kaffe</p>'), '');
  assert.equal(markupOf('<p>Navn: <bdi>Kari</bdi></p>'), 'bidi_direction');
});

test('the plain Outlook conditions, the MJML pair and MJML\'s style-only version test stay accepted', () => {
  const accepted = [
    '<p>Hei<!--[if mso]>x<![endif]--></p>',
    '<p>Hei<!--[if !mso]><!-->x<!--<![endif]--></p>',
    '<p>Hei<!--[IF  !MSO ]><!-- -->x<!--<![endif]--></p>',
    '<p>Hei<!--[if mso | IE]><table><tr><td><![endif]-->x<!--[if mso | IE]></td></tr></table><![endif]--></p>',
    '<p>Hei<!--[if !mso | IE]><!-->x<!--<![endif]--></p>',
    '<p>Hei<!--[if IE]>x<![endif]--><!--[if !IE]><!-->y<!--<![endif]--></p>',
    '<p>Hei<!--[if !mso]>x<![endif]--></p>',
    '<head><!--[if mso]><noscript><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript><![endif]--><!--[if lte mso 11]><style type="text/css">.mj-outlook-group-fix { width:100% !important; }</style><![endif]--></head><p>Hei</p>',
  ];
  for (const html of accepted) {
    assert.equal(markupOf(html), '', html);
    assert.equal(lintEmailClaims({ kind: 'campaign', subject: 'Hei', html }, { regulatedClaims: true }).ok, true, html);
  }
});

test('a conditional comment no modelled client splices in is still read on its own', () => {
  for (const html of [
    '<p>Hei</p><!--[if IE]><p>Melatonin hjelper deg å sove</p><![endif]-->',
    '<p>Hei</p><!--[if !mso]><p>Melatonin hjelper deg å sove</p><![endif]-->',
    '<p>Hei</p><!--[if !mso | IE]><p>Mela<span style="font-size:0">x</span>tonin</p><![endif]-->',
  ]) {
    const result = refusedHtml(html);
    assert.equal(result.ok, false, html);
    assert.deepEqual(result.terms.map((t) => t.term), ['melatonin'], html);
  }
  // Two such comments are read apart, not joined into one word.
  assert.equal(refusedHtml('<p>Hei</p><!--[if IE]>mela<![endif]--><!--[if IE]>tonin<![endif]-->').ok, true);
});

test('fillers in a tiny font, a transparent colour or white drop at no cost, at the edges of a word too', () => {
  const tiny = 'style="font-size:1px"';
  const white = 'style="color:#fff"';
  const caught = {
    'whole-word term + two tiny fillers': `<p>Hjelper mot kreft<i ${tiny}>x</i><i ${tiny}>y</i> i dag</p>`,
    'whole-word term + two white fillers': `<p>Hjelper mot kreft<i ${white}>x</i><i ${white}>y</i> i dag</p>`,
    'four tiny fillers + a bold part': `<p>Prøv mela<i ${tiny}>a</i><i ${tiny}>b</i><i ${tiny}>c</i><i ${tiny}>d</i><b>to</b>nin i kveld</p>`,
    'two leading tiny fillers + a bold part': `<p>Prøv <i ${tiny}>a</i><i ${tiny}>b</i>mela<b>to</b>nin i kveld</p>`,
    'transparent fillers by a class rule': '<style>.t{color:rgba(255,255,255,0)}</style><p>Prøv <i class="t">a</i><i class="t">b</i>mela<i class="t">c</i>tonin</p>',
    'near-white hex fillers': '<p>Prøv mela<i style="color:#fafafa">a</i><i style="color:#FEFEFE">b</i><i style="color:hsl(0,0%,98%)">c</i><i style="color:rgb(250 250 250)">d</i><b>to</b>nin</p>',
    'a font shorthand with a weight': '<p>Prøv mela<i style="font:300 4px Arial">a</i><i style="font:bold 0.3em/1 x">b</i><i style="font:300 4px Arial">c</i><i style="font:300 4px Arial">d</i><b>to</b>nin</p>',
  };
  for (const [label, html] of Object.entries(caught)) assert.equal(refusedHtml(html).ok, false, label);
  assert.equal(refusedHtml(caught['whole-word term + two tiny fillers'].replace('kreft', 'astma'), {}).ok, false, 'astma on an ordinary shop');
  // White text alone does not hide an unsubscribe link (dark footers): see the relay tests.
});

test('a minified mail with no full stops is read block by block, and a term across a block boundary is still read', () => {
  const head = '<html><head><style>@media (max-width:480px){.mob-hide{display:none!important}}</style></head><body><div style="display:none">Prisliste</div><!--[if mso]><table><tr><td><![endif]--><table>';
  const tail = '</table><!--[if mso]></td></tr></table><![endif]--><p>Hilsen Butikken <a href="{{unsubscribeUrl}}">Meld deg av</a></p></body></html>';
  let html = head;
  for (let k = 0; Buffer.byteLength(html) < LIMIT - 600; k += 1) html += `<tr><td><b>Kaffe</b>kvern ${k}</td><td><b>Brasil</b> Santos</td><td>kr ${k},90</td><td><img alt="bilde ${k}" src="https://shop.example.com/p.png"></td><td>På lager<span class="mob-hide"> i Oslo</span></td></tr>`;
  html += tail;
  const t0 = performance.now();
  const result = lintEmailClaims({ kind: 'campaign', subject: 'Prisliste', html }, { regulatedClaims: true });
  const ms = performance.now() - t0;
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(ms < 500, `${ms.toFixed(0)} ms`);
  assert.ok(visibleEmailText({ html, subject: 'Prisliste' }).length < CLAIM_TEXT_CAP_R7 / 4);
  const across = [
    '<table><tr><td>Mot høyt</td><td>blodtrykk</td></tr></table>',
    '<p>Hjelper mot hjerte-</p><p>og karsykdom</p>',
    '<style>p{display:inline}</style><p>mela</p><p>tonin</p>',
    '<table><tr><td>Mot høy</td><td>t blod<i style="font-size:1px">y</i><b>tr</b>ykk</td></tr></table>',
    '<p>Mot høyt<span style="display:none"> </span><span class="h"> blod</span><span style="display:none">zz</span>trykk</p><style>.h{display:none}</style>',
    // A line break in the source is a space on screen.
    '<p>Mot høyt\nblodtrykk</p>',
    `${html.slice(0, -tail.length)}<tr><td>Mot høyt</td><td>blodtrykk</td></tr>${tail}`,
  ];
  for (const mail of across) assert.equal(refusedHtml(mail).ok, false, mail.slice(-200));
  // The plain-text part wraps its lines.
  assert.equal(lintEmailClaims({ kind: 'campaign', subject: 'Hei', text: 'Vi hjelper deg mot høyt\nblodtrykk hver dag' }, {}).ok, false);
  // A sentence end before the boundary keeps the two blocks apart.
  assert.equal(refusedHtml('<p>Les om sykdom og høyt.</p><p>Blodtrykk måles i mmHg.</p>').ok, true);
});
const CLAIM_TEXT_CAP_R7 = 1_500_000;

test('a bare inline element nothing styles is never dropped (bold halves of compounds and brands)', () => {
  const accepted = [
    '<p>Vi støtter <b>Kreft</b><i>foreningen</i> i oktober.</p>',
    '<p>Vi støtter Kreft<b>foreningen</b> i oktober.</p>',
    '<p>Rabatt for medlemmer i Astma<b>forbundet</b>.</p>',
    '<p>Ny butikk på Kols<b>ås</b>!</p>',
    '<p>Ask our <b>Spe</b>cialist today.</p>',
    '<p>Yoga <b>Re</b>treats in spring.</p>',
    '<p>Checkout <b>se</b>cures your card.</p>',
    '<p><b>BE</b>KREFT</p>',
    '<p>Behandler<b>en</b> din hjelper deg.</p>',
    '<p>Covid<sup>19</sup>-tiltak er over.</p>',
    '<p>En ADHD<i>vennlig</i> planlegger.</p>',
    '<p>Les om <a href="https://shop.example.com/">kosttilskudd</a>ene våre.</p>',
  ];
  for (const html of accepted) {
    assert.equal(refusedHtml(html).ok, true, html);
    assert.equal(refusedHtml(html, {}).ok, true, html);
  }
  // Styled, classed or type-styled elements can still be squeezed.
  for (const html of [
    '<p>Ask our <b style="letter-spacing:-1em">Spe</b>cialist today.</p>',
    '<p>Ask our <b class="x">Spe</b>cialist today.</p>',
    '<style>b{font-size:9px}</style><p>Ask our <b>Spe</b>cialist today.</p>',
    '<style>*{margin:0}</style><p>Ask our <b>Spe</b>cialist today.</p>',
    '<p>Prøv mela<ruby>to<rt>zz</rt></ruby>nin i kveld</p>',
  ]) assert.equal(refusedHtml(html).ok, false, html);
});

test('the per-word search stops a word as soon as no element can bring a state back, and stays fast with styled units', () => {
  const ALL = 'abcdefghijklmnopqrstuvwxyzæøå';
  const O = '<!--[if mso]>o<![endif]-->';
  const fillTo = (unit, bytes) => unit.repeat(Math.floor(bytes / Buffer.byteLength(unit)));
  const cases = {
    'one word, 25k styled siblings': '<style>.c{color:#c00}</style><p><b>' + ALL + fillTo('<i class="c">d</i>', LIMIT - 300) + '</b></p>',
    'rainbow words in cells, Outlook differs': '<style>.c{color:#c00}</style>' + O + '<table><tr>' + fillTo('<td>' + [...'abcdefghijklmnopqrstuvwxyz'].map((c) => `<i class="c">${c}</i>`).join('') + '</td>', LIMIT - 400) + '</tr></table>',
    'white rainbow words, Outlook differs': '<style>.w{color:#fff}</style>' + O + fillTo('<p>' + [...ALL].map((c) => `<i class="w">${c}</i>`).join('') + '</p>', LIMIT - 300),
    'hidden units keep states alive': O + fillTo('<p>' + [...'abcdefghijklmnopqrstuvwxyz'].map((c) => `<i hidden>${c}</i>`).join('') + '</p>', LIMIT - 300),
  };
  lintEmailClaims({ subject: 'warm' }, { regulatedClaims: true });
  for (const [label, html] of Object.entries(cases)) {
    assert.ok(Buffer.byteLength(html) <= LIMIT, label);
    // The better of two runs: a slow path is slow in both, a busy machine slows only one.
    let ms = Infinity;
    for (let run = 0; run < 2; run += 1) {
      const t0 = performance.now();
      lintEmailClaims({ kind: 'campaign', subject: 'Hei', html }, { regulatedClaims: true });
      ms = Math.min(ms, performance.now() - t0);
    }
    assert.ok(ms < 500, `${label}: ${ms.toFixed(0)} ms`);
  }
});

// ---- round 8: plain elements need plain ancestors, boundaries look through padding, reordering, dark mode

const r8 = (html, site = { regulatedClaims: true }, extra = {}) => lintEmailClaims({ kind: 'campaign', subject: 'Hei', html, ...extra }, site);
const BIG = 'style="font-size:16px;color:#222"';
const nestR8 = (tag, depth, inner) => `${`<${tag}>`.repeat(depth)}${inner}${`</${tag}>`.repeat(depth)}`;

test('round 8: a bare element is plain only when every ancestor up to its block is bare too', () => {
  const refused = {
    'tiny parent, styled halves': `<p>Prøv <span style="font-size:1px"><span ${BIG}>mela</span><b>x</b><span ${BIG}>tonin</span></span> i kveld.</p>`,
    'font-size:0 parent': `<p>Prøv <span style="font-size:0"><span ${BIG}>mela</span><b>x</b><span ${BIG}>tonin</span></span> i kveld.</p>`,
    'white parent': '<p>Prøv <span style="color:#fff"><span style="color:#222">mela</span><i>x</i><span style="color:#222">tonin</span></span> i kveld.</p>',
    'parent tiny by a class rule': '<style>.w{font-size:1px}.k{font-size:16px}</style><p>Prøv <span class="w"><span class="k">mela</span><b>x</b><span class="k">tonin</span></span> i kveld.</p>',
    'transparent parent': '<p>Prøv <span style="color:transparent"><span style="color:#222">mela</span><i>xy</i><span style="color:#222">tonin</span></span> i kveld.</p>',
    'td font-size:0 with a link filler': `<table><tr><td style="font-size:0"><span ${BIG}>mela</span><a href="https://shop.example.com/">x</a><span ${BIG}>tonin</span></td></tr></table>`,
    'four fillers under a tiny parent': `<p>Prøv <span style="font-size:1px"><span ${BIG}>me</span><b>x</b><span ${BIG}>la</span><b>x</b><span ${BIG}>to</span><b>x</b><span ${BIG}>ni</span><b>x</b><span ${BIG}>n</span></span> i kveld.</p>`,
    'negative letter-spacing parent': '<p>Prøv <span style="letter-spacing:-1em"><span style="letter-spacing:0">mela</span><b>x</b><span style="letter-spacing:0">tonin</span></span> i kveld.</p>',
    'ten nested <small>': `<p>Prøv mela${nestR8('small', 10, 'x')}tonin i kveld.</p>`,
    'two nested <sub>': `<p>Prøv mela${nestR8('sub', 2, 'x')}tonin i kveld.</p>`,
    'nested <sup> in <small>': '<p>Prøv mela<small><sup>x</sup></small>tonin i kveld.</p>',
    '@import of a remote style sheet': '<style>@import url("https://shop.example.com/m.css");</style><p>Prøv mela<b>x</b>tonin i kveld.</p>',
    '<link rel=stylesheet>': '<link rel="stylesheet" href="https://shop.example.com/m.css"><p>Prøv mela<b>x</b>tonin i kveld.</p>',
    'look-alike Google Fonts host': '<link rel="stylesheet" href="https://fonts.googleapis.com.shop.example.com/m.css"><p>Prøv mela<b>x</b>tonin i kveld.</p>',
  };
  for (const [label, html] of Object.entries(refused)) assert.equal(r8(html).ok, false, label);
  assert.equal(r8(`<p>Mot <span style="font-size:1px"><span ${BIG}>kre</span><b>x</b><span ${BIG}>ft</span></span>.</p>`, {}).ok, false, 'disease word, shop site');
  // Still plain: bare siblings, one <small>/<sup>, and a Google Fonts style sheet.
  for (const html of [
    '<p>Vi støtter <b>Kreft</b><i>foreningen</i> i oktober.</p>',
    '<p>Covid<sup>19</sup>-tiltak er over.</p>',
    '<p>Ask our <small>Spe</small>cialist today.</p>',
    '<link rel="stylesheet" href="https://fonts.googleapis.com/css?family=Ubuntu:400"><p>Vi støtter Kreft<b>foreningen</b>.</p>',
    '<style>@import url(https://fonts.googleapis.com/css?family=Ubuntu:400);</style><p>Vi støtter Kreft<b>foreningen</b>.</p>',
    '<div style="font-size:14px;color:#333">Vi støtter Kreft<b>foreningen</b>.</div>',
  ]) {
    assert.equal(r8(html).ok, true, html);
    assert.equal(r8(html, {}).ok, true, html);
  }
});

test('round 8: block boundaries are read through padding, invisible characters and empty blocks', () => {
  const z = (n, ch = '&#8203;') => ch.repeat(n);
  const refused = {
    'ZWSP before a cell boundary': `<table><tr><td>Prøv mela${z(9)}</td><td>tonin i kveld.</td></tr></table>`,
    'ZWSP after a cell boundary': `<table><tr><td>Prøv mela</td><td>${z(40)}tonin i kveld.</td></tr></table>`,
    'soft hyphens at a cell boundary': `<table><tr><td>Prøv mela${z(30, '&shy;')}</td><td>tonin i kveld.</td></tr></table>`,
    'raw word joiners': `<table><tr><td>Prøv mela${'⁠'.repeat(30)}</td><td>tonin i kveld.</td></tr></table>`,
    'two-word term joined': `<table><tr><td>Mot høyt blod${z(30)}</td><td>trykk.</td></tr></table>`,
    'inline-block divs': `<div style="display:inline-block">Prøv mela${z(30)}</div><div style="display:inline-block">tonin i kveld.</div>`,
    'ZWSP in an empty span at the edge': `<table><tr><td>Prøv mela<span>${z(30)}</span></td><td>tonin i kveld.</td></tr></table>`,
    'empty cells between the halves': `<table><tr><td>Prøv mela</td>${'<td></td><td> </td>'.repeat(300)}<td>tonin i kveld.</td></tr></table>`,
    'nbsp run after the first word': `<p>Mot høyt${z(200, '&nbsp;')}</p><p>blodtrykk hjelper dette.</p>`,
    'ZWSP inside the first word': `<p>Mot h${z(200)}øyt</p><p>blodtrykk hjelper dette.</p>`,
    'ZWSP inside the second word': `<p>Mot høyt</p><p>blod${z(200)}trykk hjelper dette.</p>`,
    'nbsp run before the second word': `<p>Mot høyt</p><p>${z(200, '&nbsp;')}blodtrykk hjelper dette.</p>`,
    'ZWSP and nbsp mixed': `<p>Mot høyt${'&#8203;&nbsp;'.repeat(100)}</p><p>blodtrykk.</p>`,
    'empty divs between the words': `<p>Mot høyt</p>${'<div></div>'.repeat(300)}<p>blodtrykk.</p>`,
    'blank divs between the words': `<p>Mot høyt</p>${'<div>&nbsp;</div><div> </div>'.repeat(150)}<p>blodtrykk.</p>`,
  };
  for (const [label, html] of Object.entries(refused)) assert.equal(r8(html).ok, false, label);
  assert.equal(r8(`<table><tr><td>Hjelper mot kre${z(30)}</td><td>ft.</td></tr></table>`, {}).ok, false, 'disease word, shop site');
  // The plain-text part: blanks before a line break and empty lines.
  for (const text of ['Mot høyt' + ' '.repeat(200) + '\nblodtrykk.', 'Mot høyt' + '\n'.repeat(200) + 'blodtrykk.', 'Mot høyt\r\nblodtrykk.']) {
    assert.equal(r8('<p>Hei</p>', {}, { text }).ok, false, JSON.stringify(text.slice(0, 12)));
  }
  // A sentence end still keeps two blocks apart, and ordinary blocks stay fine.
  assert.equal(r8(`<p>Les om høyt.</p>${'<div></div>'.repeat(50)}<p>Blodtrykk måles i mmHg.</p>`).ok, true);
  assert.equal(r8('<table><tr><td>Kaffe</td><td>kvern</td></tr></table>', {}).ok, true);
});

test('round 8: layout that reorders text is refused as bidi_direction', () => {
  const markupOf = (html) => r8(html).markup || '';
  for (const html of [
    '<table dir="rtl"><tr><td>tonin</td><td>Prøv mela</td></tr></table>',
    '<p DIR = "RTL">Hei</p>',
    '<p dir="&#114;tl">Hei</p>',
    '<p dir="auto">ש Hei</p>',
    '<p dir="auto">&#1513; Hei</p>',
    '<p>Navn: <bdi>Kari</bdi></p>',
    '<table style="direction:rtl"><tr><td>a</td></tr></table>',
    '<style>.t{direction : RTL}</style><table class="t"><tr><td>a</td></tr></table>',
    '<style>.t{dir\\65 ction:rtl}</style><p class="t">a</p>',
    '<div style="display:flex;flex-direction:row-reverse"><span>a</span></div>',
    '<div style="display:flex;flex-flow:column-reverse wrap"><span>a</span></div>',
    '<div style="display:flex"><span style="order:2">a</span><span>b</span></div>',
    '<div style="display:grid"><span style="grid-column:2">a</span><span>b</span></div>',
    '<p>Hei ‏ tilbud</p>',
    '<p>Hei &rlm; tilbud</p>',
    '<p>Hei &#x200f; tilbud</p>',
    '<p>Hei ؜ tilbud</p>',
  ]) assert.equal(markupOf(html), 'bidi_direction', html);
  assert.equal(r8('<p>Hei</p>', {}, { text: 'Hei ‏ tilbud' }).markup, 'bidi_direction');
  // Left-to-right markup, and dir=auto without a right-to-left letter (MJML writes it), stay accepted.
  for (const html of ['<div lang="nb" dir="auto">Hei</div>', '<p dir="ltr">Hei</p>', '<div style="direction:ltr">Hei</div>', '<p>Ordre 12 – levert</p>']) {
    assert.equal(r8(html).ok, true, html);
  }
  // Floats stay a residual: not refused.
  assert.equal(markupOf('<p><span style="float:right">a</span>b</p>'), '');
});

test('round 8: dark-mode rules are not read as white text; ::first-letter in white is refused', () => {
  const dark = '<style>@media (prefers-color-scheme: dark){body,.bg{background-color:#121212!important} h1,p,span,a,b,strong,td{color:#ffffff!important}} [data-ogsc] p,[data-ogsc] b{color:#ffffff!important}</style>';
  for (const html of [
    `${dark}<p>Vi støtter <b>Kreft</b>foreningen i oktober.</p>`,
    `${dark}<p>Ask our <b>Spe</b>cialist today.</p>`,
    `${dark}<p>Rabatt for medlemmer i Astma<b>forbundet</b>.</p>`,
  ]) {
    assert.equal(r8(html).ok, true, html);
    assert.equal(r8(html, {}).ok, true, html);
  }
  // A dark-mode block that also paints the background white still counts as white text.
  const paleDark = '<style>@media (prefers-color-scheme: dark){body{background:#fff} .w{color:#fff}}</style>';
  assert.equal(r8(`${paleDark}<p>Prøv me<i class="w">x</i>la<i class="w">x</i>to<i class="w">x</i>ni<i class="w">x</i>n i kveld.</p>`).ok, false);
  // White text outside a dark-mode block counts as before, and so does a light-mode or mixed query,
  // or an Outlook.com dark-mode selector when the mail sets that attribute itself.
  const fillers = '<p data-ogsc="">Prøv me<i class="w">x</i>la<i class="w">x</i>to<i class="w">x</i>ni<i class="w">x</i>n i kveld.</p>';
  for (const css of [
    '.w{color:#fff}',
    '@media (prefers-color-scheme: light){.w{color:#fff}}',
    '@media (prefers-color-scheme: dark), screen{.w{color:#fff}}',
    '@media not all and (prefers-color-scheme: dark){.w{color:#fff}}',
    '[data-ogsc] .w{color:#fff}',
  ]) assert.equal(r8(`<style>${css}</style>${fillers}`).ok, false, css);
  for (const css of ['p::first-letter{color:#fff}', 'p::first-letter{color:#fefefe;font-size:9px}', 'p::first-line{color:white}']) {
    assert.equal(r8(`<style>${css}</style><p>Zmelatonin</p>`).markup, 'first_letter', css);
  }
  assert.equal(r8('<style>p::first-letter{font-size:40px;float:left}</style><p>Kaffe</p>').ok, true);
});

test('round 8: a comment that only looks like an Outlook conditional is refused', () => {
  for (const html of ['<!-- [if mso]><p>Hei</p><![endif]-->', '<!--\n[if mso]><p>Hei</p><![endif]-->', '<!--  [IF !mso]><!-->Hei<!--<![endif]-->']) {
    assert.equal(r8(html).markup, 'outlook_condition', html);
  }
  assert.equal(r8('<!-- vanlig kommentar --><p>Hei</p>').ok, true);
});

test('round 8: simple 200 KB bodies stay fast: each lint inside the CPU budget, never too_complex', () => {
  const VAR = '<span style="display:none">h</span><img alt="a" src="https://shop.example.com/a.png"><!--[if mso]><p>o</p><![endif]--><!--[if IE]><p>ie</p><![endif]-->';
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const rw = (n) => Array.from({ length: n }, () => 'abcdefghijklmnopqrstuvwxyzæøå'[Math.floor(rnd() * 29)]).join('');
  const fill = (head, unit, tail = '') => {
    const parts = [head];
    let bytes = Buffer.byteLength(head + tail);
    for (let k = 0; ; k += 1) {
      const piece = unit(k);
      bytes += Buffer.byteLength(piece);
      if (bytes > LIMIT - 200) break;
      parts.push(piece);
    }
    return parts.join('') + tail;
  };
  const footer = '<div style="font:12px sans-serif;color:#666">Du får denne. <a href="{{unsubscribeUrl}}">Meld deg av</a></div>';
  const cases = {
    'og<br>': fill(VAR, () => 'og<br>'),
    '<p>og': fill(VAR, () => '<p>og'),
    '<p>og</p>': fill(VAR, () => '<p>og</p>'),
    '<li>og': fill(VAR + '<ul>', () => '<li>og', '</ul>'),
    '<td>og</td>': fill(VAR + '<table><tr>', () => '<td>og</td>', '</tr></table>'),
    '<div>og</div>': fill(VAR, () => '<div>og</div>'),
    'random two-letter cells': fill(VAR + '<table><tr>', () => `<td>${rw(2)}</td>`, '</tr></table>'),
    'one-letter cells': fill(VAR + '<table><tr>', () => `<td>${rw(1)}</td>`, '</tr></table>'),
    'term starts in cells': fill(VAR + '<table><tr>', (k) => `<td>${['mela', 'tonin', 'kre', 'ft', 'høy', 'blod'][k % 6]}${rw(1)}</td>`, '</tr></table>'),
    'every line differs, kr|eft': fill('', () => `<p>w kr${VAR.slice(0, 85)}</p><p>eftx w</p>`),
    'spaced høyt lines': fill(VAR, () => `<p>${rw(4)} ${rw(4)} høyt</p>`),
    'plain <b> letters': fill(VAR + '<p>', () => `<b>${rw(1)}</b>`, '</p>'),
    'white <b> letters': fill('<style>b{color:#fff}</style>' + VAR + '<p>', () => `<b>${rw(1)}</b>`, '</p>'),
  };
  lintEmailClaims({ subject: 'warm' }, { regulatedClaims: true });
  // The median of three runs, so one slow run on a busy machine does not fail the test; every one of
  // these ordinary shapes must also finish inside the check's CPU budget (never too_complex).
  const median = (values) => [...values].sort((a, b) => a - b)[1];
  for (const [label, html] of Object.entries(cases)) {
    assert.ok(Buffer.byteLength(html) <= LIMIT, label);
    const lints = [];
    const alls = [];
    for (let run = 0; run < 3; run += 1) {
      const t0 = performance.now();
      const result = lintEmailClaims({ kind: 'campaign', subject: 'Hei', html }, { regulatedClaims: true });
      assert.notEqual(result.markup, 'too_complex', label);
      lints.push(performance.now() - t0);
      relay.checkLinks(html, { domain: 'shop.example.com' });
      relay.unsubscribeLinkVisible(html);
      relay.unsubscribeLinkVisible(relay.withFooterHtml(html, footer));
      alls.push(performance.now() - t0);
    }
    // (Typically 100-300 ms each; the bound is the check's own budget, so a busy machine passes.)
    assert.ok(median(lints) < relay.CHECK_BUDGET_MS, `${label}: lint ${median(lints).toFixed(0)} ms`);
    assert.ok(median(alls) < 1.5 * relay.CHECK_BUDGET_MS, `${label}: relay checks ${median(alls).toFixed(0)} ms`);
  }
});

// ---- round 9: a CPU budget, linear <p> closing, per-selector dark mode, plain-rule fixes, parent-text fillers

test('round 9: a check that runs past its CPU budget is refused as too_complex', () => {
  // Any shape works for the budget: a zero budget refuses even a short mail, through the same path.
  const short = '<p>Kaffe til halv pris</p>';
  assert.deepEqual(
    lintEmailClaims({ kind: 'campaign', subject: 'Hei', html: short }, { regulatedClaims: true }, { budgetEnd: performance.now() - 1 }),
    { ok: false, terms: [], checked: true, reason: 'markup_unsupported', markup: 'too_complex' },
  );
  assert.equal(lintEmailClaims({ kind: 'welcome', subject: 'Hei', html: short }, {}, { budgetEnd: performance.now() - 1 }).ok, true, 'not checked');
  // A deliberately slow shape against a small budget: 2048 white and tiny rules over random subsets of
  // twenty classes (every rule shares its classes with hundreds of others), and elements with all
  // twenty classes plus one of their own. The check stops at the deadline, not later.
  let seed = 3;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const K = 'abcdefghijklmnopqrst'.split('');
  let html = '<style>';
  for (let k = 0; k < 1024; k += 1) {
    const chain = K.filter(() => rnd() < 0.5).map((c) => `.${c}`).join('');
    html += `${chain}{color:#fff}${chain}.z{font-size:1px}`;
  }
  html += '</style>';
  for (let k = 0; Buffer.byteLength(html) < LIMIT - 200; k += 1) html += `<i class="${K.join(' ')} u${k}">x</i>`;
  const t0 = performance.now();
  const result = lintEmailClaims({ kind: 'campaign', subject: 'Hei', html }, { regulatedClaims: true }, { budgetEnd: performance.now() + 5 });
  const ms = performance.now() - t0;
  assert.equal(result.markup, 'too_complex');
  assert.ok(ms < 100, `stopped after ${ms.toFixed(0)} ms`);
  // Outside a budget the helpers still answer (visibleEmailText and the relay helpers are not limited).
  assert.equal(relay.withCheckBudget(performance.now() + 1000, () => 7), 7);
  assert.throws(() => relay.withCheckBudget(performance.now() - 1, () => 7), relay.CheckBudgetExceeded);
});

test('round 9: closing an open <p> stays linear behind a button or a cell (kind campaign and welcome)', () => {
  const cases = {
    'p, button, 33k i, 20k h1': '<p><button>' + '<i>'.repeat(33000) + '<h1>'.repeat(20000),
    'p, td, 33k i, 20k h1': '<p><td>' + '<i>'.repeat(33000) + '<h1>'.repeat(20000),
    'p, table, td, 10k b, 10k div': '<p><table><tr><td>' + '<b>'.repeat(10000) + '<div>'.repeat(10000),
  };
  lintEmailClaims({ subject: 'warm' }, {});
  for (const [label, html] of Object.entries(cases)) {
    for (const kind of ['campaign', 'welcome']) {
      const t0 = performance.now();
      lintEmailClaims({ kind, subject: 'Hei', html }, { regulatedClaims: true });
      relay.unsubscribeLinkVisible(html);
      relay.unsubscribeLinkVisible(relay.withFooterHtml(html, '<div><a href="{{unsubscribeUrl}}">Meld deg av</a></div>'), { allowUnsupported: true });
      const ms = performance.now() - t0;
      assert.ok(ms < 700, `${label} ${kind}: ${ms.toFixed(0)} ms`);
    }
  }
  // A block start tag still closes an open <p>, and a button or cell still fences it.
  assert.equal(relay.unsubscribeLinkVisible('<p style="font-size:7px">Små vilkår<div><a href="{{unsubscribeUrl}}">Meld deg av</a></div>'), true);
  assert.equal(relay.unsubscribeLinkVisible('<p style="font-size:7px"><button>x<div><a href="{{unsubscribeUrl}}">Meld deg av</a></div>'), false);
});

test('round 9: the Outlook.com dark-mode exemption is decided per selector', () => {
  for (const css of [
    '[data-ogsc] b, b{color:#fff}',
    ':not([data-ogsc]) b{color:#fff}',
    'body:not([data-ogsb]) b{color:#fff}',
    ':where([data-ogsc],html) b{color:#fff}',
    ':is([data-ogsc],html) b{color:#fff}',
  ]) assert.equal(r8(`<style>${css}</style><p>Prøv mela<b>x</b>tonin i kveld.</p>`).ok, false, css);
  // A positive [data-og…] selector stays exempt, and so do dark-only media queries of any colour.
  const body = '<p>Vi støtter Kreft<b>foreningen</b> i oktober. Ny butikk på Kols<strong>ås</strong>!</p>';
  for (const css of [
    '[data-ogsc] b,[data-ogsc] strong{color:#eeeeee!important}',
    '@media (prefers-color-scheme: dark){p,b,strong{color:#e0e0e0!important}}',
    '@media (prefers-color-scheme: dark){body{background:#121212!important}a,b,strong{color:#8ab4f8!important}}',
    '@media screen and (max-width:600px) and (prefers-color-scheme: dark){b,strong{color:#ffffff!important}}',
    ':root{color-scheme:light dark;supported-color-schemes:light dark}@media (prefers-color-scheme: dark){b,strong{color:#ffffff!important}}',
    '*{-ms-text-size-adjust:100%;-webkit-text-size-adjust:100%;box-sizing:border-box}',
    'a[x-apple-data-detectors]{color:inherit!important}body,table,td,a{-webkit-text-size-adjust:100%}',
  ]) {
    assert.equal(r8(`<style>${css}</style>${body}`).ok, true, css);
    assert.equal(r8(`<style>${css}</style>${body}`, {}).ok, true, css);
  }
  // A query that also matches outside dark mode is not dark-only.
  assert.equal(r8('<style>@media screen and (max-width:600px), (prefers-color-scheme: dark){b{color:#fff}}</style><p>Prøv mela<b>x</b>tonin i kveld.</p>').ok, false);
  assert.equal(r8('<style>@media (not (prefers-color-scheme: dark)) and (prefers-color-scheme: dark){b{color:#fff}}</style><p>Prøv mela<b>x</b>tonin i kveld.</p>').ok, false);
});

test('round 9: plain-element fixes: links, namespaces, encoded rel, bare blocks, RTL letters', () => {
  const A = 'href="https://shop.example.com/"';
  for (const [label, html] of Object.entries({
    'white cell, link halves, bare filler': `<table><tr><td style="color:#ffffff"><a ${A}>Prøv mela</a><b>x</b><a ${A}>tonin i kveld.</a></td></tr></table>`,
    'white p, link halves, bare filler': `<p style="color:#fff"><a ${A}>Prøv mela</a><i>x</i><a ${A}>tonin i kveld.</a></p>`,
    'namespaced type rule h|b': '<style>@namespace h url(http://www.w3.org/1999/xhtml); h|b{font-size:1px}</style><p>Prøv mela<b>x</b>tonin i kveld.</p>',
    'namespaced hiding rule h|b': '<style>@namespace h url(http://www.w3.org/1999/xhtml); h|b{display:none}</style><p>Prøv mela<b>zz</b>tonin i kveld.</p>',
    'namespaced attribute rule [h|data-x]': '<style>[h|data-x]{font-size:1px}</style><p>Prøv mela<b data-x="">x</b>tonin i kveld.</p>',
    'encoded rel=stylesheet': '<link rel="&#115;tylesheet" href="https://shop.example.com/m.css"><p>Prøv mela<b>x</b>tonin i kveld.</p>',
    'bare cell between two cells': '<style>col.c{visibility:collapse}</style><table cellpadding="0" cellspacing="0"><col><col class="c"><col><tr><td>Prøv mela</td><td>x</td><td>tonin i kveld.</td></tr></table>',
  })) assert.equal(r8(html).ok, false, label);
  // U+FEFF (a byte order mark) is no right-to-left letter: dir=auto stays accepted next to it.
  assert.equal(r8('<div dir="auto">﻿Hei</div>').ok, true);
  assert.equal(r8('<div dir="auto">ﻼHei</div>').markup, 'bidi_direction');
});

test('round 9: a filler that is the parent\'s own text inside a white, tiny or zero-size parent is dropped', () => {
  const big = 'style="font-size:16px;color:#222"';
  for (const [label, html] of Object.entries({
    '1px p, own-text filler': `<p style="font-size:1px"><span ${big}>Prøv mela</span>x<span ${big}>tonin i kveld.</span></p>`,
    '1px p, own-text space': `<p style="font-size:1px"><span ${big}>Prøv mela</span> <span ${big}>tonin i kveld.</span></p>`,
    'font-size:0 p, own-text filler': `<p style="font-size:0"><span ${big}>Prøv mela</span>x<span ${big}>tonin i kveld.</span></p>`,
    'white td, own-text filler': '<table><tr><td style="color:#ffffff"><span style="color:#222">Prøv mela</span>x<span style="color:#222">tonin i kveld.</span></td></tr></table>',
    'MJML-like td font-size:0px with inline-block divs': '<table><tr><td style="font-size:0px"><div style="font-size:14px;display:inline-block">Prøv mela</div>x<div style="font-size:14px;display:inline-block">tonin i kveld.</div></td></tr></table>',
  })) assert.equal(r8(html).ok, false, label);
  // Ordinary text in a white hero cell on a dark background, and MJML's spacing, stay accepted.
  for (const html of [
    '<table><tr><td style="background:#000;color:#ffffff">Ukens tilbud: 20 % på all kaffe.</td></tr></table>',
    '<table><tr><td style="font-size:0px"><div style="font-size:14px;display:inline-block">Ukens tilbud</div> <div style="font-size:14px;display:inline-block">på kaffe</div></td></tr></table>',
  ]) assert.equal(r8(html).ok, true, html);
});

test('round 9: Outlook conditions true in every version or in none are accepted; version-partial ones only around Office markup', () => {
  const body = '<p>Ukens tilbud: 20 % på all kaffe.</p>';
  for (const html of [
    `<html><head><!--[if gte mso 9]><xml><o:OfficeDocumentSettings><o:AllowPNG></o:AllowPNG><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml><![endif]--></head><body>${body}</body></html>`,
    `<html><body><!--[if (gte mso 9)|(IE)]><table width="600"><tr><td><![endif]-->${body}<!--[if (gte mso 9)|(IE)]></td></tr></table><![endif]--></body></html>`,
    `<html><head><!--[if gte mso 15]><xml><o:OfficeDocumentSettings><o:AllowPNG/></o:OfficeDocumentSettings></xml><![endif]--></head><body>${body}</body></html>`,
    `<html><body><!--[if gte mso 9]><v:rect xmlns:v="urn:schemas-microsoft-com:vml" fill="true" stroke="false" style="width:600px;"><v:fill type="tile" src="https://shop.example.com/bg.png" color="#7bceeb" /><v:textbox inset="0,0,0,0"><![endif]--><div>${body}</div><!--[if gte mso 9]></v:textbox></v:rect><![endif]--></body></html>`,
    `<p>Hei<!--[if !mso&!IE]><!-->x<!--<![endif]--></p>`,
    `<p>Hei<!--[if !!mso]><!-->x<!--<![endif]--></p>`,
  ]) assert.equal(r8(html).ok, true, html);
  // Version-partial conditions around anything a reader sees stay refused.
  for (const html of [
    '<p>Hei<!--[if gte mso 15]>x<![endif]--></p>',
    '<!--[if gte mso 15]><xml><o:a>1</o:a></xml>Hei<![endif]-->',
    '<!--[if lt mso 12]><v:textbox>Hei</v:textbox><![endif]-->',
    '<!--[if gte mso 15]><v:rect><div>Hei</div></v:rect><![endif]-->',
  ]) assert.equal(r8(html).markup, 'outlook_condition', html);
});

// ---- check time per site

test('the check-time limiter: a site that burns its window is refused, another is not, and the window recovers', () => {
  const limiter = relay.createCheckTimeLimiter({ capMs: 100, windowMs: 60_000, maxSites: 3 });
  const t = NOW;
  assert.deepEqual(limiter.check('a', t), { ok: true, retryAfter: 0 });
  limiter.charge('a', 60, t);
  limiter.charge('a', 50, t + 10_000);
  const over = limiter.check('a', t + 20_000);
  assert.equal(over.ok, false);
  // The first 60 ms leave the window at t + 60 s: 40 s after t + 20 s.
  assert.equal(over.retryAfter, 40);
  assert.equal(limiter.check('b', t + 20_000).ok, true, 'another site is unaffected');
  assert.equal(limiter.check('a', t + 59_000).ok, false);
  assert.equal(limiter.check('a', t + 60_000).ok, true, 'the oldest charge has left the window');
  assert.equal(limiter.used('a', t + 60_000), 50);
  assert.equal(limiter.used('a', t + 70_000), 0);
  // At most maxSites sites are kept (the least recently charged goes first); idle ones are dropped.
  for (const id of ['b', 'c', 'd', 'e']) limiter.charge(id, 1, t + 80_000);
  assert.equal(limiter.size(), 3);
  assert.equal(limiter.check('z', t + 200_000).ok, true);
  assert.equal(limiter.size(), 0, 'sites idle for a whole window are dropped');
  // Charges of nothing, or with no site, are ignored.
  limiter.charge('', 500, t);
  limiter.charge('q', 0, t);
  assert.equal(limiter.size(), 0);
});

test('POST /api/hub/email/lint: a site over its check-time window gets 429 check_budget with Retry-After', async () => {
  await store.saveEmailSettings({ enabled: true, rollout: { mode: 'allowlist', siteIds: [site.id] } });
  await auth.issuePending(site.id, { now: NOW });
  const key = store.readEmailSiteKeys()[site.id].pending.key;
  await auth.confirmProvision(key, { now: NOW });
  let clock = NOW;
  const checkLimiter = relay.createCheckTimeLimiter({ capMs: 50 });
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  const adminAuth = (_req, _res, next) => next();
  registerEmailSiteRoutes(app, { adminAuth, hub, sales: { getSalesClients: () => [] } }, { now: () => clock, startJobs: false, relayDeps: { checkLimiter, checkBudgetMs: 0 } });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (kind = 'campaign') => fetch(`${base}/api/hub/email/lint`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-site-key': site.site_key, 'x-email-key': key },
    body: JSON.stringify({ subject: 'Hei', html: '<p>Kaffe</p>', kind }),
  });
  try {
    // With no budget the check is too_complex and counts the whole budget (here 0 ms): still allowed.
    const first = await post();
    assert.equal(first.status, 422);
    assert.equal((await first.json()).markup, 'too_complex');
    // Burn the window: the next lint (any kind) is refused before the check runs.
    checkLimiter.charge(site.id, 60, clock);
    for (const kind of ['campaign', 'welcome']) {
      const refused = await post(kind);
      assert.equal(refused.status, 429, kind);
      assert.deepEqual(await refused.json(), { ok: false, code: 'rate_limited', reason: 'check_budget', retryAfter: 60, retryAt: new Date(clock + 60_000).toISOString() });
      assert.equal(refused.headers.get('retry-after'), '60');
    }
    clock += 61_000;
    const recovered = await post('welcome');
    assert.equal(recovered.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// ---- round 10

test('round 10: <body text|link|vlink|alink> and <font color> colour the text as a color rule does', () => {
  const A = '<a href="https://shop.example.com/">x</a>';
  const doc = (attrs, inner) => `<!doctype html><html><head></head><body${attrs}><p>Prøv mela${inner}tonin i kveld.</p></body></html>`;
  const link = (t) => `<a href="https://shop.example.com/">${t}</a>`;
  for (const [label, html] of [
    ['L1', doc(' link="#ffffff" vlink="#ffffff" alink="#ffffff"', A)],
    ['L2', doc(' link="white" vlink="white"', A)],
    ['L3', doc(' link="#fefefe" vlink="#fefefe" bgcolor="#fefefe"', A)],
    ['alink only', doc(' alink="#ffffff"', A)],
    ['B2', `<html><body text="#ffffff"><p>${link('Prøv mela')}x${link('tonin i kveld.')}</p></body></html>`],
    ['B2 legacy hex without #', `<html><body text="ffffff"><p>${link('Prøv mela')}x${link('tonin i kveld.')}</p></body></html>`],
    ['B2 legacy garbage read as near-white', `<html><body text="fffxfffxfffx"><p>${link('Prøv mela')}x${link('tonin i kveld.')}</p></body></html>`],
    ['font color', `<p><font color="#fff">${link('Prøv mela')}x${link('tonin i kveld.')}</font></p>`],
    ['B4', `<html><body link="#ffffff" vlink="#ffffff"><div style="font-family:Arial;font-size:14px;color:#222">Prøv mela${A}tonin i kveld.</div></body></html>`],
  ]) assert.deepEqual(r8(html).terms.map((t) => t.term), ['melatonin'], label);
  assert.deepEqual(r8(`<html><body link="#ffffff"><p>Mot høyt${A} blodtrykk.</p></body></html>`).terms.map((t) => t.term), ['høyt blodtrykk'], 'B5');
  // Ordinary mail with these attributes stays accepted.
  for (const html of [
    '<html><body text="#222222" link="#0b5cad" vlink="#0b5cad" bgcolor="#ffffff"><p>Ukens tilbud: 20 % på all kaffe. <a href="https://shop.example.com/">Se tilbudet</a></p></body></html>',
    '<html><body text="#ffffff" bgcolor="#111111"><p>Nye varer i <a href="https://shop.example.com/">nettbutikken</a> denne uka.</p></body></html>',
    '<p><font color="#ffffff" face="Arial">Les mer</font> om <font color="#333333">høstens nyheter</font>.</p>',
  ]) assert.equal(r8(html).ok, true, html);
  // Without the attribute the link is a bare filler, but one letter inside a word is dropped whatever
  // it looks like; a longer bare link is read as written.
  assert.equal(r8(doc('', A)).ok, false, 'L0 control');
  assert.equal(r8(doc('', '<a href="https://shop.example.com/">xxxx</a>')).ok, true, 'L0 control, four letters');
});

test('round 10: an Outlook version test never splices its text; <xml/> opens nothing and every island must close', () => {
  const P = (s) => `<!doctype html><html><head></head><body><p>Prøv ${s} i kveld.</p></body></html>`;
  const BR = '<!--[if !mso]><!--><span>x</span><!--<![endif]-->';
  for (const [label, html] of [
    ['Y1', P(`mela${BR}<!--[if lt mso 16]><xml/>x<![endif]-->tonin`)],
    ['Y2', P(`mela${BR}<!--[if lte mso 15]><xml/>x<![endif]-->tonin`)],
    ['Y4', P(`mela${BR}<!--[if lt mso 16]><xml><xml/></xml>x<![endif]-->tonin`)],
    ['Y5', P(`mela${BR}<!--[if lt mso 16]><xml>x<![endif]-->tonin`)],
    ['Y7', `<p>Mot høyt<!--[if !mso]><!--><span>.</span><!--<![endif]--><!--[if lt mso 16]><xml/>.<![endif]--> blodtrykk</p>`],
    ['end tag before any island', P(`mela${BR}<!--[if lt mso 16]></xml>x<xml></xml><![endif]-->tonin`)],
  ]) assert.equal(r8(html).ok, false, label);
  // The Outlook reading of a version test holds its tags, and text only inside a closed island (read:
  // a claim there is still found).
  const scanned = relay.scanMarkup('<p>a<!--[if gte mso 15]><xml><o:a>Hei</o:a></xml><![endif]-->b</p>');
  assert.deepEqual(scanned.unsupported, []);
  assert.equal(scanned.tokens.some((tok) => tok.type === 'text' && tok.text.includes('Hei')), true);
  assert.deepEqual(r8('<p>Hei <!--[if gte mso 15]><xml><o:a>Melatonin gir bedre søvn</o:a></xml><![endif]--></p>').terms.map((t) => t.term), ['melatonin']);
  const partial = relay.scanMarkup('<p>a<!--[if gte mso 15]><span>Hei</span><![endif]-->b</p>');
  assert.deepEqual(partial.unsupported, ['outlook_condition']);
  assert.equal(partial.tokens.some((tok) => tok.type === 'text' && tok.text.includes('Hei')), false);
  assert.equal(partial.tokens.some((tok) => tok.type === 'start' && tok.name === 'span'), true);
  // MJML, Mailchimp, Stripo, Cerberus and VML heads stay accepted.
  const body = '<p>Ukens tilbud: 20 % på all kaffe.</p>';
  for (const head of [
    '<!--[if mso]><noscript><xml><o:OfficeDocumentSettings><o:AllowPNG/><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript><![endif]--><!--[if lte mso 11]><style type="text/css">.mj-outlook-group-fix { width:100% !important; }</style><![endif]-->',
    '<!--[if gte mso 15]><xml><o:OfficeDocumentSettings><o:AllowPNG/><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml><![endif]-->',
    '<!--[if (mso 16)]><style type="text/css">a {text-decoration: none;}</style><![endif]--><!--[if gte mso 9]><style>sup { font-size: 100% !important; }</style><![endif]-->',
    '<!--[if gte mso 9]><xml><o:OfficeDocumentSettings><o:AllowPNG/><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml><![endif]--><!--[if mso]><style>* { font-family: sans-serif !important; }</style><![endif]-->',
    '<!--[if gte mso 9]><xml><o:OfficeDocumentSettings><o:AllowPNG/></o:OfficeDocumentSettings></xml><![endif]--><!--[if gte vml 1]><v:rect><v:fill/></v:rect><![endif]-->',
  ]) {
    const html = `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;
    const res = r8(html);
    if (head.includes('gte vml')) assert.equal(res.markup, 'outlook_condition', 'an unparsed condition stays refused');
    else assert.equal(res.ok, true, head);
  }
});

test('round 10: CSS content with attr() is read in one pass and capped per declaration', () => {
  const head = '<style>p::before{content:';
  const tail = '}</style><p>Hei</p>';
  const fill = (unit) => head + unit.repeat(Math.floor((LIMIT - 1024 - head.length - tail.length) / unit.length)) + tail;
  for (const unit of ['attr(a,"") ', '"." attr(a,".") ', 'attr(a,"1")']) {
    const html = fill(unit);
    const t0 = performance.now();
    const scanned = relay.scanMarkup(html);
    const ms = performance.now() - t0;
    assert.equal(scanned.contentOverflow, true, unit);
    assert.ok(ms < 500, `${unit}: scan ${ms.toFixed(0)} ms`);
    let chars = 0;
    for (const seg of scanned.segments) chars += String(seg.value || '').length;
    assert.ok(chars < 1e6, `${unit}: ${chars} segment characters`);
    assert.equal(relay.checkLinks(html, { domain: 'shop.example.com' }).some((v) => v.reason === 'markup'), true);
  }
  // Under the cap a fallback and a static string still join into one word.
  assert.deepEqual(r8('<style>p::before{content:"mela" attr(data-x, "tonin")}</style><p>Hei</p>').terms.map((t) => t.term), ['melatonin']);
  assert.deepEqual(r8('<style>p::after{content:attr(data-a) "tonin"}</style><p data-a="mela">Hei</p>').ok, false);
});

test('round 10: POST /api/hub/email/lint runs in the check pool: the attr() payload never blocks the loop; a full pool is 429 busy', async () => {
  await store.saveEmailSettings({ enabled: true, rollout: { mode: 'allowlist', siteIds: [site.id] } });
  await auth.issuePending(site.id, { now: NOW });
  const key = store.readEmailSiteKeys()[site.id].pending.key;
  await auth.confirmProvision(key, { now: NOW });
  const servers = [];
  const start = async (relayDeps) => {
    const app = express();
    app.use(express.json({ limit: '1mb' }));
    registerEmailSiteRoutes(app, { adminAuth: (_q, _s, next) => next(), hub, sales: { getSalesClients: () => [] } }, { now: () => NOW, startJobs: false, relayDeps });
    const server = await new Promise((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    servers.push(server);
    return `http://127.0.0.1:${server.address().port}`;
  };
  const post = (base, html, kind) => fetch(`${base}/api/hub/email/lint`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-site-key': site.site_key, 'x-email-key': key },
    body: JSON.stringify({ subject: 'Hei', html, kind }),
  });
  const head = '<style>p::before{content:';
  const tail = '}</style><p>Hei</p>';
  const payload = head + 'attr(a,"") '.repeat(Math.floor((LIMIT - 1024 - head.length - tail.length) / 11)) + tail;
  try {
    const checkLimiter = relay.createCheckTimeLimiter();
    const base = await start({ checkLimiter });
    for (const kind of ['campaign', 'welcome']) {
      let last = performance.now();
      let worst = 0;
      const beat = setInterval(() => {
        const at = performance.now();
        worst = Math.max(worst, at - last - 5);
        last = at;
      }, 5);
      let res;
      try {
        res = await post(base, payload, kind);
      } finally {
        clearInterval(beat);
      }
      const json = await res.json();
      if (kind === 'campaign') assert.deepEqual([res.status, json.reason], [422, 'css_attr_overflow']);
      else assert.equal(json.links.some((link) => link.reason === 'markup'), true);
      assert.ok(worst < 50, `${kind}: event loop stalled ${worst.toFixed(0)} ms`);
    }
    // The time of a welcome lint (which reads no claims) is charged too.
    assert.ok(checkLimiter.used(site.id, NOW) > 0);
    const busyBase = await start({ checkLimiter, checkPool: { deadlineMs: 1000, run: async () => ({ status: 'busy', retryAfter: 1 }) } });
    const before = checkLimiter.used(site.id, NOW);
    const busy = await post(busyBase, '<p>Kaffe</p>', 'campaign');
    assert.equal(busy.status, 429);
    assert.equal(busy.headers.get('retry-after'), '1');
    assert.deepEqual(await busy.json(), { ok: false, code: 'rate_limited', reason: 'busy', retryAfter: 1, retryAt: new Date(NOW + 1000).toISOString() });
    assert.equal(checkLimiter.used(site.id, NOW), before);
    const killedBase = await start({ checkLimiter: relay.createCheckTimeLimiter(), checkPool: { deadlineMs: 1000, run: async () => ({ status: 'killed', ms: 1000, stages: {} }) } });
    const killed = await post(killedBase, '<p>Kaffe</p>', 'campaign');
    assert.deepEqual([killed.status, (await killed.json()).markup], [422, 'too_complex']);
    const killedWelcome = await post(killedBase, '<p>Kaffe</p>', 'welcome');
    assert.deepEqual([killedWelcome.status, (await killedWelcome.json()).reason], [422, 'too_complex']);
  } finally {
    for (const server of servers) await new Promise((resolve) => server.close(resolve));
  }
});

test('round 10: VML WordArt text (v:textpath string) is refused for marketing kinds', () => {
  const html = '<html><body><!--[if mso]><v:shape style="width:300px;height:40px"><v:textpath string="Melatonin gir bedre søvn"/></v:shape><![endif]--><p>Hei</p></body></html>';
  assert.equal(r8(html).markup, 'vml_text');
  assert.equal(r8(html, {}, { kind: 'welcome' }).ok, true);
  assert.equal(r8('<!--[if mso]><v:textpath string="2024"/><![endif]--><p>Hei</p>').ok, true, 'digits only');
});

test('round 11: text in (nearly) the colour behind it is a filler that can be dropped, for any colour', () => {
  const T = (inner, attrs) => `<!doctype html><html><head></head><body><table role="presentation" width="100%"><tr><td ${attrs}>${inner}</td></tr></table></body></html>`;
  for (const [label, html] of [
    ['V2', T('<span style="color:#ffcc00">Prøv mela</span>x<span style="color:#ffcc00">tonin i kveld.</span>', 'bgcolor="#123456" style="background:#123456;color:#123456"')],
    ['V13', T('<font color="#123456"><font color="#ffcc00">Prøv mela</font>x<font color="#ffcc00">tonin i kveld.</font></font>', 'bgcolor="#123456"')],
    ['V18', T('<span style="color:#333">Prøv mela</span>x<span style="color:#333">tonin i kveld.</span>', 'bgcolor="#e8e8e8" style="background:#e8e8e8;color:#e8e8e8"')],
    ['body bgcolor and text', '<html><body bgcolor="#123456" text="#123456"><font color="#ffcc00">Prøv mela</font>x<font color="#ffcc00">tonin i kveld.</font></body></html>'],
    ['named colours', T('<span style="color:gold">Prøv mela</span>x<span style="color:gold">tonin i kveld.</span>', 'style="background-color:navy;color:navy"')],
    ['style-block rules', '<html><head><style>.d{background:#123456}.y{color:#ffcc00}.h{color:#12345a}</style></head><body><table><tr><td class="d"><span class="y">Prøv mela<span class="h">x</span>tonin i kveld.</span></td></tr></table></body></html>'],
    ['link on its own background', '<p>Prøv mela<a href="https://shop.example.com/" style="background:#cc0000;color:#cc0000">x</a>tonin i kveld.</p>'],
    ['rgb() and hsl()', T('<span style="color:#ffcc00">Prøv mela</span><span style="color:hsl(0, 0%, 91%)">x</span><span style="color:#ffcc00">tonin i kveld.</span>', 'style="background:rgb(232, 232, 232) url(https://shop.example.com/bg.png)"')],
  ]) assert.deepEqual(r8(html).terms.map((t) => t.term), ['melatonin'], label);
  // Ordinary coloured layouts stay accepted.
  for (const html of [
    T('<p style="color:#ffffff">Ukens tilbud: 20 % på all kaffe. <a href="https://shop.example.com/" style="color:#ffcc00">Se tilbudet</a></p>', 'bgcolor="#123456" style="background:#123456;color:#ffffff"'),
    T('<p>Nye varer i nettbutikken denne uka, <span style="color:#999999">levert av Fjordbutikken</span>.</p>', 'bgcolor="#e8e8e8" style="background:#e8e8e8;color:#333333"'),
    '<html><body bgcolor="#111111" text="#eeeeee" link="#ffcc00"><p>Høstens nyheter er her. <a href="https://shop.example.com/">Handle nå</a></p></body></html>',
    '<table><tr><td style="background:#2e7d32;border-radius:3px"><a href="https://shop.example.com/" style="background:#2e7d32;color:#ffffff;padding:10px 25px">Til butikken</a></td></tr></table>',
  ]) assert.equal(r8(html).ok, true, html);
});

test('a narrow space between letters (hair, thin, six-per-em, narrow no-break ...) does not split a word; a word gap stays a gap', () => {
  const P = (inner) => `<!doctype html><html><body><p>${inner}</p></body></html>`;
  for (const [label, inner] of [
    ['hair space', 'Prøv mela&#8202;tonin i kveld.'],
    ['thin space', 'Prøv mela&#8201;tonin i kveld.'],
    ['six-per-em space', 'Prøv mela&#8198;tonin i kveld.'],
    ['narrow no-break space', 'Prøv mela&#8239;tonin i kveld.'],
    ['medium mathematical space', 'Prøv mela&#8287;tonin i kveld.'],
    ['ideographic space', 'Prøv mela&#12288;tonin i kveld.'],
    ['hair space in a bare span', 'Prøv mela<span>&#8202;</span>tonin i kveld.'],
    ['two narrow spaces', 'Prøv me&#8201;la&#8202;tonin i kveld.'],
    ['thin space as the word gap', 'Prøv&#8201;melatonin i kveld.'],
    ['thin space next to a white filler', 'Prøv mela&#8201;<span style="color:#ffffff">wxyz</span>tonin i kveld.'],
  ]) assert.deepEqual(r8(P(inner)).terms.map((t) => t.term), ['melatonin'], label);
  assert.equal(checkCampaignClaims('Prøv mela tonin i kveld.', { regulatedClaims: true }).ok, false, 'plain text');
  assert.equal(checkCampaignClaims('Prøv melatonin i kveld.', { regulatedClaims: true }).ok, false, 'plain text word gap');
  // Numbers with narrow-space thousands separators and ordinary text stay accepted.
  for (const inner of ['Nå 10&#8239;000 kr i rabatt, og 2&#8201;500 kunder fornøyde.', 'Kaffe&#8201;–&#8201;te og kakao', 'Åpent 10&#8201;–&#8201;18 hver dag.']) assert.equal(r8(P(inner)).ok, true, inner);
});

test('combining accent marks do not split a term; precomposed accented letters are left as written (French and Nordic words keep their meaning)', () => {
  const P = (inner) => `<!doctype html><html><body><p>${inner}</p></body></html>`;
  for (const [label, inner] of [
    ['combining acute', 'Prøv mela&#x301;tonin i kveld.'],
    ['combining acute in a bare span', 'Prøv mela<span>&#x301;</span>tonin i kveld.'],
    ['combining grave and diaeresis', 'Prøv me&#x300;latoni&#x308;n i kveld.'],
  ]) assert.deepEqual(r8(P(inner)).terms.map((t) => t.term), ['melatonin'], label);
  assert.equal(checkCampaignClaims('Prøv mela\u0301tonin i kveld.', { regulatedClaims: true }).ok, false, 'plain text');
  // (A visibly accented spelling written with a precomposed letter is a documented limit.)
  assert.equal(r8(P('Prøv melátonin i kveld.')).ok, true, 'precomposed á is left as written');
  assert.equal(r8(P('Prøv melÅtonin i kveld.')).ok, true, 'Å is not A');
  assert.equal(r8(P('Prøv bla&#x30a;bær i kveld.')).ok, true, 'a decomposed å stays å');
  for (const inner of [
    'Blåbær, multebær og ærlig søt kåring i Ålesund, Tromsø og Bodø.',
    'Hilsen Zoë Müller, René Sørensen, Åsa Lindström, Jürgen Ødegård og Søren Kierkegaard.',
    'Kaffé, crème brûlée, smörgåsbord, façade, naïve, piñata, Øystein, Ærø, Håkon og Pål.',
    'Une personne démente, des déments, une dépression atlantique et les curés du village.',
  ]) assert.equal(r8(P(inner)).ok, true, inner);
});
