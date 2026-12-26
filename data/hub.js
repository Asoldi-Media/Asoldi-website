import { readFileSync, existsSync, statSync } from 'fs';
import { createHash, randomBytes } from 'crypto';
import bcrypt from 'bcryptjs';
import { getDataFilePath, ensurePersistentDataDir, writeDataJson } from './storage-path.js';
import { withFileLock } from './atomic-json.js';
import {
  desiredCmsVersion,
  featuresFromPlan,
  normalizeCatalogType,
  normalizeCmsMeta,
  normalizeClientAdmin,
  normalizeFeatures,
  normalizeSite,
  normalizeUnverifiedCms,
  normalizeWebsitePlan,
  publicClientAdmin,
  publicLocalBlog,
  resolveCatalogTypeForSite,
} from './hub-model.js';
import { hashLocalBlogToken, localBlogTokensMatch } from '../lib/local-blog-token.js';
import { clientAdminPasswordProblem } from '../lib/client-admin-password.js';
import { normalizeDeliveryPhase, normalizeDevelopment, resolveSiteDeliveryPhase } from '../lib/development-phase.js';
import { FUTURE_SITE_CMS_KEYS, withoutKeys } from './normalize-ext.js';
import { CMS_REPORTED_KEYS, cmsPatchFromHeartbeat } from './feature-spec-model.js';
import { emailConfigForSite } from '../lib/email-site-config.js';

// The one client admin password rule (lib/client-admin-password.js), also under the names that
// other hub code and tests import from here. Never define a second copy of it in this file.
export {
  clientAdminPasswordProblem,
  CLIENT_ADMIN_MIN_PASSWORD_LENGTH as MIN_CLIENT_ADMIN_PASSWORD_LENGTH,
  CLIENT_ADMIN_KNOWN_DEFAULT_PASSWORDS as WEAK_CLIENT_ADMIN_PASSWORDS,
} from '../lib/client-admin-password.js';

const SITES_PATH = getDataFilePath('sites.json');

function ensureDataDir() {
  ensurePersistentDataDir();
}

function readSites() {
  ensureDataDir();
  if (!existsSync(SITES_PATH)) return [];
  try {
    const raw = JSON.parse(readFileSync(SITES_PATH, 'utf8'));
    return (Array.isArray(raw) ? raw : []).map(normalizeSite).filter((site) => site && site.id);
  } catch {
    return [];
  }
}

let sitesRevision = 0;

/**
 * A short string that changes whenever the sites store changes: a counter of this process's writes plus
 * the file's size and modification time (a change made outside this process). Reads nothing.
 */
export function sitesStoreStamp() {
  let file = 'none';
  try {
    const info = statSync(SITES_PATH);
    file = `${info.size}:${info.mtimeMs}`;
  } catch {
    // No file yet.
  }
  return `${sitesRevision}:${file}`;
}

function writeSites(sites) {
  sitesRevision += 1;
  ensureDataDir();
  writeDataJson(SITES_PATH, sites.map(normalizeSite).filter(Boolean));
}

function publicSite(site) {
  if (!site) return null;
  // blogQueue (blog queue) holds a token hash; it is kept on disk but never returned.
  const { blogQueue, ...rest } = site;
  return {
    ...rest,
    clientAdmin: publicClientAdmin(site.clientAdmin),
    localBlog: publicLocalBlog(site.localBlog),
  };
}

export function generateSiteKey() {
  return randomBytes(16).toString('hex');
}

/** How long a replaced site key keeps resolving to its site (see rekeySite). */
export const KEY_ALIAS_DAYS = 90;
const KEY_ALIAS_MAX = 20;
const KEY_HISTORY_MAX = 20;

/** The replaced keys of a site that still resolve: [{ key, until, at }]. Empty for a site never rekeyed. */
function liveKeyAliases(site, nowMs = Date.now()) {
  const list = Array.isArray(site?.keyAliases) ? site.keyAliases : [];
  const out = [];
  for (const row of list) {
    const key = String(row?.key || '').trim();
    const until = Date.parse(String(row?.until || ''));
    if (key && Number.isFinite(until) && until > nowMs) out.push({ key, until: row.until, at: row.at || null });
  }
  return out;
}

