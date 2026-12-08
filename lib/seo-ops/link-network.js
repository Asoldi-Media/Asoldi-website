// Partner links between client sites. The assignment is rebuilt weekly and served only while
// seo.linkNetwork is on. A read drops anyone who is cancelled, downgraded or unreachable, so a
// member leaves every list without waiting for the next rebuild.
//
// Matching: two sites may link when they share an industry, a town or a region, and they are not
// the same industry in the same town. Different known regions never pair. A site with no town
// (the plan summary did not name one) pairs only with a different industry in a different known
// region. The link text is always the target's business name.
// A pair that linked one way is not reversed until 90 days after that link was removed.
// The check is the normalised host and the client id, so a rekeyed site cannot reverse it.
// Adding a member keeps every existing link and changes at most NEW_MEMBER_TOUCH_CAP other sites.
// A partner who leaves is replaced where the caps allow; everyone else's links stay.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { domainToASCII } from 'node:url';
import { getAutomationSettings, effectiveSwitchMode, automationScopeForClient } from '../../data/automation-settings.js';
import { getPersistentDataDir } from '../../data/storage-path.js';
import * as hub from '../../data/hub.js';
import * as sales from '../../data/sales.js';
import { salesClientForSite } from '../local-blog-brief.js';
import { registerStore } from '../personal-data.js';
import { isSafeModeActive } from '../safe-mode.js';
import { seoFeaturesForSite } from './features.js';
import { safeFetch } from './safe-fetch.js';
import { createSeoOpsStore, readClient } from './store.js';

export const PAGE_OUTBOUND_CAP = 5;
export const INBOUND_CAP = 5;
export const NEW_MEMBER_TOUCH_CAP = 5;
export const RECIPROCAL_WINDOW_DAYS = 90;
export const NETWORK_SEED = 'link-network-v1';

const DAY = 24 * 60 * 60 * 1000;
const WEEK = 7 * DAY;
const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;
export const PROBE_CONCURRENCY = 4;
const PROBE_TIMEOUT_MS = 4000;
export const REBUILD_SYNC_BUDGET_MS = 20_000;
const LINK_NETWORK_BACKUP = 'seo-ops__link-network.json';

function text(value, max = 200) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function orgOf(value) {
  return text(value, 40).replace(/\D/g, '').slice(0, 20);
}

