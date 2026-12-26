// Name, address and phone comparison for local listings (lib/seo-ops/nap-audit.js).
// Synthetic business only. Every phone number and postal code in this file is invented. No network.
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

// Invented subscriber numbers and postal codes, not a real listing.
const BANK = {
  source: 'bank',
  name: 'Ægir Båt ENK',
  phone: '+47 99 91 10 01',
  street: 'Øvre Fjord gt. 4',
  postalCode: '9999',
  city: 'Kvitelv',
};

test('Norwegian numbers in common spellings become E.164, and bad ones do not', () => {
  assert.equal(normalizePhoneE164('+47 99 91 10 01'), '+4799911001');
  assert.equal(normalizePhoneE164('0047 99911001'), '+4799911001');
  assert.equal(normalizePhoneE164('99 91 10 01'), '+4799911001');
  assert.equal(normalizePhoneE164('(+47) 99 88 77 66'), '+4799887766');
  assert.equal(normalizePhoneE164('+46 70 000 00 01'), '+46700000001');
  assert.equal(normalizePhoneE164(''), null);
  assert.equal(normalizePhoneE164('ikke et nummer'), null);
  assert.equal(normalizePhoneE164('+47 1234567'), null);
  assert.equal(normalizePhoneE164('+47 99 91 10 01 6'), null);
  assert.equal(normalizePhoneE164('1234567'), null);
  assert.equal(normalizePhoneE164('99911001', 'SE'), null);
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
      phone: '99 88 77 66',
      street: 'Ovre Fjord gate 4',
      postalCode: '9999',
      city: 'Kvitelv',
    },
  ]);
  assert.equal(result.status, 'inconsistent');
  assert.equal(result.fields.name, 'consistent');
  assert.equal(result.fields.phone, 'inconsistent');
  assert.equal(result.fields.address, 'consistent');
  assert.equal(result.fields.postalCode, 'consistent');
  assert.deepEqual(result.mismatches, [{
    field: 'phone',
    source: 'directory:kvitelv-katalog',
    expected: '+4799911001',
    found: '+4799887766',
  }]);
});

test('spelling variants of the same number and address are consistent', () => {
  const result = compareNap([
    { source: 'site', ...BANK, phone: '99 91 10 01', street: 'Ovre Fjord gate 4' },
    BANK,
    {
      source: 'gbp',
      name: 'Aegir Baat',
      phone: '004799911001',
      street: 'Øvre Fjord gt. 4',
      postalCode: '9999',
      city: 'Kvitelv',
    },
  ]);
  assert.equal(result.status, 'consistent');
  assert.deepEqual(result.fields, { name: 'consistent', phone: 'consistent', address: 'consistent', postalCode: 'consistent' });
  assert.deepEqual(result.mismatches, []);
});

test('fewer than two sources is insufficient', () => {
  const result = compareNap([BANK]);
  assert.equal(result.status, 'insufficient');
  assert.deepEqual(result.mismatches, []);
  assert.deepEqual(result.fields, { name: 'insufficient', phone: 'insufficient', address: 'insufficient', postalCode: 'insufficient' });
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
        telephone: '(+47) 99 91 10 01',
        address: {
          '@type': 'PostalAddress',
          streetAddress: 'Fjordgata 4',
          postalCode: '9999',
          addressLocality: 'Kvitelv',
        },
      },
    ],
  });
  assert.deepEqual(found, {
    name: 'Fjordbrygg AS',
    phone: '(+47) 99 91 10 01',
    street: 'Fjordgata 4',
    postalCode: '9999',
    city: 'Kvitelv',
  });
  assert.equal(extractNapFromJsonLd({ '@type': 'WebSite', name: 'Ignore' }), null);
  const store = extractNapFromJsonLd({
    '@type': 'WebPage',
    mainEntity: {
      '@type': 'https://schema.org/ClothingStore',
      name: { '@value': 'Nordkles' },
      telephone: '11 22 33 44',
      address: { streetAddress: 'Kai 1', postalCode: '9998', addressLocality: 'Nordvik' },
    },
  });
  assert.equal(store.name, 'Nordkles');
  assert.equal(store.city, 'Nordvik');
  assert.equal(store.phone, '11 22 33 44');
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
      { source: 'bank', name: hostile, phone: hostile, street: hostile, postalCode: '9999', city: 'Kvitelv' },
      { source: 'site', name: 'Ægir Båt ENK', phone: '99 91 10 01', street: 'Øvre Fjordgt. 4', postalCode: '9999', city: 'Kvitelv' },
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
      { source: 'bank', name: hostile, phone: hostile, street: hostile, postalCode: '9999', city: 'Kvitelv' },
      { source: 'site', name: 'Ægir Båt ENK', phone: '99 91 10 01', street: 'Øvre Fjordgt. 4', postalCode: '9999', city: 'Kvitelv' },
    ]),
  };
  assert.deepEqual(twice, once);
  const cycle = { '@type': 'WebPage' };
  cycle.mainEntity = cycle;
  assert.equal(extractNapFromJsonLd(cycle), null);
});

test('street suffixes, oe spelling, unit letters and floor marks fold together', () => {
  const stem = normalizeAddress('Stor gata 5');
  assert.equal(stem, normalizeAddress('Storgata 5'));
  assert.equal(stem, normalizeAddress('Storgt. 5'));
  assert.equal(stem, normalizeAddress('Stor gaten 5'));
  assert.equal(stem, normalizeAddress('Stor gate 5'));
  assert.equal(normalizeAddress('Bjornveien 1'), normalizeAddress('Bjoernveien 1'));
  assert.equal(normalizeAddress('Bjornveien 1'), normalizeAddress('Bjørnveien 1'));
  assert.equal(normalizeAddress('Bjornveien 1'), normalizeAddress('Bjornvei 1'));
  assert.equal(normalizeAddress('Bjornveien 1'), normalizeAddress('Bjorn veg 1'));
  assert.equal(normalizeAddress('Bjornveien 1'), normalizeAddress('Bjornvegen 1'));
  assert.equal(normalizeAddress('Bjornveien 1'), normalizeAddress('Bjorn vn. 1'));
  assert.equal(normalizeAddress('Torget pl. 3'), normalizeAddress('Torget plass 3'));
  assert.equal(normalizeAddress('Storgata 1 B'), normalizeAddress('Storgata 1B'));
  assert.equal(normalizeAddress('Storgata 1B 2. etg'), normalizeAddress('Storgt. 1 B'));
  assert.equal(normalizeAddress('Storgata 2. etg'), normalizeAddress('Storgata 2 etg'));
});

