// Superadmin e-mail tables. Fixtures are invented and use example.invalid.
import test from 'node:test';
import assert from 'node:assert/strict';
import { csvForTable, messageTable, siteTable } from '../lib/email-admin-tables.js';

const T0 = Date.parse('2026-01-01T00:00:00.000Z');

function at(minutes) {
  return new Date(T0 + minutes * 60 * 1000).toISOString();
}

function freezeDeep(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const item of Object.values(value)) freezeDeep(item);
  return Object.freeze(value);
}

function messages120() {
  const messages = [];
  for (let i = 0; i < 120; i += 1) {
    messages.push({
      id: `em_${String(i).padStart(3, '0')}`,
      siteId: i < 80 ? 'site_lumen' : 'site_finch',
      kind: i % 2 === 0 ? 'receipt' : 'note',
      ref: `ref-${i}`,
      toMasked: i === 7 ? 'p***@lumen-kiosk.example.invalid' : `u***${i}@brass-finch.example.invalid`,
      toHash: 'sha256:not-searchable-token',
      to: i === 7 ? 'patron@lumen-kiosk.example.invalid' : '',
      email: i === 7 ? 'patron@lumen-kiosk.example.invalid' : '',
      status: i % 5 === 0 ? 'failed' : 'accepted',
      error: '',
      createdAt: at(i),
    });
  }
  return messages;
}

function ids(result) {
  return result.rows.map((row) => row.id);
}

test('filtering and paging on 120 rows, with sort, page size and page clamps', () => {
  const input = freezeDeep({ messages: messages120(), events: [], query: {} });
  const before = structuredClone(input);
  const all = messageTable(input);
  assert.deepEqual(input, before);
  assert.deepEqual(Object.keys(all).sort(), ['counts', 'page', 'pageSize', 'pages', 'rows', 'total']);
  assert.equal(all.total, 120);
  assert.equal(all.page, 1);
  assert.equal(all.pageSize, 25);
  assert.equal(all.pages, 5);
  assert.equal(all.rows.length, 25);
  assert.deepEqual(ids(all).slice(0, 2), ['em_119', 'em_118']);
  assert.deepEqual(Object.keys(all.rows[0]).sort(), ['createdAt', 'error', 'id', 'kind', 'siteId', 'status', 'toMasked']);
  assert.deepEqual(all.counts, {
    accepted: 96,
    outbox: 0,
    failed: 24,
    rejected: 0,
    sandbox: 0,
    delivered: 0,
    bounced: 0,
    blocked: 0,
    complained: 0,
  });
  assert.equal(JSON.stringify(all).includes('not-searchable-token'), false);
  assert.equal(JSON.stringify(all).includes('patron@'), false);

  const last = messageTable({ messages: input.messages, events: [], query: { page: 99 } });
  assert.equal(last.page, 5);
  assert.equal(last.rows.length, 20);
  assert.equal(last.rows[0].id, 'em_019');
  assert.equal(last.rows[19].id, 'em_000');

  const first = messageTable({ messages: input.messages, events: [], query: { page: 0 } });
  assert.equal(first.page, 1);
  assert.equal(first.rows[0].id, 'em_119');
  assert.equal(messageTable({ messages: input.messages, events: [], query: { page: -4 } }).page, 1);

  const wide = messageTable({ messages: input.messages, events: [], query: { pageSize: 500, page: 2 } });
  assert.equal(wide.pageSize, 100);
  assert.equal(wide.pages, 2);
  assert.equal(wide.rows.length, 20);
  assert.equal(messageTable({ messages: input.messages, events: [], query: { pageSize: 0 } }).pageSize, 25);
  assert.equal(messageTable({ messages: input.messages, events: [], query: { pageSize: 'nope' } }).pageSize, 25);
  assert.equal(messageTable({ messages: input.messages, events: [], query: { pageSize: 100 } }).pageSize, 100);

  const lumen = messageTable({ messages: input.messages, events: [], query: { siteId: 'site_lumen', pageSize: 25, page: 4 } });
  assert.equal(lumen.total, 80);
  assert.equal(lumen.pages, 4);
  assert.equal(lumen.page, 4);
  assert.deepEqual(ids(lumen), ['em_004', 'em_003', 'em_002', 'em_001', 'em_000']);

  const notes = messageTable({ messages: input.messages, events: [], query: { kind: 'note' } });
  assert.equal(notes.total, 60);
  assert.equal(messageTable({ messages: input.messages, events: [], query: { kind: 'Note' } }).total, 0);

  const failed = messageTable({ messages: input.messages, events: [], query: { status: 'failed' } });
  assert.equal(failed.total, 24);
  assert.equal(failed.counts.failed, 24);
  assert.equal(failed.counts.accepted, 96);

  const window = messageTable({
    messages: input.messages,
    events: [],
    query: { from: at(10), to: at(12), sort: 'createdAt', dir: 'asc' },
  });
  assert.deepEqual(ids(window), ['em_010', 'em_011', 'em_012']);
  assert.equal(messageTable({ messages: input.messages, events: [], query: { from: at(12), to: at(10) } }).total, 0);

  const both = messageTable({
    messages: input.messages,
    events: [],
    query: { siteId: 'site_lumen', kind: 'receipt', status: 'failed' },
  });
  assert.equal(both.total, 8);

  const byKind = messageTable({ messages: input.messages, events: [], query: { sort: 'kind', dir: 'asc', pageSize: 1 } });
  assert.equal(byKind.rows[0].id, 'em_001');
  const byKindDesc = messageTable({ messages: input.messages, events: [], query: { sort: 'kind', dir: 'desc', pageSize: 1 } });
  assert.equal(byKindDesc.rows[0].id, 'em_118');
  const fallback = messageTable({ messages: input.messages, events: [], query: { sort: 'not-a-column', dir: 'asc', pageSize: 1 } });
  assert.equal(fallback.rows[0].id, 'em_119');
  const oldest = messageTable({ messages: input.messages, events: [], query: { sort: 'createdAt', dir: 'asc', pageSize: 1 } });
  assert.equal(oldest.rows[0].id, 'em_000');

  const empty = messageTable({ messages: [], events: [], query: { page: 4 } });
  assert.equal(empty.total, 0);
  assert.equal(empty.page, 1);
  assert.equal(empty.pages, 0);
  assert.deepEqual(empty.rows, []);
});

