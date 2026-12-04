import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-workshop-guide-'));
process.env.APP_DATA_DIR = dataDir;
process.env.HUB_SAFE_MODE = '1';

const { buildWorkshopGuide, isRedacted } = await import('../lib/workshop-guide/build-guide.js');
const { loadInternalProfile, loadInternalState, resetInternalFailureLog, resetStoreFailureLog } = await import('../lib/workshop-guide/internal-source.js');
const { handleWorkshopGuideRequest } = await import('../lib/workshop-guide/http.js');
const sales = await import('../data/sales.js');
const express = (await import('express')).default;

const questionBank = JSON.parse(readFileSync(join(root, 'lib/workshop-guide/question-bank.json'), 'utf8'));
const fixtures = ['cafe', 'plumber', 'law-firm'].map((name) => (
  JSON.parse(readFileSync(join(root, 'scripts/fixtures/client-profile', `${name}.json`), 'utf8'))
));

function linesOf(guide) {
  const sections = [...(guide.sections || [])];
  if (guide.staffBox?.lines?.length) sections.push(guide.staffBox);
  return sections.flatMap((section) => section.lines);
}

function spokenQuotes(guide) {
  const quotes = [];
  for (const line of linesOf(guide)) {
    if (line.spoken === false) continue;
    if (line.quote) quotes.push(line.quote);
    for (const item of line.items || []) {
      if (item.quote) quotes.push(item.quote);
    }
  }
  return quotes;
}

function assertCleanSpokenQuotes(guide) {
  for (const quote of spokenQuotes(guide)) {
    assert.doesNotMatch(quote, /salgskortet|malanalysen/);
    assert.doesNotMatch(quote, /fra\s+\./);
    assert.doesNotMatch(quote, /står i\s+\./);
    assert.doesNotMatch(quote, /  /);
    assert.doesNotMatch(quote, /\{source\}|\{value\}/);
    // Kundedata text is never redacted by P1: strip only the Kundedata clause or sentence and check the rest.
    const rest = quote.includes('Kundedata')
      ? quote.replace(/[Ii] Kundedata står det .*?(?=, [^,]*? sa |\. (?:Hva|Hvilken|Stemmer)|\.$)/, '')
        .split(/(?<=[.?!])\s+/).filter((sentence) => !sentence.includes('Kundedata')).join(' ')
      : quote;
    assert.doesNotMatch(rest, /(?<![\p{L}\p{N}])(?:kunden|kundens|selgeren|selgerens|utvikleren|utviklerens|personen|personens)(?![\p{L}\p{N}])/iu);
    assert.doesNotMatch(quote, /\[nummer\]/);
    assert.doesNotMatch(quote, /^Kundedata sa |, Kundedata sa /);
  }
}

function lineAt(guide, fieldPath) {
  return linesOf(guide).find((row) => row.fieldPath === fieldPath);
}

function guideFor(fixture, extra = {}) {
  return buildWorkshopGuide({
    questionBank,
    profile: fixture.profile,
    internalProfile: fixture.internalProfile,
    ...extra,
  });
}

function expectedStatus(fixture, entry) {
  const table = entry.dataSet === 'internal' ? fixture.internalProfile.fieldStatus : fixture.profile.fieldStatus;
  return table?.[entry.fieldPath] || 'open';
}

