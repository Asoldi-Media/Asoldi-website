// Every recording lands on the right client and the right booked slot, and nothing a person did is
// silently undone (the slot rules themselves: scripts/fireflies-slots.test.mjs): people's links win (M7),
// no evidence is no unlink (M8), ownership only from booked rooms (M9), the offer lock never names a
// placeholder (M10), the card is the one record of who holds a recording (M11/F13), moves clean up after
// themselves (M12), and the card, the offer and the activity log count one copy per meeting (M6/M15/M16).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-ff-match-'));
process.env.APP_DATA_DIR = dataDir;
test.after(() => rmSync(dataDir, { recursive: true, force: true }));

const slots = await import('../lib/fireflies-slots.js');
const matcher = await import('../lib/fireflies-client-match.js');
const offerMeetings = await import('../lib/offer-meetings.js');
const activity = await import('../lib/sales-activity-log.js');
const ff = await import('../lib/fireflies-webhook.js');
const meetings = await import('../lib/workshop-meetings.js');
const sales = await import('../data/sales.js');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const iso = (ms) => new Date(ms).toISOString();
/** A transcript of `count` lines (Fireflies stores one line per sentence). */
const talk = (count) => Array.from({ length: count }, (_, index) => `Kari Test: setning ${index + 1}.`).join('\n');
const SALES_ROOM = 'https://meet.google.com/sal-room-aaa';
const WORKSHOP_ROOM = 'https://meet.google.com/wrk-room-bbb';
const ITERATION_ROOM = 'https://meet.google.com/itr-room-ccc';
const ACTION_ROOM = 'https://meet.google.com/act-room-ddd';
const OTHER_ROOM = 'https://meet.google.com/oth-room-eee';
const SALES_AT = Date.parse('2026-10-20T10:00:00.000Z');
const WORKSHOP_AT = Date.parse('2026-10-22T10:00:00.000Z');

/** One client with a sales meeting, a workshop Møte, an iteration Møte and an extra recorded Møte. */
function bookedClient(overrides = {}) {
  return {
    id: 'c-booked',
    businessName: 'Testfirma AS',
    agreedTime: true,
    meetingAt: iso(SALES_AT),
    meetingMode: 'online',
    calendar: { meetLink: SALES_ROOM, confirmedMeetLink: SALES_ROOM },
    workshopAction: { name: 'Workshop', format: 'mote', dueAt: iso(WORKSHOP_AT), meetLink: WORKSHOP_ROOM, status: 'confirmed' },
    workshop: { iterationMeeting: { format: 'mote', dueAt: iso(WORKSHOP_AT + 7 * 24 * HOUR), meetLink: ITERATION_ROOM } },
    nextActions: [{
      id: 'na-plan',
      goalKey: 'offerSent',
      presetKey: 'custom',
      name: 'Planlegg neste møte',
      format: 'mote',
      addToCalendar: true,
      dueAt: iso(SALES_AT + 2 * 24 * HOUR),
      meetLink: ACTION_ROOM,
    }],
    meetings: [],
    ...overrides,
  };
}

function placeholder(kind, startMs, room, extra = {}) {
  const scope = kind === 'sales' ? 'c-booked' : `c-booked:${kind}`;
  return {
    meetingId: `live:${scope}:${startMs}`,
    startedAt: iso(startMs),
    meetLink: room,
    hasTranscript: false,
    linkedBy: 'live-join',
    purpose: kind,
    forSalesMeeting: kind === 'sales',
    slotKey: `${kind}:${startMs}`,
    recording: { state: 'ended' },
    ...extra,
  };
}

function recording(meetingId, room, startMs, extra = {}) {
  return { meetingId, meetLink: room, startedAt: iso(startMs), hasTranscript: true, linkedBy: 'meet-link', ...extra };
}

test('M6/M16: the offer counts one per meeting and seeds only the sales meeting\'s recordings', () => {
  const real = { meetingId: 'ff-real', meetLink: SALES_ROOM, startedAt: iso(SALES_AT), transcript: 'Kari: vi vil ha nettside.\nSelger: flott.', durationMinutes: 50 };
  const fragment = { meetingId: 'ff-frag', meetLink: SALES_ROOM, startedAt: iso(SALES_AT + MIN), transcript: 'Kari: hei', durationMinutes: 2 };
  const fill = offerMeetings.offerAutoFillDecision({ offer: { meetingIds: ['ff-real', 'ff-frag'] }, meetings: [real, fragment] });
  assert.equal(fill.action, 'fill', 'a short fragment next to the real recording does not ask for a pick');
  assert.deepEqual(fill.meetings.map((row) => row.meetingId), ['ff-real']);
  const second = { meetingId: 'ff-second', meetLink: ACTION_ROOM, startedAt: iso(SALES_AT + 2 * 24 * HOUR), summary: 'Oppfølging' };
  assert.equal(offerMeetings.offerAutoFillDecision({ offer: { meetingIds: ['ff-real', 'ff-second'] }, meetings: [real, second] }).action, 'pick');
  const workshopTalk = { meetingId: 'ff-ws', purpose: 'workshop', meetLink: WORKSHOP_ROOM, startedAt: iso(WORKSHOP_AT), transcript: 'Workshop' };
  assert.equal(offerMeetings.offerAutoFillDecision({ offer: {}, meetings: [real, workshopTalk] }).action, 'fill', 'no pick needed: the workshop is not offer material by default');
  const client = {
    meetings: [
      { meetingId: 'ff-real', hasTranscript: true, purpose: 'sales', meetLink: SALES_ROOM, startedAt: iso(SALES_AT), sentenceCount: 500 },
      { meetingId: 'ff-frag', hasTranscript: true, purpose: 'sales', meetLink: SALES_ROOM, startedAt: iso(SALES_AT + MIN), sentenceCount: 3 },
      { meetingId: 'ff-ws', hasTranscript: true, purpose: 'workshop', meetLink: WORKSHOP_ROOM, startedAt: iso(WORKSHOP_AT) },
      { meetingId: 'ff-plan', hasTranscript: true, purpose: '', meetLink: ACTION_ROOM, startedAt: iso(SALES_AT + 2 * 24 * HOUR) },
    ],
  };
  assert.deepEqual(offerMeetings.seedOfferMeetingIds({ status: 'draft' }, client), ['ff-real', 'ff-plan']);
  assert.deepEqual(
    offerMeetings.seedOfferMeetingIds({ status: 'draft', meetingIds: ['ff-ws', 'ff-frag', 'ff-real'] }, client),
    ['ff-real', 'ff-plan'],
    'an automatic selection drops the workshop and the fragment',
  );
  assert.deepEqual(
    offerMeetings.seedOfferMeetingIds({ status: 'draft', meetingSource: 'manual', meetingIds: ['ff-ws'] }, client),
    ['ff-ws'],
    'a rep\'s pick stays',
  );
  assert.equal(offerMeetings.offerLetterNeedsMeetingPick({ meetings: client.meetings.slice(0, 3) }), false);
  assert.equal(offerMeetings.offerLetterNeedsMeetingPick({ meetings: client.meetings }), true);
});

