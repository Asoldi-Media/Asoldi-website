// Client approval of the preview, the preview-ready step and the go-live hook.
//
// The client approves exactly the preview it saw: the approval carries the preview hash, and it counts
// only while that hash is the current one (lib/delivery-state.js currentPreviewHash). Every approval is
// also kept as a record in client-approvals.json with the address and browser of the request, which is
// personal data and sign-off evidence (registered in the personal-data registry below).
//
// The switch is clientApproval (data/automation-settings.js). Off: nothing here writes. shadow: the
// evidence record is kept, the delivery state does not move. auto: the delivery state follows.
import { createHash } from 'node:crypto';
import { getAutomationSettings } from '../data/automation-settings.js';
import { getSalesClientById } from '../data/sales.js';
import { lifecycleState } from './delivery-lifecycle.js';
import { currentPreviewHash, normalizeDelivery, setPreviewPushGate } from './delivery-state.js';
import { appendDeliveryAudit } from './delivery-audit.js';
import { hotPath, readHotJson, updateHotJson } from './hot-store.js';
import { registerStore } from './personal-data.js';

export const APPROVAL_FILE = 'client-approvals.json';
export const APPROVAL_SOURCES = Object.freeze(['portal', 'verbal', 'iteration-signal']);
const DEV_JOB_KINDS = Object.freeze(['continue', 'iteration', 'change_request']);
const HASH_RE = /^[a-f0-9]{16,128}$/;
const MAX_RECORDS = 5000;
const MONTH_RETENTION = 26;

function text(value, max = 200) {
  return String(value ?? '').trim().slice(0, max);
}

