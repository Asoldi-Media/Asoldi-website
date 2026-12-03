import { existsSync, readFileSync } from 'fs';
import { getAutomationSettings } from '../../data/automation-settings.js';
import { getDataFilePath, ensurePersistentDataDir, writeDataJson } from '../../data/storage-path.js';

const STORE_PATH = getDataFilePath('inbox-bot.json');
const MAX_PROCESSED = 2000;
const MAX_ITEMS = 400;
const ACTIVITY_LIMIT = 8;
/** An unanswered client mail stops nagging on the card after a week. */
const NEEDS_HUMAN_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** Bumps on every store write, so cached sales rows can pick up new inbox state. */
let storeRevision = 0;

export function inboxStoreRevision() {
  return storeRevision;
}

function emptyStore() {
  return {
    processed: {},
    sources: {},
    baselines: {},
    items: [],
  };
}

function readStore() {
  ensurePersistentDataDir();
  if (!existsSync(STORE_PATH)) return emptyStore();
  try {
    const parsed = JSON.parse(readFileSync(STORE_PATH, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return emptyStore();
    return {
      processed: parsed.processed && typeof parsed.processed === 'object' ? parsed.processed : {},
      sources: parsed.sources && typeof parsed.sources === 'object' ? parsed.sources : {},
      baselines: parsed.baselines && typeof parsed.baselines === 'object' ? parsed.baselines : {},
      items: Array.isArray(parsed.items) ? parsed.items : [],
    };
  } catch {
    return emptyStore();
  }
}

function writeStore(store) {
  const next = store && typeof store === 'object' ? store : emptyStore();
  const processedEntries = Object.entries(next.processed || {});
  if (processedEntries.length > MAX_PROCESSED) {
    next.processed = Object.fromEntries(processedEntries.slice(processedEntries.length - MAX_PROCESSED));
  }
  if (Array.isArray(next.items) && next.items.length > MAX_ITEMS) {
    next.items = next.items.slice(next.items.length - MAX_ITEMS);
  }
  writeDataJson(STORE_PATH, next);
  storeRevision += 1;
}

export function processedKey(mailbox = '', messageId = '') {
  return `${String(mailbox || '').trim().toLowerCase()}:${String(messageId || '').trim()}`;
}

export function isProcessed(mailbox, messageId) {
  return Boolean(readStore().processed[processedKey(mailbox, messageId)]);
}

export function markProcessed(mailbox, messageId) {
  const store = readStore();
  store.processed[processedKey(mailbox, messageId)] = new Date().toISOString();
  writeStore(store);
}

export function mailboxBaseline(mailbox = '') {
  return String(readStore().baselines[String(mailbox || '').trim().toLowerCase()] || '');
}

/** First start for a mailbox: everything already there counts as handled, nothing gets a reply. */
export function setMailboxBaseline(mailbox = '', at = new Date().toISOString(), messageIds = []) {
  const store = readStore();
  const email = String(mailbox || '').trim().toLowerCase();
  store.baselines[email] = String(at);
  const stamp = new Date().toISOString();
  for (const id of messageIds) store.processed[processedKey(email, id)] = stamp;
  writeStore(store);
}

export function mailboxSource(mailbox = '') {
  return String(readStore().sources[String(mailbox || '').trim().toLowerCase()] || '');
}

export function setMailboxSource(mailbox = '', source = '') {
  const store = readStore();
  const key = String(mailbox || '').trim().toLowerCase();
  // Every tick reports its source; only a change is worth a write (and a sales-list cache rebuild).
  if (store.sources[key] === String(source || '')) return;
  store.sources[key] = String(source || '');
  writeStore(store);
}

export function listRecentInboxItems(limit = 20) {
  const items = readStore().items;
  const cap = Math.max(1, Math.min(100, Number(limit) || 20));
  return items.slice(-cap).reverse();
}

export function presentInboxItem(item = {}) {
  return {
    mailbox: String(item.mailbox || ''),
    from: String(item.from || ''),
    subject: String(item.subject || ''),
    kind: String(item.kind || ''),
    status: String(item.status || ''),
    salesClientId: String(item.salesClientId || ''),
    receivedAt: String(item.receivedAt || ''),
    summary: String(item.summary || ''),
  };
}

export function listInboxItems(filter = {}) {
  const salesClientId = String(filter.salesClientId || '').trim();
  const kind = String(filter.kind || '').trim();
  const status = String(filter.status || '').trim();
  return readStore().items.filter((item) => {
    if (salesClientId && item.salesClientId !== salesClientId) return false;
    if (kind && item.kind !== kind) return false;
    if (status && item.status !== status) return false;
    return true;
  });
}

export function appendInboxItem(item = {}) {
  const store = readStore();
  const row = {
    id: String(item.id || `inbox-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`),
    kind: String(item.kind || 'other'),
    mailbox: String(item.mailbox || ''),
    messageId: String(item.messageId || ''),
    salesClientId: String(item.salesClientId || ''),
    receivedAt: String(item.receivedAt || new Date().toISOString()),
    summary: String(item.summary || '').slice(0, 400),
    text: String(item.text || '').slice(0, 4000),
    subject: String(item.subject || '').slice(0, 200),
    from: String(item.from || '').slice(0, 200),
    fileName: String(item.fileName || ''),
    filePath: String(item.filePath || ''),
    status: String(item.status || 'unmatched'),
    notified: Boolean(item.notified),
    elements: Array.isArray(item.elements) ? item.elements : [],
    stagedFiles: Array.isArray(item.stagedFiles) ? item.stagedFiles : [],
    found: Array.isArray(item.found) ? item.found.map(String).slice(0, 40) : [],
    signedVerdict: String(item.signedVerdict || ''),
    signedScore: Number(item.signedScore) || 0,
    signedReasons: Array.isArray(item.signedReasons) ? item.signedReasons.map((row) => String(row)).slice(0, 12) : [],
    inboundBytes: Number(item.inboundBytes) || 0,
    originalBytes: Number(item.originalBytes) || 0,
    intent: String(item.intent || ''),
    reason: String(item.reason || '').slice(0, 200),
    stage: String(item.stage || ''),
    offeredSlots: Array.isArray(item.offeredSlots) ? item.offeredSlots.map(String).slice(0, 6) : [],
    // The offer left the working meeting standing (set to its time): a plain "nei takk" after it never voids it.
    keptMeetingAt: Number.isFinite(Date.parse(item.keptMeetingAt)) ? new Date(item.keptMeetingAt).toISOString() : '',
    // The words read the time as a weak booking ("Torsdag kl 12 lunsj"); a later calendar decline never books it.
    weakBooking: Boolean(item.weakBooking),
    // What the bot actually sent the client, so the rep reads the answer on the card.
    replyText: String(item.replyText || '').slice(0, 2000),
    repliedAt: String(item.repliedAt || ''),
    replyTo: String(item.replyTo || '').slice(0, 200),
    // What the words and the AI read, and the concrete future time the words named (a later decline of the
    // booked meeting books it when the mail went to a person), so a request is never lost.
    wordsRequest: String(item.wordsRequest || ''),
    aiRequest: String(item.aiRequest || ''),
    wordsDueAt: Number.isFinite(Date.parse(item.wordsDueAt)) ? new Date(item.wordsDueAt).toISOString() : '',
    wordsCandidates: Array.isArray(item.wordsCandidates) ? item.wordsCandidates.filter((iso) => Number.isFinite(Date.parse(iso))).map((iso) => new Date(iso).toISOString()).slice(0, 6) : [],
    // People the client asked us to add to the meeting (see guests.js): what happened to each.
    guestsRequested: Array.isArray(item.guestsRequested) ? item.guestsRequested.map(String).slice(0, 10) : [],
    guestsAdded: Array.isArray(item.guestsAdded) ? item.guestsAdded.map(String).slice(0, 10) : [],
    guestsAlready: Array.isArray(item.guestsAlready) ? item.guestsAlready.map(String).slice(0, 10) : [],
    guestsRejected: Array.isArray(item.guestsRejected) ? item.guestsRejected.map((row) => ({ email: String(row?.email || ''), reason: String(row?.reason || '') })).slice(0, 10) : [],
    guestsUnresolved: Array.isArray(item.guestsUnresolved) ? item.guestsUnresolved.map(String).slice(0, 5) : [],
  };
  store.items.push(row);
  writeStore(store);
  return row;
}

export function updateInboxItem(id, patch = {}) {
  const store = readStore();
  const index = store.items.findIndex((item) => item.id === id);
  if (index < 0) return null;
  store.items[index] = { ...store.items[index], ...patch, id: store.items[index].id };
  writeStore(store);
  return store.items[index];
}

export function pendingContractCount() {
  return readStore().items.filter((item) => item.kind === 'signed_contract' && item.salesClientId && item.status === 'pending').length;
}

/** Only an accepted contract with a saved file counts as signed; pending ones wait for a human. */
export function pickSignedContract(contracts = []) {
  return (Array.isArray(contracts) ? contracts : []).find((item) => (
    item?.fileName && item.status === 'accepted'
  )) || null;
}

const FILED_KINDS = new Set(['signed_contract', 'client_elements']);
const CARD_LOG_KINDS = new Set(['bounce', 'sales_declined', 'guest_declined']);

/** What the bot did (or chose not to do) with this client's mail, newest first. */
function presentActivity(items = []) {
  return items
    .filter((item) => !FILED_KINDS.has(item.kind) && !String(item.messageId || '').endsWith(':facts'))
    .slice(-ACTIVITY_LIMIT)
    .reverse()
    .map((item) => ({
      id: item.id,
      kind: item.kind,
      status: item.status,
      intent: item.intent || '',
      reason: item.reason || '',
      stage: item.stage || '',
      summary: item.summary,
      subject: item.subject,
      receivedAt: item.receivedAt,
      // The client's new words and the bot's answer, for the log on the sales card. Only the bot's own
      // decision on a client mail, a decline or a bounce goes in the log; filed internal mail does not.
      cardLog: String(item.messageId || '').endsWith(':write') || CARD_LOG_KINDS.has(item.kind),
      text: String(item.text || '').slice(0, 600),
      replyText: String(item.replyText || '').slice(0, 1200),
      repliedAt: item.repliedAt || '',
    }));
}

const BOUNCE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

/** The newest bounce for this card in the last 14 days: { address, receivedAt } or null. */
function presentBounce(items = [], nowMs = Date.now()) {
  const row = [...items].reverse().find((item) => item.kind === 'bounce' && nowMs - Date.parse(item.receivedAt) < BOUNCE_WINDOW_MS);
  return row ? { address: (row.found || [])[0] || '', receivedAt: row.receivedAt } : null;
}

function contractAcceptOn() {
  try {
    return getAutomationSettings().inbox?.contractAccept === true;
  } catch {
    return false;
  }
}

export function presentInboxForClient(salesClientId = '') {
  const id = String(salesClientId || '').trim();
  const items = id ? listInboxItems({ salesClientId: id }) : [];
  const contracts = items.filter((item) => item.kind === 'signed_contract');
  const staged = items.filter((item) => item.status === 'staged');
  const elements = items.filter((item) => item.kind === 'client_elements');
  const presented = contracts.map((item) => ({
    id: item.id,
    fileName: item.fileName,
    receivedAt: item.receivedAt,
    summary: item.summary,
    from: item.from,
    subject: item.subject,
    status: item.status,
    signedVerdict: item.signedVerdict || '',
    signedScore: item.signedScore || 0,
    signedReasons: item.signedReasons || [],
  }));
  const signed = pickSignedContract(presented);
  return {
    contractAccept: contractAcceptOn(),
    pendingContracts: contracts.filter((item) => item.status === 'pending').length,
    signed: signed
      ? {
        fileName: signed.fileName,
        receivedAt: signed.receivedAt,
        summary: signed.summary,
        status: signed.status,
        signedVerdict: signed.signedVerdict || '',
      }
      : null,
    contracts: presented,
    elements: elements.map((item) => ({
      id: item.id,
      receivedAt: item.receivedAt,
      summary: item.summary,
      from: item.from,
      subject: item.subject,
      status: item.status,
      buckets: (item.elements || []).map((row) => row.bucket).filter(Boolean),
    })),
    stagedElements: staged.length,
    unmatched: items.filter((item) => item.status === 'unmatched').length,
    needsHuman: items.filter((item) => (
      item.status === 'needs_human' && Date.now() - Date.parse(item.receivedAt) < NEEDS_HUMAN_WINDOW_MS
    )).length,
    activity: presentActivity(items),
    bounce: presentBounce(items),
  };
}
