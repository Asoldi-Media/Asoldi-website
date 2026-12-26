// The next-action card keeps its item (pin), moves on when the item is gone, and shows
// each rep only their own clients. Pure helpers, no browser.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { GONE_NOTE, addTick, dropTick, itemKey, repOwnerKeys, resolvePin, statusMapFor, tickedCall, upNextRows } from '../lib/sales-next-up-view.js';
import { availableOutcomes, pickNextUp } from '../lib/sales-next-up.js';

/** Tue 20 Oct 2026 12:00 Oslo (CEST). */
const NOW = Date.parse('2026-10-20T10:00:00.000Z');

const row = (clientId, actionKey = 'meeting', categoryId = 'meetingsToday') => ({
  clientId,
  clientName: `Kunde ${clientId}`,
  categoryId,
  categoryLabel: 'Møter',
  actionKey,
  actionLabel: 'Møte',
  dueAt: '2026-10-20T09:00:00.000Z',
  overdueMs: 0,
  state: 'due',
});

function client(id, ownerId, overrides = {}) {
  return {
    id,
    product: 'asoldi',
    status: 'active',
    businessName: `Kunde ${id}`,
    contactPerson: 'Kari Nordmann',
    contactEmail: `${id}@example.invalid`,
    contactPhone: '22 00 00 01',
    ownerId,
    agreedTime: true,
    meetingAt: '2026-10-21T12:00:00.000Z',
    meetingDurationMinutes: 60,
    createdAt: '2026-10-18T10:00:00.000Z',
    reminders: { thankYouSentAt: '2026-10-19T10:00:00.000Z' },
    ...overrides,
    progression: { meetingHeld: false, offerSent: false, contractSigned: false, paymentReceived: false, ...(overrides.progression || {}) },
  };
}

test('itemKey is stable and empty without an item', () => {
  assert.equal(itemKey(row('a')), 'a:meetingsToday:meeting');
  assert.equal(itemKey(null), '');
  assert.equal(itemKey(undefined), '');
});

const none = { next: null, upNext: [], pastDue: [] };
const listOf = (...items) => {
  const byClient = {};
  for (const item of items) (byClient[item.clientId] ||= []).push(item);
  return byClient;
};
const resolve = (overrides) => resolvePin({ picked: none, entriesByClient: {}, ...overrides });

test('without a pin the picked next item is pinned straight away', () => {
  const a = row('a');
  const out = resolve({ picked: { next: a }, entriesByClient: listOf(a) });
  assert.equal(out.shown, a);
  assert.equal(out.pinnedKey, itemKey(a));
  assert.equal(out.held, null);
  assert.equal(out.notice, '');
  assert.equal(resolve({}).shown, null);
});

test('the pinned item stays on the card when another action becomes the picked next', () => {
  const a = row('a');
  const b = row('b');
  const out = resolve({ pinnedKey: itemKey(a), lastItem: a, picked: { next: b, upNext: [a] }, entriesByClient: listOf(b, a) });
  assert.equal(out.shown, a);
  assert.equal(out.pinnedKey, itemKey(a));
});

test('a reload gives new objects with the same key: the card shows the fresh one', () => {
  const before = row('a');
  const reloaded = { ...row('a'), overdueMs: 5 * 60 * 1000 };
  const out = resolve({ pinnedKey: itemKey(before), lastItem: before, picked: { next: row('b') }, entriesByClient: listOf(row('b'), reloaded) });
  assert.equal(out.shown, reloaded);
});