test('ans, da, sa and nuf drop off the end of a name the way as does', () => {
  assert.equal(normalizeName('Brygge ANS'), 'brygge');
  assert.equal(normalizeName('Brygge DA'), 'brygge');
  assert.equal(normalizeName('Brygge SA'), 'brygge');
  assert.equal(normalizeName('Brygge NUF'), 'brygge');
});

test('labels, extensions, a trunk zero and a bare 47 prefix still match one Norwegian number', () => {
  assert.equal(normalizePhoneE164('Tlf: 99 91 10 01'), '+4799911001');
  assert.equal(normalizePhoneE164('tel: 99 91 10 01'), '+4799911001');
  assert.equal(normalizePhoneE164('Telefon 99 91 10 01'), '+4799911001');
  assert.equal(normalizePhoneE164('99 91 10 01 ext 2'), '+4799911001');
  assert.equal(normalizePhoneE164('99 91 10 01 ekst. 12'), '+4799911001');
  assert.equal(normalizePhoneE164('+47 (0)99 91 10 01'), '+4799911001');
  assert.equal(normalizePhoneE164('47 99 91 10 01'), '+4799911001');
  assert.equal(normalizePhoneE164('12345678'), null);
  assert.equal(normalizePhoneE164('+47 12345678'), null);
});

test('a field with two numbers matches either, and an extension is not the second number', () => {
  const either = compareNap([
    BANK,
    {
      source: 'site',
      name: 'Aegir Baat',
      phone: '99 88 77 66 / 99 91 10 01',
      street: 'Ovre Fjord gate 4',
      postalCode: '9999',
      city: 'Kvitelv',
    },
  ]);
  assert.equal(either.status, 'consistent');
  assert.equal(either.fields.phone, 'consistent');
  const extension = compareNap([
    { source: 'bank', name: 'Fjordbrygg', phone: '99 91 10 01', street: 'Storgata 1', postalCode: '9999', city: 'Kvitelv' },
    { source: 'site', name: 'Fjordbrygg', phone: '99 91 10 01 ext 4', street: 'Storgata 1', postalCode: '9999', city: 'Kvitelv' },
  ]);
  assert.equal(extension.fields.phone, 'consistent');
  const country = compareNap([
    { source: 'bank', name: 'Fjordbrygg', phone: '+47 99 91 10 01', street: 'Storgata 1', postalCode: '9999', city: 'Kvitelv' },
    { source: 'site', name: 'Fjordbrygg', phone: '47 99 91 10 01', street: 'Storgata 1', postalCode: '9999', city: 'Kvitelv' },
  ]);
  assert.equal(country.fields.phone, 'consistent');
  const fake = compareNap([
    { source: 'bank', name: 'Fjordbrygg', phone: '12345678', street: 'Storgata 1', postalCode: '9999', city: 'Kvitelv' },
    { source: 'site', name: 'Fjordbrygg', phone: '12345678', street: 'Storgata 1', postalCode: '9999', city: 'Kvitelv' },
  ]);
  assert.equal(fake.fields.phone, 'insufficient');
});

test('postal codes are compared on their own after the country prefix and short numbers are padded', () => {
  const same = compareNap([
    { source: 'bank', name: 'Fjordbrygg', phone: '99 91 10 01', street: 'Storgata 5', postalCode: '150', city: 'Kvitelv' },
    { source: 'site', name: 'Fjordbrygg', phone: '99 91 10 01', street: 'Stor gata 5', postalCode: 'NO-0150', city: 'Kvitelv' },
    { source: 'gbp', name: 'Fjordbrygg', phone: '99 91 10 01', street: 'Storgt. 5', postalCode: 'N-150', city: 'Kvitelv' },
  ]);
  assert.equal(same.status, 'consistent');
  assert.equal(same.fields.address, 'consistent');
  assert.equal(same.fields.postalCode, 'consistent');
  const differ = compareNap([
    { source: 'bank', name: 'Fjordbrygg', phone: '99 91 10 01', street: 'Storgata 5', postalCode: '9999', city: 'Kvitelv' },
    { source: 'site', name: 'Fjordbrygg', phone: '99 91 10 01', street: 'Storgata 5', postalCode: '9998', city: 'Kvitelv' },
  ]);
  assert.equal(differ.fields.address, 'consistent');
  assert.equal(differ.fields.postalCode, 'inconsistent');
  assert.equal(differ.status, 'inconsistent');
  assert.deepEqual(differ.mismatches, [{
    field: 'postalCode',
    source: 'site',
    expected: '9999',
    found: '9998',
  }]);
});

test('a truth source with a blank field is insufficient for that field', () => {
  const result = compareNap([
    { source: 'bank', name: 'Fjordbrygg', phone: '', street: 'Storgata 1', postalCode: '', city: 'Kvitelv' },
    { source: 'site', name: 'Fjordbrygg', phone: '', street: 'Storgata 1', postalCode: '9999', city: 'Kvitelv' },
  ]);
  assert.equal(result.fields.name, 'consistent');
  assert.equal(result.fields.phone, 'insufficient');
  assert.equal(result.fields.address, 'consistent');
  assert.equal(result.fields.postalCode, 'insufficient');
  assert.equal(result.status, 'insufficient');
  assert.deepEqual(result.mismatches, []);
  const noBank = compareNap([
    { source: 'site', name: 'Fjordbrygg', phone: '99 91 10 01', street: 'Storgata 1', postalCode: '9999', city: 'Kvitelv' },
    { source: 'gbp', name: 'Other', phone: '99 91 10 01', street: 'Storgata 1', postalCode: '9999', city: 'Kvitelv' },
  ]);
  assert.equal(noBank.fields.name, 'inconsistent');
  assert.equal(noBank.mismatches[0].expected, 'fjordbrygg');
});

