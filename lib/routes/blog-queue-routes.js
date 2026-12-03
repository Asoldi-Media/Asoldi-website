// Blog queue for a client CMS, and the Asoldi sign-off of a regulated post.
// Registered through lib/routes/optional-routes.js.
//
//   GET  /api/hub/sites/me/blog-queue
//        { items: [{ id, status, title, html, excerpt, slug, keyword, contentHash, rel, approval, createdAt }] }
//        status is ready or ready-client. A post that still needs Asoldi sign-off is not included.
//   POST /api/hub/sites/me/blog-queue/:id/ack
//        { status: published|pending-client|ack-failed, slug, contentHash, reason?, blockedTerms? }
//        The same contentHash again changes nothing.
//   PUT  /api/hub/sites/me/blog-settings
//        { cadence }  integer 0..3 (posts per week). 0 stops generation on the next tick.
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
// contentHash is the hex sha256 of the UTF-8 bytes of title, a NUL, excerpt, a NUL, and html.
import { createHash } from 'node:crypto';
import * as hubData from '../../data/hub.js';
import { getAutomationSettings } from '../../data/automation-settings.js';
import { sendOwnerNotice } from '../email-owner.js';
import { canWorkDevelopmentClient, developmentItemVisible } from '../developer-assignment.js';
import { salesClientForSite } from '../local-blog-brief.js';
import { signOffBlogPost, withBlogStatus } from '../seo-ops/blog-queue.js';
import { blogQueueDeliveryEnabled, blogQueueSwitchMode } from '../seo-ops/blog-scheduler.js';
import { checkClaims } from '../seo-ops/claims/check.js';
import { readSeoOpsSettings, readSite, updateSite, listSites } from '../seo-ops/store.js';
import { requireSiteCredential } from '../site-credentials.js';

const ACK_STATUSES = new Set(['published', 'pending-client', 'ack-failed']);
const ACKED_STATUSES = new Set(['published', 'pending-client', 'ack-failed']);
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const HASH_RE = /^[a-f0-9]{64}$/;
const MAX_ITEMS = 50;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function send(res, status, body) {
  res.set('Cache-Control', 'no-store');
  return res.status(status).json(body);
}

/** Hex sha256 over title, excerpt and html. A change to any of them changes the hash. */
export function blogContentHash(item) {
  return createHash('sha256')
    .update(String(item?.title ?? ''), 'utf8')
    .update('\0')
    .update(String(item?.excerpt ?? ''), 'utf8')
    .update('\0')
    .update(String(item?.html ?? ''), 'utf8')
    .digest('hex');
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
    contentHash: blogContentHash(item),
    rel: typeof item.rel === 'string' ? item.rel.slice(0, 200) : '',
    approval: regulated ? 'asoldi+client' : 'auto',
    createdAt: String(item.createdAt || ''),
  };
}

function cleanSlug(value) {
  if (typeof value !== 'string') return null;
  const slug = value.trim();
  if (slug.length > 180) return null;
  if (/[\u0000-\u001f]/.test(slug) || slug.includes('/') || slug.includes('\\') || slug.includes('..')) return null;
  return slug;
}

function cleanReason(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') return null;
  const reason = value.replace(/[\u0000-\u001f]/g, '').trim();
  if (reason.length > 200) return null;
  return reason;
}