test('M7/M8/M9: the backfill never undoes a person, needs evidence to unlink, and settles a shared room by its slots', () => {
  const owner = bookedClient({ id: 'c-owner', businessName: 'Eier AS', meetings: [] });
  const other = {
    id: 'c-other',
    businessName: 'Annen AS',
    agreedTime: true,
    meetingAt: iso(SALES_AT + 24 * HOUR),
    calendar: { meetLink: OTHER_ROOM },
    meetings: [],
  };
  const stored = [{ meetingId: 'ff-1', meetingLink: SALES_ROOM, startedAt: iso(SALES_AT) }];
  for (const linkedBy of ['admin:superadmin', 'sales:rep-1', 'manual']) {
    const plan = matcher.planFirefliesMeetLinkBackfill({
      clients: [owner, { ...other, meetings: [{ meetingId: 'ff-1', linkedBy }] }],
      meetings: stored,
    });
    assert.deepEqual([plan.moves.length, plan.unlinks.length], [0, 0], `${linkedBy} on another client stays`);
  }
  const pickedPurpose = matcher.planFirefliesMeetLinkBackfill({
    clients: [owner, { ...other, meetings: [{ meetingId: 'ff-1', linkedBy: 'auto', purposePickedAt: iso(SALES_AT) }] }],
    meetings: stored,
  });
  assert.equal(pickedPurpose.unlinks.length, 0, 'a person\'s purpose pick protects the row too');
  const automatic = matcher.planFirefliesMeetLinkBackfill({
    clients: [owner, { ...other, meetings: [{ meetingId: 'ff-1', linkedBy: 'auto' }] }],
    meetings: stored,
  });
  assert.deepEqual(automatic.unlinks.map((row) => row.fromClientId), ['c-other']);
  assert.deepEqual(automatic.moves.map((row) => row.toClientId), ['c-owner']);
  // A pin brings it back to the person's client; an exclusion keeps it off one.
  const pinned = matcher.planFirefliesMeetLinkBackfill({
    clients: [owner, other],
    meetings: [{ ...stored[0], pin: { clientId: 'c-other', linkedBy: 'admin:superadmin' } }],
  });
  assert.deepEqual(pinned.moves.map((row) => [row.toClientId, row.linkedBy]), [['c-other', 'admin:superadmin']]);
  const excluded = matcher.planFirefliesMeetLinkBackfill({
    clients: [{ ...owner, meetings: [{ meetingId: 'ff-1', linkedBy: 'meet-link' }] }, other],
    meetings: [{ ...stored[0], excludedClientIds: ['c-owner'] }],
  });
  assert.deepEqual(excluded.unlinks.map((row) => [row.fromClientId, row.reason]), [['c-owner', 'excluded']]);
  assert.equal(excluded.moves.length, 0);
  // M8: no stored record is no evidence for an automatic link; the old hub's title links still go.
  const missing = matcher.planFirefliesMeetLinkBackfill({
    clients: [{ ...owner, meetings: [{ meetingId: 'gone-1', linkedBy: 'auto' }, { meetingId: 'gone-2', linkedBy: 'meet-link' }, { meetingId: 'gone-3', linkedBy: 'name' }] }],
    meetings: stored,
  });
  assert.deepEqual(missing.unlinks.map((row) => row.meetingId), ['gone-3']);
  // M9: a room two clients hold goes to the one whose booked slot fits; with none, links stay.
  const sharing = { ...other, recordedMeetLinks: [SALES_ROOM], meetings: [{ meetingId: 'ff-1', linkedBy: 'auto' }] };
  const settled = matcher.planFirefliesMeetLinkBackfill({
    clients: [owner, sharing],
    meetings: stored,
    slotOwner: slots.slotOwnerAmongClients,
  });
  assert.deepEqual(settled.moves.map((row) => row.toClientId), ['c-owner'], 'the recording started in the owner\'s booked slot');
  assert.deepEqual(settled.unlinks.map((row) => row.fromClientId), ['c-other']);
  const unsettled = matcher.planFirefliesMeetLinkBackfill({
    clients: [owner, sharing],
    meetings: [{ ...stored[0], startedAt: iso(SALES_AT + 9 * 24 * HOUR) }],
    slotOwner: slots.slotOwnerAmongClients,
  });
  assert.deepEqual([unsettled.moves.length, unsettled.unlinks.length], [0, 0], 'no slot fits: the existing link stays');
});

test('M7/M9: the matcher puts a person\'s link first, honours exclusions, and settles a shared room by its slots', () => {
  const owner = bookedClient({ id: 'c-owner' });
  const other = { id: 'c-other', businessName: 'Annen AS', recordedMeetLinks: [SALES_ROOM], meetings: [] };
  const record = { meetingId: 'ff-1', meetingLink: SALES_ROOM, startedAt: iso(SALES_AT + 3 * MIN) };
  assert.equal(matcher.matchMeetingToClients(record, [owner, other]).best, null, 'two clients hold the room');
  assert.equal(matcher.matchMeetingToClients(record, [owner, other], { slotOwner: slots.slotOwnerAmongClients }).best?.clientId, 'c-owner');
  const held = { ...other, meetings: [{ meetingId: 'ff-1', linkedBy: 'sales:rep-1' }] };
  assert.equal(matcher.matchMeetingToClients(record, [owner, held]).best?.clientId, 'c-other', 'a person\'s link wins');
  assert.equal(matcher.matchMeetingToClients({ ...record, pin: { clientId: 'c-other' } }, [owner, other]).best?.clientId, 'c-other');
  assert.equal(
    matcher.matchMeetingToClients({ ...record, pin: { clientId: 'c-other' } }, [owner, other], { people: false, slotOwner: slots.slotOwnerAmongClients }).best?.clientId,
    'c-owner',
    'people: false asks only whose room it is',
  );
  const lone = bookedClient({ id: 'c-lone' });
  assert.equal(matcher.matchMeetingToClients({ ...record, excludedClientIds: ['c-lone'] }, [lone]).best, null, '"Ikke denne kunden" holds');
  assert.equal(matcher.automaticLinkRefusal('ff-1', 'c-lone', { stored: { excludedClientIds: ['c-lone'] }, clients: [lone] }), 'excluded');
  assert.equal(matcher.automaticLinkRefusal('ff-1', 'c-owner', { stored: { pin: { clientId: 'c-other' } }, clients: [owner, other] }), 'pinned');
  assert.equal(matcher.automaticLinkRefusal('ff-1', 'c-owner', { stored: {}, clients: [owner, held] }), 'person');
  assert.equal(matcher.automaticLinkRefusal('ff-1', 'c-owner', { stored: { pin: { clientId: 'c-gone' } }, clients: [owner] }), '');
  assert.equal(matcher.isProtectedHumanLink('developer:dev-1'), true);
  assert.equal(matcher.isProtectedHumanLink('meet-link'), false);
});

test('M9: a pasted room is copied onto an action only when it is already this client\'s alone; a recording goes on its own slot\'s action', () => {
  const client = bookedClient();
  assert.equal(matcher.meetRoomIsOnlyClients(SALES_ROOM, client, [client]), true);
  assert.equal(matcher.meetRoomIsOnlyClients(OTHER_ROOM, client, [client]), false, 'a room of no booking of this client');
  const rival = { id: 'c-rival', calendar: { meetLink: SALES_ROOM } };
  assert.equal(matcher.meetRoomIsOnlyClients(SALES_ROOM, client, [client, rival]), false, 'a room another client holds');
  const actions = [
    { id: 'na-meeting', presetKey: 'meeting', format: 'mote', dueAt: iso(SALES_AT) },
    { id: 'na-bare', presetKey: 'custom', format: 'mote', dueAt: iso(SALES_AT + 30 * MIN) },
    { ...client.nextActions[0] },
  ];
  const pasted = { meetingId: 'ff-paste', meetLink: OTHER_ROOM, startedAt: iso(SALES_AT + 31 * MIN) };
  const attached = activity.attachFirefliesToMatchingAction(actions, pasted);
  assert.equal(attached.actionId, 'na-bare');
  assert.equal(attached.actions.find((row) => row.id === 'na-bare').meetLink, '', 'the pasted room is not copied by default');
  const planned = { meetingId: 'ff-plan', meetLink: ACTION_ROOM, startedAt: iso(SALES_AT + 2 * 24 * HOUR) };
  const slot = slots.resolveRecordingSlot(client, planned).slot;
  assert.equal(activity.attachFirefliesToMatchingAction(actions, planned, { slot }).actionId, 'na-plan');
  const workshop = { meetingId: 'ff-ws', meetLink: WORKSHOP_ROOM, startedAt: iso(SALES_AT + 10 * MIN) };
  assert.equal(activity.attachFirefliesToMatchingAction(actions, workshop, { slot: slots.resolveRecordingSlot(client, workshop).slot }).actionId, '', 'the workshop goes on no Møte action');
  assert.equal(activity.meetingMatchesAction({ meetLink: SALES_ROOM, startedAt: iso(SALES_AT + 2 * 24 * HOUR) }, actions[2]), false, 'never an action booked in another room');
  const kept = activity.attachFirefliesToMatchingAction([{ ...actions[2], firefliesMeetingId: 'ff-real' }], { ...planned, meetingId: 'ff-frag' }, {
    slot,
    keepCurrent: () => true,
  });
  assert.equal(kept.actionId, '', 'an action keeps the recording with more talk');
});

