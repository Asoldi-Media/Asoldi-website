/**
 * Name, address and phone comparison for local listings.
 *
 * Pure: no I/O. Callers fetch a page themselves and pass JSON-LD objects in.
 * Text copied from a listing is stripped of control characters and capped at 200
 * characters. Folded comparison uses those 200 characters.
 *
 * shortcut: folded comparison keeps the first 200 characters, upgrade if two
 * listings can differ only after that and the difference should still count.
 */

const MAX_TEXT = 200;
const LEGAL_SUFFIXES = new Set(['as', 'asa', 'enk']);

const ONLINE_CHECKLIST = Object.freeze([
  'Registrer URL-en til produktfeeden.',
  'Legg inn fraktpriser, soner og leveringstid.',
  'Legg inn returregler og returfrist.',
  'Legg inn mva og andre avgifter.',
  'Bekreft eierskapet til nettstedet.',
]);

function asString(value) {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function isControl(code) {
  return code <= 31 || code === 127;
}

function isSpace(code) {
  return code === 32 || code === 160
    || (code >= 9 && code <= 13)
    || (code >= 0x2000 && code <= 0x200a)
    || code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f
    || code === 0x3000;
}

function isMark(code) {
  return (code >= 0x0300 && code <= 0x036f)
    || (code >= 0x1ab0 && code <= 0x1aff)
    || (code >= 0x1dc0 && code <= 0x1dff)
    || (code >= 0xfe20 && code <= 0xfe2f);
}

function isAsciiLetter(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isDigit(code) {
  return code >= 48 && code <= 57;
}

function isDropPunct(code) {
  return code === 46 || code === 39 || code === 96 || code === 47 || code === 0x2019;
}

/** Letters and digits to append. null when this character ends a word. å/aa, ø/o and æ/ae fold either way they were written. */
function wordPiece(text, index) {
  const code = text.charCodeAt(index);
  if (isDigit(code)) return text[index];
  if (isAsciiLetter(code)) return text[index].toLowerCase();
  if (code < 128 || isControl(code) || isSpace(code) || isMark(code) || isDropPunct(code)) return null;
  const ch = text[index];
  if (ch === 'å' || ch === 'Å') return 'aa';
  if (ch === 'ø' || ch === 'Ø') return 'o';
  if (ch === 'æ' || ch === 'Æ') return 'ae';
  // Latin-1 symbols (© and the like) are not letters. Skip the unicode class test for them.
  if (code < 0x00c0 || code === 0x00d7 || code === 0x00f7) return null;
  if (!/\p{L}|\p{N}/u.test(ch)) return null;
  const base = ch.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();
  return base || null;
}

/** gt/gt. and vn/vn. become gate and veien. A word that already says gate or veien stays one word. */
function rewriteStreetToken(token) {
  if (token === 'gt') return 'gate';
  if (token.length > 2 && token.endsWith('gt') && isAsciiLetter(token.charCodeAt(token.length - 3))) {
    return `${token.slice(0, -2)}gate`;
  }
  if (token === 'vn') return 'veien';
  if (token.length > 2 && token.endsWith('vn') && isAsciiLetter(token.charCodeAt(token.length - 3))) {
    return `${token.slice(0, -2)}veien`;
  }
  return token;
}

function foldNapText(raw) {
  const text = asString(raw);
  const tokens = [];
  let token = '';
  let kept = 0;
  let early = false;

  const flush = () => {
    if (!token) return;
    const part = token.length > MAX_TEXT + 16 ? token.slice(0, MAX_TEXT) : rewriteStreetToken(token);
    tokens.push(part);
    kept += part.length + 1;
    token = '';
  };

  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (isControl(code) || isMark(code)) {
      if (code === 0x030a && token.endsWith('a')) token = `${token.slice(0, -1)}aa`;
      continue;
    }
    if (isDropPunct(code)) continue;
    const word = isSpace(code) ? null : wordPiece(text, i);
    if (!word) {
      flush();
      if (kept >= MAX_TEXT && i < text.length - 1) {
        early = true;
        break;
      }
      continue;
    }
    if (token.length < MAX_TEXT + 16) token += word;
    else {
      // The rest of this word sits past the cap, so it cannot change the folded text.
      tokens.push(token.slice(0, MAX_TEXT));
      token = '';
      early = true;
      break;
    }
  }
  flush();
  if (!early) {
    while (tokens.length > 0 && LEGAL_SUFFIXES.has(tokens[tokens.length - 1])) tokens.pop();
  }
  return tokens.join(' ').slice(0, MAX_TEXT);
}

export function normalizeName(raw) {
  return foldNapText(raw);
}

export function normalizeAddress(raw) {
  return foldNapText(raw);
}

function isPhoneSeparator(code) {
  return isDropPunct(code) || code === 40 || code === 41 || code === 45 || code === 0x2013 || code === 0x2014 || code === 0x2212;
}

export function normalizePhoneE164(raw, defaultCountry = 'NO') {
  const original = asString(raw);
  if (!original) return null;
  let digits = '';
  let plus = false;
  for (let i = 0; i < original.length; i += 1) {
    const code = original.charCodeAt(i);
    if (isControl(code) || isSpace(code)) continue;
    if (isDigit(code)) {
      digits += original[i];
      // 00 plus 15 digits is the longest plausible form. One more digit cannot be a phone.
      if (digits.length > 17) return null;
      continue;
    }
    if (code === 43) {
      if (plus || digits.length > 0) return null;
      plus = true;
      continue;
    }
    if (isPhoneSeparator(code)) continue;
    return null;
  }
  if (!digits) return null;

  let international = plus;
  if (!plus && digits.startsWith('00')) {
    international = true;
    digits = digits.slice(2);
  }
  if (!digits) return null;

  if (international && digits.startsWith('47')) {
    const national = digits.slice(2);
    return /^[1-9]\d{7}$/.test(national) ? `+47${national}` : null;
  }
  if (international) return /^[1-9]\d{7,14}$/.test(digits) ? `+${digits}` : null;

  const country = String(defaultCountry || '').trim().toUpperCase();
  if ((country === 'NO' || country === '47') && /^[1-9]\d{7}$/.test(digits)) return `+47${digits}`;
  return null;
}

function cleanField(value) {
  const text = fieldText(value);
  let out = '';
  let pendingSpace = false;
  for (let i = 0; i < text.length && out.length < MAX_TEXT; i += 1) {
    const code = text.charCodeAt(i);
    if (isControl(code)) continue;
    if (isSpace(code)) {
      pendingSpace = out.length > 0;
      continue;
    }
    if (pendingSpace) {
      if (out.length >= MAX_TEXT - 1) break;
      out += ' ';
      pendingSpace = false;
    }
    out += text[i];
  }
  return out.slice(0, MAX_TEXT);
}

function fieldText(value, depth = 0) {
  if (value == null || depth > 4) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    const stop = Math.min(value.length, 8);
    for (let i = 0; i < stop; i += 1) {
      const text = fieldText(value[i], depth + 1);
      if (text && text.trim()) return text;
    }
    return '';
  }
  if (typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, '@value')) {
    return fieldText(value['@value'], depth + 1);
  }
  return '';
}