function cleanBlockedTerms(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 20) return null;
  const out = [];
  for (const term of value) {
    if (typeof term !== 'string') return null;
    const text = term.replace(/[\u0000-\u001f]/g, '').trim();
    if (!text || text.length > 80) return null;
    out.push(text);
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
 * @param {{ developmentAuth?: Function, getSiteByKey?: Function, settings?: Function, notify?: Function, extract?: Function, sales?: object, hub?: object }} deps
 */
export function register(app, deps = {}) {
  const developmentAuth = deps.developmentAuth;
  if (typeof developmentAuth !== 'function') throw new Error('blog-queue-routes: developmentAuth is required');
  const getSiteByKey = deps.getSiteByKey || deps.hub?.getSiteByKey || ((key) => hubData.getSiteByKey(key));
  const getSettings = deps.settings || getAutomationSettings;
  const sales = deps.sales || null;
  const notify = deps.notify || ((site, body) => sendOwnerNotice(site, body, { allowInternal: true }));
  const setCadence = deps.setSiteBlogCadence || hubData.setSiteBlogCadence;
  const auth = deps.credentialAuth || requireSiteCredential({ getSiteByKey, policy: 'always' });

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

  async function review(item, industry) {
    const text = [item?.title, item?.excerpt, item?.html].map((part) => String(part ?? '')).join('\n');
    const options = { industry };
    if (typeof deps.extract === 'function') options.extract = deps.extract;
    return checkClaims(text, options);
  }

  app.get('/api/hub/sites/me/blog-queue', noStore, requireOpen, auth, requireListed, (req, res) => {
    const siteKey = String(req.siteAuth?.site?.site_key || '');
    let doc;
    try { doc = readSite(siteKey); } catch { return send(res, 404, { code: 'disabled' }); }
    const items = (Array.isArray(doc.blogQueue) ? doc.blogQueue : [])
      .map(blogQueueItemForCms)
      .filter(Boolean)
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
      .slice(0, MAX_ITEMS);
    return send(res, 200, { items });
  });

  app.post('/api/hub/sites/me/blog-queue/:id/ack', noStore, requireOpen, auth, requireListed, async (req, res) => {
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
    const at = new Date().toISOString();
    let outcome = null;
    try {
      await updateSite(siteKey, (doc) => {
        const queue = Array.isArray(doc.blogQueue) ? doc.blogQueue : [];
        const index = queue.findIndex((row) => row?.id === id);
        if (index < 0) { outcome = { missing: true }; return null; }
        let item = queue[index];
        if (ACKED_STATUSES.has(item.status)) {
          outcome = item.contentHash === contentHash ? { item, idempotent: true } : { mismatch: true };
          return null;
        }
        if (item.status !== 'ready' && item.status !== 'ready-client' && item.status !== 'delivered') {
          outcome = { missing: true };
          return null;
        }
        if (blogContentHash(item) !== contentHash) { outcome = { mismatch: true }; return null; }
        if (item.status !== 'delivered') item = withBlogStatus(item, 'delivered', { at });
        item = withBlogStatus(item, status, { at, ...(reason ? { reason } : {}) });
        item.slug = slug;
        item.contentHash = contentHash;
        if (blockedTerms.length) item.blockedTerms = blockedTerms;
        queue[index] = item;
        doc.blogQueue = queue;
        outcome = { item, idempotent: false };
        return undefined;
      });
    } catch (error) {
      if (error?.code === 'invalid-transition') return send(res, 409, { code: 'invalid-transition' });
      return send(res, 503, { code: 'unavailable' });
    }
    if (!outcome || outcome.missing) return send(res, 404, { code: 'not_found' });
    if (outcome.mismatch) return send(res, 409, { code: 'content' });
    if (!outcome.idempotent && outcome.item.status === 'pending-client') {
      const title = String(outcome.item.title || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 120);
      try {
        await notify(site, {
          kind: 'post-approval',
          subject: 'Et blogginnlegg venter på godkjenning',
          text: title ? `Et innlegg venter på godkjenning: ${title}.` : 'Et innlegg venter på godkjenning.',
          dedupeKey: `post-approval:${id}`,
        });
      } catch {
        // The ack stands. A failed notice is logged by the mailer; a repeat ack does not send another.
      }
    }
    return send(res, 200, { ok: true, status: outcome.item.status, idempotent: outcome.idempotent === true });
  });

  app.put('/api/hub/sites/me/blog-settings', noStore, requireOpen, auth, requireListed, (req, res) => {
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
    const items = [];
    for (const siteKey of listSites()) {
      let doc;
      try { doc = readSite(siteKey); } catch { continue; }
      const site = getSiteByKey(siteKey);
      const client = clientForSite(site, sales);
      if (!canSee(req, client)) continue;
      for (const item of Array.isArray(doc.blogQueue) ? doc.blogQueue : []) {
        if (item?.status !== 'pending-asoldi') continue;
        items.push({
          id: String(item.id || ''),
          siteKey,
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
    const site = getSiteByKey(siteKey);
    const client = clientForSite(site, sales);
    if (!canSign(req, client)) return send(res, 404, { code: 'not_found' });
    const beforeHash = blogContentHash(item);
    let verdict;
    try {
      verdict = await review(item, industryOf(site, client));
    } catch {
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
        if (current.status !== 'pending-asoldi' || blogContentHash(current) !== beforeHash) {
          outcome = 'conflict';
          return null;
        }
        const signed = signOffBlogPost(current, { at, by: signer.name });
        signed.signOff = { name: signer.name, role: signer.role, at };
        queue[index] = signed;
        doc.blogQueue = queue;
        outcome = signed;
        return undefined;
      });
    } catch (error) {
      if (error?.code === 'invalid-transition') return send(res, 409, { code: 'invalid-transition' });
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
