// Name, address and phone comparison for local listings (lib/seo-ops/nap-audit.js).
// Synthetic business only: invented names, numbers and streets. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizePhoneE164,
  normalizeName,
  normalizeAddress,
  extractNapFromJsonLd,
  compareNap,
  localPackEligibility,
  reviewLink,
} from '../lib/seo-ops/nap-audit.js';

const BANK = {
  source: 'bank',
  name: 'Ægir Båt ENK',
  phone: '+47 22 33 44 55',
  street: 'Øvre Fjord gt. 4',
  postalCode: '9901',
  city: 'Kvitelv',
};

test('Norwegian numbers in common spellings become E.164, and bad ones do not', () => {
  assert.equal(normalizePhoneE164('+47 22 33 44 55'), '+4722334455');
  assert.equal(normalizePhoneE164('0047 22334455'), '+4722334455');
  assert.equal(normalizePhoneE164('22 33 44 55'), '+4722334455');
  assert.equal(normalizePhoneE164('(+47) 912 34 567'), '+4791234567');
  assert.equal(normalizePhoneE164('+46 70 123 45 67'), '+46701234567');
  assert.equal(normalizePhoneE164(''), null);
  assert.equal(normalizePhoneE164('ikke et nummer'), null);
  assert.equal(normalizePhoneE164('+47 1234567'), null);
  assert.equal(normalizePhoneE164('+47 22 33 44 55 6'), null);
  assert.equal(normalizePhoneE164('1234567'), null);
  assert.equal(normalizePhoneE164('22334455', 'SE'), null);
});

test('name and address spellings fold to one key', () => {
  assert.equal(normalizeName('Ægir Båt ENK'), normalizeName('Aegir Baat'));
  assert.equal(normalizeName('Fjordbrygg AS'), normalizeName('fjordbrygg'));
  assert.equal(normalizeName('Fjordbrygg ASA'), 'fjordbrygg');
  assert.equal(normalizeName('Ås'), normalizeName('Aas'));
  assert.equal(normalizeName('Øvre'), normalizeName('Ovre'));
  assert.equal(normalizeAddress('Øvre Fjord gt. 4'), normalizeAddress('Ovre Fjord gate 4'));
  assert.equal(normalizeAddress('Øvre Fjordgt. 4'), normalizeAddress('Ovre Fjordgate 4'));
  assert.equal(normalizeAddress('Kvitelv vn. 2'), normalizeAddress('Kvitelv veien 2'));
  assert.equal(normalizeAddress('Kvitelvvn. 2'), normalizeAddress('Kvitelvveien 2'));
  assert.equal(normalizeAddress('Storgt. 8'), normalizeAddress('Storgate 8'));
  assert.equal(normalizeName('Aggregate AS'), 'aggregate');
  assert.equal(normalizeName('ba\u030at'), normalizeName('båt'));
  assert.equal(normalizeName('e\u0301n'), 'en');
});

test('a phone mismatch is inconsistent and names the field and the source', () => {
  const result = compareNap([
    BANK,
    {
      source: 'directory:kvitelv-katalog',
      name: 'Aegir Baat',
      phone: '912 34 567',
      street: 'Ovre Fjord gate 4',
      postalCode: '9901',
      city: 'Kvitelv',
    },
  ]);
  assert.equal(result.status, 'inconsistent');
  assert.equal(result.fields.name, 'consistent');
  assert.equal(result.fields.phone, 'inconsistent');
  assert.equal(result.fields.address, 'consistent');
  assert.deepEqual(result.mismatches, [{
    field: 'phone',
    source: 'directory:kvitelv-katalog',
    expected: '+4722334455',
    found: '+4791234567',
  }]);
});

test('spelling variants of the same number and address are consistent', () => {
  const result = compareNap([
    { source: 'site', ...BANK, phone: '22 33 44 55', street: 'Ovre Fjord gate 4' },
    BANK,
    {
      source: 'gbp',
      name: 'Aegir Baat',
      phone: '004722334455',
      street: 'Øvre Fjord gt. 4',
      postalCode: '9901',
      city: 'Kvitelv',
    },
  ]);
  assert.equal(result.status, 'consistent');
  assert.deepEqual(result.fields, { name: 'consistent', phone: 'consistent', address: 'consistent' });
  assert.deepEqual(result.mismatches, []);
});

test('fewer than two sources is insufficient', () => {
  const result = compareNap([BANK]);
  assert.equal(result.status, 'insufficient');
  assert.deepEqual(result.mismatches, []);
  assert.deepEqual(result.fields, { name: 'insufficient', phone: 'insufficient', address: 'insufficient' });
  assert.equal(compareNap([]).status, 'insufficient');
});

test('a local business inside @graph is found, and a plain page is not', () => {
  const found = extractNapFromJsonLd({
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'WebSite', name: 'Ignore', url: 'https://fjordbrygg.example.invalid/' },
      {
        '@type': ['https://schema.org/Restaurant', 'FoodEstablishment'],
        name: 'Fjordbrygg\u0000 AS',
        telephone: '(+47) 22 33 44 55',
        address: {
          '@type': 'PostalAddress',
          streetAddress: 'Fjordgata 4',
          postalCode: '9901',
          addressLocality: 'Kvitelv',
        },
      },
    ],
  });
  assert.deepEqual(found, {
    name: 'Fjordbrygg AS',
    phone: '(+47) 22 33 44 55',
    street: 'Fjordgata 4',
    postalCode: '9901',
    city: 'Kvitelv',
  });
  assert.equal(extractNapFromJsonLd({ '@type': 'WebSite', name: 'Ignore' }), null);
  const store = extractNapFromJsonLd({
    '@type': 'WebPage',
    mainEntity: {
      '@type': 'https://schema.org/ClothingStore',
      name: { '@value': 'Nordkles' },
      telephone: '22 33 44 66',
      address: { streetAddress: 'Kai 1', postalCode: '9902', addressLocality: 'Nordvik' },
    },
  });
  assert.equal(store.name, 'Nordkles');
  assert.equal(store.city, 'Nordvik');
  assert.equal(store.phone, '22 33 44 66');
});

