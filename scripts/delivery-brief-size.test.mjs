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
  assert.ok(storedBytes(brief) <= MAX_BRIEF_BYTES, `${storedBytes(brief)} bytes`);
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

test('size fit: directives alone over the limit are still cut as before, and small admin lists keep every row', () => {
  const small = {
    profile: {
      'website.outOfScope': { ...admin, value: Array.from({ length: 10 }, (_, i) => `Ikke app ${i}`) },
      'website.routing.nav': { ...admin, value: Array.from({ length: 10 }, (_, i) => ({ label: `Meny ${i}`, route: `/meny-${i}` })) },
      'website.pages.new': { ...admin, value: Array.from({ length: 8 }, (_, i) => ({ route: `/ny-${i}`, title: `Ny ${i}`, cloneFrom: '' })) },
      'website.pages.important': { ...admin, value: Array.from({ length: 8 }, (_, i) => `/viktig-${i}`) },
    },
  };
  const brief = build({ directives: 600, askLength: 1000, reviews: small });
  assert.ok(brief.stats.trimmed.includes('lists'), brief.stats.trimmed.join());
  assert.ok(brief.directives.length < 600 && brief.directives.length <= 200);
  assert.ok(storedBytes(brief) <= MAX_BRIEF_BYTES);
  const { website } = brief.profile;
  assert.equal(website.outOfScope.length, 10);
  assert.equal(website.routing.nav.length, 10);
  assert.equal(website.pages.new.length, 8);
  assert.equal(website.pages.important.length, 8);
  for (const path of ['website.outOfScope', 'website.routing.nav', 'website.pages.new', 'website.pages.important']) assert.equal(brief.stats.trimmedLists?.[path], undefined, `${path} is not left cut`);
  assert.deepEqual(validateDeliveryBrief(brief, { maxErrors: 5 }).errors || [], []);
});

test('size fit: stats.trimmedLists names each list that stays cut with the rows kept and the rows it had', () => {
  const brief = build({ directives: 120, reviews: longListReviews(900) });
  const trimmed = brief.stats.trimmedLists;
  assert.ok(trimmed && typeof trimmed === 'object');
  const at = (path) => path.split('.').slice(1).reduce((node, key) => node?.[key], brief.profile.website);
  const paths = ['website.edits', 'website.sections', 'website.pages.important', 'website.outOfScope', 'website.routing.nav', 'website.pages.new'];
  for (const [path, entry] of Object.entries(trimmed)) {
    assert.ok(paths.includes(path), path);
    assert.equal(entry.kept, at(path).length, path);
    assert.ok(entry.kept >= 1 && entry.kept < entry.total, path);
  }
  for (const path of ['website.outOfScope', 'website.routing.nav', 'website.pages.new']) assert.equal(path in trimmed, at(path).length < 900, path);
  for (const path of ['website.outOfScope', 'website.routing.nav', 'website.pages.new']) if (path in trimmed) assert.equal(trimmed[path].total, 900, path);
  assert.ok(Object.keys(trimmed).length >= 1);
  assert.deepEqual(validateDeliveryBrief(brief, { maxErrors: 5 }).errors || [], []);
  const direct = { directives: [], iterations: [], promises: [], followUps: [], approvalSignals: [], requests: [], openQuestions: [], facts: { media: { manifest: [] }, previewFeedback: [], products: { productFacts: [], catalogs: [] } }, stats: {}, profile: { schema: 'asoldi.brief.profile/1', website: { outOfScope: ['a', 'b', 'c'], sections: [{ route: '/', sectionKind: 'hero', action: 'keep', note: filler(0, 3000) }, { route: '/', sectionKind: 'faq', action: 'keep', note: filler(1, 3000) }] } } };
  fitBriefSize(direct, 5_000);
  assert.deepEqual(direct.stats.trimmedLists, { 'website.sections': { kept: 1, total: 2 } });
  assert.deepEqual(direct.profile.website.outOfScope, ['a', 'b', 'c'], 'a list that fits is not recorded');
});

test('size fit: rows cut early come back when a later cut frees room', () => {
  const rows = Array.from({ length: 200 }, (_, i) => filler(i, 300));
  const brief = { directives: Array.from({ length: 300 }, (_, i) => ({ id: `d${i}`, ask: filler(i, 800), status: 'accepted' })), iterations: [], promises: [], followUps: [], approvalSignals: [], requests: [], openQuestions: [], facts: { media: { manifest: [] }, previewFeedback: [], products: { productFacts: [], catalogs: [] } }, stats: {}, profile: { schema: 'asoldi.brief.profile/1', website: { outOfScope: rows.slice(0, 12) } } };
  const steps = fitBriefSize(brief, 80_000);
  assert.ok(steps.includes('lists') || steps.includes('hard'), steps.join());
  assert.equal(brief.profile.website.outOfScope.length, 12);
  assert.equal(brief.stats.trimmedLists, undefined);
  assert.ok(storedBytes(brief) <= 80_000);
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
  assert.ok(tightSteps.includes('lists'), tightSteps.join());
  for (const list of [tight.profile.website.outOfScope, tight.profile.website.routing.nav, tight.profile.website.pages.new]) assert.equal(list.length, 1);
});