/** A site's current key followed by its live aliases (just [site_key] for a site never rekeyed). */
export function liveSiteKeys(site, nowMs = Date.now()) {
  const keys = [String(site?.site_key ?? '')];
  if (Array.isArray(site?.keyAliases) && site.keyAliases.length) for (const row of liveKeyAliases(site, nowMs)) keys.push(row.key);
  return keys;
}

function siteHoldsKey(site, key, nowMs) {
  if (site.site_key === key) return true;
  return liveKeyAliases(site, nowMs).some((row) => row.key === key);
}

function siteByAlias(sites, key, nowMs = Date.now()) {
  return sites.find((s) => Array.isArray(s.keyAliases) && s.keyAliases.length && liveKeyAliases(s, nowMs).some((row) => row.key === key)) || null;
}

/**
 * The site that owns `siteKey`: its current key first, else a replaced key that is still inside its
 * alias window. A hub with no stored alias answers exactly as a plain key match does.
 */
export function getSiteByKey(siteKey) {
  const sites = readSites();
  const exact = sites.find((s) => s.site_key === siteKey);
  if (exact) return exact;
  const key = typeof siteKey === 'string' ? siteKey.trim() : '';
  if (!key) return null;
  return siteByAlias(sites, key);
}

/**
 * Every key that reaches the same site as `siteKey`: the key itself first, then the site's current
 * key and its live aliases. Stores keyed by site key read all of them. A key that no site holds,
 * or a site that was never rekeyed, gives just [siteKey].
 */
export function siteKeysFor(siteKey) {
  const key = typeof siteKey === 'string' ? siteKey.trim() : '';
  if (!key) return [siteKey];
  const sites = readSites();
  const site = sites.find((s) => s.site_key === key) || siteByAlias(sites, key);
  if (!site || !Array.isArray(site.keyAliases) || !site.keyAliases.length) return [siteKey];
  return [...new Set([key, site.site_key, ...liveKeyAliases(site).map((row) => row.key)].filter(Boolean))];
}

export function getSiteByDomain(domain) {
  const sites = readSites();
  const normalized = (domain || '').toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
  return sites.find((s) => (s.domain || '').toLowerCase() === normalized) || null;
}

/**
 * Site config for a client CMS. includeAdmin (off unless a caller turns it on) adds the client admin
 * contact, a pending admin password hash and, with the feature tree, pendingSettings; HTTP callers
 * turn it on only for a request that carries the site's valid credential (lib/site-credentials.js),
 * never for a site key or domain alone. `withFeatures(config, site, { byDomain, includeAdmin })`
 * (feature tree) may return a config with the feature tree; without it, or when it returns nothing, the
 * answer is unchanged. A site whose email is switched on (the email platform is on and its rollout
 * lists the site) also gets the `email` block (lib/email-site-config.js); every other site's answer
 * has no such field.
 */
export function getSiteConfig(siteKeyOrDomain, byDomain = false, { withFeatures = null, includeAdmin = false } = {}) {
  const site = byDomain ? getSiteByDomain(siteKeyOrDomain) : getSiteByKey(siteKeyOrDomain);
  if (!site) return null;
  const trusted = !byDomain && includeAdmin === true;
  const config = baseSiteConfig(site, byDomain, trusted);
  const answer = typeof withFeatures === 'function' ? withFeatures(config, site, { byDomain, includeAdmin: trusted }) || config : config;
  const email = emailConfigForSite(site, { config: answer });
  return email ? { ...answer, email } : answer;
}

function baseSiteConfig(site, byDomain, includeAdmin) {
  const config = {
    id: site.id,
    name: site.name,
    domain: site.domain,
    features: site.features,
    ecommerceCatalogType: site.ecommerceCatalogType,
    websitePlan: site.websitePlan,
    desiredCmsVersion: desiredCmsVersion(site),
    analyticsLevel: site.analyticsLevel || 'none',
  };
  // A domain (or Host header) and a site key are public, so neither carries admin data on its own.
  if (byDomain || !includeAdmin) return config;
  const clientAdmin = normalizeClientAdmin(site.clientAdmin);
  return {
    ...config,
    clientAdmin: publicClientAdmin(clientAdmin),
    pendingAdmin:
      clientAdmin.pendingSync && clientAdmin.passwordHash
        ? {
            username: clientAdmin.username || clientAdmin.email || 'admin',
            passwordHash: clientAdmin.passwordHash,
          }
        : null,
  };
}

