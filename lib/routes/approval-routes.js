// Client approval routes. The clientApproval switch is checked first: while it is off or paused every
// route answers 404 {code:'disabled'} and writes nothing.
//
// Client (client token; the client is the one linked to the token's account):
//   GET  /api/client/website/approval          { previewHash, approved, stale }
//   POST /api/client/website/approve           { previewHash } 409 when it is not the preview now current
// Developers (developmentAuth; the client must be visible, and workable for a change):
//   POST /api/admin/sales/:id/preview-ready    announces the pushed preview (409 with the missing condition)
//   POST /api/admin/sales/:id/approval         { quote, by?, previewHash? } a spoken approval, or
//                                              { confirmProposed:true } the approval an iteration proposed
//   POST /api/admin/sales/:id/dev-accept       { sessionId } queues the accept job for a session in review
//   POST /api/admin/sales/:id/continue         queues the continue job
// Maker push: the preview push the Maker makes is recorded as makerRun.previewPush (time, hash of the zip)
// while the switch is on in auto; the push route itself is unchanged.
import { createHash } from 'node:crypto';
import { getPersistentDataDir } from '../../data/storage-path.js';
import { hostReportsRun } from '../maker-host-meta.js';
import { listMakerHosts } from '../../data/maker-hosts.js';
import { unsubscribeRateKey } from '../asoldi-unsubscribe.js';
import { canWorkDevelopmentClient, developmentItemVisible } from '../developer-assignment.js';
import { requestJob, listJobs } from '../delivery-jobs.js';
import { normalizeDelivery } from '../delivery-state.js';
import { appendDeliveryAudit } from '../delivery-audit.js';
import { approvalModeFor, clientApprovedAt, markPreviewReady, previewHashOf, recordApproval } from '../delivery-approval.js';

export const MAKER_PREVIEW_PUSH_PATH = '/api/admin/sales/maker-preview-push';
const SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{2,79}$/;

function text(value, max = 200) {
  return String(value ?? '').trim().slice(0, max);
}

function bodyOf(req) {
  return req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
}

function fail(res, status, code, extra = {}) {
  res.set('Cache-Control', 'no-store');
  return res.status(status).json({ ok: false, code, ...extra });
}

function isWebsiteClient(client) {
  const product = text(client?.product, 40).toLowerCase();
  return !product || product === 'asoldi';
}

function clientAddress(req) {
  return text(String(unsubscribeRateKey(req) || '').replace(/^::ffff:/, ''), 64);
}

function header(req, name) {
  const value = typeof req.get === 'function' ? req.get(name) : req.headers?.[name.toLowerCase()];
  return text(value, 300);
}

/**
 * @param {import('express').Express} app
 * @param {{ developmentAuth: Function, clientAuth: Function, sales: object, getDataDir?: Function }} deps
 */
