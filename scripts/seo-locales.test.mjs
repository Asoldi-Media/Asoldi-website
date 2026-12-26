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
  // Each member's page view is built on its own from the input rows and the set's links.
  const reciprocalGaps = (links, members) => {
    const gaps = [];
    for (const self of members) {
      // What this member's page would render: every link in the set, read from its own side.
      const view = links.map((link) => `${link.hreflang}=${link.href}`);
      for (const other of members) {
        if (!view.includes(`${other.hreflang}=${other.href}`)) gaps.push(`${self.hreflang} lacks ${other.hreflang}`);
      }
      const defaultLink = links.find((link) => link.hreflang === 'x-default');
      if (!defaultLink || !members.some((other) => other.href === defaultLink.href)) gaps.push(`${self.hreflang} lacks x-default`);
    }
    return gaps;
  };
  for (const set of built.sets) {
    const rows = variants.filter((row) => row.group === set.group);
    const members = rows.map((row) => {
      const path = String(row.path).startsWith('/') ? String(row.path) : `/${row.path}`;
      return { hreflang: normalizeLocaleTag(row.locale), href: `${ORIGIN}${path}` };
    });
    assert.equal(set.links.length, members.length + 1, set.group);
    assert.deepEqual(reciprocalGaps(set.links, members), [], set.group);
    // Dropping any one link must be seen by the check.
    for (let drop = 0; drop < set.links.length; drop += 1) {
      const without = set.links.filter((_, index) => index !== drop);
      assert.notDeepEqual(reciprocalGaps(without, members), [], `${set.group} without link ${drop}`);
    }
  }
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
  assert.doesNotMatch(source, /shortcut:/);
});

test('unknown language tags and unknown regions are rejected', () => {
  assert.equal(normalizeLocaleTag('en-001'), 'en-001');
  assert.equal(normalizeLocaleTag('es-419'), 'es-419');
  assert.equal(normalizeLocaleTag('en_001'), 'en-001');
  assert.equal(normalizeLocaleTag('zh-Hant-TW'), 'zh-Hant-TW');
  assert.equal(normalizeLocaleTag('nn-NO'), 'nn-NO');
  assert.equal(normalizeLocaleTag('lb'), 'lb');
  for (const bad of ['xx', 'zz-ZZ', 'nb-XX', 'und', 'xx-001', 'en-GB-Latn']) {
    assert.equal(normalizeLocaleTag(bad), null, `rejected ${bad}`);
  }
});

test('an invalid variant withholds the whole hreflang group', () => {
  const variants = [
    { group: 'home', locale: 'nb', path: '/' },
    { group: 'home', locale: 'en', path: '/en' },
    { group: 'home', locale: 'xx', path: '/xx' },
    { group: 'climb', locale: 'nb', path: '/a/../b' },
    { group: 'climb', locale: 'en', path: '/en' },
    { group: 'ctrl', locale: 'nb', path: '/ba\u0001d' },
    { group: 'ctrl', locale: 'en', path: '/en' },
  ];
  const built = buildHreflangSets({ variants, defaultLocale: 'nb', origin: ORIGIN });
  assert.equal(built.sets.length, 0);
  assert.deepEqual(built.problems, [
    { group: 'home', code: 'bad_variant' },
    { group: 'climb', code: 'bad_variant' },
    { group: 'ctrl', code: 'bad_variant' },
  ]);
});

test('a path over 200 characters withholds the group and is not truncated', () => {
  const fitted = `/${'p'.repeat(199)}`;
  const oversized = `/${'p'.repeat(200)}`;
  assert.equal(fitted.length, 200);
  assert.equal(oversized.length, 201);
  const built = buildHreflangSets({
    variants: [
      { group: 'fit', locale: 'nb', path: fitted },
      { group: 'fit', locale: 'en', path: '/en' },
      { group: 'long', locale: 'nb', path: oversized },
      { group: 'long', locale: 'en', path: '/en' },
    ],
    defaultLocale: 'nb',
    origin: ORIGIN,
  });
  const fit = built.sets.find((set) => set.group === 'fit');
  assert.ok(fit);
  assert.equal(fit.links.find((link) => link.hreflang === 'nb').href, `${ORIGIN}${fitted}`);
  assert.equal(built.sets.some((set) => set.group === 'long'), false);
  assert.deepEqual(built.problems, [{ group: 'long', code: 'path_too_long' }]);
  assert.equal(JSON.stringify(built).includes(oversized), false);
});

