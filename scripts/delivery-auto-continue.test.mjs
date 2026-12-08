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
const DAY = 24 * 60 * 60 * 1000;
const HOST = { hostId: 'host-one', scopes: ['jobs'], runIds: ['run-pilot-one', 'run-pilot-two', 'run-other-one'], capabilities: { handlers: ['continue'] }, lastSeenAt: '2026-11-02T08:59:00.000Z' };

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

/** A small in-memory client store with the two writers the step and the job queue use. */
function salesStub(clients) {
  const find = (id) => clients.find((client) => client.id === id) || null;
  return {
    getSalesClients: () => clients,
    getSalesClientById: find,
    setSalesDelivery: (id, patch) => {
      const client = find(id);
      if (!client) return null;
      client.delivery = { ...(client.delivery || {}), ...patch };
      return client;
    },
  };
}

function makeLoop(clients, { hosts = [HOST] } = {}) {
  return loopLib.createDeliveryLoop({
    sales: salesStub(clients),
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
async function runStep(client, { settings, mode = 'auto', hosts = [HOST], now = T0, sales = null } = {}) {
  const records = [];
  const ctx = {
    now,
    settings,
    dataDir,
    mode,
    deps: { listMakerHosts: () => hosts },
    sales,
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

// ── a durable one-shot marker ────────────────────────────────────────────────

/** Sets the status of every job in the store, as the Maker's report would, with an old finish time. */
function setJobStatuses(status, at) {
  updateHotJson(jobsLib.jobsPath({ dataDir }), (raw) => ({
    ...raw,
    jobs: raw.jobs.map((job) => ({ ...job, status, doneAt: new Date(at).toISOString(), updatedAt: new Date(at).toISOString() })),
  }));
  clearJsonCacheForTests();
}

/** The step asks 31 days ago, the job ends, and any later job write elsewhere prunes it from the store. */
async function askThenPrune(client, status, stub) {
  const old = T0 - 31 * DAY;
  const first = await runStep(client, { settings: settingsObject(), now: old, sales: stub });
  assert.equal(first.result.decision, 'requested');
  assert.equal(first.result.marked, true, 'the marker was stored');
  setJobStatuses(status, old);
  // The mirror follows the job, as the loop's own writes do.
  stub.setSalesDelivery(client.id, { job: { id: first.result.jobId, kind: 'continue', status, at: new Date(old).toISOString(), attempts: 4, maxAttempts: 4 } });
  jobsLib.enqueueJob({ salesClientId: 'other-one', kind: 'materials_sync', input: {}, createdBy: 'other' }, { dataDir, now: T0 });
  clearJsonCacheForTests();
  assert.equal(continueJobs().length, 0, `the ${status} job was pruned from the store`);
  return first.result;
}

test('the request stores the record { runId, jobId, at, by } on the client, once', async () => {
  resetData();
  const client = readyClient();
  const stub = salesStub([client]);
  const { result } = await runStep(client, { settings: settingsObject(), sales: stub });
  assert.equal(result.decision, 'requested');
  assert.deepEqual(client.delivery.autoContinue, { runId: 'run-pilot-one', jobId: result.jobId, at: new Date(T0).toISOString(), by: 'auto-continue' });
  assert.equal(stepLib.autoContinueMarker(client).runId, 'run-pilot-one');
});

test('a marker write that fails is logged; the request stands and the job dedupe still holds', async () => {
  resetData();
  const client = readyClient();
  const warnings = [];
  const inner = salesStub([client]);
  const stub = { ...inner, setSalesDelivery: (id, patch) => {
    if (patch.autoContinue) throw new Error('store busy');
    return inner.setSalesDelivery(id, patch);
  } };
  const ctx = { now: T0, settings: settingsObject(), dataDir, mode: 'auto', deps: { listMakerHosts: () => [HOST] }, sales: stub, log: { warn: (line) => warnings.push(line) }, shadow: () => true };
  const result = await stepLib.runAutoContinueStep(ctx, client);
  assert.equal(result.decision, 'requested');
  assert.equal(result.marked, false);
  assert.equal(warnings.length, 1);
  assert.equal(continueJobs().length, 1);
  const again = await stepLib.runAutoContinueStep(ctx, client);
  assert.equal(again.decision, 'skip');
  assert.equal(continueJobs().length, 1);
});

test('a done, failed or cancelled continue job pruned after 31 days still means no new job', async () => {
  for (const status of ['done', 'failed', 'cancelled']) {
    resetData();
    const client = readyClient();
    const stub = salesStub([client]);
    await askThenPrune(client, status, stub);
    const { result } = await runStep(client, { settings: settingsObject(), sales: stub });
    assert.equal(result.wrote, false, status);
    assert.ok(result.reasons.includes('already-requested'), `${status}: ${JSON.stringify(result.reasons)}`);
    assert.equal(continueJobs().length, 0, `${status}: no new job`);
  }
});

// ── stage blind spots ────────────────────────────────────────────────────────

test('work that already moved the stage on stops the step: a done iteration job, an active publish job, a dev session, a stored stage past the gate', async () => {
  const settings = settingsObject();
  const addJob = (kind, status, input = {}) => {
    jobsLib.enqueueJob({ salesClientId: 'pilot-one', kind, runId: 'run-pilot-one', input, createdBy: 'test' }, { dataDir, now: T0 - DAY });
    setJobStatuses(status, T0 - 3_600_000);
  };
  const cases = [
    ['a done iteration job', () => addJob('iteration', 'done'), readyClient(), 'stage:'],
    ['a done iteration job after the preview was announced', () => addJob('iteration', 'done'), readyClient('pilot-one', { delivery: { gate: { devComplete: true }, events: { previewReady: { at: '2026-11-01T15:00:00.000Z', previewHash: 'ab12' } } } }), 'job:iteration:done'],
    ['an active publish job', () => addJob('publish', 'queued', { target: 'production' }), readyClient(), 'stage:'],
    ['a dev session', () => {}, readyClient('pilot-one', { makerRun: { runId: 'run-pilot-one', dev: { sessionId: 'sess-one', status: 'review' } } }), 'dev-session'],
    ['a stored stage past the gate', () => {}, readyClient('pilot-one', { delivery: { gate: { devComplete: true }, stage: 'dev_review' } }), 'stored-stage:dev_review'],
    ['the stored job mirror of a done iteration job the store no longer holds', () => {}, readyClient('pilot-one', { delivery: { gate: { devComplete: true }, job: { id: 'job_gone00001', kind: 'iteration', status: 'done', at: '2026-11-05T10:00:00.000Z', doneAt: '2026-11-05T10:00:00.000Z' } } }), 'stage:'],
  ];
  for (const [name, setup, client, reason] of cases) {
    resetData();
    setup();
    const { result } = await runStep(client, { settings, sales: salesStub([client]) });
    assert.equal(result.wrote, false, name);
    assert.equal(result.decision, 'skip', name);
    assert.ok(result.reasons.some((code) => code.startsWith(reason)), `${name}: ${JSON.stringify(result.reasons)}`);
    assert.equal(continueJobs().length, 0, `${name}: no continue job`);
  }
});

test('a pilot with a pushed preview and nothing else still gets one continue job', async () => {
  resetData();
  const client = readyClient('pilot-one', {
    makerRun: { runId: 'run-pilot-one', previewPush: { at: '2026-11-01T14:00:00.000Z', sha256: 'ab12', runId: 'run-pilot-one' } },
    delivery: { gate: { devComplete: true }, events: { previewReady: { at: '2026-11-01T15:00:00.000Z', previewHash: 'ab12' } } },
  });
  const { result } = await runStep(client, { settings: settingsObject(), sales: salesStub([client]) });
  assert.equal(result.decision, 'requested', JSON.stringify(result.reasons));
  assert.equal(continueJobs().length, 1);
});

// ── a paused or failing contract ─────────────────────────────────────────────

test('a failed payment or a cancelled contract stops the step while lifecycle.cancellation is in auto, and is noted once', async () => {
  const settings = settingsObject();
  settings.lifecycle.cancellation = { enabled: true, mode: 'auto', paused: null };
  const cases = [
    ['payment failed, grace over', { events: { paymentFailedAt: '2026-11-01T09:00:00.000Z' } }, 'lifecycle:paused'],
    ['payment failed, within grace', { events: { paymentFailedAt: '2026-12-19T09:00:00.000Z' } }, 'lifecycle:payment-failed'],
    ['cancelled', { events: { cancelled: { at: '2026-12-01T09:00:00.000Z' }, serviceEndsAt: '2027-02-01T00:00:00.000Z' } }, 'lifecycle:cancelled'],
  ];
  for (const [name, delivery, reason] of cases) {
    resetData();
    const client = readyClient('pilot-one', { delivery: { gate: { devComplete: true }, ...delivery } });
    const { result, records } = await runStep(client, { settings, now: Date.parse('2026-12-20T09:00:00.000Z'), sales: salesStub([client]) });
    assert.equal(result.wrote, true, `${name}: the stop is recorded`);
    assert.ok(result.reasons.includes(reason), `${name}: ${JSON.stringify(result.reasons)}`);
    assert.deepEqual(records.map((row) => [row.decision, row.clientId]), [['lifecycle-skip', 'pilot-one']], name);
    assert.equal(continueJobs().length, 0, name);
  }
});

test('with lifecycle.cancellation not in auto an old failed payment alone does not stop the step; a stored pause still does', async () => {
  const settings = settingsObject();
  assert.equal(settings.lifecycle.cancellation.enabled, false);
  resetData();
  const failing = readyClient('pilot-one', { delivery: { gate: { devComplete: true }, events: { paymentFailedAt: '2026-11-01T09:00:00.000Z' } } });
  const asked = await runStep(failing, { settings, now: Date.parse('2026-12-20T09:00:00.000Z'), sales: salesStub([failing]) });
  assert.equal(asked.result.decision, 'requested', JSON.stringify(asked.result.reasons));
  resetData();
  const paused = readyClient('pilot-one', { delivery: { gate: { devComplete: true }, events: { pausedAt: '2026-12-01T09:00:00.000Z', pauseReason: 'owner request' } } });
  const stopped = await runStep(paused, { settings, sales: salesStub([paused]) });
  assert.equal(stopped.result.decision, 'skip');
  assert.ok(stopped.result.reasons.includes('overlay:paused'), JSON.stringify(stopped.result.reasons));
  assert.equal(continueJobs().length, 0);
});

// ── release pass and settings ────────────────────────────────────────────────

test('delivery.autoContinue in auto with pilots and a loop pass but no pass of its own: a shadow record and no job', async () => {
  resetData();
  const settings = settingsObject();
  settings.releases = testReleases(vocab.RELEASE_GATED_SWITCHES.filter((id) => id !== 'delivery.autoContinue'));
  assert.ok(settings.releases['delivery.loop'] && !settings.releases['delivery.autoContinue']);
  const { result, records } = await runStep(readyClient(), { settings });
  assert.equal(result.decision, 'would-request');
  assert.equal(records.length, 1);
  assert.equal(records[0].switchMode, 'shadow');
  assert.equal(records[0].loopMode, 'auto');
  assert.equal(continueJobs().length, 0);
});

test('the switch is pilot-only, pausable and shows no-pilots in the promotion view', async () => {
  const { promotionBlockers } = await import('../lib/automation-promotion.js');
  const { pausableSwitchPaths } = await import('../lib/delivery-alerts.js');
  assert.ok(settingsStore.PILOT_ONLY_SWITCHES.includes('delivery.autoContinue'));
  assert.ok(settingsStore.PAUSABLE_SWITCHES.includes('delivery.autoContinue'));
  assert.ok(pausableSwitchPaths().includes('delivery.autoContinue'), 'the paused alert covers it');
  const blockers = promotionBlockers({ ...settingsStore.defaultAutomationSettings(), delivery: { ...settingsStore.defaultAutomationSettings().delivery, autoContinue: { enabled: true, mode: 'auto', paused: null } }, pilotClientIds: [] }, 'delivery.autoContinue');
  assert.ok(blockers.includes('no-pilots'), JSON.stringify(blockers));
  resetData();
  setSettings({ pilotClientIds: ['pilot-one'], delivery: { autoContinue: { enabled: true, mode: 'shadow' } } });
  const paused = settingsStore.pauseAutomationSwitch('delivery.autoContinue', { reason: 'checking the guard', by: 'test', dataDir });
  assert.equal(paused.ok, true, JSON.stringify(paused));
  settingsStore.invalidateAutomationSettingsCache();
  assert.equal(settingsStore.effectiveSwitchMode('delivery.autoContinue', { settings: settingsStore.getAutomationSettings({ dataDir }) }), 'paused');
  const resumed = settingsStore.resumeAutomationSwitch('delivery.autoContinue', { by: 'test', dataDir });
  assert.equal(resumed.ok, true);
  settingsStore.invalidateAutomationSettingsCache();
  assert.equal(settingsStore.effectiveSwitchMode('delivery.autoContinue', { settings: settingsStore.getAutomationSettings({ dataDir }) }), 'shadow');
});

test('auto without a handler writes one audit row per change, not nothing', async () => {
  resetData();
  setSettings(AUTO);
  const clients = [readyClient()];
  const loop = makeLoop(clients, { hosts: [] });
  await loop.tick({ now: T0 });
  await loop.tick({ now: T0 + 60_000 });
  const rows = shadowRecords().filter((row) => row.decision === 'no-handler');
  assert.equal(rows.length, 1);
  assert.equal(continueJobs().length, 0);
});

// ── a continue job somebody else asked for, long after the job store pruned it ──

const salesLib = await import('../data/sales.js');
const approvalLib = await import('../lib/delivery-approval.js');

const iso = (ms) => new Date(ms).toISOString();

/** The real client store holds one pilot that is ready for its production build. */
function seedRealStore() {
  resetData();
  const client = readyClient('pilot-one', { createdAt: iso(T0 - 90 * DAY), updatedAt: iso(T0 - 90 * DAY), delivery: { gate: { devComplete: true, evaluatedAt: iso(T0 - 45 * DAY) } } });
  client.workshop.heldAt = iso(T0 - 46 * DAY);
  writeFileSync(join(dataDir, 'sales-clients.json'), JSON.stringify([client]));
  salesLib.getSalesClients();
}

const realClient = () => {
  clearJsonCacheForTests();
  return salesLib.getSalesClientById('pilot-one');
};

const WORKER = { ...HOST, capabilities: { handlers: ['continue', 'materials_sync'] } };

/** One job through request, claim, heartbeat and complete, as the routes and the Maker do it. */
function runRealJob(kind, input, createdBy, start, end) {
  const settings = settingsObject();
  const out = jobsLib.requestJob({ kind, input, createdBy }, { dataDir, now: start, client: realClient(), hosts: [WORKER], settings, sales: salesLib });
  assert.equal(out.ok, true, `${kind}: ${out.code}`);
  const options = (now) => ({ dataDir, now, sales: salesLib, settings, getClient: (id) => salesLib.getSalesClientById(id) });
  jobsLib.claimJob(out.job.id, WORKER, options(start + 1000));
  jobsLib.heartbeatJob(out.job.id, WORKER, options(start + 2000));
  const done = jobsLib.completeJob(out.job.id, WORKER, { ...options(end), result: { runId: 'run-pilot-one' } });
  assert.equal(done.status, 200, `${kind} complete`);
  return out.job.id;
}

function stageTick(now) {
  return loopLib.stageStep.run({ dataDir, now, clients: [{ client: realClient(), mode: 'auto' }], sales: salesLib, shadow: () => true, settings: settingsObject() });
}

async function autoStepReal(now) {
  const ctx = { now, settings: settingsObject(), dataDir, mode: 'auto', deps: { listMakerHosts: () => [HOST] }, sales: salesLib, shadow: () => true };
  return stepLib.runAutoContinueStep(ctx, realClient());
}

for (const scenario of ['preview-announced', 'later-job', 'none']) {
  test(`a manual continue that ran 33 days ago, then the job store pruned it (${scenario}): the step asks for nothing`, async () => {
    seedRealStore();
    const manualId = runRealJob('continue', {}, 'developer:dev-one', T0 - 33 * DAY, T0 - 32 * DAY);
    await stageTick(T0 - 32 * DAY + 1000);
    const stored = realClient().delivery;
    assert.equal(stored.autoContinue.jobId, manualId, 'the manual request left the durable record');
    assert.equal(stored.autoContinue.by, 'developer:dev-one');
    if (scenario === 'preview-announced') {
      salesLib.setSalesMakerRunOwned('pilot-one', { previewPush: { at: iso(T0 - 31 * DAY), sha256: 'a'.repeat(64) } });
      const announced = approvalLib.markPreviewReady(realClient(), { sales: salesLib, by: 'dev-one', now: T0 - 31 * DAY + 1000, jobs: jobsLib.listJobs({ dataDir, clientId: 'pilot-one', fresh: true }) });
      assert.equal(announced.ok, true);
      await stageTick(T0 - 31 * DAY + 2000);
      assert.equal(realClient().delivery.events.previewReady.jobId, manualId);
    } else if (scenario === 'later-job') {
      runRealJob('materials_sync', { reason: 'plan-change' }, 'superadmin', T0 - 31 * DAY, T0 - 31 * DAY + 5000);
      await stageTick(T0 - 31 * DAY + 6000);
    }
    jobsLib.enqueueJob({ salesClientId: 'other-one', kind: 'materials_sync', input: {}, createdBy: 'other' }, { dataDir, now: T0 });
    clearJsonCacheForTests();
    assert.equal(jobsLib.listJobs({ dataDir, clientId: 'pilot-one', fresh: true }).length, 0, 'the finished jobs are pruned');
    for (const [tick, now] of [[1, T0 + 1000], [2, T0 + 60_000]]) {
      const result = await autoStepReal(now);
      assert.equal(result.decision, 'skip', `${scenario} tick ${tick}: ${JSON.stringify(result.reasons)}`);
      assert.ok(result.reasons.includes('already-requested'), `${scenario} tick ${tick}`);
      if (tick === 1) await stageTick(T0 + 2000);
    }
    assert.equal(continueJobs().length, 0, 'no second build was asked for');
  });
}

test('a client record that names an announced preview for a build or a stage past the gate in its history stops the step without a record of the job', async () => {
  resetData();
  const settings = settingsObject();
  const announced = readyClient('pilot-one', { delivery: { gate: { devComplete: true }, events: { previewReady: { at: '2026-11-01T15:00:00.000Z', previewHash: 'ab12', jobId: 'job_gone00002' } } } });
  const one = await runStep(announced, { settings, sales: salesStub([announced]) });
  assert.ok(one.result.reasons.includes('preview-announced-for-job'), JSON.stringify(one.result.reasons));
  const history = readyClient('pilot-one', { delivery: { gate: { devComplete: true }, history: [{ from: 'gate', to: 'developing', at: '2026-11-01T15:00:00.000Z' }, { from: 'developing', to: 'gate', at: '2026-11-02T15:00:00.000Z' }] } });
  const two = await runStep(history, { settings, sales: salesStub([history]) });
  assert.ok(two.result.reasons.includes('history:developing'), JSON.stringify(two.result.reasons));
  const preview = readyClient('pilot-one', { delivery: { gate: { devComplete: true }, events: { previewReady: { at: '2026-11-01T15:00:00.000Z', previewHash: 'ab12', jobId: '' } }, history: [{ from: 'gate', to: 'client_preview', at: '2026-11-01T15:00:00.000Z' }] } });
  const three = await runStep(preview, { settings, sales: salesStub([preview]) });
  assert.equal(three.result.decision, 'requested', JSON.stringify(three.result.reasons));
  assert.equal(continueJobs().length, 1);
});

/** The step's own request, the stage step writing 'developing', a person cancelling, the stage falling back, the prune. */
async function askCancelPrune() {
  seedRealStore();
  const t1 = T0 - 40 * DAY;
  const first = await autoStepReal(t1);
  assert.equal(first.decision, 'requested', JSON.stringify(first.reasons));
  await stageTick(t1 + 1000);
  assert.ok(realClient().delivery.history.some((entry) => entry.to === 'developing'), 'the stage step recorded the build');
  const cancelled = jobsLib.cancelJob(first.jobId, { by: 'admin', dataDir, now: t1 + 2000, sales: salesLib });
  assert.equal(cancelled.status, 200);
  await stageTick(t1 + 3000);
  jobsLib.enqueueJob({ salesClientId: 'other-one', kind: 'materials_sync', input: {}, createdBy: 'other' }, { dataDir, now: T0 });
  clearJsonCacheForTests();
  assert.equal(jobsLib.listJobs({ dataDir, clientId: 'pilot-one', fresh: true }).length, 0, 'the cancelled job is pruned');
  const blocked = await autoStepReal(T0);
  assert.ok(blocked.reasons.includes('already-requested'));
  return first;
}

test('a new makerRun.runId is a new decision: with the stage step run in between, it allows exactly one more request', async () => {
  await askCancelPrune();
  salesLib.updateSalesClient('pilot-one', { makerRun: { ...realClient().makerRun, runId: 'run-pilot-two' } });
  const second = await autoStepReal(T0 + 1000);
  assert.equal(second.decision, 'requested', JSON.stringify(second.reasons));
  assert.deepEqual(continueJobs().map((job) => job.runId), ['run-pilot-two']);
  assert.equal(realClient().delivery.autoContinue.runId, 'run-pilot-two');
  await stageTick(T0 + 2000);
  for (const now of [T0 + 3000, T0 + 60_000]) assert.equal((await autoStepReal(now)).decision, 'skip');
  assert.equal(continueJobs().length, 1);
});

test('the admin clear, with the stage step run in between, allows exactly one more request and writes one audit row', async () => {
  const first = await askCancelPrune();
  assert.deepEqual(stepLib.clearAutoContinueMarker('missing-one', { by: 'admin:test', sales: salesLib, dataDir }), { ok: false, status: 404, code: 'unknown-client', cleared: false });
  assert.deepEqual(stepLib.clearAutoContinueMarker('pilot-one', { by: 'admin:test', sales: salesLib, dataDir, now: T0 + 500 }), { ok: true, status: 200, cleared: true, hadRecord: true });
  const rows = readDeliveryAudit({ dataDir, month: new Date().toISOString().slice(0, 7) }).filter((row) => row.kind === 'auto-continue-clear');
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].clientId, rows[0].by, rows[0].jobId], ['pilot-one', 'admin:test', first.jobId]);
  const again = stepLib.clearAutoContinueMarker('pilot-one', { by: 'admin:test', sales: salesLib, dataDir, now: T0 + 600 });
  assert.deepEqual([again.cleared, again.hadRecord], [true, false], 'a second clear only moves the cut-off');
  assert.equal(readDeliveryAudit({ dataDir, month: new Date().toISOString().slice(0, 7) }).filter((row) => row.kind === 'auto-continue-clear').length, 2);
  const second = await autoStepReal(T0 + 1000);
  assert.equal(second.decision, 'requested', JSON.stringify(second.reasons));
  assert.equal(continueJobs().length, 1);
  await stageTick(T0 + 2000);
  for (const now of [T0 + 3000, T0 + 60_000]) assert.equal((await autoStepReal(now)).decision, 'skip');
  assert.equal(continueJobs().length, 1, 'still one job after the stage step wrote the new build');
});

test('a build that started before the clear no longer counts; one that started after it does', () => {
  const cleared = { runId: '', clearedAt: '2026-12-10T09:00:00.000Z' };
  const history = (at) => [{ from: 'gate', to: 'developing', at }];
  const base = readyClient('pilot-one');
  const before = { ...base, delivery: { gate: { devComplete: true }, autoContinue: cleared, history: history('2026-12-01T09:00:00.000Z') } };
  const after = { ...base, delivery: { gate: { devComplete: true }, autoContinue: cleared, history: history('2026-12-11T09:00:00.000Z') } };
  assert.deepEqual(stepLib.evaluateAutoContinue(before, { now: T0, settings: settingsObject() }).reasons, []);
  assert.deepEqual(stepLib.evaluateAutoContinue(after, { now: T0, settings: settingsObject() }).reasons, ['history:developing']);
});

// ── an approved preview is information only ──────────────────────────────────

const HASH = 'c'.repeat(64);

function realLoop() {
  return loopLib.createDeliveryLoop({
    sales: salesLib,
    dataDir,
    log: quiet,
    steps: [loopLib.stageStep, ...stepLib.tickSteps],
    listMakerHosts: () => [HOST],
    acquireLease: async () => ({ renew: async () => true, release: async () => true }),
  });
}

test('a pilot whose cheap preview was announced (no job) and approved gets exactly one job over several real loop ticks', async () => {
  seedRealStore();
  setSettings(AUTO);
  salesLib.setSalesDelivery('pilot-one', { events: {
    previewReady: { at: iso(T0 - 3 * DAY), previewHash: HASH, jobId: '', variant: 'first' },
    approval: { at: iso(T0 - 2 * DAY), by: 'client', source: 'portal', previewHash: HASH },
  } });
  clearJsonCacheForTests();
  assert.equal((await import('../lib/delivery-state.js')).deriveStage(realClient(), { now: T0, previewPushCheck: false }).stage, 'approved');
  const loop = realLoop();
  for (let tick = 1; tick <= 4; tick += 1) {
    const result = await loop.tick({ now: T0 + tick * 60_000 });
    assert.equal(result.ran, true);
    assert.equal(continueJobs().length, 1, `tick ${tick}: exactly one continue job`);
  }
  assert.equal(continueJobs()[0].input.includeDev, true);
  const decision = stepLib.evaluateAutoContinue(realClient(), { now: T0, settings: settingsObject() });
  assert.equal(decision.previewApproved, true, 'the approval is carried as information');
});

test('the decision says whether the preview was approved, and the approval changes nothing else', () => {
  const plain = readyClient('pilot-one', { delivery: { gate: { devComplete: true }, events: { previewReady: { at: iso(T0 - DAY), previewHash: HASH, jobId: '' } } } });
  const approved = readyClient('pilot-one', { delivery: { gate: { devComplete: true }, events: { previewReady: { at: iso(T0 - DAY), previewHash: HASH, jobId: '' }, approval: { at: iso(T0 - DAY / 2), by: 'client', source: 'portal', previewHash: HASH } } } });
  const a = stepLib.evaluateAutoContinue(plain, { now: T0, settings: settingsObject() });
  const b = stepLib.evaluateAutoContinue(approved, { now: T0, settings: settingsObject() });
  assert.deepEqual([a.eligible, a.previewApproved], [true, false]);
  assert.deepEqual([b.eligible, b.previewApproved], [true, true]);
  assert.deepEqual(a.reasons, b.reasons);
});

test('a client whose developed build was approved gets no second job: the continue job is done and the announced preview names it', async () => {
  seedRealStore();
  setSettings(AUTO);
  const jobId = runRealJob('continue', {}, 'developer:dev-one', T0 - 10 * DAY, T0 - 9 * DAY);
  salesLib.setSalesDelivery('pilot-one', { events: {
    previewReady: { at: iso(T0 - 8 * DAY), previewHash: HASH, jobId, variant: 'first' },
    approval: { at: iso(T0 - 7 * DAY), by: 'client', source: 'portal', previewHash: HASH },
  } });
  clearJsonCacheForTests();
  const loop = realLoop();
  for (let tick = 1; tick <= 3; tick += 1) {
    await loop.tick({ now: T0 + tick * 60_000 });
    assert.equal(continueJobs().length, 1, `tick ${tick}: only the manual job`);
    assert.equal(continueJobs()[0].id, jobId);
  }
  // The same client once the finished job is pruned: the record, the announced job and the history still hold.
  jobsLib.enqueueJob({ salesClientId: 'other-one', kind: 'materials_sync', input: {}, createdBy: 'other' }, { dataDir, now: T0 + 40 * DAY });
  clearJsonCacheForTests();
  assert.equal(continueJobs().length, 0, 'the manual job is pruned');
  await loop.tick({ now: T0 + 40 * DAY + 60_000 });
  await loop.tick({ now: T0 + 40 * DAY + 120_000 });
  assert.equal(continueJobs().length, 0);
  const decision = stepLib.evaluateAutoContinue(realClient(), { now: T0 + 40 * DAY, settings: settingsObject() });
  assert.ok(decision.reasons.includes('already-requested') && decision.reasons.includes('preview-announced-for-job'), JSON.stringify(decision.reasons));
});

// ── a finished build of an earlier run is not built again for a newly linked run ──

async function builtAnnouncedApproved(approve) {
  seedRealStore();
  const jobId = runRealJob('continue', {}, 'developer:dev-one', T0 - 10 * DAY, T0 - 9 * DAY);
  await stageTick(T0 - 9 * DAY + 1000);
  salesLib.setSalesDelivery('pilot-one', { events: {
    previewReady: { at: iso(T0 - 8 * DAY), previewHash: HASH, jobId, variant: 'first' },
    ...(approve ? { approval: { at: iso(T0 - 7 * DAY), by: 'client', source: 'portal', previewHash: HASH } } : {}),
  } });
  await stageTick(T0 - 7 * DAY + 1000);
  return jobId;
}

for (const approve of [false, true]) {
  test(`run A built and announced${approve ? ' and approved' : ''}, then run B is linked: no new job, before and after the job store prunes`, async () => {
    await builtAnnouncedApproved(approve);
    salesLib.updateSalesClient('pilot-one', { makerRun: { ...realClient().makerRun, runId: 'run-pilot-two' } });
    for (const now of [T0, T0 + 60_000]) {
      const result = await autoStepReal(now);
      assert.equal(result.decision, 'skip', JSON.stringify(result.reasons));
      assert.ok(result.reasons.includes('preview-announced-for-job') && result.reasons.includes('history:dev_review'), JSON.stringify(result.reasons));
    }
    jobsLib.enqueueJob({ salesClientId: 'other-one', kind: 'materials_sync', input: {}, createdBy: 'other' }, { dataDir, now: T0 + 40 * DAY });
    clearJsonCacheForTests();
    assert.equal(jobsLib.listJobs({ dataDir, clientId: 'pilot-one', fresh: true }).length, 0, 'the finished job is pruned');
    await stageTick(T0 + 40 * DAY + 1000);
    const later = await autoStepReal(T0 + 40 * DAY + 2000);
    assert.equal(later.decision, 'skip', JSON.stringify(later.reasons));
    assert.equal(continueJobs().length, 0);
  });
}

test('a live client unlinked and relinked to another run 40 days later gets no new job', () => {
  const live = readyClient('pilot-one', {
    makerRun: { runId: 'run-pilot-two' },
    delivery: {
      gate: { devComplete: true },
      autoContinue: { runId: 'run-pilot-one', jobId: 'job_gone00003', at: iso(T0 - 80 * DAY), by: 'auto-continue' },
      stage: 'live',
      stageAt: iso(T0 - 50 * DAY),
      history: [
        { from: 'gate', to: 'developing', at: iso(T0 - 80 * DAY) },
        { from: 'developing', to: 'dev_review', at: iso(T0 - 70 * DAY) },
        { from: 'dev_review', to: 'live', at: iso(T0 - 50 * DAY) },
      ],
    },
  });
  const decision = stepLib.evaluateAutoContinue(live, { now: T0, settings: settingsObject() });
  assert.equal(decision.eligible, false);
  assert.ok(decision.reasons.includes('stored-stage:live') && decision.reasons.includes('history:dev_review'), JSON.stringify(decision.reasons));
});

test('under the other-run cut-off a build that never finished is ignored; a finished one is not', () => {
  const record = { runId: 'run-pilot-one', jobId: 'job_gone00004', at: iso(T0 - 5 * DAY), by: 'auto-continue' };
  const base = (history, stage) => readyClient('pilot-one', { makerRun: { runId: 'run-pilot-two' }, delivery: { gate: { devComplete: true }, autoContinue: record, stage, stageAt: iso(T0 - 4 * DAY), history } });
  const unfinished = base([{ from: 'gate', to: 'developing', at: iso(T0 - 4 * DAY) }], 'developing');
  assert.deepEqual(stepLib.evaluateAutoContinue(unfinished, { now: T0, settings: settingsObject() }).reasons, [], 'a cancelled build of run A allows run B');
  const finished = base([{ from: 'gate', to: 'developing', at: iso(T0 - 4 * DAY) }, { from: 'developing', to: 'dev_review', at: iso(T0 - 3 * DAY) }], 'dev_review');
  assert.ok(stepLib.evaluateAutoContinue(finished, { now: T0, settings: settingsObject() }).reasons.includes('history:dev_review'));
});

test('the developer agent step tokens count as a build; an existing custom site alone does not', async () => {
  resetData();
  const settings = settingsObject();
  for (const [name, steps] of [['dev ready', { dev: 'ready' }], ['dev partial', { dev: 'partial' }]]) {
    const client = readyClient('pilot-one', { makerRun: { runId: 'run-pilot-one', steps } });
    const decision = stepLib.evaluateAutoContinue(client, { now: T0, settings });
    assert.ok(decision.reasons.includes('dev-step'), `${name}: ${JSON.stringify(decision.reasons)}`);
  }
  const custom = readyClient('pilot-one', { makerRun: { runId: 'run-pilot-one', customSite: { exists: true, previewPath: '/preview/run-pilot-one/custom' }, steps: { dev: 'idle' } } });
  assert.deepEqual(stepLib.evaluateAutoContinue(custom, { now: T0, settings }).reasons, []);
  const verifyOnly = readyClient('pilot-one', { makerRun: { runId: 'run-pilot-one', steps: { 'dev-verify': 'ready' } } });
  assert.deepEqual(stepLib.evaluateAutoContinue(verifyOnly, { now: T0, settings }).reasons, [], 'dev-verify alone is not a build (the Maker writes it ready when it skips)');
});

// ── a build made directly in the Maker survives an unlink of the run ─────────

/** The Maker's authenticated callback and dev report for a build of run A, then a pushed, announced and approved preview. */
async function makerDirectBuild() {
  seedRealStore();
  const t = T0 - 60 * DAY;
  salesLib.setSalesMakerRun('pilot-one', { runId: 'run-pilot-one', steps: { 1: 'ready', '1.5': 'ready', 2: 'ready', dev: 'ready', 'dev-verify': 'idle' } }, { devSteps: true });
  salesLib.setSalesMakerRunDev('pilot-one', { sessionId: 'sess-a1', kind: 'dev', status: 'accepted' });
  salesLib.setSalesMakerRunOwned('pilot-one', { previewPush: { at: iso(t + DAY), sha256: HASH, runId: 'run-pilot-one' } });
  const announced = approvalLib.markPreviewReady(realClient(), { sales: salesLib, by: 'dev', now: t + DAY + 1000, jobs: [] });
  assert.equal(announced.ok, true);
  assert.equal(announced.previewReady.jobId, '', 'no hub job: the build was made in the Maker');
  await stageTick(t + DAY + 2000);
  const approved = approvalLib.recordApproval(realClient(), { previewHash: HASH, source: 'portal', by: 'client' }, { sales: salesLib, dataDir, mode: 'auto', now: t + 2 * DAY, jobsOf: () => [] });
  assert.ok(approved.ok !== false);
  await stageTick(t + 2 * DAY + 1000);
  assert.equal(realClient().delivery.events.devBuiltAt.runId, 'run-pilot-one', 'the callback left the durable fact');
}

for (const how of ['clear', 'same', 'merge']) {
  test(`a build made directly in the Maker (${how === 'merge' ? 'relink to another run' : how === 'same' ? 'unlink and relink the same run' : 'unlink, then another run'}) is not built again`, async () => {
    await makerDirectBuild();
    if (how !== 'merge') salesLib.replaceSalesMakerRun('pilot-one', {});
    salesLib.setSalesMakerRun('pilot-one', { runId: how === 'same' ? 'run-pilot-one' : 'run-pilot-two' });
    assert.equal(realClient().makerRun.steps?.dev ?? 'idle', how === 'merge' ? 'ready' : 'idle');
    for (const now of [T0, T0 + 60_000]) {
      const result = await autoStepReal(now);
      assert.equal(result.decision, 'skip', JSON.stringify(result.reasons));
      assert.ok(result.reasons.includes('dev-built'), JSON.stringify(result.reasons));
    }
    assert.equal(continueJobs().length, 0);
  });
}

test('the admin clear allows exactly one request when the only build fact is older than the clear; a newer one stops it again', async () => {
  await askCancelPrune();
  salesLib.noteSalesDevBuilt('pilot-one', { runId: 'run-pilot-one', sessionId: 'sess-old', at: iso(T0 - 30 * DAY) });
  assert.ok((await autoStepReal(T0)).reasons.includes('dev-built'), 'without a clear the durable fact stops the step');
  assert.equal(stepLib.clearAutoContinueMarker('pilot-one', { by: 'admin:test', sales: salesLib, dataDir, now: T0 + 500 }).cleared, true);
  const asked = await autoStepReal(T0 + 1000);
  assert.equal(asked.decision, 'requested', JSON.stringify(asked.reasons));
  await stageTick(T0 + 2000);
  assert.equal((await autoStepReal(T0 + 3000)).decision, 'skip');
  assert.equal(continueJobs().length, 1);
});

test('the build fact: a preview and its announcement write nothing; a new session or run moves it forward, repeats keep it, and it is audited', () => {
  seedRealStore();
  salesLib.setSalesMakerRunOwned('pilot-one', { previewPush: { at: iso(T0 - DAY), sha256: HASH, runId: 'run-pilot-one' } });
  const preview = approvalLib.markPreviewReady(realClient(), { sales: salesLib, by: 'dev', now: T0, jobs: [] });
  assert.equal(preview.ok, true);
  assert.equal(realClient().delivery.events.devBuiltAt, undefined, 'a preview and its announcement write nothing');
  salesLib.setSalesMakerRun('pilot-one', { steps: { 1: 'ready', 2: 'ready', 3: 'ready' } }, { devSteps: true });
  assert.equal(realClient().delivery.events.devBuiltAt, undefined, 'the preview steps write nothing');
  salesLib.noteSalesDevBuilt('pilot-one', { runId: 'run-pilot-one', sessionId: 'sess-r1', at: iso(T0) });
  const first = realClient().delivery.events.devBuiltAt;
  assert.equal(first.at, iso(T0));
  salesLib.noteSalesDevBuilt('pilot-one', { runId: 'run-pilot-one', at: iso(T0 + DAY) });
  assert.equal(realClient().delivery.events.devBuiltAt.at, first.at, 'a repeated callback without a session id keeps the time');
  salesLib.noteSalesDevBuilt('pilot-one', { runId: 'run-pilot-one', sessionId: 'sess-r1', at: iso(T0 + 2 * DAY) });
  assert.equal(realClient().delivery.events.devBuiltAt.at, first.at, 'the same session keeps the time');
  salesLib.noteSalesDevBuilt('pilot-one', { runId: 'run-pilot-one', sessionId: 'sess-r2', at: iso(T0 + 3 * DAY) });
  assert.equal(realClient().delivery.events.devBuiltAt.at, iso(T0 + 3 * DAY), 'a new session moves it forward');
  salesLib.noteSalesDevBuilt('pilot-one', { runId: 'run-pilot-two', at: iso(T0 + 4 * DAY) });
  const later = realClient().delivery.events.devBuiltAt;
  assert.equal(later.at, iso(T0 + 4 * DAY), 'another run moves it forward');
  assert.deepEqual([later.runId, later.sessionId], ['run-pilot-two', 'sess-r2']);
  const rows = readDeliveryAudit({ dataDir, month: new Date().toISOString().slice(0, 7) }).filter((row) => row.kind === 'delivery' && row.reason === 'dev-built' && row.clientId === 'pilot-one');
  assert.ok(rows.length >= 3 && rows.every((row) => row.by === 'maker'), 'each change leaves an audit row with ids only');
});

test('one failed Maker-direct session blocks, an admin clear then allows exactly one request, and a newer build fact stops it again', async () => {
  seedRealStore();
  setSettings(AUTO);
  // The dev-report route's two writes for a session that failed.
  salesLib.setSalesMakerRunDev('pilot-one', { sessionId: 'ds_failed0001', kind: 'initial', status: 'failed' });
  salesLib.noteSalesDevBuilt('pilot-one', { runId: 'run-pilot-one', sessionId: 'ds_failed0001', at: iso(T0 - 30 * DAY) });
  const blocked = await autoStepReal(T0 - 29 * DAY);
  assert.ok(blocked.reasons.includes('dev-built'), JSON.stringify(blocked.reasons));
  assert.equal(realClient().delivery.autoContinue, undefined, 'there is no record yet');
  const cleared = stepLib.clearAutoContinueMarker('pilot-one', { by: 'admin:test', sales: salesLib, dataDir, now: T0 - 28 * DAY });
  assert.deepEqual([cleared.cleared, cleared.hadRecord], [true, false]);
  assert.equal(realClient().delivery.autoContinue.runId, '');
  // The failed session's own summary on the run still blocks until the run is relinked.
  salesLib.replaceSalesMakerRun('pilot-one', {});
  salesLib.setSalesMakerRun('pilot-one', { runId: 'run-pilot-one' });
  const asked = await autoStepReal(T0 - 27 * DAY);
  assert.equal(asked.decision, 'requested', JSON.stringify(asked.reasons));
  assert.equal(continueJobs().length, 1);
  assert.equal((await autoStepReal(T0 - 26 * DAY)).decision, 'skip');
  // A build fact newer than the clear stops a client whose record was cleared again.
  stepLib.clearAutoContinueMarker('pilot-one', { by: 'admin:test', sales: salesLib, dataDir, now: T0 - 20 * DAY });
  jobsLib.cancelJob(continueJobs()[0].id, { by: 'admin', dataDir, now: T0 - 19 * DAY, sales: salesLib });
  jobsLib.enqueueJob({ salesClientId: 'other-one', kind: 'materials_sync', input: {}, createdBy: 'other' }, { dataDir, now: T0 + 40 * DAY });
  clearJsonCacheForTests();
  salesLib.noteSalesDevBuilt('pilot-one', { runId: 'run-pilot-one', sessionId: 'ds_accept0002', at: iso(T0 - 10 * DAY) });
  const again = await autoStepReal(T0 + 40 * DAY);
  assert.ok(again.reasons.includes('dev-built'), JSON.stringify(again.reasons));
  assert.equal(continueJobs().length, 0);
});

test('a build after the clear stays counted when the run is unlinked: the build fact moves forward with a new session', async () => {
  seedRealStore();
  setSettings(AUTO);
  const first = await autoStepReal(T0 - 40 * DAY);
  assert.equal(first.decision, 'requested');
  await stageTick(T0 - 40 * DAY + 500);
  jobsLib.cancelJob(first.jobId, { by: 'admin', dataDir, now: T0 - 40 * DAY + 1000, sales: salesLib });
  await stageTick(T0 - 40 * DAY + 2000);
  // t2: a Maker-direct session fails; t3: an admin clear; t4: the developer's retry is accepted.
  salesLib.setSalesMakerRunDev('pilot-one', { sessionId: 'ds_failed0001', kind: 'initial', status: 'failed' });
  salesLib.noteSalesDevBuilt('pilot-one', { runId: 'run-pilot-one', sessionId: 'ds_failed0001', at: iso(T0 - 30 * DAY) });
  stepLib.clearAutoContinueMarker('pilot-one', { by: 'admin:test', sales: salesLib, dataDir, now: T0 - 20 * DAY });
  salesLib.setSalesMakerRunDev('pilot-one', { sessionId: 'ds_accept0002', kind: 'initial', status: 'accepted' });
  salesLib.noteSalesDevBuilt('pilot-one', { runId: 'run-pilot-one', sessionId: 'ds_accept0002', at: iso(T0 - 10 * DAY) });
  salesLib.replaceSalesMakerRun('pilot-one', {});
  salesLib.setSalesMakerRun('pilot-one', { runId: 'run-pilot-two' });
  for (const now of [T0, T0 + 60_000]) {
    const result = await autoStepReal(now);
    assert.equal(result.decision, 'skip', JSON.stringify(result.reasons));
    assert.ok(result.reasons.includes('dev-built'), JSON.stringify(result.reasons));
  }
  assert.deepEqual(continueJobs().map((job) => job.id), [first.jobId], 'no second production build over the built site (only the cancelled first job)');
});

test('a fact with an unparsable time counts (fail safe) under no record, an old record and an admin clear', () => {
  const base = (autoContinue, makerRun = { runId: 'run-pilot-two' }) => readyClient('pilot-one', { makerRun, delivery: { gate: { devComplete: true }, ...(autoContinue ? { autoContinue } : {}), events: { devBuiltAt: { at: 'garbage', runId: 'run-pilot-one' } } } });
  const cleared = { runId: '', clearedAt: iso(T0 - 10 * DAY), clearedBy: 'admin:x' };
  for (const [name, record] of [['no record', null], ['an old record', { runId: 'run-pilot-one', jobId: 'job_gone00005', at: iso(T0 - 60 * DAY), by: 'auto-continue' }], ['an admin clear', cleared]]) {
    const reasons = stepLib.evaluateAutoContinue(base(record), { now: T0, settings: settingsObject() }).reasons;
    assert.ok(reasons.includes('dev-built'), `${name}: ${JSON.stringify(reasons)}`);
  }
  const old = readyClient('pilot-one', { makerRun: { runId: 'run-pilot-two' }, delivery: { gate: { devComplete: true }, autoContinue: cleared, events: { devBuiltAt: { at: iso(T0 - 20 * DAY), runId: 'run-pilot-one' } } } });
  assert.ok(!stepLib.evaluateAutoContinue(old, { now: T0, settings: settingsObject() }).reasons.includes('dev-built'), 'a build from before the clear no longer counts');
});
