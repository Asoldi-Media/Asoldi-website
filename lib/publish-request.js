// What is still missing before a client's site can be published.
//
// Pure: no files, no network, and no clock. `now` is accepted so a caller can pass the
// same clock it uses everywhere else; this check does not read it.
//
// A tier listed in settings.publish.staging.tiers needs a finished staging publish of the
// current preview (same run, and the same preview hash when the job carries one). Every
// tier needs a fresh approval — the same stale rule as the client approval route — and,
// when the stored gate has a payment line, that line satisfied. The line is read from the
// stored gate only. The payments-live record is reported here and never fetched.
import { activeSitePlan } from './site-plan-model.js';
import { currentPreviewHash, normalizeDelivery } from './delivery-state.js';

const MISSING_ORDER = ['staging', 'approval', 'payment'];

function text(value, max = 200) {
  return String(value ?? '').trim().slice(0, max);
}

function tierIdOf(client) {
  return text(activeSitePlan(client)?.tierId, 40)
    || text(client?.portalTierId, 40)
    || text(client?.details?.meetingQuote?.tierId, 40)
    || text(client?.tierId, 40);
}

function needsStaging(client, settings) {
  const tiers = settings?.publish?.staging?.tiers;
  const tierId = tierIdOf(client);
  return Boolean(tierId) && Array.isArray(tiers) && tiers.includes(tierId);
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

/** The stored payment line. No line means the gate is not asking for one. Never re-evaluates. */
function paymentState(gate) {
  const lines = Array.isArray(gate?.lines) ? gate.lines : [];
  const line = lines.find((entry) => entry && entry.id === 'payment') || null;
  if (!line) return { met: true, status: '' };
  const status = text(line.status, 40);
  return { met: status === 'have' || status === 'waived', status };
}

/**
 * { ok, target, missing, reasons }.
 * missing is staging, then approval, then payment.
 * target is production when nothing is missing; a tier that still needs staging
 * gets target staging, also named in reasons.next.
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
  const stagingNeeded = needsStaging(client, settings);
  const staging = stagingMet(client, jobs, stagingNeeded);
  const approved = approvalState(client, approval);
  const payment = paymentState(storedGate);
  const live = Boolean(paymentsLive && typeof paymentsLive === 'object' && paymentsLive.live === true);
  const gaps = [];
  if (stagingNeeded && !staging) gaps.push('staging');
  if (!approved.met) gaps.push('approval');
  if (!payment.met) gaps.push('payment');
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
        detail: payment.met
          ? (payment.status ? 'The stored payment line is satisfied.' : 'The stored gate has no payment line.')
          : 'The stored payment line is not satisfied.',
      },
      paymentsLive: { live },
    },
  };
}
