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

test('the strict internal store reader throws on a file it cannot read or parse; a missing file is empty', async () => {
  const { chmodSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { readInternalProfileStoreStrict } = await import('../lib/internal-profile/store.js');
  const dir = mkdtempSync(join(tmpdir(), 'asoldi-internal-strict-'));
  try {
    assert.deepEqual(readInternalProfileStoreStrict('syn-missing', { dataDir: dir }).fields, {});
    mkdirSync(join(dir, 'internal-profiles'));
    writeFileSync(join(dir, 'internal-profiles', 'syn-corrupt.json'), '{"fields": {"internal.callNumber": {"value": "+47 000 00 1');
    assert.throws(() => readInternalProfileStoreStrict('syn-corrupt', { dataDir: dir }), (error) => error.code === 'internal-profile-unreadable');
    writeFileSync(join(dir, 'internal-profiles', 'syn-list.json'), '[1,2]');
    assert.throws(() => readInternalProfileStoreStrict('syn-list', { dataDir: dir }), (error) => error.code === 'internal-profile-unreadable');
    if (process.getuid?.() !== 0) {
      writeFileSync(join(dir, 'internal-profiles', 'syn-locked.json'), JSON.stringify({ fields: {} }));
      chmodSync(join(dir, 'internal-profiles', 'syn-locked.json'), 0o000);
      assert.throws(() => readInternalProfileStoreStrict('syn-locked', { dataDir: dir }), (error) => error.code === 'internal-profile-unreadable');
      chmodSync(join(dir, 'internal-profiles', 'syn-locked.json'), 0o600);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function briefWithInternalFile(name, content, { lock = false } = {}) {
  const { chmodSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { gatherBriefSources } = await import('../lib/delivery-brief/sources.js');
  const { assembleBrief } = await import('../lib/delivery-brief/assemble.js');
  const dir = mkdtempSync(join(tmpdir(), `asoldi-internal-${name}-`));
  const file = join(dir, 'internal-profiles', `syn-${name}.json`);
  try {
    mkdirSync(join(dir, 'internal-profiles'));
    writeFileSync(file, content);
    if (lock) chmodSync(file, 0o000);
    const client = { id: `syn-${name}`, businessName: 'Eksempel AS', meetings: [] };
    const bank = { generalInfo: { companyPhone: '+47 22 00 00 01' } };
    const deps = { dataDir: dir, staff: [], readArchivedTranscripts: () => [], readStoredMeeting: () => null, offer: () => ({ offer: null, offerHash: '' }), sites: () => [], profiles: () => [{ businessId: 'biz-ip', clientDataBank: bank }], gate: () => null, mediaManifest: () => [], agreedKeywords: () => null, cmsSetup: () => null, featureKeys: [], noFeatureAvailability: true };
    const sources = await gatherBriefSources({ ...client, portalBusinessId: 'biz-ip' }, { deps, log: { warn() {}, info() {}, log() {} } });
    const base = { meetingId: 'm-ws', purpose: 'workshop', startedAt: '2026-11-20T09:00:00Z', status: 'active', confidence: 0.9, speaker: 'Kunde', type: 'fact', path: 'contact.phone' };
    const items = [
      { ...base, id: 'f-0000000000c1', value: '+47 000 00 999', quote: 'nummeret er 000 00 999' },
      { ...base, id: 'f-0000000000c2', value: '41 00 00 00', quote: 'eller 41 00 00 00', purpose: 'iteration', meetingId: 'm-it' },
      { ...base, id: 'f-0000000000c3', type: 'followUp', path: undefined, text: 'Ring 000 00 999', quote: 'Ring 000 00 999' },
    ];
    const brief = assembleBrief({ client, sources, extraction: { items }, reviews: {}, now: new Date('2026-12-04T03:00:00Z') });
    return { sources, brief };
  } finally {
    if (lock) chmodSync(file, 0o600);
    rmSync(dir, { recursive: true, force: true });
  }
}

test('an internal store that cannot be parsed keeps every meeting phone out of the brief, the Kundedata phone stays', async () => {
  const { sources, brief } = await briefWithInternalFile('corrupt', '{"fields": {"internal.callNumber": {"value": "+47 000 00 9');
  assert.ok(sources.phoneBlockKeys.includes('*'));
  const digits = JSON.stringify(brief).replace(/\D/g, '');
  assert.equal(digits.includes('00000999'), false);
  assert.equal(digits.includes('41000000'), false);
  assert.equal(brief.facts.contact.phone, '+47 22 00 00 01');
  assert.equal(brief.followUps[0].text, 'Ring [nummer]');
});

test('an internal store that cannot be read (no permission) keeps every meeting phone out of the brief', { skip: process.getuid?.() === 0 ? 'root can read any file' : false }, async () => {
  const { sources, brief } = await briefWithInternalFile('locked', JSON.stringify({ fields: { 'internal.callNumber': { value: '+4700000999' } } }), { lock: true });
  assert.ok(sources.phoneBlockKeys.includes('*'));
  const digits = JSON.stringify(brief).replace(/\D/g, '');
  assert.equal(digits.includes('00000999'), false);
  assert.equal(digits.includes('41000000'), false);
  assert.equal(brief.facts.contact.phone, '+47 22 00 00 01');
});
