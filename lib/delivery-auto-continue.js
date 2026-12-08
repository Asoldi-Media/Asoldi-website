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
//     same helper the plan change and the manual route use. Right after a successful request the step
//     stores a one-shot marker on the client (delivery.autoContinue = { runId, jobId, at }); the marker,
//     not the job store (which drops finished jobs after 30 days), is what keeps a second request away.
//
// A client is asked for only when every fact below holds (the reasons the step reports otherwise):
//   signed              client.progression.contractSigned === true and client.sitePlan.status is not
//                       'void' (the rule deriveStage uses for its 'signed' stage).
//   makerRun            client.makerRun.runId is set (a continue job needs a run).
//   devComplete         the stored gate: normalizeDelivery(client.delivery).gate.devComplete === true.
//   workshop held       client.workshop.heldAt is a valid time.
//   workshop processed  client.workshop.transcriptEval.valid === true, and its meetingId is the
//                       meetingId of a client.meetings row whose purpose is 'workshop'.
//   stage               deriveStage is 'workshop_held' or 'gate' with no overlay (nothing is past the
//                       production build, and a cancelled or paused client is left alone).
//   no marker           client.delivery.autoContinue.runId is not the client's current runId. A new run
//                       (a person linked another one) is a new decision; only a person clears a marker
//                       (clearAutoContinueMarker, the admin route).
//   no continue job     the client has no 'continue' job at all (queued, retrying, done, failed,
//                       blocked or cancelled). A retryable failure stays a retrying job and is left to
//                       the job's own retries; a failed, blocked or cancelled one is for a person.
//   nothing built yet   no iteration, change_request or publish job is active or done, the stage (derived
//                       from ALL the client's jobs plus the stored job mirror) is workshop_held, gate or
//                       client_preview, the stored delivery.stage is not past those, and
//                       makerRun.dev.sessionId is not set (a dev session already ran). A pushed preview
//                       (makerRun.previewPush, events.previewReady) does not stop it: a preview before
//                       the production build is the normal flow.
//   contract active    lifecycleState(client).state is 'active' (not paused, in a payment grace period,
//                       cancelled, ended or unsigned), whatever mode the cancellation switch is in.
//   handler (auto)      a Maker host that reports the client's run lists the 'continue' handler, as the
//                       manual route requires. In shadow the record notes it as handlerReported.
import { getAutomationSettings } from '../data/automation-settings.js';
import { listMakerHosts } from '../data/maker-hosts.js';
import { STAGES } from '../packages/suite/core/delivery/vocab.js';
import { appendDeliveryAudit } from './delivery-audit.js';
import { requestJob, listJobs } from './delivery-jobs.js';
import { lifecycleState } from './delivery-lifecycle.js';
import { deriveStage, normalizeDelivery } from './delivery-state.js';
import { hostReportsRun } from './maker-host-meta.js';
import { normalizeSitePlan } from './site-plan-model.js';
import { spineModeForClient } from './spine-mode.js';
import { getWorkshopRecord } from './workshop-record.js';

export const AUTO_CONTINUE_SWITCH = 'delivery.autoContinue';
export const AUTO_CONTINUE_STEP = 'auto-continue';
export const AUTO_CONTINUE_BY = 'auto-continue';
// Stages that may still be asked: after the workshop, before any build exists.
// client_preview is the announced preview before the production build (the normal two-step flow).
export const AUTO_CONTINUE_STAGES = Object.freeze(['workshop_held', 'gate', 'client_preview']);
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
  return { runId: text(marker.runId, 80), jobId: text(marker.jobId, 80), at: text(marker.at, 40) };
}