test('a default language matches a regional variant when there is no exact tag', () => {
  const plans = buildLocalePlans({
    defaultLocale: 'nb',
    locales: ['en', 'nb-NO'],
    candidatesByLocale: {
      'nb-NO': ['rørlegger og bad'],
      en: ['kitchen with us'],
    },
    pageMapByLocale: {},
  });
  assert.deepEqual(Object.keys(plans.locales), ['nb-NO', 'en']);
  assert.equal(plans.locales['nb-NO'].isDefault, true);
  assert.equal(plans.locales.en.isDefault, false);

  const exact = buildLocalePlans({
    defaultLocale: 'nb',
    locales: ['nb-NO', 'nb', 'en'],
    candidatesByLocale: {},
    pageMapByLocale: {},
  });
  assert.deepEqual(Object.keys(exact.locales), ['nb', 'nb-NO', 'en']);
  assert.equal(exact.locales.nb.isDefault, true);
  assert.equal(exact.locales['nb-NO'].isDefault, false);

  const links = buildHreflangSets({
    variants: [
      { group: 'home', locale: 'en', path: '/en' },
      { group: 'home', locale: 'nb-NO', path: '/' },
    ],
    defaultLocale: 'nb',
    origin: ORIGIN,
  });
  assert.equal(links.problems.some((problem) => problem.code === 'missing_default'), false);
  const home = links.sets.find((set) => set.group === 'home');
  assert.equal(home.links.find((link) => link.hreflang === 'x-default').href, `${ORIGIN}/`);
  assert.equal(home.links.find((link) => link.hreflang === 'nb-NO').href, `${ORIGIN}/`);
});

test('null input does not throw', () => {
  assert.deepEqual(buildLocalePlans(null), { locales: {}, dropped: [], problems: [] });
  assert.deepEqual(buildHreflangSets(null), { sets: [], problems: [] });
});

test('the same path under two locales is duplicate_path', () => {
  const built = buildHreflangSets({
    variants: [
      { group: 'home', locale: 'nb', path: '/same' },
      { group: 'home', locale: 'en', path: 'same' },
      { group: 'bath', locale: 'nb', path: '/bad' },
      { group: 'bath', locale: 'en', path: '/en/bath' },
    ],
    defaultLocale: 'nb',
    origin: ORIGIN,
  });
  assert.equal(built.sets.some((set) => set.group === 'home'), false);
  assert.ok(built.sets.some((set) => set.group === 'bath'));
  assert.deepEqual(built.problems, [{ group: 'home', code: 'duplicate_path' }]);
});

test('paths that encode to the same href are duplicate_path, and a dot segment is never kept', () => {
  const built = buildHreflangSets({
    variants: [
      { group: 'a', locale: 'nb', path: '/rør' },
      { group: 'a', locale: 'en', path: '/r%C3%B8r' },
      { group: 'b', locale: 'nb', path: '/x/%2e/y' },
      { group: 'b', locale: 'en', path: '/en/y' },
      { group: 'c', locale: 'nb', path: '/x/%2E' },
      { group: 'c', locale: 'en', path: '/x' },
    ],
    defaultLocale: 'nb',
    origin: ORIGIN,
  });
  assert.equal(built.sets.some((set) => set.group === 'a'), false);
  assert.deepEqual(built.problems.filter((problem) => problem.group === 'a'), [{ group: 'a', code: 'duplicate_path' }]);
  const b = built.sets.find((set) => set.group === 'b');
  assert.equal(b.links.some((link) => /\/\.(\/|$)/.test(link.href)), false);
  assert.equal(b.links.find((link) => link.hreflang === 'nb').href, `${ORIGIN}/x/y`);
  assert.deepEqual(built.problems.filter((problem) => problem.group === 'c'), [{ group: 'c', code: 'duplicate_path' }]);
});

test('a lone surrogate in a path marks the group bad_variant and never throws', () => {
  let built;
  assert.doesNotThrow(() => {
    built = buildHreflangSets({
      variants: [
        { group: 'home', locale: 'nb', path: '/\ud800x' },
        { group: 'home', locale: 'en', path: '/en' },
        { group: 'ok', locale: 'nb', path: '/a' },
        { group: 'ok', locale: 'en', path: '/en/a' },
      ],
      defaultLocale: 'nb',
      origin: ORIGIN,
    });
  });
  assert.equal(built.sets.some((set) => set.group === 'home'), false);
  assert.ok(built.sets.some((set) => set.group === 'ok'));
  assert.deepEqual(built.problems, [{ group: 'home', code: 'bad_variant' }]);
});

