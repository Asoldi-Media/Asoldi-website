/**
 * The client-internal profile (asoldi.internal.profile/1). Built from the sales card plus stored
 * admin values. It is not part of the delivery brief and not a key on the sales client record.
 */
import { jaccard, normalizeSpace, text, tokenSet } from '../delivery-brief/text.js';
import { internalFieldPaths, phoneDigitsKey } from '../delivery-brief/profile.js';
import { readInternalProfileStore, saveInternalProfilePatch as writePatch } from './store.js';

const SCHEMA = 'asoldi.internal.profile/1';
const JACCARD_MIN = 0.7;

function adminSetBy(by) {
  const id = text(by, 120).replace(/^admin:/, '');
  return `admin:${id || 'staff'}`;
}

function personsOf(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const row of value) {
    if (!row || typeof row !== 'object') continue;
    const name = text(row.name, 120);
    if (!name) continue;
    const person = { name, role: text(row.role, 80) };
    const phone = text(row.phone, 40);
    const email = text(row.email, 120);
    if (phone) person.phone = phone;
    if (email) person.email = email;
    out.push(person);
  }
  return out;
}

function cardValues(client) {
  const persons = personsOf(client?.contactPersons);
  return {
    'internal.callNumber': text(client?.contactPhone || client?.phone || client?.myphonerPhone, 40),
    'internal.ownerName': text(client?.contactPerson || client?.contactName, 120),
    'internal.contactPersons': persons,
    'internal.salesRead': text(client?.notes, 2000),
  };
}

function sameScalar(path, a, b) {
  if (path === 'internal.contactPersons') return JSON.stringify(a) === JSON.stringify(b);
  if (path === 'internal.callNumber') {
    const left = phoneDigitsKey(a);
    const right = phoneDigitsKey(b);
    return left !== '' && left === right;
  }
  if (path === 'internal.salesRead') return jaccard(tokenSet(a), tokenSet(b)) >= JACCARD_MIN;
  return normalizeSpace(a) === normalizeSpace(b);
}

function filled(value) {
  if (Array.isArray(value)) return value.length > 0;
  return text(value) !== '';
}

/**
 * Builds the hub-only internal profile. It is not part of the delivery brief.
 * Disagreements stay here as `conflicts[{path, winner, card, stored}]` (winner is `admin`
 * when a stored admin value differs from the card). Another reader expects that shape.
 * @param {object} client sales client (card values only; clientBrief is never read)
 * @param {object} stored { fields: { [path]: { value, by, at } } }
 * @returns {{schema: string, internal: object, fieldStatus: object, setBy: object, conflicts: {path: string, winner: string, card: *, stored: *}[]}}
 */
export function buildInternalProfile(client = {}, stored = {}) {
  const card = cardValues(client);
  const fields = isPlainFields(stored);
  const internal = {};
  const fieldStatus = {};
  const setBy = {};
  const conflicts = [];
  for (const path of internalFieldPaths()) {
    const cardValue = card[path];
    const storedRow = fields[path];
    const hasStored = storedRow && Object.prototype.hasOwnProperty.call(storedRow, 'value');
    const storedValue = hasStored ? (path === 'internal.contactPersons' ? personsOf(storedRow.value) : storedRow.value) : undefined;
    const chosen = hasStored ? storedValue : cardValue;
    const key = path.slice('internal.'.length);
    if (path === 'internal.contactPersons') internal[key] = Array.isArray(chosen) ? chosen : [];
    else if (filled(chosen)) internal[key] = typeof chosen === 'string' ? chosen : text(chosen, 2000);
    else internal[key] = path === 'internal.contactPersons' ? [] : '';
    if (hasStored && filled(cardValue) && filled(storedValue) && !sameScalar(path, cardValue, storedValue)) {
      fieldStatus[path] = 'conflict';
      conflicts.push({ path, winner: 'admin', card: cardValue, stored: storedValue });
      setBy[path] = adminSetBy(storedRow.by);
    } else if (filled(chosen)) {
      fieldStatus[path] = 'filled';
      if (hasStored) setBy[path] = adminSetBy(storedRow.by);
    } else {
      fieldStatus[path] = 'open';
    }
  }
  if (!Array.isArray(internal.contactPersons)) internal.contactPersons = [];
  return { schema: SCHEMA, internal, fieldStatus, setBy, conflicts };
}

function isPlainFields(stored) {
  if (stored && typeof stored === 'object' && stored.fields && typeof stored.fields === 'object') return stored.fields;
  return {};
}

export function loadInternalProfile(client, { dataDir } = {}) {
  const stored = client?.id ? readInternalProfileStore(client.id, { dataDir }) : { fields: {} };
  return buildInternalProfile(client, stored);
}

export function saveInternalProfilePatch(clientId, patch, options = {}) {
  writePatch(clientId, patch, options);
  return loadInternalProfile({ id: clientId }, { dataDir: options.dataDir });
}
