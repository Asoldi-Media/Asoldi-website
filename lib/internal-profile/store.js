/**
 * Per-client internal profile, outside the sales client record and outside the delivery brief.
 *   <dataDir>/internal-profiles/<clientId>.json
 *
 * TODO: open GDPR question — whether this file (call number, owner name, contact persons, the
 * sales read) must be included in the personal-data export. The erase deletes it; the export
 * stays out until that question is decided.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { withFileLock, writeJsonAtomic } from '../../data/atomic-json.js';
import { getPersistentDataDir } from '../../data/storage-path.js';
import { internalFieldPaths } from '../delivery-brief/profile.js';
import { CLIENT_ID_RE, canonicalJson, isPlainObject, text } from '../delivery-brief/text.js';

export const INTERNAL_PROFILES_DIR = 'internal-profiles';
const STORE_SCHEMA = 'asoldi.internal.profile.store/1';

export function internalProfilesRoot(dataDir) {
  return join(dataDir || getPersistentDataDir(), INTERNAL_PROFILES_DIR);
}

export function assertClientId(clientId) {
  const id = text(clientId);
  if (!CLIENT_ID_RE.test(id)) {
    const error = new Error('Not a client id.');
    error.code = 'bad-client-id';
    throw error;
  }
  return id;
}

export function internalProfilePath(clientId, { dataDir } = {}) {
  return join(internalProfilesRoot(dataDir), `${assertClientId(clientId)}.json`);
}

function readStored(clientId, { dataDir } = {}) {
  const path = internalProfilePath(clientId, { dataDir });
  if (!existsSync(path)) return { schema: STORE_SCHEMA, clientId, fields: {} };
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    if (!isPlainObject(value)) return { schema: STORE_SCHEMA, clientId, fields: {} };
    return { schema: STORE_SCHEMA, clientId, fields: isPlainObject(value.fields) ? value.fields : {} };
  } catch {
    return { schema: STORE_SCHEMA, clientId, fields: {} };
  }
}

const INTERNAL_PATHS = new Set(internalFieldPaths());

export function isInternalFieldPath(path) {
  return INTERNAL_PATHS.has(text(path, 120));
}

function pathError(message, code) {
  const error = new Error(message);
  error.code = code;
  error.status = 400;
  throw error;
}

const PERSON_KEYS = new Set(['name', 'role', 'phone', 'email']);

function stringField(value, max, label) {
  if (typeof value !== 'string' || value.length > max) pathError(`${label} must be a string of at most ${max} characters.`, 'bad-value');
  return value;
}

function cleanPatchValue(fieldPath, value) {
  if (fieldPath === 'internal.contactPersons') {
    if (!Array.isArray(value) || value.length > 20) pathError('contactPersons must be a list of at most 20 people.', 'bad-value');
    return value.map((row) => {
      if (!isPlainObject(row) || Object.keys(row).some((key) => !PERSON_KEYS.has(key))) {
        pathError('A contact person has name, role and optional phone and email.', 'bad-value');
      }
      const person = { name: stringField(row.name, 200, 'name'), role: stringField(row.role, 200, 'role') };
      if (row.phone !== undefined) person.phone = stringField(row.phone, 200, 'phone');
      if (row.email !== undefined) person.email = stringField(row.email, 200, 'email');
      return person;
    });
  }
  return stringField(value, 2000, 'value');
}

/**
 * Stores one admin value for an internal.* question-bank path.
 * Returns the stored record. Does not write anything onto the sales client.
 */
export function saveInternalProfilePatch(clientId, { path, value } = {}, { by = '', dataDir, now = new Date() } = {}) {
  const id = assertClientId(clientId);
  const fieldPath = text(path, 120);
  if (!isInternalFieldPath(fieldPath)) pathError('Not an internal profile field.', 'bad-profile-path');
  const clean = cleanPatchValue(fieldPath, value);
  const file = internalProfilePath(id, { dataDir });
  return withFileLock(file, () => {
    const current = readStored(id, { dataDir });
    const fields = { ...current.fields };
    fields[fieldPath] = { value: clean, by: text(by, 120), at: now.toISOString() };
    const record = { schema: STORE_SCHEMA, clientId: id, fields };
    if (canonicalJson(record) === canonicalJson(current)) return current;
    writeJsonAtomic(file, record);
    return record;
  });
}

export function readInternalProfileStore(clientId, { dataDir } = {}) {
  return readStored(clientId, { dataDir });
}
