import test from 'node:test';
import assert from 'node:assert/strict';
import {
  availableOutcomes,
  outcomeLabel,
  pickNextUp,
  resurfaceAt,
} from '../lib/sales-next-up.js';
import { salesFocusEntries } from '../lib/sales-playbook.js';

const at = (iso) => Date.parse(iso);
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** Tue 20 Oct 2026 12:00 Oslo (CEST). */
const NOW = at('2026-10-20T10:00:00.000Z');

function client(overrides = {}) {
  return {
    id: 'c1',
    product: 'asoldi',
    status: 'active',
    businessName: 'Test Kunde AS',
    contactPerson: 'Kari Nordmann',
    contactEmail: 'kari@example.invalid',
    contactPhone: '22 00 00 01',
    ownerId: 'sales:abc',
    agreedTime: true,
    meetingAt: '2026-10-22T12:00:00.000Z',
    meetingDurationMinutes: 60,
    createdAt: '2026-10-18T10:00:00.000Z',
    reminders: { thankYouSentAt: '2026-10-19T10:00:00.000Z' },
    ...overrides,
    progression: {
      meetingHeld: false,
      offerSent: false,
      contractSigned: false,
      paymentReceived: false,
      ...(overrides.progression || {}),
    },
  };
}

/** No meeting time yet: the Møte row is due from the booking time. */
function unscheduled(id, bookedAt, overrides = {}) {
  return client({
    id,
    agreedTime: false,
    meetingAt: '',
    createdAt: bookedAt,
    myphoner: { leadId: `lead-${id}` },
    ...overrides,
  });
}

/** Meeting held; the offer is due 24 hours after the meeting. */
function held(id, meetingAt, overrides = {}) {
  return client({ id, meetingAt, progression: { meetingHeld: true }, ...overrides });
}

function fixture() {
  return [
    unscheduled('a', '2026-10-15T08:00:00.000Z'), // 5 d 2 h overdue
    unscheduled('b', '2026-10-18T08:00:00.000Z', { ownerId: 'sales:xyz' }), // 2 d 2 h overdue
    held('e', '2026-10-19T08:00:00.000Z'), // offer due 20 Oct 08:00Z, 2 h overdue
    held('c', '2026-10-20T08:00:00.000Z'), // offer due 21 Oct 08:00Z
    client({ id: 'd' }), // meeting 22 Oct 12:00Z, read-up row
  ];
}

const ids = (items) => items.map((item) => item.clientId);

test('next is the longest overdue action with the full item shape', () => {
  const result = pickNextUp(fixture(), { now: NOW, isAdmin: true });
  assert.deepEqual(result.next, {
    clientId: 'a',
    clientName: 'Test Kunde AS',
    categoryId: 'confirm',
    categoryLabel: 'Venter møtebekreftelse',
    actionKey: 'na-meeting-a',
    actionLabel: 'Hold møtet',
    dueAt: '2026-10-15T08:00:00.000Z',
    overdueMs: 5 * DAY + 2 * HOUR,
    state: 'overdue',
  });
});

test('now accepts an ISO string and gives the same answer as milliseconds', () => {
  const fromIso = pickNextUp(fixture(), { now: '2026-10-20T10:00:00.000Z', isAdmin: true });
  const fromMs = pickNextUp(fixture(), { now: NOW, isAdmin: true });
  assert.deepEqual(fromIso, fromMs);
});

test('upNext holds the following three in time order, overdue before upcoming', () => {
  const result = pickNextUp(fixture(), { now: NOW, isAdmin: true });
  assert.deepEqual(ids(result.upNext), ['b', 'e', 'c']);
  assert.equal(result.upNext.length, 3);
  assert.deepEqual(result.upNext.map((item) => item.state), ['overdue', 'overdue', 'due']);
  assert.equal(result.upNext[1].actionLabel, 'Klargjør tilbud');
  assert.equal(result.upNext[1].overdueMs, 2 * HOUR);
  assert.equal(result.upNext[2].overdueMs, 0);
});

