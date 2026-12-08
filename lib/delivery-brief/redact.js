/**
 * Keeps client-internal data out of the free text the delivery brief carries (owner's hard rule):
 * known person names become role words, and call numbers become "[nummer]". Pure, no I/O.
 *
 * Names: full names (two or more parts, and first + last of a longer name) are replaced
 * case- and accent-insensitively, with any spacing and a dash between letters read as a space
 * (createFullNameReplacer, shared with the backstop), also with a genitive suffix and also when joined
 * to / - . and the like. A single
 * name part is replaced only when it is written Capitalised as in the name (or in capitals), has at
 * least 3 letters, is not a common word (STOP_WORDS) or a lower-case particle (van, der, ...), is not
 * joined to an email, URL, handle or file name (@ . / : _ -), is not a word of the client's brand name,
 * legal name or domain, and is not part of a street name ("Karl Johans gate"). A part that belongs to
 * people on two sides (a client-side name and a staff name) becomes "personen". Repeated role words
 * are merged ("kunden kunden" -> "kunden").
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

// Common Norwegian and English words that are also first names or surnames (or name particles), plus
// weekdays, months and frequent short words. A single name part in this list is never replaced alone.
const STOP_WORDS = new Set([
  // Norwegian words that are also first names or surnames
  'per', 'dag', 'hans', 'liv', 'sol', 'tone', 'strand', 'berg', 'vik', 'lund', 'mai', 'even',
  'ulv', 'ørn', 'falk', 'hauk', 'vår', 'storm', 'stig', 'ask', 'lin', 'eik', 'kristen', 'fred', 'glad',
  'lie', 'bakke', 'dal', 'nes', 'hagen', 'sand', 'lien', 'haug', 'haugen', 'strøm', 'foss', 'eng', 'rød',
  'holm', 'skog', 'stein', 'kvist', 'nord', 'myr', 'vang', 'frost', 'vinter', 'sommer', 'høst', 'bjørk',
  'lind', 'rose', 'iris', 'mark', 'fjell', 'elv', 'dalen', 'bakken', 'berget', 'skogen', 'viken', 'lunden',
  'stranden', 'sanden', 'borg', 'heim', 'hage', 'bekk', 'fjord', 'jo', 'bo',
  'tom', 'max', 'live', 'lykke', 'saga', 'lerke', 'erle', 'svale', 'due', 'brede', 'odd', 'selje',
  'rogn', 'lyng', 'engen', 'moen', 'vold', 'stang', 'krok', 'sletten', 'tangen', 'brun', 'hammer', 'fisker',
  'lunde', 'vest', 'gran', 'furu', 'alm', 'hegg', 'ære', 'sær', 'unn', 'ro', 'rask', 'kvikk',
  // name particles
  'van', 'der', 'den', 'del', 'von', 'de', 'la', 'le', 'du', 'di', 'da', 'ten', 'ter', 'af', 'av', 'zu',
  // frequent short Norwegian words (harmless here, they keep the list safe for unusual names)
  'vil', 'kan', 'ser', 'mer', 'sier', 'har', 'var', 'skal', 'med', 'for', 'til', 'som', 'men', 'hun', 'han',
  'det', 'her', 'nye', 'hver', 'alle', 'mange', 'noen', 'ikke', 'også', 'bare', 'når', 'hvor', 'eller',
  'store', 'lille', 'gode', 'beste', 'ny', 'nå', 'god',
  // English
  'will', 'may', 'june', 'bill', 'grace', 'faith', 'hope', 'joy', 'dawn', 'summer', 'winter', 'ray', 'rob',
  'sue', 'art', 'pat', 'jack', 'frank', 'earl', 'baker', 'cook', 'smith', 'miller', 'king', 'young', 'white',
  'brown', 'green', 'black', 'long', 'page', 'hill', 'wood', 'stone', 'are', 'chase', 'drew', 'gene', 'grant',
  'hunter', 'lane', 'miles', 'penny', 'sky', 'star', 'wade', 'august',
  // weekdays and months
  'mandag', 'tirsdag', 'onsdag', 'torsdag', 'fredag', 'lørdag', 'søndag',
  'januar', 'februar', 'mars', 'april', 'juni', 'juli', 'september', 'oktober', 'november', 'desember',
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
  'january', 'february', 'march', 'july', 'october', 'december',
]);

const JOINERS_BEFORE = new Set(['@', '.', '/', ':', '_', '-']);
const JOINERS_AFTER_ALWAYS = new Set(['@', '_']);
const JOINERS_AFTER_IF_WORD = new Set(['.', '/', ':', '-']);
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
const LEGAL_SUFFIX = /\s+(as|asa|ans|da|enk|sa|ba|nuf|ltd|inc|gmbh|ab)\.?$/i;
const GENITIVE = "(?:'s|’s|s|'|’)?";
// A phone-like run: digits joined by any Unicode space (\p{Zs}: no-break, narrow, thin, figure, ...),
// tabs, dots, commas, slashes, parentheses and any dash (\p{Pd}), with an optional leading +. A newline
// ends a run, so a list ("1. 490\n2. 990\n3. 000 00 123") keeps its other lines; a number split by a
// newline is left to the backstop (backstop.js), which replaces only the key's own digits.
const PHONE_RUN_RE = /\+?\(?\d(?:[\d\p{Zs}\t.,()\/\p{Pd}]*\d)?/gu;
// Street names keep a single name part ("Olavs gate", "Karl Johans gate", "Olav Kyrres plass"). The check
// is narrow on purpose (the owner's hard rule comes first): it never applies to a full name, and a single
// part counts only
//   - when it carries a plain genitive -s itself right before gate/gata/gaten/allé/alléen/torg/torget
//     ("Olavs gate"; not "Kari's gate code", not "Karis plass i teamet"), or
//   - when the next Capitalised word ends in -s and gate/gata/gaten/plass/plassen/allé/alléen/torg/torget
//     follows ("Karl Johans gate", "Olav Kyrres plass"). If that next word is itself a known name part
//     ("Kristine Holts plass" with Holt known), it must qualify on its own (gate/gata/gaten/allé/torg).
// "alle", "vei" and "sti" never count (ordinary words: "Gi Kari alle", "Kari Nordmanns vei til suksess"),
// and a hyphen after the street word is a compound, not a street ("Karis gate-kjøkken").
const STREET_RIGHT_AFTER = '(?:gate|gata|gaten|allé|alléen|torg|torget)';
const STREET_NEXT_WORDS = '(?:gate|gata|gaten|plass|plassen|allé|alléen|torg|torget)';
const STREET_END = '(?![\\p{L}\\p{N}\\-\u2010\u2011])';
const STREET_AFTER_GENITIVE = new RegExp(`^\\s+${STREET_RIGHT_AFTER}${STREET_END}`, 'u');
const STREET_AFTER_NEXT = new RegExp(`^\\s+(\\p{Lu}[\\p{L}'’]*)s\\s+(${STREET_NEXT_WORDS})${STREET_END}`, 'u');
const STREET_RIGHT_AFTER_WORD = new RegExp(`^${STREET_RIGHT_AFTER}$`, 'u');
// Lower-case words that are particles of a name ("van der Berg", "de la Cruz"): never matched alone.
const PARTICLES = new Set(['van', 'der', 'den', 'del', 'della', 'von', 'zu', 'de', 'la', 'le', 'les', 'du', 'di', 'da', 'dos', 'das', 'do', 'ten', 'ter', 'af', 'av', 'y', 'e', 'bin', 'ibn', 'al', 'el', 'st']);
const ROLE_REPEAT = /(?<![\p{L}\p{N}])(kunden|selgeren|utvikleren|personen)\s+(?=\1s?(?![\p{L}\p{N}]))/gu;

/**
 * Last 8 digits after a leading 0047 or 47 is dropped, when the rest still has 8 digits. A placeholder
 * (one digit repeated: "000 00 000", "11111111") gives no key, so it never blocks or redacts anything.
 */
