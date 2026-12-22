/**
 * Accept or reject one blog draft. The brief is the local-blog brief plus:
 *   keyword        must stand in the title and the first paragraph, and at most twice in the post
 *   h2Count        exact number of h2 headings, clamped to 2..3; when omitted, two or three
 *   allowLinks[]   hrefs the post may use (contactPath and networkLinks count too)
 *   networkLinks[] partner hrefs; more than one rejects
 *   places[]       each name at most twice, and a trailing genitive -s counts
 *   industry       passed to the claims check, with productFacts
 *   regulated      the flag, a regulated industry, approval asoldi+client, or a claimsPolicy
 * A missing or failed claims extractor rejects the draft (fail closed). A regulated
 * substance or disease wording rejects it even when the industry is not health.
 * An ordinary sentence the extractor returns is not, by itself, a rejection.
 * Named and numeric HTML entities are decoded before the text checks. A common
 * named entity written with a semicolon is kept, as is a numeric reference that
 * decodes to a printable character. Any other name, an unterminated reference,
 * or a reference that decodes to a non-printable character rejects
 * the draft, and the matched text is the detail. Only a real tag opener
 * (< plus a letter, / and a letter, ! or ?) is stripped, so a bare < stays.
 * Inline tags (a, strong, em, b, i, span), comments, and end tags are removed
 * with no space; other start tags and br become a space. The same text is also
 * read with every tag removed and no space left, so a blocked word split by a
 * stray tag is seen.
 * A comment or processing instruction is refused.
 * A title that contains < is rejected. The only allowed attribute is href on a.
 * condition-unmet is rejected on every brief, and so is an unauthorised
 * statement that names a nutrient or a regulated term. Any other claims failure
 * is rejected when the brief is regulated: the flag, a regulated industry,
 * approval asoldi+client, or a claimsPolicy object.
 */

import { decodeHtmlEntities } from '../email-claims.js';
import { checkClaims, findRegulatedTerms, isRegulatedIndustry, mentionsNutrient } from './claims/check.js';

export const WORD_MIN = 600;
export const WORD_MAX = 1300;
const H2_DEFAULT = Object.freeze({ min: 2, max: 3 });

const INLINE_TAGS = new Set(['a', 'strong', 'em', 'b', 'i', 'span']);

/** Invisible and control characters in title or text. Tab, line feed and carriage return stay. */
const BLOCKED_TEXT = /(?![\t\n\r])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\uFFFD]/u;

function hasBlockedText(value) {
  return BLOCKED_TEXT.test(String(value ?? ''));
}

/** Lowercase names a draft may keep. shy stays so a soft hyphen cannot hide a repeated keyword. */
const ALLOWED_NAMED = new Set([
  'amp', 'lt', 'gt', 'quot', 'apos', 'nbsp', 'ndash', 'mdash', 'hellip',
  'laquo', 'raquo', 'lsquo', 'rsquo', 'ldquo', 'rdquo',
  'aelig', 'oslash', 'aring', 'euro', 'copy', 'shy',
]);

