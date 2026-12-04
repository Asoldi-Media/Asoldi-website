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
const { readBriefState, updateBriefState } = await import('../lib/delivery-brief/store.js');
const { REBUILD_DEBOUNCE_MS } = await import('../lib/delivery-brief/index.js');
const { afterWorkshopTranscript } = await import('../lib/workshop-after.js');
const { CLIENT_QUESTIONS, guideLinesForClient } = await import('../lib/workshop-guide-portal.js');
const { loadPrepNeedLines } = await import('../lib/workshop-prep-send.js');

const PREP_SNAPSHOT = JSON.parse(readFileSync(new URL('./fixtures/prep-need-lines-fjord.json', import.meta.url), 'utf8'));
const QUESTION_BANK = JSON.parse(readFileSync(new URL('../lib/workshop-guide/question-bank.json', import.meta.url), 'utf8'));
const TRANSCRIPT = 'Den hemmelige oppskriften paa kanelbolle fra ovnen i bakgaarden.';

function settingsFor(id, mode, loop = 'on') {
  const settings = withReleases(defaultAutomationSettings());
  settings.brief = {
    enabled: mode !== 'off',
    mode: mode === 'auto' ? 'auto' : 'shadow',
  };
  settings.pilotClientIds = mode === 'auto' ? [id] : [];
  settings.delivery.loop = {
    enabled: loop !== 'off',
    mode: 'shadow',
    paused: loop === 'paused' ? { reason: 'test' } : null,
  };
  return settings;
}

function seed(id, { stage = '', product = 'asoldi' } = {}) {
  const created = sales.createSalesClient({
    id,
    businessName: 'Fjord Bakeri',
    product,
    ...(stage ? { progression: { contractSigned: true } } : {}),
  });
  if (!stage) return created;
  return sales.setSalesDelivery(id, { stage }, { by: 'test', reason: 'test' });
}

function guideDoc(lines) {
  return { schema: 'asoldi.workshop-guide/1', sections: [{ stage: 'Samlet', lines }] };
}

function openGuideLine(fieldPath, dataSet, extra = {}) {
  return {
    fieldPath,
    dataSet,
    status: 'open',
    spoken: true,
    text: `Møteprat om ${fieldPath}.`,
    quote: `Sitat ${fieldPath}.`,
    ...extra,
  };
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

  const auto = seed('fjord-after-auto', { stage: 'signed' });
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

  const shadow = seed('fjord-after-shadow', { stage: 'signed' });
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
  const client = seed('fjord-after-busy', { stage: 'signed' });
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
  assert.equal(record.briefRebuildPending, undefined);
  assert.equal(record.briefRebuildFor, 'meet-busy|2026-11-03T09:00:00.000Z');
  const state = readBriefState(client.id, { dataDir });
  assert.equal(typeof state.pendingHash, 'string');
  assert.ok(state.pendingHash.length > 0);
  assert.equal('builtInputHash' in state, false);
  assert.equal('partial' in state, false);
  assert.equal('retryAt' in state, false);
  assert.equal('failureRetryAt' in state, false);
  const since = Date.parse(state.pendingSince);
  assert.ok(Number.isFinite(since));
  assert.ok(Date.now() - since >= REBUILD_DEBOUNCE_MS);
});

test('a rebuild error is one log line without transcript text and the caller still succeeds', async () => {
  const client = seed('fjord-after-err', { stage: 'signed' });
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
    { id: 'guide:website.domain.name', title: CLIENT_QUESTIONS['website.domain.name'], detail: '', source: 'guide' },
    { id: 'guide:business.audience', title: CLIENT_QUESTIONS['business.audience'], detail: '', source: 'guide' },
    { id: 'guide:website.goal.text', title: CLIENT_QUESTIONS['website.goal.text'], detail: '', source: 'guide' },
  ]);
  const mailed = JSON.stringify(guideLinesForClient(guide));
  assert.equal(mailed.includes('Hvilket domene skal nettsiden bruke?'), false);
  assert.equal(mailed.includes('Hva skal besøkende gjøre?'), false);
  assert.equal(mailed.includes('Hvem skal siden treffe?'), false);
  assert.deepEqual(guideLinesForClient(null), []);
  assert.deepEqual(guideLinesForClient(guideDoc([
    openGuideLine('business.email', 'business', { spoken: false }),
  ])), []);
});

