import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-preview-contract-'));
process.env.APP_DATA_DIR = dataDir;

const offers = await import('../data/offers.js');
const { allowPreviewAcceptAttempt, ensurePreviewSigner, presentPreviewContract, previewSignAgreementsOk } = await import('../lib/sales-preview-contract.js');

test('idle / ready / signed payloads never include the offer letter', () => {
  const idle = presentPreviewContract({ name: 'Kari', email: 'person-138995@elm.test' });
  assert.equal(idle.status, 'idle');
  assert.equal(idle.contractHtml, '');
  assert.equal('letterHtml' in idle, false);

  const ready = presentPreviewContract({
    offer: { id: 'o1', letterHtml: '<p>Hele tilbudet</p>', acceptance: null },
    name: 'Kari',
    email: 'person-138995@elm.test',
    contractHtml: '<article>Avtale</article>',
    alternatives: [{ index: 0, label: 'Tilbud 1' }],
  });
  assert.equal(ready.status, 'ready');
  assert.equal(ready.contractHtml, '<article>Avtale</article>');
  assert.equal(ready.alternatives.length, 1);
  assert.equal('letterHtml' in ready, false);

  const signed = presentPreviewContract({
    offer: { id: 'o1', letterHtml: '<p>Hele tilbudet</p>', acceptance: { acceptedAt: '2026-10-10T10:00:00.000Z' } },
    name: 'Kari',
    email: 'person-138995@elm.test',
    contractHtml: '<article>Avtale</article>',
  });
  assert.equal(signed.status, 'signed');
  assert.equal(signed.contractHtml, '');
  assert.equal(signed.acceptedAt, '2026-10-10T10:00:00.000Z');
  assert.equal('letterHtml' in signed, false);
});

test('portal offer for a sales client is the active one', () => {
  assert.equal(offers.getActiveOfferForSalesClient('sales-1'), null);
  const row = offers.upsertPortalOffer({
    salesClientId: 'sales-1',
    salesOfferId: 'offer-a',
    targetEmail: 'person-138995@elm.test',
    letterHtml: '<p>brev</p>',
    contractHtml: '<article>en</article>',
  });
  const active = offers.getActiveOfferForSalesClient('sales-1');
  assert.equal(active.id, row.id);
  assert.equal(active.targetEmail, 'person-138995@elm.test');
  assert.equal(offers.getActiveOfferForSalesClient('sales-other'), null);
});

test('preview signer creates a client, then accepts; second accept stays signed', async () => {
  const offer = offers.upsertPortalOffer({
    salesClientId: 'sales-sign',
    salesOfferId: 'offer-sign',
    targetEmail: 'person-138995@elm.test',
    contractHtml: '<article>Avtale</article>',
  });
  const short = await ensurePreviewSigner({ email: 'person-138995@elm.test', password: 'short' });
  assert.equal(short.ok, false);
  assert.equal(short.status, 400);

  const created = await ensurePreviewSigner({
    email: 'person-138995@elm.test',
    password: 'hemmelig1',
    name: 'Kari Nord',
  });
  assert.equal(created.ok, true);
  assert.equal(created.user.role, 'client');

  const wrong = await ensurePreviewSigner({ email: 'person-138995@elm.test', password: 'feilpassord' });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.status, 401);

  const again = await ensurePreviewSigner({ email: 'person-138995@elm.test', password: 'hemmelig1' });
  assert.equal(again.ok, true);
  assert.equal(again.user.id, created.user.id);

  const saved = offers.recordOfferAcceptance(offer.id, {
    userId: created.user.id,
    email: 'person-138995@elm.test',
  });
  assert.ok(saved.acceptance.acceptedAt);
  const second = offers.recordOfferAcceptance(offer.id, {
    userId: created.user.id,
    email: 'person-138995@elm.test',
  });
  assert.equal(second.acceptance.acceptedAt, saved.acceptance.acceptedAt);
  const presented = presentPreviewContract({
    offer: offers.getActiveOfferForSalesClient('sales-sign'),
    name: 'Kari Nord',
    email: 'person-138995@elm.test',
    contractHtml: '<article>Avtale</article>',
  });
  assert.equal(presented.status, 'signed');
  assert.equal(presented.contractHtml, '');
});

test('sent preview contract button shows Signer kontrakt without a hover', () => {
  const src = readFileSync(new URL('../public/sales-preview-contract.js', import.meta.url), 'utf8');
  assert.match(src, /\.btn\[data-status="ready"\] \{[^}]*min-width:\s*188px/);
  assert.match(src, /\.btn\[data-status="ready"\] \.btn-label \{[^}]*opacity:\s*1/);
  assert.doesNotMatch(src, /\.btn\[data-status="ready"\]:hover \.btn-label/);
});

