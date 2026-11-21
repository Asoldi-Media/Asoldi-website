// Promises in the clause catalog and the tier lines, checked against features that are sold in text
// but not shipping yet. blog.autoPosts (automatic posts), seo.linkNetwork (the backlinks bundle),
// email.campaigns (campaign sending) and integrations.metaCapi (Meta conversions) are deferred: delete a key here when that feature ships.
import { CATALOG } from './legal/catalog.js';
import { BUNDLES, FEATURE_NODES } from './cms-features.js';
import { WEBSITE_TIERS, tierOfferProduct } from './website-tiers.js';

export const DEFERRED_FEATURES = Object.freeze([
  'blog.autoPosts',
  'seo.linkNetwork',
  'email.campaigns',
  'integrations.metaCapi',
]);

const SOLD_DOCS = new Set(['terms', 'contract', 'sales']);
const SOLD_KINDS = new Set(['service', 'addon', 'general']);
const NODE_KEYS = FEATURE_NODES.map((node) => node.key);
const NODE_KEY_SET = new Set(NODE_KEYS);

function withDescendants(keys) {
  const out = new Set(keys);
  for (const key of keys) {
    const prefix = `${key}.`;
    for (const nodeKey of NODE_KEYS) {
      if (nodeKey.startsWith(prefix)) out.add(nodeKey);
    }
  }
  return out;
}

/** Feature keys a service or add-on bundle grants, closed over descendants. Null when there is no bundle. */
function bundleFeatureKeys(id) {
  const bundle = BUNDLES.get(id);
  if (!bundle) return null;
  return withDescendants(bundle.keys);
}

function ordered(keys) {
  const wanted = keys instanceof Set ? keys : new Set(keys);
  const known = NODE_KEYS.filter((key) => wanted.has(key));
  const unknown = [...wanted].filter((key) => !NODE_KEY_SET.has(key));
  return [...known, ...unknown];
}

function featuresForClause(clause) {
  const keys = new Set(clause?.covers?.features || []);
  let missingBundle = false;
  for (const id of [...(clause?.covers?.services || []), ...(clause?.covers?.addOns || [])]) {
    const expanded = bundleFeatureKeys(id);
    if (expanded === null) missingBundle = true;
    else for (const key of expanded) keys.add(key);
  }
  return { features: ordered(keys), missingBundle };
}

function featuresForServices(serviceIds) {
  const keys = new Set();
  for (const id of serviceIds || []) {
    const expanded = bundleFeatureKeys(id);
    if (!expanded) continue;
    for (const key of expanded) keys.add(key);
  }
  return ordered(keys);
}

function row(source, id, features, unmapped) {
  const deferred = features.filter((feature) => DEFERRED_FEATURES.includes(feature));
  return { source, id, features, deferred, unmapped: Boolean(unmapped) };
}

/**
 * One row per catalog clause (terms, contract and sales; service, add-on and general) and per tier line.
 * Feature keys come from the clause coverage and, for a service or add-on, from its bundle closed over
 * descendants. A tier line takes the tier's services the same way.
 * @param {object[]} [catalog]
 * @param {object[]} [tiers]
 */
export function promiseFeatureMap(catalog = CATALOG, tiers = WEBSITE_TIERS) {
  const rows = [];
  for (const clause of catalog || []) {
    if (!SOLD_KINDS.has(clause?.kind)) continue;
    if (!(clause.docs || []).some((doc) => SOLD_DOCS.has(doc))) continue;
    const { features, missingBundle } = featuresForClause(clause);
    const sells = clause.kind === 'service' || clause.kind === 'addon';
    const unmapped = sells && features.length === 0 && missingBundle
      && (clause.covers?.services || []).some((id) => !BUNDLES.has(id));
    rows.push(row('catalog', clause.id, features, unmapped));
  }
  for (const tier of tiers || []) {
    const features = featuresForServices(tier.services);
    const lists = {
      includes: tier.includes || [],
      planFeatures: tier.planFeatures || [],
      dealFeatures: tier.dealFeatures || [],
      offer: tierOfferProduct(tier).includes || [],
    };
    for (const [field, lines] of Object.entries(lists)) {
      for (let index = 0; index < lines.length; index += 1) {
        rows.push(row('tier', `${tier.id}:${field}:${index}`, features, false));
      }
    }
  }
  return rows;
}

