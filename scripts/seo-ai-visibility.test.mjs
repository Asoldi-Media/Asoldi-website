// Assistant-answer visibility: prompt text, answer parsing and the monthly check list.
// Answers come from invented fixtures. Nothing is fetched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildAiPrompt,
  parseAiAnswer,
  planAiVisibilityCycle,
  summarizeAiVisibility,
} from '../lib/seo-ops/ai-visibility.js';

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/seo-ops/ai-visibility/${name}`, import.meta.url), 'utf8'));

function parsed(file) {
  const row = fixture(file);
  return parseAiAnswer(
    { text: row.text, citations: row.citations },
    { brand: row.brand, domain: row.domain, competitors: row.competitors },
  );
}

const on = { aiVisibility: { enabled: true, engines: ['assistant-a'], centsPerCheck: 1 } };

function site(extra) {
  return {
    siteId: 'site-solvind',
    language: 'nb',
    location: 'Eksempelby',
    agreedKeywords: ['bad eksempelby', 'fliser', 'rorlegger', 'varme', 'service'],
    ...extra,
  };
}

test('a numbered answer cites the domain and places the brand second', () => {
  const row = parsed('01-numbered-cited.json');
  assert.equal(row.mentioned, true);
  assert.equal(row.cited, true);
  assert.equal(row.position, 2);
  assert.equal(row.snippet, 'Solvind Bad tar oppdrag i Eksempelby.');
  assert.deepEqual(row.competitors, [
    { name: 'Myr Rør', mentioned: true, cited: true },
    { name: 'Kyst Varme', mentioned: true, cited: true },
  ]);
});

test('prose names the brand without a citation or a list position', () => {
  const row = parsed('02-prose-mentioned.json');
  assert.equal(row.mentioned, true);
  assert.equal(row.cited, false);
  assert.equal(row.position, null);
  assert.equal(row.snippet, 'Mange i Eksempelby nevner rørkompaniet når de trenger hjelp.');
  assert.equal(row.competitors[0].mentioned, true);
  assert.equal(row.competitors[0].cited, true);
});

test('only a competitor is named', () => {
  const row = parsed('03-competitor-only.json');
  assert.equal(row.mentioned, false);
  assert.equal(row.cited, false);
  assert.equal(row.position, null);
  assert.equal(row.snippet, '');
  assert.deepEqual(row.competitors, [{ name: 'Myr Rør', mentioned: true, cited: false }]);
});

test('a subdomain citation counts when the brand is absent', () => {
  const row = parsed('04-subdomain-cited.json');
  assert.equal(row.mentioned, false);
  assert.equal(row.cited, true);
  assert.equal(row.position, null);
  assert.equal(row.snippet, '');
});

test('a long answer of brand fragments finishes quickly with a bounded result', () => {
  const row = fixture('05-hostile.json');
  assert.ok(row.text.length >= 20000);
  const started = process.hrtime.bigint();
  const parsedRow = parseAiAnswer(
    { text: row.text, citations: row.citations },
    { brand: row.brand, domain: row.domain, competitors: row.competitors },
  );
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(ms < 250, `parse took ${ms}ms`);
  assert.equal(parsedRow.mentioned, true);
  assert.equal(parsedRow.cited, false);
  assert.equal(parsedRow.position, null);
  assert.ok(parsedRow.snippet.length <= 200);
  assert.match(parsedRow.snippet, /Solvind Verk/);
  assert.equal(parsedRow.competitors[0].mentioned, false);
});

test('matching stays on whole words, folds case and diacritics, and ignores a late tail', () => {
  const domain = 'solvind.example.invalid';
  const hit = parseAiAnswer(
    { text: 'Folk spør etter myr ror i Eksempelby.', citations: ['https://WWW.SOLVIND.EXAMPLE.INVALID/a'] },
    { brand: 'Myr Rør', domain, competitors: [] },
  );
  assert.equal(hit.mentioned, true);
  assert.equal(hit.cited, true);
  const inside = parseAiAnswer(
    { text: 'Solvindbad er et annet navn.', citations: ['https://notsolvind.example.invalid/a', 'https://solvind.example.invalid.evil.example/a'] },
    { brand: 'Solvind', domain, competitors: ['Solvindbad'] },
  );
  assert.equal(inside.mentioned, false);
  assert.equal(inside.cited, false);
  assert.equal(inside.competitors[0].mentioned, true);
  const late = `${'a '.repeat(10000)}Zedmarker`;
  assert.equal(parseAiAnswer({ text: late, citations: [] }, { brand: 'Zedmarker', domain, competitors: [] }).mentioned, false);
  const messy = parseAiAnswer(
    { text: `Innledning.\n${'Solvind Bad '.repeat(40)}\u0001slutt`, citations: [] },
    { brand: 'Solvind Bad', domain, competitors: [] },
  );
  assert.equal(messy.mentioned, true);
  assert.ok(messy.snippet.length <= 200);
  assert.equal(messy.snippet.includes('\u0001'), false);
  const bullets = parseAiAnswer(
    { text: '- Myr Rør\n- Solvind Bad\n- Kyst Varme', citations: [] },
    { brand: 'Solvind Bad', domain, competitors: [] },
  );
  assert.equal(bullets.position, 2);
  const ranked = parseAiAnswer(
    { text: 'Solvind Bad er kjent.\n1. Myr Rør\n2. Solvind Bad', citations: [] },
    { brand: 'Solvind Bad', domain, competitors: [] },
  );
  assert.equal(ranked.position, 2);
  assert.match(ranked.snippet, /^Solvind Bad er kjent\./);
});

test('prompt text is Norwegian or English and drops breaks and quotes', () => {
  assert.equal(
    buildAiPrompt({ keyword: 'bad eksempelby', language: 'nb', location: 'Eksempelby' }),
    'Hva er de beste tilbyderne av bad eksempelby i Eksempelby?',
  );
  assert.equal(
    buildAiPrompt({ keyword: 'bathrooms', language: 'en', location: 'Eksempelby' }),
    'What are the best providers of bathrooms in Eksempelby?',
  );
  assert.equal(
    buildAiPrompt({ keyword: 'rør\n"legger"', language: 'nb', location: 'Eksem"pelby' }),
    'Hva er de beste tilbyderne av rør legger i Eksempelby?',
  );
  const long = buildAiPrompt({ keyword: 'x'.repeat(120), language: 'nb', location: 'y'.repeat(120) });
  assert.ok(!long.includes('\n') && !long.includes('"'));
  assert.equal(long, `Hva er de beste tilbyderne av ${'x'.repeat(80)} i ${'y'.repeat(80)}?`);
});

test('the switch off schedules nothing', () => {
  for (const settings of [undefined, {}, { aiVisibility: {} }, { aiVisibility: { enabled: false, engines: ['assistant-a'] } }]) {
    const out = planAiVisibilityCycle({ sites: [site()], month: '2026-12', settings, ledgerSpentCents: 0, capCents: 100 });
    assert.equal(out.checks.length, 0);
    assert.deepEqual(out.skipped, [{ siteId: 'site-solvind', reason: 'disabled' }]);
  }
});

test('five agreed keywords become three checks', () => {
  const out = planAiVisibilityCycle({
    sites: [site()],
    month: '2026-12',
    settings: on,
    ledgerSpentCents: 0,
    capCents: 100,
  });
  assert.deepEqual(out.checks.map((row) => row.keyword), ['bad eksempelby', 'fliser', 'rorlegger']);
  assert.equal(out.checks.length, 3);
  assert.equal(out.skipped.length, 0);
  assert.equal(out.checks[0].engine, 'assistant-a');
  assert.equal(out.checks[0].prompt, 'Hva er de beste tilbyderne av bad eksempelby i Eksempelby?');
  assert.equal(out.checks[0].siteId, 'site-solvind');
  const blankEngine = planAiVisibilityCycle({
    sites: [site({ agreedKeywords: ['alfa'] })],
    month: '2026-12',
    settings: { aiVisibility: { enabled: true, engines: [''] } },
    ledgerSpentCents: 0,
    capCents: 5,
  });
  assert.equal(blankEngine.checks[0].engine, 'assistant-a');
  const namedEngine = planAiVisibilityCycle({
    sites: [site({ agreedKeywords: ['alfa'] })],
    month: '2026-12',
    settings: { aiVisibility: { enabled: true, engines: ['assistant-b'] } },
    ledgerSpentCents: 0,
    capCents: 5,
  });
  assert.equal(namedEngine.checks[0].engine, 'assistant-b');
});

test('a site already checked this month is skipped', () => {
  const out = planAiVisibilityCycle({
    sites: [site({ lastAiCheckMonth: '2026-12' }), site({ siteId: 'site-myr', lastAiCheckMonth: '2026-11' })],
    month: '2026-12',
    settings: on,
    ledgerSpentCents: 0,
    capCents: 100,
  });
  assert.equal(out.checks.every((row) => row.siteId === 'site-myr'), true);
  assert.equal(out.checks.length, 3);
  assert.deepEqual(out.skipped, [{ siteId: 'site-solvind', reason: 'already_done' }]);
});

test('a low cap stops later checks', () => {
  const sites = [
    site({ siteId: 'site-a', agreedKeywords: ['alfa'] }),
    site({ siteId: 'site-b', agreedKeywords: ['beta'] }),
  ];
  const blocked = planAiVisibilityCycle({ sites, month: '2026-12', settings: on, ledgerSpentCents: 0, capCents: 0 });
  assert.equal(blocked.checks.length, 0);
  assert.deepEqual(blocked.skipped, [
    { siteId: 'site-a', reason: 'cap' },
    { siteId: 'site-b', reason: 'cap' },
  ]);
  const one = planAiVisibilityCycle({
    sites,
    month: '2026-12',
    settings: on,
    ledgerSpentCents: 0,
    capCents: 1,
  });
  assert.deepEqual(one.checks.map((row) => row.siteId), ['site-a']);
  assert.deepEqual(one.skipped, [{ siteId: 'site-b', reason: 'cap' }]);
  const none = planAiVisibilityCycle({
    sites: [site({ agreedKeywords: [{ phrase: 'kun forslag', status: 'proposed' }] })],
    month: '2026-12',
    settings: on,
    ledgerSpentCents: 0,
    capCents: 10,
  });
  assert.deepEqual(none.skipped, [{ siteId: 'site-solvind', reason: 'no_keywords' }]);
});

test('the same cycle input returns the same output', () => {
  const input = {
    sites: [site(), site({ siteId: 'site-empty', agreedKeywords: [] }), site({ siteId: 'site-done', lastAiCheckMonth: '2026-12' })],
    month: '2026-12',
    settings: { aiVisibility: { enabled: true } },
    ledgerSpentCents: 1,
    capCents: 3,
  };
  assert.deepEqual(planAiVisibilityCycle(input), planAiVisibilityCycle(input));
  const out = planAiVisibilityCycle(input);
  assert.equal(out.checks[0].engine, 'assistant-a');
  assert.equal(out.checks.length, 2);
});

test('a missing or unusable budget schedules nothing', () => {
  const sites = [site({ agreedKeywords: ['alfa'] })];
  const cases = [
    {},
    { capCents: 100 },
    { ledgerSpentCents: 0 },
    { ledgerSpentCents: 0, capCents: 'abc' },
    { ledgerSpentCents: 'abc', capCents: 100 },
    { ledgerSpentCents: 0, capCents: NaN },
    { ledgerSpentCents: NaN, capCents: 100 },
    { ledgerSpentCents: 0, capCents: -1 },
    { ledgerSpentCents: -5, capCents: 100 },
  ];
  for (const extra of cases) {
    const out = planAiVisibilityCycle({ sites, month: '2026-12', settings: on, ...extra });
    assert.equal(out.checks.length, 0);
    assert.deepEqual(out.skipped, [{ siteId: 'site-solvind', reason: 'cap' }]);
  }
  const numericText = planAiVisibilityCycle({
    sites,
    month: '2026-12',
    settings: on,
    ledgerSpentCents: '0',
    capCents: '5',
  });
  assert.equal(numericText.checks.length, 1);
});

test('an unusable budget is judged before the keywords and the month, so such a site is skipped as cap', () => {
  const budgets = [
    { ledgerSpentCents: 0, capCents: null },
    { ledgerSpentCents: 0, capCents: undefined },
    { ledgerSpentCents: 0, capCents: 'abc' },
    { ledgerSpentCents: 0, capCents: -1 },
    { ledgerSpentCents: null, capCents: 100 },
    { ledgerSpentCents: 'abc', capCents: 100 },
    { ledgerSpentCents: -5, capCents: 100 },
    {},
  ];
  const sites = [
    site({ agreedKeywords: [] }),
    site({ agreedKeywords: [], lastAiCheckMonth: '2026-12' }),
    site({ lastAiCheckMonth: '2026-12' }),
  ];
  for (const extra of budgets) {
    for (const one of sites) {
      const out = planAiVisibilityCycle({ sites: [one], month: '2026-12', settings: on, ...extra });
      assert.deepEqual(out.checks, [], JSON.stringify(extra));
      assert.deepEqual(out.skipped, [{ siteId: 'site-solvind', reason: 'cap' }], JSON.stringify(extra));
    }
  }
  // With a usable budget the keywords and the month decide again.
  const usable = { ledgerSpentCents: 0, capCents: 100 };
  assert.deepEqual(planAiVisibilityCycle({ sites: [sites[0]], month: '2026-12', settings: on, ...usable }).skipped, [{ siteId: 'site-solvind', reason: 'no_keywords' }]);
  assert.deepEqual(planAiVisibilityCycle({ sites: [sites[2]], month: '2026-12', settings: on, ...usable }).skipped, [{ siteId: 'site-solvind', reason: 'already_done' }]);
});

test('a month that is not YYYY-MM schedules nothing', () => {
  const sites = [site(), site({ siteId: 'site-myr', lastAiCheckMonth: '2026-12' })];
  for (const month of [undefined, '', '2026-1', '2026/12', 'desember', '2026-12-01']) {
    const out = planAiVisibilityCycle({
      sites,
      month,
      settings: on,
      ledgerSpentCents: 0,
      capCents: 100,
    });
    assert.equal(out.checks.length, 0, String(month));
    assert.deepEqual(out.skipped, [
      { siteId: 'site-solvind', reason: 'already_done' },
      { siteId: 'site-myr', reason: 'already_done' },
    ]);
  }
});

test('a check costs at least one cent', () => {
  const sites = [site({ agreedKeywords: ['alfa', 'beta', 'gamma'] })];
  for (const centsPerCheck of [0, -4, NaN, 0.2]) {
    const out = planAiVisibilityCycle({
      sites,
      month: '2026-12',
      settings: { aiVisibility: { enabled: true, centsPerCheck } },
      ledgerSpentCents: 0,
      capCents: 1,
    });
    assert.equal(out.checks.length, 1, String(centsPerCheck));
    assert.deepEqual(out.skipped, []);
  }
});

test('list position uses the outer list and a written number', () => {
  const domain = 'solvind.example.invalid';
  const at = (text) => parseAiAnswer(
    { text, citations: [] },
    { brand: 'Solvind Bad', domain, competitors: [] },
  ).position;
  assert.equal(at('- Myr Rør\n  - underpunkt\n  - annet\n- Solvind Bad'), 2);
  assert.equal(at('- Myr Rør\n  - Solvind Bad\n- Kyst Varme'), null);
  assert.equal(at('  - Myr Rør\n    - under\n  - Solvind Bad'), 2);
  assert.equal(at('- Myr Rør\n- Kyst Varme\n\n- C\n- Solvind Bad'), 2);
  assert.equal(at('- Myr Rør\n- Kyst Varme\n\n- Solvind Bad'), 1);
  assert.equal(at('- Myr Rør\n- Kyst Varme\n## Andre\n- Solvind Bad'), 1);
  assert.equal(at('**1.** Myr Rør\n**2.** Solvind Bad'), 2);
  assert.equal(at('### 1. Myr Rør\n### 2. Solvind Bad'), 2);
  assert.equal(at('3. Myr Rør\n5. Solvind Bad'), 5);
  assert.equal(at('2024. Solvind Bad åpnet.\n1. Myr Rør\n2. Kyst Varme'), null);
  assert.equal(at('1. Myr Rør\n2024. Et år.\n2. Solvind Bad'), 2);
});

test('an empty keyword builds no prompt', () => {
  assert.equal(buildAiPrompt({ keyword: '', language: 'nb', location: 'Eksempelby' }), '');
  assert.equal(buildAiPrompt({ keyword: ' \n"', language: 'en', location: 'Eksempelby' }), '');
  assert.equal(buildAiPrompt(), '');
});

test('a non-string answer has an empty snippet', () => {
  const row = parseAiAnswer(
    { text: ['Solvind Bad er her.'], citations: [] },
    { brand: 'Solvind Bad', domain: 'solvind.example.invalid', competitors: [] },
  );
  assert.equal(row.snippet, '');
  assert.equal(row.mentioned, false);
});

test('a summary counts mentions, citations and the mention share', () => {
  assert.deepEqual(summarizeAiVisibility([
    { mentioned: true, cited: true },
    { mentioned: true, cited: false },
    { mentioned: false, cited: true },
    { mentioned: false, cited: false },
  ]), { checked: 4, mentionedCount: 2, citedCount: 2, share: 0.5 });
  assert.deepEqual(summarizeAiVisibility([]), { checked: 0, mentionedCount: 0, citedCount: 0, share: 0 });
});

test('the module only exports pure functions', () => {
  const source = readFileSync(new URL('../lib/seo-ops/ai-visibility.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /from 'node:|from 'fs'|from 'path'|process\.env|\bfetch\s*\(/);
  assert.equal(parseAiAnswer(null, null).mentioned, false);
  assert.deepEqual(planAiVisibilityCycle(), { checks: [], skipped: [] });
});