test('search matches toMasked, kind, ref and id, and never a hash or a plain address', () => {
  const messages = messages120();
  const base = { messages, events: [] };
  assert.equal(messageTable({ ...base, query: { search: 'not-searchable-token' } }).total, 0);
  assert.equal(messageTable({ ...base, query: { search: 'sha256:' } }).total, 0);
  assert.equal(messageTable({ ...base, query: { search: 'patron@lumen-kiosk.example.invalid' } }).total, 0);
  assert.equal(messageTable({ ...base, query: { search: 'site_lumen' } }).total, 0);
  assert.equal(messageTable({ ...base, query: { search: 'p***@lumen-kiosk.example.invalid' } }).total, 1);
  assert.equal(messageTable({ ...base, query: { search: 'ref-42' } }).rows[0].id, 'em_042');
  assert.equal(messageTable({ ...base, query: { search: 'em_007' } }).rows[0].id, 'em_007');
  assert.equal(messageTable({ ...base, query: { search: 'receipt' } }).total, 60);
  messages[3].error = 'mailbox-full-token';
  assert.equal(messageTable({ ...base, query: { search: 'mailbox-full-token' } }).total, 0);
});

test('a later bounce, block or complaint moves the row; a later delivery moves it back', () => {
  const messages = [
    { id: 'm-bounce', createdAt: at(1), siteId: 'site_lumen', kind: 'receipt', ref: 'r-bounce', toMasked: 'a***@lumen-kiosk.example.invalid', toHash: 'sha256:bounce-only', status: 'accepted', error: 'mailbox full' },
    { id: 'm-later-ok', createdAt: at(2), siteId: 'site_lumen', kind: 'receipt', ref: 'r-ok', toMasked: 'b***@lumen-kiosk.example.invalid', status: 'accepted', error: '' },
    { id: 'm-open', createdAt: at(3), siteId: 'site_lumen', kind: 'note', ref: 'r-open', toMasked: 'c***@lumen-kiosk.example.invalid', status: 'accepted', error: '' },
    { id: 'm-block', createdAt: at(4), siteId: 'site_lumen', kind: 'note', ref: 'r-block', toMasked: 'd***@lumen-kiosk.example.invalid', status: 'outbox', error: '' },
    { id: 'm-spam', createdAt: at(5), siteId: 'site_lumen', kind: 'note', ref: 'r-spam', toMasked: 'e***@lumen-kiosk.example.invalid', status: 'accepted', error: '' },
    { id: 'm-soft', createdAt: at(6), siteId: 'site_lumen', kind: 'note', ref: 'r-soft', toMasked: 'f***@lumen-kiosk.example.invalid', status: 'accepted', error: '' },
    { id: 'm-invalid', createdAt: at(7), siteId: 'site_lumen', kind: 'note', ref: 'r-invalid', toMasked: 'g***@lumen-kiosk.example.invalid', status: 'accepted', error: '' },
    { id: 'm-same', createdAt: at(8), siteId: 'site_lumen', kind: 'note', ref: 'r-same', toMasked: 'h***@lumen-kiosk.example.invalid', status: 'sandbox', error: '' },
    { id: 'm-failed', createdAt: at(9), siteId: 'site_lumen', kind: 'note', ref: 'r-failed', toMasked: 'i***@lumen-kiosk.example.invalid', status: 'failed', error: 'rejected by desk' },
    { id: 'm-keep', createdAt: at(10), siteId: 'site_finch', kind: 'receipt', ref: 'r-keep', toMasked: 'j***@brass-finch.example.invalid', status: 'rejected', error: '' },
  ];
  const events = [
    { messageId: 'm-bounce', t: 'delivered', at: at(30) },
    { messageId: 'm-bounce', t: 'hardBounce', at: at(40) },
    { messageId: 'm-later-ok', t: 'hardBounce', at: at(20) },
    { messageId: 'm-later-ok', t: 'delivered', at: at(50) },
    { messageId: 'm-open', t: 'delivered', at: at(20) },
    { messageId: 'm-open', t: 'opened', at: at(60) },
    { messageId: 'm-open', t: 'click', at: at(61) },
    { messageId: 'm-open', t: 'unsubscribed', at: at(62) },
    { messageId: 'm-open', t: 'deferred', at: at(63) },
    { messageId: 'm-block', t: 'blocked', at: at(20) },
    { messageId: 'm-spam', t: 'spam', at: at(20) },
    { messageId: 'm-soft', t: 'softBounce', at: at(20) },
    { messageId: 'm-invalid', t: 'invalid', at: at(20) },
    { messageId: 'm-same', t: 'delivered', at: at(20) },
    { messageId: 'm-same', t: 'hardBounce', at: at(20) },
    { messageId: 'm-failed', t: 'error', at: at(70) },
  ];
  const input = { messages, events, query: { sort: 'createdAt', dir: 'asc', pageSize: 50 } };
  const before = structuredClone(input);
  const table = messageTable(input);
  assert.deepEqual(input, before);
  const byId = Object.fromEntries(table.rows.map((row) => [row.id, row]));
  assert.equal(byId['m-bounce'].status, 'bounced');
  assert.equal(byId['m-bounce'].error, 'mailbox full');
  assert.equal(byId['m-later-ok'].status, 'delivered');
  assert.equal(byId['m-open'].status, 'delivered');
  assert.equal(byId['m-block'].status, 'blocked');
  assert.equal(byId['m-spam'].status, 'complained');
  assert.equal(byId['m-soft'].status, 'bounced');
  assert.equal(byId['m-invalid'].status, 'bounced');
  assert.equal(byId['m-same'].status, 'bounced');
  assert.equal(byId['m-failed'].status, 'failed');
  assert.equal(byId['m-failed'].error, 'rejected by desk');
  assert.equal(byId['m-keep'].status, 'rejected');
  assert.equal(JSON.stringify(table).includes('sha256:bounce-only'), false);

  const bounced = messageTable({ messages, events, query: { status: 'bounced', sort: 'id', dir: 'asc', pageSize: 50 } });
  assert.deepEqual(ids(bounced), ['m-bounce', 'm-invalid', 'm-same', 'm-soft']);
  assert.equal(bounced.counts.bounced, 4);
  assert.equal(bounced.counts.delivered, 2);
  assert.equal(bounced.counts.blocked, 1);
  assert.equal(bounced.total, 4);
});

