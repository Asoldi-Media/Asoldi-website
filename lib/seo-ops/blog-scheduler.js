/**
 * Automatic blog posts. Dark until both of these are on:
 *   - automation switch seo.blogQueue ({enabled, mode, paused}; off and paused do nothing)
 *   - the site's key in the blog-scheduler allow list (seo-ops settings safeMode.schedulers
 *     ['blog-scheduler'].allowSites). The shared safeMode.allowSites is not a fallback.
 *
 * The allow list is the per-site switch whether or not hub safe mode is on. An empty list
 * means no site. With the switch off, paused, or the site not listed, a tick does not read
 * a site file and does not write one.
 *
 * In shadow the tick decides and writes nothing, and it does not call the generator.
 * In auto it writes. A tick adds at most one post per site. The generator is injected
 * (generate(brief, topic, ctx)) so the writer can be built separately. A claimed post
 * with no draft is marked failed after 15 minutes.
 *
 * Tier 1, a site whose blog is off, and a site the local-blog gate refuses get no new
 * post. In auto, their undelivered posts are marked stopped. A cancelled site past its
 * service end is stopped the same way and gets nothing new.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { getAutomationSettings } from '../../data/automation-settings.js';
import { localBlogAutoPostsEnabled, salesClientForSite } from '../local-blog-brief.js';
import { serviceStopBlock } from '../cancellation-stops.js';
import { lifecycleJobBlock, lifecycleState } from '../delivery-lifecycle.js';
import { buildBlogBriefV2 } from './blog-brief.js';
import {
  blogCadenceAllows,
  expireUnacked,
  expirePendingClient,
  expireUndelivered,
  failOrphanedQueued,
  newQueuedPost,
  pickBlogKeyword,
  stopUndelivered,
  withBlogStatus,
} from './blog-queue.js';
import { recordPhraseFilter } from './record-consumers.js';
import { schedulerAllowSites } from './schedulers.js';
import {
  applySiteRetention,
  createSeoOpsStore,
  defaultSeoOpsSettings,
  readSeoOpsSettings,
  siteWithLifecycleStops,
} from './store.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const GENERATE_TIMEOUT_MS = 5 * 60 * 1000;
const NO_TOPICS_TASK_ID = 'blog-no-topics';
const NO_TOPICS_RETRY_MS = 7 * DAY_MS;
const APPROVAL_WAIT = 3;
let timer = null;
let running = false;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function blogSiteKey(site) {
  return String(site?.site_key || site?.siteKey || site?.id || '').trim();
}

/** off | paused | shadow | auto. Missing, disabled, paused, or unreadable settings are off (paused stays 'paused'). */
export function blogQueueSwitchMode(settings) {
  let resolved = settings;
  if (!resolved) {
    try {
      resolved = getAutomationSettings();
    } catch {
      return 'off';
    }
  }
  const node = resolved?.seo?.blogQueue;
  if (!node || typeof node !== 'object' || Array.isArray(node) || node.enabled !== true) return 'off';
  if (node.paused) return 'paused';
  return node.mode === 'auto' ? 'auto' : 'shadow';
}

/**
 * Whether this site may pull and ack the queue. The switch must be on (shadow or auto, not
 * paused) and the site key must be on the blog-scheduler allow list. Anything unreadable is off.
 */
export function blogQueueDeliveryEnabled(site, settings, seoSettings) {
  const mode = blogQueueSwitchMode(settings);
  if (mode !== 'shadow' && mode !== 'auto') return false;
  const key = blogSiteKey(site);
  if (!key) return false;
  try {
    return schedulerAllowSites('blog-scheduler', seoSettings).includes(key);
  } catch {
    return false;
  }
}

/** site-config `blogQueue`. `enabled` is true only for an allow-listed site while the switch is on. */
export function blogQueuePublicConfig(site, { settings = null, seoSettings = null } = {}) {
  let resolvedSettings = settings;
  let resolvedSeo = seoSettings;
  if (!resolvedSettings) {
    try { resolvedSettings = getAutomationSettings(); } catch { resolvedSettings = null; }
  }
  if (!resolvedSeo) {
    try { resolvedSeo = readSeoOpsSettings(); } catch { resolvedSeo = null; }
  }
  return { enabled: blogQueueDeliveryEnabled(site, resolvedSettings, resolvedSeo) };
}

