/**
 * Automatic blog posts. Dark until both of these are on:
 *   - automation switch seo.blogQueue ({enabled, mode, paused}; off and paused do nothing)
 *   - the site's key in the blog-scheduler allow list (seo-ops settings safeMode.schedulers
 *     ['blog-scheduler'].allowSites, else safeMode.allowSites)
 *
 * The allow list is the per-site switch whether or not hub safe mode is on. An empty list
 * means no site. With the switch off, paused, or the site not listed, a tick does not read
 * a site file and does not write one.
 *
 * In shadow the tick decides and writes nothing, and it does not call the generator.
 * In auto it writes. A tick adds at most one post per site. The generator is injected
 * (generate(brief, topic, ctx)) so the writer can be built separately. No generator leaves
 * the post queued.
 *
 * Tier 1, a site whose blog is off, and a site the local-blog gate refuses get nothing
 * (no read, no write). A cancelled site past its service end (auto-posts stop) has its
 * undelivered posts marked stopped and gets nothing new.
 */
import { randomBytes } from 'node:crypto';
import { getAutomationSettings } from '../../data/automation-settings.js';
import { localBlogAutoPostsEnabled, salesClientForSite } from '../local-blog-brief.js';
import { serviceStopBlock } from '../cancellation-stops.js';
import { buildBlogBriefV2 } from './blog-brief.js';
import {
  blogCadenceAllows,
  expireUndelivered,
  newQueuedPost,
  pickBlogKeyword,
  stopUndelivered,
  withBlogStatus,
} from './blog-queue.js';
import { schedulerAllowSites } from './schedulers.js';
import { createSeoOpsStore, defaultSeoOpsSettings } from './store.js';

const DAY_MS = 24 * 60 * 60 * 1000;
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

function toMs(now) {
  if (now instanceof Date) return now.getTime();
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  const ms = Date.parse(String(now ?? ''));
  return Number.isFinite(ms) ? ms : Date.now();
}

function postsPerWeekFor(site, seoSettings) {
  const cap = Number(seoSettings?.blog?.maxPostsPerWeek);
  const max = Number.isFinite(cap) && cap >= 0 ? Math.floor(cap) : 3;
  const fallbackRaw = Number(seoSettings?.blog?.defaultPostsPerWeek);
  const fallback = Number.isFinite(fallbackRaw) && fallbackRaw > 0 ? Math.floor(fallbackRaw) : 1;
  const raw = site?.postsPerWeek;
  if (raw === undefined || raw === null || raw === '') return Math.min(fallback, max);
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.floor(n), max);
}

