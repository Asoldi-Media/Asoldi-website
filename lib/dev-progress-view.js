// Build progress for the developer card, projected from a run record.
//
// The run record can carry sales contact fields and other client data. This
// helper copies only a fixed set of fields, built one by one (never a spread of
// the input): status per step, an update time, a short error text and a safe
// preview path. Pure: no I/O, no globals, and it never throws on odd input.

export const DEV_PROGRESS_STEPS = [
  { key: '1', label: 'Mal' },
  { key: '1.5', label: 'Analyse' },
  { key: '2', label: 'Tekst og design' },
  { key: '3', label: 'SEO' },
  { key: 'cms', label: 'CMS' },
];

export const DEV_PROGRESS_STATUSES = ['idle', 'running', 'ready', 'partial', 'failed', 'stale'];

const ERROR_MAX = 160;

const STATUS_SYNONYMS = {
  ready: 'ready',
  done: 'ready',
  complete: 'ready',
  completed: 'ready',
  success: 'ready',
  ok: 'ready',
  running: 'running',
  active: 'running',
  queued: 'running',
  in_progress: 'running',
  'in-progress': 'running',
  inprogress: 'running',
  partial: 'partial',
  failed: 'failed',
  fail: 'failed',
  error: 'failed',
  errored: 'failed',
  stale: 'stale',
  outdated: 'stale',
  invalidated: 'stale',
};

function safeGet(source, key) {
  try {
    return source ? source[key] : undefined;
  } catch {
    return undefined;
  }
}

