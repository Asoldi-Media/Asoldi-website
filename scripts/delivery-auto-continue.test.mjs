// Automatic continue request (lib/delivery-auto-continue.js): behind delivery.autoContinue, a signed
// client whose stored gate says devComplete and whose workshop is processed gets ONE continue job.
// Temp data dirs and fictional clients only; nothing leaves the machine.
//
// Run: node --test scripts/delivery-auto-continue.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-auto-continue-'));
process.env.APP_DATA_DIR = dataDir;
process.env.DATA_DIR = '';
process.env.PERSIST_PRODUCTION_ENV = '0';

const loopLib = await import('../lib/delivery-loop.js');
const stepLib = await import('../lib/delivery-auto-continue.js');
const jobsLib = await import('../lib/delivery-jobs.js');
const settingsStore = await import('../data/automation-settings.js');
const vocab = await import('../packages/suite/core/delivery/vocab.js');
const { testReleases, writeReleasesFile } = await import('./fixtures/test-releases.mjs');
const { readDeliveryAudit } = await import('../lib/delivery-audit.js');
const { updateHotJson } = await import('../lib/hot-store.js');
const { clearJsonCacheForTests } = await import('../data/atomic-json.js');

test.after(() => rmSync(dataDir, { recursive: true, force: true }));

const quiet = { warn() {}, error() {}, log() {} };
const T0 = Date.parse('2026-11-02T09:00:00.000Z');
const MONTH = '2026-11';
const PLAN = { status: 'active', tierId: 'tier-1-standard', services: ['site', 'changes', 'blog'], languages: ['nb'], billing: 'month', source: 'backfill' };
const HOST = { hostId: 'host-one', scopes: ['jobs'], runIds: ['run-pilot-one', 'run-other-one'], capabilities: { handlers: ['continue'] }, lastSeenAt: '2026-11-02T08:59:00.000Z' };

function resetData() {
  for (const name of readdirSync(dataDir)) rmSync(join(dataDir, name), { recursive: true, force: true });
  clearJsonCacheForTests();
  loopLib.resetDeliveryLoopForTests();
  settingsStore.invalidateAutomationSettingsCache();
}

function setSettings(patch) {
  writeReleasesFile(dataDir);
  settingsStore.invalidateAutomationSettingsCache();
  const result = settingsStore.saveAutomationSettings(patch, { by: 'test' });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  settingsStore.invalidateAutomationSettingsCache();
}

/** A client that meets every fact: signed, a run, a stored devComplete gate, a held and processed workshop. */
function readyClient(id = 'pilot-one', patch = {}) {
  return {
    id,
    product: 'asoldi',
    businessName: `Eksempel ${id} AS`,
    status: 'active',
    progression: { meetingHeld: true, offerSent: true, contractSigned: true },
    sitePlan: { ...PLAN },
    makerRun: { runId: `run-${id}` },
    delivery: { gate: { devComplete: true, evaluatedAt: '2026-11-01T12:00:00.000Z' } },
    workshop: {
      heldAt: '2026-11-01T10:00:00.000Z',
      transcriptEval: { meetingId: 'meet-workshop-1', valid: true, reason: 'valid', source: 'ai', evaluatedAt: '2026-11-01T11:00:00.000Z' },
    },
    meetings: [
      { meetingId: 'meet-sales-1', purpose: 'sales' },
      { meetingId: 'meet-workshop-1', purpose: 'workshop' },
    ],
    ...patch,
  };
}

function makeLoop(clients, { hosts = [HOST] } = {}) {
  return loopLib.createDeliveryLoop({
    sales: { getSalesClients: () => clients },
    dataDir,
    log: quiet,
    steps: [...stepLib.tickSteps],
    listMakerHosts: () => hosts,
  });
}

const continueJobs = () => jobsLib.listJobs({ dataDir, kind: 'continue', fresh: true });
const shadowRecords = () => readDeliveryAudit({ dataDir, month: MONTH }).filter((row) => row.kind === 'loop-shadow' && row.step === 'auto-continue');
const AUTO = { pilotClientIds: ['pilot-one'], delivery: { loop: { enabled: true, mode: 'auto' }, autoContinue: { enabled: true, mode: 'auto' } } };
const SHADOW = { pilotClientIds: ['pilot-one'], delivery: { loop: { enabled: true, mode: 'auto' }, autoContinue: { enabled: true, mode: 'shadow' } } };

