/**
 * Regulated-claims check for e-mail text. Substances count for every site. Disease names always
 * count for shop-written kinds (campaign, win-back). Automatic product kinds (cart recovery,
 * back-in-stock, review request) follow the site's regulatedClaims flag, and so does treat wording
 * on every kind. A sentence that matches an authorised claim word for word is not a hit, even when
 * it names that claim's nutrient. The lint route and the relay both call lintEmailClaims.
 */
import { isTransactionalKind, scanMarkup } from './email-relay.js';
import { HTML_NAMED_ENTITIES } from './html-named-entities.js';
import { findRegulatedTerms, matchAuthorisedClaim, normalizeClaimText } from './seo-ops/claims/check.js';
import { loadClaimsData } from './seo-ops/claims/data.js';

function clean(value) {
  return String(value ?? '');
}

function clip(value, max) {
  return String(value ?? '').trim().slice(0, max);
}

/** Shop name and sender lines the hub footer prints. Same limits as the footer builder. */
function footerClaimText({ brand, sender, shop } = {}) {
  const brandName = brand && typeof brand === 'object' ? brand.name : '';
  const shopName = shop && typeof shop === 'object' ? shop.name : '';
  const shopDomain = shop && typeof shop === 'object' ? shop.domain : '';
  const name = clip(brandName, 120) || clip(shopName, 120) || clip(shopDomain, 120);
  const row = sender && typeof sender === 'object' ? sender : {};
  const id = clip(row.orgNumber, 40) || clip(row.personalName, 200);
  return [name, clip(row.legalName, 200), id, clip(row.address, 300), clip(row.email, 320)].filter(Boolean).join('\n');
}

const NAME_MAX = 32;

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

function stripHidden(value) {
  // Default-ignorable characters and the other format characters (U+0600, U+FFFA, U+13430)
  // are invisible. The needle prefilter must see the same letters as normalizeClaimText. NBSP is a space.
  return String(value).replace(/\p{Default_Ignorable_Code_Point}|\p{Cf}/gu, '').replace(/\u00a0/g, ' ');
}

// Cyrillic а е о р с у х і ј к м н т в and the Greek letters that look like the same Latin ones,
// plus letters that are not the same character but look like one in a mail client.
const CONFUSABLES = new Map([
  ['\u0410', 'a'], ['\u0430', 'a'], ['\u0391', 'a'], ['\u03b1', 'a'], ['\u0251', 'a'], ['\u2C6D', 'a'],
  ['\u0415', 'e'], ['\u0435', 'e'], ['\u0395', 'e'], ['\u03b5', 'e'],
  ['\u041e', 'o'], ['\u043e', 'o'], ['\u039f', 'o'], ['\u03bf', 'o'],
  ['\u0420', 'p'], ['\u0440', 'p'], ['\u03a1', 'p'], ['\u03c1', 'p'],
  ['\u0421', 'c'], ['\u0441', 'c'], ['\u03f9', 'c'], ['\u03f2', 'c'],
  ['\u0423', 'y'], ['\u0443', 'y'], ['\u03a5', 'y'], ['\u03c5', 'y'],
  ['\u0425', 'x'], ['\u0445', 'x'], ['\u03a7', 'x'], ['\u03c7', 'x'],
  ['\u0406', 'i'], ['\u0456', 'i'], ['\u0399', 'i'], ['\u03b9', 'i'], ['\u0131', 'i'], ['\u04C0', 'i'], ['\u04CF', 'i'],
  ['\u0408', 'j'], ['\u0458', 'j'], ['\u0237', 'j'],
  ['\u041a', 'k'], ['\u043a', 'k'], ['\u039a', 'k'], ['\u03ba', 'k'],
  ['\u041c', 'm'], ['\u043c', 'm'], ['\u039c', 'm'],
  ['\u041d', 'h'], ['\u043d', 'h'], ['\u0397', 'h'],
  ['\u0422', 't'], ['\u0442', 't'], ['\u03a4', 't'], ['\u03c4', 't'],
  ['\u0412', 'b'], ['\u0432', 'b'], ['\u0392', 'b'],
  ['\u039d', 'n'], ['\u0578', 'n'], ['\u0548', 'n'],
  ['\u0261', 'g'], ['\uA7AC', 'g'],
  ['\u0455', 's'], ['\u0405', 's'],
  ['\u0501', 'd'], ['\u0500', 'd'],
  ['\u057D', 'u'], ['\u054D', 'u'],
  ['\u03BD', 'v'],
]);
const CONFUSABLE_RE = new RegExp(`[${[...CONFUSABLES.keys()].join('')}]`, 'g');

function foldConfusables(value) {
  return String(value).normalize('NFKC').replace(CONFUSABLE_RE, (ch) => CONFUSABLES.get(ch));
}

/**
 * Visible words of an e-mail. Character references are decoded only in the HTML body, once.
 * The subject and the plain-text part are shown as written.
 */
