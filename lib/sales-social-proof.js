// Counts a sales screen can show: live sites, signed clients, consented testimonials.
// A figure is omitted while fewer than MIN_SAMPLE records support it. Rank stats need
// a finite n of at least MIN_SAMPLE and a method. Consent must be a past time and
// still in force. Cache entry is { at: ms, value }, reused for one day, returned as a copy.
import { isTestClient, isTestSite } from './test-clients.js';

export const MIN_SAMPLE = 5;
export const SOCIAL_PROOF_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_KEY = 'sales-social-proof';
export const socialProofCache = new Map();

export function invalidateSocialProofCache(cache = socialProofCache) {
  if (cache && typeof cache.delete === 'function') cache.delete(CACHE_KEY);
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function resolveNow(now) {
  const value = typeof now === 'function' ? now() : now;
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.getTime();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return Date.now();
}

function fresh(cache, nowMs) {
  if (!cache || typeof cache.get !== 'function') return null;
  const hit = cache.get(CACHE_KEY);
  if (!hit || typeof hit !== 'object' || typeof hit.at !== 'number' || !Number.isFinite(hit.at)) return null;
  if (nowMs - hit.at >= SOCIAL_PROOF_TTL_MS) return null;
  if (!hit.value || typeof hit.value !== 'object' || Array.isArray(hit.value)) return null;
  return structuredClone(hit.value);
}

function recordId(record) {
  return text(record?.id) || (record?.id != null ? String(record.id).trim() : '');
}

function recordKeys(record) {
  const keys = [];
  const siteKey = text(record?.siteKey);
  const site_key = text(record?.site_key);
  if (siteKey) keys.push(siteKey);
  if (site_key && site_key !== siteKey) keys.push(site_key);
  return keys;
}

function blockedTestSites(clients) {
  const ids = new Set();
  const keys = new Set();
  for (const client of Array.isArray(clients) ? clients : []) {
    if (!isTestClient(client)) continue;
    const hub = client?.hubSite;
    if (!hub || typeof hub !== 'object' || Array.isArray(hub)) continue;
    const id = recordId(hub);
    if (id) ids.add(id);
    for (const key of recordKeys(hub)) keys.add(key);
  }
  return { ids, keys };
}

function belongsToTestClient(site, blocked) {
  const id = recordId(site);
  if (id && blocked.ids.has(id)) return true;
  return recordKeys(site).some((key) => blocked.keys.has(key));
}

/** Live URLs belonging to clients that are not flagged as test records, keyed by hub site id and site key. */
function liveUrlsFromClients(clients) {
  const byId = new Map();
  const byKey = new Map();
  for (const client of Array.isArray(clients) ? clients : []) {
    if (isTestClient(client)) continue;
    const url = text(client?.hubSite?.liveUrl);
    if (!url) continue;
    const id = text(client.hubSite.id);
    const key = text(client.hubSite.siteKey) || text(client.hubSite.site_key);
    if (id) byId.set(id, url);
    if (key) byKey.set(key, url);
  }
  return { byId, byKey };
}

function isLiveSite(site, urls, blocked) {
  if (!site || typeof site !== 'object' || isTestSite(site)) return false;
  if (belongsToTestClient(site, blocked)) return false;
  if (site.deliveryPhase === 'client') return true;
  if (text(site.liveUrl)) return true;
  const id = recordId(site);
  if (id && urls.byId.has(id)) return true;
  const key = text(site.site_key) || text(site.siteKey);
  return Boolean(key && urls.byKey.has(key));
}

function countLive(sites, clients) {
  const urls = liveUrlsFromClients(clients);
  const blocked = blockedTestSites(clients);
  let count = 0;
  for (const site of Array.isArray(sites) ? sites : []) {
    if (isLiveSite(site, urls, blocked)) count += 1;
  }
  return count;
}

function countSigned(clients) {
  let count = 0;
  for (const client of Array.isArray(clients) ? clients : []) {
    if (isTestClient(client)) continue;
    if (client?.progression?.contractSigned === true) count += 1;
  }
  return count;
}

function personName(row) {
  for (const key of ['name', 'clientName', 'author']) {
    const value = text(row?.[key]);
    if (value) return value;
  }
  return '';
}

function publishableTestimonials(rows, clients, nowMs) {
  const blocked = new Set();
  for (const client of Array.isArray(clients) ? clients : []) {
    if (isTestClient(client) && client?.id != null && String(client.id)) blocked.add(String(client.id));
  }
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object' || isTestClient(row)) continue;
    if (row.consentWithdrawnAt || row.revoked) continue;
    const consentAt = text(row.consentAt);
    const quote = text(row.quote);
    if (!consentAt || !quote) continue;
    const consented = Date.parse(consentAt);
    if (!Number.isFinite(consented) || consented > nowMs) continue;
    const clientId = String(row.clientId || row.salesClientId || '');
    if (clientId && blocked.has(clientId)) continue;
    const name = personName(row);
    const item = { quote, consentAt };
    if (name) item.name = name;
    out.push(item);
  }
  return out;
}

function rankBlock(stats) {
  if (!stats || typeof stats !== 'object' || Array.isArray(stats)) return null;
  const method = text(stats.method);
  if (typeof stats.n !== 'number' || !Number.isFinite(stats.n) || stats.n < MIN_SAMPLE || !method) return null;
  const ranks = { method };
  for (const [key, value] of Object.entries(stats)) {
    if (key === 'method') continue;
    if (typeof value === 'number' && Number.isFinite(value)) ranks[key] = value;
  }
  return ranks;
}

function assemble({ clients, sites, testimonials, portfolioStats, nowMs }) {
  const out = {};
  const live = countLive(sites, clients);
  const signed = countSigned(clients);
  if (live >= MIN_SAMPLE) out.liveSites = live;
  if (signed >= MIN_SAMPLE) out.signedClients = signed;
  const quotes = publishableTestimonials(testimonials, clients, nowMs);
  if (quotes.length >= MIN_SAMPLE) out.testimonials = quotes;
  const ranks = rankBlock(portfolioStats);
  if (ranks) out.ranks = ranks;
  return out;
}

/**
 * @param {{ clients?: object[], sites?: object[], testimonials?: object[], portfolioStats?: object, now?: number | Date | (() => number), cache?: { get: Function, set: Function } }} input
 */
export function computeSocialProof(input = {}) {
  const nowMs = resolveNow(input.now);
  const hit = fresh(input.cache, nowMs);
  if (hit) return hit;
  const value = assemble({ ...input, nowMs });
  if (input.cache && typeof input.cache.set === 'function') {
    input.cache.set(CACHE_KEY, { at: nowMs, value });
  }
  return structuredClone(value);
}