/** UTF-16 code units, so a rebuild does not depend on the process locale. */
function byCode(a, b) {
  const left = String(a ?? '');
  const right = String(b ?? '');
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function timeOf(now) {
  if (now instanceof Date) return now.getTime();
  const parsed = Date.parse(now || '');
  return Number.isFinite(parsed) ? parsed : Date.now();
}

/** Compare industries and towns so æ/ø/å and the ASCII spellings count as the same place. */
export function foldMatch(value) {
  return text(value, 300)
    .replace(/[æÆ]/g, 'ae')
    .replace(/[øØ]/g, 'o')
    .replace(/[åÅ]/g, 'a')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function hostOf(domain) {
  let host = text(domain, 253).toLowerCase().replace(/^https?:\/\//, '').split('/')[0].split('?')[0].split(':')[0].replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.local')) return '';
  try {
    host = domainToASCII(host).toLowerCase();
  } catch {
    return '';
  }
  host = host.replace(/^www\./, '');
  if (!host || host === 'localhost' || host.endsWith('.local')) return '';
  return HOST_RE.test(host) ? host : '';
}

/** Host as visitors should see it. Keeps a leading www when the live domain has one. */
function publicHost(domain) {
  let host = text(domain, 253).toLowerCase().replace(/^https?:\/\//, '').split('/')[0].split('?')[0].split('#')[0];
  const at = host.lastIndexOf('@');
  if (at >= 0) host = host.slice(at + 1);
  host = host.split(':')[0].replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.local')) return '';
  // Strip one leading www, then put it back. A second www is part of the name
  // (www.www.example), so the probe host still matches hostOf.
  const www = host.startsWith('www.');
  try {
    host = domainToASCII(www ? host.slice(4) : host).toLowerCase();
  } catch {
    return '';
  }
  if (!host || !HOST_RE.test(host)) return '';
  return www ? `www.${host}` : host;
}

function hrefFor(member) {
  const host = member?.liveDomain || publicHost(member?.domain);
  return host ? `https://${host}/` : '';
}

function rank(from, to) {
  return createHash('sha256').update(`${NETWORK_SEED}|${from}|${to}`).digest('hex');
}

export function isMemberEligible(member) {
  if (!member || typeof member !== 'object') return false;
  if (!text(member.siteKey, 80) || !text(member.businessName, 160) || !hostOf(member.domain)) return false;
  if (member.isTest === true && member.pilot !== true) return false;
  if (member.cancelled === true || member.downgraded === true || member.unreachable === true || member.staging === true) return false;
  if (member.hasLinkNetwork === false || member.hubServicesActive === false) return false;
  // A row built from a hub site is a member only once that site is a live production client.
  if (member.checkedIn === true && member.liveProduction !== true) return false;
  const phase = text(member.deliveryPhase, 40).toLowerCase();
  if (phase === 'cancelled' || phase === 'ended') return false;
  const life = text(member.lifecycle, 40).toLowerCase();
  if (life === 'cancelled' || life === 'ended') return false;
  if (member.hasLinkNetwork !== true) {
    const plan = text(member.websitePlan || member.tierId, 40);
    if (plan !== 'tier-2-seo' && plan !== 'tier-3-ecommerce') return false;
  }
  return true;
}

/** True when the two businesses may link. Same industry in the same town never may. */
export function pairAllowed(left, right) {
  if (!left || !right || text(left.siteKey, 80) === text(right.siteKey, 80)) return false;
  const hostA = hostOf(left.domain);
  const hostB = hostOf(right.domain);
  if (hostA && hostB && hostA === hostB) return false;
  const clientA = text(left.salesClientId, 80);
  const clientB = text(right.salesClientId, 80);
  if (clientA && clientB && clientA === clientB) return false;
  const orgA = orgOf(left.orgNumber);
  const orgB = orgOf(right.orgNumber);
  if (orgA && orgB && orgA === orgB) return false;
  const industryA = foldMatch(left.industry);
  const industryB = foldMatch(right.industry);
  const townA = foldMatch(left.town);
  const townB = foldMatch(right.town);
  // Region pairing is inactive until the SEO record carries a county: nothing writes a region today.
  const regionA = foldMatch(left.region);
  const regionB = foldMatch(right.region);
  if (!industryA || !industryB) return false;
  const regionsDiffer = Boolean(regionA && regionB && regionA !== regionB);
  const regionsSame = Boolean(regionA && regionB && regionA === regionB);
  // No town in the plan summary means no place. Pair only across a known different region and industry.
  if (!townA || !townB) return regionsDiffer && industryA !== industryB;
  if (regionsDiffer) return false;
  if (industryA === industryB && townA === townB) return false;
  if (industryA === industryB || townA === townB) return true;
  return regionsSame;
}

function normalizeMember(member) {
  const domain = hostOf(member.domain);
  return {
    siteKey: text(member.siteKey, 80),
    salesClientId: text(member.salesClientId, 80),
    businessName: text(member.businessName, 160),
    industry: text(member.industry, 120),
    town: text(member.town, 80),
    region: text(member.region, 80),
    domain,
    liveDomain: publicHost(member.domain) || domain,
    orgNumber: orgOf(member.orgNumber),
  };
}

function cleanEdge(edge) {
  if (!edge || typeof edge !== 'object') return null;
  const from = text(edge.from, 80);
  const to = text(edge.to, 80);
  if (!from || !to || from === to) return null;
  return {
    from,
    to,
    anchor: text(edge.anchor, 160),
    assignedAt: text(edge.assignedAt, 40),
    fromClientId: text(edge.fromClientId, 80),
    toClientId: text(edge.toClientId, 80),
    fromHost: hostOf(edge.fromHost),
    toHost: hostOf(edge.toHost),
  };
}

function cleanHistory(row) {
  if (!row || typeof row !== 'object') return null;
  const from = text(row.from, 80);
  const to = text(row.to, 80);
  const removedAt = text(row.removedAt, 40);
  if (!from || !to || !removedAt) return null;
  return {
    from,
    to,
    assignedAt: text(row.assignedAt, 40),
    removedAt,
    fromClientId: text(row.fromClientId, 80),
    toClientId: text(row.toClientId, 80),
    fromHost: hostOf(row.fromHost),
    toHost: hostOf(row.toHost),
  };
}

function cleanKill(row) {
  if (!row || typeof row !== 'object') return null;
  const at = text(row.at, 40);
  if (!at) return null;
  return { killed: row.killed === true, by: text(row.by, 80), at };
}

export function normalizeGraph(raw) {
  const doc = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    version: 1,
    killed: doc.killed === true,
    seed: NETWORK_SEED,
    builtAt: text(doc.builtAt, 40),
    members: Array.isArray(doc.members) ? doc.members.map((key) => text(key, 80)).filter(Boolean) : [],
    edges: (Array.isArray(doc.edges) ? doc.edges : []).map(cleanEdge).filter(Boolean),
    history: (Array.isArray(doc.history) ? doc.history : []).map(cleanHistory).filter(Boolean),
    killLog: (Array.isArray(doc.killLog) ? doc.killLog : []).map(cleanKill).filter(Boolean).slice(-50),
  };
}

function partyOf(value, lookup) {
  if (value && typeof value === 'object') {
    return {
      siteKey: text(value.siteKey, 80),
      host: hostOf(value.domain || value.host),
      clientId: text(value.salesClientId || value.clientId, 80),
    };
  }
  const siteKey = text(value, 80);
  const member = lookup?.get?.(siteKey);
  return {
    siteKey,
    host: member ? hostOf(member.domain) : '',
    clientId: text(member?.salesClientId, 80),
  };
}

function edgeParty(edge, side) {
  return {
    siteKey: text(side === 'from' ? edge?.from : edge?.to, 80),
    host: hostOf(side === 'from' ? edge?.fromHost : edge?.toHost),
    clientId: text(side === 'from' ? edge?.fromClientId : edge?.toClientId, 80),
  };
}

function sameParty(left, right) {
  if (!left || !right) return false;
  if (left.siteKey && right.siteKey && left.siteKey === right.siteKey) return true;
  return Boolean(left.host && right.host && left.clientId && right.clientId && left.host === right.host && left.clientId === right.clientId);
}

export function reciprocityBlocks(from, to, graph, now = new Date(), lookup = null) {
  const windowStart = timeOf(now) - RECIPROCAL_WINDOW_DAYS * DAY;
  const fromParty = partyOf(from, lookup);
  const toParty = partyOf(to, lookup);
  const doc = graph || {};
  const edges = Array.isArray(doc.edges) ? doc.edges : [];
  if (edges.some((edge) => sameParty(edgeParty(edge, 'from'), toParty) && sameParty(edgeParty(edge, 'to'), fromParty))) return true;
  for (const row of Array.isArray(doc.history) ? doc.history : []) {
    const removed = Date.parse(row?.removedAt || '');
    if (!Number.isFinite(removed) || removed < windowStart) continue;
    if (sameParty(edgeParty(row, 'from'), toParty) && sameParty(edgeParty(row, 'to'), fromParty)) return true;
  }
  return false;
}

function eligibleMembers(members) {
  const out = [];
  const seen = new Set();
  for (const member of Array.isArray(members) ? members : []) {
    if (!isMemberEligible(member)) continue;
    const row = normalizeMember(member);
    if (seen.has(row.siteKey)) continue;
    seen.add(row.siteKey);
    out.push(row);
  }
  out.sort((a, b) => byCode(a.siteKey, b.siteKey));
  const hosts = new Set();
  const unique = [];
  for (const row of out) {
    if (row.domain && hosts.has(row.domain)) continue;
    if (row.domain) hosts.add(row.domain);
    unique.push(row);
  }
  return unique;
}

/**
 * The stored assignment. Existing edges stay. A member who was not in the previous list gets
 * its own outbound links, and at most NEW_MEMBER_TOUCH_CAP older members gain one link to it.
 */
export function rebuildAssignment(members, previous, { now = new Date() } = {}) {
  const at = timeOf(now);
  const nowIso = new Date(at).toISOString();
  const windowStart = at - RECIPROCAL_WINDOW_DAYS * DAY;
  const eligible = eligibleMembers(members);
  const byKey = new Map(eligible.map((row) => [row.siteKey, row]));
  const prev = normalizeGraph(previous);
  const history = prev.history.filter((row) => Date.parse(row.removedAt) >= windowStart);
  const edges = [];

  const needsRefill = new Set();
  for (const edge of prev.edges) {
    const from = byKey.get(edge.from);
    const to = byKey.get(edge.to);
    if (!from || !to || !pairAllowed(from, to)) {
      history.push({
        from: edge.from,
        to: edge.to,
        assignedAt: edge.assignedAt,
        removedAt: nowIso,
        fromClientId: text(from?.salesClientId || edge.fromClientId, 80),
        toClientId: text(to?.salesClientId || edge.toClientId, 80),
        fromHost: hostOf(from?.domain || edge.fromHost),
        toHost: hostOf(to?.domain || edge.toHost),
      });
      if (from) needsRefill.add(from.siteKey);
      if (to) needsRefill.add(to.siteKey);
      continue;
    }
    edges.push({
      from: from.siteKey,
      to: to.siteKey,
      anchor: to.businessName,
      assignedAt: edge.assignedAt || nowIso,
      fromClientId: from.salesClientId,
      toClientId: to.salesClientId,
      fromHost: from.domain,
      toHost: to.domain,
    });
  }

  const working = { edges, history };
  function tryAdd(fromKey, toKey) {
    if (!fromKey || !toKey || fromKey === toKey) return false;
    if (edges.some((edge) => edge.from === fromKey && edge.to === toKey)) return false;
    if (edges.filter((edge) => edge.from === fromKey).length >= PAGE_OUTBOUND_CAP) return false;
    if (edges.filter((edge) => edge.to === toKey).length >= INBOUND_CAP) return false;
    if (reciprocityBlocks(fromKey, toKey, working, now, byKey)) return false;
    const from = byKey.get(fromKey);
    const to = byKey.get(toKey);
    if (!pairAllowed(from, to)) return false;
    edges.push({
      from: fromKey,
      to: toKey,
      anchor: to.businessName,
      assignedAt: nowIso,
      fromClientId: from.salesClientId,
      toClientId: to.salesClientId,
      fromHost: from.domain,
      toHost: to.domain,
    });
    return true;
  }

  function fillOutbound(fromKey) {
    const candidates = eligible
      .filter((row) => row.siteKey !== fromKey)
      .sort((a, b) => byCode(rank(fromKey, a.siteKey), rank(fromKey, b.siteKey)) || byCode(a.siteKey, b.siteKey));
    for (const candidate of candidates) {
      if (edges.filter((edge) => edge.from === fromKey).length >= PAGE_OUTBOUND_CAP) break;
      tryAdd(fromKey, candidate.siteKey);
    }
  }

  const first = prev.edges.length === 0 && prev.members.length === 0;
  if (first) {
    for (const row of eligible) fillOutbound(row.siteKey);
  } else {
    for (const key of [...needsRefill].sort(byCode)) fillOutbound(key);
    const known = new Set(prev.members);
    const newcomers = eligible.map((row) => row.siteKey).filter((key) => !known.has(key)).sort(byCode);
    for (const key of newcomers) {
      fillOutbound(key);
      let touched = 0;
      const older = eligible
        .filter((row) => known.has(row.siteKey))
        .sort((a, b) => byCode(rank(a.siteKey, key), rank(b.siteKey, key)) || byCode(a.siteKey, b.siteKey));
      for (const row of older) {
        if (touched >= NEW_MEMBER_TOUCH_CAP) break;
        if (tryAdd(row.siteKey, key)) touched += 1;
      }
    }
  }

  const keptHistory = history.filter((row) => Date.parse(row.removedAt) >= windowStart);
  return {
    version: 1,
    killed: prev.killed === true,
    seed: NETWORK_SEED,
    builtAt: nowIso,
    members: eligible.map((row) => row.siteKey),
    edges,
    history: keptHistory,
    killLog: prev.killLog,
  };
}

function liveReverse(graph, from, to) {
  return (graph?.edges || []).some((edge) => edge.from === to && edge.to === from);
}

/** The partner-page links for one site. Empty when the kill switch is on or the site is not a member. */
export function pageLinksFor(siteKey, { members, graph, now = new Date(), killed = false } = {}) {
  if (killed || graph?.killed === true) return { enabled: false, links: [] };
  const eligible = new Map(eligibleMembers(members).map((row) => [row.siteKey, row]));
  const self = eligible.get(text(siteKey, 80));
  if (!self) return { enabled: false, links: [] };
  const links = [];
  const seenHost = new Set();
  for (const edge of graph?.edges || []) {
    if (edge.from !== self.siteKey) continue;
    const target = eligible.get(edge.to);
    if (!target || !pairAllowed(self, target)) continue;
    if (liveReverse(graph, self.siteKey, target.siteKey)) continue;
    const href = hrefFor(target);
    const host = hostOf(target.domain);
    if (!href || !host || seenHost.has(host)) continue;
    seenHost.add(host);
    links.push({ href, anchor: target.businessName });
  }
  links.sort((a, b) => byCode(rank(self.siteKey, a.href), rank(self.siteKey, b.href)) || byCode(a.href, b.href));
  return { enabled: true, links: links.slice(0, PAGE_OUTBOUND_CAP) };
}

/**
 * One followed link for a post, or null. The anchor is the partner's business name.
 * The brief calls this as pickNetworkLink(siteKey, topic).
 */
export function pickNetworkLink(siteKey, topic, deps = {}) {
  if (deps.killed || deps.graph?.killed === true) return null;
  const folded = foldMatch(topic);
  if (!folded) return null;
  // The brief calls pickNetworkLink(siteKey, topic) with no graph. That read stays empty unless
  // the switch is on, the site is allow-listed, and the kill switch is off.
  let resolved = deps;
  if (deps.graph == null && deps.members == null) {
    let mode = 'off';
    try {
      mode = effectiveSwitchMode('seo.linkNetwork', { settings: deps.settings });
    } catch {
      return null;
    }
    if (mode !== 'auto') return null;
    const store = deps.store || createNetworkStore();
    const graph = readNetwork(store);
    if (graph.killed === true) return null;
    let seoSettings = deps.seoSettings;
    try {
      if (seoSettings === undefined) seoSettings = store.readSettings();
    } catch {
      return null;
    }
    if (!blogSchedulerAllowSites(seoSettings).includes(String(siteKey))) return null;
    resolved = { ...deps, graph, members: loadNetworkMembers() };
  }
  const page = pageLinksFor(siteKey, resolved);
  if (!page.enabled || !page.links.length) return null;
  const tokens = folded.split(' ').filter((token) => token.length >= 4);
  const eligible = eligibleMembers(resolved.members);
  const hits = [];
  for (const link of page.links) {
    const target = eligible.find((row) => hrefFor(row) === link.href);
    if (!target) continue;
    const hay = `${foldMatch(target.industry)} ${foldMatch(target.businessName)}`;
    if (!tokens.some((token) => hay.includes(token)) && !hay.includes(folded)) continue;
    hits.push(link);
  }
  if (!hits.length) return null;
  hits.sort((a, b) => byCode(rank(text(siteKey, 80), a.href), rank(text(siteKey, 80), b.href)) || byCode(a.href, b.href));
  return { href: hits[0].href, anchor: hits[0].anchor };
}

export function partnerLinksFor(siteKey, { members, graph, killed = false, allowed = false, mode = 'off', now = new Date() } = {}) {
  if (killed || graph?.killed === true || mode !== 'auto' || allowed !== true) return { enabled: false, links: [] };
  const key = text(siteKey, 80);
  const listed = (graph?.members || []).some((item) => text(item, 80) === key);
  const self = eligibleMembers(members).find((row) => row.siteKey === key);
  if (!listed || !self || !foldMatch(self.industry)) return { enabled: false, links: [] };
  const page = pageLinksFor(siteKey, { members, graph, now, killed: false });
  if (!page.enabled) return { enabled: false, links: [] };
  return page;
}

export function linkNetworkOverview({ settings, graph, members } = {}) {
  let mode = 'off';
  try {
    mode = effectiveSwitchMode('seo.linkNetwork', { settings });
  } catch {
    mode = 'off';
  }
  const killed = graph?.killed === true;
  const live = eligibleMembers(members);
  const byKey = new Map(live.map((row) => [row.siteKey, row]));
  const liveEdges = killed ? [] : (graph?.edges || []).filter((edge) => {
    const from = byKey.get(edge.from);
    const to = byKey.get(edge.to);
    return from && to && pairAllowed(from, to) && !liveReverse(graph, edge.from, edge.to);
  });
  return {
    enabled: mode === 'auto' && !killed,
    killed,
    mode,
    builtAt: graph?.builtAt || '',
    members: live.length,
    edges: liveEdges.length,
    links: liveEdges.slice(0, 50).map((edge) => ({
      from: edge.from,
      to: edge.to,
      anchor: byKey.get(edge.to).businessName,
    })),
    linksLimited: liveEdges.length > 50,
    lastKill: (graph?.killLog || []).at(-1) || null,
  };
}

export function blogSchedulerAllowSites(seoSettings) {
  const safe = seoSettings?.safeMode && typeof seoSettings.safeMode === 'object' ? seoSettings.safeMode : {};
  const own = safe.schedulers && typeof safe.schedulers === 'object' ? safe.schedulers['blog-scheduler'] : null;
  const list = Array.isArray(own?.allowSites) ? own.allowSites : (Array.isArray(safe.allowSites) ? safe.allowSites : []);
  return list.map((key) => String(key));
}

function planTown(client, record) {
  const summary = record?.planSummary || client?.planSummary;
  return text(summary?.town, 80);
}

function liveProductionOf(site, client) {
  const phase = text(site?.deliveryPhase, 40).toLowerCase();
  const go = client?.makerRun?.goLive && typeof client.makerRun.goLive === 'object' ? client.makerRun.goLive : {};
  return phase === 'client' && text(go.target, 40) === 'production' && Boolean(text(go.liveVerifiedAt, 40));
}

export function memberFromSite(site, client = null, record = null) {
  // Reserved reads. Nothing writes site.ext.linkNetwork, site.unreachable or site.cms.unreachable.
  const extra = site?.ext?.linkNetwork && typeof site.ext.linkNetwork === 'object' ? site.ext.linkNetwork : {};
  const industry = text(extra.industry || client?.industry || site?.industry, 120);
  const town = planTown(client, record);
  // Empty until the SEO record carries a county. Plan summaries store a town only.
  const region = text(record?.county || record?.planSummary?.county || extra.region || client?.county || client?.region || site?.region, 80);
  const phase = text(site?.deliveryPhase, 40).toLowerCase();
  const domain = text(site?.domain, 253);
  const cancelledAt = text(client?.delivery?.events?.cancelled?.at, 40);
  let hasLinkNetwork = false;
  try {
    hasLinkNetwork = seoFeaturesForSite(site || {}).has('seo.linkNetwork');
  } catch {
    hasLinkNetwork = false;
  }
  const testRow = site?.isTest === true || client?.isTest === true;
  let pilot = false;
  if (testRow) {
    try {
      pilot = automationScopeForClient({ ...(client && typeof client === 'object' ? client : {}), isTest: true }).included === true;
    } catch {
      pilot = false;
    }
  }
  return {
    siteKey: text(site?.site_key, 80),
    salesClientId: text(client?.id, 80),
    businessName: text(client?.businessName || site?.name, 160),
    industry,
    town,
    region,
    domain,
    orgNumber: orgOf(client?.orgNumber),
    websitePlan: text(site?.websitePlan, 40),
    hasLinkNetwork,
    cancelled: extra.cancelled === true || phase === 'cancelled' || phase === 'ended' || Boolean(cancelledAt) || site?.hubServicesActive === false,
    downgraded: hasLinkNetwork === false,
    unreachable: extra.unreachable === true || site?.unreachable === true || site?.cms?.unreachable === true,
    staging: extra.staging === true,
    deliveryPhase: phase,
    liveProduction: liveProductionOf(site, client),
    checkedIn: true,
    hubServicesActive: site?.hubServicesActive,
    isTest: testRow,
    pilot,
  };
}

export function loadNetworkMembers({ sites = null, clients = null } = {}) {
  let siteRows = sites;
  let clientRows = clients;
  if (!siteRows) {
    try {
      siteRows = hub.getAllSites();
    } catch {
      siteRows = [];
    }
  }
  if (!clientRows) {
    try {
      clientRows = sales.getSalesClients();
    } catch {
      clientRows = [];
    }
  }
  return (Array.isArray(siteRows) ? siteRows : []).map((site) => {
    const client = salesClientForSite(site, clientRows || []);
    return memberFromSite(site, client, seoRecordFor(client));
  });
}

function seoRecordFor(client) {
  const id = text(client?.id, 80);
  if (!id) return null;
  try {
    return readClient(id);
  } catch {
    return null;
  }
}

/** Adds linkNetwork to a site-config answer. While the switch is off the answer is unchanged. */
export function applyLinkNetworkSiteConfig(config, site, deps = {}) {
  if (!config || typeof config !== 'object') return config;
  let mode = 'off';
  try {
    mode = effectiveSwitchMode('seo.linkNetwork', { settings: deps.settings });
  } catch {
    return config;
  }
  if (!site || mode === 'off' || mode === 'paused') return config;
  let seoSettings = deps.seoSettings;
  let killed = deps.killed === true;
  if (seoSettings === undefined || deps.killed === undefined) {
    try {
      const store = deps.store || createSeoOpsStore();
      if (seoSettings === undefined) seoSettings = store.readSettings();
      if (deps.killed === undefined) killed = readNetwork(store).killed === true;
    } catch {
      return { ...config, linkNetwork: { enabled: false } };
    }
  }
  if (mode !== 'auto' || killed) return { ...config, linkNetwork: { enabled: false } };
  const listed = blogSchedulerAllowSites(seoSettings).includes(String(site.site_key || ''));
  // A site that is not allow-listed is answered before any sales read.
  if (!listed) return { ...config, linkNetwork: { enabled: false } };
  const client = deps.client !== undefined ? deps.client : (deps.loadClient || clientForSite)(site);
  const member = memberFromSite(site, client, deps.record);
  let graph = deps.graph;
  if (graph == null) {
    try {
      graph = readNetwork(deps.store || createNetworkStore());
    } catch {
      graph = null;
    }
  }
  const key = text(site.site_key, 80);
  const inGraph = Array.isArray(graph?.members) && graph.members.some((item) => text(item, 80) === key);
  const enabled = inGraph && Boolean(foldMatch(member.industry)) && isMemberEligible(member);
  return { ...config, linkNetwork: { enabled } };
}

function clientForSite(site) {
  try {
    return salesClientForSite(site, sales.getSalesClients());
  } catch {
    return null;
  }
}

export function createNetworkStore() {
  return createSeoOpsStore();
}

export function readNetwork(store = createSeoOpsStore()) {
  try {
    return normalizeGraph(store.readGlobal('linkNetwork'));
  } catch {
    return normalizeGraph(null);
  }
}

/** True when a GET of the target stayed on the site's own host and answered OK. */
export function probeResultOk(member, res) {
  if (!res || res.ok !== true) return false;
  const own = hostOf(member?.domain);
  if (!own || hostOf(res.url) !== own) return false;
  for (const hop of Array.isArray(res.redirects) ? res.redirects : []) {
    if (hop?.to && hostOf(hop.to) !== own) return false;
  }
  return true;
}

/** GET only, short timeout. An off-host redirect is refused before it is followed. */
export async function probeMemberTarget(member, { fetchImpl = safeFetch, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const href = hrefFor(member);
  if (!href) return false;
  const own = hostOf(member?.domain);
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
    timer.unref?.();
  });
  try {
    const res = await Promise.race([
      fetchImpl(href, {
        timeoutMs,
        maxRedirects: 2,
        maxBytes: 64 * 1024,
        acceptRedirect: (next) => hostOf(next?.hostname || next) === own,
      }),
      timeout,
    ]);
    return probeResultOk(member, res);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Worst case of one probe wave past ~20s: the admin rebuild should not hold the request. */
export function rebuildMayBlock(members, { timeoutMs = PROBE_TIMEOUT_MS, concurrency = PROBE_CONCURRENCY, budgetMs = REBUILD_SYNC_BUDGET_MS } = {}) {
  const count = (Array.isArray(members) ? members : []).filter((member) => isMemberEligible(member)).length;
  if (!count) return false;
  return Math.ceil(count / Math.max(1, concurrency)) * timeoutMs > budgetMs;
}

export async function excludeUnprobed(members, { probe = probeMemberTarget, concurrency = PROBE_CONCURRENCY } = {}) {
  const list = Array.isArray(members) ? members : [];
  if (!list.length) return [];
  const out = new Array(list.length);
  let cursor = 0;
  const workers = Math.min(Math.max(1, concurrency), list.length);
  async function run() {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= list.length) return;
      const member = list[index];
      if (!isMemberEligible(member)) {
        out[index] = member;
        continue;
      }
      let ok = false;
      try {
        ok = await probe(member) === true;
      } catch {
        ok = false;
      }
      out[index] = ok ? member : { ...member, unreachable: true };
    }
  }
  await Promise.all(Array.from({ length: workers }, () => run()));
  return out;
}

function probesMostlyFailed(members, probed) {
  const list = Array.isArray(members) ? members : [];
  let attempted = 0;
  let failed = 0;
  for (let i = 0; i < list.length; i += 1) {
    if (!isMemberEligible(list[i])) continue;
    attempted += 1;
    if (!isMemberEligible(probed[i])) failed += 1;
  }
  return attempted > 0 && failed * 2 > attempted;
}

export async function rebuildStored(members, { now = new Date(), store = createSeoOpsStore(), probe = probeMemberTarget } = {}) {
  const list = Array.isArray(members) ? members : [];
  // probe: false assigns the list as given. Anything else probes; the default is a live GET.
  const probing = probe !== false;
  const probed = probing
    ? await excludeUnprobed(list, { probe: typeof probe === 'function' ? probe : probeMemberTarget })
    : list;
  const keep = probing && probesMostlyFailed(list, probed);
  const saved = await store.updateGlobal('linkNetwork', (doc) => {
    if (keep) return normalizeGraph(doc);
    return rebuildAssignment(probed, doc, { now });
  });
  return normalizeGraph(saved);
}

export function setNetworkKilled(killed, { store = createSeoOpsStore(), by = '', at = '' } = {}) {
  return store.updateGlobal('linkNetwork', (doc) => {
    const next = normalizeGraph(doc);
    next.killed = killed === true;
    const entry = cleanKill({ killed: next.killed, by, at: at || new Date().toISOString() });
    next.killLog = [...(next.killLog || []), entry].filter(Boolean).slice(-50);
    return next;
  });
}

export function linkNetworkDue(graph, now = new Date()) {
  const built = Date.parse(graph?.builtAt || '');
  if (!Number.isFinite(built)) return true;
  return timeOf(now) - built >= WEEK;
}

export async function runLinkNetworkTick({ store = createSeoOpsStore(), now = new Date(), probe = null, members = null } = {}) {
  if (isSafeModeActive()) return { ran: false, reason: 'safe-mode' };
  let mode = 'off';
  try {
    mode = effectiveSwitchMode('seo.linkNetwork', { settings: getAutomationSettings() });
  } catch {
    return { ran: false, reason: 'off' };
  }
  if (mode === 'off' || mode === 'paused') return { ran: false, reason: mode };
  const current = readNetwork(store);
  if (!linkNetworkDue(current, now)) return { ran: false, reason: 'fresh' };
  const loaded = Array.isArray(members) ? members : loadNetworkMembers();
  const graph = await rebuildStored(loaded, { now, store, probe: probe || probeMemberTarget });
  return { ran: true, builtAt: graph.builtAt, edges: graph.edges.length };
}

export function startLinkNetworkLoop({ everyMs = 6 * 60 * 60 * 1000, firstDelayMs = 10 * 60 * 1000, logger = console } = {}) {
  const tick = () => {
    Promise.resolve()
      .then(() => runLinkNetworkTick())
      .catch((error) => logger?.error?.('[link-network] rebuild failed:', error?.code || error?.message || 'error'));
  };
  let interval = null;
  const first = setTimeout(() => {
    tick();
    interval = setInterval(tick, everyMs);
    interval.unref?.();
  }, firstDelayMs);
  first.unref?.();
  return {
    stop() {
      clearTimeout(first);
      if (interval) clearInterval(interval);
      interval = null;
    },
  };
}

function keysForClient(clientId, ctx) {
  const keys = new Set();
  const add = (value) => {
    const key = text(value, 80);
    if (key) keys.add(key);
  };
  add(ctx?.site?.site_key);
  add(ctx?.site?.siteKey);
  add(ctx?.client?.hubSite?.siteKey);
  add(ctx?.client?.hubSite?.site_key);
  return { clientId: text(clientId, 80), keys };
}

function rowHits(row, scope) {
  if (!row) return false;
  if (scope.clientId && (row.fromClientId === scope.clientId || row.toClientId === scope.clientId)) return true;
  return scope.keys.has(row.from) || scope.keys.has(row.to);
}

function scopeFor(clientId, ctx, doc) {
  const scope = keysForClient(clientId, ctx);
  for (const row of [...(doc?.edges || []), ...(doc?.history || [])]) {
    if (scope.clientId && row.fromClientId === scope.clientId && row.from) scope.keys.add(row.from);
    if (scope.clientId && row.toClientId === scope.clientId && row.to) scope.keys.add(row.to);
  }
  return scope;
}

function storeFor(ctx) {
  const options = {};
  if (ctx?.lock && typeof ctx.lock === 'object') options.lock = ctx.lock;
  const dir = ctx?.dataDir ? resolve(ctx.dataDir) : '';
  if (dir && dir !== resolve(getPersistentDataDir())) options.dataDir = dir;
  return createSeoOpsStore(options);
}

function backupDirFor(ctx) {
  const dir = ctx?.dataDir ? resolve(ctx.dataDir) : '';
  if (dir && dir !== resolve(getPersistentDataDir())) return join(dir, 'backups');
  return join(getPersistentDataDir(), 'backups');
}

function graphWithoutClient(doc, clientId, ctx) {
  const scope = scopeFor(clientId, ctx, doc);
  const edges = Array.isArray(doc?.edges) ? doc.edges : [];
  const history = Array.isArray(doc?.history) ? doc.history : [];
  const members = Array.isArray(doc?.members) ? doc.members : [];
  const hits = [...edges, ...history].filter((row) => rowHits(row, scope));
  const memberHit = members.some((key) => scope.keys.has(key));
  if (!hits.length && !memberHit) return { doc, records: 0, matched: false };
  return {
    matched: true,
    records: hits.length,
    doc: {
      ...doc,
      edges: edges.filter((row) => !rowHits(row, scope)),
      history: history.filter((row) => !rowHits(row, scope)),
      members: members.filter((key) => !scope.keys.has(key)),
    },
  };
}

/** Earlier writes left copies that still name this client. Take the client out of them. */
function scrubLinkNetworkBackups(clientId, ctx) {
  const dir = backupDirFor(ctx);
  if (!existsSync(dir)) return;
  const id = text(clientId, 80);
  const needle = id ? JSON.stringify(id) : '';
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(`${LINK_NETWORK_BACKUP}.`)) continue;
    const full = join(dir, name);
    let raw = '';
    try {
      raw = readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    let next = '';
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not-object');
      const cleaned = graphWithoutClient(parsed, clientId, ctx);
      if (!cleaned.matched) {
        if (needle && raw.includes(needle)) unlinkSync(full);
        continue;
      }
      next = `${JSON.stringify(cleaned.doc)}\n`;
    } catch {
      next = '';
    }
    if (!next || (needle && next.includes(needle))) {
      if (needle && raw.includes(needle)) unlinkSync(full);
      continue;
    }
    if (next !== raw) writeFileSync(full, next);
  }
}

