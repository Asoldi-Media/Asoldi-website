import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-workshop-after-'));
process.env.APP_DATA_DIR = dataDir;
delete process.env.DEEPSEEK_API_KEY;

const { defaultAutomationSettings } = await import('../data/automation-settings.js');
const sales = await import('../data/sales.js');
const { withReleases } = await import('./fixtures/test-releases.mjs');
const { getWorkshopRecord } = await import('../lib/workshop-record.js');
const { readBriefState } = await import('../lib/delivery-brief/store.js');
const { REBUILD_DEBOUNCE_MS } = await import('../lib/delivery-brief/index.js');
const { afterWorkshopTranscript } = await import('../lib/workshop-after.js');
const { guideLinesForClient } = await import('../lib/workshop-guide-portal.js');
const { loadPrepNeedLines } = await import('../lib/workshop-prep-send.js');

const PREP_SNAPSHOT = JSON.parse(readFileSync(new URL('./fixtures/prep-need-lines-fjord.json', import.meta.url), 'utf8'));
const TRANSCRIPT = 'Den hemmelige oppskriften paa kanelbolle fra ovnen i bakgaarden.';

function settingsFor(id, mode) {
  const settings = withReleases(defaultAutomationSettings());
  settings.brief = {
    enabled: mode !== 'off',
    mode: mode === 'auto' ? 'auto' : 'shadow',
  };
  settings.pilotClientIds = mode === 'auto' ? [id] : [];
  return settings;
}

function seed(id) {
  return sales.createSalesClient({
    id,
    businessName: 'Fjord Bakeri',
    product: 'asoldi',
  });
}

function validResult(meetingId = 'meet-fjord-1', evaluatedAt = '2026-11-02T09:00:00.000Z') {
  return {
    eval: {
      meetingId,
      valid: true,
      reason: 'En ekte workshop om nettsiden.',
      evaluatedAt,
      source: 'ai',
    },
    workshop: { heldAt: evaluatedAt, transcriptEval: { meetingId, valid: true, evaluatedAt } },
  };
}

const prepDeps = {
  getProfile: () => ({ clientDataBank: {} }),
  getTranscripts: () => [],
  listMail: async () => ({ skipped: true, messages: [] }),
  listInbox: () => [],
};

test('a valid transcript rebuilds once in auto and shadow, with backoff ignored, and not when the brief is off', async () => {
  const calls = [];
  const rebuildBrief = async (client, options) => {
    calls.push({ id: client.id, ignoreBackoff: options?.ignoreBackoff });
  };

  const auto = seed('fjord-after-auto');
  const autoResult = validResult('meet-auto', '2026-11-02T09:00:00.000Z');
  const first = await afterWorkshopTranscript(auto, autoResult, {
    settings: settingsFor(auto.id, 'auto'),
    dataDir,
    rebuildBrief,
  });
  const second = await afterWorkshopTranscript(sales.getSalesClientById(auto.id), autoResult, {
    settings: settingsFor(auto.id, 'auto'),
    dataDir,
    rebuildBrief,
  });
  assert.deepEqual(first, { rebuilt: true, reason: 'rebuilt' });
  assert.deepEqual(second, { rebuilt: false, reason: 'already' });
  assert.equal(getWorkshopRecord(sales.getSalesClientById(auto.id)).briefRebuildFor, 'meet-auto|2026-11-02T09:00:00.000Z');

  const shadow = seed('fjord-after-shadow');
  const shadowOut = await afterWorkshopTranscript(shadow, validResult('meet-shadow', '2026-11-02T10:00:00.000Z'), {
    settings: settingsFor(shadow.id, 'shadow'),
    dataDir,
    rebuildBrief,
  });
  assert.deepEqual(shadowOut, { rebuilt: true, reason: 'rebuilt' });

  const off = seed('fjord-after-off');
  const offOut = await afterWorkshopTranscript(off, validResult('meet-off', '2026-11-02T11:00:00.000Z'), {
    settings: settingsFor(off.id, 'off'),
    dataDir,
    rebuildBrief,
  });
  assert.deepEqual(offOut, { rebuilt: false, reason: 'off' });

  assert.deepEqual(calls, [
    { id: 'fjord-after-auto', ignoreBackoff: true },
    { id: 'fjord-after-shadow', ignoreBackoff: true },
  ]);
});

test('an invalid or skipped transcript does not rebuild', async () => {
  const calls = [];
  const rebuildBrief = async () => { calls.push(1); };
  const client = seed('fjord-after-skip');
  const settings = settingsFor(client.id, 'auto');
  const invalid = await afterWorkshopTranscript(client, {
    skipped: 'invalid-transcript',
    eval: { meetingId: 'meet-bad', valid: false, evaluatedAt: '2026-11-02T09:00:00.000Z', reason: TRANSCRIPT },
  }, { settings, dataDir, rebuildBrief });
  const skipped = await afterWorkshopTranscript(client, { skipped: 'already-applied' }, { settings, dataDir, rebuildBrief });
  const noEval = await afterWorkshopTranscript(client, {
    eval: { meetingId: 'meet-bad', valid: false, evaluatedAt: '2026-11-02T09:00:00.000Z' },
  }, { settings, dataDir, rebuildBrief });
  assert.equal(invalid.rebuilt, false);
  assert.equal(skipped.rebuilt, false);
  assert.equal(noEval.rebuilt, false);
  assert.deepEqual(calls, []);
});

