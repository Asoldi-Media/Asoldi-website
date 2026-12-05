// Staff publish request. Registered through lib/routes/optional-routes.js.
//
// POST /api/admin/sales/:id/publish-request
//   The same staff check as the developer routes in approval-routes.js: a developer or admin token,
//   and the client must be one that staff user can see and work on. A client portal token is 403.
//
// publish.request off or paused: 404 { code: 'disabled' } and nothing is written. That check happens
// after a missing credential has already answered 401, and before any other refusal.
// Nothing missing and mode shadow: 200 { ok, shadow, wouldEnqueue } and no job.
// Nothing missing and mode auto: 202 { ok, jobId, target } and one publish job (requestJob) whose
// input carries target, paymentsLive and, only when this check passed, gate { ok: true }.
// A staging job also carries the current preview hash.
// A second request while a publish job for that client and target is still in flight:
// 409 { code: 'already-queued', jobId }.
// A tier that needs staging, and a body { target: 'staging' }, queues that job once the approval
// is fresh (409 missing with 'approval' first while it is not). Payment and a ready gate are
// required for production only. A staging request for a tier that does not need staging is
// 409 staging-not-needed: a staging publish uses the live domain, so it would set a live site
// to noindex and its shop to test mode. A staging request never queues a production publish.
// The delivery loop in shadow for this client: 200 { ok: true, shadow: true, reason: 'loop-shadow' }.
// The delivery loop off: 409 { code: 'loop-off' }, which is not the switch being off (404 disabled).
// Every 202, those loop answers, and every 409 append a delivery audit line (ids and the missing list only).
import { effectiveSwitchMode, getAutomationSettings } from '../../data/automation-settings.js';
import { getPersistentDataDir } from '../../data/storage-path.js';
import { canWorkDevelopmentClient, developmentItemVisible } from '../developer-assignment.js';
import { appendDeliveryAudit } from '../delivery-audit.js';
import { listJobs, requestJob } from '../delivery-jobs.js';
import { ACTIVE_JOB_STATUSES, currentPreviewHash } from '../delivery-state.js';
import { readPaymentsLive } from '../payments-live.js';
import { evaluatePublishRequest, publishJobInput } from '../publish-request.js';

const SWITCH = 'publish.request';
const ACTIVE = new Set(ACTIVE_JOB_STATUSES);

function text(value, max = 200) {
  return String(value ?? '').trim().slice(0, max);
}

function bodyOf(req) {
  return req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
}

function noStore(res) {
  res.set('Cache-Control', 'no-store');
}

function fail(res, status, code, extra = {}) {
  noStore(res);
  const body = code === 'disabled' ? { code } : { ok: false, code, ...extra };
  res.status(status).json(body);
  return null;
}

function isOwner(user) {
  return Boolean(user && (user.isAdmin === true || text(user.role).toLowerCase() === 'admin'));
}

function isWebsiteClient(client) {
  const product = text(client?.product, 40).toLowerCase();
  return !product || product === 'asoldi';
}

function probe(auth, req) {
  if (typeof auth !== 'function') return Promise.resolve(false);
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (!done) {
        done = true;
        resolve(ok);
      }
    };
    const fake = {
      status() { return this; },
      json() { finish(false); return this; },
      set() { return this; },
      setHeader() { return this; },
      end() { finish(false); return this; },
      getHeader() { return undefined; },
    };
    try {
      const result = auth(req, fake, () => finish(true));
      if (result && typeof result.then === 'function') result.then(() => finish(false), () => finish(false));
      else finish(false);
    } catch {
      finish(false);
    }
  });
}

/**
 * @param {import('express').Express} app
 * @param {{ developmentAuth: Function, clientAuth: Function, sales: { getSalesClientById: Function }, getDataDir?: Function, evaluate?: Function, hub?: object }} deps
 */
