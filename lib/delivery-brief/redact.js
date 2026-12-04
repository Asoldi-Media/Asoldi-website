/**
 * Keeps client-internal data out of the free text the delivery brief carries (owner's hard rule):
 * known person names become role words, and call numbers become "[nummer]". Pure, no I/O.
 *
 * Names: full names (two or more parts) are replaced case-insensitively, also with a genitive
 * suffix. A single name part is replaced only when it is written Capitalised as in the name, has at
 * least 3 letters, is not a common word (STOP_WORDS), is not joined to an email, URL, handle or file
 * name (@ . / : _ -), and is not a word of the client's brand name, legal name or domain. A part
 * that belongs to people on two sides (a client-side name and a staff name) becomes "personen".
 * Precision comes before recall here, because the brief is also the Maker's build instruction.
 */

export const ROLE_WORDS = Object.freeze({
  client: ['kunden', 'kundens'],
  sales: ['selgeren', 'selgerens'],
  developer: ['utvikleren', 'utviklerens'],
  ambiguous: ['personen', 'personens'],
});
const ALL_ROLE_WORDS = new Set(Object.values(ROLE_WORDS).flat());
export const NUMBER_WORD = '[nummer]';

// Common Norwegian and English words that are also first names or surnames, plus weekdays and months.
const STOP_WORDS = new Set([
  'per', 'dag', 'hans', 'liv', 'sol', 'tone', 'strand', 'berg', 'vik', 'lund', 'mai', 'even', 'rune', 'bjørn',
  'ulv', 'ørn', 'falk', 'hauk', 'vår', 'siv', 'storm', 'stig', 'ask', 'lin', 'eik', 'kristen', 'fred', 'glad',
  'lie', 'bakke', 'dal', 'nes', 'hagen', 'sand', 'lien', 'haug', 'haugen', 'strøm', 'foss', 'eng', 'rød',
  'holm', 'skog', 'stein', 'kvist', 'nord', 'myr', 'vang', 'frost', 'vinter', 'sommer', 'høst', 'bjørk',
  'lind', 'rose', 'iris', 'mark', 'fjell', 'elv', 'dalen', 'bakken', 'berget', 'skogen', 'viken', 'lunden',
  'stranden', 'sanden', 'borg', 'heim', 'hage', 'bekk', 'fjord', 'jo', 'bo',
  'will', 'may', 'june', 'bill', 'grace', 'faith', 'hope', 'joy', 'dawn', 'summer', 'winter', 'ray', 'rob',
  'sue', 'art', 'pat', 'jack', 'frank', 'earl', 'baker', 'cook', 'smith', 'miller', 'king', 'young', 'white',
  'brown', 'green', 'black', 'long', 'page', 'hill', 'wood', 'stone',
  'mandag', 'tirsdag', 'onsdag', 'torsdag', 'fredag', 'lørdag', 'søndag',
  'januar', 'februar', 'mars', 'april', 'juni', 'juli', 'august', 'september', 'oktober', 'november', 'desember',
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
  'january', 'february', 'march', 'july', 'october', 'december',
]);