test('a pinned action outside the top four keeps its pin (real picker output)', () => {
  const clients = [
    client('a1', 'sales:abc', { agreedTime: false, meetingAt: '', createdAt: '2026-10-10T08:00:00.000Z', myphoner: { leadId: 'l1' } }),
    client('a2', 'sales:abc', { agreedTime: false, meetingAt: '', createdAt: '2026-10-11T08:00:00.000Z', myphoner: { leadId: 'l2' } }),
    client('a3', 'sales:abc', { agreedTime: false, meetingAt: '', createdAt: '2026-10-12T08:00:00.000Z', myphoner: { leadId: 'l3' } }),
    client('a4', 'sales:abc', { agreedTime: false, meetingAt: '', createdAt: '2026-10-13T08:00:00.000Z', myphoner: { leadId: 'l4' } }),
    client('late', 'sales:abc', { meetingAt: '2026-10-23T12:00:00.000Z' }),
  ];
  const picked = pickNextUp(clients, { now: NOW, repKey: ['abc'] });
  const top = [picked.next, ...picked.upNext, ...picked.pastDue].map((item) => item.clientId);
  assert.equal(top.includes('late'), false);
  const pinned = picked.entriesByClient.late[0];
  assert.ok(pinned);
  const out = resolvePin({ pinnedKey: itemKey(pinned), lastItem: pinned, picked, entriesByClient: picked.entriesByClient });
  assert.equal(out.shown.clientId, 'late');
  assert.equal(out.pinnedKey, itemKey(pinned));
  assert.equal(out.held, null);
  assert.equal(out.notice, '');
});

test('a tick on the pinned item leaves a finished card for that exact item', () => {
  const a = { ...row('a'), actionLabel: 'Send tilbud' };
  const out = resolve({ pinnedKey: itemKey(a), lastItem: a, tickedKeys: [itemKey(a)], picked: { next: row('b') }, entriesByClient: { a: [], b: [row('b')] } });
  assert.equal(out.shown, null);
  assert.equal(out.pinnedKey, '');
  assert.equal(out.held.item, a);
  assert.equal(out.held.note, 'Kunde a: Send tilbud er ferdig.');
});

test('a key that changes with time re-pins to the same client and shows no finished card', () => {
  // The reminder row turns into the meeting row at the meeting start; nothing was ticked.
  const reminder = row('a', 'reminder', 'reminders');
  const meeting = row('a', 'meeting', 'meetingsToday');
  const out = resolve({ pinnedKey: itemKey(reminder), lastItem: reminder, picked: { next: row('b') }, entriesByClient: listOf(row('b'), meeting) });
  assert.equal(out.shown, meeting);
  assert.equal(out.pinnedKey, itemKey(meeting));
  assert.equal(out.held, null);
  assert.equal(out.notice, '');
});

test('a tick for another key does not hold this item when it changes key', () => {
  const reminder = row('a', 'reminder', 'reminders');
  const meeting = row('a', 'meeting', 'meetingsToday');
  const out = resolve({ pinnedKey: itemKey(reminder), lastItem: reminder, tickedKeys: ['b:meetingsToday:meeting'], picked: { next: row('b') }, entriesByClient: listOf(row('b'), meeting) });
  assert.equal(out.held, null);
  assert.equal(out.shown, meeting);
});

test('an unticked action that vanishes with no open action left moves to the picked next, silently', () => {
  // For example an automatic missed-meeting mark: the client is still listed, with nothing open.
  const a = row('a');
  const b = row('b');
  const out = resolve({ pinnedKey: itemKey(a), lastItem: a, picked: { next: b }, entriesByClient: { a: [], b: [b] } });
  assert.equal(out.shown, b);
  assert.equal(out.pinnedKey, itemKey(b));
  assert.equal(out.held, null);
  assert.equal(out.notice, '');
});

test('a reassigned or removed client re-pins to the picked next with a note', () => {
  const a = row('a');
  const b = row('b');
  const out = resolve({ pinnedKey: itemKey(a), lastItem: a, picked: { next: b }, entriesByClient: listOf(b) });
  assert.equal(out.shown, b);
  assert.equal(out.pinnedKey, itemKey(b));
  assert.equal(out.notice, GONE_NOTE);
  assert.equal(GONE_NOTE, 'Kunden er ikke lenger i listen.');
  // Even a ticked item is not held once its client left the list.
  const ticked = resolve({ pinnedKey: itemKey(a), lastItem: a, tickedKeys: [itemKey(a)], picked: { next: b }, entriesByClient: listOf(b) });
  assert.equal(ticked.held, null);
  assert.equal(ticked.notice, GONE_NOTE);
});

