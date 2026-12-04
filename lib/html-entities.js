/**
 * Character references the way a browser reads them (see decodeHtmlEntities). Shared by the claims
 * check and the markup scanner, so neither imports the other.
 */
import { HTML_NAMED_ENTITIES } from './html-named-entities.js';

const NAME_MAX = 32;

/**
 * Characters a mail client draws with no width, so they can never separate two letters: the
 * default-ignorable and format characters (soft hyphen, zero-width joiners, U+0600, U+FFFA ...),
 * NUL and the other C0 and C1 controls except tab, newline, form feed and carriage return. The
 * claims check and the markup scanner share this one list.
 */
const INVISIBLE_RE = /[\u0000-\u0008\u000B\u000E-\u001F\u007F-\u009F\p{Default_Ignorable_Code_Point}\p{Cf}]/gu;

/** The text without the characters in INVISIBLE_RE. */
export function stripInvisible(value) {
  return String(value ?? '').replace(INVISIBLE_RE, '');
}

function isNameChar(ch) {
  return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9');
}

// HTML numeric references 0x80–0x9F are the Windows-1252 bytes, not the C1 controls.
const WIN1252 = [
  '\u20AC', '\u0081', '\u201A', '\u0192', '\u201E', '\u2026', '\u2020', '\u2021',
  '\u02C6', '\u2030', '\u0160', '\u2039', '\u0152', '\u008D', '\u017D', '\u008F',
  '\u0090', '\u2018', '\u2019', '\u201C', '\u201D', '\u2022', '\u2013', '\u2014',
  '\u02DC', '\u2122', '\u0161', '\u203A', '\u0153', '\u009D', '\u017E', '\u0178',
];

function codePoint(n) {
  if (Number.isInteger(n) && n >= 0x80 && n <= 0x9f) return WIN1252[n - 0x80];
  if (!Number.isInteger(n) || n <= 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return '\uFFFD';
  return String.fromCodePoint(n);
}

function isNumericChar(ch, hex) {
  if (ch >= '0' && ch <= '9') return true;
  if (!hex) return false;
  return (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F');
}

function decodeNumeric(input, i) {
  let hex = false;
  if (input[i] === 'x' || input[i] === 'X') {
    hex = true;
    i += 1;
  }
  const start = i;
  while (i < input.length && isNumericChar(input[i], hex)) i += 1;
  if (i === start) return null;
  const code = Number.parseInt(input.slice(start, i), hex ? 16 : 10);
  if (input[i] === ';') i += 1;
  return { chars: codePoint(code), end: i };
}

/** Longest HTML5 name, semicolon included when the table has that form. An unknown name matches nothing. */
function decodeNamed(input, i) {
  let len = 0;
  let matched = '';
  let matchedLen = 0;
  const max = Math.min(input.length - i, NAME_MAX);
  while (len < max) {
    const ch = input[i + len];
    if (ch === ';') {
      const key = input.slice(i, i + len + 1);
      if (Object.hasOwn(HTML_NAMED_ENTITIES, key)) {
        matched = HTML_NAMED_ENTITIES[key];
        matchedLen = len + 1;
      }
      break;
    }
    if (!isNameChar(ch)) break;
    len += 1;
    const key = input.slice(i, i + len);
    if (Object.hasOwn(HTML_NAMED_ENTITIES, key)) {
      matched = HTML_NAMED_ENTITIES[key];
      matchedLen = len;
    }
  }
  if (!matchedLen) return null;
  return { chars: matched, end: i + matchedLen };
}

/**
 * One HTML parse of named and numeric character references, the way a browser shows text.
 * Legacy names match without a semicolon. A name that is not in the HTML5 table stays as written.
 * In an attribute value, a legacy name followed by a letter, a digit or '=' stays written.
 */
export function decodeHtmlEntities(value, { attribute = false } = {}) {
  const input = String(value ?? '');
  let out = '';
  let i = 0;
  while (i < input.length) {
    const amp = input.indexOf('&', i);
    if (amp < 0) {
      out += input.slice(i);
      break;
    }
    out += input.slice(i, amp);
    if (input[amp + 1] === '#') {
      const num = decodeNumeric(input, amp + 2);
      if (num) {
        out += num.chars;
        i = num.end;
        continue;
      }
    } else {
      const named = decodeNamed(input, amp + 1);
      if (named) {
        const raw = input.slice(amp + 1, named.end);
        const next = input[named.end] || '';
        if (attribute && !raw.endsWith(';') && (isNameChar(next) || next === '=')) {
          out += '&';
          i = amp + 1;
          continue;
        }
        out += named.chars;
        i = named.end;
        continue;
      }
    }
    out += '&';
    i = amp + 1;
  }
  return out;
}
