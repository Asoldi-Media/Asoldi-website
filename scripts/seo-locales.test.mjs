// Per-locale keyword sub-plans and hreflang sets (lib/seo-ops/locales.js).
// Synthetic phrases only; the host in the fixture is example.invalid.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildHreflangSets,
  buildLocalePlans,
  normalizeLocaleTag,
  titleSourcePhrase,
} from '../lib/seo-ops/locales.js';

const ORIGIN = 'https://example.invalid';

function fixture(overrides = {}) {
  return {
    defaultLocale: 'nb',
    locales: ['en', 'nb'],
    candidatesByLocale: {
      nb: ['rørlegger og bad', 'the plumber and bath', 'kjøkken hos oss'],
      en: ['The Plumber and Bath', 'kitchen with us', 'rørlegger og bad'],
    },
    pageMapByLocale: {
      nb: [
        { route: '/', primary: 'rørlegger og bad' },
        { route: '/kjokken', primary: 'kjøkken hos oss' },
        { route: '/bad', primary: 'the plumber and bath' },
      ],
      en: [
        { route: '/en', primary: 'The Plumber and Bath' },
        { route: '/en/kitchen', primary: 'kitchen with us' },
      ],
    },
    ...overrides,
  };
}

test('locale tags canonicalise and malformed tags are rejected', () => {
  assert.equal(normalizeLocaleTag('nb'), 'nb');
  assert.equal(normalizeLocaleTag('nb-NO'), 'nb-NO');
  assert.equal(normalizeLocaleTag('en_GB'), 'en-GB');
  assert.equal(normalizeLocaleTag(' EN-gb '), 'en-GB');
  assert.equal(normalizeLocaleTag('zh-hant'), 'zh-Hant');
  for (const bad of ['', '   ', null, undefined, 'english', 'e', 'en-G', 'en-GB-x', '123', 'en_GB_extra', {}, []]) {
    assert.equal(normalizeLocaleTag(bad), null, `rejected ${JSON.stringify(bad)}`);
  }
});

test('nb and en sub-plans keep no cross-language primary, and the English title comes from the English page', () => {
  const built = buildLocalePlans(fixture());
  assert.deepEqual(Object.keys(built.locales), ['nb', 'en']);
  assert.equal(built.locales.nb.isDefault, true);
  assert.equal(built.locales.en.isDefault, false);
  assert.deepEqual(built.locales.nb.candidates, ['rørlegger og bad', 'kjøkken hos oss']);
  assert.deepEqual(built.locales.en.candidates, ['The Plumber and Bath', 'kitchen with us']);
  assert.deepEqual(built.locales.nb.seeds, built.locales.nb.candidates);
  assert.deepEqual(built.locales.en.seeds, built.locales.en.candidates);
  assert.deepEqual(built.dropped, [
    { locale: 'nb', phrase: 'the plumber and bath', reason: 'cross_language' },
    { locale: 'en', phrase: 'rørlegger og bad', reason: 'cross_language' },
  ]);
  const primaries = (plan) => plan.pageMap.map((page) => page.primary).filter(Boolean);
  assert.deepEqual(primaries(built.locales.nb), ['rørlegger og bad', 'kjøkken hos oss']);
  assert.deepEqual(primaries(built.locales.en), ['The Plumber and Bath', 'kitchen with us']);
  assert.equal(titleSourcePhrase(built.locales.en, '/en'), 'The Plumber and Bath');
  assert.equal(titleSourcePhrase(built.locales.nb, '/bad'), '');
  assert.equal(titleSourcePhrase(built.locales.nb, '/en'), '');
  for (const phrase of built.locales.nb.candidates) assert.equal(built.locales.en.candidates.some((other) => other.toLocaleLowerCase('nb-NO') === phrase.toLocaleLowerCase('nb-NO')), false);
});

test('a shared phrase with i or in stays in the locale that preposition belongs to', () => {
  const built = buildLocalePlans({
    defaultLocale: 'nb',
    locales: ['en', 'nb'],
    candidatesByLocale: {
      nb: ['rørlegger i oslo', 'plumber in oslo'],
      en: ['plumber in oslo', 'rørlegger i oslo'],
    },
    pageMapByLocale: {
      nb: [{ route: '/', primary: 'rørlegger i oslo' }],
      en: [{ route: '/en', primary: 'plumber in oslo' }],
    },
  });
  assert.deepEqual(built.locales.nb.candidates, ['rørlegger i oslo']);
  assert.deepEqual(built.locales.en.candidates, ['plumber in oslo']);
  assert.equal(titleSourcePhrase(built.locales.en, '/en'), 'plumber in oslo');
  assert.equal(titleSourcePhrase(built.locales.nb, '/'), 'rørlegger i oslo');
});

test('a primary whose stopwords belong to another locale is cleared', () => {
  const built = buildLocalePlans({
    defaultLocale: 'nb',
    locales: ['nb', 'en'],
    candidatesByLocale: {
      nb: ['rørlegger og bad'],
      en: ['kitchen with us'],
    },
    pageMapByLocale: {
      nb: [{ route: '/', primary: 'shop with us' }],
      en: [{ route: '/en', primary: 'kitchen with us' }],
    },
  });
  assert.equal(titleSourcePhrase(built.locales.nb, '/'), '');
  assert.equal(titleSourcePhrase(built.locales.en, '/en'), 'kitchen with us');
  assert.deepEqual(built.dropped, [{ locale: 'nb', phrase: 'shop with us', reason: 'cross_language' }]);
  assert.deepEqual(built.locales.nb.candidates, ['rørlegger og bad']);
});

