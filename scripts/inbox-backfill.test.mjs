// The damian@ backfill on a synthetic mailbox of 40 mails: dry run writes nothing, --apply needs the owner-present
// flag file, the counts add up to 40, the apply path only classifies and files (0 replies, 0 calendar writes),
// and the spend guard refuses a call before it is made.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDamianBackfill } from './inbox-backfill-damian.mjs';
import { createSpendGuard } from './inbox-spend-guard.mjs';

const dir = mkdtempSync(join(tmpdir(), 'asoldi-backfill-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const NOW = new Date('2026-11-21T10:00:00Z');
const clients = [
  { id: 'c1', clientEmail: 'eier@fjordkaffe.example.com' },
  { id: 'c2', contactEmail: 'post@bergenverksted.example.com' },
  { id: 'c3', clientEmail: 'delt@shared.example.com' },
  { id: 'c4', contactEmail: 'delt@shared.example.com' },
];
const settings = { inbox: { mailboxes: ['alexander@asoldi.com', 'damian@asoldi.com'], internalDomains: ['owner.example.com'], internalSenders: [] } };

// 40 mails: 6 for c1, 4 for c2, 2 shared (needs review), 28 not client mail.
function mailbox() {
  const out = [];
  let i = 0;
  const add = (from, subject = 'Hei', headers = {}) => out.push({ id: `imap:damian@asoldi.com:uid:${++i}`, from, subject, headers, mailAt: NOW.toISOString() });
  for (let k = 0; k < 6; k += 1) add('eier@fjordkaffe.example.com', `Sak ${k}`);
  for (let k = 0; k < 4; k += 1) add('post@bergenverksted.example.com', `Sak ${k}`);
  for (let k = 0; k < 2; k += 1) add('delt@shared.example.com', `Delt ${k}`);
  for (let k = 0; k < 10; k += 1) add(`venn${k}@family.example.net`, `Hei ${k}`);
  for (let k = 0; k < 10; k += 1) add(`news${k}@letters.example.org`, 'Digest', { 'List-Id': '<l.example.org>' });
  for (let k = 0; k < 8; k += 1) add(`noreply${k}@bank.example.org`, 'Varsel');
  return out;
}

function setup({ ledgerUsd = 0, limit = 50, lineCap = 3 } = {}) {
  const ledger = join(dir, `l-${Math.random().toString(16).slice(2)}.jsonl`);
  writeFileSync(ledger, ledgerUsd ? `${JSON.stringify({ at: 'a', run: 'x', usd: ledgerUsd })}\n` : '');
  const cap = join(dir, `c-${Math.random().toString(16).slice(2)}.json`);
  writeFileSync(cap, JSON.stringify({ limit_usd: limit, ceiling_usd: 100, ledger_path: ledger }));
  const spy = { items: [], processed: new Set(), marked: 0, logs: 0, llm: 0, send: 0, calendar: 0, bodies: 0 };
  const messages = mailbox();
  const deps = {
    listEnvelopes: async () => ({ skipped: false, messages }),
    fetchBody: async (_m, id) => { spy.bodies += 1; return { from: messages.find((m) => m.id === id).from, subject: 'x', text: 'tekst' }; },
    categorize: async () => { spy.llm += 1; return { kind: 'edit_request', summary: 's', usd: 0.01 }; },
    appendItem: (item) => spy.items.push(item),
    isProcessed: (_m, id) => spy.processed.has(id),
    markProcessed: (_m, id) => { spy.marked += 1; spy.processed.add(id); },
    writeLog: () => { spy.logs += 1; },
    sendEmail: () => { spy.send += 1; },
    calendarWrite: () => { spy.calendar += 1; },
  };
  return { guard: createSpendGuard({ capPath: cap, lineCapUsd: lineCap }), deps, spy };
}

test('dry run is the default: it writes nothing, classifies the matches and the counts add up to 40', async () => {
  const { guard, deps, spy } = setup();
  const out = await runDamianBackfill({ settings, clients, now: NOW, deps, guard });
  assert.equal(out.refused, false);
  assert.equal(out.apply, false);
  assert.equal(out.listed, 40);
  assert.equal(out.filed, 10);
  assert.equal(out.needsReview, 2);
  assert.equal(out.skipped, 28);
  assert.equal(out.filed + out.skipped + out.needsReview + out.errors + out.unprocessed, 40);
  assert.equal(spy.items.length, 0, 'nothing stored');
  assert.equal(spy.marked, 0, 'nothing marked processed');
  assert.equal(spy.logs, 0);
  assert.equal(spy.bodies, 10);
  assert.equal(out.spend.ledgerRowsRead >= 10, true);
});

test('--apply is refused without the owner-present flag file and does nothing', async () => {
  const { guard, deps, spy } = setup();
  const out = await runDamianBackfill({ apply: true, ownerFlagPath: join(dir, 'missing.flag'), settings, clients, now: NOW, deps, guard });
  assert.equal(out.refused, true);
  assert.equal(out.reason, 'owner-not-present');
  assert.equal(spy.llm, 0);
  assert.equal(spy.items.length, 0);
});

test('--apply with the flag classifies and files only: 0 replies, 0 calendar writes, the items and processed marks are written', async () => {
  const flag = join(dir, 'owner-present.flag');
  writeFileSync(flag, '');
  const { guard, deps, spy } = setup();
  const out = await runDamianBackfill({ apply: true, ownerFlagPath: flag, settings, clients, now: NOW, deps, guard });
  assert.equal(out.refused, false);
  assert.equal(out.filed + out.skipped + out.needsReview, 40);
  assert.equal(spy.items.length, 12);
  assert.equal(spy.marked, 40);
  assert.equal(spy.send, 0);
  assert.equal(spy.calendar, 0);
  assert.ok(spy.bodies > 0);
});

test('the spend guard stops the run before the call that would pass the line cap; the rest stays unprocessed', async () => {
  const { guard, deps, spy } = setup({ lineCap: 0.05 });
  const out = await runDamianBackfill({ settings, clients, now: NOW, deps, guard, maxCallUsd: 0.02 });
  assert.equal(out.reason, 'line-cap');
  assert.equal(spy.llm, 4, 'four calls of 0.01 fit under 0.05 with a 0.02 worst case; the fifth is refused before it is made');
  assert.ok(out.unprocessed > 0);
  assert.equal(out.filed + out.skipped + out.needsReview + out.errors + out.unprocessed, 40);
});

test('a limit already used up by the cumulative ledger refuses the first call', async () => {
  const { guard, deps, spy } = setup({ ledgerUsd: 49.99, limit: 50 });
  const out = await runDamianBackfill({ settings, clients, now: NOW, deps, guard, maxCallUsd: 0.02 });
  assert.equal(out.reason, 'limit');
  assert.equal(spy.llm, 0);
});