test('a client list that is empty or still loading keeps the pin untouched', () => {
  const a = row('a');
  const out = resolve({ pinnedKey: itemKey(a), lastItem: a, tickedKeys: [itemKey(a)], ready: false, picked: none, entriesByClient: {} });
  assert.equal(out.shown, a);
  assert.equal(out.pinnedKey, itemKey(a));
  assert.equal(out.held, null);
  assert.equal(out.notice, '');
  const heldOut = resolve({ pinnedKey: '', held: { item: a, note: 'x' }, ready: false });
  assert.equal(heldOut.shown, null);
  assert.equal(heldOut.held.item, a);
});

test('a finished card stays while its client is listed and goes away when the client leaves', () => {
  const a = row('a');
  const held = { item: a, note: 'Kunde a: Møte er ferdig.' };
  const stays = resolve({ held, picked: { next: row('b') }, entriesByClient: { a: [row('a', 'other', 'offer')], b: [row('b')] } });
  assert.equal(stays.held, held);
  assert.equal(stays.shown, null);
  const gone = resolve({ held, picked: { next: row('b') }, entriesByClient: listOf(row('b')) });
  assert.equal(gone.held, null);
  assert.equal(gone.shown.clientId, 'b');
  assert.equal(gone.notice, GONE_NOTE);
});

test('an undo brings the ticked item back as a normal pinned card', () => {
  const a = row('a');
  const held = { item: a, note: 'x' };
  const back = { ...a, overdueMs: 60000 };
  const out = resolve({ held, picked: { next: back }, entriesByClient: listOf(back) });
  assert.equal(out.held, null);
  assert.equal(out.shown, back);
  assert.equal(out.pinnedKey, itemKey(a));
});

test('after the rep moves on from a finished card the picked next is pinned', () => {
  const b = row('b');
  const out = resolve({ pinnedKey: '', held: null, picked: { next: b }, entriesByClient: listOf(b) });
  assert.equal(out.shown, b);
  assert.equal(out.pinnedKey, itemKey(b));
});

test('Neste rows leave out the item on the card and keep the order', () => {
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((id) => row(id));
  assert.deepEqual(upNextRows(a, [b, c, d], a), [b, c, d]);
  assert.deepEqual(upNextRows(a, [b, c, d], c), [a, b, d]);
  assert.deepEqual(upNextRows(null, [], null), []);
});

test('a rep sees only their own clients and no assign strip; an admin sees everyone', () => {
  const rows = [
    client('own', 'sales:abc', { meetingAt: '2026-10-20T10:30:00.000Z' }),
    client('other', 'sales:xyz', { meetingAt: '2026-10-20T10:20:00.000Z' }),
    client('free', '', { meetingAt: '', agreedTime: false }),
  ];
  const ids = (picked) => [picked.next, ...picked.upNext, ...picked.pastDue].filter(Boolean).map((item) => item.clientId);
  const rep = pickNextUp(rows, { now: NOW, repKey: ['abc'], isAdmin: false });
  assert.deepEqual(rep.toAssign, []);
  assert.equal(ids(rep).includes('other'), false);
  assert.equal(ids(rep).includes('free'), false);
  assert.equal(ids(rep).includes('own'), true);
  const admin = pickNextUp(rows, { now: NOW, repKey: [], isAdmin: true });
  assert.equal(ids(admin).includes('other'), true);
  assert.equal(ids(admin).includes('own'), true);
  assert.deepEqual(admin.toAssign.map((item) => item.clientId), ['free']);
});

test('Skip is offered only when the server would accept it', () => {
  const keys = (c) => availableOutcomes(c, NOW).map((outcome) => outcome.key);
  assert.equal(keys(client('a', 'sales:abc')).includes('skip'), true);
  assert.equal(keys(client('a', 'sales:abc', { agreedTime: false, meetingAt: '' })).includes('skip'), false);
  assert.equal(keys(client('a', 'sales:abc', { progression: { meetingHeld: true } })).includes('skip'), false);
  assert.equal(keys(client('a', 'sales:abc', { progression: { offerSent: true } })).includes('skip'), false);
});

