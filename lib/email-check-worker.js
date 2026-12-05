/**
 * The mail checks of one request, as one job: the claims check, the hiding model, the link and image
 * checks and the unsubscribe checks, on one scan of the mail. The hub runs a job in a worker thread
 * (lib/email-check-pool.js), so a mail that is slow to check never blocks the event loop; the pool
 * kills a job that runs past its deadline. runCheckJob also runs in the calling thread when no worker
 * can be started.
 *
 * A job is plain data and so is its answer:
 *   { op: 'relay', site, emailSite, settings, kind, subject, html, text, brand, sender, budgetMs }
 *     → { failure: { status, body } } | { bodyEnd }
 *   { op: 'lint', ...the same } → { claims } (claims refused) | { claims, links }
 *   { op: 'links', site, emailSite, settings, html } → { bad: { host, reason } | null }
 * Every answer also carries tooComplex (the CPU budget ran out) and ms (the job's time). While the
 * job runs it reports a stage: { links: true, bodyEnd } once the link and image checks passed, so a
 * killed relay job of a kind other than marketing still gets its footer (and the right place for it),
 * and { footer: true } while the footer is judged, so a job killed there is refused.
 * budgetTick stays the cooperative early exit for the claims check and the unsubscribe checks
 * (withCheckBudget, budgetMs); the pool's kill is the guarantee for the whole job.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { lintEmailClaims } from './email-claims.js';
import {
  CheckBudgetExceeded,
  checkLinks,
  failedAnswer,
  footerIndex,
  FOOTER_PROBE_HREF,
  footerProbeHtml,
  scanMarkup,
  stoppedAnswer,
  unsubscribeLinkVisible,
  withCheckBudget,
  withFooterHtml,
} from './email-relay.js';

function refused(status, code, extra = {}) {
  return { failure: { status, body: { ok: false, code, ...extra } } };
}

function linkFailure(verdicts) {
  const badMarkup = verdicts.find((v) => v.reason === 'markup');
  if (badMarkup) return refused(422, 'link_not_allowed', { host: '', reason: 'markup', tag: badMarkup.tag });
  const badImage = verdicts.find((v) => v.kind === 'image' && !v.ok);
  if (badImage) return refused(422, 'image_not_allowed', { host: badImage.host, reason: badImage.reason });
  const badLink = verdicts.find((v) => v.kind === 'link' && !v.ok);
  if (badLink) return refused(422, 'link_not_allowed', { host: badLink.host, reason: badLink.reason });
  return null;
}

function lintInput(job) {
  return { subject: job.subject, html: job.html, text: job.text, kind: job.kind, brand: job.brand, sender: job.sender, shop: job.site };
}

/**
 * One job (see above). `onStage(stage)` hears the stages as they pass. Synchronous; throws only on a
 * bug (the pool then answers as for a kill).
 */
export function runCheckJob(job, onStage = () => {}) {
  const started = performance.now();
  const budgetMs = Number.isFinite(job.budgetMs) ? job.budgetMs : Infinity;
  const budgetEnd = started + budgetMs;
  const html = typeof job.html === 'string' ? job.html : '';
  const text = typeof job.text === 'string' ? job.text : '';
  let scanned = null;
  const scan = () => scanned || (scanned = scanMarkup(html));
  const stages = {};
  const stage = (update) => {
    Object.assign(stages, update);
    onStage(update);
  };
  const done = (answer, tooComplex = false) => ({ ...answer, tooComplex, ms: performance.now() - started });
  const budgeted = (fn) => withCheckBudget(budgetEnd, fn);
  try {
    if (job.op === 'links') {
      const verdicts = checkLinks(html, job.site, { emailSite: job.emailSite, settings: job.settings, scanned: scan() });
      const bad = verdicts.find((verdict) => !verdict.ok && verdict.tag !== 'loose');
      return done({ bad: bad ? { host: bad.host || '', reason: bad.reason || '' } : null });
    }
    // 12. The claims check (welcome, double-opt-in and test return ok without reading the body).
    const claims = lintEmailClaims(lintInput(job), job.emailSite, { budgetEnd, scan });
    if (claims.markup === 'too_complex') return done(stoppedAnswer(job, stages), true);
    if (!claims.ok) {
      if (job.op === 'lint') return done({ claims });
      return done(refused(422, 'regulated_claims', { terms: claims.terms, ...(claims.reason ? { reason: claims.reason } : {}), ...(claims.markup ? { markup: claims.markup } : {}) }));
    }
    // 13, 14 on the same scan (outside the CPU budget, as before: only the pool's deadline stops them).
    const verdicts = checkLinks(html, job.site, { emailSite: job.emailSite, settings: job.settings, text, scanned: scan() });
    if (job.op === 'lint') {
      const links = verdicts.slice(0, 500).map((v) => ({ href: v.url || '', kind: v.kind, ok: v.ok === true, host: v.host || '', reason: v.reason || '', tag: v.tag || '' }));
      return done({ claims, links });
    }
    const failure = linkFailure(verdicts);
    if (failure) return done(failure);
    stage({ links: true, bodyEnd: html ? footerIndex(scan()) : -1 });
    // Every mail with an HTML part gets the relay's footer, whatever unsubscribe link of its own it
    // has. The footer must itself be seen: markup left open before </body> (a hidden, tiny, clipped,
    // moved or masked element, an Outlook hide window, a <template>) would swallow it, so such a mail
    // is refused. The footer's style pins everything else (see FOOTER_STYLE in lib/email-relay.js).
    if (html) {
      stage({ footer: true });
      // (The footer's own visibility is judged by the hiding model alone: for a non-marketing kind with
      // markup the model does not cover, the footer is added rather than the mail refused. Its probe
      // link has an href of its own, so a link of the mail's own never stands in for it.)
      const probe = withFooterHtml(html, footerProbeHtml({ kind: job.kind, sender: job.sender, href: FOOTER_PROBE_HREF }), { at: stages.bodyEnd });
      const footerShown = budgeted(() => unsubscribeLinkVisible(probe, { allowUnsupported: true, model: scan().model, href: FOOTER_PROBE_HREF }));
      if (!footerShown) return done(refused(422, 'unsubscribe_hidden'));
    }
    return done({ bodyEnd: stages.bodyEnd });
  } catch (error) {
    // Any other error refuses the mail, whatever its kind: a check that did not finish proves nothing.
    if (!(error instanceof CheckBudgetExceeded)) return done(failedAnswer(job));
    return done(stoppedAnswer(job, stages), true);
  }
}

// In a worker thread started by the pool: answer each job, one at a time.
if (parentPort && workerData && workerData.emailCheckWorker === true) {
  parentPort.on('message', (message) => {
    const id = message?.id;
    try {
      const result = runCheckJob(message.job, (update) => parentPort.postMessage({ id, stage: update }));
      parentPort.postMessage({ id, result });
    } catch (error) {
      parentPort.postMessage({ id, error: error?.code || 'error' });
    }
  });
  // Warm the claims data and the scanner before the first job's deadline starts.
  try {
    runCheckJob({ op: 'relay', kind: 'campaign', subject: 'Hei', html: '<html><body><p>Hei</p></body></html>', text: 'Hei', site: { domain: 'shop.example.com' }, emailSite: { regulatedClaims: true }, settings: null, budgetMs: 5000 });
  } catch {
    // (A failed warm-up shows up on the first job.)
  }
  parentPort.postMessage({ ready: true });
}
