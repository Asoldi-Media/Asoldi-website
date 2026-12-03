// Client approval: the preview hash it names, stale approvals, the evidence record, the preview-ready
// rules, the go-live hook and the personal-data registration. Temp data dir only.
//
// Run: node --test scripts/delivery-approval.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-delivery-approval-'));
process.env.APP_DATA_DIR = dataDir;
process.env.DATA_DIR = '';
process.env.PERSIST_PRODUCTION_ENV = '0';

const sales = await import('../data/sales.js');
const hub = await import('../data/hub.js');
const settingsStore = await import('../data/automation-settings.js');
const approval = await import('../lib/delivery-approval.js');
const { deriveStage } = await import('../lib/delivery-state.js');
const personalData = await import('../lib/personal-data.js');
const { goLiveCallbackV2 } = await import('../lib/golive-callback.js');
const { writeReleasesFile } = await import('./fixtures/test-releases.mjs');
const { clearJsonCacheForTests } = await import('../data/atomic-json.js');

test.after(() => rmSync(dataDir, { recursive: true, force: true }));

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const T0 = Date.parse('2026-11-10T09:00:00.000Z');
const signed = { meetingHeld: true, offerSent: true, contractSigned: true };

function setSwitch(patch) {
  writeReleasesFile(dataDir);
  settingsStore.invalidateAutomationSettingsCache();
  const result = settingsStore.saveAutomationSettings(patch, { by: 'test' });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  settingsStore.invalidateAutomationSettingsCache();
}

function seed(list) {
  writeFileSync(join(dataDir, 'sales-clients.json'), JSON.stringify(list, null, 2));
  clearJsonCacheForTests();
}

function previewClient(id, { push = true, ready = true, extra = {} } = {}) {
  return {
    id,
    product: 'asoldi',
    businessName: 'Bakeri Eksempel AS',
    status: 'active',
    progression: signed,
    makerRun: push ? { runId: 'run-approval-0001', previewPush: { at: '2026-11-10T08:00:00.000Z', sha256: HASH_A, sourceStep: '3', runId: 'run-approval-0001', sessionId: '' } } : { runId: 'run-approval-0001' },
    delivery: ready ? { events: { previewReady: { at: '2026-11-10T08:05:00.000Z', previewHash: HASH_A, jobId: '', variant: 'first' } } } : {},
    ...extra,
  };
}

const doneJob = (doneAt) => ({ id: 'job_x1', kind: 'continue', status: 'done', doneAt, createdAt: doneAt, updatedAt: doneAt });

test('the approval switch is off by default and a paused or shadow switch is not auto', () => {
  const defaults = settingsStore.defaultAutomationSettings();
  assert.deepEqual(defaults.clientApproval, { enabled: false, mode: 'shadow', paused: null });
  assert.equal(approval.approvalMode(defaults), 'off');
  assert.equal(approval.approvalMode({ clientApproval: { enabled: true, mode: 'shadow', paused: null } }), 'shadow');
  assert.equal(approval.approvalMode({ clientApproval: { enabled: true, mode: 'auto', paused: null } }), 'auto');
  assert.equal(approval.approvalMode({ clientApproval: { enabled: true, mode: 'auto', paused: { reason: 'x' } } }), 'off');
  assert.equal(approval.approvalMode({}), 'off');
});