test('a client archived as not sold gets the specific note, any other missing client the generic one', () => {
  const a = row('a');
  const b = row('b');
  const archived = resolve({ pinnedKey: itemKey(a), lastItem: a, picked: { next: b }, entriesByClient: listOf(b), statuses: { a: 'not-sold', b: 'active' } });
  assert.equal(archived.notice, 'Kunde a er flyttet til Ikke solgt.');
  assert.equal(archived.shown, b);
  const heldGone = resolve({ held: { item: a, note: 'x' }, picked: { next: b }, entriesByClient: listOf(b), statuses: { a: 'not-sold' } });
  assert.equal(heldGone.notice, 'Kunde a er flyttet til Ikke solgt.');
  const other = resolve({ pinnedKey: itemKey(a), lastItem: a, picked: { next: b }, entriesByClient: listOf(b), statuses: { a: 'active' } });
  assert.equal(other.notice, GONE_NOTE);
});

test('a client the rep sent to Sekundær re-pins with the specific note; without that mark there is no note', () => {
  const a = row('a');
  const other = row('a', 'offer', 'offer');
  const b = row('b');
  const marked = resolve({
    pinnedKey: itemKey(a), lastItem: a, secondaryKeys: [itemKey(a)], statuses: { a: 'secondary' },
    picked: { next: b }, entriesByClient: listOf(b, other),
  });
  assert.equal(marked.notice, 'Kunde a er flyttet til Sekundær.');
  assert.equal(marked.shown, other);
  const noEntries = resolve({
    pinnedKey: itemKey(a), lastItem: a, secondaryKeys: [itemKey(a)], statuses: { a: 'secondary' },
    picked: { next: b }, entriesByClient: { a: [], b: [b] },
  });
  assert.equal(noEntries.notice, 'Kunde a er flyttet til Sekundær.');
  assert.equal(noEntries.shown, b);
  // The picker was cancelled: the status did not change, so no note.
  const cancelled = resolve({
    pinnedKey: itemKey(a), lastItem: a, secondaryKeys: [itemKey(a)], statuses: { a: 'active' },
    picked: { next: b }, entriesByClient: listOf(b, other),
  });
  assert.equal(cancelled.notice, '');
  // Already secondary but not marked here: a silent re-pin.
  const unmarked = resolve({
    pinnedKey: itemKey(a), lastItem: a, statuses: { a: 'secondary' }, picked: { next: b }, entriesByClient: listOf(b, other),
  });
  assert.equal(unmarked.notice, '');
});

test('a tick stays marked only when the save resolves to exactly true', async () => {
  const run = async (fn) => {
    const marks = new Map();
    let outcome;
    try {
      outcome = { value: await tickedCall(fn, 'a:b:c', marks)('x') };
    } catch (error) {
      outcome = { error: error.message };
    }
    return { marks: [...marks.keys()], ...outcome };
  };
  assert.deepEqual(await run(async () => true), { marks: ['a:b:c'], value: true });
  assert.deepEqual(await run(async () => false), { marks: [], value: false });
  assert.deepEqual(await run(async () => undefined), { marks: [], value: undefined });
  assert.deepEqual(await run(async () => 'ok'), { marks: [], value: 'ok' });
  assert.deepEqual(await run(async () => { throw new Error('save failed'); }), { marks: [], error: 'save failed' });
  assert.deepEqual(await run(() => { throw new Error('sync failure'); }), { marks: [], error: 'sync failure' });
  assert.deepEqual(await run(() => undefined), { marks: [], value: undefined });
  assert.deepEqual(await run(() => true), { marks: ['a:b:c'], value: true });
  assert.deepEqual(await run(undefined), { marks: [], value: undefined });
});

