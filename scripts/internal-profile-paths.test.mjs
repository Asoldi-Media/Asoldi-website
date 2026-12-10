// Internal profile merge rules and the per-client store.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'asoldi-internal-paths-'));
process.env.APP_DATA_DIR = root;

const { buildInternalProfile } = await import('../lib/internal-profile/index.js');
const {
  saveInternalProfilePatch,
  readInternalProfileStore,
  readInternalProfileStoreStrict,
} = await import('../lib/internal-profile/store.js');
const { internalFieldPaths } = await import('../lib/delivery-brief/profile.js');

test.after(() => rmSync(root, { recursive: true, force: true }));

const CLIENT_ID = 'syn-brief-paths';
const AT = '2026-11-01T10:00:00.000Z';

function tempDir() {
  return mkdtempSync(join(root, 'case-'));
}

function withTemp(fn) {
  const dir = tempDir();
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function row(value, by = 'fiktiv-anna', at = AT) {
  return { value, by, at };
}

function profileFile(dir, clientId = CLIENT_ID) {
  return join(dir, 'internal-profiles', `${clientId}.json`);
}

test('a stored value that matches the card after normalising is not a conflict', () => {
  const built = buildInternalProfile(
    { contactPhone: '0047 00000101', contactPerson: '  MIA   fiktiv ' },
    {
      fields: {
        'internal.callNumber': row('+4700000101'),
        'internal.ownerName': row('Mia Fiktiv'),
      },
    },
  );
  assert.equal(built.fieldStatus['internal.callNumber'], 'filled');
  assert.equal(built.fieldStatus['internal.ownerName'], 'filled');
  assert.deepEqual(built.conflicts, []);
  assert.equal(built.setBy['internal.callNumber'], 'admin:fiktiv-anna');
  assert.equal(built.setBy['internal.ownerName'], 'admin:fiktiv-anna');
  assert.equal(built.internal.callNumber, '+4700000101');
  assert.equal(built.internal.ownerName, 'Mia Fiktiv');
});

test('a different call number is a conflict kept from the stored value', () => {
  const built = buildInternalProfile(
    { contactPhone: '0047 00000101' },
    { fields: { 'internal.callNumber': row('+4700000102') } },
  );
  assert.equal(built.internal.callNumber, '+4700000102');
  assert.equal(built.fieldStatus['internal.callNumber'], 'conflict');
  assert.equal(built.conflicts.length, 1);
  assert.equal(built.conflicts[0].path, 'internal.callNumber');
  assert.equal(built.conflicts[0].winner, 'admin');
  assert.equal(built.conflicts[0].card, '0047 00000101');
  assert.equal(built.conflicts[0].stored, '+4700000102');
});

test('an empty stored name clears the field', () => {
  const built = buildInternalProfile(
    { contactPerson: 'Mia Fiktiv' },
    { fields: { 'internal.ownerName': row('') } },
  );
  assert.equal(built.internal.ownerName, '');
  assert.equal(built.fieldStatus['internal.ownerName'], 'open');
  assert.deepEqual(built.conflicts, []);
});

test('setBy uses staff when by is blank and keeps a single admin prefix', () => {
  const blank = buildInternalProfile(
    { contactPerson: 'Mia Fiktiv' },
    { fields: { 'internal.ownerName': row('Mia Fiktiv', '') } },
  );
  assert.equal(blank.setBy['internal.ownerName'], 'admin:staff');

  const prefixed = buildInternalProfile(
    { contactPerson: 'Mia Fiktiv' },
    { fields: { 'internal.ownerName': row('Mia Fiktiv', 'admin:fiktiv-anna') } },
  );
  assert.equal(prefixed.setBy['internal.ownerName'], 'admin:fiktiv-anna');
});

test('contact person rows drop a missing name, extra keys and empty phone or email', () => {
  const cleaned = [{ name: 'Mia Fiktiv', role: 'Eier', email: 'mia@example.com' }];
  const same = buildInternalProfile(
    { contactPersons: [{ name: 'Mia Fiktiv', role: 'Eier', email: 'mia@example.com' }] },
    {
      fields: {
        'internal.contactPersons': row([
          { name: 'Mia Fiktiv', role: 'Eier', phone: '', email: 'mia@example.com', extra: 'skip-me-extra' },
          { name: '', role: 'Vakt', phone: '+4700000101' },
        ]),
      },
    },
  );
  assert.deepEqual(same.internal.contactPersons, cleaned);
  assert.equal(same.fieldStatus['internal.contactPersons'], 'filled');
  assert.deepEqual(same.conflicts, []);
  assert.equal(same.setBy['internal.contactPersons'], 'admin:fiktiv-anna');
  assert.equal(JSON.stringify(same).includes('skip-me-extra'), false);
  assert.equal(JSON.stringify(same).includes('Vakt'), false);

  const card = [{ name: 'Mia Fiktiv', role: 'Eier' }];
  const stored = [{ name: 'Lars Fiktiv', role: 'Barista', phone: '+4700000102' }];
  const differ = buildInternalProfile(
    { contactPersons: card },
    { fields: { 'internal.contactPersons': row(stored) } },
  );
  assert.equal(differ.fieldStatus['internal.contactPersons'], 'conflict');
  assert.equal(differ.conflicts.length, 1);
  assert.equal(differ.conflicts[0].winner, 'admin');
  assert.deepEqual(differ.conflicts[0].card, card);
  assert.deepEqual(differ.conflicts[0].stored, stored);
  assert.deepEqual(differ.internal.contactPersons, stored);
});

test('several conflicts follow internal field order and each path has one status', () => {
  const paths = internalFieldPaths();
  const built = buildInternalProfile(
    {
      contactPhone: '+4700000101',
      contactPerson: 'Mia Fiktiv',
      contactPersons: [{ name: 'Mia Fiktiv', role: 'Eier' }],
      notes: 'Kunden vil ha en rolig side.',
    },
    {
      fields: {
        'internal.salesRead': row('Budsjettet er stramt og de utsetter bilder.'),
        'internal.contactPersons': row([{ name: 'Ola Fiktiv', role: 'Barista' }]),
        'internal.ownerName': row('Lars Fiktiv'),
        'internal.callNumber': row('+4700000102'),
      },
    },
  );
  assert.deepEqual(built.conflicts.map((row) => row.path), paths);
  assert.deepEqual(built.conflicts.map((row) => row.winner), paths.map(() => 'admin'));
  assert.deepEqual(Object.keys(built.fieldStatus), paths);
});

test('unrelated client keys stay out of the internal profile', () => {
  const marker = 'zz-marker-fiktiv-kaffe';
  const built = buildInternalProfile(
    {
      clientBrief: marker,
      businessName: marker,
      otherNote: marker,
      contactPerson: 'Mia Fiktiv',
    },
    { fields: {} },
  );
  assert.equal(JSON.stringify(built).includes(marker), false);
  assert.equal(built.internal.ownerName, 'Mia Fiktiv');
});

test('saving the same internal value twice keeps the first at and the file bytes', () => {
  withTemp((dir) => {
    const now1 = new Date('2026-11-01T10:00:00.000Z');
    const now2 = new Date('2026-11-01T12:00:00.000Z');
    saveInternalProfilePatch(CLIENT_ID, { path: 'internal.ownerName', value: 'Mia Fiktiv' }, { by: 'fiktiv-anna', dataDir: dir, now: now1 });
    const file = profileFile(dir);
    const before = readFileSync(file);
    const again = saveInternalProfilePatch(CLIENT_ID, { path: 'internal.ownerName', value: 'Mia Fiktiv' }, { by: 'fiktiv-anna', dataDir: dir, now: now2 });
    assert.equal(again.fields['internal.ownerName'].at, now1.toISOString());
    assert.equal(readFileSync(file).equals(before), true);
  });
});

test('the same internal value saved by a different by updates by and at', () => {
  withTemp((dir) => {
    const now1 = new Date('2026-11-01T10:00:00.000Z');
    const now2 = new Date('2026-11-01T12:00:00.000Z');
    saveInternalProfilePatch(CLIENT_ID, { path: 'internal.ownerName', value: 'Mia Fiktiv' }, { by: 'fiktiv-anna', dataDir: dir, now: now1 });
    const saved = saveInternalProfilePatch(CLIENT_ID, { path: 'internal.ownerName', value: 'Mia Fiktiv' }, { by: 'fiktiv-lars', dataDir: dir, now: now2 });
    assert.equal(saved.fields['internal.ownerName'].value, 'Mia Fiktiv');
    assert.equal(saved.fields['internal.ownerName'].by, 'fiktiv-lars');
    assert.equal(saved.fields['internal.ownerName'].at, now2.toISOString());
  });
});

test('saving the same contact list twice keeps the first at', () => {
  withTemp((dir) => {
    const people = [{ name: 'Mia Fiktiv', role: 'Eier', phone: '+4700000101' }];
    const now1 = new Date('2026-11-01T10:00:00.000Z');
    const now2 = new Date('2026-11-01T12:00:00.000Z');
    saveInternalProfilePatch(CLIENT_ID, { path: 'internal.contactPersons', value: people }, { by: 'fiktiv-anna', dataDir: dir, now: now1 });
    const file = profileFile(dir);
    const before = readFileSync(file);
    const again = saveInternalProfilePatch(CLIENT_ID, {
      path: 'internal.contactPersons',
      value: [{ phone: '+4700000101', role: 'Eier', name: 'Mia Fiktiv' }],
    }, { by: 'fiktiv-anna', dataDir: dir, now: now2 });
    assert.deepEqual(again.fields['internal.contactPersons'].value, people);
    assert.equal(again.fields['internal.contactPersons'].at, now1.toISOString());
    assert.equal(readFileSync(file).equals(before), true);
  });
});

test('a changed internal value updates at and by', () => {
  withTemp((dir) => {
    const now1 = new Date('2026-11-01T10:00:00.000Z');
    const now2 = new Date('2026-11-01T12:00:00.000Z');
    saveInternalProfilePatch(CLIENT_ID, { path: 'internal.ownerName', value: 'Mia Fiktiv' }, { by: 'fiktiv-anna', dataDir: dir, now: now1 });
    const saved = saveInternalProfilePatch(CLIENT_ID, { path: 'internal.ownerName', value: 'Lars Fiktiv' }, { by: 'fiktiv-lars', dataDir: dir, now: now2 });
    assert.equal(saved.fields['internal.ownerName'].value, 'Lars Fiktiv');
    assert.equal(saved.fields['internal.ownerName'].by, 'fiktiv-lars');
    assert.equal(saved.fields['internal.ownerName'].at, now2.toISOString());
  });
});

test('a bad path, value or client id leaves the internal file unchanged', () => {
  withTemp((dir) => {
    const file = profileFile(dir);
    const snap = () => (existsSync(file) ? readFileSync(file) : null);
    const refused = (code, fn) => {
      const before = snap();
      assert.throws(fn, (error) => error.code === code);
      assert.deepEqual(snap(), before);
    };
    refused('bad-profile-path', () => saveInternalProfilePatch(CLIENT_ID, { path: 'internal.notAField', value: 'x' }, { dataDir: dir }));
    refused('bad-value', () => saveInternalProfilePatch(CLIENT_ID, { path: 'internal.ownerName', value: 12 }, { dataDir: dir }));
    refused('bad-value', () => saveInternalProfilePatch(CLIENT_ID, { path: 'internal.ownerName', value: 'x'.repeat(2001) }, { dataDir: dir }));
    refused('bad-value', () => saveInternalProfilePatch(CLIENT_ID, {
      path: 'internal.contactPersons',
      value: [{ name: 'Mia Fiktiv', role: 'Eier', extra: 'no' }],
    }, { dataDir: dir }));
    refused('bad-client-id', () => saveInternalProfilePatch('../x', { path: 'internal.ownerName', value: 'Mia Fiktiv' }, { dataDir: dir }));
    assert.equal(snap(), null);

    saveInternalProfilePatch(CLIENT_ID, { path: 'internal.ownerName', value: 'Mia Fiktiv' }, {
      by: 'fiktiv-anna', dataDir: dir, now: new Date(AT),
    });
    const saved = snap();
    assert.ok(saved);
    refused('bad-profile-path', () => saveInternalProfilePatch(CLIENT_ID, { path: 'website.phone', value: 'x' }, { dataDir: dir }));
    refused('bad-value', () => saveInternalProfilePatch(CLIENT_ID, { path: 'internal.salesRead', value: { text: 'no' } }, { dataDir: dir }));
    refused('bad-value', () => saveInternalProfilePatch(CLIENT_ID, { path: 'internal.callNumber', value: 'y'.repeat(2001) }, { dataDir: dir }));
    refused('bad-value', () => saveInternalProfilePatch(CLIENT_ID, {
      path: 'internal.contactPersons',
      value: [{ name: 'Lars Fiktiv', role: 'Barista', note: 'extra' }],
    }, { dataDir: dir }));
    refused('bad-client-id', () => saveInternalProfilePatch('../x', { path: 'internal.ownerName', value: 'Lars Fiktiv' }, { dataDir: dir }));
    assert.deepEqual(snap(), saved);
    const names = existsSync(join(dir, 'internal-profiles')) ? readdirSync(join(dir, 'internal-profiles')).sort() : [];
    assert.deepEqual(names, [`${CLIENT_ID}.json`]);
  });
});

test('an unreadable internal store reads as empty fields', () => {
  withTemp((dir) => {
    const folder = join(dir, 'internal-profiles');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'syn-bad-json.json'), '{');
    assert.deepEqual(readInternalProfileStore('syn-bad-json', { dataDir: dir }).fields, {});
    writeFileSync(join(folder, 'syn-bad-list.json'), '[1,2]');
    assert.deepEqual(readInternalProfileStore('syn-bad-list', { dataDir: dir }).fields, {});
    mkdirSync(join(folder, 'syn-bad-dir.json'));
    assert.deepEqual(readInternalProfileStore('syn-bad-dir', { dataDir: dir }).fields, {});
    writeFileSync(join(folder, 'syn-bad-fields.json'), JSON.stringify({ fields: ['nope'] }));
    assert.deepEqual(readInternalProfileStore('syn-bad-fields', { dataDir: dir }).fields, {});
    assert.throws(
      () => readInternalProfileStoreStrict('syn-bad-fields', { dataDir: dir }),
      (error) => error.code === 'internal-profile-unreadable',
    );
  });
});