function toMs(now) {
  if (now instanceof Date) return now.getTime();
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  const ms = Date.parse(String(now ?? ''));
  return Number.isFinite(ms) ? ms : Date.now();
}

/** Weekly cap the tick uses: `site.cadence`, else `site.postsPerWeek`, else the seo default (1). */
export function blogPostsPerWeek(site, seoSettings) {
  const cap = Number(seoSettings?.blog?.maxPostsPerWeek);
  const max = Number.isFinite(cap) && cap >= 0 ? Math.floor(cap) : 3;
  const fallbackRaw = Number(seoSettings?.blog?.defaultPostsPerWeek);
  const fallback = Number.isFinite(fallbackRaw) && fallbackRaw > 0 ? Math.floor(fallbackRaw) : 1;
  const hasCadence = site?.cadence !== undefined && site?.cadence !== null && site?.cadence !== '';
  const raw = hasCadence ? site.cadence : site?.postsPerWeek;
  if (raw === undefined || raw === null || raw === '') return Math.min(fallback, max);
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.floor(n), max);
}

function containsTown(phrase, town) {
  const place = String(town ?? '').replace(/\s+/g, ' ').trim().toLocaleLowerCase('nb-NO');
  if (!place) return false;
  const text = String(phrase ?? '').replace(/\s+/g, ' ').trim().toLocaleLowerCase('nb-NO');
  const body = place.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Word characters are Unicode letters and numbers. A trailing s is the Norwegian genitive (Skis).
  return new RegExp(`(?<![\\p{L}\\p{N}])${body}s?(?![\\p{L}\\p{N}])`, 'u').test(text);
}

/** faq is a question row. local and question stay. Any other role counts when the phrase names the town. */
function isTopicCandidate(row, town) {
  const role = String(row?.role || '').toLowerCase();
  if (role === 'local' || role === 'question' || role === 'faq') return true;
  return containsTown(row?.phrase || row?.keyword || '', town);
}

/** Agreed keywords, then local and question candidates, page-map primaries, and the town. */
function topicPhrases(site, clientRecord, profile, client) {
  if (Array.isArray(site?.keywords) && site.keywords.length) return site.keywords;
  const brandName = String(
    client?.businessName || site?.name || profile?.clientDataBank?.generalInfo?.companyName || '',
  ).trim();
  const keep = recordPhraseFilter(clientRecord, { brandName });
  const keepApproved = recordPhraseFilter(clientRecord, { brand: false });
  const town = clientRecord?.planSummary?.town;
  const out = [];
  const add = (value, filter) => {
    const phrase = String(value ?? '').replace(/\s+/g, ' ').trim();
    if (phrase && filter(phrase)) out.push(phrase);
  };
  for (const row of Array.isArray(clientRecord?.agreedKeywords) ? clientRecord.agreedKeywords : []) {
    if (isPlainObject(row) && row.status && row.status !== 'approved') continue;
    add(typeof row === 'string' ? row : (row?.phrase || row?.keyword || ''), keepApproved);
  }
  for (const row of Array.isArray(clientRecord?.planSummary?.candidates) ? clientRecord.planSummary.candidates : []) {
    if (!isTopicCandidate(row, town)) continue;
    add(row?.phrase || row?.keyword || '', keep);
  }
  const maps = [
    ...(Array.isArray(clientRecord?.pageMap) ? clientRecord.pageMap : []),
    ...(Array.isArray(clientRecord?.planSummary?.pageMap) ? clientRecord.planSummary.pageMap : []),
  ];
  for (const row of maps) {
    if (!row || row.indexable === false) continue;
    add(typeof row === 'string' ? row : row.primary, keep);
  }
  add(town, keep);
  add(profile?.clientDataBank?.websiteCreatorQuestions?.town, keep);
  return out;
}

