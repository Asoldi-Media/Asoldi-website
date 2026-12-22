/**
 * Name, address and phone comparison for local listings.
 *
 * Pure: no I/O. Callers fetch a page themselves and pass JSON-LD objects in.
 * Text copied from a listing is stripped of control characters and capped at 200
 * characters. Folded comparison uses those 200 characters.
 * Without a bank source, the first source is the truth the others are compared to.
 */

const MAX_TEXT = 200;
const LEGAL_SUFFIXES = new Set(['as', 'asa', 'enk', 'ans', 'da', 'sa', 'nuf']);
const STREET_STEMS = new Set(['gate', 'vei', 'plass']);
const STREET_SUFFIXES = [
  ['gaten', 'gate'],
  ['gata', 'gate'],
  ['gate', 'gate'],
  ['gt', 'gate'],
  ['veien', 'vei'],
  ['vegen', 'vei'],
  ['vei', 'vei'],
  ['veg', 'vei'],
  ['vn', 'vei'],
  ['plass', 'plass'],
  ['pl', 'plass'],
];
const LOCAL_BUSINESS_TYPES = new Set([
  'plumber', 'electrician', 'hvacbusiness', 'hairsalon', 'beautysalon', 'dentist', 'physician',
  'medicalclinic', 'hotel', 'bakery', 'florist', 'autorepair', 'legalservice', 'accountingservice',
  'generalcontractor', 'roofingcontractor', 'housepainter', 'locksmith', 'movingcompany',
  'realestateagent', 'professionalservice', 'foodestablishment', 'cafeorcoffeeshop', 'restaurant',
  'store', 'healthandbeautybusiness', 'homeandconstructionbusiness', 'localbusiness',
]);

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

/** Street words share one stem so gata, gate and gt compare as the same word. */
function rewriteStreetToken(token) {
  for (let i = 0; i < STREET_SUFFIXES.length; i += 1) {
    const suffix = STREET_SUFFIXES[i][0];
    const stem = STREET_SUFFIXES[i][1];
    if (token === suffix) return stem;
    if (token.length > suffix.length && token.endsWith(suffix)) {
      const before = token.charCodeAt(token.length - suffix.length - 1);
      if (isAsciiLetter(before)) return token.slice(0, -suffix.length) + stem;
    }
  }
  return token;
}

function stripFloor(token) {
  if (token === 'etg') return '';
  if (token.endsWith('etg') && token.length > 3 && isDigit(token.charCodeAt(token.length - 4))) {
    return token.slice(0, -3);
  }
  return token;
}

/** Glue a street stem, and a unit letter, so "Stor gata 5" and "1 B" match the closed forms. */
function joinAddressTokens(tokens) {
  let out = '';
  for (let i = 0; i < tokens.length; i += 1) {
    const part = tokens[i];
    if (!out) {
      out = part;
      continue;
    }
    const prev = out.charCodeAt(out.length - 1);
    const glueSuffix = STREET_STEMS.has(part) && isAsciiLetter(prev);
    const glueUnit = part.length === 1 && isAsciiLetter(part.charCodeAt(0)) && isDigit(prev);
    out += glueSuffix || glueUnit ? part : ` ${part}`;
  }
  return out;
}

