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
  ['gatan', 'gate'],
  ['gaden', 'gate'],
  ['gata', 'gate'],
  ['gate', 'gate'],
  ['gade', 'gate'],
  ['gt', 'gate'],
  ['veien', 'vei'],
  ['vegen', 'vei'],
  ['vagen', 'vei'],
  ['vejen', 'vei'],
  ['vei', 'vei'],
  ['veg', 'vei'],
  ['vag', 'vei'],
  ['vej', 'vei'],
  ['vn', 'vei'],
  ['plassen', 'plass'],
  ['pladsen', 'plass'],
  ['plass', 'plass'],
  ['plads', 'plass'],
  ['pl', 'plass'],
];
// Keys whose value describes another entity than the page's own business.
const RELATED_KEYS = new Set([
  'about', 'item', 'itemListElement', 'itemReviewed', 'publisher', 'author', 'seller', 'member', 'review',
  'reviews', 'provider', 'brand', 'parentOrganization', 'subOrganization', 'employee', 'founder', 'sponsor',
  'funder', 'manufacturer', 'creator', 'contributor', 'editor', 'organizer', 'performer', 'offeredBy',
  'isPartOf', 'affiliation', 'memberOf', 'department', 'competitor', 'recipient', 'customer',
  'location', 'mentions', 'jobLocation', 'mainEntity', 'containedInPlace', 'containsPlace', 'subjectOf',
  'areaServed', 'serviceArea', 'hiringOrganization', 'worksFor', 'owns', 'knows', 'alumniOf', 'attendee',
  'participant', 'agent', 'sourceOrganization', 'copyrightHolder', 'producer', 'translator', 'citation',
  'hasPart', 'significantLink', 'makesOffer', 'offers', 'vendor', 'franchisor', 'branchOf', 'availableAtOrFrom',
]);
// Keys on a web page whose value may legitimately be the business the page is about.
const PAGE_ENTITY_KEYS = new Set(['mainEntity', 'about']);
// Keys whose full organization is still better than no listing at all.
const FALLBACK_KEYS = new Set(['publisher', 'provider']);
const COUNTRY_CODES_1 = new Set(['1', '7']);
const COUNTRY_CODES_2 = new Set([
  '20', '27', '30', '31', '32', '33', '34', '36', '39', '40', '41', '43', '44', '45', '46', '47', '48', '49',
  '51', '52', '53', '54', '55', '56', '57', '58', '60', '61', '62', '63', '64', '65', '66', '81', '82', '84',
  '86', '90', '91', '92', '93', '94', '95', '98',
]);
const COUNTRY_CODES_3 = new Set([
  '210', '211', '212', '213', '214', '215', '216', '218', '220', '221', '222', '223', '224', '225', '226', '227',
  '228', '229', '230', '231', '232', '233', '234', '235', '236', '237', '238', '239', '240', '241', '242', '243',
  '244', '245', '246', '247', '248', '249', '250', '251', '252', '253', '254', '255', '256', '257', '258', '260',
  '261', '262', '263', '264', '265', '266', '267', '268', '269', '290', '291', '297', '298', '299', '350', '351',
  '352', '353', '354', '355', '356', '357', '358', '359', '370', '371', '372', '373', '374', '375', '376', '377',
  '378', '379', '380', '381', '382', '383', '385', '386', '387', '389', '420', '421', '423', '500', '501', '502',
  '503', '504', '505', '506', '507', '508', '509', '590', '591', '592', '593', '594', '595', '596', '597', '598',
  '599', '670', '672', '673', '674', '675', '676', '677', '678', '679', '680', '681', '682', '683', '685', '686',
  '687', '688', '689', '690', '691', '692', '850', '852', '853', '855', '856', '880', '886', '960', '961', '962',
  '963', '964', '965', '966', '967', '968', '970', '971', '972', '973', '974', '975', '976', '977', '992', '993',
  '994', '995', '996', '998',
]);
const FLOOR_WORDS = new Set(['etasje', 'etg', 'floor']);
// Raw text beyond this length cannot reach the 200 folded characters, so it is never read.
const MAX_RAW = MAX_TEXT * 10;
// Padding is collapsed within this many characters. Text further out is not read.
const MAX_PAD_SCAN = 65536;
// A single i between a house number and a place name is the word "in", not a unit letter.
const CONNECTOR_LETTERS = new Set(['i']);
const LOCAL_BUSINESS_TYPES = new Set([
  'plumber', 'electrician', 'hvacbusiness', 'hairsalon', 'beautysalon', 'dentist', 'physician',
  'medicalclinic', 'hotel', 'bakery', 'florist', 'autorepair', 'legalservice', 'accountingservice',
  'generalcontractor', 'roofingcontractor', 'housepainter', 'locksmith', 'movingcompany',
  'realestateagent', 'professionalservice', 'foodestablishment', 'cafeorcoffeeshop', 'restaurant',
  'store', 'healthandbeautybusiness', 'homeandconstructionbusiness', 'localbusiness',
  'attorney', 'notary', 'travelagency', 'insuranceagency', 'barbershop', 'dayspa', 'nailsalon',
  'optician', 'pharmacy', 'veterinarycare', 'healthclub', 'barorpub', 'winery', 'library',
  'brewery', 'distillery', 'icecreamshop', 'fastfoodrestaurant', 'nightclub', 'physiotherapy',
  'hospital', 'medicalbusiness', 'autodealer', 'autobodyshop', 'gasstation', 'petstore',
  'drycleaningorlaundry', 'tattooparlor', 'gym', 'daycarecenter', 'childcare', 'financialservice',
  'bankorcreditunion', 'selfstorage', 'lodgingbusiness', 'bedandbreakfast', 'hostel', 'motel',
  'taxiservice',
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
  return code === 46 || code === 39 || code === 96 || code === 0x2019;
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

const FLOOR_NUMBER = /^\d{1,2}(?:st|nd|rd|th)?$/;
const FLOOR_GLUED = /^\d{1,2}(?:st|nd|rd|th)?(?:etasje|etg|floor)$/;

/** True when the last kept token is a house number (5, 12, 5b, or 5 followed by a unit letter). */
function endsWithHouseNumber(out) {
  const last = out[out.length - 1];
  if (last === undefined) return false;
  if (/^\d{1,4}[a-z]?$/.test(last)) return true;
  return last.length === 1 && isAsciiLetter(last.charCodeAt(0)) && out.length > 1 && /^\d{1,4}$/.test(out[out.length - 2]);
}

/**
 * Remove "2. etasje", "2 etg", "2nd floor" and "etasje 2" as whole phrases, but only when a house
 * number comes before them. "Storgata 12 etg" keeps its 12, and a bare etasje stays.
 */
function dropFloors(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const next = i + 1 < tokens.length ? tokens[i + 1] : '';
    if (endsWithHouseNumber(out)) {
      if (FLOOR_GLUED.test(token)) continue;
      if (FLOOR_NUMBER.test(token) && FLOOR_WORDS.has(next)) {
        i += 1;
        continue;
      }
      if (FLOOR_WORDS.has(token) && FLOOR_NUMBER.test(next)) {
        i += 1;
        continue;
      }
    }
    out.push(token);
  }
  return out;
}

/** Glue a street stem, and a unit letter, so "Stor gata 5" and "1 B" match the closed forms. */
function joinAddressTokens(tokens) {
  const parts = [];
  let prev = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const part = tokens[i];
    if (parts.length === 0) {
      parts.push(part);
      prev = part.charCodeAt(part.length - 1);
      continue;
    }
    const glueSuffix = STREET_STEMS.has(part) && isAsciiLetter(prev);
    const next = i + 1 < tokens.length ? tokens[i + 1] : '';
    const connector = CONNECTOR_LETTERS.has(part) && next !== '' && !isDigit(next.charCodeAt(0));
    const glueUnit = part.length === 1 && isAsciiLetter(part.charCodeAt(0)) && isDigit(prev) && !connector;
    parts.push(glueSuffix || glueUnit ? part : ` ${part}`);
    prev = part.charCodeAt(part.length - 1);
  }
  return parts.join('');
}

