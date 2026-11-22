// The four mails a change request can send. Copy is Norwegian only, and each kind stays dark
// until that email kind and the delivery gate are both on. The log keeps ids, never the address or the text.
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { getPersistentDataDir } from '../data/storage-path.js';
import { deliverDeliveryEmail, deliveryEmailMode } from './delivery-emails.js';
import { readHotJson, updateHotJson } from './hot-store.js';
import { osloDayOf } from './change-requests.js';
import { registerStore } from './personal-data.js';

export const CHANGE_REQUEST_MAIL_KINDS = Object.freeze(['received', 'accepted', 'done', 'needs_quote']);
export const CHANGE_REQUEST_MAIL_LOG = 'change-request-mail-log.json';
const LOG_MAX = 2000;

const KIND_IDS = Object.freeze({
  received: 'changeRequestAck',
  accepted: 'changeRequestAccepted',
  done: 'changeRequestDone',
  needs_quote: 'changeRequestNeedsQuote',
});

export const CHANGE_REQUEST_MAIL_COPY = Object.freeze({
  received: Object.freeze({
    subject: 'Vi har mottatt endringen din: {title}',
    text: 'Hei.\n\nVi har mottatt endringen «{title}» for {business}. Vi ser på den.\n\nVennlig hilsen\nAsoldi',
    html: '<p>Hei.</p><p>Vi har mottatt endringen «{title}» for {business}. Vi ser på den.</p><p>Vennlig hilsen<br>Asoldi</p>',
  }),
  accepted: Object.freeze({
    subject: 'Vi har godtatt endringen din: {title}',
    text: 'Hei.\n\nVi har godtatt endringen «{title}» for {business} og setter i gang.{dueSentence}\n\nVennlig hilsen\nAsoldi',
    html: '<p>Hei.</p><p>Vi har godtatt endringen «{title}» for {business} og setter i gang.{dueSentence}</p><p>Vennlig hilsen<br>Asoldi</p>',
  }),
  done: Object.freeze({
    subject: 'Endringen er ferdig: {title}',
    text: 'Hei.\n\nEndringen «{title}» for {business} er ferdig.\n\nVennlig hilsen\nAsoldi',
    html: '<p>Hei.</p><p>Endringen «{title}» for {business} er ferdig.</p><p>Vennlig hilsen<br>Asoldi</p>',
  }),
  needs_quote: Object.freeze({
    subject: 'Vi sender et tilbud: {title}',
    text: 'Hei.\n\nEndringen «{title}» for {business} ligger utenfor det som er inkludert. Vi sender et tilbud.\n\nVennlig hilsen\nAsoldi',
    html: '<p>Hei.</p><p>Endringen «{title}» for {business} ligger utenfor det som er inkludert. Vi sender et tilbud.</p><p>Vennlig hilsen<br>Asoldi</p>',
  }),
  dueSentence: Object.freeze({
    text: ' Vi sikter på {due}.',
    html: ' Vi sikter på {due}.',
  }),
});

const inflight = new Set();

function track(promise) {
  const settled = Promise.resolve(promise).then(() => {}, () => {});
  inflight.add(settled);
  settled.finally(() => inflight.delete(settled));
  return promise;
}

/** Resolves when every send started so far has finished. */
export async function awaitPendingChangeMails() {
  while (inflight.size) await Promise.all([...inflight]);
}

function fill(template, vars) {
  return String(template).replace(/\{(title|business|due|dueSentence)\}/g, (_, key) => (vars[key] == null ? '' : String(vars[key])));
}