export function getAllSites() {
  return readSites().map(publicSite);
}

export function getSiteById(id) {
  const key = String(id || '').trim();
  if (!key) return null;
  return readSites().find((site) => site.id === key) || null;
}

export function findSiteByLocalBlogToken(token) {
  const value = String(token || '').trim();
  if (!value) return null;
  return readSites().find((site) => localBlogTokensMatch(site.localBlog?.tokenHash, value)) || null;
}

export function issueLocalBlogToken(id) {
  const sites = readSites();
  const i = sites.findIndex((site) => site.id === id);
  if (i === -1) return { ok: false, error: 'Site not found' };
  const token = randomBytes(24).toString('hex');
  sites[i].localBlog = {
    tokenHash: hashLocalBlogToken(token),
    issuedAt: new Date().toISOString(),
  };
  sites[i] = normalizeSite(sites[i]);
  writeSites(sites);
  return { ok: true, token, site: publicSite(sites[i]) };
}

/** Clears the blog token hash on a hub site. Matches the site id or the site key. */
export function revokeLocalBlogToken(id) {
  const key = String(id || '').trim();
  if (!key) return { ok: false, error: 'Site not found' };
  const sites = readSites();
  const i = sites.findIndex((site) => site.id === key || site.site_key === key);
  if (i === -1) return { ok: false, error: 'Site not found' };
  if (!sites[i].localBlog?.tokenHash) return { ok: true, revoked: false };
  sites[i].localBlog = { tokenHash: '', issuedAt: '' };
  sites[i] = normalizeSite(sites[i]);
  writeSites(sites);
  return { ok: true, revoked: true };
}

// `siteFilter(site)` limits the reconcile to some sites (the delivery loop takes the sites of
// its own clients, the development GET the rest); without it every site is reconciled, as before.
export function reconcileDeliveryPhases(salesClients = [], { siteFilter } = {}) {
  const sites = readSites();
  let changed = 0;
  const next = sites.map((site) => {
    if (typeof siteFilter === 'function' && !siteFilter(site)) return site;
    const deliveryPhase = resolveSiteDeliveryPhase(site, salesClients);
    if (site.deliveryPhase === deliveryPhase) return site;
    changed += 1;
    return { ...site, deliveryPhase };
  });
  if (changed) writeSites(next);
  return {
    changed,
    development: next.filter((site) => site.deliveryPhase === 'development').length,
  };
}

export function createSite({
  name,
  domain,
  site_key,
  websitePlan,
  ecommerceCatalogType,
  githubRepo,
  features,
  deliveryPhase,
  development,
} = {}) {
  const requestedKey = String(site_key || '').trim();
  if (requestedKey) {
    const existingByKey = getSiteByKey(requestedKey);
    if (existingByKey) {
      const shouldPatch =
        (domain && existingByKey.domain !== domain) ||
        githubRepo ||
        (name && name !== existingByKey.name);
      if (shouldPatch) {
        const updated = updateSite(existingByKey.id, {
          domain: domain || existingByKey.domain,
          name: name || existingByKey.name,
          websitePlan,
          ecommerceCatalogType,
          githubRepo,
          features,
          deliveryPhase,
          development,
        });
        return updated.ok ? updated.site : publicSite(existingByKey);
      }
      return publicSite(existingByKey);
    }
  }
  if (domain) {
    const existingByDomain = getSiteByDomain(domain);
    if (existingByDomain) return publicSite(existingByDomain);
  }
  const sites = readSites();
  const siteKey = requestedKey || generateSiteKey();
  const id = nextSiteId(sites);
  const plan = normalizeWebsitePlan(websitePlan);
  const nextFeatures = features ? normalizeFeatures(features) : featuresFromPlan(plan);
  const site = normalizeSite({
    id,
    site_key: siteKey,
    domain: domain || '',
    name: name || 'Unnamed site',
    websitePlan: plan,
    features: nextFeatures,
    ecommerceCatalogType: resolveCatalogTypeForSite({
      features: nextFeatures,
      ecommerceCatalogType,
    }),
    cms: {
      githubRepo: githubRepo || '',
    },
    deliveryPhase: normalizeDeliveryPhase(deliveryPhase, 'client'),
    development: normalizeDevelopment(development),
    createdAt: new Date().toISOString(),
  });
  sites.push(site);
  writeSites(sites);
  return publicSite(site);
}

