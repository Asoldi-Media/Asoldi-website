import test from 'node:test';
import assert from 'node:assert/strict';
import {
  composeEmailForClient,
  isThankYouEmailTemplate,
  isWorkshopEmailTemplate,
  isIterationEmailTemplate,
  isPreWorkshopEmailTemplate,
  listEmailTemplates,
  shouldAttachCalendarInvite,
  shouldMarkSalesReminderSent,
} from '../lib/email-templates-store.js';
import { deriveReminderSchedule, salesReminderCatchUpIsDue, salesReminderIsDue, shouldRescheduleSalesReminders } from '../data/sales.js';
import { buildSalesSender } from '../lib/sales-sender.js';
import {
  buildSalesCalendarInvite,
  buildSalesThankYouEmail,
  buildSalesWorkshopEmail,
  buildPreWorkshopEmail,
  buildSalesIterationEmail,
  embedInlineEmailAssets,
  getSalesEmailPreviewClient,
  getSalesWorkshopPreviewClient,
  getSalesIterationPreviewClient,
  resolveWorkshopDueAt,
  resolveIterationDueAt,
  rewriteSalesEmailAssetsToHosted,
} from '../lib/sales-email.js';
import { renderResponsiveSalesEmailHtml } from '../lib/sales-email-layout.js';

test('sales ICS organizer is the Google calendar owner, never the branded From', () => {
  const previous = process.env.RESEND_FROM;
  process.env.RESEND_FROM = 'Asoldi <contact@asoldi.com>';
  const client = getSalesEmailPreviewClient({
    calendar: {
      meetLink: 'https://meet.google.com/aaa-bbbb-ccc',
      htmlLink: 'https://calendar.google.com/event?eid=test',
      eventId: 'evt-1',
      organizerEmail: 'alexander@asoldi.com',
      googleEmail: 'alexander@asoldi.com',
    },
  });
  const invite = buildSalesCalendarInvite(client, client.calendar);
  process.env.RESEND_FROM = previous;
  assert.ok(invite);
  assert.equal(invite.method, 'REQUEST');
  assert.match(invite.content, /METHOD:REQUEST/);
  assert.match(invite.content, /ORGANIZER;.*mailto:alexander@asoldi.com/);
  assert.equal(invite.content.includes('mailto:contact@asoldi.com'), false);
  assert.match(invite.content, /UID:evt-1@google.com/);
  assert.match(invite.content, /ATTENDEE;.*mailto:daracha777@gmail.com/);
  assert.match(invite.content, /LOCATION:https:\/\/meet\.google\.com\/aaa-bbbb-ccc/);
  assert.match(invite.content, /PARTSTAT=NEEDS-ACTION/);
  assert.match(invite.content, /SEQUENCE:0/);
});

test('workshop ICS organizer is always damian@asoldi.com, not the branded From', () => {
  const previous = process.env.RESEND_FROM;
  process.env.RESEND_FROM = 'Asoldi <contact@asoldi.com>';
  const invite = buildSalesCalendarInvite(getSalesWorkshopPreviewClient(), {
    meetLink: 'https://meet.google.com/aaa-bbbb-ccc',
    htmlLink: 'https://calendar.google.com/event?eid=workshop',
    eventId: 'evt-workshop',
  }, {
    organizerEmail: 'damian@asoldi.com',
    organizerName: 'Damian',
    durationMinutes: 30,
  });
  process.env.RESEND_FROM = previous;
  assert.ok(invite);
  assert.match(invite.content, /ORGANIZER;CN=Damian:mailto:damian@asoldi.com/);
  assert.equal(invite.content.includes('mailto:contact@asoldi.com'), false);
  assert.match(invite.content, /X-GOOGLE-CONFERENCE:https:\/\/meet\.google\.com\/aaa-bbbb-ccc/);
});

