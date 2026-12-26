// Rank reports from a site document: when one is due, the search block, the Norwegian notice, the stored row.
// Fixtures are invented (Nordlys Testverksted, nordlys.example.invalid).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  buildSeoBlock,
  renderReportText,
  reportDue,
  reportRecord,
} from '../lib/seo-ops/report-builder.js';

const NOW = '2026-12-09T08:00:00.000Z';
const NOW_MS = Date.parse(NOW);
const DAY = 24 * 60 * 60 * 1000;
const SITE = 'Nordlys Testverksted';

function iso(ms) {
  return new Date(ms).toISOString();
}

function freeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) freeze(child);
  return value;
}

function siteDoc(snapshots, monthly = []) {
  return {
    siteKey: 'nordlys',
    website: 'https://nordlys.example.invalid',
    ranks: { snapshots, monthly },
    reports: [],
  };
}

function kw(keyword, { organic, maps, cited = false, organicMissing = false, mapsMissing = false } = {}) {
  const row = { keyword, aiOverview: { present: cited, cited } };
  if (!organicMissing) row.organic = { position: organic, url: 'https://nordlys.example.invalid/side' };
  if (!mapsMissing) row.maps = { position: maps };
  return row;
}

function assertNotice(rendered) {
  const lines = rendered.text.split('\n');
  assert.equal(lines.length <= 40, true, `expected at most 40 lines, got ${lines.length}`);
  assert.equal(rendered.subject.includes('\n'), false);
  assert.ok(rendered.subject.length <= 150);
  assert.match(rendered.text, /måling/i);
  assert.doesNotMatch(`${rendered.subject}\n${rendered.text}`, /garanti/i);
}

test('tier-2-seo is due every 14 days and tier-3-ecommerce every 7', () => {
  const due14 = reportDue({ plan: 'tier-2-seo', lastReportAt: iso(NOW_MS - 14 * DAY), now: NOW });
  assert.equal(due14.due, true);
  assert.equal(Date.parse(due14.nextAt), NOW_MS);

  const early14 = reportDue({ plan: 'tier-2-seo', lastReportAt: iso(NOW_MS - 14 * DAY + 1), now: NOW });
  assert.equal(early14.due, false);
  assert.equal(Date.parse(early14.nextAt), NOW_MS + 1);

  const due7 = reportDue({ plan: 'tier-3-ecommerce', lastReportAt: iso(NOW_MS - 7 * DAY), now: NOW });
  assert.equal(due7.due, true);
  assert.equal(Date.parse(due7.nextAt), NOW_MS);

  const early7 = reportDue({ plan: 'tier-3-ecommerce', lastReportAt: iso(NOW_MS - 7 * DAY + 1), now: NOW });
  assert.equal(early7.due, false);
  assert.equal(Date.parse(early7.nextAt), NOW_MS + 1);

  const recent = reportDue({ plan: 'tier-2-seo', lastReportAt: iso(NOW_MS - DAY), now: NOW });
  assert.equal(recent.due, false);
  assert.equal(Date.parse(recent.nextAt), NOW_MS + 13 * DAY);

  assert.deepEqual(
    reportDue({ plan: 'tier-1-standard', lastReportAt: iso(NOW_MS - 30 * DAY), now: NOW }),
    { due: false, nextAt: null },
  );
});

test('a missing or invalid last report time is due', () => {
  for (const lastReportAt of [undefined, null, '', '   ', 'ikke-en-dato', '2026-13-40', NaN]) {
    for (const plan of ['tier-2-seo', 'tier-3-ecommerce']) {
      const result = reportDue({ plan, lastReportAt, now: NOW });
      assert.equal(result.due, true, `${plan} ${String(lastReportAt)}`);
      assert.equal(result.nextAt, NOW);
    }
  }
  const fromDate = reportDue({
    plan: 'tier-3-ecommerce',
    lastReportAt: new Date(NOW_MS - 7 * DAY),
    now: new Date(NOW_MS),
  });
  assert.equal(fromDate.due, true);
  assert.equal(fromDate.nextAt, NOW);
  assert.deepEqual(reportDue(), { due: false, nextAt: null });
});

