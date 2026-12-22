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
  assert.deepEqual(Object.fromEntries(Object.entries(item.counts)), { 'payment-failed': 1, 'payment-recovered': 1 });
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

test('the report title and the Ikke klar line name the reasons', () => {
  const summary = summarizeShadow({
    now: NOW,
    clients: [client('cli-a')],
    rows: [
      row('cli-a', 'payment-failed', NOW - DAY),
      row('cli-a', 'payment-recovered', NOW),
    ],
  });
  const lines = shadowReportNb(summary).split('\n');
  assert.equal(lines[0].startsWith('Livssyklus i skyggemodus'), true);
  assert.equal(lines.at(-1), 'Ikke klar: tidsrommet er kortere enn 14 dager.');
});

test('a row dated after now is future-dated and stays out of the span', () => {
  const summary = summarizeShadow({
    now: NOW,
    clients: [client('cli-a')],
    rows: [
      row('cli-a', 'payment-failed', NOW - 20 * DAY),
      row('cli-a', 'payment-recovered', NOW),
      row('cli-a', 'subscription-resumed', NOW + 5 * DAY),
    ],
  });
  assert.deepEqual(codes(summary, 'cli-a'), ['future-dated']);
  const item = summary.clients[0];
  assert.equal(item.firstAt, iso(NOW - 20 * DAY));
  assert.equal(item.lastAt, iso(NOW));
  assert.equal(item.events.at(-1).at, iso(NOW + 5 * DAY));
  const ready = readyForAuto(summary);
  assert.equal(ready.ok, false);
  assert.equal(ready.reasons.includes('1 uventet funn'), true);
  assert.match(shadowReportNb(summary), /Tidsrom: 20 dager\./);
});

test('a numeric at is kept and an out-of-range at or service end is not thrown', () => {
  const nasty = {};
  Object.defineProperty(nasty, 'kind', { get() { throw new Error('bad row'); } });
  const summary = summarizeShadow({
    now: NOW,
    clients: [client('cli-a')],
    rows: [
      { kind: 'lifecycle-shadow', clientId: 'cli-a', event: 'payment-failed', at: NOW - 14 * DAY },
      { kind: 'lifecycle-shadow', clientId: 'cli-a', event: 'payment-recovered', at: NOW },
      { kind: 'lifecycle-shadow', clientId: 'cli-a', event: 'payment-failed', at: 9e15 },
      { kind: 'lifecycle-shadow', clientId: 'cli-a', event: 'subscription-ended', at: NOW - DAY, serviceEndsAt: 9e15 },
      nasty,
    ],
  });
  // The out-of-range at is skipped, and so is the ended row whose service end cannot be read.
  assert.equal(summary.skipped, 3);
  assert.equal(summary.clients[0].events[0].at, iso(NOW - 14 * DAY));
  assert.equal(summary.clients[0].events.some((event) => event.event === 'subscription-ended'), false);
  assert.equal(summary.clients[0].unexpected.some((item) => item.code === 'unreadable-service-end' && item.detail === '9000000000000000'), true);
  assert.equal(summary.clients[0].events.length, 2);
});

test('null, blank or zero days use the default, and a huge sinceDays is clamped', () => {
  const short = summarizeShadow({
    now: NOW,
    clients: [client('cli-a')],
    rows: [
      row('cli-a', 'payment-failed', NOW - DAY),
      row('cli-a', 'payment-recovered', NOW),
    ],
  });
  for (const minDays of [null, '', 0]) {
    const ready = readyForAuto(short, { minDays });
    assert.equal(ready.ok, false);
    assert.equal(ready.reasons[0], 'tidsrommet er kortere enn 14 dager');
  }
  const wide = summarizeShadow({
    now: NOW,
    clients: [client('cli-a')],
    rows: [
      row('cli-a', 'payment-failed', NOW - 14 * DAY),
      row('cli-a', 'payment-recovered', NOW),
    ],
  });
  assert.equal(readyForAuto(wide, { minDays: null }).ok, true);
  assert.equal(readyForAuto(wide, { minDays: '' }).ok, true);

  for (const sinceDays of [null, '', 0]) {
    assert.equal(summarizeShadow({ now: NOW, sinceDays, rows: [], clients: [] }).sinceDays, 30);
  }
  const fraction = summarizeShadow({ now: NOW, sinceDays: 0.2, rows: [], clients: [] });
  assert.equal(fraction.sinceDays, 1);
  const huge = summarizeShadow({
    now: NOW,
    sinceDays: 1e12,
    clients: [client('cli-a')],
    rows: [
      row('cli-a', 'payment-failed', NOW - 4000 * DAY),
      row('cli-a', 'payment-recovered', NOW - 10 * DAY),
    ],
  });
  assert.equal(huge.sinceDays, 3650);
  assert.equal(huge.since, iso(NOW - 3650 * DAY));
  assert.deepEqual(huge.clients[0].events.map((event) => event.event), ['payment-recovered']);
});