test('local business subtypes and an organization with a postal address are read', () => {
  const plumber = extractNapFromJsonLd({
    '@type': 'Plumber',
    name: 'Ror A',
    telephone: '55 66 77 88',
    address: { '@type': 'PostalAddress', streetAddress: 'Rorveien 2', postalCode: '9997', addressLocality: 'Kvitelv' },
  });
  assert.equal(plumber.name, 'Ror A');
  assert.equal(plumber.phone, '55 66 77 88');
  assert.equal(plumber.postalCode, '9997');
  const org = extractNapFromJsonLd({
    '@type': 'https://schema.org/Organization',
    name: 'Fjordlag',
    telephone: '12 12 12 12',
    address: { '@type': 'PostalAddress', streetAddress: 'Kaia 4', postalCode: '9993', addressLocality: 'Kvitelv' },
  });
  assert.equal(org.name, 'Fjordlag');
  assert.equal(org.street, 'Kaia 4');
  assert.equal(extractNapFromJsonLd({ '@type': 'Organization', name: 'No Address', telephone: '12 12 12 12' }), null);
  assert.equal(extractNapFromJsonLd({ '@type': 'LocalBusiness' }), null);
  assert.equal(extractNapFromJsonLd({ '@type': 'Restaurant', name: '', telephone: '', address: {} }), null);
});

test('a node with address and phone beats a name-only node, and a graph root beats an about list', () => {
  const fuller = extractNapFromJsonLd({
    '@graph': [
      { '@type': 'Plumber', name: 'Bare Name' },
      {
        '@type': 'Electrician',
        name: 'Full Trade',
        telephone: '55 66 77 88',
        address: { '@type': 'PostalAddress', streetAddress: 'Storgata 9', postalCode: '9997', addressLocality: 'Kvitelv' },
      },
    ],
  });
  assert.equal(fuller.name, 'Full Trade');
  const graph = extractNapFromJsonLd({
    '@graph': [
      {
        '@type': 'WebPage',
        about: {
          '@type': 'Dentist',
          name: 'About Dentist',
          telephone: '44 55 66 77',
          address: { '@type': 'PostalAddress', streetAddress: 'Aboutveien 1', postalCode: '9996', addressLocality: 'Kvitelv' },
        },
      },
      {
        '@type': 'Dentist',
        name: 'Graph Dentist',
        telephone: '33 44 55 66',
        address: { '@type': 'PostalAddress', streetAddress: 'Graphveien 2', postalCode: '9995', addressLocality: 'Kvitelv' },
      },
    ],
  });
  assert.equal(graph.name, 'Graph Dentist');
  const aboutWins = extractNapFromJsonLd({
    '@graph': [
      { '@type': 'Bakery', name: 'Name Only Bakery' },
      {
        '@type': 'WebPage',
        about: {
          '@type': 'Bakery',
          name: 'Full Bakery',
          telephone: '66 77 88 99',
          address: { '@type': 'PostalAddress', streetAddress: 'Bakeveien 3', postalCode: '9994', addressLocality: 'Kvitelv' },
        },
      },
    ],
  });
  // A full node directly under the about of a web page outranks a name-only root.
  assert.equal(aboutWins.name, 'Full Bakery');
});

const FULL_ADDRESS = { '@type': 'PostalAddress', streetAddress: 'Storgata 5', postalCode: '9999', addressLocality: 'Kvitelv' };

test('a hostile @type made of slashes is read in linear time', () => {
  const started = Date.now();
  const hostileTypes = ['/'.repeat(200000), `${'/'.repeat(200000)}x`, '/#:'.repeat(70000), ':'.repeat(200000)];
  for (const type of hostileTypes) {
    assert.equal(extractNapFromJsonLd({ '@type': type, name: 'A', telephone: '99 91 10 01', address: FULL_ADDRESS }), null);
    assert.equal(extractNapFromJsonLd({ '@type': [type, 'Plumber'], name: 'A' }).name, 'A');
  }
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 500, `took ${elapsed}ms`);
  assert.equal(extractNapFromJsonLd({ '@type': 'https://schema.org/Plumber//', name: 'Slashed' }).name, 'Slashed');
});

test('line breaks and tabs act as spaces', () => {
  assert.equal(normalizeAddress('Storgata 5\n0150 Oslo'), normalizeAddress('Storgata 5 0150 Oslo'));
  assert.equal(normalizeAddress('Storgata\t5\r\n'), normalizeAddress('Storgata 5'));
  assert.equal(normalizeName('Foo\nBar'), 'foo bar');
  assert.equal(normalizeName('Foo\u000b\u000cBar\tBaz'), 'foo bar baz');
  const found = extractNapFromJsonLd({ '@type': 'Store', name: 'Foo\nBar', telephone: '1', address: { streetAddress: 'Storgata 5\n0150 Oslo' } });
  assert.equal(found.name, 'Foo Bar');
  assert.equal(found.street, 'Storgata 5 0150 Oslo');
});

test('a slash inside a house number separates the numbers, and a slash between letters is dropped', () => {
  assert.equal(normalizeAddress('Storgata 5/7'), normalizeAddress('Storgata 5-7'));
  assert.equal(normalizeAddress('Storgata 5/7'), 'storgate 5 7');
  assert.equal(normalizeName('Fjord A/S'), normalizeName('Fjord AS'));
  assert.equal(normalizeName('Fjord A/S'), 'fjord');
});

test('a street name and a house number split at the letter and digit boundary', () => {
  const stem = normalizeAddress('Storgata 5');
  assert.equal(normalizeAddress('Storgt.5'), stem);
  assert.equal(normalizeAddress('Storgata5'), stem);
  assert.equal(normalizeAddress('Storgata 5B'), normalizeAddress('Storgata5B'));
  assert.equal(normalizeAddress('Storgata 5, 2. etasje'), normalizeAddress('Storgata 5'));
  assert.equal(normalizeAddress('Storgata 5 2 etasje'), normalizeAddress('Storgata 5'));
});