test('a shared phrase with no language marker stays in each locale that listed it', () => {
  const built = buildLocalePlans(fixture({
    candidatesByLocale: {
      nb: ['rørlegger oslo'],
      en: ['rørlegger oslo'],
    },
    pageMapByLocale: {
      nb: [{ route: '/', primary: 'rørlegger oslo' }],
      en: [{ route: '/en', primary: 'rørlegger oslo' }],
    },
  }));
  assert.deepEqual(built.locales.nb.candidates, ['rørlegger oslo']);
  assert.deepEqual(built.locales.en.candidates, ['rørlegger oslo']);
  assert.deepEqual(built.dropped, []);
  assert.equal(titleSourcePhrase(built.locales.en, '/en'), 'rørlegger oslo');
});

test('sv, da and de markers keep a shared phrase in the matching locale only', () => {
  const built = buildLocalePlans({
    defaultLocale: 'sv',
    locales: ['de', 'da', 'sv'],
    candidatesByLocale: {
      sv: ['rörmokare och badrum', 'vvs af bad', 'installateur und bad'],
      da: ['vvs af bad', 'rörmokare och badrum'],
      de: ['installateur und bad', 'rörmokare och badrum'],
    },
    pageMapByLocale: {
      sv: [{ route: '/', primary: 'rörmokare och badrum' }],
      da: [{ route: '/da', primary: 'vvs af bad' }],
      de: [{ route: '/de', primary: 'installateur und bad' }],
    },
  });
  assert.deepEqual(Object.keys(built.locales), ['sv', 'de', 'da']);
  assert.deepEqual(built.locales.sv.candidates, ['rörmokare och badrum']);
  assert.deepEqual(built.locales.da.candidates, ['vvs af bad']);
  assert.deepEqual(built.locales.de.candidates, ['installateur und bad']);
  assert.equal(titleSourcePhrase(built.locales.da, '/da'), 'vvs af bad');
  assert.equal(titleSourcePhrase(built.locales.de, '/de'), 'installateur und bad');
});

test('the same input builds the same sub-plans', () => {
  const input = fixture();
  const once = buildLocalePlans(input);
  const twice = buildLocalePlans(structuredClone(input));
  assert.deepEqual(once, twice);
  assert.equal(JSON.stringify(once), JSON.stringify(twice));
  assert.deepEqual(once.locales.nb.clusters.map((cluster) => cluster.head), once.locales.nb.candidates);
});

test('hreflang sets are reciprocal, carry x-default, and report a duplicate locale', () => {
  const variants = [
    { group: 'home', locale: 'nb', path: '/' },
    { group: 'home', locale: 'en_GB', path: 'en' },
    { group: 'bath', locale: 'en', path: '/en/bath' },
    { group: 'bath', locale: 'de', path: '/de/bath' },
    { group: 'only', locale: 'nb', path: '/bare' },
    { group: 'dup', locale: 'en', path: '/en/a' },
    { group: 'dup', locale: 'EN', path: '/en/b' },
  ];
  const built = buildHreflangSets({ variants, defaultLocale: 'nb', origin: ORIGIN });
  const again = buildHreflangSets({ variants: structuredClone(variants), defaultLocale: 'nb', origin: ORIGIN });
  assert.deepEqual(built, again);
  const home = built.sets.find((set) => set.group === 'home');
  const bath = built.sets.find((set) => set.group === 'bath');
  assert.ok(home);
  assert.ok(bath);
  assert.deepEqual(home.links, [
    { hreflang: 'nb', href: `${ORIGIN}/` },
    { hreflang: 'en-GB', href: `${ORIGIN}/en` },
    { hreflang: 'x-default', href: `${ORIGIN}/` },
  ]);
  assert.deepEqual(bath.links.map((link) => link.hreflang), ['en', 'de', 'x-default']);
  assert.equal(bath.links.find((link) => link.hreflang === 'x-default').href, `${ORIGIN}/en/bath`);
  assert.equal(built.sets.some((set) => set.group === 'only' || set.group === 'dup'), false);
  assert.deepEqual(built.problems, [
    { group: 'bath', code: 'missing_default' },
    { group: 'only', code: 'single_member' },
    { group: 'dup', code: 'duplicate_locale' },
  ]);
  const insecure = buildHreflangSets({ variants, defaultLocale: 'nb', origin: 'http://example.invalid' });
  assert.deepEqual(insecure.sets, []);
  assert.deepEqual(insecure.problems, built.problems);
});

test('copied phrases drop control characters and stay within 200 characters', () => {
  const long = `${'a'.repeat(210)} og bad`;
  const built = buildLocalePlans({
    defaultLocale: 'nb',
    locales: ['nb'],
    candidatesByLocale: { nb: [`rør\u0000legger og bad`, long] },
    pageMapByLocale: { nb: [{ route: '/', primary: 'rør\u0007legger og bad' }] },
  });
  assert.equal(built.locales.nb.candidates[0], 'rørlegger og bad');
  assert.equal(built.locales.nb.candidates[1].length, 200);
  assert.equal(titleSourcePhrase(built.locales.nb, '/'), 'rørlegger og bad');
  assert.doesNotMatch(JSON.stringify(built), /\u0000|\u0007/);
});

test('the module does not read the network, the disk or the environment', () => {
  const source = readFileSync(new URL('../lib/seo-ops/locales.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /from 'node:|from 'fs'|from 'path'|process\.env|fetch\(|top-level await/);
});