const JOINERS_BEFORE = new Set(['@', '.', '/', ':', '_', '-']);
const JOINERS_AFTER_ALWAYS = new Set(['@', '_']);
const JOINERS_AFTER_IF_WORD = new Set(['.', '/', ':', '-']);
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
const LEGAL_SUFFIX = /\s+(as|asa|ans|da|enk|sa|ba|nuf|ltd|inc|gmbh|ab)\.?$/i;
const GENITIVE = "(?:'s|’s|s|'|’)?";
// A phone-like run: digits joined by spaces, dots, hyphens and parentheses, with an optional leading +.
const PHONE_RUN_RE = /\+?\(?\d(?:[\d \t .()\-]*\d)?/g;

/** Last 8 digits after a leading 0047 or 47 is dropped, when the rest still has 8 digits. */
export function phoneDigitsKey(value) {
  let digits = String(value ?? '').replace(/\D/g, '');
  if (digits.startsWith('0047') && digits.length - 4 >= 8) digits = digits.slice(4);
  else if (digits.startsWith('47') && digits.length - 2 >= 8) digits = digits.slice(2);
  return digits.length >= 8 ? digits.slice(-8) : '';
}

function nfc(value) {
  return String(value ?? '').normalize('NFC');
}

function escape(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function capitalised(part) {
  return part ? part.charAt(0).toLocaleUpperCase('nb') + part.slice(1) : part;
}

function sideOf(role) {
  if (role === 'sales') return 'sales';
  if (role === 'developer' || role === 'admin') return 'developer';
  return 'client';
}

/** Lowercase words of the brand name, legal name and domain; single name parts equal to them stay. */
export function brandWordsOf(values) {
  const out = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    for (const word of nfc(value).toLowerCase().match(/[\p{L}\p{N}]+/gu) || []) out.add(word);
  }
  return out;
}

/** Brand and legal names, with and without a company-form suffix ("Hansen Rør AS" and "Hansen Rør"). */
function brandPhrases(values) {
  const out = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    const clean = nfc(value).replace(/\s+/g, ' ').trim();
    if (clean.split(' ').length < 2) continue;
    out.add(clean);
    const bare = clean.replace(LEGAL_SUFFIX, '').trim();
    if (bare.split(' ').length >= 2) out.add(bare);
  }
  return [...out].sort((a, b) => b.length - a.length);
}

function joinedBefore(value, index) {
  if (index <= 0) return false;
  return JOINERS_BEFORE.has(value[index - 1]);
}

function joinedAfter(value, end) {
  if (end >= value.length) return false;
  const next = value[end];
  if (JOINERS_AFTER_ALWAYS.has(next)) return true;
  if (JOINERS_AFTER_IF_WORD.has(next)) return end + 1 < value.length && LETTER_OR_DIGIT.test(value[end + 1]);
  return false;
}

/**
 * The replacement rules for a list of known names ({ name, role }), the brand/legal names and domain
 * (single parts equal to their words are kept), and the phone block keys ('*' = every number).
 */