function foldNapText(raw, street = false) {
  const text = asString(raw);
  const tokens = [];
  let token = '';
  let kept = 0;
  let early = false;

  const flush = () => {
    if (!token) return;
    let current = token;
    token = '';
    if (street) {
      current = stripFloor(current);
      if (!current) return;
    }
    const part = current.length > MAX_TEXT + 16 ? current.slice(0, MAX_TEXT) : (street ? rewriteStreetToken(current) : current);
    tokens.push(part);
    kept += part.length + 1;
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
    if (token.length < MAX_TEXT + 16) {
      token += word;
      // ø is written o, so the two-letter spelling oe has to fold the same way.
      if (token.endsWith('oe')) token = `${token.slice(0, -2)}o`;
    } else {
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
  const joined = street ? joinAddressTokens(tokens) : tokens.join(' ');
  return joined.slice(0, MAX_TEXT);
}

export function normalizeName(raw) {
  return foldNapText(raw);
}

export function normalizeAddress(raw) {
  return foldNapText(raw, true);
}

function isCountingSequence(national) {
  if (national.length !== 8) return false;
  const step = national.charCodeAt(1) - national.charCodeAt(0);
  if (step !== 1 && step !== -1) return false;
  for (let i = 2; i < 8; i += 1) {
    if (national.charCodeAt(i) - national.charCodeAt(i - 1) !== step) return false;
  }
  return true;
}

function norwegianNational(rest) {
  let national = rest;
  // (0) after the country code is a trunk prefix, not part of the subscriber number.
  if (national.startsWith('0') && national.length === 9) national = national.slice(1);
  if (!/^[1-9]\d{7}$/.test(national) || isCountingSequence(national)) return null;
  return national;
}

function finalizeDigits(digits, plus, defaultCountry) {
  if (!digits) return null;
  let international = plus;
  let d = digits;
  if (!plus && d.startsWith('00')) {
    international = true;
    d = d.slice(2);
  }
  if (!d) return null;
  if (international && d.startsWith('47')) {
    const national = norwegianNational(d.slice(2));
    return national ? `+47${national}` : null;
  }
  // "47 22..." without a plus is still the Norwegian country code plus eight digits.
  if (!international && d.startsWith('47') && d.length !== 8) {
    const national = norwegianNational(d.slice(2));
    if (national) return `+47${national}`;
  }
  if (international) {
    if (isCountingSequence(d)) return null;
    return /^[1-9]\d{7,14}$/.test(d) ? `+${d}` : null;
  }
  const country = String(defaultCountry || '').trim().toUpperCase();
  if ((country === 'NO' || country === '47') && /^[1-9]\d{7}$/.test(d) && !isCountingSequence(d)) return `+47${d}`;
  return null;
}

function isSplitChar(code) {
  return code === 44 || code === 47 || code === 59 || code === 124;
}

function readAsciiWord(text, i) {
  const limit = Math.min(text.length, i + 24);
  let j = i;
  let word = '';
  while (j < limit) {
    const code = text.charCodeAt(j);
    if (!isAsciiLetter(code)) break;
    word += text[j].toLowerCase();
    j += 1;
  }
  if (j === limit && j < text.length && isAsciiLetter(text.charCodeAt(j))) {
    return { word: '', next: j, tooLong: true };
  }
  return { word, next: j, tooLong: false };
}

function readOnePhone(text, start, defaultCountry) {
  let i = start;
  while (i < text.length && (isSpace(text.charCodeAt(i)) || isSplitChar(text.charCodeAt(i)))) i += 1;
  if (i >= text.length) return { next: i, stop: true, digits: '' };

  let digits = '';
  let plus = false;
  let sawDigit = false;
  for (; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (isControl(code) || isSpace(code)) continue;
    if (isSplitChar(code)) {
      if (!sawDigit && !plus) continue;
      return { next: i + 1, stop: false, digits, e164: finalizeDigits(digits, plus, defaultCountry) };
    }
    if (isDigit(code)) {
      sawDigit = true;
      digits += text[i];
      // 00 plus 15 digits is the longest plausible form. One more digit cannot be a phone.
      if (digits.length > 17) return { next: i, stop: true, digits: '', e164: null };
      continue;
    }
    if (code === 43) {
      if (plus || digits.length > 0) return { next: i, stop: true, digits: '', e164: null };
      plus = true;
      continue;
    }
    if (code === 39 || code === 40 || code === 41 || code === 45 || code === 46 || code === 58 || code === 96
      || code === 0x2013 || code === 0x2014 || code === 0x2019 || code === 0x2212) {
      continue;
    }
    if (isAsciiLetter(code)) {
      const word = readAsciiWord(text, i);
      if (word.tooLong) {
        if (!sawDigit && !plus) return { next: i, stop: true, digits: '', e164: null };
        return { next: i, stop: true, digits, e164: finalizeDigits(digits, plus, defaultCountry) };
      }
      if (!sawDigit && !plus && (word.word === 'tlf' || word.word === 'tel' || word.word === 'telefon')) {
        i = word.next - 1;
        continue;
      }
      if ((word.word === 'ext' || word.word === 'ekst') && (sawDigit || plus)) {
        return { next: text.length, stop: true, digits, e164: finalizeDigits(digits, plus, defaultCountry) };
      }
      if (!sawDigit && !plus) return { next: word.next, stop: true, digits: '', e164: null };
      const stop = word.word !== 'og' && word.word !== 'eller';
      return { next: word.next, stop, digits, e164: finalizeDigits(digits, plus, defaultCountry) };
    }
    if (!sawDigit && !plus) return { next: i, stop: true, digits: '', e164: null };
    return { next: i, stop: true, digits, e164: finalizeDigits(digits, plus, defaultCountry) };
  }
  return { next: i, stop: true, digits, e164: finalizeDigits(digits, plus, defaultCountry) };
}

function collectPhones(raw, defaultCountry) {
  const text = asString(raw);
  if (!text) return [];
  const found = [];
  const chunks = [];
  let i = 0;
  let guard = 0;
  while (i < text.length && found.length < 4 && guard < 8) {
    guard += 1;
    const parsed = readOnePhone(text, i, defaultCountry);
    if (parsed.e164) found.push(parsed.e164);
    else if (parsed.digits) chunks.push(parsed.digits);
    if (parsed.stop || parsed.next <= i) break;
    i = parsed.next;
  }
  if (found.length === 0 && chunks.length > 1) {
    const joined = finalizeDigits(chunks.join(''), false, defaultCountry);
    if (joined) return [joined];
  }
  return found;
}

export function normalizePhoneE164(raw, defaultCountry = 'NO') {
  const list = collectPhones(raw, defaultCountry);
  return list[0] || null;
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

function typeName(item) {
  if (typeof item !== 'string') return '';
  const trimmed = item.trim().replace(/[/#:]+$/, '');
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('#'), trimmed.lastIndexOf(':'));
  return cut >= 0 ? trimmed.slice(cut + 1) : trimmed;
}

function eachType(typeValue, visit) {
  const list = Array.isArray(typeValue) ? typeValue : [typeValue];
  for (let i = 0; i < list.length; i += 1) {
    const name = typeName(list[i]);
    if (name && visit(name)) return true;
  }
  return false;
}

function isLocalBusinessType(typeValue) {
  return eachType(typeValue, (name) => {
    if (LOCAL_BUSINESS_TYPES.has(name.toLowerCase())) return true;
    // FoodEstablishment and the other local-business families use these endings.
    return /(?:Business|Store|Restaurant|Establishment)$/i.test(name);
  });
}

function carriesPostalAddress(node) {
  const address = node?.address;
  if (!address || typeof address !== 'object') return false;
  const items = Array.isArray(address) ? address : [address];
  const stop = Math.min(items.length, 8);
  for (let i = 0; i < stop; i += 1) {
    const item = items[i];
    if (!item || typeof item !== 'object') continue;
    if (eachType(item['@type'], (name) => name.toLowerCase() === 'postaladdress')) return true;
    if (item.streetAddress || item.postalCode || item.addressLocality) return true;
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
  const state = { n: 0, seen: new Set(), bestRank: 0, best: null };
  walkJsonLd(objects, 0, state, { graphRoot: false, aboutItem: false });
  return state.best;
}

function considerNap(node, state, flags) {
  const local = isLocalBusinessType(node['@type']);
  const org = !local && eachType(node['@type'], (name) => name.toLowerCase() === 'organization') && carriesPostalAddress(node);
  if (!local && !org) return;
  const nap = napFromNode(node);
  if (!nap.name && !nap.phone && !nap.street && !nap.postalCode && !nap.city) return;
  const address = Boolean(nap.street || nap.postalCode || nap.city);
  const phone = Boolean(nap.phone);
  let tier = 1;
  if (address && phone) tier = 3;
  else if (address || phone) tier = 2;
  // A filled listing outranks a name. A graph root outranks an about or item list.
  let place = 1;
  if (flags.graphRoot) place = 2;
  else if (flags.aboutItem) place = 0;
  const rank = tier * 10 + place;
  if (rank > state.bestRank) {
    state.bestRank = rank;
    state.best = nap;
  }
}

function walkJsonLd(node, depth, state, flags) {
  if (node == null || typeof node !== 'object') return;
  if (depth > 16 || state.n > 4000 || state.seen.has(node)) return;
  state.seen.add(node);
  state.n += 1;

  if (Array.isArray(node)) {
    const stop = Math.min(node.length, 4000);
    for (let i = 0; i < stop; i += 1) walkJsonLd(node[i], depth + 1, state, flags);
    return;
  }

  considerNap(node, state, flags);

  if (node['@graph'] && typeof node['@graph'] === 'object') {
    const graph = node['@graph'];
    if (Array.isArray(graph)) {
      const stop = Math.min(graph.length, 4000);
      for (let i = 0; i < stop; i += 1) {
        walkJsonLd(graph[i], depth + 1, state, { graphRoot: true, aboutItem: false });
      }
    } else {
      walkJsonLd(graph, depth + 1, state, { graphRoot: true, aboutItem: false });
    }
  }
  const keys = Object.keys(node);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (key === '@graph' || key === '@context' || key === '@type') continue;
    const value = node[key];
    if (!value || typeof value !== 'object') continue;
    const aboutItem = flags.aboutItem || key === 'about' || key === 'item' || key === 'itemListElement';
    walkJsonLd(value, depth + 1, state, { graphRoot: false, aboutItem });
  }
}

function digitRun(value) {
  const text = asString(value);
  let digits = '';
  for (let i = 0; i < text.length && digits.length < MAX_TEXT; i += 1) {
    const code = text.charCodeAt(i);
    if (isDigit(code)) digits += text[i];
  }
  return digits;
}

function phoneViews(value) {
  const list = collectPhones(value, 'NO');
  if (list.length) return list;
  const digits = digitRun(value);
  if (!digits) return [];
  const national = digits.startsWith('47') && (digits.length === 10 || digits.length === 11)
    ? digits.slice(2).replace(/^0/, '')
    : digits;
  if (isCountingSequence(national) || isCountingSequence(digits)) return [];
  return [digits];
}

function phoneComparable(value) {
  const views = phoneViews(value);
  return views[0] || '';
}

/** Norwegian numbers match on the last 8 subscriber digits, whichever spelling carried the country code. */
function national8(value) {
  let digits = '';
  for (let i = 0; i < value.length && digits.length < 16; i += 1) {
    const code = value.charCodeAt(i);
    if (isDigit(code)) digits += value[i];
  }
  if (digits.startsWith('47') && digits.length === 10) digits = digits.slice(2);
  else if (digits.startsWith('470') && digits.length === 11) digits = digits.slice(3);
  if (digits.length !== 8 || !/^[1-9]\d{7}$/.test(digits) || isCountingSequence(digits)) return '';
  return digits;
}

function phoneMatches(left, right) {
  const a = phoneViews(left);
  const b = phoneViews(right);
  for (let i = 0; i < a.length; i += 1) {
    for (let j = 0; j < b.length; j += 1) {
      if (a[i] === b[j]) return true;
      const na = national8(a[i]);
      const nb = national8(b[j]);
      if (na && nb && na === nb) return true;
    }
  }
  return false;
}

function addressComparable(row) {
  const parts = [row?.street, row?.city];
  let joined = '';
  for (const part of parts) {
    const text = asString(part).trim();
    if (!text) continue;
    joined = joined ? `${joined} ${text}` : text;
  }
  return normalizeAddress(joined);
}

/** N-, NO- and NO are country marks. A number shorter than four digits is padded, and only four digits count. */
function normalizePostalCode(raw) {
  const text = asString(raw);
  let compact = '';
  for (let i = 0; i < text.length && compact.length < 16; i += 1) {
    const code = text.charCodeAt(i);
    if (isControl(code) || isSpace(code)) continue;
    compact += text[i];
  }
  let upper = compact.toUpperCase();
  if (upper.startsWith('NO-')) upper = upper.slice(3);
  else if (upper.startsWith('NO')) upper = upper.slice(2);
  else if (upper.startsWith('N-')) upper = upper.slice(2);
  if (!upper) return '';
  let digits = '';
  for (let i = 0; i < upper.length; i += 1) {
    const code = upper.charCodeAt(i);
    if (!isDigit(code)) return '';
    digits += upper[i];
  }
  if (!digits || digits.length > 4) return '';
  return digits.padStart(4, '0');
}

export function compareNap(sources) {
  const list = Array.isArray(sources) ? sources.filter((row) => row && typeof row === 'object') : [];
  const blank = { name: 'insufficient', phone: 'insufficient', address: 'insufficient', postalCode: 'insufficient' };
  if (list.length < 2) return { status: 'insufficient', fields: blank, mismatches: [] };
  // Without a bank source, the first source is the truth.
  let truthIndex = list.findIndex((row) => row.source === 'bank');
  if (truthIndex < 0) truthIndex = 0;
  const truth = list[truthIndex];
  const expected = {
    name: normalizeName(truth.name),
    phone: phoneComparable(truth.phone),
    address: addressComparable(truth),
    postalCode: normalizePostalCode(truth.postalCode),
  };
  const missing = {
    name: !expected.name,
    phone: phoneViews(truth.phone).length === 0,
    address: !expected.address,
    postalCode: !expected.postalCode,
  };
  const fields = {
    name: missing.name ? 'insufficient' : 'consistent',
    phone: missing.phone ? 'insufficient' : 'consistent',
    address: missing.address ? 'insufficient' : 'consistent',
    postalCode: missing.postalCode ? 'insufficient' : 'consistent',
  };
  const mismatches = [];
  for (let i = 0; i < list.length; i += 1) {
    if (i === truthIndex) continue;
    const row = list[i];
    const found = {
      name: normalizeName(row.name),
      phone: phoneComparable(row.phone),
      address: addressComparable(row),
      postalCode: normalizePostalCode(row.postalCode),
    };
    const source = cleanField(row.source);
    if (!missing.name && expected.name !== found.name) {
      fields.name = 'inconsistent';
      mismatches.push({ field: 'name', source, expected: expected.name, found: found.name });
    }
    if (!missing.phone && !phoneMatches(truth.phone, row.phone)) {
      fields.phone = 'inconsistent';
      mismatches.push({ field: 'phone', source, expected: expected.phone, found: found.phone });
    }
    if (!missing.address && expected.address !== found.address) {
      fields.address = 'inconsistent';
      mismatches.push({ field: 'address', source, expected: expected.address, found: found.address });
    }
    if (!missing.postalCode && expected.postalCode !== found.postalCode) {
      fields.postalCode = 'inconsistent';
      mismatches.push({ field: 'postalCode', source, expected: expected.postalCode, found: found.postalCode });
    }
  }
  let status = 'consistent';
  if (mismatches.length) status = 'inconsistent';
  else if (missing.name || missing.phone || missing.address || missing.postalCode) status = 'insufficient';
  return { status, fields, mismatches };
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
  const known = scope === 'local' || scope === 'regional' || scope === 'national' || scope === 'online-store';
  const online = Boolean(input?.isOnlineStore) || scope === 'online-store';
  // A shop with a public counter stays eligible when it also sells online, and when the scope was never set.
  if (physical && (scope === 'local' || scope === 'regional' || !known)) {
    return { eligible: true, reason: 'public-address', checklist: [] };
  }
  if (online || (scope === 'national' && !physical)) {
    return { eligible: false, reason: 'not-eligible-online-only', checklist: ONLINE_CHECKLIST.slice() };
  }
  if (physical && scope === 'national') {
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