test('any leading label is skipped before a phone number', () => {
  assert.equal(normalizePhoneE164('Mobil: 91 23 45 67'), '+4791234567');
  assert.equal(normalizePhoneE164('Phone: +47 22 33 44 55'), '+4722334455');
  assert.equal(normalizePhoneE164('Tlf. nr: 22 33 44 55'), '+4722334455');
  assert.equal(normalizePhoneE164('T: 22 33 44 55'), '+4722334455');
  assert.equal(normalizePhoneE164('ikke et nummer'), null);
  assert.equal(normalizePhoneE164('Mobil: 12345678'), null);
  assert.equal(normalizePhoneE164('Ring oss 22 33 44 55'), null);
});

test('a trunk zero is dropped for +46 and +45, and a bare 00 prefix needs a real country code', () => {
  assert.equal(normalizePhoneE164('+46 (0)70 000 00 01'), '+46700000001');
  assert.equal(normalizePhoneE164('+46 070 000 00 01'), '+46700000001');
  assert.equal(normalizePhoneE164('+45 (0)22 33 44 55'), '+4522334455');
  assert.equal(normalizePhoneE164('0046 70 000 00 01'), '+46700000001');
  assert.equal(normalizePhoneE164('0022334455'), null);
  assert.equal(normalizePhoneE164('00 22 33 44 55'), null);
  assert.equal(normalizePhoneE164('0099911001'), null);
});

test('online store types are not local, and common local subtypes are', () => {
  for (const type of ['OnlineStore', 'OnlineBusiness', 'https://schema.org/OnlineStore']) {
    assert.equal(extractNapFromJsonLd({ '@type': type, name: 'Nettbutikk', telephone: '99 91 10 01', address: FULL_ADDRESS }), null, type);
  }
  for (const type of ['Attorney', 'Notary', 'TravelAgency', 'InsuranceAgency', 'BarberShop', 'DaySpa', 'NailSalon', 'Optician',
    'Pharmacy', 'VeterinaryCare', 'HealthClub', 'BarOrPub', 'Winery', 'Library', 'Dentist', 'Physician']) {
    const found = extractNapFromJsonLd({ '@type': type, name: 'Lokal', telephone: '99 91 10 01', address: FULL_ADDRESS });
    assert.equal(found && found.name, 'Lokal', type);
  }
});

test('a node nested under a related-entity key loses to a graph root', () => {
  const full = { telephone: '44 55 66 77', address: { '@type': 'PostalAddress', streetAddress: 'Annenveien 1', postalCode: '9996', addressLocality: 'Kvitelv' } };
  const rootAddressOnly = { '@type': 'LocalBusiness', name: 'Root Shop', address: FULL_ADDRESS };
  for (const key of ['itemReviewed', 'publisher', 'author', 'seller', 'member', 'review', 'provider']) {
    const found = extractNapFromJsonLd({
      '@graph': [
        { '@type': 'WebPage', [key]: { '@type': 'Plumber', name: 'Nested Rival', ...full } },
        rootAddressOnly,
      ],
    });
    assert.equal(found.name, 'Root Shop', key);
  }
  const deeper = extractNapFromJsonLd({
    '@graph': [
      { '@type': 'Review', itemReviewed: { '@type': 'Plumber', name: 'Nested Rival', ...full } },
      rootAddressOnly,
    ],
  });
  assert.equal(deeper.name, 'Root Shop');
});

test('Swedish and Danish street words fold to the same stem as the Norwegian ones', () => {
  assert.equal(normalizeAddress('Storgatan 5'), normalizeAddress('Storgata 5'));
  assert.equal(normalizeAddress('Storgade 5'), normalizeAddress('Storgata 5'));
  assert.equal(normalizeAddress('Storegade 5'), normalizeAddress('Storegata 5'));
  assert.equal(normalizeAddress('Kvitelvvägen 2'), normalizeAddress('Kvitelvveien 2'));
  assert.equal(normalizeAddress('Kvitelvvagen 2'), normalizeAddress('Kvitelvveien 2'));
  assert.equal(normalizeAddress('Kvitelvväg 2'), normalizeAddress('Kvitelvvei 2'));
  assert.equal(normalizeAddress('Kvitelvvej 2'), normalizeAddress('Kvitelvvei 2'));
  assert.equal(normalizeAddress('Torvplads 3'), normalizeAddress('Torvplass 3'));
});

test('a postal code followed by a place name is read as the code', () => {
  const same = compareNap([
    { source: 'bank', name: 'Fjordbrygg', phone: '99 91 10 01', street: 'Storgata 5', postalCode: '0150', city: 'Oslo' },
    { source: 'site', name: 'Fjordbrygg', phone: '99 91 10 01', street: 'Storgata 5', postalCode: '0150 Oslo', city: 'Oslo' },
  ]);
  assert.equal(same.fields.postalCode, 'consistent');
  assert.equal(same.status, 'consistent');
});

test('a public address keeps a local or regional shop eligible when it also sells online', () => {
  const shop = localPackEligibility({
    scope: 'local',
    hasPublicAddress: true,
    serviceAreas: [],
    isOnlineStore: true,
  });
  assert.equal(shop.eligible, true);
  assert.equal(shop.reason, 'public-address');
  assert.deepEqual(shop.checklist, []);
  const regional = localPackEligibility({
    scope: 'regional',
    hasPublicAddress: true,
    serviceAreas: [],
    isOnlineStore: true,
  });
  assert.equal(regional.eligible, true);
  assert.equal(regional.reason, 'public-address');
  const unknown = localPackEligibility({
    scope: '',
    hasPublicAddress: true,
    serviceAreas: [],
    isOnlineStore: true,
  });
  assert.equal(unknown.eligible, true);
  assert.equal(unknown.reason, 'public-address');
});