export function buildRedactor({ names: known = [], brandValues = [], phoneBlockKeys = [] } = {}) {
  const brandWords = brandWordsOf(brandValues);
  const phrases = brandPhrases(brandValues);
  const fulls = new Map(); // lowercase full name -> side
  const parts = new Map(); // exact Capitalised part -> side or 'ambiguous'
  const addPart = (part, side) => {
    const clean = capitalised(part);
    if ([...clean].length < 3) return;
    const lower = clean.toLowerCase();
    if (STOP_WORDS.has(lower) || brandWords.has(lower) || ALL_ROLE_WORDS.has(lower)) return;
    if (!/^[\p{L}][\p{L}'’]*(?:-[\p{L}][\p{L}'’]*)*$/u.test(clean)) return;
    const had = parts.get(clean);
    parts.set(clean, had && had !== side ? 'ambiguous' : side);
  };
  for (const entry of Array.isArray(known) ? known : []) {
    const name = nfc(entry?.name).replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!name) continue;
    const side = sideOf(entry?.role);
    const words = name.split(' ').filter(Boolean);
    if (words.length >= 2) {
      const key = name.toLowerCase();
      const had = fulls.get(key);
      fulls.set(key, had && had !== side ? 'ambiguous' : side);
    }
    for (const word of words) {
      addPart(word, side);
      if (word.includes('-')) for (const piece of word.split('-')) addPart(piece, side);
    }
  }
  const fullRules = [...fulls.entries()].sort((a, b) => b[0].length - a[0].length).map(([name, side]) => ({
    re: new RegExp(`(?<![\\p{L}\\p{N}])${name.split(' ').map(escape).join('\\s+')}(${GENITIVE})(?![\\p{L}\\p{N}])`, 'giu'),
    side,
  }));
  // A part is matched as written in the name (Capitalised) and in capitals ("KARI"), never in lower case.
  const partRules = [...parts.entries()].sort((a, b) => b[0].length - a[0].length).flatMap(([part, side]) => {
    const forms = [...new Set([part, part.toLocaleUpperCase('nb')])];
    return forms.map((form) => ({
      re: new RegExp(`(?<![\\p{L}\\p{N}])${escape(form)}(${form === part ? GENITIVE : "(?:'S|’S|S|'|’)?"})(?![\\p{L}\\p{N}])`, 'gu'),
      side,
    }));
  });
  const blockAll = Array.isArray(phoneBlockKeys) && phoneBlockKeys.includes('*');
  const blocked = new Set((Array.isArray(phoneBlockKeys) ? phoneBlockKeys : []).filter((key) => /^\d{8}$/.test(key)));

  const wordFor = (side, genitive) => (ROLE_WORDS[side] || ROLE_WORDS.client)[genitive ? 1 : 0];

  function applyRule(value, rule) {
    return value.replace(rule.re, (match, suffix, offset, whole) => {
      if (joinedBefore(whole, offset) || joinedAfter(whole, offset + match.length)) return match;
      return wordFor(rule.side, Boolean(suffix));
    });
  }

  /** Replaces known names. Brand and legal names written in full are kept as they are. */
  function replaceNames(value, { fullOnly = false } = {}) {
    let out = nfc(value);
    if (!fullRules.length && !partRules.length) return out;
    const kept = [];
    for (const phrase of phrases) {
      out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${phrase.split(' ').map(escape).join('\\s+')}(?![\\p{L}\\p{N}])`, 'giu'), (match) => {
        kept.push(match);
        return `\u0000${kept.length - 1}\u0000`;
      });
    }
    for (const rule of fullRules) out = applyRule(out, rule);
    if (!fullOnly) for (const rule of partRules) out = applyRule(out, rule);
    return out.replace(/\u0000(\d+)\u0000/g, (_, index) => kept[Number(index)]);
  }

  const runBlocked = (run) => phoneRunBlocked(run, blocked, blockAll);

  /** Replaces blocked numbers in free text with "[nummer]". */
  function numbers(value) {
    const out = nfc(value);
    if (!blockAll && !blocked.size) return out;
    return out.replace(PHONE_RUN_RE, (run) => (runBlocked(run) ? NUMBER_WORD : run));
  }

  return {
    names: replaceNames,
    numbers,
    text: (value, options) => numbers(replaceNames(value, options)),
    hasNames: fullRules.length + partRules.length > 0,
  };
}

// Dates and opening-hour ranges are not phone numbers, also when every number is blocked.
const DATE_OR_TIME_RE = /^(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[./]\d{1,2}[./]\d{2,4}|\d{1,2}[.:]\d{2}\s*-\s*\d{1,2}[.:]\d{2})$/;

function phoneRunBlocked(run, blocked, blockAll) {
  const digits = run.replace(/\D/g, '');
  if (digits.length < 8) return false;
  if (blockAll && !DATE_OR_TIME_RE.test(run.trim())) return true;
  const key = phoneDigitsKey(run);
  if (key && blocked.has(key)) return true;
  for (const one of blocked) if (digits.includes(one)) return true;
  return false;
}

/**
 * True when a fact value holds a blocked number: any phone-like run whose 8-digit key is blocked,
 * a blocked key inside the value's full digit string, or (with '*') any run of 8 or more digits.
 * "000 00 123 eller 22 00 00 00" and "000 00 123 (mobil 2)" are blocked when 00000123 is.
 */
export function phoneValueBlocked(value, keys) {
  const list = Array.isArray(keys) ? keys : [];
  const blockAll = list.includes('*');
  const blocked = new Set(list.filter((key) => /^\d{8}$/.test(key)));
  if (!blockAll && !blocked.size) return false;
  const raw = String(value ?? '');
  if (phoneRuns(raw).some((run) => phoneRunBlocked(run, blocked, blockAll))) return true;
  const whole = raw.replace(/\D/g, '');
  for (const one of blocked) if (whole.includes(one)) return true;
  return false;
}

/** Removes the role words this module writes, so a route is never made from a replaced name. */
export function withoutRoleWords(value) {
  return nfc(value).split(/(\s+)/).filter((word) => !ALL_ROLE_WORDS.has(word.toLowerCase().replace(/[^\p{L}]/gu, ''))).join('').replace(/\s+/g, ' ').trim();
}

/** Each phone-like digit run of a value. */
export function phoneRuns(value) {
  return String(value ?? '').match(PHONE_RUN_RE) || [];
}