test.after(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

test('builder covers every bank entry once, in stage order, with fieldStatus counts', () => {
  for (const fixture of fixtures) {
    const guide = guideFor(fixture);
    const lines = linesOf(guide);
    assert.equal(guide.schema, 'asoldi.workshop-guide/1');
    assert.equal(lines.length, questionBank.entries.length);
    assert.deepEqual(guide.sections.map((section) => section.stage), questionBank.spokenStages);
    assert.equal(guide.staffBox.title, questionBank.staffBox);
    assert.equal(guide.staffBox.box, 'staff-only-collapsed');
    assert.ok(!guide.sections.some((section) => section.stage === questionBank.staffBox));
    for (const section of guide.sections) {
      const expectedIds = questionBank.entries.filter((entry) => entry.stage === section.stage).map((entry) => entry.id);
      assert.deepEqual(section.lines.map((row) => row.id), expectedIds);
    }
    for (const entry of questionBank.entries) {
      const row = lineAt(guide, entry.fieldPath);
      const declared = expectedStatus(fixture, entry);
      const unresolvedBusiness = entry.dataSet === 'business' && declared === 'filled';
      const stored = entry.dataSet === 'website' ? entry.fieldPath.split('.').slice(1).reduce((cursor, key) => cursor?.[key], fixture.profile.website) : undefined;
      const unconfirmedEmpty = Array.isArray(stored) && stored.length === 0
        && !fixture.profile.setBy?.[entry.fieldPath] && !fixture.profile.factSources?.[entry.fieldPath];
      assert.equal(row.status, unresolvedBusiness || unconfirmedEmpty ? 'open' : declared, `${fixture.name} ${entry.fieldPath}`);
      assert.equal(row.dataSet, entry.dataSet);
    }
    assert.equal(guide.counts.total, lines.length);
    assert.equal(guide.counts.open, lines.filter((row) => row.status === 'open').length);
    assert.equal(guide.counts.filled, lines.filter((row) => row.status === 'filled').length);
    assert.equal(guide.counts.conflict, lines.filter((row) => row.status === 'conflict').length);
    const openHeader = guide.counts.open + guide.counts.conflict;
    for (const section of guide.sections) {
      const sectionOpen = section.lines.filter((row) => row.status === 'open' || row.status === 'conflict').length;
      assert.equal(section.goal, `${sectionOpen} felt åpne`);
    }
    const counted = guide.staffBox ? [...guide.sections, guide.staffBox] : guide.sections;
    assert.equal(
      counted.reduce((sum, section) => sum + section.lines.filter((row) => row.status !== 'filled').length, 0),
      openHeader,
    );
    assertCleanSpokenQuotes(guide);
  }
});

test('conflict lines keep the given candidate order, and filled lines carry source and quote', () => {
  const law = fixtures.find((fixture) => fixture.profile.fieldStatus['website.goal.category'] === 'conflict');
  const guide = guideFor(law);
  const goal = lineAt(guide, 'website.goal.category');
  assert.equal(goal.status, 'conflict');
  assert.deepEqual(goal.candidates.map((candidate) => candidate.value), ['å be om tilbud', 'å ta kontakt']);
  assert.deepEqual(goal.candidates.map((candidate) => candidate.source), ['workshopen', 'bookersamtalen']);
  assert.equal(goal.quote, 'Workshopen sa å be om tilbud, bookersamtalen sa å ta kontakt. Hva er riktig?');
  assert.equal(goal.text, 'Brukes nå: å be om tilbud (workshopen)');
  assert.equal(goal.items.length, 2);
  assert.equal(goal.items[0].lead, 'workshopen');
  assert.equal(goal.items[0].quote, 'Workshopen sa å be om tilbud.');
  const phone = lineAt(guide, 'business.phone');
  assert.equal(phone.status, 'conflict');
  assert.deepEqual(phone.candidates.map((candidate) => candidate.value), ['+4700000006', '+4700000007']);
  assert.equal(phone.candidates[0].source, 'kundeportalen');
  assert.equal(phone.candidates[1].source, 'workshopen');

  const reversed = structuredClone(law);
  const question = reversed.profile.openQuestions.find((row) => row.path === 'website.goal.category');
  question.candidates.reverse();
  question.winner = 'workshop';
  const reordered = lineAt(guideFor(reversed), 'website.goal.category');
  assert.equal(reordered.candidates[0].source, 'bookersamtalen');
  assert.equal(reordered.candidates[1].source, 'workshopen');

  const cafe = fixtures.find((fixture) => fixture.profile.website.goal.category === 'visit');
  const cafeGoal = lineAt(guideFor(cafe), 'website.goal.category');
  assert.equal(cafeGoal.status, 'filled');
  assert.equal(cafeGoal.source, 'salgsmøtet');
  assert.equal(cafeGoal.value, 'å besøke dere');
  assert.equal(cafeGoal.quote, 'Fra salgsmøtet har vi at hovedmålet er å besøke dere. Er det fortsatt riktig?');
  assert.equal(cafeGoal.text, 'å besøke dere (fra salgsmøtet)');

  const plumber = fixtures.find((fixture) => fixture.profile.setBy['website.goal.category'] === 'admin:fiktiv-anna');
  const plumberGoal = lineAt(guideFor(plumber), 'website.goal.category');
  assert.equal(plumberGoal.source, 'admin');
  assert.equal(plumberGoal.value, 'å ringe');

  const quoted = structuredClone(cafe);
  quoted.profile.factSources['website.goal.text'] = { purpose: 'workshop', quote: 'Finn oss på knappen' };
  quoted.profile.setBy['website.goal.text'] = 'ai:brief-workshop@abcd1234';
  quoted.profile.setBy['website.goal.text'] = 'ai:extract-demo@abcd1234';
  const textLine = lineAt(guideFor(quoted), 'website.goal.text');
  assert.equal(textLine.source, 'workshopen');
  assert.match(textLine.quote, /Finn oss/);
  assert.doesNotMatch(textLine.quote, /demoen|assistenten/);

  const labeled = structuredClone(plumber);
  labeled.profile.setBy['website.goal.url'] = 'ai:extract-booker@abcd1234';
  labeled.profile.setBy['website.domain.name'] = 'ai:extract-iteration@abcd1234';
  labeled.profile.setBy['business.email'] = 'client';
  const labeledGuide = buildWorkshopGuide({
    questionBank,
    profile: labeled.profile,
    internalProfile: labeled.internalProfile,
    facts: { contact: { email: 'post@example.no' } },
  });
  assert.equal(lineAt(labeledGuide, 'website.goal.url').source, 'bookersamtalen');
  assert.equal(lineAt(labeledGuide, 'website.domain.name').source, 'iterasjonen');
  assert.equal(lineAt(labeledGuide, 'business.email').status, 'filled');
  assert.equal(lineAt(labeledGuide, 'business.email').source, 'Kundedata');
  assert.equal(lineAt(labeledGuide, 'business.email').value, 'post@example.no');
});

test('internal lines: open owner questions may be spoken, filled lines are staffLine only', () => {
  for (const fixture of fixtures) {
    const guide = guideFor(fixture);
    const internal = linesOf(guide).filter((row) => row.dataSet === 'internal');
    assert.equal(internal.length, questionBank.entries.filter((entry) => entry.dataSet === 'internal').length);
    assert.ok(guide.sections.every((section) => section.stage !== 'Internt'));
    const call = internal.find((row) => row.fieldPath === 'internal.callNumber');
    assert.equal(call.status, 'filled');
    assert.equal(call.spoken, false);
    assert.match(call.staffLine, new RegExp(fixture.internalProfile.internal.callNumber.replace('+', '\\+')));
    assert.equal(call.quote, undefined);
    assert.doesNotMatch(call.staffLine, /Bekreft/);
    const salesRead = internal.find((row) => row.fieldPath === 'internal.salesRead');
    assert.equal(salesRead.spoken, false);
    const owner = internal.find((row) => row.fieldPath === 'internal.ownerName');
    if (owner.status === 'filled') {
      assert.equal(owner.spoken, false);
      assert.match(owner.staffLine, /^Intern:/);
      assert.equal(owner.quote, undefined);
    }
  }
  const openOwner = structuredClone(fixtures[0]);
  openOwner.internalProfile.internal.ownerName = '';
  openOwner.internalProfile.internal.contactPersons = [];
  openOwner.internalProfile.fieldStatus['internal.ownerName'] = 'open';
  openOwner.internalProfile.fieldStatus['internal.contactPersons'] = 'open';
  openOwner.internalProfile.fieldStatus['internal.callNumber'] = 'open';
  openOwner.internalProfile.fieldStatus['internal.salesRead'] = 'open';
  openOwner.internalProfile.internal.callNumber = '';
  openOwner.internalProfile.internal.salesRead = '';
  const opened = guideFor(openOwner);
  const owner = lineAt(opened, 'internal.ownerName');
  const people = lineAt(opened, 'internal.contactPersons');
  const call = lineAt(opened, 'internal.callNumber');
  const salesRead = lineAt(opened, 'internal.salesRead');
  assert.equal(owner.spoken, true);
  assert.equal(owner.status, 'open');
  assert.equal(owner.quote, questionBank.entries.find((entry) => entry.fieldPath === 'internal.ownerName').question);
  assert.equal(owner.staffLine, undefined);
  assert.equal(people.spoken, true);
  assert.equal(people.staffLine, undefined);
  assert.equal(call.spoken, false);
  assert.equal(call.quote, undefined);
  assert.equal(call.staffLine, undefined);
  assert.equal(salesRead.spoken, false);
  assert.equal(salesRead.quote, undefined);
  assert.notEqual(call.staffLine, 'Intern:');
  assertCleanSpokenQuotes(opened);
});

test('no profile: Kundedata fills business email and phone, website stays open, nothing throws', () => {
  const bank = { generalInfo: { companyEmail: 'post@example.no', companyPhone: '00000000' } };
  let guide;
  assert.doesNotThrow(() => {
    guide = buildWorkshopGuide({ questionBank, profile: null, internalProfile: null, bank, needsDoc: null, assistant: null });
  });
  assert.doesNotThrow(() => buildWorkshopGuide());
  assert.doesNotThrow(() => buildWorkshopGuide({ questionBank: null, profile: undefined, bank: undefined }));
  const email = lineAt(guide, 'business.email');
  const phone = lineAt(guide, 'business.phone');
  const goal = lineAt(guide, 'website.goal.category');
  assert.equal(email.status, 'filled');
  assert.equal(email.value, 'post@example.no');
  assert.equal(email.source, 'Kundedata');
  assert.equal(phone.status, 'filled');
  assert.equal(phone.value, '00000000');
  assert.equal(phone.source, 'Kundedata');
  assert.equal(goal.status, 'open');
  const goalQuestion = questionBank.entries.find((entry) => entry.fieldPath === 'website.goal.category').question;
  assert.equal(goal.quote, goalQuestion);
  assert.equal(goal.text, goalQuestion);
  assert.ok(goal.items.length >= 1);
  assert.equal(goal.items[0].text, goal.items[0].quote);
  assert.ok(goal.items[0].text);
  assert.ok(linesOf(guide).filter((row) => row.dataSet === 'website').every((row) => row.status === 'open'));
});

test('assistant-gathered hours are labeled assistenten', () => {
  const bank = {
    openingHours: { days: [{ day: 'Mandag', opensAt: '09:00', closesAt: '15:00', closed: false }] },
  };
  const done = buildWorkshopGuide({ questionBank, bank, assistant: { doneSteps: ['hours'] } });
  const hours = lineAt(done, 'business.openingHours');
  assert.equal(hours.status, 'filled');
  assert.equal(hours.source, 'assistenten');
  assert.match(hours.value, /09:00/);
  const plain = buildWorkshopGuide({ questionBank, bank });
  assert.equal(lineAt(plain, 'business.openingHours').source, 'Kundedata');
});

test('the same input builds the same JSON', () => {
  const fixture = fixtures[0];
  const input = { questionBank, profile: fixture.profile, internalProfile: fixture.internalProfile, bank: {}, needsDoc: { lines: [] } };
  assert.equal(JSON.stringify(buildWorkshopGuide(input)), JSON.stringify(buildWorkshopGuide(input)));
});

test('workshop-guide route: non-admin 403, unknown client 404, admin 200 with and without a brief', async () => {
  const serverSrc = readFileSync(join(root, 'server.js'), 'utf8');
  const routeAt = serverSrc.indexOf("app.get('/api/admin/sales/:id/workshop-guide', salesAuth");
  const needsAt = serverSrc.indexOf("app.patch('/api/admin/sales/:id/workshop-needs', salesAuth");
  assert.ok(routeAt > needsAt, 'the guide route sits with the workshop-needs routes');
  assert.match(serverSrc.slice(routeAt, routeAt + 220), /handleWorkshopGuideRequest\(req, res\)/);

  const withBrief = sales.createSalesClient({
    id: 'guide-with-brief',
    businessName: 'Kafé Eksempel',
    product: 'asoldi',
  });
  const bare = sales.createSalesClient({
    id: 'guide-no-brief',
    businessName: 'Tomt Eksempel',
    product: 'asoldi',
  });
  const briefDir = join(dataDir, 'delivery-briefs', withBrief.id);
  mkdirSync(briefDir, { recursive: true });
  const cafe = fixtures.find((fixture) => fixture.profile.website.goal.category === 'visit');
  writeFileSync(join(briefDir, 'latest.json'), JSON.stringify({
    profile: cafe.profile,
    facts: { contact: { email: 'kafe@example.no', onlineOnly: true } },
    factSources: {
      'contact.email': { kind: 'client' },
      'contact.onlineOnly': { kind: 'scrape' },
    },
  }));

  const app = express();
  app.get('/api/admin/sales/:id/workshop-guide', (req, res, next) => {
    const token = String(req.headers.authorization || '').replace(/^Bearer /, '');
    if (token === 'admin') req.salesUser = { isAdmin: true, role: 'admin' };
    else if (token === 'sales') req.salesUser = { isAdmin: false, role: 'sales' };
    else return res.status(401).json({ message: 'Unauthorized' });
    next();
  }, (req, res) => {
    handleWorkshopGuideRequest(req, res);
  });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const denied = await fetch(`${base}/api/admin/sales/${withBrief.id}/workshop-guide`, {
      headers: { authorization: 'Bearer sales' },
    });
    assert.equal(denied.status, 403);
    const missing = await fetch(`${base}/api/admin/sales/guide-missing/workshop-guide`, {
      headers: { authorization: 'Bearer admin' },
    });
    assert.equal(missing.status, 404);
    const ready = await fetch(`${base}/api/admin/sales/${withBrief.id}/workshop-guide`, {
      headers: { authorization: 'Bearer admin' },
    });
    assert.equal(ready.status, 200);
    const body = await ready.json();
    assert.equal(body.schema, 'asoldi.workshop-guide/1');
    assert.equal(body.counts.total, questionBank.entries.length);
    assert.equal(lineAt(body, 'website.goal.category').status, 'filled');
    assert.equal(lineAt(body, 'website.goal.category').source, 'salgsmøtet');
    assert.equal(lineAt(body, 'business.email').status, 'filled');
    assert.equal(lineAt(body, 'business.email').value, 'kafe@example.no');
    assert.equal(lineAt(body, 'business.email').source, 'Kundedata');
    assert.equal(lineAt(body, 'business.onlineOnly').value, 'dere er bare på nett');
    assert.equal(lineAt(body, 'business.onlineOnly').source, 'nettsiden deres');
    const empty = await fetch(`${base}/api/admin/sales/${bare.id}/workshop-guide`, {
      headers: { authorization: 'Bearer admin' },
    });
    assert.equal(empty.status, 200);
    const emptyBody = await empty.json();
    assert.equal(emptyBody.schema, 'asoldi.workshop-guide/1');
    assert.equal(lineAt(emptyBody, 'website.goal.category').status, 'open');
    assert.equal(emptyBody.counts.total, questionBank.entries.length);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('empty scalars stay open, an empty filled list reads ingen, and a missing source is not spoken', () => {
  const email = buildWorkshopGuide({
    questionBank,
    profile: {
      business: { email: { ref: 'facts.contact.email' } },
      fieldStatus: { 'business.email': 'filled' },
    },
    facts: { contact: { email: '' } },
    factSources: {},
  });
  const emailLine = lineAt(email, 'business.email');
  assert.equal(emailLine.status, 'open');
  assert.equal(emailLine.quote, questionBank.entries.find((entry) => entry.fieldPath === 'business.email').question);
  assert.doesNotMatch(JSON.stringify(emailLine), /fra \.|står i \./);

  const online = buildWorkshopGuide({
    questionBank,
    profile: {
      business: { onlineOnly: { ref: 'facts.contact.onlineOnly' } },
      fieldStatus: { 'business.onlineOnly': 'filled' },
    },
    facts: { contact: { onlineOnly: true } },
  });
  const onlineLine = lineAt(online, 'business.onlineOnly');
  assert.equal(onlineLine.status, 'filled');
  assert.equal(onlineLine.value, 'dere er bare på nett');
  assert.equal(onlineLine.source, undefined);
  assert.equal(onlineLine.quote, 'Vi har notert at dere er bare på nett. Stemmer det?');
  assert.doesNotMatch(onlineLine.quote, /fra\s+\.|står i\s+\.|\{source\}|  /);

  const emptyProfile = (extra) => ({
    questionBank,
    profile: { website: { edits: [] }, fieldStatus: { 'website.edits': 'filled' }, ...extra },
  });
  // A filled empty list with no setBy and no source is asked, never confirmed.
  const unconfirmed = lineAt(buildWorkshopGuide(emptyProfile({})), 'website.edits');
  assert.equal(unconfirmed.status, 'open');
  assert.equal(unconfirmed.quote, questionBank.entries.find((entry) => entry.fieldPath === 'website.edits').question);
  // An admin "none" review confirms with a short sentence, never a template with "ingen".
  const edits = buildWorkshopGuide(emptyProfile({ setBy: { 'website.edits': 'admin:fiktiv' } }));
  const editsLine = lineAt(edits, 'website.edits');
  assert.equal(editsLine.status, 'filled');
  assert.equal(editsLine.text, 'Ingen (bekreftet av admin)');
  assert.equal(editsLine.quote, 'Vi har notert at dere ikke ønsker noe her. Stemmer det?');
  assert.doesNotMatch(editsLine.quote, /ingen|admin|fra\s+\.|står i\s+\.|  /);
  // With a spoken source the confirm names it.
  const sourced = lineAt(buildWorkshopGuide(emptyProfile({ factSources: { 'website.edits': { kind: 'transcript', purpose: 'sales' } } })), 'website.edits');
  assert.equal(sourced.status, 'filled');
  assert.equal(sourced.quote, 'Fra salgsmøtet har vi notert at dere ikke ønsker noe her. Stemmer det?');
  assertCleanSpokenQuotes(email);
  assertCleanSpokenQuotes(online);
  assertCleanSpokenQuotes(edits);
});

const MATRIX_SAMPLES = {
  'website.goal.category': 'call',
  'website.domain.ownership': 'owned',
  'website.domain.setup': 'help-requested',
  'website.sections': [
    { route: '/', sectionKind: 'chrome.header', action: 'keep', note: '' },
    { route: '/', sectionKind: 'footer', action: 'drop', note: 'Fjern bunnteksten.' },
    { route: '/om-oss', sectionKind: 'hero', action: 'custom', note: 'Nytt bilde' },
  ],
  'website.pages.important': ['/', '/kontakt'],
  'website.pages.new': [{ title: 'Priser', route: '/priser', cloneFrom: '' }],
  'website.routing.nav': [{ label: 'Hjem', route: '/' }, { label: 'Kontakt', route: '/kontakt' }],
  'website.edits': [
    { kind: 'text', target: '/ site', ask: 'Bytt telefonnummer.' },
    { kind: 'media', target: '/kontakt chrome.header', ask: 'Ny logo' },
    { kind: 'text', target: 'site', ask: 'Kortere tekst' },
  ],
  'website.outOfScope': ['nettbutikk', 'booking.'],
  'business.language': 'no',
  'business.onlineOnly': true,
  'business.email': 'post@fiktiv.example',
  'business.phone': '+4700000001.',
};
const MATRIX_LISTS = ['website.sections', 'website.pages.important', 'website.pages.new', 'website.routing.nav', 'website.edits', 'website.outOfScope'];
const MATRIX_SOURCE = { kind: 'transcript', purpose: 'workshop' };
const RAW_CODES = /^\/|\bsite\b|chrome\.|\bhero\b|\bno\b|town-only|hidden|\bnb\b|\bkeep\b|\bdrop\b|\bcustom\b|sectionKind/;

function matrixProfile(entry, mode) {
  const path = entry.fieldPath;
  const [scope, ...rest] = path.split('.');
  const value = MATRIX_SAMPLES[path] ?? 'eksempelverdi';
  const profile = { fieldStatus: { [path]: 'filled' }, factSources: {}, setBy: {} };
  const put = (v) => {
    let cursor = (profile[scope] = {});
    rest.forEach((key, index) => {
      if (index === rest.length - 1) cursor[key] = v;
      else cursor = (cursor[key] = {});
    });
  };
  if (mode === 'source') { put(value); profile.factSources[path] = MATRIX_SOURCE; }
  else if (mode === 'nosource') put(value);
  else if (mode === 'empty-admin') { put([]); profile.setBy[path] = 'admin:fiktiv'; }
  else if (mode === 'empty-source') { put([]); profile.factSources[path] = MATRIX_SOURCE; }
  else if (mode === 'empty-bare') put([]);
  return profile;
}

function matrixConflict(entry, kind) {
  const path = entry.fieldPath;
  const a = MATRIX_SAMPLES[path] ?? 'Verdi A';
  const b = path === 'website.goal.category' ? 'book' : path === 'website.domain.ownership' ? 'buy' : path === 'business.onlineOnly' ? false : path === 'business.language' ? 'en' : (typeof a === 'string' ? `${a} to` : a);
  const candidates = kind === 'none' ? undefined
    : kind === 'one' ? [{ value: a, kind: 'client' }]
      : kind === 'same' ? [{ value: a, kind: 'client' }, { value: b, kind: 'client' }]
        : [{ value: a, kind: 'client' }, { value: b, kind: 'transcript', purpose: 'workshop' }];
  return { fieldStatus: { [path]: 'conflict' }, openQuestions: [{ path, winner: 'client', ...(candidates ? { candidates } : {}) }] };
}

test('every bank entry speaks clean quotes in every state', () => {
  let rendered = 0;
  let confirms = 0;
  const check = (guide, label, confirmOnly) => {
    for (const line of linesOf(guide)) {
      if (line.spoken === false) continue;
      const quotes = [line.quote, ...(line.items || []).map((item) => item.quote)].filter(Boolean);
      for (const quote of quotes) {
        const where = `${label} ${line.fieldPath} [${line.status}]: ${quote}`;
        assert.doesNotMatch(quote, RAW_CODES, where);
        assert.doesNotMatch(quote, /\.\.(?!\.)|  |\{|\}/, where);
        assert.match(quote, /[?.]$/, where);
        assert.doesNotMatch(quote, /\bstår hos oss\b|salgskortet|malanalysen/, where);
        if (line.status !== 'open' && quote === line.quote) {
          confirms += 1;
          assert.doesNotMatch(quote, /\bingen\b/i, where);
        }
        rendered += 1;
      }
    }
  };
  for (const entry of questionBank.entries) {
    const path = entry.fieldPath;
    const modes = ['source', 'nosource', ...(MATRIX_LISTS.includes(path) ? ['empty-admin', 'empty-source', 'empty-bare'] : [])];
    check(buildWorkshopGuide({ questionBank }), 'open');
    for (const mode of modes) {
      if (entry.dataSet === 'internal') continue;
      const guide = buildWorkshopGuide({ questionBank, profile: matrixProfile(entry, mode) });
      const line = lineAt(guide, path);
      if (mode === 'empty-bare') assert.equal(line.status, 'open', `${path} bare empty list`);
      if (mode.startsWith('empty') && mode !== 'empty-bare') {
        assert.equal(line.status, 'filled', `${path} ${mode}`);
        assert.match(line.text, /^Ingen \((bekreftet av admin|fra salgsmøtet|fra workshopen)\)$/);
      }
      check(guide, mode);
    }
    for (const kind of ['none', 'one', 'two', 'same']) {
      const guide = buildWorkshopGuide({ questionBank, profile: matrixConflict(entry, kind) });
      const line = lineAt(guide, path);
      assert.equal(line.status, 'conflict', `${path} ${kind}`);
      if (entry.dataSet !== 'internal' && line.spoken !== false) {
        if (kind === 'none') assert.equal(line.quote, entry.question, path);
        if (kind === 'one') assert.match(line.quote, /^I Kundedata står det .+\. Stemmer det\?$/, path);
        if (kind === 'same') assert.match(line.quote, /^I Kundedata står det både .+ og .+\. Hvilken er riktig\?$/, path);
        if (kind === 'two') assert.match(line.quote, /^I Kundedata står det .+, .+ sa .+\. Hva er riktig\?$|^.+ sa .+, i Kundedata står det .+\. Hva er riktig\?$|^.+ sa .+, .+ sa .+\. Hva er riktig\?$/, path);
      }
      check(guide, `conflict-${kind}`);
    }
  }
  assert.ok(rendered > 150, `rendered ${rendered}`);
  assert.ok(confirms > 40, `confirms ${confirms}`);
});

test('spoken words: edits, sections, menu, pages, address, language, wording', () => {
  const guide = buildWorkshopGuide({
    questionBank,
    profile: {
      website: {
        edits: [{ kind: 'text', target: '/ site', ask: 'Bytt telefonnummer.' }, { kind: 'media', target: '/kontakt chrome.header', ask: 'Ny logo' }],
        sections: [{ route: '/', sectionKind: 'footer', action: 'drop', note: 'Fjern bunnteksten' }, { route: '/kontakt', sectionKind: 'gallery', action: 'custom' }],
        routing: { nav: [{ label: 'Hjem', route: '/' }, { label: 'Kontakt', route: '/kontakt' }] },
        pages: { important: ['/', '/kontakt'] },
      },
      fieldStatus: { 'website.edits': 'filled', 'website.sections': 'filled', 'website.routing.nav': 'filled', 'website.pages.important': 'filled' },
      factSources: {
        'website.edits': MATRIX_SOURCE, 'website.sections': MATRIX_SOURCE, 'website.routing.nav': MATRIX_SOURCE, 'website.pages.important': MATRIX_SOURCE,
      },
    },
  });
  assert.equal(lineAt(guide, 'website.edits').quote, 'Vi har skrevet ned disse endringene fra workshopen: på forsiden «Bytt telefonnummer»; på kontaktsiden «Ny logo». Mangler det noe?');
  assert.match(lineAt(guide, 'website.edits').text, /\/ site: Bytt telefonnummer/);
  assert.equal(lineAt(guide, 'website.sections').quote, 'Fra workshopen har vi disse seksjonene: en seksjon på forsiden fjernes (Fjern bunnteksten); galleri på kontaktsiden legges til. Er det fortsatt slik dere vil ha det?');
  assert.match(lineAt(guide, 'website.routing.nav').quote, /Menyen ble Hjem, Kontakt i workshopen/);
  assert.match(lineAt(guide, 'website.pages.important').quote, /de viktigste sidene forsiden, kontaktsiden\./);

  const address = (ref, extra = {}) => lineAt(buildWorkshopGuide({
    questionBank,
    bank: extra.bank,
    facts: { contact: { addressVisibility: 'hidden', serviceArea: 'hele Østlandet' } },
    profile: { business: { address: { ref } }, fieldStatus: { 'business.address': 'filled' }, setBy: { 'business.address': 'ai:brief-sales@abcd1234' } },
  }), 'business.address');
  for (const ref of ['facts.contact.addressVisibility', 'facts.contact.serviceArea']) {
    const open = address(ref);
    assert.equal(open.status, 'open', ref);
    assert.doesNotMatch(JSON.stringify(open), /hidden|Østlandet/);
    const viaBank = address(ref, { bank: { generalInfo: { companyAddress: 'Eksempelgata 1' }, websiteCreatorQuestions: { town: 'Eksempelby' } } });
    assert.equal(viaBank.status, 'filled');
    assert.equal(viaBank.value, 'Eksempelgata 1, Eksempelby');
    assert.equal(viaBank.source, 'Kundedata');
    assert.doesNotMatch(JSON.stringify(viaBank), /hidden|Østlandet|salgsmøtet/);
  }

  const language = (value, extra = {}) => lineAt(buildWorkshopGuide({
    questionBank,
    facts: { language: value },
    profile: { business: { language: { ref: 'facts.language' } }, fieldStatus: { 'business.language': 'filled' }, ...extra },
  }), 'business.language');
  const sourced = { factSources: { 'business.language': { kind: 'client' } } };
  const words = { no: 'norsk (bokmål)', nb: 'norsk (bokmål)', nob: 'norsk (bokmål)', nn: 'nynorsk', nno: 'nynorsk', en: 'engelsk', sv: 'svensk', da: 'dansk', de: 'tysk' };
  for (const [code, word] of Object.entries(words)) {
    const line = language(code, sourced);
    assert.equal(line.status, 'filled', code);
    assert.equal(line.quote, `Språket er ${word} ifølge Kundedata. Riktig?`);
  }
  const unknown = language('fi', sourced);
  assert.equal(unknown.status, 'open');
  assert.match(unknown.text, /fi/);
  assert.equal(unknown.quote, 'Hvilke språk skal nettsiden ha?');
  assert.equal(language('no').status, 'open');
  assert.equal(language('no', { setBy: { 'business.language': 'admin:fiktiv' } }).status, 'filled');

  const sentence = (path, value) => {
    const [scope, ...rest] = path.split('.');
    const profile = { fieldStatus: { [path]: 'filled' } };
    let cursor = (profile[scope] = {});
    rest.forEach((key, index) => { if (index === rest.length - 1) cursor[key] = value; else cursor = (cursor[key] = {}); });
    return lineAt(buildWorkshopGuide({ questionBank, profile }), path).quote;
  };
  assert.equal(sentence('business.email', 'post@fiktiv.example'), 'Vi har e-postadressen post@fiktiv.example. Er det den dere vil bruke?');
  assert.equal(sentence('business.phone', '+4700000001'), 'Vi har telefonnummeret +4700000001. Skal det være det som vises?');
  assert.equal(sentence('business.companyName', 'Fiktiv AS.'), 'Firmanavnet deres er Fiktiv AS. Er det riktig?');
  const kundedata = lineAt(buildWorkshopGuide({
    questionBank,
    profile: { website: { outOfScope: ['nettbutikk'] }, fieldStatus: { 'website.outOfScope': 'filled' }, factSources: { 'website.outOfScope': { kind: 'client' } } },
  }), 'website.outOfScope');
  assert.equal(kundedata.quote, 'I Kundedata står det at nettbutikk ikke er med nå, stemmer det?');
});

test('address and socials objects of refs join the present parts', () => {
  const guide = buildWorkshopGuide({
    questionBank,
    profile: {
      business: {
        address: {
          address: { ref: 'facts.contact.address' },
          town: { ref: 'facts.contact.town' },
          addressVisibility: { ref: 'facts.contact.addressVisibility' },
          serviceArea: { ref: 'facts.contact.serviceArea' },
        },
        socials: {
          instagram: { ref: 'facts.socials.instagram' },
          facebook: { ref: 'facts.socials.facebook' },
        },
      },
      fieldStatus: { 'business.address': 'filled', 'business.socials': 'filled' },
    },
    facts: {
      contact: { address: 'Gate 1', town: 'Oslo', addressVisibility: '', serviceArea: '' },
      socials: { instagram: 'https://example.test/ig', facebook: '' },
    },
    factSources: { 'contact.address': { kind: 'client' } },
  });
  const address = lineAt(guide, 'business.address');
  assert.equal(address.status, 'filled');
  assert.equal(address.value, 'Gate 1, Oslo');
  assert.equal(address.source, 'Kundedata');
  assert.equal(lineAt(guide, 'business.socials').value, 'https://example.test/ig');
  assertCleanSpokenQuotes(guide);
});

test('portal fills an empty website field and is not asked again', () => {
  const bank = {
    websiteCreatorQuestions: {
      mainCtaText: 'Ring oss',
      mainCtaUrl: 'tel:+4700000099',
      wantedPages: '/priser',
      customSections: 'Anmeldelser',
      websiteDomain: 'fallback.example',
    },
    domainSetup: { domain: 'primary.example' },
  };
  const guide = buildWorkshopGuide({ questionBank, bank, profile: { website: {}, fieldStatus: {} } });
  assert.equal(lineAt(guide, 'website.goal.text').status, 'filled');
  assert.equal(lineAt(guide, 'website.goal.text').value, 'Ring oss');
  assert.equal(lineAt(guide, 'website.goal.text').source, 'Kundedata');
  assert.match(lineAt(guide, 'website.goal.text').quote, /Ring oss/);
  assert.equal(lineAt(guide, 'website.goal.url').value, 'tel:+4700000099');
  assert.equal(lineAt(guide, 'website.pages.important').value, 'prissiden');
  assert.equal(lineAt(guide, 'website.sections').value, 'Anmeldelser');
  assert.equal(lineAt(guide, 'website.domain.name').value, 'primary.example');
  assert.equal(lineAt(guide, 'website.goal.category').status, 'open');

  const fallback = buildWorkshopGuide({
    questionBank,
    bank: { websiteCreatorQuestions: { websiteDomain: 'fallback.example' } },
    profile: { website: { domain: { name: '' } }, fieldStatus: {} },
  });
  assert.equal(lineAt(fallback, 'website.domain.name').value, 'fallback.example');
  assert.equal(lineAt(fallback, 'website.domain.name').status, 'filled');

  const kept = buildWorkshopGuide({
    questionBank,
    bank,
    profile: { website: { goal: { text: 'Behold denne' } }, fieldStatus: { 'website.goal.text': 'filled' } },
  });
  assert.equal(lineAt(kept, 'website.goal.text').value, 'Behold denne');
  assertCleanSpokenQuotes(guide);
});

test('conflict candidates keep the given order and internal conflicts adapt winner first', () => {
  const brief = buildWorkshopGuide({
    questionBank,
    profile: {
      website: { goal: { category: 'call' } },
      fieldStatus: { 'website.goal.category': 'conflict' },
      openQuestions: [{
        path: 'website.goal.category',
        winner: 'sales',
        candidates: [
          { value: 'call', kind: 'transcript', purpose: 'demo', meetingId: 'meet-1' },
          { value: 'book', kind: 'transcript', purpose: 'sales', quote: 'de vil booke' },
        ],
      }],
    },
  });
  const goal = lineAt(brief, 'website.goal.category');
  assert.deepEqual(goal.candidates.map((candidate) => candidate.source), ['demoen', 'salgsmøtet']);
  assert.deepEqual(goal.candidates.map((candidate) => candidate.value), ['å ringe', 'å booke time']);
  assert.equal(goal.quote, 'Demoen sa å ringe, salgsmøtet sa å booke time. Hva er riktig?');
  assert.doesNotMatch(goal.quote, /scrape|transcript/);

  const unknown = buildWorkshopGuide({
    questionBank,
    profile: {
      website: { goal: { text: 'Ring oss' } },
      fieldStatus: { 'website.goal.text': 'filled' },
      factSources: { 'website.goal.text': { kind: 'transcript', purpose: 'scrape' } },
      setBy: { 'website.goal.text': 'admin:fiktiv' },
    },
  });
  const unknownLine = lineAt(unknown, 'website.goal.text');
  assert.equal(unknownLine.source, 'admin');
  assert.doesNotMatch(unknownLine.quote, /scrape/);

  const card = buildWorkshopGuide({
    questionBank,
    profile: {
      website: { goal: { text: 'Ring oss' } },
      fieldStatus: { 'website.goal.text': 'filled' },
      factSources: { 'website.goal.text': { kind: 'card' } },
    },
  });
  const cardLine = lineAt(card, 'website.goal.text');
  assert.equal(cardLine.source, 'salgskortet');
  assert.match(cardLine.text, /salgskortet/);
  assert.doesNotMatch(cardLine.quote, /salgskortet/);
  const templateLine = lineAt(buildWorkshopGuide({
    questionBank,
    profile: {
      website: { goal: { url: 'https://example.test/book' } },
      fieldStatus: { 'website.goal.url': 'filled' },
      factSources: { 'website.goal.url': { kind: 'template' } },
    },
  }), 'website.goal.url');
  assert.equal(templateLine.source, 'malanalysen');
  assert.match(templateLine.text, /malanalysen/);
  assert.doesNotMatch(templateLine.quote, /malanalysen/);

  const internal = buildWorkshopGuide({
    questionBank,
    internalProfile: {
      internal: { ownerName: 'Kari Fiktiv' },
      fieldStatus: { 'internal.ownerName': 'conflict' },
      conflicts: [{ path: 'internal.ownerName', winner: 'stored', card: 'stored', stored: 'Kari Fiktiv' }],
    },
  });
  const storedFirst = lineAt(internal, 'internal.ownerName');
  assert.equal(storedFirst.status, 'conflict');
  assert.equal(storedFirst.candidates[0].value, 'Kari Fiktiv');
  assert.equal(storedFirst.candidates[0].source, 'admin');
  assert.equal(storedFirst.candidates[1].value, 'stored');
  assert.equal(storedFirst.candidates[1].source, 'salgskortet');
  assert.equal(storedFirst.quote, undefined);
  assert.match(storedFirst.text, /Kari Fiktiv/);

  const cardFirst = buildWorkshopGuide({
    questionBank,
    internalProfile: {
      internal: { ownerName: 'Kari Fiktiv' },
      conflicts: [{ path: 'internal.ownerName', winner: 'card', card: 'Kari Fiktiv', stored: 'card' }],
    },
  });
  const flipped = lineAt(cardFirst, 'internal.ownerName');
  assert.equal(flipped.candidates[0].value, 'Kari Fiktiv');
  assert.equal(flipped.candidates[0].source, 'salgskortet');
  assert.equal(flipped.candidates[1].value, 'card');
  assert.equal(flipped.candidates[1].source, 'admin');
  assert.doesNotMatch(String(flipped.quote || ''), /salgskortet|malanalysen/);
  assertCleanSpokenQuotes(brief);
  assertCleanSpokenQuotes(card);
});

test('a dollar sign in a value survives the confirm line', () => {
  const guide = buildWorkshopGuide({
    questionBank,
    profile: {
      website: { goal: { text: 'Cash$$Kings $& Co' } },
      fieldStatus: { 'website.goal.text': 'filled' },
      setBy: { 'website.goal.text': 'admin:fiktiv' },
    },
  });
  const line = lineAt(guide, 'website.goal.text');
  assert.equal(line.value, 'Cash$$Kings $& Co');
  assert.ok(line.quote.includes('Cash$$Kings $& Co'));
  assert.ok(line.text.includes('Cash$$Kings $& Co'));
  assertCleanSpokenQuotes(guide);
});

test('missing internal profile is silent; a throwing module logs once and the guide still renders', async () => {
  const logs = [];
  const original = console.error;
  console.error = (...args) => { logs.push(args.map(String).join(' ')); };
  try {
    resetInternalFailureLog();
    const moduleUrl = new URL('../lib/internal-profile/index.js', import.meta.url).href;
    const absent = Object.assign(new Error('Cannot find module'), { code: 'ERR_MODULE_NOT_FOUND', url: moduleUrl });
    const missing = await loadInternalProfile({ id: 'missing-client' }, async () => { throw absent; });
    assert.equal(missing, null);
    assert.equal(logs.length, 0);
    // Older Node only names the path in the message.
    const byMessage = Object.assign(new Error(`Cannot find module '${fileURLToPath(moduleUrl)}' imported from x`), { code: 'ERR_MODULE_NOT_FOUND' });
    assert.equal(await loadInternalProfile({ id: 'm' }, async () => { throw byMessage; }), null);
    assert.equal(logs.length, 0);
    // A missing import inside the module is a failure: one line, no values, null.
    const inner = Object.assign(new Error('Cannot find module secret +4700001111'), {
      code: 'ERR_MODULE_NOT_FOUND',
      url: new URL('../lib/internal-profile/other.js', import.meta.url).href,
    });
    assert.equal(await loadInternalProfile({ id: 'i' }, async () => { throw inner; }), null);
    assert.deepEqual(logs, ['[workshop-guide] internal profile load failed: ERR_MODULE_NOT_FOUND']);
    logs.length = 0;
    resetInternalFailureLog();
    const boom = Object.assign(new Error('secret +4700001111'), { code: 'E_PROFILE' });
    const first = await loadInternalProfile({ id: 'a' }, async () => { throw boom; });
    const second = await loadInternalProfile({ id: 'b' }, async () => { throw boom; });
    assert.equal(first, null);
    assert.equal(second, null);
    assert.deepEqual(logs, ['[workshop-guide] internal profile load failed: E_PROFILE']);
    assert.ok(!logs[0].includes('4700001111'));
    const guide = buildWorkshopGuide({ questionBank, internalProfile: first });
    assert.equal(lineAt(guide, 'internal.ownerName').status, 'open');
    assert.equal(lineAt(guide, 'internal.callNumber').status, 'open');
    assert.equal(lineAt(guide, 'internal.callNumber').spoken, false);
    assert.equal(guide.schema, 'asoldi.workshop-guide/1');
  } finally {
    console.error = original;
  }
});

test('business.address speaks only address and town, never visibility or service area', () => {
  const guide = buildWorkshopGuide({
    questionBank,
    profile: {
      business: {
        address: {
          address: { ref: 'facts.contact.address' },
          town: { ref: 'facts.contact.town' },
          addressVisibility: { ref: 'facts.contact.addressVisibility' },
          serviceArea: { ref: 'facts.contact.serviceArea' },
        },
      },
      fieldStatus: { 'business.address': 'filled' },
    },
    facts: { contact: { address: 'Gate 1', town: 'Oslo', addressVisibility: 'town-only', serviceArea: 'Oslo og Bærum' } },
    factSources: { 'contact.address': { kind: 'client' } },
  });
  const line = lineAt(guide, 'business.address');
  assert.equal(line.value, 'Gate 1, Oslo');
  for (const quote of spokenQuotes(guide)) {
    assert.doesNotMatch(quote, /town-only|Bærum/);
  }
  assert.doesNotMatch(line.quote, /town-only|Bærum/);
  assert.equal(line.quote, 'Adressen er Gate 1, Oslo ifølge Kundedata. Stemmer det?');
});

test('every bank entry renders a full sentence without a source', () => {
  const samples = {
    'business.email': 'post@x.example',
    'business.phone': '+4700000000',
    'website.pages.important': '/, /tjenester',
    'website.domain.setup': 'ikke startet',
    'website.domain.name': 'x.example',
    'website.goal.url': 'https://x.example/book',
  };
  const verb = /\b(er|har|ble|skal|står|vil|kan|ønsker|passer|stemmer|mangler|gjelder|heter|bruker)\b/i;
  let checked = 0;
  for (const entry of questionBank.entries) {
    if (entry.dataSet === 'internal' || !entry.confirm) continue;
    if (entry.fieldPath === 'business.language') continue; // an unsourced language is asked, see the matrix test
    const sample = samples[entry.fieldPath] || 'eksempelverdi';
    const [scope, ...rest] = entry.fieldPath.split('.');
    const profile = { fieldStatus: { [entry.fieldPath]: 'filled' } };
    let cursor = (profile[scope] = {});
    rest.forEach((key, index) => {
      if (index === rest.length - 1) cursor[key] = sample;
      else cursor = (cursor[key] = {});
    });
    const guide = buildWorkshopGuide({ questionBank, profile });
    const line = lineAt(guide, entry.fieldPath);
    assert.equal(line.status, 'filled', entry.fieldPath);
    const quote = line.quote;
    const label = `${entry.fieldPath}: ${quote}`;
    assert.match(quote, /[.?]$/, label);
    assert.doesNotMatch(quote, /Vi har at|  |\{|\}/, label);
    assert.doesNotMatch(quote, /^Er [^?]*\.$/, label);
    assert.match(quote, /^[A-ZÆØÅ«]/, label);
    assert.match(quote, verb, label);
    for (const sentence of quote.split(/(?<=[.?])\s+/)) {
      assert.match(sentence, /[.?]$/, label);
      if (/^(Er|Stemmer|Passer|Mangler|Vil|Skal)\b/.test(sentence)) assert.match(sentence, /\?$/, label);
    }
    assert.doesNotMatch(quote, /\b(fra|i|ifølge)\s*[.,?]/i, label);
    checked += 1;
  }
  assert.ok(checked >= 20);
});

test('website.edits speak target and ask, sections speak a Norwegian kind', () => {
  const guide = buildWorkshopGuide({
    questionBank,
    profile: {
      website: {
        edits: [{ kind: 'text', target: '/ hero', ask: 'Ny overskrift' }, { kind: 'image', target: '/om', ask: 'Nytt bilde' }],
        sections: [
          { route: '/', sectionKind: 'reviews', action: 'keep', note: '' },
          { route: '/', sectionKind: 'zzz-custom', action: 'drop', note: '' },
        ],
      },
      fieldStatus: { 'website.edits': 'filled', 'website.sections': 'filled' },
      setBy: { 'website.edits': 'admin:fiktiv', 'website.sections': 'admin:fiktiv' },
    },
  });
  const edits = lineAt(guide, 'website.edits');
  assert.equal(edits.value, 'på forsiden «Ny overskrift»; på siden om oss «Nytt bilde»');
  assert.doesNotMatch(edits.quote, /hero|\/om/);
  assert.doesNotMatch(edits.quote, /\btext\b|\bimage\b/);
  const sections = lineAt(guide, 'website.sections');
  assert.match(sections.quote, /anmeldelser på forsiden beholdes; en seksjon på forsiden fjernes/);
  assert.doesNotMatch(sections.quote, /reviews|zzz-custom/);
  assert.match(sections.text, /zzz-custom/);
});

test('a card candidate with a purpose is the card, and unspoken conflicts carry no item quotes', () => {
  const guide = buildWorkshopGuide({
    questionBank,
    profile: {
      fieldStatus: { 'business.phone': 'conflict' },
      openQuestions: [{
        path: 'business.phone',
        candidates: [{ value: '+4700000006', kind: 'client' }, { value: '+4711111111', kind: 'card', purpose: 'sales' }],
      }],
    },
  });
  const phone = lineAt(guide, 'business.phone');
  assert.equal(phone.candidates[1].source, 'salgskortet');
  assert.ok(!phone.items[1].quote);
  assert.doesNotMatch(JSON.stringify(spokenQuotes(guide)), /salgsmøtet|salgskortet/);

  const internal = buildWorkshopGuide({
    questionBank,
    internalProfile: {
      internal: { ownerName: 'Kari Fiktiv' },
      conflicts: [{ path: 'internal.ownerName', winner: 'stored', card: 'Per Fiktiv', stored: 'Kari Fiktiv' }],
    },
  });
  const owner = lineAt(internal, 'internal.ownerName');
  assert.equal(owner.status, 'conflict');
  assert.equal(owner.spoken, false);
  assert.equal(owner.quote, undefined);
  assert.ok(owner.items.every((item) => item.quote === undefined));
  assert.equal(owner.candidates.length, 2);
});

test('filled lines keep the bank follow-ups as items', () => {
  const guide = buildWorkshopGuide({
    questionBank,
    profile: { website: { goal: { text: 'Ring oss' } }, fieldStatus: { 'website.goal.text': 'filled' }, setBy: { 'website.goal.text': 'admin:fiktiv' } },
  });
  const line = lineAt(guide, 'website.goal.text');
  const entry = questionBank.entries.find((row) => row.fieldPath === 'website.goal.text');
  assert.equal(line.status, 'filled');
  assert.deepEqual(line.items.map((item) => item.text), entry.followUps);
});

test('redacted values are never spoken: scalars, lists and conflicts fall back to the question', () => {
  assert.equal(isRedacted('Ring kunden på [nummer] for time'), true);
  assert.equal(isRedacted('Om Kundens side'), true);
  assert.equal(isRedacted('Selgeren, utvikleren og personen'), true);
  assert.equal(isRedacted('Vi hjelper kundene våre'), false);
  assert.equal(isRedacted('Kundedata'), false);
  const org = buildWorkshopGuide({
    questionBank,
    profile: { business: { orgNumber: '[nummer]' }, fieldStatus: { 'business.orgNumber': 'filled' }, setBy: { 'business.orgNumber': 'admin:fiktiv' } },
  });
  const orgLine = lineAt(org, 'business.orgNumber');
  const orgEntry = questionBank.entries.find((row) => row.fieldPath === 'business.orgNumber');
  assert.equal(orgLine.status, 'filled');
  assert.equal(orgLine.quote, orgEntry.question);
  assert.match(orgLine.text, /^\[nummer\].* \(redigert, ikke les opp\)$/);
  const list = buildWorkshopGuide({
    questionBank,
    profile: {
      website: { edits: [{ target: '/ site', ask: 'Sett inn [nummer] i toppen' }, { target: '/', ask: 'Ny overskrift' }], pages: { new: ['/om-kunden'] } },
      fieldStatus: { 'website.edits': 'filled', 'website.pages.new': 'filled' },
      setBy: { 'website.edits': 'admin:fiktiv', 'website.pages.new': 'admin:fiktiv' },
    },
  });
  const edits = lineAt(list, 'website.edits');
  assert.match(edits.quote, /Ny overskrift/);
  assert.doesNotMatch(edits.quote, /\[nummer\]/);
  assert.match(edits.text, /Sett inn \[nummer\] i toppen/);
  assert.match(edits.text, /\(redigert, ikke les opp\)/);
  const pages = buildWorkshopGuide({
    questionBank,
    profile: { website: { pages: { new: ['Om kunden'] } }, fieldStatus: { 'website.pages.new': 'filled' }, setBy: { 'website.pages.new': 'admin:fiktiv' } },
  });
  const newPages = lineAt(pages, 'website.pages.new');
  assert.equal(newPages.status, 'filled');
  assert.equal(newPages.quote, questionBank.entries.find((row) => row.fieldPath === 'website.pages.new').question);
  assert.match(newPages.text, /Om kunden/);
  const conflict = buildWorkshopGuide({
    questionBank,
    profile: {
      fieldStatus: { 'website.goal.text': 'conflict' },
      openQuestions: [{ path: 'website.goal.text', candidates: [
        { value: 'Book time', kind: 'transcript', purpose: 'demo' },
        { value: 'Ring kunden', kind: 'transcript', purpose: 'sales' },
      ] }],
    },
  });
  const goal = lineAt(conflict, 'website.goal.text');
  assert.equal(goal.quote, questionBank.entries.find((row) => row.fieldPath === 'website.goal.text').question);
  assert.equal(goal.candidates.length, 2);
  assert.ok(goal.items.every((item) => !/kunden/.test(item.quote || '')));
  assert.match(goal.items[0].quote, /Book time/);
  for (const guide of [org, list, pages, conflict]) assertCleanSpokenQuotes(guide);
});

test('real brief output with a client name and call number reaches the guide with clean quotes', async () => {
  const { assembleBrief } = await import('../lib/delivery-brief/assemble.js');
  const { buildInternalProfile } = await import('../lib/internal-profile/index.js');
  let seq = 0;
  const times = { booker: '2026-11-01T09:00:00Z', sales: '2026-11-05T09:00:00Z', demo: '2026-11-10T09:00:00Z', workshop: '2026-11-20T09:00:00Z' };
  const fact = (path, value, purpose) => ({ id: `f-${String(++seq).padStart(12, '0')}`, type: 'fact', path, value, quote: String(value).slice(0, 40), speaker: 'Kari Fiktivsen', meetingId: `m-${purpose}`, purpose, startedAt: times[purpose], status: 'active', confidence: 0.9 });
  const dir = (area, ask, extra = {}) => ({ id: `dir-${String(++seq).padStart(12, '0')}`, type: 'directive', kind: extra.kind || 'change', scope: extra.scope || 'element', area, ask, route: extra.route || null, sectionKind: null, quote: ask.slice(0, 40), speaker: 'Kari Fiktivsen', meetingId: 'm-workshop', purpose: 'workshop', startedAt: times.workshop, status: 'active', confidence: 0.9, priority: 'should' });
  const client = { id: 'syn-p2-e2e', businessName: 'Fiktiv Frisør AS', contactPerson: 'Kari Fiktivsen', contactPhone: '+47 000 00 123', contactPersons: [{ name: 'Per-Ola Testesen', role: 'daglig leder', phone: '+47 000 00 456' }] };
  const items = [
    fact('positioning.businessWhat', 'Kari Fiktivsen driver salongen alene siden 2010', 'workshop'),
    fact('positioning.audience', 'Folk som kjenner Kari Fiktivsen', 'sales'),
    fact('positioning.toneOfVoice', 'Slik Kari Fiktivsen snakker', 'sales'),
    fact('positioning.toneOfVoice', 'Rolig', 'workshop'),
    fact('contact.phone', '+47 000 00 123', 'workshop'),
    fact('identity.orgNumber', '000 00 123', 'workshop'),
    fact('contact.openingHours', 'Ring Kari på 000 00 123 for time', 'sales'),
    fact('contact.email', 'post@fiktiv.example', 'sales'),
    fact('website.goal.text', 'Ring Kari Fiktivsen', 'sales'),
    fact('website.goal.text', 'Book time', 'demo'),
    dir('hero', 'Bytt bildet av Kari Fiktivsen på forsiden', { route: '/' }),
    dir('site', 'Sett inn 000 00 456 i toppen'),
    dir('page:Om Kari Fiktivsen', 'Om Kari Fiktivsen', { kind: 'add', scope: 'page' }),
  ];
  const sources = { meetings: [], parts: { meetings: [] }, bank: {}, media: [], seo: {}, cmsSetup: null, changeRequests: [], projectDocument: null, staff: [{ name: 'Ada Selgesen', role: 'sales' }] };
  const brief = assembleBrief({ client, sources, extraction: { items }, reviews: {}, now: new Date('2026-12-04T03:00:00Z') });
  const guide = buildWorkshopGuide({
    questionBank,
    profile: brief.profile,
    facts: brief.facts,
    factSources: brief.factSources,
    internalProfile: buildInternalProfile(client, { fields: {} }),
    bank: {},
  });
  const redactedLines = linesOf(guide).filter((line) => /kunden|\[nummer\]/i.test(`${line.text} ${JSON.stringify(line.candidates || [])}`));
  assert.ok(redactedLines.length >= 3, `redacted lines seen: ${redactedLines.length}`);
  assertCleanSpokenQuotes(guide);
  const spoken = JSON.stringify(spokenQuotes(guide));
  for (const bad of ['Kari', 'Fiktivsen', 'Per-Ola', '000 00 123', '000 00 456']) assert.ok(!spoken.includes(bad), bad);
});

test('an unreadable internal store is flagged, logged once by code, and marks stored lines unverified', async () => {
  const client = sales.createSalesClient({ id: 'guide-corrupt-store', businessName: 'Skadet Eksempel', product: 'asoldi', contactPerson: 'Kari Fiktivsen' });
  const dir = join(dataDir, 'internal-profiles');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${client.id}.json`), '{not json');
  resetStoreFailureLog();
  const logs = [];
  const original = console.error;
  console.error = (...args) => { logs.push(args.map(String).join(' ')); };
  let state;
  let again;
  try {
    state = await loadInternalState(client);
    again = await loadInternalState(client);
  } finally {
    console.error = original;
  }
  assert.equal(state.unreadable, true);
  assert.equal(again.unreadable, true);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /internal-profile-unreadable/);
  assert.doesNotMatch(logs[0], /Kari|not json/);
  const guide = buildWorkshopGuide({ questionBank, internalProfile: state.profile, internalUnreadable: true });
  assert.equal(guide.staffBox.unreadable, true);
  assert.equal(guide.staffBox.notice, 'Interne data kunne ikke leses');
  const owner = lineAt(guide, 'internal.ownerName');
  assert.equal(owner.status, 'filled');
  assert.equal(owner.unverified, true);
  assert.match(owner.staffLine, /ikke bekreftet/);
  const healthy = buildWorkshopGuide({ questionBank, internalProfile: state.profile });
  assert.equal(healthy.staffBox.unreadable, undefined);
  assert.ok(!lineAt(healthy, 'internal.ownerName').unverified);
  const ok = await loadInternalState({ id: 'guide-healthy-store' });
  assert.equal(ok.unreadable, false);
  rmSync(join(dir, `${client.id}.json`), { force: true });
});

test('long spoken lists are cut at an item boundary with "og N til", never mid-word', () => {
  const routes = ['/kontakt', '/priser', '/tjenester', '/galleri', '/booking', '/team', '/anmeldelser', '/produkter', '/blogg', '/meny', '/faq', '/om-oss'];
  const guide = buildWorkshopGuide({
    questionBank,
    profile: { website: { pages: { important: routes } }, fieldStatus: { 'website.pages.important': 'filled' }, setBy: { 'website.pages.important': 'admin:fiktiv' } },
  });
  const line = lineAt(guide, 'website.pages.important');
  assert.match(line.quote, / og \d+ til/);
  assert.doesNotMatch(line.quote, /…/);
  const spokenValue = /(kontaktsiden.*?) og \d+ til/.exec(line.quote)[1];
  for (const piece of spokenValue.split(', ')) assert.ok(['kontaktsiden', 'prissiden', 'tjenestesiden', 'gallerisiden', 'bookingsiden', 'teamsiden', 'anmeldelsessiden', 'produktsiden', 'bloggen', 'menysiden', 'siden for vanlige spørsmål', 'siden om oss'].includes(piece.replace(/^.*?(?=kontaktsiden)/, '')), piece);
  assert.match(line.text, /\/om-oss/);
  const long = buildWorkshopGuide({
    questionBank,
    profile: { website: { goal: { text: `${'Bestill time hos oss i dag '.repeat(8)}ferdig` } }, fieldStatus: { 'website.goal.text': 'filled' }, setBy: { 'website.goal.text': 'admin:fiktiv' } },
  });
  assert.match(lineAt(long, 'website.goal.text').value, /(?:oss|dag|time|hos|Bestill)…$/);
});

test('a single Kundedata address slot joins address and town', () => {
  const bank = { generalInfo: { companyAddress: 'Gate 1' }, websiteCreatorQuestions: { town: 'Oslo' } };
  const guide = buildWorkshopGuide({
    questionBank,
    profile: { business: { address: { kundedata: 'address' } }, fieldStatus: { 'business.address': 'filled' } },
    bank,
  });
  const line = lineAt(guide, 'business.address');
  assert.equal(line.value, 'Gate 1, Oslo');
  assert.equal(line.quote, 'Adressen er Gate 1, Oslo ifølge Kundedata. Stemmer det?');
});

test('Kundedata words are spoken, meeting words are not, and redacted lines carry a mark', () => {
  const bank = { generalInfo: { companyName: 'Fiktiv Bil AS' }, websiteCreatorQuestions: { businessWhat: 'Vi henter kundens bil og leverer den vasket', targetAudience: 'Kunden er ofte en travel småbarnsforelder' } };
  const clientGuide = buildWorkshopGuide({ questionBank, profile: null, bank });
  const what = lineAt(clientGuide, 'business.businessWhat');
  assert.equal(what.status, 'filled');
  assert.match(what.quote, /Vi henter kundens bil og leverer den vasket/);
  assert.ok(!what.redacted);
  assert.doesNotMatch(what.text, /redigert/);
  assert.match(lineAt(clientGuide, 'business.audience').quote, /Kunden er ofte en travel småbarnsforelder/);
  const sourced = buildWorkshopGuide({
    questionBank,
    profile: { business: { businessWhat: { ref: 'facts.positioning.businessWhat' } }, fieldStatus: { 'business.businessWhat': 'filled' } },
    facts: { positioning: { businessWhat: 'Vi henter kundens bil' } },
    factSources: { 'positioning.businessWhat': { kind: 'client' } },
  });
  assert.match(lineAt(sourced, 'business.businessWhat').quote, /kundens bil/);
  const conflict = (kind, purpose) => buildWorkshopGuide({
    questionBank,
    profile: {
      fieldStatus: { 'business.audience': 'conflict' },
      openQuestions: [{ path: 'business.audience', candidates: [
        { value: 'Selgeren av en bolig i Oslo', kind },
        { value: 'Boligselgere i Oslo', kind: 'transcript', purpose: 'workshop' },
      ].map((candidate) => (purpose ? { ...candidate, purpose } : candidate)) }],
    },
  });
  const clientConflict = lineAt(conflict('client'), 'business.audience');
  assert.match(clientConflict.quote, /^I Kundedata står det Selgeren av en bolig i Oslo, workshopen sa Boligselgere i Oslo/);
  assert.ok(!clientConflict.candidates[0].redacted);
  assertCleanSpokenQuotes(conflict('client'));
  const meeting = buildWorkshopGuide({
    questionBank,
    profile: { business: { businessWhat: 'kunden driver salongen' }, fieldStatus: { 'business.businessWhat': 'filled' }, factSources: { 'business.businessWhat': { kind: 'transcript', purpose: 'workshop' } } },
  });
  const spokenOnly = lineAt(meeting, 'business.businessWhat');
  assert.equal(spokenOnly.redacted, true);
  assert.doesNotMatch(spokenOnly.quote, /kunden/);
  const admin = buildWorkshopGuide({
    questionBank,
    profile: { business: { businessWhat: 'kunden driver salongen' }, fieldStatus: { 'business.businessWhat': 'filled' }, setBy: { 'business.businessWhat': 'admin:fiktiv' } },
  });
  assert.equal(lineAt(admin, 'business.businessWhat').redacted, true);
  const meetingConflict = lineAt(conflict('transcript', 'sales'), 'business.audience');
  assert.equal(meetingConflict.candidates[0].redacted, true);
  assert.equal(meetingConflict.candidates[1].redacted, undefined);
  assert.match(meetingConflict.text, /^Brukes nå: verdien er redigert/);
  assert.doesNotMatch(meetingConflict.quote, /Selgeren/);
});

test('a route that P1 hashed is not spoken in route lists; an empty result says en ny side', () => {
  const some = buildWorkshopGuide({
    questionBank,
    profile: { website: { pages: { important: ['/side-1711e1', '/kontakt'] } }, fieldStatus: { 'website.pages.important': 'filled' }, setBy: { 'website.pages.important': 'admin:fiktiv' } },
  });
  const line = lineAt(some, 'website.pages.important');
  assert.match(line.quote, /kontaktsiden/);
  assert.doesNotMatch(line.quote, /side-1711e1|siden \//);
  const none = buildWorkshopGuide({
    questionBank,
    profile: { website: { pages: { important: ['/side-1711e1'] } }, fieldStatus: { 'website.pages.important': 'filled' }, setBy: { 'website.pages.important': 'admin:fiktiv' } },
  });
  const empty = lineAt(none, 'website.pages.important');
  assert.equal(empty.status, 'filled');
  assert.match(empty.quote, /en ny side/);
  assert.doesNotMatch(empty.quote, /side-1711e1/);
  const text = buildWorkshopGuide({
    questionBank,
    profile: { website: { pages: { important: '/om-81327a, /priser' } }, fieldStatus: { 'website.pages.important': 'filled' }, setBy: { 'website.pages.important': 'admin:fiktiv' } },
  });
  assert.doesNotMatch(lineAt(text, 'website.pages.important').quote, /81327a/);
  assert.match(lineAt(text, 'website.pages.important').quote, /prissiden/);
  const edit = buildWorkshopGuide({
    questionBank,
    profile: { website: { edits: [{ target: '/side-1711e1', ask: 'Ny overskrift' }] }, fieldStatus: { 'website.edits': 'filled' }, setBy: { 'website.edits': 'admin:fiktiv' } },
  });
  assert.doesNotMatch(lineAt(edit, 'website.edits').quote, /side-1711e1/);
  assert.match(lineAt(edit, 'website.edits').quote, /en ny side/);
});

test('an admin accept of a redacted meeting value over a Kundedata fact is not spoken or labelled Kundedata', async () => {
  const { assembleBrief } = await import('../lib/delivery-brief/assemble.js');
  const client = { id: 'syn-p2-r6', businessName: 'Fiktiv Bil AS', contactPerson: 'Kari Fiktivsen', contactPhone: '+47 000 00 123' };
  const bank = { generalInfo: { companyName: 'Fiktiv Bil AS' }, websiteCreatorQuestions: { businessWhat: 'Vi vasker biler', toneOfVoice: 'Rolig' } };
  const sources = { meetings: [], parts: { meetings: [] }, bank, media: [], seo: {}, cmsSetup: null, changeRequests: [], projectDocument: null, staff: [] };
  const item = { id: 'f-000000000001', type: 'fact', path: 'positioning.businessWhat', value: 'Kari Fiktivsen driver salongen alene', quote: 'Kari driver', speaker: 'Kunde', meetingId: 'm-workshop', purpose: 'workshop', startedAt: '2026-11-20T09:00:00Z', status: 'active', confidence: 0.9 };
  const reviews = { facts: { 'positioning.businessWhat': { status: 'accepted', value: 'kunden driver salongen alene', by: 'admin:ada' } } };
  const brief = assembleBrief({ client, sources, extraction: { items: [item] }, reviews, now: new Date('2026-12-04T03:00:00Z') });
  const guide = buildWorkshopGuide({ questionBank, profile: brief.profile, facts: brief.facts, factSources: brief.factSources, bank });
  const line = lineAt(guide, 'business.businessWhat');
  assert.equal(line.redacted, true);
  assert.equal(line.quote, questionBank.entries.find((row) => row.fieldPath === 'business.businessWhat').question);
  assert.notEqual(line.source, 'Kundedata');
  assert.doesNotMatch(line.quote, /Kundedata|kunden/);
  assertCleanSpokenQuotes(guide);
  const plain = assembleBrief({ client, sources, extraction: { items: [item] }, reviews: {}, now: new Date('2026-12-04T03:00:00Z') });
  const unreviewed = buildWorkshopGuide({ questionBank, profile: plain.profile, facts: plain.facts, factSources: plain.factSources, bank });
  assertCleanSpokenQuotes(unreviewed);
  const reviewedCandidate = buildWorkshopGuide({
    questionBank,
    bank: { websiteCreatorQuestions: { targetAudience: 'Eiere av en bolig' } },
    profile: {
      fieldStatus: { 'business.audience': 'conflict' },
      openQuestions: [{ path: 'business.audience', candidates: [
        { value: 'Selgeren av en bolig', kind: 'client', reviewedBy: 'admin:ada' },
        { value: 'Boligselgere', kind: 'transcript', purpose: 'workshop' },
      ] }],
    },
  });
  assert.equal(lineAt(reviewedCandidate, 'business.audience').candidates[0].redacted, true);
});

test('hashed routes are the P1 hashes of directive ids; without them any six hex characters count', async () => {
  const { createHash } = await import('node:crypto');
  const { routeHashesOf } = await import('../lib/workshop-guide/build-guide.js');
  const hash = (id) => createHash('sha256').update(id).digest('hex').slice(0, 6);
  let digitId = '';
  for (let i = 1; !digitId; i += 1) {
    const id = `dir-${String(i).padStart(12, '0')}`;
    if (/^[0-9]{6}$/.test(hash(id))) digitId = id;
  }
  const hashes = routeHashesOf([{ id: digitId }, { id: 'dir-000000000999' }]);
  assert.ok(hashes.has(hash(digitId)));
  const guide = (important, routeHashes) => buildWorkshopGuide({
    questionBank,
    routeHashes,
    profile: { website: { pages: { important } }, fieldStatus: { 'website.pages.important': 'filled' }, setBy: { 'website.pages.important': 'admin:fiktiv' } },
  });
  const quote = (important, routeHashes) => lineAt(guide(important, routeHashes), 'website.pages.important').quote;
  assert.match(quote(['/kontakt', `/side-${hash(digitId)}`], hashes), /kontaktsiden og en ny side/);
  assert.doesNotMatch(quote(['/kontakt', `/ring-nummer-${hash(digitId)}`], hashes), /ring-nummer/);
  assert.match(quote(['/julesalg-241224'], hashes), /siden \/julesalg-241224/);
  assert.match(quote(['/julesalg-241224'], new Set()), /siden \/julesalg-241224/);
  assert.doesNotMatch(quote(['/julesalg-241224']), /julesalg/);
  assert.match(quote(['/kontakt', '/side-1711e1', '/om-81327a']), /kontaktsiden og 2 nye sider/);
  assert.match(quote(['/kontakt', '/side-1711e1']), /kontaktsiden og en ny side/);
  const two = quote(['/side-1711e1', '/om-81327a']);
  assert.match(two, /2 nye sider/);
  assert.doesNotMatch(two, /en ny side/);
  const mixed = quote(['/kontakt', '/kunden', '/side-1711e1']);
  assert.match(mixed, /kontaktsiden og en ny side/);
  assert.doesNotMatch(mixed, /kunden/);
});

test('a Kundedata value stays client text after a status-only review, a 500-character cut and an email case change', async () => {
  const { assembleBrief } = await import('../lib/delivery-brief/assemble.js');
  const client = { id: 'syn-p2-r7', businessName: 'Fiktiv Bil AS', contactPerson: 'Kari Fiktivsen' };
  const filler = ' Vi har holdt på i mange år og jobber med biler av alle slag, store og små, nye og gamle.'.repeat(8);
  const longWhat = `Vi setter kunden i sentrum og henter bilen hjemme.${filler}`;
  const bank = { generalInfo: { companyName: 'Fiktiv Bil AS', companyEmail: 'Post@Fiktiv.example' }, websiteCreatorQuestions: { businessWhat: longWhat, toneOfVoice: 'Vi hjelper kunden' } };
  const sources = { meetings: [], parts: { meetings: [] }, bank, media: [], seo: {}, cmsSetup: null, changeRequests: [], projectDocument: null, staff: [] };
  const run = (reviews) => {
    const brief = assembleBrief({ client, sources, extraction: { items: [] }, reviews, now: new Date('2026-12-04T03:00:00Z') });
    return buildWorkshopGuide({ questionBank, profile: brief.profile, facts: brief.facts, factSources: brief.factSources, bank });
  };
  const plain = run({});
  const what = lineAt(plain, 'business.businessWhat');
  assert.ok(!what.redacted);
  assert.match(what.quote, /Vi setter kunden i sentrum/);
  const email = lineAt(plain, 'business.email');
  assert.ok(!email.redacted);
  const reviewed = run({ facts: { 'positioning.businessWhat': { status: 'accepted', by: 'admin:ada', at: '2026-12-01T00:00:00Z' } } });
  const reviewedLine = lineAt(reviewed, 'business.businessWhat');
  assert.ok(!reviewedLine.redacted);
  assert.match(reviewedLine.quote, /Vi setter kunden i sentrum/);
  assert.doesNotMatch(reviewedLine.text, /redigert/);
});

test('P1 cut of a long Kundedata text is matched, admin is never a spoken source, and route hashes survive a directive cut', async () => {
  const { assembleBrief } = await import('../lib/delivery-brief/assemble.js');
  const { createHash } = await import('node:crypto');
  const { routeHashesOf } = await import('../lib/workshop-guide/build-guide.js');
  const client = { id: 'syn-p2-r8', businessName: 'Fiktiv Bil AS', orgNumber: '999 888 777', contactPerson: 'Kari Fiktivsen' };
  const sourcesOf = (bank) => ({ meetings: [], parts: { meetings: [] }, bank, media: [], seo: {}, cmsSetup: null, changeRequests: [], projectDocument: null, staff: [] });
  const now = new Date('2026-12-04T03:00:00Z');
  const lead = 'Vi henter kundens bil og leverer den vasket.';
  const paragraphs = `${lead}\n\n${'Vi har holdt på i mange år med biler av alle slag. '.repeat(12)}`;
  const spaced = `${lead} ${'abcd '.repeat(200)}`;
  assert.equal(spaced.trim().charAt(499), ' ');
  for (const long of [paragraphs, spaced]) {
    const bank = { websiteCreatorQuestions: { businessWhat: long } };
    const brief = assembleBrief({ client, sources: sourcesOf(bank), extraction: { items: [] }, reviews: {}, now });
    const guide = buildWorkshopGuide({ questionBank, profile: brief.profile, facts: brief.facts, factSources: brief.factSources, bank });
    const line = lineAt(guide, 'business.businessWhat');
    assert.ok(!line.redacted, 'long Kundedata text is spoken');
    assert.match(line.quote, /Vi henter kundens bil/);
  }
  // A status-only accept of a card fallback is not spoken as "admin".
  const at = '2026-12-01T00:00:00Z';
  const brief = assembleBrief({ client, sources: sourcesOf({}), extraction: { items: [] }, reviews: { facts: { 'identity.brandName': { status: 'accepted', by: 'admin:ada', at }, 'identity.orgNumber': { status: 'client-confirmed', by: 'admin:ada', at } } }, now });
  const guide = buildWorkshopGuide({ questionBank, profile: brief.profile, facts: brief.facts, factSources: brief.factSources, bank: {} });
  assert.doesNotMatch(lineAt(guide, 'business.companyName').quote, /\badmin\b/);
  assert.doesNotMatch(lineAt(guide, 'business.orgNumber').quote, /\badmin\b/);
  // An admin-supplied value (kind admin) has no spoken source either.
  const bank = { generalInfo: { companyName: 'Fiktiv Bil AS' }, websiteCreatorQuestions: { businessWhat: 'Vi henter kundens bil og leverer den vasket' } };
  const adminBrief = assembleBrief({ client, sources: sourcesOf(bank), extraction: { items: [] }, reviews: { facts: { 'positioning.businessWhat': { status: 'accepted', value: 'Vi vasker biler i Oslo', by: 'admin:ada', at } } }, now });
  const adminGuide = buildWorkshopGuide({ questionBank, profile: adminBrief.profile, facts: adminBrief.facts, factSources: adminBrief.factSources, bank });
  const adminLine = lineAt(adminGuide, 'business.businessWhat');
  assert.match(adminLine.quote, /Vi vasker biler i Oslo/);
  assert.doesNotMatch(adminLine.quote, /\badmin\b/);
  assertCleanSpokenQuotes(adminGuide);
  const kindAdmin = buildWorkshopGuide({
    questionBank,
    profile: { business: { businessWhat: { ref: 'facts.positioning.businessWhat' } }, fieldStatus: { 'business.businessWhat': 'filled' } },
    facts: { positioning: { businessWhat: 'Vi vasker biler' } },
    factSources: { 'positioning.businessWhat': { kind: 'admin', reviewedBy: 'admin:ada' } },
  });
  assert.doesNotMatch(lineAt(kindAdmin, 'business.businessWhat').quote, /\badmin\b/);
  // P1 cuts directives after the profile is built: a hash with a hex letter counts without the set; an all-digit hash needs it.
  const hash = (id) => createHash('sha256').update(id).digest('hex').slice(0, 6);
  const ids = [];
  for (let i = 1; ids.length < 4; i += 1) {
    const id = `dir-${String(i).padStart(12, '0')}`;
    const digits = /^[0-9]{6}$/.test(hash(id));
    if (ids.length === 0 ? digits : !digits) ids.push(id);
  }
  const hashes = routeHashesOf(ids.slice(0, 2).map((id) => ({ id })));
  const quote = (important) => lineAt(buildWorkshopGuide({
    questionBank,
    routeHashes: hashes,
    profile: { website: { pages: { important } }, fieldStatus: { 'website.pages.important': 'filled' }, setBy: { 'website.pages.important': 'admin:fiktiv' } },
  }), 'website.pages.important').quote;
  assert.match(quote(['/kontakt', `/side-${hash(ids[0])}`, `/om-${hash(ids[3])}`]), /kontaktsiden og 2 nye sider/);
  assert.match(quote(['/julesalg-241224']), /siden \/julesalg-241224/);
});

test('a filled sales read shows only that it exists, never its text, because the guide may be on a shared screen', () => {
  const fixture = structuredClone(fixtures[0]);
  fixture.internalProfile.internal.salesRead = 'Kunden er prisbevisst og vil ha alt skriftlig';
  fixture.internalProfile.fieldStatus['internal.salesRead'] = 'filled';
  const guide = guideFor(fixture);
  const line = lineAt(guide, 'internal.salesRead');
  assert.equal(line.status, 'filled');
  assert.equal(line.value, undefined);
  assert.doesNotMatch(line.staffLine, /prisbevisst/);
  assert.doesNotMatch(line.text, /prisbevisst/);
  assert.doesNotMatch(JSON.stringify(guide), /prisbevisst/);
  assert.match(line.staffLine, /notert i kundekortet/);
});
