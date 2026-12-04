// The intake replay harness scores the committed fixture with the stub, and refuses an in-repo report.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { budgetLlm, maskStdoutValue } from './intake-replay.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const script = join(repo, 'scripts', 'intake-replay.mjs');
const fixtures = join(repo, 'scripts', 'fixtures', 'intake-replay');
const sentence = 'Vi skrur rør i hele Fjordvik og har vakt døgnet rundt.';

test('stub replay scores the fixture and does not print the transcript', () => {
  const booker = JSON.parse(readFileSync(join(fixtures, 'rorlegger-nord', 'meetings', 'booker.json'), 'utf8'));
  assert.ok(booker.transcript.includes(sentence));
  assert.ok(booker.transcript.split('\n').length >= 40 && booker.transcript.split('\n').length <= 80);
  const out = mkdtempSync(join(tmpdir(), 'asoldi-intake-replay-'));
  try {
    const result = spawnSync(process.execPath, [script, '--fixtures', fixtures, '--out', out], { cwd: repo, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(readFileSync(join(out, 'report.json'), 'utf8'));
    const client = report.clients.find((row) => row.id === 'rorlegger-nord');
    assert.ok(client);
    assert.equal(client.gaps, 0);
    assert.equal(client.droppedBookerContact, 2);
    assert.ok(client.filledPct >= 80);
    assert.equal(client.verifiedQuotePct, 100);
    assert.equal(client.fields['website.goal.category'].got, 'call');
    assert.equal(client.fields['website.goal.category'].status, 'conflict');
    assert.equal(client.fields['website.goal.category'].quoteVerified, true);
    assert.equal(client.fields['website.goal.category'].match, true);
    assert.equal(client.fields['website.domain.name'].got, 'rorlegger-nord.example');
    assert.equal(client.fields['website.domain.ownership'].got, 'buy');
    assert.deepEqual(client.conflicts.sort(), ['website.goal.category', 'website.goal.text']);
    const expected = JSON.parse(readFileSync(join(fixtures, 'rorlegger-nord', 'expected.json'), 'utf8'));
    for (const [path, value] of Object.entries(expected)) {
      assert.equal(client.fields[path].match, true, path);
      assert.deepEqual(client.fields[path].expected, value);
    }
    assert.equal(report.overall.filledPct >= 80, true);
    const printed = `${result.stdout}${result.stderr}`;
    assert.equal(printed.includes(sentence), false);
    assert.equal(printed.includes('+47000000111'), false);
    assert.equal(printed.includes('•••11'), true);
    assert.equal(readFileSync(join(out, 'report.json'), 'utf8').includes(sentence), false);
    assert.equal(readFileSync(join(out, 'report.json'), 'utf8').includes('+47000000111'), true);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('record without live is refused and writes nothing into the fixtures', () => {
  const out = mkdtempSync(join(tmpdir(), 'asoldi-intake-replay-'));
  const answers = join(fixtures, 'rorlegger-nord', 'answers');
  const before = readdirSync(answers).sort();
  try {
    const result = spawnSync(process.execPath, [script, '--fixtures', fixtures, '--out', out, '--record'], { cwd: repo, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /--record needs --live/);
    assert.equal(existsSync(join(out, 'answers')), false);
    assert.deepEqual(readdirSync(answers).sort(), before);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('an --out directory inside the repository is refused', () => {
  const inside = join(repo, 'scripts', 'fixtures', 'intake-replay', 'out');
  const result = spawnSync(process.execPath, [script, '--fixtures', fixtures, '--out', inside], { cwd: repo, encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /refusing --out inside the repository/);
  assert.equal(existsSync(inside), false);
  assert.equal(`${result.stdout}${result.stderr}`.includes(sentence), false);
});

test('stdout masks phone numbers with and without a plus, and whole tel: and mailto: values', () => {
  const shown = maskStdoutValue('website.goal.text', 'Ring 47000000111 eller +47 000 00 112 eller 000 00 113, tel:+4700000114, mailto:ola@firma.example');
  for (const raw of ['47000000111', '000 00 112', '000 00 113', '+4700000114', 'ola@firma.example', 'firma.example']) {
    assert.equal(shown.includes(raw), false, raw);
  }
  assert.equal(shown.includes('•••'), true);
});

test('live mode is refused without a spend cap', () => {
  const out = mkdtempSync(join(tmpdir(), 'intake-replay-cap-'));
  try {
    const run = spawnSync(process.execPath, [script, '--fixtures', fixtures, '--out', out, '--live'], { encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /--live needs --max-usd/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('the spend cap refuses the next call before it can pass the cap', async () => {
  let calls = 0;
  const inner = { async json() { calls += 1; return { data: {}, usd: 1 }; } };
  const budget = { max: 2.5, spent: 0, stopped: false };
  const llm = budgetLlm(inner, budget);
  await llm.json({});
  await llm.json({});
  await assert.rejects(llm.json({}), { code: 'replay-budget' });
  assert.equal(calls, 2);
  assert.equal(budget.spent, 2);
  assert.equal(budget.stopped, true);
});

test('billed failures count toward the cap and stop the run once it is reached', async () => {
  let calls = 0;
  const inner = { async json() { calls += 1; throw Object.assign(new Error('provider-error'), { allRows: [{ usd: 0.6 }] }); } };
  const budget = { max: 1, spent: 0, stopped: false };
  const llm = budgetLlm(inner, budget);
  for (let i = 0; i < 5; i += 1) {
    await assert.rejects(llm.json({}));
  }
  assert.equal(calls, 1);
  assert.equal(budget.spent, 0.6);
  assert.equal(budget.stopped, true);
});

test('a failure with ledgerRows only, or with no rows, is counted', async () => {
  const budget = { max: 5, spent: 0, stopped: false };
  let n = 0;
  const llm = budgetLlm({ async json() { n += 1; throw Object.assign(new Error('x'), n === 1 ? { ledgerRows: [{ usd: 0.1 }, { usd: 0.2 }] } : {}); } }, budget);
  await assert.rejects(llm.json({}));
  assert.ok(Math.abs(budget.spent - 0.3) < 1e-9);
  await assert.rejects(llm.json({}));
  assert.ok(Math.abs(budget.spent - 0.6) < 1e-9);
});

test('--max-usd above $10 or not a finite number is refused', () => {
  const out = mkdtempSync(join(tmpdir(), 'intake-replay-cap-'));
  try {
    for (const value of ['Infinity', '1e9', '10.01', 'abc', '0', '-1']) {
      const run = spawnSync(process.execPath, [script, '--fixtures', fixtures, '--out', out, '--live', '--max-usd', value], { encoding: 'utf8' });
      assert.equal(run.status, 1, value);
      assert.match(run.stderr, /--max-usd must be a number above 0 and at most 10/, value);
    }
    const ok = spawnSync(process.execPath, [script, '--fixtures', fixtures, '--out', out, '--max-usd', '10'], { encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('a call without a reported cost counts as the reserve', async () => {
  const budget = { max: 0.4, spent: 0, stopped: false };
  const llm = budgetLlm({ async json() { return { data: {} }; } }, budget);
  await llm.json({});
  assert.equal(budget.spent, 0.25);
  await assert.rejects(llm.json({}), { code: 'replay-budget' });
});
