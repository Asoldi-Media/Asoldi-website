/**
 * Version 2 of the local blog brief. Version 1 (lib/local-blog-brief.js, the object
 * GET /api/hub/local-blog-brief returns) is nested under `brief` and is not changed:
 * JSON.stringify(buildBlogBriefV2(input).brief) matches JSON.stringify(buildLocalBlogBrief(input)).
 *
 * A regulated business (the flag, or a health, supplement or finance industry) carries
 * approval 'asoldi+client' and the claims policy. Anything else carries approval 'auto'
 * and no policy. A claims check that cannot be read counts as regulated.
 */
import { buildLocalBlogBrief } from '../local-blog-brief.js';
import { isRegulatedIndustry } from './claims/check.js';

export const BLOG_CLAIMS_POLICY = Object.freeze({
  id: 'eu-health-claims',
  substances: 'reject',
  diseaseClaims: 'reject',
  healthClaims: 'authorised-eu-wording-only',
  signOff: Object.freeze(['asoldi', 'client']),
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function text(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function industryTexts(input) {
  return [
    input.industry,
    input.site?.industry,
    input.salesClient?.industry,
    input.profile?.clientDataBank?.businessCard?.industry,
    input.clientRecord?.industry,
  ].map(text).filter(Boolean);
}

function regulatedSite(input) {
  if (input.regulated === true) return true;
  if (input.site?.regulated === true) return true;
  if (input.clientRecord?.compliance?.regulated === true) return true;
  const industries = industryTexts(input);
  if (!industries.length) return false;
  try {
    return industries.some((industry) => isRegulatedIndustry(industry));
  } catch {
    return true;
  }
}

/**
 * { version: 2, brief, approval, claimsPolicy }. `brief` is the version 1 object.
 * `approval` is 'asoldi+client' or 'auto'. `claimsPolicy` is BLOG_CLAIMS_POLICY or null.
 */
export function buildBlogBriefV2(input = {}) {
  const source = isPlainObject(input) ? input : {};
  const brief = buildLocalBlogBrief(source);
  const regulated = regulatedSite(source);
  return {
    version: 2,
    brief,
    approval: regulated ? 'asoldi+client' : 'auto',
    claimsPolicy: regulated ? BLOG_CLAIMS_POLICY : null,
  };
}