test('a resent confirmation keeps the same Meet link and bumps the invite sequence', () => {
  const invite = buildSalesCalendarInvite(getSalesEmailPreviewClient(), {
    meetLink: 'https://meet.google.com/aaa-bbbb-ccc',
    htmlLink: 'https://calendar.google.com/event?eid=test',
    eventId: 'evt-1',
    inviteSequence: 2,
  });
  assert.match(invite.content, /SEQUENCE:2/);
  assert.match(invite.content, /X-GOOGLE-CONFERENCE:https:\/\/meet\.google\.com\/aaa-bbbb-ccc/);
});

test('in-person invite ignores a leftover Meet link', () => {
  const client = getSalesEmailPreviewClient({ meetingMode: 'in-person' });
  const invite = buildSalesCalendarInvite(client, {
    meetLink: 'https://meet.google.com/aaa-bbbb-ccc',
    eventId: 'evt-irl',
    inviteSequence: 1,
  });
  assert.equal(invite.content.includes('meet.google.com'), false);
  assert.equal(invite.content.includes('X-GOOGLE-CONFERENCE'), false);
  assert.match(invite.content, /SEQUENCE:1/);
});

test('online ICS is still built when the Meet link is missing', () => {
  const client = getSalesEmailPreviewClient({
    calendar: { meetLink: '', htmlLink: 'https://calendar.google.com/event?eid=x', eventId: 'evt-2' },
  });
  const invite = buildSalesCalendarInvite(client, client.calendar);
  assert.ok(invite);
  assert.match(invite.content, /METHOD:REQUEST/);
});

test('sales images stay in the HTML and are not file attachments', () => {
  const html = rewriteSalesEmailAssetsToHosted(`
    <img src="cid:asoldi-hero-desktop" />
    <img src="/email/sales/envelope.png" />
    <img src="https://asoldi.com/email/sales/icon-facebook.png" />
  `);
  const embedded = embedInlineEmailAssets('<img src="/email/sales/hero-desktop.jpg" />');
  assert.match(html, /https:\/\/asoldi\.com\/email\/sales\/hero-banner\.jpg/);
  assert.match(html, /https:\/\/asoldi\.com\/email\/sales\/envelope\.png/);
  assert.match(html, /https:\/\/asoldi\.com\/email\/sales\/icon-facebook\.png/);
  assert.equal(html.includes('cid:'), false);
  assert.deepEqual(embedded.attachments, []);
});

test('in-person confirmation states the address and a 30-minute call-ahead, without a maps button', () => {
  const client = getSalesEmailPreviewClient({ meetingMode: 'in-person', businessName: 'Asoldi' });
  const message = composeEmailForClient(client, 'thank-you').message;
  assert.match(message.subject, /fysisk møte/i);
  assert.match(message.html, /Østre berg 10/);
  assert.match(message.html, /ca\. 30 minutter/);
  assert.match(message.html, /ringer deg litt i forkant/);
  assert.equal(message.html.includes('(fysisk møte)'), false);
  assert.equal(message.html.includes('Åpne i Kart'), false);
  assert.equal(message.html.includes('60 minutter'), false);
  assert.equal(message.html.includes('Åpne Google Meet'), false);
  assert.equal(message.icalEvent?.filename, 'asoldi-fysisk-mote.ics');
});

test('online confirmation keeps the Google Meet CTA', () => {
  const message = composeEmailForClient(getSalesEmailPreviewClient(), 'thank-you').message;
  assert.match(message.subject, /online møte/i);
  assert.match(message.html, /Åpne Google Meet/);
});

test('online calendar blocks 60 minutes while client copy stays 30', () => {
  const client = getSalesEmailPreviewClient();
  const message = composeEmailForClient(client, 'thank-you').message;
  assert.match(message.html, /satt av 30 min/);
  assert.equal(message.html.includes('60 min'), false);
  assert.match(message.icalEvent.content, /DTSTART:20260916T120000Z/);
  assert.match(message.icalEvent.content, /DTEND:20260916T130000Z/);
  assert.match(message.icalEvent.content, /Varighet: ca\. 30 minutter/);
  const irl = buildSalesCalendarInvite(getSalesEmailPreviewClient({ meetingMode: 'in-person' }), {
    eventId: 'evt-irl',
  });
  assert.match(irl.content, /DTEND:20260916T123000Z/);
});