/** One client through the step with the given settings (a plain object), loop mode and a recording shadow. */
async function runStep(client, { settings, mode = 'auto', hosts = [HOST] } = {}) {
  const records = [];
  const ctx = {
    now: T0,
    settings,
    dataDir,
    mode,
    deps: { listMakerHosts: () => hosts },
    sales: null,
    shadow: (key, record) => {
      records.push({ key, ...record });
      return true;
    },
  };
  const result = await stepLib.runAutoContinueStep(ctx, client);
  return { result, records };
}

function settingsObject({ enabled = true, mode = 'auto', pilots = ['pilot-one'], paused = null } = {}) {
  const settings = structuredClone(settingsStore.defaultAutomationSettings());
  settings.pilotClientIds = pilots;
  settings.delivery.loop = { enabled: true, mode: 'auto', paused: null };
  settings.delivery.autoContinue = { enabled, mode, paused };
  settings.releases = testReleases();
  return settings;
}

// ── settings ─────────────────────────────────────────────────────────────────

test('the switch defaults to off in shadow, is a settings key and is release-gated', () => {
  const defaults = settingsStore.defaultAutomationSettings();
  assert.deepEqual(defaults.delivery.autoContinue, { enabled: false, mode: 'shadow', paused: null });
  assert.equal(settingsStore.effectiveSwitchMode('delivery.autoContinue', { settings: defaults }), 'off');
  const keys = Object.values(vocab.SETTINGS_KEYS);
  for (const field of ['enabled', 'mode', 'paused']) assert.ok(keys.includes(`delivery.autoContinue.${field}`), field);
  assert.ok(vocab.RELEASE_GATED_SWITCHES.includes('delivery.autoContinue'));
  assert.equal(defaults.delivery.loop.enabled, false, 'the loop switch is unchanged');
});

test('auto needs pilot clients and a release pass, a bad mode is refused, a pause needs a reason', () => {
  const refused = settingsStore.validateAutomationSettings({ delivery: { autoContinue: { enabled: true, mode: 'auto' } } });
  assert.equal(refused.ok, false);
  assert.ok(refused.errors.some((error) => error.path === 'delivery.autoContinue.mode'), JSON.stringify(refused.errors));
  const patch = { pilotClientIds: ['p1'], delivery: { autoContinue: { enabled: true, mode: 'auto' } } };
  assert.equal(settingsStore.validateAutomationSettings(patch).ok, false, 'no recorded release pass');
  assert.equal(settingsStore.validateAutomationSettings(patch, { current: { releases: testReleases(['delivery.autoContinue']) } }).ok, true);
  assert.equal(settingsStore.validateAutomationSettings({ delivery: { autoContinue: { mode: 'sometimes' } } }).ok, false);
  assert.ok(settingsStore.validateAutomationSettings({ delivery: { autoContinue: { paused: { reason: '' } } } }).errors.some((error) => error.path === 'delivery.autoContinue.paused'));
  assert.equal(settingsStore.validateAutomationSettings({ delivery: { autoContinue: { enabled: true, mode: 'shadow' } } }).ok, true);
});

// ── the decision ─────────────────────────────────────────────────────────────

test('a client with every fact is eligible; the facts used are the documented fields', () => {
  const decision = stepLib.evaluateAutoContinue(readyClient(), { now: T0 });
  assert.deepEqual(decision.reasons, []);
  assert.equal(decision.eligible, true);
  assert.equal(decision.runId, 'run-pilot-one');
  assert.ok(stepLib.AUTO_CONTINUE_STAGES.includes(decision.stage), decision.stage);
});

