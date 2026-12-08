// Automatic continue request: once a client has signed, its delivery gate says devComplete and its
// workshop has been processed, the delivery loop asks for ONE 'continue' job (input includeDev: true),
// so the Template Maker carries the run from the preview on to the production build. This file is the
// hub request side only; the Maker runs the job.
//
// Switch: automation settings `delivery.autoContinue` = { enabled, mode: 'shadow' | 'auto', paused }.
//   - Off (default) or paused: nothing is read and nothing is written.
//   - delivery.loop must be on too (a tick step only runs then), and the client must run in 'auto'
//     under delivery.loop as well as under this switch (spineModeForClient: pilot list plus a recorded
//     release pass for each). In any other case the step works in shadow.
//   - Shadow: one delivery-audit record (kind 'loop-shadow', step 'auto-continue', decision
//     'would-request') per change, deduped by the loop's per-key hash. No job is queued.
//   - Auto: requestJob({ kind: 'continue', input: { includeDev: true, reason: 'auto-continue' } }), the
//     same helper the plan change and the manual route use. Every continue job, whoever asks for it,
//     leaves a durable record on the client (enqueueJob: client.delivery.autoContinue = { runId, jobId,
//     at, by }); the record, not the job store (which drops finished jobs after 30 days), is what keeps
//     a second request away. The step re-stores it only when the client does not hold it yet.
//
// A client is asked for only when every fact below holds (the reasons the step reports otherwise):
//   signed              client.progression.contractSigned === true and client.sitePlan.status is not
//                       'void' (the rule deriveStage uses for its 'signed' stage).
//   makerRun            client.makerRun.runId is set (a continue job needs a run).
//   devComplete         the stored gate: normalizeDelivery(client.delivery).gate.devComplete === true.
//   workshop held       client.workshop.heldAt is a valid time.
//   workshop processed  client.workshop.transcriptEval.valid === true, and its meetingId is the
//                       meetingId of a client.meetings row whose purpose is 'workshop'.
//   no record           client.delivery.autoContinue.runId is not the client's current runId. A new run
//                       (a person linked another one) is a new decision; only a person clears the record
//                       (clearAutoContinueMarker, the admin route). The clear always writes a fresh
//                       { runId: '', clearedAt } (also with no record before), the cut-off for build facts;
//                       any stored dev report, failed or reverted ones too, writes devBuiltAt.
//   no continue job     the client has no 'continue' job of its current run (queued, retrying, done,
//                       failed, blocked or cancelled; a job made before a run was linked counts too). A
//                       retryable failure stays a retrying job and is left to the job's own retries; a
//                       failed, blocked or cancelled one is for a person.
//   nothing built yet   no iteration, change_request or publish job is active or done; deriveStage (from
//                       ALL the client's jobs plus the stored job mirror) is 'workshop_held', 'gate',
//                       'client_preview' or 'approved' with no overlay; the stored delivery.stage and every
//                       delivery.history entry are not past those; events.previewReady.jobId is empty (a
//                       preview announced for a build); makerRun.dev.sessionId is not set;
//                       makerRun.steps.dev is not ready or partial (the developer agent's own token;
//                       'dev-verify' alone is not counted, the Maker also writes it when it skips); and
//                       delivery.events.devBuiltAt is empty (the durable fact the Maker callback and the
//                       dev-report route leave, which an unlink of the run does not remove). The stored
//                       stage facts (stage, history, previewReady.jobId, devBuiltAt) count after a cut-off
//                       (recordCutoff): all of them when no record exists or it names this run, only the
//                       newer ones after an admin clear (an unparsable time counts), and, when the record
//                       names another run, only a build that reached dev_review or later (an
//                       announcement for a job and devBuiltAt always count as one).
//                       makerRun.customSite.exists is NOT a signal:
//                       opening the custom preview page or a site-intel plan can set it with no build. A
//                       pushed preview (makerRun.previewPush) or an announced one with no job does not
//                       stop the step: a preview before the production build is the normal flow.
//   contract active     only while lifecycle.cancellation runs in auto for the client (the rule
//                       lifecycleJobBlock follows): lifecycleState(client).state is 'active'. A stored
//                       pause (events.pausedAt) stops the step in any mode, through the stage overlay.
//                       A lifecycle stop is noted once in the delivery audit (decision 'lifecycle-skip').
//   handler (auto)      a Maker host that reports the client's run lists the 'continue' handler, as the
//                       manual route requires. In shadow the record notes it as handlerReported. Without
//                       one the step writes one audit row per change (decision 'no-handler').
import { getAutomationSettings } from '../data/automation-settings.js';
import { listMakerHosts } from '../data/maker-hosts.js';
import { STAGES } from '../packages/suite/core/delivery/vocab.js';
import { appendDeliveryAudit } from './delivery-audit.js';
import { requestJob, listJobs } from './delivery-jobs.js';
import { lifecycleModeForClient, lifecycleState } from './delivery-lifecycle.js';
import { deriveStage, normalizeDelivery } from './delivery-state.js';
import { hostReportsRun } from './maker-host-meta.js';
import { normalizeSitePlan } from './site-plan-model.js';
import { spineModeForClient } from './spine-mode.js';
import { getWorkshopRecord } from './workshop-record.js';

