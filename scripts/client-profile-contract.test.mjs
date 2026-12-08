// Profile contract checks written apart from the builder. They pin the contract, not the implementation.
// Contract: docs/contracts/client-profile.md (P0 f3da78d2). Fictional data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { assembleBrief } from '../lib/delivery-brief/assemble.js';
import { PURPOSE_RANK } from '../lib/delivery-brief/reduce.js';
import { validateDeliveryBrief } from '../lib/delivery-brief/facts-contract.js';
import { buildRedactor, phoneDigitsKey } from '../lib/delivery-brief/redact.js';
import { createQuoteVerifier } from '../lib/delivery-brief/verify-quotes.js';
import { backstopBrief, createBackstop } from '../lib/delivery-brief/backstop.js';
import { renderBriefMarkdown } from '../lib/delivery-brief/render-md.js';

const BANK_PATH = new URL('../lib/workshop-guide/question-bank.json', import.meta.url);
const BANK = JSON.parse(readFileSync(BANK_PATH, 'utf8'));
const PROFILE_PATHS = new Set(BANK.entries.filter((e) => e.dataSet !== 'internal').map((e) => e.fieldPath));
const SET_BY_RE = /^(ai:[a-z0-9-]+@[0-9a-f]{4,64}|admin:.+|client)$/;
const ROLES = new Set(['client', 'sales', 'developer', 'unknown', '']);

const CALL_NUMBER = '+4700000099';
const OWNER = 'Ola Fiktivsen';
const SALES_READ = 'Prisbevisst og litt utålmodig, liker korte svar';
const CONTACT_EMAIL = 'ola.privat@fiktiv.example';

let seq = 0;
function fact(path, value, purpose, extra = {}) {
  seq += 1;
  return { id: `f-${String(seq).padStart(12, '0')}`, type: 'fact', path, value, quote: `${value}`.slice(0, 40), speaker: 'Kari Kunde', meetingId: `m-${purpose}`, purpose, startedAt: { booker: '2026-11-01T09:00:00Z', sales: '2026-11-05T09:00:00Z', workshop: '2026-11-20T09:00:00Z', iteration: '2026-11-25T09:00:00Z' }[purpose], status: 'active', confidence: 0.9, ...extra };
}
function directive(kind, scope, area, ask, purpose, extra = {}) {
  seq += 1;
  return { id: `dir-${String(seq).padStart(12, '0')}`, type: 'directive', kind, scope, area, ask, route: extra.route || null, sectionKind: extra.sectionKind || null, quote: ask.slice(0, 40), speaker: OWNER, meetingId: `m-${purpose}`, purpose, startedAt: '2026-11-20T09:00:00Z', status: 'active', confidence: 0.9, priority: 'should' };
}
function sources(bank = {}) {
  return { meetings: [], parts: { meetings: [] }, bank, media: [], seo: {}, cmsSetup: null, changeRequests: [], projectDocument: null };
}
function client(extra = {}) {
  return { id: 'syn-p1-hidden', businessName: 'Rørlegger Fiktiv AS', contactPhone: CALL_NUMBER, contactPerson: OWNER, contactEmail: CONTACT_EMAIL, clientEmail: CONTACT_EMAIL, notes: SALES_READ, ...extra };
}
function build({ items = [], bank = {}, cl = client(), reviews = {} } = {}) {
  return assembleBrief({ client: cl, sources: sources(bank), extraction: { items }, reviews, now: new Date('2026-12-04T03:00:00Z') });
}
function strings(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => strings(v, out));
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => strings(v, out));
  return out;
}
function keysDeep(value, out = []) {
  if (Array.isArray(value)) value.forEach((v) => keysDeep(v, out));
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) { out.push(k); keysDeep(v, out); }
  return out;
}
function speakers(value, out = []) {
  if (Array.isArray(value)) value.forEach((v) => speakers(v, out));
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) { if (k === 'speaker' || k === 'who') out.push(v); speakers(v, out); }
  return out;
}

test('booker rank is 0.5, between sales and unknown', () => {
  assert.equal(PURPOSE_RANK.booker, 0.5);
  assert.ok(PURPOSE_RANK.sales > PURPOSE_RANK.booker);
});

test('empty input: brief validates, profile present, no internal anywhere, statuses only for profile paths', () => {
  const brief = build();
  assert.equal(validateDeliveryBrief(brief).valid, true, JSON.stringify(validateDeliveryBrief(brief).errors));
  assert.ok(brief.profile, 'profile block present');
  assert.equal(brief.profile.schema, 'asoldi.brief.profile/1');
  assert.ok(!('internalProfile' in brief));
  assert.ok(!keysDeep(brief.profile).includes('internal'));
  for (const [key, status] of Object.entries(brief.profile.fieldStatus || {})) {
    assert.ok(PROFILE_PATHS.has(key), `fieldStatus key ${key} is a bank website/business path`);
    assert.ok(['filled', 'open', 'conflict'].includes(status));
  }
  assert.ok(!('connected' in (brief.profile.website?.domain || {})), 'hub never writes domain.connected');
});

test('card-only call number, owner name and sales read never reach the brief (M3/M4)', () => {
  const items = [fact('identity.brandName', 'Rørlegger Fiktiv', 'sales'), directive('add', 'page', 'page:priser', 'Lag en egen side med priser', 'workshop')];
  const brief = build({ items });
  const all = strings(brief);
  for (const secret of [CALL_NUMBER, '00000099', OWNER, client().contactPerson, SALES_READ, CONTACT_EMAIL]) {
    assert.ok(!all.some((s) => s.includes(secret)), `brief must not contain ${secret}`);
  }
  for (const value of speakers(brief)) assert.ok(ROLES.has(value), `speaker/who is a role, got ${JSON.stringify(value)}`);
});

test('a Kundedata phone equal to the call number is allowed (source-based rule)', () => {
  const brief = build({ bank: { generalInfo: { companyPhone: CALL_NUMBER } } });
  assert.equal(brief.facts.contact.phone, CALL_NUMBER);
  assert.deepEqual(brief.profile.business.phone, { ref: 'facts.contact.phone' });
});

test('website.* fact paths never land in brief.facts', () => {
  const items = [
    fact('website.goal.category', 'call', 'workshop'),
    fact('website.domain.name', 'fiktiv.example', 'sales'),
    fact('website.outOfScope', 'Nettbutikk', 'sales'),
    fact('website.routing.nav', 'Butikk', 'sales', { route: '/butikk' }),
    fact('website.routing.nav', 'Tjenester', 'workshop', { route: '/tjenester' }),
  ];
  const brief = build({ items });
  assert.ok(!('website' in brief.facts));
  assert.ok(!JSON.stringify(brief.facts).includes('website.goal'));
  assert.ok(!JSON.stringify(brief.facts).includes('Nettbutikk'));
  assert.equal(brief.profile.website.goal.category, 'call');
  assert.equal(brief.profile.website.domain.name, 'fiktiv.example');
  assert.deepEqual(brief.profile.website.outOfScope, ['Nettbutikk']);
  assert.deepEqual(brief.profile.website.routing.nav, [{ label: 'Tjenester', route: '/tjenester' }]);
  assert.equal(validateDeliveryBrief(brief).valid, true);
});

test('workshop beats sales on goal.category, still a conflict question with the winner first (J-125)', () => {
  const items = [fact('website.goal.category', 'contact', 'sales', { status: 'superseded' }), fact('website.goal.category', 'call', 'workshop')];
  // reduce marks one of them superseded; the profile must still see both candidates.
  const brief = build({ items });
  assert.equal(brief.profile.website.goal.category, 'call');
  assert.equal(brief.profile.fieldStatus['website.goal.category'], 'conflict');
  const q = (brief.profile.openQuestions || []).find((x) => x.path === 'website.goal.category');
  assert.ok(q, 'open question for the conflict');
  assert.equal(q.candidates[0].value, 'call');
  assert.ok(q.candidates.some((c) => c.value === 'contact'));
  assert.match(brief.profile.setBy['website.goal.category'], SET_BY_RE);
  assert.ok(brief.profile.setBy['website.goal.category'].includes('workshop'));
  assert.equal(validateDeliveryBrief(brief).valid, true);
});

test('admin profile review closes the conflict and sets setBy admin', () => {
  const items = [fact('website.goal.category', 'contact', 'sales'), fact('website.goal.category', 'call', 'workshop')];
  const reviews = { profile: { 'website.goal.category': { value: 'book', status: 'accepted', by: 'anna', at: '2026-12-01T10:00:00Z' } } };
  const brief = build({ items, reviews });
  assert.equal(brief.profile.website.goal.category, 'book');
  assert.equal(brief.profile.fieldStatus['website.goal.category'], 'filled');
  assert.equal(brief.profile.setBy['website.goal.category'], 'admin:anna');
  assert.ok(!(brief.profile.openQuestions || []).some((x) => x.path === 'website.goal.category'));
});

test('portal CTA text loses to the workshop for WEBSITE data, as a conflict (M1)', () => {
  const items = [fact('website.goal.text', 'Ring oss i dag for befaring', 'workshop')];
  const brief = build({ items, bank: { websiteCreatorQuestions: { mainCtaText: 'Kontakt oss' } } });
  assert.equal(brief.profile.website.goal.text, 'Ring oss i dag for befaring');
  assert.equal(brief.profile.fieldStatus['website.goal.text'], 'conflict');
});

test('portal CTA text alone fills goal.text with setBy client', () => {
  const brief = build({ bank: { websiteCreatorQuestions: { mainCtaText: 'Bestill time' } } });
  assert.equal(brief.profile.website.goal.text, 'Bestill time');
  assert.equal(brief.profile.fieldStatus['website.goal.text'], 'filled');
  assert.equal(brief.profile.setBy['website.goal.text'], 'client');
});

test('Kundedata email beats a meeting email for BUSINESS data, as a conflict (J-125)', () => {
  const items = [fact('contact.email', 'annen@fiktiv.example', 'workshop')];
  const brief = build({ items, bank: { generalInfo: { companyEmail: 'post@fiktiv.example' } } });
  assert.equal(brief.facts.contact.email, 'post@fiktiv.example');
  assert.deepEqual(brief.profile.business.email, { ref: 'facts.contact.email' });
  assert.equal(brief.profile.fieldStatus['business.email'], 'conflict');
});

test('domain: casing/www differences agree; a different domain is a conflict', () => {
  const same = build({ cl: client({ domainSetup: { domain: 'WWW.Fiktiv.example', ownership: 'owned' } }), bank: { websiteCreatorQuestions: { websiteDomain: 'fiktiv.example' } } });
  assert.equal(same.profile.website.domain.name, 'fiktiv.example');
  assert.equal(same.profile.fieldStatus['website.domain.name'], 'filled');
  assert.equal(same.profile.website.domain.ownership, 'owned');
  const diff = build({ cl: client({ domainSetup: { domain: 'fiktiv.example' } }), bank: { websiteCreatorQuestions: { websiteDomain: 'annet-navn.example' } } });
  assert.equal(diff.profile.fieldStatus['website.domain.name'], 'conflict');
});

