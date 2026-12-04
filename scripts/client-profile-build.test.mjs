// Profile block built from synthetic meetings, Kundedata and admin reviews.
// The fixture files are the expected field statuses, not the builder's input.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { validateJson } from '../packages/suite/core/llm/json.js';
import { assembleBrief, fitBriefSize } from '../lib/delivery-brief/assemble.js';
import { deliveryBriefSchema } from '../lib/delivery-brief/facts-contract.js';
import { buildProfile, phoneDigitsKey, profileValueHash, speakerRole } from '../lib/delivery-brief/profile.js';
import { buildInternalProfile } from '../lib/internal-profile/index.js';
import { storedBytes } from '../lib/delivery-brief/store.js';

const schema = deliveryBriefSchema();
const profileSchema = { ...schema.$defs.profile, $defs: schema.$defs };
const fixtureDir = new URL('./fixtures/client-profile/', import.meta.url);

function fixture(name) {
  return JSON.parse(readFileSync(new URL(name, fixtureDir), 'utf8'));
}

function assertProfileValid(profile) {
  const check = validateJson(profile, profileSchema, { maxErrors: 8 });
  assert.equal(check.valid, true, JSON.stringify(check.errors));
}

const PHONE = '+4700000001';
const EMAIL = 'post@example.com';

function filledFacts({ phone = PHONE } = {}) {
  return {
    identity: { brandName: 'Fiktiv Firma', orgNumber: '000000000' },
    contact: {
      email: EMAIL,
      phone,
      address: 'Eksempelgata 1',
      town: 'Eksempelby',
      openingHours: 'Man–fre 9–16',
      onlineOnly: false,
    },
    language: 'no',
    socials: {
      instagram: 'https://instagram.com/fiktiv',
      facebook: 'https://facebook.com/fiktiv',
    },
    positioning: {
      businessWhat: 'Vi serverer fiktiv kaffe.',
      audience: 'Folk i nabolaget',
      toneOfVoice: 'Rolig',
    },
  };
}

function filledBank({ phone = PHONE, domain = 'fiktivkaffe.example' } = {}) {
  return {
    businessCard: { companyName: 'Fiktiv Firma', industry: 'Servering' },
    brandIdentity: { orgNumber: '000000000' },
    generalInfo: {
      companyEmail: EMAIL,
      companyPhone: phone,
      companyAddress: 'Eksempelgata 1',
      instagramUrl: 'https://instagram.com/fiktiv',
      facebookUrl: 'https://facebook.com/fiktiv',
      websiteLanguage: 'norsk',
    },
    websiteCreatorQuestions: {
      websiteDomain: domain,
      town: 'Eksempelby',
      toneOfVoice: 'Rolig',
      businessWhat: 'Vi serverer fiktiv kaffe.',
      targetAudience: 'Folk i nabolaget',
    },
    openingHours: { text: 'Man–fre 9–16' },
  };
}

function webFact(path, value, purpose = 'sales') {
  return {
    id: `f-${purpose}-${path.replace(/\W/g, '')}`,
    type: 'fact',
    path,
    value,
    quote: String(value),
    speaker: 'Kunde',
    meetingId: 'm1',
    purpose,
    confidence: 0.9,
    status: 'active',
    promptHash: 'abcdef1234567890',
  };
}

function baseDirectives() {
  return [
    { id: 'd-sec', kind: 'keep', target: { scope: 'section', route: '/', sectionKind: 'hero' }, ask: '', source: 'sales', speaker: 'client', quote: 'behold hero', promptHash: 'abcdef1234567890' },
    { id: 'd-page', kind: 'keep', target: { scope: 'page', route: '/' }, ask: 'Forside', source: 'sales', speaker: 'client', quote: 'forside', promptHash: 'abcdef1234567890' },
    { id: 'd-edit', kind: 'change', target: { scope: 'element', route: '/', area: 'hero' }, ask: 'Ny tekst', source: 'sales', speaker: 'client', quote: 'ny tekst', promptHash: 'abcdef1234567890' },
  ];
}

function navReview(extra = {}) {
  return {
    profile: {
      'website.routing.nav': { status: 'accepted', value: [{ label: 'Hjem', route: '/' }], by: 'fiktiv-anna' },
      ...extra,
    },
  };
}

function buildScenario({ items, facts, bank, domainSetup, outOfScope, reviews, extraDirectives = [] }) {
  return buildProfile({
    items,
    facts,
    directives: [...baseDirectives(), ...extraDirectives],
    outOfScope,
    client: { id: 'syn-scenario', domainSetup },
    sources: { bank, staff: [], promptHash: 'abcdef1234567890' },
    reviews,
  });
}

test('cafe, law firm and plumber scenarios match the fixture field statuses', () => {
  const cafe = buildScenario({
    items: [
      webFact('website.goal.category', 'visit'),
      webFact('website.goal.text', 'Finn oss'),
      webFact('website.goal.url', '/kontakt'),
    ],
    facts: filledFacts(),
    bank: filledBank(),
    domainSetup: { domain: 'fiktivkaffe.example', ownership: 'buy', status: '' },
    outOfScope: [],
    reviews: navReview({ 'website.domain.setup': { status: 'accepted', value: '', by: 'anna' } }),
  });
  assertProfileValid(cafe);
  assert.deepEqual(cafe.fieldStatus, fixture('cafe.json').profile.fieldStatus);

  const lawBank = filledBank({ phone: '+4700000006', domain: 'advokat.example' });
  lawBank.websiteCreatorQuestions.mainCtaText = 'Kontakt oss';
  const law = buildScenario({
    items: [
      webFact('website.goal.category', 'quote', 'workshop'),
      webFact('website.goal.category', 'contact', 'booker'),
      webFact('website.goal.text', 'Be om tilbud', 'workshop'),
      webFact('website.goal.url', '/kontakt', 'workshop'),
      webFact('contact.phone', '+4700000007', 'workshop'),
    ],
    facts: filledFacts({ phone: '+4700000006' }),
    bank: lawBank,
    domainSetup: { domain: 'advokat.example', ownership: 'owned', status: 'nameservers-submitted' },
    outOfScope: ['Klientportal'],
    reviews: navReview(),
    extraDirectives: [{ id: 'd-new', kind: 'add', target: { scope: 'page', route: '/priser', area: 'page:priser' }, ask: 'Priser', source: 'sales', speaker: 'client', quote: 'priser', promptHash: 'abcdef1234567890' }],
  });
  assertProfileValid(law);
  assert.deepEqual(law.fieldStatus, fixture('law-firm.json').profile.fieldStatus);
  const category = law.openQuestions.find((row) => row.path === 'website.goal.category');
  assert.equal(category.winner, 'workshop');
  assert.equal(category.candidates[0].value, 'quote');
  assert.equal(law.business.phone.ref, 'facts.contact.phone');

  const plumber = buildScenario({
    items: [
      webFact('website.goal.text', 'Ring oss'),
      webFact('website.goal.url', 'tel:+4700000002'),
    ],
    facts: filledFacts({ phone: '+4700000002' }),
    bank: filledBank({ phone: '+4700000002', domain: 'ror.example' }),
    domainSetup: { domain: 'ror.example', ownership: 'owned', status: 'nameservers-submitted' },
    outOfScope: ['Nettbutikk'],
    reviews: navReview({ 'website.goal.category': { status: 'accepted', value: 'call', by: 'fiktiv-anna' } }),
    extraDirectives: [{ id: 'd-new', kind: 'add', target: { scope: 'page', route: '/akutt', area: 'page:akutt' }, ask: 'Akutt', source: 'sales', speaker: 'client', quote: 'akutt', promptHash: 'abcdef1234567890' }],
  });
  assertProfileValid(plumber);
  assert.deepEqual(plumber.fieldStatus, fixture('plumber.json').profile.fieldStatus);
  assert.equal(plumber.setBy['website.goal.category'], 'admin:fiktiv-anna');
  assert.equal(plumber.openQuestions.some((row) => row.path === 'website.goal.category'), false);
});

