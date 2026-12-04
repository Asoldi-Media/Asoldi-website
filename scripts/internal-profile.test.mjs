// The client-internal profile is a separate file. It is not a key on the sales client.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { buildInternalProfile } from '../lib/internal-profile/index.js';
import { saveInternalProfilePatch } from '../lib/internal-profile/store.js';
import { registerInternalProfileRoutes } from '../lib/internal-profile/routes.js';

const fixtureDir = new URL('./fixtures/client-profile/', import.meta.url);

function fixture(name) {
  return JSON.parse(readFileSync(new URL(name, fixtureDir), 'utf8'));
}

function clientFrom(internal) {
  return {
    id: 'syn-internal',
    contactPhone: internal.callNumber,
    contactPerson: internal.ownerName,
    contactPersons: internal.contactPersons,
    notes: internal.salesRead,
    clientBrief: 'Dette skal ikke inn i profilen.',
  };
}

test('card values rebuild the three fixture internal profiles', () => {
  for (const name of ['cafe.json', 'law-firm.json', 'plumber.json']) {
    const expected = fixture(name).internalProfile;
    const built = buildInternalProfile(clientFrom(expected.internal), { fields: {} });
    assert.equal(built.schema, 'asoldi.internal.profile/1');
    assert.deepEqual(built.fieldStatus, expected.fieldStatus);
    assert.deepEqual(built.internal, expected.internal);
    assert.deepEqual(built.setBy, {});
    assert.deepEqual(built.conflicts, []);
    assert.equal(JSON.stringify(built).includes('Dette skal ikke inn i profilen'), false);
  }
});

test('a stored admin value wins and a disagreement is a conflict on the internal profile only', () => {
  const built = buildInternalProfile(
    { id: 'syn-internal', contactPhone: '+4700000004', contactPerson: 'Mia Fiktiv', notes: 'Kort notat fra kortet.' },
    { fields: { 'internal.salesRead': { value: 'Admin endret notatet.', by: 'fiktiv-anna', at: '2026-12-04T00:00:00.000Z' } } },
  );
  assert.equal(built.internal.salesRead, 'Admin endret notatet.');
  assert.equal(built.fieldStatus['internal.salesRead'], 'conflict');
  assert.equal(built.setBy['internal.salesRead'], 'admin:fiktiv-anna');
  assert.equal(built.conflicts[0].winner, 'admin');
  assert.equal(built.conflicts[0].path, 'internal.salesRead');
  assert.equal(built.conflicts[0].card, 'Kort notat fra kortet.');
  assert.equal(built.conflicts[0].stored, 'Admin endret notatet.');
  assert.deepEqual(Object.keys(built.conflicts[0]).sort(), ['card', 'path', 'stored', 'winner']);
});

test('internal profile routes are admin-only and do not write onto the sales client', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'asoldi-internal-profile-'));
  const client = {
    id: 'syn-cafe',
    contactPhone: '+4700000004',
    contactPerson: 'Mia Fiktiv',
    notes: '',
    clientBrief: 'Klientbriefen blir paa klienten.',
  };
  const app = express();
  app.use(express.json());
  registerInternalProfileRoutes(app, {
    salesAuth(req, res, next) {
      const who = String(req.headers['x-test-user'] || '');
      if (!who) return res.status(401).json({ message: 'Unauthorized' });
      req.salesUser = who === 'admin' ? { isAdmin: true, username: 'admin' } : { isAdmin: false, username: who };
      return next();
    },
    sales: { getSalesClientById: (id) => (id === client.id ? client : null) },
    getDataDir: () => dir,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const denied = await fetch(`${base}/api/admin/sales/${client.id}/internal-profile`, { headers: { 'x-test-user': 'seller' } });
    assert.equal(denied.status, 403);
    const loaded = await fetch(`${base}/api/admin/sales/${client.id}/internal-profile`, { headers: { 'x-test-user': 'admin' } });
    const body = await loaded.json();
    assert.equal(loaded.status, 200);
    assert.equal(body.internal.callNumber, '+4700000004');
    assert.equal(body.internal.ownerName, 'Mia Fiktiv');
    assert.equal(JSON.stringify(body).includes('Klientbriefen'), false);
    const patched = await fetch(`${base}/api/admin/sales/${client.id}/internal-profile`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-test-user': 'admin' },
      body: JSON.stringify({ path: 'internal.salesRead', value: 'Et internt notat.' }),
    });
    const after = await patched.json();
    assert.equal(patched.status, 200, JSON.stringify(after));
    assert.equal(after.internal.salesRead, 'Et internt notat.');
    assert.equal(after.setBy['internal.salesRead'], 'admin:admin');
    assert.equal(Object.prototype.hasOwnProperty.call(client, 'internalProfile'), false);
    const stored = JSON.parse(readFileSync(join(dir, 'internal-profiles', `${client.id}.json`), 'utf8'));
    assert.equal(stored.fields['internal.salesRead'].value, 'Et internt notat.');
    const missing = await fetch(`${base}/api/admin/sales/missing-client/internal-profile`, { headers: { 'x-test-user': 'admin' } });
    assert.equal(missing.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a stored patch rejects a value that is too long or the wrong shape', () => {
  const dir = mkdtempSync(join(tmpdir(), 'asoldi-internal-validate-'));
  try {
    assert.throws(
      () => saveInternalProfilePatch('syn-internal', { path: 'internal.salesRead', value: 'x'.repeat(2001) }, { dataDir: dir }),
      (error) => error.code === 'bad-value' && error.status === 400,
    );
    assert.throws(
      () => saveInternalProfilePatch('syn-internal', { path: 'internal.contactPersons', value: [{ name: 'A', role: 'B', extra: 'no' }] }, { dataDir: dir }),
      (error) => error.code === 'bad-value' && error.status === 400,
    );
    const stored = saveInternalProfilePatch('syn-internal', {
      path: 'internal.contactPersons',
      value: [{ name: 'Kari Fiktiv', role: 'Vakt', phone: '+4700000009' }],
    }, { dataDir: dir, by: 'anna' });
    assert.equal(stored.fields['internal.contactPersons'].value[0].name, 'Kari Fiktiv');
    assert.equal(stored.fields['internal.contactPersons'].value[0].extra, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the sales client JSON serializer does not add an internal profile key', () => {
  const source = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  const start = source.indexOf('function jsonSalesClient');
  assert.ok(start > 0);
  const slice = source.slice(start, source.indexOf('\nfunction ', start + 10));
  assert.match(slice, /\.\.\.client/);
  assert.equal(slice.includes('internalProfile'), false);
});