function segmentText(seg) {
  if (!seg) return '';
  if (seg.kind === 'attr') return decodeHtmlEntities(seg.value, { attribute: true });
  if (seg.kind === 'css') return seg.value || '';
  if (seg.kind === 'html') return decodeHtmlEntities(seg.value);
  if (seg.kind === 'join') {
    return (seg.parts || []).map((part) => (part.attr != null ? decodeHtmlEntities(part.attr, { attribute: true }) : (part.css || ''))).join('');
  }
  return '';
}

export function visibleEmailText({ html = '', text = '', subject = '', extra = '' } = {}) {
  const scanned = scanMarkup(clean(html));
  // Browser text, then the Outlook view, then each extra (conditional text, CSS content,
  // attribute text) as its own segment. A newline keeps one view from gluing onto another.
  const pieces = [clean(subject), decodeHtmlEntities(scanned.visible)];
  if (scanned.outlook !== scanned.visible) pieces.push(decodeHtmlEntities(scanned.outlook));
  for (const seg of scanned.segments || []) {
    const extraText = segmentText(seg);
    if (extraText) pieces.push(extraText);
  }
  pieces.push(clean(text), clean(extra));
  return stripHidden(pieces.join('\n')).replace(/[ \t]+\n/g, '\n').trim();
}

function sentencesOf(text) {
  const parts = String(text || '')
    .split(/\n+|(?<=[.!?])\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length ? parts : [];
}

function holdsNeedle(lower, needle) {
  let from = 0;
  for (const word of needle.split(' ')) {
    if (!word) continue;
    const at = lower.indexOf(word, from);
    if (at < 0) return false;
    from = at + word.length;
  }
  return true;
}

function prepare(text) {
  // Cf after NFKC, so the needle prefilter sees the same letters as normalizeClaimText.
  return foldConfusables(stripHidden(text)).replace(/\p{Cf}/gu, '');
}

/**
 * Hits that are not inside an exact authorised sentence. The whole text is scanned once.
 * Sentences are split only after a hit, and only a sentence that contains a hit term is normalised again.
 */
function collectClaims(prepared, healthContext) {
  const found = findRegulatedTerms(prepared, { healthContext });
  if (!found.length) return [];
  const needles = [...new Set(found.map((hit) => normalizeClaimText(hit.term)).filter(Boolean))];
  const claims = [];
  const seen = new Set();
  for (const sentence of sentencesOf(prepared)) {
    const lower = sentence.toLowerCase();
    if (!needles.some((needle) => holdsNeedle(lower, needle))) continue;
    if (matchAuthorisedClaim(sentence)) continue;
    for (const hit of findRegulatedTerms(sentence, { healthContext })) {
      const key = `${hit.kind}|${hit.id}|${hit.term}`;
      if (seen.has(key)) continue;
      seen.add(key);
      claims.push({ kind: hit.kind, term: hit.term, id: String(hit.id) });
    }
  }
  return claims;
}

let treatTermSet = null;
function treatTerms() {
  if (treatTermSet) return treatTermSet;
  const data = loadClaimsData();
  const set = new Set();
  for (const file of [data.diseasesNb, data.diseasesEn]) {
    for (const term of file.treatWording || []) set.add(normalizeClaimText(term));
  }
  treatTermSet = set;
  return set;
}

/**
 * { ok, terms }. `site.regulatedClaims` turns disease names and treat wording on.
 * terms are { kind, term, id } for hits that are not an authorised claim's exact wording.
 */
export function checkCampaignClaims(text, site = {}) {
  const healthContext = site?.regulatedClaims === true;
  const claims = collectClaims(prepare(text), healthContext);
  return { ok: claims.length === 0, terms: claims };
}

/** Kinds whose product name is filled in by the shop system, not written as a letter. */
const PRODUCT_KINDS = new Set(['cart-recovery', 'back-in-stock', 'review-request']);

function kindKey(kind) {
  return typeof kind === 'string' ? kind.trim().slice(0, 40) : '';
}

/**
 * The check the lint route and the relay share. Substances always count. Disease names always
 * count for campaign and win-back (and for a kind that is not an automatic product kind).
 * Cart recovery, back-in-stock and review request follow `site.regulatedClaims` for disease names.
 * Treat wording follows that flag for every kind. Welcome, double-opt-in and test are not checked
 * (`checked: false`). Any other kind, including an unknown one, is checked.
 */
export function lintEmailClaims({ html = '', text = '', subject = '', kind, brand, sender, shop } = {}, site = {}) {
  if (isTransactionalKind(kind)) return { ok: true, terms: [], checked: false };
  const visible = visibleEmailText({
    html: typeof html === 'string' ? html : '',
    text: typeof text === 'string' ? text : '',
    subject: typeof subject === 'string' ? subject : '',
    extra: footerClaimText({ brand, sender, shop }),
  });
  const healthContext = site?.regulatedClaims === true || !PRODUCT_KINDS.has(kindKey(kind));
  const result = checkCampaignClaims(visible, { regulatedClaims: healthContext });
  if (site?.regulatedClaims === true) return { ...result, checked: true };
  const terms = result.terms.filter((hit) => !treatTerms().has(normalizeClaimText(hit.term)));
  return { ok: terms.length === 0, terms, checked: true };
}
