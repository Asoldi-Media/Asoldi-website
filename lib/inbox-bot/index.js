import * as sales from '../../data/sales.js';
import { INBOX_BOT_MAILBOXES, listNewMailboxMessages } from './mail.js';
import { categorizeEmail } from './categorize.js';
import { matchSalesClient, parseEmailAddress } from './match-client.js';
import * as pdfTextLib from './pdf-text.js';
import { extractPdfText, pdfLooksLikeAsoldiContract } from './pdf-text.js';
import { fileSignedContract } from './file-contract.js';
import { fileClientElements } from './apply-elements.js';
import {
  appendInboxItem,
  isProcessed,
  listInboxItems,
  listRecentInboxItems,
  markProcessed,
  mailboxSource,
  pendingContractCount,
  presentInboxForClient,
  presentInboxItem,
} from './store.js';
import { classifyInboxWrite, freshReplyText, handleInboxWrite, isAutomatedMail, needsHumanSummary } from './write.js';
import { looksLikeCalendarEcho } from './intent.js';
import { inboxBotStage } from './stage.js';
import { listImapRecentMessages, listImapSentHeaders, probeImapLogin } from './mail-imap.js';
import { createInboxTicker, ingestMessage } from '../../packages/suite/core/inbox/pipeline.js';
import * as mailThread from './thread.js';

export { presentInboxForClient, pendingContractCount } from './store.js';
export { resolveInboxContractPath } from './apply-contract.js';
export { replayStagedElements } from './apply-elements.js';
export { fingerprintPdfBuffer } from './inspect-contract.js';
export { INBOX_BOT_MAILBOXES };

const SECRET_KEY = /pass|password|secret|token|authorization/i;

export function stripSecrets(value, depth = 0) {
  if (value == null || depth > 8) return value;
  if (Array.isArray(value)) return value.map((row) => stripSecrets(row, depth + 1));
  if (typeof value !== 'object') return value;
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (SECRET_KEY.test(key)) continue;
    out[key] = stripSecrets(val, depth + 1);
  }
  return out;
}

/** Clients for a match: a getter is read per message, so a tick never acts on a stale card. */
function clientList(clients) {
  const list = typeof clients === 'function' ? clients() : clients;
  return Array.isArray(list) ? list : [];
}

function proposedDestination({ classified, matched, writeIntent, salesClient }) {
  if (classified?.kind === 'signed_contract') {
    return salesClient?.id ? `inbox-contracts/${salesClient.id}` : 'inbox-contracts/unmatched';
  }
  const stage = matched?.via === 'email' && salesClient ? inboxBotStage(salesClient) : '';
  const silent = stage && stage !== 'meeting' ? `silent:stage:${stage}` : '';
  if (classified?.kind === 'client_elements') {
    const buckets = (classified.elements || []).map((row) => row.bucket).filter(Boolean);
    const reply = silent ? `; ${silent}` : (writeIntent?.intent && writeIntent.intent !== 'none' ? `; auto-reply:${writeIntent.intent}` : '');
    if (!salesClient) return `unmatched${reply}`;
    if (!salesClient.portalUserId) return `inbox-bot-staging${reply}`;
    return `${buckets.length ? `kundedata:${buckets.join(',')}` : 'kundedata:uncategorized'}${reply}`;
  }
  if (silent) return silent;
  if (writeIntent?.intent && writeIntent.intent !== 'none') return `auto-reply:${writeIntent.intent}`;
  return classified?.kind === 'other' ? 'log' : `log:${classified?.kind || 'other'}`;
}

export async function presentInboxBotStatus({
  probeLogin = probeImapLogin,
} = {}) {
  const mailboxes = await Promise.all(INBOX_BOT_MAILBOXES.map(async (mailbox) => {
    const probe = await probeLogin(mailbox);
    return {
      mailbox,
      configured: Boolean(probe.configured),
      ok: Boolean(probe.ok),
      reason: String(probe.reason || ''),
      source: mailboxSource(mailbox) || probe.source || '',
    };
  }));
  return stripSecrets({
    mailboxes,
    items: listRecentInboxItems(20).map(presentInboxItem),
  });
}

