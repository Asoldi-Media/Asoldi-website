// Change-request mails: copy, shadow dedupe, the id-only log and the personal-data store.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-cr-mail-'));
process.env.APP_DATA_DIR = dataDir;
process.env.HUB_SAFE_MODE = '1';

const mail = await import('../lib/change-request-mail.js');
const store = await import('../lib/change-requests.js');
const settingsStore = await import('../data/automation-settings.js');
const personal = await import('../lib/personal-data.js');
const vocab = await import('../packages/suite/core/delivery/vocab.js');
const jobs = await import('../lib/delivery-jobs.js');

const CLIENT = {
  id: 'client-fjordglimt',
  businessName: 'Fjordglimt Bakeri',
  contactEmail: 'post@fjordglimt.example.com',
};
const REQUEST = {
  id: 'cr_fjordglimt01',
  salesClientId: 'client-fjordglimt',
  title: 'Bytt bildet i toppen',
  dueAt: '2026-12-18',
  jobId: 'job_fjordglimt01',
  status: 'accepted',
};
const BANNED = ['basis', 'standard', 'premium', 'kvote', 'quota', 'tier', 'units', 'enheter', 'plan'];
const STATUS_CODES = ['received', 'accepted', 'in-progress', 'done', 'rejected', 'needs_quote'];

store.setChangeRequestLlmForTests({
  async json() {
    return { size: 'small', type: 'text', outOfScope: false, summary: 'Kort setning' };
  },
});

function outboxCount(dir) {
  const index = join(dir, 'outbox', 'index.jsonl');
  if (!existsSync(index)) return 0;
  return readFileSync(index, 'utf8').split('\n').filter((line) => line.trim()).length;
}

