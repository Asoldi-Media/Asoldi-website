/**
 * Sends all 4 sales email templates to a test inbox so we can verify SMTP + ICS.
 *
 * Usage:
 *   node tmp/test-sales-email-templates.mjs
 *   node tmp/test-sales-email-templates.mjs admin@asoldi.com
 */
import 'dotenv/config';
import { canSendEmail, sendEmail } from '../lib/email.js';
import { buildSalesReminderEmail, buildSalesThankYouEmail } from '../lib/sales-email.js';

const to = String(process.argv[2] || process.env.SALES_EMAIL_TEST_TO || 'admin@asoldi.com').trim();

const baseOnline = {
  id: 'test-online-welcome',
  businessName: 'Asoldi Email Test (Online)',
  contactPerson: 'Test Mottaker',
  contactEmail: to,
  meetingMode: 'online',
  meetingDurationMinutes: 30,
  agreedTime: true,
  meetingAt: new Date(Date.now() + 26 * 60 * 60 * 1000).toISOString(),
  ownerId: 'admin:daracha777@gmail.com',
};

const baseInPerson = {
  ...baseOnline,
  id: 'test-irl-welcome',
  businessName: 'Asoldi Email Test (IRL)',
  meetingMode: 'in-person',
  meetingPlace: 'Trondheim sentrum',
};

const calendar = {
  meetLink: 'https://meet.google.com/lookup/asoldi-email-test',
  htmlLink: 'https://calendar.google.com/calendar/event?eid=asoldi-email-test',
  eventId: 'asoldi-email-test',
};

async function sendOne(label, payload) {
  process.stdout.write(`→ ${label} ... `);
  await sendEmail(payload);
  console.log('ok');
}

async function main() {
  console.log(`SMTP configured: ${canSendEmail()}`);
  console.log(`SMTP_HOST=${process.env.SMTP_HOST || '(empty)'}`);
  console.log(`SMTP_USER=${process.env.SMTP_USER || '(empty)'}`);
  console.log(`SMTP_FROM=${process.env.SMTP_FROM || '(default)'}`);
  console.log(`To: ${to}`);
  if (!canSendEmail()) {
    throw new Error('SMTP is not configured in .env (need SMTP_HOST/USER/PASS).');
  }

  const onlineWelcome = buildSalesThankYouEmail(baseOnline, calendar);
  await sendOne('1/4 online welcome', {
    to,
    subject: `[TEST] ${onlineWelcome.subject}`,
    text: onlineWelcome.text,
    html: onlineWelcome.html,
    attachments: onlineWelcome.attachments,
    headers: onlineWelcome.headers,
    icalEvent: onlineWelcome.icalEvent,
  });

  const onlineReminder = buildSalesReminderEmail(baseOnline, calendar, '24h');
  await sendOne('2/4 online reminder', {
    to,
    subject: `[TEST] ${onlineReminder.subject}`,
    text: onlineReminder.text,
    html: onlineReminder.html,
  });

  const irlWelcome = buildSalesThankYouEmail(baseInPerson, {});
  await sendOne('3/4 IRL welcome', {
    to,
    subject: `[TEST] ${irlWelcome.subject}`,
    text: irlWelcome.text,
    html: irlWelcome.html,
  });

  const irlReminder = buildSalesReminderEmail(baseInPerson, {}, '24h');
  await sendOne('4/4 IRL reminder', {
    to,
    subject: `[TEST] ${irlReminder.subject}`,
    text: irlReminder.text,
    html: irlReminder.html,
  });

  console.log('All 4 templates sent. Check inbox (+ spam) for', to);
  console.log('Also check BCC copy in SMTP mailbox inbox (contact@ / kontakt@).');
}

main().catch((error) => {
  console.error('FAILED:', error.message || error);
  process.exit(1);
});