test('site rates use tenths of a percent and the fixed status boundaries', () => {
  const cases = [
    { sent: 1000, bounced: 19, complaints: 0, bounceRate: 19, complaintRate: 0, status: 'ok' },
    { sent: 1000, bounced: 20, complaints: 0, bounceRate: 20, complaintRate: 0, status: 'watch' },
    { sent: 1000, bounced: 49, complaints: 0, bounceRate: 49, complaintRate: 0, status: 'watch' },
    { sent: 1000, bounced: 50, complaints: 0, bounceRate: 50, complaintRate: 0, status: 'bad' },
    { sent: 100, bounced: 2, complaints: 0, bounceRate: 20, complaintRate: 0, status: 'watch' },
    { sent: 100, bounced: 5, complaints: 0, bounceRate: 50, complaintRate: 0, status: 'bad' },
    { sent: 1000, bounced: 0, complaints: 0, bounceRate: 0, complaintRate: 0, status: 'ok' },
    { sent: 1000, bounced: 0, complaints: 1, bounceRate: 0, complaintRate: 1, status: 'watch' },
    { sent: 1000, bounced: 0, complaints: 2, bounceRate: 0, complaintRate: 2, status: 'watch' },
    { sent: 1000, bounced: 0, complaints: 3, bounceRate: 0, complaintRate: 3, status: 'bad' },
    { sent: 0, bounced: 10, complaints: 4, bounceRate: 0, complaintRate: 0, status: 'watch' },
    { sent: 0, bounced: 0, complaints: 0, bounceRate: 0, complaintRate: 0, status: 'ok' },
    { sent: 0, bounced: 0, complaints: 1, bounceRate: 0, complaintRate: 0, status: 'watch' },
    { sent: 2000, bounced: 39, complaints: 0, bounceRate: 19, complaintRate: 0, status: 'ok' },
    { sent: 2000, bounced: 0, complaints: 1, bounceRate: 0, complaintRate: 0, status: 'ok' },
    { sent: 6, bounced: 1, complaints: 0, bounceRate: 166, complaintRate: 0, status: 'bad' },
    { sent: 1000, bounced: 20, complaints: 3, bounceRate: 20, complaintRate: 3, status: 'bad' },
    { sent: 1000, bounced: 19, complaints: 1, bounceRate: 19, complaintRate: 1, status: 'watch' },
  ];
  for (const item of cases) {
    const rows = siteTable({
      sites: [{ id: 'site_lumen', name: 'Lumen Kiosk' }],
      healthBySite: {
        site_lumen: { sent: item.sent, delivered: 7, bounced: item.bounced, complaints: item.complaints },
      },
      alerts: [],
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].bounceRate, item.bounceRate, JSON.stringify(item));
    assert.equal(rows[0].complaintRate, item.complaintRate, JSON.stringify(item));
    assert.equal(rows[0].status, item.status, JSON.stringify(item));
    assert.equal(rows[0].sent, item.sent);
    assert.equal(rows[0].delivered, 7);
    assert.equal(rows[0].bounced, item.bounced);
    assert.equal(rows[0].complaints, item.complaints);
  }

  const zeroSent = siteTable({
    sites: [{ id: 'site_lumen' }],
    healthBySite: { site_lumen: { sent: 0, delivered: 4, bounced: 10, complaints: 4 } },
    alerts: [],
  });
  assert.equal(zeroSent[0].delivered, 4);
  assert.equal(zeroSent[0].bounced, 10);
  assert.equal(zeroSent[0].bounceRate, 0);
  assert.equal(zeroSent[0].status, 'watch');

  const fromHealth = siteTable({
    sites: [{ id: 'site_finch' }, { id: 'site_lumen' }],
    healthBySite: {
      site_lumen: { sent: 100, bounces: 2, complaints: 0, health: { bounceRate: 0.9, complaintRate: 0.9, minSent: 50, windowHours: 24 } },
    },
    alerts: [
      { key: 'stalled:site_lumen', kind: 'stalled-engine', siteId: 'site_lumen' },
      { key: 'suspended:site_lumen', kind: 'suspension', siteId: 'site_lumen' },
      { key: 'quota', kind: 'quota-warning', siteId: '' },
      { key: 'stale-webhook', kind: 'stale-webhook', siteId: '' },
      { key: 'stalled:site_finch', kind: 'stalled-engine', siteId: 'site_finch' },
    ],
  });
  assert.deepEqual(fromHealth.map((row) => row.siteId), ['site_finch', 'site_lumen']);
  assert.equal(fromHealth[0].alertCount, 1);
  assert.equal(fromHealth[0].sent, 0);
  assert.equal(fromHealth[0].status, 'unknown');
  assert.equal(fromHealth[1].bounced, 2);
  assert.equal(fromHealth[1].delivered, 0);
  assert.equal(fromHealth[1].bounceRate, 20);
  assert.equal(fromHealth[1].status, 'watch');
  assert.equal(fromHealth[1].alertCount, 2);
  assert.deepEqual(Object.keys(fromHealth[1]).sort(), [
    'alertCount', 'bounceRate', 'bounced', 'complaintRate', 'complaints', 'delivered', 'sent', 'siteId', 'status',
  ]);
  assert.equal(fromHealth[1].name, undefined);
});

