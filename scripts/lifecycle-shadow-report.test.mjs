// Shadow rows for contract lifecycle: what was recorded, what looks wrong, and whether
// automatic is justified. Invented ids and an invented business on example.invalid.
//
// node --test scripts/lifecycle-shadow-report.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

const { lifecycleState } = await import('../lib/delivery-lifecycle.js');
const { readyForAuto, shadowReportNb, summarizeShadow } = await import('../lib/lifecycle-shadow-report.js');

const NOW = Date.parse('2026-06-15T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const MIN = 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();

const NAME = 'Eksempelverksted';
const EMAIL = 'eier@example.invalid';
const STREET = 'Eksempelveien 12';

function client(id, extra = {}) {
  return { id, businessName: NAME, contactEmail: EMAIL, address: STREET, ...extra };
}

function row(clientId, event, atMs, extra = {}) {
  return {
    kind: 'lifecycle-shadow',
    clientId,
    by: 'stripe',
    event,
    at: iso(atMs),
    businessName: NAME,
    contactEmail: EMAIL,
    address: STREET,
    ...extra,
  };
}

function codes(summary, clientId) {
  const found = [...summary.clients, ...summary.testClients].find((item) => item.clientId === clientId);
  assert.ok(found, clientId);
  return found.unexpected.map((item) => item.code);
}

function freezeDeep(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) freezeDeep(child);
  return value;
}

test('a clean 14 day span is ready for automatic', () => {
  const rows = [
    row('cli-a', 'payment-failed', NOW - 14 * DAY),
    row('cli-a', 'payment-recovered', NOW),
  ];
  const clients = [client('cli-a')];
  const summary = summarizeShadow({ rows, clients, now: NOW, sinceDays: 30 });
  assert.equal(summary.skipped, 0);
  assert.equal(summary.clients.length, 1);
  assert.deepEqual(summary.testClients, []);
  const item = summary.clients[0];
  assert.equal(item.clientId, 'cli-a');
  assert.equal(item.firstAt, iso(NOW - 14 * DAY));
  assert.equal(item.lastAt, iso(NOW));
  assert.equal(item.expected, true);
  assert.deepEqual(item.unexpected, []);
  assert.deepEqual(item.events, [
    { event: 'payment-failed', at: iso(NOW - 14 * DAY), serviceEndsAt: '' },
    { event: 'payment-recovered', at: iso(NOW), serviceEndsAt: '' },
  ]);
  assert.deepEqual(item.counts, { 'payment-failed': 1, 'payment-recovered': 1 });
  const ready = readyForAuto(summary);
  assert.equal(ready.ok, true);
  assert.deepEqual(ready.reasons, []);
  assert.equal(readyForAuto(summary, { minDays: 15 }).ok, false);
});

test('the same event 10 minutes apart is a duplicate and 11 minutes apart is not', () => {
  const start = NOW - 2 * DAY;
  const summary = summarizeShadow({
    now: NOW,
    clients: [client('cli-dup'), client('cli-gap'), client('cli-other')],
    rows: [
      row('cli-dup', 'payment-failed', start),
      row('cli-dup', 'payment-failed', start + 10 * MIN),
      row('cli-gap', 'payment-failed', start),
      row('cli-gap', 'payment-failed', start + 11 * MIN),
      row('cli-other', 'payment-failed', start),
      row('cli-other', 'payment-recovered', start + 5 * MIN),
    ],
  });
  assert.deepEqual(codes(summary, 'cli-dup'), ['duplicate-event']);
  assert.equal(summary.clients.find((item) => item.clientId === 'cli-dup').expected, false);
  assert.deepEqual(codes(summary, 'cli-gap'), []);
  assert.deepEqual(codes(summary, 'cli-other'), []);
});

test('payment recovered with no earlier failure in the window is unexpected', () => {
  const summary = summarizeShadow({
    now: NOW,
    clients: [client('cli-bare'), client('cli-fixed')],
    rows: [
      row('cli-bare', 'payment-recovered', NOW - DAY),
      row('cli-fixed', 'payment-failed', NOW - 2 * DAY),
      row('cli-fixed', 'payment-recovered', NOW - DAY),
      row('cli-bare', 'payment-failed', NOW - 40 * DAY),
    ],
  });
  assert.deepEqual(codes(summary, 'cli-bare'), ['recovered-without-failure']);
  assert.deepEqual(codes(summary, 'cli-fixed'), []);
  assert.equal(summary.clients.some((item) => item.clientId === 'cli-bare' && item.events.length === 1), true);
});