test('contract overlay scrolls inside the popup instead of the site behind', () => {
  const src = readFileSync(new URL('../public/sales-preview-contract.js', import.meta.url), 'utf8');
  assert.match(src, /<dialog class="overlay"/);
  assert.match(src, /dialog\.overlay:modal/);
  assert.match(src, /\.panel \{[\s\S]*?min-height:\s*0/);
  assert.match(src, /\.overlay \{[\s\S]*?padding:\s*10px/);
  assert.match(src, /\.overlay \{[\s\S]*?align-items:\s*stretch/);
  assert.match(src, /\.panel \{[\s\S]*?align-self:\s*stretch/);
  assert.match(src, /\.scroller \{[\s\S]*?overflow-y:\s*auto/);
  assert.match(src, /\.scroller \{[\s\S]*?overscroll-behavior:\s*contain/);
  assert.match(src, /\.overlay \{[\s\S]*?overscroll-behavior:\s*none/);
  assert.match(src, /showModal/);
  assert.match(src, /data-lenis-prevent/);
  assert.match(src, /lockPageScroll/);
  assert.match(src, /overflow = 'hidden'/);
  assert.match(src, /trapWheel/);
  assert.match(src, /applyDelta\(scroller,/);
  assert.doesNotMatch(src, /scrollableForEvent/);
  assert.match(src, /preventDefault\(\)/);
  assert.match(src, /lenis\?\.stop/);
});

test('contract popup can download the PDF and requires terms plus 6-month binding', () => {
  const src = readFileSync(new URL('../public/sales-preview-contract.js', import.meta.url), 'utf8');
  assert.match(src, /Last ned PDF/);
  assert.match(src, /\.pdf\?download=1/);
  assert.match(src, /name="terms"/);
  assert.match(src, /name="binding"/);
  assert.match(src, /asoldi\.com\/vilkar/);
  assert.match(src, /bindingstid/);
  assert.match(src, /termsAccepted/);
  assert.match(src, /bindingAccepted/);
  assert.equal(previewSignAgreementsOk({ termsAccepted: true, bindingAccepted: true }), true);
  assert.equal(previewSignAgreementsOk({ termsAccepted: true }), false);
  assert.equal(previewSignAgreementsOk({ accepted: true }), false);
});

test('kontrakt link opens the contract, docks into the sign button, and signs through signup/login', () => {
  const src = readFileSync(new URL('../public/sales-preview-contract.js', import.meta.url), 'utf8');
  assert.match(src, /wantsContractOpen/);
  assert.match(src, /params\.get\('kontrakt'\)/);
  assert.match(src, /fromContractLink && state\.status === 'ready'/);
  assert.match(src, /if \(status === 'ready'\) btn\.dataset\.call = '1'/);
  assert.match(src, /dockIntoButton/);
  assert.match(src, /data-call/);
  assert.match(src, /asoldi-orbit/);
  assert.match(src, /@property --asoldi-orbit/);
  assert.doesNotMatch(src, /asoldi-orbit[^}]*rotate\(360deg\)/);
  assert.match(src, /Signer og lag Asoldi-bruker/);
  assert.match(src, /class="cta"/);
  assert.match(src, /\.cta, \.hint \{[\s\S]*?max-width:\s*760px/);
  assert.match(src, /class="scroll-cue"/);
  assert.match(src, /Bla ned/);
  assert.match(src, /asoldi-scroll-cue/);
  assert.match(src, /coverPreviewChrome/);
  assert.match(src, /asoldi-contract-cover/);
  assert.match(src, /data-ready="0"/);
  assert.match(src, /showReadHint/);
  assert.match(src, /class="auth"/);
  assert.match(src, /Opprett konto/);
  assert.match(src, /Logg inn/);
  assert.match(src, /Gjenta passord/);
  assert.match(src, /Asoldi-terminalen/);
  assert.match(src, /autocomplete="off"/);
  assert.match(src, /data-lpignore="true"/);
  assert.doesNotMatch(src, /\breadonly\b/);
  assert.doesNotMatch(src, /class="reveal"/);
  assert.doesNotMatch(src, /class="sign-row"/);
  assert.doesNotMatch(src, /placeholder="passord: minst 8 tegn"/);
  assert.doesNotMatch(src, /Nytt Asoldi-passord/);
  assert.doesNotMatch(src, /Signering oppretter Asoldi-kontoen/);
  assert.match(src, /Du m\\u00e5 lese hele kontrakten/);
  assert.match(src, />Signer</);
  assert.match(src, /auth-go\.ready/);
  assert.match(src, /mode: authMode/);
});

test('signup mode refuses an existing client; login mode refuses a missing one', async () => {
  const created = await ensurePreviewSigner({
    email: 'person-b4bb74@fern.test',
    password: 'hemmelig1',
    name: 'Kari Nord',
    mode: 'signup',
  });
  assert.equal(created.ok, true);
  const again = await ensurePreviewSigner({
    email: 'person-b4bb74@fern.test',
    password: 'hemmelig1',
    name: 'Kari Nord',
    mode: 'signup',
  });
  assert.equal(again.ok, false);
  assert.equal(again.status, 409);
  const missing = await ensurePreviewSigner({
    email: 'person-26c060@fern.test',
    password: 'hemmelig1',
    mode: 'login',
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 404);
  const loggedIn = await ensurePreviewSigner({
    email: 'person-b4bb74@fern.test',
    password: 'hemmelig1',
    mode: 'login',
  });
  assert.equal(loggedIn.ok, true);
  assert.equal(loggedIn.user.id, created.user.id);
});

test('preview accept is rate-limited per key', () => {
  const key = `test-ip|${Date.now()}`;
  for (let i = 0; i < 8; i += 1) {
    assert.equal(allowPreviewAcceptAttempt(key), true);
  }
  assert.equal(allowPreviewAcceptAttempt(key), false);
  assert.equal(allowPreviewAcceptAttempt(`${key}-other`), true);
});