test('three keywords count as improved, worsened and unchanged', () => {
  const previous = {
    ranAt: '2026-11-24T08:00:00.000Z',
    keywords: [
      kw('taktekker testby', { organic: 8, maps: 5, cited: true }),
      kw('rorlegger testby', { organic: 3, maps: 2 }),
      kw('maler testby', { organic: 10, maps: 4 }),
    ],
  };
  const current = {
    ranAt: NOW,
    keywords: [
      kw('rorlegger testby', { organic: 11, maps: 2 }),
      kw('taktekker testby', { organic: 3, maps: 2, cited: true }),
      kw('maler testby', { organic: 10, maps: 9 }),
    ],
  };
  const doc = siteDoc(
    [
      { ranAt: '2026-01-01T08:00:00.000Z', keywords: [kw('taktekker testby', { organic: 40, maps: 20 })] },
      current,
      previous,
    ],
    [{ month: '2026-11', runs: 1, keywords: [{ keyword: 'taktekker testby', avgOrganic: 99, avgMaps: 99, aiOverviewCited: 4 }] }],
  );
  const block = buildSeoBlock({ siteDoc: doc, now: NOW, windowDays: 14 });
  assert.equal(block.empty, false);
  assert.equal(block.reason, '');
  assert.deepEqual(block.period, { from: '2026-11-25T08:00:00.000Z', to: NOW });
  assert.deepEqual(block.keywords, [
    {
      keyword: 'maler testby',
      organic: { now: 10, before: 10, change: 0 },
      maps: { now: 9, before: 4, change: 5 },
      aiOverviewCited: false,
    },
    {
      keyword: 'rorlegger testby',
      organic: { now: 11, before: 3, change: 8 },
      maps: { now: 2, before: 2, change: 0 },
      aiOverviewCited: false,
    },
    {
      keyword: 'taktekker testby',
      organic: { now: 3, before: 8, change: -5 },
      maps: { now: 2, before: 5, change: -3 },
      aiOverviewCited: true,
    },
  ]);
  assert.deepEqual(block.summary, { improved: 1, worsened: 1, unchanged: 1, topThree: 1, firstPage: 2 });

  const from = NOW_MS - 14 * DAY;
  const edge = buildSeoBlock({
    siteDoc: siteDoc([
      { ranAt: iso(from - 1), keywords: [kw('taktekker testby', { organic: 8, maps: 5 })] },
      { ranAt: iso(from), keywords: [kw('taktekker testby', { organic: 3, maps: 2 })] },
    ]),
    now: NOW,
    windowDays: 14,
  });
  assert.equal(edge.empty, false);
  assert.equal(edge.period.from, iso(from));
  assert.deepEqual(edge.keywords[0].organic, { now: 3, before: 8, change: -5 });
});

test('a missing place is not ranked, both when it disappears and when it appears', () => {
  const doc = siteDoc([
    {
      ranAt: '2026-12-01T08:00:00.000Z',
      keywords: [
        kw('blikkenslager testby', { organic: 4, maps: 6 }),
        kw('elektriker testby', { organic: 0, mapsMissing: true }),
      ],
    },
    {
      ranAt: '2026-12-08T08:00:00.000Z',
      keywords: [
        kw('snekker testby', { organic: 7, maps: 3, cited: true }),
        kw('blikkenslager testby', { organic: null, maps: 0 }),
        kw('elektriker testby', { organic: 0, mapsMissing: true }),
      ],
    },
  ]);
  const block = buildSeoBlock({ siteDoc: doc, now: NOW, windowDays: 14 });
  assert.deepEqual(block.keywords, [
    {
      keyword: 'blikkenslager testby',
      organic: { now: 'not ranked', before: 4, change: null },
      maps: { now: 'not ranked', before: 6, change: null },
      aiOverviewCited: false,
    },
    {
      keyword: 'elektriker testby',
      organic: { now: 'not ranked', before: 'not ranked', change: null },
      maps: { now: 'not ranked', before: 'not ranked', change: null },
      aiOverviewCited: false,
    },
    {
      keyword: 'snekker testby',
      organic: { now: 7, before: 'not ranked', change: null },
      maps: { now: 3, before: 'not ranked', change: null },
      aiOverviewCited: true,
    },
  ]);
  assert.deepEqual(block.summary, { improved: 1, worsened: 1, unchanged: 1, topThree: 0, firstPage: 1 });
  const rendered = renderReportText(block, { siteName: SITE });
  assert.match(rendered.text, /blikkenslager testby: søk ikke rangert \(før 4, svakere\), kart ikke rangert \(før 6, svakere\)/);
  assert.match(rendered.text, /snekker testby: søk 7 \(før ikke rangert, bedre\), kart 3 \(før ikke rangert, bedre\), nevnt i et kort svar/);
  assert.equal(JSON.stringify(block.keywords).includes(':0'), false);
  assertNotice(rendered);
});

