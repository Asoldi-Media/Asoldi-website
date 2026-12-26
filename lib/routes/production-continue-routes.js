// Production continue (Superadmin). Registered through lib/routes/optional-routes.js.
//
//   POST /api/admin/production-continue/:runId
//
// Asks the Website Maker to carry a finished preview run on through layout, CMS, development and
// SEO (Maker: POST /api/runs/<runId>/production-continue with { confirm: true, budgetCap }). It
// publishes nothing and sends the Maker nothing but the run id in the path and the budget cap.
// The checks run in this order and the first that fails answers:
//
//   401 / 403      the Superadmin token (adminAuth)
//   403 cross-origin   an Origin or Sec-Fetch-Site header says the page is not this hub's own
//   400 bad-run-id     the id is not a run id (a UUID)
//   423 safe-mode      safe mode is on: nothing leaves the hub
//   501 no-budget-cap  no budget cap is configured (PRODUCTION_CONTINUE_BUDGET_CAP_USD): nothing
//                      is sent
//   404 unknown-run    no client has this run linked
//   409 not-a-finished-preview   the stored run record is not a finished preview
//   (the budget cap check sits right after safe mode, so no cap means no call whatever the run
//   is)
//   501 not-available  no Maker address, or the Maker has no such route
//   502 maker-unreachable / maker-error
//   404 unknown-run    the Maker has no such run
//   409 <code>         the Maker refused, or answered without queueing anything
//   202 queued         the Maker queued the steps
//
// A second press while the first call is still in flight shares that call and gets its answer,
// marked alreadyRequested; nothing is sent twice. The module adds routes only: no timer, no
// request at start-up.
import { isRunIdShape, isFinishedPreview, productionContinueBudgetCap, MIN_BUDGET_CAP_USD, MAX_BUDGET_CAP_USD } from '../production-continue.js';
import { isSafeModeActive } from '../safe-mode.js';

export const DEFAULT_TIMEOUT_MS = 20000;
const MAKER_SILENT = 'Website Maker did not answer. Check the run before trying again.';
const MAKER_REFUSALS = new Set([409]);
const MAKER_ABSENT = new Set([404, 405, 501]);

function text(value, max = 200) {
  return String(value ?? '').trim().slice(0, max);
}

function codeOf(value, fallback) {
  const code = text(value, 60).toLowerCase();
  return /^[a-z0-9][a-z0-9-]*$/.test(code) ? code : fallback;
}

/**
 * True when the browser says Sec-Fetch-Site same-origin. Otherwise false when the browser says
 * the request comes from another site: Sec-Fetch-Site other than none, an Origin whose host is not
 * the host this request was sent to, or "null".
 * Callers that send no such header (scripts with the token) pass.
 */
export function sameOriginRequest(req) {
  const get = (name) => (typeof req.get === 'function' ? req.get(name) : req.headers?.[name]);
  const site = text(get('sec-fetch-site'), 30).toLowerCase();
  // Behind a dev proxy that rewrites Host the Origin and Host differ, but the browser still says
  // same-origin. Origin is compared to Host only when the browser sent no such header.
  if (site === 'same-origin') return true;
  if (site && site !== 'none') return false;
  const origin = text(get('origin'), 300);
  if (!origin) return true;
  try {
    return new URL(origin).host.toLowerCase() === text(get('host'), 300).toLowerCase();
  } catch {
    return false;
  }
}

// Marks a body that could not be read or parsed, so it is not mistaken for a clean empty answer.
const BODY_UNREADABLE = Symbol('body-unreadable');

function readJson(response) {
  return response.json().catch(() => BODY_UNREADABLE);
}

/**
 * @param {import('express').Express} app
 * @param {{
 *   adminAuth: Function,
 *   sales: { getSalesClients: () => object[] },
 *   makerBase?: () => string,
 *   makerHeaders?: () => Record<string, string>,
 *   makerHostBlocked?: (req: object) => boolean,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   budgetCap?: () => number | null,
 * }} deps
 */