test('pastDue lists every overdue action except next, most overdue first', () => {
  const result = pickNextUp(fixture(), { now: NOW, isAdmin: true });
  assert.deepEqual(ids(result.pastDue), ['b', 'e']);
  assert.ok(!result.pastDue.some((item) => item.clientId === result.next.clientId));
  assert.ok(result.pastDue.every((item) => item.overdueMs > 0 && item.state === 'overdue'));
  assert.ok(result.pastDue[0].overdueMs > result.pastDue[1].overdueMs);
});

test('counts are totals per board category plus pastDue', () => {
  const result = pickNextUp(fixture(), { now: NOW, isAdmin: true });
  assert.deepEqual(result.counts, {
    confirm: 2,
    reminders: 0,
    meetingsToday: 1,
    offer: 2,
    signature: 0,
    won: 0,
    pastDue: 3,
  });
  assert.ok(!('assign' in result.counts));
});

test('a viewer without overdue work gets the soonest upcoming action as next', () => {
  const result = pickNextUp([held('c', '2026-10-20T08:00:00.000Z'), client({ id: 'd' })], { now: NOW, repKey: 'abc' });
  assert.equal(result.next.clientId, 'c');
  assert.equal(result.next.overdueMs, 0);
  assert.deepEqual(ids(result.upNext), ['d']);
  assert.deepEqual(result.pastDue, []);
  assert.equal(result.counts.pastDue, 0);
});

test('entriesByClient lists every open action per client, not only the top four', () => {
  const result = pickNextUp(fixture(), { now: NOW, isAdmin: true });
  assert.deepEqual(Object.keys(result.entriesByClient).sort(), ['a', 'b', 'c', 'd', 'e']);
  const top = new Set([result.next, ...result.upNext].map((item) => item.clientId));
  assert.equal(top.has('d'), false);
  assert.equal(result.entriesByClient.d.length >= 1, true);
  assert.equal(result.entriesByClient.d[0].clientId, 'd');
  assert.deepEqual(result.entriesByClient.a[0], result.next);
  const all = Object.values(result.entriesByClient).flat();
  assert.equal(all.length, result.counts.confirm + result.counts.reminders + result.counts.meetingsToday + result.counts.offer + result.counts.signature + result.counts.won);
});

test('entriesByClient follows the viewer: a rep gets only their own clients', () => {
  const rep = pickNextUp(fixture(), { now: NOW, repKey: 'abc' });
  assert.equal('b' in rep.entriesByClient, false);
  assert.equal('a' in rep.entriesByClient, true);
});

test('a visible client without open actions has an empty list', () => {
  const result = pickNextUp([client({ id: 'z' })], { now: NOW, isAdmin: true, entriesFor: () => [] });
  assert.deepEqual(result.entriesByClient.z, []);
});

test('ties on the due time are ordered by client id, whatever the input order', () => {
  const rows = ['z', 'm', 'q', 'a'].map((id) => unscheduled(id, '2026-10-17T08:00:00.000Z'));
  const forward = pickNextUp(rows, { now: NOW, isAdmin: true });
  const backward = pickNextUp([...rows].reverse(), { now: NOW, isAdmin: true });
  assert.equal(forward.next.clientId, 'a');
  assert.deepEqual(ids(forward.upNext), ['m', 'q', 'z']);
  assert.deepEqual(forward, backward);
});

test('a rep only sees the clients they own', () => {
  const abc = pickNextUp(fixture(), { now: NOW, repKey: 'abc' });
  assert.equal(abc.next.clientId, 'a');
  assert.ok(![abc.next, ...abc.upNext, ...abc.pastDue].some((item) => item.clientId === 'b'));
  assert.deepEqual(ids(abc.pastDue), ['e']);

  const xyz = pickNextUp(fixture(), { now: NOW, repKey: 'xyz' });
  assert.equal(xyz.next.clientId, 'b');
  assert.deepEqual(xyz.upNext, []);
  assert.deepEqual(xyz.pastDue, []);

  const prefixed = pickNextUp(fixture(), { now: NOW, repKey: 'sales:xyz' });
  assert.deepEqual(prefixed, xyz);
});

