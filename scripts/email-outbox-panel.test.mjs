// Outbox rows for the admin list, and the split of drafts a person still has to read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-outbox-panel-'));
process.env.APP_DATA_DIR = dataDir;

const { outboxPanel, reviewQueue, queueSummaryNb } = await import('../lib/email-outbox-panel.js');

test.after(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

const DAY0 = Date.UTC(2026, 5, 1, 8, 0, 0);
const HOUR = 60 * 60 * 1000;

function entryId(ms, n) {
  const stamp = new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return `${stamp}-${n.toString(16).padStart(8, '0')}-4a2b-8c3d-9e8f-${n.toString(16).padStart(12, '0')}`;
}

function entry(n, over = {}) {
  const ms = DAY0 + n * HOUR;
  const at = new Date(ms).toISOString();
  return {
    id: entryId(ms, n + 1),
    at,
    day: at.slice(0, 10),
    channel: n % 7 === 0 ? 'note' : 'email',
    transport: 'hold',
    from: 'post@fjordlys.example.invalid',
    to: [`kunde${n}@example.invalid`],
    bcc: [],
    subject: n === 40 ? 'Sommerbrev fra Fjordlys' : `Uke ${n} fra Fjordlys Handel`,
    size: 1536,
    hasHtml: true,
    attachments: n % 5 === 0 ? [{ filename: 'liste.txt', contentType: 'text/plain', size: 12 }] : [],
    ...over,
  };
}

function freeze(value, seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  for (const child of Object.values(value)) freeze(child, seen);
  Object.freeze(value);
}

function sixtyEntries() {
  const valid = Array.from({ length: 60 }, (_, n) => entry(n));
  valid[10] = entry(10, { subject: 'S'.repeat(180) });
  valid[58] = entry(58, { redirectedTo: 'kopi@example.invalid' });
  return [
    null,
    { id: 'not-an-id', at: '2026-06-01T08:00:00.000Z', subject: 'Bort' },
    { id: entryId(DAY0, 99), at: 'ikke-en-dato', subject: 'Bort' },
    { id: entryId(DAY0, 98) },
    ...valid,
  ];
}

test('sixty outbox rows are newest first and bad ids or dates are dropped', () => {
  const entries = sixtyEntries();
  freeze(entries);
  const panel = outboxPanel({ entries, query: {}, now: '2026-06-04T00:00:00.000Z' });
  assert.equal(panel.total, 60);
  assert.equal(panel.page, 1);
  assert.equal(panel.pages, 3);
  assert.equal(panel.rows.length, 25);
  assert.equal(panel.rows[0].subject, 'Uke 59 fra Fjordlys Handel');
  assert.equal(panel.rows[0].id, entryId(DAY0 + 59 * HOUR, 60));
  assert.equal(panel.rows[0].at, new Date(DAY0 + 59 * HOUR).toISOString());
  assert.equal(panel.rows[0].channel, 'email');
  assert.equal(panel.rows[0].transport, 'hold');
  assert.equal(panel.rows[0].sizeKb, 1.5);
  assert.equal(panel.rows[0].recipient, 'k***@example.invalid');
  assert.equal(panel.rows[0].recipientCount, 1);
  assert.equal(panel.rows[0].attachmentCount, 0);
  assert.equal(panel.rows[0].redirected, false);
  assert.equal(panel.rows[1].redirected, true);
  assert.equal(JSON.stringify(panel.rows).includes('kopi@'), false);
  assert.equal(JSON.stringify(panel.rows).includes('kunde'), false);
  assert.equal(JSON.stringify(panel.rows).includes('post@fjordlys'), false);

  const page2 = outboxPanel({ entries, query: { page: 2 } });
  assert.equal(page2.rows.length, 25);
  assert.equal(page2.rows[24].subject.length, 120);
  assert.equal(page2.rows[24].subject, 'S'.repeat(120));
  const page3 = outboxPanel({ entries, query: { page: 3 } });
  assert.equal(page3.rows.length, 10);
  assert.equal(page3.rows[9].subject, 'Uke 0 fra Fjordlys Handel');
  assert.equal(page3.rows[4].attachmentCount, 1);
  const past = outboxPanel({ entries, query: { page: 4 } });
  assert.equal(past.page, 4);
  assert.equal(past.rows.length, 0);

  assert.equal(panel.byDay[0].day, '2026-06-03');
  assert.equal(panel.byDay[0].count, 20);
  assert.deepEqual(panel.byDay.map((bucket) => bucket.day), ['2026-06-03', '2026-06-02', '2026-06-01']);
  assert.equal(panel.byDay.reduce((sum, bucket) => sum + bucket.count, 0), 60);

  const notes = outboxPanel({ entries, query: { channel: 'note' } });
  assert.equal(notes.total, 9);
  assert.ok(notes.rows.every((row) => row.channel === 'note'));

  const day = outboxPanel({ entries, query: { from: '2026-06-02', to: '2026-06-02' } });
  assert.equal(day.total, 24);
  assert.deepEqual(day.byDay, [{ day: '2026-06-02', count: 24 }]);
  assert.equal(outboxPanel({ entries, query: { from: 'ikke-en-dato' } }).total, 60);

  const again = outboxPanel({ entries, query: {}, now: '2020-01-01T00:00:00.000Z' });
  assert.deepEqual(again, panel);
});

test('the first recipient keeps one letter and the count includes every address', () => {
  const ms = Date.UTC(2026, 7, 2, 9, 30, 0);
  const at = new Date(ms).toISOString();
  const listed = outboxPanel({
    entries: [
      entry(1, {
        id: entryId(ms, 7),
        at,
        to: ['ada@example.invalid', 'bo@example.invalid'],
        bcc: ['chef@example.invalid'],
        size: 1024,
        attachments: [{ filename: 'a.txt' }, { filename: 'b.txt' }],
      }),
    ],
  });
  assert.equal(listed.rows[0].recipient, 'a***@example.invalid');
  assert.equal(listed.rows[0].recipientCount, 3);
  assert.equal(listed.rows[0].sizeKb, 1);
  assert.equal(listed.rows[0].attachmentCount, 2);

  const named = outboxPanel({
    entries: [entry(2, {
      id: entryId(ms, 3),
      at,
      to: 'Ada <ada@example.invalid>; bo@example.invalid',
      bcc: [],
    })],
  });
  assert.equal(named.rows[0].recipient, 'a***@example.invalid');
  assert.equal(named.rows[0].recipientCount, 2);

  const tied = [
    { id: entryId(ms, 1), at, subject: 'Først', to: ['a@example.invalid'], channel: 'email', transport: 'hold', size: 0 },
    { id: entryId(ms, 2), at, subject: 'Sist', to: ['b@example.invalid'], channel: 'email', transport: 'hold', size: 0 },
  ];
  assert.deepEqual(outboxPanel({ entries: tied }).rows.map((row) => row.subject), ['Sist', 'Først']);
});

test('page size defaults to 25 and never goes above 100', () => {
  const entries = Array.from({ length: 130 }, (_, n) => entry(n));
  freeze(entries);
  const defaults = outboxPanel({ entries: entries.slice(0, 60), query: { pageSize: 0, page: 0 } });
  assert.equal(defaults.page, 1);
  assert.equal(defaults.rows.length, 25);
  assert.equal(defaults.pages, 3);

  const capped = outboxPanel({ entries, query: { pageSize: 1000 } });
  const exact = outboxPanel({ entries, query: { pageSize: 100 } });
  assert.deepEqual(capped, exact);
  assert.equal(capped.rows.length, 100);
  assert.equal(capped.total, 130);
  assert.equal(capped.pages, 2);
  assert.equal(outboxPanel({ entries, query: { pageSize: 250, page: 2 } }).rows.length, 30);
});

test('search reads the subject and ignores the address', () => {
  const entries = Array.from({ length: 60 }, (_, n) => entry(n));
  freeze(entries);
  const found = outboxPanel({ entries, query: { search: '  sommerbrev ' } });
  assert.equal(found.total, 1);
  assert.equal(found.pages, 1);
  assert.equal(found.rows[0].subject, 'Sommerbrev fra Fjordlys');
  assert.equal(found.byDay.length, 1);
  assert.equal(outboxPanel({ entries, query: { search: 'kunde0' } }).total, 0);
  assert.equal(outboxPanel({ entries, query: { search: 'Fjordlys', channel: 'note' } }).total, 9);
});

const SITE = { id: 'site_fjordlys', name: 'Fjordlys Handel' };

function draft(over = {}) {
  return {
    id: 'draft_ren',
    siteId: 'site_fjordlys',
    kind: 'campaign',
    subject: 'Nytt fra Fjordlys',
    html: '<p>Hei fra Fjordlys Handel. Ny sesong i butikken.</p>',
    text: 'Hei fra Fjordlys Handel. Ny sesong i butikken.',
    createdAt: '2026-06-02T10:00:00.000Z',
    ...over,
  };
}

test('a clean draft passes and a disease name waits with that term', () => {
  const drafts = [
    draft(),
    draft({
      id: 'draft_blod',
      subject: 'Hjelp mot høyt blodtrykk',
      html: '<p>Dette støtter deg ved høyt blodtrykk.</p>',
      text: 'Dette støtter deg ved høyt blodtrykk.',
      createdAt: '2026-05-02T09:00:00.000Z',
    }),
    draft({
      id: 'draft_kreft',
      subject: 'Om kreft',
      html: '<p>Ordet kreft står her.</p>',
      text: 'Ordet kreft står her.',
      createdAt: '2026-04-01T09:00:00.000Z',
    }),
    draft({
      id: 'draft_velkommen',
      kind: 'welcome',
      subject: 'Velkommen',
      html: '<p>høyt blodtrykk</p>',
      text: 'høyt blodtrykk',
      createdAt: '2026-05-03T09:00:00.000Z',
    }),
  ];
  freeze(drafts);
  const queue = reviewQueue({ drafts, site: SITE });
  assert.deepEqual(queue.passed.map((item) => item.id), ['draft_ren', 'draft_velkommen']);
  assert.deepEqual(queue.waiting.map((item) => item.id), ['draft_kreft', 'draft_blod']);
  assert.equal(queue.blocked.length, 0);
  assert.deepEqual(queue.waiting[0].terms, [{ term: 'kreft', kind: 'disease' }]);
  assert.deepEqual(queue.waiting[1].terms, [{ term: 'høyt blodtrykk', kind: 'disease' }]);
  assert.equal(queue.waiting[0].reason, undefined);
  assert.equal('html' in queue.waiting[0], false);
  assert.deepEqual(reviewQueue({ drafts, site: SITE }), queue);
});

test('a throwing check or an unchecked campaign is blocked, and listed terms stop at ten', () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ kind: 'disease', term: `ord-${i}`, id: `id-${i}`, extra: true }));
  const drafts = [
    draft({ id: 'draft_kast' }),
    draft({ id: 'draft_usjekket', createdAt: '2026-06-01T00:00:00.000Z' }),
    draft({ id: 'draft_grunn', createdAt: '2026-05-01T00:00:00.000Z' }),
    draft({ id: 'draft_mange', createdAt: '2026-04-01T00:00:00.000Z' }),
    draft({ id: 'draft_ok', createdAt: '2026-06-03T00:00:00.000Z' }),
  ];
  freeze(drafts);
  const queue = reviewQueue({
    drafts,
    site: SITE,
    lint(item) {
      if (item.id === 'draft_kast') throw new Error('lint-secret-marker');
      if (item.id === 'draft_usjekket') return { ok: true, terms: [], checked: false };
      if (item.id === 'draft_grunn') return { ok: false, terms: [], checked: true, reason: 'markup_unsupported' };
      if (item.id === 'draft_mange') return { ok: false, terms: many, checked: true };
      return { ok: true, terms: [], checked: true };
    },
  });
  assert.deepEqual(queue.blocked.map((item) => item.id), ['draft_kast', 'draft_usjekket']);
  assert.ok(queue.blocked.every((item) => item.reason === 'lint-failed'));
  assert.equal(JSON.stringify(queue).includes('lint-secret-marker'), false);
  assert.deepEqual(queue.passed.map((item) => item.id), ['draft_ok']);
  assert.deepEqual(queue.waiting.map((item) => item.id), ['draft_mange', 'draft_grunn']);
  assert.equal(queue.waiting[0].terms.length, 10);
  assert.deepEqual(queue.waiting[0].terms[0], { term: 'ord-0', kind: 'disease' });
  assert.deepEqual(queue.waiting[0].terms[9], { term: 'ord-9', kind: 'disease' });
  assert.deepEqual(Object.keys(queue.waiting[0].terms[0]).sort(), ['kind', 'term']);
  assert.equal(queue.waiting[1].reason, 'markup_unsupported');
  assert.deepEqual(queue.waiting[1].terms, []);
});