// ---- Address folding limits, graph demotion and phone labels ----

test('letter and digit runs of 100000 pairs fold in linear time', () => {
  for (const unit of ['a1', '1a', 'ö1']) {
    const hostile = unit.repeat(100000);
    const started = Date.now();
    const folded = normalizeAddress(hostile);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 200, `${unit} normalizeAddress took ${elapsed}ms`);
    assert.ok(folded.length <= 200);
    const cmpStarted = Date.now();
    const result = compareNap([
      { source: 'bank', name: 'Fjordbrygg', phone: '99 91 10 01', street: hostile, postalCode: hostile, city: 'Kvitelv' },
      { source: 'site', name: 'Fjordbrygg', phone: '99 91 10 01', street: hostile, postalCode: hostile, city: 'Kvitelv' },
    ]);
    const cmpElapsed = Date.now() - cmpStarted;
    assert.ok(cmpElapsed < 500, `${unit} compareNap took ${cmpElapsed}ms`);
    assert.ok(result && typeof result.status === 'string');
    const nameStarted = Date.now();
    normalizeName(hostile);
    normalizePhoneE164(hostile);
    assert.ok(Date.now() - nameStarted < 200);
  }
});

const PLUMBER_FULL = (name) => ({
  '@type': 'Plumber', name, telephone: '55 66 77 88', address: FULL_ADDRESS,
});

test('a graph nested inside a related entity stays demoted', () => {
  const found = extractNapFromJsonLd({
    '@graph': [
      { '@type': 'Article', about: { '@graph': [PLUMBER_FULL('InsideAboutGraph')] } },
      { '@type': 'Plumber', name: 'RootA' },
    ],
  });
  assert.equal(found.name, 'RootA');
  const alone = extractNapFromJsonLd({ '@type': 'Article', about: { '@graph': [PLUMBER_FULL('InsideAboutGraph')] } });
  assert.equal(alone, null);
});

test('location, mentions and other related keys never supply the site NAP', () => {
  const restaurant = { '@type': 'Restaurant', name: 'Venue Kitchen', telephone: '55 66 77 88', address: FULL_ADDRESS };
  assert.equal(extractNapFromJsonLd({ '@type': 'Event', name: 'Konsert', location: restaurant }), null);
  const keys = ['location', 'mentions', 'jobLocation', 'mainEntity', 'containedInPlace', 'containsPlace', 'subjectOf',
    'sponsor', 'funder', 'organizer', 'performer', 'offeredBy', 'areaServed', 'hiringOrganization'];
  for (const key of keys) {
    assert.equal(extractNapFromJsonLd({ '@type': 'Article', name: 'Tekst', [key]: restaurant }), null, key);
    const withRoot = extractNapFromJsonLd({
      '@graph': [{ '@type': 'Event', [key]: restaurant }, { '@type': 'Plumber', name: 'Real Root' }],
    });
    assert.equal(withRoot.name, 'Real Root', key);
  }
});

test('a full node one level under mainEntity or about of a web page beats a name-only root, but not a full root', () => {
  for (const key of ['mainEntity', 'about']) {
    const found = extractNapFromJsonLd({
      '@graph': [
        { '@type': 'LocalBusiness', name: 'Name Only Root' },
        { '@type': 'WebPage', [key]: PLUMBER_FULL('Page Entity') },
      ],
    });
    assert.equal(found.name, 'Page Entity', key);
    const fullRoot = extractNapFromJsonLd({
      '@graph': [
        { '@type': 'WebPage', [key]: PLUMBER_FULL('Page Entity') },
        PLUMBER_FULL('Full Root'),
      ],
    });
    assert.equal(fullRoot.name, 'Full Root', key);
    const deeper = extractNapFromJsonLd({
      '@graph': [
        { '@type': 'LocalBusiness', name: 'Name Only Root' },
        { '@type': 'WebPage', [key]: { '@type': 'Article', about: PLUMBER_FULL('Too Deep') } },
      ],
    });
    assert.equal(deeper.name, 'Name Only Root', key);
    const onArticle = extractNapFromJsonLd({
      '@graph': [
        { '@type': 'LocalBusiness', name: 'Name Only Root' },
        { '@type': 'Article', [key]: PLUMBER_FULL('Not A Page') },
      ],
    });
    assert.equal(onArticle.name, 'Name Only Root', key);
  }
  const alone = extractNapFromJsonLd({ '@type': 'WebPage', mainEntity: { '@type': 'Plumber', name: 'Only Entity', telephone: '55 66 77 88' } });
  assert.equal(alone.name, 'Only Entity');
});

test('fax, organization number, box, account and payment labels are not phones', () => {
  for (const label of ['Fax', 'Faks', 'Telefax', 'Org.nr', 'Orgnr', 'Org nr', 'Postboks', 'Konto', 'Kontonr', 'Bankgiro', 'Vipps']) {
    assert.equal(normalizePhoneE164(`${label}: 99 91 10 01`), null, label);
    assert.equal(normalizePhoneE164(`${label} 99 91 10 01`), null, label);
    assert.equal(normalizePhoneE164(`${label.toUpperCase()}. 99 91 10 01`), null, label);
    const result = compareNap([
      { source: 'bank', name: 'Fjordbrygg', phone: '99 91 10 01', street: 'Storgata 5', postalCode: '9999', city: 'Kvitelv' },
      { source: 'site', name: 'Fjordbrygg', phone: `${label}: 99 88 77 66`, street: 'Storgata 5', postalCode: '9999', city: 'Kvitelv' },
    ]);
    // The labelled number is skipped, so it is not compared as if it were the site phone.
    assert.notEqual(result.mismatches.find((m) => m.field === 'phone')?.found, '99887766', label);
  }
  assert.equal(normalizePhoneE164('Tlf: 22 00 00 01, Fax: 22 00 00 02'), '+4722000001');
  assert.equal(normalizePhoneE164('Mobil: 91 23 45 67'), '+4791234567');
  assert.equal(normalizePhoneE164('T: 22 33 44 55'), '+4722334455');
  assert.equal(normalizePhoneE164('Ring oss 22 33 44 55'), null);
});