/** Length of one kept entity at the start, including its semicolon. 0 when it is refused. */
function knownEntityLength(text) {
  const match = /^&(?:#(?:[xX][0-9a-fA-F]{1,6}|[0-9]{1,7})|([A-Za-z][A-Za-z0-9]{1,31}));/.exec(text);
  if (!match) return 0;
  const raw = match[0];
  const decoded = decodeHtmlEntities(raw);
  if (decoded === raw) return 0;
  // A numeric reference the decoder cannot place becomes U+FFFD and is not a real character.
  if (decoded.includes('\uFFFD')) return 0;
  const name = match[1];
  if (name) return ALLOWED_NAMED.has(name.toLowerCase()) ? raw.length : 0;
  // Controls and format characters, including the invisible and zero-width set.
  if (/\p{C}/u.test(decoded)) return 0;
  return raw.length;
}

/** An unknown or unterminated entity at the start, or ''. A bare "&x" is the character itself. */
function entityAttempt(text) {
  if (text[1] === '#') {
    let j = 2;
    while (j < text.length && /[0-9A-Za-z]/.test(text[j])) j += 1;
    if (text[j] === ';') j += 1;
    return text.slice(0, j);
  }
  if (!isNameStart(text[1] || '')) return '';
  let j = 2;
  while (j < text.length && /[A-Za-z0-9]/.test(text[j])) j += 1;
  if (text[j] === ';') j += 1;
  if (j === 2) return '';
  return text.slice(0, j);
}

function leftoverEntity(text) {
  const source = String(text ?? '');
  let i = 0;
  while (i < source.length) {
    const at = source.indexOf('&', i);
    if (at < 0) return '';
    const known = knownEntityLength(source.slice(at));
    if (known) {
      i = at + known;
      continue;
    }
    const bad = entityAttempt(source.slice(at));
    if (bad) return bad;
    i = at + 1;
  }
  return '';
}

/** A real tag: <letter, </letter, <! or <?. A bare < (as in "<3" or "a < b") is text. */
function isTagOpener(source, index) {
  const next = source[index + 1] || '';
  if (isNameStart(next) || next === '!' || next === '?') return true;
  return next === '/' && isNameStart(source[index + 2] || '');
}

function elementName(source, lt) {
  let j = lt + 1;
  if (source[j] === '/') j += 1;
  const start = j;
  while (j < source.length) {
    const ch = source[j];
    const ok = j === start ? isNameStart(ch) : (isNameStart(ch) || (ch >= '0' && ch <= '9'));
    if (!ok) break;
    j += 1;
  }
  return source.slice(start, j).toLowerCase();
}

/** Inline tags, comments, and end tags leave no space, so a word split by a stray end tag stays one word. */
function tagGap(source, lt, tight) {
  if (tight) return '';
  const next = source[lt + 1] || '';
  if (next === '!' || next === '?' || next === '/') return '';
  if (INLINE_TAGS.has(elementName(source, lt))) return '';
  return ' ';
}

export function stripTags(html, tight = false) {
  const source = String(html ?? '');
  let out = '';
  let i = 0;
  while (i < source.length) {
    const lt = source.indexOf('<', i);
    if (lt < 0) {
      out += source.slice(i);
      break;
    }
    out += source.slice(i, lt);
    if (!isTagOpener(source, lt)) {
      out += '<';
      i = lt + 1;
      continue;
    }
    const gt = source.indexOf('>', lt + 1);
    if (gt < 0) {
      out += source.slice(lt);
      break;
    }
    out += tagGap(source, lt, tight);
    i = gt + 1;
  }
  return out;
}

function plain(html) {
  return decodeHtmlEntities(stripTags(html))
    .replace(/\s+/g, ' ')
    .trim();
}

function surfaceOf(title, html) {
  const titleText = decodeHtmlEntities(String(title || '').trim());
  const body = plain(html);
  return { titleText, body, text: `${titleText}\n${body}` };
}

/** The title and body acceptDraft checks, so a later scan sees the same words. */
export function draftClaimsText(draft = {}) {
  return surfaceOf(draft?.title, draft?.html).text;
}

export function countWords(html) {
  const text = plain(html);
  if (!text) return 0;
  return text.split(/\s+/).filter(Boolean).length;
}

export function h2Count(html) {
  return (String(html ?? '').match(/<h2\b/gi) || []).length;
}

/** Text of the first paragraph, or the text before the first h2 when there is no closed p. */
export function firstParagraph(html) {
  const source = String(html ?? '');
  const open = source.search(/<p\b/i);
  if (open >= 0) {
    const gt = source.indexOf('>', open);
    if (gt >= 0) {
      const rest = source.slice(gt + 1);
      const closeRel = rest.search(/<\/p>/i);
      if (closeRel >= 0) return plain(rest.slice(0, closeRel));
    }
  }
  const h2 = source.search(/<h2\b/i);
  return plain(h2 < 0 ? source : source.slice(0, h2));
}

function norm(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/\p{Cf}+/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRe(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Longest keyword, longest place and most places the checks read. The generator folds to the same caps. */
export const MAX_KEYWORD_CHARS = 120;
export const MAX_PLACE_CHARS = 80;
export const MAX_PLACES = 20;

/** The phrase matcher, or null when the needle cannot be built into a pattern. Never throws. */
function phraseRegex(needle, suffix = '') {
  try {
    return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(needle)}${suffix}(?![\\p{L}\\p{N}])`, 'gu');
  } catch {
    return null;
  }
}

/** The keyword the checks use: as text, trimmed, then cut to MAX_KEYWORD_CHARS. */
function cappedKeyword(value) {
  return safeText(value).trim().slice(0, MAX_KEYWORD_CHARS);
}

/** How many times the phrase stands on its own, case-insensitive, across letters of any script. */
export function countPhrase(text, phrase) {
  const needle = norm(cappedKeyword(phrase));
  if (!needle) return 0;
  const hay = norm(text);
  const re = phraseRegex(needle);
  if (!re) return 0;
  return (hay.match(re) || []).length;
}

/** Most items of a brief list that are read, whatever its length says (a sparse array may claim 2**32 - 1). */
const MAX_LIST_ITEMS = 1000;

/** Trimmed non-empty strings of a list. An unreadable list or item (throwing getter, toString or length) is dropped. */
function list(value) {
  const out = [];
  try {
    if (!Array.isArray(value)) return out;
    const length = Math.min(value.length, MAX_LIST_ITEMS);
    for (let i = 0; i < length; i += 1) {
      try {
        const text = String(value[i] ?? '').trim();
        if (text) out.push(text);
      } catch {
        // an unreadable item is dropped
      }
    }
  } catch {
    // an unreadable list is empty
  }
  return out;
}

const ALLOWED_TAGS = new Set(['p', 'h2', 'h3', 'ul', 'ol', 'li', 'strong', 'em', 'a', 'br', 'blockquote']);
const TAG_SPACE = new Set([' ', '\t', '\n', '\r', '\f']);

function isNameStart(ch) {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
}

/** One start tag from the character after '<', read the way an HTML tokenizer reads attributes. */
function readTag(source, from) {
  const n = source.length;
  let j = from;
  while (j < n && !TAG_SPACE.has(source[j]) && source[j] !== '>' && source[j] !== '/') j += 1;
  const name = source.slice(from, j).toLowerCase();
  const attrs = [];
  while (j < n && source[j] !== '>') {
    if (TAG_SPACE.has(source[j]) || source[j] === '/') {
      j += 1;
      continue;
    }
    const nameStart = j;
    while (j < n && !TAG_SPACE.has(source[j]) && source[j] !== '>' && source[j] !== '/' && !(source[j] === '=' && j > nameStart)) j += 1;
    const attrName = source.slice(nameStart, j).toLowerCase();
    let k = j;
    while (k < n && TAG_SPACE.has(source[k])) k += 1;
    let value = '';
    if (source[k] === '=') {
      k += 1;
      while (k < n && TAG_SPACE.has(source[k])) k += 1;
      const quote = source[k];
      if (quote === '"' || quote === "'") {
        const close = source.indexOf(quote, k + 1);
        value = source.slice(k + 1, close < 0 ? n : close);
        k = close < 0 ? n : close + 1;
      } else {
        const start = k;
        while (k < n && !TAG_SPACE.has(source[k]) && source[k] !== '>') k += 1;
        value = source.slice(start, k);
      }
      j = k;
    }
    if (attrName) attrs.push([attrName, value]);
  }
  return { name, attrs, end: j };
}

/**
 * Start tags of a draft.
 * hrefs are values of an attribute named exactly href on an a (decoded).
 * blocked is a tag outside the allow-list, an end tag whose name is not allowed
 * (or whose "</" is not followed by a letter), or any attribute other than href on an a.
 */
export function linkFindings(html) {
  const source = String(html ?? '');
  const hrefs = [];
  let blocked = false;
  let i = 0;
  while (i < source.length) {
    const lt = source.indexOf('<', i);
    if (lt < 0) break;
    const next = source[lt + 1] || '';
    if (next === '/') {
      if (!isNameStart(source[lt + 2] || '') || !ALLOWED_TAGS.has(elementName(source, lt))) blocked = true;
      const gt = source.indexOf('>', lt + 2);
      i = gt < 0 ? source.length : gt + 1;
      continue;
    }
    if (next === '!' || next === '?') {
      blocked = true;
      const gt = source.indexOf('>', lt + 2);
      i = gt < 0 ? source.length : gt + 1;
      continue;
    }
    if (!isNameStart(next)) {
      i = lt + 1;
      continue;
    }
    const tag = readTag(source, lt + 1);
    if (!ALLOWED_TAGS.has(tag.name)) blocked = true;
    for (const [attr, value] of tag.attrs) {
      if (tag.name === 'a' && attr === 'href') hrefs.push(decodeHtmlEntities(value).trim());
      else blocked = true;
    }
    i = tag.end + 1;
  }
  return { hrefs, blocked };
}

export function linkHrefs(html) {
  return linkFindings(html).hrefs;
}

function withSlashVariants(hrefs) {
  const set = new Set();
  for (const href of hrefs) {
    if (!href) continue;
    set.add(href);
    if (href.endsWith('/') && href.length > 1) set.add(href.slice(0, -1));
    else set.add(`${href}/`);
  }
  return set;
}

function allowedSet(brief) {
  return withSlashVariants([...list(brief.allowLinks), ...list(brief.networkLinks), safeText(brief.contactPath).trim()]);
}

function hrefShapeOk(value) {
  if (value.startsWith('/')) return true;
  const lower = value.toLowerCase();
  return lower.startsWith('http://') || lower.startsWith('https://');
}

export function hrefAllowed(href, brief = {}) {
  const value = String(href ?? '').trim();
  if (!value || !hrefShapeOk(value)) return false;
  return allowedSet(brief).has(value);
}

/** An integer h2Count brought into 2..3. Anything else means "two or three". */
export function clampH2Count(value) {
  if (!Number.isInteger(value)) return null;
  if (value < H2_DEFAULT.min) return H2_DEFAULT.min;
  if (value > H2_DEFAULT.max) return H2_DEFAULT.max;
  return value;
}

function h2Ok(count, brief) {
  const exact = clampH2Count(brief.h2Count);
  if (exact == null) return count >= H2_DEFAULT.min && count <= H2_DEFAULT.max;
  return count === exact;
}

/** Place names, plus a Norwegian genitive that only adds -s. */
function countPlace(text, place) {
  const needle = norm(safeText(place).slice(0, MAX_PLACE_CHARS));
  if (!needle) return 0;
  const hay = norm(text);
  const re = phraseRegex(needle, 's?');
  if (!re) return 0;
  return (hay.match(re) || []).length;
}

/** At most MAX_PLACES places, each cut to MAX_PLACE_CHARS, read without mapping an unbounded list. */
function placesOf(brief) {
  const source = Array.isArray(brief.places) ? brief.places : [];
  const out = [];
  const length = Math.min(source.length, MAX_LIST_ITEMS);
  for (let i = 0; i < length && out.length < MAX_PLACES; i += 1) {
    const text = safeText(source[i]).slice(0, MAX_PLACE_CHARS).trim();
    if (text) out.push(text);
  }
  return out;
}

/** The places to check, or null when the list cannot be read (the draft is then refused). */
function readPlaces(brief) {
  try {
    return placesOf(brief);
  } catch {
    return null;
  }
}

function productFactsOf(brief) {
  const facts = brief.productFacts;
  return facts && typeof facts === 'object' && !Array.isArray(facts) ? facts : {};
}

/** String(value) that never throws, for objects without a prototype or a broken toString. */
function safeText(value) {
  try {
    return String(value ?? '');
  } catch {
    return '';
  }
}

function reject(reason, detail = '') {
  return { ok: false, reason, detail: String(detail || '') };
}

function readsRegulated(brief) {
  if (!brief || typeof brief !== 'object' || Array.isArray(brief)) return false;
  if (brief.regulated === true) return true;
  if (brief.approval === 'asoldi+client') return true;
  const policy = brief.claimsPolicy;
  if (typeof policy === 'string' && policy.trim()) return true;
  if (policy && typeof policy === 'object' && !Array.isArray(policy)) return true;
  return isRegulatedIndustry(brief.industry);
}

/** Regulated by the flag, the industry, an asoldi+client approval, or a claims policy object.
 * A v2 wrapper { version, brief, approval, claimsPolicy } is read the same way. */
export function isRegulatedBrief(brief = {}) {
  if (readsRegulated(brief)) return true;
  if (!brief || typeof brief !== 'object' || Array.isArray(brief) || brief.version == null) return false;
  const inner = brief.brief;
  if (!inner || inner === brief) return false;
  return readsRegulated(inner);
}

function namesNutrientOrRegulated(text) {
  return mentionsNutrient(text) || findRegulatedTerms(text, { healthContext: true }).length > 0;
}

/** A substance or disease hit, or null. Disease wording counts even outside a health industry. */
export function blockedWording(text) {
  const hit = findRegulatedTerms(text, { healthContext: true }).find((row) => row.kind === 'substance' || row.kind === 'disease');
  return hit ? { kind: hit.kind, term: hit.term } : null;
}

/**
 * @returns {Promise<{ok: true, post: {title: string, html: string, keyword: string}} | {ok: false, reason: string, detail: string}>}
 */
export async function acceptDraft(draft, { brief = {}, extract } = {}) {
  try {
    return await judgeDraft(draft, { brief, extract });
  } catch {
    // a brief or draft that cannot be read (throwing getter, Proxy) is refused, never thrown
    return reject('brief-invalid');
  }
}

async function judgeDraft(draft, { brief = {}, extract } = {}) {
  if (!brief || typeof brief !== 'object' || Array.isArray(brief)) return reject('brief-invalid');
  const htmlSource = safeText(draft && typeof draft === 'object' ? draft.html : '');
  if (htmlSource.length > 100000) return reject('too_long');
  const titleSource = safeText(draft && typeof draft === 'object' ? draft.title : '');
  if (hasBlockedText(titleSource) || hasBlockedText(stripTags(htmlSource))) return reject('control');
  const html = htmlSource.trim();
  if (!draft || typeof draft !== 'object' || !titleSource.trim() || !html) {
    return reject('empty');
  }
  const title = titleSource.trim();
  const keyword = safeText(brief.keyword).trim();
  if (keyword !== cappedKeyword(keyword) || !phraseRegex(norm(cappedKeyword(keyword)) || 'x')) return reject('keyword-invalid');
  const visible = stripTags(html);
  const { titleText, text: claimsText } = surfaceOf(title, html);
  if (titleText.includes('<')) return reject('title');
  const entity = leftoverEntity(title) || leftoverEntity(visible);
  if (entity) return reject('entity', entity);
  if (countPhrase(titleText, keyword) < 1) return reject('keyword-title');
  if (countPhrase(firstParagraph(html), keyword) < 1) return reject('keyword-lead');
  if (countPhrase(claimsText, keyword) > 2) return reject('keyword-count');
  const words = countWords(html);
  if (words < WORD_MIN || words > WORD_MAX) return reject('length', String(words));
  const headings = h2Count(html);
  if (!h2Ok(headings, brief)) return reject('h2-count', String(headings));
  const glued = `${titleText}\n${decodeHtmlEntities(stripTags(html, true)).replace(/\s+/g, ' ').trim()}`;
  const blocked = blockedWording(claimsText) || blockedWording(glued);
  if (blocked?.kind === 'substance') return reject('regulated-substance', blocked.term);
  if (blocked?.kind === 'disease') return reject('disease-claim', blocked.term);
  const found = linkFindings(html);
  if (found.blocked) return reject('link');
  const hrefs = found.hrefs;
  if (hrefs.some((href) => !hrefAllowed(href, brief))) return reject('link');
  const network = withSlashVariants(list(brief.networkLinks));
  const networkCount = hrefs.filter((href) => network.has(String(href).trim())).length;
  if (networkCount > 1) return reject('network-link', String(networkCount));
  const places = readPlaces(brief);
  if (places === null) return reject('brief-invalid');
  for (const place of places) {
    if (countPlace(claimsText, place) > 2) return reject('place', place);
  }
  if (typeof extract !== 'function') return reject('extractor-error');
  let checked;
  try {
    checked = await checkClaims(claimsText, {
      industry: brief.industry || '',
      productFacts: productFactsOf(brief),
      extract,
    });
  } catch {
    return reject('extractor-error');
  }
  if (!checked || checked.reasons.some((row) => row.code === 'extractor-error')) return reject('extractor-error');
  if (isRegulatedBrief(brief) && checked.ok === false) {
    const row = checked.reasons[0] || {};
    return reject(String(row.code || 'claims'), row.detail || '');
  }
  const unmet = checked.reasons.find((row) => row.code === 'condition-unmet');
  if (unmet) return reject('condition-unmet', unmet.detail || '');
  const loose = checked.reasons.find((row) => row.code === 'unauthorised-claim' && namesNutrientOrRegulated(row.detail));
  if (loose) return reject('unauthorised-claim', loose.detail || '');
  const substance = checked.reasons.find((row) => row.code === 'regulated-substance');
  if (substance) return reject('regulated-substance', substance.detail);
  const disease = checked.reasons.find((row) => row.code === 'disease-claim');
  if (disease) return reject('disease-claim', disease.detail);
  return { ok: true, post: { title, html, keyword } };
}
