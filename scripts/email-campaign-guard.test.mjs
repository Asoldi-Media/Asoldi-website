// A campaign or win-back refuses a regulated substance or a disease name. Treat wording, and
// disease names on cart recovery, back-in-stock and review request, count only when the site's
// email row has regulatedClaims. An authorised claim worded exactly is delivered. Every marketing
// kind counts toward the per-site daily cap; only campaign, win-back and review request are
// refused when it is full. Welcome, double-opt-in and test are not claims-checked and do not use
// that cap. The 3-day gap still applies to a campaign that the claims check lets through.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-email-campaign-guard-'));
process.env.APP_DATA_DIR = dataDir;
delete process.env.BREVO_API_KEY;

const store = await import('../data/email-store.js');
const auth = await import('../lib/email-site-auth.js');
const relay = await import('../lib/email-relay.js');
const { createEmailLog } = await import('../lib/email-log.js');
const { createEmailQuota, memoryLedgerStore } = await import('../lib/email-quota.js');
const { registerEmailHubRoutes } = await import('../lib/routes/email-hub-routes.js');
const { lintEmailClaims } = await import('../lib/email-claims.js');

const DAY0 = Date.parse('2026-11-03T10:00:00Z');
const EXACT_EN = 'Vitamin C contributes to the normal function of the immune system';
const EXACT_NB = 'Vitamin C bidrar til normal funksjon av immunsystemet';
const CHANGED = 'Vitamin C contributes to the normal function of the cancer system';
const SITE = {
  id: 'site_nordlys',
  site_key: 'pk-nordlys',
  domain: 'nordlys.example.com',
  name: 'Nordlys Handel',
  features: { emailMarketing: true, ecommerce: true },
  clientAdmin: { email: 'eier@nordlys.example.invalid' },
};
const SENDER = {
  legalName: 'Nordlys Handel AS',
  orgNumber: '999 999 999',
  address: 'Kai 1, 0001 Eksempelvik',
  email: 'post@nordlys.example.invalid',
};
const log = createEmailLog({ flushMs: 0, dir: join(dataDir, 'email-log') });
let refCounter = 0;
let key = '';

test.before(async () => {
  await store.saveEmailSettings({
    enabled: true,
    rollout: { mode: 'allowlist', siteIds: [SITE.id] },
    brevo: { planTier: 'starter', termsConfirmedAt: '2026-10-30T10:00:00.000Z' },
  });
  await auth.issuePending(SITE.id, { now: DAY0 });
  key = store.readEmailSiteKeys()[SITE.id].pending.key;
  await auth.confirmProvision(key, { now: DAY0 });
  await store.patchEmailSite(SITE.id, { dpa: { acceptedAt: '2026-10-01T00:00:00.000Z', version: 'v1' }, regulatedClaims: true });
});

function paidSettings(extra = {}) {
  return store.deepMerge(store.readEmailSettings(), extra);
}

function quotaFor(settings) {
  return createEmailQuota({ store: memoryLedgerStore(), settings: () => settings });
}

function mail(over = {}) {
  refCounter += 1;
  const html = '<html><body><p>Hei fra butikken</p><a href="https://nordlys.example.com/kasse">Til butikken</a> <a href="{{unsubscribeUrl}}">Meld deg av</a></body></html>';
  return {
    kind: 'campaign',
    ref: `cmp_${refCounter}`,
    step: 1,
    to: { email: `leser${refCounter}@example.invalid`, name: 'Kari' },
    subject: 'Nytt fra butikken',
    html,
    text: 'Hei fra butikken. Til butikken: https://nordlys.example.com/kasse Meld deg av: {{unsubscribeUrl}}',
    replyTo: 'post@nordlys.example.invalid',
    consent: { basis: 'explicit', scope: 'newsletter', grade: 'checkout', at: '2026-11-03T09:00:00.000Z', textHash: 'sha256:ab12' },
    sender: SENDER,
    ...over,
  };
}

