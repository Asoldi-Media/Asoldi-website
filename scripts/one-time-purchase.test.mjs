// One-time purchase: price rule, stored snapshot, term after handover, handover checklist.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import AdmZip from 'adm-zip';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-onetime-'));
process.env.APP_DATA_DIR = dataDir;
process.env.HUB_SAFE_MODE = '1';

const quote = await import('../lib/offer-from-quote.js');
const purchase = await import('../lib/one-time-purchase.js');
const offers = await import('../data/sales-offers.js');
const settingsStore = await import('../data/automation-settings.js');
const changes = await import('../lib/change-requests.js');
const vocab = await import('../packages/suite/core/delivery/vocab.js');
const catalog = await import('../lib/legal/catalog.js');
const legalRender = await import('../lib/legal/render.js');
const archive = await import('../lib/legal/archive.js');
const contractPdf = await import('../lib/offer-contract-pdf.js');
const contractCopyModule = await import('../lib/offer-contract-copy.js');
const delivery = await import('../lib/delivery-state.js');
const shopFixture = await import('./fixtures/export-package-shop.mjs');

const {
  oneTimePriceOre, oneTimePriceExMva, oneTimeRuleFrom, oneTimeSwitchOn, activeOneTimeRule,
  oneTimePricingSnapshot, priceFromSnapshot, changeTermState, handoverChecklist, buildHandoverExport,
  ONE_TIME_CODE_DEFAULTS,
} = purchase;

const QUOTES = {
  starterMonth: { tierId: 'starter', selected: [], pages: 5 },
  starterAddSeo: { tierId: 'starter', selected: ['meeting', 'domain', 'hosting', 'contact', 'changes', 'blog', 'seo'], pages: 6 },
  seoMonth: { tierId: 'seo', selected: ['email'], pages: 7 },
  seoOnce: { tierId: 'seo', oneTime: true, selected: ['unlimited'], pages: 7, oneTimeAddOns: ['pos'] },
  shopDual: { tierId: 'nettbutikk', selected: [], pages: 12, altQuote: { tierId: 'starter', selected: ['email'], pages: 5 } },
  customOnce: { tierId: 'custom', customMode: true, selected: ['hosting', 'contact', 'changes', 'ecom', 'seo', 'multilingual'], pages: 8, oneTimeAddOns: ['thirdpartyhost'] },
};

const CODE_PRICING = { oneTimeMultiplier: 9, source: 'code-default' };
const SEO_MONTHLY = 1499;
const POS_FEE = 6000;
const UNLIMITED_CAPPED = 1000 * 6;
const CUSTOM_MONTHLY = (600 + 600 * 0.1 * 3) + 200 + 199 + 900 + (300 + 300 * 0.1 * 3) + (690 + 690 * 0.1 * 3);
const HOST_FEE = 2500;

function priced(built) {
  return {
    billing: built.billing,
    pricing: built.pricing,
    alternatives: built.alternatives.map((alt) => ({
      billing: alt.billing,
      priceExMva: alt.products[0].priceExMva,
      pricing: alt.pricing,
      line: alt.products[0].includes.find((line) => line.startsWith('Engangsbetaling')) || '',
    })),
  };
}

function onceShape(price) {
  return { billing: 'once', priceExMva: price, pricing: CODE_PRICING, line: 'Engangsbetaling (månedspris × 9)' };
}

function monthShape(price) {
  return { billing: 'month', priceExMva: price, pricing: CODE_PRICING, line: '' };
}

const CLIENT = {
  businessName: 'Testbutikken',
  orgNumber: '999999999',
  contactPerson: 'Kari Testesen',
  contactEmail: 'post@example.com',
};

function intakeFields() {
  return {
    type: 'text',
    title: 'Bytt åpningstid',
    description: 'Ny tid på forsiden.',
    pageUrl: '/',
    elementRef: null,
    attachments: [],
    priority: 'normal',
  };
}