test('M15/M1: the activity log shows a placeholder\'s recording state without a Fireflies link, and logs one copy per meeting', () => {
  const client = bookedClient({
    meetings: [
      placeholder('workshop', WORKSHOP_AT, WORKSHOP_ROOM, { recording: { state: 'missing', message: 'Ingen Fireflies-opptak etter møtet.' } }),
      recording('ff-sales', SALES_ROOM, SALES_AT, { purpose: 'sales', sentenceCount: 400, durationMinutes: 50, transcriptUrl: 'https://app.fireflies.ai/view/ff-sales' }),
      recording('ff-frag', SALES_ROOM, SALES_AT + MIN, { purpose: 'sales', sentenceCount: 2, durationMinutes: 1 }),
    ],
  });
  const log = activity.buildClientActivityLog(client);
  const rows = log.sections.flatMap((section) => section.rows).filter((row) => row.meeting);
  const stub = rows.find((row) => row.meeting.placeholder);
  assert.ok(stub, 'the unrecorded workshop is in the log');
  assert.equal(stub.meeting.firefliesUrl, '');
  assert.equal(stub.meeting.recordingState, 'missing');
  assert.equal(stub.meeting.recordingMessage, 'Ingen Fireflies-opptak etter møtet.');
  assert.equal(rows.some((row) => row.meeting.meetingId === 'ff-frag'), false, 'the fragment is not logged as a second meeting');
  assert.equal(stub.meeting.url, '', 'the shared contract\'s name for the same empty link');
  assert.equal(activity.firefliesUrlForMeeting({ meetingId: 'live:c1:1' }), '');
  // Was 2: the fragment counted as a meeting of its own.
  assert.equal(log.meetingCount, 1, 'the placeholder is no recording, and the fragment is the same meeting');
});

test('M1: "still on its way" is never forever, for the offer and on the card rows', () => {
  const stub = placeholder('sales', SALES_AT, SALES_ROOM, { recording: { state: 'ended' } });
  const pending = (row, options) => meetings.meetingTranscriptPending(row, options);
  assert.equal(pending(stub, { nowMs: SALES_AT + 2 * HOUR }), true, 'before the watchdog\'s deadline');
  assert.equal(pending(stub, { nowMs: SALES_AT + 6 * HOUR }), false, 'past the deadline and its grace');
  for (const state of ['missing', 'empty', 'declined', 'not-admitted']) {
    assert.equal(pending({ ...stub, recording: { state } }, { nowMs: SALES_AT + 2 * HOUR }), false, state);
  }
  const row = recording('ff-pending', SALES_ROOM, SALES_AT, { hasTranscript: false });
  const at = SALES_AT + 2 * HOUR;
  assert.equal(pending(row, { stored: { meetingId: 'ff-pending', summaryStatus: 'processing', firstSeenAt: iso(SALES_AT + HOUR) }, nowMs: at }), true);
  assert.equal(pending(row, { stored: { meetingId: 'ff-pending', summaryStatus: 'skipped', transcript: '' }, nowMs: at }), false, 'Fireflies finished it empty');
  assert.equal(pending(row, { stored: { meetingId: 'ff-pending', summaryStatus: 'processing', firstSeenAt: iso(at - 8 * 24 * HOUR) }, nowMs: at }), false, 'a week on it is not coming');
  ff.storeFirefliesMeeting({ meetingId: 'ff-card-pending', title: 'Salg', startedAt: iso(SALES_AT), meetingLink: SALES_ROOM, transcript: '', summaryStatus: 'processing' });
  const shown = meetings.presentClientMeetings(bookedClient({
    meetings: [recording('ff-card-pending', SALES_ROOM, SALES_AT, { hasTranscript: false })],
  }), null, { media: false });
  assert.deepEqual([shown[0].pendingTranscript, shown[0].emptyFinal], [true, false]);
});

test('M15/M6: the developer page counts recorded meetings, not placeholders or copies', async () => {
  const { evaluateWorkshopNeeds } = await import('../lib/workshop-needs.js');
  const client = bookedClient({
    meetings: [
      placeholder('workshop', WORKSHOP_AT, WORKSHOP_ROOM),
      recording('ff-count-real', SALES_ROOM, SALES_AT, { sentenceCount: 300, durationMinutes: 50 }),
      recording('ff-count-frag', SALES_ROOM, SALES_AT + MIN, { hasTranscript: false, sentenceCount: 0, durationMinutes: 1 }),
    ],
  });
  const line = evaluateWorkshopNeeds({ client, bank: {} }).lines.find((row) => row.id === 'activity.fireflies');
  assert.equal(line.detail, '1 møte');
});

test('M6 (review): the log keeps the server\'s primary when the browser would rank the copies the other way', () => {
  // Two copies stored before sentence counts: the server ranked them by stored transcript lines
  // (B has more), the browser only sees the rows (A runs longer). Both used to be hidden.
  const client = bookedClient({
    meetings: [
      { ...recording('ff-a', SALES_ROOM, SALES_AT, { purpose: 'sales', durationMinutes: 50, sentenceCount: '' }), duplicateOf: 'ff-b' },
      { ...recording('ff-b', SALES_ROOM, SALES_AT + 5 * MIN, { purpose: 'sales', durationMinutes: 45, sentenceCount: '' }), duplicateOf: '' },
    ],
  });
  const ids = activity.buildClientActivityLog(client).sections.flatMap((section) => section.rows)
    .filter((row) => row.meeting).map((row) => row.meeting.meetingId);
  assert.deepEqual(ids, ['ff-b']);
});

test('M10: the offer lock never names a placeholder and prefers the sales recording with talk', () => {
  const client = bookedClient({
    progression: { meetingHeld: true },
    meetings: [
      placeholder('sales', SALES_AT, SALES_ROOM),
      { meetingId: 'ff-frag', purpose: 'sales', slotKey: `sales:${SALES_AT}`, hasTranscript: false, sentenceCount: 0, durationMinutes: 1 },
      { meetingId: 'ff-real', purpose: 'sales', slotKey: `sales:${SALES_AT}`, hasTranscript: true, sentenceCount: 420, durationMinutes: 51 },
      { meetingId: 'ff-ws', purpose: 'workshop', hasTranscript: true, sentenceCount: 900 },
    ],
  });
  assert.equal(sales.pickLockedOfferMeetingId(client), 'ff-real');
  assert.equal(sales.pickLockedOfferMeetingId({ ...client, meetings: [placeholder('sales', SALES_AT, SALES_ROOM)] }), '', 'only a placeholder: no lock yet');
  const talkOf = (row) => ({ sentences: Number(row.sentenceCount) || 0, minutes: Number(row.durationMinutes) || 0 });
  assert.equal(meetings.offerLockIsStale({ ...client, lockedOfferMeetingId: `live:c-booked:${SALES_AT}` }, { talkOf }), true);
  assert.equal(meetings.offerLockIsStale({ ...client, lockedOfferMeetingId: 'gone' }, { talkOf }), true);
  assert.equal(meetings.offerLockIsStale({ ...client, lockedOfferMeetingId: 'ff-real' }, { talkOf }), false);
  const sameMeeting = {
    ...client,
    lockedOfferMeetingId: 'ff-frag',
    meetings: client.meetings.map((row) => ({ ...row, meetLink: SALES_ROOM, startedAt: iso(SALES_AT) })),
  };
  assert.equal(meetings.offerLockIsStale(sameMeeting, { talkOf }), true, 'a fragment of the meeting gives way to the real recording');
  // Review R2: the bot sat alone at T-3 (a silent fragment) and the client came 25 minutes late, so the
  // two are not one meeting. A lock on the fragment still gives way, and no pick lands on an empty row.
  const late = bookedClient({
    progression: { meetingHeld: true },
    lockedOfferMeetingId: 'ff-frag1',
    meetings: [
      { meetingId: 'ff-frag1', purpose: 'sales', slotKey: `sales:${SALES_AT}`, meetLink: SALES_ROOM, startedAt: iso(SALES_AT - 3 * MIN), hasTranscript: false, sentenceCount: 0, durationMinutes: 1 },
      { meetingId: 'ff-real1', purpose: 'sales', slotKey: `sales:${SALES_AT}`, meetLink: SALES_ROOM, startedAt: iso(SALES_AT + 25 * MIN), hasTranscript: true, sentenceCount: 400, durationMinutes: 50 },
    ],
  });
  assert.equal(slots.sameRecordedMeeting(late.meetings[0], late.meetings[1]), false);
  assert.equal(meetings.offerLockIsStale(late, { talkOf }), true);
  assert.equal(sales.pickLockedOfferMeetingId(late, { talkOf }), 'ff-real1');
  assert.equal(sales.pickLockedOfferMeetingId({ ...late, meetings: [late.meetings[0]] }, { talkOf }), '', 'only the fragment: no lock yet');
  // A person's "Salgsmøte" pick comes first among recordings with talk.
  const picked = { ...late, meetings: [...late.meetings, { meetingId: 'ff-picked', purpose: 'sales', purposePickedAt: iso(SALES_AT), hasTranscript: true, sentenceCount: 30 }] };
  assert.equal(sales.pickLockedOfferMeetingId(picked, { talkOf }), 'ff-picked');
});