test('no usable now returns an empty summary and does not read the clock', () => {
  const summary = summarizeShadow({
    clients: [client('cli-a')],
    rows: [
      row('cli-a', 'payment-failed', NOW - DAY),
      null,
      { kind: 'note', clientId: 'cli-a', event: 'payment-failed', at: iso(NOW) },
    ],
  });
  assert.equal(summary.now, '');
  assert.equal(summary.since, '');
  assert.equal(summary.sinceDays, 30);
  assert.equal(summary.skipped, 2);
  assert.deepEqual(summary.clients, []);
  assert.deepEqual(summary.testClients, []);

  const far = summarizeShadow({
    now: 9e15,
    sinceDays: 1e12,
    clients: [client('cli-a')],
    rows: [row('cli-a', 'payment-failed', NOW - DAY)],
  });
  assert.equal(far.now, '');
  assert.equal(far.since, '');
  assert.equal(far.sinceDays, 3650);
  assert.deepEqual(far.clients, []);
  assert.equal(far.skipped, 1);
});

test('skipped rows keep automatic off and the Ikke klar line says so', () => {
  const summary = summarizeShadow({
    now: NOW,
    clients: [client('cli-a')],
    rows: [
      null,
      null,
      row('cli-a', 'payment-failed', NOW - 20 * DAY),
      row('cli-a', 'payment-recovered', NOW),
    ],
  });
  const ready = readyForAuto(summary);
  assert.equal(ready.ok, false);
  assert.equal(ready.reasons.includes('2 rader kunne ikke leses'), true);
  const last = shadowReportNb(summary).split('\n').at(-1);
  assert.equal(last.startsWith('Ikke klar:'), true);
  assert.equal(last.includes('2 rader kunne ikke leses'), true);

  const one = summarizeShadow({
    now: NOW,
    clients: [client('cli-a')],
    rows: [null, row('cli-a', 'payment-failed', NOW - 20 * DAY), row('cli-a', 'payment-recovered', NOW)],
  });
  assert.equal(readyForAuto(one).reasons.includes('1 rad kunne ikke leses'), true);
});

test('equal timestamps sort by event name so input order does not matter', () => {
  const at = NOW - 4 * DAY;
  const forward = [
    row('cli-a', 'payment-recovered', at),
    row('cli-a', 'payment-failed', at),
    row('cli-a', 'subscription-resumed', at + DAY),
    row('cli-a', 'subscription-ended', at + DAY, { serviceEndsAt: iso(NOW + DAY) }),
  ];
  const clients = [client('cli-a')];
  const first = summarizeShadow({ rows: forward, clients, now: NOW });
  const second = summarizeShadow({ rows: forward.slice().reverse(), clients, now: NOW });
  assert.deepEqual(first, second);
  assert.deepEqual(first.clients[0].events.map((event) => event.event), [
    'payment-failed',
    'payment-recovered',
    'subscription-ended',
    'subscription-resumed',
  ]);
});

test('a subscription end followed by a resume is not an active-client end', () => {
  const past = iso(NOW - 2 * DAY);
  const summary = summarizeShadow({
    now: NOW,
    clients: [client('cli-back'), client('cli-still')],
    rows: [
      row('cli-back', 'subscription-ended', NOW - 5 * DAY, { serviceEndsAt: past }),
      row('cli-back', 'subscription-resumed', NOW - DAY),
      row('cli-still', 'subscription-resumed', NOW - 6 * DAY),
      row('cli-still', 'subscription-ended', NOW - 4 * DAY, { serviceEndsAt: past }),
    ],
  });
  assert.equal(codes(summary, 'cli-back').includes('end-before-now-but-active'), false);
  assert.equal(codes(summary, 'cli-still').includes('end-before-now-but-active'), true);
});