function readNetworkCtx(ctx) {
  try {
    return normalizeGraph(storeFor(ctx).readGlobal('linkNetwork'));
  } catch {
    return normalizeGraph(null);
  }
}

function exportedRow(row, clientId) {
  const copy = { ...row };
  if (copy.fromClientId !== clientId) delete copy.fromClientId;
  if (copy.toClientId !== clientId) delete copy.toClientId;
  return copy;
}

registerStore({
  id: 'link-network',
  label: 'Lenkenettverk',
  files: ['seo-ops/link-network.json'],
  clientKey: 'salesClientId',
  retention: {
    text: 'Partnerlenker beholdes mens avtalen løper. En fjernet lenke beholdes i 90 dager så paret ikke snus, og slettes deretter. Slettes sammen med kunden.',
  },
  personalData: 'Which client sites link to each other, and the business name used as the link text',
  purpose: 'Relevant links between client websites',
  legalBasis: 'Contract',
  processors: ['Hostinger'],
  writers: ['lib/seo-ops/store.js:path'],
  order: 46,
  export(clientId, ctx = {}) {
    const doc = readNetworkCtx(ctx);
    const scope = scopeFor(clientId, ctx, doc);
    const self = text(clientId, 80);
    const records = [...(doc.edges || []), ...(doc.history || [])]
      .filter((row) => rowHits(row, scope))
      .map((row) => exportedRow(row, self));
    return { records };
  },
  async erase(clientId, ctx = {}) {
    // A plan only reads. Taking the write lock would create seo-ops/ in a directory that has none.
    // A corrupt file throws here, the same way the real erase's read does.
    if (ctx.dryRun !== false) {
      const doc = normalizeGraph(storeFor(ctx).readGlobal('linkNetwork'));
      const cleaned = graphWithoutClient(doc, clientId, ctx);
      if (!cleaned.matched) return { action: 'none', records: 0, files: [] };
      return { action: 'delete', records: cleaned.records, files: ['seo-ops/link-network.json'] };
    }
    let records = 0;
    let matched = false;
    // A busy or conflict lock throws, so the privacy erase records an error instead of "nothing to erase".
    await storeFor(ctx).updateGlobal('linkNetwork', (draft) => {
      const cleaned = graphWithoutClient(normalizeGraph(draft), clientId, ctx);
      records = cleaned.records;
      matched = cleaned.matched;
      if (!matched) return null;
      return cleaned.doc;
    });
    if (!matched) return { action: 'none', records: 0, files: [] };
    scrubLinkNetworkBackups(clientId, ctx);
    return { action: 'delete', records, files: ['seo-ops/link-network.json'] };
  },
});
