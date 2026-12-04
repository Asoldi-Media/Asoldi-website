import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-workshop-after-gate-'));
process.env.APP_DATA_DIR = dataDir;

const { rebuildBrief } = await import('../lib/delivery-brief/index.js');
const { readBriefState, updateBriefState } = await import('../lib/delivery-brief/store.js');
const { normalizeWorkshopRecord } = await import('../lib/workshop-record.js');

const quiet = { warn() {}, error() {}, info() {}, debug() {}, log() {} };
const HASH_A = 'hash-a';
const HASH_B = 'hash-b';
const PENDING_A = '2026-11-01T00:00:00.000Z';
const PENDING_B = '2026-11-02T00:00:00.000Z';

function sourcesFor(inputHash) {
  return {
    meetings: [{
      meetingId: 'syn-meet-1',
      purpose: 'workshop',
      startedAt: '2026-11-01T09:00:00.000Z',
      sha256: 'c'.repeat(64),
      chars: 32,
      transcript: 'Kunde: En kort setning om siden.',
    }],
    inputHash,
    promptHash: 'd'.repeat(64),
    featureKeys: [],
    bank: {},
    media: [],
    parts: { meetings: [], plan: '', bank: '', gate: '', seo: '' },
    offerHash: '',
  };
}

function llm(onCall) {
  return {
    json: async () => {
      if (onCall) onCall();
      return { data: {}, usd: 0, provider: 'stub', model: 'stub' };
    },
  };
}

test('a finished rebuild clears only the pending stamp of the input it built', async () => {
  const ownId = 'fjord-pending-own';
  updateBriefState(ownId, { pendingHash: HASH_A, pendingSince: PENDING_A }, { dataDir });
  const own = await rebuildBrief(
    { id: ownId, businessName: 'Fjord Bakeri', language: 'no' },
    { dataDir, sources: sourcesFor(HASH_A), llm: llm(), log: quiet },
  );
  assert.equal(own.inputHash, HASH_A);
  assert.equal(own.status === 'built' || own.status === 'unchanged', true);
  const cleared = readBriefState(ownId, { dataDir });
  assert.equal(cleared.builtInputHash, HASH_A);
  assert.equal(cleared.pendingHash, '');
  assert.equal(cleared.pendingSince, '');

  const nextId = 'fjord-pending-next';
  updateBriefState(nextId, { pendingHash: HASH_A, pendingSince: PENDING_A }, { dataDir });
  const raced = await rebuildBrief(
    { id: nextId, businessName: 'Fjord Bakeri', language: 'no' },
    {
      dataDir,
      sources: sourcesFor(HASH_A),
      log: quiet,
      llm: llm(() => {
        updateBriefState(nextId, { pendingHash: HASH_B, pendingSince: PENDING_B }, { dataDir });
      }),
    },
  );
  assert.equal(raced.inputHash, HASH_A);
  const kept = readBriefState(nextId, { dataDir });
  assert.equal(kept.builtInputHash, HASH_A);
  assert.equal(kept.pendingHash, HASH_B);
  assert.equal(kept.pendingSince, PENDING_B);
});

test('normalising an old workshop record keeps the same JSON and adds no brief mark', () => {
  const old = {
    heldAt: '2026-10-02T10:00:00.000Z',
    notes: [{ id: 'wn-old', text: 'Ovn', at: '2026-10-02T10:05:00.000Z' }],
  };
  const normalized = normalizeWorkshopRecord(old);
  assert.equal(Object.hasOwn(normalized, 'briefRebuildFor'), false);
  assert.equal(JSON.stringify(normalized).includes('"briefRebuildFor"'), false);
  assert.equal(
    JSON.stringify(normalizeWorkshopRecord({ ...old, briefRebuildFor: '' })),
    JSON.stringify(normalized),
  );
  assert.equal(
    JSON.stringify(normalizeWorkshopRecord({ ...old, briefRebuildFor: '   ' })),
    JSON.stringify(normalized),
  );
  const marked = normalizeWorkshopRecord({ ...old, briefRebuildFor: 'meet-1|2026-11-02T09:00:00.000Z' });
  assert.equal(marked.briefRebuildFor, 'meet-1|2026-11-02T09:00:00.000Z');
  const roundTrip = JSON.parse(JSON.stringify(normalized));
  assert.equal(JSON.stringify(normalizeWorkshopRecord(roundTrip)), JSON.stringify(normalized));
});

function serverJobSource() {
  const server = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  const start = server.indexOf('function scheduleAfterWorkshop');
  const end = server.indexOf('function applyRecordingMetaToSalesClient');
  assert.ok(start > 0 && end > start);
  return server.slice(start, end);
}

function loadServerJob(hooks) {
  const source = serverJobSource();
  const afterWorkshopTranscript = hooks.afterWorkshopTranscript;
  const sales = hooks.sales;
  const salesOffers = hooks.salesOffers;
  const loadWorkshopSummaryMeetings = () => ({ salesMeeting: {}, workshopMeeting: { sentenceCount: 3 } });
  const storedMeetingHasTalk = () => true;
  const applyWorkshopTranscriptToRecord = hooks.applyWorkshopTranscriptToRecord;
  const generateWorkshopSummaryWithDeepSeek = async () => ({ summary: '', source: 'fallback' });
  const sanitizeText = (value) => String(value ?? '').trim();
  return eval(`(() => {\n${source}\nreturn { applyWorkshopProjectDocumentJob };\n})()`);
}

test('the project document job returns while the after-workshop hook is still pending', async () => {
  let started = false;
  const saved = { id: 'fjord-job', workshop: { heldAt: '2026-11-04T09:00:00.000Z' } };
  const { applyWorkshopProjectDocumentJob } = loadServerJob({
    afterWorkshopTranscript: () => {
      started = true;
      return new Promise(() => {});
    },
    sales: {
      getSalesClientById: () => ({ id: 'fjord-job' }),
      setSalesWorkshop: () => saved,
    },
    salesOffers: { getOfferForClient: () => ({}) },
    applyWorkshopTranscriptToRecord: async () => ({
      workshop: { heldAt: '2026-11-04T09:00:00.000Z' },
      eval: { meetingId: 'meet-job', valid: true, evaluatedAt: '2026-11-04T09:00:00.000Z' },
    }),
  });
  const result = await Promise.race([
    applyWorkshopProjectDocumentJob('fjord-job', { force: true }),
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error('job waited on the hook')), 250);
    }),
  ]);
  assert.equal(result, saved);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(started, true);
});
