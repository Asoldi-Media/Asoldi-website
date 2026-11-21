/**
 * Regulated-claims check for e-mail text. Substances count for every site. Disease and treat
 * wording count when the site's email row has regulatedClaims. A sentence that matches an
 * authorised claim word for word is not a hit, even when it names that claim's nutrient.
 */
import { findRegulatedTerms, matchAuthorisedClaim } from './seo-ops/claims/check.js';

function clean(value) {
  return String(value ?? '');
}

/** Visible words of an e-mail: the subject, the HTML with tags removed, and the text part. */
export function visibleEmailText({ html = '', text = '', subject = '' } = {}) {
  const fromHtml = clean(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"');
  return [subject, fromHtml, text].join('\n').replace(/[ \t]+\n/g, '\n').trim();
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
  for (const sentence of sentencesOf(text)) {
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