test('CSV quotes commas and quotes, strips control characters, and prefixes formula cells', () => {
  const rows = [
    { note: 'x,"y"', value: '=SUM(A1)' },
    { note: 'line\nbreak', value: null },
    { note: 'line\r\nbreak', value: 'plain' },
    { note: '+cmd', value: '-cmd' },
    { note: '@SUM(1)', value: 'ok' },
    { note: '+47', value: -2 },
  ];
  const before = structuredClone(rows);
  const csv = csvForTable(rows, ['note', 'value']);
  assert.deepEqual(rows, before);
  assert.equal(csv, [
    'note,value',
    '"x,""y""",\'=SUM(A1)',
    'linebreak,',
    'linebreak,plain',
    "'+cmd,'-cmd",
    "'@SUM(1),ok",
    "'+47,'-2",
    '',
  ].join('\r\n'));
  assert.equal(csvForTable([{ a: 1 }], ['=cmd']).split('\r\n')[0], "'=cmd");

  const many = Array.from({ length: 5001 }, (_item, index) => ({ a: `r${index}` }));
  const lines = csvForTable(many, ['a']).split('\r\n');
  assert.equal(lines.at(-1), '');
  assert.equal(lines.length - 1, 5001);
  assert.equal(lines[1], 'r0');
  assert.equal(lines[5000], 'r4999');
  assert.equal(lines.includes('r5000'), false);
});

test('hostile rows never throw, and copied strings lose controls and stay within 200 chars', () => {
  const huge = 'Z'.repeat(10 * 1024 * 1024);
  const nasty = {
    id: 'id\u0000ok',
    createdAt: null,
    siteId: null,
    kind: `<script>alert(1)</script>${huge}`,
    toMasked: 'a\u0007b',
    toHash: `sha256:${huge}`,
    status: `<script>${huge}`,
    error: `boom\n${huge}`,
    ref: huge,
  };
  nasty.self = nasty;
  const table = messageTable({
    messages: [nasty, null],
    events: [null, { messageId: null, t: 'hardBounce' }, nasty],
    query: { search: `id\u0000ok`, sort: huge, page: huge, pageSize: huge },
  });
  assert.equal(table.rows.length, 1);
  const row = table.rows[0];
  assert.equal(row.id, 'idok');
  assert.equal(row.kind.length, 200);
  assert.equal(row.kind.startsWith('<script>alert(1)</script>'), true);
  assert.equal(row.error.startsWith('boom'), true);
  assert.equal(row.error.includes('\n'), false);
  assert.equal(row.toMasked, 'ab');
  assert.equal(row.status, 'accepted');
  assert.equal(JSON.stringify(table).includes('sha256:'), false);
  for (const value of Object.values(row)) {
    assert.equal(typeof value === 'string' && value.length <= 200, true);
    assert.equal(/[\u0000-\u001F\u007F]/.test(value), false);
  }

  const circ = {};
  circ.self = circ;
  const sites = siteTable({
    sites: [null, { id: 'site_x\u0000', name: huge }],
    healthBySite: { 'site_x\u0000': { sent: 'nope', bounces: null, complaints: huge, health: circ } },
    alerts: [null, { siteId: 'site_x', kind: huge }, circ],
  });
  assert.equal(sites.length, 1);
  assert.equal(sites[0].siteId, 'site_x');
  assert.equal(sites[0].sent, 0);
  assert.equal(sites[0].status, 'ok');
  assert.equal(sites[0].alertCount, 1);

  const csv = csvForTable([{ a: huge, b: null, c: '<script>alert(1)</script>', d: circ }], ['a', 'b', 'c', 'd']);
  assert.equal(typeof csv, 'string');
  assert.ok(csv.length < 1000);
  assert.equal(csv.includes(huge), false);
  assert.equal(csv.includes('<script>alert(1)</script>'), true);
  assert.equal(csv.split('\r\n')[1].startsWith('Z'.repeat(200)), true);
});