test('a subscription end already past while the client is still active is unexpected', () => {
  const past = iso(NOW - 2 * DAY);
  const future = iso(NOW + 20 * DAY);
  const clients = [
    client('cli-active'),
    client('cli-later'),
    client('cli-ended', {
      delivery: { events: { cancelled: { at: iso(NOW - 20 * DAY) }, serviceEndsAt: past } },
    }),
  ];
  assert.equal(lifecycleState(clients[0], { now: NOW, settings: { lifecycle: { paymentGraceDays: 14 } } }).state, 'active');
  assert.equal(lifecycleState(clients[2], { now: NOW, settings: { lifecycle: { paymentGraceDays: 14 } } }).state, 'ended');
  const summary = summarizeShadow({
    now: NOW,
    clients,
    rows: [
      row('cli-active', 'subscription-ended', NOW - DAY, { serviceEndsAt: past }),
      row('cli-later', 'subscription-ended', NOW - DAY, { serviceEndsAt: future }),
      row('cli-ended', 'subscription-ended', NOW - DAY, { serviceEndsAt: past }),
    ],
  });
  assert.deepEqual(codes(summary, 'cli-active'), ['end-before-now-but-active']);
  assert.deepEqual(codes(summary, 'cli-later'), []);
  assert.deepEqual(codes(summary, 'cli-ended'), []);
  const active = summary.clients.find((item) => item.clientId === 'cli-active');
  assert.equal(active.events[0].serviceEndsAt, past);
});

test('an open payment failure blocks automatic, and a later recovery or resume clears it', () => {
  const open = summarizeShadow({
    now: NOW,
    clients: [client('cli-open')],
    rows: [
      row('cli-open', 'payment-failed', NOW - 14 * DAY),
      row('cli-open', 'subscription-ended', NOW, { serviceEndsAt: iso(NOW + DAY) }),
    ],
  });
  const openReady = readyForAuto(open);
  assert.equal(openReady.ok, false);
  assert.deepEqual(openReady.reasons, ['uløst betalingsfeil hos cli-open']);

  const resumed = summarizeShadow({
    now: NOW,
    clients: [client('cli-back')],
    rows: [
      row('cli-back', 'payment-failed', NOW - 14 * DAY),
      row('cli-back', 'subscription-resumed', NOW),
    ],
  });
  assert.equal(readyForAuto(resumed).ok, true);
});

test('a test client is listed apart and is never counted', () => {
  const summary = summarizeShadow({
    now: NOW,
    clients: [client('cli-real'), client('cli-test', { isTest: true })],
    rows: [
      row('cli-real', 'payment-failed', NOW - DAY),
      row('cli-real', 'payment-recovered', NOW),
      row('cli-test', 'payment-failed', NOW - 20 * DAY),
      row('cli-test', 'payment-failed', NOW - 20 * DAY + 10 * MIN),
      row('cli-test', 'payment-recovered', NOW),
    ],
  });
  assert.deepEqual(summary.clients.map((item) => item.clientId), ['cli-real']);
  assert.deepEqual(summary.testClients.map((item) => item.clientId), ['cli-test']);
  assert.deepEqual(codes(summary, 'cli-test'), ['duplicate-event']);
  const ready = readyForAuto(summary);
  assert.equal(ready.ok, false);
  assert.deepEqual(ready.reasons, ['tidsrommet er kortere enn 14 dager']);
  assert.equal(readyForAuto(summary, { minDays: 1 }).ok, true);
});

test('rows of another kind and rows older than the window are ignored', () => {
  const summary = summarizeShadow({
    now: NOW,
    clients: [client('cli-a')],
    rows: [
      { kind: 'lifecycle', clientId: 'cli-a', event: 'payment-failed', at: iso(NOW - DAY), businessName: NAME },
      { kind: 'note', clientId: 'cli-a', event: 'payment-recovered', at: iso(NOW) },
      row('cli-a', 'payment-failed', NOW - 30 * DAY - 1),
      row('cli-a', 'payment-recovered', NOW - 30 * DAY),
    ],
  });
  assert.equal(summary.skipped, 0);
  assert.equal(summary.sinceDays, 30);
  assert.deepEqual(summary.clients[0].events.map((event) => event.event), ['payment-recovered']);
  assert.deepEqual(codes(summary, 'cli-a'), ['recovered-without-failure']);
});

