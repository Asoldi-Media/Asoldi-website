// Outbox rows for the admin list, and the split of drafts a person still has to read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
  assert.equal(past.page, 3);
  assert.deepEqual(past.rows, page3.rows);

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

test('a clean draft passes and a disease name waits with that term', async () => {
  const { lintEmailClaims } = await import('../lib/email-claims.js');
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
  const queue = reviewQueue({ drafts, site: SITE, lint: lintEmailClaims });
  assert.deepEqual(queue.passed.map((item) => item.id), ['draft_ren', 'draft_velkommen']);
  assert.deepEqual(queue.waiting.map((item) => item.id), ['draft_kreft', 'draft_blod']);
  assert.equal(queue.blocked.length, 0);
  assert.deepEqual(queue.waiting[0].terms, [{ term: 'kreft', kind: 'disease' }]);
  assert.deepEqual(queue.waiting[1].terms, [{ term: 'høyt blodtrykk', kind: 'disease' }]);
  assert.equal(queue.waiting[0].reason, undefined);
  assert.equal('html' in queue.waiting[0], false);
  assert.deepEqual(reviewQueue({ drafts, site: SITE, lint: lintEmailClaims }), queue);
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

test('an async check is blocked and its rejection stays inside the call', async () => {
  const leaked = [];
  const onRejection = (error) => leaked.push(error);
  process.on('unhandledRejection', onRejection);
  try {
    let silenced = false;
    const queue = reviewQueue({
      drafts: [draft({ id: 'draft_sen' }), draft({ id: 'draft_vel', kind: 'welcome' })],
      lint(item) {
        if (item.id === 'draft_vel') return { then() {}, catch() { silenced = true; } };
        return Promise.reject(new Error('async-secret-marker'));
      },
    });
    assert.equal(silenced, true);
    assert.deepEqual(queue.blocked.map((item) => [item.id, item.reason]), [
      ['draft_sen', 'lint_async'],
      ['draft_vel', 'lint_async'],
    ]);
    assert.equal(queue.passed.length, 0);
    assert.equal(queue.waiting.length, 0);
    assert.equal(JSON.stringify(queue).includes('async-secret-marker'), false);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(leaked, []);
  } finally {
    process.off('unhandledRejection', onRejection);
  }
});

test('a numeric date outside range is dropped and every row date is ISO', () => {
  const ms = Date.UTC(2026, 8, 4, 12, 0, 0);
  const entries = [
    entry(1, { id: entryId(ms, 1), at: 9e15 }),
    entry(2, { id: entryId(ms, 2), at: -9e15 }),
    entry(3, { id: entryId(ms, 3), at: 8.64e15 }),
    entry(4, { id: entryId(ms, 4), at: -8.64e15 }),
    entry(5, { id: entryId(ms, 5), at: '2026-09-04T12:00:00Z' }),
  ];
  const panel = outboxPanel({ entries });
  assert.equal(panel.total, 3);
  assert.deepEqual(panel.rows.map((row) => row.at).sort(), [
    '2026-09-04T12:00:00.000Z',
    new Date(-8.64e15).toISOString(),
    new Date(8.64e15).toISOString(),
  ].sort());
});

test('copied text drops control characters and stays within its cap', () => {
  const ms = Date.UTC(2026, 8, 5, 9, 0, 0);
  const domain = `${'d'.repeat(90)}.example.invalid`;
  const panel = outboxPanel({
    entries: [entry(1, {
      id: entryId(ms, 1),
      at: new Date(ms).toISOString(),
      channel: `email\n${'x'.repeat(90)}`,
      transport: `hold\u007f${'t'.repeat(90)}`,
      subject: `\u0000${'S'.repeat(120)}`,
      to: [`\u0000ada@${domain}`],
      bcc: [],
    })],
  });
  const row = panel.rows[0];
  assert.equal(row.subject, 'S'.repeat(120));
  assert.equal(row.channel, `email${'x'.repeat(75)}`);
  assert.equal(row.channel.length, 80);
  assert.equal(row.transport.length, 80);
  assert.equal(row.transport.includes('\u007f'), false);
  assert.equal(row.recipient.startsWith('a***@'), true);
  assert.equal(row.recipient.length, 80);
  assert.equal(/[\u0000-\u001f\u007f]/.test(JSON.stringify(row)), false);

  const queue = reviewQueue({
    drafts: [draft({ id: 'draft_ctrl', subject: `Emne\u0001${'E'.repeat(200)}` })],
    lint() {
      return {
        ok: false,
        checked: true,
        terms: [{ term: `kreft\n${'k'.repeat(100)}`, kind: `disease\u0000${'d'.repeat(100)}` }],
      };
    },
  });
  assert.equal(queue.waiting[0].subject, `Emne${'E'.repeat(116)}`);
  assert.equal(queue.waiting[0].subject.length, 120);
  assert.equal(queue.waiting[0].terms[0].term, `kreft${'k'.repeat(75)}`);
  assert.equal(queue.waiting[0].terms[0].kind, `disease${'d'.repeat(73)}`);
  assert.equal(queue.waiting[0].terms[0].term.length, 80);
  assert.equal(queue.waiting[0].terms[0].kind.length, 80);
});

test('a quoted comma stays one address and an object recipient uses its address', () => {
  const ms = Date.UTC(2026, 8, 6, 9, 0, 0);
  const at = new Date(ms).toISOString();
  const quoted = outboxPanel({
    entries: [entry(1, {
      id: entryId(ms, 1),
      at,
      to: '"Ada, Owner" <ada@example.invalid>, bo@example.invalid',
      bcc: '"Bo; Chef" <chef@example.invalid>',
    })],
  });
  assert.equal(quoted.rows[0].recipient, 'a***@example.invalid');
  assert.equal(quoted.rows[0].recipientCount, 3);

  const asObject = outboxPanel({
    entries: [entry(2, {
      id: entryId(ms, 2),
      at,
      to: { address: 'Ada <ada@example.invalid>' },
      bcc: { name: 'Bo' },
    })],
  });
  assert.equal(asObject.rows[0].recipient, 'a***@example.invalid');
  assert.equal(asObject.rows[0].recipientCount, 1);

  const empty = outboxPanel({
    entries: [entry(3, { id: entryId(ms, 3), at, to: { address: '' }, bcc: {} })],
  });
  assert.equal(empty.rows[0].recipient, '');
  assert.equal(empty.rows[0].recipientCount, 0);
});

test('day buckets follow the UTC date and a bound without a zone is UTC', () => {
  const late = Date.UTC(2026, 5, 2, 23, 30, 0);
  const early = Date.UTC(2026, 5, 2, 21, 0, 0);
  const entries = [
    entry(1, { id: entryId(late, 1), at: new Date(late).toISOString(), day: '2026-01-01' }),
    entry(2, { id: entryId(early, 2), at: new Date(early).toISOString(), day: '2026-06-02' }),
  ];
  const sameDay = outboxPanel({ entries, query: { from: '2026-06-02', to: '2026-06-02' } });
  assert.equal(sameDay.total, 2);
  assert.deepEqual(sameDay.byDay, [{ day: '2026-06-02', count: 2 }]);

  const after = outboxPanel({ entries, query: { from: '2026-06-02T22:00:00' } });
  assert.deepEqual(after.rows.map((row) => row.id), [entryId(late, 1)]);
  assert.deepEqual(after.byDay, [{ day: '2026-06-02', count: 1 }]);

  const zoned = outboxPanel({ entries, query: { to: '2026-06-02T22:00:00+00:00' } });
  assert.deepEqual(zoned.rows.map((row) => row.id), [entryId(early, 2)]);
});

test('null inputs are empty and a page past the end is the last page', () => {
  const empty = { rows: [], total: 0, page: 1, pages: 0, byDay: [] };
  assert.deepEqual(outboxPanel(null), empty);
  assert.deepEqual(outboxPanel(0), empty);
  assert.deepEqual(reviewQueue(null), { waiting: [], passed: [], blocked: [] });
  assert.equal(queueSummaryNb(null), '');
  assert.equal(queueSummaryNb('x'), '');
  assert.equal(outboxPanel({ entries: [entry(1, { id: Symbol('row') })] }).total, 0);
  assert.deepEqual(reviewQueue({
    drafts: [{ id: Symbol('draft'), kind: 'campaign', subject: Symbol('emne') }],
    lint() { return { ok: true, checked: true, terms: [] }; },
  }).passed, [{ id: '', siteId: '', kind: 'campaign', subject: '', createdAt: '' }]);

  const entries = Array.from({ length: 30 }, (_, n) => entry(n));
  const last = outboxPanel({ entries, query: { page: 2, pageSize: 25 } });
  const past = outboxPanel({ entries, query: { page: 8, pageSize: 25 } });
  assert.equal(past.page, 2);
  assert.deepEqual(past.rows, last.rows);
  assert.equal(past.rows.length, 5);
});

test('welcome, double-opt-in and test are decided in this file', () => {
  const source = readFileSync(new URL('../lib/email-outbox-panel.js', import.meta.url), 'utf8');
  assert.equal(source.includes('email-relay'), false);
  assert.equal(source.includes('email-claims'), false);
  const queue = reviewQueue({
    drafts: [
      draft({ id: 'draft_welcome', kind: ' welcome ' }),
      draft({ id: 'draft_opt', kind: 'double-opt-in' }),
      draft({ id: 'draft_test', kind: 'test' }),
      draft({ id: 'draft_lang', kind: `welcome${'x'.repeat(40)}` }),
    ],
    lint() {
      return { ok: false, checked: true, terms: [{ term: 'kreft', kind: 'disease' }] };
    },
  });
  assert.deepEqual(queue.passed.map((item) => item.id), ['draft_welcome', 'draft_opt', 'draft_test']);
  assert.deepEqual(queue.waiting.map((item) => item.id), ['draft_lang']);
});

test('transactional kinds match the sender list', async () => {
  const source = readFileSync(new URL('../lib/email-outbox-panel.js', import.meta.url), 'utf8');
  const listed = source.match(/const TRANSACTIONAL_KINDS = new Set\(\[([^\]]*)\]\)/);
  assert.ok(listed);
  const local = listed[1].split(',').map((part) => part.trim().replace(/['"]/g, ''));
  const { TRANSACTIONAL_KINDS } = await import('../lib/email-relay.js');
  assert.deepEqual([...local].sort(), [...TRANSACTIONAL_KINDS].sort());
});

test('a missing lint blocks every draft', () => {
  const drafts = [
    null,
    draft({ id: 'draft_a' }),
    draft({ id: 'draft_b', kind: 'welcome' }),
    draft({ id: 'draft_c', kind: 'test' }),
  ];
  const queue = reviewQueue({ drafts, site: SITE });
  assert.deepEqual(queue.passed, []);
  assert.deepEqual(queue.waiting, []);
  assert.deepEqual(queue.blocked.map((item) => [item.id, item.reason]), [
    ['draft_a', 'lint_missing'],
    ['draft_b', 'lint_missing'],
    ['draft_c', 'lint_missing'],
  ]);
  const named = reviewQueue({
    drafts: [draft({ id: 'draft_d', kind: 'double-opt-in' })],
    lint: null,
  });
  assert.deepEqual(named.blocked.map((item) => [item.id, item.reason]), [['draft_d', 'lint_missing']]);
});

test('card id, site, kind, date and the lint reason drop controls and stay within the text cap', () => {
  const pad = 'x'.repeat(100);
  const queue = reviewQueue({
    drafts: [draft({
      id: `id\u0000${pad}`,
      siteId: `site\u0007${pad}`,
      kind: `campaign\n${pad}`,
      createdAt: `2026-06-02T10:00:00.000Z\u0001${pad}`,
    })],
    lint() {
      return { ok: false, checked: true, terms: [], reason: `\u0000grunn${'r'.repeat(100)}` };
    },
  });
  const item = queue.waiting[0];
  assert.equal(item.id, `id${'x'.repeat(78)}`);
  assert.equal(item.id.length, 80);
  assert.equal(item.siteId, `site${'x'.repeat(76)}`);
  assert.equal(item.siteId.length, 80);
  assert.equal(item.kind, `campaign${'x'.repeat(72)}`);
  assert.equal(item.kind.length, 80);
  assert.equal(item.kind.includes('\n'), false);
  assert.equal(item.createdAt.startsWith('2026-06-02T10:00:00.000Z'), true);
  assert.equal(item.createdAt.length, 80);
  assert.equal(item.createdAt.includes('\u0001'), false);
  assert.equal(item.reason, `grunn${'r'.repeat(75)}`);
  assert.equal(item.reason.length, 80);
  assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(JSON.stringify(item)), false);
});

test('a quoted name in front of a bare address masks the address, and a fragment without @ is dropped', () => {
  const ms = Date.UTC(2026, 8, 7, 9, 0, 0);
  const at = new Date(ms).toISOString();
  const named = outboxPanel({
    entries: [entry(1, {
      id: entryId(ms, 1),
      at,
      to: '"Doe, John" j@x.invalid, "Roe, Jane" r@x.invalid',
      bcc: [],
    })],
  });
  assert.equal(named.rows[0].recipient, 'j***@x.invalid');
  assert.equal(named.rows[0].recipientCount, 2);

  const brackets = outboxPanel({
    entries: [entry(4, {
      id: entryId(ms, 5),
      at,
      to: '"Doe <Jr>" j@x.invalid',
      bcc: [],
    })],
  });
  assert.equal(brackets.rows[0].recipient, 'j***@x.invalid');
  assert.equal(brackets.rows[0].recipientCount, 1);

  const loose = outboxPanel({
    entries: [entry(2, {
      id: entryId(ms, 2),
      at,
      to: 'Ada, bo@example.invalid',
      bcc: 'chef',
    })],
  });
  assert.equal(loose.rows[0].recipient, 'b***@example.invalid');
  assert.equal(loose.rows[0].recipientCount, 1);

  const numeric = outboxPanel({
    entries: [entry(3, { id: entryId(ms, 3), at, to: 7, bcc: [] })],
  });
  assert.equal(numeric.rows[0].recipientCount, 0);
  assert.equal(numeric.rows[0].recipient, '');
});

test('a backslash inside quotes does not end the quoted name', () => {
  const ms = Date.UTC(2026, 8, 7, 10, 0, 0);
  const at = new Date(ms).toISOString();
  const escaped = outboxPanel({
    entries: [entry(1, {
      id: entryId(ms, 4),
      at,
      to: '"Doe \\"Jr, John" j@x.invalid',
      bcc: [],
    })],
  });
  assert.equal(escaped.rows[0].recipient, 'j***@x.invalid');
  assert.equal(escaped.rows[0].recipientCount, 1);
});

test('a lint result whose then getter throws is blocked', () => {
  const result = {};
  Object.defineProperty(result, 'then', {
    get() { throw new Error('then-secret-marker'); },
  });
  const queue = reviewQueue({
    drafts: [draft({ id: 'draft_then' }), draft({ id: 'draft_vel', kind: 'welcome' })],
    lint() { return result; },
  });
  assert.deepEqual(queue.blocked.map((item) => [item.id, item.reason]), [
    ['draft_then', 'lint-failed'],
    ['draft_vel', 'lint-failed'],
  ]);
  assert.equal(queue.passed.length, 0);
  assert.equal(queue.waiting.length, 0);
  assert.equal(JSON.stringify(queue).includes('then-secret-marker'), false);
});

test('reviewQueue never throws on a draft or lint result with a throwing getter', () => {
  const idThrows = {};
  Object.defineProperty(idThrows, 'id', { get() { throw new Error('id-secret-marker'); } });
  const okThrows = { checked: true };
  Object.defineProperty(okThrows, 'ok', { get() { throw new Error('ok-secret-marker'); } });
  const termsThrow = { ok: false };
  Object.defineProperty(termsThrow, 'terms', { get() { throw new Error('terms-secret-marker'); } });
  const catchThrows = { ok: false, terms: [] };
  Object.defineProperty(catchThrows, 'catch', { get() { throw new Error('catch-secret-marker'); } });
  const results = { draft_ok: okThrows, draft_terms: termsThrow, draft_catch: catchThrows };
  let queue;
  assert.doesNotThrow(() => {
    queue = reviewQueue({
      drafts: [draft({ id: 'draft_ok' }), draft({ id: 'draft_terms' }), draft({ id: 'draft_catch' }), idThrows, draft({ id: 'draft_fine' })],
      lint(item) {
        if (results[item.id]) return results[item.id];
        return { checked: true, ok: true };
      },
    });
  });
  assert.deepEqual(queue.blocked.map((item) => item.reason), ['lint-failed', 'lint-failed', 'lint-failed']);
  assert.deepEqual(queue.blocked.map((item) => item.id), ['draft_ok', 'draft_terms', '']);
  assert.deepEqual(queue.passed.map((item) => item.id), ['draft_fine']);
  assert.deepEqual(queue.waiting.map((item) => item.id), ['draft_catch']);
  assert.equal(JSON.stringify(queue).includes('secret-marker'), false);
});

test('an unterminated quote does not swallow the addresses after it', () => {
  const ms = Date.UTC(2026, 8, 8, 9, 0, 0);
  const at = new Date(ms).toISOString();
  const count = (to, n) => outboxPanel({ entries: [entry(1, { id: entryId(ms, n), at, to, bcc: [] })] }).rows[0];
  const open = count('"john@x.invalid, b@y.invalid, c@z.invalid', 1);
  assert.equal(open.recipientCount, 3);
  assert.equal(open.recipient, 'j***@x.invalid');
  assert.equal(count('a@x.invalid, "Doe b@y.invalid; c@z.invalid', 2).recipientCount, 3);
  assert.equal(count(['"a@x.invalid', 'b@y.invalid'], 3).recipientCount, 2);
});

test('a quoted local part is masked by its first letter, and space-separated addresses count each', () => {
  const ms = Date.UTC(2026, 8, 8, 10, 0, 0);
  const at = new Date(ms).toISOString();
  const row = (to, n) => outboxPanel({ entries: [entry(1, { id: entryId(ms, n), at, to, bcc: [] })] }).rows[0];
  const quoted = row('"john doe"@x.invalid', 1);
  assert.equal(quoted.recipient, 'j***@x.invalid');
  assert.equal(quoted.recipientCount, 1);
  const two = row('"john doe"@x.invalid, b@y.invalid', 2);
  assert.equal(two.recipient, 'j***@x.invalid');
  assert.equal(two.recipientCount, 2);
  const spaced = row('a@x.invalid b@y.invalid', 3);
  assert.equal(spaced.recipientCount, 2);
  assert.equal(spaced.recipient, 'a***@x.invalid');
  assert.equal(row('"Doe, John" j@x.invalid', 4).recipientCount, 1);
});