function escapeHtml(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function contactEmail(client) {
  return String(client?.contactEmail ?? '').trim().slice(0, 200);
}

function businessName(client) {
  const name = String(client?.businessName ?? '').trim();
  return name || 'bedriften';
}

function dueLabel(dueAt) {
  const day = osloDayOf(dueAt);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return '';
  const [year, month, date] = day.split('-').map(Number);
  return new Intl.DateTimeFormat('nb-NO', { timeZone: 'Europe/Oslo', day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(Date.UTC(year, month - 1, date, 12)));
}

/** { to, subject, text, html } for one kind. No network and no settings. `to` is empty when the client has no contact e-mail. */
export function composeChangeRequestMail(kind, { client, request, lang = 'nb' } = {}) {
  const phrases = lang ? CHANGE_REQUEST_MAIL_COPY[kind] : null;
  const title = String(request?.title ?? '');
  const business = businessName(client);
  const due = dueLabel(request?.dueAt);
  const dueSentence = due && kind === 'accepted' ? fill(CHANGE_REQUEST_MAIL_COPY.dueSentence.text, { due }) : '';
  const dueSentenceHtml = due && kind === 'accepted' ? fill(CHANGE_REQUEST_MAIL_COPY.dueSentence.html, { due: escapeHtml(due) }) : '';
  if (!phrases) return { to: contactEmail(client), subject: '', text: '', html: '' };
  return {
    to: contactEmail(client),
    subject: fill(phrases.subject, { title }),
    text: fill(phrases.text, { title, business, dueSentence }),
    html: fill(phrases.html, { title: escapeHtml(title), business: escapeHtml(business), dueSentence: dueSentenceHtml }),
  };
}

function mailLogPath(dataDir) {
  return join(dataDir || getPersistentDataDir(), CHANGE_REQUEST_MAIL_LOG);
}

function readLog(dataDir) {
  const current = readHotJson(mailLogPath(dataDir), { fresh: true });
  return Array.isArray(current?.rows) ? current.rows.filter((row) => row && typeof row === 'object' && typeof row.id === 'string') : [];
}

function updateLog(dataDir, mutate) {
  return updateHotJson(mailLogPath(dataDir), mutate);
}

function appendLog(dataDir, row) {
  updateLog(dataDir, (current) => {
    const rows = Array.isArray(current?.rows) ? current.rows.slice() : [];
    rows.push(row);
    return { version: 1, rows: rows.slice(-LOG_MAX) };
  });
}

function logRow({ request, client, kind, mode, status }) {
  return {
    id: `ml_${randomBytes(8).toString('hex')}`,
    requestId: String(request?.id || ''),
    salesClientId: String(request?.salesClientId || client?.id || ''),
    kind: String(kind || ''),
    at: new Date().toISOString(),
    mode: String(mode || ''),
    status: String(status || ''),
  };
}

async function deliverKind(kind, { client, request, dataDir, deps }) {
  const kindId = KIND_IDS[kind];
  if (!kindId) return { status: 'skipped', reason: 'unknown-kind' };
  const mode = deliveryEmailMode(kindId, client, { dataDir });
  if (mode !== 'shadow' && mode !== 'auto' && mode !== 'manual') return { status: 'skipped', reason: `mode-${mode || 'off'}` };
  const message = composeChangeRequestMail(kind, { client, request, lang: 'nb' });
  const result = await deliverDeliveryEmail({
    kindId,
    client,
    message,
    mode,
    dedupeKey: `cr:${request?.id}:${kind}`,
    dataDir,
    deps,
  });
  appendLog(dataDir, logRow({ request, client, kind, mode, status: result?.status }));
  return result;
}

/** Records or sends one change-request mail. Off and paused log nothing and write nothing. */
export function sendChangeRequestMail(kind, { client, request, dataDir, deps = {} } = {}) {
  return track(deliverKind(kind, { client, request, dataDir, deps }));
}

function rowsFor(clientId, dataDir) {
  const id = String(clientId || '');
  return readLog(dataDir).filter((row) => row.salesClientId === id).map((row) => ({ ...row }));
}

registerStore({
  id: 'change-request-mail-log',
  label: 'E-post om endringsforespørsler',
  files: [CHANGE_REQUEST_MAIL_LOG],
  clientKey: 'salesClientId',
  retention: { text: '24 måneder, samme frist som endringsforespørslene.' },
  personalData: 'That a mail about a change request was attempted, and which request it was',
  purpose: 'Showing which notices about a change were sent',
  legalBasis: 'Contract',
  processors: ['Hostinger'],
  writers: ['lib/change-request-mail.js:mailLogPath(dataDir)'],
  order: 41,
  export(clientId, ctx = {}) {
    return { records: rowsFor(clientId, ctx.dataDir) };
  },
  erase(clientId, ctx = {}) {
    const mine = rowsFor(clientId, ctx.dataDir);
    if (!mine.length) return { action: 'none', records: 0, files: [] };
    if (ctx.dryRun === false) {
      updateLog(ctx.dataDir, (current) => {
        const rows = Array.isArray(current?.rows) ? current.rows : [];
        return { version: 1, rows: rows.filter((row) => row?.salesClientId !== clientId) };
      });
    }
    return { action: 'delete', records: mine.length, files: [CHANGE_REQUEST_MAIL_LOG] };
  },
  purge(ctx = {}) {
    const months = Number(ctx.settings?.retention?.changeRequestsMonths);
    const span = Number.isFinite(months) && months > 0 ? months : 24;
    const now = ctx.now instanceof Date ? ctx.now : new Date();
    const cutoff = new Date(now.getTime());
    cutoff.setUTCMonth(cutoff.getUTCMonth() - span);
    const all = readLog(ctx.dataDir);
    const keep = all.filter((row) => {
      const at = Date.parse(row.at || '');
      return !Number.isFinite(at) || at >= cutoff.getTime();
    });
    const removed = all.length - keep.length;
    if (removed && ctx.dryRun === false) updateLog(ctx.dataDir, () => ({ version: 1, rows: keep }));
    return { items: removed ? [{ file: CHANGE_REQUEST_MAIL_LOG, removed }] : [] };
  },
});
