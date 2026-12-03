/**
 * Accept or reject one blog draft. The brief is the local-blog brief plus:
 *   keyword        must stand in the title and the first paragraph, and at most twice in the post
 *   h2Count        exact number of h2 headings, clamped to 2..3; when omitted, two or three
 *   allowLinks[]   hrefs the post may use (contactPath and networkLinks count too)
 *   networkLinks[] partner hrefs; more than one rejects
 *   places[]       each name at most twice, and a trailing genitive -s counts
 *   industry       passed to the claims check, with productFacts
 *   regulated      when set, or when the industry is regulated, any claims failure rejects
 * A missing or failed claims extractor rejects the draft (fail closed). A regulated
 * substance or disease wording rejects it even when the industry is not health.
 * An ordinary sentence the extractor returns is not, by itself, a rejection.
 * Named and numeric HTML entities are decoded before the text checks.
 */

import { decodeHtmlEntities } from '../email-claims.js';
import { checkClaims, findRegulatedTerms, isRegulatedIndustry } from './claims/check.js';

export const WORD_MIN = 600;
export const WORD_MAX = 1300;
const H2_DEFAULT = Object.freeze({ min: 2, max: 3 });

function plain(html) {
  return decodeHtmlEntities(String(html ?? '').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

export function countWords(html) {
  const text = plain(html);
  if (!text) return 0;
  return text.split(/\s+/).filter(Boolean).length;
}

export function h2Count(html) {
  return (String(html ?? '').match(/<h2\b/gi) || []).length;
}

/** Text of the first paragraph, or the text before the first h2 when there is no p. */
export function firstParagraph(html) {
  const source = String(html ?? '');
  const match = source.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i);
  if (match) return plain(match[1]);
  return plain(source.split(/<h2\b/i)[0]);
}

function norm(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

function escapeRe(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** How many times the phrase stands on its own, case-insensitive, across letters of any script. */
export function countPhrase(text, phrase) {
  const needle = norm(phrase);
  if (!needle) return 0;
  const hay = norm(text);
  const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(needle)}(?![\\p{L}\\p{N}])`, 'gu');
  return (hay.match(re) || []).length;
}

function list(value) {
  return (Array.isArray(value) ? value : []).map((item) => String(item ?? '').trim()).filter(Boolean);
}

const ALLOWED_TAGS = new Set(['p', 'h2', 'h3', 'ul', 'ol', 'li', 'strong', 'em', 'a', 'br', 'blockquote']);
const BANNED_ATTR = new Set(['src', 'action', 'formaction', 'style']);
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
 * hrefs are values of an attribute named exactly href (decoded).
 * blocked is a tag outside the allow-list, or an on*, src, action, formaction or style attribute.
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
      if (attr === 'href') hrefs.push(decodeHtmlEntities(value).trim());
      else if (attr.startsWith('on') || BANNED_ATTR.has(attr)) blocked = true;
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
  return withSlashVariants([...list(brief.allowLinks), ...list(brief.networkLinks), String(brief.contactPath || '').trim()]);
}

export function hrefAllowed(href, brief = {}) {
  const value = String(href ?? '').trim();
  if (!value) return false;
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
  const needle = norm(place);
  if (!needle) return 0;
  const hay = norm(text);
  const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(needle)}s?(?![\\p{L}\\p{N}])`, 'gu');
  return (hay.match(re) || []).length;
}

function productFactsOf(brief) {
  const facts = brief.productFacts;
  return facts && typeof facts === 'object' && !Array.isArray(facts) ? facts : {};
}

function reject(reason, detail = '') {
  return { ok: false, reason, detail: String(detail || '') };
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
  if (!draft || typeof draft !== 'object' || !String(draft.title || '').trim() || !String(draft.html || '').trim()) {
    return reject('empty');
  }
  const title = String(draft.title).trim();
  const html = String(draft.html).trim();
  const keyword = String(brief.keyword || '').trim();
  const titleText = decodeHtmlEntities(title);
  const body = plain(html);
  const claimsText = `${titleText}\n${body}`;
  if (countPhrase(titleText, keyword) < 1) return reject('keyword-title');
  if (countPhrase(firstParagraph(html), keyword) < 1) return reject('keyword-lead');
  if (countPhrase(claimsText, keyword) > 2) return reject('keyword-count');
  const words = countWords(html);
  if (words < WORD_MIN || words > WORD_MAX) return reject('length', String(words));
  const headings = h2Count(html);
  if (!h2Ok(headings, brief)) return reject('h2-count', String(headings));
  const found = linkFindings(html);
  if (found.blocked) return reject('link');
  const hrefs = found.hrefs;
  if (hrefs.some((href) => !hrefAllowed(href, brief))) return reject('link');
  const network = withSlashVariants(list(brief.networkLinks));
  const networkCount = hrefs.filter((href) => network.has(String(href).trim())).length;
  if (networkCount > 1) return reject('network-link', String(networkCount));
  for (const place of list(brief.places)) {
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
  if ((brief.regulated === true || isRegulatedIndustry(brief.industry)) && checked.ok === false) {
    const row = checked.reasons[0] || {};
    return reject(String(row.code || 'claims'), row.detail || '');
  }
  const substance = checked.reasons.find((row) => row.code === 'regulated-substance');
  if (substance) return reject('regulated-substance', substance.detail);
  const disease = checked.reasons.find((row) => row.code === 'disease-claim');
  if (disease) return reject('disease-claim', disease.detail);
  const blocked = blockedWording(claimsText);
  if (blocked?.kind === 'substance') return reject('regulated-substance', blocked.term);
  if (blocked?.kind === 'disease') return reject('disease-claim', blocked.term);
  return { ok: true, post: { title, html, keyword } };
}
