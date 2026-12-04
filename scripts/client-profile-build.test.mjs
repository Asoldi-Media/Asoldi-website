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
import { buildProfile } from '../lib/delivery-brief/profile.js';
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

function buildScenario({ items, facts, bank, domainSetup, outOfScope, reviews }) {
  return buildProfile({
    items,
    facts,
    directives: baseDirectives(),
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
  });
  assertProfileValid(plumber);
  assert.deepEqual(plumber.fieldStatus, fixture('plumber.json').profile.fieldStatus);
  assert.equal(plumber.setBy['website.goal.category'], 'admin:fiktiv-anna');
  assert.equal(plumber.openQuestions.some((row) => row.path === 'website.goal.category'), false);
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

test('a card seed replaced by a booker value does not raise a conflict', () => {
  const profile = buildProfile({
    items: [webFact('website.goal.text', 'Bestill time', 'booker')],
    sources: {
      bank: { businessCard: { websiteGoal: 'Ring oss' } },
      promptHash: 'abcdef1234567890',
    },
  });
  assert.equal(profile.fieldStatus['website.goal.text'], 'filled');
  assert.equal(profile.website.goal.text, 'Bestill time');
  assert.equal(profile.openQuestions.some((row) => row.path === 'website.goal.text'), false);
  assertProfileValid(profile);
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
    contactName: 'Mia Fiktiv',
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
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