test('a booker call is not the offer lock', () => {
  const talkOf = (row) => ({ sentences: Number(row.sentenceCount) || 0, minutes: Number(row.durationMinutes) || 0 });
  const bookerOnly = bookedClient({
    meetings: [
      { meetingId: 'ff-booker', purpose: 'booker', hasTranscript: true, sentenceCount: 80, durationMinutes: 12 },
      { meetingId: 'ff-ws-only', purpose: 'workshop', hasTranscript: true, sentenceCount: 400 },
    ],
  });
  assert.equal(sales.pickLockedOfferMeetingId(bookerOnly, { talkOf }), '');
  assert.equal(meetings.offerLockIsStale({ ...bookerOnly, lockedOfferMeetingId: 'ff-booker' }, { talkOf }), true);
  const withSales = bookedClient({
    meetings: [
      ...bookerOnly.meetings,
      { meetingId: 'ff-real-sales', purpose: 'sales', hasTranscript: true, sentenceCount: 40, durationMinutes: 30 },
    ],
  });
  assert.equal(sales.pickLockedOfferMeetingId(withSales, { talkOf }), 'ff-real-sales');
  assert.equal(meetings.offerLockIsStale({ ...withSales, lockedOfferMeetingId: 'ff-booker' }, { talkOf }), true);
  const created = sales.createSalesClient({ businessName: 'Synk Verksted', agreedTime: true, meetingAt: iso(SALES_AT), meetingMode: 'online' });
  sales.linkMeetingToSalesClient(created.id, { meetingId: 'ff-booker-lock', purpose: 'booker', hasTranscript: true, sentenceCount: 40, linkedBy: 'maker' });
  sales.updateSalesClient(created.id, { lockedOfferMeetingId: 'ff-booker-lock' });
  sales.linkMeetingToSalesClient(created.id, { meetingId: 'ff-sales-lock', purpose: 'sales', hasTranscript: true, sentenceCount: 20, forSalesMeeting: true, linkedBy: 'meet-link' });
  assert.equal(sales.setSalesProgress(created.id, 'meetingHeld', true).lockedOfferMeetingId, 'ff-sales-lock');
});

test('M10: ticking "Møtet hatt" never keeps a placeholder lock', () => {
  const created = sales.createSalesClient({ businessName: 'Testfirma C AS', agreedTime: true, meetingAt: iso(SALES_AT), meetingMode: 'online' });
  const stubId = `live:${created.id}:${SALES_AT}`;
  sales.linkMeetingToSalesClient(created.id, { meetingId: stubId, linkedBy: 'live-join', purpose: 'sales', forSalesMeeting: true, startedAt: iso(SALES_AT), slotKey: `sales:${SALES_AT}` });
  sales.updateSalesClient(created.id, { lockedOfferMeetingId: stubId });
  sales.linkMeetingToSalesClient(created.id, {
    meetingId: 'ff-lock-real', linkedBy: 'meet-link', purpose: 'sales', forSalesMeeting: true, hasTranscript: true, startedAt: iso(SALES_AT), slotKey: `sales:${SALES_AT}`, sentenceCount: 50,
  });
  const ticked = sales.setSalesProgress(created.id, 'meetingHeld', true);
  assert.equal(ticked.progression.meetingHeld, true);
  assert.equal(ticked.lockedOfferMeetingId, 'ff-lock-real');
  // Nor a lock on a recording without talk: re-ticking picks the one with talk.
  sales.linkMeetingToSalesClient(created.id, {
    meetingId: 'ff-lock-silent', linkedBy: 'meet-link', purpose: 'sales', forSalesMeeting: true, hasTranscript: false, startedAt: iso(SALES_AT - 3 * MIN), sentenceCount: 0,
  });
  sales.updateSalesClient(created.id, { lockedOfferMeetingId: 'ff-lock-silent' });
  assert.equal(sales.setSalesProgress(created.id, 'meetingHeld', true).lockedOfferMeetingId, 'ff-lock-real');
});

test('M10: a lock on a "hallo?" fragment gives way to the recording with real talk, and the auto-fill asks no pick', () => {
  const created = sales.createSalesClient({ businessName: 'Testfirma D AS', agreedTime: true, meetingAt: iso(SALES_AT), meetingMode: 'online', calendar: { meetLink: SALES_ROOM } });
  const row = (meetingId, startMs, sentenceCount, durationMinutes) => ({
    meetingId, linkedBy: 'meet-link', purpose: 'sales', forSalesMeeting: true, hasTranscript: true, meetLink: SALES_ROOM,
    startedAt: iso(startMs), slotKey: `sales:${SALES_AT}`, sentenceCount, durationMinutes,
  });
  // The bot sat alone at T-3 and left a fragment; the meeting was recorded by the bot sent back at T+21.
  sales.linkMeetingToSalesClient(created.id, row('ff-lock-hallo', SALES_AT - 3 * MIN, 2, 1));
  assert.equal(sales.setSalesProgress(created.id, 'meetingHeld', true).lockedOfferMeetingId, 'ff-lock-hallo', 'only the fragment so far');
  sales.linkMeetingToSalesClient(created.id, row('ff-lock-meeting', SALES_AT + 21 * MIN, 300, 45));
  const client = sales.getSalesClientById(created.id);
  const [hallo, meeting] = ['ff-lock-hallo', 'ff-lock-meeting'].map((id) => client.meetings.find((item) => item.meetingId === id));
  assert.equal(slots.sameRecordedMeeting(hallo, meeting), false, 'not one meeting: the room was empty for 20 minutes');
  const talkOf = (item) => ({ sentences: Number(item.sentenceCount) || 0, minutes: Number(item.durationMinutes) || 0, known: true });
  assert.equal(meetings.offerLockIsStale(client, { talkOf }), true);
  assert.equal(sales.pickLockedOfferMeetingId(client, { talkOf }), 'ff-lock-meeting');
  assert.equal(sales.setSalesProgress(created.id, 'meetingHeld', true).lockedOfferMeetingId, 'ff-lock-meeting');
  // Beside the meeting's recording, the fragment is noise, not a second meeting to choose between.
  const stored = [
    { meetingId: 'ff-lock-hallo', meetLink: SALES_ROOM, startedAt: iso(SALES_AT - 3 * MIN), transcript: 'Kari Test: Hallo?\nKari Test: Hei?', sentenceCount: 2 },
    { meetingId: 'ff-lock-meeting', meetLink: SALES_ROOM, startedAt: iso(SALES_AT + 21 * MIN), transcript: talk(300), sentenceCount: 300 },
  ];
  const decision = offerMeetings.offerAutoFillDecision({ offer: { meetingIds: ['ff-lock-hallo', 'ff-lock-meeting'] }, meetings: stored });
  assert.deepEqual([decision.action, decision.meetings.map((item) => item.meetingId)], ['fill', ['ff-lock-meeting']]);
  assert.equal(offerMeetings.offerLetterNeedsMeetingPick(client), false);
  assert.deepEqual(offerMeetings.transcriptMeetingIds(client), ['ff-lock-meeting']);
});