test('each missing fact gives no request and a reason', async () => {
  resetData();
  const cases = [
    ['not signed', { progression: { meetingHeld: true, offerSent: true } }, 'not-signed'],
    ['plan void', { sitePlan: { ...PLAN, status: 'void' } }, 'not-signed'],
    ['no maker run', { makerRun: {} }, 'no-maker-run'],
    ['gate without devComplete', { delivery: { gate: { devComplete: false } } }, 'gate-not-dev-complete'],
    ['no stored gate', { delivery: {} }, 'gate-not-dev-complete'],
    ['workshop not held', { workshop: { transcriptEval: readyClient().workshop.transcriptEval } }, 'workshop-not-held'],
    ['workshop transcript not evaluated', { workshop: { heldAt: '2026-11-01T10:00:00.000Z' } }, 'workshop-not-processed'],
    ['workshop transcript judged invalid', { workshop: { heldAt: '2026-11-01T10:00:00.000Z', transcriptEval: { meetingId: 'meet-workshop-1', valid: false, reason: 'short-text' } } }, 'workshop-not-processed'],
    ['no workshop meeting row', { meetings: [{ meetingId: 'meet-workshop-1', purpose: 'sales' }] }, 'workshop-not-processed'],
    ['eval names another meeting', { meetings: [{ meetingId: 'meet-workshop-9', purpose: 'workshop' }] }, 'workshop-not-processed'],
  ];
  const settings = settingsObject();
  for (const [name, patch, reason] of cases) {
    const client = readyClient('pilot-one', patch);
    const { result, records } = await runStep(client, { settings });
    assert.equal(result.wrote, false, name);
    assert.equal(result.decision, 'skip', name);
    assert.ok(result.reasons.includes(reason), `${name}: ${JSON.stringify(result.reasons)}`);
    assert.deepEqual(records, [], `${name}: no record`);
  }
  assert.equal(continueJobs().length, 0, 'no job for any of them');
});

test('a client past the preview or taken back is left alone', async () => {
  resetData();
  const settings = settingsObject();
  const live = readyClient('pilot-one', { progression: { meetingHeld: true, offerSent: true, contractSigned: true, live: true } });
  const past = await runStep(live, { settings });
  assert.equal(past.result.decision, 'skip');
  assert.ok(past.result.reasons.includes('stage:live'), JSON.stringify(past.result.reasons));
  const cancelled = readyClient('pilot-one', { sitePlan: { ...PLAN, status: 'ended' } });
  const ended = await runStep(cancelled, { settings });
  assert.equal(ended.result.decision, 'skip');
  assert.ok(ended.result.reasons.some((reason) => reason.startsWith('overlay:') || reason.startsWith('stage:')), JSON.stringify(ended.result.reasons));
  assert.equal(continueJobs().length, 0);
});

// ── the switch ───────────────────────────────────────────────────────────────

test('off: the step reads nothing and writes nothing, also inside a running loop', async () => {
  resetData();
  setSettings({ pilotClientIds: ['pilot-one'], delivery: { loop: { enabled: true, mode: 'auto' } } });
  const off = await runStep(readyClient(), { settings: settingsObject({ enabled: false }) });
  assert.deepEqual(off.result, { wrote: false, skipped: 'switch-off' });
  const paused = await runStep(readyClient(), { settings: settingsObject({ paused: { reason: 'checking', by: 'test', at: '2026-11-01T00:00:00.000Z' } }) });
  assert.equal(paused.result.skipped, 'switch-off');
  const tick = await makeLoop([readyClient()]).tick({ now: T0 });
  assert.equal(tick.ran, true);
  assert.equal(shadowRecords().length, 0);
  assert.equal(continueJobs().length, 0);
  assert.equal(existsSync(jobsLib.jobsPath({ dataDir })), false, 'the job store was never created');
});

test('shadow: one would-request record per change, no job, and a second tick adds none', async () => {
  resetData();
  setSettings(SHADOW);
  const clients = [readyClient()];
  const loop = makeLoop(clients);
  const first = await loop.tick({ now: T0 });
  assert.equal(first.ran, true);
  const records = shadowRecords();
  assert.equal(records.length, 1);
  assert.deepEqual(
    { clientId: records[0].clientId, decision: records[0].decision, jobKind: records[0].jobKind, includeDev: records[0].includeDev, runId: records[0].runId, switchMode: records[0].switchMode, handlerReported: records[0].handlerReported },
    { clientId: 'pilot-one', decision: 'would-request', jobKind: 'continue', includeDev: true, runId: 'run-pilot-one', switchMode: 'shadow', handlerReported: true },
  );
  assert.equal(continueJobs().length, 0, 'shadow queues nothing');
  await loop.tick({ now: T0 + 60_000 });
  assert.equal(shadowRecords().length, 1, 'an unchanged decision is recorded once');
  // The decision changes (the handler is gone): a new record.
  await makeLoop(clients, { hosts: [] }).tick({ now: T0 + 120_000 });
  const after = shadowRecords();
  assert.equal(after.length, 2);
  assert.equal(after[1].handlerReported, false);
  assert.equal(continueJobs().length, 0);
});