test('brief-busy sets a pending flag, does not throw, and leaves the caller result unchanged', async () => {
  const client = seed('fjord-after-busy');
  const result = validResult('meet-busy', '2026-11-03T09:00:00.000Z');
  result.note = TRANSCRIPT;
  const before = structuredClone(result);
  const clientBefore = structuredClone(client);
  const out = await afterWorkshopTranscript(client, result, {
    settings: settingsFor(client.id, 'auto'),
    dataDir,
    rebuildBrief: async () => {
      const error = new Error(TRANSCRIPT);
      error.code = 'brief-busy';
      throw error;
    },
  });
  assert.deepEqual(out, { rebuilt: false, reason: 'brief-busy' });
  assert.deepEqual(result, before);
  assert.deepEqual(client, clientBefore);
  const record = getWorkshopRecord(sales.getSalesClientById(client.id));
  assert.equal(record.briefRebuildPending, true);
  const state = readBriefState(client.id, { dataDir });
  assert.equal(typeof state.pendingHash, 'string');
  assert.ok(state.pendingHash.length > 0);
  assert.equal(state.builtInputHash, '');
  const since = Date.parse(state.pendingSince);
  assert.ok(Number.isFinite(since));
  assert.ok(Date.now() - since >= REBUILD_DEBOUNCE_MS);
});

test('a rebuild error is one log line without transcript text and the caller still succeeds', async () => {
  const client = seed('fjord-after-err');
  const result = validResult('meet-err', '2026-11-04T09:00:00.000Z');
  result.eval.reason = TRANSCRIPT;
  const before = structuredClone(result);
  const lines = [];
  const original = console.warn;
  console.warn = (...args) => { lines.push(args.map((part) => String(part)).join(' ')); };
  let out;
  try {
    out = await afterWorkshopTranscript(client, result, {
      settings: settingsFor(client.id, 'auto'),
      dataDir,
      rebuildBrief: async () => {
        throw new Error(TRANSCRIPT);
      },
    });
  } finally {
    console.warn = original;
  }
  assert.deepEqual(out, { rebuilt: false, reason: 'rebuild-failed' });
  assert.deepEqual(result, before);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /fjord-after-err/);
  assert.equal(lines[0].includes(TRANSCRIPT), false);
});

test('guide lines for the client are only open business and website questions', () => {
  const guide = {
    schema: 'asoldi.workshop-guide/1',
    counts: { open: 3 },
    sections: [{
      stage: 'Domene og tilgang',
      lines: [
        { id: 'l1', fieldPath: 'website.domain.name', dataSet: 'website', status: 'open', text: 'Hvilket domene skal nettsiden bruke?' },
        { id: 'l2', fieldPath: 'website.domain.ownership', dataSet: 'website', status: 'filled', text: 'Dere eier domenet.' },
        { id: 'l3', fieldPath: 'business.openingHours', dataSet: 'business', status: 'conflict', text: 'To kilder er uenige om åpningstidene.' },
        { id: 'l4', fieldPath: 'internal.salesRead', dataSet: 'internal', status: 'open', text: 'Selgerens private lesning av kunden.' },
        { id: 'l5', fieldPath: 'internal.ownerName', dataSet: 'website', status: 'open', text: 'Dette skal aldri ut.' },
        { id: 'l6', fieldPath: 'business.audience', dataSet: 'business', status: 'open', text: 'Hvem skal siden treffe?' },
        { id: 'l7', fieldPath: 'website.goal.text', dataSet: 'website', status: 'open', text: '', quote: 'Hva skal besøkende gjøre?' },
      ],
    }],
  };
  assert.deepEqual(guideLinesForClient(guide), [
    { id: 'guide:website.domain.name', title: 'Hvilket domene skal nettsiden bruke?', detail: '', source: 'guide' },
    { id: 'guide:business.audience', title: 'Hvem skal siden treffe?', detail: '', source: 'guide' },
    { id: 'guide:website.goal.text', title: 'Hva skal besøkende gjøre?', detail: '', source: 'guide' },
  ]);
  assert.deepEqual(guideLinesForClient(null), []);
});

test('prep need lines without guide lines match the fixture, and guide lines are appended and de-duplicated', async () => {
  const client = { id: 'fjord-bakeri', businessName: 'Fjord Bakeri', product: 'asoldi' };
  const plain = await loadPrepNeedLines(client, prepDeps);
  const empty = await loadPrepNeedLines(client, { ...prepDeps, guideLines: [] });
  assert.deepEqual(plain, PREP_SNAPSHOT);
  assert.deepEqual(empty, PREP_SNAPSHOT);

  const guideLines = [
    { id: 'guide:website.domain.name', title: 'Hvilket domene skal nettsiden bruke?', detail: '', source: 'guide' },
    { id: 'guide:business.openingHours', title: 'Når har dere åpent?', detail: '', source: 'guide' },
    { id: 'guide:business.logoFile', title: 'Kan dere sende logoen?', detail: '', source: 'guide' },
    { id: 'guide:website.edits', title: 'Hvilke produktbilder mangler?', detail: '', source: 'guide' },
    { id: 'guide:internal.salesRead', title: 'Privat notat', detail: '', source: 'guide' },
    { id: 'guide:website.goal.text', title: 'Hva skal besøkende gjøre på siden?', detail: '', source: 'guide' },
    { id: 'guide:business.audience', title: 'Hvem skal siden treffe?', detail: '', source: 'guide' },
  ];
  const merged = await loadPrepNeedLines(client, { ...prepDeps, guideLines });
  assert.deepEqual(merged, [
    ...PREP_SNAPSHOT,
    { id: 'guide:website.goal.text', title: 'Hva skal besøkende gjøre på siden?', detail: '', source: 'guide' },
    { id: 'guide:business.audience', title: 'Hvem skal siden treffe?', detail: '', source: 'guide' },
  ]);
});
