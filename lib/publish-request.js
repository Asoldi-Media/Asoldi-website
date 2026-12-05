// What is still missing before a client's site can be published.
//
// Pure: no files, no network, and no clock. `now` is accepted so a caller can pass the
// same clock it uses everywhere else; this check does not read it.
//
// A tier listed in settings.publish.staging.tiers needs a finished staging publish of the
// current preview (same run, and the same preview hash when the job carries one). Every
// tier needs a fresh approval — the same stale rule as the client approval route.
// A tier that needs staging, or a plan that includes e-commerce, also needs a stored gate
// whose payment line is have or waived: no gate, or no payment line, is payment missing.
// Any other plan treats a missing payment line as not required. The line is read from the
// stored gate only and is never re-evaluated. Production also needs that gate ready
// (readyComplete); the missing id is gate and the reason lists missingReady.
// The payments-live record is reported here and never fetched.
import { activeSitePlan } from './site-plan-model.js';
import { servicesForTier } from './website-tiers.js';
import { currentPreviewHash, normalizeDelivery } from './delivery-state.js';

const MISSING_ORDER = ['staging', 'approval', 'payment', 'gate'];

function text(value, max = 200) {
  return String(value ?? '').trim().slice(0, max);
}

function tierIdOf(client, gate) {
  const stored = gate && typeof gate === 'object' && !Array.isArray(gate) ? gate : null;
  // The stored gate keeps the tier the offer resolved to when the plan no longer names one.
  return text(activeSitePlan(client)?.tierId, 40)
    || text(stored?.tierId, 40)
    || text(client?.portalTierId, 40)
    || text(client?.details?.meetingQuote?.tierId, 40)
    || text(client?.tierId, 40);
}

function needsStaging(client, settings, gate) {
  const tiers = settings?.publish?.staging?.tiers;
  const tierId = tierIdOf(client, gate);
  return Boolean(tierId) && Array.isArray(tiers) && tiers.includes(tierId);
}

function planHasEcommerce(client, gate) {
  const services = activeSitePlan(client)?.services;
  if (Array.isArray(services)) return services.includes('ecom');
  // No active plan: the tier's own services decide (as the gate does).
  const tierId = tierIdOf(client, gate);
  return Boolean(tierId) && servicesForTier(tierId).includes('ecom');
}

function currentRunId(client) {
  return text(client?.makerRun?.runId, 80) || text(client?.makerRun?.previewPush?.runId, 80);
}

function jobRunId(job) {
  return text(job?.input?.runId, 80) || text(job?.runId, 80) || text(job?.result?.runId, 80);
}

function carriedPreviewHash(job) {
  return text(job?.input?.previewHash, 128) || text(job?.result?.previewHash, 128);
}

function resultSucceeded(job) {
  const result = job?.result;
  return Boolean(result) && typeof result === 'object' && !Array.isArray(result) && result.ok === true;
}

function sameClient(job, client) {
  const jobClient = text(job?.salesClientId, 80);
  const id = text(client?.id, 80);
  return !jobClient || !id || jobClient === id;
}

/** A finished staging publish of this client's current preview, or true when the tier does not need one. */
function stagingMet(client, jobs, needed) {
  if (!needed) return true;
  const runId = currentRunId(client);
  const hash = currentPreviewHash(client);
  if (!runId) return false;
  return (Array.isArray(jobs) ? jobs : []).some((job) => {
    if (!job || job.kind !== 'publish' || job.status !== 'done') return false;
    if (!sameClient(job, client)) return false;
    if (job.input?.target !== 'staging') return false;
    if (!resultSucceeded(job)) return false;
    if (jobRunId(job) !== runId) return false;
    const carried = carriedPreviewHash(job);
    if (carried && carried.toLowerCase() !== String(hash || '').toLowerCase()) return false;
    return true;
  });
}

/** Fresh only while the approval names the preview the client sees now (approval route stale rule). */
function approvalState(client, override) {
  const event = override !== undefined
    ? normalizeDelivery({ events: { approval: override || {} } }).events.approval
    : normalizeDelivery(client?.delivery).events.approval;
  const hash = currentPreviewHash(client);
  const stale = Boolean(event.at && event.previewHash !== hash);
  const met = Boolean(event.at && event.previewHash && hash && event.previewHash === hash);
  return { met, stale };
}

