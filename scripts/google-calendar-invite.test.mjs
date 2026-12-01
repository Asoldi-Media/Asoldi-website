import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  attendeesToReinvite,
  buildEventSummary,
  buildGoogleCalendarInvitationSubject,
  buildMeetingAttendees,
  calendarInviteLeadMs,
  firefliesNotetakerEmail,
  shouldIncludeFireflies,
  withoutAttendeeEmails,
  toCalendarDateTime,
  calendarEventStartMatches,
  shouldForceCalendarRecreate,
  presentCalendarEvent,
  recordedSalesActionCalendarPlan,
  resolveSalesReminderDurationMinutes,
  resolveSalesCalendarPreviewAccountKey,
  resolveSalesCalendarWeekSources,
  MAX_CALENDAR_WEEK_SOURCES,
  googleCalendarOauthScopes,
  googleMailboxFromCalendarHtmlLink,
  googleWorkspaceCalendarScopes,
} from '../lib/google-calendar.js';
import {
  GOOGLE_CALENDAR_OAUTH_EVENT,
  renderGoogleCalendarOAuthResultHtml,
} from '../lib/google-calendar-oauth-ui.js';

const client = {
  businessName: 'Test Bakeri',
  contactPerson: 'Damian',
  contactEmail: 'daracha777@gmail.com',
  meetingMode: 'online',
  meetingAt: '2026-09-21T08:00:00.000Z',
};

test('calendar upsert restores cancelled events onto the organizer calendar', () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../lib/google-calendar.js'), 'utf8');
  const upsert = src.slice(src.indexOf('export async function upsertMeetingEvent'));
  assert.match(upsert.slice(0, 9000), /status\)\.toLowerCase\(\) === 'cancelled'/);
  assert.match(upsert.slice(0, 12000), /status: 'confirmed'/);
});

test('silent calendar creates do not include the guest', () => {
  assert.deepEqual(buildMeetingAttendees(client, { includeAttendees: false }), []);
});

test('invite send includes the guest as needsAction', () => {
  const attendees = buildMeetingAttendees(client, { includeAttendees: true });
  assert.equal(attendees.length, 1);
  assert.equal(attendees[0].email, 'daracha777@gmail.com');
  assert.equal(attendees[0].responseStatus, 'needsAction');
});

test('Fireflies is added only when the sales meeting asks for it', () => {
  const plain = buildMeetingAttendees(client, { includeAttendees: true, includeFireflies: false });
  assert.equal(plain.some((entry) => entry.email.endsWith('@fireflies.ai')), false);
  const withBot = buildMeetingAttendees(client, { includeAttendees: true, includeFireflies: true });
  assert.equal(withBot.length, 2);
  assert.equal(withBot[1].email, firefliesNotetakerEmail());
  const botOnly = buildMeetingAttendees(client, { includeAttendees: false, includeFireflies: true });
  assert.equal(botOnly.length, 1);
  assert.equal(botOnly[0].email, firefliesNotetakerEmail());
});

test('silent calendar creates do not add Fred until the invite is actually sent', () => {
  // The Fireflies key owner hosts these events (fred@ never goes on anyone else's; see below).
  const organizerEmail = 'damian@asoldi.com';
  assert.equal(shouldIncludeFireflies({
    isOnline: true,
    addFireflies: true,
    sendUpdates: 'none',
    alreadyOnEvent: false,
    organizerEmail,
  }), false);
  assert.equal(shouldIncludeFireflies({
    isOnline: true,
    addFireflies: true,
    sendUpdates: 'all',
    alreadyOnEvent: false,
    organizerEmail,
  }), true);
  assert.equal(shouldIncludeFireflies({
    isOnline: true,
    addFireflies: false,
    sendUpdates: 'all',
    alreadyOnEvent: false,
    organizerEmail,
  }), false);
  assert.equal(shouldIncludeFireflies({
    isOnline: false,
    addFireflies: true,
    sendUpdates: 'all',
    alreadyOnEvent: false,
    organizerEmail,
  }), false);
});