test('auto: exactly one continue job with includeDev true, and a second tick adds none', async () => {
  resetData();
  setSettings(AUTO);
  const clients = [readyClient()];
  const loop = makeLoop(clients);
  const first = await loop.tick({ now: T0 });
  assert.equal(first.ran, true);
  const jobs = continueJobs();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].kind, 'continue');
  assert.equal(jobs[0].salesClientId, 'pilot-one');
  assert.equal(jobs[0].runId, 'run-pilot-one');
  assert.equal(jobs[0].status, 'queued');
  assert.equal(jobs[0].input.includeDev, true);
  assert.equal(jobs[0].createdBy, 'auto-continue');
  assert.equal(shadowRecords().length, 0, 'auto records no shadow row');
  await loop.tick({ now: T0 + 60_000 });
  await loop.tick({ now: T0 + 120_000 });
  assert.equal(continueJobs().length, 1, 'still one job');
});

test('auto without a Maker host that reports the run and the continue handler asks for nothing', async () => {
  resetData();
  setSettings(AUTO);
  await makeLoop([readyClient()], { hosts: [] }).tick({ now: T0 });
  assert.equal(continueJobs().length, 0);
  const noHandler = { ...HOST, capabilities: { handlers: ['preview'] } };
  const { result } = await runStep(readyClient(), { settings: settingsObject(), hosts: [noHandler] });
  assert.deepEqual(result.reasons, ['no-handler']);
  assert.equal(continueJobs().length, 0);
});

test('an existing continue job of any status stops the step', async () => {
  resetData();
  const settings = settingsObject();
  const client = readyClient();
  for (const status of ['queued', 'retrying', 'done', 'failed', 'blocked', 'cancelled']) {
    resetData();
    const made = jobsLib.enqueueJob({ salesClientId: client.id, kind: 'continue', runId: 'run-pilot-one', input: { includeDev: true }, createdBy: 'test' }, { dataDir, now: T0 - 3_600_000 });
    assert.equal(made.ok, true);
    updateHotJson(jobsLib.jobsPath({ dataDir }), (raw) => ({ ...raw, jobs: raw.jobs.map((job) => ({ ...job, status })) }));
    clearJsonCacheForTests();
    const { result } = await runStep(client, { settings });
    assert.equal(result.wrote, false, status);
    assert.equal(result.decision, 'skip', status);
    assert.ok(result.reasons.includes(`continue-job:${status}`), `${status}: ${JSON.stringify(result.reasons)}`);
    assert.equal(continueJobs().length, 1, `${status}: no second job`);
  }
});

test('with a pilot list, a client that is not a pilot gets no job; the pilot does', async () => {
  resetData();
  setSettings(AUTO);
  const pilot = readyClient('pilot-one');
  const other = readyClient('other-one');
  await makeLoop([pilot, other]).tick({ now: T0 });
  const jobs = continueJobs();
  assert.deepEqual(jobs.map((job) => job.salesClientId), ['pilot-one']);
  const records = shadowRecords();
  assert.deepEqual(records.map((row) => [row.clientId, row.decision, row.switchMode, row.loopMode]), [['other-one', 'would-request', 'shadow', 'shadow']]);
});

test('a client the loop runs in shadow is not asked for even when this switch is in auto', async () => {
  resetData();
  const { result, records } = await runStep(readyClient(), { settings: settingsObject(), mode: 'shadow' });
  assert.equal(result.decision, 'would-request');
  assert.equal(records.length, 1);
  assert.equal(records[0].loopMode, 'shadow');
  assert.equal(continueJobs().length, 0);
});

test('the step is registered with the loop modules and runs per client', async () => {
  const { loaded, steps } = await (await import('../lib/delivery-steps.js')).loadTickSteps();
  assert.ok(loaded.includes('./delivery-auto-continue.js'));
  const step = steps.find((row) => row.name === 'auto-continue');
  assert.equal(step?.scope, 'client');
});