const SPACE_CLASS = '\\t-\\r \\u00a0\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
// Controls, format characters and the invisible fillers (Hangul fillers, braille blank).
const PAD_CONTROL = /[\u0000-\u0008\u000e-\u001f\u007f\p{Cf}\u115f\u1160\u3164\uffa0\u2800]+/gu;
const PAD_SPACE = new RegExp(`[${SPACE_CLASS}]+`, 'g');
// Any mark that does not directly follow a letter or digit (and so every mark after the first in a run).
const PAD_LOOSE_MARKS = /(?<![\p{L}\p{N}])\p{M}+/gu;
// Runs of punctuation and spaces mixed (". , . ,") collapse to one space.
const PAD_PUNCT_RUN = /[^\p{L}\p{N}\p{M}]{2,}/gu;

/** Only for input past the raw cap: padding of any kind must not push the real text out of the window. */
function stripPadding(text) {
  return text
    .replace(PAD_CONTROL, '')
    .replace(PAD_LOOSE_MARKS, '')
    .replace(PAD_SPACE, ' ')
    .replace(PAD_PUNCT_RUN, ' ')
    .replace(PAD_SPACE, ' ')
    .trimStart();
}

/** Input from outside may carry throwing getters or Proxies. A read that throws gives the closed answer. */
function failClosed(read, closed) {
  try {
    return read();
  } catch {
    return typeof closed === 'function' ? closed() : closed;
  }
}

