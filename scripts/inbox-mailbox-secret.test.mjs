// The write-only mailbox secret route on a local express app with a stand-in staff auth.
// 401 without credentials, 403 for a sales-only role, a GET never returns the password, and the planted
// password value is found exactly once on disk (the secret file) and nowhere in data, logs or responses.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-mbx-secret-'));
process.env.APP_DATA_DIR = dataDir;
process.env.HUB_SAFE_MODE = '1';
delete process.env.DATA_DIR;
test.after(() => rmSync(dataDir, { recursive: true, force: true }));

const routes = await import('../lib/routes/mailbox-secret-routes.js');
const { imapCredsForMailbox } = await import('../lib/inbox-bot/mail-imap.js');
const secrets = await import('../lib/inbox-bot/mailbox-secret.js');

const PLANTED = 'Planted-Pw-7Qx!zK92mLw';
const logs = [];
function salesAuth(req, res, next) {
  const who = String(req.headers['x-test-user'] || '');
  if (!who) return res.status(401).json({ message: 'Unauthorized' });
  req.salesUser = { role: who === 'admin' ? 'admin' : 'sales', isAdmin: who === 'admin' };
  return next();
}
const app = express();
routes.register(app, { salesAuth, getDataDir: () => dataDir, log: { log: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) } });
const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
test.after(() => server.close());
const base = () => `http://127.0.0.1:${server.address().port}`;
const url = '/api/admin/inbox/mailboxes/damian@asoldi.com/secret';
const call = (method, path, { user, body } = {}) => fetch(base() + path, {
  method,
  headers: { 'content-type': 'application/json', ...(user ? { 'x-test-user': user } : {}) },
  body: body ? JSON.stringify(body) : undefined,
});

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

test('401 without credentials and 403 for a sales-only role, and nothing is written', async () => {
  let requests = 0;
  for (const method of ['PUT', 'GET', 'DELETE']) {
    requests += 1;
    const anon = await call(method, url, { body: method === 'PUT' ? { password: PLANTED } : undefined });
    assert.equal(anon.status, 401);
    requests += 1;
    const sales = await call(method, url, { user: 'rep', body: method === 'PUT' ? { password: PLANTED } : undefined });
    assert.equal(sales.status, 403);
  }
  assert.ok(requests >= 6);
  assert.equal(secrets.mailboxPasswordStatus('damian@asoldi.com', { dataDir }).configured, false);
  assert.deepEqual(walk(dataDir).filter((file) => file.includes('inbox-imap')), []);
});

test('an unknown mailbox and the full-mode mailbox are not accepted', async () => {
  assert.equal((await call('PUT', '/api/admin/inbox/mailboxes/other@asoldi.com/secret', { user: 'admin', body: { password: PLANTED } })).status, 404);
  assert.equal((await call('PUT', '/api/admin/inbox/mailboxes/alexander@asoldi.com/secret', { user: 'admin', body: { password: PLANTED } })).status, 404);
});

test('PUT stores the password; GET returns the status and never the value; the value is on disk exactly once', async () => {
  const bodies = [];
  const put = await call('PUT', url, { user: 'admin', body: { password: PLANTED } });
  bodies.push(await put.text());
  assert.equal(put.status, 200);
  const get = await call('GET', url, { user: 'admin' });
  const text = await get.text();
  bodies.push(text);
  const parsed = JSON.parse(text);
  assert.equal(parsed.configured, true);
  assert.ok(parsed.setAt);
  assert.ok(!('pass' in parsed) && !('password' in parsed));
  for (const body of bodies) assert.ok(!body.includes(PLANTED));
  assert.ok(!logs.join('\n').includes(PLANTED));
  let scanned = 0;
  let found = 0;
  for (const file of walk(dataDir)) {
    scanned += 1;
    if (readFileSync(file, 'utf8').includes(PLANTED)) found += 1;
  }
  assert.ok(scanned > 0);
  assert.equal(found, 1, 'planted value found exactly once, in the secret file');
  // The credentials read the store, not an env value.
  const creds = imapCredsForMailbox('damian@asoldi.com', {}, { dataDir });
  assert.equal(creds.pass, PLANTED);
  assert.equal(creds.mailbox, 'damian@asoldi.com');
});

test('a bad password is refused and a delete removes the secret (the rollback step)', async () => {
  assert.equal((await call('PUT', url, { user: 'admin', body: { password: '' } })).status, 400);
  assert.equal((await call('PUT', url, { user: 'admin', body: { password: 'a\nb' } })).status, 400);
  const del = await call('DELETE', url, { user: 'admin' });
  assert.equal(del.status, 200);
  assert.equal(secrets.mailboxPasswordStatus('damian@asoldi.com', { dataDir }).configured, false);
  let found = 0;
  for (const file of walk(dataDir)) if (readFileSync(file, 'utf8').includes(PLANTED)) found += 1;
  assert.equal(found, 0);
});

test('the legacy env password is ignored for damian@ (control: a planted legacy value is not used)', () => {
  const creds = imapCredsForMailbox('damian@asoldi.com', { INBOX_IMAP_DAMIAN_PASS: 'legacy-planted-pw-123' }, { dataDir });
  assert.equal(creds, null);
  // alexander@ keeps its env password as before.
  assert.equal(imapCredsForMailbox('alexander@asoldi.com', { INBOX_IMAP_ALEXANDER_PASS: 'x-pass-1' }, { dataDir }).pass, 'x-pass-1');
});