export function register(app, deps = {}) {
  const { developmentAuth, clientAuth, sales } = deps;
  if (typeof developmentAuth !== 'function' || typeof clientAuth !== 'function' || typeof sales?.getSalesClientById !== 'function') {
    throw new Error('publish-request-routes: developmentAuth, clientAuth and sales are required');
  }
  const dir = () => (typeof deps.getDataDir === 'function' ? deps.getDataDir() : getPersistentDataDir());
  const evaluate = typeof deps.evaluate === 'function' ? deps.evaluate : evaluatePublishRequest;
  const settingsOf = () => getAutomationSettings({ dataDir: dir() });
  const closed = () => {
    try {
      const mode = effectiveSwitchMode(SWITCH, { settings: settingsOf() });
      return mode === 'off' || mode === 'paused';
    } catch {
      return true;
    }
  };

  // 401 when the caller is neither staff nor a client. The switch answers 404 before a 403.
  async function admit(req, res) {
    const staff = await probe(developmentAuth, req);
    const asClient = !staff && await probe(clientAuth, req) && req.client?.role === 'client';
    if (!staff && !asClient) return fail(res, 401, 'unauthorized');
    if (closed()) return fail(res, 404, 'disabled');
    if (asClient) return fail(res, 403, 'forbidden');
    return req.developmentUser;
  }

  function staffClient(req, res) {
    const client = sales.getSalesClientById(text(req.params.id, 80));
    if (!client || !isWebsiteClient(client)) return fail(res, 404, 'not-found');
    const user = req.developmentUser;
    if (!isOwner(user) && !developmentItemVisible(user, client)) return fail(res, 404, 'not-found');
    if (!isOwner(user) && !canWorkDevelopmentClient(user, client)) return fail(res, 403, 'forbidden');
    return client;
  }

  function actorOf(user) {
    return text(user?.username || user?.accountKey || 'staff', 120);
  }

  function audit(entry) {
    appendDeliveryAudit({ kind: 'publish-request', ...entry }, { dataDir: dir() });
  }

  app.post('/api/admin/sales/:id/publish-request', (req, res) => {
    Promise.resolve(handle(req, res)).catch((error) => {
      console.error('[publish-request]', error?.message || error);
      if (!res.headersSent) fail(res, 500, 'error');
    });
  });

  async function handle(req, res) {
    const user = await admit(req, res);
    if (!user) return undefined;
    const client = staffClient(req, res);
    if (!client) return undefined;

    const settings = settingsOf();
    const mode = effectiveSwitchMode(SWITCH, { settings });
    const jobs = listJobs({ dataDir: dir(), fresh: true });
    const stored = client.delivery && typeof client.delivery === 'object' ? client.delivery : {};
    const paymentsLive = readPaymentsLive(client.id, { dataDir: dir() });
    const verdict = evaluate({
      client,
      settings,
      jobs,
      gate: stored.gate,
      approval: stored.events?.approval,
      paymentsLive,
      now: Date.now(),
    });
    const requested = text(bodyOf(req).target, 40).toLowerCase();
    const approvalMet = verdict.reasons?.approval?.met === true;
    // Staging needs the approval only, and only for a tier that needs staging; a staging request
    // never publishes to production. Production needs every gap closed.
    const wantsStaging = requested === 'staging';
    if (wantsStaging && verdict.reasons?.staging?.needed !== true) {
      audit({ clientId: client.id, code: 'staging-not-needed', target: 'staging', missing: [] });
      noStore(res);
      return res.status(409).json({ ok: false, code: 'staging-not-needed', target: 'staging' });
    }
    const enqueueStaging = wantsStaging && approvalMet;
    if (wantsStaging && !approvalMet) {
      const missing = verdict.missing.includes('approval') ? verdict.missing : ['approval', ...verdict.missing];
      audit({ clientId: client.id, code: 'missing', target: 'staging', missing });
      noStore(res);
      return res.status(409).json({ ok: false, code: 'missing', missing, reasons: verdict.reasons, target: 'staging' });
    }
    if (!verdict.ok && !enqueueStaging) {
      audit({ clientId: client.id, code: 'missing', target: verdict.target, missing: verdict.missing });
      noStore(res);
      return res.status(409).json({
        ok: false,
        code: 'missing',
        missing: verdict.missing,
        reasons: verdict.reasons,
        target: verdict.target,
      });
    }

    const target = enqueueStaging ? 'staging' : verdict.target;
    const live = paymentsLive?.live === true;
    const active = jobs.find((job) => job.salesClientId === client.id && job.kind === 'publish' && ACTIVE.has(job.status) && job.input?.target === target);
    if (active) {
      audit({ clientId: client.id, code: 'already-queued', target, missing: verdict.missing, jobId: active.id });
      noStore(res);
      return res.status(409).json({ code: 'already-queued', jobId: active.id });
    }
    if (mode !== 'auto') {
      noStore(res);
      return res.status(200).json({ ok: true, shadow: true, wouldEnqueue: { kind: 'publish', target } });
    }

    // The job queue still applies its own rule: delivery.loop has to be on, and this client in auto, or requestJob queues nothing.
    const cleared = verdict.ok || enqueueStaging;
    const outcome = requestJob(
      {
        kind: 'publish',
        input: publishJobInput({
          target,
          paymentsLive: live,
          previewHash: target === 'staging' ? currentPreviewHash(client) : '',
          ok: cleared,
        }),
        createdBy: `developer:${actorOf(user)}`,
      },
      { dataDir: dir(), client, sales, now: Date.now() },
    );
    if (outcome?.shadow) {
      audit({ clientId: client.id, code: 'loop-shadow', target, missing: verdict.missing });
      noStore(res);
      return res.status(200).json({ ok: true, shadow: true, reason: 'loop-shadow' });
    }
    if (outcome?.code === 'duplicate' && outcome.job?.id) {
      audit({ clientId: client.id, code: 'already-queued', target, missing: verdict.missing, jobId: outcome.job.id });
      noStore(res);
      return res.status(409).json({ code: 'already-queued', jobId: outcome.job.id });
    }
    // The queue's 404 disabled here means the delivery loop is off, not this switch.
    if (outcome?.code === 'disabled' && outcome?.mode === 'off') {
      audit({ clientId: client.id, code: 'loop-off', target, missing: verdict.missing });
      noStore(res);
      return res.status(409).json({ code: 'loop-off' });
    }
    if (!outcome?.ok || !outcome.job?.id) {
      const status = Number(outcome?.status) || 500;
      if (status === 409) audit({ clientId: client.id, code: outcome?.code || 'error', target, missing: verdict.missing });
      return fail(res, status, outcome?.code || 'not-queued');
    }
    audit({ clientId: client.id, code: 'enqueued', target, missing: verdict.missing, jobId: outcome.job.id });
    noStore(res);
    return res.status(202).json({ ok: true, jobId: outcome.job.id, target });
  }
}