test('calendar upsert keeps an in-progress room when preserveForeignMeet is set', () => {
  const src = readFileSync(new URL('../lib/google-calendar.js', import.meta.url), 'utf8');
  assert.match(src, /options\?\.preserveForeignMeet/);
  assert.match(src, /liveHangout \|\| existingMeetLink/);
  assert.match(src, /lockedMeetLink/);
  assert.match(src, /Google Meet: \$\{meet\}/);
  assert.match(src, /foreignMeetKept/);
  assert.match(src, /Do not mint a second room on a time change/);
  assert.match(src, /forceNewMeet/);
  assert.match(src, /requestOwnedConference/);
  assert.match(src, /forceOwnerMeet: Boolean\(options\?\.forceOwnerMeet\) \|\| forceNewMeet/);
  assert.match(src, /The shared service account cannot host this room/);
  const stampBlock = src.slice(src.indexOf('let meetHostVerifiedEmail'));
  assert.match(stampBlock.slice(0, 500), /requestOwnedConference/);
  assert.equal(stampBlock.slice(0, 900).includes('salesMeetLooksOwnerHosted'), false);
  const replaceBlock = src.slice(src.indexOf('if (needsFreshConference)'));
  assert.match(replaceBlock.slice(0, 900), /includeAttendees = true/);
});

test('recorded extra Møte plans Meet plus Fireflies and no client email', () => {
  const plan = recordedSalesActionCalendarPlan();
  assert.equal(plan.includeClient, false);
  assert.equal(plan.includeFireflies, true);
  assert.equal(plan.createMeet, true);
  assert.equal(plan.sendUpdates, 'all');
  assert.equal(plan.durationMinutes, 60);
  const guests = buildMeetingAttendees(client, { includeAttendees: plan.includeClient, includeFireflies: plan.includeFireflies });
  assert.equal(guests.length, 1);
  assert.equal(guests[0].email, firefliesNotetakerEmail());
  assert.equal(resolveSalesReminderDurationMinutes(), 15);
});