test('a client record that cannot be read is unexpected', () => {
  const nasty = client('cli-throw');
  Object.defineProperty(nasty, 'delivery', { get() { throw new Error('bad record'); } });
  const summary = summarizeShadow({
    now: NOW,
    clients: [nasty],
    rows: [
      row('cli-throw', 'payment-failed', NOW - 14 * DAY),
      row('cli-throw', 'payment-recovered', NOW),
    ],
  });
  assert.equal(codes(summary, 'cli-throw').includes('state-unreadable'), true);
  assert.equal(summary.clients[0].expected, false);
});

test('an event named __proto__ keeps its own count', () => {
  const summary = summarizeShadow({
    now: NOW,
    clients: [client('cli-a')],
    rows: [
      row('cli-a', '__proto__', NOW - 16 * DAY),
      row('cli-a', '__proto__', NOW),
      row('cli-a', 'payment-failed', NOW - 16 * DAY),
      row('cli-a', 'payment-recovered', NOW),
    ],
  });
  const counts = summary.clients[0].counts;
  assert.equal(Object.getPrototypeOf(counts), null);
  assert.equal(counts['__proto__'], 2);
  assert.equal(counts['payment-failed'], 1);
  assert.equal(counts['payment-recovered'], 1);
});

test('the report caps each line and the total, lists five ids, and hides addresses', () => {
  const mark = '\u4e00'.repeat(180);
  const clients = Array.from({ length: 30 }, (_, index) => ({
    clientId: `${mark}${String(index).padStart(2, '0')}`,
    firstAt: iso(NOW - 20 * DAY),
    lastAt: iso(NOW),
    events: [],
    counts: { 'payment-failed': 1 },
    expected: true,
    unexpected: [],
  }));
  clients.push({
    clientId: 'owner@example.invalid',
    firstAt: iso(NOW - 20 * DAY),
    lastAt: iso(NOW),
    events: [],
    counts: { 'user@example.invalid': 1 },
    expected: false,
    unexpected: [{ code: 'unknown-event', detail: 'user@example.invalid 2026-06-01' }],
  });
  const testClients = [
    ...Array.from({ length: 7 }, (_, index) => ({
      clientId: `test-${index}`,
      firstAt: iso(NOW),
      lastAt: iso(NOW),
      events: [],
      counts: {},
      expected: true,
      unexpected: [],
    })),
    {
      clientId: 'hidden@example.invalid',
      firstAt: iso(NOW),
      lastAt: iso(NOW),
      events: [],
      counts: {},
      expected: true,
      unexpected: [],
    },
  ];
  const open = Array.from({ length: 7 }, (_, index) => ({
    clientId: `pay-${index}`,
    firstAt: iso(NOW - 20 * DAY),
    lastAt: iso(NOW),
    events: [
      { event: 'payment-failed', at: iso(NOW - 20 * DAY), serviceEndsAt: '' },
      { event: 'payment-failed', at: iso(NOW), serviceEndsAt: '' },
    ],
    counts: { 'payment-failed': 2 },
    expected: true,
    unexpected: [],
  }));
  const text = shadowReportNb({
    now: iso(NOW),
    since: iso(NOW - 30 * DAY),
    sinceDays: 30,
    skipped: 0,
    clients: [...open, ...clients],
    testClients,
  });
  const lines = text.split('\n');
  assert.ok(lines.every((line) => line.length <= 200));
  assert.ok(Buffer.byteLength(text) <= 8192);
  assert.equal(text.includes('@'), false);
  assert.equal(text.includes('owner@example.invalid'), false);
  assert.equal(text.includes('hidden@example.invalid'), false);
  assert.equal(text.includes('user@example.invalid'), false);
  assert.equal(text.includes('og 3 til'), true);
  assert.equal(text.includes('test-6'), false);
  const ready = readyForAuto({ clients: open, testClients: [], skipped: 0 });
  assert.equal(ready.ok, false);
  assert.match(ready.reasons.join(' '), /pay-0, pay-1, pay-2, pay-3, pay-4 og 2 til/);
  assert.equal(ready.reasons.join(' ').includes('pay-6'), false);
});

