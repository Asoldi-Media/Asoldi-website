/**
 * The one check for "is this a live site", shared by the live-audit loop and the search index ping.
 * It reads the record only: no store, no network, nothing at import.
 */
import { resolveSiteDeliveryPhase } from '../development-phase.js';
import { isTestSite } from '../test-clients.js';

function hasPublicDomain(site) {
  const host = String(site?.canonicalHost || site?.domain || '').trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
  return host.includes('.') && !/\s/.test(host);
}

/**
 * A live site has a public domain and its delivery phase is the client phase. A site in development,
 * a test site, a cancelled or archived site, a site whose hub services are off and a site without a
 * domain is not live. The phase comes from the same helper the hub uses for its client list.
 */
export function isLiveSiteRecord(site) {
  if (!site || typeof site !== 'object') return false;
  if (isTestSite(site) || site.hubServicesActive === false) return false;
  if (!hasPublicDomain(site)) return false;
  return resolveSiteDeliveryPhase(site) === 'client';
}
