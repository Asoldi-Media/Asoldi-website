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

const { buildWorkshopGuide } = await import('../lib/workshop-guide/build-guide.js');
const { handleWorkshopGuideRequest } = await import('../lib/workshop-guide/http.js');
const sales = await import('../data/sales.js');
const express = (await import('express')).default;

const questionBank = JSON.parse(readFileSync(join(root, 'lib/workshop-guide/question-bank.json'), 'utf8'));
const fixtures = ['cafe', 'plumber', 'law-firm'].map((name) => (
  JSON.parse(readFileSync(join(root, 'scripts/fixtures/client-profile', `${name}.json`), 'utf8'))
));

function linesOf(guide) {
  return guide.sections.flatMap((section) => section.lines);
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
    assert.deepEqual(guide.sections.map((section) => section.stage), questionBank.stages);
    for (const section of guide.sections) {
      const expectedIds = questionBank.entries.filter((entry) => entry.stage === section.stage).map((entry) => entry.id);
      assert.deepEqual(section.lines.map((row) => row.id), expectedIds);
    }
    for (const entry of questionBank.entries) {
      const row = lineAt(guide, entry.fieldPath);
      assert.equal(row.status, expectedStatus(fixture, entry), `${fixture.name} ${entry.fieldPath}`);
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
    assert.equal(
      guide.sections.reduce((sum, section) => sum + section.lines.filter((row) => row.status !== 'filled').length, 0),
      openHeader,
    );
  }
});

test('conflict lines list both candidates with the winner first, and filled lines carry source and quote', () => {
  const law = fixtures.find((fixture) => fixture.profile.fieldStatus['website.goal.category'] === 'conflict');
  const guide = guideFor(law);
  const goal = lineAt(guide, 'website.goal.category');
  assert.equal(goal.status, 'conflict');
  assert.deepEqual(goal.candidates.map((candidate) => candidate.value), ['å be om tilbud', 'å ta kontakt']);
  assert.deepEqual(goal.candidates.map((candidate) => candidate.source), ['workshop', 'bookersamtale']);
  assert.equal(goal.quote, 'Vi vil helst at folk ber om en vurdering');
  const phone = lineAt(guide, 'business.phone');
  assert.equal(phone.status, 'conflict');
  assert.deepEqual(phone.candidates.map((candidate) => candidate.value), ['+4700000006', '+4700000007']);
  assert.equal(phone.candidates[0].source, 'kundeportalen');
  assert.equal(phone.candidates[1].source, 'workshop');

  const reversed = structuredClone(law);
  const question = reversed.profile.openQuestions.find((row) => row.path === 'website.goal.category');
  question.candidates.reverse();
  const reordered = lineAt(guideFor(reversed), 'website.goal.category');
  assert.equal(reordered.candidates[0].source, 'workshop');
  assert.equal(reordered.candidates[1].source, 'bookersamtale');

  const cafe = fixtures.find((fixture) => fixture.profile.website.goal.category === 'visit');
  const cafeGoal = lineAt(guideFor(cafe), 'website.goal.category');
  assert.equal(cafeGoal.status, 'filled');
  assert.equal(cafeGoal.source, 'salgsmøte');
  assert.equal(cafeGoal.value, 'å besøke dere');
  assert.equal(cafeGoal.text, 'Fra salgsmøte har vi at hovedmålet er å besøke dere. Er det fortsatt riktig?');

  const plumber = fixtures.find((fixture) => fixture.profile.setBy['website.goal.category'] === 'admin:fiktiv-anna');
  const plumberGoal = lineAt(guideFor(plumber), 'website.goal.category');
  assert.equal(plumberGoal.source, 'admin');
  assert.equal(plumberGoal.value, 'å ringe');

  const quoted = structuredClone(cafe);
  quoted.profile.factSources['website.goal.text'] = { purpose: 'workshop', quote: 'Finn oss på knappen' };
  quoted.profile.setBy['website.goal.text'] = 'ai:brief-workshop@abcd1234';
  const textLine = lineAt(guideFor(quoted), 'website.goal.text');
  assert.equal(textLine.source, 'workshop');
  assert.equal(textLine.quote, 'Finn oss på knappen');
  assert.match(textLine.text, /Finn oss/);

  const labeled = structuredClone(plumber);
  labeled.profile.setBy['website.goal.url'] = 'ai:extract-booker@abcd1234';
  labeled.profile.setBy['website.domain.name'] = 'ai:extract-iteration@abcd1234';
  labeled.profile.setBy['business.email'] = 'client';
  const labeledGuide = guideFor(labeled);
  assert.equal(lineAt(labeledGuide, 'website.goal.url').source, 'bookersamtale');
  assert.equal(lineAt(labeledGuide, 'website.domain.name').source, 'iterasjon');
  assert.equal(lineAt(labeledGuide, 'business.email').source, 'Kundedata');
});

test('internal lines are staff-only', () => {
  for (const fixture of fixtures) {
    const internal = linesOf(guideFor(fixture)).filter((row) => row.dataSet === 'internal');
    assert.equal(internal.length, questionBank.entries.filter((entry) => entry.dataSet === 'internal').length);
    for (const row of internal) {
      assert.equal(row.spoken, false);
      assert.equal(typeof row.staffLine, 'string');
      assert.match(row.staffLine, /^Intern:/);
    }
    const call = internal.find((row) => row.fieldPath === 'internal.callNumber');
    assert.equal(call.status, 'filled');
    assert.match(call.staffLine, new RegExp(fixture.internalProfile.internal.callNumber.replace('+', '\\+')));
  }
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
  assert.equal(goal.text, questionBank.entries.find((entry) => entry.fieldPath === 'website.goal.category').question);
  assert.ok(goal.items.length >= 1);
  assert.ok(linesOf(guide).filter((row) => row.dataSet === 'website').every((row) => row.status === 'open'));
});

test('assistant-gathered hours are labeled AI-assistent', () => {
  const bank = {
    openingHours: { days: [{ day: 'Mandag', opensAt: '09:00', closesAt: '15:00', closed: false }] },
  };
  const done = buildWorkshopGuide({ questionBank, bank, assistant: { doneSteps: ['hours'] } });
  const hours = lineAt(done, 'business.openingHours');
  assert.equal(hours.status, 'filled');
  assert.equal(hours.source, 'AI-assistent');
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
  writeFileSync(join(briefDir, 'latest.json'), JSON.stringify({ profile: cafe.profile }));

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
    assert.equal(lineAt(body, 'website.goal.category').source, 'salgsmøte');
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