test('Tilbud: a "hallo?" fragment is not the meeting\'s recording, so the booked meeting keeps its placeholder and no letter is written from it', async () => {
  const { meetingContextIsTooThin } = await import('../lib/offer-ai.js');
  const stub = placeholder('sales', SALES_AT, SALES_ROOM, {
    recording: { state: 'empty', ffMeetingId: 'ff-hallo', message: 'Fireflies var med, men opptaket er tomt (ingen tale, eller for kort).' },
  });
  const hallo = 'Kari Test: Hallo?\nKari Test: Hei?';
  const fragment = recording('ff-hallo', SALES_ROOM, SALES_AT - 2 * MIN, { purpose: 'sales', forSalesMeeting: true, sentenceCount: 2, transcript: hallo });
  const client = bookedClient({ meetings: [stub, fragment] });
  assert.equal(offerMeetings.offerMeetingIsFragment(fragment), true);
  assert.deepEqual(offerMeetings.transcriptMeetingIds(client), []);
  assert.deepEqual(offerMeetings.seedOfferMeetingIds({ status: 'draft', meetingIds: [stub.meetingId], meetingId: stub.meetingId }, client), [stub.meetingId]);
  // A selection saved on the fragment goes back to the booked meeting's placeholder.
  assert.deepEqual(offerMeetings.seedOfferMeetingIds({ status: 'draft', meetingIds: ['ff-hallo'], meetingId: 'ff-hallo' }, client), [stub.meetingId]);
  // Opening Tilbud writes no letter from it; product notes carry it, as Fyll ut allows.
  const stored = { meetingId: 'ff-hallo', meetLink: SALES_ROOM, startedAt: iso(SALES_AT - 2 * MIN), transcript: hallo, sentenceCount: 2 };
  const thin = (notes) => (list) => meetingContextIsTooThin(list[0] || {}, { notes, meetings: list });
  const offer = { meetingIds: [stub.meetingId] };
  assert.equal(offerMeetings.offerAutoFillDecision({ offer, meetings: [stored], tooThin: thin('') }).action, 'wait');
  assert.equal(offerMeetings.offerAutoFillDecision({ offer, meetings: [stored], tooThin: thin('Kunden vil ha booking og meny på siden.') }).action, 'fill');
  const server = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  assert.match(server, /tooThin: \(list\) => Boolean\(offerContextBlocker\(client, list\[0\], list\)\)/);
  // Once the recording with talk is linked, it is the offer's meeting.
  const real = recording('ff-real-mtg', SALES_ROOM, SALES_AT + 20 * MIN, { purpose: 'sales', forSalesMeeting: true, sentenceCount: 300 });
  assert.deepEqual(offerMeetings.seedOfferMeetingIds({ status: 'draft', meetingIds: [stub.meetingId] }, { ...client, meetings: [stub, fragment, real] }), ['ff-real-mtg']);
});

test('the card rows: placeholders have no link, a covered one is hidden, live captions and silent copies cover nothing', () => {
  ff.storeFirefliesMeeting({ meetingId: 'ff-card-live', title: 'Live', startedAt: iso(SALES_AT + MIN), meetingLink: SALES_ROOM, transcript: 'Kari: hei', isLive: true });
  ff.storeFirefliesMeeting({
    meetingId: 'ff-card-silent', title: 'Stille', startedAt: iso(SALES_AT), meetingLink: SALES_ROOM, transcript: '', summaryStatus: 'skipped', sentenceCount: 0, durationMinutes: 1,
  });
  const stub = placeholder('sales', SALES_AT, SALES_ROOM, { recording: { state: 'recording', lastSeenAt: iso(SALES_AT + 20 * MIN) } });
  const live = meetings.presentClientMeetings(bookedClient({
    meetings: [stub, recording('ff-card-live', SALES_ROOM, SALES_AT + MIN, { hasTranscript: true }), recording('ff-card-silent', SALES_ROOM, SALES_AT, { hasTranscript: false })],
  }), null, { media: false });
  const shownStub = live.find((row) => row.placeholder);
  assert.ok(shownStub, 'the bot is recording: live captions do not replace the placeholder');
  assert.equal(shownStub.transcriptUrl, '');
  assert.equal(live.find((row) => row.meetingId === 'ff-card-live').partial, true);
  const silent = live.find((row) => row.meetingId === 'ff-card-silent');
  assert.equal(silent.duplicateOf, 'ff-card-live', 'the silent copy is a duplicate of the one with talk');
  assert.deepEqual([silent.emptyFinal, live.find((row) => row.meetingId === 'ff-card-live').emptyFinal], [true, false], 'Fireflies finished the silent copy: empty, not "still coming"');
  const done = () => meetings.presentClientMeetings(bookedClient({
    meetings: [stub, recording('ff-card-live', SALES_ROOM, SALES_AT + MIN, { hasTranscript: true })],
  }), null, { media: false });
  // Fireflies finishes it with two sentences: a fragment, not the meeting, so the placeholder stays.
  ff.storeFetchedFirefliesMeeting({ meetingId: 'ff-card-live', isLive: false, summaryStatus: 'processed', transcript: 'Kari: hei\nSelger: hei', summary: 'Kort.' });
  assert.equal(done().some((row) => row.placeholder), true);
  assert.equal(done().find((row) => row.meetingId === 'ff-card-live').sentenceCount, 2, 'the card carries the stored line count');
  // The finished copy with real talk covers the placeholder.
  ff.storeFetchedFirefliesMeeting({ meetingId: 'ff-card-live', isLive: false, summaryStatus: 'processed', transcript: talk(12), summary: 'Ny nettside.' });
  assert.equal(done().some((row) => row.placeholder), false);
  // A placeholder long past its deadline with nothing recorded stays (the watchdog says missing).
  const missing = meetings.presentClientMeetings(bookedClient({
    meetings: [placeholder('workshop', WORKSHOP_AT - 30 * 24 * HOUR, WORKSHOP_ROOM, { recording: { state: 'missing' } })],
  }), null, { media: false });
  assert.equal(missing.length, 1);
  assert.equal(missing[0].placeholder, true);
});