test('fred@ only goes on events the Fireflies key owner hosts; other reps\' events never carry him', () => {
  // Fireflies answers fred@ for the ORGANIZER's own account, which the hub key cannot read.
  assert.equal(shouldIncludeFireflies({
    isOnline: true,
    addFireflies: true,
    sendUpdates: 'all',
    organizerEmail: 'alexander@asoldi.com',
  }), false);
  assert.equal(shouldIncludeFireflies({
    isOnline: true,
    addFireflies: false,
    sendUpdates: 'none',
    alreadyOnEvent: true,
    organizerEmail: 'alexander@asoldi.com',
  }), false);
  assert.equal(shouldIncludeFireflies({
    isOnline: true,
    addFireflies: true,
    sendUpdates: 'all',
    organizerEmail: 'Damian@asoldi.com',
  }), true);
  // A host we cannot name fails closed: it might be another rep (a token with no e-mail, a shared calendar).
  assert.equal(shouldIncludeFireflies({ isOnline: true, addFireflies: true, sendUpdates: 'all', organizerEmail: '' }), false);
  assert.equal(shouldIncludeFireflies({ isOnline: true, addFireflies: true, sendUpdates: 'all' }), false);
  const repHosted = buildMeetingAttendees(client, { includeAttendees: true, includeFireflies: true, organizerEmail: 'alexander@asoldi.com' });
  assert.equal(repHosted.some((entry) => entry.email.endsWith('@fireflies.ai')), false);
  const unknownHost = buildMeetingAttendees(client, { includeAttendees: false, includeFireflies: true, organizerEmail: '' });
  assert.deepEqual(unknownHost, [], 'the extra Møte of a mailbox we cannot name gets no fred@');
  const ownerHosted = buildMeetingAttendees(client, { includeAttendees: false, includeFireflies: true, organizerEmail: 'damian@asoldi.com' });
  assert.deepEqual(ownerHosted.map((entry) => entry.email), [firefliesNotetakerEmail()]);
  // The calendar writes pass the mailbox that hosts the event.
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../lib/google-calendar.js'), 'utf8');
  const upsert = src.slice(src.indexOf('export async function upsertMeetingEvent'));
  assert.match(upsert.slice(0, 9000), /shouldIncludeFireflies\(\{[^}]*organizerEmail: auth\.googleEmail/);
  const recorded = src.slice(src.indexOf('export async function upsertRecordedSalesActionEvent'));
  assert.match(recorded.slice(0, 2500), /buildMeetingAttendees\(client, \{[^}]*organizerEmail: auth\.googleEmail/);
  const server = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../server.js'), 'utf8');
  const syncFn = server.slice(server.indexOf('async function maybeSyncCalendar'), server.indexOf('async function maybeSyncNextActionCalendars'));
  assert.match(syncFn, /firefliesNotetakerAllowedForOrganizer\(syncCalendarStatus\.googleEmail\)/);
  assert.match(syncFn, /addFireflies: isOnline && firefliesWanted/);
  // Card saves after the confirmation no longer re-sync the event to add him (that re-sent the client's invite).
  assert.equal(server.includes('inviteFirefliesAfterConfirmation'), false);
});

test('silent updates keep Fred after he was already invited', () => {
  assert.equal(shouldIncludeFireflies({
    isOnline: true,
    addFireflies: false,
    sendUpdates: 'none',
    alreadyOnEvent: true,
    organizerEmail: 'damian@asoldi.com',
  }), true);
  assert.equal(shouldIncludeFireflies({
    isOnline: true,
    addFireflies: true,
    sendUpdates: 'none',
    alreadyOnEvent: false,
    organizerEmail: 'damian@asoldi.com',
  }), false);
});

test('Fred is stripped before a real invite if he was only saved on the event', () => {
  const current = [
    { email: 'daracha777@gmail.com' },
    { email: firefliesNotetakerEmail() },
  ];
  assert.deepEqual(
    attendeesToReinvite(current, ['daracha777@gmail.com', firefliesNotetakerEmail()]),
    ['daracha777@gmail.com', firefliesNotetakerEmail()]
  );
  const leftover = withoutAttendeeEmails(current, [firefliesNotetakerEmail()]);
  assert.equal(leftover.length, 1);
  assert.equal(leftover[0].email, 'daracha777@gmail.com');
});

test('Google invitation subject matches Gmail’s invite prefix', () => {
  const summary = buildEventSummary(client);
  const subject = buildGoogleCalendarInvitationSubject(client, 'Europe/Oslo');
  assert.match(summary, /Online møte/);
  assert.match(subject, /^Invitasjon: Asoldi · Online møte · Test Bakeri @ /);
});

test('calendar invite lead defaults to 8s and can be disabled', () => {
  const previous = process.env.CALENDAR_INVITE_LEAD_MS;
  delete process.env.CALENDAR_INVITE_LEAD_MS;
  assert.equal(calendarInviteLeadMs(), 8000);
  process.env.CALENDAR_INVITE_LEAD_MS = '0';
  assert.equal(calendarInviteLeadMs(), 0);
  if (previous == null) delete process.env.CALENDAR_INVITE_LEAD_MS;
  else process.env.CALENDAR_INVITE_LEAD_MS = previous;
});

test('OAuth success page tells the sales tab the calendar is connected', () => {
  const html = renderGoogleCalendarOAuthResultHtml({
    ok: true,
    googleEmail: 'rep@asoldi.com',
    googleName: 'Rep',
    tokenUpdatedAt: '2026-09-28T09:00:00.000Z',
  });
  assert.match(html, /Google Calendar connected as rep@asoldi\.com/);
  assert.match(html, /BroadcastChannel/);
  assert.match(html, /window\.opener\.postMessage/);
  assert.match(html, /localStorage\.setItem/);
  assert.match(html, new RegExp(GOOGLE_CALENDAR_OAUTH_EVENT));
  assert.match(html, /"connected":true/);
  assert.match(html, /window\.close\(\)/);
});

test('OAuth failure page tells the sales tab the connect did not finish', () => {
  const html = renderGoogleCalendarOAuthResultHtml({
    ok: false,
    error: 'Invalid or expired OAuth state.',
  });
  assert.match(html, /Invalid or expired OAuth state/);
  assert.match(html, /"connected":false/);
  assert.match(html, /BroadcastChannel/);
});

test('calendar event dateTimes are Oslo wall clock without a Z suffix', () => {
  assert.equal(toCalendarDateTime('2026-10-01T13:00:00.000Z', 'Europe/Oslo'), '2026-10-01T15:00:00');
  assert.equal(toCalendarDateTime('2026-10-07T13:00:00.000Z', 'Europe/Oslo'), '2026-10-07T15:00:00');
});

test('calendar start match detects a stale event that never moved', () => {
  const want = '2026-10-01T13:00:00.000Z';
  assert.equal(calendarEventStartMatches({ start: { dateTime: '2026-10-01T15:00:00+02:00' } }, want), true);
  assert.equal(calendarEventStartMatches({ start: { dateTime: '2026-09-14T09:00:00+02:00' } }, want), false);
});

test('an already-created calendar event is recreated when the meeting time changes', () => {
  assert.equal(
    shouldForceCalendarRecreate('2026-09-14T09:00:00.000Z', '2026-10-01T13:00:00.000Z', 'evt-1'),
    true
  );
  assert.equal(
    shouldForceCalendarRecreate('2026-10-01T13:00:00.000Z', '2026-10-01T13:00:00.000Z', 'evt-1'),
    false
  );
  assert.equal(
    shouldForceCalendarRecreate('2026-09-14T09:00:00.000Z', '2026-10-01T13:00:00.000Z', ''),
    false
  );
});

test('sales calendar preview uses the filtered owner only for admin', () => {
  assert.equal(
    resolveSalesCalendarPreviewAccountKey({
      actorAccountKey: 'admin:damian@asoldi.com',
      isAdmin: true,
      ownerId: 'sales:alexander',
    }),
    'sales:alexander'
  );
  assert.equal(
    resolveSalesCalendarPreviewAccountKey({
      actorAccountKey: 'sales:alexander',
      isAdmin: false,
      ownerId: 'sales:someone-else',
    }),
    'sales:alexander'
  );
  assert.equal(
    resolveSalesCalendarPreviewAccountKey({
      actorAccountKey: 'admin:damian@asoldi.com',
      isAdmin: true,
      ownerId: 'unassigned',
    }),
    'admin:damian@asoldi.com'
  );
});

test('calendar event details keep the title for sales even when Google embed would say Opptatt', () => {
  const shown = presentCalendarEvent({
    id: 'evt-1',
    summary: 'Asoldi · Online møte · Bakeri',
    start: { dateTime: '2026-09-30T07:00:00.000Z' },
    end: { dateTime: '2026-09-30T07:30:00.000Z' },
    location: 'Meet',
    hangoutLink: 'https://meet.google.com/abc-defg-hij',
    htmlLink: 'https://www.google.com/calendar/event?eid=1',
  });
  assert.equal(shown.summary, 'Asoldi · Online møte · Bakeri');
  assert.equal(shown.meetLink, 'https://meet.google.com/abc-defg-hij');
  assert.equal(presentCalendarEvent({ start: { dateTime: '2026-09-30T07:00:00.000Z' } }).summary, 'Opptatt');
});

test('sales calendar oauth asks to read the whole calendar, not only events the app created', () => {
  const scopes = googleCalendarOauthScopes();
  assert.equal(scopes.includes('https://www.googleapis.com/auth/calendar.events'), true);
  assert.equal(scopes.includes('https://www.googleapis.com/auth/calendar.readonly'), true);
  assert.equal(scopes.includes('https://www.googleapis.com/auth/calendar.acls'), true);
  assert.equal(scopes.includes('https://www.googleapis.com/auth/gmail.readonly'), true);
});

test('sales calendar oauth may open the host’s own Meet rooms; delegation never asks for Meet', () => {
  const scopes = googleCalendarOauthScopes();
  assert.equal(scopes.includes('https://www.googleapis.com/auth/meetings.space.settings'), true);
  assert.equal(scopes.includes('https://www.googleapis.com/auth/meetings.space.created'), true);
  // asoldi.com has no Workspace: a service account can never act on a mailbox's rooms.
  assert.equal(googleWorkspaceCalendarScopes().some((scope) => scope.includes('/auth/meetings.')), false);
});

test('Meet co-hosts always load every sales user, so a new rep is included', () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../lib/google-calendar.js'), 'utf8');
  const fn = src.slice(src.indexOf('export function meetCohostEmails'), src.indexOf('export const MAX_CALENDAR_WEEK_SOURCES'));
  assert.match(fn, /listSalesStaffProfiles\(\)/);
});

test('admin week view uses the filtered rep, or every connected sales mailbox', () => {
  const connected = [
    { accountKey: 'admin:damian@asoldi.com', googleEmail: 'damian@asoldi.com' },
    { accountKey: 'sales:alexander', googleEmail: 'alexander@asoldi.com' },
    { accountKey: 'sales:future', googleEmail: 'future@asoldi.com' },
  ];
  assert.deepEqual(
    resolveSalesCalendarWeekSources({
      actorAccountKey: 'admin:damian@asoldi.com',
      isAdmin: true,
      ownerId: 'sales:alexander',
      connectedSources: connected,
    }),
    [{ accountKey: 'sales:alexander', googleEmail: 'alexander@asoldi.com' }]
  );
  assert.deepEqual(
    resolveSalesCalendarWeekSources({
      actorAccountKey: 'admin:damian@asoldi.com',
      isAdmin: true,
      ownerId: '',
      connectedSources: connected,
    }),
    connected
  );
  assert.deepEqual(
    resolveSalesCalendarWeekSources({
      actorAccountKey: 'sales:alexander',
      isAdmin: false,
      ownerId: 'sales:someone-else',
      connectedSources: connected,
    }),
    [{ accountKey: 'sales:alexander', googleEmail: 'alexander@asoldi.com' }]
  );
  assert.equal(MAX_CALENDAR_WEEK_SOURCES, 8);
});

test('sales header calendar is an on-site week grid and never iframes Google Calendar', () => {
  const weekSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../app/pages/Admin/sections/SalesCalendarWeek.tsx'), 'utf8');
  assert.match(weekSrc, /admin\/sales\/google\/events/);
  assert.match(weekSrc, /CALENDAR_FETCH_TIMEOUT_MS = 12000/);
  assert.equal(weekSrc.includes('<iframe'), false);
  assert.equal(weekSrc.includes('calendar.google.com'), false);
  const salesSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../app/pages/Admin/sections/SalesClientsSection.tsx'), 'utf8');
  assert.match(salesSrc, /<SalesCalendarWeek/);
  assert.doesNotMatch(salesSrc, /google\/embed/);
  assert.doesNotMatch(salesSrc, /google\/events/);
  const googleSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../lib/google-calendar.js'), 'utf8');
  assert.match(googleSrc, /primaryOnly: true/);
  assert.match(googleSrc, /CALENDAR_EVENTS_TIMEOUT_MS/);
  assert.match(googleSrc, /CALENDAR_WEEK_TIMEOUT_MS/);
  assert.match(googleSrc, /GOOGLE_CALENDAR_HTTP_TIMEOUT_MS/);
  assert.match(googleSrc, /MAX_CALENDAR_WEEK_SOURCES/);
  assert.match(googleSrc, /\.slice\(0, MAX_CALENDAR_WEEK_SOURCES\)/);
  assert.equal(googleSrc.includes('MAX_CALENDAR_WEEK_READS'), false);
  assert.match(
    readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../server.js'), 'utf8'),
    /resolveSiblingCalendarAccountKeys\(`admin:\$\{mailbox\}`\)/
  );
});

test('calendar embed and week reads never wait on Google ACL or visibility patches', () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../lib/google-calendar.js'), 'utf8');
  const embedStart = src.indexOf('export async function prepareSalesCalendarEmbed');
  assert.ok(embedStart >= 0);
  const embedBody = src.slice(embedStart, embedStart + 450);
  assert.match(embedBody, /embedPayloadFromStatus/);
  assert.equal(embedBody.includes('getAuthorizedClient'), false);
  assert.equal(embedBody.includes('ensureEmbedSharing'), false);
  assert.doesNotMatch(src, /await publishAsoldiEventVisibility/);
});