test('3-day reminder copy follows the meeting type', () => {
  const online = composeEmailForClient(getSalesEmailPreviewClient(), 'reminder-3d').message;
  const irl = composeEmailForClient(getSalesEmailPreviewClient({ meetingMode: 'in-person' }), 'reminder-3d').message;
  assert.match(online.subject, /om 3 dager/);
  assert.match(online.html, /Vennlig påminnelse: møtet vårt starter om 3 dager\. 16\.09\.26 kl 14:00\./);
  assert.equal(online.html.includes('online-møtet'), false);
  assert.match(irl.subject, /Fysisk møte/);
  assert.match(irl.html, /Vennlig påminnelse: møtet vårt starter om 3 dager\. 16\.09\.26 kl 14:00\./);
  assert.equal(irl.html.includes('Åpne i Kart'), false);
  assert.equal(irl.html.includes('Trykk på knappen under for å åpne adressen'), false);
  const day = composeEmailForClient(getSalesEmailPreviewClient(), 'reminder-24h').message;
  const dayIrl = composeEmailForClient(getSalesEmailPreviewClient({ meetingMode: 'in-person' }), 'reminder-24h').message;
  assert.match(day.html, /Gleder oss til møtet/);
  assert.match(day.html, /Vennlig påminnelse: møtet vårt starter om 24 timer\. 16\.09\.26 kl 14:00\./);
  assert.equal(day.html.includes('Online møte i morgen'), false);
  assert.match(dayIrl.html, /Gleder oss til møtet/);
  assert.equal(dayIrl.html.includes('Åpne i Kart'), false);
  assert.equal(online.icalEvent, undefined);
});

test('composed welcome mail has hosted images and an ICS invite', () => {
  const message = composeEmailForClient(getSalesEmailPreviewClient(), 'thank-you').message;
  assert.match(message.html, /https:\/\/asoldi\.com\/email\/sales\/hero-banner\.jpg/);
  assert.equal(message.html.includes('cid:'), false);
  assert.deepEqual(message.attachments, []);
  assert.equal(message.icalEvent?.filename, 'asoldi-online-mote.ics');
});

test('3-day reminder is only scheduled when the meeting is more than 3 days away', () => {
  const now = Date.parse('2026-09-14T08:00:00.000Z');
  const far = deriveReminderSchedule({ agreedTime: true, meetingAt: '2026-09-20T12:00:00.000Z' }, now);
  const soon = deriveReminderSchedule({ agreedTime: true, meetingAt: '2026-09-15T12:00:00.000Z' }, now);
  assert.ok(far.reminder3dAt);
  assert.ok(far.reminder24hAt);
  assert.ok(far.reminder1hAt);
  assert.equal(soon.reminder3dAt, '');
  assert.ok(soon.reminder24hAt);
  assert.ok(soon.reminder1hAt);
});

test('calendar sync without a time change does not reschedule reminders', () => {
  const client = { meetingAt: '2026-10-09T12:00:00.000Z', agreedTime: true };
  assert.equal(shouldRescheduleSalesReminders(client, client), false);
  assert.equal(shouldRescheduleSalesReminders(null, client), true);
  assert.equal(shouldRescheduleSalesReminders(client, { ...client, meetingAt: '2026-10-10T12:00:00.000Z' }), true);
});

test('wiped 24h stamp still catch-up-sends when confirmation was more than 24h before the meeting', () => {
  const meetingAt = '2026-10-09T12:00:00.000Z';
  const client = {
    meetingAt,
    reminders: { thankYouSentAt: '2026-10-02T11:28:34.966Z', reminder24hAt: '', reminder24hSentAt: '' },
  };
  assert.equal(salesReminderCatchUpIsDue('24h', client, Date.parse('2026-10-08T12:00:00.000Z')), true);
  assert.equal(salesReminderCatchUpIsDue('24h', client, Date.parse('2026-10-07T11:00:00.000Z')), false);
  assert.equal(salesReminderCatchUpIsDue('24h', {
    ...client,
    reminders: { ...client.reminders, reminder24hSentAt: '2026-10-08T12:01:00.000Z' },
  }, Date.parse('2026-10-08T13:00:00.000Z')), false);
  assert.equal(salesReminderCatchUpIsDue('24h', client, Date.parse('2026-10-09T13:00:00.000Z')), false);
  assert.equal(salesReminderCatchUpIsDue('1h', {
    meetingAt,
    reminders: { thankYouSentAt: '2026-10-02T11:28:34.966Z', reminder1hSentAt: '' },
  }, Date.parse('2026-10-09T11:30:00.000Z')), true);
});