function listFact(path, value, purpose, extra = {}) {
  return {
    ...webFact(path, value, purpose),
    meetingId: `m-${purpose}`,
    startedAt: purpose === 'workshop' ? '2026-09-15T10:00:00.000Z' : '2026-09-08T10:00:00.000Z',
    ...extra,
  };
}

test('out of scope is the stable union of project texts and active facts', () => {
  const profile = buildProfile({
    items: [
      listFact('website.outOfScope', 'nettbutikk', 'sales', { ordinal: 0 }),
      listFact('website.outOfScope', 'Kundeportal', 'workshop', { ordinal: 1 }),
      listFact('website.outOfScope', 'Gammel portal', 'demo', { status: 'superseded', ordinal: 2 }),
    ],
    directives: baseDirectives(),
    outOfScope: ['Nettbutikk', 'App'],
    sources: { promptHash: 'abcdef1234567890' },
  });
  assert.deepEqual(profile.website.outOfScope, ['Nettbutikk', 'App', 'Kundeportal']);
  assert.equal(profile.fieldStatus['website.outOfScope'], 'filled');
  assert.equal(profile.factSources['website.outOfScope'].quoteVerified, true);
  assert.equal(profile.factSources['website.outOfScope'].purpose, 'workshop');
  assertProfileValid(profile);
});

test('nav comes from the workshop in transcript order, a superseded list is skipped, and an admin review wins', () => {
  const items = [
    listFact('website.routing.nav', 'Butikk', 'sales', { route: '/butikk', confidence: 0.99, ordinal: 0 }),
    listFact('website.routing.nav', 'Tjenester', 'workshop', { route: '/tjenester', confidence: 0.95, ordinal: 2 }),
    listFact('website.routing.nav', 'Kontakt', 'workshop', { route: '/kontakt', parent: 'Mer', confidence: 0.4, ordinal: 1 }),
    listFact('website.routing.nav', 'Gammel', 'iteration', { route: '/gammel', status: 'superseded', confidence: 0.99, ordinal: 3 }),
  ];
  const open = buildProfile({ items, directives: baseDirectives(), sources: { promptHash: 'abcdef1234567890' } });
  assert.deepEqual(open.website.routing.nav, [
    { label: 'Kontakt', route: '/kontakt', parent: 'Mer' },
    { label: 'Tjenester', route: '/tjenester' },
  ]);
  assert.equal(open.fieldStatus['website.routing.nav'], 'filled');
  assert.equal(open.factSources['website.routing.nav'].purpose, 'workshop');
  assert.equal(open.factSources['website.routing.nav'].quoteVerified, true);
  assert.match(open.setBy['website.routing.nav'], /^ai:brief-workshop@/);
  assertProfileValid(open);

  const salesOnly = buildProfile({
    items: [
      listFact('website.routing.nav', 'Gammel', 'workshop', { route: '/gammel', status: 'superseded' }),
      listFact('website.routing.nav', 'Butikk', 'sales', { route: '/butikk' }),
    ],
    directives: baseDirectives(),
    sources: { promptHash: 'abcdef1234567890' },
  });
  assert.deepEqual(salesOnly.website.routing.nav, [{ label: 'Butikk', route: '/butikk' }]);

  const reviewed = buildProfile({
    items,
    directives: baseDirectives(),
    sources: { promptHash: 'abcdef1234567890' },
    reviews: navReview(),
  });
  assert.deepEqual(reviewed.website.routing.nav, [{ label: 'Hjem', route: '/' }]);
  assert.equal(reviewed.setBy['website.routing.nav'], 'admin:fiktiv-anna');
  assert.equal(reviewed.fieldStatus['website.routing.nav'], 'filled');
  assertProfileValid(reviewed);
});

test('workshop wins a category disagreement and an admin review closes it', () => {
  const items = [
    webFact('website.goal.category', 'quote', 'workshop'),
    webFact('website.goal.category', 'contact', 'sales'),
  ];
  const open = buildProfile({ items, sources: { promptHash: 'abcdef1234567890' } });
  assert.equal(open.fieldStatus['website.goal.category'], 'conflict');
  const question = open.openQuestions.find((row) => row.path === 'website.goal.category');
  assert.equal(question.winner, 'workshop');
  assert.deepEqual(question.candidates.map((row) => row.purpose), ['workshop', 'sales']);
  assert.equal(open.website.goal.category, 'quote');

  const closed = buildProfile({
    items,
    sources: { promptHash: 'abcdef1234567890' },
    reviews: { profile: { 'website.goal.category': { status: 'accepted', value: 'call', by: 'fiktiv-anna' } } },
  });
  assert.equal(closed.fieldStatus['website.goal.category'], 'filled');
  assert.equal(closed.setBy['website.goal.category'], 'admin:fiktiv-anna');
  assert.equal(closed.website.goal.category, 'call');
  assert.equal(closed.openQuestions.some((row) => row.path === 'website.goal.category'), false);
  assertProfileValid(closed);
});

test('Kundedata wins a meeting email and the disagreement stays a question', () => {
  const profile = buildProfile({
    items: [webFact('contact.email', 'annet@example.com', 'sales')],
    facts: { contact: { email: EMAIL } },
    sources: { bank: { generalInfo: { companyEmail: EMAIL } }, promptHash: 'abcdef1234567890' },
  });
  assert.equal(profile.fieldStatus['business.email'], 'conflict');
  assert.equal(profile.setBy['business.email'], 'client');
  assert.deepEqual(profile.business.email, { ref: 'facts.contact.email' });
  const question = profile.openQuestions.find((row) => row.path === 'business.email');
  assert.equal(question.winner, 'portal');
  assert.equal(question.candidates[0].kind, 'client');
  assert.equal(question.candidates.some((row) => row.value === 'annet@example.com'), true);
  assertProfileValid(profile);
});