function stubBrevo() {
  const calls = [];
  return {
    calls,
    brevoConfigured: () => true,
    sendBrevoEmail: async (payload) => {
      calls.push(payload);
      return { providerMessageId: `<m${calls.length}@smtp.example.invalid>`, mode: 'brevo' };
    },
  };
}

function send(input, { now = DAY0, settings = paidSettings(), quota = quotaFor(settings), brevo = stubBrevo() } = {}) {
  return relay.relaySend(SITE, input, { now, emailKey: key, deps: { settings, brevo, log, quota } }).then((result) => ({ result, brevo, quota }));
}

function termHit(body, word) {
  return (body.terms || []).some((term) => String(term.term).toLowerCase() === word);
}

test('the per-site campaign cap defaults to 100 sends in one Oslo day', () => {
  assert.equal(store.defaultEmailSettings().quota.perSiteCampaignMax, 100);
  assert.equal(store.defaultEmailSettings().quota.perRecipientCampaignEveryDays, 3);
});

test('a campaign that names melatonin or a disease is refused with the terms, and the exact authorised wording is sent', async () => {
  const settings = paidSettings();
  const quota = quotaFor(settings);
  const brevo = stubBrevo();
  const deps = { now: DAY0, settings, quota, brevo };

  const melatonin = await send(mail({ subject: 'Melatonin i kveld' }), deps);
  assert.equal(melatonin.result.status, 422);
  assert.equal(melatonin.result.body.code, 'regulated_claims');
  assert.equal(melatonin.result.body.ok, false);
  assert.equal(termHit(melatonin.result.body, 'melatonin'), true);
  assert.equal(brevo.calls.length, 0);

  const encodedBase = mail();
  const encoded = await send({ ...encodedBase, html: encodedBase.html.replace('Hei fra butikken', 'Prøv mel&#97;tonin') }, deps);
  assert.equal(encoded.result.status, 422, JSON.stringify(encoded.result.body));
  assert.equal(encoded.result.body.code, 'regulated_claims');
  assert.equal(termHit(encoded.result.body, 'melatonin'), true);

  const hidden = await send(mail({ subject: 'mela\u200btonin i kveld' }), deps);
  assert.equal(hidden.result.status, 422);
  assert.equal(termHit(hidden.result.body, 'melatonin'), true);

  const compoundBase = mail();
  const compound = await send({ ...compoundBase, text: compoundBase.text.replace('Hei fra butikken', 'Melatonintabletter') }, deps);
  assert.equal(compound.result.status, 422);
  assert.equal(termHit(compound.result.body, 'melatonin'), true);

  const disease = await send(mail({ subject: 'Mot høyt blodtrykk' }), deps);
  assert.equal(disease.result.status, 422);
  assert.equal(disease.result.body.code, 'regulated_claims');
  assert.equal(termHit(disease.result.body, 'høyt blodtrykk'), true);

  const cancerBase = mail();
  const cancer = await send({
    ...cancerBase,
    subject: CHANGED,
    html: cancerBase.html.replace('Hei fra butikken', CHANGED),
    text: `${CHANGED} https://nordlys.example.com/kasse {{unsubscribeUrl}}`,
  }, deps);
  assert.equal(cancer.result.status, 422);
  assert.equal(termHit(cancer.result.body, 'cancer'), true);

  const bothBase = mail();
  const both = await send({ ...bothBase, subject: 'Melatonin', text: bothBase.text.replace('Hei fra butikken', 'Mot kreft') }, deps);
  assert.equal(both.result.status, 422);
  assert.equal(termHit(both.result.body, 'melatonin'), true);
  assert.equal(termHit(both.result.body, 'kreft'), true);
  assert.equal(both.result.body.terms.filter((term) => term.term.toLowerCase() === 'melatonin').length, 1);

  for (const exact of [EXACT_EN, EXACT_NB]) {
    const exactBase = mail();
    const ok = await send({
      ...exactBase,
      subject: exact,
      html: exactBase.html.replace('Hei fra butikken', exact),
      text: `${exact} https://nordlys.example.com/kasse {{unsubscribeUrl}}`,
    }, deps);
    assert.equal(ok.result.status, 200, `${exact}: ${JSON.stringify(ok.result.body)}`);
    assert.equal(ok.brevo.calls.at(-1).subject, exact);
  }

  assert.equal(brevo.calls.length, 2, 'only the two authorised claims were sent');
});