test('directives map to sections, pages and edits; superseded ones do not count', () => {
  const items = [
    directive('remove', 'section', 'reviews', 'Fjern anmeldelsene på forsiden', 'workshop', { route: '/', sectionKind: 'reviews' }),
    directive('add', 'section', 'faq', 'Legg til en FAQ-seksjon', 'workshop', { route: '/tjenester', sectionKind: 'faq' }),
    directive('add', 'page', 'page:priser', 'Ny side for priser', 'workshop', { route: '/priser' }),
    directive('keep', 'page', 'page:tjenester', 'Tjenestesiden er viktig', 'sales', { route: '/tjenester' }),
    directive('change', 'element', 'hero image', 'Bytt hero-bildet til bilde av bilen', 'workshop', { route: '/' }),
    { ...directive('remove', 'section', 'team', 'Fjern teamet', 'sales', { route: '/om-oss', sectionKind: 'team' }), status: 'superseded', supersededBy: 'x' },
  ];
  const { website } = build({ items }).profile;
  const action = (kind) => website.sections.find((s) => s.sectionKind === kind)?.action;
  assert.equal(action('reviews'), 'drop');
  assert.equal(action('faq'), 'custom');
  assert.equal(action('team'), undefined, 'superseded directive ignored');
  assert.ok(website.pages.new.some((p) => p.route === '/priser'));
  assert.ok(website.pages.important.includes('/tjenester'));
  assert.ok(website.edits.some((e) => e.kind === 'media'));
});

test('an empty brief leaves every list and business.language open until none fills a list', () => {
  const open = build();
  for (const path of ['website.sections', 'website.pages.important', 'website.pages.new', 'website.routing.nav', 'website.edits', 'website.outOfScope']) {
    assert.equal(open.profile.fieldStatus[path], 'open', path);
    assert.equal(open.profile.website?.[path.split('.')[1]], undefined);
  }
  assert.equal(open.profile.fieldStatus['business.language'], 'open');
  assert.equal(open.profile.business?.language, undefined);
  assert.equal(open.facts.language, 'no');
  const brief = build({ reviews: { profile: { 'website.outOfScope': { status: 'none', by: 'anna', at: '2026-12-01T10:00:00Z' } } } });
  assert.equal(brief.profile.fieldStatus['website.outOfScope'], 'filled');
  assert.deepEqual(brief.profile.website.outOfScope, []);
  assert.equal(brief.profile.setBy['website.outOfScope'], 'admin:anna');
});

test('deterministic: same input gives identical profile JSON', () => {
  const items = [fact('website.goal.category', 'contact', 'sales'), fact('website.goal.category', 'call', 'workshop'), directive('add', 'page', 'page:priser', 'Ny side for priser', 'workshop', { route: '/priser' })];
  const a = JSON.stringify(build({ items: structuredClone(items) }).profile);
  const b = JSON.stringify(build({ items: structuredClone(items) }).profile);
  assert.equal(a, b);
});

test('every setBy value matches the schema pattern', () => {
  const items = [fact('website.goal.category', 'call', 'workshop'), fact('website.goal.url', 'tel:+4700000001', 'sales')];
  const brief = build({ items, bank: { websiteCreatorQuestions: { mainCtaText: 'Ring oss' } } });
  for (const [k, v] of Object.entries(brief.profile.setBy || {})) {
    assert.ok(PROFILE_PATHS.has(k), k);
    assert.match(v, SET_BY_RE, `${k}=${v}`);
  }
});

test('an unreadable internal profile blocks every meeting phone (fail closed), Kundedata still counts', async () => {
  const { blockedContactFact } = await import('../lib/delivery-brief/profile.js');
  const meetingPhone = { path: 'contact.phone', value: '+4700000177', purpose: 'workshop', kind: 'transcript' };
  assert.equal(blockedContactFact(meetingPhone, {}, ['*']), true);
  assert.equal(blockedContactFact({ ...meetingPhone, kind: 'client' }, {}, ['*']), false);
  assert.equal(blockedContactFact(meetingPhone, {}, []), false);
});

test('business.address is never a lone visibility or service-area ref', () => {
  const items = [fact('contact.addressVisibility', 'hidden', 'workshop')];
  const brief = build({ items, bank: { generalInfo: { address: 'Eksempelgata 1' } } });
  const ref = JSON.stringify(brief.profile.business?.address || null);
  assert.ok(!ref.includes('addressVisibility'), ref);
  assert.ok(!ref.includes('serviceArea'), ref);
});

// ---------------------------------------------------------------- names and numbers in free text

const BASE = { meetingId: 'm-ws', purpose: 'workshop', startedAt: '2026-11-20T09:00:00Z', status: 'active', confidence: 0.9, speaker: 'Kunde' };
let nseq = 0;
const followUp = (text) => ({ ...BASE, id: `fu-${String(++nseq).padStart(12, '0')}`, type: 'followUp', text, who: 'x', quote: text });
const ask = (text, extra = {}) => ({ ...BASE, id: `dir-n${String(++nseq).padStart(11, '0')}`, type: 'directive', kind: 'change', scope: 'element', area: 'hero', ask: text, quote: text, ...extra });
function namesBrief({ cl = {}, items = [], extra = {}, bank = {} } = {}) {
  return assembleBrief({
    client: { id: 'syn-names', ...cl },
    sources: { ...sources(bank), ...extra },
    extraction: { items },
    reviews: {},
    now: new Date('2026-12-04T03:00:00Z'),
  });
}

test('known names and the call number are replaced in meeting text, project documents and free-text fact values', () => {
  let brief = namesBrief({ cl: { contactPhone: '+47 000 00 123' }, items: [followUp('Ring kunden på 000 00 123 i morgen')] });
  assert.equal(brief.followUps[0].text, 'Ring kunden på [nummer] i morgen');
  assert.equal(brief.followUps[0].quote, 'Ring kunden på [nummer] i morgen');

  brief = namesBrief({
    items: [followUp('Torleif sender logo til Torleif Fiktivsens kontor'), { ...ask('Torleif vil ha blå knapp'), quote: 'Torleif: blå knapp' }],
    extra: {
      knownNames: [{ name: 'Torleif Fiktivsen', role: 'client' }, { name: 'Sara Selgesen', role: 'sales' }],
      phoneBlockKeys: ['00000321'],
      projectDocument: { todos: [
        { id: 't1', category: 'Innhold', title: 'Torleif sender logo', detail: 'Ring Torleif på 000 00 321, Sara følger opp' },
        { id: 't2', category: 'Utenfor scope', title: 'Torleif vil ha nettbutikk senere' },
        { id: 't3', category: 'Åpne beslutninger', title: 'Skal Torleif ha egen side?' },
      ] },
    },
  });
  assert.equal(brief.followUps[0].text, 'kunden sender logo til kundens kontor');
  assert.equal(brief.directives[0].ask, 'kunden vil ha blå knapp');
  assert.equal(brief.directives[0].quote, 'kunden: blå knapp');
  assert.deepEqual(brief.todos.map((row) => [row.title, row.detail]), [['kunden sender logo', 'Ring kunden på [nummer], selgeren følger opp']]);
  assert.equal(brief.outOfScope[0].title, 'kunden vil ha nettbutikk senere');
  assert.equal(brief.openDecisions[0].title, 'Skal kunden ha egen side?');
  assert.deepEqual(brief.profile.website.outOfScope, ['kunden vil ha nettbutikk senere']);

  brief = namesBrief({
    cl: { contactPerson: 'Per Fiktiv' },
    items: [fact('positioning.story', 'Per Fiktiv startet kafeen i 1990', 'workshop'), fact('website.goal.text', 'Ring Per Fiktiv', 'workshop')],
  });
  assert.equal(brief.facts.positioning.story, 'kunden startet kafeen i 1990');
  assert.equal(brief.profile.website.goal.text, 'Ring kunden');
  assert.equal(JSON.stringify(brief).includes('Fiktiv'), false);

  brief = namesBrief({ cl: { contactPerson: 'Kari Fiktivsen' }, items: [followUp('Karis salong trenger ny logo; Fiktivsens bil står ute')] });
  assert.equal(brief.followUps[0].text, 'kundens salong trenger ny logo; kundens bil står ute');

  brief = namesBrief({
    cl: { contactPerson: 'Kari Fiktivsen' },
    extra: { staff: [{ name: 'Kari Selgersen', role: 'sales' }] },
    items: [followUp('Kari sender logoen fredag')],
  });
  assert.equal(brief.followUps[0].text, 'personen sender logoen fredag');

  brief = namesBrief({ cl: { contactPerson: 'Åse Fiktiv' }, items: [followUp(`${'Åse'.normalize('NFD')} ringer`), followUp('Anne ringer')] });
  assert.equal(brief.followUps[0].text, 'kunden ringer');

  brief = namesBrief({ cl: { contactPerson: 'Anne-Lise Fiktiv' }, items: [followUp('Anne-Lise ringer, Lise også, Anne også')] });
  assert.equal(brief.followUps[0].text, 'kunden ringer, kunden også, kunden også');
});

test('the admin-set owner name is replaced in follow-ups and quotes', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { gatherBriefSources } = await import('../lib/delivery-brief/sources.js');
  const { saveInternalProfilePatch } = await import('../lib/internal-profile/store.js');
  const dir = mkdtempSync(join(tmpdir(), 'asoldi-owner-name-'));
  try {
    const cl = { id: 'syn-owner', businessName: 'Eksempel AS', meetings: [] };
    saveInternalProfilePatch(cl.id, { path: 'internal.ownerName', value: 'Torleif Fiktivsen' }, { by: 'anna', dataDir: dir });
    const deps = { dataDir: dir, staff: [], readArchivedTranscripts: () => [], readStoredMeeting: () => null, offer: () => ({ offer: null, offerHash: '' }), sites: () => [], profiles: () => [], gate: () => null, mediaManifest: () => [], agreedKeywords: () => null, cmsSetup: () => null, featureKeys: [], noFeatureAvailability: true };
    const gathered = await gatherBriefSources(cl, { deps, log: { warn() {}, info() {}, log() {} } });
    assert.deepEqual(gathered.knownNames, [{ name: 'Torleif Fiktivsen', role: 'client' }]);
    const brief = assembleBrief({ client: cl, sources: gathered, extraction: { items: [{ ...followUp('Torleif sender logo'), quote: 'Torleif sa han sender logo', speaker: 'Torleif' }] }, reviews: {}, now: new Date('2026-12-04T03:00:00Z') });
    assert.equal(JSON.stringify(brief).includes('Torleif'), false);
    assert.equal(brief.followUps[0].text, 'kunden sender logo');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ordinary words, the brand name, emails and links stay as written', () => {
  let brief = namesBrief({ cl: { contactPerson: 'Per Fiktiv' }, items: [ask('Vis pris per time og per måned'), ask('Åpent hver dag')] });
  assert.deepEqual(brief.directives.map((row) => row.ask), ['Vis pris per time og per måned', 'Åpent hver dag']);
  brief = namesBrief({ cl: { contactPerson: 'Dag Strand' }, items: [ask('Åpent hver dag, bilde av strand'), ask('Hans bilder øverst, åpent mandag')] });
  assert.deepEqual(brief.directives.map((row) => row.ask), ['Åpent hver dag, bilde av strand', 'Hans bilder øverst, åpent mandag']);
  brief = namesBrief({
    cl: { contactPerson: 'Ola Hansen' },
    bank: { generalInfo: { companyName: 'Hansen Rør AS' } },
    items: [ask('Skriv Hansen Rør i logoen'), ask('Bytt e-post til ola@hansenror.example og lenke til facebook.com/ola.hansen'), ask('Ola Hansen vil ha blått')],
  });
  assert.deepEqual(brief.directives.map((row) => row.ask), ['Skriv Hansen Rør i logoen', 'Bytt e-post til ola@hansenror.example og lenke til facebook.com/ola.hansen', 'kunden vil ha blått']);
  assert.deepEqual(brief.profile.website.edits.map((row) => row.ask).slice(0, 2), ['Skriv Hansen Rør i logoen', 'Bytt e-post til ola@hansenror.example og lenke til facebook.com/ola.hansen']);
  brief = namesBrief({ cl: { contactPerson: 'Kari Fiktiv' }, items: [followUp('Send til kari.fiktiv@firma.example og Kari.Fiktiv@firma.example, bilde Kari-portrett.jpg')] });
  assert.equal(brief.followUps[0].text, 'Send til kari.fiktiv@firma.example og Kari.Fiktiv@firma.example, bilde kunden-portrett.jpg', 'a lower-case word after the hyphen makes a compound');
  brief = namesBrief({ cl: { contactPerson: 'Kari Fiktiv', businessName: 'Kari Fiktiv Frisør AS' }, items: [fact('identity.brandName', 'Kari Fiktiv Frisør', 'workshop'), fact('contact.email', 'kari@fiktiv.example', 'workshop')] });
  assert.equal(brief.facts.identity.brandName, 'Kari Fiktiv Frisør', 'the card brand is kept as written');
  assert.equal(brief.facts.contact.email, 'kari@fiktiv.example');
});