let lastSiteIdMs = 0;

// A site id is the creation time in milliseconds as digits, as it always was. Two sites made in
// the same millisecond would share one id, so the id never goes back or repeats within this
// process and skips past any id the store already holds.
export function nextSiteId(sites = readSites()) {
  const taken = new Set(sites.map((s) => String(s.id)));
  let ms = Math.max(Date.now(), lastSiteIdMs + 1);
  while (taken.has(String(ms))) ms += 1;
  lastSiteIdMs = ms;
  return String(ms);
}

export function updateSite(id, patch = {}) {
  const sites = readSites();
  const i = sites.findIndex((s) => s.id === id);
  if (i === -1) return { ok: false, error: 'Site not found' };
  const current = sites[i];
  if (patch.domain !== undefined) current.domain = patch.domain;
  if (patch.name !== undefined) current.name = patch.name;
  if (patch.websitePlan !== undefined) current.websitePlan = normalizeWebsitePlan(patch.websitePlan);
  if (patch.features !== undefined) current.features = normalizeFeatures({ ...current.features, ...patch.features });
  if (patch.ecommerceCatalogType !== undefined) {
    current.ecommerceCatalogType = current.features.ecommerce
      ? normalizeCatalogType(patch.ecommerceCatalogType) || 'normal'
      : null;
  } else {
    current.ecommerceCatalogType = resolveCatalogTypeForSite(current);
  }
  if (patch.githubRepo !== undefined || patch.cms !== undefined) {
    current.cms = normalizeCmsMeta({
      ...current.cms,
      // Forward compatibility: heartbeat-derived keys a later batch owns (effective, featuresRev, ...) come only
      // from the stored site, never from a request body.
      ...(withoutKeys(patch.cms, [...FUTURE_SITE_CMS_KEYS, ...CMS_REPORTED_KEYS]) || {}),
      ...(patch.githubRepo !== undefined ? { githubRepo: patch.githubRepo } : {}),
    });
  }
  if (patch.clientAdmin !== undefined) {
    // The CMS admin password changes only through updateClientAdmin (password rules, then bcrypt):
    // a hash or a pending flag in a site patch is ignored.
    const { passwordHash: _hash, pendingSync: _pending, ...adminPatch } =
      patch.clientAdmin && typeof patch.clientAdmin === 'object' ? patch.clientAdmin : {};
    current.clientAdmin = normalizeClientAdmin({ ...current.clientAdmin, ...adminPatch });
  }
  if (patch.deliveryPhase !== undefined) {
    current.deliveryPhase = normalizeDeliveryPhase(patch.deliveryPhase, current.deliveryPhase || 'client');
  }
  if (patch.development !== undefined) {
    current.development = normalizeDevelopment({ ...current.development, ...patch.development });
  }
  if (patch.websiteDueOverride !== undefined) {
    current.websiteDueOverride = patch.websiteDueOverride;
  }
  if (patch.isTest !== undefined) {
    current.isTest = patch.isTest === true;
  }
  sites[i] = normalizeSite(current);
  writeSites(sites);
  return { ok: true, site: publicSite(sites[i]) };
}

/**
 * Stores how many automatic posts this site wants per week (0, 1, 2 or 3). 0 stops the next
 * blog tick. The scheduler reads `cadence` and falls back to `postsPerWeek`, so both are written
 * to this integer. A value that is not that integer is refused and nothing is written.
 */
export function setSiteBlogCadence(id, cadence) {
  const n = typeof cadence === 'number' && Number.isInteger(cadence) && cadence >= 0 && cadence <= 3 ? cadence : null;
  if (n === null) return { ok: false, error: 'bad-cadence' };
  const siteId = String(id || '').trim();
  if (!siteId) return { ok: false, error: 'Site not found' };
  return withSitesLocked((sites) => {
    const i = sites.findIndex((site) => site.id === siteId);
    if (i === -1) return { result: { ok: false, error: 'Site not found' }, write: false };
    if (sites[i].cadence === n && sites[i].postsPerWeek === n) {
      return { result: { ok: true, cadence: n, unchanged: true }, write: false };
    }
    sites[i] = normalizeSite({ ...sites[i], cadence: n, postsPerWeek: n });
    return { result: { ok: true, cadence: sites[i].cadence }, write: true };
  });
}