test('admin sees every owner; a rep without a key sees nothing', () => {
  const admin = pickNextUp(fixture(), { now: NOW, isAdmin: true });
  assert.equal(admin.counts.confirm, 2);
  const noKey = pickNextUp(fixture(), { now: NOW });
  assert.equal(noKey.next, null);
  assert.deepEqual(noKey.upNext, []);
  const wrongKey = pickNextUp(fixture(), { now: NOW, repKey: 'nobody' });
  assert.equal(wrongKey.next, null);
});

test('an unassigned client goes to toAssign for the admin only', () => {
  const rows = [
    ...fixture(),
    client({ id: 'u2', ownerId: '', meetingAt: '2026-10-23T12:00:00.000Z' }),
    client({ id: 'u1', ownerId: '', meetingAt: '2026-10-21T12:00:00.000Z' }),
  ];
  const admin = pickNextUp(rows, { now: NOW, isAdmin: true });
  assert.deepEqual(ids(admin.toAssign), ['u1', 'u2']);
  assert.deepEqual(admin.toAssign[0], {
    clientId: 'u1',
    clientName: 'Test Kunde AS',
    categoryId: '',
    categoryLabel: 'Tildel selger',
    actionKey: 'assign',
    actionLabel: 'Tildel selger',
    dueAt: '2026-10-21T12:00:00.000Z',
    overdueMs: 0,
    state: 'assign',
  });
  assert.ok(![admin.next, ...admin.upNext, ...admin.pastDue].some((item) => item.clientId.startsWith('u')));

  const rep = pickNextUp(rows, { now: NOW, repKey: 'abc' });
  assert.deepEqual(rep.toAssign, []);
  assert.ok(![rep.next, ...rep.upNext, ...rep.pastDue].some((item) => item.clientId.startsWith('u')));
  assert.deepEqual(pickNextUp(rows, { now: NOW, repKey: '' }).toAssign, []);
});

test('clients off the board are skipped, also for the admin', () => {
  const rows = [
    unscheduled('a', '2026-10-15T08:00:00.000Z', { status: 'not-sold' }),
    unscheduled('b', '2026-10-15T08:00:00.000Z', { product: 'ssu' }),
    unscheduled('c', '2026-10-16T08:00:00.000Z', { ownerId: '', status: 'not-sold' }),
  ];
  for (const options of [{ isAdmin: true }, { repKey: 'abc' }]) {
    const result = pickNextUp(rows, { now: NOW, ...options });
    assert.equal(result.next, null);
    assert.deepEqual(result.toAssign, []);
    assert.equal(result.counts.confirm, 0);
  }
});

test('the items come from the board entries of the playbook', () => {
  const rows = fixture();
  const fromBoard = rows.flatMap((row) => salesFocusEntries(row, NOW, { isAdmin: true }))
    .filter((entry) => entry.state !== 'waiting' && entry.dueAt);
  const result = pickNextUp(rows, { now: NOW, isAdmin: true });
  const listed = [result.next, ...result.upNext];
  assert.equal(fromBoard.length, 5);
  for (const item of listed) {
    assert.ok(fromBoard.some((entry) => entry.client.id === item.clientId && entry.category === item.categoryId));
  }
});

test('the 5 000-client input is classified in one pass, one call per client', () => {
  const rows = [];
  for (let index = 0; index < 5000; index += 1) {
    const id = `k${String(index).padStart(4, '0')}`;
    rows.push(index % 2
      ? unscheduled(id, new Date(at('2026-10-01T08:00:00.000Z') + index * HOUR).toISOString())
      : held(id, new Date(at('2026-10-21T08:00:00.000Z') + index * HOUR).toISOString()));
  }
  const seen = new Map();
  const entriesFor = (row, nowMs, options) => {
    seen.set(row.id, (seen.get(row.id) || 0) + 1);
    return salesFocusEntries(row, nowMs, options);
  };
  const counted = pickNextUp(rows, { now: NOW, isAdmin: true, entriesFor });
  assert.equal(seen.size, 5000);
  assert.ok([...seen.values()].every((calls) => calls === 1));
  assert.equal(counted.counts.confirm, 2500);
  assert.equal(counted.counts.offer, 2500);
  assert.equal(counted.next.clientId, 'k0001');
  assert.deepEqual(ids(counted.upNext), ['k0003', 'k0005', 'k0007']);
  assert.equal(counted.pastDue.length, counted.counts.pastDue - 1);

  const plain = pickNextUp(rows, { now: NOW, isAdmin: true });
  assert.deepEqual(plain, counted);
});