function limitsOf(seoSettings) {
  const max = Number(seoSettings?.blog?.maxPostsPerClusterPer90d);
  const days = Number(seoSettings?.blog?.expireAfterDays);
  return {
    cooldownMs: 30 * DAY_MS,
    windowMs: 90 * DAY_MS,
    maxPerWindow: Number.isFinite(max) && max >= 0 ? max : 2,
    expireDays: Number.isFinite(days) && days > 0 ? days : 14,
  };
}

function clip(value, max) {
  const text = String(value ?? '');
  return text.length <= max ? text : text.slice(0, max);
}

function waitingOnApproval(queue) {
  // Delivered posts the site has not acknowledged sit in the same backlog of 3.
  return queue.filter((item) => (
    item?.status === 'pending-client' || item?.status === 'pending-asoldi' || item?.status === 'delivered'
  )).length;
}

function closeNoTopicsTask(doc, when) {
  const tasks = Array.isArray(doc.blogTasks) ? doc.blogTasks : [];
  let closed = false;
  const next = tasks.map((row) => {
    if (!row || row.id !== NO_TOPICS_TASK_ID || row.status !== 'open') return row;
    closed = true;
    return { ...row, status: 'closed', closedAt: when };
  });
  if (closed) doc.blogTasks = next;
  return closed;
}

function ensureNoTopicsTask(doc, { when, siteKey }) {
  const tasks = Array.isArray(doc.blogTasks) ? doc.blogTasks.filter(isPlainObject) : [];
  const existing = tasks.find((row) => row.id === NO_TOPICS_TASK_ID && row.status === 'open');
  if (existing) return { task: existing, added: false };
  const prior = tasks.find((row) => row.id === NO_TOPICS_TASK_ID);
  const task = {
    ...(prior || {}),
    id: NO_TOPICS_TASK_ID,
    kind: 'blog_no_topics',
    status: 'open',
    at: when,
    siteKey,
    hint: prior?.hint || 'Bloggkøen har ingen emner. Legg inn et søkeord på kunden.',
  };
  delete task.closedAt;
  // Reopen the closed row. Appending would store a second task with the same id.
  doc.blogTasks = [...tasks.filter((row) => row.id !== NO_TOPICS_TASK_ID), task].slice(-20);
  return { task, added: true };
}

/**
 * Expire, stop, and maybe claim one post. Mutates `doc`. Returns { changed, claimed, reason, developerTask, wouldCreate }.
 * The same id is not pushed twice (a retried write sees it already). The cadence check, including the
 * minimum gap, runs here so two writers of the locked file cannot fill one slot.
 */
export function planBlogQueue(doc, ctx) {
  const before = JSON.stringify(doc.blogQueue || []);
  let queue = Array.isArray(doc.blogQueue) ? doc.blogQueue : [];
  queue = expireUndelivered(queue, ctx.nowMs, ctx.expireDays);
  queue = expirePendingClient(queue, ctx.nowMs);
  queue = expireUnacked(queue, ctx.nowMs);
  queue = failOrphanedQueued(queue, ctx.nowMs, ctx.when);
  if (ctx.markStopped) queue = stopUndelivered(queue, ctx.when);
  let claimed = null;
  let reason = '';
  let developerTask = null;
  let taskAdded = false;
  const already = queue.some((item) => item?.id === ctx.id);
  const noTopics = !Array.isArray(ctx.keywords) || ctx.keywords.length === 0;
  const taskClosed = !noTopics && closeNoTopicsTask(doc, ctx.when);
  const wantsPosts = Number(ctx.postsPerWeek) > 0;
  if (!ctx.blockNew && noTopics && wantsPosts) {
    reason = 'no-topics';
    const raised = ensureNoTopicsTask(doc, ctx);
    developerTask = raised.task;
    taskAdded = raised.added;
  } else if (!ctx.blockNew && waitingOnApproval(queue) >= APPROVAL_WAIT) {
    reason = 'waiting-on-approval';
  } else if (!ctx.blockNew && !already && blogCadenceAllows(queue, ctx.nowMs, ctx.postsPerWeek)) {
    const keyword = pickBlogKeyword(ctx.keywords, queue, ctx.nowMs, ctx.limits);
    if (keyword) {
      claimed = newQueuedPost({
        id: ctx.id, siteKey: ctx.siteKey, keyword, at: ctx.when, approval: ctx.approval,
      });
      queue = [...queue, claimed];
    }
  } else if (already) {
    claimed = queue.find((item) => item?.id === ctx.id) || null;
  }
  doc.blogQueue = queue;
  return {
    changed: JSON.stringify(queue) !== before || taskAdded || taskClosed,
    claimed,
    reason,
    developerTask,
    wouldCreate: Boolean(claimed && !already),
  };
}