function logText(dir) {
  const path = join(dir, mail.CHANGE_REQUEST_MAIL_LOG);
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

function enableShadow(dir) {
  const emails = {};
  for (const id of ['changeRequestAck', 'changeRequestAccepted', 'changeRequestDone', 'changeRequestNeedsQuote']) {
    emails[id] = { enabled: true, mode: 'shadow' };
  }
  const saved = settingsStore.saveAutomationSettings({
    gate: { enabled: true, mode: 'shadow' },
    emails,
  }, { dataDir: dir, by: 'test' });
  assert.equal(saved.ok, true, JSON.stringify(saved.errors));
}

function unlistedDataFiles(dir, stores) {
  const listed = new Set(stores.flatMap((entry) => entry?.files || []));
  return readdirSync(dir).filter((name) => name.endsWith('.json') && !listed.has(name)).sort();
}

function assertStoresCover(dir, stores) {
  const missing = unlistedDataFiles(dir, stores);
  if (missing.length) throw new Error(`data file not listed by a store: ${missing.join(', ')}`);
}

function rendered(kind, client = CLIENT, request = REQUEST) {
  const message = mail.composeChangeRequestMail(kind, { client, request, lang: 'nb' });
  return { subject: message.subject, text: message.text, html: message.html, to: message.to };
}

test.describe('change request mail', { concurrency: 1 }, () => {
  test('the four mails name the business and the title, in Norwegian, with nothing internal', () => {
    const goldenPath = new URL('./fixtures/change-request-mail-golden.json', import.meta.url);
    const golden = JSON.parse(readFileSync(goldenPath, 'utf8'));
    const fresh = {};
    for (const kind of mail.CHANGE_REQUEST_MAIL_KINDS) {
      const message = rendered(kind);
      fresh[kind] = { subject: message.subject, text: message.text, html: message.html };
      assert.equal(message.to, CLIENT.contactEmail);
      assert.match(message.subject, /Bytt bildet i toppen/);
      assert.match(message.text, /Fjordglimt Bakeri/);
      assert.match(message.text, /Bytt bildet i toppen/);
      assert.match(message.html, /Fjordglimt Bakeri/);
      const blob = `${message.subject}\n${message.text}\n${message.html}`.toLowerCase();
      for (const word of BANNED) assert.equal(blob.includes(word), false, `${kind} contains ${word}`);
      for (const code of [...STATUS_CODES, REQUEST.id, REQUEST.jobId]) {
        assert.equal(`${message.subject}\n${message.text}\n${message.html}`.includes(code), false, `${kind} contains ${code}`);
      }
    }
    assert.match(fresh.accepted.text, /18\. desember 2026/);
    assert.equal(fresh.received.text.includes('desember'), false);
    assert.equal(JSON.stringify(fresh), JSON.stringify(golden));
    assert.equal(readFileSync(goldenPath, 'utf8'), `${JSON.stringify(fresh, null, 2)}\n`);
    assert.equal(mail.composeChangeRequestMail('received', { client: { businessName: 'Fjordglimt Bakeri' }, request: REQUEST }).to, '');
  });

  test('a title with markup stays text in the html part', () => {
    const message = mail.composeChangeRequestMail('received', {
      client: { businessName: 'A & B', contactEmail: 'post@example.com' },
      request: { title: 'Ny <b>tittel</b>', dueAt: '' },
    });
    assert.match(message.html, /Ny &lt;b&gt;tittel&lt;\/b&gt;/);
    assert.match(message.html, /A &amp; B/);
    assert.match(message.text, /Ny <b>tittel<\/b>/);
    assert.match(message.text, /A & B/);
    assert.equal(message.html.includes('<b>'), false);
  });

  test('the new kinds exist and default dark', () => {
    const dir = mkdtempSync(join(tmpdir(), 'asoldi-cr-mail-defaults-'));
    const settings = settingsStore.getAutomationSettings({ dataDir: dir });
    for (const id of ['changeRequestAccepted', 'changeRequestNeedsQuote']) {
      assert.equal(vocab.EMAIL_KIND_IDS.includes(id), true, id);
      assert.deepEqual(
        { enabled: settings.emails[id].enabled, mode: settings.emails[id].mode, paused: settings.emails[id].paused },
        { enabled: false, mode: 'shadow', paused: null },
      );
    }
  });

  test('shadow records one outbox mail and a second call records none; the log has no address or title', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'asoldi-cr-mail-shadow-'));
    enableShadow(dir);
    let calls = 0;
    const deps = { sendEmail: async () => { calls += 1; } };
    const first = await mail.sendChangeRequestMail('received', { client: CLIENT, request: REQUEST, dataDir: dir, deps });
    await mail.awaitPendingChangeMails();
    assert.equal(first.status, 'shadow');
    assert.equal(calls, 0);
    assert.equal(outboxCount(dir), 1);
    const second = await mail.sendChangeRequestMail('received', { client: CLIENT, request: REQUEST, dataDir: dir, deps });
    await mail.awaitPendingChangeMails();
    assert.equal(second.status, 'already-recorded');
    assert.equal(calls, 0);
    assert.equal(outboxCount(dir), 1);
    const text = logText(dir);
    assert.equal(text.includes(CLIENT.contactEmail), false);
    assert.equal(text.includes(REQUEST.title), false);
    const rows = JSON.parse(text).rows;
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.deepEqual(Object.keys(row).sort(), ['at', 'id', 'kind', 'mode', 'requestId', 'salesClientId', 'status']);
      assert.equal(row.requestId, REQUEST.id);
      assert.equal(row.salesClientId, CLIENT.id);
      assert.equal(row.kind, 'received');
    }
  });

  test('mode off sends nothing, records nothing and logs nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'asoldi-cr-mail-off-'));
    let calls = 0;
    const deps = { sendEmail: async () => { calls += 1; } };
    for (const kind of mail.CHANGE_REQUEST_MAIL_KINDS) {
      const result = await mail.sendChangeRequestMail(kind, { client: CLIENT, request: REQUEST, dataDir: dir, deps });
      assert.equal(result.status, 'skipped', kind);
    }
    await mail.awaitPendingChangeMails();
    assert.equal(calls, 0);
    assert.equal(existsSync(join(dir, 'outbox')), false);
    assert.equal(existsSync(join(dir, mail.CHANGE_REQUEST_MAIL_LOG)), false);
  });

  test('the log keeps the newest 2000 rows', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'asoldi-cr-mail-cap-'));
    enableShadow(dir);
    const rows = Array.from({ length: 2000 }, (_, index) => ({
      id: `old-${index}`,
      requestId: 'cr_old',
      salesClientId: 'client-other',
      kind: 'received',
      at: '2026-01-01T00:00:00.000Z',
      mode: 'shadow',
      status: 'shadow',
    }));
    writeFileSync(join(dir, mail.CHANGE_REQUEST_MAIL_LOG), JSON.stringify({ version: 1, rows }));
    let calls = 0;
    await mail.sendChangeRequestMail('done', {
      client: { ...CLIENT, id: 'client-fjordglimt' },
      request: { ...REQUEST, id: 'cr_new' },
      dataDir: dir,
      deps: { sendEmail: async () => { calls += 1; } },
    });
    await mail.awaitPendingChangeMails();
    assert.equal(calls, 0);
    const kept = JSON.parse(logText(dir)).rows;
    assert.equal(kept.length, 2000);
    assert.equal(kept.some((row) => row.id === 'old-0'), false);
    assert.equal(kept.at(-1).requestId, 'cr_new');
    assert.equal(logText(dir).includes(REQUEST.title), false);
  });

  test('accept, done and a quote each send their own mail', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'asoldi-cr-mail-hook-'));
    enableShadow(dir);
    const client = {
      ...CLIENT,
      makerRun: { goLive: { target: 'production', liveVerifiedAt: '2026-11-01T00:00:00.000Z' } },
      sitePlan: { tierId: 'tier-1-standard', services: ['site'], billing: 'month', changesPerMonth: 4, enforcement: 'track', status: 'active' },
    };
    const created = await store.createChangeRequest({
      fields: { type: 'text', title: REQUEST.title, description: '', pageUrl: '', elementRef: null, attachments: [], priority: 'normal' },
      salesClientId: client.id,
      siteKey: 'key-fjord',
      source: 'cms',
      sourceVerified: true,
      requestedBy: 'cms:admin',
      client,
      dataDir: dir,
    });
    assert.equal(created.ok, true, JSON.stringify(created.body));
    await mail.awaitPendingChangeMails();
    const accepted = await store.applyChangeAction(created.request.id, { action: 'accept' }, { dataDir: dir, by: 'staff', client });
    assert.equal(accepted.ok, true);
    const started = await store.applyChangeAction(created.request.id, { action: 'start' }, { dataDir: dir, by: 'staff', client });
    assert.equal(started.ok, true, started.code);
    const done = await store.applyChangeAction(created.request.id, { action: 'done' }, { dataDir: dir, by: 'staff', client });
    assert.equal(done.ok, true);
    await mail.awaitPendingChangeMails();
    const kinds = JSON.parse(logText(dir)).rows.map((row) => row.kind);
    assert.deepEqual(kinds, ['received', 'accepted', 'done']);
    assert.equal(outboxCount(dir), 3);
    assert.equal(logText(dir).includes(client.contactEmail), false);
    assert.equal(logText(dir).includes(REQUEST.title), false);

    const quoteDir = mkdtempSync(join(tmpdir(), 'asoldi-cr-mail-quote-'));
    enableShadow(quoteDir);
    const oneTime = settingsStore.saveAutomationSettings({ oneTimePurchase: { enabled: true, paused: null } }, { dataDir: quoteDir, by: 'test' });
    assert.equal(oneTime.ok, true, JSON.stringify(oneTime.errors));
    const once = {
      ...client,
      delivery: { events: { handover: { completedAt: '2026-11-02T00:00:00.000Z' } } },
      sitePlan: { ...client.sitePlan, billing: 'once' },
    };
    writeFileSync(store.changeRequestStorePath(quoteDir), JSON.stringify({
      version: 1,
      requests: [{
        id: 'cr_quote',
        salesClientId: once.id,
        sourceVerified: true,
        title: 'Ny underside',
        status: 'accepted',
        overQuota: true,
        jobId: '',
        history: [],
        createdAt: '2026-12-02T10:00:00.000Z',
      }],
    }));
    const quoted = await store.applyChangeAction('cr_quote', { action: 'start' }, { dataDir: quoteDir, by: 'staff', client: once });
    await mail.awaitPendingChangeMails();
    assert.equal(quoted.status, 409);
    assert.equal(quoted.code, 'needs_quote');
    assert.equal(jobs.listJobs({ dataDir: quoteDir, fresh: true, kind: 'change_request' }).length, 0);
    assert.deepEqual(JSON.parse(logText(quoteDir)).rows.map((row) => row.kind), ['needs_quote']);
    assert.equal(logText(quoteDir).includes('Ny underside'), false);
  });

  test('export returns one client and erase leaves the other', () => {
    const dir = mkdtempSync(join(tmpdir(), 'asoldi-cr-mail-pd-'));
    const rows = [
      { id: 'ml_a', requestId: 'cr_a', salesClientId: 'client-a', kind: 'received', at: '2026-12-01T00:00:00.000Z', mode: 'shadow', status: 'shadow' },
      { id: 'ml_b', requestId: 'cr_b', salesClientId: 'client-b', kind: 'done', at: '2026-12-02T00:00:00.000Z', mode: 'shadow', status: 'shadow' },
    ];
    writeFileSync(join(dir, mail.CHANGE_REQUEST_MAIL_LOG), JSON.stringify({ version: 1, rows }));
    const entry = personal.getStore('change-request-mail-log');
    assert.ok(entry, 'change-request-mail-log is registered');
    assert.match(personal.retentionText('change-request-mail-log'), /24 måneder/);
    assert.ok(personal.retentionText('change-request-mail-log').length > 20);
    assert.equal(typeof entry.export, 'function');
    assert.equal(typeof entry.erase, 'function');
    assert.deepEqual(entry.export('client-a', { dataDir: dir }).records.map((row) => row.id), ['ml_a']);
    assert.deepEqual(entry.export('client-b', { dataDir: dir }).records.map((row) => row.id), ['ml_b']);
    const erased = entry.erase('client-a', { dataDir: dir, dryRun: false });
    assert.equal(erased.action, 'delete');
    assert.equal(erased.records, 1);
    assert.deepEqual(entry.export('client-a', { dataDir: dir }).records, []);
    assert.deepEqual(entry.export('client-b', { dataDir: dir }).records.map((row) => row.id), ['ml_b']);
  });

  test('a data file no registered store lists fails, and the name appears once', () => {
    const dir = mkdtempSync(join(tmpdir(), 'asoldi-cr-mail-unlisted-'));
    writeFileSync(join(dir, mail.CHANGE_REQUEST_MAIL_LOG), '{}\n');
    let message = '';
    try {
      assertStoresCover(dir, [{ id: 'other', files: ['notes.json'] }]);
    } catch (error) {
      message = error.message;
    }
    assert.match(message, /change-request-mail-log\.json/);
    assert.equal(message.split('change-request-mail-log.json').length - 1, 1);
    assert.doesNotThrow(() => assertStoresCover(dir, [personal.getStore('change-request-mail-log')]));
  });
});