test('P6-1: a stale hash is refused 409, a new push makes the approval stale, and the stage returns to preview', () => {
  setSwitch({ clientApproval: { enabled: true, mode: 'auto' } });
  seed([previewClient('ap-1')]);
  const client = sales.getSalesClientById('ap-1');
  const jobs = [doneJob('2026-11-10T07:00:00.000Z')];

  const old = approval.recordApproval(client, { previewHash: HASH_B, source: 'portal', ip: '203.0.113.7', userAgent: 'Example/1.0' }, { sales, dataDir, mode: 'auto', now: T0, jobsOf: () => jobs });
  assert.equal(old.status, 409);
  assert.equal(old.code, 'stale-preview');
  assert.equal(approval.readApprovals({ dataDir }).length, 0, 'a refused approval writes nothing');

  const ok = approval.recordApproval(client, { previewHash: HASH_A, source: 'portal', ip: '203.0.113.7', userAgent: 'Example/1.0' }, { sales, dataDir, mode: 'auto', now: T0, jobsOf: () => jobs });
  assert.equal(ok.status, 201);
  let after = sales.getSalesClientById('ap-1');
  assert.equal(after.delivery.stage, 'approved');
  assert.equal(approval.clientApprovedAt(after), new Date(T0).toISOString());

  // A new preview is pushed: the approval no longer names what the client sees.
  sales.setSalesMakerRunOwned('ap-1', { previewPush: { at: '2026-11-10T10:00:00.000Z', sha256: HASH_B, sourceStep: '3', runId: 'run-approval-0001', sessionId: '' } });
  after = sales.getSalesClientById('ap-1');
  const derived = deriveStage(after, { now: T0 + 3600e3, jobs });
  // Negative control: the pre-change tree compares the approval with the announced hash only and says 'approved'.
  assert.equal(derived.stage, 'client_preview');
  assert.equal(derived.subState, 'approval-stale');
  assert.equal(approval.clientApprovedAt(after), '', 'no clientApprovedAt while stale');

  // Approving the new hash needs a new announcement first.
  const early = approval.recordApproval(after, { previewHash: HASH_B, source: 'portal' }, { sales, dataDir, mode: 'auto', now: T0, jobsOf: () => jobs });
  assert.equal(early.status, 409);
  assert.equal(early.code, 'preview-changed');
});

test('a second approval of the same preview is idempotent (one record) and the record holds IP, agent, hash and time', () => {
  setSwitch({ clientApproval: { enabled: true, mode: 'auto' } });
  seed([previewClient('ap-2')]);
  const client = sales.getSalesClientById('ap-2');
  const first = approval.recordApproval(client, { previewHash: HASH_A, source: 'portal', by: 'portal-user', ip: '203.0.113.9', userAgent: 'Example/2.0' }, { sales, dataDir, mode: 'auto', now: T0 });
  const second = approval.recordApproval(sales.getSalesClientById('ap-2'), { previewHash: HASH_A, source: 'portal', ip: '203.0.113.10', userAgent: 'Other/1.0' }, { sales, dataDir, mode: 'auto', now: T0 + 1000 });
  assert.equal(first.status, 201);
  assert.equal(second.status, 200);
  assert.equal(second.idempotent, true);
  const rows = approval.readApprovals({ dataDir, salesClientId: 'ap-2' });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ip, '203.0.113.9');
  assert.equal(rows[0].userAgent, 'Example/2.0');
  assert.equal(rows[0].previewHash, HASH_A);
  assert.equal(rows[0].at, new Date(T0).toISOString());
  // The client's own delivery record carries no address.
  assert.doesNotMatch(JSON.stringify(sales.getSalesClientById('ap-2').delivery), /203\.0\.113/);
});

test('a spoken approval needs a quote and stores it without an address', () => {
  setSwitch({ clientApproval: { enabled: true, mode: 'auto' } });
  seed([previewClient('ap-3')]);
  const client = sales.getSalesClientById('ap-3');
  const missing = approval.recordApproval(client, { previewHash: HASH_A, source: 'verbal', recordedBy: 'dev' }, { sales, dataDir, mode: 'auto', now: T0 });
  assert.equal(missing.status, 400);
  assert.equal(missing.code, 'quote-required');
  const done = approval.recordApproval(client, { previewHash: HASH_A, source: 'verbal', quote: 'Looks good, go ahead', by: 'Kari Example', recordedBy: 'dev', ip: '203.0.113.5' }, { sales, dataDir, mode: 'auto', now: T0 });
  assert.equal(done.status, 201);
  const row = approval.readApprovals({ dataDir, salesClientId: 'ap-3' })[0];
  assert.equal(row.quote, 'Looks good, go ahead');
  assert.equal(row.source, 'verbal');
  assert.equal(row.recordedBy, 'dev');
  assert.equal(row.ip, '');
  assert.equal(sales.getSalesClientById('ap-3').delivery.events.approval.quote, 'Looks good, go ahead');
});

