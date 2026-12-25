// Blog queue for a client CMS, and the Asoldi sign-off of a regulated post.
// Registered through lib/routes/optional-routes.js.
//
//   GET  /api/hub/sites/me/blog-queue
//        { items: [{ id, status, title, html, excerpt, slug, keyword, contentHash, rel, approval, createdAt, allowedExternalDomains }] }
//        status is ready or ready-client. A post that still needs Asoldi sign-off is not included.
//        The read marks only the items it returns delivered, under the site lock (at most 20, and
//        at most ~900 KB of JSON). A delivered, un-acked item is returned again when servedAt is
//        at least 60 minutes old, up to 10 re-serves; servedAt and serveCount move, the status
//        does not. The 14-day ack expiry stays the backstop.
//   POST /api/hub/sites/me/blog-queue/:id/ack
//        { status: published|pending-client|ack-failed, slug, contentHash, reason?, blockedTerms? }
//        contentHash must be the stored one. The same hash again changes nothing, except a
//        published ack of a pending-client item, which moves it to published.
//        An item that was never delivered is refused (409 not_delivered).
//   GET  /api/hub/sites/me/blog-settings
//        { cadence }  the integer the scheduler reads (site cadence, else postsPerWeek, else the default).
//   PUT  /api/hub/sites/me/blog-settings
//        { cadence }  integer 0..3 (posts per week). 0 stops generation on the next tick.
//        Writes site.cadence, which the scheduler reads before postsPerWeek.
//   GET  /api/admin/seo/blog/pending
//   POST /api/admin/seo/blog/:id/sign
//        developer or admin. Records name, role and time, and runs the claims check again.
//        A failing post answers 409 { code: 'claims' } and stays unsigned.
//
// The site routes need x-site-key and x-site-credential (requireSiteCredential, policy always).
// While seo.blogQueue is off or paused every route answers 404 { code: 'disabled' } before any
// credential check. A site that is not on the blog-scheduler allow list gets the same 404 on the
// site routes, and site-config blogQueue.enabled is false. Nothing here is cached.
//
// contentHash is the sha256 of the stored html. A missing or non-hex value is that same sha256.
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import * as hubData from '../../data/hub.js';
import { getAutomationSettings } from '../../data/automation-settings.js';
import { getPersistentDataDir } from '../../data/storage-path.js';
import { sendOwnerNotice } from '../email-owner.js';
import { canWorkDevelopmentClient, developmentItemVisible } from '../developer-assignment.js';
import { salesClientForSite } from '../local-blog-brief.js';
import { DELIVERED_ACK_DAYS, signOffBlogPost, withBlogStatus } from '../seo-ops/blog-queue.js';
import { blogPostsPerWeek, blogQueueDeliveryEnabled, blogQueueSwitchMode } from '../seo-ops/blog-scheduler.js';
import { checkClaims } from '../seo-ops/claims/check.js';
import { createDailySiteLimit } from './daily-site-limit.js';
import { listSites, readSeoOpsSettings, readSite, sanitizeSeoOpsKey, updateSite } from '../seo-ops/store.js';
import { requireSiteCredential } from '../site-credentials.js';

const ACK_STATUSES = new Set(['published', 'pending-client', 'ack-failed']);
const ACKED_STATUSES = new Set(['published', 'pending-client', 'ack-failed']);
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const HASH_RE = /^[a-f0-9]{64}$/;
const MAX_ITEMS = 50;
const PULL_MAX_ITEMS = 20;
const PULL_MAX_BYTES = 900 * 1024;
const PULL_RESERVE_MS = 60 * 60 * 1000;
const PULL_MAX_RESERVES = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function send(res, status, body) {
  res.set('Cache-Control', 'no-store');
  return res.status(status).json(body);
}

/** Hex sha256 over title, excerpt and html. Sign-off uses it to see that the text did not change mid-check. */
export function signOffFingerprint(item) {
  return createHash('sha256')
    .update(String(item?.title ?? ''), 'utf8')
    .update('\0')
    .update(String(item?.excerpt ?? ''), 'utf8')
    .update('\0')
    .update(String(item?.html ?? ''), 'utf8')
    .digest('hex');
}