test('csv prefixes a trimmed formula lead, strips controls, and stays within 200 characters', () => {
  const rows = [
    { note: ' =SUM(1)', value: '\thello' },
    { note: '\r-1', value: '\n+2' },
    { note: 'a\u0001b\u0085c\u2028d\u2029e', value: '\u0001=2' },
  ];
  const csv = csvForTable(rows, ['note', 'value']);
  assert.equal(csv, [
    'note,value',
    "' =SUM(1),'hello",
    "'-1,'+2",
    "abcde,'=2",
    '',
  ].join('\r\n'));

  const cell = csvForTable([{ a: `=${'A'.repeat(250)}` }], ['a']).split('\r\n')[1];
  assert.equal(cell.length, 200);
  assert.equal(cell.startsWith("'="), true);
  assert.equal(csvForTable([{ a: '\u00A0=1' }], ['a']).split('\r\n')[1], "'\u00A0=1");
});

test('copied strings mask an address, and csv keeps only named columns', () => {
  const messages = [{
    id: 'em_addr',
    createdAt: at(1),
    siteId: 'desk@lumen-kiosk.example.invalid',
    kind: 'note ada@lumen-kiosk.example.invalid',
    ref: 'bo@brass-finch.example.invalid',
    toMasked: 'cy@brass-finch.example.invalid',
    error: 'failed <dee@lumen-kiosk.example.invalid>',
    status: 'failed',
  }];
  const table = messageTable({ messages, events: [], query: { search: 'note' } });
  const row = table.rows[0];
  assert.equal(row.siteId, 'd***@lumen-kiosk.example.invalid');
  assert.equal(row.kind, 'note a***@lumen-kiosk.example.invalid');
  assert.equal(row.toMasked, 'c***@brass-finch.example.invalid');
  assert.equal(row.error, 'failed <d***@lumen-kiosk.example.invalid>');
  const packed = JSON.stringify(table);
  assert.equal(packed.includes('desk@'), false);
  assert.equal(packed.includes('ada@'), false);
  assert.equal(packed.includes('bo@'), false);
  assert.equal(packed.includes('cy@'), false);
  assert.equal(packed.includes('dee@'), false);
  assert.equal(messageTable({ messages, events: [], query: { search: 'bo@brass-finch.example.invalid' } }).total, 0);
  assert.equal(messageTable({ messages, events: [], query: { search: 'b***@brass-finch.example.invalid' } }).rows[0].id, 'em_addr');

  const csv = csvForTable([{
    note: 'see ada@shop.example.invalid',
    secret: 'bea@shop.example.invalid',
    nest: { to: 'bea@shop.example.invalid' },
  }], ['note', 'nest']);
  assert.equal(csv.includes('ada@'), false);
  assert.equal(csv.includes('bea@'), false);
  assert.equal(csv.includes('secret'), false);
  assert.equal(csv.includes('{'), false);
  assert.equal(csv.includes('a***@shop.example.invalid'), true);
  assert.equal(csv.split('\r\n')[1], 'see a***@shop.example.invalid,');

  const linked = siteTable({
    sites: [{ id: 'desk@lumen-kiosk.example.invalid' }],
    healthBySite: {
      'desk@lumen-kiosk.example.invalid': { sent: 100, bounced: 5, complaints: 0 },
    },
    alerts: [{ siteId: 'desk@lumen-kiosk.example.invalid' }],
  });
  assert.equal(linked[0].siteId, 'd***@lumen-kiosk.example.invalid');
  assert.equal(linked[0].bounced, 5);
  assert.equal(linked[0].status, 'bad');
  assert.equal(linked[0].alertCount, 1);
  assert.equal(JSON.stringify(linked).includes('desk@'), false);
});

test('rows with an unreadable date sort last in both directions', () => {
  const messages = [
    { id: 'm-b', createdAt: 'not-a-date', kind: 'note', status: 'accepted' },
    { id: 'm-c', createdAt: at(30), kind: 'note', status: 'accepted' },
    { id: 'm-a', createdAt: '', kind: 'note', status: 'accepted' },
    { id: 'm-e', createdAt: at(10), kind: 'note', status: 'accepted' },
    { id: 'm-d', createdAt: at(20), kind: 'note', status: 'accepted' },
  ];
  const asc = messageTable({ messages, events: [], query: { sort: 'createdAt', dir: 'asc', pageSize: 10 } });
  const desc = messageTable({ messages, events: [], query: { sort: 'createdAt', dir: 'desc', pageSize: 10 } });
  assert.deepEqual(ids(asc), ['m-e', 'm-d', 'm-c', 'm-a', 'm-b']);
  assert.deepEqual(ids(desc), ['m-c', 'm-d', 'm-e', 'm-b', 'm-a']);
});