test('a client that makes the entry source throw is skipped, the rest still answer', () => {
  const entriesFor = (row, nowMs, options) => {
    if (row.id === 'a') throw new Error('bad row');
    return salesFocusEntries(row, nowMs, options);
  };
  const result = pickNextUp(fixture(), { now: NOW, isAdmin: true, entriesFor });
  assert.equal(result.next.clientId, 'b');
});

test('bad input returns the empty result and never throws', () => {
  const empty = () => ({
    next: null,
    upNext: [],
    pastDue: [],
    counts: { confirm: 0, reminders: 0, meetingsToday: 0, offer: 0, signature: 0, won: 0, pastDue: 0 },
    toAssign: [],
    entriesByClient: {},
  });
  const badNow = [undefined, null, 'ikke en dato', NaN, Infinity, {}, [], true];
  for (const now of badNow) assert.deepEqual(pickNextUp(fixture(), { now, isAdmin: true }), empty(), String(now));
  for (const bad of [null, undefined, 'tekst', 42, {}, NaN]) {
    assert.deepEqual(pickNextUp(bad, { now: NOW, isAdmin: true }), empty());
  }
  assert.deepEqual(pickNextUp(fixture()), empty());
  assert.deepEqual(pickNextUp(fixture(), null), empty());
  assert.deepEqual(pickNextUp([null, 'x', 7, [], undefined, {}], { now: NOW, isAdmin: true }), empty());
  const nanDates = [client({ id: 'n1', agreedTime: true, meetingAt: 'not-a-date', createdAt: 'nope' })];
  const result = pickNextUp(nanDates, { now: NOW, isAdmin: true });
  assert.equal(result.next, null);
  assert.deepEqual(result.upNext, []);
});

test('resurfaceAt returns 09:00 Oslo after the due time, then every following day', () => {
  // Due Mon 19 Oct 2026 14:00 Oslo.
  const due = '2026-10-19T12:00:00.000Z';
  const first = resurfaceAt(due, at(due));
  assert.equal(new Date(first).toISOString(), '2026-10-20T07:00:00.000Z');
  const second = resurfaceAt(due, first);
  assert.equal(new Date(second).toISOString(), '2026-10-21T07:00:00.000Z');
  const third = resurfaceAt(due, second + 5 * HOUR);
  assert.equal(new Date(third).toISOString(), '2026-10-22T07:00:00.000Z');
});

test('resurfaceAt on the due day itself: before 09:00 the same morning, after it the next one', () => {
  const early = resurfaceAt('2026-10-19T04:00:00.000Z', at('2026-10-19T04:30:00.000Z')); // 06:00 Oslo
  assert.equal(new Date(early).toISOString(), '2026-10-19T07:00:00.000Z');
  const late = resurfaceAt('2026-10-19T12:00:00.000Z', at('2026-10-19T12:30:00.000Z'));
  assert.equal(new Date(late).toISOString(), '2026-10-20T07:00:00.000Z');
});

test('resurfaceAt at the 09:00 boundary moves on to the next day', () => {
  const nine = at('2026-10-20T07:00:00.000Z'); // 09:00 Oslo
  assert.equal(new Date(resurfaceAt('2026-10-19T12:00:00.000Z', nine - 1)).toISOString(), '2026-10-20T07:00:00.000Z');
  assert.equal(new Date(resurfaceAt('2026-10-19T12:00:00.000Z', nine)).toISOString(), '2026-10-21T07:00:00.000Z');
  assert.equal(new Date(resurfaceAt('2026-10-19T12:00:00.000Z', nine + 1)).toISOString(), '2026-10-21T07:00:00.000Z');
  // A due time of exactly 09:00 resurfaces the day after, not at once.
  assert.equal(new Date(resurfaceAt(nine, nine)).toISOString(), '2026-10-21T07:00:00.000Z');
});