describe('one-time purchase', { concurrency: 1 }, () => {
  test('øre price: multiplier, minimum boundary, and one øre under or over', () => {
    const nine = { multiplier: 9, minExMva: 0 };
    assert.equal(oneTimePriceExMva({ monthlyExMva: 1000, rule: nine }), 9000);
    assert.deepEqual(oneTimePriceOre({ monthlyExMva: 1000, rule: { multiplier: 9, minExMva: 9000 } }), { ore: 900000, belowMinimum: false });
    assert.deepEqual(oneTimePriceOre({ monthlyExMva: 1000, rule: { multiplier: 9, minExMva: 9000.01 } }), { ore: 900001, belowMinimum: true });
    assert.equal(oneTimePriceOre({ monthlyExMva: 8999.99, rule: { multiplier: 1, minExMva: 0 } }).ore, 899999);
    assert.deepEqual(oneTimePriceOre({ monthlyExMva: 8999.99, rule: { multiplier: 1, minExMva: 9000 } }), { ore: 900000, belowMinimum: true });
    assert.deepEqual(oneTimePriceOre({ monthlyExMva: 9000.01, rule: { multiplier: 1, minExMva: 9000 } }), { ore: 900001, belowMinimum: false });
    assert.notEqual(
      oneTimePriceExMva({ monthlyExMva: 1000, rule: { multiplier: 12, minExMva: 0 } }),
      oneTimePriceExMva({ monthlyExMva: 1000, rule: nine }),
    );
    assert.equal(oneTimePriceExMva({ monthlyExMva: 1000, setupExMva: 100, cappedExMva: 50, rule: nine }), 9000 + 100 + 50);
    assert.deepEqual(ONE_TIME_CODE_DEFAULTS, { multiplier: 9, minExMva: 0, months: 6 });
  });

  test('switch off: six quotes keep the seed price, the × 9 line and the code-default snapshot', () => {
    assert.equal(activeOneTimeRule(), null);
    const expected = {
      starterMonth: [monthShape(799)],
      starterAddSeo: [monthShape(1189)],
      seoMonth: [monthShape(SEO_MONTHLY)],
      seoOnce: [onceShape(SEO_MONTHLY * 9 + POS_FEE + UNLIMITED_CAPPED)],
      shopDual: [monthShape(2317), monthShape(899)],
      customOnce: [onceShape(CUSTOM_MONTHLY * 9 + HOST_FEE)],
    };
    for (const [name, input] of Object.entries(QUOTES)) {
      const built = quote.buildOfferFromMeetingQuote(input);
      const got = priced(built);
      assert.deepEqual(got.alternatives, expected[name], name);
      assert.deepEqual(got.pricing, got.alternatives[0].pricing, name);
      assert.equal(got.billing, got.alternatives[0].billing, name);
    }
    assert.equal(CUSTOM_MONTHLY, 3366);
    assert.equal(expected.seoOnce[0].priceExMva, 25491);
    assert.equal(expected.customOnce[0].priceExMva, 32794);
  });

  test('a passed rule prices the offer; null keeps the seed path even after the switch is on', () => {
    const rule = { multiplier: 12, minExMva: 0, months: 6, source: 'settings' };
    const built = quote.buildOfferFromMeetingQuote(QUOTES.seoOnce, { pricingRule: rule });
    assert.equal(built.products[0].priceExMva, SEO_MONTHLY * 12 + POS_FEE + UNLIMITED_CAPPED);
    assert.ok(built.products[0].includes.includes('Engangsbetaling (månedspris × 12)'));
    assert.deepEqual(built.pricing, oneTimePricingSnapshot(rule));
    const decimal = { multiplier: 12.5, minExMva: 0, months: 6, source: 'settings' };
    const withDecimal = quote.buildOfferFromMeetingQuote(QUOTES.seoOnce, { pricingRule: decimal });
    const line = withDecimal.products[0].includes.find((item) => item.startsWith('Engangsbetaling'));
    assert.equal(line, 'Engangsbetaling (månedspris × 12.5)');
    assert.equal(quote.isStructuralIncludeLine(line), true);
    const saved = settingsStore.saveAutomationSettings({
      oneTimePurchase: { enabled: true, mode: 'shadow', paused: null },
      pricing: { oneTimeMultiplier: 12, oneTimeMinExMva: 0, oneTimeMonths: 6 },
    }, { dataDir, by: 'test', reason: 'rule on' });
    assert.equal(saved.ok, true, JSON.stringify(saved.errors));
    const forced = quote.buildOfferFromMeetingQuote(QUOTES.seoOnce, { pricingRule: null });
    assert.equal(forced.products[0].priceExMva, SEO_MONTHLY * 9 + POS_FEE + UNLIMITED_CAPPED);
    assert.deepEqual(forced.pricing, CODE_PRICING);
  });

  test('settings rule is stored on the offer and a later settings change does not reprice it', () => {
    const turned = settingsStore.saveAutomationSettings({
      oneTimePurchase: { enabled: true, mode: 'shadow', paused: null },
      pricing: { oneTimeMultiplier: 12, oneTimeMinExMva: 1000, oneTimeMonths: 8 },
    }, { dataDir, by: 'test', reason: 'store snapshot' });
    assert.equal(turned.ok, true, JSON.stringify(turned.errors));
    assert.equal(activeOneTimeRule().multiplier, 12);
    const built = quote.buildOfferFromMeetingQuote(QUOTES.seoOnce);
    assert.equal(built.products[0].priceExMva, SEO_MONTHLY * 12 + POS_FEE + UNLIMITED_CAPPED);
    assert.deepEqual(built.pricing, { oneTimeMultiplier: 12, oneTimeMinExMva: 1000, source: 'settings' });
    const stored = offers.createSalesOffer({
      salesClientId: 'syn-once-client',
      ownerId: 'rep',
      tierId: built.tierId,
      billing: built.billing,
      products: built.products,
      alternatives: built.alternatives,
      plan: built.plan,
      pricing: built.pricing,
    }, { actor: 'rep' });
    const changed = settingsStore.saveAutomationSettings({
      pricing: { oneTimeMultiplier: 4, oneTimeMinExMva: 50000, oneTimeMonths: 3 },
    }, { dataDir, by: 'test', reason: 'later change' });
    assert.equal(changed.ok, true, JSON.stringify(changed.errors));
    const again = offers.getSalesOfferById(stored.id);
    assert.equal(again.products[0].priceExMva, stored.products[0].priceExMva);
    assert.deepEqual(again.pricing, stored.pricing);
    assert.equal(priceFromSnapshot(again, { monthlyExMva: SEO_MONTHLY, setupExMva: POS_FEE, cappedExMva: UNLIMITED_CAPPED }), again.products[0].priceExMva);
    assert.equal(offers.normalizeOfferPricing({ oneTimeMultiplier: 9, source: 'code-default' }).oneTimeMinExMva, undefined);
    assert.deepEqual(offers.normalizeOfferPricing({ oneTimeMultiplier: 12, oneTimeMinExMva: 9000.01, source: 'settings' }), {
      oneTimeMultiplier: 12, oneTimeMinExMva: 9000.01, source: 'settings',
    });
    assert.equal(offers.normalizeOfferPricing({ oneTimeMultiplier: 9, oneTimeMinExMva: 1.234, source: 'settings' }).oneTimeMinExMva, undefined);
    const old = { oneTimeMultiplier: 9, source: 'code-default' };
    const oldOffer = offers.normalizeSalesOffer({
      id: 'old', salesClientId: 'syn-old', products: [{ name: 'Nettside', priceExMva: 799, includes: [] }], pricing: old,
      email: { subject: 'Tilbud', html: '<p>Hei</p>' }, tierId: 'tier-1-standard',
    });
    assert.equal(offers.offerContentHash(oldOffer), offers.offerContentHash(offers.normalizeSalesOffer(oldOffer)));
    assert.equal(Object.prototype.hasOwnProperty.call(oldOffer.pricing, 'oneTimeMinExMva'), false);
  });

  test('change term: monthly, before handover, last day inside, next day, and no term', () => {
    const until = '2026-07-01T00:00:00.000Z';
    const once = {
      sitePlan: { billing: 'once', serviceTerms: { unlimited: { until } } },
      delivery: { events: { handover: {} } },
    };
    assert.deepEqual(changeTermState({ sitePlan: { billing: 'month', serviceTerms: { unlimited: { until } } } }, '2026-08-01'), { state: 'monthly', untilDay: '2026-07-01' });
    assert.deepEqual(changeTermState(once, '2026-06-01'), { state: 'before-handover', untilDay: '2026-07-01' });
    once.delivery.events.handover.completedAt = '2026-06-01T00:00:00.000Z';
    assert.deepEqual(changeTermState(once, '2026-07-01'), { state: 'unlimited', untilDay: '2026-07-01' });
    assert.equal(changeTermState(once, '2026-06-30T22:30:00.000Z').state, 'unlimited');
    assert.deepEqual(changeTermState(once, '2026-07-02'), { state: 'needs_quote', untilDay: '2026-07-01' });
    assert.equal(changeTermState(once, '2026-07-01T22:30:00.000Z').state, 'needs_quote');
    const noTerm = {
      sitePlan: { billing: 'once', serviceTerms: { unlimited: null } },
      delivery: { events: { handover: { completedAt: '2026-06-01T00:00:00.000Z' } } },
    };
    assert.deepEqual(changeTermState(noTerm, '2026-06-02'), { state: 'needs_quote', untilDay: '' });
  });

  test('a needs_quote client is flagged only while the switch is on; monthly stays clear', () => {
    changes.setChangeRequestLlmForTests({
      async json() {
        return { size: 'small', type: 'text', outOfScope: false, summary: 'Ny åpningstid' };
      },
    });
    changes.setChangeRequestClockForTests(() => new Date('2026-08-01T10:00:00.000Z'));
    const needsQuoteClient = {
      id: 'syn-quote-client',
      sitePlan: { billing: 'once', serviceTerms: { unlimited: { until: '2026-01-15T00:00:00.000Z' } } },
      delivery: { events: { handover: { completedAt: '2026-03-01T00:00:00.000Z' } } },
    };
    const monthlyClient = { id: 'syn-month-client', sitePlan: { billing: 'month' } };
    const off = settingsStore.saveAutomationSettings({
      oneTimePurchase: { enabled: false, mode: 'shadow', paused: null },
    }, { dataDir, by: 'test', reason: 'switch off' });
    assert.equal(off.ok, true, JSON.stringify(off.errors));
    return changes.createChangeRequest({
      fields: intakeFields(), salesClientId: needsQuoteClient.id, source: 'admin', sourceVerified: true, requestedBy: 'admin', client: needsQuoteClient, dataDir,
    }).then(async (whileOff) => {
      assert.equal(whileOff.request.needsQuote, false);
      assert.equal(changes.flagsFor(whileOff.request).includes('needs_quote'), false);
      const on = settingsStore.saveAutomationSettings({
        oneTimePurchase: { enabled: true, mode: 'shadow', paused: null },
      }, { dataDir, by: 'test', reason: 'switch on' });
      assert.equal(on.ok, true, JSON.stringify(on.errors));
      const flagged = await changes.createChangeRequest({
        fields: intakeFields(), salesClientId: needsQuoteClient.id, source: 'admin', sourceVerified: true, requestedBy: 'admin', client: needsQuoteClient, dataDir,
      });
      assert.equal(flagged.request.needsQuote, true);
      const staff = changes.recordView(flagged.request);
      assert.equal(staff.needsQuote, true);
      assert.ok(staff.flags.includes('needs_quote'));
      assert.equal(Object.hasOwn(changes.listItem(flagged.request), 'needsQuote'), false);
      assert.equal(Object.hasOwn(changes.jobViewOf(flagged.request), 'needsQuote'), false);
      const month = await changes.createChangeRequest({
        fields: intakeFields(), salesClientId: monthlyClient.id, source: 'admin', sourceVerified: true, requestedBy: 'admin', client: monthlyClient, dataDir,
      });
      assert.equal(month.request.needsQuote, false);
      assert.equal(changes.flagsFor(month.request).includes('needs_quote'), false);
    });
  });

  test('handover checklist fills in as each event is stored, and a monthly client has none', () => {
    const shop = shopFixture.syntheticShop();
    const client = {
      id: shop.clientId,
      sitePlan: { billing: 'once' },
      delivery: { stage: 'live', events: { handover: {} } },
    };
    const empty = handoverChecklist(client);
    assert.equal(empty.billing, 'once');
    assert.deepEqual(empty.items.map((item) => item.done), [false, false, false, false]);
    assert.equal(empty.exportPackage, null);
    assert.equal(empty.complete, false);
    assert.equal(empty.stage, delivery.deriveStage(client).stage);
    const pkg = buildHandoverExport(client, { site: shop.site, cms: shop.cms, media: shop.media, now: '2026-11-01T00:00:00.000Z' });
    const zip = new AdmZip(pkg.zip);
    const blob = Buffer.concat(zip.getEntries().filter((entry) => !entry.isDirectory).map((entry) => entry.getData()));
    assert.equal(blob.includes(Buffer.from('other@example.com')), false);
    assert.equal(blob.includes(Buffer.from('Planted Other')), false);
    assert.equal(blob.includes(Buffer.from(shopFixture.OTHER_CLIENT)), false);
    assert.equal(blob.includes(Buffer.from('kari@example.com')), true);
    client.delivery.events.handover.exportedAt = '2026-11-02T00:00:00.000Z';
    const exported = handoverChecklist(client, { manifest: pkg.manifest });
    assert.equal(exported.items[0].done, true);
    assert.equal(exported.items[0].at, '2026-11-02T00:00:00.000Z');
    assert.deepEqual(exported.exportPackage, {
      kind: pkg.manifest.kind,
      version: pkg.manifest.version,
      files: pkg.manifest.files.length,
      file: 'manifest.json',
    });
    assert.equal(exported.complete, false);
    client.delivery.events.handover.repoTransferredTo = 'github.com/example/testbutikken';
    const moved = handoverChecklist(client, { manifest: pkg.manifest });
    assert.equal(moved.items[1].done, true);
    assert.equal(moved.items[1].at, null);
    client.delivery.events.handover.dnsInstructionsSentAt = '2026-11-03T00:00:00.000Z';
    assert.equal(handoverChecklist(client).items[2].done, true);
    assert.equal(handoverChecklist(client).complete, false);
    client.delivery.events.handover.completedAt = '2026-11-04T00:00:00.000Z';
    const done = handoverChecklist(client, { manifest: pkg.manifest });
    assert.equal(done.complete, true);
    assert.equal(done.stage, 'handed_over');
    assert.deepEqual(done.items.map((item) => item.key), ['export-package', 'repo-transfer', 'dns-instructions', 'handover-complete']);
    const monthly = handoverChecklist({ id: 'syn-month', sitePlan: { billing: 'month' }, delivery: { stage: 'live', events: { handover: { completedAt: '2026-11-04T00:00:00.000Z' } } } });
    assert.deepEqual({ billing: monthly.billing, items: monthly.items, exportPackage: monthly.exportPackage, complete: monthly.complete }, {
      billing: 'month', items: [], exportPackage: null, complete: false,
    });
  });

  test('the switch defaults off, a pause counts as off, and the vocabulary names the keys', () => {
    assert.deepEqual(settingsStore.defaultAutomationSettings().oneTimePurchase, { enabled: false, mode: 'shadow', paused: null });
    assert.equal(vocab.SETTINGS_KEYS.oneTimePurchase, 'oneTimePurchase.enabled');
    assert.equal(vocab.SETTINGS_KEYS.oneTimePurchaseMode, 'oneTimePurchase.mode');
    assert.equal(vocab.SETTINGS_KEYS.oneTimePurchasePaused, 'oneTimePurchase.paused');
    const paused = { oneTimePurchase: { enabled: true, mode: 'shadow', paused: { reason: 'stop' } }, pricing: { oneTimeMultiplier: 12, oneTimeMinExMva: 1, oneTimeMonths: 8 } };
    assert.equal(oneTimeSwitchOn(paused), false);
    assert.equal(activeOneTimeRule(paused), null);
    assert.deepEqual(oneTimeRuleFrom(paused), { multiplier: 9, minExMva: 0, months: 6, source: 'code-default' });
    assert.deepEqual(oneTimeRuleFrom({
      oneTimePurchase: { enabled: true, mode: 'auto', paused: null },
      pricing: { oneTimeMultiplier: 12.5, oneTimeMinExMva: 9000.01, oneTimeMonths: 8 },
    }), { multiplier: 12.5, minExMva: 9000.01, months: 8, source: 'settings' });
    assert.equal(priceFromSnapshot({ pricing: { oneTimeMultiplier: 9, source: 'code-default' } }, { monthlyExMva: 1000, setupExMva: 10, cappedExMva: 0 }), 9010);
    assert.equal(priceFromSnapshot({}), null);
    const tooFine = settingsStore.validateAutomationSettings({ pricing: { oneTimeMinExMva: 1.234 } });
    assert.ok(tooFine.errors.some((error) => error.path === 'pricing.oneTimeMinExMva'));
    const oreStep = settingsStore.validateAutomationSettings({ pricing: { oneTimeMinExMva: 9000.01 } });
    assert.equal(oreStep.errors.some((error) => error.path === 'pricing.oneTimeMinExMva'), false);
    const off = settingsStore.saveAutomationSettings({
      oneTimePurchase: { enabled: false, mode: 'shadow', paused: null },
    }, { dataDir, by: 'test', reason: 'back off' });
    assert.equal(off.ok, true, JSON.stringify(off.errors));
    assert.equal(activeOneTimeRule(), null);
  });

  test('one-time contract lines come from the catalog clause, and legacy binding lines stay on the old path', () => {
    const required = catalog.requiredCoverage();
    function missing(doc, source = catalog.CATALOG) {
      const gaps = catalog.coverageGaps(doc, { catalog: source });
      const names = [];
      if (gaps.billing.includes('once')) names.push('once');
      for (const id of required.addOns) if (gaps.addOns.includes(id)) names.push(id);
      if (gaps.services.includes('unlimited')) names.push('unlimited');
      return names;
    }
    function hasContractText(field, id) {
      return catalog.CATALOG.some((clause) => clause.docs.includes('contract') && clause.docs.includes('terms')
        && (clause.covers[field] || []).includes(id)
        && (clause.nb.contract || []).some((line) => String(line).trim())
        && (clause.nb.terms || []).some((line) => String(line).trim()));
    }
    assert.deepEqual(missing('contract'), []);
    assert.deepEqual(missing('terms'), []);
    assert.equal(hasContractText('billing', 'once'), true);
    assert.equal(hasContractText('services', 'unlimited'), true);
    for (const id of required.addOns) assert.equal(hasContractText('addOns', id), true, id);
    const stripped = catalog.CATALOG.filter((clause) => !(clause.covers.billing || []).includes('once'));
    const failed = missing('contract', stripped);
    assert.deepEqual(failed.filter((name) => name === 'once'), ['once']);
    const rule = { multiplier: 12, minExMva: 9000, months: 8, source: 'settings' };
    const built = quote.buildOfferFromMeetingQuote(QUOTES.seoOnce, { pricingRule: rule });
    const snapshotSettings = { pricing: { oneTimeMultiplier: built.pricing.oneTimeMultiplier, oneTimeMinExMva: built.pricing.oneTimeMinExMva } };
    const clause = catalog.clauseById('general.oneTimePurchase');
    const rendered = legalRender.contractLinesForPlan(built.plan, { settings: snapshotSettings }).find((block) => block.clauseId === 'general.oneTimePurchase');
    const params = catalog.legalParams(snapshotSettings, { dpaVersion: catalog.DPA_VERSION, pages: built.plan.pages });
    assert.deepEqual(rendered.lines, clause.nb.contract.map((line) => catalog.fillText(line, params)));
    assert.match(rendered.lines[0], /12 ganger/);
    assert.match(rendered.lines[1], /i 6 måneder/);
    const legal = { mode: 'catalog', catalogVersion: catalog.CATALOG_VERSION, dpaVersion: catalog.DPA_VERSION };
    const article = contractPdf.contractArticleModel({
      client: CLIENT, tierId: built.tierId, plan: built.plan, billing: 'once', legal, date: new Date('2026-06-01T12:00:00.000Z'),
    });
    const published = catalog.legalParams(null, { ...archive.publishedParamsForVersion(catalog.CATALOG_VERSION), dpaVersion: catalog.DPA_VERSION, pages: built.plan.pages });
    const publishedLines = clause.nb.contract.map((line) => catalog.fillText(line, published));
    assert.deepEqual(article.durationTerms.slice(0, publishedLines.length), publishedLines);
    const legacyArticle = contractPdf.contractArticleModel({
      client: CLIENT, tierId: built.tierId, plan: built.plan, billing: 'once', date: new Date('2026-06-01T12:00:00.000Z'),
    });
    const catalogDuration = article.durationTerms.join('\n');
    const legacyDuration = legacyArticle.durationTerms.join('\n');
    const legacyOnly = contractCopyModule.contractCopy('nb').durationTerms.filter((line) => !catalogDuration.includes(line));
    assert.ok(legacyOnly.length > 0);
    for (const line of legacyOnly) {
      assert.equal(catalogDuration.includes(line), false, line);
      assert.equal(legacyDuration.includes(line), true, line);
    }
    assert.ok(legacyOnly.includes('Minste bindingstid er 6 måneder.'));
    const nb = contractCopyModule.contractCopy('nb');
    const feeSentence = nb.paymentTerms.find((line) => /engangstillegg/i.test(line));
    const renderedOn = JSON.stringify({
      duration: article.durationTerms,
      payment: article.paymentTerms,
      scope: article.scope,
      vat: article.copy.vatNote,
    });
    const renderedOff = JSON.stringify({
      duration: legacyArticle.durationTerms,
      payment: legacyArticle.paymentTerms,
      scope: legacyArticle.scope,
      vat: legacyArticle.copy.vatNote,
    });
    // The legacy payment sentence about the monthly subscription still renders in catalog mode for a
    // one-time offer (open item: legal wording decision); only the binding line is pinned here.
    assert.ok(feeSentence);
    for (const line of ['Minste bindingstid er 6 måneder.']) {
      assert.equal(renderedOn.includes(line), false, line);
      assert.equal(renderedOff.includes(line), true, line);
    }
    // A one-time purchase folds add-on fees into the one price, so the legacy fee lead is not rendered.
    assert.equal(renderedOn.includes(nb.oneTimeLead), false);
    assert.equal(renderedOff.includes(nb.oneTimeLead), false);
  });
});