test('copied listing text is capped and has no control characters', () => {
  const name = `Æ\u0001${'F'.repeat(400)}`;
  const found = extractNapFromJsonLd({ '@type': 'Store', name, telephone: '1', address: { streetAddress: name } });
  assert.equal(found.name.length, 200);
  assert.equal(found.street.length, 200);
  assert.equal(/[\u0000-\u001f\u007f]/.test(found.name), false);
  assert.equal(found.name.startsWith('ÆF'), true);
});

test('an online-only business gets the Merchant Center checklist', () => {
  const online = localPackEligibility({
    scope: 'online-store',
    hasPublicAddress: false,
    serviceAreas: [],
    isOnlineStore: true,
  });
  assert.equal(online.eligible, false);
  assert.equal(online.reason, 'not-eligible-online-only');
  assert.ok(online.checklist.length >= 5);
  const text = online.checklist.join('\n').toLowerCase();
  assert.match(text, /feed/);
  assert.match(text, /frakt/);
  assert.match(text, /retur/);
  assert.match(text, /mva/);
  assert.match(text, /nettsted/);
  for (const line of online.checklist) {
    assert.equal(typeof line, 'string');
    assert.ok(line.length > 0 && line.length < 120, line);
  }
  const national = localPackEligibility({
    scope: 'national',
    hasPublicAddress: false,
    serviceAreas: ['Kvitelv'],
    isOnlineStore: false,
  });
  assert.equal(national.reason, 'not-eligible-online-only');
  assert.deepEqual(national.checklist, online.checklist);
});

test('a local or regional business with a place or a service area is eligible', () => {
  const local = localPackEligibility({
    scope: 'local',
    hasPublicAddress: true,
    serviceAreas: [],
    isOnlineStore: false,
  });
  assert.equal(local.eligible, true);
  assert.equal(local.reason, 'public-address');
  assert.deepEqual(local.checklist, []);
  const regional = localPackEligibility({
    scope: 'regional',
    hasPublicAddress: false,
    serviceAreas: ['Kvitelv'],
    isOnlineStore: false,
  });
  assert.equal(regional.eligible, true);
  assert.equal(regional.reason, 'service-area');
  const bare = localPackEligibility({ scope: 'local', hasPublicAddress: false, serviceAreas: [], isOnlineStore: false });
  assert.equal(bare.eligible, false);
  assert.equal(bare.reason, 'not-eligible-no-location');
  assert.deepEqual(bare.checklist, []);
});

test('review links encode a safe place id and reject an empty or unsafe one', () => {
  assert.equal(
    reviewLink('ChIJsyntheticNapAudit0001'),
    'https://search.google.com/local/writereview?placeid=ChIJsyntheticNapAudit0001',
  );
  assert.equal(reviewLink(''), null);
  assert.equal(reviewLink('   '), null);
  assert.equal(reviewLink('bad id'), null);
  assert.equal(reviewLink('javascript:alert(1)'), null);
  assert.equal(reviewLink('a\nb'), null);
  assert.equal(reviewLink(null), null);
});

test('a 2 MB hostile string finishes quickly and the result is deterministic', () => {
  const hostile = `Å.gt. \u0000ø/æ AS!`.repeat(Math.ceil((2 * 1024 * 1024) / 12));
  assert.ok(hostile.length >= 2 * 1024 * 1024);
  const started = Date.now();
  const once = {
    name: normalizeName(hostile),
    address: normalizeAddress(hostile),
    phone: normalizePhoneE164(hostile),
    nap: extractNapFromJsonLd(hostile),
    link: reviewLink(hostile),
    eligibility: localPackEligibility({ scope: 'local', hasPublicAddress: false, serviceAreas: [], isOnlineStore: false }),
    compare: compareNap([
      { source: 'bank', name: hostile, phone: hostile, street: hostile, postalCode: '9901', city: 'Kvitelv' },
      { source: 'site', name: 'Ægir Båt ENK', phone: '22 33 44 55', street: 'Øvre Fjordgt. 4', postalCode: '9901', city: 'Kvitelv' },
    ]),
  };
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `took ${elapsed}ms`);
  assert.equal(once.phone, null);
  assert.equal(once.nap, null);
  assert.equal(once.link, null);
  assert.ok(once.name.length <= 200);
  assert.equal(/[\u0000-\u001f\u007f]/.test(once.name), false);
  const twice = {
    name: normalizeName(hostile),
    address: normalizeAddress(hostile),
    phone: normalizePhoneE164(hostile),
    nap: extractNapFromJsonLd(hostile),
    link: reviewLink(hostile),
    eligibility: localPackEligibility({ scope: 'local', hasPublicAddress: false, serviceAreas: [], isOnlineStore: false }),
    compare: compareNap([
      { source: 'bank', name: hostile, phone: hostile, street: hostile, postalCode: '9901', city: 'Kvitelv' },
      { source: 'site', name: 'Ægir Båt ENK', phone: '22 33 44 55', street: 'Øvre Fjordgt. 4', postalCode: '9901', city: 'Kvitelv' },
    ]),
  };
  assert.deepEqual(twice, once);
  const cycle = { '@type': 'WebPage' };
  cycle.mainEntity = cycle;
  assert.equal(extractNapFromJsonLd(cycle), null);
});