test('a page named after a person never gets a route made from the role word', () => {
  const brief = namesBrief({
    cl: { contactPerson: 'Torleif Fiktivsen' },
    items: [
      ask('Om Torleif Fiktivsen', { kind: 'add', scope: 'page', area: 'page:om' }),
      ask('Torleif', { kind: 'add', scope: 'page', area: 'page:x', route: '/om-meg' }),
      ask('Om Torleif', { kind: 'keep', scope: 'page', area: 'page:Om Torleif' }),
    ],
  });
  const pages = brief.profile.website.pages;
  assert.deepEqual(pages.new.map((row) => row.title), ['Om kunden', 'kunden']);
  assert.match(pages.new[0].route, /^\/om-[0-9a-f]{6}$/, 'a hash keeps it off an existing /om page');
  assert.equal(pages.new[1].route, '/om-meg', 'a given route stays');
  assert.equal(pages.important.length, 1);
  assert.match(pages.important[0], /^\/om-[0-9a-f]{6}$/);
  assert.equal(JSON.stringify(pages).includes('/om-kunden'), false);
  assert.equal(JSON.stringify(brief).includes('Torleif'), false);
});

test("a '*' block list (defence in depth) blocks meeting phones, phone links and every 8+ digit run in meeting text; Kundedata stays", () => {
  const brief = namesBrief({
    extra: { phoneBlockKeys: ['*'] },
    bank: { generalInfo: { companyPhone: '+47 22 00 00 01' } },
    items: [
      followUp('Kampanje 01.12.2026 - 15.12.2026, orgnr 923 456 789, pris kr 12 500 000, åpent 0800-1600'),
      fact('contact.phone', '41 00 00 00', 'workshop'),
      fact('website.goal.url', 'https://wa.me/4799999999', 'workshop'),
      fact('importantLinks', 'WhatsApp https://wa.me/4799999999', 'workshop'),
    ],
  });
  // The brief-wide backstop takes every run of 8 or more digits out of meeting text while the store is unreadable.
  assert.equal(brief.followUps[0].text, 'Kampanje [nummer], orgnr [nummer], pris kr [nummer], åpent [nummer]');
  assert.equal(brief.facts.contact.phone, '+47 22 00 00 01');
  assert.equal(brief.profile.website.goal?.url, undefined);
  assert.deepEqual(brief.facts.importantLinks, []);
});

// ---------------------------------------------------------------- more places the pass covers

const KARI = { contactPerson: 'Kari Fiktivsen', contactPhone: '+47 000 00 123' };

test('the offer text goes through the name and number pass', () => {
  const brief = namesBrief({
    cl: KARI,
    extra: { offer: { id: 'o1', status: 'accepted', clientIntent: { headline: 'Kari Fiktivsen vil ha booking', wants: ['Ring Kari på 000 00 123 etter kl 16', 'Kari er skeptisk til pris'] }, contract: { summary: { title: 'Nettside for Kari Fiktivsen', scopeSummary: 'Avtale med Kari Fiktivsen' } }, products: [{ name: 'Side for Kari', includes: ['Booking for Kari Fiktivsen'] }] } },
  });
  assert.equal(brief.offer.title, 'Nettside for kunden');
  assert.equal(brief.offer.contractSummary, 'Avtale med kunden');
  assert.deepEqual(brief.offer.includes, ['Side for kunden', 'Booking for kunden']);
  assert.deepEqual(brief.offer.clientIntent, { headline: 'kunden vil ha booking', wants: ['Ring kunden på [nummer] etter kl 16', 'kunden er skeptisk til pris'] });
  assert.equal(JSON.stringify(brief).includes('Kari'), false);
});

test('important link labels, full names joined to / - ( and lower-case slugs, routes and channels are covered', () => {
  let brief = namesBrief({ cl: KARI, items: [fact('importantLinks', 'Karis Facebook https://facebook.example/salong', 'workshop'), fact('importantLinks', 'Kari Fiktivsen sin side https://example.invalid/x', 'workshop')] });
  assert.deepEqual(brief.facts.importantLinks.map((row) => [row.label, row.url]), [['kundens Facebook', 'https://facebook.example/salong'], ['kunden sin side', 'https://example.invalid/x']]);

  brief = namesBrief({ cl: KARI, items: [ask('Kari Fiktivsen/Ola sender bilder'), ask('Kari Fiktivsen-salongen og (Kari Fiktivsen)'), ask('Kari/Ola og kari.fiktivsen@salong.example')] });
  assert.deepEqual(brief.directives.map((row) => row.ask), ['kunden/Ola sender bilder', 'kunden-salongen og (kunden)', 'kunden/Ola og kari.fiktivsen@salong.example']);

  brief = namesBrief({
    cl: KARI,
    items: [
      ask('Lag en side om Kari', { scope: 'page', kind: 'add', area: 'page:om', route: '/om-kari' }),
      ask('Team-seksjon', { scope: 'section', sectionKind: 'kari-portrett', route: '/' }),
      ask('Vis bildet', { scope: 'element', area: 'page:kari hero', pageKind: 'kari' }),
      followUp('Ring tilbake'),
    ].map((row, index) => (index === 3 ? { ...row, channel: 'sms 000 00 123' } : row)),
  });
  assert.match(brief.directives[0].target.route, /^\/om-[0-9a-f]{6}$/, '"/om-kari" with area page:om never becomes the existing /om');
  assert.deepEqual(brief.profile.website.pages.new, [{ title: 'Lag en side om kunden', route: brief.directives[0].target.route, cloneFrom: '' }]);
  assert.equal(brief.directives[1].target.sectionKind, 'portrett');
  assert.equal(brief.profile.website.sections[0].sectionKind, 'portrett');
  assert.equal(brief.directives[2].target.area, 'page:kunden hero');
  assert.equal(brief.directives[2].target.pageKind, null);
  assert.equal(brief.followUps[0].channel, 'sms [nummer]');
  assert.equal(/kari/i.test(JSON.stringify(brief)), false);
});

test('names that are common words or particles, and street names, stay as written', () => {
  const cases = [
    [{ contactPerson: 'Tom Fiktivsen' }, ['Tom handlekurv viser en melding', 'Tom side skal ikke finnes']],
    [{ contactPerson: 'Live Fiktivsen' }, ['Live chat nederst til høyre', 'Live-chat på alle sider']],
    [{ contactPerson: 'Max Fiktivsen' }, ['Max tre bilder i galleriet']],
    [{ contactPerson: 'Lykke Fiktivsen' }, ['Lykke til med lanseringen står i footer']],
    [{ contactPerson: 'Jan van der Berg' }, ['Der skal kartet ligge', 'Van og lastebil i galleriet', 'Den nye forsiden skal ha video']],
    [{ contactPerson: 'Anna van den Heuvel' }, ['Den nye forsiden skal ha video']],
    [{ contactPerson: 'Karl Fiktivsen' }, ['Kartet skal vise butikken i Karl Johans gate', 'Vi holder til i Olavs gate']],
    [{ contactPerson: 'Olav Fiktivsen' }, ['Vi holder til i Olavs gate og Olav Kyrres plass']],
  ];
  for (const [cl, asks] of cases) {
    const brief = namesBrief({ cl, items: asks.map((row) => ask(row)) });
    assert.deepEqual(brief.directives.map((row) => row.ask), asks, cl.contactPerson);
  }
  const brief = namesBrief({ cl: { contactPerson: 'Jan van der Berg' }, items: [ask('Jan van der Berg vil ha video, Jan Berg også, og Jan ringer')] });
  assert.equal(brief.directives[0].ask, 'kunden vil ha video, kunden også, og kunden ringer');
  const street = namesBrief({ cl: { contactPerson: 'Karl Fiktivsen' }, items: [fact('positioning.story', 'Karl startet i Karl Johans gate i 1990', 'workshop')] });
  assert.equal(street.facts.positioning.story, 'kunden startet i Karl Johans gate i 1990');
});

test('link facts that call or message a blocked number are dropped, also from a booker meeting', () => {
  let brief = namesBrief({
    cl: KARI,
    items: [
      fact('importantLinks', 'WhatsApp https://wa.me/4700000123', 'workshop'),
      fact('website.goal.url', 'https://api.whatsapp.com/send?phone=4700000123', 'workshop'),
      fact('socials.facebook', 'https://facebook.example/00000123', 'workshop'),
      fact('importantLinks', 'Meny https://kafe.example/meny', 'workshop'),
    ],
  });
  assert.deepEqual(brief.facts.importantLinks.map((row) => row.url), ['https://kafe.example/meny']);
  assert.equal(brief.profile.website.goal?.url, undefined);
  assert.deepEqual(brief.facts.socials, {});
  assert.equal(JSON.stringify(brief).replace(/\D/g, '').includes('00000123'), false);
  brief = namesBrief({ items: [fact('website.goal.url', 'https://wa.me/4722000000', 'booker'), fact('website.goal.url', 'sms:+4722000000', 'booker')] });
  assert.equal(brief.profile.website.goal?.url, undefined);
  brief = namesBrief({ items: [fact('website.goal.url', 'https://wa.me/4722000000', 'workshop')] });
  assert.equal(brief.profile.website.goal.url, 'https://wa.me/4722000000', 'an unrelated number stays');
});