test('one "covered" rule: the card, capture, the "uten opptak" mark and the watchdog agree about every recording', async () => {
  const live = await import('../lib/fireflies-live-sessions.js');
  const watchdog = await import('../lib/fireflies-recording-watchdog.js');
  const cover = await import('../lib/fireflies-cover.js');
  ff.storeFetchedFirefliesMeeting({ meetingId: 'ff-one-hallo', startedAt: iso(SALES_AT + MIN), meetingLink: SALES_ROOM, isLive: false, summaryStatus: 'processed', transcript: talk(3), summary: 'Hallo?' });
  ff.storeFetchedFirefliesMeeting({ meetingId: 'ff-one-capt', startedAt: iso(SALES_AT + MIN), meetingLink: SALES_ROOM, isLive: true, transcript: talk(30) });
  ff.storeFetchedFirefliesMeeting({ meetingId: 'ff-one-real', startedAt: iso(SALES_AT + 2 * MIN), meetingLink: SALES_ROOM, isLive: false, summaryStatus: 'processed', transcript: talk(12), summary: 'Ny nettside.' });
  const stub = placeholder('sales', SALES_AT, SALES_ROOM, { recording: { state: 'ended' } });
  const nowMs = SALES_AT + 4 * HOUR;
  const verdicts = (id) => {
    const client = bookedClient({ meetings: [stub, recording(id, SALES_ROOM, SALES_AT + MIN, { hasTranscript: true })] });
    const [session] = live.collectLiveSessions([client], SALES_AT - HOUR).filter((entry) => entry.slots.some((slot) => slot.kind === 'sales'));
    const decision = watchdog.recordingDecision({ client: { ...client, meetings: client.meetings.filter((row) => row !== stub) }, slotKey: `sales:${SALES_AT}`, state: 'declined', nowMs });
    return [
      meetings.clientMeetingRowsView(client).superseded.has(stub.meetingId),
      cover.clientCoveredPlaceholderIds(client).has(stub.meetingId),
      live.clientHasTranscriptForSession(client, session),
      decision.error === 'has-recording',
      watchdog.missingRecordingRows([client], { nowMs }).count === 0,
    ];
  };
  assert.deepEqual(verdicts('ff-one-hallo'), [false, false, false, false, false], 'a "hallo?" fragment covers nothing anywhere');
  assert.deepEqual(verdicts('ff-one-capt'), [false, false, false, false, false], 'live captions cover nothing anywhere');
  assert.deepEqual(verdicts('ff-one-real'), [true, true, true, true, true], 'the recording with talk covers it everywhere');
  assert.equal(cover.storedRecordCovers(ff.readStoredFirefliesMeeting('ff-one-real')), true);
  assert.equal(cover.storedRecordCovers(ff.readStoredFirefliesMeeting('ff-one-hallo')), false);
  assert.equal(cover.storedRecordIsFragment(ff.readStoredFirefliesMeeting('ff-one-hallo')), true);
  assert.equal(cover.storedRecordCovers(ff.readStoredFirefliesMeeting('ff-one-capt')), false);
});

test('M6/M12: the workshop slot keeps the recording with talk, ignores ids no longer on the card, and follows a purpose change', () => {
  ff.storeFirefliesMeeting({ meetingId: 'ff-ws-real', title: 'Workshop', startedAt: iso(WORKSHOP_AT), meetingLink: WORKSHOP_ROOM, transcript: 'A\nB\nC\nD', sentenceCount: 4, durationMinutes: 30 });
  ff.storeFirefliesMeeting({ meetingId: 'ff-ws-frag', title: 'Workshop', startedAt: iso(WORKSHOP_AT + 2 * MIN), meetingLink: WORKSHOP_ROOM, transcript: '', summaryStatus: 'skipped', sentenceCount: 0, durationMinutes: 1 });
  const base = bookedClient({
    workshopAction: { ...bookedClient().workshopAction, firefliesMeetingId: 'ff-ws-real' },
    meetings: [recording('ff-ws-real', WORKSHOP_ROOM, WORKSHOP_AT, { purpose: 'workshop', sentenceCount: 4 })],
  });
  const fragment = meetings.applyFirefliesPurpose(base, recording('ff-ws-frag', WORKSHOP_ROOM, WORKSHOP_AT + 2 * MIN, { hasTranscript: false }));
  assert.equal(fragment.ref.purpose, 'workshop');
  assert.equal(fragment.workshopAction, null, 'an empty rejoin fragment never takes the workshop slot');
  const later = meetings.applyFirefliesPurpose(base, recording('ff-ws-next', WORKSHOP_ROOM, WORKSHOP_AT + 9 * 24 * HOUR, { sentenceCount: 2 }));
  assert.equal(later.workshopAction?.firefliesMeetingId, 'ff-ws-next', 'a later workshop meeting takes the slot, as before');
  assert.equal(meetings.meetingIdForPurpose(base, 'workshop'), 'ff-ws-real');
  assert.equal(meetings.meetingIdForPurpose({ ...base, meetings: [] }, 'workshop'), '', 'a slot id that left the card is another client\'s now');
  const retagged = { ...base, meetings: [recording('ff-ws-real', SALES_ROOM, SALES_AT, { purpose: 'sales' })] };
  assert.equal(meetings.meetingIdForPurpose(retagged, 'workshop'), '', 'a slot id whose recording is the sales meeting now is not the workshop');
});

test('M6 (review): a slot that already names a rejoin fragment reads and moves to the primary', () => {
  ff.storeFirefliesMeeting({ meetingId: 'ff-slot-frag', title: 'Workshop', startedAt: iso(WORKSHOP_AT), meetingLink: WORKSHOP_ROOM, transcript: '', summaryStatus: 'skipped', sentenceCount: 0, durationMinutes: 1 });
  ff.storeFirefliesMeeting({ meetingId: 'ff-slot-main', title: 'Workshop', startedAt: iso(WORKSHOP_AT + 5 * MIN), meetingLink: WORKSHOP_ROOM, transcript: talk(30), sentenceCount: 300, durationMinutes: 90 });
  ff.storeFirefliesMeeting({ meetingId: 'ff-act-frag', title: 'Plan', startedAt: iso(SALES_AT + 2 * 24 * HOUR), meetingLink: ACTION_ROOM, transcript: 'Kari: hei', sentenceCount: 1, durationMinutes: 1 });
  ff.storeFirefliesMeeting({ meetingId: 'ff-act-main', title: 'Plan', startedAt: iso(SALES_AT + 2 * 24 * HOUR + 3 * MIN), meetingLink: ACTION_ROOM, transcript: talk(40), sentenceCount: 40, durationMinutes: 30 });
  const client = bookedClient({
    // Linked before the deploy: the workshop slot and the Møte action hold the fragments.
    workshopAction: { ...bookedClient().workshopAction, firefliesMeetingId: 'ff-slot-frag' },
    nextActions: [{ ...bookedClient().nextActions[0], firefliesMeetingId: 'ff-act-frag' }],
    meetings: [
      recording('ff-slot-frag', WORKSHOP_ROOM, WORKSHOP_AT, { purpose: 'workshop', hasTranscript: false }),
      recording('ff-slot-main', WORKSHOP_ROOM, WORKSHOP_AT + 5 * MIN, { purpose: 'workshop' }),
      recording('ff-act-frag', ACTION_ROOM, SALES_AT + 2 * 24 * HOUR),
      recording('ff-act-main', ACTION_ROOM, SALES_AT + 2 * 24 * HOUR + 3 * MIN),
    ],
  });
  assert.equal(meetings.meetingIdForPurpose(client, 'workshop'), 'ff-slot-main', 'the project document reads the real workshop');
  const plan = meetings.planClientMeetingSync(client);
  assert.deepEqual(plan.slots, {
    workshopMeetingId: 'ff-slot-main',
    actions: [{ actionId: 'na-plan', meetingId: 'ff-act-main' }],
  });
  const fixed = { ...client, workshopAction: { ...client.workshopAction, firefliesMeetingId: 'ff-slot-main' }, nextActions: [{ ...client.nextActions[0], firefliesMeetingId: 'ff-act-main' }] };
  assert.deepEqual(meetings.planClientMeetingSync(fixed).slots, {}, 'nothing to move once they name the primaries');
});

test('sync: rows linked before the rules get their purpose, slot and sentence count; covered placeholders are listed; a person\'s pick stays', () => {
  ff.storeFirefliesMeeting({ meetingId: 'ff-sync-1', title: 'Salg', startedAt: iso(SALES_AT + MIN), meetingLink: SALES_ROOM, transcript: talk(40), sentenceCount: 40 });
  const stub = placeholder('sales', SALES_AT, SALES_ROOM);
  const plan = meetings.planClientMeetingSync(bookedClient({
    meetings: [
      stub,
      // Tagged by the old clock rule; the room says sales.
      recording('ff-sync-1', SALES_ROOM, SALES_AT + MIN, { purpose: 'workshop', hasTranscript: true }),
      recording('ff-sync-2', WORKSHOP_ROOM, WORKSHOP_AT, { purpose: 'sales', purposePickedAt: iso(WORKSHOP_AT), hasTranscript: false }),
    ],
  }));
  const patch = plan.patches.find((entry) => entry.meetingId === 'ff-sync-1')?.patch;
  assert.deepEqual([patch.purpose, patch.slotKey, patch.forSalesMeeting, patch.sentenceCount], ['sales', `sales:${SALES_AT}`, true, 40]);
  assert.equal(plan.patches.some((entry) => entry.meetingId === 'ff-sync-2'), false);
  assert.deepEqual(plan.drop, [stub.meetingId]);
});