export function register(app, deps = {}) {
  const { adminAuth, sales, makerBase = () => '', makerHeaders = () => ({}), makerHostBlocked = () => false, fetchImpl = null, timeoutMs = DEFAULT_TIMEOUT_MS, budgetCap = productionContinueBudgetCap } = deps;
  if (typeof adminAuth !== 'function' || !sales) throw new Error('production-continue-routes: missing deps');
  const inFlight = new Map();

  function linkedRecord(runId) {
    const clients = typeof sales.getSalesClients === 'function' ? sales.getSalesClients() : [];
    const client = clients.find((entry) => text(entry?.makerRun?.runId, 80) === runId);
    return client ? client.makerRun : null;
  }

  // One call to the Maker. Resolves to { status, body }; never throws.
  async function askMaker(runId, cap) {
    let response;
    try {
      const base = text(makerBase(), 300).replace(/\/+$/, '');
      if (!base) return { status: 501, body: { ok: false, code: 'not-available', message: 'Website Maker is not set up for production continue.' } };
      const doFetch = fetchImpl || globalThis.fetch;
      // A redirect is never followed, so the Maker key is not sent on to another address.
      response = await doFetch(`${base}/api/runs/${runId}/production-continue`, {
        method: 'POST',
        headers: { ...makerHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: true, budgetCap: cap }),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return { status: 502, body: { ok: false, code: 'maker-unreachable', message: MAKER_SILENT } };
    }
    const body = await readJson(response);
    const unreadable = body === BODY_UNREADABLE;
    const data = unreadable ? {} : body;
    const makerCode = codeOf(data?.code || data?.error, '');
    if (response.status === 404 && typeof data?.error === 'string' && data.error.trim()) {
      return { status: 404, body: { ok: false, code: 'unknown-run' } };
    }
    if (MAKER_ABSENT.has(response.status)) {
      return { status: 501, body: { ok: false, code: 'not-available', message: 'This Website Maker has no production continue.' } };
    }
    if (MAKER_REFUSALS.has(response.status)) {
      return { status: 409, body: { ok: false, code: makerCode || 'maker-refused' } };
    }
    if (response.status === 200 || response.status === 202) {
      // A body that could not be read says nothing about whether work was queued: the Maker may
      // still be going, so this is answered like a Maker that did not answer.
      if (unreadable) {
        return { status: 502, body: { ok: false, code: 'maker-unreachable', message: MAKER_SILENT } };
      }
      // Only a Maker that says it queued work is reported as queued.
      if (data?.ok === false || data?.enqueued !== true) {
        return { status: 409, body: { ok: false, code: makerCode || 'not-enqueued' } };
      }
      return { status: 202, body: { ok: true, code: 'queued', runId } };
    }
    return { status: 502, body: { ok: false, code: 'maker-error', message: `Website Maker answered ${response.status}.` } };
  }

  app.post('/api/admin/production-continue/:runId', adminAuth, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      if (!sameOriginRequest(req)) return res.status(403).json({ ok: false, code: 'cross-origin' });
      const runId = text(req.params.runId, 80);
      if (!isRunIdShape(runId)) return res.status(400).json({ ok: false, code: 'bad-run-id' });
      if (isSafeModeActive()) return res.status(423).json({ ok: false, code: 'safe-mode', message: 'Safe mode is on. Nothing was sent to Website Maker.' });
      const cap = budgetCap();
      if (!(typeof cap === 'number' && Number.isFinite(cap) && cap >= MIN_BUDGET_CAP_USD && cap <= MAX_BUDGET_CAP_USD)) {
        return res.status(501).json({ ok: false, code: 'no-budget-cap', message: 'No budget cap is set for production continue. Nothing was sent to Website Maker.' });
      }
      const record = linkedRecord(runId);
      if (!record) return res.status(404).json({ ok: false, code: 'unknown-run' });
      if (!isFinishedPreview(record)) return res.status(409).json({ ok: false, code: 'not-a-finished-preview' });
      if (makerHostBlocked(req)) return res.status(502).json({ ok: false, code: 'maker-unreachable', message: 'Website Maker cannot be reached from this host.' });

      const pending = inFlight.get(runId);
      if (pending) {
        const again = await pending;
        return res.status(again.status).json({ ...again.body, alreadyRequested: true });
      }
      const call = askMaker(runId, cap);
      inFlight.set(runId, call);
      try {
        const outcome = await call;
        return res.status(outcome.status).json(outcome.body);
      } finally {
        inFlight.delete(runId);
      }
    } catch (error) {
      return res.status(500).json({ ok: false, code: 'error', message: 'Production continue failed.' });
    }
  });
}