test('prep need lines without a guide match the fixture, and a guide adds only uncovered client questions', async () => {
  const client = { id: 'fjord-bakeri', businessName: 'Fjord Bakeri', product: 'asoldi' };
  const plain = await loadPrepNeedLines(client, prepDeps);
  const empty = await loadPrepNeedLines(client, { ...prepDeps, guide: guideDoc([]) });
  assert.deepEqual(plain, PREP_SNAPSHOT);
  assert.deepEqual(empty, PREP_SNAPSHOT);

  const raw = await loadPrepNeedLines(client, {
    ...prepDeps,
    guideLines: [
      { id: 'guide:business.email', title: 'Møteprat som ikke skal med', detail: 'Sitat fra møtet', source: 'guide' },
    ],
  });
  assert.deepEqual(raw, PREP_SNAPSHOT);

  const guide = guideDoc([
    openGuideLine('website.domain.name', 'website'),
    openGuideLine('business.openingHours', 'business'),
    openGuideLine('business.audience', 'business'),
    openGuideLine('website.edits', 'website', { text: 'Hvilke produktbilder mangler?', quote: 'Produktbildet fra møtet.' }),
    openGuideLine('internal.salesRead', 'internal'),
    openGuideLine('website.goal.text', 'website'),
    openGuideLine('business.email', 'business'),
    openGuideLine('business.phone', 'business'),
    openGuideLine('business.onlineOnly', 'business'),
    openGuideLine('website.domain.ownership', 'website'),
  ]);
  const merged = await loadPrepNeedLines(client, { ...prepDeps, guide });
  assert.deepEqual(merged, [
    ...PREP_SNAPSHOT,
    { id: 'guide:business.email', title: CLIENT_QUESTIONS['business.email'], detail: '', source: 'guide' },
    { id: 'guide:business.phone', title: CLIENT_QUESTIONS['business.phone'], detail: '', source: 'guide' },
    { id: 'guide:business.onlineOnly', title: CLIENT_QUESTIONS['business.onlineOnly'], detail: '', source: 'guide' },
  ]);
  assert.equal(merged.find((row) => row.id === 'target-audience').title, 'Målgruppe');
  assert.equal(merged.some((row) => row.id === 'guide:business.audience'), false);
  assert.equal(merged.some((row) => row.id === 'guide:website.edits'), false);
  assert.equal(JSON.stringify(merged).includes('Møteprat'), false);
  assert.equal(JSON.stringify(merged).includes('Produktbildet'), false);
});

test('guide lines are not de-duplicated against each other, and product lines do not drop website.edits', async () => {
  const client = { id: 'fjord-med-domene', businessName: 'Fjord Bakeri', product: 'asoldi' };
  const guide = guideDoc([
    openGuideLine('website.domain.name', 'website'),
    openGuideLine('website.domain.ownership', 'website'),
    openGuideLine('website.edits', 'website', { text: 'Hvilke produktbilder mangler?', quote: 'Produktbildet fra møtet.' }),
    openGuideLine('business.onlineOnly', 'business'),
  ]);
  const merged = await loadPrepNeedLines(client, {
    ...prepDeps,
    getProfile: () => ({ clientDataBank: { websiteCreatorQuestions: { websiteDomain: 'nordlys.example' } } }),
    guide,
  });
  const ids = merged.map((row) => row.id);
  assert.equal(ids.includes('need.domain'), false);
  assert.ok(ids.includes('product-name'));
  assert.equal(ids.includes('guide:website.edits'), false);
  assert.deepEqual(ids.filter((id) => id.startsWith('guide:')), [
    'guide:website.domain.name',
    'guide:website.domain.ownership',
    'guide:business.onlineOnly',
  ]);
  assert.equal(merged.find((row) => row.id === 'guide:website.domain.name').title, CLIENT_QUESTIONS['website.domain.name']);
  assert.equal(merged.find((row) => row.id === 'guide:website.domain.ownership').title, CLIENT_QUESTIONS['website.domain.ownership']);
});

