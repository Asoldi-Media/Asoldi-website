/**
 * Regulated-claims check for e-mail text. Substances count for every site. Disease and treat
 * wording count when the site's email row has regulatedClaims. A sentence that matches an
 * authorised claim word for word is not a hit, even when it names that claim's nutrient.
 */
import { findRegulatedTerms, matchAuthorisedClaim } from './seo-ops/claims/check.js';

function clean(value) {
  return String(value ?? '');
}

const LATIN1_NAMES = ('nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest '
  + 'Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig '
  + 'agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml').split(' ');
const NAMED = new Map(LATIN1_NAMES.map((name, i) => [name, String.fromCharCode(160 + i)]));
for (const [name, value] of Object.entries({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", ndash: '-', mdash: '-', hellip: '...', lsquo: "'", rsquo: "'", ldquo: '"', rdquo: '"', zwj: '', zwnj: '' })) NAMED.set(name, value);

function codePoint(n) {
  return Number.isInteger(n) && n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : ' ';
}

/** Named (Latin-1 set and the common punctuation ones) and numeric entities, up to two layers deep. */
export function decodeHtmlEntities(value) {
  let out = String(value ?? '');
  for (let pass = 0; pass < 2; pass += 1) {
    const next = out.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,9}));?/g, (whole, dec, hex, name) => {
      if (dec) return codePoint(Number(dec));
      if (hex) return codePoint(parseInt(hex, 16));
      return NAMED.has(name) ? NAMED.get(name) : whole;
    });
    if (next === out) break;
    out = next;
  }
  return out;
}

function stripHidden(value) {
  return String(value).replace(/[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g, '').replace(/\u00a0/g, ' ');
}

/** Visible words of an e-mail: the subject, the HTML with tags removed, and the text part. */
export function visibleEmailText({ html = '', text = '', subject = '' } = {}) {
  const fromHtml = decodeHtmlEntities(clean(html)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' '));
  const joined = [decodeHtmlEntities(subject), fromHtml, decodeHtmlEntities(text)].join('\n');
  // Zero-width characters and soft hyphens split a word for the eye of nobody and the scanner of everybody.
  return stripHidden(joined).replace(/[ \t]+\n/g, '\n').trim();
}

function sentencesOf(text) {
  const parts = String(text || '')
    .split(/\n+|(?<=[.!?])\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length ? parts : [];
}

/**
 * { ok, terms }. `site` is the email-sites row (regulatedClaims) or any object with that flag.
 * terms are { kind, term, id } for hits that are not an authorised claim's exact wording.
 */
export function checkCampaignClaims(text, site = {}) {
  const healthContext = site?.regulatedClaims === true;
  const claims = [];
  const seen = new Set();
  for (const sentence of sentencesOf(stripHidden(decodeHtmlEntities(text)))) {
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
 * The same check on the subject, the HTML and the text part, read as the recipient would
 * see them (tags, comments and scripts removed, entities decoded). `site.regulatedClaims`
 * gates disease and treat wording; a substance counts for every site.
 */
export function lintEmailClaims({ html = '', text = '', subject = '' } = {}, site = {}) {
  return checkCampaignClaims(visibleEmailText({
    html: typeof html === 'string' ? html : '',
    text: typeof text === 'string' ? text : '',
    subject: typeof subject === 'string' ? subject : '',
  }), site);
}
