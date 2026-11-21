// One source for the mailboxes the inbox bot may read and the policy of each. Pure: it reads no file,
// no env and no secret. The mailbox list that is switched on lives in the automation settings
// (inbox.mailboxes); this module says what each listed mailbox is allowed to do.
export const ALEXANDER_MAILBOX = 'alexander@asoldi.com';
export const DAMIAN_MAILBOX = 'damian@asoldi.com';

const POLICIES = Object.freeze({
  [ALEXANDER_MAILBOX]: Object.freeze({
    mailbox: ALEXANDER_MAILBOX,
    mode: 'full',
    autoReplyAllowed: true,
    calendarWrites: true,
    prefilter: false,
    baselineOnFirstRun: false,
    matching: 'standard',
  }),
  [DAMIAN_MAILBOX]: Object.freeze({
    mailbox: DAMIAN_MAILBOX,
    mode: 'classify-file',
    autoReplyAllowed: false,
    calendarWrites: false,
    prefilter: true,
    baselineOnFirstRun: true,
    matching: 'strict',
  }),
});

export const KNOWN_MAILBOXES = Object.freeze(Object.keys(POLICIES));

function key(mailbox) {
  return String(mailbox || '').trim().toLowerCase();
}

/** The policy of one mailbox, or null when the hub may not read it. */
export function mailboxPolicy(mailbox) {
  return POLICIES[key(mailbox)] || null;
}

/** The mailboxes to read: the settings list, minus unknown ones, without duplicates, in order. */
export function configuredMailboxes(settings = {}) {
  const listed = Array.isArray(settings?.inbox?.mailboxes) ? settings.inbox.mailboxes : [];
  const out = [];
  for (const entry of listed) {
    const email = key(entry);
    if (POLICIES[email] && !out.includes(email)) out.push(email);
  }
  return out;
}

/** Whether the bot may send a reply from this mailbox: the policy must allow it and the setting must be true. */
export function autoReplyEnabled(mailbox, settings = {}) {
  const policy = mailboxPolicy(mailbox);
  if (!policy || !policy.autoReplyAllowed) return false;
  return settings?.inbox?.autoReply?.[key(mailbox)] === true;
}

/** Throws when a setting asks a mailbox to reply that the policy forbids. */
export function assertAutoReplyAllowed(mailbox, requested) {
  const policy = mailboxPolicy(mailbox);
  if (!policy) throw new Error(`Unknown mailbox ${key(mailbox)}.`);
  if (requested === true && !policy.autoReplyAllowed) {
    throw new Error(`Auto reply is not allowed for ${policy.mailbox}.`);
  }
  return true;
}

/** Whether an action kind is allowed in the mailbox's mode. classify-file mode only files. */
export function actionAllowed(mailbox, kind) {
  const policy = mailboxPolicy(mailbox);
  if (!policy) return false;
  if (policy.mode === 'full') return true;
  return ['classify', 'file', 'needs-review', 'edit_request'].includes(String(kind || ''));
}

/** First run of a baseline mailbox: existing mail is recorded as seen and not processed. */
export function needsBaseline(mailbox, hasBaseline) {
  const policy = mailboxPolicy(mailbox);
  return Boolean(policy?.baselineOnFirstRun && !hasBaseline);
}