describe('review fixes: minimum with øre, snapshot multiplier in the contract, missing term end', () => {
  test('a minimum with øre never stores a price below it', () => {
    const rule = { multiplier: 9, minExMva: 1000.4 };
    assert.equal(oneTimePriceOre({ monthlyExMva: 50, rule }).ore, 100040);
    assert.equal(oneTimePriceExMva({ monthlyExMva: 50, rule }), 1001);
    // Above the minimum the normal rounding stays.
    assert.equal(oneTimePriceExMva({ monthlyExMva: 1000, rule: { multiplier: 9, minExMva: 0 } }), 9000);
  });

  test('a sent contract keeps the offer snapshot multiplier after a later settings change', async () => {
    const binding = await import('../lib/legal/binding.js');
    const contractLegal = await import('../lib/legal/contract.js');
    const built = quote.buildOfferFromMeetingQuote(QUOTES.seoOnce, { pricingRule: { multiplier: 12, minExMva: 0, months: 6, source: 'settings' } });
    const version = catalog.CATALOG_VERSION;
    const offer = { status: 'sent', dpaVersion: catalog.DPA_VERSION, pricing: built.pricing, ext: { legal: { catalogVersion: version } } };
    const legal = binding.legalSourceForOffer(offer);
    assert.equal(legal.oneTimeMultiplier, 12);
    // The settings now say 15; the contract must still say 12.
    const blocks = legalRender.contractLinesForPlan(built.plan, { settings: { pricing: { oneTimeMultiplier: 15 } } });
    assert.match(blocks.find((b) => b.clauseId === 'general.oneTimePurchase').lines[0], /15 ganger/);
    const scope = contractLegal.catalogContractCopy(contractCopyModule.contractCopy('nb'), { legal, plan: built.plan });
    const text = JSON.stringify(scope);
    assert.match(text, /12 ganger/);
    assert.doesNotMatch(text, /15 ganger/);
    // An offer with a code-default snapshot keeps the version's own value.
    const plain = binding.legalSourceForOffer({ ...offer, pricing: { oneTimeMultiplier: 9, source: 'code-default' } });
    assert.equal('oneTimeMultiplier' in plain, false);
  });

  test('a handed-over one-time client without a term end needs a quote', () => {
    const client = { sitePlan: { billing: 'once' }, delivery: { events: { handover: { completedAt: '2026-01-01' } } } };
    assert.deepEqual(changeTermState(client, '2026-01-02'), { state: 'needs_quote', untilDay: '' });
  });
});