test('a portal website goal disagrees with a meeting as a conflict, and a card seed does not', () => {
  const portal = buildProfile({
    items: [webFact('website.goal.text', 'Bestill time', 'booker')],
    sources: {
      bank: { websiteCreatorQuestions: { mainCtaText: 'Ring oss' } },
      promptHash: 'abcdef1234567890',
    },
  });
  assert.equal(portal.fieldStatus['website.goal.text'], 'conflict');
  assert.equal(portal.website.goal.text, 'Bestill time');
  assert.equal(portal.openQuestions.some((row) => row.path === 'website.goal.text'), true);
  assertProfileValid(portal);

  const card = buildProfile({
    items: [
      webFact('website.goal.text', 'Bestill time', 'booker'),
      { ...webFact('website.goal.text', 'Ring oss', 'sales'), kind: 'card', sourceKind: 'card', confidence: 0.3 },
    ],
    sources: { promptHash: 'abcdef1234567890' },
  });
  assert.equal(card.fieldStatus['website.goal.text'], 'filled');
  assert.equal(card.website.goal.text, 'Bestill time');
  assert.equal(card.openQuestions.some((row) => row.path === 'website.goal.text'), false);
});

test('domain names conflict when they differ and collapse when only the writing differs', () => {
  const conflict = buildProfile({
    client: { domainSetup: { domain: 'annen.example', ownership: 'buy', status: '' } },
    sources: { bank: { websiteCreatorQuestions: { websiteDomain: 'fiktiv.example' } } },
  });
  assert.equal(conflict.fieldStatus['website.domain.name'], 'conflict');
  assert.equal(conflict.website.domain.name, 'annen.example');
  assert.equal(conflict.openQuestions.some((row) => row.path === 'website.domain.name'), true);

  const bankOnly = buildProfile({
    sources: { bank: { websiteCreatorQuestions: { websiteDomain: 'fiktiv.example' } } },
  });
  assert.equal(bankOnly.fieldStatus['website.domain.name'], 'filled');
  assert.equal(bankOnly.website.domain.name, 'fiktiv.example');

  const openSetup = buildProfile({
    client: { domainSetup: { domain: 'fiktiv.example', ownership: 'owned', status: '' } },
  });
  assert.equal(openSetup.fieldStatus['website.domain.setup'], 'open');
  assert.equal(openSetup.website.domain?.setup, undefined);

  const confirmedSetup = buildProfile({
    client: { domainSetup: { domain: 'fiktiv.example', ownership: 'owned', status: '' } },
    reviews: { profile: { 'website.domain.setup': { status: 'accepted', value: '', by: 'anna' } } },
  });
  assert.equal(confirmedSetup.fieldStatus['website.domain.setup'], 'filled');
  assert.equal(confirmedSetup.website.domain.setup, '');
  assert.equal(confirmedSetup.setBy['website.domain.setup'], 'admin:anna');

  const same = buildProfile({
    client: { domainSetup: { domain: 'fiktiv.example', ownership: 'owned', status: '' } },
    sources: { bank: { websiteCreatorQuestions: { websiteDomain: 'WWW.Fiktiv.example' } } },
  });
  assert.equal(same.fieldStatus['website.domain.name'], 'filled');
  assert.equal(same.website.domain.name, 'fiktiv.example');
  assert.equal(same.openQuestions.some((row) => row.path === 'website.domain.name'), false);
  assertProfileValid(same);
});

function speakersOf(value, found = []) {
  if (Array.isArray(value)) {
    for (const item of value) speakersOf(item, found);
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (key === 'speaker') found.push(child);
      if (key === 'internal') found.push(`key:${key}`);
      speakersOf(child, found);
    }
  }
  return found;
}

test('address and socials use one ref per sub-fact, and language points at facts.language', () => {
  const profile = buildProfile({
    facts: filledFacts(),
    factSources: { language: { kind: 'client', status: 'client-confirmed' } },
    sources: { bank: filledBank(), promptHash: 'abcdef1234567890' },
  });
  assert.deepEqual(profile.business.address, {
    address: { ref: 'facts.contact.address' },
    town: { ref: 'facts.contact.town' },
  });
  assert.deepEqual(profile.business.socials, {
    instagram: { ref: 'facts.socials.instagram' },
    facebook: { ref: 'facts.socials.facebook' },
  });
  assert.deepEqual(profile.business.onlineOnly, { ref: 'facts.contact.onlineOnly' });
  assert.equal(profile.fieldStatus['business.onlineOnly'], 'filled');
  assert.deepEqual(profile.business.language, { ref: 'facts.language' });
  assert.deepEqual(profile.business.email, { ref: 'facts.contact.email' });
  assertProfileValid(profile);
});

function stringLeaves(value, found = []) {
  if (typeof value === 'string') found.push(value);
  else if (Array.isArray(value)) for (const item of value) stringLeaves(item, found);
  else if (value && typeof value === 'object') for (const child of Object.values(value)) stringLeaves(child, found);
  return found;
}

function keyNames(value, found = []) {
  if (Array.isArray(value)) for (const item of value) keyNames(item, found);
  else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      found.push(key);
      keyNames(child, found);
    }
  }
  return found;
}

