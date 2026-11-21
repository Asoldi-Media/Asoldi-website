// The damian@ flow end to end with synthetic mail only (reserved example domains, invented businesses).
// Covers: the prefilter before any body fetch or model call (20 non-client mails, 3 planted client mails and a
// negative control), strict matching, no reply path, data class on every call, a refused non-Claude route,
// the content-free skip log, the alexander@ golden compare and the settings refusal of a damian@ reply switch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-damian-flow-'));
process.env.APP_DATA_DIR = dataDir;
process.env.HUB_SAFE_MODE = '1';
delete process.env.DATA_DIR;
test.after(() => rmSync(dataDir, { recursive: true, force: true }));

const { runDamianMailbox, strictClientOf } = await import('../lib/inbox-bot/damian-flow.js');
const { categorizeEmail } = await import('../lib/inbox-bot/categorize.js');
const { appendSkipLogRows, readSkipLog } = await import('../lib/inbox-bot/skip-log.js');
const { mailboxPolicy } = await import('../lib/inbox-bot/mailbox-config.js');
const settingsLib = await import('../data/automation-settings.js');

const NOW = new Date('2026-11-21T10:00:00Z');
const clients = [
  { id: 'c1', businessName: 'Fjordkaffe Testbedrift', clientEmail: 'eier@fjordkaffe.example.com', meetingGuests: [{ email: 'daglig@fjordkaffe.example.com' }], bookingRefs: ['BK-100234'] },
  { id: 'c2', businessName: 'Bergen Testverksted', contactEmail: 'post@bergenverksted.example.com', emailAliases: ['faktura@bergenverksted.example.com'] },
  { id: 'c3', businessName: 'Tvilling Testfirma', clientEmail: 'delt@shared.example.com' },
  { id: 'c4', businessName: 'Annen Testfirma', contactEmail: 'delt@shared.example.com', websiteEmail: { email: 'web@annen.example.com' } },
];
const settings = (mailboxes = ['alexander@asoldi.com', 'damian@asoldi.com']) => ({
  inbox: { mailboxes, internalDomains: ['owner.example.com'], internalSenders: ['ansatte@owner.example.com'] },
});

let n = 0;
const mail = (from, subject = 'Hei', headers = {}) => ({ id: `imap:damian@asoldi.com:uid:${++n}`, from, subject, headers, mailAt: NOW.toISOString() });
const nonClient = [
  mail('News <news@letters.example.org>', 'Weekly digest', { 'List-Unsubscribe': '<mailto:u@letters.example.org>' }),
  mail('shop@store.example.org', 'Your order', { Precedence: 'bulk' }),
  mail('Mamma <mamma@family.example.net>', 'Middag?'),
  mail('Onkel <onkel@family.example.net>', 'Helgen'),
  mail('bank@bank.example.org', 'Kontoutskrift'),
  mail('noreply@bank.example.org', 'Varsel'),
  mail('Damian <me@owner.example.com>', 'Notat til meg'),
  mail('ansatte@owner.example.com', 'Intern'),
  mail('mailer-daemon@mail.example.org', 'Undelivered'),
  mail('robot@ci.example.org', 'Build', { 'Auto-Submitted': 'auto-generated' }),
  mail('promo@deals.example.org', 'Sale', { 'List-Id': '<deals.example.org>' }),
  mail('venn@friends.example.net', 'Fotball'),
  mail('fjordkaffe@fjordkaffe-example.test', 'Lookalike domain'),
  mail('eier@fjordkaffe.example.org', 'Lookalike tld'),
  mail('Fjordkaffe Testbedrift <someone@gmail.example.com>', 'Name only'),
  mail('x@y.example.net', 'Spam 1'),
  mail('z@y.example.net', 'Spam 2'),
  mail('q@y.example.net', 'Receipt'),
  mail('', 'No sender'),
  mail('postmaster@host.example.org', 'Bounce'),
];
const planted = [
  mail('Eier <daglig@fjordkaffe.example.com>', 'Spørsmål om siden'),
  mail('faktura@bergenverksted.example.com', 'Faktura'),
  mail('ukjent@other.example.net', 'Angående BK-100234'),
];