test('welcome, double-opt-in and test pass even when the check throws or finds a term', () => {
  const seen = [];
  const drafts = [
    draft({ id: 'draft_test', kind: 'test' }),
    draft({ id: 'draft_opt', kind: 'double-opt-in' }),
    draft({ id: 'draft_welcome', kind: 'welcome' }),
    draft({ id: 'draft_kampanje', kind: 'campaign' }),
  ];
  const queue = reviewQueue({
    drafts,
    site: SITE,
    lint(item, site) {
      seen.push([item.kind, site]);
      if (item.kind === 'test') throw new Error('stopp');
      return { ok: false, checked: true, terms: [{ term: 'kreft', kind: 'disease', id: 'kreft' }] };
    },
  });
  assert.deepEqual(queue.passed.map((item) => item.id), ['draft_test', 'draft_opt', 'draft_welcome']);
  assert.deepEqual(queue.waiting.map((item) => item.id), ['draft_kampanje']);
  assert.equal(queue.blocked.length, 0);
  assert.deepEqual(seen.map((pair) => pair[0]), ['test', 'double-opt-in', 'welcome', 'campaign']);
  assert.equal(seen[0][1], SITE);
});

test('a two megabyte draft finishes', { timeout: 10_000 }, () => {
  const html = `<p>${'a'.repeat(2 * 1024 * 1024)}</p>`;
  const big = draft({ id: 'draft_stor', html, text: 'Kort tekst fra Fjordlys Handel.', subject: 'Stor melding' });
  freeze(big);
  let saw = 0;
  const started = Date.now();
  const queue = reviewQueue({
    drafts: [big],
    site: SITE,
    lint(item) {
      saw = item.html.length;
      return { ok: true, terms: [], checked: true };
    },
  });
  assert.ok(Date.now() - started < 3000);
  assert.equal(saw, html.length);
  assert.deepEqual(queue.passed.map((item) => item.id), ['draft_stor']);
  assert.equal('html' in queue.passed[0], false);
  assert.equal(big.html.length, html.length);
});