test('odd values do not throw', () => {
  const kind = Object.create(null);
  const created = new Date('2026-03-04T05:06:07.000Z');
  const boom = { id: 'g', createdAt: created };
  Object.defineProperty(boom, 'kind', { get() { throw new Error('no'); }, enumerable: true });
  Object.defineProperty(boom, 'error', { get() { throw new Error('no'); }, enumerable: true });
  const emoji = `${'A'.repeat(199)}\uD83D\uDE00tail`;
  const table = messageTable({
    messages: [
      { id: 'n', kind, createdAt: created, status: 'accepted' },
      boom,
      { id: 'e', kind: emoji, createdAt: at(1), status: 'accepted' },
      { id: 'lone', kind: `\uD800${'B'.repeat(20)}`, createdAt: at(2), status: 'accepted' },
    ],
    events: [Object.create(null)],
    query: {},
  });
  assert.equal(table.rows.length, 4);
  const byId = Object.fromEntries(table.rows.map((row) => [row.id, row]));
  assert.equal(byId.n.kind, '');
  assert.equal(byId.n.createdAt, '2026-03-04T05:06:07.000Z');
  assert.equal(byId.g.kind, '');
  assert.equal(byId.g.error, '');
  assert.equal(byId.g.createdAt, '2026-03-04T05:06:07.000Z');
  assert.equal(byId.e.kind, `${'A'.repeat(199)}\uD83D\uDE00`);
  assert.equal([...byId.e.kind].length, 200);
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(byId.e.kind), false);
  assert.equal(byId.lone.kind.startsWith('\uD800B'), true);

  assert.equal(csvForTable([{ name: 'kept' }], ['__proto__']).split('\r\n')[1], '');
  const owned = {};
  Object.defineProperty(owned, '__proto__', { value: 'visible', enumerable: true });
  assert.equal(csvForTable([owned], ['__proto__']).split('\r\n')[1], 'visible');
  assert.equal(csvForTable([{ at: created }], ['at']).split('\r\n')[1], '2026-03-04T05:06:07.000Z');

  const sites = siteTable({
    sites: [{ id: 'site_lumen' }],
    healthBySite: { site_lumen: { sent: 100, bounced: undefined, bounces: 5, complaints: 0 } },
  });
  assert.equal(sites[0].bounced, 5);
  assert.equal(sites[0].bounceRate, 50);
  assert.equal(sites[0].status, 'bad');

  const health = { bounced: 0, complaints: 0 };
  Object.defineProperty(health, 'sent', { get() { throw new Error('no'); } });
  const safe = siteTable({ sites: [{ id: 'site_lumen' }], healthBySite: { site_lumen: health } });
  assert.equal(safe[0].sent, 0);
  assert.equal(safe[0].status, 'ok');
});

test('a long kind is shortened before it is cleaned', () => {
  const blob = 'K'.repeat(1024 * 1024);
  const messages = [];
  for (let i = 0; i < 1000; i += 1) {
    messages.push({ id: `em_${i}`, kind: blob, createdAt: at(1), status: 'accepted' });
  }
  const started = Date.now();
  const table = messageTable({ messages, events: [], query: { pageSize: 1 } });
  const elapsed = Date.now() - started;
  assert.equal(table.rows[0].kind.length, 200);
  assert.equal(table.rows[0].kind, 'K'.repeat(200));
  assert.ok(elapsed < 1000, String(elapsed));
});

test('the same input gives the same output', () => {
  const messages = messages120();
  const events = [{ messageId: 'em_004', t: 'hardBounce', at: at(400) }];
  const query = { siteId: 'site_lumen', search: 'receipt', sort: 'createdAt', dir: 'desc', page: 2, pageSize: 10 };
  const input = freezeDeep({ messages, events, query });
  assert.deepEqual(messageTable(input), messageTable(input));

  const sites = freezeDeep({
    sites: [{ id: 'site_lumen' }, { id: 'site_finch' }],
    healthBySite: { site_lumen: { sent: 100, bounces: 5, complaints: 1 } },
    alerts: [{ key: 'suspended:site_lumen', kind: 'suspension', siteId: 'site_lumen' }],
  });
  assert.deepEqual(siteTable(sites), siteTable(sites));

  const sheet = [{ note: 'a\nb', value: '=1' }];
  assert.equal(csvForTable(sheet, ['note', 'value']), csvForTable(sheet, ['note', 'value']));
  assert.deepEqual(messageTable(), messageTable({}));
  assert.deepEqual(siteTable(), []);
  assert.equal(typeof csvForTable(), 'string');
});

test('id and createdAt copies are masked, while events still match the raw id', () => {
  const table = messageTable({
    messages: [{ id: 'bob@example.invalid', createdAt: 'carol@example.invalid', status: 'accepted' }],
    events: [{ messageId: 'bob@example.invalid', t: 'delivered', at: at(1) }],
  });
  const text = JSON.stringify(table);
  assert.equal(text.includes('bob@'), false);
  assert.equal(text.includes('carol@'), false);
  assert.equal(table.rows[0].status, 'delivered');
});

test('an address crossing the 200 character cut leaks no local part', () => {
  const error = `${'x'.repeat(190)} bobsmith@example.invalid`;
  const table = messageTable({ messages: [{ id: 'm1', error, status: 'failed' }] });
  assert.equal(table.rows[0].error.includes('bobsmith'), false);
  assert.ok(table.rows[0].error.length <= 200);
  const cell = csvForTable([{ error }], ['error']).split('\r\n')[1];
  assert.equal(cell.includes('bobsmith'), false);
  assert.ok(cell.length <= 200);
  const half = messageTable({ messages: [{ id: 'm2', error: `${'x'.repeat(190)} bobsmith@exa`, status: 'failed' }] });
  assert.equal(half.rows[0].error.includes('bobsmith'), false);
});

