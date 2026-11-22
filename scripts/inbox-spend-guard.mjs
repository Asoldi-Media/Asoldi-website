// The testing-spend guard of the damian@ dry run and backfill (owner decision 2026-11-16: aim 50 USD, never
// over 100 USD for a wave). It lives in the script that drives the calls, not in packages/suite and not in
// an env variable of the hub. Before each classification call the script asks the guard; a call whose maximum
// cost would pass the line cap (3 USD for this track) or the cap file's limit is refused BEFORE it is sent.
//
// The cap file (path from an argument, kept outside every repo): {"limit_usd": n, "ceiling_usd": 100, "ledger_path": "<file>"}.
// The ledger is a JSONL file of measured rows {at, run, usd}; the total is always read from it, never estimated.
// The guard fails closed: a missing or unreadable cap file, a limit above 100 or below 0, a ceiling other than 100,
// or a ledger that cannot be read refuses every call.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';

export const CEILING_USD = 100;
export const LINE_CAP_USD = 3;

export class SpendRefused extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'SpendRefused';
    this.code = code;
  }
}

export function loadCap(capPath) {
  if (!capPath || !existsSync(capPath)) throw new SpendRefused('cap-file-missing');
  let raw;
  try {
    raw = JSON.parse(readFileSync(capPath, 'utf8'));
  } catch {
    throw new SpendRefused('cap-file-unreadable');
  }
  const limit = Number(raw?.limit_usd);
  const ceiling = Number(raw?.ceiling_usd);
  if (!Number.isFinite(limit) || limit < 0) throw new SpendRefused('cap-limit-invalid');
  if (ceiling !== CEILING_USD) throw new SpendRefused('cap-ceiling-invalid');
  if (limit > CEILING_USD) throw new SpendRefused('cap-limit-above-ceiling');
  const ledgerPath = String(raw?.ledger_path || '');
  if (!ledgerPath) throw new SpendRefused('ledger-path-missing');
  return { limit, ceiling, ledgerPath };
}

/** The measured cumulative total and the number of rows read. A bad row, or no ledger file, refuses. */
export function readLedger(ledgerPath) {
  if (!existsSync(ledgerPath)) throw new SpendRefused('ledger-unreadable');
  let text;
  try {
    text = readFileSync(ledgerPath, 'utf8');
  } catch {
    throw new SpendRefused('ledger-unreadable');
  }
  let total = 0;
  let rows = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      throw new SpendRefused('ledger-unreadable');
    }
    const usd = Number(row?.usd);
    if (!Number.isFinite(usd) || usd < 0) throw new SpendRefused('ledger-unreadable');
    total += usd;
    rows += 1;
  }
  return { total, rows };
}

/**
 * @param {{capPath:string, lineCapUsd?:number, run?:string, now?:()=>Date}} options
 * check(maxCostUsd) throws SpendRefused before a call; record(usd) appends the measured cost after it.
 */
export function createSpendGuard({ capPath, lineCapUsd = LINE_CAP_USD, run = 'inbox-damian', now = () => new Date() } = {}) {
  const cap = loadCap(capPath);
  const lineCap = Math.min(Number(lineCapUsd) || 0, cap.limit);
  let lineSpent = 0;
  let refused = 0;
  return {
    cap,
    lineCap,
    check(maxCostUsd) {
      const max = Number(maxCostUsd);
      if (!Number.isFinite(max) || max < 0) {
        refused += 1;
        throw new SpendRefused('cost-invalid');
      }
      const { total } = readLedger(cap.ledgerPath);
      if (lineSpent + max > lineCap) {
        refused += 1;
        throw new SpendRefused('line-cap');
      }
      if (total + max > cap.limit) {
        refused += 1;
        throw new SpendRefused('limit');
      }
      return { total, lineSpent, remaining: Math.min(lineCap - lineSpent, cap.limit - total) };
    },
    record(usd) {
      const value = Number(usd);
      if (!Number.isFinite(value) || value < 0) throw new SpendRefused('cost-invalid');
      appendFileSync(cap.ledgerPath, `${JSON.stringify({ at: now().toISOString(), run, usd: value })}\n`);
      lineSpent += value;
    },
    report() {
      const { total, rows } = readLedger(cap.ledgerPath);
      return { run, lineSpentUsd: lineSpent, cumulativeUsd: total, ledgerRowsRead: rows, refused, lineCapUsd: lineCap, limitUsd: cap.limit };
    },
  };
}
