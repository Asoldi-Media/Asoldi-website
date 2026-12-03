import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mailboxPolicy, configuredMailboxes, autoReplyEnabled, assertAutoReplyAllowed, actionAllowed, needsBaseline,
} from '../lib/inbox-bot/mailbox-config.js';
import { internalFilterReason } from '../lib/inbox-bot/internal-filter.js';
import { strictMatchClient } from '../lib/inbox-bot/strict-match.js';
import { prefilterMail, senderHash } from '../lib/inbox-bot/prefilter.js';

const clients = [
  { id: 'c1', businessName: 'Fjordkaffe Testbedrift', clientEmail: 'eier@fjordkaffe.example.com', contacts: [{ email: 'daglig@fjordkaffe.example.com' }], bookingRefs: ['BK-100234'] },
  { id: 'c2', businessName: 'Bergen Testverksted', contactEmail: 'post@bergenverksted.example.com', emailAliases: ['faktura@bergenverksted.example.com'] },
  { id: 'c3', businessName: 'Tvilling Testfirma', clientEmail: 'delt@shared.example.com' },
  { id: 'c4', businessName: 'Annen Testfirma', contactEmail: 'delt@shared.example.com' },
];
const context = { clients, internalDomains: ['owner.example.com'], internalSenders: ['ansatte@owner.example.com'], now: new Date('2026-11-21T10:00:00Z') };
const env = (from, subject = 'Hei', headers = {}) => ({ mailbox: 'damian@asoldi.com', from, subject, headers });

const nonClient = [
  env('News <news@letters.example.org>', 'Weekly digest', { 'List-Unsubscribe': '<mailto:u@letters.example.org>' }),
  env('shop@store.example.org', 'Your order', { Precedence: 'bulk' }),
  env('Mamma <mamma@family.example.net>', 'Middag?'),
  env('Onkel <onkel@family.example.net>', 'Helgen'),
  env('bank@bank.example.org', 'Kontoutskrift'),
  env('noreply@bank.example.org', 'Varsel'),
  env('Damian <me@owner.example.com>', 'Notat til meg'),
  env('ansatte@owner.example.com', 'Intern'),
  env('mailer-daemon@mail.example.org', 'Undelivered'),
  env('robot@ci.example.org', 'Build', { 'Auto-Submitted': 'auto-generated' }),
  env('promo@deals.example.org', 'Sale', { 'List-Id': '<deals.example.org>' }),
  env('venn@friends.example.net', 'Fotball'),
  env('fjordkaffe@fjordkaffe-example.test', 'Lookalike domain'),
  env('eier@fjordkaffe.example.org', 'Lookalike tld'),
  env('Fjordkaffe Testbedrift <someone@gmail.example.com>', 'Name only'),
  env('x@y.example.net', 'Spam 1'),
  env('z@y.example.net', 'Spam 2'),
  env('q@y.example.net', 'Receipt'),
  env('', 'No sender'),
  env('postmaster@host.example.org', 'Bounce'),
];
const planted = [
  env('Eier <daglig@fjordkaffe.example.com>', 'Spørsmål om siden'),
  env('faktura@bergenverksted.example.com', 'Faktura'),
  env('ukjent@other.example.net', 'Angående BK-100234'),
];

// A stand-in for the rest of the pipeline: counts what would reach a body fetch, a model and a store.
function run(list, ctx = context) {
  const spy = { bodyFetch: 0, llm: 0, stored: 0, filed: [], logs: [] };
  for (const mail of list) {
    const d = prefilterMail(mail, ctx);
    spy.logs.push(d.logRow);
    if (d.action === 'file') { spy.bodyFetch += 1; spy.llm += 1; spy.stored += 1; spy.filed.push(d.match.client.id); }
  }
  return spy;
}

test('20 non-client mails reach no body fetch, no model, no store and leave only content-free log rows', () => {
  assert.equal(nonClient.length, 20);
  const spy = run(nonClient);
  assert.equal(spy.llm, 0);
  assert.equal(spy.bodyFetch, 0);
  assert.equal(spy.stored, 0);
  assert.equal(spy.logs.length, 20);
  for (const row of spy.logs) {
    assert.deepEqual(Object.keys(row).sort(), ['at', 'mailbox', 'reason', 'senderHash']);
    assert.match(row.senderHash, /^[0-9a-f]{16}$/);
  }
  const blob = JSON.stringify(spy.logs);
  for (const needle of ['Middag', 'family.example.net', 'Kontoutskrift', 'Lookalike']) assert.ok(!blob.includes(needle), needle);
});