test('due reminders still send after the old 6-hour catch-up window, until the meeting starts', () => {
  const now = Date.parse('2026-09-19T14:00:00.000Z');
  const meetingAt = '2026-09-20T12:00:00.000Z';
  const overdue = '2026-09-17T12:00:00.000Z';
  assert.equal(salesReminderIsDue(overdue, '', { nowMs: now, meetingAt }), true);
  assert.equal(salesReminderIsDue(overdue, '2026-09-17T12:05:00.000Z', { nowMs: now, meetingAt }), false);
  assert.equal(salesReminderIsDue('2026-09-19T18:00:00.000Z', '', { nowMs: now, meetingAt }), false);
  assert.equal(salesReminderIsDue(overdue, '', { nowMs: Date.parse('2026-09-20T13:00:00.000Z'), meetingAt }), false);
});

test('thank-you attaches an ICS invite by default', () => {
  const message = composeEmailForClient(getSalesEmailPreviewClient(), 'thank-you').message;
  assert.equal(message.icalEvent?.filename, 'asoldi-online-mote.ics');
});

test('confirmation ICS uses the emailed Meet when a later room is on the calendar', () => {
  const client = getSalesEmailPreviewClient({
    calendar: {
      meetLink: 'https://meet.google.com/new-neww-new',
      confirmedMeetLink: 'https://meet.google.com/old-oldd-old',
      htmlLink: 'https://calendar.google.com/event?eid=test',
      eventId: 'evt-1',
      organizerEmail: 'alexander@asoldi.com',
    },
  });
  const invite = buildSalesCalendarInvite(client, client.calendar);
  assert.match(invite.content, /LOCATION:https:\/\/meet\.google\.com\/old-oldd-old/);
  assert.equal(invite.content.includes('new-neww-new'), false);
  const reminder = composeEmailForClient(client, 'reminder-24h').message;
  assert.match(reminder.html, /old-oldd-old/);
  assert.equal(reminder.html.includes('new-neww-new'), false);
});

test('reminders do not attach an ICS invite', () => {
  const message = composeEmailForClient(getSalesEmailPreviewClient(), 'reminder-24h').message;
  assert.equal(message.icalEvent, undefined);
});

test('sales ICS is omitted when only the branded From would be organizer', () => {
  const previous = process.env.RESEND_FROM;
  process.env.RESEND_FROM = 'Asoldi <contact@asoldi.com>';
  const invite = buildSalesCalendarInvite({
    businessName: 'Byggmester',
    contactPerson: 'Jan',
    contactEmail: 'jan@example.com',
    meetingMode: 'online',
    meetingAt: '2026-09-16T12:00:00.000Z',
    calendar: {},
  }, {
    meetLink: 'https://meet.google.com/aaa-bbbb-ccc',
  });
  process.env.RESEND_FROM = previous;
  assert.equal(invite, null);
});

test('ICS organizer follows the sales rep Google calendar, not the mail From', () => {
  const sender = buildSalesSender({
    name: 'Damian',
    fromEmail: 'damian@asoldi.com',
  });
  const client = getSalesEmailPreviewClient({
    calendar: {
      meetLink: 'https://meet.google.com/aaa-bbbb-ccc',
      eventId: 'evt-alex',
      organizerEmail: 'alexander@asoldi.com',
      googleEmail: 'alexander@asoldi.com',
    },
  });
  const invite = composeEmailForClient(client, 'thank-you', null, { sender }).message.icalEvent;
  assert.match(invite.content, /ORGANIZER;.*mailto:alexander@asoldi.com/);
  assert.equal(invite.content.includes('mailto:contact@asoldi.com'), false);
  assert.match(invite.content, /UID:evt-alex@google.com/);
});