test('two saved paths both stay and the file holds only the store keys', () => {
  withTemp((dir) => {
    const now1 = new Date('2026-11-01T10:00:00.000Z');
    const now2 = new Date('2026-11-01T11:00:00.000Z');
    saveInternalProfilePatch(CLIENT_ID, { path: 'internal.ownerName', value: 'Mia Fiktiv' }, { by: 'fiktiv-anna', dataDir: dir, now: now1 });
    saveInternalProfilePatch(CLIENT_ID, { path: 'internal.callNumber', value: '+4700000101' }, { by: 'fiktiv-lars', dataDir: dir, now: now2 });
    const raw = JSON.parse(readFileSync(profileFile(dir), 'utf8'));
    assert.deepEqual(Object.keys(raw).sort(), ['clientId', 'fields', 'schema']);
    assert.equal(raw.schema, 'asoldi.internal.profile.store/1');
    assert.equal(raw.clientId, CLIENT_ID);
    assert.equal(raw.fields['internal.ownerName'].value, 'Mia Fiktiv');
    assert.equal(raw.fields['internal.ownerName'].at, now1.toISOString());
    assert.equal(raw.fields['internal.callNumber'].value, '+4700000101');
    assert.equal(raw.fields['internal.callNumber'].by, 'fiktiv-lars');
    assert.deepEqual(Object.keys(raw.fields['internal.ownerName']).sort(), ['at', 'by', 'value']);
    assert.deepEqual(Object.keys(raw.fields['internal.callNumber']).sort(), ['at', 'by', 'value']);
  });
});