function plain(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function clean(value) {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

export function mapDevProgressStatus(raw) {
  const token = clean(plain(raw) ? safeGet(raw, 'status') : raw).toLowerCase();
  return STATUS_SYNONYMS[token] || 'idle';
}

/** One short line, with anything that looks like an e-mail address or a phone number hidden. */
export function trimDevProgressError(raw) {
  let text = '';
  if (typeof raw === 'string') text = raw;
  else if (plain(raw)) text = clean(safeGet(raw, 'message')) || clean(safeGet(raw, 'error'));
  text = text
    .replace(/\s+/g, ' ')
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '[skjult]')
    .replace(/\+?\d[\d\s().-]{5,}\d/g, '[skjult]')
    .trim();
  if (text.length > ERROR_MAX) text = `${text.slice(0, ERROR_MAX - 1).trimEnd()}…`;
  return text;
}

function isoOrEmpty(raw) {
  const text = clean(raw);
  if (!text) return '';
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}

/** A site-relative path only. A full URL keeps just its path; anything with dot segments is dropped. */
export function safeDevPreviewPath(raw) {
  let text = clean(raw);
  if (!text) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    try {
      const parsed = new URL(text);
      text = `${parsed.pathname}${parsed.search}`;
    } catch {
      return '';
    }
  }
  if (!text.startsWith('/') || text.startsWith('//')) return '';
  if (/[\s\\<>"']/.test(text)) return '';
  if (text.split(/[/?#]/).some((part) => part === '..')) return '';
  return text.length > 300 ? '' : text;
}

function stepNode(run, key) {
  const steps = safeGet(run, 'steps');
  const node = plain(steps) ? safeGet(steps, key) : undefined;
  if (key === 'cms' && (node === undefined || node === null || node === '')) return safeGet(run, 'cms');
  return node;
}

export function devProgressView(run) {
  const empty = {
    steps: DEV_PROGRESS_STEPS.map((step) => ({ key: step.key, status: 'idle', updatedAt: '', error: '' })),
    updatedAt: '',
    previewPath: '',
  };
  try {
    if (!plain(run)) return empty;
    const steps = DEV_PROGRESS_STEPS.map((step) => {
      const node = stepNode(run, step.key);
      const status = mapDevProgressStatus(node);
      const updatedAt = plain(node)
        ? isoOrEmpty(safeGet(node, 'updatedAt') || safeGet(node, 'finishedAt') || safeGet(node, 'completedAt'))
        : '';
      const error = status === 'failed' && plain(node)
        ? trimDevProgressError(safeGet(node, 'error') ?? safeGet(node, 'message'))
        : '';
      return { key: step.key, status, updatedAt, error };
    });
    let updatedAt = isoOrEmpty(safeGet(run, 'statusUpdatedAt')) || isoOrEmpty(safeGet(run, 'updatedAt'));
    if (!updatedAt) {
      updatedAt = steps.map((step) => step.updatedAt).filter(Boolean).sort().pop() || '';
    }
    const custom = safeGet(run, 'customSite');
    const previewPath = safeDevPreviewPath(safeGet(run, 'previewPath'))
      || safeDevPreviewPath(safeGet(run, 'previewUrl'))
      || (plain(custom) ? safeDevPreviewPath(safeGet(custom, 'previewPath')) : '');
    return { steps, updatedAt, previewPath };
  } catch {
    return empty;
  }
}

export function devProgressStepLabel(key) {
  return DEV_PROGRESS_STEPS.find((step) => step.key === key)?.label || '';
}

const STATUS_LABELS = {
  idle: 'Ikke startet',
  running: 'Kjører',
  ready: 'Klar',
  partial: 'Delvis klar',
  failed: 'Feilet',
  stale: 'Utdatert',
};

export function devProgressStatusLabel(status) {
  return STATUS_LABELS[status] || STATUS_LABELS.idle;
}

/**
 * Category label and the one next-action line for the card header.
 * view comes from devProgressView; hasRun says whether a Maker run is linked.
 * @param {{ view?: { steps?: { key: string, status: string }[] }, workshopHeld?: boolean, hasRun?: boolean, unread?: number }} [input]
 */
export function devProgressHeadline({ view, workshopHeld = false, hasRun = false, unread = 0 } = {}) {
  const steps = Array.isArray(view?.steps) ? view.steps : [];
  const label = (step) => `Steg ${step.key} ${devProgressStepLabel(step.key)}`.trim();
  const failed = steps.find((step) => step.status === 'failed');
  const running = steps.find((step) => step.status === 'running');
  const stale = steps.find((step) => step.status === 'stale');
  const partial = steps.find((step) => step.status === 'partial');
  const next = steps.find((step) => step.status === 'idle');
  const unreadCount = Number.isFinite(Number(unread)) ? Math.max(0, Math.floor(Number(unread))) : 0;
  const unreadNote = unreadCount > 0 ? ` · ${unreadCount} ulest${unreadCount === 1 ? '' : 'e'} melding${unreadCount === 1 ? '' : 'er'}` : '';

  if (!workshopHeld) {
    return { category: 'Venter på workshop', action: `Workshop er ikke holdt ennå${unreadNote}`, tone: 'wait' };
  }
  if (!hasRun) {
    return { category: 'Klar for utvikling', action: `Opprett en Maker-kjøring${unreadNote}`, tone: 'todo' };
  }
  if (failed) {
    return { category: label(failed), action: `${label(failed)} feilet. Se feilen og kjør på nytt${unreadNote}`, tone: 'error' };
  }
  if (running) {
    return { category: label(running), action: `${label(running)} kjører nå${unreadNote}`, tone: 'busy' };
  }
  if (stale) {
    return { category: label(stale), action: `${label(stale)} er utdatert. Kjør på nytt${unreadNote}`, tone: 'todo' };
  }
  if (partial) {
    return { category: label(partial), action: `${label(partial)} er delvis klar. Fullfør steget${unreadNote}`, tone: 'todo' };
  }
  if (next) {
    return { category: label(next), action: `Neste: ${label(next)}${unreadNote}`, tone: 'todo' };
  }
  return { category: 'Alle steg klare', action: `Alle steg er klare. Gjør sluttsjekk${unreadNote}`, tone: 'done' };
}