function entitled(site, settings) {
  return localBlogAutoPostsEnabled(site, { settings }) === true;
}

/** The seo-ops file's stop flags, so the job gate sees a stop the hub site record does not carry. */
function siteWithStops(site, store) {
  return siteWithLifecycleStops(site, blogSiteKey(site), store);
}

function coded(error, code) {
  if (error && typeof error === 'object' && !error.code) error.code = code;
  return error;
}

async function clientFor(site, deps) {
  // An injected clientForSite is the client for this tick. The production tick looks the client up.
  if (typeof deps.clientForSite === 'function') return { client: deps.clientForSite(site) || null, lookedUp: false };
  if (Array.isArray(deps.clients)) return { client: salesClientForSite(site, deps.clients), lookedUp: true };
  try {
    const sales = await import('../../data/sales.js');
    const list = typeof sales.getSalesClients === 'function' ? sales.getSalesClients() : [];
    return { client: salesClientForSite(site, Array.isArray(list) ? list : []), lookedUp: true };
  } catch (error) {
    throw coded(error, 'client-unreadable');
  }
}

/** Same profile the local-blog brief route loads: the portal user, else the site key. */
async function profileFor(site, client, deps) {
  if (typeof deps.profileForSite === 'function') return deps.profileForSite(site, client) || null;
  try {
    const portal = await import('../../data/client-portal.js');
    let profile = client?.portalUserId && typeof portal.getClientProfileByUserId === 'function'
      ? portal.getClientProfileByUserId(client.portalUserId)
      : null;
    if (!profile) {
      const analytics = await import('../client-analytics-service.js');
      profile = analytics.findProfileForSiteKey(blogSiteKey(site))?.profile || null;
    }
    return profile || null;
  } catch (error) {
    throw coded(error, 'profile-unreadable');
  }
}

function draftProblem(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return 'empty-draft';
  if (result.ok === false) return 'generator-failed';
  if (!String(result.title ?? '').trim() || !String(result.html ?? '').trim()) return 'empty-draft';
  return '';
}

function externalHosts(html) {
  const hosts = new Set();
  const re = /href\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
  for (const match of String(html || '').matchAll(re)) {
    const raw = match[1] || match[2] || '';
    try {
      const url = new URL(raw);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
      if (url.hostname) hosts.add(url.hostname.toLowerCase());
    } catch {
      // Relative and broken hrefs are not external hosts.
    }
  }
  return [...hosts].sort();
}

function slugBody(title) {
  return String(title ?? '')
    .replace(/ß/g, 'ss')
    .replace(/ẞ/g, 'ss')
    .replace(/ł/g, 'l')
    .replace(/Ł/g, 'l')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .replace(/ð/g, 'd')
    .replace(/Ð/g, 'd')
    .replace(/þ/g, 'th')
    .replace(/Þ/g, 'th')
    .replace(/œ/g, 'oe')
    .replace(/Œ/g, 'oe')
    .replace(/[æÆ]/g, 'ae')
    .replace(/[øØ]/g, 'o')
    .replace(/[åÅ]/g, 'a')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/, '');
}

