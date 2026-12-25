// Admin card helpers for the developer / sales conversation and the iteration meeting.
// Pure: no I/O, no globals, and none of them throw on odd input.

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

/** Badge text for the Meldinger button: "0", "1 ulest", "5 uleste", "99+ uleste". */
export function unreadCountLabel(count) {
  const n = Math.floor(Number(count));
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n === 1) return '1 ulest';
  if (n > UNREAD_CAP) return `${UNREAD_CAP}+ uleste`;
  return `${n} uleste`;
}

/** True when the badge should be highlighted. */
export function hasUnread(count) {
  const n = Math.floor(Number(count));
  return Number.isFinite(n) && n > 0;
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
  const max = Math.max(0, Math.floor(Number(limit)) || 0);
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
      order: at ? new Date(at).getTime() : Number.NEGATIVE_INFINITY,
      index,
    });
  });
  rows.sort((a, b) => (a.order === b.order ? a.index - b.index : a.order - b.order));
  return rows.slice(-max).map(({ order, index, ...row }) => row);
}