test('ICS organizer falls back to the salesperson mailbox when Google email was not stored', () => {
  const sender = buildSalesSender({
    name: 'Alexander',
    username: 'alexander@asoldi.com',
  });
  const client = getSalesEmailPreviewClient({
    calendar: {
      meetLink: 'https://meet.google.com/aaa-bbbb-ccc',
      eventId: 'evt-alex',
      googleEmail: '',
      organizerEmail: '',
    },
  });
  const invite = composeEmailForClient(client, 'thank-you', null, { sender }).message.icalEvent;
  assert.match(invite.content, /ORGANIZER;.*mailto:alexander@asoldi.com/);
});

test('sent email is one fluid layout with an 800px content column', () => {
  const html = renderResponsiveSalesEmailHtml({
    title: 'Møtet bekreftet',
    bodyHtml: '<p>Hei</p>',
    ctaUrl: 'https://meet.google.com/aaa-bbbb-ccc',
    ctaLabel: 'Åpne Google Meet',
    assets: {
      heroDesktop: 'd.jpg',
      heroMobile: 'm.jpg',
      envelope: 'e.png',
      logoMark: 'l.png',
      customersBadge: 'b.png',
    },
  });
  assert.equal(html.includes('email-only-mobile'), false);
  assert.equal(html.includes('email-only-desktop'), false);
  assert.equal(html.includes('max-width:600px'), false);
  assert.match(html, /max-width:800px/);
  assert.match(html, /customers-badge/);
  assert.match(html, /width:320px/);
  assert.match(html, /#FFE8DA/);
  assert.match(html, /Åpne Google Meet/);
  assert.match(html, /Møtet bekreftet/);
});

test('sales sender identity is Name fra Asoldi with an asoldi.com address', () => {
  const sender = buildSalesSender({
    name: 'Alexander Berg',
    fromEmail: 'alexander@asoldi.com',
  });
  assert.equal(sender.name, 'Alexander');
  assert.equal(sender.fromEmail, 'alexander@asoldi.com');
  assert.equal(sender.from, 'Alexander fra Asoldi <alexander@asoldi.com>');
});

test('personal Gmail is not used as From; the Asoldi mailbox is derived from the name', () => {
  const sender = buildSalesSender({
    name: 'Alexander',
    fromEmail: 'person-5f0562@example.com',
  });
  assert.equal(sender.fromEmail, 'alexander@asoldi.com');
  assert.equal(sender.from, 'Alexander fra Asoldi <alexander@asoldi.com>');
});

test('asoldi.com username becomes the From mailbox and display name', () => {
  const sender = buildSalesSender({ username: 'alexander@asoldi.com' });
  assert.equal(sender.name, 'Alexander');
  assert.equal(sender.from, 'Alexander fra Asoldi <alexander@asoldi.com>');
});

test('generic admin From is replaced by the connected Google name', () => {
  const sender = buildSalesSender({
    name: 'Asoldi.com',
    fromEmail: 'contact@asoldi.com',
    username: 'asoldi.com',
    googleName: 'Damian',
  });
  assert.equal(sender.name, 'Damian');
  assert.equal(sender.from, 'Damian fra Asoldi <damian@asoldi.com>');
});

test('confirmation uses first names and leaves the business name unbolded', () => {
  const sender = buildSalesSender({
    name: 'Alexander Berg',
    fromEmail: 'alexander@asoldi.com',
  });
  const message = composeEmailForClient(getSalesEmailPreviewClient({
    contactPerson: 'Kari Nordmann',
    businessName: 'Bakeriet',
  }), 'thank-you', null, { sender }).message;
  assert.match(message.html, /Hei Kari,/);
  assert.match(message.html, /Mvh Alexander fra/);
  assert.match(message.html, /nettsiden til Bakeriet,/);
  assert.equal(message.html.includes('Alexander Berg'), false);
  assert.equal(message.html.includes('Kari Nordmann'), false);
  assert.equal(message.html.includes('<strong>Bakeriet</strong>'), false);
  assert.equal(message.from, 'Alexander fra Asoldi <alexander@asoldi.com>');
});

test('welcome merge fills the salesperson name in the body and From line', () => {
  const sender = buildSalesSender({
    name: 'Alexander',
    fromEmail: 'alexander@asoldi.com',
  });
  const composed = composeEmailForClient(getSalesEmailPreviewClient(), 'thank-you', {
    html: '<p>Mvh {{signerName}} fra Asoldi.com</p>',
    subject: 'Hei {{signerName}}',
  }, { sender });
  assert.equal(composed.values.signerName, 'Alexander');
  assert.equal(composed.message.from, 'Alexander fra Asoldi <alexander@asoldi.com>');
  assert.equal(composed.message.subject, 'Hei Alexander');
  assert.match(composed.message.html, /Mvh Alexander fra Asoldi.com/);
  assert.equal(composed.message.icalEvent?.filename, 'asoldi-online-mote.ics');
});

test('workshop mail hides the envelope that confirmation still shows', () => {
  const thankYou = composeEmailForClient(getSalesEmailPreviewClient(), 'thank-you').message;
  const workshop = composeEmailForClient(getSalesWorkshopPreviewClient(), 'workshop').message;
  assert.match(thankYou.html, /envelope\.png/);
  assert.match(thankYou.html, /Møtet bekreftet/);
  assert.match(thankYou.html, /flytte møtet/);
  assert.equal(workshop.html.includes('envelope.png'), false);
  assert.equal(workshop.html.includes('asoldi-envelope'), false);
  assert.match(workshop.html, /class="pad-title" style="padding:32px 40px 8px;text-align:center;"/);
  assert.match(workshop.html, /Workshop bekreftet/);
});

test('workshop Møte uses workshopAction.dueAt and a real Meet button', () => {
  const client = getSalesWorkshopPreviewClient();
  const message = composeEmailForClient(client, 'workshop').message;
  assert.match(message.subject, /^Bekreftet: workshop /);
  assert.match(message.subject, /8\. okt/i);
  assert.match(message.html, /08\.10\.26 kl 14:00/);
  assert.match(message.html, /ca\. 30 minutter/);
  assert.match(message.html, /Åpne Google Meet/);
  assert.match(message.html, /https:\/\/meet\.google\.com\/aaa-bbbb-ccc/);
  assert.match(message.html, /flytte workshopen/);
  assert.equal(message.html.includes('16.09.26'), false);
  assert.equal(message.html.includes('2026-11-01'), false);
  assert.equal(message.icalEvent, undefined);
});

test('workshop SMS/ring is 30 minutes by phone or SMS with no Meet CTA or URL', () => {
  const client = getSalesWorkshopPreviewClient({
    format: 'sms-ring',
    calendar: { meetLink: 'https://meet.google.com/aaa-bbbb-ccc', htmlLink: 'https://calendar.google.com' },
  });
  const message = composeEmailForClient(client, 'workshop-sms-ring').message;
  assert.match(message.subject, /^Bekreftet: workshop /);
  assert.match(message.html, /Workshop bekreftet/);
  assert.match(message.html, /ca\. 30 minutter/);
  assert.match(message.html, /telefon eller SMS/);
  assert.match(message.html, /flytte workshopen/);
  assert.equal(message.html.includes('Åpne Google Meet'), false);
  assert.equal(message.html.includes('meet.google.com'), false);
  assert.equal(message.html.includes('envelope.png'), false);
  assert.equal(message.icalEvent, undefined);
});

test('workshop Meet button is omitted unless the link is a real Google Meet URL', () => {
  const fake = composeEmailForClient(getSalesWorkshopPreviewClient({
    workshopAction: { meetLink: 'https://meet.google.com/lookup/asoldi' },
  }), 'workshop').message;
  const leftoverSalesMeet = composeEmailForClient(getSalesWorkshopPreviewClient({
    workshopAction: { meetLink: '' },
    calendar: { meetLink: 'https://meet.google.com/aaa-bbbb-ccc' },
  }), 'workshop').message;
  assert.equal(fake.html.includes('Åpne Google Meet'), false);
  assert.equal(leftoverSalesMeet.html.includes('Åpne Google Meet'), false);
  assert.equal(leftoverSalesMeet.html.includes('meet.google.com'), false);
});

test('workshop time never falls back to the sales meeting or the offer start date', () => {
  const client = getSalesEmailPreviewClient({
    meetingAt: '2026-09-16T12:00:00.000Z',
    details: { meetingQuote: { startDate: '2026-11-01' } },
  });
  assert.equal(resolveWorkshopDueAt(client), '');
  assert.equal(resolveWorkshopDueAt(client, { workshop: { at: '2026-10-08T12:00:00.000Z' } }), '2026-10-08T12:00:00.000Z');
  const missing = composeEmailForClient(client, 'workshop').message;
  assert.match(missing.subject, /avtalt tid/);
  assert.equal(missing.html.includes('16.09.26'), false);
  assert.equal(missing.html.includes('2026-11-01'), false);
  const fromOptions = buildSalesWorkshopEmail(client, client.calendar, {
    workshop: { dueAt: '2026-10-08T12:00:00.000Z', format: 'mote', meetLink: 'https://meet.google.com/aaa-bbbb-ccc' },
  });
  assert.match(fromOptions.html, /08\.10\.26 kl 14:00/);
  assert.equal(fromOptions.html.includes('16.09.26'), false);
});

test('workshop compose never attaches the sales calendar invite', () => {
  const client = getSalesWorkshopPreviewClient();
  assert.equal(isWorkshopEmailTemplate('workshop'), true);
  assert.equal(isWorkshopEmailTemplate('workshop-sms-ring'), true);
  assert.equal(isWorkshopEmailTemplate('thank-you'), false);
  assert.equal(isThankYouEmailTemplate('workshop'), false);
  assert.equal(isThankYouEmailTemplate('workshop-sms-ring'), false);
  assert.equal(isThankYouEmailTemplate('thank-you'), true);
  assert.equal(isThankYouEmailTemplate('reminder-24h'), false);
  assert.equal(shouldAttachCalendarInvite('workshop'), false);
  assert.equal(shouldAttachCalendarInvite('workshop-sms-ring', { attachInvite: true }), false);
  assert.equal(composeEmailForClient(client, 'workshop', null, { attachInvite: true }).message.icalEvent, undefined);
  assert.equal(composeEmailForClient(client, 'workshop-sms-ring', null, { attachInvite: true }).message.icalEvent, undefined);
  const thankYou = composeEmailForClient(getSalesEmailPreviewClient(), 'thank-you').message;
  assert.equal(thankYou.icalEvent?.filename, 'asoldi-online-mote.ics');
  assert.equal(buildSalesThankYouEmail(getSalesEmailPreviewClient()).html.includes('envelope.png'), true);
});

test('Admin email presets include both workshop variants', () => {
  const keys = listEmailTemplates().map((row) => row.key);
  assert.equal(keys.includes('workshop'), true);
  assert.equal(keys.includes('workshop-sms-ring'), true);
  assert.equal(keys.includes('pre-workshop'), true);
  assert.equal(keys.includes('pre-workshop-timed'), true);
  assert.equal(keys.includes('iteration'), true);
  assert.equal(keys.includes('thank-you'), true);
  assert.equal(keys.includes('workshop-reminder-3d'), true);
  assert.equal(keys.includes('workshop-reminder-24h'), true);
  assert.equal(keys.includes('data-innsamling-1'), true);
  assert.equal(keys.includes('data-innsamling-2'), true);
});

test('datainnsamling påminnelse lists open need lines and does not stamp sales reminders', () => {
  const needLines = [{ title: 'Logo', detail: 'Logo i høy oppløsning' }];
  const composed = composeEmailForClient(
    { contactPerson: 'Damian', businessName: 'Test Bakeri', contactEmail: 'daracha777@gmail.com' },
    'data-innsamling-2',
    null,
    { needLines },
  );
  assert.match(composed.merged.subject, /Påminnelse: innhold til Test Bakeri/);
  assert.match(composed.merged.html, /Påminnelse: vi trenger innhold/);
  assert.match(composed.merged.html, /Logo/);
  assert.match(composed.merged.html, /Logo i høy oppløsning/);
  assert.equal(composed.merged.html.includes('envelope.png'), false);
  assert.equal(shouldMarkSalesReminderSent('data-innsamling-2'), false);
  assert.equal(shouldMarkSalesReminderSent('workshop-reminder-3d'), false);
  assert.equal(shouldMarkSalesReminderSent('thank-you'), true);
  assert.equal(shouldMarkSalesReminderSent('reminder-24h'), true);
});

test('untimed pre-workshop mail asks for a slot and lists needs, with no Meet or ICS', () => {
  const client = getSalesEmailPreviewClient();
  const needLines = [{ title: 'Logo', detail: 'Logo i høy oppløsning' }];
  const built = buildPreWorkshopEmail(client, {}, { hasTime: false, needLines });
  assert.match(built.subject, /^Før workshopen: dette trenger vi/);
  assert.match(built.html, /Før workshopen/);
  assert.match(built.html, /Logo/);
  assert.match(built.html, /Svar med når dere har tid/);
  assert.equal(built.html.includes('envelope.png'), false);
  assert.equal(built.html.includes('Åpne Google Meet'), false);
  assert.equal(isPreWorkshopEmailTemplate('pre-workshop'), true);
  assert.equal(shouldAttachCalendarInvite('pre-workshop'), false);
  const composed = composeEmailForClient(client, 'pre-workshop').message;
  assert.equal(composed.icalEvent, undefined);
});

test('timed pre-workshop mail is Variant B: T08 confirmation plus the need list', () => {
  const client = getSalesWorkshopPreviewClient();
  const needLines = [{ title: 'Logo', detail: 'Logo i høy oppløsning' }];
  const built = buildPreWorkshopEmail(client, { meetLink: client.workshopAction.meetLink }, {
    hasTime: true,
    needLines,
    workshop: client.workshopAction,
  });
  assert.match(built.subject, /^Bekreftet: workshop /);
  assert.match(built.html, /Workshop bekreftet/);
  assert.match(built.html, /Prøv å samle så mye som mulig/);
  assert.match(built.html, /Logo/);
  assert.match(built.html, /Åpne Google Meet/);
  assert.equal(built.html.includes('envelope.png'), false);
  assert.equal(shouldAttachCalendarInvite('pre-workshop-timed'), false);
});

test('iteration mail hides the envelope and uses the approved copy', () => {
  const message = composeEmailForClient(getSalesIterationPreviewClient(), 'iteration').message;
  assert.equal(message.html.includes('envelope.png'), false);
  assert.equal(message.html.includes('asoldi-envelope'), false);
  assert.match(message.subject, /^Bekreftet: iterasjonsmøte /);
  assert.match(message.html, /Iterasjonsmøte bekreftet/);
  assert.match(message.html, /flytte iterasjonsmøtet/);
  assert.equal(resolveIterationDueAt(getSalesIterationPreviewClient()), '2026-10-15T12:00:00.000Z');
  assert.equal(isIterationEmailTemplate('iteration'), true);
  assert.equal(isWorkshopEmailTemplate('iteration'), false);
  assert.equal(isThankYouEmailTemplate('iteration'), false);
  assert.equal(shouldAttachCalendarInvite('iteration'), false);
  assert.equal(composeEmailForClient(getSalesIterationPreviewClient(), 'iteration', null, { attachInvite: true }).message.icalEvent, undefined);
  const built = buildSalesIterationEmail(getSalesIterationPreviewClient());
  assert.match(built.subject, /^Bekreftet: iterasjonsmøte /);
});