test('a person\'s purpose pick puts the recording on that slot; "" goes back to automatic', () => {
  const client = bookedClient();
  const row = recording('ff-pick', OTHER_ROOM, WORKSHOP_AT + 6 * HOUR);
  const picked = meetings.purposePickPatch(client, row, 'workshop', { by: 'Kari Test', nowMs: WORKSHOP_AT });
  assert.deepEqual(
    [picked.purpose, picked.slotKey, picked.forSalesMeeting, picked.purposePickedBy, picked.purposePickedAt],
    ['workshop', `workshop:${WORKSHOP_AT}`, false, 'Kari Test', iso(WORKSHOP_AT)],
  );
  const back = meetings.purposePickPatch(client, { ...row, ...picked, meetLink: WORKSHOP_ROOM, startedAt: iso(WORKSHOP_AT + 3 * MIN) }, '');
  assert.deepEqual([back.purpose, back.slotKey, back.purposePickedAt], ['workshop', `workshop:${WORKSHOP_AT}`, '']);
});

test('M11/F13: the stored match says what the card says, a person pins it, exclusions are kept, and nothing is written for no change', () => {
  ff.storeFirefliesMeeting({ meetingId: 'ff-store-1', title: 'Salg', startedAt: iso(SALES_AT), meetingLink: SALES_ROOM, transcript: 'A' });
  const match = ff.storedMatchForCard({ id: 'c-booked', businessName: 'Testfirma AS' }, { linkedBy: 'manual', purpose: 'sales', slotKey: `sales:${SALES_AT}`, confidence: 'manual' });
  const first = ff.setStoredFirefliesClientLink('ff-store-1', { match, pin: { clientId: 'c-booked', linkedBy: 'manual' }, include: 'c-booked' }, { nowMs: SALES_AT });
  assert.deepEqual([first.match.clientId, first.match.purpose, first.match.slotKey, first.pin.clientId], ['c-booked', 'sales', `sales:${SALES_AT}`, 'c-booked']);
  const again = ff.setStoredFirefliesClientLink('ff-store-1', { match, pin: { clientId: 'c-booked', linkedBy: 'manual' } }, { nowMs: SALES_AT + HOUR });
  assert.equal(again.updatedAt, first.updatedAt, 'the same link writes nothing');
  assert.equal(again.match.linkedAt, first.match.linkedAt);
  const excluded = ff.setStoredFirefliesClientLink('ff-store-1', { exclude: 'c-booked', pin: null, match: null }, { nowMs: SALES_AT + 2 * HOUR });
  assert.deepEqual([excluded.excludedClientIds, excluded.pin, excluded.match], [['c-booked'], null, null]);
  // A fresh copy from Fireflies keeps the pin and the exclusions.
  const merged = ff.storeFetchedFirefliesMeeting({ meetingId: 'ff-store-1', transcript: 'A\nB', summaryStatus: 'processed' });
  assert.deepEqual(merged.excludedClientIds, ['c-booked']);
  assert.equal(ff.setStoredFirefliesClientLink('ff-missing', { match }), null, 'only a stored record is touched');
  // ...unless an exclusion must stick for a card row whose recording was never stored.
  const bare = ff.setStoredFirefliesClientLink('ff-never-stored', { exclude: 'c-booked' }, { create: true, nowMs: SALES_AT });
  assert.deepEqual([bare.meetingId, bare.excludedClientIds], ['ff-never-stored', ['c-booked']]);
  const merged2 = ff.storeFirefliesMeeting({ meetingId: 'ff-never-stored', title: 'Salg', startedAt: iso(SALES_AT), meetingLink: SALES_ROOM, transcript: 'A' });
  assert.deepEqual(merged2.excludedClientIds, ['c-booked'], 'the copy from Fireflies merges into it and keeps the exclusion');
  // The sweep: one write sets every match to the card that holds it, or nothing.
  ff.storeFirefliesMeeting({ meetingId: 'ff-store-2', title: 'Ukoblet', startedAt: iso(SALES_AT), meetingLink: OTHER_ROOM, transcript: 'A', match: { clientId: 'c-stale', linkedBy: 'auto' } });
  const synced = ff.syncStoredFirefliesMatches([
    { meetingId: 'ff-store-1', match },
    { meetingId: 'ff-store-2', match: null },
  ]);
  assert.equal(synced.changed, 2);
  assert.equal(ff.readStoredFirefliesMeeting('ff-store-2').match, null);
  assert.equal(ff.syncStoredFirefliesMatches([{ meetingId: 'ff-store-1', match }]).changed, 0);
  // Unmatched means on no client's card.
  const holders = new Map([['ff-store-1', 'c-booked']]);
  const unmatched = ff.listStoredFirefliesMeetings({ unmatchedOnly: true, holders }).map((row) => row.meetingId);
  assert.ok(unmatched.includes('ff-store-2'));
  assert.equal(unmatched.includes('ff-store-1'), false);
  assert.deepEqual(ff.listStoredFirefliesMeetings({ clientId: 'c-booked', holders }).map((row) => row.meetingId), ['ff-store-1']);
});

test('the compact ref carries the sentence count; the webhook keeps the match the link synced', async () => {
  assert.equal(ff.meetingRefForClient({ meetingId: 'x', transcript: 'A\nB\n\nC' }).sentenceCount, 3);
  assert.equal(ff.meetingRefForClient({ meetingId: 'x', sentenceCount: 0 }).sentenceCount, 0);
  assert.equal(ff.meetingRefForClient({ meetingId: 'x' }).sentenceCount, '');
  const linked = [];
  const result = await ff.notifyFirefliesRecording(
    { meetingId: 'ff-hook-1', eventType: 'Transcription completed' },
    { apiKey: 'test-key', notifyEmail: 'ansatte@asoldi.com' },
    {
      fetchTranscript: async () => ({ id: 'ff-hook-1', title: 'Salg', meeting_link: SALES_ROOM, dateString: iso(SALES_AT), sentences: [{ speaker_name: 'Kari', text: 'Hei' }], is_live: false, meeting_info: { summary_status: 'processing' } }),
      matchClients: () => ({ best: { clientId: 'c-booked', businessName: 'Testfirma AS', confidence: 'high' }, candidates: [] }),
      // The server's link writes the card's match (purpose, slot) onto the stored record.
      linkMeeting: (clientId, ref) => {
        linked.push(ref);
        ff.setStoredFirefliesClientLink(ref.meetingId, { match: ff.storedMatchForCard({ id: clientId, businessName: 'Testfirma AS' }, { ...ref, purpose: 'sales', slotKey: `sales:${SALES_AT}` }) });
      },
      sendEmail: async () => {},
    },
  );
  assert.equal(linked.length, 1);
  assert.equal(result.match?.slotKey, `sales:${SALES_AT}`);
  assert.equal(ff.readStoredFirefliesMeeting('ff-hook-1').match.purpose, 'sales', 'not overwritten by the bare automatic match');
});

test('data/sales.js keeps the new row fields and patches rows of several clients in one write', () => {
  const a = sales.createSalesClient({ businessName: 'Testfirma A AS' });
  const b = sales.createSalesClient({ businessName: 'Testfirma B AS' });
  sales.linkMeetingToSalesClient(a.id, { meetingId: 'ff-row-a', title: 'A', sentenceCount: '12', purposePickedBy: 'Kari Test', purposePickedAt: iso(SALES_AT) });
  sales.linkMeetingToSalesClient(b.id, { meetingId: 'ff-row-b', title: 'B' });
  const row = sales.getSalesClientById(a.id).meetings[0];
  assert.deepEqual([row.sentenceCount, row.purposePickedBy, row.purposePickedAt], [12, 'Kari Test', iso(SALES_AT)]);
  assert.equal(sales.getSalesClientById(b.id).meetings[0].sentenceCount, '');
  const changed = sales.patchSalesMeetingRows([
    { clientId: a.id, meetingId: 'ff-row-a', patch: { purpose: 'sales', slotKey: 'sales:1' } },
    { clientId: b.id, meetingId: 'ff-row-b', patch: { purpose: 'workshop', recording: { state: 'missing' } } },
    { clientId: b.id, meetingId: 'gone', patch: { purpose: 'sales' } },
  ]);
  assert.equal(changed, 2);
  assert.equal(sales.getSalesClientById(a.id).meetings[0].slotKey, 'sales:1');
  const rowB = sales.getSalesClientById(b.id).meetings[0];
  assert.deepEqual([rowB.purpose, rowB.recording], ['workshop', null], 'a recording state is not set through a row patch');
});