test('with one snapshot, the earlier place comes from monthly averages', () => {
  const doc = siteDoc(
    [
      { ranAt: '2026-12-20T08:00:00.000Z', keywords: [kw('taktekker testby', { organic: 1, maps: 1 })] },
      { ranAt: 'ikke-en-dato', keywords: [kw('taktekker testby', { organic: 50, maps: 50 })] },
      {
        ranAt: NOW,
        keywords: [
          kw('taktekker testby', { organic: 6, maps: 4, cited: true }),
          kw('rorlegger testby', { organic: 3, mapsMissing: true }),
          kw('maler testby', { organic: 4, maps: 1 }),
        ],
      },
    ],
    [
      {
        month: '2026-11',
        runs: 2,
        keywords: [
          { keyword: 'maler testby', avgOrganic: 0, avgMaps: 1, aiOverviewCited: 3 },
          { keyword: 'rorlegger testby', avgOrganic: null, avgMaps: 2.5, aiOverviewCited: 0 },
          { keyword: 'taktekker testby', avgOrganic: 10, avgMaps: 4, aiOverviewCited: 2 },
        ],
      },
      {
        month: '2026-08',
        runs: 1,
        keywords: [{ keyword: 'taktekker testby', avgOrganic: 20, avgMaps: 9, aiOverviewCited: 0 }],
      },
      {
        month: '2027-01',
        runs: 1,
        keywords: [{ keyword: 'taktekker testby', avgOrganic: 1, avgMaps: 1, aiOverviewCited: 0 }],
      },
    ],
  );
  const block = buildSeoBlock({ siteDoc: doc, now: NOW, windowDays: 14 });
  assert.equal(block.empty, false);
  assert.deepEqual(block.keywords, [
    {
      keyword: 'maler testby',
      organic: { now: 4, before: 'not ranked', change: null },
      maps: { now: 1, before: 1, change: 0 },
      aiOverviewCited: false,
    },
    {
      keyword: 'rorlegger testby',
      organic: { now: 3, before: 'not ranked', change: null },
      maps: { now: 'not ranked', before: 2.5, change: null },
      aiOverviewCited: false,
    },
    {
      keyword: 'taktekker testby',
      organic: { now: 6, before: 10, change: -4 },
      maps: { now: 4, before: 4, change: 0 },
      aiOverviewCited: true,
    },
  ]);
  assert.deepEqual(block.summary, { improved: 3, worsened: 0, unchanged: 0, topThree: 1, firstPage: 3 });
});