export async function peekInboxMailbox(mailbox = 'alexander@asoldi.com', {
  listImap = listImapRecentMessages,
  clients = () => sales.getSalesClients(),
  categorize = categorizeEmail,
  now = new Date(),
} = {}) {
  const email = String(mailbox || '').trim().toLowerCase();
  if (!INBOX_BOT_MAILBOXES.includes(email)) {
    return stripSecrets({ skipped: true, reason: 'mailbox-not-allowed', mailbox: email, messages: [] });
  }
  const listed = await listImap(email, { maxResults: 8 });
  if (listed.skipped) {
    return stripSecrets({
      skipped: true,
      reason: listed.reason || 'imap-not-configured',
      mailbox: email,
      messages: [],
    });
  }
  const messages = [];
  for (const message of listed.messages || []) {
    let pdfText = '';
    const pdfs = pdfAttachments(message);
    if (pdfs[0]?.buffer) pdfText = await extractPdfText(pdfs[0].buffer);
    const classified = await categorize({
      from: message.from,
      to: message.to,
      subject: message.subject,
      text: freshReplyText(message.text),
      attachmentNames: message.attachmentNames || (message.attachments || []).map((part) => part.filename),
      pdfText,
    });
    if (await hasContractPdf(pdfs, pdfText)) classified.kind = 'signed_contract';
    const matched = matchSalesClient(clientList(clients), { from: message.from, match: classified.match });
    const automated = isAutomatedMail(message);
    const writeIntent = automated || !matched.client
      ? { intent: 'none' }
      : classifyInboxWrite(freshReplyText(message.text), matched.client, { now });
    messages.push({
      id: message.id,
      mailbox: email,
      from: message.from,
      subject: message.subject,
      mailAt: message.mailAt,
      kind: classified.kind,
      summary: classified.summary,
      matchVia: matched.via || '',
      salesClientId: matched.client?.id || '',
      businessName: matched.client?.businessName || '',
      buckets: (classified.elements || []).map((row) => row.bucket).filter(Boolean),
      intent: writeIntent.intent || 'none',
      destination: automated ? 'log:automated' : proposedDestination({
        classified,
        matched,
        writeIntent,
        salesClient: matched.client,
      }),
      attachmentNames: (message.attachmentNames || []).slice(0, 12),
    });
  }
  return stripSecrets({
    skipped: false,
    reason: '',
    mailbox: email,
    messages,
  });
}

const PDF_RE = /\.pdf$/i;

function isSchedulingWrite(write = {}) {
  return Boolean(write?.cancel) || write?.intent === 'walk_away' || /^sales_/.test(write?.intent || '');
}

function addressesFromHeader(value = '') {
  return String(value || '').toLowerCase().match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/g) || [];
}

function classifyMessageWrite(message, { now = new Date(), clients } = {}) {
  const matched = matchSalesClient(clients ? clientList(clients) : sales.getSalesClients(), { from: message.from, match: {} });
  const when = Date.parse(message.mailAt);
  return classifyInboxWrite(freshReplyText(message.text), matched.client || {}, {
    now: Number.isFinite(when) ? new Date(when) : now,
  });
}

/** A later human mail from that sender. Only machine mail and calendar/reminder echoes do not count. */
function countsAsLaterInbound(message) {
  if (isAutomatedMail(message)) return false;
  const fresh = freshReplyText(message.text);
  return Boolean(fresh) && !looksLikeCalendarEcho(fresh);
}

/**
 * How much a newer mail settles: 2 = a scheduling decision or a yes to the booked meeting ("torsdag
 * passer likevel"), 1 = a real message (question, info), 0 = a plain thanks or an echo.
 */