/**
 * The stored payment line. Never re-evaluates.
 * When `required` (a staging tier, or a plan with e-commerce), no gate or no payment line is not met.
 * Otherwise no line means the gate is not asking for one.
 */
function paymentState(gate, required) {
  const lines = Array.isArray(gate?.lines) ? gate.lines : [];
  const line = lines.find((entry) => entry && entry.id === 'payment') || null;
  if (!line) return { met: required !== true, status: '' };
  const status = text(line.status, 40);
  return { met: status === 'have' || status === 'waived', status };
}

/** Production needs the stored gate's readyComplete. missingReady is listed, not re-checked. */
function readyState(gate) {
  const missingReady = Array.isArray(gate?.missingReady)
    ? gate.missingReady.map((id) => text(id, 80)).filter(Boolean)
    : [];
  return { met: gate?.readyComplete === true, missingReady };
}

/**
 * Input for one publish job. The Maker accepts the job only when `gate` is an object with
 * `ok === true`, so that object is stamped only when this check passed.
 * A staging job also carries the preview hash, so a later preview of the same run does not
 * count as already staged.
 */
export function publishJobInput({ target = 'production', paymentsLive = false, previewHash = '', ok = false } = {}) {
  const name = target === 'staging' ? 'staging' : 'production';
  const input = { target: name, paymentsLive: paymentsLive === true };
  const hash = text(previewHash, 128);
  if (name === 'staging' && hash) input.previewHash = hash;
  if (ok === true) input.gate = { ok: true };
  return input;
}

/**
 * { ok, target, missing, reasons }.
 * missing is staging, then approval, then payment, then gate.
 * target is production when nothing is missing; a tier that still needs staging
 * gets target staging, also named in reasons.next.
 * A staging request is allowed once the approval is fresh; payment and gate are production.
 */
export function evaluatePublishRequest({
  client = null,
  settings = null,
  jobs = [],
  gate,
  approval,
  paymentsLive = null,
  now,
} = {}) {
  void now;
  const storedGate = gate !== undefined ? gate : (client?.delivery?.gate ?? null);
  const stagingNeeded = needsStaging(client, settings, storedGate);
  const staging = stagingMet(client, jobs, stagingNeeded);
  const approved = approvalState(client, approval);
  const paymentNeeded = stagingNeeded || planHasEcommerce(client, storedGate);
  const payment = paymentState(storedGate, paymentNeeded);
  const ready = readyState(storedGate);
  const live = Boolean(paymentsLive && typeof paymentsLive === 'object' && paymentsLive.live === true);
  const gaps = [];
  if (stagingNeeded && !staging) gaps.push('staging');
  if (!approved.met) gaps.push('approval');
  if (!payment.met) gaps.push('payment');
  if (!ready.met) gaps.push('gate');
  const missing = MISSING_ORDER.filter((id) => gaps.includes(id));
  const next = stagingNeeded && !staging ? 'staging' : 'production';
  const ok = missing.length === 0;
  return {
    ok,
    target: ok ? 'production' : next,
    missing,
    reasons: {
      next,
      staging: {
        needed: stagingNeeded,
        met: staging,
        detail: !stagingNeeded
          ? 'This tier publishes to production without a staging publish.'
          : (staging ? 'A finished staging publish matches this preview.' : 'No finished staging publish matches this preview.'),
      },
      approval: {
        met: approved.met,
        stale: approved.stale,
        detail: approved.met
          ? 'The client approved this preview.'
          : (approved.stale ? 'The approval is for a different preview.' : 'The client has not approved this preview.'),
      },
      payment: {
        met: payment.met,
        status: payment.status,
        required: paymentNeeded,
        detail: payment.met
          ? (payment.status ? 'The stored payment line is satisfied.' : 'The stored gate has no payment line.')
          : (payment.status ? 'The stored payment line is not satisfied.' : 'The stored gate has no payment line.'),
      },
      gate: {
        met: ready.met,
        missingReady: ready.missingReady,
        detail: ready.met
          ? 'The stored gate is ready for production.'
          : 'The stored gate is not ready for production.',
      },
      paymentsLive: { live },
    },
  };
}