test('malformed rows are counted and do not throw', () => {
  const summary = summarizeShadow({
    now: NOW,
    clients: [client('cli-a')],
    rows: [
      null,
      undefined,
      4,
      'row',
      ['lifecycle-shadow'],
      { kind: 'lifecycle-shadow' },
      { kind: 'lifecycle-shadow', clientId: '', at: iso(NOW) },
      { kind: 'lifecycle-shadow', clientId: 'cli-a', at: 'not-a-time' },
      { kind: 'lifecycle-shadow', clientId: 'cli-a' },
      row('cli-a', 'subscription-resumed', NOW - DAY),
    ],
  });
  assert.equal(summary.skipped, 9);
  assert.deepEqual(summary.clients.map((item) => item.clientId), ['cli-a']);
  assert.equal(summary.clients[0].expected, true);
});

test('an unknown client and an unknown event are unexpected', () => {
  const summary = summarizeShadow({
    now: NOW,
    clients: [client('cli-a')],
    rows: [
      row('cli-missing', 'payment-failed', NOW - DAY),
      row('cli-a', 'pause-due', NOW - DAY),
    ],
  });
  assert.deepEqual(codes(summary, 'cli-missing'), ['unknown-client']);
  assert.deepEqual(codes(summary, 'cli-a'), ['unknown-event']);
  assert.equal(readyForAuto(summary).ok, false);
});

test('the Norwegian text has no name, address or e-mail, stays within 40 lines and is deterministic', () => {
  const summary = summarizeShadow({
    now: NOW,
    sinceDays: 30,
    clients: [client('cli-a'), client('cli-test', { isTest: true })],
    rows: [
      row('cli-a', 'payment-failed', NOW - 14 * DAY),
      row('cli-a', 'payment-recovered', NOW),
      row('cli-test', 'payment-recovered', NOW - DAY),
    ],
  });
  const text = shadowReportNb(summary);
  assert.equal(text, shadowReportNb(summary));
  const lines = text.split('\n');
  assert.ok(lines.length <= 40);
  assert.equal(lines.at(-1), 'Klar.');
  assert.equal(text.includes(NAME), false);
  assert.equal(text.includes(EMAIL), false);
  assert.equal(text.includes(STREET), false);
  assert.equal(text.includes('@'), false);
  assert.equal(text.includes('cli-a'), true);
  assert.equal(text.includes('cli-test'), true);
  assert.equal(JSON.stringify(summary).includes(NAME), false);
  assert.equal(JSON.stringify(summary).includes(EMAIL), false);
  assert.equal(JSON.stringify(summary).includes(STREET), false);

  const many = {
    now: iso(NOW),
    since: iso(NOW - 30 * DAY),
    sinceDays: 30,
    skipped: 0,
    testClients: [],
    clients: Array.from({ length: 50 }, (_, index) => ({
      clientId: `cli-${String(index).padStart(2, '0')}`,
      firstAt: iso(NOW - 14 * DAY),
      lastAt: iso(NOW),
      events: [
        { event: 'subscription-resumed', at: iso(NOW - 14 * DAY), serviceEndsAt: '' },
        { event: 'subscription-resumed', at: iso(NOW), serviceEndsAt: '' },
      ],
      counts: { 'subscription-resumed': 2 },
      expected: true,
      unexpected: [],
    })),
  };
  const longText = shadowReportNb(many);
  const longLines = longText.split('\n');
  assert.ok(longLines.length <= 40);
  assert.equal(longLines.at(-1), 'Klar.');
  assert.equal(longText.includes('cli-00'), true);
  assert.equal(longText.includes('cli-49'), false);
  assert.equal(longText.includes('kunder til'), true);
});

test('the same rows always produce the same summary and the inputs stay unchanged', () => {
  const rows = [
    row('cli-b', 'payment-recovered', NOW - DAY),
    row('cli-a', 'subscription-ended', NOW - 3 * DAY, { serviceEndsAt: iso(NOW + DAY) }),
    row('cli-a', 'payment-failed', NOW - 2 * DAY),
  ];
  const clients = [client('cli-b'), client('cli-a', { isTest: false })];
  const before = JSON.stringify({ rows, clients });
  freezeDeep(rows);
  freezeDeep(clients);
  const first = summarizeShadow({ rows, clients, now: NOW });
  const second = summarizeShadow({
    rows: rows.slice().reverse(),
    clients: clients.slice().reverse(),
    now: NOW,
  });
  assert.deepEqual(first, second);
  assert.deepEqual(first.clients.map((item) => item.clientId), ['cli-a', 'cli-b']);
  shadowReportNb(first);
  readyForAuto(first);
  assert.equal(JSON.stringify({ rows, clients }), before);
});