test('sales page load does not call Google Calendar', () => {
  const workspace = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../app/pages/sales/SalesWorkspace.tsx'), 'utf8');
  assert.match(workspace, /admin\/sales\/session/);
  assert.doesNotMatch(workspace, /google\/status/);
  const server = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../server.js'), 'utf8');
  assert.match(server, /app\.get\('\/api\/health'/);
  assert.match(server, /app\.get\('\/api\/admin\/sales\/session'/);
  assert.equal(server.includes('migrateFutureMeetingsOffBlockedCalendar().catch'), false);
  const salesList = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../app/pages/Admin/sections/SalesClientsSection.tsx'), 'utf8');
  assert.match(salesList, /if \(!mapMounted\) return undefined;/);
});

test('calendar htmlLink eid names the Google mailbox that owns the event', () => {
  const htmlLink = 'https://www.google.com/calendar/event?eid=NTgwNnAyMzBlc2V2YW91aXVrZ25zcm44NDggYWxleGFuZGVyQGFzb2xkaS5jb20';
  assert.equal(googleMailboxFromCalendarHtmlLink(htmlLink), 'alexander@asoldi.com');
});

test('after confirmation the sales Meet button does not force a second room at click', () => {
  const server = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../server.js'), 'utf8');
  const openMeet = server.slice(server.indexOf("app.post('/api/admin/sales/:id/open-meet'"));
  const openBody = openMeet.slice(0, openMeet.indexOf('app.post', 10));
  assert.match(openBody, /salesInboxMeetLink/);
  assert.equal(openBody.includes('forceOwnerMeet: true'), false);
  assert.match(openBody, /salesMeetingIsInProgress/);
  assert.match(openBody, /syncResult\.calendarInviteSent/);
  assert.match(server, /preserveEmailedMeetOnSync\(/);
  assert.match(server, /calendarMeta\.foreignMeetKept/);
  const thankYouSync = server.slice(server.indexOf('async function syncCalendarInviteForThankYou'));
  assert.match(thankYouSync.slice(0, 1200), /forceOwnerMeet: true/);
  assert.equal(server.includes('forceOwnerMeet && isOnline && Boolean(eventIdForUpsert)'), false);
  // A moved meeting keeps the room the client was e-mailed; live join treats the new time as a new session.
  assert.match(server, /lockedMeetLink: salesInboxMeetLink\(nextClient\)/);
  // The bot goes into that same room: live-join sessions take the sales room from salesInboxMeetLink.
  const liveSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../lib/fireflies-live-sessions.js'), 'utf8');
  const bookedSlots = liveSrc.slice(liveSrc.indexOf('export function bookedLiveSlots'));
  assert.match(bookedSlots.slice(0, 1600), /salesInboxMeetLink\(client\)/);
  assert.match(server, /shouldRescheduleSalesReminders\(/);
  assert.match(server, /salesReminderCatchUpIsDue\('24h'/);
  assert.match(server, /overlaySalesInboxMeetOnEvents\(/);
  assert.match(server, /overlaySalesMeetingsOnEvents\(/);
  const syncFn = server.slice(server.indexOf('async function maybeSyncCalendar'));
  assert.match(syncFn.slice(0, 9000), /sameMailbox/);
  assert.match(syncFn.slice(0, 9000), /calendarKeysShareMailbox/);
  assert.match(syncFn.slice(0, 9000), /!sameMailbox/);
  const backfill = server.slice(server.indexOf('async function backfillMissingSalesCalendarEvents'));
  assert.match(backfill.slice(0, 7500), /repairUpcoming/);
  assert.match(backfill.slice(0, 7500), /sendMissingConfirmations/);
  assert.match(backfill.slice(0, 7500), /repairOwnerMeet/);
  assert.match(backfill.slice(0, 7500), /salesClientNeedsOwnerMeetBackfill/);
  assert.match(backfill.slice(0, 7500), /autoSendThankYouFromOwner/);
  assert.match(backfill.slice(0, 7500), /sendSalesThankYou/);
  assert.match(backfill.slice(0, 7500), /forceOwnerMeet: needsOwnerMeet/);
  assert.match(backfill.slice(0, 7500), /staleHostKey/);
  assert.match(backfill.slice(0, 7500), /maxActions/);
  assert.equal(/if \(hasEvent\) \{\s*summary\.skippedHasEvent \+= 1;\s*continue;/.test(backfill.slice(0, 2500)), false);
  assert.match(server, /app.post\('\/api\/admin\/sales\/backfill-meet-host'/);
  assert.match(server, /runStartupOwnerMeetHostBackfill/);
  const jsonClient = server.slice(server.indexOf('function jsonSalesClient'));
  assert.match(jsonClient.slice(0, 800), /salesInboxMeetLink\(client\)/);
});