export function phoneDigitsKey(value) {
  let digits = String(value ?? '').replace(/\D/g, '');
  if (digits.startsWith('0047') && digits.length - 4 >= 8) digits = digits.slice(4);
  else if (digits.startsWith('47') && digits.length - 2 >= 8) digits = digits.slice(2);
  const key = digits.length >= 8 ? digits.slice(-8) : '';
  return isPhoneKey(key) ? key : '';
}

/** True for a usable 8-digit block key (not a placeholder made of one repeated digit). */
export function isPhoneKey(key) {
  return typeof key === 'string' && /^\d{8}$/.test(key) && !/^(\d)\1{7}$/.test(key);
}

function nfc(value) {
  return String(value ?? '').normalize('NFC');
}

function escape(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** "KARI" -> "Kari", "ANNE-LISE" -> "Anne-Lise": a name stored in capitals is matched as written in text. */
function capsToTitle(part) {
  const value = String(part || '');
  if (value !== value.toLocaleUpperCase('nb') || value === value.toLocaleLowerCase('nb')) return value;
  return value.toLocaleLowerCase('nb').replace(/(^|[-'’])(\p{L})/gu, (_, joiner, letter) => joiner + letter.toLocaleUpperCase('nb'));
}

function capitalised(part) {
  return part ? part.charAt(0).toLocaleUpperCase('nb') + part.slice(1) : part;
}

function sideOf(role) {
  if (role === 'sales') return 'sales';
  if (role === 'developer' || role === 'admin') return 'developer';
  return 'client';
}

/** True for a word the single-part rule never replaces alone (a common word or a name particle). */
export function isCommonNameWord(word) {
  const lower = String(word || '').toLowerCase();
  return STOP_WORDS.has(lower) || PARTICLES.has(lower);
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
export function brandPhrases(values) {
  const out = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    // A dash counts as a space first ("Kari-Fiktivsen AS" -> "Kari Fiktivsen AS" and "Kari Fiktivsen"),
    // so a brand written as one hyphenated word is protected like any two-word brand.
    const clean = nfc(value).replace(/[\s\p{Pd}]+/gu, ' ').trim();
    if (clean.split(' ').length < 2) continue;
    out.add(clean);
    const bare = clean.replace(LEGAL_SUFFIX, '').trim();
    if (bare.split(' ').length >= 2) out.add(bare);
  }
  return [...out].sort((a, b) => b.length - a.length);
}

// Address spans are built from the address itself, never from the whole whitespace token:
//   e-mail  the local part (letters, digits, . _ % + -; it stops at / : – , ; a space or quotes)
//           through a dotted domain;
//   URL     from a scheme ("https://") or "www." to the next space, quote or bracket;
//   domain  a bare dotted name whose last label is a known top-level domain (TLDS or xn--...), with
//           an optional path. "Fiktivsen.hun", ".og", ".er", ".side", "f.eks.Kari" and file names
//           ("kari-fiktivsen.jpg") are text.
// Lower-case only (a capital after a dot is a new sentence: "Kari Fiktivsen.De vil"). Not is/at/be/it
// (Norwegian words), not ai (an Illustrator file: "kari-fiktivsen-logo.ai").
const TLDS = ['no', 'com', 'net', 'org', 'se', 'dk', 'fi', 'de', 'uk', 'eu', 'io', 'app', 'dev', 'info', 'biz', 'me', 'co', 'example', 'test', 'invalid',
  'as', 'nu', 'shop', 'online', 'store', 'site', 'studio', 'salon', 'hair', 'beauty', 'design', 'art', 'tech', 'tv', 'xyz', 'cloud', 'page', 'blog',
  'fr', 'es', 'nl', 'pl', 'us', 'ca', 'ch'];
const TLD = `(?:${TLDS.join('|')}|xn--[a-z0-9-]+)`;
const LABEL = '[\\p{L}\\p{N}](?:[\\p{L}\\p{N}-]*[\\p{L}\\p{N}])?';
const PATH_TAIL = '[^\\s<>"\'«»()\\[\\]{}]*';
// Each pattern starts only where its run starts (lookbehind), so a long run is read once, not once per character.
const EMAIL_RE = new RegExp(`(?<![\\p{L}\\p{N}._%+-])[\\p{L}\\p{N}._%+-]+@${LABEL}(?:\\.${LABEL})+`, 'gu');
const URL_RE = new RegExp(`(?:\\b[a-z][a-z0-9+.-]*:\\/\\/|(?<![\\p{L}\\p{N}.])www\\.)${PATH_TAIL}`, 'giu');
const DOMAIN_RE = new RegExp(`(?<![\\p{L}\\p{N}@.-])(?:${LABEL}\\.)+${TLD}(?![\\p{L}\\p{N}-])(?:\\/${PATH_TAIL})?`, 'gu');

/**
 * Spans [start, end) of e-mail addresses, URLs and domains in `text`. The name passes never change a
 * name inside them, so a domain, mailbox or profile never points somewhere else; the number pass still
 * applies there.
 */
export function addressSpans(text) {
  const value = String(text ?? '');
  const spans = [];
  const patterns = [value.includes('@') && EMAIL_RE, (value.includes('://') || /www\./i.test(value)) && URL_RE, value.includes('.') && DOMAIN_RE].filter(Boolean);
  for (const re of patterns) {
    for (const match of value.matchAll(re)) {
      // Trailing sentence punctuation is no part of the address ("se kari.example.").
      const trimmed = match[0].replace(/[.,;:!?…]+$/u, '');
      if (trimmed) spans.push([match.index, match.index + trimmed.length]);
    }
  }
  return spans;
}

function overlaps(spans, start, end) {
  return spans.some(([from, to]) => start < to && end > from);
}

// Fact paths the per-field pass keeps as they are (contact data, links, domains, enum-like values); the
// backstop runs only its number pass on them.
export const AS_IS_FACT_PATHS = new Set([
  'contact.email', 'contact.phone', 'contact.addressVisibility', 'contact.onlineOnly', 'website.goal.url',
  'website.goal.category', 'website.domain.name', 'website.domain.ownership', 'website.domain.setup',
  'content.reuseOldSite', 'timeline.targetLaunchAt', 'logo.wordmarkSpec.case',
  'logo.wordmarkSpec.weight', 'logo.wordmarkSpec.letterSpacing',
]);

/** True for a fact or profile path whose value the name passes keep as it is (as-is paths and socials). */
export function nameFreePath(path) {
  const value = String(path || '');
  return AS_IS_FACT_PATHS.has(value) || value === 'socials' || value.startsWith('socials.') || value === 'business.email' || value.startsWith('business.socials');
}

function joinedBefore(value, index) {
  if (index <= 0) return false;
  // A letter before "/" makes a compound ("Kari/Ola", "v/Kari"), not a joined token: the part is replaced.
  // Real URL paths are kept by the address rule.
  if (value[index - 1] === '/' && index >= 2 && /\p{L}/u.test(value[index - 2])) return false;
  return JOINERS_BEFORE.has(value[index - 1]);
}

function joinedAfter(value, end) {
  if (end >= value.length) return false;
  const next = value[end];
  if (JOINERS_AFTER_ALWAYS.has(next)) return true;
  if (!JOINERS_AFTER_IF_WORD.has(next) || end + 1 >= value.length || !LETTER_OR_DIGIT.test(value[end + 1])) return false;
  // A letter after "/" or a lower-case word after "-" makes a compound ("Kari/Ola", "Fiktivsen-familien"),
  // not a joined token: the part is replaced. A double name ("Anne-Kari") keeps it as before; addresses
  // are kept by the address rule.
  const letter = /\p{L}/u.test(value[end + 1]);
  if (next === '/' && letter) return false;
  if (next === '-' && letter && !/\p{Lu}/u.test(value[end + 1])) return false;
  return true;
}

const NAME_SEPARATOR = /\s*(?:,|\s[-\u2013\u2014]\s|\/|\(|\))\s*/;

/**
 * How a stored name is read. Returns
 *   nameWords  the words that are the person's name: Capitalised (or capitals) words, particles, and
 *              lower-case words only when the name has 2-3 words and no separator ("Kari fiktivsen"),
 *              so a title after ", " / " - " / "/" / "(" or a long description ("og mannen") is no name;
 *   fulls      full-name forms: the name, "Last First", first + last of a longer name, and
 *              both orders for "Holt, Kristine" (surname first with a comma);
 *   allWords   every word of the stored text, lower case (for the street check's known-word lookup).
 */
export function nameForms(rawName) {
  const raw = nfc(rawName).replace(/[\s\p{Zs}]+/gu, ' ').trim().slice(0, 120);
  const empty = { nameWords: [], fulls: [], allWords: [] };
  if (!raw) return empty;
  const wordsOf = (segment) => segment.split(/[\s,]+/).map((word) => word.replace(/[,.'’]+$/, '')).filter(Boolean);
  const allWords = wordsOf(raw.replace(/[()/]/g, ' ')).map((word) => word.toLowerCase());
  const segments = raw.split(NAME_SEPARATOR).map((segment) => segment.trim()).filter(Boolean);
  const nameLike = (words) => words.length >= 1 && words.length <= 3 && words.every((word) => /^\p{Lu}/u.test(word) || PARTICLES.has(word));
  const surnameFirst = /,/.test(raw) && segments.length === 2 && nameLike(wordsOf(segments[0])) && nameLike(wordsOf(segments[1]));
  const words = surnameFirst ? [...wordsOf(segments[1]), ...wordsOf(segments[0])] : wordsOf(segments[0] || '');
  const separated = segments.length > 1 && !surnameFirst;
  const acceptLower = !separated && words.length >= 2 && words.length <= 3;
  const nameWords = words.filter((word) => !/^\p{Ll}/u.test(word) || PARTICLES.has(word) || acceptLower);
  const fulls = [];
  const core = nameWords.filter((word) => !PARTICLES.has(word));
  if (nameWords.length >= 2) fulls.push(nameWords.join(' '));
  if (core.length >= 2 && nameWords.length >= 3) fulls.push(`${core[0]} ${core[core.length - 1]}`);
  if (core.length >= 2) fulls.push(`${core[core.length - 1]} ${core[0]}`);
  if (surnameFirst) fulls.push([...wordsOf(segments[0]), ...wordsOf(segments[1])].join(' '));
  return { nameWords, fulls: [...new Set(fulls)], allWords };
}

const FOLD_SPACE_RE = /[\s\p{Zs}​-‍⁠﻿]/u;
const FOLD_DASH_RE = /\p{Pd}/u;
const LETTER_OR_MARK = /[\p{L}\p{M}]/u;
const MARKS_RE = /\p{M}/gu;
// Letters without a combining mark that people still write without it ("Bjornstad" for "Bjørnstad").
const FOLD_LETTERS = { ø: 'o', æ: 'ae', å: 'a', đ: 'd', ł: 'l', ß: 'ss', œ: 'oe', ð: 'd', þ: 'th' };
const FOLD_LETTERS_RE = /[øæåđłßœðþ]/gu;

/**
 * NFKC + lower case + diacritics stripped + collapsed whitespace, a dash between letters read as a
 * space, with the source span [map[i], ends[i]) of every output character (a stripped mark or a
 * collapsed space widens the span before it, so a match maps back over the whole original text).
 * Used for full names only ("Andre Kundesen" = "André Kundesen", "Anne-Kari Berg" = "Anne Kari Berg").
 */
export function foldText(value) {
  const chars = [...String(value ?? '')];
  let out = '';
  const map = [];
  const ends = [];
  let index = 0;
  let lastSpace = false;
  for (let at = 0; at < chars.length; at += 1) {
    const char = chars[at];
    const width = char.length;
    const space = FOLD_SPACE_RE.test(char)
      || (FOLD_DASH_RE.test(char) && at > 0 && at + 1 < chars.length && LETTER_OR_MARK.test(chars[at - 1]) && LETTER_OR_MARK.test(chars[at + 1]))
      || (char === ',' && commaBetweenNames(chars, at));
    if (space) {
      if (!lastSpace) {
        lastSpace = true;
        out += ' ';
        map.push(index);
        ends.push(index + width);
      } else ends[ends.length - 1] = index + width;
    } else {
      const pieces = char.normalize('NFKC').toLowerCase().replace(FOLD_LETTERS_RE, (letter) => FOLD_LETTERS[letter]).normalize('NFD').replace(MARKS_RE, '');
      if (!pieces) {
        if (ends.length) ends[ends.length - 1] = index + width;
      } else {
        lastSpace = false;
        for (const piece of pieces) {
          out += piece;
          map.push(index);
          ends.push(index + width);
        }
      }
    }
    index += width;
  }
  return collapsePairs({ out, map, ends });
}

/**
 * A comma before a capitalised word is a space for full names ("Fiktivsen,Kari", "Fiktivsen, Kari"),
 * unless the word after it is an address ("Kari Fiktivsen,kari@x.example", "Kari, Fiktivsen.no").
 */
function commaBetweenNames(chars, at) {
  if (at === 0 || !LETTER_OR_MARK.test(chars[at - 1])) return false;
  let next = at + 1;
  while (next < chars.length && FOLD_SPACE_RE.test(chars[next])) next += 1;
  // Only before a capitalised word ("Fiktivsen,Kari"; not "sand, stein og grus").
  if (next >= chars.length || !/\p{Lu}/u.test(chars[next])) return false;
  let end = next;
  while (end < chars.length && !FOLD_SPACE_RE.test(chars[end])) end += 1;
  return addressSpans(chars.slice(next, end).join('')).length === 0;
}

/** Spelling variants: "aa" reads as "a" (Haakon/Håkon) and "oe" as "o" (Bjoern/Bjørn), on both sides. */
function collapsePairs({ out, map, ends }) {
  let text = '';
  const nextMap = [];
  const nextEnds = [];
  for (let index = 0; index < out.length; index += 1) {
    const pair = out[index] + (out[index + 1] || '');
    text += out[index];
    nextMap.push(map[index]);
    nextEnds.push(ends[index]);
    if (pair === 'aa' || pair === 'oe') {
      nextEnds[nextEnds.length - 1] = ends[index + 1];
      index += 1;
    }
  }
  return { out: text, map: nextMap, ends: nextEnds };
}

const COMPANY_FORM_CAPS = /^(?:AS|ASA|ENK|DA|ANS|SA)$/;

/** Brand and legal names (brandPhrases) on folded text: "Bjornstad Bil AS" also covers "Bjørnstad Bil AS". */
function brandFoldedPhrases(values) {
  return [...new Set(brandPhrases(values).map((value) => foldText(value).out.trim()).filter((value) => value.includes(' ')))].sort((a, b) => b.length - a.length);
}

/** Spans [start, end) in folded text where a phrase stands as whole words. */
function phraseHits(out, phrases) {
  const hits = [];
  const word = /[\p{L}\p{N}]/u;
  for (const phrase of phrases) {
    for (let at = out.indexOf(phrase); at >= 0; at = out.indexOf(phrase, at + 1)) {
      const end = at + phrase.length;
      if ((at > 0 && word.test(out[at - 1])) || (end < out.length && word.test(out[end]))) continue;
      hits.push([at, end]);
    }
  }
  return hits;
}

/**
 * Known FULL names (nameForms) matched on folded text (foldText), each replaced by its role word
 * (genitive kept); brand and legal names written in full are kept. Shared by the per-field pass and
 * the backstop. replace() returns the same string when nothing matched.
 */
export function createFullNameReplacer({ names = [], brandValues = [] } = {}) {
  const forms = new Map();
  const lastWords = new Map(); // folded form -> the stored last words as written (lower case)
  for (const entry of Array.isArray(names) ? names : []) {
    const side = sideOf(entry?.role);
    for (const form of nameForms(entry?.name).fulls) {
      const key = foldText(form).out.trim();
      if (!key.includes(' ')) continue;
      const had = forms.get(key);
      forms.set(key, had && had !== side ? 'ambiguous' : side);
      const last = nfc(form).split(/[\s\p{Pd}]+/u).filter(Boolean).pop() || '';
      lastWords.set(key, new Set([...(lastWords.get(key) || []), last.toLowerCase()]));
    }
  }
  const rules = [...forms.entries()].sort((a, b) => b[0].length - a[0].length).map(([form, side]) => ({
    re: new RegExp(`(?<![\\p{L}\\p{N}])${form.split(' ').map(escape).join(' ')}('s|’s|s|'|’)?(?![\\p{L}\\p{N}])`, 'gu'),
    side,
    lastWords: lastWords.get(form) || new Set(),
  }));
  const brands = brandFoldedPhrases(brandValues);

  /** A match that ends on a company form written in capitals ("Tor AS") only through folding ("Tor Ås") is no name. */
  function endsOnCompanyForm(text, out, map, ends, start, match, rule) {
    const body = match[0].slice(0, match[0].length - (match[1] || '').length);
    const tokenStart = start + body.lastIndexOf(' ') + 1;
    const written = text.slice(map[tokenStart], ends[start + body.length - 1]);
    return COMPANY_FORM_CAPS.test(written) && !rule.lastWords.has(written.toLowerCase());
  }

  function replace(value) {
    const text = String(value ?? '');
    if (!rules.length) return text;
    const { out, map, ends } = foldText(text);
    const addresses = addressSpans(text);
    const brandHits = phraseHits(out, brands);
    const hits = [];
    for (const rule of rules) {
      for (const match of out.matchAll(rule.re)) {
        const start = match.index;
        const end = start + match[0].length;
        if (brandHits.some(([from, to]) => start < to && end > from)) continue;
        if (hits.some((hit) => start < hit.end && end > hit.start)) continue;
        if (addresses.some(([from, to]) => map[start] >= from && ends[end - 1] <= to)) continue;
        if (endsOnCompanyForm(text, out, map, ends, start, match, rule)) continue;
        hits.push({ start, end, word: (ROLE_WORDS[rule.side] || ROLE_WORDS.client)[match[1] ? 1 : 0] });
      }
    }
    if (!hits.length) return text;
    hits.sort((a, b) => b.start - a.start);
    let result = text;
    for (const hit of hits) result = `${result.slice(0, map[hit.start])}${hit.word}${result.slice(ends[hit.end - 1])}`;
    return result;
  }

  return { replace, active: rules.length > 0 };
}

/**
 * The replacement rules for a list of known names ({ name, role }), the brand/legal names and domain
 * (single parts equal to their words are kept), and the phone block keys (8-digit keys; '*' is ignored here).
 */
export function buildRedactor({ names: known = [], brandValues = [], phoneBlockKeys = [] } = {}) {
  const brandWords = brandWordsOf(brandValues);
  const brandRuns = (Array.isArray(brandValues) ? brandValues : []).map(slugSegments).filter((run) => run.length);
  const brandsFolded = brandFoldedPhrases(brandValues);
  const folded = createFullNameReplacer({ names: known, brandValues });
  const fulls = new Map(); // lowercase full name -> side
  const parts = new Map(); // exact Capitalised part -> side or 'ambiguous'
  const lowerParts = new Map(); // lowercase part -> side or 'ambiguous'
  const addPart = (part, side) => {
    // A lower-case particle (van, der, de) is never matched alone; any other part nameForms kept is
    // Capitalised like a part stored in capitals ("Kari fiktivsen" -> "Fiktivsen").
    if (/^\p{Ll}/u.test(part) && PARTICLES.has(part)) return;
    const clean = capitalised(capsToTitle(part));
    if ([...clean].length < 3) return;
    const lower = clean.toLowerCase();
    if (STOP_WORDS.has(lower) || brandWords.has(lower) || ALL_ROLE_WORDS.has(lower)) return;
    if (!/^[\p{L}][\p{L}'’]*(?:-[\p{L}][\p{L}'’]*)*$/u.test(clean)) return;
    const had = parts.get(clean);
    parts.set(clean, had && had !== side ? 'ambiguous' : side);
    const before = lowerParts.get(lower);
    lowerParts.set(lower, before && before !== side ? 'ambiguous' : side);
  };
  const addFull = (fullName, side) => {
    const key = fullName.toLowerCase();
    const had = fulls.get(key);
    fulls.set(key, had && had !== side ? 'ambiguous' : side);
  };
  const allNameWords = new Set(); // every stored name word, lower case, before any filter
  for (const entry of Array.isArray(known) ? known : []) {
    const side = sideOf(entry?.role);
    const { nameWords, fulls: forms, allWords } = nameForms(entry?.name);
    for (const word of allWords) allNameWords.add(word);
    for (const form of forms) addFull(form, side);
    for (const word of nameWords) {
      addPart(word, side);
      if (word.includes('-')) for (const piece of word.split('-')) addPart(piece, side);
    }
  }
  const fullRules = [...fulls.entries()].sort((a, b) => b[0].length - a[0].length).map(([name, side]) => ({
    // A dash between letters counts as a space on both sides ("Anne-Kari Berg" and "Anne Kari Berg").
    re: new RegExp(`(?<![\\p{L}\\p{N}])${name.split(/[\s\p{Pd}]+/u).filter(Boolean).map(escape).join('(?:\\s+|\\p{Pd})')}(${GENITIVE})(?![\\p{L}\\p{N}])`, 'giu'),
    side,
    full: true,
  }));
  // A part is matched as written in the name (Capitalised) and in capitals ("KARI"), never in lower case.
  const partRules = [...parts.entries()].sort((a, b) => b[0].length - a[0].length).flatMap(([part, side]) => {
    const forms = [...new Set([part, part.toLocaleUpperCase('nb')])];
    return forms.map((form) => ({
      re: new RegExp(`(?<![\\p{L}\\p{N}])${escape(form)}(${form === part ? GENITIVE : "(?:'S|’S|S|'|’)?"})(?![\\p{L}\\p{N}])`, 'gu'),
      side,
    }));
  });
  const blocked = new Set((Array.isArray(phoneBlockKeys) ? phoneBlockKeys : []).filter(isPhoneKey));

  const wordFor = (side, genitive) => (ROLE_WORDS[side] || ROLE_WORDS.client)[genitive ? 1 : 0];

  function applyRule(value, rule) {
    let addresses = null;
    return value.replace(rule.re, (match, suffix, offset, whole) => {
      // Never inside an e-mail address, URL or domain token.
      addresses ??= addressSpans(whole);
      if (rule.full ? addresses.some(([from, to]) => offset >= from && offset + match.length <= to) : overlaps(addresses, offset, offset + match.length)) return match;
      // A full name is replaced also when joined ("Kari Fiktivsen/Ola", "Kari Fiktivsen-salongen").
      if (!rule.full && (joinedBefore(whole, offset) || joinedAfter(whole, offset + match.length))) return match;
      if (!rule.full && streetName(match, suffix, whole.slice(offset + match.length))) return match;
      return wordFor(rule.side, Boolean(suffix));
    });
  }

  /** True when a single name part (match, with its genitive suffix) is part of a street name. */
  function streetName(match, suffix, rest) {
    const plainGenitive = suffix === 's' || suffix === 'S' || (/^['’]$/.test(suffix || '') && /s['’]$/i.test(match));
    if (plainGenitive && STREET_AFTER_GENITIVE.test(rest)) return true;
    const next = STREET_AFTER_NEXT.exec(rest);
    if (!next) return false;
    // The next word is a known name word (also a stop-word surname like "Berg", and "Holt's" without
    // its apostrophe): it must be a street name on its own.
    const nextWord = next[1].replace(/['’]+$/, '').toLowerCase();
    if (lowerParts.has(nextWord) || allNameWords.has(nextWord)) return STREET_RIGHT_AFTER_WORD.test(next[2]);
    return true;
  }

  /** True when the words of `value` appear, in that order and next to each other, in a brand or legal name. */
  function insideBrand(value) {
    const words = slugSegments(value);
    if (!words.length) return false;
    return brandRuns.some((brand) => {
      for (let start = 0; start + words.length <= brand.length; start += 1) {
        if (words.every((word, index) => brand[start + index] === word)) return true;
      }
      return false;
    });
  }

  /** Replaces known names. Brand and legal names written in full are kept as they are. */
  function replaceNames(value, { fullOnly = false } = {}) {
    let out = nfc(value);
    if (!fullRules.length && !partRules.length) return out;
    // Brand and legal names written in full are kept: found on folded text (case, accents, ø/æ, a dash
    // for a space), like the backstop does, and masked until the name rules are done.
    const kept = [];
    if (brandsFolded.length) {
      const { out: foldedOut, map, ends } = foldText(out);
      const inAddress = addressSpans(out);
      const spans = phraseHits(foldedOut, brandsFolded).map(([start, end]) => [map[start], ends[end - 1]]).filter((span) => !overlaps(inAddress, span[0], span[1])).sort((a, b) => a[0] - b[0]);
      const merged = [];
      for (const span of spans) {
        const last = merged[merged.length - 1];
        if (last && span[0] < last[1]) last[1] = Math.max(last[1], span[1]);
        else merged.push([...span]);
      }
      for (let index = merged.length - 1; index >= 0; index -= 1) {
        const [start, end] = merged[index];
        kept.push(out.slice(start, end));
        out = `${out.slice(0, start)}\u0000${kept.length - 1}\u0000${out.slice(end)}`;
      }
    }
    // Full names first on folded text (any case, accents, spacing, a dash for a space), then as written.
    out = folded.replace(out);
    for (const rule of fullRules) out = applyRule(out, rule);
    if (!fullOnly) for (const rule of partRules) out = applyRule(out, rule);
    out = out.replace(ROLE_REPEAT, '');
    return out.replace(/\u0000(\d+)\u0000/g, (_, index) => kept[Number(index)]);
  }

  /**
   * Replaces blocked numbers in free text with "[nummer]". An unreadable internal store ('*') stops the
   * build before this (sources.js), so free text only ever sees real keys.
   */
  function numbers(value) {
    const out = nfc(value);
    if (!blocked.size) return out;
    return out.replace(PHONE_RUN_RE, (run, at) => {
      if (phoneRunBlocked(run, blocked, false)) return replaceKeyDigits(run, blocked);
      const before = out.slice(0, at);
      const after = out.slice(at + run.length);
      // A digit within 4 characters on either side means this run is only one part of a longer number
      // (split by a separator the run pattern does not join); the backstop sees the whole of it.
      if (/\d[^\p{L}\p{N}]{0,4}$/u.test(before) || /^[^\p{L}\p{N}]{0,4}\d/u.test(after)) return run;
      return cutKeyRun(run, blocked, EDGE_BLANK_RE.test(before), EDGE_BLANK_RE.test(after)) ? NUMBER_WORD : run;
    });
  }

  /** True when a lower-case slug segment (route, section kind, file-like id) is a known name part. */
  function slugHasName(value) {
    return slugSegments(value).some((segment) => lowerParts.has(segment));
  }

  /** The slug without its name segments ("kari-portrett" -> "portrett"); '' when nothing is left. */
  function slugWithoutNames(value) {
    return slugSegments(value).filter((segment) => !lowerParts.has(segment)).join('-');
  }

  /** Structural labels (an area like "page:om-kari"): every name segment, in any case, becomes a role word. */
  function slugNames(value) {
    return nfc(value).replace(/[\p{L}\p{N}]+/gu, (token) => {
      const side = lowerParts.get(token.toLowerCase());
      return side ? wordFor(side, false) : token;
    });
  }

  return {
    names: replaceNames,
    numbers,
    text: (value, options) => numbers(replaceNames(value, options)),
    slugHasName,
    slugWithoutNames,
    slugNames,
    insideBrand,
    hasNames: fullRules.length + partRules.length > 0,
  };
}

function slugSegments(value) {
  return nfc(value).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/**
 * Replaces only the blocked keys' own digits in a phone-like run, with the separators between them, the
 * digits glued to them ("4700000123") and a country code that is all the run holds before the key
 * ("+47 000 00 123"). Every other digit group and character stays: "kl. 10.00 - 16.00 / [nummer]",
 * "09-17 ([nummer])", "22 33 44 55, [nummer]", "000 00 123, 000, 00, 123" -> "[nummer], [nummer]".
 */
function replaceKeyDigits(run, blocked) {
  const positions = [];
  for (let index = 0; index < run.length; index += 1) if (run[index] >= '0' && run[index] <= '9') positions.push(index);
  const digits = positions.map((index) => run[index]).join('');
  const spans = [];
  for (const key of blocked) {
    for (let from = digits.indexOf(key); from >= 0; from = digits.indexOf(key, from + 1)) {
      let start = positions[from];
      let end = positions[from + key.length - 1] + 1;
      if (from > 0 && (digits.slice(0, from) === '47' || digits.slice(0, from) === '0047')) start = 0;
      while (start > 0 && /\d/.test(run[start - 1])) start -= 1;
      while (end < run.length && /\d/.test(run[end])) end += 1;
      spans.push([start, end]);
    }
  }
  if (!spans.length) return NUMBER_WORD;
  spans.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last && span[0] < last[1]) last[1] = Math.max(last[1], span[1]);
    else merged.push([...span]);
  }
  let out = run;
  for (let index = merged.length - 1; index >= 0; index -= 1) out = `${out.slice(0, merged[index][0])}${NUMBER_WORD}${out.slice(merged[index][1])}`;
  return out;
}

const EDGE_BLANK_RE = /^[^\p{L}\p{N}]*$/u;
const EDGE_MIN_DIGITS = 4;

/**
 * True when a phone-like run at the start or end of a text is a piece of a blocked key: a text that ends
 * inside a number written in groups ("+47 90 01 23" of 90012345) keeps its first digits, and one that
 * starts inside it ("23 45") its last. `atStart` / `atEnd`: only characters that are no letters or digits
 * stand before / after the run. A piece needs at least EDGE_MIN_DIGITS digits; a leading 47 or 0047 is
 * not counted. Exported for the backstop, which runs the same check on its digit clusters.
 */
export function cutKeyRun(run, blocked, atStart, atEnd) {
  const digits = String(run).replace(/\D/g, '');
  if (digits.length >= EDGE_MIN_DIGITS && digits.length < 8 && atStart) {
    for (const key of blocked) if (key.endsWith(digits)) return true;
  }
  if (atEnd) {
    for (const prefix of ['', '47', '0047']) {
      if (!digits.startsWith(prefix)) continue;
      const rest = digits.slice(prefix.length);
      if (rest.length < EDGE_MIN_DIGITS || rest.length >= 8) continue;
      for (const key of blocked) if (key.startsWith(rest)) return true;
    }
  }
  return false;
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
  const blocked = new Set(list.filter(isPhoneKey));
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
