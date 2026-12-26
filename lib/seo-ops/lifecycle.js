/**
 * SEO lifecycle for one site: cancellation, pause and downgrade, plus the retention
 * windows and the client-file deletion. Published posts stay on the client site;
 * this module only changes the hub's SEO files.
 *
 * A downgrade stops a feature only when the new plan no longer includes it.
 * One failing step is recorded and the rest still run. Safe mode never revokes
 * tokens over the network and this module never places a call itself.
 */
import { existsSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { stopUndelivered } from './blog-queue.js';
import { normalizeTierId, seoFeaturesForSite } from './features.js';
import { createSeoOpsStore, monthsBefore, RETENTION } from './store.js';

export const SEO_LIFECYCLE_FEATURES = Object.freeze([
  'seo.tracking',
  'seo.tracking.organic',
  'seo.tracking.maps',
  'seo.tracking.aiOverview',
  'seo.tracking.aiAssistants',
  'seo.reports',
  'seo.reports.basic',
  'seo.reports.advanced',
  'seo.localPack',
  'seo.liveAudit',
  'seo.searchConsole',
  'blog.autoPosts',
  'seo.linkNetwork',
]);

const EVENTS = new Set(['cancelled', 'paused', 'downgraded', 'resumed', 'upgraded']);
const RESTORE = new Set(['resumed', 'upgraded']);
const MANUAL_LINK_CAP = 50;
const STAMPED_BACKUP_RE = /^(.*)\.(\d{4}-\d{2}-\d{2}T.+)\.json$/;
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

function knownPlanTier(planSite) {
  if (!plain(planSite)) return '';
  return normalizeTierId(planSite.sitePlan?.tierId)
    || normalizeTierId(planSite.websitePlan)
    || normalizeTierId(planSite.tierId)
    || '';
}

/** A child stays unflagged while a lifecycle parent the new plan still includes is on. */
function parentStays(key, features) {
  const parts = String(key).split('.');
  for (let i = 1; i < parts.length; i += 1) {
    const parent = parts.slice(0, i).join('.');
    if (SEO_LIFECYCLE_FEATURES.includes(parent) && features.has(parent)) return true;
  }
  return false;
}

function keysToStop(event, planSite) {
  if (event === 'cancelled' || event === 'paused') return [...SEO_LIFECYCLE_FEATURES];
  if (event !== 'downgraded' || !knownPlanTier(planSite)) return [];
  const features = seoFeaturesForSite(planSite);
  return SEO_LIFECYCLE_FEATURES.filter((key) => !features.has(key) && !parentStays(key, features));
}

function keysToClear(planSite) {
  if (!knownPlanTier(planSite)) return [];
  const features = seoFeaturesForSite(planSite);
  return SEO_LIFECYCLE_FEATURES.filter((key) => features.has(key));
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

function graphHosts(graph) {
  const hosts = new Set();
  const add = (value) => {
    const host = hostName(value);
    if (host && host.includes('.')) hosts.add(host);
  };
  for (const member of graph?.members || []) {
    if (typeof member === 'string') add(member);
    else if (plain(member)) {
      add(member.host);
      add(member.domain);
      add(member.liveDomain);
    }
  }
  for (const edge of [...(graph?.edges || []), ...(graph?.history || [])]) {
    if (!edge || typeof edge !== 'object') continue;
    add(edge.fromHost);
    add(edge.toHost);
  }
  return hosts;
}

function linkMatch(item, hosts) {
  const hrefs = hrefsOf(item);
  if (item?.networkLink) return { ok: true, href: hrefs[0] || '' };
  const hit = hrefs.filter((href) => hosts.has(hostName(href)));
  return hit.length ? { ok: true, href: hit[0] } : { ok: false, href: '' };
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
  const hosts = graphHosts(graph);
  for (const item of Array.isArray(siteDoc?.blogQueue) ? siteDoc.blogQueue : []) {
    const match = linkMatch(item, hosts);
    if (match.ok) add(item, siteKey, 'from', match.href);
  }
  for (const other of others) {
    if (rows.length >= MANUAL_LINK_CAP) break;
    for (const item of other.doc?.blogQueue || []) {
      const match = linkMatch(item, hosts);
      if (match.ok) add(item, other.siteKey, 'to', match.href);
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

function dropSite(raw, siteKey, { wipe = false } = {}) {
  const doc = plain(raw) ? raw : {};
  const key = String(siteKey || '');
  const edges = Array.isArray(doc.edges) ? doc.edges : [];
  const members = Array.isArray(doc.members) ? doc.members : [];
  const history = Array.isArray(doc.history) ? doc.history : [];
  const nextEdges = edges.filter((edge) => edge && edge.from !== key && edge.to !== key);
  const nextMembers = members.filter((member) => memberKey(member) !== key);
  const nextHistory = wipe ? history.filter((edge) => edge && edge.from !== key && edge.to !== key) : history;
  const changed = nextEdges.length !== edges.length || nextMembers.length !== members.length || nextHistory.length !== history.length;
  if (!changed) return { changed: false, doc };
  return { changed: true, doc: { ...doc, edges: nextEdges, members: nextMembers, history: nextHistory } };
}

async function removeFromStore(store, siteKey, { wipe = false } = {}) {
  if (typeof store.updateGlobal !== 'function') {
    const error = new Error('link-network');
    error.code = 'link-network';
    throw error;
  }
  await store.updateGlobal('linkNetwork', (draft) => {
    const next = dropSite(draft, siteKey, { wipe });
    return next.changed ? next.doc : null;
  });
}

async function resolveBlogRevoker(options) {
  if (Object.prototype.hasOwnProperty.call(options, 'revokeLocalBlogToken')) {
    return typeof options.revokeLocalBlogToken === 'function' ? options.revokeLocalBlogToken : null;
  }
  try {
    const hub = await import('../../data/hub.js');
    if (typeof hub.revokeLocalBlogToken === 'function') return hub.revokeLocalBlogToken;
  } catch {
    return null;
  }
  return null;
}

function siteFileExists(store, siteKey) {
  try {
    if (typeof store.sitePath !== 'function') return true;
    const path = store.sitePath(siteKey);
    return Boolean(path) && existsSync(path);
  } catch {
    return false;
  }
}

function clearStops(draft, keys) {
  if (!plain(draft.stopped)) return;
  for (const key of keys) delete draft.stopped[key];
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
  const needsPlan = event === 'downgraded' || RESTORE.has(event);
  if (needsPlan && !knownPlanTier(planSite)) pushError(errors, 'plan');
  let stopping = [];
  let clearing = [];
  try {
    stopping = RESTORE.has(event) ? [] : keysToStop(event, planSite);
    clearing = RESTORE.has(event) && !errors.includes('plan') ? keysToClear(planSite) : [];
  } catch {
    pushError(errors, 'plan');
    stopping = [];
    clearing = [];
  }
  if (RESTORE.has(event) && errors.includes('plan')) {
    return { changed: false, noop: false, errors, stopped: [] };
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
    // Pause and a downgrade only leave the active lists. The history stays. Cancellation deletes the site from the graph.
    const wipe = event === 'cancelled';
    if (wipe && typeof options.linkNetwork?.removeSite === 'function') {
      try {
        await options.linkNetwork.removeSite(siteKey);
      } catch {
        pushError(errors, 'link-network');
      }
    }
    try {
      await removeFromStore(store, siteKey, { wipe });
    } catch {
      pushError(errors, 'link-network');
    }
  }
  if (stopping.includes('blog.autoPosts')) {
    const revoker = await resolveBlogRevoker(options);
    if (typeof revoker !== 'function') pushError(errors, 'tokens-pending');
    else {
      try {
        // A refused revoke ({ ok: false }) counts like a thrown one: the status stays 'partial' so a later run retries.
        const revoked = await revoker(siteKey);
        if (revoked && typeof revoked === 'object' && revoked.ok === false) pushError(errors, 'tokens');
      } catch {
        pushError(errors, 'tokens');
      }
    }
  }

  if (!siteReadable) return { changed: false, noop: false, errors, stopped: stopping };
  // A site that never had a file has nothing to stop on disk. Do not create a stub.
  if (!siteFileExists(store, siteKey)) {
    return { changed: false, noop: false, errors, stopped: stopping };
  }
  let skipped = false;
  try {
    await store.updateSite(siteKey, (draft) => {
      if (alreadyDone(draft, event, planId)) {
        skipped = true;
        return null;
      }
      if (RESTORE.has(event)) {
        const before = JSON.stringify(draft.stopped || null);
        const hadMark = draft.seoLifecycle !== undefined;
        clearStops(draft, clearing);
        delete draft.seoLifecycle;
        if (JSON.stringify(draft.stopped || null) === before && !hadMark) {
          skipped = true;
          return null;
        }
        return undefined;
      }
      if (stopping.length) applyStops(draft, stopping);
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

function sameId(value, id, key) {
  const text = String(value ?? '').trim();
  return text !== '' && (text === id || text === key);
}

function rememberKey(keys, value, sanitize) {
  if (typeof value !== 'string') return;
  const raw = value.trim();
  if (!raw) return;
  keys.add(raw);
  if (typeof sanitize !== 'function') return;
  try {
    keys.add(sanitize(raw));
  } catch {
    // A value that is not a file key still matches the raw text above.
  }
}

function siteKeysFromClient(doc, sanitize) {
  const keys = new Set();
  if (!plain(doc)) return keys;
  rememberKey(keys, doc.siteKey, sanitize);
  if (Array.isArray(doc.siteKeys)) for (const item of doc.siteKeys) rememberKey(keys, item, sanitize);
  if (Array.isArray(doc.sites)) {
    for (const site of doc.sites) {
      if (typeof site === 'string') rememberKey(keys, site, sanitize);
      else if (plain(site)) rememberKey(keys, site.siteKey, sanitize);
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

function siteKeyFromBackupName(name) {
  const prefix = 'seo-ops__sites__';
  if (!name.startsWith(prefix)) return '';
  const body = name.slice(prefix.length);
  const at = body.indexOf('.json.');
  return at > 0 ? body.slice(0, at) : '';
}

async function removeOrphanClientBackups(seo, id, backupName, file, base, removed) {
  const paths = backupPaths(backupName, join(base, 'backups'));
  if (!paths.length) return false;
  return removeFiles(seo, 'client', id, backupName, file, base, removed);
}

function takeSiteBackups(base, id, key, extraKeys, removed, kept) {
  const backupDir = join(base, 'backups');
  if (!existsSync(backupDir)) return false;
  let names = [];
  try {
    names = readdirSync(backupDir);
  } catch {
    return true;
  }
  let incomplete = false;
  for (const name of names) {
    if (!siteKeyFromBackupName(name)) continue;
    const path = join(backupDir, name);
    const parsed = readObject(path);
    const rel = relPath(base, path);
    if (!parsed.ok) {
      incomplete = true;
      kept.add(rel);
      continue;
    }
    const siteKey = siteKeyFromBackupName(name);
    if (!siteBelongs(parsed.doc, id, key, siteKey, extraKeys)) continue;
    try {
      unlinkSync(path);
      if (existsSync(path)) {
        incomplete = true;
        kept.add(rel);
      } else removed.add(rel);
    } catch {
      incomplete = true;
      kept.add(rel);
    }
  }
  return incomplete;
}

async function runDelete(salesClientId, { store, dataDir } = {}) {
  const seo = store || createSeoOpsStore(dataDir ? { dataDir } : {});
  let key = '';
  try {
    key = seo.sanitizeKey(salesClientId);
  } catch {
    return { files: [], kept: [], status: 'incomplete' };
  }
  const id = String(salesClientId ?? '').trim();
  const base = dataRoot(seo);
  const removed = new Set();
  const kept = new Set();
  let incomplete = false;
  const clientFile = seo.clientPath(id);
  const clientParsed = readObject(clientFile);
  const extraKeys = clientParsed.ok ? siteKeysFromClient(clientParsed.doc, seo.sanitizeKey) : new Set();
  const clientBackup = seo.backupNameForClient(id);
  if (!clientParsed.missing && !clientParsed.ok) {
    incomplete = true;
    kept.add(relPath(base, clientFile));
  }
  // Set when a site that belongs to the client could not be removed (or the sites could not be listed).
  let holdClient = false;
  let siteKeys = [];
  try {
    siteKeys = typeof seo.listSites === 'function' ? seo.listSites() : [];
  } catch {
    incomplete = true;
    holdClient = true;
  }
  for (const siteKey of siteKeys) {
    const file = seo.sitePath(siteKey);
    const parsed = readObject(file);
    if (parsed.missing) continue;
    if (!parsed.ok) {
      incomplete = true;
      kept.add(relPath(base, file));
      continue;
    }
    if (!siteBelongs(parsed.doc, id, key, siteKey, extraKeys)) continue;
    try {
      if (await removeFiles(seo, 'site', siteKey, seo.backupNameForSite(siteKey), file, base, removed)) {
        incomplete = true;
        holdClient = true;
      }
    } catch {
      incomplete = true;
      holdClient = true;
    }
  }
  if (takeSiteBackups(base, id, key, extraKeys, removed, kept)) incomplete = true;
  // The client file names the sites, so it goes last and stays while one of its sites is still
  // there: a retry still finds them.
  if (clientParsed.ok && holdClient) {
    kept.add(relPath(base, clientFile));
  } else if (clientParsed.ok) {
    try {
      if (await removeFiles(seo, 'client', id, clientBackup, clientFile, base, removed)) incomplete = true;
    } catch {
      incomplete = true;
    }
  } else if (clientParsed.missing) {
    try {
      if (await removeOrphanClientBackups(seo, id, clientBackup, clientFile, base, removed)) incomplete = true;
    } catch {
      incomplete = true;
    }
  }
  return {
    files: [...removed].sort(),
    kept: [...kept].sort(),
    status: incomplete ? 'incomplete' : 'complete',
  };
}

/**
 * The files deleteClientSeoData would remove when nothing goes wrong, as paths under the data
 * folder. Read only: nothing is deleted. Used for the erase dry run.
 */
export function listClientSeoFiles(salesClientId, { store, dataDir } = {}) {
  try {
    const seo = store || createSeoOpsStore(dataDir ? { dataDir } : {});
    const key = seo.sanitizeKey(salesClientId);
    const id = String(salesClientId ?? '').trim();
    const base = dataRoot(seo);
    const listed = new Set();
    const addExisting = (file, backupName) => {
      if (existsSync(file)) listed.add(relPath(base, file));
      for (const backup of backupPaths(backupName, join(base, 'backups'))) listed.add(relPath(base, backup));
    };
    const clientFile = seo.clientPath(id);
    const clientParsed = readObject(clientFile);
    const extraKeys = clientParsed.ok ? siteKeysFromClient(clientParsed.doc, seo.sanitizeKey) : new Set();
    const siteKeys = typeof seo.listSites === 'function' ? seo.listSites() : [];
    for (const siteKey of siteKeys) {
      const file = seo.sitePath(siteKey);
      const parsed = readObject(file);
      if (!parsed.ok || !siteBelongs(parsed.doc, id, key, siteKey, extraKeys)) continue;
      addExisting(file, seo.backupNameForSite(siteKey));
    }
    const backupDir = join(base, 'backups');
    if (existsSync(backupDir)) {
      for (const name of readdirSync(backupDir)) {
        const siteKey = siteKeyFromBackupName(name);
        if (!siteKey) continue;
        const parsed = readObject(join(backupDir, name));
        if (parsed.ok && siteBelongs(parsed.doc, id, key, siteKey, extraKeys)) listed.add(relPath(base, join(backupDir, name)));
      }
    }
    if (clientParsed.ok || clientParsed.missing) addExisting(clientFile, seo.backupNameForClient(id));
    return [...listed].sort();
  } catch {
    return [];
  }
}

/** Writes salesClientId onto the site document so a later deletion can find the file. */
export async function linkSiteToClient(siteKey, salesClientId, store) {
  const seo = store || createSeoOpsStore();
  const id = String(salesClientId ?? '').trim();
  const key = String(siteKey || '').trim();
  if (!id || !key) return { ok: false };
  await seo.updateSite(key, (draft) => {
    draft.salesClientId = id;
  });
  return { ok: true };
}

export async function deleteClientSeoData(salesClientId, options = {}) {
  try {
    return await runDelete(salesClientId, options || {});
  } catch {
    return { files: [], kept: [], status: 'incomplete' };
  }
}