test('resurfaceAt before the due time waits for the first 09:00 after it', () => {
  const result = resurfaceAt('2026-10-22T12:00:00.000Z', at('2026-10-20T10:00:00.000Z'));
  assert.equal(new Date(result).toISOString(), '2026-10-23T07:00:00.000Z');
});

test('resurfaceAt keeps 09:00 Oslo across the spring DST change (29 Mar 2026)', () => {
  const due = '2026-03-28T10:00:00.000Z'; // 11:00 CET
  const sat = resurfaceAt(due, at(due));
  assert.equal(new Date(sat).toISOString(), '2026-03-29T07:00:00.000Z'); // 09:00 CEST, 23 h after 09:00 CET
  const mon = resurfaceAt(due, sat);
  assert.equal(new Date(mon).toISOString(), '2026-03-30T07:00:00.000Z');
  // From the evening before: 09:00 CET (08:00Z) on the 28th is already past, the next is on the 29th.
  assert.equal(new Date(resurfaceAt('2026-03-27T20:00:00.000Z', at('2026-03-28T08:00:00.000Z'))).toISOString(), '2026-03-29T07:00:00.000Z');
  assert.equal(sat - at('2026-03-28T08:00:00.000Z'), 23 * HOUR);
});

test('resurfaceAt keeps 09:00 Oslo across the autumn DST change (25 Oct 2026)', () => {
  const due = '2026-10-24T10:00:00.000Z'; // 12:00 CEST
  const sun = resurfaceAt(due, at(due));
  assert.equal(new Date(sun).toISOString(), '2026-10-25T08:00:00.000Z'); // 09:00 CET, 25 h after 09:00 CEST
  assert.equal(sun - at('2026-10-24T07:00:00.000Z'), 25 * HOUR);
  const mon = resurfaceAt(due, sun);
  assert.equal(new Date(mon).toISOString(), '2026-10-26T08:00:00.000Z');
});