test('the brief keeps internal card data and speaker names out', () => {
  const now = new Date('2026-12-04T00:00:00.000Z');
  const client = {
    id: 'syn-leak',
    contactPhone: '+4700000004',
    contactPerson: 'Mia Fiktiv',
    contactEmail: 'kort@example.com',
    clientEmail: 'eier@example.com',
    myphonerPhone: '+4700000008',
    contactPersons: [{ name: 'Kari Fiktiv', role: 'Vakt', phone: '+4700000009', email: 'kari.fiktiv@example.com' }],
    notes: 'Salgsnotat som aldri skal i briefen.',
    clientBrief: 'Klientbriefen skal heller ikke med.',
  };
  const sources = {
    meetings: [],
    parts: { meetings: [], plan: '', bank: '', gate: '', seo: '' },
    bank: {},
    media: [],
    seo: {},
    cmsSetup: null,
    changeRequests: [],
    projectDocument: null,
    staff: [{ name: 'Nils Utvikler', role: 'developer' }],
    promptHash: 'abcdef1234567890',
    offerHash: '',
  };
  const extraction = {
    items: [
      webFact('website.goal.category', 'visit'),
      { ...webFact('website.goal.text', 'Finn oss'), speaker: 'Mia Fiktiv' },
      { id: 'brand', type: 'fact', path: 'identity.brandName', value: 'Kafé', quote: 'kafeen', speaker: 'Mia Fiktiv', meetingId: 'm1', purpose: 'sales', confidence: 0.8, status: 'active', promptHash: 'abcdef1234567890' },
      { id: 'dir-hero', type: 'directive', kind: 'change', scope: 'section', area: 'hero', ask: 'bytt hero', quote: 'bytt hero', speaker: 'Nils Utvikler', purpose: 'workshop', meetingId: 'm1', confidence: 0.8, status: 'active' },
      { id: 'fu-client', type: 'followUp', who: 'Mia Fiktiv', text: 'Ring tilbake', quote: 'ring tilbake', meetingId: 'm1', confidence: 0.8, status: 'active' },
      { id: 'fu-dev', type: 'followUp', who: 'Nils Utvikler', text: 'Send utkast', quote: 'send utkast', meetingId: 'm1', confidence: 0.8, status: 'active' },
      { id: 'fu-empty', type: 'followUp', who: '', text: 'Avklar tid', quote: 'avklar tid', meetingId: 'm1', confidence: 0.8, status: 'active' },
    ],
  };
  const brief = assembleBrief({ client, sources, extraction, reviews: {}, now });
  const again = assembleBrief({ client, sources, extraction, reviews: {}, now });
  assert.equal(JSON.stringify(brief), JSON.stringify(again));
  const packed = JSON.stringify(brief);
  const internal = buildInternalProfile(client, { fields: {} });
  const leaves = stringLeaves(internal.internal).filter(Boolean);
  assert.ok(leaves.length >= 6, leaves.join('|'));
  for (const leaf of leaves) assert.equal(packed.includes(leaf), false, leaf);
  assert.equal(packed.includes(client.contactPerson), false);
  assert.equal(packed.includes('Nils Utvikler'), false);
  assert.equal(packed.includes('Klientbriefen skal heller ikke med'), false);
  assert.equal(packed.includes('kort@example.com'), false);
  assert.equal(packed.includes('eier@example.com'), false);
  assert.equal(keyNames(brief).includes('internalProfile'), false);
  assert.equal(brief.followUps.find((row) => row.id === 'fu-client').who, 'client');
  assert.equal(brief.followUps.find((row) => row.id === 'fu-dev').who, 'developer');
  assert.equal(brief.followUps.find((row) => row.id === 'fu-empty').who, 'unknown');
  const speakers = speakersOf(brief);
  assert.equal(speakers.includes('key:internal'), false);
  for (const speaker of speakers) assert.ok(['client', 'sales', 'developer', 'unknown'].includes(speaker), speaker);
  assert.equal(brief.facts.website, undefined);
  assert.equal(Object.keys(brief.factSources).some((key) => key.startsWith('website.') || key.startsWith('business.')), false);
  assert.equal(brief.profile.openQuestions.some((row) => String(row.path).startsWith('internal.')), false);
  assert.equal(brief.directives[0].speaker, 'developer');
  assert.equal(brief.factSources['identity.brandName'].speaker, 'client');
  for (const row of brief.followUps) assert.ok(['client', 'sales', 'developer', 'unknown'].includes(row.who), row.who);
  const check = validateJson(brief, schema, { maxErrors: 8 });
  assert.equal(check.valid, true, JSON.stringify(check.errors));
});

test('a call number only on the card stays out of the brief; Kundedata and an admin review may keep it', () => {
  const now = new Date('2026-12-04T00:00:00.000Z');
  const call = '+4700000099';
  const client = { id: 'syn-call', contactPhone: call, phone: call, myphonerPhone: call, contactEmail: 'kort@example.com', clientEmail: 'eier@example.com' };
  const sourcesFor = (bank = {}) => ({
    meetings: [],
    parts: { meetings: [], plan: '', bank: '', gate: '', seo: '' },
    bank,
    media: [],
    seo: {},
    cmsSetup: null,
    changeRequests: [],
    projectDocument: null,
    staff: [],
    promptHash: 'abcdef1234567890',
    offerHash: '',
  });
  const hidden = assembleBrief({
    client,
    sources: sourcesFor(),
    extraction: {
      items: [
        { id: 'booker-phone', type: 'fact', path: 'contact.phone', value: call, quote: 'ring oss', speaker: 'Kunde', meetingId: 'm1', purpose: 'booker', confidence: 0.9, status: 'active' },
        { id: 'sales-phone', type: 'fact', path: 'contact.phone', value: call, quote: 'samme nummer', speaker: 'Kunde', meetingId: 'm2', purpose: 'sales', confidence: 0.9, status: 'active' },
        { id: 'booker-mail', type: 'fact', path: 'contact.email', value: 'booker@example.com', quote: 'send epost', speaker: 'Kunde', meetingId: 'm1', purpose: 'booker', confidence: 0.9, status: 'active' },
      ],
    },
    reviews: {},
    now,
  });
  const packed = JSON.stringify(hidden);
  assert.equal(packed.includes(call), false);
  assert.equal(packed.includes('booker@example.com'), false);
  assert.equal(packed.includes('kort@example.com'), false);
  assert.equal(packed.includes('eier@example.com'), false);
  assert.equal(hidden.facts.contact.phone, '');
  assert.equal(hidden.facts.contact.email, '');
  assert.equal(hidden.profile.business.phone, undefined);

  const shown = assembleBrief({
    client,
    sources: sourcesFor({ generalInfo: { companyPhone: call } }),
    extraction: { items: [] },
    reviews: {},
    now,
  });
  assert.equal(shown.facts.contact.phone, call);
  assert.equal(shown.factSources['contact.phone'].kind, 'client');

  const reviewed = assembleBrief({
    client,
    sources: sourcesFor(),
    extraction: { items: [] },
    reviews: { facts: { 'contact.phone': { status: 'accepted', value: call, by: 'anna' } } },
    now,
  });
  assert.equal(reviewed.facts.contact.phone, call);
  assert.equal(reviewed.factSources['contact.phone'].kind, 'admin');

  for (const value of ['+47 000 00 123', '000 00 123', '0047 00000123']) {
    const formatted = assembleBrief({
      client: { id: 'syn-fmt', contactPhone: '+47 000 00 123', myphoner: { latestCallDestinationNumber: '0047 00000123' } },
      sources: sourcesFor(),
      extraction: { items: [{ id: 'fmt-phone', type: 'fact', path: 'contact.phone', value, quote: 'ring oss', speaker: 'Kunde', meetingId: 'm1', purpose: 'sales', confidence: 0.9, status: 'active' }] },
      reviews: {},
      now,
    });
    assert.equal(formatted.facts.contact.phone, '', value);
    assert.equal(JSON.stringify(formatted).includes(value), false, value);
    assert.equal(JSON.stringify(formatted).includes('00000123'), false, value);
  }
  const keyOnly = phoneDigitsKey('+47 000 00 999');
  const fromKey = assembleBrief({
    client: { id: 'syn-key', contactPhone: '+4700000001' },
    sources: { ...sourcesFor(), phoneBlockKeys: [keyOnly] },
    extraction: { items: [{ id: 'key-phone', type: 'fact', path: 'contact.phone', value: '004700000999', quote: 'annet nummer', speaker: 'Kunde', meetingId: 'm1', purpose: 'workshop', confidence: 0.9, status: 'active' }] },
    reviews: {},
    now,
  });
  assert.equal(JSON.stringify({ phoneBlockKeys: [keyOnly] }).includes('+47 000 00 999'), false);
  assert.equal(fromKey.facts.contact.phone, '');
  assert.equal(JSON.stringify(fromKey).includes('00000999'), false);
  const allowed = assembleBrief({
    client: { id: 'syn-key', contactPhone: '+47 000 00 999' },
    sources: sourcesFor({ generalInfo: { companyPhone: '000 00 999' } }),
    extraction: { items: [] },
    reviews: {},
    now,
  });
  assert.equal(allowed.facts.contact.phone, '000 00 999');
  assert.equal(allowed.factSources['contact.phone'].kind, 'client');
});