test('an empty site document is empty and renders a short text', () => {
  const doc = siteDoc([]);
  const before = structuredClone(doc);
  const block = buildSeoBlock({ siteDoc: doc, now: NOW, windowDays: 14 });
  assert.equal(block.empty, true);
  assert.equal(block.reason, 'Ingen måling er lagret.');
  assert.deepEqual(block.keywords, []);
  assert.deepEqual(block.summary, { improved: 0, worsened: 0, unchanged: 0, topThree: 0, firstPage: 0 });
  assert.deepEqual(block.period, { from: '2026-11-25T08:00:00.000Z', to: NOW });
  const rendered = renderReportText(block, { siteName: SITE });
  assert.equal(rendered.subject, 'Måling for Nordlys Testverksted');
  assert.equal(rendered.text, [
    'Måling for Nordlys Testverksted',
    'Ingen måling er lagret.',
    'Dette er en måling av plass i søk og på kart. Den beskriver bare det som er målt.',
  ].join('\n'));
  assert.ok(rendered.text.length < 400);
  assertNotice(rendered);
  assert.deepEqual(renderReportText(block, { siteName: SITE }), rendered);
  assert.deepEqual(doc, before);

  const stale = buildSeoBlock({
    siteDoc: siteDoc([{ ranAt: '2020-01-01T00:00:00.000Z', keywords: [kw('maler testby', { organic: 1, maps: 1 })] }]),
    now: NOW,
    windowDays: 14,
  });
  assert.equal(stale.empty, true);
  assert.equal(stale.reason, 'Ingen måling i perioden.');
  assert.match(renderReportText(stale, { siteName: SITE }).text, /Ingen måling i perioden\./);

  const blank = buildSeoBlock({ siteDoc: {}, now: NOW, windowDays: 14 });
  assert.equal(blank.empty, true);
  assert.equal(blank.reason, 'Ingen måling er lagret.');
});

test('the same block renders the same text twice and the notice stays short', () => {
  const doc = siteDoc([
    {
      ranAt: '2026-11-24T08:00:00.000Z',
      keywords: [
        kw('taktekker testby', { organic: 8, maps: 5 }),
        kw('rorlegger testby', { organic: 3, maps: 2 }),
        kw('maler testby', { organic: 10, maps: 4 }),
      ],
    },
    {
      ranAt: NOW,
      keywords: [
        kw('maler testby', { organic: 10, maps: 9 }),
        kw('taktekker testby', { organic: 3, maps: 2, cited: true }),
        kw('rorlegger testby', { organic: 11, maps: 2 }),
      ],
    },
  ]);
  const block = buildSeoBlock({ siteDoc: doc, now: NOW, windowDays: 14 });
  const first = renderReportText(block, { siteName: SITE });
  const second = renderReportText(block, { siteName: SITE });
  assert.deepEqual(first, second);
  assert.equal(first.text, [
    'Måling for Nordlys Testverksted',
    'Periode: 2026-11-25 - 2026-12-09',
    '',
    'Dette er en måling av plass i søk og på kart. Den beskriver bare det som er målt.',
    '',
    'maler testby: søk 10 (før 10, uendret), kart 9 (før 4, svakere)',
    'rorlegger testby: søk 11 (før 3, svakere), kart 2 (før 2, uendret)',
    'taktekker testby: søk 3 (før 8, bedre), kart 2 (før 5, bedre), nevnt i et kort svar',
    '',
    'Oppsummering: 1 bedre, 1 svakere, 1 uendret. 1 i topp 3. 2 på første side.',
  ].join('\n'));
  assertNotice(first);

  const many = Array.from({ length: 45 }, (_, i) => kw(`ord ${String(i + 1).padStart(2, '0')}`, { organic: 5, maps: 5 }));
  const wide = buildSeoBlock({
    siteDoc: siteDoc([
      { ranAt: '2026-12-01T08:00:00.000Z', keywords: many },
      { ranAt: NOW, keywords: many },
    ]),
    now: NOW,
    windowDays: 14,
  });
  const wideText = renderReportText(wide, { siteName: SITE });
  assert.deepEqual(wideText, renderReportText(wide, { siteName: SITE }));
  assertNotice(wideText);
  assert.match(wideText.text, /ord 01/);
  assert.equal(wideText.text.includes('ord 45'), false);
  assert.match(wideText.text, /Og \d+ søkeord til\./);
  assert.match(wideText.text, /45 uendret/);
  assert.match(wideText.text, /45 på første side/);
  assert.equal(wide.summary.unchanged, 45);
  assert.equal(wide.summary.firstPage, 45);
});