test('a plain-text part over 200 KB is refused before a send', async () => {
  const sent = await send(mail({ text: 'x'.repeat(200 * 1024 + 1) }));
  assert.equal(sent.result.status, 413);
  assert.equal(sent.result.body.code, 'too_large');
  assert.equal(sent.brevo.calls.length, 0);
});

test('a refused campaign does not take a quota slot, and a later clean send of the same ref still works', async () => {
  const settings = paidSettings();
  const mem = memoryLedgerStore();
  const quota = createEmailQuota({ store: mem, settings: () => settings });
  const input = mail({ subject: 'Melatonin i kveld' });
  const refused = await send(input, { settings, quota, brevo: stubBrevo() });
  assert.equal(refused.result.status, 422);
  assert.equal(mem.peek()?.total || 0, 0);
  const fixed = await send({ ...input, subject: 'Nytt fra butikken' }, { settings, quota, brevo: stubBrevo() });
  assert.equal(fixed.result.status, 200, JSON.stringify(fixed.result.body));
  assert.equal(mem.peek().bySite[SITE.id].p3, 1);
});

test('marketing kinds are claims-checked; welcome and double-opt-in are not', async () => {
  const settings = paidSettings();
  const quota = quotaFor(settings);
  const brevo = stubBrevo();
  const page = (word) => `<html><body><p>${word} i kveld</p><a href="https://nordlys.example.com/kasse">Til butikken</a> <a href="{{unsubscribeUrl}}">Meld deg av</a></body></html>`;
  const text = (word) => `${word} i kveld. Til butikken: https://nordlys.example.com/kasse Meld deg av: {{unsubscribeUrl}}`;
  for (const kind of ['welcome', 'double-opt-in']) {
    const spicy = await send(mail({ kind, subject: 'Melatonin i kveld', html: page('Melatonin'), text: text('Melatonin og høyt blodtrykk') }), { settings, quota, brevo });
    assert.equal(spicy.result.status, 200, `${kind}: ${JSON.stringify(spicy.result.body)}`);
    assert.equal(brevo.calls.at(-1).subject, 'Melatonin i kveld');
  }
  for (const kind of ['cart-recovery', 'review-request', 'winback', 'back-in-stock', 'campaign']) {
    const before = brevo.calls.length;
    const spicy = await send(mail({ kind, subject: 'Melatonin i kveld', html: page('Melatonin'), text: text('Melatonin') }), { settings, quota, brevo });
    assert.equal(spicy.result.status, 422, kind);
    assert.equal(spicy.result.body.code, 'regulated_claims', kind);
    assert.equal(brevo.calls.length, before, `${kind} must not reach Brevo`);
  }
});

test('the daily marketing cap refuses campaign, win-back and review request; recovery is counted and still sent', async () => {
  const settings = paidSettings({ quota: { perSiteCampaignMax: 1 } });
  const mem = memoryLedgerStore();
  const quota = createEmailQuota({ store: mem, settings: () => settings });
  const win = await send(mail({ kind: 'winback' }), { settings, quota });
  assert.equal(win.result.status, 200, JSON.stringify(win.result.body));
  const campaign = await send(mail(), { settings, quota });
  assert.deepEqual([campaign.result.status, campaign.result.body.code], [429, 'quota']);
  const review = await send(mail({ kind: 'review-request' }), { settings, quota });
  assert.deepEqual([review.result.status, review.result.body.code], [429, 'quota']);
  const recovery = await send(mail({ kind: 'cart-recovery' }), { settings, quota });
  assert.equal(recovery.result.status, 200, JSON.stringify(recovery.result.body));
  const stock = await send(mail({ kind: 'back-in-stock' }), { settings, quota });
  assert.equal(stock.result.status, 200, JSON.stringify(stock.result.body));
  const welcome = await send(mail({ kind: 'welcome' }), { settings, quota });
  assert.equal(welcome.result.status, 200, JSON.stringify(welcome.result.body));
  assert.equal(mem.peek().bySite[SITE.id].campaigns, 3);
});