test('date bounds drop rows with an unreadable date, whichever bound is set', () => {
  const messages = [
    { id: 'a', createdAt: at(5), status: 'accepted' },
    { id: 'b', createdAt: 'not a date', status: 'accepted' },
  ];
  assert.deepEqual(ids(messageTable({ messages, query: { from: at(0) } })), ['a']);
  assert.deepEqual(ids(messageTable({ messages, query: { to: at(10) } })), ['a']);
  assert.equal(messageTable({ messages, query: {} }).total, 2);
});

test('displayed rates stop at 100 percent', () => {
  const [row] = siteTable({ sites: [{ id: 's1' }], healthBySite: { s1: { sent: 2, bounces: 5, complaints: 9 } } });
  assert.equal(row.bounceRate, 1000);
  assert.equal(row.complaintRate, 1000);
  assert.equal(row.status, 'bad');
});

test('health is looked up by the original id, and an empty id falls back to siteId', () => {
  const rows = siteTable({
    sites: [{ id: 'a\u0001b' }, { id: '', siteId: 's2' }, { id: null, siteId: 's3' }],
    healthBySite: {
      'a\u0001b': { sent: 10, bounces: 1 },
      s2: { sent: 20, bounces: 2 },
      s3: { sent: 30, bounces: 3 },
    },
  });
  assert.deepEqual(rows.map((row) => [row.siteId, row.sent, row.bounced]), [['ab', 10, 1], ['s2', 20, 2], ['s3', 30, 3]]);
});

test('a null bounced count falls through to bounces', () => {
  const [row] = siteTable({ sites: [{ id: 's1' }], healthBySite: { s1: { sent: 10, bounced: null, bounces: 4 } } });
  assert.equal(row.bounced, 4);
});

test('csv with no usable columns is a single header line', () => {
  const rows = [{ a: 1 }, { a: 2 }];
  assert.equal(csvForTable(rows, []), '\r\n');
  assert.equal(csvForTable(rows, 'a'), '\r\n');
  assert.equal(csvForTable(rows), '\r\n');
});

function timed(fn) {
  // CPU time, not wall time: a loaded machine must not fail a linear-time test.
  const start = process.cpuUsage();
  const result = fn();
  const used = process.cpuUsage(start);
  return { result, ms: (used.user + used.system) / 1000 };
}

test('masking is linear on long runs followed by a bare at-sign', () => {
  const run = `${'x'.repeat(590)} @`;
  const messages = [];
  for (let i = 0; i < 1000; i += 1) {
    messages.push({ id: `m${i}`, kind: run, toMasked: run, ref: run, siteId: run, error: run, status: 'failed' });
  }
  const a = timed(() => messageTable({ messages, query: { pageSize: 100 } }));
  assert.ok(a.ms < 1000, `messageTable took ${a.ms} ms`);
  const rows = Array.from({ length: 5000 }, () => ({ a: run }));
  const b = timed(() => csvForTable(rows, ['a']));
  assert.ok(b.ms < 1000, `csvForTable took ${b.ms} ms`);
  const big = `${'x'.repeat(19000)} @`;
  const c = timed(() => messageTable({ messages: [{ id: 'm', error: big }] }));
  assert.ok(c.ms < 1000, `long value took ${c.ms} ms`);
});

test('masking handles every at-sign in a token, quoted parts and bare at-signs', () => {
  const err = (error) => messageTable({ messages: [{ id: 'm', error, status: 'failed' }] }).rows[0].error;
  assert.equal(err('ann@a.example.invalid,bob@b.example.invalid;cy@c.example.invalid'), 'a***@a.example.invalid,b***@b.example.invalid;c***@c.example.invalid');
  assert.equal(err('ann@bob@x.example.invalid'), 'a***@b***@x.example.invalid');
  assert.equal(err('"john doe"@x.example.invalid'), '"***"@x.example.invalid');
  assert.equal(err('to "john doe"@x.example.invalid now').includes('john'), false);
  assert.equal(err('to "john doe"@x.example.invalid now').includes('doe'), false);
  assert.equal(err('\uFF20'), '\uFF20');
  assert.equal(err('carl\uFF20x.example.invalid').includes('carl'), false);
  assert.equal(err('@'), '@');
  assert.equal(err('a @ b'), 'a @ b');
  assert.equal(err('(dee@x.example.invalid)'), '(***@x.example.invalid)');
  assert.equal(err('[eve@x.example.invalid]'), '[***@x.example.invalid]');
  const cell = csvForTable([{ a: '"john doe"@x.example.invalid' }], ['a']).split('\r\n')[1];
  assert.equal(cell.includes('john'), false);
});

test('masking stays linear on hostile quote runs', () => {
  const inputs = ['"\\'.repeat(9990) + '@x', '"'.repeat(19990) + '@x', '"a\\'.repeat(6000) + '@x'];
  for (const run of inputs) {
    const messages = [];
    for (let i = 0; i < 1000; i += 1) {
      messages.push({ id: `m${i}`, kind: run, toMasked: run, ref: run, siteId: run, error: run, status: 'failed' });
    }
    // Best of three, so a busy machine does not fail a linear run; a quadratic one takes many seconds.
    const best = Math.min(...[0, 1, 2].map(() => timed(() => messageTable({ messages, query: { pageSize: 100 } })).ms));
    assert.ok(best < 3000, `messageTable took ${best} ms for ${run.slice(0, 6)}`);
  }
  const rows = Array.from({ length: 1000 }, () => ({ a: inputs[0], b: inputs[2], c: inputs[1], d: inputs[0], e: inputs[2] }));
  const bestCsv = Math.min(...[0, 1, 2].map(() => timed(() => csvForTable(rows, ['a', 'b', 'c', 'd', 'e'])).ms));
  assert.ok(bestCsv < 3000, `csvForTable took ${bestCsv} ms`);
});

