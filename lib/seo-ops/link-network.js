// Partner links between client sites. The assignment is rebuilt weekly and served only while
// seo.linkNetwork is on. A read drops anyone who is cancelled, downgraded, unreachable or staging,
// so a member leaves every list without waiting for the next rebuild.
//
// Matching: two sites may link when they share an industry, a town or a region, and they are not
// the same industry in the same town. The link text is always the target's business name.
// A pair that linked one way is not reversed until 90 days after that link was removed.
// Adding a member keeps every existing link and changes at most NEW_MEMBER_TOUCH_CAP other sites.
import { createHash } from 'node:crypto';
import { getAutomationSettings, effectiveSwitchMode } from '../../data/automation-settings.js';
import * as hub from '../../data/hub.js';
import * as sales from '../../data/sales.js';
import { salesClientForSite } from '../local-blog-brief.js';
import { registerStore } from '../personal-data.js';
import { isSafeModeActive } from '../safe-mode.js';
import { seoFeaturesForSite } from './features.js';
import { createSeoOpsStore } from './store.js';

export const PAGE_OUTBOUND_CAP = 5;
export const INBOUND_CAP = 5;
export const NEW_MEMBER_TOUCH_CAP = 5;
export const RECIPROCAL_WINDOW_DAYS = 90;
export const NETWORK_SEED = 'link-network-v1';

const DAY = 24 * 60 * 60 * 1000;
const WEEK = 7 * DAY;
const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;

function text(value, max = 200) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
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
  const host = text(domain, 253).toLowerCase().replace(/^https?:\/\//, '').split('/')[0].split(':')[0];
  if (!host || host === 'localhost' || host.endsWith('.local')) return '';
  return HOST_RE.test(host) ? host : '';
}

function hrefFor(member) {
  const host = hostOf(member?.domain);
  return host ? `https://${host}/` : '';
}

function rank(from, to) {
  return createHash('sha256').update(`${NETWORK_SEED}|${from}|${to}`).digest('hex');
}

function townFromAddress(address) {
  const parts = text(address, 300).split(',').map((part) => part.trim()).filter(Boolean);
  if (!parts.length) return '';
  return parts[parts.length - 1].replace(/^\d{3,5}\s+/, '').trim();
}

export function isMemberEligible(member) {
  if (!member || typeof member !== 'object') return false;
  if (!text(member.siteKey, 80) || !text(member.businessName, 160) || !hostOf(member.domain)) return false;
  if (member.cancelled === true || member.downgraded === true || member.unreachable === true || member.staging === true) return false;
  if (member.hasLinkNetwork === false || member.hubServicesActive === false) return false;
  const phase = text(member.deliveryPhase, 40).toLowerCase();
  if (phase === 'cancelled' || phase === 'ended' || phase === 'staging') return false;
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
  const industryA = foldMatch(left.industry);
  const industryB = foldMatch(right.industry);
  const townA = foldMatch(left.town);
  const townB = foldMatch(right.town);
  const regionA = foldMatch(left.region);
  const regionB = foldMatch(right.region);
  if (!industryA || !industryB || !townA || !townB) return false;
  if (industryA === industryB && townA === townB) return false;
  if (industryA === industryB || townA === townB) return true;
  return Boolean(regionA && regionB && regionA === regionB);
}

function normalizeMember(member) {
  return {
    siteKey: text(member.siteKey, 80),
    salesClientId: text(member.salesClientId, 80),
    businessName: text(member.businessName, 160),
    industry: text(member.industry, 120),
    town: text(member.town, 80),
    region: text(member.region, 80),
    domain: hostOf(member.domain),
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
  };
}

function cleanHistory(row) {
  if (!row || typeof row !== 'object') return null;
  const from = text(row.from, 80);
  const to = text(row.to, 80);
  const removedAt = text(row.removedAt, 40);
  if (!from || !to || !removedAt) return null;
  return { from, to, assignedAt: text(row.assignedAt, 40), removedAt };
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
  };
}