test('phones and emails agree by digits and case, and a rejected fact is not a candidate', () => {
  const same = buildProfile({
    items: [
      webFact('contact.phone', '+47 000 00 123', 'sales'),
      webFact('contact.phone', '0047 00000123', 'workshop'),
      webFact('contact.email', 'Post@Example.com', 'sales'),
    ],
    facts: { contact: { phone: '000 00 123', email: 'post@example.com' } },
    sources: { bank: { generalInfo: { companyPhone: '000 00 123', companyEmail: 'post@example.com' } }, promptHash: 'abcdef1234567890' },
  });
  assert.equal(same.fieldStatus['business.phone'], 'filled');
  assert.equal(same.fieldStatus['business.email'], 'filled');
  assert.equal(same.openQuestions.some((row) => row.path === 'business.phone' || row.path === 'business.email'), false);

  const goal = webFact('website.goal.category', 'call', 'workshop');
  const dropped = buildProfile({
    items: [goal],
    reviews: { facts: { [goal.id]: { status: 'rejected', by: 'anna' } } },
    sources: { promptHash: 'abcdef1234567890' },
  });
  assert.equal(dropped.fieldStatus['website.goal.category'], 'open');
  assert.equal(dropped.website.goal, undefined);
});

test('a value-less accept confirms the winner and an explicit empty setup is the only clear', () => {
  const confirmed = buildProfile({
    items: [
      webFact('website.goal.category', 'quote', 'workshop'),
      webFact('website.goal.category', 'contact', 'sales'),
    ],
    reviews: { profile: { 'website.goal.category': { status: 'accepted', by: 'anna', confirmedHash: profileValueHash('website.goal.category', 'quote') } } },
    sources: { promptHash: 'abcdef1234567890' },
  });
  assert.equal(confirmed.website.goal.category, 'quote');
  assert.equal(confirmed.fieldStatus['website.goal.category'], 'filled');
  assert.equal(confirmed.setBy['website.goal.category'], 'admin:anna');
  assert.equal(confirmed.openQuestions.some((row) => row.path === 'website.goal.category'), false);

  const kept = buildProfile({
    client: { domainSetup: { domain: 'fiktiv.example', ownership: 'owned', status: 'help-requested' } },
    reviews: { profile: { 'website.domain.setup': { status: 'accepted', by: 'anna', confirmedHash: profileValueHash('website.domain.setup', 'help-requested') } } },
  });
  assert.equal(kept.website.domain.setup, 'help-requested');
  assert.equal(kept.setBy['website.domain.setup'], 'admin:anna');
});

test('known names in meeting text become role words and a lone first name maps to one staff role', () => {
  assert.equal(speakerRole('Nils', [{ name: 'Nils Utvikler', role: 'developer' }]), 'developer');
  assert.equal(speakerRole('nils', [{ name: 'Nils Utvikler', role: 'developer' }]), 'developer');
  assert.equal(speakerRole('Nils', [{ name: 'Nils Utvikler', role: 'developer' }, { name: 'Nils Berg', role: 'sales' }]), 'unknown');
  assert.equal(speakerRole('Admin', [{ name: 'Admin Bruker', role: 'admin' }]), 'developer');
  assert.equal(speakerRole('Kari', [{ name: 'Nils Utvikler', role: 'developer' }]), 'client');

  const now = new Date('2026-12-04T00:00:00.000Z');
  const brief = assembleBrief({
    client: { id: 'syn-names', contactPerson: 'Mia Fiktiv', contactPhone: '+4700000001' },
    sources: {
      meetings: [],
      parts: { meetings: [] },
      bank: {},
      media: [],
      seo: {},
      cmsSetup: null,
      changeRequests: [],
      projectDocument: null,
      staff: [{ name: 'Nils Utvikler', role: 'developer' }, { name: 'Ada Selger', role: 'sales' }],
      promptHash: 'abcdef1234567890',
    },
    extraction: {
      items: [{
        id: 'dir-name',
        type: 'directive',
        kind: 'change',
        scope: 'section',
        area: 'hero',
        ask: 'Mia Fiktiv vil at Nils Utvikler endrer det',
        quote: 'Mia sa at Ada Selger ringer Pia Ukjent',
        speaker: 'Nils',
        purpose: 'workshop',
        meetingId: 'm1',
        confidence: 0.8,
        status: 'active',
      }],
    },
    reviews: {},
    now,
  });
  const packed = JSON.stringify(brief);
  assert.equal(packed.includes('Mia Fiktiv'), false);
  assert.equal(packed.includes('Nils Utvikler'), false);
  assert.equal(packed.includes('Ada Selger'), false);
  assert.equal(packed.includes('Pia Ukjent'), true);
  assert.equal(brief.directives[0].speaker, 'developer');
  assert.match(brief.directives[0].ask, /kunden/);
  assert.match(brief.directives[0].ask, /utvikleren/);
  assert.match(brief.directives[0].quote, /kunden/);
  assert.match(brief.directives[0].quote, /selgeren/);
  assert.equal(brief.directives[0].quoteVerified, undefined);
});

test('an oversized brief trims profile edits last and keeps the profile', () => {
  const edit = { kind: 'text', target: '/ hero', ask: 'x'.repeat(4000) };
  const section = { route: '/', sectionKind: 'hero', action: 'keep', note: 'y'.repeat(2000) };
  const brief = {
    directives: [],
    iterations: [],
    promises: [],
    followUps: [],
    approvalSignals: [],
    requests: [],
    openQuestions: [],
    facts: { media: { manifest: [] }, previewFeedback: [], products: { productFacts: [], catalogs: ['katalog'] } },
    profile: {
      schema: 'asoldi.brief.profile/1',
      website: { edits: [edit, { ...edit }, { ...edit }], sections: [section, { ...section }, { ...section }] },
    },
  };
  const before = storedBytes(brief);
  const steps = fitBriefSize(brief, 800);
  assert.ok(steps.includes('profile'));
  assert.equal(brief.profile.schema, 'asoldi.brief.profile/1');
  assert.equal(brief.profile.website.edits.length, 1);
  assert.ok(brief.profile.website.sections.length < 3);
  assert.ok(storedBytes(brief) < before);
});

