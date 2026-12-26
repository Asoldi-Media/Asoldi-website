// "Production continue": the hub asks the Website Maker to carry a finished preview run on through
// the rest of the pipeline (layout, CMS, development, SEO). The Maker queues the steps; it does not
// publish. This file holds what the route (lib/routes/production-continue-routes.js) and the run
// page button share: the run id shape and the judgement of a finished preview from the run record
// the hub stores for a client.
import { pipelineStatusFromMakerRun } from './developer-card.js';

/** The Maker's run ids are UUIDs. Anything else never reaches the Maker. */
export const RUN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isRunIdShape(value) {
  return typeof value === 'string' && RUN_ID_PATTERN.test(value);
}

/**
 * True when the stored run record is a finished preview: Step 1, Step 1.5 and the text and media
 * substeps of Step 2 are done (a ready text substep already means Step 2 has started), and nothing past the preview has run
 * (no CTA and price binding, CMS, SEO or custom site). The Maker repeats this check and also
 * refuses a run that went live, so a stale record cannot start a production run by itself.
 */
export function isFinishedPreview(makerRun) {
  const run = makerRun && typeof makerRun === 'object' ? makerRun : null;
  if (!run || !isRunIdShape(String(run.runId || ''))) return false;
  const status = pipelineStatusFromMakerRun(run);
  const done = status.step1Ready && status.step15Ready && status.generateTextReady && status.injectMediaReady;
  if (!done) return false;
  return !(status.bindCtaDataReady || status.cmsReady || status.seoReady || status.customSiteExists);
}

/** A cap below this is not a usable cap, so the hub treats anything smaller as not configured. */
export const MIN_BUDGET_CAP_USD = 0.000001;

/** A cap above this is treated as a typo, not a cap, so the hub treats anything larger as not configured. */
export const MAX_BUDGET_CAP_USD = 1000;

/**
 * The budget cap for a production continue, in US dollars, read from
 * PRODUCTION_CONTINUE_BUDGET_CAP_USD. It is the run's lifetime AI spend, not a per-continue limit:
 * the Maker checks it before each step against everything the run has spent so far. There is no
 * default: a plain decimal from 0.000001 up to 1000 (digits with an optional fraction, spaces around
 * it allowed) is a cap, anything else (unset, empty, 0, below 0.000001, above 1000, negative, hex,
 * exponent, sign, trailing text) means no cap is configured, and the hub route then sends nothing.
 */
export function productionContinueBudgetCap(env = process.env) {
  const raw = env?.PRODUCTION_CONTINUE_BUDGET_CAP_USD;
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= MIN_BUDGET_CAP_USD && raw <= MAX_BUDGET_CAP_USD ? raw : null;
  if (typeof raw !== 'string') return null;
  // Money setting: a plain decimal only. No hex, binary, exponent, sign or trailing text.
  const trimmed = raw.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) && value >= MIN_BUDGET_CAP_USD && value <= MAX_BUDGET_CAP_USD ? value : null;
}