/** Lowercase hex sha256 stored on the post. A missing or non-hex value is the sha256 of the html, as the queue stores it. */
export function storedContentHash(item) {
  const given = String(item?.contentHash ?? '').trim().toLowerCase();
  if (HASH_RE.test(given)) return given;
  return createHash('sha256').update(String(item?.html ?? ''), 'utf8').digest('hex');
}

function externalDomains(item) {
  const list = Array.isArray(item?.allowedExternalDomains) ? item.allowedExternalDomains : [];
  const out = [];
  for (const entry of list) {
    if (typeof entry !== 'string') continue;
    const host = entry.trim().toLowerCase();
    if (!host || host.length > 253 || out.includes(host)) continue;
    out.push(host);
    if (out.length >= 20) break;
  }
  return out;
}

/** The CMS view. A regulated post is included only after sign-off (ready-client). */
export function blogQueueItemForCms(item) {
  if (!item || typeof item !== 'object') return null;
  const regulated = item.approval === 'asoldi+client';
  if (regulated) {
    if (item.status !== 'ready-client') return null;
  } else if (item.status !== 'ready' && item.status !== 'ready-client') {
    return null;
  }
  return {
    id: String(item.id || ''),
    status: item.status === 'ready-client' ? 'ready-client' : 'ready',
    title: String(item.title || ''),
    html: String(item.html || ''),
    excerpt: String(item.excerpt || ''),
    slug: String(item.slug || ''),
    keyword: String(item.keyword || ''),
    contentHash: storedContentHash(item),
    rel: typeof item.rel === 'string' ? item.rel.slice(0, 200) : '',
    approval: regulated ? 'asoldi+client' : 'auto',
    createdAt: String(item.createdAt || ''),
    allowedExternalDomains: externalDomains(item),
  };
}

function reservesUsed(item) {
  const count = Number(item?.serveCount);
  const serves = Number.isFinite(count) && count > 0 ? count : 1;
  return serves - 1;
}

function canReserve(item, atMs) {
  if (!item || item.status !== 'delivered') return false;
  const served = Date.parse(item.servedAt || '');
  if (!Number.isFinite(served) || atMs - served < PULL_RESERVE_MS) return false;
  if (reservesUsed(item) >= PULL_MAX_RESERVES) return false;
  const rows = Array.isArray(item.statuses) ? item.statuses : [];
  const entered = rows.find((entry) => entry?.status === 'delivered');
  const delivered = Date.parse(entered?.at || item.updatedAt || '');
  if (Number.isFinite(delivered) && atMs - delivered >= DELIVERED_ACK_DAYS * DAY_MS) return false;
  return true;
}

function viewForPull(item) {
  if (item?.status === 'delivered') {
    // A client-approved post is only re-served when its sign-off is still on the row.
    if (item.approval === 'asoldi+client' && !item.signOff) return null;
    const status = item.approval === 'asoldi+client' ? 'ready-client' : 'ready';
    return blogQueueItemForCms({ ...item, status });
  }
  return blogQueueItemForCms(item);
}

function cleanSlug(value) {
  if (typeof value !== 'string') return null;
  const slug = value.trim();
  if (slug.length > 180) return null;
  if (/[\u0000-\u001f]/.test(slug) || slug.includes('/') || slug.includes('\\') || slug.includes('..')) return null;
  return slug;
}

export function cleanReason(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') return null;
  // Cut, never refuse: a refusal ack that carries a long reason must still land.
  return value.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 200);
}

export function cleanBlockedTerms(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return null;
  // Cut, never refuse: keep at most 20 distinct non-empty terms of at most 80 characters each.
  const out = [];
  for (const term of value) {
    if (typeof term !== 'string') continue;
    const text = term.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 80);
    if (text && !out.includes(text)) out.push(text);
    if (out.length >= 20) break;
  }
  return out;
}

function switchOpen(settings) {
  const mode = blogQueueSwitchMode(settings);
  return mode === 'shadow' || mode === 'auto';
}

function readSettings(getSettings) {
  try {
    return getSettings();
  } catch {
    return null;
  }
}