function laterWeight(message, write = {}) {
  if (!countsAsLaterInbound(message)) return 0;
  if (isSchedulingWrite(write) || (write.request === 'confirm' && write.bookedNamed)) return 2;
  if (write.request === 'confirm' || write.request === 'empty') return 0;
  return 1;
}

/**
 * Same sender, later inbound in this batch: the older write is skipped. An older scheduling request
 * is only skipped by a newer decision (or a yes to the booked meeting), never by a thanks or a
 * side note; a skipped scheduling request is flagged for a person (`skipScheduling`).
 */
export function markOlderSameSenderDuplicates(messages = [], { now = new Date(), clients } = {}) {
  const skips = new Map();
  const strongest = new Map();
  const newestFirst = [...messages].sort((left, right) => (
    Date.parse(right.mailAt || 0) - Date.parse(left.mailAt || 0)
  ));
  for (const message of newestFirst) {
    const from = parseEmailAddress(message.from);
    if (!from) continue;
    const write = classifyMessageWrite(message, { now, clients });
    const scheduling = isSchedulingWrite(write);
    const newer = strongest.get(from) || 0;
    if (countsAsLaterInbound(message) && newer >= (scheduling ? 2 : 1)) skips.set(String(message.id || ''), scheduling);
    strongest.set(from, Math.max(newer, laterWeight(message, write)));
  }
  return messages.map((message) => {
    const id = String(message.id || '');
    if (!skips.has(id) && !message.skipWrite) return message;
    return { ...message, skipWrite: true, skipScheduling: Boolean(message.skipScheduling || skips.get(id)) };
  });
}

export function inboxAlreadyIngested(message = {}, items = []) {
  const id = String(message.id || '');
  if (!id) return false;
  return items.some((item) => {
    const mid = String(item.messageId || '');
    return mid === id || mid.startsWith(`${id}:`);
  });
}

export function inboxAlreadyAnswered(message = {}, { items = [], sent = [], client } = {}) {
  const id = String(message.id || '');
  if (items.some((item) => (
    item.messageId === `${id}:write`
    && (item.status === 'applied' || /^(gather|write|sales_|workshop_|walk_away)/.test(item.kind || ''))
  ))) {
    return { answered: true, reason: 'already-wrote' };
  }
  const inboundAt = Date.parse(message.mailAt);
  const targets = new Set([
    parseEmailAddress(message.from),
    parseEmailAddress(client?.contactEmail),
  ].filter(Boolean));
  if (targets.size && sent.some((row) => {
    const at = Date.parse(row.mailAt);
    if (!Number.isFinite(at) || !Number.isFinite(inboundAt) || at <= inboundAt) return false;
    return addressesFromHeader(row.to).some((email) => targets.has(email));
  })) {
    return { answered: true, reason: 'outbound-after' };
  }
  return { answered: false, reason: '' };
}

/** Same sender, same “need a new time”: only the newest mail gets a reply. Older ones still file/log. */
export function markOlderSchedulingDuplicates(messages = [], { now = new Date(), clients } = {}) {
  const skipIds = new Set();
  const seen = new Set();
  const newestFirst = [...messages].sort((left, right) => (
    Date.parse(right.mailAt || 0) - Date.parse(left.mailAt || 0)
  ));
  for (const message of newestFirst) {
    const from = parseEmailAddress(message.from);
    if (!from || !countsAsLaterInbound(message)) continue;
    const write = classifyMessageWrite(message, { now, clients });
    if (!isSchedulingWrite(write)) continue;
    if (seen.has(from)) skipIds.add(String(message.id || ''));
    else seen.add(from);
  }
  return messages.map((message) => (
    skipIds.has(String(message.id || '')) ? { ...message, skipWrite: true, skipScheduling: true } : message
  ));
}

function pdfAttachments(message = {}) {
  return (message.attachments || []).filter((part) => {
    const name = part.filename || part.originalName || '';
    const mime = String(part.mimeType || '').toLowerCase();
    return PDF_RE.test(name) || mime.includes('pdf');
  });
}