test('building, rendering and recording leaves the site document unchanged', () => {
  const doc = siteDoc([
    {
      ranAt: '2026-11-24T08:00:00.000Z',
      keywords: [kw('taktekker testby', { organic: 8, maps: 5, cited: true })],
    },
    {
      ranAt: NOW,
      keywords: [kw('taktekker testby', { organic: 3, maps: 2, cited: true })],
    },
  ]);
  const before = structuredClone(doc);
  freeze(doc);
  const block = buildSeoBlock({ siteDoc: doc, now: NOW, windowDays: 14 });
  const blockBefore = structuredClone(block);
  freeze(block);
  const rendered = renderReportText(block, { siteName: SITE });
  const textBefore = rendered.text;
  const record = reportRecord({ block, text: rendered, now: NOW });
  record.period.from = 'endret';
  record.summary.improved = 99;
  record.text = 'endret';
  assert.deepEqual(doc, before);
  assert.deepEqual(block, blockBefore);
  assert.equal(rendered.text, textBefore);
  assert.equal(record.sentAt, null);
});

test('a record caps the text, keeps a stable id and sentAt null', () => {
  const doc = siteDoc([{
    ranAt: NOW,
    keywords: [kw('taktekker testby', { organic: 3, maps: 2, cited: true })],
  }], [{ month: '2026-11', keywords: [{ keyword: 'taktekker testby', avgOrganic: 8, avgMaps: 5 }] }]);
  const block = buildSeoBlock({ siteDoc: doc, now: NOW, windowDays: 14 });
  const rendered = renderReportText(block, { siteName: SITE });
  const record = reportRecord({ block, text: rendered, now: NOW });
  assert.match(record.id, /^[a-f0-9]{64}$/);
  assert.equal(record.sentAt, null);
  assert.equal(record.generatedAt, NOW);
  assert.equal(record.subject, rendered.subject);
  assert.equal(record.text, rendered.text);
  assert.deepEqual(record.summary, block.summary);
  assert.notEqual(record.summary, block.summary);
  assert.notEqual(record.period, block.period);
  assert.equal(record.text.length <= 6000, true);

  const later = reportRecord({ block, text: rendered, now: iso(NOW_MS + DAY) });
  assert.equal(later.id, record.id);
  assert.equal(later.generatedAt, iso(NOW_MS + DAY));

  const moved = structuredClone(block);
  moved.keywords[0].organic.now = 1;
  assert.equal(reportRecord({ block: moved, text: 'annet', now: NOW }).id, record.id);
  const shifted = structuredClone(block);
  shifted.period = { from: shifted.period.from, to: iso(NOW_MS + DAY) };
  assert.notEqual(reportRecord({ block: shifted, text: rendered.text, now: NOW }).id, record.id);

  const packet = { subject: rendered.subject, text: 'y'.repeat(7000), sentAt: NOW };
  const capped = reportRecord({ block, text: packet, now: NOW });
  assert.equal(capped.text.length, 6000);
  assert.equal(packet.text.length, 7000);
  assert.equal(packet.sentAt, NOW);
  assert.equal(capped.sentAt, null);
  assert.equal(reportRecord({ block, text: 'z'.repeat(6000), now: NOW }).text.length, 6000);
});

test('an unknown cadence name is not due', () => {
  for (const name of ['constructor', 'toString', '__proto__', 'valueOf', 'hasOwnProperty', 'tier-9-extra']) {
    assert.deepEqual(reportDue({ plan: name, lastReportAt: NOW, now: NOW }), { due: false, nextAt: null });
    assert.deepEqual(reportDue({ plan: name, now: NOW }), { due: false, nextAt: null });
  }
});

test('null arguments do not throw', () => {
  assert.deepEqual(reportDue(null), { due: false, nextAt: null });
  const block = buildSeoBlock(null);
  assert.equal(block.empty, true);
  assert.equal(block.reason, 'Ingen måling er lagret.');
  assert.deepEqual(block.period, { from: null, to: null });
  assert.deepEqual(block.keywords, []);
  const rendered = renderReportText(null);
  assert.equal(rendered.subject, 'Måling for nettstedet');
  assert.match(rendered.text, /Dette er en måling/);
  assert.deepEqual(renderReportText(null, null), rendered);
  const record = reportRecord(null);
  assert.equal(record.sentAt, null);
  assert.equal(record.generatedAt, null);
  assert.equal(record.text, '');
  assert.equal(record.subject, '');
});

