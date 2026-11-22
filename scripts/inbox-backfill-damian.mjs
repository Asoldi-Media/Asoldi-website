#!/usr/bin/env node
// Scoped backfill of the damian@ mailbox. Classify and file only: the flow it runs has no reply path and
// no calendar writer. Dry run by default: nothing is written and the counts are printed. --apply is refused
// unless the owner-present flag file named by --owner-flag exists. Real mail goes to Claude only (dataClass
// personal); every classification call passes the testing-spend guard first (scripts/inbox-spend-guard.mjs).
//
//   node scripts/inbox-backfill-damian.mjs --cap <cap file> [--owner-flag <file> --apply] [--days 14] [--max 40]
import { existsSync } from 'node:fs';
import { runDamianMailbox } from '../lib/inbox-bot/damian-flow.js';
import { DAMIAN_MAILBOX } from '../lib/inbox-bot/mailbox-config.js';
import { createSpendGuard } from './inbox-spend-guard.mjs';

/** The worst-case cost of one classification call: the token ceiling at the route price. */
export const MAX_CALL_USD = 0.02;

/**
 * @returns {Promise<object>} counts only: {listed, filed, skipped, needsReview, errors, unprocessed, apply, spend}
 */
export async function runDamianBackfill({
  apply = false,
  ownerFlagPath = '',
  settings,
  clients = [],
  now = new Date(),
  deps = {},
  guard,
  maxCallUsd = MAX_CALL_USD,
} = {}) {
  if (!guard) throw new Error('A spend guard is required.');
  if (apply && !(ownerFlagPath && existsSync(ownerFlagPath))) {
    return { refused: true, reason: 'owner-not-present', apply: true, listed: 0, filed: 0, skipped: 0, needsReview: 0, errors: 0, unprocessed: 0 };
  }
  const seen = new Set();
  const flow = {
    ...deps,
    // The backfill reads existing mail, so the first-run baseline never swallows it.
    getBaseline: () => 'backfill',
    setBaseline: () => {},
    isProcessed: (mailbox, id) => seen.has(id) || (apply ? deps.isProcessed(mailbox, id) : false),
    markProcessed: (mailbox, id) => {
      seen.add(id);
      if (apply) deps.markProcessed(mailbox, id);
    },
    appendItem: (item) => (apply ? deps.appendItem(item) : undefined),
    writeLog: (rows) => (apply && deps.writeLog ? deps.writeLog(rows) : undefined),
    categorize: async (input) => {
      guard.check(maxCallUsd);
      const result = await deps.categorize(input);
      guard.record(Number.isFinite(Number(result?.usd)) ? Number(result.usd) : maxCallUsd);
      return result;
    },
  };
  const result = await runDamianMailbox({
    mailbox: DAMIAN_MAILBOX,
    settings,
    clients,
    now,
    deps: flow,
  });
  const processed = result.skippedMail + result.filed + result.needsReview + (result.errors || 0);
  return {
    refused: false,
    apply: Boolean(apply),
    reason: result.reason || result.stopped || '',
    listed: result.listed,
    filed: result.filed,
    skipped: result.skippedMail,
    needsReview: result.needsReview,
    errors: result.errors || 0,
    unprocessed: Math.max(0, result.listed - processed),
    bodyFetches: result.bodyFetches,
    spend: guard.report(),
  };
}

function arg(name) {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] || '' : '';
}

async function main() {
  const guard = createSpendGuard({ capPath: arg('--cap') });
  const { listEnvelopes } = await import('../lib/inbox-bot/damian-tick.js');
  const { getAutomationSettings } = await import('../data/automation-settings.js');
  const sales = await import('../data/sales.js');
  const store = await import('../lib/inbox-bot/store.js');
  const { categorizeEmail } = await import('../lib/inbox-bot/categorize.js');
  const settings = getAutomationSettings();
  // The suite's IMAP module has no per-UID body fetch yet; without one the real run refuses (see the runbook).
  const fetchBody = async () => {
    const error = new Error('body fetch by UID is not available');
    error.code = 'body-fetch-unavailable';
    throw error;
  };
  const out = await runDamianBackfill({
    apply: process.argv.includes('--apply'),
    ownerFlagPath: arg('--owner-flag'),
    settings: { ...settings, inbox: { ...settings.inbox, mailboxes: [...new Set([...(settings.inbox?.mailboxes || []), DAMIAN_MAILBOX])] } },
    clients: sales.getSalesClients(),
    guard,
    deps: {
      listEnvelopes: (mailbox) => listEnvelopes(mailbox),
      fetchBody,
      categorize: (input) => categorizeEmail(input),
      appendItem: store.appendInboxItem,
      isProcessed: store.isProcessed,
      markProcessed: store.markProcessed,
    },
  });
  console.log(JSON.stringify(out));
  process.exit(out.refused ? 2 : 0);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((error) => {
    console.error(`backfill refused: ${error?.code || error?.message || 'error'}`);
    process.exit(2);
  });
}