/** Any PDF in the mail that is our contract, not only the first (a signed copy after a menu PDF still counts). */
async function hasContractPdf(pdfs = [], firstText = '') {
  const named = pdfs.some((part, index) => pdfLooksLikeAsoldiContract(index === 0 ? firstText : '', part.filename || part.originalName, {
    mimeType: part.mimeType,
    buffer: part.buffer,
  }));
  if (named || pdfs.length < 2 || typeof pdfTextLib.findAsoldiContractPdf !== 'function') return named;
  try {
    return Boolean(await pdfTextLib.findAsoldiContractPdf(pdfs, { first: pdfs[0], firstText }));
  } catch {
    return false;
  }
}

/** A forward with no words of the client's own: the forwarded body still reaches the facts filer. */
function factsText(message = {}, fresh = '') {
  if (fresh) return fresh;
  if (!/^\s*(?:vs|fw|fwd|videresendt)\s*:/i.test(String(message.subject || ''))) return '';
  if (typeof mailThread.forwardedBodyText !== 'function') return '';
  try {
    // Our own mail forwarded back is not the client's facts.
    return String(mailThread.forwardedBodyText(message.text, { ignoreFrom: /@asoldi\.com/i }) || '').trim();
  } catch {
    return '';
  }
}

/** An older mail in this batch gets no reply; a skipped scheduling request still reaches a person. */
function skippedWrite({ message, mailbox, messageId, classified, salesClientId = '', fresh = '' }) {
  if (!message.skipScheduling) return { wrote: false, reason: 'older-same-thread' };
  appendInboxItem({
    kind: 'silent',
    mailbox,
    messageId: `${messageId}:write`,
    salesClientId,
    from: message.from,
    subject: message.subject,
    summary: needsHumanSummary('older-same-thread'),
    text: fresh,
    receivedAt: message.mailAt || new Date().toISOString(),
    status: 'needs_human',
    reason: 'older-same-thread',
    intent: classified?.kind || '',
  });
  return { wrote: false, reason: 'older-same-thread', needsHuman: true, logged: true };
}