test('a tick is marked before the save finishes and passes the arguments through', async () => {
  const marks = new Map();
  let release;
  const seen = [];
  const wrapped = tickedCall((...args) => {
    seen.push(args);
    return new Promise((resolveSave) => { release = resolveSave; });
  }, 'k', marks);
  const pending = wrapped(1, 2);
  assert.deepEqual([...marks.keys()], ['k']);
  assert.deepEqual(seen, [[1, 2]]);
  release(true);
  assert.equal(await pending, true);
  assert.deepEqual([...marks.keys()], ['k']);
  // No key (nothing shown): nothing is marked and the result still passes through.
  const noKey = new Map();
  assert.equal(await tickedCall(async () => true, '', noKey)(), true);
  assert.equal(noKey.size, 0);
});

test('a later failed call takes back only its own mark, not an earlier saved tick', async () => {
  const marks = new Map();
  assert.equal(await tickedCall(async () => true, 'k', marks)(), true);
  assert.deepEqual([...marks.keys()], ['k']);
  assert.equal(await tickedCall(async () => false, 'k', marks)(), false);
  assert.deepEqual([...marks.keys()], ['k']);
  await assert.rejects(tickedCall(async () => { throw new Error('nope'); }, 'k', marks)(), /nope/);
  assert.deepEqual([...marks.keys()], ['k']);
  assert.equal(tickedCall(() => undefined, 'k', marks)(), undefined);
  assert.deepEqual([...marks.keys()], ['k']);
  assert.equal(marks.get('k'), 1);
});

test('overlapping calls on one item do not unmark each other', async () => {
  const marks = new Map();
  const releases = [];
  const slow = () => new Promise((resolveSave) => { releases.push(resolveSave); });
  const first = tickedCall(slow, 'k', marks)();
  const second = tickedCall(slow, 'k', marks)();
  assert.equal(marks.get('k'), 2);
  // The second fails first: the first call is still pending, so the item stays marked.
  releases[1](false);
  assert.equal(await second, false);
  assert.deepEqual([...marks.keys()], ['k']);
  // The first then fails too: nothing is left.
  releases[0](false);
  assert.equal(await first, false);
  assert.equal(marks.size, 0);
  // First saves, second fails afterwards: the saved tick remains.
  const a = tickedCall(slow, 'k', marks)();
  const b = tickedCall(slow, 'k', marks)();
  releases[2](true);
  assert.equal(await a, true);
  releases[3](false);
  assert.equal(await b, false);
  assert.deepEqual([...marks.keys()], ['k']);
  // Marks for other items are separate.
  assert.equal(await tickedCall(async () => false, 'other', marks)(), false);
  assert.deepEqual([...marks.keys()], ['k']);
});

test('addTick and dropTick count per key and ignore an empty key', () => {
  const marks = new Map();
  addTick(marks, 'k');
  addTick(marks, 'k');
  dropTick(marks, 'k');
  assert.deepEqual([...marks.keys()], ['k']);
  dropTick(marks, 'k');
  dropTick(marks, 'k');
  assert.equal(marks.size, 0);
  addTick(marks, '');
  dropTick(marks, '');
  assert.equal(marks.size, 0);
});

test('statusMapFor lists every client, including archived ones the board list leaves out', () => {
  const all = [client('a', 'r1'), client('b', 'r1', { status: 'not-sold' }), { id: '', status: 'active' }, client('c', 'r1', { status: undefined })];
  assert.deepEqual(statusMapFor(all), { a: 'active', b: 'not-sold', c: '' });
  assert.deepEqual(statusMapFor(undefined), {});
});

// The component builds the pin from these same pieces: the board list without archived clients
// drives pickNextUp, the unfiltered list drives the status map.
const mountPin = ({ unfiltered, pinnedKey, lastItem, loading = false }) => {
  const visible = unfiltered.filter((row2) => row2.status !== 'not-sold');
  const picked = pickNextUp(visible, { now: NOW, repKey: 'r1', isAdmin: false, entriesFor: () => [row(visible[0] ? visible[0].id : 'x')] });
  return resolvePin({
    pinnedKey, lastItem, held: null, tickedKeys: [], secondaryKeys: [],
    statuses: statusMapFor(unfiltered), entriesByClient: picked.entriesByClient, picked, ready: !loading,
  });
};

