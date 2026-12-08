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
//     same helper the plan change and the manual route use. It adds nothing a second tick could repeat:
//     any continue job of the client, in any status, stops the step.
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
//   no continue job     the client has no 'continue' job at all (queued, retrying, done, failed,
//                       blocked or cancelled). A retryable failure stays a retrying job and is left to
//                       the job's own retries; a failed, blocked or cancelled one is for a person.
//   handler (auto)      a Maker host that reports the client's run lists the 'continue' handler, as the
//                       manual route requires. In shadow the record notes it as handlerReported.
import { getAutomationSettings } from '../data/automation-settings.js';
import { listMakerHosts } from '../data/maker-hosts.js';
import { STAGES } from '../packages/suite/core/delivery/vocab.js';
import { requestJob, listJobs } from './delivery-jobs.js';
import { deriveStage, normalizeDelivery } from './delivery-state.js';
import { hostReportsRun } from './maker-host-meta.js';
import { normalizeSitePlan } from './site-plan-model.js';
import { spineModeForClient } from './spine-mode.js';
import { getWorkshopRecord } from './workshop-record.js';

export const AUTO_CONTINUE_SWITCH = 'delivery.autoContinue';
export const AUTO_CONTINUE_STEP = 'auto-continue';
export const AUTO_CONTINUE_BY = 'auto-continue';
// Stages that may still be asked: after the workshop, before any build exists.
export const AUTO_CONTINUE_STAGES = Object.freeze(['workshop_held', 'gate']);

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

/**
 * The decision for one client. Pure: reads the client and its continue jobs only.
 * Returns { eligible, reasons: [code], runId, stage }.
 */
export function evaluateAutoContinue(client, { jobs = [], now = Date.now() } = {}) {
  const reasons = [];
  const runId = text(client?.makerRun?.runId, 80);
  if (!clientSigned(client)) reasons.push('not-signed');
  if (!runId) reasons.push('no-maker-run');
  if (!gateDevComplete(client)) reasons.push('gate-not-dev-complete');
  const workshop = workshopFacts(client);
  if (!workshop.held) reasons.push('workshop-not-held');
  else if (!workshop.processed) reasons.push('workshop-not-processed');
  const continueJobs = (Array.isArray(jobs) ? jobs : []).filter((job) => job?.kind === 'continue');
  for (const job of continueJobs.slice(0, 3)) reasons.push(`continue-job:${text(job.status, 20) || 'unknown'}`);
  const derived = deriveStage(client, { now, jobs, previewPushCheck: false });
  const stage = derived.stage || '';
  const past = stage && STAGES.indexOf(stage) > STAGES.indexOf('gate');
  if (derived.overlay) reasons.push(`overlay:${derived.overlay}`);
  else if (!AUTO_CONTINUE_STAGES.includes(stage) && (past || !reasons.length)) reasons.push(`stage:${stage || 'none'}`);
  return { eligible: reasons.length === 0, reasons, runId, stage };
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
  let decision = evaluateAutoContinue(client, { now });
  if (decision.eligible) {
    decision = evaluateAutoContinue(client, { jobs: listJobs({ dataDir: ctx.dataDir, clientId: client.id, kind: 'continue' }), now });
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
  if (!handler) return { wrote: false, decision: 'skip', reasons: ['no-handler'] };
  const outcome = requestJob(
    { kind: 'continue', input: { includeDev: true, reason: 'auto-continue' }, createdBy: AUTO_CONTINUE_BY },
    { dataDir: ctx.dataDir, now, client, hosts, settings, sales: ctx.sales },
  );
  if (outcome?.ok && outcome.job?.id) return { wrote: true, decision: 'requested', reasons: [], jobId: outcome.job.id };
  return { wrote: false, decision: 'skip', reasons: [text(outcome?.code, 40) || 'not-requested'] };
}

export const tickSteps = Object.freeze([
  Object.freeze({ name: AUTO_CONTINUE_STEP, order: 55, scope: 'client', run: runAutoContinueStep }),
]);