test('lintEmailClaims reads the subject, the html and the text, and skips an exact authorised sentence', () => {
  const site = { regulatedClaims: true };
  assert.equal(lintEmailClaims({ subject: 'Melatonin' }, site).ok, false);
  assert.equal(lintEmailClaims({ html: '<p>Mot h&oslash;yt blodtrykk</p>' }, site).ok, false);
  assert.equal(lintEmailClaims({ text: 'c\u200bancer' }, site).ok, false);
  assert.equal(lintEmailClaims({ subject: EXACT_EN, html: `<p>${EXACT_EN}</p>`, text: EXACT_EN }, site).ok, true);
  assert.equal(lintEmailClaims({ html: `<p>${EXACT_NB}</p><p>Melatonin</p>` }, site).ok, false);
  assert.equal(lintEmailClaims({ html: '<!-- melatonin --><p>Butikken</p>' }, site).ok, true);
});

test('the 3-day campaign gap is an Oslo day, including across the autumn clock change', async () => {
  const settings = paidSettings();
  const quota = quotaFor(settings);
  const brevo = stubBrevo();
  const to = { email: 'ofte@example.invalid' };
  const once = (now, email = to.email) => send(mail({ to: { email } }), { now, settings, quota, brevo });
  assert.equal((await once(DAY0)).result.status, 200);
  const nextDay = await once(Date.parse('2026-11-04T10:00:00Z'));
  assert.deepEqual([nextDay.result.status, nextDay.result.body.code], [429, 'recipient_rate']);
  const still = await once(Date.parse('2026-11-05T22:30:00Z'));
  assert.equal(still.result.status, 429);
  assert.equal(still.result.body.retryAt, '2026-11-05T23:00:00.000Z');
  const open = await once(Date.parse('2026-11-05T23:00:00Z'));
  assert.equal(open.result.status, 200, JSON.stringify(open.result.body));
  assert.equal((await once(DAY0, 'annen@example.invalid')).result.status, 200, 'another address is not inside the gap');

  const dstQuota = quotaFor(settings);
  const dst = (now) => send(mail({ to }), { now, settings, quota: dstQuota, brevo: stubBrevo() });
  assert.equal((await dst(Date.parse('2026-10-24T21:30:00Z'))).result.status, 200);
  assert.equal((await dst(Date.parse('2026-10-26T22:30:00Z'))).result.status, 429);
  assert.equal((await dst(Date.parse('2026-10-26T23:00:00Z'))).result.status, 200);
});

test('the per-site campaign cap refuses the send after the default, and a claims refusal does not count', async () => {
  const settings = paidSettings();
  assert.equal(settings.quota.perSiteCampaignMax, 100);
  const quota = quotaFor(settings);
  const brevo = stubBrevo();
  const refused = await send(mail({ subject: 'Melatonin i kveld' }), { settings, quota, brevo });
  assert.equal(refused.result.status, 422);
  let accepted = 0;
  for (let i = 0; i < 100; i += 1) {
    const result = await send(mail(), { settings, quota, brevo });
    if (result.result.status === 200) accepted += 1;
    else assert.fail(`${i}: ${result.result.status} ${JSON.stringify(result.result.body)}`);
  }
  assert.equal(accepted, 100);
  const over = await send(mail(), { settings, quota, brevo });
  assert.deepEqual([over.result.status, over.result.body.code], [429, 'quota']);
  const other = quotaFor(paidSettings({ quota: { perSiteCampaignMax: 1 } }));
  assert.equal((await send(mail(), { settings: paidSettings({ quota: { perSiteCampaignMax: 1 } }), quota: other })).result.status, 200);
  const second = await send(mail(), { settings: paidSettings({ quota: { perSiteCampaignMax: 1 } }), quota: other });
  assert.deepEqual([second.result.status, second.result.body.code], [429, 'quota']);
});