test('shadow keeps the evidence record and leaves the delivery state alone', () => {
  seed([previewClient('ap-4')]);
  sales.getSalesClientById('ap-4');
  const view = (id) => JSON.stringify({ delivery: sales.getSalesClientById(id).delivery, makerRun: sales.getSalesClientById(id).makerRun });
  const before = view('ap-4');
  const done = approval.recordApproval(sales.getSalesClientById('ap-4'), { previewHash: HASH_A, source: 'portal', ip: '203.0.113.6' }, { sales, dataDir, mode: 'shadow', now: T0 });
  assert.equal(done.status, 201);
  assert.equal(done.applied, false);
  assert.equal(view('ap-4'), before);
  assert.equal(approval.readApprovals({ dataDir, salesClientId: 'ap-4' }).length, 1);
});

test('preview-ready: 409 for a session in review, a push older than the job and no push', () => {
  const jobs = [doneJob('2026-11-10T09:00:00.000Z')];
  const none = previewClient('pr-1', { push: false, ready: false });
  assert.deepEqual(approval.previewReadyCheck(none, { jobs }), { ok: false, status: 409, code: 'no-preview-push' });

  const older = previewClient('pr-2', { ready: false });
  assert.equal(approval.previewReadyCheck(older, { jobs }).code, 'push-older-than-job');

  const review = previewClient('pr-3', { ready: false, extra: { makerRun: { runId: 'run-approval-0001', dev: { sessionId: 'sess-1', status: 'review' }, previewPush: { at: '2026-11-10T09:30:00.000Z', sha256: HASH_A } } } });
  assert.equal(approval.previewReadyCheck(review, { jobs }).code, 'session-in-review');

  const good = previewClient('pr-4', { ready: false, extra: { makerRun: { runId: 'run-approval-0001', dev: { sessionId: 'sess-1', status: 'accepted' }, previewPush: { at: '2026-11-10T09:30:00.000Z', sha256: HASH_A } } } });
  const checked = approval.previewReadyCheck(good, { jobs });
  assert.equal(checked.ok, true);
  assert.equal(checked.previewHash, HASH_A);
  assert.equal(checked.jobId, 'job_x1');

  // Without jobs: a push newer than the last announcement.
  const announced = previewClient('pr-5');
  assert.equal(approval.previewReadyCheck(announced, { jobs: [] }).code, 'push-older-than-ready');
});

test('marking the preview ready writes previewReady with the pushed hash and moves the stage (auto)', () => {
  setSwitch({ clientApproval: { enabled: true, mode: 'auto' } });
  seed([previewClient('pr-6', { ready: false, extra: { makerRun: { runId: 'run-approval-0001', dev: { sessionId: 's', status: 'accepted' }, previewPush: { at: '2026-11-10T09:30:00.000Z', sha256: HASH_A } } } })]);
  const jobs = [doneJob('2026-11-10T09:00:00.000Z')];
  const outcome = approval.markPreviewReady(sales.getSalesClientById('pr-6'), { sales, by: 'dev', now: T0, jobs, mode: 'auto' });
  assert.equal(outcome.ok, true);
  const stored = sales.getSalesClientById('pr-6');
  assert.equal(stored.delivery.events.previewReady.previewHash, HASH_A);
  assert.equal(stored.delivery.events.previewReady.variant, 'first');
  assert.equal(stored.delivery.stage, 'client_preview');
  const shadow = approval.markPreviewReady(sales.getSalesClientById('pr-6'), { sales, by: 'dev', now: T0 + 1, jobs, mode: 'shadow' });
  assert.equal(shadow.shadow, true);
});