// The rules themselves are exercised in scripts/fireflies-linking.test.mjs; these pin the thin glue.
test('server.js: every link goes through the linker, and the offer and routes read the card', () => {
  const server = readFileSync(fileURLToPath(new URL('../server.js', import.meta.url)), 'utf8');
  const between = (from, to) => server.slice(server.indexOf(from), server.indexOf(to, server.indexOf(from) + from.length));
  const linker = between('function firefliesLinker()', 'function linkFirefliesMeeting(');
  assert.match(linker, /createFirefliesLinker\(\{\s*sales,/);
  assert.match(linker, /stripFromOffer: \(clientId, meetingId\) => stripMeetingFromClientOffer\(clientId, meetingId\),/);
  assert.match(linker, /onWorkshopRecording: \(clientId\) => scheduleWorkshopProjectDocument\(clientId\),/);
  const link = between('function linkFirefliesMeeting(', 'function firefliesClientDeps()');
  assert.match(link, /return firefliesLinker\(\)\.link\(clientId, ref\);/);
  assert.match(link, /return firefliesLinker\(\)\.unlink\(clientId, meetingId\);/);
  assert.equal(server.includes('recordingMatchesSalesMeeting'), false, 'the room decides the purpose, not the clock');
  const deps = between('function firefliesClientDeps()', 'const firefliesMediaInFlight');
  assert.match(deps, /matchClients: async \(record\) => matchRecordingToClients\(record\),/);
  assert.equal(deps.includes('salesOwnerEmailMap'), false, 'no owner e-mail lookups per webhook');
  const stored = between('function linkStoredTranscriptToClient(', 'function syncClientTranscriptFlagsFromStore(');
  assert.match(stored, /const linked = firefliesLinker\(\)\.tryLink\(targetId, ref\);\s*return linked\.refused \? null : linked\.client;/, 'a refused link says so');
  const view = between('function canViewMeeting(', "app.get('/api/admin/fireflies/meetings', salesAuth");
  assert.match(view, /sales\.findSalesClientByMeetingId\(/);
  assert.equal(view.includes('match?.clientId'), false);
  const media = between("app.get('/api/admin/fireflies/meetings/:meetingId/media/:kind'", "app.post('/api/admin/sales/:id/open-meet'");
  assert.match(media, /if \(!canViewMeeting\(req, record\)\) return res\.status\(403\)/);
  const backfill = between('function applyFirefliesMeetLinkBackfill(', 'let firefliesMeetLinkBackfillAt');
  assert.match(backfill, /const plan = firefliesLinker\(\)\.backfill\(\{ archiveLost \}\);/);
  assert.match(backfill, /if \(skipped !== firefliesMeetLinkBackfillSkipped\)/, 'a skipped run is said once, not every 15 seconds');
  const guard = between('function ensureFirefliesMeetLinkBackfill(', 'function clientAfterFirefliesBackfill(');
  assert.match(guard, /if \(firefliesStoreSource\('meetings'\) === 'unreadable'\) return firefliesMeetLinkBackfillSummary;/);
  const paste = between("app.post('/api/admin/sales/:id/offer/use-meeting'", "app.post('/api/admin/sales/:id/offer/request-review'");
  assert.match(paste, /if \(holder && holder\.id !== client\.id && !req\.salesUser\?\.isAdmin\) \{\s*return res\.status\(409\)/);
  assert.match(paste, /const holders = req\.salesUser\?\.isAdmin \? null : firefliesHolderMap\(\);/);
  const offerMeeting = between('function presentMeetingForOffer(', 'function presentOfferMeetings(');
  assert.equal(offerMeeting.includes('firefliesLiveJoinedAt'), false, 'never from the calendar\'s live-join stamps');
  assert.match(offerMeeting, /liveJoined: recordingState === 'recording',/);
  assert.match(offerMeeting, /pendingTranscript: !hasTranscript && !hasSummary && offerMeetingPending\(meeting\),/);
  assert.match(offerMeeting, /emptyFinal: Boolean\(stored\) && storedMeetingIsEmptyFinal\(stored\),/);
  // A lock that left the card (moved by the old hub) never hands this offer another client's transcript.
  const forOffer = between('function meetingForOffer(', 'function syncOfferMeetingSelection(');
  assert.match(forOffer, /\(client\?\.meetings \|\| \[\]\)\.some\(\(row\) => sanitizeText\(row\.meetingId\) === lock\)/);
  assert.match(forOffer, /if \(client\?\.progression\?\.meetingHeld && lockOnCard\) \{/);
  // Tilbudsgjennomgang reads the card's rows (duplicateOf, slotKey, emptyFinal...), recordings only.
  const compact = between('function compactOfferClient(', 'function presentOffer(');
  assert.match(compact, /meetings: presentClientMeetings\(client, null, \{ media: false \}\)\.filter\(\(row\) => !row\.placeholder\),/);
  const detail = between("app.get('/api/admin/offers/:id', salesAuth", "app.post('/api/admin/offers/:id/client-intent'");
  assert.match(detail, /const meetings = \(compact\?\.meetings \|\| \[\]\)\.map\(/);
  const picker = between('function presentOfferMeetings(', 'async function offerIdentityValues(');
  assert.match(picker, /emptyFinal: Boolean\(row\.emptyFinal\),\s*pendingTranscript: Boolean\(row\.pendingTranscript\),/);
  assert.match(server, /unmatchedMeetings: listStoredFirefliesMeetings\(\{ unmatchedOnly: true, holders: firefliesHolderMap\(\) \}\)\.length,/);
});

test('server.js: the purpose, exclude and unlink routes check access and go through the linker', () => {
  const server = readFileSync(fileURLToPath(new URL('../server.js', import.meta.url)), 'utf8');
  const between = (from, to) => server.slice(server.indexOf(from), server.indexOf(to, server.indexOf(from) + from.length));
  const purpose = between("app.post('/api/admin/sales/:id/meetings/:meetingId/purpose'", "app.post('/api/admin/fireflies/meetings/:meetingId/refresh'");
  assert.match(purpose, /salesAuth/);
  assert.match(purpose, /if \(!canAccessSalesClient\(req, client\)\) return res\.status\(403\)/);
  assert.match(purpose, /\['', 'sales', 'workshop', 'iteration', 'booker'\]\.includes\(purpose\)/);
  assert.match(purpose, /firefliesLinker\(\)\.setPurpose\(client\.id, meetingId, purpose, \{/);
  assert.match(purpose, /res\.json\(\{ client: jsonSalesClient\(updated \|\| client\) \}\);/);
  const exclude = between("app.post('/api/admin/fireflies/meetings/:meetingId/exclude'", "app.post('/api/admin/sales/:id/meetings/:meetingId/purpose'");
  assert.match(exclude, /if \(!canAccessSalesClient\(req, client\)\) return res\.status\(403\)/);
  assert.match(exclude, /const result = firefliesLinker\(\)\.exclude\(client\.id, meetingId\);/);
  assert.match(exclude, /if \(!result\.ok\) \{\s*return res\.status\(503\)/);
  assert.match(exclude, /res\.json\(\{ ok: true, client: jsonSalesClient\(/);
  const unlink = between("app.post('/api/admin/fireflies/meetings/:meetingId/unlink'", "app.post('/api/admin/fireflies/meetings/:meetingId/exclude'");
  assert.match(unlink, /if \(!requireOfferAdmin\(req, res\)\) return;/);
  assert.match(unlink, /firefliesLinker\(\)\.unlinkFromHolder\(record\.meetingId\)/);
});
