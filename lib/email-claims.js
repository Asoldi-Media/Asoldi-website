/**
 * Regulated-claims check for e-mail text. Substances and disease names count for every site.
 * Treat wording counts when the site's email row has regulatedClaims, so an ordinary shop can
 * say it treats an order. A sentence that matches an authorised claim word for word is not a
 * hit, even when it names that claim's nutrient. The lint route and the relay both call
 * lintEmailClaims with that row.
 */
import { isMarketingKind, scanMarkup } from './email-relay.js';
import { findRegulatedTerms, matchAuthorisedClaim, normalizeClaimText } from './seo-ops/claims/check.js';
import { loadClaimsData } from './seo-ops/claims/data.js';

function clean(value) {
  return String(value ?? '');
}

const LATIN1_NAMES = ('nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest '
  + 'Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig '
  + 'agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml').split(' ');
const NAMED = new Map(LATIN1_NAMES.map((name, i) => [name, String.fromCharCode(160 + i)]));
for (const [name, value] of Object.entries({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", ndash: '-', mdash: '-', hellip: '...', lsquo: "'", rsquo: "'", ldquo: '"', rdquo: '"',
  zwj: '\u200d', zwnj: '\u200c',
  ZeroWidthSpace: '\u200b', NoBreak: '\u2060',
  NegativeThinSpace: '\u200b', NegativeMediumSpace: '\u200b', NegativeThickSpace: '\u200b', NegativeVeryThinSpace: '\u200b',
  InvisibleTimes: '\u2062', InvisibleComma: '\u2063', InvisiblePlus: '\u2064', ic: '\u2063',
})) NAMED.set(name, value);

function codePoint(n) {
  return Number.isInteger(n) && n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : ' ';
}

/**
 * Named and numeric entities, up to two layers deep. Names may be 31 characters (the HTML5
 * maximum). A named entity this decoder does not know is deleted, so it cannot split a word.
 */
export function decodeHtmlEntities(value) {
  let out = String(value ?? '');
  for (let pass = 0; pass < 2; pass += 1) {
    const next = out.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{0,30}))(;?)/g, (whole, dec, hex, name, semi) => {
      if (dec) return codePoint(Number(dec));
      if (hex) return codePoint(parseInt(hex, 16));
      if (NAMED.has(name)) return NAMED.get(name);
      return semi ? '' : whole;
    });
    if (next === out) break;
    out = next;
  }
  return out;
}

function stripHidden(value) {
  // U+034F and the other default-ignorable characters are invisible joiners. NBSP is a space.
  return String(value).replace(/\p{Default_Ignorable_Code_Point}/gu, '').replace(/\u00a0/g, ' ');
}

// Cyrillic а е о р с у х і ј к м н т в and the Greek letters that look like the same Latin ones.
const CONFUSABLES = new Map([
  ['\u0410', 'a'], ['\u0430', 'a'], ['\u0391', 'a'], ['\u03b1', 'a'],
  ['\u0415', 'e'], ['\u0435', 'e'], ['\u0395', 'e'], ['\u03b5', 'e'],
  ['\u041e', 'o'], ['\u043e', 'o'], ['\u039f', 'o'], ['\u03bf', 'o'],
  ['\u0420', 'p'], ['\u0440', 'p'], ['\u03a1', 'p'], ['\u03c1', 'p'],
  ['\u0421', 'c'], ['\u0441', 'c'], ['\u03f9', 'c'], ['\u03f2', 'c'],
  ['\u0423', 'y'], ['\u0443', 'y'], ['\u03a5', 'y'], ['\u03c5', 'y'],
  ['\u0425', 'x'], ['\u0445', 'x'], ['\u03a7', 'x'], ['\u03c7', 'x'],
  ['\u0406', 'i'], ['\u0456', 'i'], ['\u0399', 'i'], ['\u03b9', 'i'],
  ['\u0408', 'j'], ['\u0458', 'j'],
  ['\u041a', 'k'], ['\u043a', 'k'], ['\u039a', 'k'], ['\u03ba', 'k'],
  ['\u041c', 'm'], ['\u043c', 'm'], ['\u039c', 'm'],
  ['\u041d', 'h'], ['\u043d', 'h'], ['\u0397', 'h'],
  ['\u0422', 't'], ['\u0442', 't'], ['\u03a4', 't'], ['\u03c4', 't'],
  ['\u0412', 'b'], ['\u0432', 'b'], ['\u0392', 'b'],
  ['\u039d', 'n'],
]);
const CONFUSABLE_RE = new RegExp(`[${[...CONFUSABLES.keys()].join('')}]`, 'g');

function foldConfusables(value) {
  return String(value).normalize('NFKC').replace(CONFUSABLE_RE, (ch) => CONFUSABLES.get(ch));
}

/** Visible words of an e-mail: the subject, the HTML as a mail client shows it, and the text part. */
export function visibleEmailText({ html = '', text = '', subject = '' } = {}) {
  const fromHtml = scanMarkup(clean(html)).visible;
  const joined = [decodeHtmlEntities(subject), decodeHtmlEntities(fromHtml), decodeHtmlEntities(text)].join('\n');
  return stripHidden(joined).replace(/[ \t]+\n/g, '\n').trim();
}

function sentencesOf(text) {
  const parts = String(text || '')
    .split(/\n+|(?<=[.!?])\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length ? parts : [];
}

function prepare(text) {
  return foldConfusables(stripHidden(decodeHtmlEntities(text)));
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
 * { ok, terms }. `site` is the email-sites row (regulatedClaims) or any object with that flag.
 * terms are { kind, term, id } for hits that are not an authorised claim's exact wording.
 * The whole text is scanned once; sentences are only split when that scan found a hit.
 * Disease names and treat wording both follow `regulatedClaims` here. lintEmailClaims is the
 * e-mail rule: disease names always count, and treat wording follows the flag.
 */
export function checkCampaignClaims(text, site = {}) {
  const healthContext = site?.regulatedClaims === true;
  const prepared = prepare(text);
  if (!findRegulatedTerms(prepared, { healthContext }).length) return { ok: true, terms: [] };
  const claims = [];
  const seen = new Set();
  for (const sentence of sentencesOf(prepared)) {
    if (matchAuthorisedClaim(sentence)) continue;
    for (const hit of findRegulatedTerms(sentence, { healthContext })) {
      const key = `${hit.kind}|${hit.id}|${hit.term}`;
      if (seen.has(key)) continue;
      seen.add(key);
      claims.push({ kind: hit.kind, term: hit.term, id: String(hit.id) });
    }
  }
  return { ok: claims.length === 0, terms: claims };
}

/**
 * The check the lint route and the relay share. Substances and disease names always count.
 * Treat wording counts only when `site.regulatedClaims` is set. A transactional kind
 * (welcome, double-opt-in, test) is not checked. An empty kind is checked, so a lint call
 * that does not name a kind still reads the text.
 */
export function lintEmailClaims({ html = '', text = '', subject = '', kind } = {}, site = {}) {
  if (kind !== undefined && kind !== null && String(kind).trim() !== '' && !isMarketingKind(kind)) {
    return { ok: true, terms: [] };
  }
  const result = checkCampaignClaims(visibleEmailText({
    html: typeof html === 'string' ? html : '',
    text: typeof text === 'string' ? text : '',
    subject: typeof subject === 'string' ? subject : '',
  }), { regulatedClaims: true });
  if (site?.regulatedClaims === true) return result;
  const terms = result.terms.filter((hit) => !treatTerms().has(normalizeClaimText(hit.term)));
  return { ok: terms.length === 0, terms };
}