function isPlain(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function iso(value) {
  const parsed = Date.parse(String(value ?? ''));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : '';
}

function ms(value) {
  const parsed = Date.parse(String(value ?? ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

// ---------------------------------------------------------------- switch

/** 'off', 'shadow' or 'auto'. A switch that is off, paused or unreadable is 'off'. */
export function approvalMode(settings) {
  const node = settings?.clientApproval;
  if (!isPlain(node) || node.enabled !== true) return 'off';
  if (node.paused && typeof node.paused === 'object') return 'off';
  return node.mode === 'auto' ? 'auto' : 'shadow';
}

export function approvalModeFor({ dataDir } = {}) {
  try {
    return approvalMode(getAutomationSettings({ dataDir }));
  } catch {
    return 'off';
  }
}

// deriveStage lets a newer preview push make an approval stale only while the switch is on.
setPreviewPushGate(() => approvalModeFor() !== 'off');

// ---------------------------------------------------------------- store

function storePath(dataDir) {
  return hotPath(APPROVAL_FILE, { dataDir });
}

function cleanRecord(row) {
  if (!isPlain(row) || !text(row.id) || !text(row.salesClientId)) return null;
  return {
    id: text(row.id, 60),
    salesClientId: text(row.salesClientId, 80),
    previewHash: text(row.previewHash, 128),
    at: iso(row.at),
    source: APPROVAL_SOURCES.includes(row.source) ? row.source : 'portal',
    by: text(row.by, 120),
    quote: text(row.quote, 400),
    ip: text(row.ip, 64),
    userAgent: text(row.userAgent, 300),
    recordedBy: text(row.recordedBy, 120),
    applied: row.applied === true,
  };
}

function readRows(dataDir) {
  const doc = readHotJson(storePath(dataDir), { fresh: true });
  return (Array.isArray(doc?.approvals) ? doc.approvals : []).map(cleanRecord).filter(Boolean);
}

/** The stored approval records, newest first, for one client or all. */
export function readApprovals({ dataDir, salesClientId = '' } = {}) {
  return readRows(dataDir)
    .filter((row) => !salesClientId || row.salesClientId === salesClientId)
    .sort((a, b) => ms(b.at) - ms(a.at));
}

function mutateRows(dataDir, change) {
  let outcome = { write: false };
  updateHotJson(storePath(dataDir), (current) => {
    const rows = (Array.isArray(current?.approvals) ? current.approvals : []).map(cleanRecord).filter(Boolean);
    outcome = change(rows) || { write: false };
    if (outcome.write !== true) return undefined;
    return { version: 1, approvals: rows.slice(-MAX_RECORDS) };
  });
  return outcome;
}

// ---------------------------------------------------------------- freshness

/** The approval on the client's delivery record while it is fresh (it names the current preview), else null. */
export function freshApproval(client) {
  const events = normalizeDelivery(client?.delivery).events;
  const hash = currentPreviewHash(client, events);
  const approval = events.approval;
  if (!approval.at || !approval.previewHash || !hash || approval.previewHash !== hash) return null;
  return approval;
}

/** cmsSetup.approval.clientApprovedAt: the time of the fresh approval, '' while there is none or it is stale. */
export function clientApprovedAt(client) {
  return freshApproval(client)?.at || '';
}

export function previewHashOf(client) {
  return currentPreviewHash(client);
}

function newId(now) {
  return `apr_${Math.floor(now).toString(36)}${createHash('sha256').update(`${now}:${Math.random()}`).digest('hex').slice(0, 8)}`;
}

// ---------------------------------------------------------------- approving

/**
 * Records an approval of the preview named by `previewHash`.
 *   { ok:false, status:409, code:'no-preview' }       no preview was announced to the client
 *   { ok:false, status:409, code:'preview-changed' }  a newer preview was pushed after the last announcement
 *   { ok:false, status:409, code:'stale-preview' }    the hash is not the current preview's
 *   { ok:true, status:200, idempotent:true }          this preview was approved before (no new record)
 *   { ok:true, status:201, record, applied }          stored; applied is true when the delivery state was written
 * `sales` is the data module (setSalesDelivery, syncSalesDeliveryStage); `listJobs(clientId)` gives the
 * client's jobs for the stage sync.
 */
export function recordApproval(client, input = {}, { sales, dataDir, mode = 'auto', now = Date.now(), jobsOf = null } = {}) {
  const previewHash = text(input.previewHash, 128).toLowerCase();
  const source = APPROVAL_SOURCES.includes(input.source) ? input.source : 'portal';
  const events = normalizeDelivery(client?.delivery).events;
  const current = currentPreviewHash(client, events);
  if (!events.previewReady.previewHash) return { ok: false, status: 409, code: 'no-preview' };
  if (!current) return { ok: false, status: 409, code: 'preview-changed' };
  if (!HASH_RE.test(previewHash)) return { ok: false, status: 400, code: 'bad-preview-hash' };
  if (previewHash !== current) return { ok: false, status: 409, code: 'stale-preview' };
  if (source !== 'portal' && !text(input.quote)) return { ok: false, status: 400, code: 'quote-required' };

  const at = new Date(now).toISOString();
  const written = mutateRows(dataDir, (rows) => {
    const same = rows.find((row) => row.salesClientId === client.id && row.previewHash === previewHash);
    if (same) {
      // A stored record whose delivery state was never written (shadow record, crash between the two writes)
      // is applied by the next auto call; the record keeps its original time, source and quote.
      const pending = mode === 'auto' && sales && !(events.approval.at && events.approval.previewHash === previewHash);
      if (!pending) return { write: false, existing: same };
      if (same.applied !== true) {
        same.applied = true;
        return { write: true, record: same, repair: true };
      }
      return { write: false, existing: same, repair: true };
    }
    const record = cleanRecord({
      id: newId(now),
      salesClientId: client.id,
      previewHash,
      at,
      source,
      by: input.by,
      quote: source === 'portal' ? '' : input.quote,
      ip: source === 'portal' ? input.ip : '',
      userAgent: source === 'portal' ? input.userAgent : '',
      recordedBy: input.recordedBy,
      applied: mode === 'auto',
    });
    rows.push(record);
    return { write: true, record };
  });
  if (!written.write && !written.repair) return { ok: true, status: 200, idempotent: true, record: written.existing || null };

  const stored = written.record || written.existing;
  let applied = false;
  if (mode === 'auto' && sales) {
    const repaired = written.repair === true;
    const approval = repaired
      ? { at: stored.at, by: text(stored.by, 120), source: stored.source, quote: text(stored.quote, 400), previewHash }
      : { at, by: text(input.by, 120), source, quote: source === 'portal' ? '' : text(input.quote, 400), previewHash };
    sales.setSalesDelivery(client.id, { events: { approval, approvalProposed: null } }, { by: approval.by || source, reason: 'client-approval' });
    sales.syncSalesDeliveryStage(client.id, { by: source, reason: 'approval', now, jobs: typeof jobsOf === 'function' ? jobsOf(client.id) : undefined });
    applied = true;
  }
  appendDeliveryAudit({ kind: 'approval', clientId: client.id, by: source, applied, mode, repaired: written.repair === true }, { dataDir });
  if (written.repair) return { ok: true, status: 200, record: stored, applied, repaired: true };
  return { ok: true, status: 201, record: written.record, applied };
}

// ---------------------------------------------------------------- preview ready

/**
 * Whether the preview may be announced to the client: the newest developer job is done, a session it
 * ran is accepted, and a preview was pushed after the job finished. Without a job record, a push newer
 * than the last announcement is enough. `jobs` are the client's job rows (any order).
 * { ok:true, previewHash, jobId } or { ok:false, status:409, code }.
 */
export function previewReadyCheck(client, { jobs = [] } = {}) {
  const push = client?.makerRun?.previewPush;
  const pushedAt = iso(push?.at);
  const sha = text(push?.sha256, 128).toLowerCase();
  if (!pushedAt || !HASH_RE.test(sha)) return { ok: false, status: 409, code: 'no-preview-push' };
  // A developer session still in review has not been accepted: its edits are not the preview to show.
  if (text(client?.makerRun?.dev?.status, 40) === 'review') return { ok: false, status: 409, code: 'session-in-review' };
  const ready = normalizeDelivery(client?.delivery).events.previewReady;
  const done = (Array.isArray(jobs) ? jobs : [])
    .filter((job) => DEV_JOB_KINDS.includes(job?.kind) && job.status === 'done')
    .sort((a, b) => ms(b.doneAt || b.updatedAt || b.createdAt) - ms(a.doneAt || a.updatedAt || a.createdAt))[0] || null;
  if (done) {
    if (ms(pushedAt) < ms(done.doneAt || done.updatedAt || done.createdAt)) return { ok: false, status: 409, code: 'push-older-than-job' };
    return { ok: true, previewHash: sha, jobId: text(done.id, 80) };
  }
  if (ready.at && ms(pushedAt) <= ms(ready.at)) return { ok: false, status: 409, code: 'push-older-than-ready' };
  return { ok: true, previewHash: sha, jobId: '' };
}

/** Marks the preview ready: events.previewReady with the pushed preview's hash, then the stage sync. */
export function markPreviewReady(client, { sales, by = '', variant = '', now = Date.now(), jobs = [], mode = 'auto' } = {}) {
  const check = previewReadyCheck(client, { jobs });
  if (!check.ok) return check;
  if (mode !== 'auto') return { ok: true, status: 202, shadow: true, previewHash: check.previewHash };
  const events = normalizeDelivery(client?.delivery).events;
  const kind = variant === 'iteration' || variant === 'first' ? variant : (events.previewReady.at ? 'iteration' : 'first');
  const previewReady = { at: new Date(now).toISOString(), previewHash: check.previewHash, jobId: check.jobId, variant: kind };
  sales.setSalesDelivery(client.id, { events: { previewReady } }, { by, reason: 'preview-ready' });
  sales.syncSalesDeliveryStage(client.id, { by, reason: 'preview-ready', now, jobs });
  return { ok: true, status: 200, previewReady };
}

// ---------------------------------------------------------------- go live

/**
 * The go-live hook. Called with the client and the go-live callback record after the record is stored.
 * Only a verified production `live` event moves the client to live; a pushed, deploying, deploy_failed or
 * verify_failed event, a staging event and a `live` without a verification time never do. liveAt is set
 * once, and the hub site moves to the client phase. Off or shadow: nothing is written.
 */
export function onGoLiveEvent(client, record, { sales, hub = null, dataDir, mode = approvalModeFor({ dataDir }), now = Date.now(), jobsOf = null } = {}) {
  if (!client?.id || !isPlain(record)) return { live: false, reason: 'no-event' };
  if (record.target !== 'production' || record.status !== 'live') return { live: false, reason: 'not-live-event' };
  const verifiedAt = iso(record.liveVerifiedAt);
  if (!verifiedAt) return { live: false, reason: 'not-verified' };
  if (mode !== 'auto') return { live: false, reason: mode === 'shadow' ? 'shadow' : 'off' };
  const delivery = normalizeDelivery(client.delivery);
  const liveAt = delivery.events.liveVerifiedAt || verifiedAt;
  if (!delivery.events.liveVerifiedAt) {
    sales.setSalesDelivery(client.id, { events: { liveVerifiedAt: liveAt } }, { by: 'maker', reason: 'go-live' });
  }
  sales.syncSalesDeliveryStage(client.id, { by: 'maker', reason: 'go-live', now, jobs: typeof jobsOf === 'function' ? jobsOf(client.id) : undefined });
  const siteId = text(client.hubSite?.id, 80);
  if (hub && siteId) hub.updateSite(siteId, { deliveryPhase: 'client' });
  appendDeliveryAudit({ kind: 'site-live', clientId: client.id, by: 'maker', liveAt }, { dataDir });
  return { live: true, liveAt };
}

// ---------------------------------------------------------------- personal data

function approvalsFor(clientId, ctx = {}) {
  return readRows(ctx.dataDir).filter((row) => row.salesClientId === clientId);
}

registerStore({
  id: 'client-approvals',
  label: 'Godkjenning av nettsiden',
  files: [APPROVAL_FILE],
  clientKey: 'salesClientId',
  retention: { text: `Godkjenningen med IP-adresse, nettleser og tidspunkt beholdes mens avtalen løper, og slettes når avtalen er avsluttet og posten er eldre enn ${MONTH_RETENTION} måneder.` },
  personalData: 'IP address and browser of the person who approved, the time, the preview hash, and for a spoken approval a short quote and who recorded it',
  purpose: 'Proof that the client approved exactly the website it was shown before it went live',
  legalBasis: 'Contract and legitimate interest (proof of the client\'s sign-off)',
  processors: ['Hostinger'],
  writers: ['lib/delivery-approval.js:storePath(dataDir)'],
  order: 41,
  export(clientId, ctx = {}) {
    return { records: approvalsFor(clientId, ctx) };
  },
  erase(clientId, ctx = {}) {
    const mine = approvalsFor(clientId, ctx);
    if (!mine.length) return { action: 'none', records: 0, files: [] };
    if (ctx.dryRun === false) {
      mutateRows(ctx.dataDir, (rows) => {
        const keep = rows.filter((row) => row.salesClientId !== clientId);
        rows.splice(0, rows.length, ...keep);
        return { write: true };
      });
    }
    return { action: 'delete', records: mine.length, files: [APPROVAL_FILE] };
  },
  purge(ctx = {}) {
    const now = ctx.now instanceof Date ? ctx.now : new Date();
    const cutoff = new Date(now.getTime());
    cutoff.setUTCMonth(cutoff.getUTCMonth() - MONTH_RETENTION);
    const lookup = typeof ctx.getClient === 'function' ? ctx.getClient : getSalesClientById;
    const old = readRows(ctx.dataDir).filter((row) => {
      if (!(ms(row.at) < cutoff.getTime())) return false;
      // While the contract runs the record stays, whatever its age.
      const client = lookup(row.salesClientId);
      if (!client) return true;
      const state = lifecycleState(client, { now: now.getTime(), settings: ctx.settings }).state;
      return state === 'ended' || state === 'unsigned';
    });
    if (old.length && ctx.dryRun === false) {
      const ids = new Set(old.map((row) => row.id));
      mutateRows(ctx.dataDir, (rows) => {
        const keep = rows.filter((row) => !ids.has(row.id));
        rows.splice(0, rows.length, ...keep);
        return { write: true };
      });
    }
    return { items: old.length ? [{ file: APPROVAL_FILE, removed: old.length }] : [] };
  },
});