test('a call number written with narrow spaces, dashes or slashes is still a number; identity and logo text get the number pass only', () => {
  let brief = namesBrief({ cl: KARI, items: [ask('Ring 000 00 123'), ask('Ring 000–00–123'), ask('Ring 000‑00‑123'), ask('Ring 000/00/123'), ask('Ring 22 00 00 00')] });
  assert.deepEqual(brief.directives.map((row) => row.ask), ['Ring [nummer]', 'Ring [nummer]', 'Ring [nummer]', 'Ring [nummer]', 'Ring 22 00 00 00']);
  brief = namesBrief({ cl: { ...KARI, businessName: 'Kari Fiktivsen Frisør AS' }, items: [fact('identity.orgNumber', '000 00 123', 'workshop'), fact('logo.wordmarkSpec.text', 'Kari Fiktivsen Frisør 000 00 123', 'workshop'), fact('identity.brandName', 'Kari Fiktivsen Frisør', 'workshop'), fact('identity.legalName', 'Kari Frisør (Kari Fiktivsen)', 'workshop')] });
  assert.equal(brief.facts.identity.orgNumber, '[nummer]');
  assert.equal(brief.facts.logo.wordmarkSpec.text, 'Kari Fiktivsen Frisør [nummer]', 'the card brand stays, the number goes');
  assert.equal(brief.facts.identity.brandName, 'Kari Fiktivsen Frisør');
  assert.equal(brief.facts.identity.legalName, 'Kari Frisør (kunden)', 'a full name outside the card brand is replaced; a lone "Kari" in a brand stays');
});

test('a three-part name is also matched as first + last, and repeated role words are merged', () => {
  const brief = namesBrief({ cl: { contactPerson: 'Kari Marie Fiktivsen' }, items: [ask('Kari Fiktivsen sender bilder'), ask('Kari Marie Fiktivsens salong'), ask('Kari kunden ringer')] });
  assert.deepEqual(brief.directives.map((row) => row.ask), ['kunden sender bilder', 'kundens salong', 'kunden ringer']);
});

// ---------------------------------------------------------------- streets, capitals and stoplist words

test('ordinary words after a name never count as a street: "alle", "plass" and "vei" right after a name are replaced', () => {
  let brief = namesBrief({ cl: { contactPerson: 'Torleif Fiktivsen' }, items: [ask('Gi Torleif Fiktivsen alle passordene'), ask('Gi Torleif alle passordene'), ask('Torleif Fiktivsen Ola alle'), ask('Torleif vei til suksess')] });
  assert.deepEqual(brief.directives.map((row) => row.ask), ['Gi kunden alle passordene', 'Gi kunden alle passordene', 'kunden Ola alle', 'kunden vei til suksess']);
  brief = namesBrief({ cl: { contactPerson: 'Kari Fiktivsen' }, items: [ask('Send Kari alle bildene'), ask('Kari Fiktivsen plass i teamet'), ask('Karis plass i teamet')] });
  assert.deepEqual(brief.directives.map((row) => row.ask), ['Send kunden alle bildene', 'kunden plass i teamet', 'kundens plass i teamet']);
  // Real street names still stay.
  brief = namesBrief({ cl: { contactPerson: 'Olav Fiktivsen' }, items: [ask('Vi holder til i Olavs gate og Olav Kyrres plass'), ask('Butikken ligger i Karl Johans gate')] });
  assert.deepEqual(brief.directives.map((row) => row.ask), ['Vi holder til i Olavs gate og Olav Kyrres plass', 'Butikken ligger i Karl Johans gate']);
});

test('a name stored in capitals is matched as it is written in text', () => {
  const brief = namesBrief({ cl: { contactPerson: 'KARI FIKTIVSEN' }, items: [ask('Kari sender bilder'), ask('Fiktivsen ringer'), ask('KARI ringer'), ask('Kari Fiktivsen ringer')] });
  assert.deepEqual(brief.directives.map((row) => row.ask), ['kunden sender bilder', 'kunden ringer', 'kunden ringer', 'kunden ringer']);
  const hyphen = namesBrief({ cl: { contactPerson: 'ANNE-LISE FIKTIVSEN' }, items: [ask('Anne-Lise og Lise ringer')] });
  assert.equal(hyphen.directives[0].ask, 'kunden og kunden ringer');
});

test('first names that are only names are replaced; a call number written with commas is a number', () => {
  for (const first of ['Trygve', 'Sander', 'Rune', 'Bjørn', 'Siv']) {
    const brief = namesBrief({ cl: { contactPerson: `${first} Fiktivsen` }, items: [ask(`${first} sender bilder`)] });
    assert.equal(brief.directives[0].ask, 'kunden sender bilder', first);
  }
  const brief = namesBrief({ cl: { contactPhone: '+47 000 00 123' }, items: [ask('Ring 000, 00, 123'), ask('Ring 000,00,123'), ask('Ring 22, 00, 00, 00')] });
  assert.deepEqual(brief.directives.map((row) => row.ask), ['Ring [nummer]', 'Ring [nummer]', 'Ring 22, 00, 00, 00']);
});

// ---------------------------------------------------------------- next-word streets, stored-name forms and comma lists

test('a known name as the next genitive word never makes a street; real streets stay', () => {
  for (const owner of ['Anne Kristine Holt', 'Holt Kristine', 'Kristine Holt']) {
    const brief = namesBrief({ cl: { contactPerson: owner }, items: [ask('Overskrift: Kristine Holts vei til suksess'), ask('Kristine Holts plass i teamet skal vises', { scope: 'page', kind: 'add', area: 'page:team' })] });
    assert.deepEqual(brief.directives.map((row) => row.ask), ['Overskrift: kundens vei til suksess', 'kundens plass i teamet skal vises'], owner);
    assert.equal(/kristine|holt/i.test(JSON.stringify(brief)), false, owner);
  }
  let brief = namesBrief({ cl: { contactPerson: 'Kari Fiktivsen', meetingGuests: ['Ola Kundesen'] }, items: [ask('Kari Olas vei'), ask('Kari Nordmanns vei til suksess')] });
  assert.deepEqual(brief.directives.map((row) => row.ask), ['kundens vei', 'kunden Nordmanns vei til suksess']);
  brief = namesBrief({ cl: { contactPerson: 'Karl Fiktivsen' }, items: [ask('Butikken i Karl Johans gate 5'), ask('Olav Kyrres plass 3')] });
  assert.deepEqual(brief.directives.map((row) => row.ask), ['Butikken i Karl Johans gate 5', 'Olav Kyrres plass 3'], 'Johan is not a known name');
  brief = namesBrief({ cl: { contactPerson: 'Karl Fiktivsen' }, extra: { staff: [{ name: 'Johan Selgersen', role: 'sales' }] }, items: [ask('Butikken i Karl Johans gate 5')] });
  assert.equal(brief.directives[0].ask, 'Butikken i Karl Johans gate 5', 'a known name that is a street on its own keeps the street');
});

test('a hyphen or an apostrophe genitive is no street', () => {
  const brief = namesBrief({ cl: { contactPerson: 'Kari Fiktivsen' }, items: [ask('Karis gate-kjøkken'), ask('Karis torg-stand'), ask("Kari's gate code"), ask('Karis gate')] });
  assert.deepEqual(brief.directives.map((row) => row.ask), ['kundens gate-kjøkken', 'kundens torg-stand', 'kundens gate code', 'Karis gate']);
});

test('a name stored with any mix of case is matched; only real particles are skipped', () => {
  for (const stored of ['Kari fiktivsen', 'kari Fiktivsen', 'KARI fiktivsen', 'Kari FIKTIVSEN']) {
    const brief = namesBrief({ cl: { contactPerson: stored }, items: [ask('Fiktivsen sender bilder'), ask('Fiktivsens salong'), ask('Kari ringer')] });
    assert.deepEqual(brief.directives.map((row) => row.ask), ['kunden sender bilder', 'kundens salong', 'kunden ringer'], stored);
  }
  const brief = namesBrief({ cl: { contactPerson: 'Ludwig van Beethoven' }, items: [ask('Van og lastebil'), ask('Beethoven spiller'), ask('Ludwig van Beethoven kommer')] });
  assert.deepEqual(brief.directives.map((row) => row.ask), ['Van og lastebil', 'kunden spiller', 'kunden kommer']);
});

test('a name stored surname first with a comma is matched in both orders', () => {
  const brief = namesBrief({ cl: { contactPerson: 'Holt, Kristine' }, items: [ask('Kristine Holt sender bilder'), ask('Holt sender bilder'), ask('Holt Kristine ringer'), ask('Kristine sender')] });
  assert.deepEqual(brief.directives.map((row) => row.ask), ['kunden sender bilder', 'kunden sender bilder', 'kunden ringer', 'kunden sender']);
});

test('a logo text whose words stand in the card brand name is kept; without it the owner name goes', () => {
  let brief = namesBrief({ cl: { contactPerson: 'Kari Fiktivsen', businessName: 'Kari Fiktivsen Frisør' }, items: [fact('logo.wordmarkSpec.text', 'Kari Fiktivsen', 'workshop')] });
  assert.equal(brief.facts.logo.wordmarkSpec.text, 'Kari Fiktivsen');
  brief = namesBrief({ cl: { contactPerson: 'Kari Fiktivsen' }, bank: { generalInfo: { companyName: 'Kari Fiktivsen Frisør AS' } }, items: [fact('logo.wordmarkSpec.text', 'Kari Fiktivsen', 'workshop')] });
  assert.equal(brief.facts.logo.wordmarkSpec.text, 'Kari Fiktivsen', 'a Kundedata brand counts too');
  brief = namesBrief({ cl: { contactPerson: 'Kari Fiktivsen', businessName: 'Eksempel Salong AS' }, items: [fact('logo.wordmarkSpec.text', 'Kari Fiktivsen', 'workshop')] });
  assert.equal(brief.facts.logo.wordmarkSpec.text, 'kunden');
});

test('in a comma list only the piece that holds the blocked number is replaced', () => {
  const brief = namesBrief({ cl: { contactPhone: '+47 000 00 123' }, items: [ask('Numrene er 22 33 44 55, 000 00 123'), ask('Åpent 9-16, 000 00 123'), ask('Priser 450, 550, 650. Ring 000 00 123'), ask('Ring 000, 00, 123')] });
  assert.deepEqual(brief.directives.map((row) => row.ask), ['Numrene er 22 33 44 55, [nummer]', 'Åpent 9-16, [nummer]', 'Priser 450, 550, 650. Ring [nummer]', 'Ring [nummer]']);
});

// ---------------------------------------------------------------- source fixes and the brief-wide backstop

test('titles and descriptions after a stored name are no name parts', () => {
  const cases = [
    ['Ola Kundesen, daglig leder', ['Daglig leder skal ha eget bilde', 'Daglig drift vises på forsiden', 'Ola sender bilder'], ['Daglig leder skal ha eget bilde', 'Daglig drift vises på forsiden', 'kunden sender bilder']],
    ['Ola Kundesen fra regnskap', ['Fra mandag skal siden være oppe', 'Regnskap og lønn som tjeneste'], ['Fra mandag skal siden være oppe', 'Regnskap og lønn som tjeneste']],
    ['Kari Fiktivsen og mannen', ['Mannen bak disken', 'Kari sender bilder'], ['Mannen bak disken', 'kunden sender bilder']],
    ['Torleif Selgersen - salgssjef', ['Salgssjef ringer', 'Torleif Selgersen ringer'], ['Salgssjef ringer', 'kunden ringer']],
  ];
  for (const [stored, asks, expected] of cases) {
    const brief = namesBrief({ cl: { contactPerson: stored }, items: asks.map((row) => ask(row)) });
    assert.deepEqual(brief.directives.map((row) => row.ask), expected, stored);
  }
});

