// Admin card helpers for the developer / sales conversation and the iteration meeting.
// Pure: no I/O, no globals, and none of them throw on odd input. The thread reader only
// calls what it is given.

import { isSsuSalesProduct } from './sales-next-actions.js';

export const COMMS_PREVIEW_COUNT = 3;
const TEXT_MAX = 400;
const LABEL_MAX = 60;
const UNREAD_CAP = 99;

const ROLE_LABELS = {
  admin: 'Admin',
  developer: 'Utvikler',
  client: 'Kunde',
};

function cleanString(value, max = 0) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  return max > 0 && text.length > max ? `${text.slice(0, max).trimEnd()}…` : text;
}

function objectOrNull(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

// Numbers and numeric strings only; anything else (a Symbol, an object with its own
// valueOf) counts as zero, and the conversion cannot throw.
function safeCount(value) {
  try {
    if (typeof value !== 'number' && typeof value !== 'string') return 0;
    const n = Math.floor(Number(value));
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

/** Badge text for the Meldinger button: "0", "1 ulest", "5 uleste", "99+ uleste". */
export function unreadCountLabel(count) {
  const n = safeCount(count);
  if (n <= 0) return '0';
  if (n === 1) return '1 ulest';
  if (n > UNREAD_CAP) return `${UNREAD_CAP}+ uleste`;
  return `${n} uleste`;
}

/** True when the badge should be highlighted. */
export function hasUnread(count) {
  return safeCount(count) > 0;
}

/** The thread route answers 400 for SSU clients, so they get no message surfaces. */
export function hasMessageThread(client) {
  const source = objectOrNull(client);
  if (!source) return false;
  try {
    return !isSsuSalesProduct(typeof source.product === 'string' ? source.product : '');
  } catch {
    return false;
  }
}

/** The Iterasjonsmøte button shows once the client has a run or a site preview. */
export function showIterationMeeting(client) {
  const source = objectOrNull(client);
  if (!source) return false;
  const run = objectOrNull(source.makerRun);
  const imported = objectOrNull(source.websiteImport);
  return Boolean(
    cleanString(run?.runId)
    || cleanString(run?.previewUrl)
    || cleanString(imported?.previewUrl),
  );
}

/** Query values that open the Steg page on step 3 (Etter workshop). */
export function iterationStepsTarget(clientId) {
  const id = cleanString(typeof clientId === 'string' ? clientId : '');
  return id ? { steg: id, trinn: '3' } : null;
}

/**
 * Search params for the Steg page on step 3. Returns a new URLSearchParams with the
 * other params kept, or null when there is no client id.
 */
export function iterationSearchParams(current, clientId) {
  const target = iterationStepsTarget(clientId);
  if (!target) return null;
  let next;
  try {
    next = new URLSearchParams(current instanceof URLSearchParams || typeof current === 'string' ? current : undefined);
  } catch {
    next = new URLSearchParams();
  }
  next.set('steg', target.steg);
  next.set('trinn', target.trinn);
  return next;
}

export function roleLabel(role) {
  return ROLE_LABELS[cleanString(role).toLowerCase()] || 'Ukjent';
}

/** Who wrote it: the author label, else the role. */
export function senderLabel(message) {
  const source = objectOrNull(message);
  if (!source) return 'Ukjent';
  return cleanString(source.authorLabel, LABEL_MAX) || roleLabel(source.authorRole);
}

function validTime(value) {
  if (typeof value !== 'string' || !value) return '';
  return Number.isFinite(new Date(value).getTime()) ? value : '';
}

/**
 * The newest `limit` thread messages for the iteration meeting, oldest first so the
 * newest is last. Messages with neither text nor a file are dropped.
 */
export function lastThreadMessages(messages, limit = COMMS_PREVIEW_COUNT) {
  if (!Array.isArray(messages)) return [];
  const max = typeof limit === 'number' ? Math.max(0, Math.floor(limit) || 0) : 0;
  if (!max) return [];
  const rows = [];
  messages.forEach((entry, index) => {
    const message = objectOrNull(entry);
    if (!message) return;
    const text = cleanString(message.text, TEXT_MAX);
    const fileCount = Array.isArray(message.files) ? message.files.length : 0;
    if (!text && !fileCount) return;
    const at = validTime(message.at);
    const id = cleanString(message.id) || `m${index}`;
    const authorLabel = cleanString(message.authorLabel, LABEL_MAX);
    rows.push({
      id,
      sender: authorLabel || roleLabel(message.authorRole),
      role: authorLabel && ROLE_LABELS[cleanString(message.authorRole).toLowerCase()]
        ? roleLabel(message.authorRole)
        : '',
      text,
      at,
      fileCount,
      order: at ? new Date(at).getTime() : 0,
      index,
    });
  });
  // Messages with a valid time are ordered by it and put back into the slots that valid
  // times held; the others keep their place in the input order.
  const slots = [];
  rows.forEach((row, position) => {
    if (row.at) slots.push(position);
  });
  const timed = slots
    .map((position) => rows[position])
    .sort((a, b) => (a.order === b.order ? a.index - b.index : a.order - b.order));
  slots.forEach((position, i) => {
    rows[position] = timed[i];
  });
  return rows.slice(-max).map(({ order, index, ...row }) => row);
}

// ---- thread reading ----

const STOP_STATUSES = [400, 401, 403, 404];
export const THREAD_REFRESH_MS = 30_000;

/** An error the thread route will answer the same way again: stop asking. */
export function isFinalThreadStatus(status) {
  return STOP_STATUSES.includes(Number(status));
}

/**
 * Whether a thread read is allowed now. `enabled` must be true, which only happens after
 * the person asked for the messages (reading a thread as admin marks it read).
 */
export function shouldFetchThread(input) {
  const { salesClientId, enabled = false, visible = true, blocked = false } = objectOrNull(input) || {};
  const id = typeof salesClientId === 'string' ? salesClientId.trim() : '';
  return Boolean(id) && enabled === true && visible !== false && blocked !== true;
}

/**
 * Reads one thread. Nothing is read until start(); after that it reads once, then on a
 * timer while the page is visible, and it stops for good after a final error status.
 * Everything it touches is passed in.
 */
export function createThreadReader({
  salesClientId,
  fetchThread,
  onChange = (_state) => {},
  onLoaded = () => {},
  isVisible = () => true,
  setTimer,
  clearTimer,
  intervalMs = THREAD_REFRESH_MS,
}) {
  let state = { messages: [], loading: false, error: '', blocked: false };
  let timer = null;
  let active = false;
  let loadedOnce = false;

  function update(patch) {
    state = { ...state, ...patch };
    onChange(state);
  }

  async function read(first) {
    if (first) update({ loading: true });
    try {
      const next = await fetchThread(salesClientId);
      if (!active) return;
      update({ messages: Array.isArray(next?.messages) ? next.messages : [], error: '' });
      if (!loadedOnce) {
        loadedOnce = true;
        onLoaded();
      }
    } catch (err) {
      if (!active) return;
      if (isFinalThreadStatus(err?.status)) {
        update({ blocked: true, loading: false, error: err instanceof Error ? err.message : 'Kunne ikke laste meldingene.' });
        stop();
      } else if (first) {
        update({ error: err instanceof Error ? err.message : 'Kunne ikke laste meldingene.' });
      }
    } finally {
      if (active && first) update({ loading: false });
    }
  }

  function tick() {
    if (!shouldFetchThread({ salesClientId, enabled: active, visible: isVisible(), blocked: state.blocked })) return;
    void read(false);
  }

  function stop() {
    active = false;
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  }

  function start() {
    if (active) return;
    if (!shouldFetchThread({ salesClientId, enabled: true, visible: true, blocked: false })) return;
    active = true;
    void read(true);
    timer = setTimer(tick, intervalMs);
  }

  return { start, stop, getState: () => state };
}

/**
 * The request list with one client's unread count set to zero (opening the thread marks
 * it read on the server). Returns the same object when there is nothing to clear.
 */
export function clearThreadUnread(threads, clientId) {
  const map = objectOrNull(threads);
  if (!map || typeof clientId !== 'string') return threads;
  const row = objectOrNull(map[clientId]);
  if (!row || !hasUnread(row.unreadForAdmin)) return threads;
  return { ...map, [clientId]: { ...row, unreadForAdmin: 0 } };
}

/**
 * What a thread hook shows: nothing while it is disabled, and nothing from another
 * client's earlier read. `loading` is true while an enabled read has not answered yet.
 */
export function visibleThreadState(state, options) {
  const { salesClientId, enabled = false } = objectOrNull(options) || {};
  const empty = { messages: [], loading: false, error: '' };
  if (enabled !== true || typeof salesClientId !== 'string' || !salesClientId) return empty;
  const source = objectOrNull(state);
  if (!source || source.key !== salesClientId) return { ...empty, loading: true };
  return {
    messages: Array.isArray(source.messages) ? source.messages : [],
    loading: source.loading === true,
    error: typeof source.error === 'string' ? source.error : '',
  };
}