function uniqueSlug(base, taken, id = '') {
  const used = new Set((Array.isArray(taken) ? taken : []).map((value) => String(value || '')).filter(Boolean));
  const root = base || 'post';
  const fit = (suffix) => `${root.slice(0, Math.max(0, 80 - suffix.length)).replace(/-+$/, '')}${suffix}`;
  if (!used.has(root)) return root;
  for (let n = 2; n < 1000; n += 1) {
    const candidate = fit(`-${n}`);
    if (!used.has(candidate)) return candidate;
  }
  // -2 through -999 are taken, so another number would repeat one of them. The row id does not.
  const tail = String(id || 'x').toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 16) || 'x';
  let extra = 0;
  let candidate = fit(`-${tail}`);
  while (used.has(candidate)) {
    extra += 1;
    candidate = fit(`-${tail}${extra}`);
  }
  return candidate;
}

function draftSlug(draft, taken, id) {
  const given = slugBody(draft?.slug ?? '');
  return uniqueSlug(given || slugBody(draft?.title) || 'post', taken, id);
}

function draftFields(draft, taken, id) {
  const html = clip(draft.html, 80_000);
  return {
    title: clip(draft.title, 180),
    html,
    excerpt: clip(draft.excerpt, 300),
    slug: draftSlug(draft, taken, id),
    contentHash: createHash('sha256').update(html, 'utf8').digest('hex'),
    rel: clip(draft.rel, 40),
    allowedExternalDomains: externalHosts(html),
  };
}

function runGenerate(generate, args, timeoutMs) {
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : GENERATE_TIMEOUT_MS;
  const controller = new AbortController();
  const ctx = args[2];
  if (ctx && typeof ctx === 'object') ctx.signal = controller.signal;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      const error = new Error('blog generate timed out');
      error.code = 'timeout';
      reject(error);
    }, ms);
  });
  return Promise.race([Promise.resolve().then(() => generate(...args)), timeout]).finally(() => clearTimeout(timer));
}

async function draftClaimed(store, { siteKey, id, when, approval, brief, keyword, generate, timeoutMs }) {
  let draft = null;
  let failed = false;
  let reason = 'generator-failed';
  try {
    const result = await runGenerate(generate, [brief, keyword, { siteKey, now: when, itemId: id }], timeoutMs);
    reason = draftProblem(result);
    if (reason) failed = true;
    else draft = result;
  } catch (error) {
    failed = true;
    reason = error?.code === 'timeout' ? 'timeout' : 'generator-failed';
  }
  let wrote = false;
  await store.updateSite(siteKey, (doc) => {
    const index = (doc.blogQueue || []).findIndex((item) => item?.id === id);
    if (index < 0) return null;
    let item = doc.blogQueue[index];
    if (item.status !== 'queued') return null;
    wrote = true;
    item = withBlogStatus(item, 'drafting', { at: when });
    if (failed) {
      item = withBlogStatus(item, 'failed', { at: when, reason });
    } else {
      const taken = (doc.blogQueue || []).filter((row) => row && row.id !== id).map((row) => row.slug);
      item = { ...item, ...draftFields(draft, taken, id) };
      const next = approval === 'asoldi+client' ? 'pending-asoldi' : 'ready';
      item = withBlogStatus(item, next, { at: when });
    }
    doc.blogQueue[index] = item;
    return undefined;
  });
  const saved = typeof store.readSite === 'function' ? store.readSite(siteKey) : null;
  const item = (saved?.blogQueue || []).find((row) => row?.id === id);
  const writtenReason = item?.statuses?.at(-1)?.reason || '';
  return { status: item?.status || '', reason: writtenReason, wrote };
}

function applyExpiry(queue, nowMs, expireDays, stop) {
  let next = expireUnacked(expirePendingClient(expireUndelivered(queue, nowMs, expireDays), nowMs), nowMs);
  if (stop) next = stopUndelivered(next, stop.at, stop.reason);
  return next;
}