test('resurfaceAt answers the same whatever the host time zone says', () => {
  const previous = process.env.TZ;
  try {
    const answers = [];
    for (const zone of ['UTC', 'Pacific/Auckland', 'America/Los_Angeles']) {
      process.env.TZ = zone;
      answers.push(resurfaceAt('2026-10-19T12:00:00.000Z', at('2026-10-19T12:00:00.000Z')));
    }
    assert.deepEqual(new Set(answers).size, 1);
    assert.equal(new Date(answers[0]).toISOString(), '2026-10-20T07:00:00.000Z');
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test('resurfaceAt gives null for bad input', () => {
  for (const [due, now] of [[null, NOW], ['x', NOW], [NOW, null], [NOW, 'x'], [NaN, NOW], [NOW, NaN], [undefined, undefined], [{}, []]]) {
    assert.equal(resurfaceAt(due, now), null);
  }
});

const MEETING_AT = '2026-10-22T12:00:00.000Z';

function marked(kind, overrides = {}) {
  return client({
    meetingAt: MEETING_AT,
    salesPlaybook: {
      readUpAt: '',
      missedKind: kind,
      missedAt: '2026-10-21T08:00:00.000Z',
      missedMeetingAt: MEETING_AT,
      missedCalledAt: '',
      ...overrides,
    },
  });
}

test('outcomeLabel names a no-show, a skipped meeting and an unmarked one', () => {
  const now = at('2026-10-22T14:00:00.000Z');
  assert.equal(outcomeLabel(marked('noShow'), now), 'Møtte ikke opp');
  const unmarked = client({ meetingAt: '2026-10-19T10:00:00.000Z' });
  assert.equal(outcomeLabel(unmarked, at('2026-10-30T10:00:00.000Z')), 'Møtet ble ikke markert');
  assert.equal(outcomeLabel(client(), NOW), '');
});

test('outcomeLabel counts the days since the call was due for a skipped meeting', () => {
  // Marked Wed 21 Oct 10:00 Oslo; the call is due Thu 22 Oct 10:00 Oslo (08:00Z).
  const skipped = marked('skipped');
  assert.equal(outcomeLabel(skipped, at('2026-10-22T07:59:00.000Z')), 'Hoppet over');
  assert.equal(outcomeLabel(skipped, at('2026-10-22T09:00:00.000Z')), 'Hoppet over · ring forfalt 1 d');
  assert.equal(outcomeLabel(skipped, at('2026-10-23T07:59:00.000Z')), 'Hoppet over · ring forfalt 1 d');
  assert.equal(outcomeLabel(skipped, at('2026-10-23T08:00:00.000Z')), 'Hoppet over · ring forfalt 1 d');
  assert.equal(outcomeLabel(skipped, at('2026-10-25T09:00:00.000Z')), 'Hoppet over · ring forfalt 3 d');
  assert.equal(outcomeLabel(skipped, at('2026-10-29T08:00:00.000Z')), 'Hoppet over · ring forfalt 7 d');
});

test('outcomeLabel counts from the second call once the first one was made', () => {
  const called = marked('skipped', { missedCalledAt: '2026-10-22T08:05:00.000Z' });
  // Second call is due Sat 24 Oct 10:00 Oslo (08:00Z), two days after the first call.
  assert.equal(outcomeLabel(called, at('2026-10-24T07:00:00.000Z')), 'Hoppet over');
  assert.equal(outcomeLabel(called, at('2026-10-27T09:00:00.000Z')), 'Hoppet over · ring forfalt 3 d');
});

test('outcomeLabel says Sekundær for a secondary client and nothing off the board', () => {
  assert.equal(outcomeLabel(client({ status: 'secondary', secondaryInterest: 'video' }), NOW), 'Sekundær');
  assert.equal(outcomeLabel(marked('noShow', {}), at('2026-10-22T14:00:00.000Z')), 'Møtte ikke opp');
  assert.equal(outcomeLabel({ ...marked('noShow'), status: 'not-sold' }, NOW), '');
  assert.equal(outcomeLabel({ ...marked('noShow'), product: 'ssu' }, NOW), '');
});

test('outcomeLabel returns an empty label for bad input', () => {
  for (const bad of [null, undefined, 'x', 3, [], {}]) assert.equal(outcomeLabel(bad, NOW), '');
  assert.equal(outcomeLabel(marked('noShow'), null), '');
  assert.equal(outcomeLabel(marked('noShow'), 'ikke en dato'), '');
  assert.equal(outcomeLabel(marked('noShow'), NaN), '');
});

const keysOf = (list) => list.map((item) => item.key);

test('availableOutcomes before the meeting time has no Ikke møtt', () => {
  const list = availableOutcomes(client({ meetingAt: MEETING_AT }), at('2026-10-22T11:59:00.000Z'));
  assert.deepEqual(list, [
    { key: 'notSold', label: 'Ikke solgt' },
    { key: 'secondary', label: 'Sekundær' },
    { key: 'skip', label: 'Skip' },
  ]);
});

test('availableOutcomes offers Ikke møtt from the meeting time on, in the fixed order', () => {
  const list = availableOutcomes(client({ meetingAt: MEETING_AT }), at(MEETING_AT));
  assert.deepEqual(list.map((item) => item.label), ['Ikke solgt', 'Sekundær', 'Ikke møtt', 'Skip']);
  assert.deepEqual(keysOf(list), ['notSold', 'secondary', 'noShow', 'skip']);
  const later = availableOutcomes(client({ meetingAt: MEETING_AT }), at('2026-10-23T09:00:00.000Z'));
  assert.deepEqual(later, list);
});

test('availableOutcomes drops Ikke møtt once the meeting is marked or held', () => {
  const now = at('2026-10-22T14:00:00.000Z');
  assert.ok(!keysOf(availableOutcomes(marked('noShow'), now)).includes('noShow'));
  assert.ok(!keysOf(availableOutcomes(marked('skipped'), now)).includes('noShow'));
  assert.ok(!keysOf(availableOutcomes(held('h', MEETING_AT), now)).includes('noShow'));
  const stale = marked('skipped', { missedMeetingAt: '2026-10-10T10:00:00.000Z' });
  assert.ok(keysOf(availableOutcomes(stale, now)).includes('noShow'));
});

test('availableOutcomes has no Ikke møtt without a booked meeting time', () => {
  const list = availableOutcomes(unscheduled('u', '2026-10-15T08:00:00.000Z'), NOW);
  assert.deepEqual(keysOf(list), ['notSold', 'secondary']);
});

test('availableOutcomes offers Skip only for a booked, unheld, unmarked meeting', () => {
  const now = at('2026-10-22T14:00:00.000Z');
  assert.ok(keysOf(availableOutcomes(client({ meetingAt: MEETING_AT }), at('2026-10-21T08:00:00.000Z'))).includes('skip'));
  assert.ok(!keysOf(availableOutcomes(unscheduled('u', '2026-10-15T08:00:00.000Z'), NOW)).includes('skip'));
  assert.ok(!keysOf(availableOutcomes(client({ meetingAt: MEETING_AT, agreedTime: false }), NOW)).includes('skip'));
  assert.ok(!keysOf(availableOutcomes(held('h', MEETING_AT), now)).includes('skip'));
  assert.ok(!keysOf(availableOutcomes(client({ meetingAt: MEETING_AT, progression: { offerSent: true } }), now)).includes('skip'));
  assert.ok(!keysOf(availableOutcomes(marked('noShow'), now)).includes('skip'));
  assert.ok(!keysOf(availableOutcomes(marked('skipped'), now)).includes('skip'));
  const before = marked('skipped');
  assert.ok(!keysOf(availableOutcomes(before, at('2026-10-21T08:00:00.000Z'))).includes('skip'));
  const stale = marked('skipped', { missedMeetingAt: '2026-10-10T10:00:00.000Z' });
  assert.ok(keysOf(availableOutcomes(stale, now)).includes('skip'));
});

test('availableOutcomes leaves out Sekundær for a secondary client', () => {
  const list = availableOutcomes(client({ status: 'secondary', secondaryInterest: 'video' }), NOW);
  assert.deepEqual(keysOf(list), ['notSold', 'skip']);
});

test('availableOutcomes is empty for clients off the board and for bad input', () => {
  assert.deepEqual(availableOutcomes(client({ status: 'not-sold' }), NOW), []);
  assert.deepEqual(availableOutcomes(client({ product: 'ssu' }), NOW), []);
  for (const bad of [null, undefined, 'x', 3, []]) assert.deepEqual(availableOutcomes(bad, NOW), []);
  assert.deepEqual(availableOutcomes(client(), null), []);
  assert.deepEqual(availableOutcomes(client(), 'ikke en dato'), []);
});

test('a reminder created after its due time is "send now", not overdue', () => {
  const clients = [
    client({
      id: 'r1',
      nextActions: [
        { id: 'r1', presetKey: 'sms1h', dueAt: '2026-10-21T07:00:00.000Z', createdAt: '2026-10-21T09:00:00.000Z' },
      ],
    }),
  ];
  const result = pickNextUp(clients, { now: at('2026-10-21T10:00:00.000Z'), isAdmin: true });
  assert.equal(result.counts.pastDue, 0);
  assert.notEqual(result.next?.state, 'overdue');
  assert.equal(result.next?.overdueMs ?? 0, 0);
});

test('a time text without zone is read as Oslo time whatever the host zone', () => {
  const saved = process.env.TZ;
  try {
    const answers = ['UTC', 'America/Los_Angeles', 'Asia/Tokyo'].map((zone) => {
      process.env.TZ = zone;
      return resurfaceAt('2026-03-29T10:00:00', at('2026-03-29T00:00:00.000Z'));
    });
    assert.equal(new Set(answers).size, 1);
    assert.notEqual(answers[0], null);
  } finally {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  }
});