export function reciprocityBlocks(from, to, graph, now = new Date()) {
  const windowStart = timeOf(now) - RECIPROCAL_WINDOW_DAYS * DAY;
  const doc = graph || {};
  const edges = Array.isArray(doc.edges) ? doc.edges : [];
  if (edges.some((edge) => edge?.from === to && edge?.to === from)) return true;
  for (const row of Array.isArray(doc.history) ? doc.history : []) {
    const removed = Date.parse(row?.removedAt || '');
    if (!Number.isFinite(removed) || removed < windowStart) continue;
    if (row.from === to && row.to === from) return true;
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
  out.sort((a, b) => a.siteKey.localeCompare(b.siteKey));
  return out;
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

  for (const edge of prev.edges) {
    const from = byKey.get(edge.from);
    const to = byKey.get(edge.to);
    if (!from || !to || !pairAllowed(from, to)) {
      history.push({ from: edge.from, to: edge.to, assignedAt: edge.assignedAt, removedAt: nowIso });
      continue;
    }
    edges.push({
      from: from.siteKey,
      to: to.siteKey,
      anchor: to.businessName,
      assignedAt: edge.assignedAt || nowIso,
      fromClientId: from.salesClientId,
      toClientId: to.salesClientId,
    });
  }

  const working = { edges, history };
  function tryAdd(fromKey, toKey) {
    if (!fromKey || !toKey || fromKey === toKey) return false;
    if (edges.some((edge) => edge.from === fromKey && edge.to === toKey)) return false;
    if (edges.filter((edge) => edge.from === fromKey).length >= PAGE_OUTBOUND_CAP) return false;
    if (edges.filter((edge) => edge.to === toKey).length >= INBOUND_CAP) return false;
    if (reciprocityBlocks(fromKey, toKey, working, now)) return false;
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
    });
    return true;
  }

  function fillOutbound(fromKey) {
    const candidates = eligible
      .filter((row) => row.siteKey !== fromKey)
      .sort((a, b) => rank(fromKey, a.siteKey).localeCompare(rank(fromKey, b.siteKey)));
    for (const candidate of candidates) {
      if (edges.filter((edge) => edge.from === fromKey).length >= PAGE_OUTBOUND_CAP) break;
      tryAdd(fromKey, candidate.siteKey);
    }
  }

  const first = prev.edges.length === 0 && prev.members.length === 0;
  if (first) {
    for (const row of eligible) fillOutbound(row.siteKey);
  } else {
    const known = new Set(prev.members);
    const newcomers = eligible.map((row) => row.siteKey).filter((key) => !known.has(key)).sort();
    for (const key of newcomers) {
      fillOutbound(key);
      let touched = 0;
      const older = eligible
        .filter((row) => known.has(row.siteKey))
        .sort((a, b) => rank(a.siteKey, key).localeCompare(rank(b.siteKey, key)));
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
  for (const edge of graph?.edges || []) {
    if (edge.from !== self.siteKey) continue;
    const target = eligible.get(edge.to);
    if (!target || !pairAllowed(self, target)) continue;
    if (liveReverse(graph, self.siteKey, target.siteKey)) continue;
    const href = hrefFor(target);
    if (!href) continue;
    links.push({ href, anchor: target.businessName });
  }
  links.sort((a, b) => rank(self.siteKey, a.href).localeCompare(rank(self.siteKey, b.href)) || a.href.localeCompare(b.href));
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
  hits.sort((a, b) => rank(text(siteKey, 80), a.href).localeCompare(rank(text(siteKey, 80), b.href)));
  return { href: hits[0].href, anchor: hits[0].anchor };
}

export function partnerLinksFor(siteKey, { members, graph, killed = false, allowed = false, mode = 'off', now = new Date() } = {}) {
  if (killed || graph?.killed === true || mode !== 'auto' || allowed !== true) return { enabled: false, links: [] };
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
  };
}

export function blogSchedulerAllowSites(seoSettings) {
  const safe = seoSettings?.safeMode && typeof seoSettings.safeMode === 'object' ? seoSettings.safeMode : {};
  const own = safe.schedulers && typeof safe.schedulers === 'object' ? safe.schedulers['blog-scheduler'] : null;
  const list = Array.isArray(own?.allowSites) ? own.allowSites : (Array.isArray(safe.allowSites) ? safe.allowSites : []);
  return list.map((key) => String(key));
}

