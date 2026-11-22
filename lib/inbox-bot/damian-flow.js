// The damian@ flow: classify and file only. Order of work for every unseen mail:
//   1. the envelope (sender, subject, headers) goes through the prefilter; nothing else is read yet;
//   2. a skip is logged as a content-free row, the mail is marked processed, and nothing more happens:
//      no body fetch, no model call, no stored text;
//   3. only a strict sender, contact, alias or booking-reference match fetches the body, classifies it
//      (every call carries dataClass 'personal', real-client data, so only Claude may see it) and files
//      the result on the matched client; a key shared by two clients is filed as needs_review without a body;
//   4. the flow has no send path: it never takes a mail sender or a calendar writer, so it cannot reply.
import { configuredMailboxes, mailboxPolicy, needsBaseline } from './mailbox-config.js';
import { prefilterMail } from './prefilter.js';

export const DAMIAN_DATA_CLASS = 'personal';

function addr(value) {
  if (typeof value === 'string') return value;
  return value && typeof value === 'object' ? String(value.email || '') : '';
}

/** One sales client in the shape the strict matcher reads. */
export function strictClientOf(client = {}) {
  const guests = Array.isArray(client.meetingGuests) ? client.meetingGuests.map((guest) => guest?.email) : [];
  const refs = [...(Array.isArray(client.bookingRefs) ? client.bookingRefs : []), client.bookingRef].filter(Boolean);
  return {
    id: client.id,
    clientEmail: client.clientEmail,
    contactEmail: client.contactEmail,
    websiteEmail: addr(client.websiteEmail),
    contacts: [...(Array.isArray(client.contacts) ? client.contacts : []), ...guests],
    emailAliases: Array.isArray(client.emailAliases) ? client.emailAliases : [],
    bookingRefs: refs,
  };
}

function summaryOf(classified, salesClient) {
  return String(classified?.summary || '').slice(0, 400) || `Mail filed to ${salesClient?.id || 'client'}.`;
}

/**
 * @param {object} args
 *   mailbox, settings (automation settings), clients (sales clients), now
 *   deps.listEnvelopes(mailbox) -> {skipped?, reason?, messages:[{id, from, subject, headers, mailAt}]}  headers only
 *   deps.fetchBody(mailbox, id) -> the full message (text, attachmentNames)   called only after a strict match
 *   deps.categorize(input) -> {kind, summary}                                  the model call (dataClass is passed in)
 *   deps.appendItem(item), deps.isProcessed(mailbox, id), deps.markProcessed(mailbox, id)
 *   deps.getBaseline(mailbox), deps.setBaseline(mailbox, at, ids), deps.writeLog(rows)
 */
export async function runDamianMailbox({ mailbox, settings = {}, clients = [], now = new Date(), deps = {} } = {}) {
  const email = String(mailbox || '').trim().toLowerCase();
  const policy = mailboxPolicy(email);
  const out = { mailbox: email, skipped: false, reason: '', listed: 0, skippedMail: 0, filed: 0, needsReview: 0, bodyFetches: 0, llmCalls: 0, errors: 0 };
  if (!policy || policy.mode !== 'classify-file') return { ...out, skipped: true, reason: 'mailbox-not-allowed' };
  if (!configuredMailboxes(settings).includes(email)) return { ...out, skipped: true, reason: 'mailbox-off' };
  const listed = await deps.listEnvelopes(email);
  if (listed?.skipped) return { ...out, skipped: true, reason: listed.reason || 'mailbox-unavailable' };
  const messages = Array.isArray(listed?.messages) ? listed.messages : [];
  out.listed = messages.length;

  if (needsBaseline(email, Boolean(deps.getBaseline(email)))) {
    deps.setBaseline(email, now.toISOString(), messages.map((message) => message.id));
    return { ...out, reason: 'baseline' };
  }

  const inbox = settings?.inbox || {};
  const context = {
    clients: (Array.isArray(clients) ? clients : []).map(strictClientOf),
    internalDomains: inbox.internalDomains,
    internalSenders: inbox.internalSenders,
    now,
  };
  const logRows = [];
  for (const envelope of messages) {
    if (deps.isProcessed(email, envelope.id)) continue;
    const decision = prefilterMail({ mailbox: email, from: envelope.from, subject: envelope.subject, headers: envelope.headers }, context);
    logRows.push(decision.logRow);
    try {
      if (decision.action === 'skip') {
        out.skippedMail += 1;
      } else if (decision.action === 'needs-review') {
        deps.appendItem({
          kind: 'needs_review',
          mailbox: email,
          messageId: envelope.id,
          salesClientId: '',
          from: '',
          subject: '',
          summary: `Mail matches ${decision.match.candidates.length} clients by ${decision.match.via}; nothing was filed.`,
          reason: decision.match.candidates.join(',').slice(0, 200),
          receivedAt: envelope.mailAt || now.toISOString(),
          status: 'needs_review',
        });
        out.needsReview += 1;
      } else {
        const body = await deps.fetchBody(email, envelope.id);
        out.bodyFetches += 1;
        const client = decision.match.client;
        const salesClient = (clients || []).find((row) => row?.id === client.id) || { id: client.id };
        out.llmCalls += 1;
        const classified = await deps.categorize({
          from: body.from || envelope.from,
          to: body.to || '',
          subject: body.subject || envelope.subject,
          text: body.text || '',
          attachmentNames: body.attachmentNames || [],
          salesClientId: salesClient.id,
          dataClass: DAMIAN_DATA_CLASS,
        });
        const kind = String(classified?.kind || 'other');
        deps.appendItem({
          kind,
          mailbox: email,
          messageId: envelope.id,
          salesClientId: salesClient.id,
          from: body.from || envelope.from,
          subject: body.subject || envelope.subject,
          summary: summaryOf(classified, salesClient),
          text: body.text || '',
          receivedAt: body.mailAt || envelope.mailAt || now.toISOString(),
          // A contract waits for a person (the accept route); everything else is only logged on the card.
          status: kind === 'signed_contract' ? 'pending' : 'logged',
        });
        out.filed += 1;
      }
    } catch (error) {
      // A refused spend stops the run at once; the mail stays unprocessed for the next run.
      if (error?.name === 'SpendRefused') {
        if (logRows.length && deps.writeLog) deps.writeLog(logRows.slice(0, -1));
        return { ...out, stopped: error.code, unprocessed: messages.filter((message) => !deps.isProcessed(email, message.id)).length };
      }
      out.errors += 1;
      continue;
    }
    deps.markProcessed(email, envelope.id);
  }
  if (logRows.length && deps.writeLog) deps.writeLog(logRows);
  return out;
}
