/**
 * Brevo webhook → the e-mail log.
 *
 * The route checks the token first (lib/routes/email-site-routes.js). This module normalises the
 * body, drops duplicates, and enqueues events on the log. It answers as soon as the events are
 * queued: suppression and unsubscribe run after the response, on the log's own flush, so a burst
 * does not write the disk once per event inside the request.
 *
 * A message is attributed only when the log already has that message id (or the provider id the
 * relay stored). Tags alone never pick a site. An unknown message is stored with an empty site id.
 */
import { addSuppression, unsubscribeFromEvent } from './email-unsubscribe.js';
import { emailPlatformEnabled } from './email-site-auth.js';
import { readEmailSettings } from '../data/email-store.js';

export const WEBHOOK_MAX_EVENTS = 500;
export const WEBHOOK_MAX_BYTES = 1_000_000;
export const WEBHOOK_SEEN_MAX = 50_000;

const EVENT_NAMES = Object.freeze({
  delivered: 'delivered',
  opened: 'opened',
  unique_opened: 'opened',
  uniqueopened: 'opened',
  click: 'click',
  clicked: 'click',
  soft_bounce: 'softBounce',
  softbounce: 'softBounce',
  hard_bounce: 'hardBounce',
  hardbounce: 'hardBounce',
  spam: 'spam',
  complaint: 'spam',
  unsubscribed: 'unsubscribed',
  unsubscribe: 'unsubscribed',
  blocked: 'blocked',
  invalid: 'invalid',
  invalid_email: 'invalid',
  deferred: 'deferred',
  error: 'error',
});

const jobs = [];