export function memberFromSite(site, client = null) {
  const extra = site?.ext?.linkNetwork && typeof site.ext.linkNetwork === 'object' ? site.ext.linkNetwork : {};
  const industry = text(extra.industry || client?.industry || site?.industry, 120);
  const town = text(extra.town || client?.city || client?.town || townFromAddress(client?.businessAddress), 80);
  const region = text(extra.region || client?.county || client?.region || site?.region, 80);
  const phase = text(site?.deliveryPhase, 40).toLowerCase();
  const domain = text(site?.domain, 253);
  const stagingDomain = text(site?.stagingDomain, 253).toLowerCase();
  const cancelledAt = text(client?.delivery?.events?.cancelled?.at, 40);
  let hasLinkNetwork = false;
  try {
    hasLinkNetwork = seoFeaturesForSite(site || {}).has('seo.linkNetwork');
  } catch {
    hasLinkNetwork = false;
  }
  return {
    siteKey: text(site?.site_key, 80),
    salesClientId: text(client?.id, 80),
    businessName: text(client?.businessName || site?.name, 160),
    industry,
    town,
    region,
    domain,
    websitePlan: text(site?.websitePlan, 40),
    hasLinkNetwork,
    cancelled: extra.cancelled === true || phase === 'cancelled' || phase === 'ended' || Boolean(cancelledAt) || site?.hubServicesActive === false,
    downgraded: hasLinkNetwork === false,
    unreachable: extra.unreachable === true || site?.unreachable === true || site?.cms?.unreachable === true,
    staging: extra.staging === true || phase === 'staging' || site?.environment === 'staging' || (Boolean(stagingDomain) && domain.toLowerCase() === stagingDomain),
    deliveryPhase: phase,
    hubServicesActive: site?.hubServicesActive,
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
  return (Array.isArray(siteRows) ? siteRows : []).map((site) => memberFromSite(site, salesClientForSite(site, clientRows || [])));
}

function siteMayUseNetwork(site, client = null) {
  const member = memberFromSite(site, client);
  if (!member.siteKey || member.cancelled || member.downgraded || member.unreachable || member.staging) return false;
  return member.hasLinkNetwork === true;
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
  const listed = blogSchedulerAllowSites(seoSettings).includes(String(site.site_key || ''));
  const client = deps.client === undefined ? clientForSite(site) : deps.client;
  const enabled = mode === 'auto' && listed && !killed && siteMayUseNetwork(site, client);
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

export function rebuildStored(members, { now = new Date(), store = createSeoOpsStore() } = {}) {
  return store.updateGlobal('linkNetwork', (doc) => rebuildAssignment(members, doc, { now }));
}

export function setNetworkKilled(killed, { store = createSeoOpsStore() } = {}) {
  return store.updateGlobal('linkNetwork', (doc) => {
    const next = normalizeGraph(doc);
    next.killed = killed === true;
    return next;
  });
}

export function linkNetworkDue(graph, now = new Date()) {
  const built = Date.parse(graph?.builtAt || '');
  if (!Number.isFinite(built)) return true;
  return timeOf(now) - built >= WEEK;
}

export async function runLinkNetworkTick({ store = createSeoOpsStore(), now = new Date() } = {}) {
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
  const graph = await rebuildStored(loadNetworkMembers(), { now, store });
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
    const scope = keysForClient(clientId, ctx);
    let doc = null;
    try {
      doc = readNetwork();
    } catch {
      doc = normalizeGraph(null);
    }
    const records = [...(doc.edges || []), ...(doc.history || [])].filter((row) => rowHits(row, scope));
    return { records };
  },
  async erase(clientId, ctx = {}) {
    const scope = keysForClient(clientId, ctx);
    let doc = null;
    try {
      doc = readNetwork();
    } catch {
      return { action: 'none', records: 0, files: [] };
    }
    const hits = [...(doc.edges || []), ...(doc.history || [])].filter((row) => rowHits(row, scope));
    if (!hits.length && !(doc.members || []).some((key) => scope.keys.has(key))) return { action: 'none', records: 0, files: [] };
    if (ctx.dryRun === false) {
      await createSeoOpsStore().updateGlobal('linkNetwork', (draft) => {
        const next = normalizeGraph(draft);
        next.edges = next.edges.filter((row) => !rowHits(row, scope));
        next.history = next.history.filter((row) => !rowHits(row, scope));
        next.members = next.members.filter((key) => !scope.keys.has(key));
        return next;
      });
    }
    return { action: 'delete', records: hits.length, files: ['seo-ops/link-network.json'] };
  },
});