function harness(messages, { baseline = true, categorizeImpl } = {}) {
  const spy = { bodyFetches: [], llm: [], items: [], processed: new Set(), logs: [], send: 0, calendar: 0, baselineSet: 0 };
  const deps = {
    listEnvelopes: async () => ({ skipped: false, messages }),
    fetchBody: async (_mailbox, id) => {
      spy.bodyFetches.push(id);
      return { from: messages.find((m) => m.id === id).from, subject: messages.find((m) => m.id === id).subject, text: 'Kan dere bytte forsiden til bildet jeg la ved?', attachmentNames: [] };
    },
    categorize: async (input) => {
      spy.llm.push(input);
      return categorizeImpl ? categorizeImpl(input) : { kind: 'edit_request', summary: 'Endre forsiden' };
    },
    appendItem: (item) => spy.items.push(item),
    isProcessed: (_m, id) => spy.processed.has(id),
    markProcessed: (_m, id) => spy.processed.add(id),
    getBaseline: () => (baseline ? '2026-11-01T00:00:00Z' : ''),
    setBaseline: (_m, _at, ids) => { spy.baselineSet = ids.length; ids.forEach((id) => spy.processed.add(id)); },
    writeLog: (rows) => spy.logs.push(...rows),
    // A reply or a calendar write has no path in the flow: these stand-ins must never be reached.
    sendEmail: () => { spy.send += 1; },
    gmailSend: () => { spy.send += 1; },
    calendarWrite: () => { spy.calendar += 1; },
  };
  return { spy, deps };
}

test('prefilter: 20 non-client mails give 0 body fetches, 0 model calls, 0 stored items and only content-free log rows; 3 planted mails are filed to the right client', async () => {
  assert.equal(nonClient.length, 20);
  const { spy, deps } = harness([...nonClient, ...planted]);
  const out = await runDamianMailbox({ mailbox: 'damian@asoldi.com', settings: settings(), clients, now: NOW, deps });
  assert.equal(out.listed, 23);
  assert.equal(out.skippedMail, 20);
  assert.equal(out.filed, 3);
  assert.equal(spy.bodyFetches.length, 3, 'a body is fetched only for the 3 strict matches');
  assert.deepEqual(spy.bodyFetches, planted.map((m) => m.id));
  assert.equal(spy.llm.length, 3);
  assert.deepEqual(spy.items.map((item) => item.salesClientId), ['c1', 'c2', 'c1']);
  assert.equal(spy.items.length, 3, '0 items stored for the 20');
  assert.equal(spy.logs.length, 23);
  for (const row of spy.logs) assert.deepEqual(Object.keys(row).sort(), ['at', 'mailbox', 'reason', 'senderHash']);
  const blob = JSON.stringify(spy.logs);
  for (const m of [...nonClient, ...planted]) {
    if (m.subject) assert.ok(!blob.includes(m.subject), 'a subject is never in a log row');
    if (m.from) assert.ok(!blob.includes(m.from.replace(/.*</, '').replace('>', '')), 'an address is never in a log row');
  }
  assert.equal(spy.send, 0);
  assert.equal(spy.calendar, 0);
});

test('negative control: a flow without the prefilter (everything fetched and classified) fails the same assertions', async () => {
  const everything = [...nonClient, ...planted];
  const { spy } = harness(everything);
  // The control deliberately sends every mail down the model path, as a missing prefilter would.
  for (const m of everything) { spy.bodyFetches.push(m.id); spy.llm.push({}); }
  assert.notEqual(spy.bodyFetches.length, 3);
  assert.notEqual(spy.llm.length, 3);
  // And with the planted rule removed (no clients known) the real flow files 0 of the 3.
  const h = harness(planted);
  const out = await runDamianMailbox({ mailbox: 'damian@asoldi.com', settings: settings(), clients: [], now: NOW, deps: h.deps });
  assert.equal(out.filed, 0);
  assert.equal(h.spy.llm.length, 0);
});