async function expireStored(store, siteKey, nowMs, expireDays, stop = null) {
  if (typeof store?.sitePath !== 'function' || typeof store.updateSite !== 'function') return { read: false, wrote: false };
  let path = '';
  try { path = store.sitePath(siteKey); } catch { return { read: false, wrote: false }; }
  if (!path || !existsSync(path)) return { read: false, wrote: false };
  let wrote = false;
  await store.updateSite(siteKey, (doc) => {
    const before = JSON.stringify(doc);
    doc.blogQueue = applyExpiry(doc.blogQueue, nowMs, expireDays, stop);
    applySiteRetention(doc, new Date(nowMs));
    wrote = JSON.stringify(doc) !== before;
    return wrote ? undefined : null;
  });
  return { read: true, wrote };
}

function closedWithin(task, nowMs) {
  const closedMs = Date.parse(String(task?.doneAt || task?.closedAt || task?.updatedAt || task?.at || ''));
  return Number.isFinite(closedMs) && nowMs - closedMs < NO_TOPICS_RETRY_MS;
}

async function rememberDeveloperTask(client, task, nowMs) {
  if (!client?.id || !task?.id) return;
  try {
    const sales = await import('../../data/sales.js');
    const current = typeof sales.getSalesClientById === 'function' ? sales.getSalesClientById(client.id) : null;
    if (!current) return;
    const tasks = Array.isArray(current.delivery?.tasks) ? current.delivery.tasks.filter(isPlainObject) : [];
    if (tasks.some((row) => row.id === task.id && row.status === 'open')) return;
    const prior = tasks.find((row) => row.id === task.id && row.status !== 'open');
    if (prior && closedWithin(prior, nowMs)) return;
    sales.setSalesDelivery(client.id, {
      tasks: [...tasks.filter((row) => row.id !== task.id), task].slice(-20),
    }, { by: 'blog-queue', reason: 'no-topics' });
  } catch (error) {
    console.error(`[blog-queue] ${client.id} ${error?.code || 'developer-task'}`);
  }
}

function expiryPreview(store, siteKey, nowMs, expireDays, stop = null) {
  if (typeof store?.readSite !== 'function') return { read: false, wouldWrite: false };
  try {
    const preview = structuredClone(store.readSite(siteKey));
    const before = JSON.stringify(preview.blogQueue || []);
    preview.blogQueue = applyExpiry(preview.blogQueue, nowMs, expireDays, stop);
    return { read: true, wouldWrite: JSON.stringify(preview.blogQueue) !== before };
  } catch (error) {
    console.error(`[blog-queue] ${siteKey || '-'} ${error?.code || 'read-failed'}`);
    return { read: false, wouldWrite: false };
  }
}

function rowOf(base, extra = {}) {
  const row = { ...base };
  if (extra.reason) row.reason = extra.reason;
  if (extra.developerTask) row.developerTask = extra.developerTask;
  if (extra.wouldCreate) row.wouldCreate = true;
  return row;
}

