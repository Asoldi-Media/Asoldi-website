// The prefilter runs before any model call, body fetch or content log. It decides from the envelope
// (sender, subject, headers) alone whether a mail may go on. Pure: it returns the decision and a log row
// that holds only {at, mailbox, reason, senderHash}; nothing of the mail's content is in it.
import { createHash } from 'node:crypto';
import { internalFilterReason } from './internal-filter.js';
import { strictMatchClient } from './strict-match.js';
import { mailboxPolicy } from './mailbox-config.js';

export function senderHash(from = '') {
  const raw = String(from || '').trim().toLowerCase();
  const angled = raw.match(/<([^>]+)>/);
  const email = (angled ? angled[1] : raw).trim();
  return createHash('sha256').update(email).digest('hex').slice(0, 16);
}

/**
 * @param {object} envelope {mailbox, from, subject, headers}
 * @param {object} context {clients, internalDomains, internalSenders, now}
 * @returns {{action:'skip'|'file'|'needs-review', reason:string, match:object|null, logRow:object}}
 *  'file': a strict match; the body may now be fetched and classified. Only this action may reach a model.
 */
export function prefilterMail(envelope = {}, context = {}) {
  const mailbox = String(envelope.mailbox || '').trim().toLowerCase();
  const at = (context.now instanceof Date ? context.now : new Date()).toISOString();
  const row = (reason) => ({ at, mailbox, reason, senderHash: senderHash(envelope.from) });
  if (!mailboxPolicy(mailbox)) return { action: 'skip', reason: 'unknown-mailbox', match: null, logRow: row('unknown-mailbox') };
  const internal = internalFilterReason({
    from: envelope.from,
    headers: envelope.headers,
    internalDomains: context.internalDomains,
    internalSenders: context.internalSenders,
  });
  if (internal) return { action: 'skip', reason: internal, match: null, logRow: row(internal) };
  const match = strictMatchClient(context.clients, { from: envelope.from, subject: envelope.subject });
  if (match.status === 'matched') return { action: 'file', reason: match.via, match, logRow: row(match.via) };
  if (match.status === 'needs-review') return { action: 'needs-review', reason: 'ambiguous', match, logRow: row('ambiguous') };
  return { action: 'skip', reason: 'not-a-client', match: null, logRow: row('not-a-client') };
}