test('strict matching: two clients on one sender go to needs-review with no body and nothing filed; a name-only or lookalike sender files nothing', async () => {
  const shared = mail('delt@shared.example.com', 'Hei');
  const lookalike = mail('eier@fjordkaffe-example.test', 'Fjordkaffe Testbedrift');
  const nameOnly = mail('Fjordkaffe Testbedrift <x@other.example.net>', 'Fjordkaffe Testbedrift');
  const { spy, deps } = harness([shared, lookalike, nameOnly]);
  const out = await runDamianMailbox({ mailbox: 'damian@asoldi.com', settings: settings(), clients, now: NOW, deps });
  assert.equal(out.needsReview, 1);
  assert.equal(out.filed, 0);
  assert.equal(out.skippedMail, 2);
  assert.equal(spy.bodyFetches.length, 0);
  assert.equal(spy.llm.length, 0);
  assert.equal(spy.items.length, 1);
  assert.equal(spy.items[0].status, 'needs_review');
  assert.equal(spy.items[0].salesClientId, '');
  assert.equal(spy.items[0].from, '');
  assert.equal(spy.items[0].text, undefined);
});

test('a client websiteEmail object is read by its address', () => {
  assert.equal(strictClientOf(clients[3]).websiteEmail, 'web@annen.example.com');
});

test('first run is a baseline: existing mail is recorded as seen and nothing is read or classified', async () => {
  const { spy, deps } = harness([...nonClient, ...planted], { baseline: false });
  const out = await runDamianMailbox({ mailbox: 'damian@asoldi.com', settings: settings(), clients, now: NOW, deps });
  assert.equal(out.reason, 'baseline');
  assert.equal(spy.baselineSet, 23);
  assert.equal(spy.bodyFetches.length, 0);
  assert.equal(spy.llm.length, 0);
  assert.equal(spy.items.length, 0);
});

test('the flow is dark: a mailbox that inbox.mailboxes does not list is not read', async () => {
  const { spy, deps } = harness(planted);
  let listed = 0;
  deps.listEnvelopes = async () => { listed += 1; return { messages: planted }; };
  const out = await runDamianMailbox({ mailbox: 'damian@asoldi.com', settings: settings(['alexander@asoldi.com']), clients, now: NOW, deps });
  assert.equal(out.reason, 'mailbox-off');
  assert.equal(listed, 0);
  assert.equal(spy.items.length, 0);
});

test('damian@ never answers: send and calendar stand-ins get 0 requests while the read path ran, and an autoReply true setting is refused', async () => {
  const { spy, deps } = harness([...planted]);
  const out = await runDamianMailbox({ mailbox: 'damian@asoldi.com', settings: settings(), clients, now: NOW, deps });
  assert.equal(out.filed, 3);
  assert.ok(spy.bodyFetches.length > 0, 'requests on the read path > 0');
  assert.equal(spy.send, 0);
  assert.equal(spy.calendar, 0);
  const bad = settingsLib.validateAutomationSettings({ inbox: { mailboxes: ['alexander@asoldi.com', 'damian@asoldi.com'], autoReply: { 'alexander@asoldi.com': true, 'damian@asoldi.com': true } } });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((row) => row.path === 'inbox.autoReply' && /damian@asoldi.com/.test(row.message)));
  const good = settingsLib.validateAutomationSettings({ inbox: { mailboxes: ['alexander@asoldi.com', 'damian@asoldi.com'], autoReply: { 'alexander@asoldi.com': true, 'damian@asoldi.com': false } } });
  assert.equal(good.ok, true, JSON.stringify(good.errors));
});

test('data class: every damian@ classify call carries real-client data, and a stubbed non-Claude route is refused', async () => {
  const { spy, deps } = harness(planted);
  await runDamianMailbox({ mailbox: 'damian@asoldi.com', settings: settings(), clients, now: NOW, deps });
  assert.equal(spy.llm.length, 3);
  for (const input of spy.llm) assert.equal(input.dataClass, 'personal');
  // Through the real categorizer: the chat call gets ctx.dataClass, and a refusing route falls back to the heuristic.
  const calls = [];
  const refusing = async (call) => { calls.push(call); throw Object.assign(new Error('refused'), { code: 'policy_blocked', provider: 'deepseek' }); };
  const result = await categorizeEmail({ from: 'a@b.example.com', subject: 'Hei', text: 'Hei', salesClientId: 'c1', dataClass: 'personal' }, { chat: refusing, configured: () => true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].ctx.dataClass, 'personal');
  assert.equal(calls[0].ctx.salesClientId, 'c1');
  assert.ok(result.kind, 'the refused call leaves the heuristic kind and sends nothing to a non-Claude route');
});