async function oneSite(site, deps, { store, settings, seoSettings, mode, allow }) {
  const siteKey = blogSiteKey(site);
  if (!siteKey || !allow.has(siteKey)) return { siteKey, action: 'not-listed', read: false, wrote: false };
  const nowMs = toMs(deps.now);
  const when = new Date(nowMs).toISOString();
  const limits = limitsOf(seoSettings);
  let allowed = false;
  try {
    allowed = entitled(site, settings);
  } catch {
    // The gate did not answer. Age the queue, and do not mark posts stopped.
    if (mode !== 'auto') {
      const preview = expiryPreview(store, siteKey, nowMs, limits.expireDays);
      return { siteKey, action: 'skipped', read: preview.read, wrote: false, reason: 'gate-unreadable', wouldWrite: preview.wouldWrite };
    }
    const expired = await expireStored(store, siteKey, nowMs, limits.expireDays);
    return { siteKey, action: 'skipped', read: expired.read, wrote: expired.wrote, reason: 'gate-unreadable' };
  }
  if (!allowed) {
    const stop = { at: when, reason: 'not-entitled' };
    if (mode !== 'auto') {
      const preview = expiryPreview(store, siteKey, nowMs, limits.expireDays, stop);
      return { siteKey, action: 'not-entitled', read: preview.read, wrote: false, wouldWrite: preview.wouldWrite };
    }
    const expired = await expireStored(store, siteKey, nowMs, limits.expireDays, stop);
    return { siteKey, action: 'not-entitled', read: expired.read, wrote: expired.wrote };
  }
  const stoppedSite = siteWithStops(site, store);
  if (stoppedSite !== site && !entitled(stoppedSite, settings)) {
    return { siteKey, action: 'lifecycle-stopped', read: true, wrote: false, ...(stoppedSite.seoLifecycleUnreadable ? { reason: 'lifecycle-unreadable' } : {}) };
  }
  const resolved = await clientFor(site, deps);
  const client = resolved.client;
  if (resolved.lookedUp && !client) {
    if (mode !== 'auto') {
      const preview = expiryPreview(store, siteKey, nowMs, limits.expireDays);
      return { siteKey, action: 'skipped', read: preview.read, wrote: false, reason: 'no-client', wouldWrite: preview.wouldWrite };
    }
    const expired = await expireStored(store, siteKey, nowMs, limits.expireDays);
    return { siteKey, action: 'skipped', read: expired.read, wrote: expired.wrote, reason: 'no-client' };
  }
  let markStopped = false;
  let blockNew = false;
  try {
    const ended = Boolean(client && lifecycleState(client, { now: nowMs, settings }).state === 'ended');
    const stop = client ? serviceStopBlock(client, 'auto-posts', { now: nowMs, settings }) : '';
    const paused = client ? lifecycleJobBlock(client, 'auto-posts', { now: nowMs, settings }) : '';
    markStopped = Boolean(stop);
    blockNew = Boolean(ended || stop || paused);
  } catch {
    // The stop could not be read. Create nothing; leave what is already queued alone.
    blockNew = true;
  }
  let clientRecord = null;
  try {
    if (typeof deps.clientRecordForSite === 'function') clientRecord = deps.clientRecordForSite(site, client) || null;
    else if (client?.id && typeof store.readClient === 'function') clientRecord = store.readClient(client.id);
  } catch (error) {
    throw coded(error, 'record-unreadable');
  }
  const profile = await profileFor(site, client, deps);
  const brief = buildBlogBriefV2({
    site, profile, salesClient: client, settings, clientRecord,
    regulated: site?.regulated === true || clientRecord?.compliance?.regulated === true,
    industry: site?.industry || client?.industry || profile?.clientDataBank?.businessCard?.industry || '',
  });
  const ctx = {
    id: typeof deps.createId === 'function' ? deps.createId() : `bq_${randomBytes(8).toString('hex')}`,
    siteKey,
    nowMs,
    when,
    markStopped,
    blockNew,
    postsPerWeek: blogPostsPerWeek(site, seoSettings),
    keywords: topicPhrases(site, clientRecord, profile, client),
    limits,
    expireDays: limits.expireDays,
    approval: brief.approval,
  };
  if (mode !== 'auto') {
    const preview = structuredClone(store.readSite(siteKey));
    const plan = planBlogQueue(preview, ctx);
    return rowOf({
      siteKey, action: 'shadow', read: true, wrote: false,
      keyword: plan.claimed?.keyword || '', wouldWrite: plan.changed,
    }, plan);
  }
  let plan = { claimed: null, changed: false, reason: '', developerTask: null, wouldCreate: false };
  let wrote = false;
  await store.updateSite(siteKey, (doc) => {
    plan = planBlogQueue(doc, ctx);
    wrote = plan.changed;
    if (plan.changed) return undefined;
    // Cadence 0, a full week, or a pause adds nothing, so the queue often does not change.
    // Retention still has to run, or finished posts older than 90 days stay in the file.
    const before = JSON.stringify(doc);
    applySiteRetention(doc, new Date(ctx.nowMs));
    if (JSON.stringify(doc) === before) return null;
    wrote = true;
    plan = { ...plan, changed: true };
    return undefined;
  });
  let status = plan.claimed?.status || '';
  let draftReason = '';
  if (plan.claimed && plan.claimed.status === 'queued' && typeof deps.generate === 'function') {
    const drafted = await draftClaimed(store, {
      siteKey, id: plan.claimed.id, when, approval: brief.approval, brief, keyword: plan.claimed.keyword,
      generate: deps.generate, timeoutMs: deps.generateTimeoutMs,
    });
    status = drafted.status;
    draftReason = drafted.reason;
    wrote = wrote || drafted.wrote;
  }
  if (plan.reason === 'no-topics') await rememberDeveloperTask(client, plan.developerTask, nowMs);
  const claimed = plan.claimed;
  return rowOf({
    siteKey,
    action: claimed ? 'queued' : (plan.changed ? 'updated' : 'unchanged'),
    read: true,
    wrote,
    id: claimed?.id || '',
    keyword: claimed?.keyword || '',
    status,
    approval: brief.approval,
  }, { reason: draftReason || plan.reason, developerTask: plan.developerTask });
}