/**
 * The decision for one client. Pure: reads the client, its jobs and the settings only.
 * `jobs` are ALL the client's jobs (any kind); when omitted, the stored delivery.job mirror stands in.
 * Returns { eligible, reasons: [code], runId, stage }.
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
  const storedStage = normalizeDelivery(client?.delivery).stage;
  if (storedStage && !AUTO_CONTINUE_STAGES.includes(storedStage) && STAGES.indexOf(storedStage) > STAGES.indexOf('gate')) reasons.push(`stored-stage:${storedStage}`);
  const life = lifecycleState(client, { now, settings: settings || undefined }).state;
  if (life !== 'active') reasons.push(`lifecycle:${life}`);
  const derived = deriveStage(client, { now, ...(all ? { jobs: all } : {}), previewPushCheck: false });
  const stage = derived.stage || '';
  const past = stage && STAGES.indexOf(stage) > STAGES.indexOf('gate');
  if (derived.overlay) reasons.push(`overlay:${derived.overlay}`);
  else if (!AUTO_CONTINUE_STAGES.includes(stage) && (past || !reasons.length)) reasons.push(`stage:${stage || 'none'}`);
  return { eligible: reasons.length === 0, reasons, runId, stage };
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

/** Stores the one-shot marker; a failure is logged and the job dedupe still holds. Returns true when stored. */
function writeMarker(ctx, client, marker) {
  try {
    if (typeof ctx.sales?.setSalesDelivery !== 'function') throw new Error('no client writer');
    ctx.sales.setSalesDelivery(client.id, { autoContinue: marker }, { by: AUTO_CONTINUE_BY, reason: `continue requested ${marker.jobId}` });
    return true;
  } catch (error) {
    ctx.log?.warn?.(`[auto-continue] marker not stored for ${client.id}: ${String(error?.message || error).slice(0, 200)}`);
    return false;
  }
}

/**
 * A person clears the marker, so the step may ask once more for the client's current run.
 * Writes one audit row. Returns { ok, status, code?, cleared }.
 */
export function clearAutoContinueMarker(clientId, { by = '', sales, dataDir } = {}) {
  const client = typeof sales?.getSalesClientById === 'function' ? sales.getSalesClientById(clientId) : null;
  if (!client) return { ok: false, status: 404, code: 'unknown-client', cleared: false };
  const marker = autoContinueMarker(client);
  if (!marker) return { ok: true, status: 200, cleared: false };
  sales.setSalesDelivery(clientId, { autoContinue: { runId: '', clearedAt: new Date().toISOString(), clearedBy: text(by, 80), was: marker } }, { by, reason: 'auto-continue marker cleared' });
  appendDeliveryAudit({ kind: 'auto-continue-clear', clientId, by: text(by, 80), reason: 'marker cleared', runId: marker.runId, jobId: marker.jobId }, { dataDir });
  return { ok: true, status: 200, cleared: true };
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
  if (!decision.eligible) return { wrote: false, decision: 'skip', reasons: decision.reasons };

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
    };
    const recorded = typeof ctx.shadow === 'function' ? ctx.shadow(`${AUTO_CONTINUE_STEP}:${client.id}`, record) : false;
    return { wrote: recorded, shadow: true, decision: 'would-request', reasons: [] };
  }
  if (!handler) {
    // One audit row per change (the loop's own hash memo dedupes it), so the wait is not silent.
    const recorded = typeof ctx.shadow === 'function'
      ? ctx.shadow(`${AUTO_CONTINUE_STEP}:${client.id}`, { step: AUTO_CONTINUE_STEP, clientId: client.id, decision: 'no-handler', jobKind: 'continue', runId: decision.runId })
      : false;
    return { wrote: recorded, decision: 'skip', reasons: ['no-handler'] };
  }
  const outcome = requestJob(
    { kind: 'continue', input: { includeDev: true, reason: 'auto-continue' }, createdBy: AUTO_CONTINUE_BY },
    { dataDir: ctx.dataDir, now, client, hosts, settings, sales: ctx.sales },
  );
  if (outcome?.ok && outcome.job?.id) {
    const marked = writeMarker(ctx, client, { runId: decision.runId, jobId: outcome.job.id, at: new Date(now).toISOString() });
    return { wrote: true, decision: 'requested', reasons: [], jobId: outcome.job.id, marked };
  }
  return { wrote: false, decision: 'skip', reasons: [text(outcome?.code, 40) || 'not-requested'] };
}

export const tickSteps = Object.freeze([
  Object.freeze({ name: AUTO_CONTINUE_STEP, order: 55, scope: 'client', run: runAutoContinueStep }),
]);