test('onGoLiveEvent: a verified production event moves to live once; other events never do', () => {
  seed([previewClient('gl-1', { extra: { hubSite: {} } })]);
  const client = sales.getSalesClientById('gl-1');
  const snapshot = () => JSON.stringify(sales.getSalesClientById('gl-1'));
  const before = snapshot();
  for (const record of [
    { target: 'production', status: 'pushed' },
    { target: 'production', status: 'deploying' },
    { target: 'production', status: 'deploy_failed' },
    { target: 'production', status: 'verify_failed' },
    { target: 'production', status: 'live', liveVerifiedAt: '' },
    { target: 'staging', status: 'live', liveVerifiedAt: '2026-11-11T10:00:00.000Z' },
  ]) {
    const result = approval.onGoLiveEvent(client, record, { sales, mode: 'auto', now: T0 });
    assert.equal(result.live, false, `${record.target}/${record.status}`);
  }
  assert.equal(snapshot(), before, 'nothing was written');
  assert.equal(approval.onGoLiveEvent(client, { target: 'production', status: 'live', liveVerifiedAt: '2026-11-11T10:00:00.000Z' }, { sales, mode: 'shadow', now: T0 }).live, false);
  assert.equal(snapshot(), before, 'shadow writes nothing');

  const live = approval.onGoLiveEvent(client, { target: 'production', status: 'live', liveVerifiedAt: '2026-11-11T10:00:00.000Z' }, { sales, mode: 'auto', now: T0 });
  assert.equal(live.live, true);
  assert.equal(live.liveAt, '2026-11-11T10:00:00.000Z');
  const again = approval.onGoLiveEvent(sales.getSalesClientById('gl-1'), { target: 'production', status: 'live', liveVerifiedAt: '2026-11-12T10:00:00.000Z' }, { sales, mode: 'auto', now: T0 });
  assert.equal(again.liveAt, '2026-11-11T10:00:00.000Z', 'liveAt is set once');
  assert.equal(sales.getSalesClientById('gl-1').delivery.events.liveVerifiedAt, '2026-11-11T10:00:00.000Z');
});

test('the go-live callback leaves the delivery events alone while the approval switch is off', () => {
  const callbackBody = { schema: 2, target: 'production', status: 'live', liveVerifiedAt: '2026-11-11T10:00:00.000Z', runId: 'run-approval-0001' };
  const settings = (approvalOn) => ({
    signing: { enabled: true, mode: 'auto', paused: null },
    pilotClientIds: ['gl-off', 'gl-on'],
    ...(approvalOn ? { clientApproval: { enabled: true, mode: 'auto' } } : {}),
  });
  for (const [id, on] of [['gl-off', false], ['gl-on', true]]) {
    writeReleasesFile(dataDir, ['signing']);
    settingsStore.invalidateAutomationSettingsCache();
    assert.equal(settingsStore.saveAutomationSettings(settings(on), { by: 'test' }).ok, true);
    settingsStore.invalidateAutomationSettingsCache();
    seed([previewClient('gl-off', { extra: { id: 'gl-off' } }), previewClient('gl-on', { extra: { id: 'gl-on' } })]);
    const client = sales.getSalesClientById(id);
    const handler = goLiveCallbackV2(callbackBody, client, { settings: settingsStore.getAutomationSettings() });
    assert.ok(handler, `${id}: schema 2 handled`);
    handler.record(client);
    const events = sales.getSalesClientById(id).delivery.events;
    if (on) assert.equal(events.liveVerifiedAt, '2026-11-11T10:00:00.000Z');
    else assert.equal(events.liveVerifiedAt, '', 'off: the events are as before');
  }
  assert.ok(hub);
});