test('3 planted client mails (contact, alias, booking reference) are filed to the right client', () => {
  const spy = run(planted);
  assert.deepEqual(spy.filed, ['c1', 'c2', 'c1']);
  assert.equal(spy.bodyFetch, 3);
});

test('negative control: a prefilter without the planted rules files 0 of 3, and the assertions above would fail', () => {
  const stripped = clients.map(({ id, businessName, clientEmail, contactEmail }) => ({ id, businessName, clientEmail, contactEmail }));
  const spy = run(planted, { ...context, clients: stripped });
  assert.deepEqual(spy.filed, []);
  assert.notDeepEqual(spy.filed, ['c1', 'c2', 'c1']);
});

test('strict matching: a sender on two clients goes to needs-review and files nothing', () => {
  const m = strictMatchClient(clients, { from: 'delt@shared.example.com' });
  assert.equal(m.status, 'needs-review');
  assert.equal(m.client, null);
  assert.deepEqual(m.candidates.sort(), ['c3', 'c4']);
  const d = prefilterMail(env('delt@shared.example.com'), context);
  assert.equal(d.action, 'needs-review');
});

test('strict matching: a fuzzy name or lookalike domain files nothing', () => {
  for (const from of ['Fjordkaffe Testbedrift <x@gmail.example.com>', 'eier@fjordkaffe.example.com.evil.test', 'eier@fjordkaffe-example.test', 'eier@fjordkaffe.example.test']) {
    assert.equal(strictMatchClient(clients, { from }).status, 'none', from);
  }
  assert.equal(strictMatchClient(clients, { from: 'ukjent@o.test', subject: 'BK-100235' }).status, 'none');
});

test('a booking reference in the subject matches only exactly', () => {
  assert.equal(strictMatchClient(clients, { from: 'a@b.test', subject: 'Re: BK-100234 endring' }).client.id, 'c1');
});

test('internal filter: reasons', () => {
  assert.equal(internalFilterReason({ from: 'a@owner.example.com', internalDomains: ['owner.example.com'] }), 'internal-domain');
  assert.equal(internalFilterReason({ from: 'a@sub.owner.example.com', internalDomains: ['owner.example.com'] }), 'internal-domain');
  assert.equal(internalFilterReason({ from: 'a@notowner.example.com', internalDomains: ['owner.example.com'] }), '');
  assert.equal(internalFilterReason({ from: 'a@b.test', headers: { 'auto-submitted': 'no' } }), '');
  assert.equal(internalFilterReason({ from: 'garbage' }), 'unparseable');
});

test('damian@ never answers: policy refuses auto reply, settings cannot enable it, only filing actions are allowed', () => {
  assert.equal(mailboxPolicy('damian@asoldi.com').autoReplyAllowed, false);
  assert.throws(() => assertAutoReplyAllowed('damian@asoldi.com', true), /not allowed/);
  assert.equal(assertAutoReplyAllowed('damian@asoldi.com', false), true);
  const settings = { inbox: { mailboxes: ['alexander@asoldi.com', 'damian@asoldi.com'], autoReply: { 'alexander@asoldi.com': true, 'damian@asoldi.com': true } } };
  assert.equal(autoReplyEnabled('damian@asoldi.com', settings), false);
  assert.equal(autoReplyEnabled('alexander@asoldi.com', settings), true);
  for (const kind of ['reply', 'send', 'calendar-write', 'book', 'cancel']) assert.equal(actionAllowed('damian@asoldi.com', kind), false, kind);
  for (const kind of ['classify', 'file', 'needs-review', 'edit_request']) assert.equal(actionAllowed('damian@asoldi.com', kind), true, kind);
  assert.equal(actionAllowed('alexander@asoldi.com', 'reply'), true);
});

test('mailbox config: list from settings, unknown dropped, baseline only for damian@', () => {
  assert.deepEqual(configuredMailboxes({ inbox: { mailboxes: ['Alexander@asoldi.com', 'x@evil.test', 'alexander@asoldi.com'] } }), ['alexander@asoldi.com']);
  assert.deepEqual(configuredMailboxes({}), []);
  assert.equal(needsBaseline('damian@asoldi.com', false), true);
  assert.equal(needsBaseline('damian@asoldi.com', true), false);
  assert.equal(needsBaseline('alexander@asoldi.com', false), false);
  assert.equal(mailboxPolicy('x@evil.test'), null);
});

test('prefilter on an unknown mailbox skips and the log row has no content', () => {
  const d = prefilterMail({ mailbox: 'x@evil.test', from: 'eier@fjordkaffe.example.com' }, context);
  assert.equal(d.action, 'skip');
  assert.equal(d.logRow.senderHash, senderHash('eier@fjordkaffe.example.com'));
});