function readAddress(address, depth = 0) {
  const empty = { street: '', postalCode: '', city: '' };
  if (address == null || depth > 4) return empty;
  if (typeof address === 'string' || typeof address === 'number') {
    return { street: cleanField(address), postalCode: '', city: '' };
  }
  if (Array.isArray(address)) {
    const stop = Math.min(address.length, 8);
    for (let i = 0; i < stop; i += 1) {
      const read = readAddress(address[i], depth + 1);
      if (read.street || read.postalCode || read.city) return read;
    }
    return empty;
  }
  if (typeof address !== 'object') return empty;
  return {
    street: cleanField(address.streetAddress),
    postalCode: cleanField(address.postalCode),
    city: cleanField(address.addressLocality),
  };
}

function readPhone(node) {
  const direct = cleanField(node.telephone ?? node.phone);
  if (direct) return direct;
  const points = Array.isArray(node.contactPoint) ? node.contactPoint : (node.contactPoint ? [node.contactPoint] : []);
  const stop = Math.min(points.length, 8);
  for (let i = 0; i < stop; i += 1) {
    const point = points[i];
    if (!point || typeof point !== 'object') continue;
    const phone = cleanField(point.telephone ?? point.phone);
    if (phone) return phone;
  }
  return '';
}

function isLocalBusinessType(typeValue) {
  const list = Array.isArray(typeValue) ? typeValue : [typeValue];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().replace(/[/#:]+$/, '');
    const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('#'), trimmed.lastIndexOf(':'));
    const name = cut >= 0 ? trimmed.slice(cut + 1) : trimmed;
    // FoodEstablishment and the other local-business families use these endings.
    if (/(?:Business|Store|Restaurant|Establishment)$/i.test(name)) return true;
  }
  return false;
}

function napFromNode(node) {
  const address = readAddress(node.address);
  return {
    name: cleanField(node.name),
    phone: readPhone(node),
    street: address.street,
    postalCode: address.postalCode,
    city: address.city,
  };
}

export function extractNapFromJsonLd(objects) {
  return walkJsonLd(objects, 0, { n: 0, seen: new Set() });
}

