// The size fit of a delivery brief: the profile's long lists are cut before any directive is. Fictional data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { assembleBrief, fitBriefSize } from '../lib/delivery-brief/assemble.js';
import { MAX_BRIEF_BYTES, storedBytes } from '../lib/delivery-brief/store.js';
import { validateDeliveryBrief } from '../lib/delivery-brief/facts-contract.js';

const NOW = new Date('2026-12-04T10:00:00Z');
const LIMIT = MAX_BRIEF_BYTES - 8 * 1024;
const filler = (i, n = 220) => `Rad ${i}: ${'tekst '.repeat(Math.ceil(n / 6))}`.slice(0, n);

function directiveItems(count, askLength = 260) {
  return Array.from({ length: count }, (_, i) => ({
    id: `dir-${String(i).padStart(12, '0')}`, type: 'directive', kind: 'change', scope: i % 4 ? 'element' : 'section',
    area: `seksjon-${i}`, route: `/side-${i % 12}`, sectionKind: 'tekst', ask: `${i} ${filler(i, askLength)}`, quote: `Endre seksjon ${i}`,
    speaker: 'Kunde', meetingId: `m${i % 4}`, purpose: 'workshop', startedAt: '2026-11-20T09:00:00Z', confidence: 0.9, status: 'active', priority: 'should',
  }));
}

function build({ directives = 0, askLength, reviews = {} } = {}) {
  return assembleBrief({
    client: { id: 'syn-size-fit', businessName: 'Størrelse Eksempel AS', contactPerson: 'Kari Fiktivsen' },
    sources: { meetings: [], parts: { meetings: [] }, bank: {}, media: [], seo: {}, cmsSetup: null, changeRequests: [], projectDocument: null, staff: [] },
    extraction: { items: directiveItems(directives, askLength) },
    reviews,
    now: NOW,
  });
}

const admin = { status: 'accepted', by: 'anna', at: '2026-12-01T10:00:00Z' };
function longListReviews(count) {
  return {
    profile: {
      'website.outOfScope': { ...admin, value: Array.from({ length: count }, (_, i) => filler(i)) },
      'website.routing.nav': { ...admin, value: Array.from({ length: count }, (_, i) => ({ label: filler(i, 60), route: `/meny-${i}` })) },
      'website.pages.new': { ...admin, value: Array.from({ length: count }, (_, i) => ({ route: `/ny-${i}`, title: filler(i, 240), cloneFrom: '' })) },
    },
  };
}

test('size fit: long admin-entered profile lists are cut to their first rows and every directive stays', () => {
  const plain = build({ directives: 120 });
  assert.equal(plain.stats.trimmed, undefined, 'the directives alone fit');
  const brief = build({ directives: 120, reviews: longListReviews(900) });
  assert.ok(brief.stats.trimmed.includes('profile'), brief.stats.trimmed.join());
  assert.equal(brief.directives.length, 120);
  assert.ok(!brief.stats.trimmed.includes('lists') && !brief.stats.trimmed.includes('hard'));
  const { outOfScope, routing, pages } = brief.profile.website;
  assert.ok(outOfScope.length >= 1 && routing.nav.length >= 1 && pages.new.length >= 1);
  assert.ok(outOfScope.length + routing.nav.length + pages.new.length < 2700, 'at least one list was cut');
  assert.equal(outOfScope[0], filler(0), 'the first rows stay, in order');
  assert.equal(routing.nav[0].route, '/meny-0');
  assert.equal(pages.new[0].route, '/ny-0');
  assert.ok(storedBytes(brief) <= LIMIT, `${storedBytes(brief)} bytes`);
  assert.deepEqual(validateDeliveryBrief(brief, { maxErrors: 5 }).errors || [], []);
});

test('size fit: a cut list keeps as many rows as the limit allows', () => {
  const rows = Array.from({ length: 600 }, (_, i) => filler(i, 300));
  const brief = { directives: [], iterations: [], promises: [], followUps: [], approvalSignals: [], requests: [], openQuestions: [], facts: { media: { manifest: [] }, previewFeedback: [], products: { productFacts: [], catalogs: [] } }, profile: { schema: 'asoldi.brief.profile/1', website: { outOfScope: rows } } };
  const steps = fitBriefSize(brief, 50_000);
  assert.equal(steps.at(-1), 'profile');
  const kept = brief.profile.website.outOfScope;
  assert.ok(kept.length > 100 && kept.length < 600, String(kept.length));
  assert.deepEqual(kept, rows.slice(0, kept.length), 'the first rows, in order');
  assert.ok(storedBytes(brief) <= 50_000);
  brief.profile.website.outOfScope = rows.slice(0, kept.length + 1);
  assert.ok(storedBytes(brief) > 50_000, 'one more row would not fit');
});

test('size fit: directives alone over the limit are still cut as before', () => {
  const brief = build({ directives: 1400, askLength: 600 });
  assert.ok(brief.stats.trimmed.includes('lists'), brief.stats.trimmed.join());
  assert.ok(brief.directives.length < 1400 && brief.directives.length <= 200);
  assert.ok(storedBytes(brief) <= LIMIT);
  assert.deepEqual(validateDeliveryBrief(brief, { maxErrors: 5 }).errors || [], []);
});

test('size fit: lists are cut first, directives only when the brief still does not fit', () => {
  const base = {
    directives: Array.from({ length: 40 }, (_, i) => ({ id: `d${i}`, ask: filler(i, 300), status: 'accepted' })),
    iterations: [], promises: [], followUps: [], approvalSignals: [], requests: [], openQuestions: [],
    facts: { media: { manifest: [] }, previewFeedback: [], products: { productFacts: [], catalogs: [] } },
  };
  const rows = (n) => Array.from({ length: n }, (_, i) => filler(i, 400));
  const lists = () => ({ schema: 'asoldi.brief.profile/1', website: { outOfScope: rows(500), routing: { nav: rows(500) }, pages: { new: rows(500) } } });
  const brief = { ...structuredClone(base), profile: lists() };
  const steps = fitBriefSize(brief, 40_000);
  assert.equal(steps.at(-1), 'profile');
  assert.ok(!steps.includes('lists') && !steps.includes('hard'));
  assert.equal(brief.directives.length, 40);
  assert.ok(storedBytes(brief) <= 40_000);
  assert.ok(brief.profile.website.outOfScope.length > 1);
  // A limit the profile cannot reach even with one row per list goes on to the directives.
  const tight = { ...structuredClone(base), profile: lists() };
  const tightSteps = fitBriefSize(tight, 6_000);
  assert.ok(tightSteps.includes('profile'));
  for (const list of [tight.profile.website.outOfScope, tight.profile.website.routing.nav, tight.profile.website.pages.new]) assert.equal(list.length, 1);
});