export async function ingestInboxMessage(message = {}, {
  clients = () => sales.getSalesClients(),
  categorize = categorizeEmail,
  queryBusy,
  sendEmail,
  now,
  realNow,
  decideAi,
  interpretNote,
  moveMeeting,
  voidMeeting,
  force = false,
  backfill = false,
} = {}) {
  const mailMs = Date.parse(message.mailAt);
  const fallbackMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const origin = new Date(Number.isFinite(mailMs) ? mailMs : (Number.isFinite(fallbackMs) ? fallbackMs : Date.now()));
  // The real clock for "already passed": an explicit realNow, else the caller's now, else wall time.
  const clock = realNow ?? (now != null ? now : new Date());
  const writeOptsFor = ({ matched }) => ({
    client: matched.client,
    message,
    via: matched.via,
    queryBusy,
    sendEmail,
    now: origin,
    realNow: clock instanceof Date ? clock.toISOString() : String(clock),
    decideAi,
    backfill,
    ...(moveMeeting ? { moveMeeting } : {}),
    ...(voidMeeting ? { voidMeeting } : {}),
  });
  return ingestMessage(message, {
    isProcessed: force ? () => false : isProcessed,
    markProcessed,
    prepare: async () => {
      const pdfs = pdfAttachments(message);
      return { pdfs, pdfText: pdfs[0]?.buffer ? await extractPdfText(pdfs[0].buffer) : '' };
    },
    classify: async (_, { fresh, prepared }) => {
      const classified = await categorize({
        from: message.from,
        to: message.to,
        subject: message.subject,
        text: fresh,
        attachmentNames: message.attachmentNames || (message.attachments || []).map((part) => part.filename),
        pdfText: prepared.pdfText,
      });
      if (await hasContractPdf(prepared.pdfs, prepared.pdfText)) classified.kind = 'signed_contract';
      // "Kontrakt" in the text is not a contract: without our PDF the mail is read like any other.
      else if (classified.kind === 'signed_contract') classified.kind = 'other';
      return classified;
    },
    match: (_, classified) => matchSalesClient(clientList(clients), { from: message.from, match: classified.match }),
    handlers: {
      signed_contract: async (env) => {
        const filed = await fileSignedContract(env);
        // The contract itself is never answered. The client's own words still pass the normal gate:
        // answered in the meeting stage, logged for a person in Tilbud / Venter signering / Solgt.
        const client = env.matched.client;
        if (!client || env.matched.via !== 'email' || !env.fresh) return filed;
        if (message.skipWrite) {
          return { ...filed, write: skippedWrite({ ...env, salesClientId: client.id }) };
        }
        return { ...filed, write: await handleInboxWrite({ ...writeOptsFor(env), contractFiled: true }) };
      },
      client_elements: async (env) => {
        const { mailbox, messageId, classified, matched, fresh } = env;
        // Attachments land on a card only when the sender's own address matched it; anything else waits for a person.
        const salesClient = matched.via === 'email' ? matched.client : null;
        const files = (message.attachments || []).map((part) => ({
          originalName: part.filename,
          buffer: part.buffer,
          mimeType: part.mimeType,
        }));
        const row = await fileClientElements({
          salesClient,
          mailbox,
          messageId,
          from: message.from,
          subject: message.subject,
          summary: classified.summary,
          receivedAt: message.mailAt || new Date().toISOString(),
          text: factsText(message, fresh),
          files,
          elements: classified.elements,
          ...(interpretNote ? { interpret: interpretNote } : {}),
        });
        const write = message.skipWrite
          ? skippedWrite({ ...env, salesClientId: salesClient?.id || '' })
          : await handleInboxWrite(writeOptsFor(env));
        return { kind: 'client_elements', item: row, write, salesClientId: salesClient?.id || '' };
      },
    },
    fallback: (env) => fileOtherMail(env, { writeOpts: writeOptsFor(env), interpretNote }),
  });
}

async function fileOtherMail({ message, mailbox, messageId, classified, matched, fresh }, { writeOpts, interpretNote }) {
  const salesClient = matched.client;
  // Every client mail goes past the Kundedata filer; it files nothing when there are no facts.
  const facts = factsText(message, fresh);
  if (salesClient && matched.via === 'email' && facts) {
    await fileClientElements({
      salesClient,
      mailbox,
      messageId: `${messageId}:facts`,
      from: message.from,
      subject: message.subject,
      summary: 'Fakta fra e-post',
      receivedAt: message.mailAt || new Date().toISOString(),
      text: facts,
      files: [],
      elements: [],
      ...(interpretNote ? { interpret: interpretNote } : {}),
    });
  }

  if (message.skipWrite) {
    // A skipped scheduling request (cancel, new time) is never silently dropped: a person sees it.
    const flagged = Boolean(message.skipScheduling);
    const row = appendInboxItem({
      kind: classified.kind,
      mailbox,
      messageId,
      salesClientId: salesClient?.id || '',
      from: message.from,
      subject: message.subject,
      summary: flagged ? needsHumanSummary('older-same-thread') : (classified.summary || 'Eldre melding i samme tråd — hoppet over svar.'),
      text: fresh,
      receivedAt: message.mailAt || new Date().toISOString(),
      status: flagged ? 'needs_human' : 'skipped',
      reason: 'older-same-thread',
    });
    return { skipped: true, reason: 'older-same-thread', kind: classified.kind, item: row, salesClientId: salesClient?.id || '' };
  }

  const write = await handleInboxWrite(writeOpts);
  if (write?.logged) {
    return {
      kind: write.kind || (write.silent ? 'silent' : classified.kind),
      write,
      salesClientId: salesClient?.id || '',
    };
  }

  const row = appendInboxItem({
    kind: classified.kind,
    mailbox,
    messageId,
    salesClientId: salesClient?.id || '',
    from: message.from,
    subject: message.subject,
    summary: classified.summary,
    text: fresh,
    receivedAt: message.mailAt || new Date().toISOString(),
    status: classified.kind === 'other' || !salesClient ? 'unmatched' : 'logged',
    reason: write?.reason || '',
  });
  return { kind: classified.kind, item: row, write, salesClientId: salesClient?.id || '' };
}