function clientsOf(sales) {
  try {
    const list = typeof sales?.getSalesClients === 'function' ? sales.getSalesClients() : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function salesClientsOnce(sales) {
  try {
    if (typeof sales?.getSalesClientsWithIndex === 'function') {
      const indexed = sales.getSalesClientsWithIndex();
      if (Array.isArray(indexed?.clients)) return indexed.clients;
    }
  } catch { /* fall back to the plain list */ }
  return clientsOf(sales);
}

function clientForSite(site, sales) {
  if (!site) return null;
  return salesClientForSite(site, clientsOf(sales));
}

function industryOf(site, client) {
  return String(site?.industry || client?.industry || '').replace(/\s+/g, ' ').trim().slice(0, 120);
}

function signerOf(req) {
  const user = req.developmentUser || {};
  const role = user.role === 'admin' ? 'admin' : user.role === 'developer' ? 'developer' : '';
  const name = String(user.name || user.username || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 120);
  return role && name ? { role, name } : null;
}

function canSee(req, client) {
  const user = req.developmentUser;
  if (!user) return false;
  if (user.isAdmin) return true;
  if (!client) return false;
  return developmentItemVisible(user, client);
}

function canSign(req, client) {
  const user = req.developmentUser;
  if (!user) return false;
  if (user.isAdmin) return true;
  if (!client) return false;
  return canWorkDevelopmentClient(user, client);
}

function findAcrossSites(id) {
  const found = [];
  for (const siteKey of listSites()) {
    const doc = readSite(siteKey);
    const item = (Array.isArray(doc.blogQueue) ? doc.blogQueue : []).find((row) => row?.id === id);
    if (item) found.push({ siteKey, item });
  }
  return found;
}

/**
 * @param {import('express').Express} app
 * @param {{ developmentAuth?: Function, getSiteByKey?: Function, settings?: Function, notify?: Function, extract?: Function, sales?: object, hub?: object, now?: Function }} deps
 */
export function register(app, deps = {}) {
  const developmentAuth = deps.developmentAuth;
  if (typeof developmentAuth !== 'function') throw new Error('blog-queue-routes: developmentAuth is required');
  const getSiteByKey = deps.getSiteByKey || deps.hub?.getSiteByKey || ((key) => hubData.getSiteByKey(key));
  const listHubSites = deps.hub?.getAllSites || hubData.getAllSites;
  const getSettings = deps.settings || getAutomationSettings;
  const sales = deps.sales || null;
  const notify = deps.notify || ((site, body) => sendOwnerNotice(site, body, { allowInternal: true }));
  const setCadence = deps.setSiteBlogCadence || hubData.setSiteBlogCadence;
  const now = deps.now || (() => Date.now());
  const auth = deps.credentialAuth || requireSiteCredential({ getSiteByKey, policy: 'always' });
  const clockMs = () => {
    try {
      const value = now();
      if (value instanceof Date) return value.getTime();
      if (typeof value === 'number' && Number.isFinite(value)) return value;
      const parsed = Date.parse(String(value ?? ''));
      if (Number.isFinite(parsed)) return parsed;
    } catch { /* a broken clock falls through to the process clock */ }
    return Date.now();
  };
  const limitFile = (name) => join(getPersistentDataDir(), 'daily-limits', name);
  const pullLimit = createDailySiteLimit({ perDay: 200, now: clockMs, file: limitFile('blog-queue-pull.json') });
  const ackLimit = createDailySiteLimit({ perDay: 500, now: clockMs, file: limitFile('blog-queue-ack.json') });
  const putLimit = createDailySiteLimit({ perDay: 50, now: clockMs, file: limitFile('blog-queue-settings.json') });

  const noStore = (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  };
  const requireOpen = (_req, res, next) => {
    if (!switchOpen(readSettings(getSettings))) return send(res, 404, { code: 'disabled' });
    return next();
  };
  const requireListed = (req, res, next) => {
    let seoSettings = null;
    try { seoSettings = readSeoOpsSettings(); } catch { seoSettings = null; }
    if (!blogQueueDeliveryEnabled(req.siteAuth?.site, readSettings(getSettings), seoSettings)) {
      return send(res, 404, { code: 'disabled' });
    }
    return next();
  };
  const siteLimit = (counter) => (req, res, next) => {
    const siteId = String(req.siteAuth?.site?.id || '');
    if (!siteId) return send(res, 401, { code: 'unauthorized' });
    const verdict = counter.take(siteId);
    if (!verdict.ok) {
      res.set('Retry-After', String(verdict.retryAfter));
      return send(res, 429, { ok: false, code: 'rate_limited' });
    }
    return next();
  };
  const logUnavailable = (siteKey, error) => {
    console.error(`[blog-queue] ${siteKey || '-'} ${error?.code || 'unavailable'}`);
  };

  async function review(item, industry) {
    const text = [item?.title, item?.excerpt, item?.html].map((part) => String(part ?? '')).join('\n');
    const options = { industry };
    if (typeof deps.extract === 'function') options.extract = deps.extract;
    return checkClaims(text, options);
  }

  function hubSiteFor(fileKey, item) {
    const keyed = String(item?.siteKey || '').trim();
    if (keyed) {
      const found = getSiteByKey(keyed);
      if (found) return found;
    }
    const file = String(fileKey || '');
    if (!file) return null;
    let sites = [];
    try {
      const list = listHubSites();
      sites = Array.isArray(list) ? list : [];
    } catch {
      return null;
    }
    return sites.find((site) => {
      try { return sanitizeSeoOpsKey(site?.site_key) === file; } catch { return false; }
    }) || null;
  }

  app.get('/api/hub/sites/me/blog-queue', noStore, requireOpen, auth, requireListed, siteLimit(pullLimit), async (req, res) => {
    const siteKey = String(req.siteAuth?.site?.site_key || '');
    let items = [];
    try {
      await updateSite(siteKey, (doc) => {
        const queue = Array.isArray(doc.blogQueue) ? doc.blogQueue : [];
        const atMs = clockMs();
        const at = new Date(atMs).toISOString();
        const visible = [];
        for (const item of queue) {
          if (!item) continue;
          const fresh = item.status === 'ready' || item.status === 'ready-client';
          if (!fresh && !canReserve(item, atMs)) continue;
          const view = viewForPull(item);
          if (view) visible.push({ item, view, reserve: !fresh });
        }
        visible.sort((a, b) => String(a.view.createdAt).localeCompare(String(b.view.createdAt)));
        const chosen = [];
        for (const row of visible) {
          if (chosen.length >= PULL_MAX_ITEMS) break;
          const body = JSON.stringify({ items: [...chosen, row].map((entry) => entry.view) });
          if (Buffer.byteLength(body, 'utf8') > PULL_MAX_BYTES) break;
          chosen.push(row);
        }
        const chosenItems = new Set(chosen.map((row) => row.item));
        let changed = false;
        for (let i = 0; i < queue.length; i += 1) {
          const item = queue[i];
          if (!item || !chosenItems.has(item)) continue;
          const row = chosen.find((entry) => entry.item === item);
          if (row?.reserve) {
            const serves = Number(item.serveCount);
            queue[i] = {
              ...item,
              servedAt: at,
              serveCount: (Number.isFinite(serves) && serves > 0 ? serves : 1) + 1,
            };
          } else {
            const hash = storedContentHash(item);
            const next = item.contentHash === hash ? item : { ...item, contentHash: hash };
            queue[i] = { ...withBlogStatus(next, 'delivered', { at }), servedAt: at, serveCount: 1 };
          }
          changed = true;
        }
        doc.blogQueue = queue;
        items = chosen.map((row) => row.view);
        return changed ? undefined : null;
      });
    } catch (error) {
      logUnavailable(siteKey, error);
      return send(res, 503, { code: 'unavailable' });
    }
    return send(res, 200, { items });
  });

  app.post('/api/hub/sites/me/blog-queue/:id/ack', noStore, requireOpen, auth, requireListed, siteLimit(ackLimit), async (req, res) => {
    const id = String(req.params.id || '');
    if (!ID_RE.test(id)) return send(res, 404, { code: 'not_found' });
    const body = isPlainObject(req.body) ? req.body : null;
    const status = body ? String(body.status || '') : '';
    const slug = body ? cleanSlug(body.slug) : null;
    const reason = body ? cleanReason(body.reason) : null;
    const blockedTerms = body ? cleanBlockedTerms(body.blockedTerms) : null;
    const contentHash = body && typeof body.contentHash === 'string' ? body.contentHash : '';
    if (!body || !ACK_STATUSES.has(status) || slug === null || reason === null || blockedTerms === null || !HASH_RE.test(contentHash)) {
      return send(res, 400, { code: 'bad_request' });
    }
    if ((status === 'published' || status === 'pending-client') && !slug) return send(res, 400, { code: 'bad_request' });
    const site = req.siteAuth.site;
    const siteKey = String(site.site_key || '');
    const at = new Date(clockMs()).toISOString();
    let outcome = null;
    try {
      await updateSite(siteKey, (doc) => {
        const queue = Array.isArray(doc.blogQueue) ? doc.blogQueue : [];
        const index = queue.findIndex((row) => row?.id === id);
        if (index < 0) { outcome = { missing: true }; return null; }
        let item = queue[index];
        const sameHash = storedContentHash(item) === contentHash;
        const publishHeld = item.status === 'pending-client' && status === 'published' && sameHash;
        if (!publishHeld && ACKED_STATUSES.has(item.status)) {
          outcome = sameHash ? { item, idempotent: true } : { mismatch: true };
          return null;
        }
        // A pull marks the post delivered. Acking one that never left the hub is refused.
        if (!publishHeld && item.status !== 'delivered') {
          outcome = { undelivered: true };
          return null;
        }
        if (!sameHash) { outcome = { mismatch: true }; return null; }
        item = withBlogStatus(item, status, { at, ...(reason ? { reason } : {}) });
        if (!(status === 'ack-failed' && !slug)) item.slug = slug;
        item.contentHash = contentHash;
        if (blockedTerms.length) item.blockedTerms = blockedTerms;
        queue[index] = item;
        doc.blogQueue = queue;
        outcome = { item, idempotent: false };
        return undefined;
      });
    } catch (error) {
      if (error?.code === 'invalid-transition') return send(res, 409, { code: 'invalid-transition' });
      logUnavailable(siteKey, error);
      return send(res, 503, { code: 'unavailable' });
    }
    if (!outcome || outcome.missing) return send(res, 404, { code: 'not_found' });
    if (outcome.undelivered) return send(res, 409, { code: 'not_delivered' });
    if (outcome.mismatch) return send(res, 409, { code: 'content' });
    const payload = { ok: true, status: outcome.item.status, idempotent: outcome.idempotent === true };
    const sent = send(res, 200, payload);
    if (!outcome.idempotent && outcome.item.status === 'pending-client') {
      const title = String(outcome.item.title || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 120);
      try {
        // The ack is already answered. The notice must not hold the response.
        Promise.resolve(notify(site, {
          kind: 'post-approval',
          subject: 'Et blogginnlegg venter på godkjenning',
          text: title ? `Et innlegg venter på godkjenning: ${title}.` : 'Et innlegg venter på godkjenning.',
          dedupeKey: `post-approval:${id}`,
        })).catch(() => {});
      } catch {
        // The ack stands. A failed notice is logged by the mailer; a repeat ack does not send another.
      }
    }
    return sent;
  });

  app.get('/api/hub/sites/me/blog-settings', noStore, requireOpen, auth, requireListed, (req, res) => {
    let seoSettings = null;
    try { seoSettings = readSeoOpsSettings(); } catch { seoSettings = null; }
    return send(res, 200, { cadence: blogPostsPerWeek(req.siteAuth.site, seoSettings) });
  });

  app.put('/api/hub/sites/me/blog-settings', noStore, requireOpen, auth, requireListed, siteLimit(putLimit), (req, res) => {
    const body = isPlainObject(req.body) ? req.body : null;
    const cadence = body && Object.prototype.hasOwnProperty.call(body, 'cadence') ? body.cadence : undefined;
    if (typeof cadence !== 'number' || !Number.isInteger(cadence) || cadence < 0 || cadence > 3) {
      return send(res, 400, { code: 'bad_request' });
    }
    const saved = setCadence(req.siteAuth.site.id, cadence);
    if (!saved?.ok) return send(res, saved?.error === 'Site not found' ? 404 : 400, { code: saved?.error === 'Site not found' ? 'not_found' : 'bad_request' });
    return send(res, 200, { cadence: saved.cadence });
  });

  app.get('/api/admin/seo/blog/pending', noStore, requireOpen, developmentAuth, (req, res) => {
    const wanted = String(req.query?.salesClientId || '').trim();
    const clients = salesClientsOnce(sales);
    const items = [];
    for (const fileKey of listSites()) {
      let doc;
      try { doc = readSite(fileKey); } catch { continue; }
      for (const item of Array.isArray(doc.blogQueue) ? doc.blogQueue : []) {
        if (item?.status !== 'pending-asoldi') continue;
        const site = hubSiteFor(fileKey, item);
        const client = site ? salesClientForSite(site, clients) : null;
        if (wanted && String(client?.id || '') !== wanted) continue;
        if (!canSee(req, client)) continue;
        items.push({
          id: String(item.id || ''),
          siteKey: String(item.siteKey || site?.site_key || fileKey),
          salesClientId: String(client?.id || ''),
          title: String(item.title || ''),
          html: String(item.html || ''),
          excerpt: String(item.excerpt || ''),
          keyword: String(item.keyword || ''),
          createdAt: String(item.createdAt || ''),
          status: 'pending-asoldi',
        });
      }
    }
    items.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    return send(res, 200, { items: items.slice(0, MAX_ITEMS) });
  });

  app.post('/api/admin/seo/blog/:id/sign', noStore, requireOpen, developmentAuth, async (req, res) => {
    const id = String(req.params.id || '');
    if (!ID_RE.test(id)) return send(res, 404, { code: 'not_found' });
    const signer = signerOf(req);
    if (!signer) return send(res, 403, { code: 'forbidden' });
    const found = findAcrossSites(id);
    if (found.length !== 1) return send(res, found.length ? 409 : 404, { code: found.length ? 'conflict' : 'not_found' });
    const { siteKey, item } = found[0];
    if (item.status !== 'pending-asoldi') return send(res, 409, { code: 'invalid-transition' });
    const site = hubSiteFor(siteKey, item);
    const client = clientForSite(site, sales);
    if (!canSign(req, client)) return send(res, 404, { code: 'not_found' });
    const beforeHash = signOffFingerprint(item);
    let verdict;
    try {
      verdict = await review(item, industryOf(site, client));
    } catch (error) {
      logUnavailable(siteKey, error);
      return send(res, 503, { code: 'unavailable' });
    }
    if (!verdict?.ok) {
      const reasons = (Array.isArray(verdict?.reasons) ? verdict.reasons : []).slice(0, 20).map((row) => ({
        code: String(row?.code || '').slice(0, 80),
        detail: String(row?.detail || '').slice(0, 200),
      }));
      return send(res, 409, { code: 'claims', reasons });
    }
    const at = new Date().toISOString();
    let outcome = null;
    try {
      await updateSite(siteKey, (doc) => {
        const queue = Array.isArray(doc.blogQueue) ? doc.blogQueue : [];
        const index = queue.findIndex((row) => row?.id === id);
        if (index < 0) { outcome = 'missing'; return null; }
        const current = queue[index];
        if (current.status !== 'pending-asoldi' || signOffFingerprint(current) !== beforeHash) {
          outcome = 'conflict';
          return null;
        }
        const signed = signOffBlogPost(current, { at, name: signer.name, role: signer.role });
        queue[index] = signed;
        doc.blogQueue = queue;
        outcome = signed;
        return undefined;
      });
    } catch (error) {
      if (error?.code === 'invalid-transition') return send(res, 409, { code: 'invalid-transition' });
      logUnavailable(siteKey, error);
      return send(res, 503, { code: 'unavailable' });
    }
    if (outcome === 'missing') return send(res, 404, { code: 'not_found' });
    if (outcome === 'conflict' || !outcome) return send(res, 409, { code: 'conflict' });
    return send(res, 200, {
      ok: true,
      id,
      status: outcome.status,
      signOff: outcome.signOff,
    });
  });
}