test('the same drafts return the same queue and the drafts stay unchanged', () => {
  const drafts = [draft({ id: 'draft_a', createdAt: '2026-06-02T00:00:00.000Z' }), draft({ id: 'draft_b', createdAt: '2026-05-01T00:00:00.000Z' })];
  const snapshot = structuredClone(drafts);
  freeze(drafts);
  const lint = () => ({ ok: false, checked: true, terms: [{ term: 'kreft', kind: 'disease' }] });
  const once = reviewQueue({ drafts, lint, site: SITE });
  const twice = reviewQueue({ drafts, lint, site: SITE });
  assert.deepEqual(once, twice);
  assert.deepEqual(once.waiting.map((item) => item.id), ['draft_b', 'draft_a']);
  assert.deepEqual(drafts, snapshot);
});

test('the Norwegian summary is one line per state and empty when both are empty', () => {
  assert.equal(queueSummaryNb({ waiting: [], blocked: [] }), '');
  assert.equal(queueSummaryNb({}), '');
  assert.equal(queueSummaryNb({ waiting: [{}] }), '1 utkast venter på gjennomgang.');
  assert.equal(queueSummaryNb({ waiting: [{}, {}] }), '2 utkast venter på gjennomgang.');
  assert.equal(queueSummaryNb({ blocked: [{}] }), '1 utkast kunne ikke sjekkes.');
  assert.equal(
    queueSummaryNb({ waiting: [{}], blocked: [{}, {}] }),
    '1 utkast venter på gjennomgang.\n2 utkast kunne ikke sjekkes.',
  );
  const queue = reviewQueue({
    drafts: [draft({ id: 'draft_vent' }), draft({ id: 'draft_stopp', kind: 'campaign' })],
    site: SITE,
    lint(item) {
      if (item.id === 'draft_stopp') throw new Error('nei');
      return { ok: false, checked: true, terms: [{ term: 'kreft', kind: 'disease' }] };
    },
  });
  assert.equal(queueSummaryNb(queue), '1 utkast venter på gjennomgang.\n1 utkast kunne ikke sjekkes.');
});