test('out of range numbers do not throw', () => {
  assert.deepEqual(
    reportDue({ plan: 'tier-2-seo', now: 9e15, lastReportAt: NOW }),
    { due: false, nextAt: null },
  );
  assert.deepEqual(reportDue({ plan: 'tier-2-seo', now: -9e15 }), { due: false, nextAt: null });
  assert.deepEqual(
    reportDue({ plan: 'tier-2-seo', now: NOW, lastReportAt: 8.64e15 }),
    { due: false, nextAt: null },
  );
  const edgeNow = reportDue({
    plan: 'tier-2-seo',
    lastReportAt: 8.64e15 - 14 * DAY,
    now: 8.64e15,
  });
  assert.equal(edgeNow.due, true);
  assert.equal(edgeNow.nextAt, new Date(8.64e15).toISOString());
  assert.equal(reportRecord({ now: 9e15 }).generatedAt, null);

  const wide = buildSeoBlock({
    siteDoc: siteDoc([{ ranAt: NOW, keywords: [kw('taktekker testby', { organic: 4, maps: 2 })] }]),
    now: NOW,
    windowDays: 1e12,
  });
  assert.equal(wide.empty, false);
  assert.equal(Date.parse(wide.period.to) - Date.parse(wide.period.from), 3650 * DAY);

  const outside = buildSeoBlock({
    siteDoc: siteDoc([{ ranAt: iso(NOW_MS - 3651 * DAY), keywords: [kw('taktekker testby', { organic: 4, maps: 2 })] }]),
    now: NOW,
    windowDays: 1e12,
  });
  assert.equal(outside.empty, true);
  assert.equal(outside.reason, 'Ingen måling i perioden.');

  const oneDay = buildSeoBlock({
    siteDoc: siteDoc([{ ranAt: NOW, keywords: [kw('taktekker testby', { organic: 4, maps: 2 })] }]),
    now: NOW,
    windowDays: 0,
  });
  assert.equal(oneDay.empty, false);
  assert.equal(Date.parse(oneDay.period.to) - Date.parse(oneDay.period.from), DAY);

  assert.equal(buildSeoBlock({
    siteDoc: siteDoc([{ ranAt: NOW, keywords: [kw('taktekker testby', { organic: 4, maps: 2 })] }]),
    now: 9e15,
    windowDays: 1e12,
  }).empty, true);
});

// A zone on the child proves a missing zone is UTC when the machine zone is not.
test('a date without a zone is read as UTC', () => {
  const code = [
    "import { reportDue, buildSeoBlock } from './lib/seo-ops/report-builder.js';",
    "const due = reportDue({ plan: 'tier-2-seo', lastReportAt: '2026-11-25T08:00:00', now: '2026-12-09T08:00:00Z' });",
    "if (!due.due || due.nextAt !== '2026-12-09T08:00:00.000Z') process.exit(1);",
    "const ahead = buildSeoBlock({",
    "  siteDoc: { ranks: { snapshots: [{ ranAt: '2026-12-09T09:00:00', keywords: [{ keyword: 'taktekker testby', organic: { position: 3 }, maps: { position: 2 } }] }] } },",
    "  now: '2026-12-09T08:00:00Z',",
    "  windowDays: 14,",
    "});",
    "if (!ahead.empty) process.exit(2);",
    "const zoned = reportDue({ plan: 'tier-2-seo', lastReportAt: '2026-11-25T10:00:00+02:00', now: '2026-12-09T08:00:00Z' });",
    "if (!zoned.due || zoned.nextAt !== '2026-12-09T08:00:00.000Z') process.exit(3);",
    "const day = reportDue({ plan: 'tier-2-seo', lastReportAt: '2026-11-25', now: '2026-12-09T08:00:00Z' });",
    "if (!day.due || day.nextAt !== '2026-12-09T00:00:00.000Z') process.exit(4);",
    "const spaced = reportDue({ plan: 'tier-2-seo', lastReportAt: '2026-11-25 08:00:00', now: '2026-12-09T08:00:00Z' });",
    "if (!spaced.due || spaced.nextAt !== '2026-12-09T08:00:00.000Z') process.exit(5);",
  ].join('\n');
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { TZ: 'Pacific/Auckland' },
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, `status ${run.status}\n${run.stdout}\n${run.stderr}`);
});