test('a floor is dropped only as a whole phrase, and a lone letter after a number is not glued to it', () => {
  const stem = normalizeAddress('Storgata 5');
  assert.equal(normalizeAddress('Storgata 5, 2. etasje'), stem);
  assert.equal(normalizeAddress('Storgata 5 2 etg'), stem);
  assert.equal(normalizeAddress('Storgata 5 2nd floor'), stem);
  assert.equal(normalizeAddress('Storgata 5 3rd floor'), stem);
  assert.equal(normalizeAddress('Storgata 5 2etg'), stem);
  assert.equal(normalizeAddress('Storgata etasje'), 'storgate etasje');
  assert.equal(normalizeAddress('Storgata 5 i Oslo'), 'storgate 5 i oslo');
  assert.notEqual(normalizeAddress('Storgata 5 i Oslo'), normalizeAddress('Storgata 5I Oslo'));
  assert.equal(normalizeAddress('Storgata 1 B'), normalizeAddress('Storgata 1B'));
  assert.equal(normalizeAddress('Storgata 1 B 0150 Oslo'), normalizeAddress('Storgata 1B 0150 Oslo'));
});

test('a slash between letters is kept out only for single letters, otherwise it separates words', () => {
  assert.equal(normalizeAddress('Hansen/Olsen'), 'hansen olsen');
  assert.equal(normalizeName('Hansen/Olsen'), 'hansen olsen');
  assert.equal(normalizeName('Fjord A/S'), 'fjord');
  assert.equal(normalizeName('Fjord K/S Nord'), 'fjord ks nord');
  assert.equal(normalizeAddress('Storgata 5/7'), 'storgate 5 7');
});

test('any Online type in a type array makes the node non-local', () => {
  for (const type of [['OnlineStore', 'Store'], ['Store', 'OnlineStore'], ['LocalBusiness', 'OnlineBusiness'],
    ['Plumber', 'https://schema.org/OnlineStore'], ['OnlineStore', 'Organization']]) {
    assert.equal(extractNapFromJsonLd({ '@type': type, name: 'Nettbutikk', telephone: '99 91 10 01', address: FULL_ADDRESS }), null, JSON.stringify(type));
  }
  assert.equal(extractNapFromJsonLd({ '@type': ['Store', 'Plumber'], name: 'Fysisk', telephone: '99 91 10 01', address: FULL_ADDRESS }).name, 'Fysisk');
});

// ---- Floors, top-level rank, label separators and padding ----

test('a floor phrase is dropped only after a house number', () => {
  assert.equal(normalizeAddress('Storgata 5, Etasje 2'), normalizeAddress('Storgata 5'));
  assert.notEqual(normalizeAddress('Storgata 5, Etasje 2'), normalizeAddress('Storgata 2'));
  assert.equal(normalizeAddress('Storgata 12 etg'), 'storgate 12 etg');
  assert.equal(normalizeAddress('Storgata 2. etasje'), 'storgate 2 etasje');
  assert.equal(normalizeAddress('Gate 1 floor 2'), normalizeAddress('Gate 1'));
  assert.notEqual(normalizeAddress('Gate 1 floor 2'), normalizeAddress('Gate 2'));
  assert.equal(normalizeAddress('Storgata 5 2. etasje'), normalizeAddress('Storgata 5'));
  assert.equal(normalizeAddress('Storgata 5 2nd floor'), normalizeAddress('Storgata 5'));
  assert.equal(normalizeAddress('Storgata 5B etasje 3'), normalizeAddress('Storgata 5B'));
});

test('a full top-level root beats a page entity, and a related publisher is a last-resort fallback', () => {
  const full = (name) => ({ '@type': 'Plumber', name, telephone: '22 00 00 11', address: FULL_ADDRESS });
  const found = extractNapFromJsonLd([full('Top Root'), { '@type': 'WebPage', mainEntity: full('Page Entity') }]);
  assert.equal(found.name, 'Top Root');
  const org = { '@type': 'Organization', name: 'Yoast Org', telephone: '22 00 00 12', address: FULL_ADDRESS };
  for (const key of ['author', 'brand']) {
    assert.equal(extractNapFromJsonLd({ '@type': 'WebSite', [key]: org }), null, key);
  }
  for (const key of ['publisher', 'provider']) {
    const only = extractNapFromJsonLd({ '@type': 'WebSite', [key]: org });
    assert.equal(only && only.name, 'Yoast Org', key);
    const withRoot = extractNapFromJsonLd({ '@graph': [{ '@type': 'WebSite', [key]: org }, { '@type': 'Plumber', name: 'Name Root' }] });
    assert.equal(withRoot.name, 'Name Root', key);
  }
  const partial = extractNapFromJsonLd({ '@type': 'WebSite', publisher: { '@type': 'Organization', name: 'Half', address: FULL_ADDRESS } });
  assert.equal(partial, null);
  assert.equal(extractNapFromJsonLd({ '@type': 'Event', location: org }), null);
});

test('a denied phone label skips to the next separator, and its variants are caught', () => {
  assert.equal(normalizePhoneE164('Fax 22 00 00 02, Tlf 22 00 00 01'), '+4722000001');
  assert.equal(normalizePhoneE164('Faks 22 00 00 02 / Tlf 22 00 00 01'), '+4722000001');
  assert.equal(normalizePhoneE164('Fax/Tlf 22 00 00 01'), '+4722000001');
  assert.equal(normalizePhoneE164('Fax: 22 00 00 02; Mobil: 22 00 00 01'), '+4722000001');
  assert.equal(normalizePhoneE164('Fax 22 00 00 02\nTlf 22 00 00 01'), '+4722000001');
  for (const label of ['Faksnr', 'Faxnummer', 'Telefaks', 'Organisasjonsnummer', 'Kontonummer', 'Vippsnr', 'F']) {
    assert.equal(normalizePhoneE164(`${label}: 22 00 00 01`), null, label);
  }
  const truth = { source: 'bank', name: 'Fjordbrygg', phone: '22 00 00 01', street: 'Storgata 5', postalCode: '9999', city: 'Kvitelv' };
  for (const phone of ['Faks 22000001 / Tlf 22000001', 'Fax/Tlf 22000001']) {
    const ok = compareNap([truth, { ...truth, source: 'site', phone }]);
    assert.equal(ok.fields.phone, 'consistent', phone);
  }
  const bad = compareNap([truth, { ...truth, source: 'site', phone: 'Faksnr 22000001' }]);
  assert.notEqual(bad.fields.phone, 'consistent');
});