/**
 * Stores a site's planSource object (plan source shape). Only server-side writers call this (the
 * delivery backfill, later the plan apply); no route passes a request body here.
 */
export function setSitePlanSource(id, planSource) {
  if (!planSource || typeof planSource !== 'object' || Array.isArray(planSource)) {
    return { ok: false, error: 'planSource must be an object' };
  }
  const sites = readSites();
  const i = sites.findIndex((s) => s.id === id);
  if (i === -1) return { ok: false, error: 'Site not found' };
  sites[i] = normalizeSite({ ...sites[i], planSource });
  writeSites(sites);
  return { ok: true, site: publicSite(sites[i]) };
}

const SITE_KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;

/** True once a client CMS has reported to the hub for this site (a heartbeat or a package version). */
export function siteReachedByCms(site) {
  const cms = site?.cms || {};
  return Boolean(cms.lastSeenAt || cms.lastVerifiedAt || cms.packageVersion || cms.unverified);
}

/**
 * Gives a site another site key, in one locked write: only while the site still has the key `from`,
 * no other site has `to`, and no client CMS has reported in for it (siteReachedByCms). Server-side
 * callers only (the go-live callback, for a site the hub made before the site was published with its
 * own key). Returns { ok:true, site } or { ok:false, reason }.
 */
export function adoptSiteKey(id, { from, to } = {}) {
  const previous = String(from || '').trim();
  const next = String(to || '').trim();
  if (!previous || !SITE_KEY_RE.test(next)) return { ok: false, reason: 'bad-key' };
  if (previous === next) return { ok: false, reason: 'same-key' };
  return withSitesLocked((sites) => {
    const i = sites.findIndex((s) => s.id === id);
    if (i === -1) return { result: { ok: false, reason: 'not-found' }, write: false };
    if (sites[i].site_key !== previous) return { result: { ok: false, reason: 'key-changed' }, write: false };
    if (sites.some((s, j) => j !== i && siteHoldsKey(s, next, Date.now()))) return { result: { ok: false, reason: 'key-taken' }, write: false };
    if (siteReachedByCms(sites[i])) return { result: { ok: false, reason: 'cms-reached' }, write: false };
    sites[i] = normalizeSite({ ...sites[i], site_key: next });
    return { result: { ok: true, site: publicSite(sites[i]) }, write: true };
  });
}

function keyFingerprint(key) {
  return createHash('sha256').update(String(key), 'utf8').digest('hex').slice(0, 8);
}

/**
 * Gives a site a new site key, for a key the published site already carries. Unlike adoptSiteKey it
 * works for a site a client CMS has already reached: the old key is kept in keyAliases for
 * KEY_ALIAS_DAYS days, so the deployed CMS, forms, analytics and heartbeats under the old key keep
 * resolving to this site. Refuses a key another site holds as its key or as a live alias
 * ({ ok:false, code:'site-key-held' }). One locked write; the change is logged in ext.keyHistory
 * (fingerprints only). Returns { ok:true, site, previousKey } or { ok:false, code } with code
 * 'bad-key' | 'not-found' | 'site-key-held'. Asking for the key the site already has is
 * { ok:true, unchanged:true } and writes nothing.
 */
export function rekeySite(siteId, newKey, { by = '', reason = '', now = Date.now() } = {}) {
  const next = String(newKey || '').trim();
  if (!SITE_KEY_RE.test(next)) return { ok: false, code: 'bad-key' };
  const id = String(siteId || '').trim();
  return withSitesLocked((sites) => {
    const i = sites.findIndex((s) => s.id === id);
    if (i === -1) return { result: { ok: false, code: 'not-found' }, write: false };
    const current = sites[i];
    if (current.site_key === next) return { result: { ok: true, unchanged: true, site: publicSite(current), previousKey: current.site_key }, write: false };
    if (sites.some((s, j) => j !== i && siteHoldsKey(s, next, now))) return { result: { ok: false, code: 'site-key-held' }, write: false };
    const previous = current.site_key;
    const at = new Date(now).toISOString();
    const until = new Date(now + KEY_ALIAS_DAYS * 86_400_000).toISOString();
    const kept = liveKeyAliases(current, now).filter((row) => row.key !== next && row.key !== previous);
    const aliases = previous ? [...kept, { key: previous, at, until }] : kept;
    const ext = current.ext && typeof current.ext === 'object' && !Array.isArray(current.ext) ? current.ext : {};
    const history = Array.isArray(ext.keyHistory) ? ext.keyHistory : [];
    const entry = {
      at,
      from: previous ? keyFingerprint(previous) : '',
      to: keyFingerprint(next),
      by: String(by || '').slice(0, 100),
      reason: String(reason || '').slice(0, 200),
    };
    sites[i] = normalizeSite({
      ...current,
      site_key: next,
      keyAliases: aliases.slice(-KEY_ALIAS_MAX),
      ext: { ...ext, keyHistory: [...history, entry].slice(-KEY_HISTORY_MAX) },
    });
    return { result: { ok: true, site: publicSite(sites[i]), previousKey: previous }, write: true };
  });
}

