// The live wiring of the damian@ flow: real IMAP envelope listing, the real store and the real classifier.
// Dark: tickDamianIfOn does nothing unless inbox.mailboxes lists damian@ (it lists alexander@ only until the owner switches it on).
import { getAutomationSettings } from '../../data/automation-settings.js';
import * as sales from '../../data/sales.js';
import { categorizeEmail } from './categorize.js';
import { DAMIAN_MAILBOX, configuredMailboxes } from './mailbox-config.js';
import { listImapRecentMessages } from './mail-imap.js';
import { runDamianMailbox } from './damian-flow.js';
import { appendSkipLogRows } from './skip-log.js';
import { appendInboxItem, isProcessed, mailboxBaseline, markProcessed, setMailboxBaseline } from './store.js';

/** Headers only: the IMAP list is asked for headers, so no body is read before a strict match. */
export async function listEnvelopes(mailbox, { listImap = listImapRecentMessages } = {}) {
  const listed = await listImap(mailbox, { maxResults: 12, days: 2, headersOnly: true });
  if (listed.skipped) return listed;
  const messages = (listed.messages || []).filter((message) => !message.botCopy).map((message) => ({
    id: message.id,
    from: message.from,
    subject: message.subject,
    mailAt: message.mailAt,
    headers: { 'Auto-Submitted': message.autoSubmitted || '' },
  }));
  return { ...listed, messages };
}

export async function tickDamianIfOn({ settings = getAutomationSettings(), deps = {}, clients, now = new Date() } = {}) {
  if (!configuredMailboxes(settings).includes(DAMIAN_MAILBOX)) return { skipped: true, reason: 'mailbox-off', mailbox: DAMIAN_MAILBOX };
  // The body of a mail is fetched by its UID only after a strict match. Until the suite's IMAP module offers
  // a UID fetch, the live flow has no body source and refuses to run instead of reading every body.
  if (typeof deps.fetchBody !== 'function') return { skipped: true, reason: 'body-fetch-unavailable', mailbox: DAMIAN_MAILBOX };
  return runDamianMailbox({
    mailbox: DAMIAN_MAILBOX,
    settings,
    clients: clients || sales.getSalesClients(),
    now,
    deps: {
      listEnvelopes,
      categorize: (input) => categorizeEmail(input),
      appendItem: appendInboxItem,
      isProcessed,
      markProcessed,
      getBaseline: mailboxBaseline,
      setBaseline: setMailboxBaseline,
      writeLog: (rows) => appendSkipLogRows(rows, { retentionDays: settings?.retention?.inboxSkipLogDays || 30 }),
      ...deps,
    },
  });
}