function summarizeBackfillRow(message, extra = {}) {
  return {
    id: message.id,
    from: message.from,
    subject: message.subject,
    mailAt: message.mailAt,
    skipWrite: Boolean(message.skipWrite),
    fresh: freshReplyText(message.text).replace(/\s+/g, ' ').slice(0, 280),
    ...extra,
  };
}

/**
 * One-shot: answer inbound that the first-start baseline stamped processed without a reply.
 * Live ticks stay new-mail-only. skipWrite / already-wrote / Sent-after are checked before send.
 */
export async function backfillInboxReplies({
  mailbox = 'alexander@asoldi.com',
  days = 14,
  maxResults = 24,
  apply = false,
  listImap = listImapRecentMessages,
  listSent = listImapSentHeaders,
  clients = sales.getSalesClients(),
  items = listInboxItems(),
  now = new Date(),
  sendEmail,
  queryBusy,
  decideAi,
  moveMeeting,
  voidMeeting,
  categorize = categorizeEmail,
} = {}) {
  const email = String(mailbox || '').trim().toLowerCase();
  if (!INBOX_BOT_MAILBOXES.includes(email)) {
    return stripSecrets({ skipped: true, reason: 'mailbox-not-allowed', mailbox: email, results: [] });
  }
  const listed = await listImap(email, { maxResults, days, timeoutMs: 45000 });
  if (listed.skipped) {
    return stripSecrets({
      skipped: true,
      reason: listed.reason || 'imap-not-configured',
      mailbox: email,
      apply: Boolean(apply),
      results: [],
    });
  }
  const queued = markOlderSameSenderDuplicates(
    markOlderSchedulingDuplicates(listed.messages || [], { now, clients }),
    { now, clients },
  );
  const sent = await listSent(email, { maxResults, days }).catch(() => []);
  const results = [];
  for (const message of queued) {
    const matched = matchSalesClient(clients, { from: message.from, match: {} });
    const client = matched.client;
    if (message.skipWrite) {
      results.push(summarizeBackfillRow(message, {
        skip: true,
        reason: 'older-same-thread',
        salesClientId: client?.id || '',
        businessName: client?.businessName || '',
      }));
      continue;
    }
    if (inboxAlreadyIngested(message, items)) {
      results.push(summarizeBackfillRow(message, {
        skip: true,
        reason: 'already-ingested',
        salesClientId: client?.id || '',
        businessName: client?.businessName || '',
      }));
      continue;
    }
    const answered = inboxAlreadyAnswered(message, { items, sent, client });
    if (answered.answered) {
      results.push(summarizeBackfillRow(message, {
        skip: true,
        reason: answered.reason,
        salesClientId: client?.id || '',
        businessName: client?.businessName || '',
      }));
      continue;
    }
    if (client?.contactEmailError) {
      results.push(summarizeBackfillRow(message, {
        skip: true,
        reason: 'bounce',
        salesClientId: client.id,
        businessName: client.businessName || '',
      }));
      continue;
    }
    if (!client || matched.via !== 'email') {
      results.push(summarizeBackfillRow(message, {
        skip: true,
        reason: matched.via ? `match-${matched.via}` : 'unmatched',
        via: matched.via || '',
        salesClientId: client?.id || '',
        businessName: client?.businessName || '',
      }));
      continue;
    }
    const stage = inboxBotStage(client);
    if (stage !== 'meeting') {
      results.push(summarizeBackfillRow(message, {
        skip: true,
        reason: sales.isSsuSalesProduct(client.product) ? 'ssu' : `stage:${stage}`,
        salesClientId: client.id,
        businessName: client.businessName || '',
      }));
      continue;
    }
    if (isAutomatedMail(message)) {
      results.push(summarizeBackfillRow(message, {
        skip: true,
        reason: 'automated',
        salesClientId: client.id,
        businessName: client.businessName || '',
      }));
      continue;
    }
    const heuristic = classifyInboxWrite(freshReplyText(message.text), client || {}, {
      now: Number.isFinite(Date.parse(message.mailAt)) ? new Date(message.mailAt) : now,
    });
    if (heuristic.echo) {
      results.push(summarizeBackfillRow(message, {
        skip: true,
        reason: 'meeting-echo',
        intent: heuristic.intent || 'none',
        dueAt: heuristic.dueAt || '',
        salesClientId: client.id,
        businessName: client.businessName || '',
      }));
      continue;
    }
    if (!apply) {
      results.push(summarizeBackfillRow(message, {
        skip: false,
        reason: matched.via === 'email' ? 'candidate' : (matched.via ? `match-${matched.via}` : 'unmatched'),
        via: matched.via || '',
        intent: heuristic.intent || 'none',
        dueAt: heuristic.dueAt || '',
        salesClientId: client?.id || '',
        businessName: client?.businessName || '',
      }));
      continue;
    }
    // The live tick may have answered this mail while earlier ones waited on the AI or the calendar.
    if (inboxAlreadyIngested(message, listInboxItems())) {
      results.push(summarizeBackfillRow(message, {
        skip: true,
        reason: 'already-ingested',
        salesClientId: client.id,
        businessName: client.businessName || '',
      }));
      continue;
    }
    try {
      const result = await ingestInboxMessage(message, {
        clients,
        categorize,
        sendEmail,
        queryBusy,
        decideAi,
        moveMeeting,
        voidMeeting,
        now: Number.isFinite(Date.parse(message.mailAt)) ? new Date(message.mailAt) : now,
        realNow: now,
        force: true,
        // Backfill answers questions but never voids or moves a meeting from old mail.
        backfill: true,
      });
      results.push(summarizeBackfillRow(message, {
        skip: Boolean(result.skipped),
        reason: result.reason || (result.write?.wrote ? 'sent' : result.write?.reason || result.kind || ''),
        kind: result.kind || '',
        wrote: Boolean(result.write?.wrote),
        mailedTo: result.write?.mailed?.sent ? (result.write.mailed.to || client?.contactEmail || '') : '',
        salesClientId: result.salesClientId || client?.id || '',
        businessName: client?.businessName || '',
      }));
    } catch (error) {
      results.push(summarizeBackfillRow(message, {
        skip: true,
        reason: 'error',
        error: String(error?.message || error).slice(0, 240),
        salesClientId: client?.id || '',
        businessName: client?.businessName || '',
      }));
    }
  }
  return stripSecrets({
    skipped: false,
    reason: '',
    mailbox: email,
    apply: Boolean(apply),
    listed: queued.length,
    wouldSend: results.filter((row) => !row.skip && row.reason === 'candidate').length,
    sent: results.filter((row) => row.wrote).length,
    results,
  });
}

const tickMailboxes = createInboxTicker({ mailboxes: INBOX_BOT_MAILBOXES, logPrefix: '[inbox-bot]' });

export function tickInboxBot({
  listMessages = listNewMailboxMessages,
  clients = () => sales.getSalesClients(),
  moveMeeting,
  voidMeeting,
  sendEmail,
  queryBusy,
} = {}) {
  return tickMailboxes({
    listMessages: (mailbox) => listMessages(mailbox, { isProcessed }),
    // Only the newest mail per sender gets a reply; older ones in the same batch are still filed.
    prepareBatch: (messages) => markOlderSameSenderDuplicates(
      markOlderSchedulingDuplicates(messages, { clients: clientList(clients) }),
      { clients: clientList(clients) },
    ),
    ingest: (message) => ingestInboxMessage(message, { clients, moveMeeting, voidMeeting, sendEmail, queryBusy }),
  });
}