/**
 * Read-modify-write of sites.json under the `<sites.json>.lock` file (data/atomic-json.js), so a
 * heartbeat and a cms-spec write in two hub processes never overwrite each other. `fn(sites)`
 * changes the list in place and returns { result, write }. The other site writers in this file
 * do not take the lock yet.
 */
function withSitesLocked(fn) {
  ensureDataDir();
  return withFileLock(SITES_PATH, () => {
    const sites = readSites();
    const { result, write } = fn(sites);
    if (write) writeSites(sites);
    return result;
  });
}

/** An unverified heartbeat that repeats the last report this soon is not written again. */
const UNVERIFIED_HEARTBEAT_WRITE_GAP_MS = 60_000;

/**
 * A client CMS heartbeat. A verified heartbeat (the HTTP route sets verified only when the call
 * carried the site's valid credential) updates the version and admin address the hub acts on, the
 * name of an unnamed site and the pending admin flag, and applies `report`, the heartbeat body
 * (feature tree): the feature and settings revs, the effective keys, the daily block counts, the migration
 * summary and the sign-in report fields (data/feature-spec-model.js cmsPatchFromHeartbeat picks and
 * bounds them). An unverified one (the default) never applies the report, since it says which
 * settings revision the CMS applied and that stops pendingSettings; it keeps what it reported in
 * cms.unverified, for display, and marks the site as seen when marksSeen is on (the route turns it
 * off for an enrolled site). An unverified heartbeat that repeats the last report within a minute
 * is not written again. Runs under the sites.json lock.
 */
export function recordHeartbeat(siteKey, { packageVersion, adminUrl, name, adminApplied, report = null } = {}, { verified = false, marksSeen = true } = {}) {
  const key = String(siteKey || '').trim();
  if (!key) return { ok: false, error: 'site_key required' };
  return withSitesLocked((sites) => {
    let i = sites.findIndex((s) => s.site_key === key);
    if (i === -1) {
      const aliased = siteByAlias(sites, key);
      if (aliased) i = sites.indexOf(aliased);
    }
    if (i === -1) return { result: { ok: false, error: 'Site not found' }, write: false };
    const at = new Date().toISOString();
    if (verified !== true) {
      const previous = sites[i].cms.unverified || null;
      const shown = normalizeUnverifiedCms({ packageVersion, adminUrl, name, at });
      const same = Boolean(previous) && ['packageVersion', 'adminUrl', 'name'].every((field) => previous[field] === shown?.[field]);
      const lastWrite = Date.parse(marksSeen ? sites[i].cms.lastSeenAt || '' : previous?.at || '');
      if (same && Number.isFinite(lastWrite) && Date.now() - lastWrite < UNVERIFIED_HEARTBEAT_WRITE_GAP_MS) {
        return { result: { ok: true, verified: false, written: false, site: publicSite(sites[i]) }, write: false };
      }
      sites[i].cms = normalizeCmsMeta({
        ...sites[i].cms,
        ...(marksSeen ? { lastSeenAt: at } : {}),
        unverified: shown,
      });
      return { result: { ok: true, verified: false, written: true, site: publicSite(sites[i]) }, write: true };
    }
    sites[i].cms = normalizeCmsMeta({
      ...sites[i].cms,
      ...cmsPatchFromHeartbeat(sites[i].cms, report, at),
      lastSeenAt: at,
      lastVerifiedAt: at,
      unverified: null,
      packageVersion: packageVersion || sites[i].cms.packageVersion,
      adminUrl: adminUrl || sites[i].cms.adminUrl,
    });
    if (name && !sites[i].name) sites[i].name = name;
    if (adminApplied) {
      sites[i].clientAdmin = normalizeClientAdmin({
        ...sites[i].clientAdmin,
        pendingSync: false,
      });
    }
    return { result: { ok: true, verified: true, site: publicSite(sites[i]) }, write: true };
  });
}

