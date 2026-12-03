/**
 * Accept or reject one blog draft. The brief is the local-blog brief plus:
 *   keyword        must stand in the title and the first paragraph, and at most twice in the post
 *   h2Count        exact number of h2 headings; when omitted, two or three
 *   allowLinks[]   hrefs the post may use (contactPath and networkLinks count too)
 *   networkLinks[] partner hrefs; more than one rejects
 *   places[]       each name at most twice
 *   industry       passed to the claims check
 * A missing or failed claims extractor rejects the draft (fail closed). A regulated
 * substance or disease wording rejects it even when the industry is not health.
 * An ordinary sentence the extractor returns is not, by itself, a rejection.
 */

import { checkClaims, findRegulatedTerms } from './claims/check.js';

export const WORD_MIN = 600;
export const WORD_MAX = 1300;
const H2_DEFAULT = Object.freeze({ min: 2, max: 3 });

function plain(html) {
  return String(html ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(?:#\d+|#x[\da-f]+|[a-z]+);/gi, ' ')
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

function hrefOf(tag) {
  const match = String(tag || '').match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i);
  return (match?.[1] || match?.[2] || match?.[3] || '').trim();
}

export function linkHrefs(html) {
  const out = [];
  for (const tag of String(html ?? '').match(/<a\b[^>]*>/gi) || []) out.push(hrefOf(tag));
  return out;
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

function h2Ok(count, brief) {
  if (Number.isInteger(brief.h2Count)) return count === brief.h2Count;
  return count >= H2_DEFAULT.min && count <= H2_DEFAULT.max;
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
  const body = plain(html);
  if (countPhrase(title, keyword) < 1) return reject('keyword-title');
  if (countPhrase(firstParagraph(html), keyword) < 1) return reject('keyword-lead');
  if (countPhrase(`${title}\n${body}`, keyword) > 2) return reject('keyword-count');
  const words = countWords(html);
  if (words < WORD_MIN || words > WORD_MAX) return reject('length', String(words));
  const headings = h2Count(html);
  if (!h2Ok(headings, brief)) return reject('h2-count', String(headings));
  const hrefs = linkHrefs(html);
  if (hrefs.some((href) => !hrefAllowed(href, brief))) return reject('link');
  const network = withSlashVariants(list(brief.networkLinks));
  const networkCount = hrefs.filter((href) => network.has(String(href).trim())).length;
  if (networkCount > 1) return reject('network-link', String(networkCount));
  for (const place of list(brief.places)) {
    if (countPhrase(`${title}\n${body}`, place) > 2) return reject('place', place);
  }
  if (typeof extract !== 'function') return reject('extractor-error');
  let checked;
  try {
    checked = await checkClaims(`${title}\n${html}`, { industry: brief.industry || '', extract });
  } catch {
    return reject('extractor-error');
  }
  if (!checked || checked.reasons.some((row) => row.code === 'extractor-error')) return reject('extractor-error');
  const substance = checked.reasons.find((row) => row.code === 'regulated-substance');
  if (substance) return reject('regulated-substance', substance.detail);
  const disease = checked.reasons.find((row) => row.code === 'disease-claim');
  if (disease) return reject('disease-claim', disease.detail);
  const blocked = blockedWording(`${title}\n${body}`);
  if (blocked?.kind === 'substance') return reject('regulated-substance', blocked.term);
  if (blocked?.kind === 'disease') return reject('disease-claim', blocked.term);
  return { ok: true, post: { title, html, keyword } };
}