test('a stop-word surname or an apostrophe genitive as the next word still makes no street', () => {
  let brief = namesBrief({ cl: { contactPerson: 'Anne Kari Berg' }, items: [ask('Kari Bergs plass i teamet'), ask('Kari Bergs vei til suksess')] });
  assert.deepEqual(brief.directives.map((row) => row.ask), ['kunden Bergs plass i teamet', 'kunden Bergs vei til suksess']);
  brief = namesBrief({ cl: { contactPerson: 'Anne Kristine Holt' }, items: [ask("Kristine Holt's plass i teamet"), ask('Kristine Holt’s plass i teamet')] });
  assert.deepEqual(brief.directives.map((row) => row.ask), ['kundens plass i teamet', 'kundens plass i teamet']);
});

test('names stored surname first, without a space after the comma or in reverse order, are matched', () => {
  let brief = namesBrief({ cl: { contactPerson: 'Holt,Kristine' }, items: [ask('Kristine sender bilder og Holt ringer; Kristine Holt kommer')] });
  assert.equal(brief.directives[0].ask, 'kunden sender bilder og kunden ringer; kunden kommer');
  brief = namesBrief({ cl: { contactPerson: 'Holt, Anne Kristine' }, items: [ask('anne holt ringer; Anne Holt ringer')] });
  assert.equal(brief.directives[0].ask, 'kunden ringer; kunden ringer');
  brief = namesBrief({ cl: { contactPerson: 'Fiktivsen Kari' }, items: [ask('kari fiktivsen ringer')] });
  assert.equal(brief.directives[0].ask, 'kunden ringer');
});

test('every Unicode space and dash joins a call number; a copy split by commas goes too', () => {
  const variants = ['000 00 123', '000 00 123', '000—00—123', '000 00\n123', '000 00 123', '000 00 123'];
  const brief = namesBrief({ cl: { contactPhone: '+47 000 00 123' }, items: [...variants.map((row) => ask(`Ring ${row} i dag`)), ask('Tlf 000 00 123, 000, 00, 123')] });
  assert.deepEqual(brief.directives.map((row) => row.ask), [...variants.map(() => 'Ring [nummer] i dag'), 'Tlf [nummer], [nummer]']);
});

const SEPARATED = {
  thin: '000 00 123',
  figure: '000 00 123',
  nbsp: '000 00 123',
  newline: '000 00\n123',
  enDash: '000–00–123',
  dots: '000.00.123',
  colon: '000:00:123',
  mixed: '+47 (000) -00. 123',
  digits: '0 0 0 0 0 1 2 3',
  glued: '4700000123',
};
const NAMES = ['Kari  Marie Fiktivsen', 'KARI FIKTIVSEN', 'kari fiktivsen', 'Fiktivsen Kari', 'Fiktivsen,\nKari', 'ｋａｒｉ ｆｉｋｔｉｖｓｅｎ'];

function digitCollapsed(value) {
  return String(value).replace(/(?<=\d)[^\p{L}\d]{1,4}(?=\d)/gu, '');
}

// Strings of the brief with their key; ids and hashes are machine values (a fact id is f-<12 hex>).
function textStrings(value, key = '', out = []) {
  if (typeof value === 'string') {
    if (!['id', 'factId', 'meetingId', 'supersededBy', 'sha256', 'inputHash', 'promptHash'].includes(key)) out.push(value);
  } else if (Array.isArray(value)) value.forEach((row) => textStrings(row, key, out));
  else if (value && typeof value === 'object') Object.entries(value).forEach(([name, row]) => textStrings(row, name, out));
  return out;
}

function folded(value) {
  return String(value).normalize('NFKC').toLowerCase().replace(/[\s\p{Zs}]+/gu, ' ');
}

test('the brief-wide backstop: no blocked number in any digit-collapsed string and no known full name anywhere', () => {
  const texts = [];
  for (const number of Object.values(SEPARATED)) texts.push(`Ring ${number} i morgen`);
  for (const name of NAMES) texts.push(`${name} vil ha blå knapp`);
  let index = 0;
  const pick = () => texts[index++ % texts.length];
  const items = [];
  for (let round = 0; round < texts.length; round += 1) {
    const text = pick();
    items.push(
      ask(text, { area: 'hero', quote: text }),
      { ...ask(text), type: 'iteration', id: `it-${round}` },
      { ...followUp(text), channel: `sms ${Object.values(SEPARATED)[round % 10]}`, dueAt: text },
      { ...BASE, id: `pr-${round}`, type: 'promise', featureKey: 'booking', text, quote: text },
      { ...BASE, id: `rq-${round}`, type: 'request', kind: 'content', text, quote: text },
      { ...BASE, id: `oq-${round}`, type: 'openQuestion', text, quote: text },
      { ...BASE, id: `ap-${round}`, type: 'approvalSignal', text, quote: text },
      fact('positioning.story', text, 'workshop'),
      fact('website.goal.text', text, 'workshop'),
      fact('importantLinks', `${text} https://kafe.example/x`, 'workshop'),
      fact('products.productFacts', text, 'workshop'),
      fact('positioning.services', `${text} ${round}`, 'workshop'),
      fact('previewFeedback', text, 'workshop'),
      fact('contact.address', text, 'workshop'),
      fact('logo.wordmarkSpec.text', text, 'workshop'),
      { ...fact('claims.stats', '5', 'workshop'), number: 5, unit: text, label: text },
    );
  }
  const brief = namesBrief({
    cl: { contactPerson: 'Kari Marie Fiktivsen', contactPhone: '+47 000 00 123', businessName: 'Eksempel Kafe AS' },
    items,
    extra: {
      projectDocument: { todos: texts.map((text, row) => ({ id: `t${row}`, category: ['Innhold', 'Utenfor scope', 'Åpne beslutninger'][row % 3], title: text, detail: text })) },
      offer: { id: 'o1', status: 'accepted', products: [{ name: texts[0], includes: texts }], clientIntent: { headline: texts[11], wants: texts } },
      changeRequests: texts.map((text, row) => ({ id: `c${row}`, type: 'text', title: text, status: 'open' })),
      seo: { agreedKeywords: texts.map((text) => ({ keyword: 'frisør', status: 'approved', source: 'transcript', quote: text })) },
      media: texts.map((text, row) => ({ id: `m${row}`, bucket: 'gallery', fileName: `bilde-${row}.jpg`, credit: text })),
    },
  });
  const all = textStrings(brief);
  const names = ['kari fiktivsen', 'fiktivsen kari', 'kari marie fiktivsen'];
  for (const value of all) {
    assert.equal(digitCollapsed(value).includes('00000123'), false, `number in ${JSON.stringify(value)}`);
    for (const name of names) assert.equal(folded(value).includes(name), false, `name in ${JSON.stringify(value)}`);
  }
  assert.ok(brief.stats.backstopRedactions > 0, 'the backstop caught what the field pass missed');
});

test('the backstop leaves Kundedata and admin-review values alone and counts nothing on a clean brief', () => {
  const clean = namesBrief({ cl: { contactPerson: 'Kari Fiktivsen', contactPhone: '+47 000 00 123' }, items: [ask('Bytt hero-bildet')] });
  assert.equal(clean.stats.backstopRedactions, 0);
  const brief = assembleBrief({
    client: { id: 'syn-exempt', contactPerson: 'Kari Fiktivsen', contactPhone: '+47 000 00 123' },
    sources: sources({ generalInfo: { companyPhone: '000:00:123' }, websiteCreatorQuestions: { businessStory: 'Kari Fiktivsen startet salongen', mainCtaUrl: 'tel:000:00:123' } }),
    extraction: { items: [fact('positioning.audience', 'Ring 000:00:123', 'workshop'), fact('positioning.toneOfVoice', 'Som Kari Fiktivsen', 'workshop')] },
    reviews: { facts: { 'positioning.toneOfVoice': { status: 'accepted', value: 'Varm, slik Kari Fiktivsen snakker', by: 'anna', at: '2026-12-01T10:00:00.000Z' } } },
    now: new Date('2026-12-04T03:00:00Z'),
  });
  assert.equal(brief.facts.contact.phone, '000:00:123', 'Kundedata phone');
  assert.equal(brief.facts.positioning.story, 'Kari Fiktivsen startet salongen', 'Kundedata story');
  assert.equal(brief.facts.positioning.toneOfVoice, 'Varm, slik Kari Fiktivsen snakker', 'admin review value');
  assert.equal(brief.profile.website.goal.url, 'tel:000:00:123', 'Kundedata goal link in the profile');
  assert.equal(brief.facts.positioning.audience, 'Ring [nummer]', 'a meeting value with the same number is not exempt');
  assert.equal(brief.factSources['positioning.audience'].quote, 'Ring [nummer]');
});

// dueAt, project-document scope rows, dashes and accents in names, number values, published
// fields, newline lists, placeholder numbers and the admin kind.
const FIXED_NOW = new Date('2026-12-04T03:00:00Z');
function fixtureBrief({ cl = {}, items = [], extra = {}, reviews = {} } = {}) {
  return assembleBrief({
    client: { id: 'syn-r8', contactPerson: 'Kari Fiktivsen', contactPhone: '+47 000 00 123', businessName: 'Eksempel Salong AS', ...cl },
    sources: { ...sources({}), ...extra },
    extraction: { items },
    reviews,
    now: FIXED_NOW,
  });
}

test('a follow-up due text (LLM free text) loses names and numbers in the brief and in the markdown', () => {
  const brief = fixtureBrief({ items: [
    { ...followUp('Sende tilbud'), dueAt: 'etter Kari Fiktivsen er tilbake' },
    { ...followUp('Ringe kunden'), dueAt: 'fredag, ring 000 00 123' },
    { ...followUp('Ringe igjen'), dueAt: 'fredag, ring 000·00·123' },
  ] });
  assert.deepEqual(brief.followUps.map((row) => row.dueAt), ['etter kunden er tilbake', 'fredag, ring [nummer]', 'fredag, ring [nummer]']);
  const md = renderBriefMarkdown(brief);
  assert.equal(md.includes('Kari Fiktivsen'), false);
  assert.equal(digitCollapsed(md).includes('00000123'), false);
  assert.equal(validateDeliveryBrief(brief).valid, true, JSON.stringify(validateDeliveryBrief(brief).errors));
});

test('out-of-scope rows from the project document are meeting text in the brief and in the profile', () => {
  const brief = fixtureBrief({ extra: { projectDocument: { todos: [
    { id: 't1', category: 'Utenfor scope', title: 'Ingen SMS-varsling til 000·00·123', detail: 'x' },
    { id: 't2', category: 'Utenfor scope', title: 'Ikke egen side for Ｋａｒｉ Ｆｉｋｔｉｖｓｅｎ', detail: 'y' },
  ] } } });
  const expected = ['Ingen SMS-varsling til [nummer]', 'Ikke egen side for kunden'];
  assert.deepEqual(brief.outOfScope.map((row) => row.title), expected);
  assert.deepEqual(brief.profile.website.outOfScope, expected);
  assert.equal(brief.profile.factSources['website.outOfScope'].kind, 'plan');
  assert.notEqual(brief.profile.setBy['website.outOfScope'], 'client');
  assert.match(brief.profile.setBy['website.outOfScope'], SET_BY_RE);
  assert.equal(validateDeliveryBrief(brief).valid, true, JSON.stringify(validateDeliveryBrief(brief).errors));
});