test('hrefs percent-encode each path segment', () => {
  const built = buildHreflangSets({
    variants: [
      { group: 'home', locale: 'nb', path: '/bad rom' },
      { group: 'home', locale: 'en', path: '/en/bath room' },
    ],
    defaultLocale: 'nb',
    origin: ORIGIN,
  });
  const home = built.sets.find((set) => set.group === 'home');
  assert.equal(home.links.find((link) => link.hreflang === 'nb').href, `${ORIGIN}/bad%20rom`);
  assert.equal(home.links.find((link) => link.hreflang === 'en').href, `${ORIGIN}/en/bath%20room`);
  assert.equal(home.links.find((link) => link.hreflang === 'x-default').href, `${ORIGIN}/bad%20rom`);
});

test('rows past 500 are ignored', () => {
  const phrases = Array.from({ length: 501 }, (_, index) => `sak ${index} og bad`);
  const plans = buildLocalePlans({
    defaultLocale: 'nb',
    locales: ['nb'],
    candidatesByLocale: { nb: phrases },
    pageMapByLocale: { nb: [] },
  });
  assert.equal(plans.locales.nb.candidates.length, 500);
  assert.equal(plans.locales.nb.candidates[0], 'sak 0 og bad');
  assert.equal(plans.locales.nb.candidates[499], 'sak 499 og bad');
  assert.equal(plans.locales.nb.candidates.includes('sak 500 og bad'), false);
  assert.equal(plans.problems.some((problem) => problem.code === 'too_many_rows'), true);

  const pages = Array.from({ length: 501 }, (_, index) => ({ route: `/p-${index}`, primary: 'rørlegger og bad' }));
  const mapped = buildLocalePlans({
    defaultLocale: 'nb',
    locales: ['nb'],
    candidatesByLocale: { nb: ['rørlegger og bad'] },
    pageMapByLocale: { nb: pages },
  });
  assert.equal(mapped.locales.nb.pageMap.length, 500);
  assert.equal(mapped.locales.nb.pageMap.some((page) => page.route === '/p-500'), false);
  assert.equal(mapped.problems.some((problem) => problem.code === 'too_many_rows'), true);

  const variants = [];
  for (let index = 0; index < 250; index += 1) {
    variants.push({ group: `g${index}`, locale: 'nb', path: `/nb/${index}` });
    variants.push({ group: `g${index}`, locale: 'en', path: `/en/${index}` });
  }
  variants.push({ group: 'g0', locale: 'de', path: '/de/extra' });
  const links = buildHreflangSets({ variants, defaultLocale: 'nb', origin: ORIGIN });
  assert.equal(links.sets.length, 249);
  assert.equal(links.sets.some((set) => set.group === 'g0'), false);
  assert.equal(links.sets.every((set) => set.links.filter((link) => link.hreflang !== 'x-default').length === 2), true);
  assert.equal(links.problems.filter((problem) => problem.code === 'too_many_rows').length, 1);
});

test('a group split by the row cap is withheld and the other groups stay whole', () => {
  const variants = [];
  for (let index = 0; index < 249; index += 1) {
    variants.push({ group: `g${index}`, locale: 'nb', path: `/nb/${index}` });
    variants.push({ group: `g${index}`, locale: 'en', path: `/en/${index}` });
  }
  variants.push({ group: 'cut', locale: 'nb', path: '/cut/nb' });
  variants.push({ group: 'cut', locale: 'en', path: '/cut/en' });
  variants.push({ group: 'cut', locale: 'de', path: '/cut/de' });
  const links = buildHreflangSets({ variants, defaultLocale: 'nb', origin: ORIGIN });
  assert.deepEqual(links.sets.map((set) => set.group), Array.from({ length: 249 }, (_, index) => `g${index}`));
  for (const set of links.sets) {
    const members = set.links.filter((link) => link.hreflang !== 'x-default');
    assert.deepEqual(members.map((link) => link.hreflang), ['nb', 'en']);
  }
  assert.equal(links.sets.some((set) => set.group === 'cut'), false);
  assert.deepEqual(links.problems, [{ code: 'too_many_rows' }]);
});

