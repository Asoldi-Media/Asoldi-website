/**
 * SEO lifecycle for one site: cancellation, pause and downgrade, plus the retention
 * windows and the client-file deletion. Published posts stay on the client site;
 * this module only changes the hub's SEO files.
 *
 * A downgrade stops a feature only when the new plan no longer includes it.
 * One failing step is recorded and the rest still run. Safe mode never revokes
 * tokens over the network and this module never places a call itself.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { isSafeModeActive } from '../safe-mode.js';
import { stopUndelivered } from './blog-queue.js';
import { seoFeaturesForSite } from './features.js';
import { createSeoOpsStore, RETENTION } from './store.js';

export const SEO_LIFECYCLE_FEATURES = Object.freeze([
  'seo.tracking',
  'seo.tracking.organic',
  'seo.tracking.maps',
  'seo.tracking.aiOverview',
  'seo.tracking.aiAssistants',
  'seo.reports',
  'seo.reports.basic',
  'seo.reports.advanced',
  'blog.autoPosts',
  'seo.linkNetwork',
]);

const EVENTS = new Set(['cancelled', 'paused', 'downgraded']);
const MANUAL_LINK_CAP = 50;
const STAMPED_BACKUP_RE = /^(.*)\.(\d{4}-\d{2}-\d{2}T.+)\.json$/;
const OUTBOUND = Object.freeze({
  tracking: ['seo.tracking', 'seo.tracking.organic', 'seo.tracking.maps', 'seo.tracking.aiOverview'],
  reports: ['seo.reports', 'seo.reports.basic', 'seo.reports.advanced'],
  blog: ['blog.autoPosts'],
  aiVisibility: ['seo.tracking.aiAssistants'],
});

function plain(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function pushError(errors, code) {
  if (code && !errors.includes(code)) errors.push(code);
}

function atIso(now) {
  if (now instanceof Date && Number.isFinite(now.getTime())) return now.toISOString();
  if (typeof now === 'number' && Number.isFinite(now)) return new Date(now).toISOString();
  const ms = Date.parse(String(now ?? ''));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : new Date().toISOString();
}

function planSiteOf(options) {
  const plan = options.plan ?? options.site;
  if (typeof plan === 'string' && plan.trim()) {
    const tier = plan.trim();
    return { websitePlan: tier, sitePlan: { tierId: tier } };
  }
  if (plain(plan)) return plan;
  return null;
}

function planStamp(planSite) {
  if (!planSite) return '';
  const tier = String(planSite.sitePlan?.tierId || planSite.websitePlan || planSite.tierId || '');
  try {
    return `${tier}:${seoFeaturesForSite(planSite).list.join(',')}`.slice(0, 2000);
  } catch {
    return tier.slice(0, 40);
  }
}

function alreadyDone(doc, event, planId) {
  const mark = doc?.seoLifecycle;
  if (!plain(mark) || mark.status !== 'done' || mark.event !== event) return false;
  return event !== 'downgraded' || mark.plan === planId;
}

function keysToStop(event, planSite) {
  if (event === 'cancelled' || event === 'paused') return [...SEO_LIFECYCLE_FEATURES];
  if (event !== 'downgraded' || !planSite) return [];
  const features = seoFeaturesForSite(planSite);
  return SEO_LIFECYCLE_FEATURES.filter((key) => !features.has(key));
}

function stoppedFlag(doc, key) {
  const flags = doc?.stopped;
  if (!plain(flags)) return false;
  const parts = String(key || '').split('.');
  for (let i = 1; i <= parts.length; i += 1) {
    const value = flags[parts.slice(0, i).join('.')];
    if (value === true || value?.stopped === true) return true;
  }
  return false;
}

/** Which paid and outbound groups are still open. A stopped ancestor closes its children. */
export function seoOutboundOpen(doc) {
  const open = {};
  for (const [name, keys] of Object.entries(OUTBOUND)) {
    open[name] = keys.some((key) => !stoppedFlag(doc, key));
  }
  return open;
}