test('a padded name is not lost to the raw input cap', () => {
  assert.equal(normalizeName(`${' '.repeat(5000)}Fjordbrygg`), 'fjordbrygg');
  assert.equal(normalizeName(`${'\u0000'.repeat(5000)}Fjordbrygg`), 'fjordbrygg');
  assert.equal(normalizeName(`Fjord${' \t'.repeat(5000)}brygg`), 'fjord brygg');
  assert.equal(normalizeAddress(`${'\n'.repeat(5000)}Storgata 5`), 'storgate 5');
});

// ---- Whole-word phone labels, top-level rank and padding ----

test('only whole fax, registry and account words deny a phone label', () => {
  for (const label of ['Kontor', 'Kontortlf', 'Konsernkontor', 'Orgel']) {
    assert.equal(normalizePhoneE164(`${label}: 22 00 00 01`), '+4722000001', label);
    assert.equal(normalizePhoneE164(`${label} 22 00 00 01`), null, `${label} without a colon is not a label`);
  }
  for (const label of ['Konto', 'Kontonr', 'Kontonummer', 'Org', 'Orgnr', 'Org.nr', 'Orgnummer', 'Organisasjonsnummer', 'Fax', 'Faks',
    'Faxnr', 'Faksnr', 'Faxnummer', 'Faksnummer', 'Telefax', 'Telefaks', 'Postboks', 'Bankgiro', 'Vipps', 'Vippsnr', 'Vippsnummer', 'F']) {
    assert.equal(normalizePhoneE164(`${label}: 22 00 00 01`), null, label);
  }
});

test('a fax value on the next line or after a separator is not the phone', () => {
  assert.equal(normalizePhoneE164('Fax\n22 00 00 02'), null);
  assert.equal(normalizePhoneE164('Fax / 22 00 00 02'), null);
  assert.equal(normalizePhoneE164('Fax:\n+47 22 00 00 02'), null);
  assert.equal(normalizePhoneE164('Fax\n22 00 00 02\nTlf 22 00 00 01'), '+4722000001');
  assert.equal(normalizePhoneE164('Fax 22 00 00 02 og Tlf 22 00 00 01'), '+4722000001');
  assert.equal(normalizePhoneE164('Fax/Tlf 22 00 00 01'), '+4722000001');
  const truth = { source: 'bank', name: 'Fjordbrygg', phone: '22 00 00 01', street: 'Storgata 5', postalCode: '9999', city: 'Kvitelv' };
  assert.notEqual(compareNap([truth, { ...truth, source: 'site', phone: 'Fax\n22 00 00 01' }]).fields.phone, 'consistent');
});

test('the top-level rank applies only to a real top-level root', () => {
  const full = (name) => ({ '@type': 'Plumber', name, telephone: '22 00 00 11', address: FULL_ADDRESS });
  const own = extractNapFromJsonLd([
    { '@type': 'WebPage', mainEntity: full('Own') },
    { '@type': 'Product', vendor: full('Other') },
  ]);
  assert.equal(own.name, 'Own');
  for (const key of ['vendor', 'franchisor', 'branchOf', 'availableAtOrFrom']) {
    const found = extractNapFromJsonLd({ '@graph': [{ '@type': 'Plumber', name: 'RootName', [key]: full('Nested') }] });
    assert.equal(found.name, 'RootName', key);
  }
  // A full top-level root beats a name-only graph root, but not a full or an address-only one.
  const nameOnly = { '@graph': [{ '@type': 'Plumber', name: 'Graph Name Only' }] };
  assert.equal(extractNapFromJsonLd([full('Top Full'), nameOnly]).name, 'Top Full');
  const addressOnly = { '@graph': [{ '@type': 'Plumber', name: 'Graph Address', address: FULL_ADDRESS }] };
  assert.equal(extractNapFromJsonLd([full('Top Full'), addressOnly]).name, 'Graph Address');
  const graphFull = { '@graph': [full('Graph Full')] };
  assert.equal(extractNapFromJsonLd([full('Top Full'), graphFull]).name, 'Graph Full');
  assert.equal(extractNapFromJsonLd([[full('Nested Array Full')], nameOnly]).name, 'Graph Name Only');
});

test('only publisher and provider are the last-resort fallback', () => {
  const org = { '@type': 'Organization', name: 'Fallback Org', telephone: '22 00 00 12', address: FULL_ADDRESS };
  for (const key of ['publisher', 'provider']) {
    assert.equal(extractNapFromJsonLd({ '@type': 'WebSite', [key]: org }).name, 'Fallback Org', key);
  }
  for (const key of ['author', 'brand', 'sponsor']) {
    assert.equal(extractNapFromJsonLd({ '@type': 'WebSite', [key]: org }), null, key);
  }
  assert.equal(extractNapFromJsonLd({ '@type': 'Review', author: org }), null);
});

test('zero-width, combining and punctuation padding does not hide the name', () => {
  assert.equal(normalizeName(`${'\u200b'.repeat(5000)}Fjordbrygg`), 'fjordbrygg');
  assert.equal(normalizeName(`${'\u0301'.repeat(5000)}Fjordbrygg`), 'fjordbrygg');
  assert.equal(normalizeName(`${'\u0301 '.repeat(5000)}Fjordbrygg`), 'fjordbrygg');
  assert.equal(normalizeName(`${'!?-*'.repeat(2000)}Fjordbrygg`), 'fjordbrygg');
  assert.equal(normalizeName(`${'. , '.repeat(3000)}Fjordbrygg`), 'fjordbrygg');
  assert.equal(normalizeName(`Fjord${'\u00ad'.repeat(5000)}brygg`), 'fjordbrygg');
  assert.equal(normalizeName(`${'x'.repeat(3000)}`).length, 200);
  assert.equal(normalizeName(`${'ba\u030at '.repeat(10)}${' '.repeat(3000)}`), normalizeName('båt '.repeat(10)));
});