/**
 * Problems are promises that map to a deferred feature. `ok` is false when there is at least one.
 * @param {{ catalog?: object[], tiers?: object[], deferred?: readonly string[] }} [options]
 */
export function checkPromises({ catalog = CATALOG, tiers = WEBSITE_TIERS, deferred = DEFERRED_FEATURES } = {}) {
  const blocked = new Set(deferred);
  const problems = [];
  const seen = new Set();
  for (const entry of promiseFeatureMap(catalog, tiers)) {
    // A tier's lines all carry the tier's services, so one problem names the tier, not each line.
    const id = entry.source === 'tier' ? entry.id.split(':')[0] : entry.id;
    for (const feature of entry.features) {
      const key = `${entry.source}|${id}|${feature}`;
      if (!blocked.has(feature) || seen.has(key)) continue;
      seen.add(key);
      problems.push({ source: entry.source, id, feature });
    }
  }
  return { ok: problems.length === 0, problems };
}

// Listed in the push's intended-changes file; the wording changes in the same push.
export const KNOWN_DEFERRED_PROMISES = Object.freeze([
  { source: 'catalog', id: 'service.site', feature: 'blog.autoPosts' },
  { source: 'catalog', id: 'service.site', feature: 'seo.linkNetwork' },
  { source: 'catalog', id: 'service.site', feature: 'integrations.metaCapi' },
  { source: 'catalog', id: 'service.hosting', feature: 'blog.autoPosts' },
  { source: 'catalog', id: 'service.hosting', feature: 'seo.linkNetwork' },
  { source: 'catalog', id: 'service.hosting', feature: 'integrations.metaCapi' },
  { source: 'catalog', id: 'service.blog', feature: 'blog.autoPosts' },
  { source: 'catalog', id: 'service.autoPosts', feature: 'blog.autoPosts' },
  { source: 'catalog', id: 'service.autoPosts', feature: 'seo.linkNetwork' },
  { source: 'catalog', id: 'service.seo', feature: 'blog.autoPosts' },
  { source: 'catalog', id: 'service.seo', feature: 'seo.linkNetwork' },
  { source: 'catalog', id: 'service.email', feature: 'email.campaigns' },
  { source: 'catalog', id: 'service.shopEmail', feature: 'email.campaigns' },
  { source: 'catalog', id: 'service.shopEmail', feature: 'seo.linkNetwork' },
  { source: 'catalog', id: 'service.shopEmail', feature: 'integrations.metaCapi' },
  { source: 'catalog', id: 'service.ecom', feature: 'email.campaigns' },
  { source: 'catalog', id: 'service.ecom', feature: 'seo.linkNetwork' },
  { source: 'catalog', id: 'service.ecom', feature: 'integrations.metaCapi' },
  { source: 'catalog', id: 'service.dashboard', feature: 'seo.linkNetwork' },
  { source: 'catalog', id: 'service.multilingual', feature: 'seo.linkNetwork' },
  { source: 'catalog', id: 'service.booking', feature: 'email.campaigns' },
  { source: 'catalog', id: 'service.backlinks', feature: 'seo.linkNetwork' },
  { source: 'catalog', id: 'addon.pos', feature: 'integrations.metaCapi' },
  { source: 'tier', id: 'tier-1-standard', feature: 'blog.autoPosts' },
  { source: 'tier', id: 'tier-1-standard', feature: 'seo.linkNetwork' },
  { source: 'tier', id: 'tier-1-standard', feature: 'integrations.metaCapi' },
  { source: 'tier', id: 'tier-2-seo', feature: 'blog.autoPosts' },
  { source: 'tier', id: 'tier-2-seo', feature: 'email.campaigns' },
  { source: 'tier', id: 'tier-2-seo', feature: 'seo.linkNetwork' },
  { source: 'tier', id: 'tier-2-seo', feature: 'integrations.metaCapi' },
  { source: 'tier', id: 'tier-3-ecommerce', feature: 'blog.autoPosts' },
  { source: 'tier', id: 'tier-3-ecommerce', feature: 'email.campaigns' },
  { source: 'tier', id: 'tier-3-ecommerce', feature: 'seo.linkNetwork' },
  { source: 'tier', id: 'tier-3-ecommerce', feature: 'integrations.metaCapi' },
]);