test('a guide with every bank field open mails only the allow-list, in the table wording', () => {
  const lines = QUESTION_BANK.entries.map((entry) => openGuideLine(entry.fieldPath, entry.dataSet, { spoken: entry.spoken }));
  const out = guideLinesForClient(guideDoc(lines));
  const expected = QUESTION_BANK.entries
    .filter((entry) => Object.prototype.hasOwnProperty.call(CLIENT_QUESTIONS, entry.fieldPath))
    .map((entry) => ({
      id: `guide:${entry.fieldPath}`,
      title: CLIENT_QUESTIONS[entry.fieldPath],
      detail: '',
      source: 'guide',
    }));
  assert.equal(expected.length, Object.keys(CLIENT_QUESTIONS).length);
  assert.deepEqual(out, expected);
  const blob = JSON.stringify(out);
  for (const entry of QUESTION_BANK.entries) {
    assert.equal(blob.includes(`Sitat ${entry.fieldPath}`), false, entry.fieldPath);
    assert.equal(blob.includes(`Møteprat om ${entry.fieldPath}`), false, entry.fieldPath);
  }
  for (const fieldPath of ['website.sections', 'website.edits', 'website.routing.nav', 'website.outOfScope', 'internal.salesRead']) {
    assert.equal(out.some((row) => row.id === `guide:${fieldPath}`), false, fieldPath);
  }
});

test('a shadow client who has not signed and is not a pilot does not rebuild', async () => {
  const calls = [];
  const client = seed('fjord-after-nospend');
  const out = await afterWorkshopTranscript(client, validResult('meet-nospend', '2026-11-06T09:00:00.000Z'), {
    settings: settingsFor(client.id, 'shadow'),
    dataDir,
    rebuildBrief: async () => { calls.push(1); },
  });
  assert.deepEqual(out, { rebuilt: false, reason: 'no-input' });
  assert.deepEqual(calls, []);
  assert.equal(Object.hasOwn(getWorkshopRecord(sales.getSalesClientById(client.id)), 'briefRebuildFor'), false);
});

test('a forced regenerate with no stored eval rebuilds once, and the next force is already', async () => {
  const client = seed('fjord-after-force', { stage: 'signed' });
  const evaluatedAt = '2026-11-05T09:00:00.000Z';
  const transcriptEval = {
    meetingId: 'meet-force',
    valid: true,
    reason: 'admin-regenerate',
    evaluatedAt,
    source: 'hard-gate',
  };
  const calls = [];
  const deps = {
    settings: settingsFor(client.id, 'auto'),
    dataDir,
    rebuildBrief: async () => { calls.push(1); },
  };
  const first = await afterWorkshopTranscript(client, { eval: null, workshop: { transcriptEval } }, deps);
  const second = await afterWorkshopTranscript(sales.getSalesClientById(client.id), {
    eval: transcriptEval,
    workshop: { transcriptEval },
  }, deps);
  assert.deepEqual(first, { rebuilt: true, reason: 'rebuilt' });
  assert.deepEqual(second, { rebuilt: false, reason: 'already' });
  assert.deepEqual(calls, [1]);
  assert.equal(getWorkshopRecord(sales.getSalesClientById(client.id)).briefRebuildFor, `meet-force|${evaluatedAt}`);
});

test('a rebuild reports its status, and lease-lost or partial are not a success', async () => {
  const client = seed('fjord-after-status', { stage: 'signed' });
  const settings = settingsFor(client.id, 'auto');
  const run = (meetingId, at, rebuildBrief) => afterWorkshopTranscript(
    sales.getSalesClientById(client.id),
    validResult(meetingId, at),
    { settings, dataDir, rebuildBrief },
  );
  const start = Date.now();
  let deadline = 0;
  const unchanged = await run('meet-status-1', '2026-11-09T09:00:00.000Z', async (_client, options) => {
    deadline = options.deadline;
    assert.equal(options.ignoreBackoff, true);
    return { status: 'unchanged' };
  });
  assert.deepEqual(unchanged, { rebuilt: true, reason: 'unchanged' });
  assert.ok(deadline >= start + 5 * 60 * 1000);
  assert.ok(deadline <= Date.now() + 5 * 60 * 1000);
  const lost = await run('meet-status-2', '2026-11-09T10:00:00.000Z', async () => ({ status: 'lease-lost' }));
  assert.deepEqual(lost, { rebuilt: false, reason: 'lease-lost' });
  const partial = await run('meet-status-3', '2026-11-09T11:00:00.000Z', async () => ({ status: 'partial' }));
  assert.deepEqual(partial, { rebuilt: false, reason: 'partial' });
});