test('the profile review route rejects internal and unknown paths and records an admin value', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'asoldi-profile-route-'));
  process.env.APP_DATA_DIR = dir;
  const { defaultAutomationSettings } = await import('../data/automation-settings.js');
  const { register } = await import('../lib/routes/brief-routes.js');
  const client = { id: 'syn-profile', businessName: 'Eksempel', developerOwnerId: 'developer:admin', meetings: [] };
  const app = express();
  app.use(express.json());
  register(app, {
    developmentAuth(req, res, next) {
      const who = String(req.headers['x-test-user'] || '');
      if (!who) return res.status(401).json({ message: 'Unauthorized' });
      req.developmentUser = { role: 'admin', isAdmin: true, username: 'admin', accountKey: 'admin' };
      return next();
    },
    makerAuth: { requireMakerHost: () => (req, res, next) => next() },
    sales: { getSalesClientById: (id) => (id === client.id ? client : null) },
    getDataDir: () => dir,
    settings: () => ({ ...defaultAutomationSettings(), brief: { ...defaultAutomationSettings().brief, enabled: true, mode: 'shadow' } }),
    briefDeps: {
      readArchivedTranscripts: () => [],
      readStoredMeeting: () => null,
      offer: () => ({ offer: null, offerHash: '' }),
      sites: () => [],
      profiles: () => [],
      gate: () => null,
      mediaManifest: () => [],
      agreedKeywords: () => null,
      cmsSetup: () => null,
      featureKeys: [],
      noFeatureAvailability: true,
      staff: [],
    },
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const send = (body) => fetch(`${base}/api/admin/development/${client.id}/brief/profile`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-test-user': 'admin' },
      body: JSON.stringify(body),
    });
    const internal = await send({ path: 'internal.salesRead', status: 'accepted', value: 'hemmelig' });
    assert.equal(internal.status, 400);
    assert.equal((await internal.json()).code, 'bad-profile-path');
    const unknown = await send({ path: 'website.notAField', status: 'accepted', value: 'x' });
    assert.equal(unknown.status, 400);
    const accepted = await send({ path: 'website.goal.category', status: 'accepted', value: 'call' });
    const acceptedBody = await accepted.json();
    assert.equal(accepted.status, 200, JSON.stringify(acceptedBody));
    const latest = await fetch(`${base}/api/admin/development/${client.id}/brief`, { headers: { 'x-test-user': 'admin' } });
    const body = await latest.json();
    assert.equal(latest.status, 200, JSON.stringify(body));
    assert.equal(body.profile.setBy['website.goal.category'], 'admin:admin');
    assert.equal(body.profile.website.goal.category, 'call');
    assert.equal(body.profile.fieldStatus['website.goal.category'], 'filled');
    const industry = await send({ path: 'business.industry', status: 'accepted', value: 'Servering' });
    assert.equal(industry.status, 400);
    assert.equal((await industry.json()).code, 'no-facts-path');
    const empty = await send({ path: 'website.goal.text', status: 'accepted' });
    assert.equal(empty.status, 400);
    assert.equal((await empty.json()).code, 'nothing-to-confirm');
    const email = await send({ path: 'business.email', status: 'accepted', value: 'post@example.com' });
    const emailBody = await email.json();
    assert.equal(email.status, 200, JSON.stringify(emailBody));
    const afterEmail = await fetch(`${base}/api/admin/development/${client.id}/brief`, { headers: { 'x-test-user': 'admin' } });
    const emailed = await afterEmail.json();
    assert.equal(emailed.facts.contact.email, 'post@example.com');
    assert.deepEqual(emailed.profile.business.email, { ref: 'facts.contact.email' });
    assert.equal(emailed.profile.fieldStatus['business.email'], 'filled');
    assert.equal(emailed.profile.setBy['business.email'], 'admin:admin');
    const again = await send({ path: 'website.goal.category', status: 'accepted' });
    assert.equal(again.status, 200);
    const kept = await (await fetch(`${base}/api/admin/development/${client.id}/brief`, { headers: { 'x-test-user': 'admin' } })).json();
    assert.equal(kept.profile.website.goal.category, 'call');
    assert.equal(kept.profile.setBy['website.goal.category'], 'admin:admin');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- more places the name and number pass covers

const BRIEF_LOG = { warn() {}, info() {}, log() {}, error() {} };

function briefDeps(dir, bank) {
  return {
    dataDir: dir,
    staff: [],
    readArchivedTranscripts: () => [],
    readStoredMeeting: () => null,
    offer: () => ({ offer: null, offerHash: '' }),
    sites: () => [],
    profiles: () => [{ businessId: 'biz-h1', clientDataBank: bank }],
    gate: () => null,
    mediaManifest: () => [],
    agreedKeywords: () => null,
    cmsSetup: () => null,
    featureKeys: [],
    noFeatureAvailability: true,
  };
}

test('a value-less confirm after a reject confirms the current winner, never the rejected value', async () => {
  const { reviewBriefProfile } = await import('../lib/delivery-brief/index.js');
  const { readLatestBrief, readReviews, writeExtraction } = await import('../lib/delivery-brief/store.js');
  const dir = mkdtempSync(join(tmpdir(), 'asoldi-confirm-after-reject-'));
  try {
    const bank = { websiteCreatorQuestions: { mainCtaText: 'Bestill time' }, generalInfo: { companyPhone: '+47 000 00 777' } };
    const client = { id: 'syn-h1', businessName: 'Eksempel AS', portalBusinessId: 'biz-h1', meetings: [] };
    const opts = { dataDir: dir, deps: briefDeps(dir, bank), log: BRIEF_LOG };
    writeExtraction(client.id, {
      items: [
        { ...webFact('website.goal.text', 'Ring oss', 'workshop'), id: 'f-00000000a001' },
        { ...webFact('contact.phone', '+47 000 00 888', 'workshop'), id: 'f-00000000a002' },
      ],
      meetings: [],
    }, { dataDir: dir });

    await reviewBriefProfile(client, 'website.goal.text', { status: 'rejected', value: 'Ring oss', by: 'anna' }, opts);
    let brief = readLatestBrief(client.id, { dataDir: dir });
    assert.equal(brief.profile.website.goal.text, 'Bestill time');
    await reviewBriefProfile(client, 'website.goal.text', { status: 'accepted', by: 'anna' }, opts);
    brief = readLatestBrief(client.id, { dataDir: dir });
    let stored = readReviews(client.id, { dataDir: dir }).profile['website.goal.text'];
    assert.equal(brief.profile.website.goal.text, 'Bestill time');
    assert.equal(brief.profile.fieldStatus['website.goal.text'], 'filled');
    assert.equal(brief.profile.setBy['website.goal.text'], 'admin:anna');
    assert.equal(stored.value, undefined, 'the rejected value is not carried as the confirmed value');
    assert.deepEqual(stored.rejected, ['Ring oss']);
    assert.equal(stored.confirmedHash, profileValueHash('website.goal.text', 'Bestill time'));

    await reviewBriefProfile(client, 'business.phone', { status: 'rejected', value: '+47 000 00 888', by: 'anna' }, opts);
    await reviewBriefProfile(client, 'business.phone', { status: 'accepted', by: 'anna' }, opts);
    brief = readLatestBrief(client.id, { dataDir: dir });
    const reviews = readReviews(client.id, { dataDir: dir });
    stored = reviews.profile['business.phone'];
    assert.equal(brief.facts.contact.phone, '+47 000 00 777');
    assert.equal(reviews.facts?.['contact.phone'], undefined, 'the rejected phone never becomes an admin fact');
    assert.equal(stored.value, undefined);
    assert.equal(stored.confirmedHash, profileValueHash('business.phone', '+47 000 00 777'));
    assert.equal(brief.profile.fieldStatus['business.phone'], 'filled');
    assert.equal(brief.profile.setBy['business.phone'], 'admin:anna');
    assert.equal(JSON.stringify(brief.facts).includes('000 00 888'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a confirm holds only while the winner keeps the confirmed value hash; a new different winner re-opens the conflict', () => {
  const review = { status: 'accepted', by: 'anna', at: '2026-12-01T10:00:00.000Z', confirmedHash: profileValueHash('website.goal.text', 'Ring oss') };
  const same = buildProfile({
    items: [webFact('website.goal.text', 'Ring  OSS', 'workshop'), webFact('website.goal.text', 'Send en melding', 'sales')],
    reviews: { profile: { 'website.goal.text': review } },
    sources: { promptHash: 'abcdef1234567890' },
  });
  assert.equal(same.fieldStatus['website.goal.text'], 'filled');
  assert.equal(same.setBy['website.goal.text'], 'admin:anna');
  assert.equal(same.openQuestions.length, 0);

  const later = buildProfile({
    items: [webFact('website.goal.text', 'Ring oss', 'workshop'), webFact('website.goal.text', 'Bestill online nå', 'iteration')],
    reviews: { profile: { 'website.goal.text': review } },
    sources: { promptHash: 'abcdef1234567890' },
  });
  assert.equal(later.website.goal.text, 'Bestill online nå');
  assert.equal(later.fieldStatus['website.goal.text'], 'conflict');
  assert.notEqual(later.setBy['website.goal.text'], 'admin:anna');
  assert.equal(later.openQuestions.some((row) => row.path === 'website.goal.text'), true);

  const noHash = buildProfile({
    items: [webFact('website.goal.text', 'Ring oss', 'workshop'), webFact('website.goal.text', 'Send en melding', 'sales')],
    reviews: { profile: { 'website.goal.text': { status: 'accepted', by: 'anna' } } },
    sources: { promptHash: 'abcdef1234567890' },
  });
  assert.equal(noHash.fieldStatus['website.goal.text'], 'conflict', 'a confirm without a hash confirms nothing');
});

test('the business card goal is a portal seed with its own id and never raises a conflict', async () => {
  const { websiteSeeds } = await import('../lib/delivery-brief/profile.js');
  const seeds = websiteSeeds({ websiteCreatorQuestions: { mainCtaText: 'Ring oss' }, businessCard: { websiteGoal: 'Bestill time' } }).filter((seed) => seed.path === 'website.goal.text');
  assert.equal(seeds.length, 2);
  assert.notEqual(seeds[0].id, seeds[1].id);
  assert.ok(seeds.every((seed) => seed.kind === 'client'));

  const both = buildProfile({ sources: { bank: { websiteCreatorQuestions: { mainCtaText: 'Ring oss' }, businessCard: { websiteGoal: 'Bestill time' } } } });
  assert.equal(both.website.goal.text, 'Ring oss');
  assert.equal(both.fieldStatus['website.goal.text'], 'filled');
  assert.equal(both.openQuestions.length, 0);

  const meeting = buildProfile({
    items: [webFact('website.goal.text', 'Ring oss', 'workshop')],
    sources: { bank: { businessCard: { websiteGoal: 'Bestill time' } }, promptHash: 'abcdef1234567890' },
  });
  assert.equal(meeting.fieldStatus['website.goal.text'], 'filled');
  assert.equal(meeting.openQuestions.length, 0);

  const alone = buildProfile({ sources: { bank: { businessCard: { websiteGoal: 'Bestill time' } } } });
  assert.equal(alone.website.goal.text, 'Bestill time');
  assert.equal(alone.setBy['website.goal.text'], 'client');
});

test('a lone first name shared by the client side and a staff member is unknown, compared without case', () => {
  const staff = [{ name: 'Kari Selgersen', role: 'sales' }];
  assert.equal(speakerRole('kari', staff), 'sales');
  assert.equal(speakerRole('KARI', staff, new Set(['kari'])), 'unknown');
  assert.equal(speakerRole('Kari Selgersen', staff, new Set(['kari'])), 'sales');
  const brief = assembleBrief({
    client: { id: 'syn-shared-first', contactPerson: 'Kari Fiktivsen' },
    sources: { meetings: [], parts: { meetings: [] }, bank: {}, media: [], seo: {}, cmsSetup: null, changeRequests: [], projectDocument: null, staff },
    extraction: { items: [{ id: 'rq-1', type: 'request', kind: 'content', text: 'Ny tekst', quote: 'Ny tekst', speaker: 'kari', meetingId: 'm1', purpose: 'workshop', status: 'active' }] },
    reviews: {},
    now: new Date('2026-12-04T00:00:00.000Z'),
  });
  assert.equal(brief.requests[0].speaker, 'unknown');
});

test('a call number with extra digits or a second number is still blocked; an unrelated number is not', async () => {
  const { blockedContactFact } = await import('../lib/delivery-brief/profile.js');
  const client = { contactPhone: '+47 000 00 123' };
  const phone = (value) => ({ path: 'contact.phone', value, purpose: 'workshop', kind: 'transcript' });
  for (const value of ['000 00 123 eller 22 00 00 00', '000 00 123 (mobil 2)', '+47 000 00 123 / 22 00 00 00', '22 00 00 00, 000-00-123', '0000012322000000']) {
    assert.equal(blockedContactFact(phone(value), client, []), true, value);
  }
  assert.equal(blockedContactFact(phone('22 00 00 00'), client, []), false);
  assert.equal(blockedContactFact(phone('+47 22 00 00 00 eller 23 00 00 00'), client, []), false);
  assert.equal(blockedContactFact({ ...phone('000 00 123 eller 22 00 00 00'), kind: 'client' }, client, []), false);
  const profile = buildProfile({ items: [webFact('contact.phone', '000 00 123 (mobil 2)', 'workshop')], client, sources: { promptHash: 'abcdef1234567890' } });
  assert.equal(profile.fieldStatus['business.phone'], 'open');
});

test('a tel: goal link with a blocked number, or any tel:/mailto: goal link from a booker meeting, is dropped (also as a candidate)', async () => {
  const { blockedContactFact } = await import('../lib/delivery-brief/profile.js');
  const client = { contactPhone: '+47 000 00 123' };
  const goal = (value, purpose = 'sales', extra = {}) => ({ ...webFact('website.goal.url', value, purpose), ...extra });
  assert.equal(blockedContactFact(goal('tel:+4700000123'), client, []), true);
  assert.equal(blockedContactFact(goal('tel:000 00 123'), client, ['00000999']), true);
  assert.equal(blockedContactFact(goal('tel:+4722000000'), client, []), false);
  assert.equal(blockedContactFact(goal('tel:+4722000000'), client, ['*']), true, 'any number when the internal store is unreadable');
  assert.equal(blockedContactFact(goal('tel:+4722000000', 'booker'), client, []), true);
  assert.equal(blockedContactFact(goal('mailto:post@kunde.example', 'booker'), client, []), true);
  assert.equal(blockedContactFact(goal('mailto:post@kunde.example', 'sales'), client, []), false);
  assert.equal(blockedContactFact(goal('https://kunde.example/bestill', 'booker'), client, []), false);
  assert.equal(blockedContactFact(goal('tel:+4700000123', 'sales', { kind: 'client' }), client, []), false);

  const profile = buildProfile({
    items: [goal('tel:+4700000123', 'sales'), goal('tel:+4722000099', 'booker'), goal('mailto:eier@kunde.example', 'booker')],
    client,
    sources: { promptHash: 'abcdef1234567890' },
  });
  assert.equal(profile.website.goal?.url, undefined);
  assert.equal(profile.fieldStatus['website.goal.url'], 'open');
  assert.equal(JSON.stringify(profile).includes('00000123'), false);

  const portal = buildProfile({
    items: [goal('tel:+4700000123', 'sales')],
    client,
    sources: { bank: { websiteCreatorQuestions: { mainCtaUrl: 'tel:+4700000123' } }, promptHash: 'abcdef1234567890' },
  });
  assert.equal(portal.website.goal.url, 'tel:+4700000123', 'Kundedata keeps its own tel: link');
  assert.equal(portal.fieldStatus['website.goal.url'], 'filled');
  assert.equal(portal.openQuestions.length, 0, 'the blocked meeting link is never a conflict candidate');

  const brief = assembleBrief({
    client: { id: 'syn-goal-tel', ...client },
    sources: { meetings: [], parts: { meetings: [] }, bank: {}, media: [], seo: {}, cmsSetup: null, changeRequests: [], projectDocument: null },
    extraction: { items: [goal('tel:+47 000 00 123', 'sales')] },
    reviews: {},
    now: new Date('2026-12-04T00:00:00.000Z'),
  });
  assert.equal(JSON.stringify(brief).replace(/\D/g, '').includes('00000123'), false);
});

test('two rejects in a row keep both rejected values out; a later confirm keeps the list', async () => {
  const { reviewBriefProfile } = await import('../lib/delivery-brief/index.js');
  const { readLatestBrief, readReviews, writeExtraction } = await import('../lib/delivery-brief/store.js');
  const dir = mkdtempSync(join(tmpdir(), 'asoldi-two-rejects-'));
  try {
    const bank = { websiteCreatorQuestions: { mainCtaText: 'Send e-post' } };
    const client = { id: 'syn-two-rejects', businessName: 'Eksempel AS', portalBusinessId: 'biz-h1', meetings: [] };
    const opts = { dataDir: dir, deps: briefDeps(dir, bank), log: BRIEF_LOG };
    writeExtraction(client.id, {
      items: [
        { ...webFact('website.goal.text', 'Ring oss', 'workshop'), id: 'f-00000000b001' },
        { ...webFact('website.goal.text', 'Bestill time', 'sales'), id: 'f-00000000b002' },
      ],
      meetings: [],
    }, { dataDir: dir });
    await reviewBriefProfile(client, 'website.goal.text', { status: 'rejected', value: 'Ring oss', by: 'anna' }, opts);
    assert.equal(readLatestBrief(client.id, { dataDir: dir }).profile.website.goal.text, 'Bestill time');
    await reviewBriefProfile(client, 'website.goal.text', { status: 'rejected', value: 'Bestill time', by: 'anna' }, opts);
    let brief = readLatestBrief(client.id, { dataDir: dir });
    assert.equal(brief.profile.website.goal.text, 'Send e-post', 'the first rejected value does not come back');
    assert.deepEqual(readReviews(client.id, { dataDir: dir }).profile['website.goal.text'].rejected, ['Ring oss']);
    await reviewBriefProfile(client, 'website.goal.text', { status: 'accepted', by: 'anna' }, opts);
    brief = readLatestBrief(client.id, { dataDir: dir });
    const stored = readReviews(client.id, { dataDir: dir }).profile['website.goal.text'];
    assert.equal(brief.profile.website.goal.text, 'Send e-post');
    assert.equal(brief.profile.setBy['website.goal.text'], 'admin:anna');
    assert.deepEqual(stored.rejected, ['Ring oss', 'Bestill time']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('accepting a value takes it off the rejected list, so a later reject of another value keeps it filled', async () => {
  const { reviewBriefProfile } = await import('../lib/delivery-brief/index.js');
  const { readLatestBrief, readReviews, writeExtraction } = await import('../lib/delivery-brief/store.js');
  const dir = mkdtempSync(join(tmpdir(), 'asoldi-accept-unrejects-'));
  try {
    const client = { id: 'syn-accept-unrejects', businessName: 'Eksempel AS', portalBusinessId: 'biz-h1', meetings: [] };
    const opts = { dataDir: dir, deps: briefDeps(dir, {}), log: BRIEF_LOG };
    writeExtraction(client.id, {
      items: [
        { ...webFact('website.goal.text', 'Ring oss', 'workshop'), id: 'f-00000000c001' },
        { ...webFact('website.goal.text', 'Bestill time', 'sales'), id: 'f-00000000c002' },
        { ...webFact('website.goal.text', 'Send e-post', 'demo'), id: 'f-00000000c003' },
      ],
      meetings: [],
    }, { dataDir: dir });
    await reviewBriefProfile(client, 'website.goal.text', { status: 'rejected', value: 'Ring oss', by: 'anna' }, opts);
    await reviewBriefProfile(client, 'website.goal.text', { status: 'rejected', value: 'Bestill time', by: 'anna' }, opts);
    await reviewBriefProfile(client, 'website.goal.text', { status: 'accepted', value: 'Ring oss', by: 'anna' }, opts);
    assert.deepEqual(readReviews(client.id, { dataDir: dir }).profile['website.goal.text'].rejected, ['Bestill time']);
    await reviewBriefProfile(client, 'website.goal.text', { status: 'rejected', value: 'Send e-post', by: 'anna' }, opts);
    const brief = readLatestBrief(client.id, { dataDir: dir });
    assert.equal(brief.profile.website.goal.text, 'Ring oss');
    assert.equal(brief.profile.fieldStatus['website.goal.text'], 'filled');
    assert.deepEqual(readReviews(client.id, { dataDir: dir }).profile['website.goal.text'].rejected, ['Bestill time']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