/** Runs the paid and outbound groups that are still open. Stopped groups are not called. */
export async function runSeoOutbound(doc, spies = {}) {
  const open = seoOutboundOpen(doc);
  if (open.tracking && typeof spies.paid === 'function') await spies.paid({ feature: 'tracking' });
  if (open.reports && typeof spies.paid === 'function') await spies.paid({ feature: 'reports' });
  if (open.aiVisibility && typeof spies.paid === 'function') await spies.paid({ feature: 'aiVisibility' });
  if (open.blog && typeof spies.fetch === 'function') await spies.fetch('blog');
  return open;
}

function hostName(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  try {
    const url = new URL(text.includes('://') ? text : `https://${text}`);
    return url.hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
  } catch {
    return '';
  }
}

function hrefsOf(item) {
  const found = [];
  const re = /href\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
  for (const match of String(item?.html || '').matchAll(re)) {
    const raw = match[1] || match[2] || '';
    if (/^https?:\/\//i.test(raw)) found.push(raw);
  }
  if (item?.networkLink?.href) found.push(String(item.networkLink.href));
  if (Array.isArray(item?.links)) {
    for (const link of item.links) {
      const href = typeof link === 'string' ? link : link?.href;
      if (href && /^https?:\/\//i.test(String(href))) found.push(String(href));
    }
  }
  return found;
}

function hostsFor(siteKey, siteDoc, graph) {
  const hosts = new Set();
  const add = (value) => {
    const host = hostName(value);
    if (host) hosts.add(host);
  };
  add(siteDoc?.domain);
  const rows = [...(graph?.edges || []), ...(graph?.history || [])];
  for (const edge of rows) {
    if (edge?.from === siteKey) add(edge.fromHost || edge.from);
    if (edge?.to === siteKey) add(edge.toHost || edge.to);
  }
  return hosts;
}

function collectLinkPosts(siteKey, siteDoc, graph, others) {
  const rows = [];
  const seen = new Set();
  const add = (item, owner, direction, href) => {
    const postId = String(item?.id || '').slice(0, 80);
    if (!postId || rows.length >= MANUAL_LINK_CAP) return;
    const mark = `${owner}\0${postId}`;
    if (seen.has(mark)) return;
    seen.add(mark);
    const row = { postId, siteKey: String(owner).slice(0, 80), direction };
    if (href) row.href = String(href).slice(0, 300);
    rows.push(row);
  };
  for (const item of Array.isArray(siteDoc?.blogQueue) ? siteDoc.blogQueue : []) {
    const hrefs = hrefsOf(item);
    if (hrefs.length) add(item, siteKey, 'from', hrefs[0]);
  }
  const hosts = hostsFor(siteKey, siteDoc, graph);
  for (const other of others) {
    if (rows.length >= MANUAL_LINK_CAP) break;
    for (const item of other.doc?.blogQueue || []) {
      const hrefs = hrefsOf(item).filter((href) => hosts.has(hostName(href)));
      if (hrefs.length) add(item, other.siteKey, 'to', hrefs[0]);
    }
  }
  return rows.slice(0, MANUAL_LINK_CAP);
}

function loadOtherSites(store, siteKey, errors) {
  let keys = [];
  try {
    keys = typeof store.listSites === 'function' ? store.listSites() : [];
  } catch {
    pushError(errors, 'link-posts');
    return [];
  }
  const docs = [];
  for (const key of keys) {
    if (key === siteKey) continue;
    try {
      const doc = store.readSite(key);
      if (Array.isArray(doc?.blogQueue) && doc.blogQueue.length) docs.push({ siteKey: key, doc });
    } catch {
      pushError(errors, 'link-posts');
    }
  }
  return docs;
}

function memberKey(member) {
  if (typeof member === 'string') return member;
  if (plain(member)) return String(member.siteKey || '');
  return '';
}

function dropSite(raw, siteKey) {
  const doc = plain(raw) ? raw : {};
  const key = String(siteKey || '');
  const edges = Array.isArray(doc.edges) ? doc.edges : [];
  const members = Array.isArray(doc.members) ? doc.members : [];
  const history = Array.isArray(doc.history) ? doc.history : [];
  const nextEdges = edges.filter((edge) => edge && edge.from !== key && edge.to !== key);
  const nextMembers = members.filter((member) => memberKey(member) !== key);
  const nextHistory = history.filter((edge) => edge && edge.from !== key && edge.to !== key);
  const changed = nextEdges.length !== edges.length || nextMembers.length !== members.length || nextHistory.length !== history.length;
  if (!changed) return { changed: false, doc };
  return { changed: true, doc: { ...doc, edges: nextEdges, members: nextMembers, history: nextHistory } };
}

async function removeFromStore(store, siteKey) {
  if (typeof store.updateGlobal !== 'function') {
    const error = new Error('link-network');
    error.code = 'link-network';
    throw error;
  }
  await store.updateGlobal('linkNetwork', (draft) => {
    const next = dropSite(draft, siteKey);
    return next.changed ? next.doc : null;
  });
}

async function tokenModule() {
  for (const name of ['blog-queue-tokens.js', 'blog-tokens.js']) {
    const url = new URL(`./${name}`, import.meta.url);
    if (!existsSync(url)) continue;
    return import(url.href);
  }
  return null;
}

async function revokeBlogQueueTokens(siteKey, { tokenStore, safeMode, now }) {
  const mod = tokenStore || await tokenModule();
  if (!mod) return;
  if (safeMode) {
    if (typeof mod.revokeLocal === 'function') await mod.revokeLocal(siteKey, { now, safeMode: true });
    return;
  }
  const fn = [mod.revokeAll, mod.revokeForSite, mod.revokeBlogQueueTokens].find((item) => typeof item === 'function');
  if (typeof fn === 'function') await fn(siteKey, { now, safeMode: false });
}

function applyStops(draft, keys) {
  const stopped = plain(draft.stopped) ? { ...draft.stopped } : {};
  for (const key of keys) stopped[key] = true;
  draft.stopped = stopped;
}

async function runLifecycle(options) {
  const errors = [];
  const siteKey = String(options.siteKey || '').trim();
  const event = String(options.event || '');
  if (!EVENTS.has(event) || !siteKey) return { changed: false, noop: false, errors: ['event'], stopped: [] };
  const store = options.store;
  if (!store || typeof store.readSite !== 'function' || typeof store.updateSite !== 'function') {
    return { changed: false, noop: false, errors: ['site'], stopped: [] };
  }
  const now = atIso(options.now);
  const safeMode = options.safeMode === undefined ? isSafeModeActive() : options.safeMode === true;
  let doc = null;
  let siteReadable = true;
  try {
    doc = store.readSite(siteKey);
  } catch {
    pushError(errors, 'site');
    siteReadable = false;
  }
  const planSite = planSiteOf(options);
  const planId = planStamp(planSite);
  if (event === 'downgraded' && !planSite) pushError(errors, 'plan');
  let stopping = [];
  try {
    stopping = keysToStop(event, planSite);
  } catch {
    pushError(errors, 'plan');
    stopping = [];
  }
  if (siteReadable && doc && alreadyDone(doc, event, planId)) {
    return { changed: false, noop: true, errors: [], stopped: stopping };
  }

  let graph = null;
  let posts = [];
  if (stopping.includes('seo.linkNetwork')) {
    try {
      graph = typeof store.readGlobal === 'function' ? store.readGlobal('linkNetwork') : null;
    } catch {
      pushError(errors, 'link-network');
    }
    try {
      const others = loadOtherSites(store, siteKey, errors);
      posts = collectLinkPosts(siteKey, doc, graph, others);
    } catch {
      pushError(errors, 'link-posts');
    }
    if (typeof options.linkNetwork?.removeSite === 'function') {
      try {
        await options.linkNetwork.removeSite(siteKey);
      } catch {
        pushError(errors, 'link-network');
      }
    }
    try {
      await removeFromStore(store, siteKey);
    } catch {
      pushError(errors, 'link-network');
    }
  }
  if (stopping.includes('blog.autoPosts')) {
    try {
      await revokeBlogQueueTokens(siteKey, { tokenStore: options.tokenStore, safeMode, now });
    } catch {
      pushError(errors, 'tokens');
    }
  }

  if (!siteReadable) return { changed: false, noop: false, errors, stopped: stopping };
  let skipped = false;
  try {
    await store.updateSite(siteKey, (draft) => {
      if (alreadyDone(draft, event, planId)) {
        skipped = true;
        return null;
      }
      applyStops(draft, stopping);
      if (stopping.includes('blog.autoPosts')) {
        try {
          draft.blogQueue = stopUndelivered(draft.blogQueue, now);
        } catch {
          pushError(errors, 'blog-queue');
        }
      }
      if (stopping.includes('seo.linkNetwork')) draft.manualLinkPosts = posts.slice(0, MANUAL_LINK_CAP);
      draft.seoLifecycle = {
        event,
        at: now,
        plan: planId,
        status: errors.length ? 'partial' : 'done',
      };
      return undefined;
    });
  } catch {
    pushError(errors, 'site');
    return { changed: false, noop: false, errors, stopped: stopping };
  }
  if (skipped) return { changed: false, noop: true, errors: [], stopped: stopping };
  return { changed: true, noop: false, errors, stopped: stopping };
}

export async function applySeoLifecycle(options = {}) {
  try {
    return await runLifecycle(options || {});
  } catch {
    return { changed: false, noop: false, errors: ['lifecycle'], stopped: [] };
  }
}

function monthsBefore(now, months) {
  const date = new Date(now);
  date.setUTCMonth(date.getUTCMonth() - months);
  return date.getTime();
}

/**
 * Drops rank snapshots and monthly rank rows older than RETENTION.rankAggregateMonths (24),
 * reports older than RETENTION.reportsMonths (26) and AI checks older than
 * RETENTION.aiVisibilityMonths (12). Undated rows stay. The store's write path still
 * applies its own bounds on top of this.
 */
export function applySeoRetention(doc, now = new Date()) {
  if (!plain(doc)) return doc;
  const clock = now instanceof Date ? now : new Date(now);
  const when = Number.isFinite(clock.getTime()) ? clock : new Date();
  const rankMonths = Number(RETENTION.rankAggregateMonths);
  if (plain(doc.ranks) && Number.isFinite(rankMonths) && rankMonths >= 0) {
    const cutoff = monthsBefore(when, rankMonths);
    const dropMonth = new Date(cutoff).toISOString().slice(0, 7);
    if (Array.isArray(doc.ranks.snapshots)) {
      doc.ranks.snapshots = doc.ranks.snapshots.filter((row) => {
        const at = Date.parse(row?.ranAt || '');
        return !Number.isFinite(at) || at >= cutoff;
      });
    }
    if (Array.isArray(doc.ranks.monthly)) {
      doc.ranks.monthly = doc.ranks.monthly.filter((row) => !row?.month || String(row.month) >= dropMonth);
    }
  }
  const reportMonths = Number(RETENTION.reportsMonths ?? RETENTION.reports);
  if (Number.isFinite(reportMonths) && reportMonths >= 0 && Array.isArray(doc.reports)) {
    const cutoff = monthsBefore(when, reportMonths);
    doc.reports = doc.reports.filter((row) => {
      const at = Date.parse(row?.generatedAt || row?.at || row?.period?.to || row?.period?.from || '');
      return !Number.isFinite(at) || at >= cutoff;
    });
  }
  const aiMonths = Number(RETENTION.aiVisibilityMonths);
  if (plain(doc.aiVisibility) && Array.isArray(doc.aiVisibility.checks) && Number.isFinite(aiMonths) && aiMonths >= 0) {
    const cutoff = monthsBefore(when, aiMonths);
    doc.aiVisibility.checks = doc.aiVisibility.checks.filter((row) => {
      const at = Date.parse(row?.at || '');
      return !Number.isFinite(at) || at >= cutoff;
    });
  }
  return doc;
}

function dataRoot(store) {
  return resolve(dirname(store.clientPath('root-probe')), '../..');
}

function relPath(base, file) {
  return relative(base, file).split('\\').join('/');
}

function isBackupOf(name, backupName) {
  if (name === `${backupName}.latest.json`) return true;
  const match = STAMPED_BACKUP_RE.exec(name);
  return Boolean(match && match[1] === backupName);
}

function backupPaths(backupName, dir) {
  if (!backupName || !existsSync(dir)) return [];
  try {
    return readdirSync(dir).filter((name) => isBackupOf(name, backupName)).map((name) => join(dir, name));
  } catch {
    return [];
  }
}

function readObject(file) {
  if (!existsSync(file)) return { missing: true, ok: false, text: '' };
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return { missing: false, ok: false, text: '', unreadable: true };
  }
  try {
    const doc = JSON.parse(text);
    if (!plain(doc)) return { missing: false, ok: false, text };
    return { missing: false, ok: true, doc, text };
  } catch {
    return { missing: false, ok: false, text };
  }
}

function mentions(text, id, key) {
  return text.includes(`"${id}"`) || (key && key !== id && text.includes(`"${key}"`));
}

function sameId(value, id, key) {
  const text = String(value ?? '').trim();
  return text !== '' && (text === id || text === key);
}

function siteKeysFromClient(doc) {
  const keys = [];
  if (!plain(doc)) return keys;
  if (typeof doc.siteKey === 'string') keys.push(doc.siteKey);
  if (Array.isArray(doc.siteKeys)) keys.push(...doc.siteKeys.filter((item) => typeof item === 'string'));
  if (Array.isArray(doc.sites)) {
    for (const site of doc.sites) {
      if (typeof site === 'string') keys.push(site);
      else if (plain(site) && typeof site.siteKey === 'string') keys.push(site.siteKey);
    }
  }
  return keys;
}

function siteBelongs(doc, id, key, siteKey, extraKeys) {
  if (!plain(doc)) return extraKeys.has(siteKey);
  if (sameId(doc.salesClientId, id, key) || sameId(doc.clientId, id, key)) return true;
  if (plain(doc.client) && (sameId(doc.client.id, id, key) || sameId(doc.client.salesClientId, id, key))) return true;
  return extraKeys.has(siteKey) || extraKeys.has(String(doc.siteKey || ''));
}

async function removeFiles(store, kind, id, backupName, file, base, removed) {
  const backupDir = join(base, 'backups');
  const existed = [];
  if (existsSync(file)) existed.push(file);
  for (const backup of backupPaths(backupName, backupDir)) existed.push(backup);
  if (kind === 'client') await store.deleteClient(id);
  else await store.deleteSite(id);
  let leftover = false;
  for (const path of existed) {
    if (existsSync(path)) leftover = true;
    else removed.add(relPath(base, path));
  }
  return leftover;
}

async function runDelete(salesClientId, { store, dataDir } = {}) {
  const seo = store || createSeoOpsStore(dataDir ? { dataDir } : {});
  let key = '';
  try {
    key = seo.sanitizeKey(salesClientId);
  } catch {
    return { files: [], status: 'incomplete' };
  }
  const id = String(salesClientId ?? '').trim();
  const base = dataRoot(seo);
  const removed = new Set();
  let incomplete = false;
  const clientFile = seo.clientPath(id);
  const clientParsed = readObject(clientFile);
  const extraKeys = new Set(clientParsed.ok ? siteKeysFromClient(clientParsed.doc) : []);
  if (!clientParsed.missing && !clientParsed.ok) incomplete = true;
  else if (clientParsed.ok) {
    try {
      if (await removeFiles(seo, 'client', id, seo.backupNameForClient(id), clientFile, base, removed)) incomplete = true;
    } catch {
      incomplete = true;
    }
  }
  let siteKeys = [];
  try {
    siteKeys = typeof seo.listSites === 'function' ? seo.listSites() : [];
  } catch {
    incomplete = true;
  }
  for (const siteKey of siteKeys) {
    const file = seo.sitePath(siteKey);
    const parsed = readObject(file);
    if (parsed.missing) continue;
    if (!parsed.ok) {
      if (parsed.unreadable || mentions(parsed.text, id, key) || extraKeys.has(siteKey)) incomplete = true;
      continue;
    }
    if (!siteBelongs(parsed.doc, id, key, siteKey, extraKeys)) continue;
    try {
      if (await removeFiles(seo, 'site', siteKey, seo.backupNameForSite(siteKey), file, base, removed)) incomplete = true;
    } catch {
      incomplete = true;
    }
  }
  return { files: [...removed].sort(), status: incomplete ? 'incomplete' : 'complete' };
}

export async function deleteClientSeoData(salesClientId, options = {}) {
  try {
    return await runDelete(salesClientId, options || {});
  } catch {
    return { files: [], status: 'incomplete' };
  }
}
