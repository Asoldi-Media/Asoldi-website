// The next-action card keeps its item (pin), moves on when the item is gone, and shows
// each rep only their own clients. Pure helpers, no browser.
import assert from 'node:assert/strict';
import test from 'node:test';
import { afterPinVanished, itemKey, pinnedOrNext, upNextRows } from '../lib/sales-next-up-view.js';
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

test('the pinned item stays on the card when another action becomes the picked next', () => {
  const a = row('a');
  const b = row('b');
  // Tick one: b is overdue and now the picked next, but the card keeps a.
  const shown = pinnedOrNext([b, a], itemKey(a), b);
  assert.equal(shown.pinned, true);
  assert.equal(shown.item, a);
});

test('the pinned item survives a reload that gives new objects with the same key', () => {
  const before = row('a');
  const reloaded = { ...row('a'), overdueMs: 5 * 60 * 1000 };
  const shown = pinnedOrNext([row('b'), reloaded], itemKey(before), row('b'));
  assert.equal(shown.item, reloaded);
});

test('the card falls to the picked next only when the pinned item is gone', () => {
  const b = row('b');
  const shown = pinnedOrNext([b], itemKey(row('a')), b);
  assert.equal(shown.pinned, false);
  assert.equal(shown.item, b);
});

test('unpinning shows the picked next, and nothing listed gives no card', () => {
  const a = row('a');
  const b = row('b');
  assert.equal(pinnedOrNext([b, a], '', b).item, b);
  assert.equal(pinnedOrNext([], '', null).item, null);
  assert.equal(pinnedOrNext(undefined, 'a:meetingsToday:meeting', null).item, null);
});

test('a ticked client stays on screen as a finished card', () => {
  const after = afterPinVanished({ client: client('a', 'sales:abc'), item: { ...row('a'), actionLabel: 'Send tilbud' }, nowMs: NOW });
  assert.equal(after.hold, true);
  assert.equal(after.note, 'Kunde a: Send tilbud er ferdig.');
});

test('a missed meeting that can be undone is not held; the undo strip covers it', () => {
  const missed = client('a', 'sales:abc', {
    meetingAt: '2026-10-20T07:00:00.000Z',
    salesPlaybook: { missedKind: 'noShow', missedAt: '2026-10-20T09:30:00.000Z', missedMeetingAt: '2026-10-20T07:00:00.000Z' },
  });
  const after = afterPinVanished({ client: missed, item: row('a'), nowMs: NOW });
  assert.equal(after.hold, false);
  assert.equal(after.note, '');
});

test('a client moved to Ikke solgt, or gone from the list, is not held', () => {
  const lost = afterPinVanished({ client: client('a', 'sales:abc', { status: 'not-sold' }), item: row('a'), nowMs: NOW });
  assert.deepEqual(lost, { hold: false, note: 'Kunde a er flyttet til Ikke solgt.' });
  const gone = afterPinVanished({ client: null, item: row('a'), nowMs: NOW });
  assert.equal(gone.hold, false);
  assert.match(gone.note, /Kunde a/);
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