/**
 * One tick. `sites` defaults to the hub's sites, `store` to the seo-ops store, `now` to the
 * clock. Returns { mode, read, wrote, results }. Switch off or paused: no site is loaded and
 * the store is not touched. A passed-in store keeps the tick clock (`setNow`) after the tick.
 */
export async function runBlogQueueTick(deps = {}) {
  const mode = blogQueueSwitchMode(deps.settings);
  if (mode === 'off' || mode === 'paused') {
    return { mode, read: false, wrote: false, results: [] };
  }
  const tickAt = toMs(deps.now);
  const tickNow = () => new Date(tickAt);
  if (typeof deps.store?.setNow === 'function') deps.store.setNow(tickNow);
  const store = deps.store || createSeoOpsStore({ now: tickNow });
  let seoSettings = deps.seoSettings;
  if (!seoSettings) {
    try {
      seoSettings = typeof store.readSettings === 'function' ? store.readSettings() : defaultSeoOpsSettings();
    } catch {
      seoSettings = defaultSeoOpsSettings();
    }
  }
  const allow = new Set(schedulerAllowSites('blog-scheduler', seoSettings));
  if (!allow.size) return { mode, read: false, wrote: false, results: [], skipped: 'allow-list' };
  const sites = Array.isArray(deps.sites) ? deps.sites : await loadHubSites();
  const results = [];
  for (const site of sites) {
    const siteKey = blogSiteKey(site);
    if (!allow.has(siteKey)) {
      results.push({ siteKey, action: 'not-listed', read: false, wrote: false });
      continue;
    }
    try {
      results.push(await oneSite(site, deps, { store, settings: deps.settings, seoSettings, mode, allow }));
    } catch (error) {
      const code = error?.code || 'error';
      console.error(`[blog-queue] ${siteKey || '-'} ${code}`);
      results.push({ siteKey, action: 'error', read: false, wrote: false, code });
    }
  }
  if (mode === 'shadow') {
    const wouldCreate = results.filter((row) => row.wouldCreate).length;
    console.log(`[blog-queue] shadow sites=${results.length} would-create=${wouldCreate}`);
  }
  return {
    mode,
    read: results.some((row) => row.read),
    wrote: results.some((row) => row.wrote),
    results,
  };
}

async function loadHubSites() {
  try {
    const hub = await import('../../data/hub.js');
    const sites = typeof hub.getAllSites === 'function' ? hub.getAllSites() : [];
    return Array.isArray(sites) ? sites : [];
  } catch {
    return [];
  }
}

/** Hourly. The first tick is shortly after boot. A second start does nothing. */
export function startBlogQueueLoop({ intervalMs = 60 * 60 * 1000 } = {}) {
  if (timer) return;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const result = await runBlogQueueTick();
      if (result.wrote) console.log(`[blog-queue] tick claimed=${result.results.filter((row) => row.action === 'queued').length}`);
    } catch (error) {
      console.error('[blog-queue] tick failed', error?.code || 'error');
    } finally {
      running = false;
    }
  };
  timer = setInterval(() => {
    tick().catch((error) => console.error('[blog-queue] loop', error?.code || 'error'));
  }, intervalMs);
  setTimeout(() => tick().catch(() => {}), 20_000);
}