// ---- Denied label words, joined numbers, padding combinations, related keys and throwing input ----

test('every fax, registry, box, account and payment label spelling denies its number', () => {
  const labels = [
    'Telefaksnummer', 'Telefaxnummer', 'Organisasjonsnr', 'Organisasjonsnummer', 'Postboksnr', 'Postboksnummer',
    'Bankgironr', 'Faxnumber', 'Faxno', 'Orgno', 'Orgnumber', 'Telefaxno', 'Fakse', 'Faxline', 'Faksnr', 'Kontonr',
    'Vippsnummer', 'Telefaxnr',
  ];
  for (const label of labels) {
    for (const sep of [': ', '. ', ' - ', ' ']) {
      assert.equal(normalizePhoneE164(`${label}${sep}22 00 00 02`), null, `${label}${sep}`);
    }
  }
  for (const label of ['Kontor', 'Konsernkontor', 'Orgel', 'Kontortlf']) {
    assert.equal(normalizePhoneE164(`${label}: 22 00 00 01`), '+4722000001', label);
  }
});

test('a number joined to a denied value by og or eller is skipped too', () => {
  assert.equal(normalizePhoneE164('Fax 22 00 00 02 og 22 00 00 03'), null);
  assert.equal(normalizePhoneE164('Fax 22 00 00 02 eller 22 00 00 03'), null);
  assert.equal(normalizePhoneE164('Fax: 22 00 00 02 og Tlf 22 00 00 01'), '+4722000001');
  assert.equal(normalizePhoneE164('Fax: 22 00 00 02 eller Tlf: 22 00 00 01'), '+4722000001');
});

test('padding made of mixed marks, spacing marks and invisible fillers does not hide the name', () => {
  const pads = {
    spacingMark: '\u0903',
    enclosingMark: '\u20dd',
    mixedMarks: '\u0903\u0301',
    zeroWidthMarkSpaceDot: '\u200b\u0301 .',
    hangulFiller: '\u3164',
    hangulFillerPair: '\u115f\u1160',
    halfwidthFiller: '\uffa0',
    brailleBlank: '\u2800',
  };
  for (const [label, pad] of Object.entries(pads)) {
    assert.equal(normalizeName(`${pad.repeat(5000)}Fjordbrygg`), 'fjordbrygg', label);
  }
  assert.equal(normalizeName(`${'\u3164'.repeat(5000)}Fjord${'\u3164'.repeat(5000)}brygg`).startsWith('fjord'), true);
  // One mark on a letter is kept, so a decomposed letter still folds.
  assert.equal(normalizeName(`${' '.repeat(3000)}A\u030arne`), normalizeName('\u00c5rne'));
});

test('a vendor, franchisor, branch parent or availability place is a related entity', () => {
  const full = { '@type': 'Plumber', name: 'Other Shop', telephone: '22 00 00 21', address: FULL_ADDRESS };
  const own = { '@type': 'Plumber', name: 'Own Name' };
  for (const key of ['vendor', 'franchisor', 'branchOf', 'availableAtOrFrom']) {
    const found = extractNapFromJsonLd([own, { '@type': 'Product', [key]: full }]);
    assert.equal(found && found.name, 'Own Name', key);
    assert.equal(extractNapFromJsonLd({ '@type': 'Product', [key]: full }), null, key);
  }
});

test('hostile objects never throw, they fail closed', () => {
  const boom = () => { throw new Error('boom'); };
  const full = { '@type': 'Plumber', name: 'Safe Name', telephone: '22 00 00 31', address: FULL_ADDRESS };
  const graphGetter = { '@type': 'WebSite' };
  Object.defineProperty(graphGetter, '@graph', { enumerable: true, get: boom });
  assert.doesNotThrow(() => extractNapFromJsonLd(graphGetter));
  assert.equal(extractNapFromJsonLd(graphGetter), null);
  const nameGetter = { '@type': 'Plumber', telephone: '22 00 00 32', address: FULL_ADDRESS };
  Object.defineProperty(nameGetter, 'name', { enumerable: true, get: boom });
  assert.doesNotThrow(() => extractNapFromJsonLd([nameGetter]));
  assert.equal(extractNapFromJsonLd([nameGetter, full]).name, 'Safe Name');
  const proxy = new Proxy({}, { get: boom, ownKeys: boom, getOwnPropertyDescriptor: boom, has: boom });
  assert.doesNotThrow(() => extractNapFromJsonLd(proxy));
  assert.equal(extractNapFromJsonLd([proxy]), null);
  assert.equal(extractNapFromJsonLd([proxy, full]).name, 'Safe Name');
  const row = { source: 'site' };
  Object.defineProperty(row, 'name', { enumerable: true, get: boom });
  const truth = { source: 'bank', name: 'Fjordbrygg', phone: '22 00 00 01', street: 'Storgata 5', postalCode: '9999', city: 'Kvitelv' };
  assert.doesNotThrow(() => compareNap([truth, row]));
  assert.equal(compareNap([truth, row]).status, 'insufficient');
  assert.doesNotThrow(() => compareNap(proxy));
  const input = {};
  Object.defineProperty(input, 'scope', { enumerable: true, get: boom });
  assert.doesNotThrow(() => localPackEligibility(input));
  assert.equal(localPackEligibility(input).eligible, false);
  assert.equal(localPackEligibility(proxy).eligible, false);
  const text = { toString: boom, valueOf: boom };
  assert.doesNotThrow(() => normalizeName(text));
  assert.doesNotThrow(() => normalizePhoneE164(text));
  assert.doesNotThrow(() => reviewLink(text));
});