export function register(app, deps = {}) {
  const { developmentAuth, clientAuth, sales } = deps;
  if (typeof developmentAuth !== 'function' || typeof clientAuth !== 'function' || typeof sales?.getSalesClientById !== 'function') {
    throw new Error('approval-routes: developmentAuth, clientAuth and sales are required');
  }
  const dir = () => (typeof deps.getDataDir === 'function' ? deps.getDataDir() : getPersistentDataDir());
  const mode = () => approvalModeFor({ dataDir: dir() });
  const jobsOf = (clientId) => listJobs({ dataDir: dir(), clientId });

  const requireSwitch = (_req, res, next) => (mode() === 'off' ? fail(res, 404, 'disabled') : next());

  // ------------------------------------------------------------ the Maker's preview push

  // Runs ahead of the push route (registered later in server.js) and only watches its answer.
  app.post(MAKER_PREVIEW_PUSH_PATH, (req, res, next) => {
    if (mode() !== 'auto') return next();
    const json = res.json.bind(res);
    res.json = (payload) => {
      try {
        if (res.statusCode < 400 && payload?.ok === true && payload.client?.id) {
          const body = Buffer.isBuffer(req.body) ? req.body : null;
          const client = sales.getSalesClientById(payload.client.id);
          const now = Date.now();
          sales.setSalesMakerRunOwned(payload.client.id, {
            previewPush: {
              at: new Date(now).toISOString(),
              sha256: body && body.length ? createHash('sha256').update(body).digest('hex') : '',
              sourceStep: text(payload.sourceStep || header(req, 'x-export-step'), 20),
              runId: text(header(req, 'x-run-id') || req.query?.runId || client?.makerRun?.runId, 80),
              sessionId: text(header(req, 'x-session-id') || client?.makerRun?.dev?.sessionId, 80),
            },
          });
          sales.syncSalesDeliveryStage(payload.client.id, { by: 'maker', reason: 'preview-push', now, jobs: jobsOf(payload.client.id) });
        }
      } catch (error) {
        console.error('[approval] preview push record failed', error?.message || error);
      }
      return json(payload);
    };
    return next();
  });

  // ------------------------------------------------------------ the client

  // The client linked to the token's account, or an answer: 403 for an account with no linked website
  // client and for a body that names another client.
  function clientFor(req, res) {
    const userId = text(req.client?.userId, 80);
    const named = text(bodyOf(req).salesClientId || req.query?.salesClientId, 80);
    const mine = userId
      ? sales.getSalesClients().filter((row) => text(row.portalUserId, 80) === userId && isWebsiteClient(row))
      : [];
    if (!mine.length) return fail(res, 403, 'forbidden'), null;
    if (named) {
      const hit = mine.find((row) => row.id === named);
      if (!hit) return fail(res, 403, 'forbidden'), null;
      return hit;
    }
    if (mine.length > 1) return fail(res, 409, 'client-required'), null;
    return mine[0];
  }

  app.get('/api/client/website/approval', requireSwitch, clientAuth, (req, res) => {
    const client = clientFor(req, res);
    if (!client) return undefined;
    const events = normalizeDelivery(client.delivery).events;
    const previewHash = previewHashOf(client);
    res.set('Cache-Control', 'no-store');
    return res.json({
      ok: true,
      previewHash,
      approved: Boolean(clientApprovedAt(client)),
      stale: Boolean(events.approval.at && events.approval.previewHash !== previewHash),
    });
  });

  app.post('/api/client/website/approve', requireSwitch, clientAuth, (req, res) => {
    const client = clientFor(req, res);
    if (!client) return undefined;
    const outcome = recordApproval(client, {
      previewHash: bodyOf(req).previewHash,
      source: 'portal',
      by: text(req.client?.username || req.client?.email || req.client?.userId, 120),
      ip: clientAddress(req),
      userAgent: header(req, 'user-agent'),
    }, { sales, dataDir: dir(), mode: mode(), jobsOf });
    res.set('Cache-Control', 'no-store');
    if (!outcome.ok) return res.status(outcome.status).json({ ok: false, code: outcome.code });
    return res.status(outcome.status).json({
      ok: true,
      idempotent: outcome.idempotent === true,
      approvedAt: outcome.record?.at || '',
    });
  });

  // ------------------------------------------------------------ developers

  function actorOf(req) {
    const user = req.developmentUser || {};
    return text(user.username || user.email || user.accountKey || 'staff', 120);
  }

  // The client of :id when the caller may see (and for a change, work on) it; else answers and returns null.
  function staffClient(req, res, { work = true } = {}) {
    if (!req.developmentUser) return fail(res, 401, 'unauthorized'), null;
    const client = sales.getSalesClientById(text(req.params.id, 80));
    if (!client || !isWebsiteClient(client)) return fail(res, 404, 'not-found'), null;
    const user = req.developmentUser;
    const admin = user.isAdmin || text(user.role).toLowerCase() === 'admin';
    if (!admin && !developmentItemVisible(user, client)) return fail(res, 404, 'not-found'), null;
    if (!admin && work && !canWorkDevelopmentClient(user, client)) return fail(res, 403, 'forbidden'), null;
    return client;
  }

  app.post('/api/admin/sales/:id/preview-ready', developmentAuth, requireSwitch, (req, res) => {
    const client = staffClient(req, res);
    if (!client) return undefined;
    const outcome = markPreviewReady(client, {
      sales,
      by: actorOf(req),
      variant: text(bodyOf(req).variant, 20),
      jobs: jobsOf(client.id),
      mode: mode(),
    });
    res.set('Cache-Control', 'no-store');
    if (!outcome.ok) return res.status(outcome.status).json({ ok: false, code: outcome.code });
    return res.status(outcome.status).json({ ok: true, ...(outcome.shadow ? { shadow: true } : {}), previewHash: outcome.previewHash || outcome.previewReady?.previewHash || '' });
  });

  app.post('/api/admin/sales/:id/approval', developmentAuth, requireSwitch, (req, res) => {
    const client = staffClient(req, res);
    if (!client) return undefined;
    const body = bodyOf(req);
    const proposed = normalizeDelivery(client.delivery).events.approvalProposed;
    const confirming = body.confirmProposed === true;
    if (confirming && !proposed?.at) return fail(res, 409, 'nothing-proposed');
    const outcome = recordApproval(client, {
      previewHash: text(body.previewHash, 128) || previewHashOf(client),
      source: confirming ? 'iteration-signal' : 'verbal',
      quote: confirming ? text(body.quote, 400) || proposed.quote : body.quote,
      by: text(body.by, 120) || actorOf(req),
      recordedBy: actorOf(req),
    }, { sales, dataDir: dir(), mode: mode(), jobsOf });
    res.set('Cache-Control', 'no-store');
    if (!outcome.ok) return res.status(outcome.status).json({ ok: false, code: outcome.code });
    return res.status(outcome.status).json({ ok: true, idempotent: outcome.idempotent === true, applied: outcome.applied === true });
  });

  // The job routes: the Maker host must report the handler, or the job would wait for ever.
  function handlerReported(kind, client) {
    const runId = String(client?.makerRun?.runId || '');
    return listMakerHosts({ dataDir: dir() }).some((host) => (runId && hostReportsRun(host, runId))
      && Array.isArray(host?.capabilities?.handlers) && host.capabilities.handlers.includes(kind));
  }

  function enqueue(req, res, client, kind, input) {
    if (!handlerReported(kind, client)) return fail(res, 409, 'no-handler');
    if (mode() !== 'auto') {
      appendDeliveryAudit({ kind: 'loop-shadow', step: 'enqueue', clientId: client.id, by: actorOf(req), reason: `would enqueue ${kind}`, jobKind: kind }, { dataDir: dir() });
      res.set('Cache-Control', 'no-store');
      return res.status(202).json({ ok: true, shadow: true });
    }
    const outcome = requestJob(
      { kind, input, createdBy: `developer:${actorOf(req)}` },
      { dataDir: dir(), client, hosts: listMakerHosts({ dataDir: dir() }), sales },
    );
    res.set('Cache-Control', 'no-store');
    const status = Number(outcome.status) || 500;
    if (status >= 400) return res.status(status).json({ ok: false, code: outcome.code || 'error' });
    return res.status(status).json({ ok: true, ...(outcome.shadow ? { shadow: true } : {}), job: outcome.job ? { id: outcome.job.id, kind: outcome.job.kind, status: outcome.job.status } : null });
  }

  app.post('/api/admin/sales/:id/dev-accept', developmentAuth, requireSwitch, (req, res) => {
    const client = staffClient(req, res);
    if (!client) return undefined;
    const sessionId = text(bodyOf(req).sessionId, 80);
    if (!SESSION_RE.test(sessionId)) return fail(res, 400, 'bad-session');
    const dev = client.makerRun?.dev || {};
    // Only the session the client's own report names, and only while it is in review.
    if (text(dev.sessionId, 80) !== sessionId) return fail(res, 403, 'other-session');
    if (text(dev.status, 40) !== 'review') return fail(res, 409, 'not-in-review');
    return enqueue(req, res, client, 'dev_accept', { sessionId });
  });

  app.post('/api/admin/sales/:id/continue', developmentAuth, requireSwitch, (req, res) => {
    const client = staffClient(req, res);
    if (!client) return undefined;
    return enqueue(req, res, client, 'continue', {});
  });
}