test('a long list of clients still yields a span', () => {
  const clients = Array.from({ length: 150000 }, (_, index) => ({
    clientId: `cli-${index}`,
    firstAt: index === 0 ? iso(NOW - 20 * DAY) : iso(NOW - DAY),
    lastAt: iso(NOW),
    events: [],
    counts: {},
    expected: true,
    unexpected: [],
  }));
  const started = Date.now();
  const ready = readyForAuto({
    now: iso(NOW),
    since: iso(NOW - 30 * DAY),
    sinceDays: 30,
    skipped: 0,
    clients,
    testClients: [],
  });
  const elapsed = Date.now() - started;
  assert.equal(ready.ok, true);
  assert.ok(elapsed < 2000);
  assert.match(shadowReportNb({
    now: iso(NOW),
    since: iso(NOW - 30 * DAY),
    sinceDays: 30,
    skipped: 0,
    clients,
    testClients: [],
  }), /Tidsrom: 20 dager\./);
});

test('a date-time without a zone is read as UTC', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const modulePath = fileURLToPath(new URL('../lib/lifecycle-shadow-report.js', import.meta.url));
  const read = (zone) => {
    const code = `
      process.env.TZ = ${JSON.stringify(zone)};
      const { summarizeShadow } = await import(${JSON.stringify(modulePath)});
      const summary = summarizeShadow({
        now: '2026-12-09T00:00:00.000Z',
        sinceDays: 30,
        clients: [{ id: 'cli-zone' }],
        rows: [{
          kind: 'lifecycle-shadow',
          clientId: 'cli-zone',
          event: 'payment-failed',
          at: '2026-12-08 10:00:00',
          serviceEndsAt: '2026-12-20 08:30:00',
        }],
      });
      const event = summary.clients[0] && summary.clients[0].events[0];
      process.stdout.write(event ? event.at + ' ' + event.serviceEndsAt : '');
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
    assert.equal(result.status, 0);
    return result.stdout;
  };
  const tokyo = read('Asia/Tokyo');
  const utc = read('UTC');
  assert.equal(tokyo, utc);
  assert.equal(tokyo, '2026-12-08T10:00:00.000Z 2026-12-20T08:30:00.000Z');
});

test('the verdict line keeps the further-id count', () => {
  const stem = 'k'.repeat(60);
  const clients = Array.from({ length: 8 }, (_, index) => ({
    clientId: `${stem}-${index}`,
    firstAt: iso(NOW - 20 * DAY),
    lastAt: iso(NOW),
    events: [
      { event: 'payment-failed', at: iso(NOW - 20 * DAY), serviceEndsAt: '' },
    ],
    counts: { 'payment-failed': 1 },
    expected: true,
    unexpected: [],
  }));
  const lines = shadowReportNb({
    now: iso(NOW),
    since: iso(NOW - 30 * DAY),
    sinceDays: 30,
    skipped: 0,
    clients,
    testClients: [],
  }).split('\n');
  const verdict = lines.at(-1);
  assert.equal(lines.every((line) => line.length <= 200), true);
  assert.equal(verdict.startsWith('Ikke klar:'), true);
  assert.ok(verdict.length <= 200);
  assertIdCount(verdict, stem, 8);
});

// Ids shown on a line plus the count after "og" must add up to the number of ids.
function assertIdCount(line, stem, total) {
  const shown = (line.match(new RegExp(stem, 'g')) || []).length;
  const more = /og (\d+) til\.$/.exec(line);
  assert.ok(more, line);
  assert.equal(shown + Number(more[1]), total, line);
}

test('three ids of 190 characters: one is shown cut with an ellipsis and two are counted as left out', () => {
  const stem = 'q'.repeat(190);
  const clients = Array.from({ length: 3 }, (_, index) => ({
    clientId: `${stem}${index}`.slice(0, 190),
    firstAt: iso(NOW - 20 * DAY),
    lastAt: iso(NOW),
    events: [{ event: 'payment-failed', at: iso(NOW - 20 * DAY), serviceEndsAt: '' }],
    counts: { 'payment-failed': 1 },
    expected: true,
    unexpected: [],
  }));
  clients[1].clientId = `${'r'.repeat(189)}1`;
  clients[2].clientId = `${'s'.repeat(189)}2`;
  const lines = shadowReportNb({
    now: iso(NOW), since: iso(NOW - 30 * DAY), sinceDays: 30, skipped: 0, clients, testClients: [],
  }).split('\n');
  const verdict = lines.at(-1);
  assert.equal(lines.every((line) => line.length <= 200), true);
  assert.match(verdict, /\u2026 og 2 til\.$/);
  assert.equal((verdict.match(/q{100,}/g) || []).length, 1);
  assert.equal(/r{20}|s{20}/.test(verdict), false);
  const reasons = readyForAuto({ clients, skipped: 0 }).reasons.join(' ');
  assert.match(reasons, /\u2026 og 2 til$/);
});

test('test clients with long ids keep a right count on the head line', () => {
  const stem = 'z'.repeat(60);
  const testClients = Array.from({ length: 8 }, (_, index) => ({
    clientId: `${stem}-${index}`, firstAt: '', lastAt: '', events: [], counts: {}, expected: true, unexpected: [],
  }));
  const lines = shadowReportNb({
    now: iso(NOW), since: iso(NOW - 30 * DAY), sinceDays: 30, skipped: 0, clients: [], testClients,
  }).split('\n');
  const head = lines.find((line) => line.startsWith('Kunder:'));
  assert.ok(head.length <= 200);
  assertIdCount(head, stem, 8);
});

test('a service end that is present but not a readable time is unreadable', () => {
  const bad = [Number.NaN, new Date(Number.NaN), 9e15, Infinity, {}, [], true];
  const rows = bad.map((value, index) => row('cli-end', 'subscription-ended', NOW - (index + 1) * DAY, { serviceEndsAt: value }));
  const summary = summarizeShadow({ now: NOW, clients: [client('cli-end')], rows });
  assert.equal(summary.skipped, bad.length);
  const found = summary.clients[0].unexpected.filter((item) => item.code === 'unreadable-service-end');
  assert.equal(found.length, bad.length);
  assert.deepEqual(summary.clients[0].events, []);
  const other = summarizeShadow({
    now: NOW,
    clients: [client('cli-a')],
    rows: [row('cli-a', 'payment-failed', NOW - DAY, { serviceEndsAt: {} }), row('cli-a', 'payment-failed', NOW - 2 * DAY, { serviceEndsAt: null })],
  });
  assert.equal(other.skipped, 1);
  assert.equal(other.clients[0].events.length, 1);
});

test('a service end detail drops every control character and the line separators', () => {
  const dirty = `ab\u0000c\u0007d\re\nf\u2028g\u2029h\u0085i\u007fj`;
  const summary = summarizeShadow({
    now: NOW,
    clients: [client('cli-end')],
    rows: [row('cli-end', 'subscription-ended', NOW - DAY, { serviceEndsAt: dirty })],
  });
  const detail = summary.clients[0].unexpected.find((item) => item.code === 'unreadable-service-end').detail;
  assert.equal(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(detail), false);
  assert.equal(detail, 'ab c d e f g h i j');
  const text = shadowReportNb(summary);
  assert.equal(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/.test(text), false);
});

test('an unreadable service end is skipped and an ended row reports it', () => {
  const summary = summarizeShadow({
    now: NOW,
    clients: [client('cli-pay'), client('cli-end'), client('cli-blank')],
    rows: [
      row('cli-pay', 'payment-failed', NOW - 16 * DAY, { serviceEndsAt: 'ikke-en-dato' }),
      row('cli-pay', 'payment-recovered', NOW - 14 * DAY),
      row('cli-end', 'subscription-ended', NOW - 10 * DAY, { serviceEndsAt: 'ikke-en-dato' }),
      row('cli-blank', 'subscription-ended', NOW - 10 * DAY, { serviceEndsAt: '' }),
      row('cli-blank', 'payment-failed', NOW - 20 * DAY),
      row('cli-blank', 'payment-recovered', NOW - 12 * DAY),
    ],
  });
  assert.equal(summary.skipped, 2);
  const pay = summary.clients.find((item) => item.clientId === 'cli-pay');
  assert.deepEqual(pay.events.map((event) => event.event), ['payment-recovered']);
  const ended = summary.clients.find((item) => item.clientId === 'cli-end');
  assert.equal(ended.expected, false);
  const finding = ended.unexpected.find((item) => item.code === 'unreadable-service-end');
  assert.ok(finding);
  assert.equal(finding.detail, 'ikke-en-dato');
  assert.equal(ended.events.some((event) => event.event === 'subscription-ended' && event.serviceEndsAt === ''), false);
  const blank = summary.clients.find((item) => item.clientId === 'cli-blank');
  assert.equal(blank.expected, true);
  assert.equal(blank.events.find((event) => event.event === 'subscription-ended').serviceEndsAt, '');
  assert.equal(codes(summary, 'cli-blank').includes('unreadable-service-end'), false);
});
