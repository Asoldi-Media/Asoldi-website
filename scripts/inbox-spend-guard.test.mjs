import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SpendRefused, createSpendGuard, loadCap, readLedger } from './inbox-spend-guard.mjs';

const dir = mkdtempSync(join(tmpdir(), 'asoldi-spend-guard-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

function files(name, { limit = 50, ceiling = 100, ledgerRows = ['{"at":"2026-11-21T00:00:00Z","run":"x","usd":1.5}'], noLedger = false } = {}) {
  const ledger = join(dir, `${name}-ledger.jsonl`);
  if (!noLedger) writeFileSync(ledger, ledgerRows.length ? `${ledgerRows.join('\n')}\n` : '');
  const cap = join(dir, `${name}-cap.json`);
  writeFileSync(cap, JSON.stringify({ limit_usd: limit, ceiling_usd: ceiling, ledger_path: ledger }));
  return { cap, ledger };
}
const code = (fn) => { try { fn(); } catch (error) { return error instanceof SpendRefused ? error.code : `other:${error.message}`; } return ''; };

test('a call inside the line cap is allowed, measured and recorded; the report counts ledger rows read > 0', () => {
  const { cap, ledger } = files('ok');
  const guard = createSpendGuard({ capPath: cap });
  assert.equal(guard.check(0.5).total, 1.5);
  guard.record(0.4);
  const report = guard.report();
  assert.equal(report.lineSpentUsd, 0.4);
  assert.equal(report.cumulativeUsd, 1.9);
  assert.equal(report.ledgerRowsRead, 2);
  assert.equal(readFileSync(ledger, 'utf8').trim().split('\n').length, 2);
});

test('negative control: a planted over-cap call is refused before it is sent and the ledger total does not move', () => {
  const { cap, ledger } = files('line');
  const guard = createSpendGuard({ capPath: cap, lineCapUsd: 3 });
  guard.record(2.9);
  const before = readLedger(ledger);
  assert.equal(code(() => guard.check(0.2)), 'line-cap');
  assert.deepEqual(readLedger(ledger), before);
  assert.equal(guard.report().refused, 1);
});

test('the file limit counts the cumulative ledger of every run, not only this one', () => {
  const { cap } = files('limit', { limit: 2, ledgerRows: ['{"at":"a","run":"other","usd":1.9}'] });
  const guard = createSpendGuard({ capPath: cap, lineCapUsd: 3 });
  assert.equal(code(() => guard.check(0.2)), 'limit');
  assert.doesNotThrow(() => guard.check(0.05));
});

test('it fails closed: no cap file, an unreadable one, a limit above 100, a ceiling other than 100, an unreadable ledger', () => {
  assert.equal(code(() => loadCap(join(dir, 'nope.json'))), 'cap-file-missing');
  const bad = join(dir, 'bad.json');
  writeFileSync(bad, '{not json');
  assert.equal(code(() => loadCap(bad)), 'cap-file-unreadable');
  assert.equal(code(() => createSpendGuard({ capPath: files('hi', { limit: 150 }).cap })), 'cap-limit-above-ceiling');
  assert.equal(code(() => createSpendGuard({ capPath: files('ce', { ceiling: 200 }).cap })), 'cap-ceiling-invalid');
  assert.equal(code(() => createSpendGuard({ capPath: files('neg', { limit: -1 }).cap })), 'cap-limit-invalid');
  const noLedger = createSpendGuard({ capPath: files('nl', { noLedger: true }).cap });
  assert.equal(code(() => noLedger.check(0.1)), 'ledger-unreadable');
  const broken = files('br');
  const guard = createSpendGuard({ capPath: broken.cap });
  appendFileSync(broken.ledger, 'garbage\n');
  assert.equal(code(() => guard.check(0.1)), 'ledger-unreadable');
  assert.equal(code(() => files('ok2') && createSpendGuard({ capPath: files('ok3').cap }).check(Number.NaN)), 'cost-invalid');
});