function keywordsOf(site, clientRecord) {
  if (Array.isArray(site?.keywords) && site.keywords.length) return site.keywords;
  const rows = Array.isArray(clientRecord?.agreedKeywords) ? clientRecord.agreedKeywords : [];
  const out = [];
  for (const row of rows) {
    if (isPlainObject(row) && row.status && row.status !== 'approved') continue;
    const phrase = typeof row === 'string' ? row : (row?.phrase || row?.keyword || '');
    if (phrase) out.push(phrase);
  }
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

/**
 * Expire, stop, and maybe claim one post. Mutates `doc`. Returns { changed, claimed }.
 * The same id is not pushed twice (a retried write sees it already).
 */
export function planBlogQueue(doc, ctx) {
  const before = JSON.stringify(doc.blogQueue || []);
  let queue = Array.isArray(doc.blogQueue) ? doc.blogQueue : [];
  queue = expireUndelivered(queue, ctx.nowMs, ctx.expireDays);
  if (ctx.markStopped) queue = stopUndelivered(queue, ctx.when);
  let claimed = null;
  const already = queue.some((item) => item?.id === ctx.id);
  if (!ctx.blockNew && !already && blogCadenceAllows(queue, ctx.nowMs, ctx.postsPerWeek)) {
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
  return { changed: JSON.stringify(queue) !== before, claimed };
}

function entitled(site, settings) {
  try {
    return localBlogAutoPostsEnabled(site, { settings }) === true;
  } catch {
    return false;
  }
}

async function clientFor(site, deps) {
  if (typeof deps.clientForSite === 'function') return deps.clientForSite(site) || null;
  if (Array.isArray(deps.clients)) return salesClientForSite(site, deps.clients);
  try {
    const sales = await import('../../data/sales.js');
    const list = typeof sales.getSalesClients === 'function' ? sales.getSalesClients() : [];
    return salesClientForSite(site, Array.isArray(list) ? list : []);
  } catch {
    return null;
  }
}

async function draftClaimed(store, { siteKey, id, when, approval, brief, keyword, generate }) {
  let draft = null;
  let failed = false;
  try {
    const result = await generate(brief, keyword, { siteKey, now: when, itemId: id });
    if (!result || result.ok === false) failed = true;
    else draft = result;
  } catch {
    failed = true;
  }
  await store.updateSite(siteKey, (doc) => {
    const index = (doc.blogQueue || []).findIndex((item) => item?.id === id);
    if (index < 0) return null;
    let item = doc.blogQueue[index];
    if (item.status !== 'queued') return null;
    item = withBlogStatus(item, 'drafting', { at: when });
    if (failed) {
      item = withBlogStatus(item, 'failed', { at: when, reason: 'generator-failed' });
    } else {
      item = {
        ...item,
        title: clip(draft.title, 180),
        html: clip(draft.html, 80_000),
        excerpt: clip(draft.excerpt, 300),
      };
      const next = approval === 'asoldi+client' ? 'pending-asoldi' : 'ready';
      item = withBlogStatus(item, next, { at: when });
    }
    doc.blogQueue[index] = item;
    return undefined;
  });
  return failed ? 'failed' : (approval === 'asoldi+client' ? 'pending-asoldi' : 'ready');
}

async function oneSite(site, deps, { store, settings, seoSettings, mode, allow }) {
  const siteKey = blogSiteKey(site);
  if (!siteKey || !allow.has(siteKey)) return { siteKey, action: 'not-listed', read: false, wrote: false };
  if (!entitled(site, settings)) return { siteKey, action: 'not-entitled', read: false, wrote: false };
  const nowMs = toMs(deps.now);
  const when = new Date(nowMs).toISOString();
  const client = await clientFor(site, deps);
  let markStopped = false;
  let blockNew = false;
  try {
    markStopped = Boolean(client && serviceStopBlock(client, 'auto-posts', { now: nowMs, settings }));
    blockNew = markStopped;
  } catch {
    // The stop could not be read. Create nothing; leave what is already queued alone.
    blockNew = true;
  }
  let clientRecord = null;
  if (typeof deps.clientRecordForSite === 'function') clientRecord = deps.clientRecordForSite(site, client) || null;
  else if (!Array.isArray(site?.keywords) && client?.id && typeof store.readClient === 'function') {
    try {
      clientRecord = store.readClient(client.id);
    } catch {
      clientRecord = null;
    }
  }
  const profile = typeof deps.profileForSite === 'function' ? deps.profileForSite(site, client) : null;
  const brief = buildBlogBriefV2({
    site, profile, salesClient: client, settings, clientRecord,
    regulated: site?.regulated === true || clientRecord?.compliance?.regulated === true,
    industry: site?.industry || profile?.clientDataBank?.businessCard?.industry || '',
  });
  const limits = limitsOf(seoSettings);
  const ctx = {
    id: typeof deps.createId === 'function' ? deps.createId() : `bq_${randomBytes(8).toString('hex')}`,
    siteKey,
    nowMs,
    when,
    markStopped,
    blockNew,
    postsPerWeek: postsPerWeekFor(site, seoSettings),
    keywords: keywordsOf(site, clientRecord),
    limits,
    expireDays: limits.expireDays,
    approval: brief.approval,
  };
  if (mode !== 'auto') {
    const preview = structuredClone(store.readSite(siteKey));
    const plan = planBlogQueue(preview, ctx);
    return {
      siteKey, action: 'shadow', read: true, wrote: false,
      keyword: plan.claimed?.keyword || '', wouldWrite: plan.changed,
    };
  }
  let claimed = null;
  let changed = false;
  await store.updateSite(siteKey, (doc) => {
    const plan = planBlogQueue(doc, ctx);
    claimed = plan.claimed;
    changed = plan.changed;
    return plan.changed ? undefined : null;
  });
  let status = claimed?.status || '';
  if (claimed && claimed.status === 'queued' && typeof deps.generate === 'function') {
    status = await draftClaimed(store, {
      siteKey, id: claimed.id, when, approval: brief.approval, brief, keyword: claimed.keyword, generate: deps.generate,
    });
  }
  return {
    siteKey,
    action: claimed ? 'queued' : (changed ? 'updated' : 'unchanged'),
    read: true,
    wrote: changed || Boolean(claimed && typeof deps.generate === 'function'),
    id: claimed?.id || '',
    keyword: claimed?.keyword || '',
    status,
    approval: brief.approval,
  };
}

/**
 * One tick. `sites` defaults to the hub's sites, `store` to the seo-ops store, `now` to the
 * clock. Returns { mode, read, wrote, results }. Switch off or paused: no site is loaded and
 * the store is not touched.
 */
export async function runBlogQueueTick(deps = {}) {
  const mode = blogQueueSwitchMode(deps.settings);
  if (mode === 'off' || mode === 'paused') {
    return { mode, read: false, wrote: false, results: [] };
  }
  const store = deps.store || createSeoOpsStore();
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
    } catch {
      results.push({ siteKey, action: 'error', read: false, wrote: false });
    }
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