function foldNapText(raw, street = false) {
  let full = asString(raw);
  if (full.length > MAX_RAW) {
    // Padding must not push the real text past the cap: drop control characters and collapse space runs first.
    full = stripPadding(full.slice(0, MAX_PAD_SCAN));
  }
  const text = full.length > MAX_RAW ? full.slice(0, MAX_RAW) : full;
  const tokens = [];
  let token = '';
  let kept = 0;
  let early = full.length > MAX_RAW;
  let done = false;

  const flush = () => {
    if (!token) return;
    let current = token;
    token = '';
    const part = current.length > MAX_TEXT + 16 ? current.slice(0, MAX_TEXT) : (street ? rewriteStreetToken(current) : current);
    tokens.push(part);
    kept += part.length + 1;
    if (kept >= MAX_TEXT) done = true;
  };

  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (!isSpace(code) && (isControl(code) || isMark(code))) {
      if (code === 0x030a && token.endsWith('a')) token = `${token.slice(0, -1)}aa`;
      continue;
    }
    if (isDropPunct(code)) continue;
    // A slash between two single letters (A/S) is dropped. Anywhere else it separates words (5/7, Hansen/Olsen).
    if (code === 47 && i > 0 && i < text.length - 1
      && isAsciiLetter(text.charCodeAt(i - 1)) && isAsciiLetter(text.charCodeAt(i + 1))
      && !(i > 1 && isAsciiLetter(text.charCodeAt(i - 2)))
      && !(i < text.length - 2 && isAsciiLetter(text.charCodeAt(i + 2)))) continue;
    const word = isSpace(code) ? null : wordPiece(text, i);
    if (!word) {
      flush();
      if (kept >= MAX_TEXT && i < text.length - 1) {
        early = true;
        break;
      }
      continue;
    }
    // A house number glued to a street name (Storgata5) starts a new word.
    if (street && token && isDigit(word.charCodeAt(0)) && isAsciiLetter(token.charCodeAt(token.length - 1))) {
      flush();
      if (done) {
        early = true;
        break;
      }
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
  let list = tokens;
  if (street) list = dropFloors(list);
  if (!early) {
    while (list.length > 0 && LEGAL_SUFFIXES.has(list[list.length - 1])) list.pop();
  }
  const joined = street ? joinAddressTokens(list) : list.join(' ');
  return joined.slice(0, MAX_TEXT);
}

export function normalizeName(raw) {
  return failClosed(() => foldNapText(raw), '');
}

export function normalizeAddress(raw) {
  return failClosed(() => foldNapText(raw, true), '');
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

/** Length of the country calling code at the start of the digits, or 0 when none is a real code. */
function countryCodeLength(d) {
  if (d.length < 1) return 0;
  if (COUNTRY_CODES_1.has(d[0])) return 1;
  if (d.length >= 2 && COUNTRY_CODES_2.has(d.slice(0, 2))) return 2;
  if (d.length >= 3 && COUNTRY_CODES_3.has(d.slice(0, 3))) return 3;
  return 0;
}

function finalizeDigits(digits, plus, defaultCountry) {
  if (!digits) return null;
  let international = plus;
  let d = digits;
  if (!plus && d.startsWith('00')) {
    // 00 is the international prefix only when a real country code and a plausible number follow.
    const rest = d.slice(2);
    const cc = countryCodeLength(rest);
    if (!cc || rest.length - cc < 6) return null;
    international = true;
    d = rest;
  }
  if (!d) return null;
  // (0) after the Swedish or Danish country code is a trunk prefix too.
  if (international && (d.startsWith('46') || d.startsWith('45')) && d[2] === '0') d = d.slice(0, 2) + d.slice(3);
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

// A number after one of these labels is a fax, an organization number, a box or an account, not a phone.
const NUMBER_SUFFIX = '(?:nr|no|num|number|nummer)';
// Closed forms only: a word that merely starts with one of these (Kontor, Orgel) is not a label.
const NON_PHONE_LABEL = new RegExp(
  `^(?:f|(?:tele)?(?:fax|faks)(?:${NUMBER_SUFFIX}|e|line)?|org|org(?:anisasjons)?${NUMBER_SUFFIX}|(?:postboks|bankgiro|konto|vipps)${NUMBER_SUFFIX}?)$`,
);

function isNonPhoneLabel(word) {
  return NON_PHONE_LABEL.test(word);
}

/**
 * Where to read on after a denied label. Separators and punctuation after the label are passed over.
 * A number that follows is the denied value and is skipped up to the next separator or the next word.
 * Another label (Fax/Tlf 22 00 00 01) is left to be read.
 */
function skipDeniedValue(text, from) {
  let i = from;
  for (let round = 0; round < 2; round += 1) {
    while (i < text.length) {
      const code = text.charCodeAt(i);
      if (isDigit(code) || code === 43 || isAsciiLetter(code)) break;
      i += 1;
    }
    // "Org nr", "Org.nr", "Konto nr": the second word is part of the label.
    if (i < text.length && isAsciiLetter(text.charCodeAt(i))) {
      const next = readAsciiWord(text, i);
      if (next.word === 'nr' || next.word === 'no' || next.word === 'nummer') i = next.next;
      else break;
    } else break;
  }
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (isDigit(code) || code === 43 || isAsciiLetter(code)) break;
    i += 1;
  }
  while (i < text.length) {
    if (i >= text.length || isAsciiLetter(text.charCodeAt(i))) return i;
    // Skip one number up to the next separator, or up to the next word.
    while (i < text.length) {
      const code = text.charCodeAt(i);
      if (isSplitChar(code) || code === 10 || code === 13) return i + 1;
      if (isAsciiLetter(code)) break;
      i += 1;
    }
    if (i >= text.length) return i;
    // "og" and "eller" join two numbers, so a number after them is part of the denied value.
    const word = readAsciiWord(text, i);
    if (word.word !== 'og' && word.word !== 'eller') return i;
    let j = word.next;
    while (j < text.length) {
      const code = text.charCodeAt(j);
      if (isDigit(code) || code === 43 || isAsciiLetter(code)) break;
      j += 1;
    }
    if (j >= text.length || isAsciiLetter(text.charCodeAt(j))) return j;
    i = j;
  }
  return i;
}

const PHONE_LABELS = new Set(['tlf', 'tel', 'telefon', 'phone', 'mobil', 'mob', 'mobile', 'telephone']);

/** True when the word that ends at index is followed by label punctuation (a period, colon or dash). */
function isLabelEnd(text, index) {
  const code = index < text.length ? text.charCodeAt(index) : 0;
  return code === 46 || code === 58 || code === 45 || code === 0x2013;
}

function readOnePhone(text, start, defaultCountry) {
  let i = start;
  while (i < text.length && (isSpace(text.charCodeAt(i)) || isSplitChar(text.charCodeAt(i)))) i += 1;
  if (i >= text.length) return { next: i, stop: true, digits: '' };

  let digits = '';
  let plus = false;
  let sawDigit = false;
  let labels = 0;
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
      if (!sawDigit && !plus && isNonPhoneLabel(word.word)) {
        const next = skipDeniedValue(text, word.next);
        return { next, stop: next >= text.length, digits: '', e164: null, denied: true };
      }
      if (!sawDigit && !plus && labels < 4 && (PHONE_LABELS.has(word.word) || isLabelEnd(text, word.next))) {
        // A leading label such as "Mobil:", "Phone:" or "Tlf. nr:" is not part of the number.
        labels += 1;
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

function collectPhones(raw, defaultCountry, info = null) {
  const text = asString(raw);
  if (!text) return [];
  const found = [];
  const chunks = [];
  let i = 0;
  let guard = 0;
  while (i < text.length && found.length < 4 && guard < 8) {
    guard += 1;
    const parsed = readOnePhone(text, i, defaultCountry);
    if (parsed.denied && info) info.denied = true;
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
  return failClosed(() => normalizePhoneValue(raw, defaultCountry), null);
}

function normalizePhoneValue(raw, defaultCountry) {
  const list = collectPhones(raw, defaultCountry);
  return list[0] || null;
}

function cleanField(value) {
  const text = fieldText(value);
  let out = '';
  let pendingSpace = false;
  for (let i = 0; i < text.length && out.length < MAX_TEXT; i += 1) {
    const code = text.charCodeAt(i);
    if (isControl(code) && !isSpace(code)) continue;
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
  let trimmed = item.trim();
  let end = trimmed.length;
  while (end > 0) {
    const code = trimmed.charCodeAt(end - 1);
    if (code !== 47 && code !== 35 && code !== 58) break;
    end -= 1;
  }
  trimmed = trimmed.slice(0, end);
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

function hasOnlineType(typeValue) {
  return eachType(typeValue, (name) => /^online/i.test(name));
}

function isLocalBusinessType(typeValue) {
  // An online-only store or business has no counter, whatever the other types say.
  if (hasOnlineType(typeValue)) return false;
  return eachType(typeValue, (name) => {
    if (LOCAL_BUSINESS_TYPES.has(name.toLowerCase())) return true;
    // FoodEstablishment and the other local-business families use these endings.
    return /(?:Business|Store|Restaurant|Establishment)$/i.test(name);
  });
}

function isPageType(typeValue) {
  return eachType(typeValue, (name) => /Page$/.test(name));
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

/**
 * `objects` is the array of parsed JSON-LD script blocks of one page (a single block object also works).
 * Each element is a top-level root. A block that is itself an array, or a node inside @graph, is not top-level.
 * A node that throws while it is read (getter, Proxy) is skipped with its subtree, so the rest still counts.
 */
export function extractNapFromJsonLd(objects) {
  const state = { n: 0, seen: new Set(), bestRank: 0, best: null };
  walkJsonLd(objects, 0, state, { graphRoot: false, aboutItem: false, pageEntity: false, fallback: false, top: true });
  return state.best;
}

function considerNap(node, state, flags) {
  const local = isLocalBusinessType(node['@type']);
  const org = !local && !hasOnlineType(node['@type']) && eachType(node['@type'], (name) => name.toLowerCase() === 'organization') && carriesPostalAddress(node);
  if (!local && !org) return;
  const nap = napFromNode(node);
  if (!nap.name && !nap.phone && !nap.street && !nap.postalCode && !nap.city) return;
  const address = Boolean(nap.street || nap.postalCode || nap.city);
  const phone = Boolean(nap.phone);
  let tier = 1;
  if (address && phone) tier = 3;
  else if (address || phone) tier = 2;
  // Where the node sits decides first: a graph root beats a node nested under a related entity.
  // Within the same place, a filled listing outranks a name.
  // A node under a related entity (an event location, a mention, a review subject) is another
  // business, so it is never the site's own listing. The exception is a full node directly under
  // the mainEntity or about of a web page: it beats a name-only root, but not a filled one.
  // A full organization under publisher and the like is used only when nothing else exists.
  let rank;
  if (flags.aboutItem) {
    if (flags.pageEntity) rank = tier === 3 ? 21.5 : 10 + tier;
    // A full Organization under publisher or provider (the Yoast shape) is the last resort.
    else if (flags.fallback && tier === 3) rank = 1;
    else return;
  } else if (flags.graphRoot) {
    rank = 20 + tier;
  } else {
    // A full top-level root outranks a full node under a web page's mainEntity. Any other nested node keeps the plain rank.
    rank = flags.top && tier === 3 ? 21.6 : 10 + tier;
  }
  if (rank > state.bestRank) {
    state.bestRank = rank;
    state.best = nap;
  }
}

function walkJsonLd(node, depth, state, flags) {
  try {
    walkJsonLdNode(node, depth, state, flags);
  } catch {
    // An unreadable node adds nothing.
  }
}

function walkJsonLdNode(node, depth, state, flags) {
  if (node == null || typeof node !== 'object') return;
  if (depth > 16 || state.n > 4000 || state.seen.has(node)) return;
  state.seen.add(node);
  state.n += 1;

  if (Array.isArray(node)) {
    const stop = Math.min(node.length, 4000);
    // Only the elements of a top-level array are top-level roots. Deeper arrays are not.
    const itemFlags = flags.top && depth > 0 ? { ...flags, top: false } : flags;
    for (let i = 0; i < stop; i += 1) walkJsonLd(node[i], depth + 1, state, itemFlags);
    return;
  }

  considerNap(node, state, flags);

  if (node['@graph'] && typeof node['@graph'] === 'object') {
    const graph = node['@graph'];
    // A graph inside a related entity stays demoted. Only a graph outside every such key has roots.
    const graphFlags = { graphRoot: !flags.aboutItem, aboutItem: flags.aboutItem, pageEntity: false, fallback: false, top: false };
    if (Array.isArray(graph)) {
      const stop = Math.min(graph.length, 4000);
      for (let i = 0; i < stop; i += 1) {
        walkJsonLd(graph[i], depth + 1, state, graphFlags);
      }
    } else {
      walkJsonLd(graph, depth + 1, state, graphFlags);
    }
  }
  const keys = Object.keys(node);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (key === '@graph' || key === '@context' || key === '@type') continue;
    const value = node[key];
    if (!value || typeof value !== 'object') continue;
    const aboutItem = flags.aboutItem || RELATED_KEYS.has(key);
    const pageEntity = !flags.aboutItem && PAGE_ENTITY_KEYS.has(key) && isPageType(node['@type']);
    const fallback = !flags.aboutItem && FALLBACK_KEYS.has(key);
    walkJsonLd(value, depth + 1, state, { graphRoot: false, aboutItem, pageEntity, fallback, top: false });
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
  const info = { denied: false };
  const list = collectPhones(value, 'NO', info);
  if (list.length) return list;
  // A fax, box or account number is not a phone, so the bare digits are not read as one either.
  if (info.denied) return [];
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
  const text = asString(raw).slice(0, 64);
  let compact = '';
  let lastSpace = false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (isSpace(code)) {
      lastSpace = compact.length > 0;
      continue;
    }
    if (isControl(code)) continue;
    if (lastSpace) {
      compact += ' ';
      lastSpace = false;
    }
    compact += text[i];
  }
  let upper = compact.toUpperCase();
  if (upper.startsWith('NO-')) upper = upper.slice(3);
  else if (upper.startsWith('NO')) upper = upper.slice(2);
  else if (upper.startsWith('N-')) upper = upper.slice(2);
  let digits = '';
  for (let i = 0; i < upper.length; i += 1) {
    const code = upper.charCodeAt(i);
    if (code === 32) continue;
    if (!isDigit(code)) {
      // A place name after a space ("0150 Oslo") is not part of the code.
      if (digits && upper.charCodeAt(i - 1) === 32) break;
      return '';
    }
    digits += upper[i];
  }
  if (!digits || digits.length > 4) return '';
  return digits.padStart(4, '0');
}

export function compareNap(sources) {
  return failClosed(() => compareNapRows(sources), () => ({
    status: 'insufficient',
    fields: { name: 'insufficient', phone: 'insufficient', address: 'insufficient', postalCode: 'insufficient' },
    mismatches: [],
  }));
}

function compareNapRows(sources) {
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
  return failClosed(() => localPackRules(input), () => ({ eligible: false, reason: 'not-eligible-no-location', checklist: [] }));
}

function localPackRules(input) {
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
  return failClosed(() => reviewLinkFor(placeId), null);
}

function reviewLinkFor(placeId) {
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