function clean(value, max = 300) {
  return String(value ?? '').trim().slice(0, max);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Follow-up work the request does not wait for. Tests await this before they read the disk. */
export function emailWebhookIdle() {
  return Promise.all(jobs);
}

function later(fn) {
  const job = Promise.resolve().then(fn).catch((error) => {
    console.error('[email-webhook] follow-up failed:', error?.code || error?.message || error);
  });
  jobs.push(job);
  return job;
}

function eventName(raw) {
  const key = clean(raw, 40).toLowerCase().replace(/[\s-]+/g, '_');
  return EVENT_NAMES[key] || EVENT_NAMES[key.replace(/_/g, '')] || '';
}

function eventTime(row, now) {
  const epoch = Number(row?.ts_epoch ?? row?.tsEpoch);
  if (Number.isFinite(epoch) && epoch > 0) {
    const ms = epoch < 1e12 ? epoch * 1000 : epoch;
    return new Date(ms).toISOString();
  }
  const ts = Number(row?.ts);
  if (Number.isFinite(ts) && ts > 0) return new Date(ts < 1e12 ? ts * 1000 : ts).toISOString();
  const parsed = Date.parse(clean(row?.at || row?.date, 40));
  if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  return new Date(now).toISOString();
}

/** `site:<siteId>|<kind>|<messageId>` as the relay writes it on X-Mailin-custom. */
export function parseMailinCustom(value) {
  const text = clean(value, 300);
  const match = text.match(/^site:([^|]*)\|([^|]*)\|([^|]*)$/);
  if (!match) return null;
  return { siteId: clean(match[1], 80), kind: clean(match[2], 60), messageId: clean(match[3], 60) };
}

function listOf(body) {
  if (Array.isArray(body)) return body;
  if (Array.isArray(body?.events)) return body.events;
  if (isPlainObject(body) && (body.event || body.type || body.t)) return [body];
  return [];
}

/**
 * One Brevo object → { id, t, at, email, messageId, providerMessageId, hintedSiteId } or null
 * when the event name is not one we store.
 */
export function normaliseBrevoEvent(row, now = Date.now()) {
  if (!isPlainObject(row)) return null;
  const t = eventName(row.event || row.type || row.t);
  if (!t) return null;
  const custom = parseMailinCustom(row['X-Mailin-custom'] || row.custom || row.mailinCustom);
  const tags = Array.isArray(row.tags) ? row.tags.map((tag) => clean(tag, 80)) : [];
  return {
    id: clean(row.id ?? row.eventId ?? row['event-id'], 80),
    t,
    at: eventTime(row, now),
    email: clean(row.email || row.email_address, 320).toLowerCase(),
    messageId: clean(row.messageId || custom?.messageId, 60),
    providerMessageId: clean(row['message-id'] || row.message_id || row.providerMessageId, 200),
    hintedSiteId: clean(custom?.siteId || '', 80),
    tags,
  };
}

/**
 * The site and hub message id this event belongs to. The log wins over tags. Unknown → siteId ''.
 */
export function resolveLoggedMessage(event, log) {
  const index = typeof log?.readIndex === 'function' ? log.readIndex() : null;
  const messages = index?.messages;
  // Only a message the log already has is attributed. A custom-header site id is not enough:
  // an unknown message stays unmatched (empty site id) and cannot touch another site.
  if (event.messageId && messages?.has?.(event.messageId)) {
    return { messageId: event.messageId, siteId: messages.get(event.messageId)?.siteId || '' };
  }
  const byProvider = event.providerMessageId && index?.byProvider?.get?.(event.providerMessageId);
  if (byProvider && messages?.has?.(byProvider)) {
    return { messageId: byProvider, siteId: messages.get(byProvider)?.siteId || '' };
  }
  return { messageId: event.messageId || '', siteId: '' };
}

function dedupeKeys(event) {
  const keys = [];
  if (event.id) keys.push(`id:${event.id}`);
  const message = event.messageId || event.providerMessageId;
  if (message) keys.push(`m:${message}|${event.t}|${event.at}`);
  return keys;
}

/**
 * Queue the events in `body`. Returns { status, body } and does not wait for disk follow-up.
 * Over the event cap or the byte cap: 413, and nothing is queued.
 */
export function createBrevoWebhook({
  log,
  now = () => Date.now(),
  maxEvents = WEBHOOK_MAX_EVENTS,
  maxBytes = WEBHOOK_MAX_BYTES,
  suppress = addSuppression,
  unsubscribe = unsubscribeFromEvent,
  skipUnsubscribe = false,
  enabled = () => emailPlatformEnabled(readEmailSettings()),
} = {}) {
  const seen = new Set();
  return {
    handle(body, { bytes = 0, skipUnsubscribe: skipCall = skipUnsubscribe } = {}) {
      if (!enabled()) return { status: 404, body: { ok: false, code: 'disabled' } };
      const size = Number(bytes) || Buffer.byteLength(JSON.stringify(body ?? {}), 'utf8');
      if (size > maxBytes) return { status: 413, body: { ok: false, code: 'too_large' } };
      const rows = listOf(body);
      if (rows.length > maxEvents) return { status: 413, body: { ok: false, code: 'too_large' } };
      const at = now();
      let accepted = 0;
      for (const row of rows) {
        const event = normaliseBrevoEvent(row, at);
        if (!event) continue;
        const keys = dedupeKeys(event);
        if (keys.length && keys.some((key) => seen.has(key))) continue;
        for (const key of keys) seen.add(key);
        // Bounded memory: drop the oldest keys (a Set keeps insertion order) past the cap.
        while (seen.size > WEBHOOK_SEEN_MAX) seen.delete(seen.values().next().value);
        const resolved = log ? resolveLoggedMessage(event, log) : { messageId: event.messageId, siteId: '' };
        const stored = log?.appendEvent?.({
          messageId: resolved.messageId || event.messageId,
          t: event.t,
          at: event.at,
          siteId: resolved.siteId,
        });
        if (!stored) continue;
        accepted += 1;
        if (!resolved.siteId || !event.email) continue;
        const siteId = resolved.siteId;
        const email = event.email;
        const messageId = resolved.messageId || event.messageId;
        if (event.t === 'hardBounce') {
          later(() => suppress({ siteId, email, source: 'hardBounce', messageId, now: at, scope: 'all' }));
        } else if (event.t === 'unsubscribed') {
          later(() => unsubscribe({ siteId, email, messageId, now: at, skip: skipCall }));
        }
      }
      return { status: 200, body: { ok: true, accepted } };
    },
  };
}