test('the approval store is registered with its retention rule, exports and erases one client, and purges old records of ended contracts', async () => {
  await personalData.loadStoreModules();
  const store = personalData.getStore('client-approvals');
  assert.ok(store, 'client-approvals is registered');
  assert.deepEqual(store.files, ['client-approvals.json']);
  assert.match(personalData.retentionText('client-approvals'), /26 måneder/);
  assert.match(personalData.retentionText('client-approvals'), /avtalen/);
  assert.match(store.personalData, /IP address/);

  setSwitch({ clientApproval: { enabled: true, mode: 'auto' } });
  seed([previewClient('rg-1'), previewClient('rg-2'), previewClient('rg-3', { extra: { delivery: { events: { previewReady: { at: '2026-11-10T08:05:00.000Z', previewHash: HASH_A, jobId: '', variant: 'first' }, cancelled: { at: '2026-11-10T09:00:00.000Z', source: 'test', reason: '' }, serviceEndsAt: '2026-11-11T00:00:00.000Z' } } } })]);
  for (const id of ['rg-1', 'rg-2']) {
    approval.recordApproval(sales.getSalesClientById(id), { previewHash: HASH_A, source: 'portal', ip: '203.0.113.1' }, { sales, dataDir, mode: 'shadow', now: T0 });
  }
  const exported = store.export('rg-1', { dataDir });
  assert.equal(exported.records.length, 1);
  assert.equal(exported.records[0].ip, '203.0.113.1');
  const dry = store.erase('rg-1', { dataDir, dryRun: true });
  assert.equal(dry.records, 1);
  assert.equal(approval.readApprovals({ dataDir, salesClientId: 'rg-1' }).length, 1, 'a dry run keeps the record');
  store.erase('rg-1', { dataDir, dryRun: false });
  assert.equal(approval.readApprovals({ dataDir, salesClientId: 'rg-1' }).length, 0);
  assert.equal(approval.readApprovals({ dataDir, salesClientId: 'rg-2' }).length, 1, 'another client keeps its record');

  // Purge: a record over 26 months old goes only when the contract is not running.
  const farFuture = new Date(T0 + 30 * 31 * 24 * 3600e3);
  store.purge({ dataDir, now: farFuture, dryRun: false });
  assert.equal(approval.readApprovals({ dataDir, salesClientId: 'rg-2' }).length, 1, 'a running contract keeps its record');
  const unsignedRow = approval.recordApproval(sales.getSalesClientById('rg-3'), { previewHash: HASH_A, source: 'portal' }, { sales, dataDir, mode: 'shadow', now: T0 });
  assert.equal(unsignedRow.status, 201);
  const purged = store.purge({ dataDir, now: farFuture, dryRun: false });
  assert.ok(purged.items[0].removed >= 1);
  assert.equal(approval.readApprovals({ dataDir, salesClientId: 'rg-3' }).length, 0);
  assert.equal(approval.readApprovals({ dataDir, salesClientId: 'rg-2' }).length, 1);
});