test('apostrophes, brackets, quotes and lists in a local part are masked', () => {
  const err = (error) => messageTable({ messages: [{ id: 'm', error, status: 'failed' }] }).rows[0].error;
  assert.equal(err("o'brien@x.invalid"), 'o***@x.invalid');
  assert.equal(err('a,b@x.invalid'), 'a***@x.invalid');
  assert.equal(err('a;b@x.invalid'), 'a***@x.invalid');
  assert.equal(err('a[b]@x.invalid'), 'a***@x.invalid');
  assert.equal(err('joe"smith@x.invalid'), 'j***@x.invalid');
  assert.equal(err('a(b)c@x.invalid'), 'a***@x.invalid');
  assert.equal(err('a@x.invalid,bob@y.invalid;carol@z.invalid'), 'a***@x.invalid,b***@y.invalid;c***@z.invalid');
  assert.equal(err('to: bob@y.invalid, carol@z.invalid.'), 'to: b***@y.invalid, c***@z.invalid.');
  const cell = csvForTable([{ a: "o'brien@x.invalid a[b]@x.invalid a,b@x.invalid" }], ['a']).split('\r\n')[1];
  assert.equal(cell.includes('brien'), false);
  assert.equal(cell.includes('b]'), false);
  assert.equal(cell.includes('b@'), false);
});

test('U+FE6B and U+FF20 count as an at-sign', () => {
  const err = (error) => messageTable({ messages: [{ id: 'm', error, status: 'failed' }] }).rows[0].error;
  assert.equal(err('carl﹫x.invalid'), 'c***﹫x.invalid');
  assert.equal(err('carl＠x.invalid'), 'c***＠x.invalid');
  assert.equal(err('﹫'), '﹫');
  const long = `${'a'.repeat(700)}﹫x.invalid`;
  assert.equal(/aaaa/.test(err(long)), false);
  assert.equal(/aaaa/.test(csvForTable([{ a: long }], ['a'])), false);
  const huge = `${'a'.repeat(30000)}﹫x.invalid`;
  assert.equal(err(huge), '[hidden]');
  assert.equal(csvForTable([{ a: huge }], ['a']).split('\r\n')[1], '[hidden]');
});

test('a long local part is masked before the cut, and a huge value with an at-sign is hidden', () => {
  const long = `${'a'.repeat(700)}@x.example.invalid`;
  const table = messageTable({ messages: [{ id: 'm', error: long, kind: long, status: 'failed' }] });
  assert.equal(table.rows[0].error, 'a***@x.example.invalid');
  assert.equal(/aaaa/.test(JSON.stringify(table)), false);
  const cell = csvForTable([{ a: long }], ['a']).split('\r\n')[1];
  assert.equal(/aaaa/.test(cell), false);
  const huge = `${'a'.repeat(30000)}@x.example.invalid`;
  assert.equal(messageTable({ messages: [{ id: 'm', error: huge }] }).rows[0].error, '[hidden]');
  assert.equal(csvForTable([{ a: huge }], ['a']).split('\r\n')[1], '[hidden]');
  const plain = 'b'.repeat(700);
  assert.equal(messageTable({ messages: [{ id: 'm', error: plain }] }).rows[0].error, 'b'.repeat(200));
});

test('a site with no health entry is unknown, and silence with bounces is watch', () => {
  const rows = siteTable({
    sites: [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }],
    healthBySite: { b: { sent: 0 }, c: { sent: 0, bounced: 1 }, d: { sent: 0, complaints: 1 } },
  });
  assert.deepEqual(rows.map((row) => row.status), ['unknown', 'ok', 'watch', 'watch']);
  assert.equal(siteTable({ sites: [{ id: 'a' }] })[0].status, 'unknown');
});

test('an unreadable from or to fails closed', () => {
  const messages = [{ id: 'a', createdAt: at(5), status: 'accepted' }];
  for (const query of [{ from: 'garbage' }, { to: 'garbage' }, { from: at(0), to: 'garbage' }, { from: '   ' }]) {
    const out = messageTable({ messages, query });
    assert.deepEqual(out.rows, [], JSON.stringify(query));
    assert.equal(out.total, 0);
    assert.equal(out.pages, 0);
    assert.equal(typeof out.filterError, 'string');
  }
  assert.equal(messageTable({ messages, query: { from: at(0) } }).filterError, undefined);
  assert.equal(messageTable({ messages, query: { from: '' } }).total, 1);
});

test('csv keeps at most 50 columns', () => {
  const cols = Array.from({ length: 80 }, (_, i) => `c${i}`);
  const row = Object.fromEntries(cols.map((c) => [c, 'v']));
  const lines = csvForTable([row], cols).split('\r\n');
  assert.equal(lines[0].split(',').length, 50);
  assert.equal(lines[1].split(',').length, 50);
});