export const AUTO_CONTINUE_SWITCH = 'delivery.autoContinue';
export const AUTO_CONTINUE_STEP = 'auto-continue';
export const AUTO_CONTINUE_BY = 'auto-continue';
// Stages that may still be asked: after the workshop, before any build exists.
// client_preview and approved are the announced and the approved cheap preview before the production
// build (the normal two-step flow: the client approves the preview, then pays for production). An
// approval is information only: it neither stops nor triggers the step.
export const AUTO_CONTINUE_STAGES = Object.freeze(['workshop_held', 'gate', 'client_preview', 'approved']);
// Jobs of these kinds, active or done, mean the build or its follow-up work already happened.
const BUILT_JOB_KINDS = Object.freeze(['iteration', 'change_request', 'publish']);
const ACTIVE_OR_DONE = Object.freeze(['queued', 'claimed', 'running', 'retrying', 'done']);

function text(value, max = 200) {
  return String(value ?? '').trim().slice(0, max);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validTime(value) {
  return Number.isFinite(Date.parse(text(value, 60)));
}

/** True when the client has signed (the rule deriveStage uses). */
export function clientSigned(client) {
  const plan = normalizeSitePlan(client?.sitePlan);
  return client?.progression?.contractSigned === true && plan?.status !== 'void';
}

/** True when the stored gate says the development inputs are complete. */
export function gateDevComplete(client) {
  const gate = normalizeDelivery(client?.delivery).gate;
  return isPlainObject(gate) && gate.devComplete === true;
}

/** { held, processed } for the workshop: heldAt, and a valid transcript eval of a workshop meeting row. */
export function workshopFacts(client) {
  const record = getWorkshopRecord(client);
  const held = validTime(record.heldAt);
  const evaluated = record.transcriptEval;
  const meetingId = text(evaluated?.meetingId, 200);
  const rows = Array.isArray(client?.meetings) ? client.meetings : [];
  const processed = held
    && evaluated?.valid === true
    && Boolean(meetingId)
    && rows.some((row) => isPlainObject(row) && text(row.meetingId, 200) === meetingId && text(row.purpose, 40).toLowerCase() === 'workshop');
  return { held, processed: Boolean(processed) };
}

/** The one-shot marker stored on the client: { runId, jobId, at }, or null when there is none. */
export function autoContinueMarker(client) {
  const marker = client?.delivery?.autoContinue;
  if (!isPlainObject(marker) || !text(marker.runId, 80)) return null;
  return { runId: text(marker.runId, 80), jobId: text(marker.jobId, 80), at: text(marker.at, 40), by: text(marker.by, 120) };
}

/**
 * When the stage facts of an earlier build stop counting, in ms: 0 when no record exists (every fact
 * counts), the clear time after a person cleared the record (only newer facts count), and Infinity when
 * the record names another run. Then the stored facts belong to that earlier run, and only those of a
 * build that reached review or later still count (a finished build of run A must not be built again for
 * run B); a build that may not have finished (developing, a cancelled job) is ignored.
 */
function recordCutoff(client, runId) {
  const raw = client?.delivery?.autoContinue;
  if (!isPlainObject(raw)) return 0;
  const recorded = text(raw.runId, 80);
  if (recorded) return recorded === runId ? 0 : Infinity;
  const cleared = Date.parse(text(raw.clearedAt, 40));
  return Number.isFinite(cleared) ? cleared : 0;
}

/**
 * The decision for one client. Pure: reads the client, its jobs and the settings only (settings
 * defaults to the stored automation settings).
 * `jobs` are ALL the client's jobs (any kind); when omitted, the stored delivery.job mirror stands in.
 * Returns { eligible, reasons: [code], runId, stage, previewApproved } (previewApproved is information only).
 */
export function evaluateAutoContinue(client, { jobs, now = Date.now(), settings = null } = {}) {
  const reasons = [];
  const runId = text(client?.makerRun?.runId, 80);
  if (!clientSigned(client)) reasons.push('not-signed');
  if (!runId) reasons.push('no-maker-run');
  const marker = autoContinueMarker(client);
  if (marker && marker.runId === runId) reasons.push('already-requested');
  if (!gateDevComplete(client)) reasons.push('gate-not-dev-complete');
  const workshop = workshopFacts(client);
  if (!workshop.held) reasons.push('workshop-not-held');
  else if (!workshop.processed) reasons.push('workshop-not-processed');
  const all = Array.isArray(jobs) ? jobs : undefined;
  // Only jobs of the current run count (a job made before a run was linked has none); the stored mirror
  // names no run, so it counts for the stage only.
  const continueJobs = (all || []).filter((job) => job?.kind === 'continue' && !job.mirror && (!text(job.runId, 80) || text(job.runId, 80) === runId));
  for (const job of continueJobs.slice(0, 3)) reasons.push(`continue-job:${text(job.status, 20) || 'unknown'}`);
  const built = new Set((all || []).filter((job) => BUILT_JOB_KINDS.includes(job?.kind) && ACTIVE_OR_DONE.includes(job.status)).map((job) => `job:${job.kind}:${job.status}`));
  reasons.push(...built);
  if (text(client?.makerRun?.dev?.sessionId, 80)) reasons.push('dev-session');
  // What the stage step stored about an earlier build counts only when it is newer than the cut-off.
  const delivery = normalizeDelivery(client?.delivery);
  const after = recordCutoff(client, runId);
  // Under the other-run cut-off only a build that may not have finished is ignored (see recordCutoff).
  const finished = (to) => STAGES.indexOf(to) >= STAGES.indexOf('dev_review');
  const counts = (at, to) => {
    if (after === 0) return true;
    if (after === Infinity) return finished(to);
    const time = Date.parse(at);
    return !Number.isFinite(time) || time > after; // an unparsable time counts (fail safe)
  };
  if (delivery.stage && !AUTO_CONTINUE_STAGES.includes(delivery.stage) && STAGES.indexOf(delivery.stage) > STAGES.indexOf('gate') && counts(delivery.stageAt, delivery.stage)) reasons.push(`stored-stage:${delivery.stage}`);
  const pastTo = delivery.history.find((entry) => entry.to && !AUTO_CONTINUE_STAGES.includes(entry.to) && STAGES.indexOf(entry.to) > STAGES.indexOf('gate') && counts(entry.at, entry.to))?.to;
  if (pastTo) reasons.push(`history:${pastTo}`);
  const announced = delivery.events.previewReady;
  if (text(announced?.jobId, 80) && counts(announced.at, 'dev_review')) reasons.push('preview-announced-for-job');
  // The developer agent's own step token (written only from the authenticated Maker callback) and the
  // durable devBuiltAt fact (it survives an unlink) mean a production build ran. dev-verify is not
  // counted alone: the Maker also writes it ready when it skips.
  if (['ready', 'partial'].includes(text(client?.makerRun?.steps?.dev, 20).toLowerCase())) reasons.push('dev-step');
  const devBuilt = delivery.events.devBuiltAt;
  if (isPlainObject(devBuilt) && Object.keys(devBuilt).length && counts(devBuilt.at, 'dev_review')) reasons.push('dev-built');
  const resolved = settings || getAutomationSettings();
  if (lifecycleModeForClient('cancellation', client, { settings: resolved }) === 'auto') {
    const life = lifecycleState(client, { now, settings: resolved }).state;
    if (life !== 'active') reasons.push(`lifecycle:${life}`);
  }
  const derived = deriveStage(client, { now, ...(all ? { jobs: all } : {}), previewPushCheck: false });
  const stage = derived.stage || '';
  const past = stage && STAGES.indexOf(stage) > STAGES.indexOf('gate');
  if (derived.overlay) reasons.push(`overlay:${derived.overlay}`);
  else if (!AUTO_CONTINUE_STAGES.includes(stage) && (past || !reasons.length)) reasons.push(`stage:${stage || 'none'}`);
  const approval = delivery.events.approval;
  const previewApproved = Boolean(approval?.at && approval.previewHash && approval.previewHash === delivery.events.previewReady?.previewHash);
  return { eligible: reasons.length === 0, reasons, runId, stage, previewApproved };
}

/**
 * The client's jobs for the decision: every job of the client plus the stored mirror when it names a
 * job the store no longer holds (the store drops finished jobs after 30 days).
 */
function jobsForDecision(client, dataDir) {
  const jobs = listJobs({ dataDir, clientId: client.id });
  const mirror = normalizeDelivery(client.delivery).job;
  if (mirror && !jobs.some((job) => job.id === mirror.id)) jobs.push({ ...mirror, salesClientId: client.id, mirror: true });
  return jobs;
}

function hostsOf(ctx) {
  const lister = typeof ctx.deps?.listMakerHosts === 'function' ? ctx.deps.listMakerHosts : (options) => listMakerHosts(options);
  try {
    const hosts = lister({ dataDir: ctx.dataDir });
    return Array.isArray(hosts) ? hosts : [];
  } catch {
    return [];
  }
}

function handlerReported(hosts, runId) {
  return hosts.some((host) => hostReportsRun(host, runId) && Array.isArray(host?.capabilities?.handlers) && host.capabilities.handlers.includes('continue'));
}

/**
 * Makes sure the client holds the record for the job just requested. enqueueJob stores it already; the
 * step re-stores it only when the stored client does not hold it (a failed write is logged, and the job
 * dedupe still holds for 30 days). Returns true when the client holds the record.
 */
function writeMarker(ctx, client, marker) {
  try {
    if (typeof ctx.sales?.setSalesDelivery !== 'function') throw new Error('no client writer');
    const fresh = typeof ctx.sales.getSalesClientById === 'function' ? ctx.sales.getSalesClientById(client.id) : null;
    if (autoContinueMarker(fresh)?.jobId === marker.jobId) return true;
    ctx.sales.setSalesDelivery(client.id, { autoContinue: { ...marker, by: AUTO_CONTINUE_BY } }, { by: AUTO_CONTINUE_BY, reason: `continue requested ${marker.jobId}` });
    return true;
  } catch (error) {
    ctx.log?.warn?.(`[auto-continue] marker not stored for ${client.id}: ${String(error?.message || error).slice(0, 200)}`);
    return false;
  }
}

/**
 * A person clears the marker, so the step may ask once more for the client's current run. It always
 * writes a fresh record { runId: '', clearedAt }, which is the cut-off for the stored build facts (also
 * for a client with no record), and one audit row. Returns { ok, status, code?, cleared, hadRecord }.
 */
export function clearAutoContinueMarker(clientId, { by = '', sales, dataDir, now = Date.now() } = {}) {
  const client = typeof sales?.getSalesClientById === 'function' ? sales.getSalesClientById(clientId) : null;
  if (!client) return { ok: false, status: 404, code: 'unknown-client', cleared: false };
  // Always a fresh record, also when there was none: its clearedAt is the cut-off for the stored build
  // facts, so a person can reopen a client whose only block is a wrong or old fact.
  const marker = autoContinueMarker(client);
  sales.setSalesDelivery(clientId, { autoContinue: { runId: '', clearedAt: new Date(now).toISOString(), clearedBy: text(by, 80), ...(marker ? { was: marker } : {}) } }, { by, reason: 'auto-continue marker cleared' });
  appendDeliveryAudit({ kind: 'auto-continue-clear', clientId, by: text(by, 80), reason: marker ? 'marker cleared' : 'cut-off set', runId: marker?.runId, jobId: marker?.jobId }, { dataDir });
  return { ok: true, status: 200, cleared: true, hadRecord: Boolean(marker) };
}

/**
 * One client of the tick. ctx.mode is the client's delivery.loop mode. Returns
 * { wrote, skipped?, decision, reasons, jobId? }.
 */
export async function runAutoContinueStep(ctx = {}, client = null) {
  if (!client?.id) return { wrote: false };
  const settings = ctx.settings || getAutomationSettings({ dataDir: ctx.dataDir });
  const switchMode = spineModeForClient(AUTO_CONTINUE_SWITCH, client, { settings, dataDir: ctx.dataDir });
  if (switchMode !== 'shadow' && switchMode !== 'auto') return { wrote: false, skipped: 'switch-off' };
  const now = ctx.now ?? Date.now();
  // The facts on the client come first; the job store is read only for a client that passes them.
  let decision = evaluateAutoContinue(client, { now, settings });
  if (decision.eligible) {
    decision = evaluateAutoContinue(client, { jobs: jobsForDecision(client, ctx.dataDir), now, settings });
  }
  if (!decision.eligible) {
    // A client that is ready except for its contract state is noted once, so the stop is visible.
    const onlyContract = decision.reasons.every((code) => code.startsWith('lifecycle:') || code.startsWith('overlay:'));
    const recorded = onlyContract && typeof ctx.shadow === 'function'
      ? ctx.shadow(`${AUTO_CONTINUE_STEP}:${client.id}`, { step: AUTO_CONTINUE_STEP, clientId: client.id, decision: 'lifecycle-skip', reason: decision.reasons.join(',').slice(0, 120) })
      : false;
    return { wrote: recorded, decision: 'skip', reasons: decision.reasons };
  }

  const hosts = hostsOf(ctx);
  const handler = handlerReported(hosts, decision.runId);
  // The loop must run the client in auto as well; otherwise the request would only be a shadow record.
  const acting = switchMode === 'auto' && ctx.mode === 'auto';
  if (!acting) {
    const record = {
      step: AUTO_CONTINUE_STEP,
      clientId: client.id,
      decision: 'would-request',
      jobKind: 'continue',
      includeDev: true,
      runId: decision.runId,
      switchMode,
      loopMode: text(ctx.mode, 20) || 'shadow',
      handlerReported: handler,
      previewApproved: decision.previewApproved,
    };
    const recorded = typeof ctx.shadow === 'function' ? ctx.shadow(`${AUTO_CONTINUE_STEP}:${client.id}`, record) : false;
    return { wrote: recorded, shadow: true, decision: 'would-request', reasons: [] };
  }
  if (!handler) {
    // One audit row per change (the loop's own hash memo dedupes it), so the wait is not silent.
    const recorded = typeof ctx.shadow === 'function'
      ? ctx.shadow(`${AUTO_CONTINUE_STEP}:${client.id}`, { step: AUTO_CONTINUE_STEP, clientId: client.id, decision: 'no-handler', jobKind: 'continue', runId: decision.runId, previewApproved: decision.previewApproved })
      : false;
    return { wrote: recorded, decision: 'skip', reasons: ['no-handler'] };
  }
  const outcome = requestJob(
    { kind: 'continue', input: { includeDev: true, reason: 'auto-continue' }, createdBy: AUTO_CONTINUE_BY },
    { dataDir: ctx.dataDir, now, client, hosts, settings, sales: ctx.sales },
  );
  if (outcome?.ok && outcome.job?.id) {
    const marked = writeMarker(ctx, client, { runId: decision.runId, jobId: outcome.job.id, at: new Date(now).toISOString() });
    return { wrote: true, decision: 'requested', reasons: [], jobId: outcome.job.id, marked, previewApproved: decision.previewApproved };
  }
  return { wrote: false, decision: 'skip', reasons: [text(outcome?.code, 40) || 'not-requested'] };
}

export const tickSteps = Object.freeze([
  Object.freeze({ name: AUTO_CONTINUE_STEP, order: 55, scope: 'client', run: runAutoContinueStep }),
]);