/**
 * Sets the client CMS admin. A new password (anything but undefined, null or '') must pass
 * clientAdminPasswordProblem; otherwise nothing is stored and { ok: false, status: 400 } comes
 * back with the Norwegian reason. The hub keeps only the bcrypt hash.
 */
export async function updateClientAdmin(id, patch = {}) {
  const passwordGiven = patch.password !== undefined && patch.password !== null && patch.password !== '';
  if (passwordGiven) {
    const problem = clientAdminPasswordProblem(patch.password);
    if (problem) return { ok: false, status: 400, error: problem };
  }
  const sites = readSites();
  const i = sites.findIndex((s) => s.id === id);
  if (i === -1) return { ok: false, status: 404, error: 'Site not found' };
  const current = normalizeClientAdmin(sites[i].clientAdmin);
  const now = new Date().toISOString();
  const next = normalizeClientAdmin({
    ...current,
    name: patch.name !== undefined ? patch.name : current.name,
    email: patch.email !== undefined ? patch.email : current.email,
    username: patch.username !== undefined ? patch.username : current.username,
    avatarUrl: patch.avatarUrl !== undefined ? patch.avatarUrl : current.avatarUrl,
    createdAt: current.createdAt || now,
    updatedAt: now,
  });
  if (passwordGiven) {
    next.passwordHash = await bcrypt.hash(patch.password, 12);
    next.pendingSync = true;
  }
  sites[i].clientAdmin = next;
  sites[i] = normalizeSite(sites[i]);
  writeSites(sites);
  return { ok: true, site: publicSite(sites[i]) };
}

/**
 * Changes a site's feature spec fields (cms-spec) in one locked read-modify-write (withSitesLocked).
 * `mutate(site)` returns { ok:false, ... } to stop, or { ok:true, featureSpec?, cmsSpec?,
 * cmsSpecHistory?, featureEnforcement?, ... }; only those four fields are taken from it. Returns
 * mutate's result with the saved public site.
 */
export function updateSiteSpecs(id, mutate) {
  return withSitesLocked((sites) => {
    const i = sites.findIndex((s) => s.id === id);
    if (i === -1) return { result: { ok: false, status: 404, error: 'Site not found' }, write: false };
    const result = mutate(structuredClone(sites[i])) || { ok: false, status: 500, error: 'No result' };
    if (!result.ok) return { result, write: false };
    const fields = ['featureSpec', 'cmsSpec', 'cmsSpecHistory', 'featureEnforcement'].filter((field) => result[field] !== undefined);
    if (!fields.length) return { result: { ...result, site: publicSite(sites[i]), record: sites[i] }, write: false };
    const next = { ...sites[i] };
    for (const field of fields) next[field] = result[field];
    sites[i] = normalizeSite(next);
    return { result: { ...result, site: publicSite(sites[i]), record: sites[i] }, write: true };
  });
}

/**
 * Bumps a site's shopConnectionRev by one under the sites.json lock, so readers that cache on it
 * (the delivery gate) see that the stored payment connections changed. Only the delivery gate's
 * connection listener calls this, and only while the gate is on.
 */
export function bumpSiteShopConnectionRev(id) {
  return withSitesLocked((sites) => {
    const i = sites.findIndex((s) => s.id === id);
    if (i === -1) return { result: { ok: false, error: 'Site not found' }, write: false };
    const rev = Math.max(0, Math.round(Number(sites[i].shopConnectionRev) || 0)) + 1;
    sites[i] = normalizeSite({ ...sites[i], shopConnectionRev: rev });
    return { result: { ok: true, shopConnectionRev: rev }, write: true };
  });
}

export function deleteSite(id) {
  const sites = readSites();
  const filtered = sites.filter((s) => s.id !== id);
  if (filtered.length === sites.length) return { ok: false, error: 'Site not found' };
  writeSites(filtered);
  return { ok: true };
}

export { featuresFromPlan, normalizeWebsitePlan };