test('a shadow record is applied by the next auto call, and a record whose state write was lost is repaired', () => {
  setSwitch({ clientApproval: { enabled: true, mode: 'shadow' } });
  seed([previewClient('rp-1')]);
  const shadow = approval.recordApproval(sales.getSalesClientById('rp-1'), { previewHash: HASH_A, source: 'portal', ip: '203.0.113.9' }, { sales, dataDir, mode: 'shadow', now: T0 });
  assert.equal(shadow.applied, false);
  assert.equal(approval.clientApprovedAt(sales.getSalesClientById('rp-1')), '');

  const auto = approval.recordApproval(sales.getSalesClientById('rp-1'), { previewHash: HASH_A, source: 'portal' }, { sales, dataDir, mode: 'auto', now: T0 + 60e3 });
  assert.equal(auto.ok, true);
  assert.equal(auto.applied, true, 'the stored shadow record is applied');
  assert.equal(approval.clientApprovedAt(sales.getSalesClientById('rp-1')), new Date(T0).toISOString(), 'it keeps the time of the first click');
  assert.equal(approval.readApprovals({ dataDir, salesClientId: 'rp-1' }).length, 1, 'no second record');

  const again = approval.recordApproval(sales.getSalesClientById('rp-1'), { previewHash: HASH_A, source: 'portal' }, { sales, dataDir, mode: 'auto', now: T0 + 120e3 });
  assert.equal(again.idempotent, true, 'once applied, a retry is idempotent');

  // A crash between the record and the state write: record says applied, the delivery state has no approval.
  seed([previewClient('rp-2')]);
  approval.recordApproval(sales.getSalesClientById('rp-2'), { previewHash: HASH_A, source: 'portal' }, { sales: null, dataDir, mode: 'auto', now: T0 });
  assert.equal(approval.clientApprovedAt(sales.getSalesClientById('rp-2')), '');
  const fixed = approval.recordApproval(sales.getSalesClientById('rp-2'), { previewHash: HASH_A, source: 'portal' }, { sales, dataDir, mode: 'auto', now: T0 + 1000 });
  assert.equal(fixed.applied, true);
  assert.equal(approval.clientApprovedAt(sales.getSalesClientById('rp-2')), new Date(T0).toISOString());
});

test('a stale push with no developer job record keeps the client at the preview step', () => {
  setSwitch({ clientApproval: { enabled: true, mode: 'auto' } });
  const stale = previewClient('nj-1', { extra: { delivery: { events: {
    previewReady: { at: '2026-11-10T08:05:00.000Z', previewHash: HASH_A },
    approval: { at: '2026-11-10T09:00:00.000Z', previewHash: HASH_A, source: 'portal' },
  } } } });
  stale.makerRun = { runId: 'run-approval-0001', previewPush: { at: '2026-11-11T08:00:00.000Z', sha256: HASH_B } };
  const derived = deriveStage(stale, { now: Date.parse('2026-11-12T00:00:00.000Z') });
  assert.equal(derived.stage, 'client_preview');
  assert.equal(derived.subState, 'approval-stale');
});

test('switch off: a newer push does not change the derived stage (same result as before the approval work)', () => {
  const client = previewClient('off-1', { extra: { delivery: { events: {
    previewReady: { at: '2026-11-10T08:05:00.000Z', previewHash: HASH_A },
    approval: { at: '2026-11-10T09:00:00.000Z', previewHash: HASH_A, source: 'portal' },
  } } } });
  client.makerRun = { runId: 'run-approval-0001', previewPush: { at: '2026-11-11T08:00:00.000Z', sha256: HASH_B } };
  const now = Date.parse('2026-11-12T00:00:00.000Z');
  setSwitch({ clientApproval: { enabled: false, mode: 'auto' } });
  assert.equal(deriveStage(client, { now }).stage, 'approved', 'off: the push is ignored');
  setSwitch({ clientApproval: { enabled: true, mode: 'shadow' } });
  assert.notEqual(deriveStage(client, { now }).stage, 'approved', 'on: the push makes the approval stale');
  setSwitch({ clientApproval: { enabled: false, mode: 'auto' } });
});

test('a spoken approval without a hash answers preview-changed when a push replaced the announcement', () => {
  const client = previewClient('vb-1', { extra: { delivery: { events: { previewReady: { at: '2026-11-10T08:05:00.000Z', previewHash: HASH_A } } } } });
  client.makerRun = { runId: 'run-approval-0001', previewPush: { at: '2026-11-11T08:00:00.000Z', sha256: HASH_B } };
  const result = approval.recordApproval(client, { previewHash: '', source: 'verbal', quote: 'ok' }, { sales, dataDir, mode: 'auto', now: T0 });
  assert.equal(result.status, 409);
  assert.equal(result.code, 'preview-changed');
});