function walkJsonLd(node, depth, state) {
  if (node == null || typeof node !== 'object') return null;
  if (depth > 16 || state.n > 4000 || state.seen.has(node)) return null;
  state.seen.add(node);
  state.n += 1;

  if (Array.isArray(node)) {
    const stop = Math.min(node.length, 4000);
    for (let i = 0; i < stop; i += 1) {
      const hit = walkJsonLd(node[i], depth + 1, state);
      if (hit) return hit;
    }
    return null;
  }

  if (isLocalBusinessType(node['@type'])) return napFromNode(node);

  if (node['@graph'] && typeof node['@graph'] === 'object') {
    const hit = walkJsonLd(node['@graph'], depth + 1, state);
    if (hit) return hit;
  }
  const keys = Object.keys(node);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (key === '@graph' || key === '@context' || key === '@type') continue;
    const value = node[key];
    if (value && typeof value === 'object') {
      const hit = walkJsonLd(value, depth + 1, state);
      if (hit) return hit;
    }
  }
  return null;
}

function phoneComparable(value) {
  const e164 = normalizePhoneE164(value);
  if (e164) return e164;
  const text = asString(value);
  let digits = '';
  for (let i = 0; i < text.length && digits.length < MAX_TEXT; i += 1) {
    const code = text.charCodeAt(i);
    if (isDigit(code)) digits += text[i];
  }
  return digits;
}

function addressComparable(row) {
  const parts = [row?.street, row?.postalCode, row?.city];
  let joined = '';
  for (const part of parts) {
    const text = asString(part).trim();
    if (!text) continue;
    joined = joined ? `${joined} ${text}` : text;
  }
  return normalizeAddress(joined);
}

export function compareNap(sources) {
  const list = Array.isArray(sources) ? sources.filter((row) => row && typeof row === 'object') : [];
  if (list.length < 2) {
    return {
      status: 'insufficient',
      fields: { name: 'insufficient', phone: 'insufficient', address: 'insufficient' },
      mismatches: [],
    };
  }
  let truthIndex = list.findIndex((row) => row.source === 'bank');
  if (truthIndex < 0) truthIndex = 0;
  const expected = {
    name: normalizeName(list[truthIndex].name),
    phone: phoneComparable(list[truthIndex].phone),
    address: addressComparable(list[truthIndex]),
  };
  const fields = { name: 'consistent', phone: 'consistent', address: 'consistent' };
  const mismatches = [];
  for (let i = 0; i < list.length; i += 1) {
    if (i === truthIndex) continue;
    const row = list[i];
    const found = {
      name: normalizeName(row.name),
      phone: phoneComparable(row.phone),
      address: addressComparable(row),
    };
    for (const field of ['name', 'phone', 'address']) {
      if (expected[field] === found[field]) continue;
      fields[field] = 'inconsistent';
      mismatches.push({
        field,
        source: cleanField(row.source),
        expected: expected[field],
        found: found[field],
      });
    }
  }
  return { status: mismatches.length ? 'inconsistent' : 'consistent', fields, mismatches };
}

function hasServiceArea(value) {
  if (typeof value === 'string') return value.trim().length > 0;
  if (!Array.isArray(value)) return false;
  const stop = Math.min(value.length, 50);
  for (let i = 0; i < stop; i += 1) {
    if (typeof value[i] === 'string' && value[i].trim()) return true;
  }
  return false;
}

export function localPackEligibility(input = {}) {
  const scope = String(input?.scope || '').trim().toLowerCase();
  const physical = Boolean(input?.hasPublicAddress);
  const area = hasServiceArea(input?.serviceAreas);
  const online = Boolean(input?.isOnlineStore) || scope === 'online-store';
  if (online || (scope === 'national' && !physical)) {
    return { eligible: false, reason: 'not-eligible-online-only', checklist: ONLINE_CHECKLIST.slice() };
  }
  if (physical && (scope === 'local' || scope === 'regional' || scope === 'national')) {
    return { eligible: true, reason: 'public-address', checklist: [] };
  }
  if (area && (scope === 'local' || scope === 'regional')) {
    return { eligible: true, reason: 'service-area', checklist: [] };
  }
  return { eligible: false, reason: 'not-eligible-no-location', checklist: [] };
}

export function reviewLink(placeId) {
  if (typeof placeId !== 'string') return null;
  const id = placeId.trim();
  if (!id || id.length > MAX_TEXT) return null;
  for (let i = 0; i < id.length; i += 1) {
    const code = id.charCodeAt(i);
    const ok = isDigit(code) || isAsciiLetter(code) || code === 45 || code === 95;
    if (!ok) return null;
  }
  return `https://search.google.com/local/writereview?placeid=${encodeURIComponent(id)}`;
}