test('two campaign sends to one address at the same moment admit one', async () => {
  const settings = paidSettings();
  const quota = quotaFor(settings);
  const brevo = stubBrevo();
  const to = { email: 'samtidig@example.invalid' };
  const pair = await Promise.all([
    send(mail({ to }), { settings, quota, brevo }),
    send(mail({ to }), { settings, quota, brevo }),
  ]);
  const statuses = pair.map((row) => row.result.status).sort();
  assert.deepEqual(statuses, [200, 429]);
  assert.equal(pair.some((row) => row.result.body.code === 'recipient_rate'), true);
});

test('the admin card shows campaign sends today per site, and yesterday rolls off at midnight Oslo', async () => {
  const card = readFileSync(new URL('../app/pages/Admin/sections/EmailCard.tsx', import.meta.url), 'utf8');
  assert.match(card, /Kampanjer i dag/);
  assert.match(card, /bySite/);
  assert.match(card, /\.campaigns/);

  const fileQuota = createEmailQuota({ settings: () => paidSettings() });
  const brevo = stubBrevo();
  const sent = await relay.relaySend(SITE, mail(), {
    now: DAY0,
    emailKey: key,
    deps: { settings: paidSettings(), brevo, log, quota: fileQuota },
  });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));

  const hub = {
    getSiteById: (id) => (id === SITE.id ? SITE : null),
    getSiteByKey: () => null,
    getAllSites: () => [SITE],
  };
  const adminAuth = (req, _res, next) => {
    req.admin = { username: 'admin' };
    next();
  };
  async function statusAt(now) {
    const app = express();
    const handle = registerEmailHubRoutes(app, { adminAuth, hub }, { now: () => now, env: { HUB_SAFE_MODE: '1' }, startJobs: false });
    const server = await new Promise((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/email/status`, { headers: { authorization: 'Bearer x' } });
      assert.equal(res.status, 200);
      return await res.json();
    } finally {
      handle.stop();
      server.closeAllConnections?.();
      server.close();
    }
  }
  const today = await statusAt(DAY0);
  assert.equal(today.quota.bySite[SITE.id].p3, 1);
  // The mail-check pool is shown too (the send above ran in it).
  assert.equal(today.checkPool.inlineMode, false);
  assert.ok(today.checkPool.done >= 1, JSON.stringify(today.checkPool));
  assert.deepEqual([today.checkPool.size, today.checkPool.queue, today.checkPool.perKeyQueue], [2, 256, 128]);
  const tomorrow = await statusAt(Date.parse('2026-11-03T23:30:00Z'));
  assert.equal(tomorrow.quota.bySite[SITE.id]?.p3 || 0, 0);
  assert.equal(today.quota.bySite[SITE.id].campaigns, 1);
});

test('the footer the hub adds is claims-checked', async () => {
  const html = '<html><body><p>Hei fra butikken</p><a href="https://nordlys.example.com/kasse">Til butikken</a></body></html>';
  const text = 'Hei fra butikken. https://nordlys.example.com/kasse';
  const brand = await send(mail({ html, text, brand: { name: 'Melatonin 5 mg gir bedre søvn' } }));
  assert.equal(brand.result.status, 422, JSON.stringify(brand.result.body));
  assert.equal(brand.result.body.code, 'regulated_claims');
  assert.equal(brand.brevo.calls.length, 0);
  const address = await send(mail({
    html,
    text,
    sender: { ...SENDER, address: 'Hjelper mot høyt blodtrykk, Kai 1' },
  }));
  assert.equal(address.result.status, 422, JSON.stringify(address.result.body));
  assert.equal(address.result.body.code, 'regulated_claims');
  assert.equal(address.brevo.calls.length, 0);
});