test('a dash between letters is a space in full names, in both layers and both directions', () => {
  const cases = [
    ['Anne Kari Berg', 'Anne-Kari Berg ringer'],
    ['Anne-Kari Berg', 'Anne Kari Berg ringer'],
    ['Anne-Kari Berg', 'Anne‐Kari Berg ringer'],
  ];
  for (const [stored, text] of cases) {
    const opts = { names: [{ name: stored, role: 'client' }], brandValues: ['Eksempel Kafe AS'], phoneBlockKeys: ['00000123'] };
    assert.equal(buildRedactor(opts).text(text), 'kunden ringer', `field pass ${stored} / ${text}`);
    assert.equal(createBackstop(opts).clean(text), 'kunden ringer', `backstop ${stored} / ${text}`);
  }
  const brief = fixtureBrief({ cl: { contactPerson: 'Anne Kari Berg' }, items: [ask('Anne-Kari Berg vil ha blå knapp')] });
  assert.equal(brief.directives[0].ask, 'kunden vil ha blå knapp');
});

test('full names match without accents in both layers and map back over the whole original span', () => {
  const run = (stored, text) => {
    const opts = { names: [{ name: stored, role: 'client' }], brandValues: [], phoneBlockKeys: [] };
    return [buildRedactor(opts).text(text), createBackstop(opts).clean(text)];
  };
  assert.deepEqual(run('André Kundesen', 'Andre Kundesen ringer'), ['kunden ringer', 'kunden ringer']);
  assert.deepEqual(run('André Kundesen', 'ANDRE KUNDESEN ringer'), ['kunden ringer', 'kunden ringer']);
  assert.deepEqual(run('Andre Kundesen', 'André Kundesen ringer'), ['kunden ringer', 'kunden ringer']);
  assert.deepEqual(run('André Kundesen', 'Andre\u0301 Kundese\u0301n ringer'), ['kunden ringer', 'kunden ringer']);
  assert.deepEqual(run('André Kundesen', 'Andre Kundesens bilder'), ['kundens bilder', 'kundens bilder']);
  const brief = fixtureBrief({ cl: { contactPerson: 'André Kundesen' }, items: [ask('Andre Kundesen skal stå i heroen')] });
  assert.equal(brief.directives[0].ask, 'kunden skal stå i heroen');
  // A single name part still follows the per-field rules (accents are for full names only).
  assert.deepEqual(run('André Kundesen', 'Andre ringer'), ['Andre ringer', 'Andre ringer']);
});

test('a number value that holds a blocked key drops its stat, and the stat sources follow their entries', () => {
  const blocked = { ...fact('claims.stats', '40000123', 'workshop'), number: 40000123, unit: '', label: 'mobil', quote: 'ring meg på 40000123 etter fem' };
  const kept = { ...fact('claims.stats', '25', 'workshop'), number: 25, unit: 'år', label: 'erfaring', quote: '25 år' };
  const brief = fixtureBrief({ cl: { contactPhone: '400 00 123' }, items: [blocked, kept] });
  assert.deepEqual(brief.facts.claims.stats.map((row) => row.value), [25]);
  assert.equal(brief.factSources['claims.stats[0]'].factId, kept.id);
  assert.equal(brief.factSources['claims.stats[1]'], undefined);
  assert.equal(validateDeliveryBrief(brief).valid, true, JSON.stringify(validateDeliveryBrief(brief).errors));
  assert.ok(brief.stats.backstopRedactions >= 1);
  assert.equal(JSON.stringify(brief).includes('40000123'), false);
  // Sizes and counts are machine numbers and stay.
  const plain = { facts: { media: { manifest: [{ id: 'm1', fileName: 'a.jpg', bytes: 140000123 }] } }, transcripts: [{ meetingId: 'm', chars: 40000123 }] };
  assert.equal(backstopBrief(plain, { phoneBlockKeys: ['40000123'] }), 0);
  assert.equal(plain.facts.media.manifest[0].bytes, 140000123);
  assert.equal(plain.transcripts[0].chars, 40000123);
});

test('published fields never carry a role word: keywords are dropped and credits emptied; file names and change requests keep it', () => {
  const brief = fixtureBrief({ extra: {
    seo: { agreedKeywords: [{ keyword: 'fotograf kari fiktivsen', status: 'approved', source: 'sales' }, { keyword: 'portrett oslo', status: 'approved', source: 'sales' }, { keyword: 'ring 000 00 123', status: 'approved', source: 'sales' }] },
    media: [{ id: 'a1', source: 'portal', bucket: 'gallery', fileName: 'Kari Fiktivsen portrett.jpg', credit: 'Foto: Kari Fiktivsen', mime: 'image/jpeg', bytes: 1000, sha256: 'b'.repeat(64) },
      { id: 'a2', source: 'portal', bucket: 'gallery', fileName: 'salong.jpg', credit: 'Foto: Eksempel Studio', mime: 'image/jpeg', bytes: 1000, sha256: 'c'.repeat(64) }],
    changeRequests: [{ id: 'c1', type: 'text', title: 'Bytt navn til Kari Fiktivsen på om-siden', status: 'open' }],
  } });
  assert.deepEqual(brief.seo.agreedKeywords.map((row) => row.keyword), ['portrett oslo']);
  assert.deepEqual(brief.facts.media.manifest.map((row) => row.credit), ['', 'Foto: Eksempel Studio']);
  assert.equal(brief.facts.media.manifest[0].fileName, 'kunden portrett.jpg');
  assert.equal(brief.changeRequests[0].title, 'Bytt navn til kunden på om-siden');
  assert.ok(brief.stats.backstopRedactions >= 5, `count ${brief.stats.backstopRedactions}`);
});

test('a newline ends a phone run: list lines and opening hours stay, only the number goes', () => {
  const opts = { names: [], brandValues: [], phoneBlockKeys: ['22000000', '40000123'] };
  const redactor = buildRedactor(opts);
  const stop = createBackstop(opts);
  const both = (text) => stop.clean(redactor.text(text));
  assert.equal(both('1. 490\n2. 990\n3. 400 00 123'), '1. 490\n2. 990\n3. [nummer]');
  assert.equal(both('Åpent 10-16\n22 00 00 00'), 'Åpent 10-16\n[nummer]');
  assert.equal(both('Priser:\n- 490\n- 990\nRing 400 00 123'), 'Priser:\n- 490\n- 990\nRing [nummer]');
  assert.equal(stop.clean('1. 490\n2. 990\n3. 400 00 123'), '1. 490\n2. 990\n3. [nummer]');
  // A number split by a newline is still caught (by the backstop).
  assert.equal(both('Ring 400 00\n123 i dag'), 'Ring [nummer] i dag');
  // Digits glued to the key belong to the same written number.
  assert.equal(stop.clean('Kr 400 001 230'), 'Kr [nummer]');
});

test('a placeholder number (one digit repeated) never makes a block key and never redacts', () => {
  for (const value of ['000 00 000', '00000000', '11111111', '+47 00000000', '0047 99999999']) assert.equal(phoneDigitsKey(value), '', value);
  assert.equal(phoneDigitsKey('+47 000 00 123'), '00000123');
  const opts = { names: [], brandValues: [], phoneBlockKeys: ['00000000', '11111111'] };
  for (const text of ['Kr 400 001 230', 'Kr 4 000 000 000', 'Org.nr 911 111 111']) {
    assert.equal(buildRedactor(opts).text(text), text);
    assert.equal(createBackstop(opts).clean(text), text);
  }
  const brief = fixtureBrief({ cl: { contactPhone: '000 00 000' }, items: [ask('Kr 400 001 230 og Kr 4 000 000 000 i måneden')] });
  assert.equal(brief.directives[0].ask, 'Kr 400 001 230 og Kr 4 000 000 000 i måneden');
});

test('an admin review value is kind admin in factSources, whatever the fact came from', () => {
  const brief = fixtureBrief({
    items: [fact('positioning.toneOfVoice', 'Som en venn', 'workshop')],
    reviews: { facts: { 'positioning.toneOfVoice': { status: 'accepted', value: 'Varm og rolig', by: 'anna', at: '2026-12-01T10:00:00.000Z' } } },
  });
  assert.equal(brief.facts.positioning.toneOfVoice, 'Varm og rolig');
  assert.equal(brief.factSources['positioning.toneOfVoice'].kind, 'admin');
});

test('a string the backstop changes nothing in keeps its exact form and is not counted', () => {
  const nfd = 'Ga\u030Arden.jpg';
  const brief = { facts: { media: { manifest: [{ id: 'a', fileName: nfd }] } }, seo: { agreedKeywords: [{ keyword: 'frisør i ås', status: 'approved' }] }, stats: {} };
  assert.equal(backstopBrief(brief, { names: [{ name: 'Kari Fiktivsen', role: 'client' }], phoneBlockKeys: ['40000123'] }), 0);
  assert.equal(brief.facts.media.manifest[0].fileName, nfd);
});

test('the per-field pass replaces only the blocked key and the separators inside it; other digit groups stay', () => {
  const redactor = buildRedactor({ names: [], brandValues: [], phoneBlockKeys: ['40000123', '00000123'] });
  const cases = [
    ['kl. 10.00 - 16.00 / 400 00 123', 'kl. 10.00 - 16.00 / [nummer]'],
    ['Man-fre 09-17 (400 00 123)', 'Man-fre 09-17 ([nummer])'],
    ['Tlf 000 00 123, 000, 00, 123', 'Tlf [nummer], [nummer]'],
    ['000 00 123 eller 22 00 00 00', '[nummer] eller 22 00 00 00'],
    ['1. 490\n2. 990\n3. 400 00 123', '1. 490\n2. 990\n3. [nummer]'],
    ['Åpent 10–16 400 00 123', 'Åpent 10–16 [nummer]'],
    ['22 33 44 55, 000 00 123', '22 33 44 55, [nummer]'],
    // The country code and digits glued to the key belong to the number.
    ['Ring +47 000 00 123', 'Ring [nummer]'],
    ['Ring 0047 400 00 123', 'Ring [nummer]'],
    ['Ring 4700000123', 'Ring [nummer]'],
    ['+47 (000) -00. 123', '[nummer]'],
    ['Kr 400 001 230', 'Kr [nummer]'],
  ];
  for (const [text, expected] of cases) assert.equal(redactor.text(text), expected, text);
  const brief = fixtureBrief({ cl: { contactPhone: '400 00 123' }, items: [ask('Åpent kl. 10.00 - 16.00 / 400 00 123'), ask('Man-fre 09-17 (400 00 123)')] });
  assert.deepEqual(brief.directives.map((row) => row.ask), ['Åpent kl. 10.00 - 16.00 / [nummer]', 'Man-fre 09-17 ([nummer])']);
});