test('an already encoded segment is not encoded again', () => {
  const built = buildHreflangSets({
    variants: [
      { group: 'home', locale: 'nb', path: '/r%C3%B8r' },
      { group: 'home', locale: 'en', path: '/en/r%C3%B8r' },
      { group: 'space', locale: 'nb', path: 'https://example.invalid/r ør' },
      { group: 'space', locale: 'en', path: '/en' },
      { group: 'broken', locale: 'nb', path: '/r%ZZr' },
      { group: 'broken', locale: 'en', path: '/en' },
    ],
    defaultLocale: 'nb',
    origin: ORIGIN,
  });
  const home = built.sets.find((set) => set.group === 'home');
  const space = built.sets.find((set) => set.group === 'space');
  const broken = built.sets.find((set) => set.group === 'broken');
  assert.equal(home.links.find((link) => link.hreflang === 'nb').href, `${ORIGIN}/r%C3%B8r`);
  assert.equal(home.links.find((link) => link.hreflang === 'en').href, `${ORIGIN}/en/r%C3%B8r`);
  assert.equal(space.links.find((link) => link.hreflang === 'nb').href, `${ORIGIN}/r%20%C3%B8r`);
  assert.equal(broken.links.find((link) => link.hreflang === 'nb').href, `${ORIGIN}/r%25ZZr`);
  assert.equal(built.problems.length, 0);
});

test('only a whole dot-dot segment is a traversal', () => {
  const built = buildHreflangSets({
    variants: [
      { group: 'dots', locale: 'nb', path: '/a..b' },
      { group: 'dots', locale: 'en', path: '/en/a..b' },
      { group: 'climb', locale: 'nb', path: '/a/../b' },
      { group: 'climb', locale: 'en', path: '/en' },
      { group: 'lead', locale: 'nb', path: '../secret' },
      { group: 'lead', locale: 'en', path: '/en' },
    ],
    defaultLocale: 'nb',
    origin: ORIGIN,
  });
  const dots = built.sets.find((set) => set.group === 'dots');
  assert.ok(dots);
  assert.equal(dots.links.find((link) => link.hreflang === 'nb').href, `${ORIGIN}/a..b`);
  assert.equal(dots.links.find((link) => link.hreflang === 'en').href, `${ORIGIN}/en/a..b`);
  assert.equal(built.sets.some((set) => set.group === 'climb' || set.group === 'lead'), false);
  assert.deepEqual(built.problems, [
    { group: 'climb', code: 'bad_variant' },
    { group: 'lead', code: 'bad_variant' },
  ]);
});

function scriptLetters(index) {
  let n = index;
  let script = '';
  for (let step = 0; step < 4; step += 1) {
    script = String.fromCharCode(97 + (n % 26)) + script;
    n = Math.floor(n / 26);
  }
  return script;
}

test('locales cap at 200 and a long tag list finishes quickly', () => {
  const twoHundred = ['nb'];
  for (let index = 0; index < 199; index += 1) {
    const script = scriptLetters(index);
    twoHundred.push(`en-${script[0].toUpperCase()}${script.slice(1)}`);
  }
  const exact = buildLocalePlans({
    defaultLocale: 'nb',
    locales: twoHundred,
    candidatesByLocale: {},
    pageMapByLocale: {},
  });
  assert.equal(Object.keys(exact.locales).length, 200);
  assert.equal(exact.problems.some((problem) => problem.code === 'too_many_locales'), false);

  const many = ['nb'];
  const candidatesByLocale = { nb: ['rørlegger og bad'] };
  for (let index = 0; index < 40000; index += 1) {
    const script = scriptLetters(index);
    many.push(`en-${script[0].toUpperCase()}${script.slice(1)}`);
  }
  candidatesByLocale[many[1]] = ['pipe bath'];
  const started = Date.now();
  const plans = buildLocalePlans({
    defaultLocale: 'nb',
    locales: many,
    candidatesByLocale,
    pageMapByLocale: {},
  });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 500, `locale tags took ${elapsed}ms`);
  assert.equal(Object.keys(plans.locales).length, 200);
  assert.equal(Object.keys(plans.locales)[0], 'nb');
  assert.equal(plans.locales.nb.isDefault, true);
  assert.deepEqual(plans.locales.nb.candidates, ['rørlegger og bad']);
  assert.equal(plans.locales[many[1]].candidates[0], 'pipe bath');
  assert.equal(plans.problems.filter((problem) => problem.code === 'too_many_locales').length, 1);
});