test('brief-busy keeps rebuild bookkeeping and skips a brief that is already current', async () => {
  const client = seed('fjord-after-stamp', { stage: 'signed' });
  const settings = settingsFor(client.id, 'auto');
  const rebuildBrief = async () => {
    const error = new Error('busy');
    error.code = 'brief-busy';
    throw error;
  };
  const deps = { settings, dataDir, rebuildBrief };
  await afterWorkshopTranscript(client, validResult('meet-stamp-1', '2026-11-07T09:00:00.000Z'), deps);
  const stamped = readBriefState(client.id, { dataDir });
  assert.ok(stamped.pendingHash);
  updateBriefState(client.id, {
    builtInputHash: 'not-the-hash',
    partial: true,
    retryAt: '2026-12-01T00:00:00.000Z',
    failureRetryAt: '2026-12-02T00:00:00.000Z',
  }, { dataDir });
  await afterWorkshopTranscript(sales.getSalesClientById(client.id), validResult('meet-stamp-2', '2026-11-08T09:00:00.000Z'), deps);
  const kept = readBriefState(client.id, { dataDir });
  assert.equal(kept.builtInputHash, 'not-the-hash');
  assert.equal(kept.partial, true);
  assert.equal(kept.retryAt, '2026-12-01T00:00:00.000Z');
  assert.equal(kept.failureRetryAt, '2026-12-02T00:00:00.000Z');
  assert.equal(kept.pendingHash, stamped.pendingHash);
  updateBriefState(client.id, { builtInputHash: kept.pendingHash }, { dataDir });
  const current = readBriefState(client.id, { dataDir });
  const skipped = await afterWorkshopTranscript(
    sales.getSalesClientById(client.id),
    validResult('meet-stamp-3', '2026-11-08T12:00:00.000Z'),
    deps,
  );
  assert.deepEqual(skipped, { rebuilt: false, reason: 'brief-busy' });
  assert.deepEqual(readBriefState(client.id, { dataDir }), current);
});

test('a loop that is off or paused does not rebuild and stores nothing', async () => {
  const calls = [];
  const rebuildBrief = async () => { calls.push(1); };
  for (const loop of ['off', 'paused']) {
    const client = seed(`fjord-after-loop-${loop}`, { stage: 'signed' });
    const out = await afterWorkshopTranscript(client, validResult(`meet-loop-${loop}`, '2026-11-10T09:00:00.000Z'), {
      settings: settingsFor(client.id, 'auto', loop),
      dataDir,
      rebuildBrief,
    });
    assert.deepEqual(out, { rebuilt: false, reason: 'loop-off' });
    assert.equal(Object.hasOwn(getWorkshopRecord(sales.getSalesClientById(client.id)), 'briefRebuildFor'), false);
  }
  assert.deepEqual(calls, []);
});

test('an ssu client is outside the delivery loop and does not rebuild', async () => {
  const calls = [];
  const client = seed('fjord-after-ssu', { stage: 'signed', product: 'ssu' });
  const out = await afterWorkshopTranscript(client, validResult('meet-ssu', '2026-11-10T10:00:00.000Z'), {
    settings: settingsFor(client.id, 'auto'),
    dataDir,
    rebuildBrief: async () => { calls.push(1); },
  });
  assert.deepEqual(out, { rebuilt: false, reason: 'out-of-scope' });
  assert.deepEqual(calls, []);
  assert.equal(Object.hasOwn(getWorkshopRecord(sales.getSalesClientById(client.id)), 'briefRebuildFor'), false);
});

test('both workshop save paths call the after-workshop hook', () => {
  const server = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  const hook = server.slice(
    server.indexOf('function scheduleAfterWorkshop'),
    server.indexOf('async function applyWorkshopProjectDocumentJob'),
  );
  assert.match(hook, /afterWorkshopTranscript\(/);
  const job = server.slice(
    server.indexOf('async function applyWorkshopProjectDocumentJob'),
    server.indexOf('function applyRecordingMetaToSalesClient'),
  );
  assert.match(job, /scheduleAfterWorkshop\(/);
  const summaryStart = server.indexOf("app.post('/api/admin/sales/:id/workshop/summary'");
  const summaryEnd = server.indexOf("app.patch('/api/admin/sales/:id/workshop/informasjon'");
  assert.ok(summaryStart > 0 && summaryEnd > summaryStart);
  assert.match(server.slice(summaryStart, summaryEnd), /scheduleAfterWorkshop\(/);
});

test('prototype names are never allow-listed or covered', async () => {
  const { guideLinesForClient } = await import('../lib/workshop-guide-portal.js');
  const guide = { sections: [{ lines: ['constructor', 'toString', '__proto__'].map((fieldPath) => ({ fieldPath, dataSet: 'business', status: 'open', spoken: true })) }] };
  assert.deepEqual(guideLinesForClient(guide), []);
});