// Names inside e-mail addresses, URLs and domains, hyphenated brands, ø/æ in names, admin sources.
test('a name inside an e-mail address, URL or domain is never changed, in meeting facts, the CMS setup or Kundedata', () => {
  const MBASE = { meetingId: 'm-sales', purpose: 'sales', startedAt: '2026-11-10T09:00:00Z', status: 'active', confidence: 0.9, speaker: 'Kunde' };
  const brief = assembleBrief({
    client: { id: 'syn-mtg', contactPerson: 'Kari Fiktivsen', businessName: 'Eksempel Salong AS', phone: '400 00 123' },
    sources: { ...sources({}), cmsSetup: { siteId: 's1', productionDomain: 'kari-fiktivsen.example', seller: { legalName: '', orgNumber: '' }, approval: { clientApprovedAt: '' } }, phoneBlockKeys: ['40000123'], knownNames: [{ name: 'Kari Fiktivsen', role: 'client' }] },
    extraction: { items: [
      { ...MBASE, id: 'f-000000000001', type: 'fact', path: 'contact.email', value: 'kari-fiktivsen@mail.example', quote: 'mailen er kari-fiktivsen@mail.example' },
      { ...MBASE, id: 'f-000000000002', type: 'fact', path: 'socials.instagram', value: 'https://instagram.example/kari-fiktivsen', quote: 'instagram kari-fiktivsen' },
      { ...MBASE, id: 'f-000000000003', type: 'fact', path: 'importantLinks', value: 'https://kari-fiktivsen.example/booking', quote: 'booking på kari-fiktivsen.example' },
      { ...MBASE, id: 'f-000000000004', type: 'fact', path: 'positioning.story', value: 'Kari Fiktivsen ringer, se kari-fiktivsen.example', quote: 'Kari Fiktivsen ringer' },
    ] },
    reviews: {},
    now: FIXED_NOW,
  });
  assert.equal(brief.facts.contact.email, 'kari-fiktivsen@mail.example');
  assert.equal(brief.facts.socials.instagram, 'https://instagram.example/kari-fiktivsen');
  assert.equal(brief.facts.importantLinks[0].url, 'https://kari-fiktivsen.example/booking');
  assert.equal(brief.facts.importantLinks[0].label, 'https://kari-fiktivsen.example/booking');
  assert.equal(brief.facts.importantLinks[0].quote, 'booking på kari-fiktivsen.example');
  assert.equal(brief.cmsSetup.productionDomain, 'kari-fiktivsen.example');
  assert.equal(brief.facts.positioning.story, 'kunden ringer, se kari-fiktivsen.example');
  assert.equal(validateDeliveryBrief(brief).valid, true, JSON.stringify(validateDeliveryBrief(brief).errors));
});

test('Kundedata addresses, a hyphenated brand and published fields keep their names; free text does not (A/B case)', () => {
  const MBASE = { meetingId: 'm-sales', purpose: 'sales', startedAt: '2026-11-10T09:00:00Z', status: 'active', confidence: 0.9, speaker: 'Kunde' };
  const brief = assembleBrief({
    client: { id: 'syn-ab', contactPerson: 'Kari Fiktivsen', businessName: 'Fiktivsen Foto AS', legalName: 'Fiktivsen Foto AS', phone: '400 00 123', orgNumber: '912345678', language: 'no' },
    sources: {
      ...sources({
        generalInfo: { companyName: 'Fiktivsen Foto', companyPhone: '400 00 123', companyEmail: 'post@kari-fiktivsen.example', companyAddress: 'Storgata 1, 0155 Oslo', extraLinks: [{ name: 'Bestill time hos Kari Fiktivsen', url: 'https://kari-fiktivsen.example/booking' }] },
        websiteCreatorQuestions: { businessWhat: 'Kari Fiktivsen tar portretter. Ring 400 00 123.', businessStory: 'Startet i 1999.', mainCtaText: 'Ring Kari Fiktivsen', mainCtaUrl: 'tel:+4740000123' },
      }),
      media: [{ id: 'a1', source: 'portal', bucket: 'gallery', fileName: 'Kari Fiktivsen portrett.jpg', credit: 'Foto: Kari Fiktivsen', mime: 'image/jpeg', bytes: 1000, sha256: 'b'.repeat(64), url: 'https://hub.example/m/a1?exp=1733312345678&sig=ab12' }],
      seo: { agreedKeywords: [{ keyword: 'fotograf kari fiktivsen', status: 'approved', source: 'sales' }, { keyword: 'portrett oslo', status: 'approved', source: 'sales' }] },
      cmsSetup: { siteId: 's1', productionDomain: 'kari-fiktivsen.example', seller: { legalName: '', orgNumber: '' }, approval: { clientApprovedAt: '' } },
      changeRequests: [{ id: 'c1', type: 'text', title: 'Bytt navn til Kari Fiktivsen på om-siden', status: 'open' }],
      projectDocument: { todos: [{ id: 't1', category: 'Sider og innhold', title: 'Om-side for Kari Fiktivsen', detail: 'Kunden vil ha portrett' }] },
      phoneBlockKeys: ['40000123'],
      knownNames: [{ name: 'Kari Fiktivsen', role: 'client' }, { name: 'Torleif Selgersen', role: 'sales' }],
    },
    extraction: { items: [{ ...MBASE, id: 'd-000000000001', type: 'directive', kind: 'change', scope: 'element', area: 'hero', ask: 'Bytt bildet i heroen', quote: 'bytt bildet' }] },
    reviews: {},
    now: FIXED_NOW,
  });
  assert.equal(brief.cmsSetup.productionDomain, 'kari-fiktivsen.example');
  assert.equal(brief.facts.contact.email, 'post@kari-fiktivsen.example');
  assert.equal(brief.facts.importantLinks[0].url, 'https://kari-fiktivsen.example/booking');
  assert.deepEqual(brief.seo.agreedKeywords.map((row) => row.keyword), ['portrett oslo']);
  assert.equal(brief.facts.media.manifest[0].credit, '');
  assert.equal(brief.facts.media.manifest[0].fileName, 'kunden portrett.jpg');
  assert.equal(brief.changeRequests[0].title, 'Bytt navn til kunden på om-siden');
  assert.equal(brief.todos[0].title, 'Om-side for kunden');
  const strings = textStrings(brief).filter((value) => /kunden\.example|kunden@|\/kunden(?![\p{L}])/u.test(value));
  assert.deepEqual(strings, []);
});

test('the name passes skip e-mail addresses, URLs, domains and a hyphenated brand, but not free text', () => {
  const plain = { names: [{ name: 'Kari Fiktivsen', role: 'client' }], brandValues: ['Eksempel Salong AS', 'eksempel.no'], phoneBlockKeys: ['40000123'] };
  const branded = { ...plain, brandValues: ['Kari-Fiktivsen AS', 'kari-fiktivsen.example'] };
  const both = (opts, text) => [buildRedactor(opts).text(text), createBackstop(opts).clean(text)];
  for (const text of ['kari-fiktivsen@mail.example', 'https://www.facebook.example/kari-fiktivsen', 'https://kari-fiktivsen.example/booking', 'instagram.example/kari-fiktivsen', 'Se kari-fiktivsen.example', 'post@kari-fiktivsen.example', 'www.kari-fiktivsen.example', '(kari.fiktivsen@example.no)']) {
    assert.deepEqual(both(plain, text), [text, text], text);
  }
  assert.deepEqual(both(branded, 'Velkommen til Kari-Fiktivsen'), ['Velkommen til Kari-Fiktivsen', 'Velkommen til Kari-Fiktivsen']);
  assert.deepEqual(both(branded, 'Kari-Fiktivsen AS leverer'), ['Kari-Fiktivsen AS leverer', 'Kari-Fiktivsen AS leverer']);
  // Free text is still replaced, also next to an address; a file name is text.
  assert.deepEqual(both(plain, 'Kari Fiktivsen ringer'), ['kunden ringer', 'kunden ringer']);
  assert.deepEqual(both(plain, 'Kari-Fiktivsen ringer'), ['kunden ringer', 'kunden ringer']);
  assert.deepEqual(both(plain, 'Kari Fiktivsen,post@kari-fiktivsen.example'), ['kunden,post@kari-fiktivsen.example', 'kunden,post@kari-fiktivsen.example']);
  assert.deepEqual(both(plain, 'kari-fiktivsen.jpg'), ['kunden.jpg', 'kunden.jpg']);
  // The number pass still applies inside URLs.
  assert.deepEqual(both(plain, 'https://wa.me/4740000123'), ['https://wa.me/[nummer]', 'https://wa.me/[nummer]']);
  const stop = createBackstop(plain);
  assert.equal(stop.clean('tel:+47 400 00 123'), 'tel:+47 [nummer]');
});

test('ø, æ, å and other letters without a mark match their plain form in full names, both ways', () => {
  const run = (stored, text) => {
    const opts = { names: [{ name: stored, role: 'client' }], brandValues: [], phoneBlockKeys: [] };
    return [buildRedactor(opts).text(text), createBackstop(opts).clean(text)];
  };
  assert.deepEqual(run('Marit Bjørnstad', 'Marit Bjornstad ringer'), ['kunden ringer', 'kunden ringer']);
  assert.deepEqual(run('Marit Bjornstad', 'Marit Bjørnstad ringer'), ['kunden ringer', 'kunden ringer']);
  assert.deepEqual(run('Kjell Kjæråsen', 'Kjell Kjaerasen ringer'), ['kunden ringer', 'kunden ringer']);
  assert.deepEqual(run('Kjell Kjaerasen', 'KJELL KJÆRÅSEN ringer'), ['kunden ringer', 'kunden ringer']);
  assert.deepEqual(run('Hans Weiß', 'Hans Weiss ringer'), ['kunden ringer', 'kunden ringer']);
});

test('an admin review value drops the meeting quote, speaker and meeting from its source and keeps the fact id', () => {
  const item = fact('positioning.toneOfVoice', 'Som en venn', 'workshop');
  const brief = fixtureBrief({
    items: [item],
    reviews: { facts: { 'positioning.toneOfVoice': { status: 'accepted', value: 'Varm og rolig', by: 'anna', at: '2026-12-01T10:00:00.000Z' } } },
  });
  const source = brief.factSources['positioning.toneOfVoice'];
  assert.equal(source.kind, 'admin');
  assert.equal(source.factId, item.id);
  for (const key of ['quote', 'speaker', 'meetingId', 'quoteVerified', 'purpose', 'confidence']) assert.equal(key in source, false, key);
  assert.equal(validateDeliveryBrief(brief).valid, true, JSON.stringify(validateDeliveryBrief(brief).errors));
});

// The admin logo source and the "domain" key.
test('an admin review of the logo text leaves no meeting quote in the logo source', () => {
  const brief = fixtureBrief({
    items: [fact('logo.wordmarkSpec.text', 'Salong Eksempel', 'workshop')],
    reviews: { facts: { 'logo.wordmarkSpec.text': { status: 'accepted', value: 'Eksempel', by: 'anna', at: '2026-12-01T10:00:00.000Z' } } },
  });
  assert.equal(brief.facts.logo.wordmarkSpec.text, 'Eksempel');
  assert.deepEqual(brief.facts.logo.wordmarkSpec.source, { kind: 'admin' });
  assert.equal(validateDeliveryBrief(brief).valid, true, JSON.stringify(validateDeliveryBrief(brief).errors));
});