test('a keyword missing from the earlier snapshot uses that keyword monthly average', () => {
  const doc = siteDoc(
    [
      {
        ranAt: '2026-12-01T08:00:00.000Z',
        keywords: [
          kw('taktekker testby', { organic: 8, maps: 5 }),
          kw('maler testby', { organicMissing: true, mapsMissing: true }),
        ],
      },
      {
        ranAt: NOW,
        keywords: [
          kw('taktekker testby', { organic: 3, maps: 2 }),
          kw('rorlegger testby', { organic: 4, maps: 6 }),
          kw('maler testby', { organic: 9, maps: 9 }),
        ],
      },
    ],
    [{
      month: '2026-11',
      keywords: [
        { keyword: 'taktekker testby', avgOrganic: 99, avgMaps: 99 },
        { keyword: 'rorlegger testby', avgOrganic: 10, avgMaps: 7 },
        { keyword: 'maler testby', avgOrganic: 1, avgMaps: 1 },
      ],
    }],
  );
  const block = buildSeoBlock({ siteDoc: doc, now: NOW, windowDays: 14 });
  assert.deepEqual(block.keywords, [
    {
      keyword: 'maler testby',
      organic: { now: 9, before: 'not ranked', change: null },
      maps: { now: 9, before: 'not ranked', change: null },
      aiOverviewCited: false,
    },
    {
      keyword: 'rorlegger testby',
      organic: { now: 4, before: 10, change: -6 },
      maps: { now: 6, before: 7, change: -1 },
      aiOverviewCited: false,
    },
    {
      keyword: 'taktekker testby',
      organic: { now: 3, before: 8, change: -5 },
      maps: { now: 2, before: 5, change: -3 },
      aiOverviewCited: false,
    },
  ]);
});

test('the notice uses the same rounded places as the change', () => {
  const doc = siteDoc([
    {
      ranAt: '2026-12-01T08:00:00.000Z',
      keywords: [kw('taktekker testby', { organic: 2.549, maps: 2.46 })],
    },
    {
      ranAt: NOW,
      keywords: [kw('taktekker testby', { organic: 2.55, maps: 2.54 })],
    },
  ]);
  const block = buildSeoBlock({ siteDoc: doc, now: NOW, windowDays: 14 });
  assert.equal(block.keywords[0].organic.now, 2.55);
  assert.equal(block.keywords[0].organic.before, 2.549);
  assert.equal(block.keywords[0].organic.change, 0.1);
  assert.equal(block.keywords[0].maps.now, 2.54);
  assert.equal(block.keywords[0].maps.before, 2.46);
  assert.equal(block.keywords[0].maps.change, 0);
  assert.deepEqual(block.summary, { improved: 0, worsened: 1, unchanged: 0, topThree: 1, firstPage: 1 });
  const rendered = renderReportText(block, { siteName: SITE });
  assert.match(rendered.text, /taktekker testby: søk 2\.6 \(før 2\.5, svakere\), kart 2\.5 \(før 2\.5, uendret\)/);
  assertNotice(rendered);
});

test('the builder does not read the clock or write a promise', () => {
  const source = readFileSync(new URL('../lib/seo-ops/report-builder.js', import.meta.url), 'utf8');
  assert.equal(/\bDate\.now\b/.test(source), false);
  assert.equal(/new Date\(\s*\)/.test(source), false);
  assert.equal(/garanti/i.test(source), false);
  assert.match(source, /måling/i);
  assert.equal(/from 'node:fs'/.test(source), false);
  assert.equal(/from 'node:http'/.test(source), false);
});