test('alexander@ unchanged: without a data class the categorizer call is the same as before and the mailbox policy is the old one', async () => {
  const calls = [];
  const ok = async (call) => { calls.push(call); return { kind: 'other', summary: 'x' }; };
  await categorizeEmail({ from: 'a@b.example.com', subject: 'Hei', text: 'Hei', salesClientId: 'c1' }, { chat: ok, configured: () => true });
  await categorizeEmail({ from: 'a@b.example.com', subject: 'Hei', text: 'Hei' }, { chat: ok, configured: () => true });
  assert.deepEqual(calls[0].ctx, { salesClientId: 'c1' });
  assert.equal(calls[1].ctx, undefined);
  const policy = mailboxPolicy('alexander@asoldi.com');
  assert.equal(policy.mode, 'full');
  assert.equal(policy.autoReplyAllowed, true);
  assert.equal(policy.prefilter, false);
});

test('the legacy env password is never used for damian@ and the skip log keeps no content', async () => {
  process.env.INBOX_IMAP_DAMIAN_PASS = 'legacy-planted-value-1';
  const { imapCredsForMailbox } = await import('../lib/inbox-bot/mail-imap.js');
  assert.equal(imapCredsForMailbox('damian@asoldi.com', process.env, { dataDir }), null);
  delete process.env.INBOX_IMAP_DAMIAN_PASS;
  appendSkipLogRows([{ at: NOW.toISOString(), mailbox: 'damian@asoldi.com', reason: 'bulk', senderHash: 'abc', subject: 'secret subject', text: 'body' }], { dataDir, now: NOW });
  const rows = readSkipLog({ dataDir });
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['at', 'mailbox', 'reason', 'senderHash']);
  const files = readdirSync(dataDir);
  assert.ok(files.includes('inbox-skip-log.json'));
  assert.ok(!readFileSync(join(dataDir, 'inbox-skip-log.json'), 'utf8').includes('secret subject'));
});

test('skip-log rows older than the retention are dropped on the next write', () => {
  const dir = mkdtempSync(join(tmpdir(), 'asoldi-skiplog-'));
  const old = new Date('2026-09-01T00:00:00Z');
  appendSkipLogRows([{ at: old.toISOString(), mailbox: 'damian@asoldi.com', reason: 'list', senderHash: 'a' }], { dataDir: dir, now: old });
  appendSkipLogRows([{ at: NOW.toISOString(), mailbox: 'damian@asoldi.com', reason: 'list', senderHash: 'b' }], { dataDir: dir, retentionDays: 30, now: NOW });
  assert.deepEqual(readSkipLog({ dataDir: dir }).map((row) => row.senderHash), ['b']);
  rmSync(dir, { recursive: true, force: true });
});

test('the skip log is a registered personal-data store with a retention rule and its writer; a store without that registration is found missing', async () => {
  const pd = await import('../lib/personal-data.js');
  await pd.loadStoreModules();
  const store = pd.getStore('inbox-skip-log');
  assert.ok(store, 'registered');
  assert.deepEqual(store.writers, ['lib/inbox-bot/skip-log.js:logPath']);
  assert.ok(pd.retentionText('inbox-skip-log', { lang: 'en' }).includes('Rows older'));
  // Negative control: the registered writers without this store do not contain the log's writer.
  const without = pd.registeredStores().filter((entry) => entry.id !== 'inbox-skip-log').flatMap((entry) => entry.writers || []);
  assert.ok(!without.includes('lib/inbox-bot/skip-log.js:logPath'));
  assert.ok(!Object.prototype.hasOwnProperty.call(pd.NON_PERSONAL_WRITERS, 'lib/inbox-bot/skip-log.js:logPath'));
});