test('a plain "domain" key is no address key; a one-token address value keeps a name only when it looks like an address', () => {
  const opts = { names: [{ name: 'Kari Fiktivsen', role: 'client' }], phoneBlockKeys: ['40000123'] };
  const brief = {
    facts: { claims: { regulated: { domain: 'Kari-Fiktivsen' } }, contact: { email: 'Kari-Fiktivsen' } },
    cmsSetup: { productionDomain: 'kari-fiktivsen.example' },
    seo: { url: 'Fiktivsen,Kari', handle: 'kari-fiktivsen' },
  };
  backstopBrief(brief, opts);
  assert.equal(brief.facts.claims.regulated.domain, 'kunden');
  assert.equal(brief.facts.contact.email, 'kunden', 'a capitalised one-token name at an e-mail key is a name');
  assert.equal(brief.cmsSetup.productionDomain, 'kari-fiktivsen.example');
  assert.equal(brief.seo.url, 'kunden');
});

test('the profile is trimmed before directives and media: a brief that fits without the profile keeps every directive and media entry', async () => {
  const { MAX_BRIEF_BYTES, storedBytes } = await import('../lib/delivery-brief/store.js');
  const ask = (i) => `Endre teksten i seksjon ${i} slik at den forklarer tilbudet tydeligere, med kortere setninger, en tydelig knapp til bestilling og et bilde av lokalet som viser stemningen bedre enn dagens bilde gjør nå.`;
  for (const [directiveCount, mediaCount] of [[160, 400], [230, 60], [300, 20]]) {
    const items = Array.from({ length: directiveCount }, (_, i) => ({ id: `dir-${String(i).padStart(12, '0')}`, type: 'directive', kind: 'change', scope: i % 4 ? 'element' : 'section', area: `seksjon-${i}`, route: `/side-${i % 12}`, sectionKind: 'tekst', ask: ask(i), quote: ask(i), speaker: 'Kunde', meetingId: `m${i % 4}`, purpose: 'workshop', startedAt: '2026-11-20T09:00:00Z', confidence: 0.9, status: 'active', priority: 'should' }));
    const media = Array.from({ length: mediaCount }, (_, i) => ({ id: `media-${i}`, fileName: `bilde-${i}.jpg`, bucket: 'gallery', url: `https://cdn.example/media/${i}.jpg`, bytes: 200000, mime: 'image/jpeg', credit: '' }));
    const brief = assembleBrief({ client: { id: 'syn-size', businessName: 'Str Salong AS', contactPerson: 'Kari Fiktivsen' }, sources: { ...sources({}), media, staff: [] }, extraction: { items }, reviews: {}, now: new Date('2026-12-04T10:00:00Z') });
    const withoutProfile = { ...brief, profile: undefined };
    assert.ok(storedBytes(withoutProfile) <= MAX_BRIEF_BYTES - 8 * 1024, `${directiveCount}/${mediaCount} fits without the profile`);
    assert.equal(brief.directives.length, directiveCount, `${directiveCount}/${mediaCount} directives`);
    assert.equal(brief.facts.media.manifest.length, mediaCount, `${directiveCount}/${mediaCount} media`);
    assert.ok(storedBytes(brief) <= MAX_BRIEF_BYTES, 'the brief fits the store limit');
  }
});

test('out-of-scope rows from meeting facts and the project document together are meeting text and fully redacted', () => {
  const NOW = new Date('2026-12-04T03:00:00Z');
  let seq = 0;
  const fact = (path, value, purpose) => {
    seq += 1;
    return {
      id: `f-${String(seq).padStart(12, '0')}`, type: 'fact', path, value, quote: String(value).slice(0, 40), speaker: 'Kari Fiktivsen',
      meetingId: `m-${purpose}`, purpose, startedAt: { sales: '2026-11-05T09:00:00Z', workshop: '2026-11-20T09:00:00Z' }[purpose], status: 'active', confidence: 0.9,
    };
  };
  const brief = assembleBrief({
    client: { id: 'syn-scope-union', contactPerson: 'Kari Fiktivsen', contactPhone: '+47 000 00 123', businessName: 'Eksempel Salong AS' },
    sources: {
      meetings: [], parts: { meetings: [] }, bank: {}, media: [], seo: {}, cmsSetup: null, changeRequests: [],
      projectDocument: {
        todos: [
          { id: 't1', category: 'Utenfor scope', title: 'Ingen SMS-varsling til 000·00·123', detail: 'Kari Fiktivsen ringer 00000123' },
          { id: 't2', category: 'Utenfor scope', title: 'Ikke egen side for Kari Fiktivsen', detail: 'y' },
        ],
      },
    },
    extraction: {
      items: [
        fact('website.outOfScope', 'Kari Fiktivsen vil ha SMS-varsling til 000 00 123', 'workshop'),
        fact('website.outOfScope', 'Egen app for Kari på 000-00-123', 'sales'),
      ],
    },
    reviews: {},
    now: NOW,
  });
  const json = JSON.stringify(brief);
  const md = renderBriefMarkdown(brief);
  assert.equal(/Fiktivsen/i.test(json), false, 'no surname in the brief');
  assert.equal(/Fiktivsen/i.test(md), false, 'no surname in the markdown');
  assert.equal(json.replace(/[^0-9]/g, '').includes('00000123'), false, 'no call number in the brief');
  assert.ok(brief.profile.website.outOfScope.length >= 3);
  assert.equal(brief.profile.website.outOfScope.some((row) => /\bKari\b/.test(row)), false);
  const kind = brief.profile.factSources['website.outOfScope']?.kind;
  assert.ok(kind !== 'client' && kind !== 'admin', `out-of-scope kind ${kind} must be meeting text`);
  assert.equal(validateDeliveryBrief(brief).valid, true);
});

test('a quote cut inside a blocked phone number written in groups keeps none of its digits', async () => {
  const opts = { phoneBlockKeys: ['40000123'] };
  const redactor = buildRedactor(opts);
  const stop = createBackstop(opts);
  const cases = [
    ['Du kan nå meg på +47 40 00 01', 'Du kan nå meg på [nummer]'],
    ['Du kan nå meg på 0047 4000 01', 'Du kan nå meg på [nummer]'],
    ['Ring 400 00', 'Ring [nummer]'],
    ['Ring 4000.', 'Ring [nummer].'],
    ['00 01 23 om kvelden', '[nummer] om kvelden'],
    ['01 23 om kvelden', '[nummer] om kvelden'],
    ['0123 om kvelden', '[nummer] om kvelden'],
    // The whole number and unrelated numbers behave as before.
    ['Vi har 3 ansatte, 2 deltid og 12 timer', 'Vi har 3 ansatte, 2 deltid og 12 timer'],
    ['Åpent 10 - 16 alle hverdager', 'Åpent 10 - 16 alle hverdager'],
    ['Budsjettet er 20 000', 'Budsjettet er 20 000'],
    ['Vi startet i 2023 med 12 ansatte', 'Vi startet i 2023 med 12 ansatte'],
  ];
  for (const [text, want] of cases) {
    assert.equal(redactor.text(text), want, `redactor: ${text}`);
    assert.equal(stop.clean(text), want, `backstop: ${text}`);
  }
  assert.equal(redactor.text('Du kan nå meg på +47 40 00 01 23 om kvelden'), 'Du kan nå meg på [nummer] om kvelden');
  assert.equal(stop.clean('Du kan nå meg på +47 40 00 01 23 om kvelden'), 'Du kan nå meg på +47 [nummer] om kvelden');
  // A piece in the middle of a sentence, with words on both sides, is not an edge piece.
  assert.equal(redactor.text('Se 0123 sider i boka'), 'Se 0123 sider i boka');
  const brief = { directives: [{ quote: 'Du kan nå meg på +47 40 00 01' }] };
  assert.equal(backstopBrief(brief, opts), 1);
  assert.equal(brief.directives[0].quote, 'Du kan nå meg på [nummer]');
});

test('a number split by a separator the run pattern does not join is left to the backstop; short pieces and number values stay', async () => {
  const opts = { phoneBlockKeys: ['45454545'] };
  const redactor = buildRedactor(opts);
  const stop = createBackstop(opts);
  for (const text of ['Ring 4545−4545', 'Ring 4545\n4545', 'Ring 4545​4545', 'Ring 4545·4545', 'Ring 4545:4545', 'Ring 45 45\n45 45 i kveld']) {
    const out = stop.clean(redactor.text(text));
    assert.equal(/\d/.test(out), false, `${JSON.stringify(text)} -> ${JSON.stringify(out)}`);
  }
  const edge = { phoneBlockKeys: ['40000123'] };
  // Fewer than 4 digits is no edge piece; 4 digits at the end of a text is.
  assert.equal(buildRedactor(edge).text('Ring 400'), 'Ring 400');
  assert.equal(createBackstop(edge).clean('Ring 400'), 'Ring 400');
  assert.equal(buildRedactor(edge).text('Ring 4000'), 'Ring [nummer]');
  // A number value (a stat) is a whole number: only the key itself drops it.
  const brief = { facts: { claims: { stats: [{ value: 4000, label: 'kunder' }, { value: 123, label: 'ansatte' }, { value: 40000123, label: 'x' }] } } };
  assert.equal(backstopBrief(brief, edge), 1);
  assert.deepEqual(brief.facts.claims.stats.map((row) => row.value), [4000, 123]);
});

test('the backstop replaces a piece of a blocked key at the start or end of a string, whatever the separators, and a cut at a turn border', async () => {
  const opts = { phoneBlockKeys: ['40000123'] };
  const stop = createBackstop(opts);
  const redactor = buildRedactor(opts);
  const clean = (text) => stop.clean(redactor.text(text));
  assert.equal(clean('Ring etter kl. 16: 40 00 01'), 'Ring etter kl. 16: [nummer]');
  assert.equal(clean('01 23: 3 ganger om dagen'), '[nummer]: 3 ganger om dagen');
  assert.equal(clean('Ring 2​40 00 01'), 'Ring 2​[nummer]');
  assert.equal(clean('Ring +47 40 00 01'), 'Ring [nummer]');
  assert.equal(stop.clean('Ring 400: 00'), 'Ring [nummer]');
  assert.equal(stop.clean('Ring 40. 00. 0'), 'Ring [nummer]');
  // A cut at a turn border: the quote ends or starts inside the number.
  const verifier = createQuoteVerifier('Kunde: Ring etter kl. 16: 40 00 01\nKunde: 23 er resten.');
  const first = verifier.verify('Ring etter kl. 16: 40 00 01');
  assert.equal(first.ok, true);
  assert.equal(/\d{3}/.test(clean(first.quote).replace('16', '')), false);
  // Not on a piece in the middle of a string, not on zeros, not on a piece of fewer than 4 digits.
  assert.equal(clean('Ring 40 00 01 i morgen'), 'Ring 40 00 01 i morgen');
  assert.equal(createBackstop({ phoneBlockKeys: ['00000123'] }).clean('Ring 22 00 00 00'), 'Ring 22 00 00 00');
  assert.equal(createBackstop({ phoneBlockKeys: ['00000123'] }).clean('Ring 00 00 00'), 'Ring 00 00 00');
  assert.equal(stop.clean('Ring 40: 0'), 'Ring 40: 0');
});