test('an explicit default locale past the 200 cap is kept', () => {
  const many = [];
  for (let index = 0; index < 250; index += 1) {
    const script = scriptLetters(index);
    many.push(`en-${script[0].toUpperCase()}${script.slice(1)}`);
  }
  for (const where of [[...many, 'nb'], [...many.slice(0, 210), 'nb', ...many.slice(210)]]) {
    const plans = buildLocalePlans({ defaultLocale: 'nb', locales: where, candidatesByLocale: {}, pageMapByLocale: {} });
    assert.equal(Object.keys(plans.locales).length, 200);
    assert.equal(Object.keys(plans.locales)[0], 'nb');
    assert.equal(plans.locales.nb.isDefault, true);
    assert.equal(plans.problems.filter((problem) => problem.code === 'too_many_locales').length, 1);
  }
  const asMap = Object.fromEntries([...many, 'nb-NO'].map((tag) => [tag, []]));
  const fromMap = buildLocalePlans({ defaultLocale: 'nb-NO', candidatesByLocale: asMap, pageMapByLocale: {} });
  assert.equal(Object.keys(fromMap.locales)[0], 'nb-NO');
  assert.equal(fromMap.locales['nb-NO'].isDefault, true);
});

test('alias rows for many locales are read from one index', () => {
  const locales = ['nb'];
  const candidatesByLocale = { NB: ['rørlegger og bad'] };
  for (let index = 0; index < 40000; index += 1) {
    const script = scriptLetters(index);
    if (index < 199) locales.push(`en-${script[0].toUpperCase()}${script.slice(1)}`);
    candidatesByLocale[`en_${script}`] = ['pipe bath'];
  }
  const started = Date.now();
  const plans = buildLocalePlans({
    defaultLocale: 'nb',
    locales,
    candidatesByLocale,
    pageMapByLocale: {},
  });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 500, `alias rows took ${elapsed}ms`);
  assert.equal(Object.keys(plans.locales).length, 200);
  assert.equal(plans.problems.some((problem) => problem.code === 'too_many_locales'), false);
  assert.deepEqual(plans.locales.nb.candidates, ['rørlegger og bad']);
  const firstEn = Object.keys(plans.locales).find((tag) => tag.startsWith('en-'));
  assert.equal(plans.locales[firstEn].candidates[0], 'pipe bath');
});

test('an exact locale key wins over an earlier alias', () => {
  const built = buildLocalePlans({
    defaultLocale: 'en-GB',
    locales: ['en_GB', 'nb'],
    candidatesByLocale: {
      en_GB: ['shop with us'],
      'en-GB': ['kitchen with us'],
      NB: ['rørlegger og bad'],
    },
    pageMapByLocale: {},
  });
  assert.deepEqual(Object.keys(built.locales), ['en-GB', 'nb']);
  assert.deepEqual(built.locales['en-GB'].candidates, ['kitchen with us']);
  assert.deepEqual(built.locales.nb.candidates, ['rørlegger og bad']);
});

test('copied text is cut before whitespace is collapsed', () => {
  const late = `${' '.repeat(1000)}rørlegger og bad`;
  const built = buildLocalePlans({
    defaultLocale: 'nb',
    locales: ['nb'],
    candidatesByLocale: { nb: [late, 'kjøkken hos oss'] },
    pageMapByLocale: {},
  });
  assert.deepEqual(built.locales.nb.candidates, ['kjøkken hos oss']);
});

test('a list of 40000 rows finishes within 300 milliseconds', () => {
  const phrase = `ord og sak ${'x'.repeat(5000)}`;
  const candidates = Array.from({ length: 40000 }, () => phrase);
  const pages = Array.from({ length: 40000 }, () => ({ route: '/', primary: phrase }));
  const startedPlans = Date.now();
  const plans = buildLocalePlans({
    defaultLocale: 'nb',
    locales: ['nb'],
    candidatesByLocale: { nb: candidates },
    pageMapByLocale: { nb: pages },
  });
  const plansMs = Date.now() - startedPlans;
  assert.ok(plansMs < 300, `keyword rows took ${plansMs}ms`);
  assert.equal(plans.problems.some((problem) => problem.code === 'too_many_rows'), true);
  assert.ok(plans.locales.nb.candidates.length <= 500);
  assert.ok(plans.locales.nb.pageMap.length <= 500);

  const variants = Array.from({ length: 40000 }, (_, index) => ({
    group: 'home',
    locale: index % 2 ? 'en' : 'nb',
    path: index % 2 ? '/en' : '/',
  }));
  const startedLinks = Date.now();
  const links = buildHreflangSets({ variants, defaultLocale: 'nb', origin: ORIGIN });
  const linksMs = Date.now() - startedLinks;
  assert.ok(linksMs < 300, `hreflang rows took ${linksMs}ms`);
  assert.equal(links.problems.some((problem) => problem.code === 'too_many_rows'), true);
});