test('a pinned client moved to Ikke solgt is named in the note when the board list no longer has it', () => {
  const a = row('a');
  const before = [client('a', 'r1'), client('b', 'r1')];
  const after = [client('a', 'r1', { status: 'not-sold' }), client('b', 'r1')];
  assert.equal(after.filter((entry) => entry.status !== 'not-sold').some((entry) => entry.id === 'a'), false);
  const out = mountPin({ unfiltered: after, pinnedKey: itemKey(a), lastItem: a });
  assert.equal(out.notice, 'Kunde a er flyttet til Ikke solgt.');
  assert.notEqual(out.shown && out.shown.clientId, 'a');
  // The map built from the filtered list alone cannot tell archived from gone.
  const filteredOnly = statusMapFor(after.filter((entry) => entry.status !== 'not-sold'));
  assert.equal(filteredOnly.a, undefined);
  // A client that is simply deleted keeps the generic note.
  const gone = mountPin({ unfiltered: before.filter((entry) => entry.id !== 'a'), pinnedKey: itemKey(a), lastItem: a });
  assert.equal(gone.notice, GONE_NOTE);
});

test('an empty list after the load is empty, while a list still loading keeps the pin', () => {
  const a = row('a');
  const loaded = mountPin({ unfiltered: [], pinnedKey: itemKey(a), lastItem: a, loading: false });
  assert.equal(loaded.shown, null);
  assert.equal(loaded.pinnedKey, '');
  const loadingNow = mountPin({ unfiltered: [], pinnedKey: itemKey(a), lastItem: a, loading: true });
  assert.equal(loadingNow.pinnedKey, itemKey(a));
  assert.equal(loadingNow.notice, '');
});

test('repOwnerKeys holds the login account key and the older username key', () => {
  assert.deepEqual(repOwnerKeys('sales:u-1', 'rep.one@example.com', []), ['sales:u-1', 'sales:rep.one@example.com']);
  assert.deepEqual(repOwnerKeys('sales:u-1', '', []), ['sales:u-1']);
  assert.deepEqual(repOwnerKeys('sales:u-1', undefined, []), ['sales:u-1']);
  assert.deepEqual(repOwnerKeys(' sales:u-1 ', ' u-1 ', []), ['sales:u-1']);
});

test('repOwnerKeys falls back to the owners of the shown clients without a login key', () => {
  const shown = [{ ownerId: 'sales:a' }, { ownerId: 'sales:a' }, { ownerId: ' ' }, { ownerId: 'sales:b' }, null];
  assert.deepEqual(repOwnerKeys('', 'someone', shown).sort(), ['sales:a', 'sales:b']);
  assert.deepEqual(repOwnerKeys(undefined, undefined, undefined), []);
});

test('a rep keeps a client owned by the older username key in the next-action view', () => {
  const clients = [
    client('own', 'sales:u-1'),
    client('legacy', 'sales:rep.one@example.com'),
    client('other', 'sales:u-2'),
  ];
  const keys = repOwnerKeys('sales:u-1', 'rep.one@example.com', clients);
  const picked = pickNextUp(clients, { now: NOW, repKey: keys });
  assert.deepEqual(Object.keys(picked.entriesByClient).sort(), ['legacy', 'own']);
  assert.ok(picked.entriesByClient.legacy.length > 0);
  assert.deepEqual(Object.keys(pickNextUp(clients, { now: NOW, repKey: ['sales:u-1'] }).entriesByClient), ['own']);
});

test('the sales section hands the login keys to repOwnerKeys and the result to the next-action card', () => {
  const source = readFileSync(new URL('../app/pages/Admin/sections/SalesClientsSection.tsx', import.meta.url), 'utf8');
  assert.match(source, /repOwnerKeys\(\s*calendarStatus\?\.loginAccountKey,\s*calendarStatus\?\.loginUsername,\s*productClients\s*\)/);
  assert.match(source, /repKeys=\{\s*nextUpRepKeys\s*\}/);
});
