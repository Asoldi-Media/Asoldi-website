// Build progress for the developer card, projected from a run record.
//
// The run record can carry sales contact fields and other client data. This
// helper copies only a fixed set of fields, built one by one (never a spread of
// the input): status per step, an update time, a short error text and a safe
// preview path. Pure: no I/O, no globals, and it never throws on odd input.

import { pipelineStatusFromMakerRun } from './developer-card.js';

export const DEV_PROGRESS_STEPS = [
  { key: '1', label: 'Mal' },
  { key: '1.5', label: 'Analyse' },
  { key: '2', label: 'Tekst og design' },
  { key: 'cms', label: 'CMS' },
  { key: '3', label: 'SEO' },
];

export const DEV_PROGRESS_STATUSES = ['idle', 'running', 'ready', 'partial', 'failed', 'stale'];

// Client-facing text: free-text errors can carry names or addresses, so only this
// sentence (plus a short upper-case code, when the record has one) is ever shown.
export const DEV_PROGRESS_GENERIC_ERROR = 'Steget feilet. Se loggen i Maker.';
// A code has an underscore or a digit in it, so a single upper-case word (a surname) is not one.
const ERROR_CODE_PATTERN = /^(?=[A-Z0-9_]*[_0-9])[A-Z][A-Z0-9]*(?:_[A-Z0-9]+){0,5}$/;
const ERROR_CODE_MAX = 40;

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
  return Object.hasOwn(STATUS_SYNONYMS, token) ? STATUS_SYNONYMS[token] : 'idle';
}

function errorCodeOf(raw) {
  const candidates = plain(raw)
    ? [safeGet(raw, 'errorCode'), safeGet(raw, 'code'), safeGet(raw, 'error'), safeGet(raw, 'message')]
    : [raw];
  for (const candidate of candidates) {
    const text = clean(candidate);
    if (text && text.length <= ERROR_CODE_MAX && ERROR_CODE_PATTERN.test(text)) return text;
  }
  return '';
}

/**
 * The generic failure text, with a known-safe error code appended when the record has one.
 * The raw sentence is never passed on: it may name a person or an address.
 */
export function trimDevProgressError(raw) {
  const code = errorCodeOf(raw);
  return code ? `${DEV_PROGRESS_GENERIC_ERROR} (${code})` : DEV_PROGRESS_GENERIC_ERROR;
}

function isoOrEmpty(raw) {
  const text = clean(raw);
  if (!text) return '';
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}

/** A site-relative path only: no query string, no hash. A full URL keeps just its path; anything with dot segments is dropped. */
export function safeDevPreviewPath(raw) {
  let text = clean(raw);
  if (!text) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    try {
      const parsed = new URL(text);
      text = parsed.pathname;
    } catch {
      return '';
    }
  }
  text = text.split(/[?#]/)[0];
  if (!text.startsWith('/') || text.startsWith('//')) return '';
  if (/[\s\\<>"']/.test(text)) return '';
  if (text.split('/').some((part) => part === '..')) return '';
  return text.length > 300 ? '' : text;
}

function stepNode(run, key) {
  const steps = safeGet(run, 'steps');
  const node = plain(steps) ? safeGet(steps, key) : undefined;
  if (key === 'cms' && (node === undefined || node === null || node === '')) return safeGet(run, 'cms');
  return node;
}

// What the run record implies without a node for the step: the furthest-ready marker
// (latestReadyStep) and the step-two substeps. Reuses the card's own pipeline reading.
function impliedFlags(run) {
  try {
    const full = pipelineStatusFromMakerRun(run);
    const byMarker = pipelineStatusFromMakerRun({ latestReadyStep: safeGet(run, 'latestReadyStep') });
    return { full, byMarker };
  } catch {
    return { full: {}, byMarker: {} };
  }
}

function stepStatuses(run) {
  const { full, byMarker } = impliedFlags(run);
  const implied = {
    '1': full.step1Ready ? 'ready' : 'idle',
    '1.5': full.step15Ready ? 'ready' : 'idle',
    '2': byMarker.step2Ready ? 'ready' : full.step2Ready ? 'partial' : 'idle',
    '3': full.seoReady ? 'ready' : 'idle',
    cms: full.cmsReady ? 'ready' : 'idle',
  };
  return DEV_PROGRESS_STEPS.map((step) => {
    const node = stepNode(run, step.key);
    const status = mapDevProgressStatus(node);
    return { step, node, status: status === 'idle' ? implied[step.key] || 'idle' : status };
  });
}

function runTime(run) {
  return isoOrEmpty(safeGet(run, 'statusUpdatedAt')) || isoOrEmpty(safeGet(run, 'updatedAt'));
}

function runPreviewPath(run) {
  const custom = safeGet(run, 'customSite');
  return safeDevPreviewPath(safeGet(run, 'previewPath'))
    || safeDevPreviewPath(safeGet(run, 'previewUrl'))
    || (plain(custom) ? safeDevPreviewPath(safeGet(custom, 'previewPath')) : '');
}

/**
 * Per-step status from a run record. A step with no node of its own counts as ready when the
 * record's latestReadyStep (or the step-two substeps) says so. stored is an optional second record
 * (the saved one next to a live one): a ready or partial step there is kept when the live record
 * says idle, like the card's own pipeline merge.
 */
export function devProgressView(run, stored = null) {
  const empty = {
    steps: DEV_PROGRESS_STEPS.map((step) => ({ key: step.key, status: 'idle', updatedAt: '', error: '' })),
    updatedAt: '',
    previewPath: '',
  };
  try {
    const primary = plain(run) ? run : null;
    const backup = plain(stored) ? stored : null;
    if (!primary && !backup) return empty;
    const main = primary ? stepStatuses(primary) : null;
    const back = backup ? stepStatuses(backup) : null;
    const steps = DEV_PROGRESS_STEPS.map((step, index) => {
      let entry = main ? main[index] : back[index];
      if (main && back && entry.status === 'idle' && (back[index].status === 'ready' || back[index].status === 'partial')) {
        entry = back[index];
      }
      const node = entry.node;
      const updatedAt = plain(node)
        ? isoOrEmpty(safeGet(node, 'updatedAt') || safeGet(node, 'finishedAt') || safeGet(node, 'completedAt'))
        : '';
      const error = entry.status === 'failed' ? trimDevProgressError(node) : '';
      return { key: step.key, status: entry.status, updatedAt, error };
    });
    let updatedAt = (primary && runTime(primary)) || (backup && runTime(backup)) || '';
    if (!updatedAt) {
      updatedAt = steps.map((step) => step.updatedAt).filter(Boolean).sort().pop() || '';
    }
    const previewPath = (primary && runPreviewPath(primary)) || (backup && runPreviewPath(backup)) || '';
    return { steps, updatedAt, previewPath };
  } catch {
    return empty;
  }
}

export function devProgressStepLabel(key) {
  return DEV_PROGRESS_STEPS.find((step) => step.key === key)?.label || '';
}

// The numbers the rest of the card uses: Steg 3 CMS and Steg 5 SEO (the SEO record key is still 3).
const DISPLAY_LABELS = {
  '1': 'Steg 1 Mal',
  '1.5': 'Steg 1.5 Analyse',
  '2': 'Steg 2 Tekst og design',
  '3': 'Steg 5 SEO',
  cms: 'Steg 3 CMS',
};

/** One label per step, used by the header line and the progress block alike. */
export function devProgressDisplayLabel(key) {
  return Object.hasOwn(DISPLAY_LABELS, key) ? DISPLAY_LABELS[key] : `Steg ${key}`;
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
  const label = (step) => devProgressDisplayLabel(step.key);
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

/**
 * Where the card shows the request thread, so it is never mounted twice in one layout.
 * Development-list cards keep it mounted; the focus layout shows it in the notes feed, so the
 * card's button scrolls there; any other card has a button that opens it.
 * @param {{ isFocus?: boolean, isDevelopmentList?: boolean, threadOpen?: boolean }} [input]
 * @returns {{ mountInCard: boolean, showButton: boolean, buttonAction: 'none' | 'scroll' | 'toggle', feedShowsThread: boolean }}
 */
export function devThreadPlacement({ isFocus = false, isDevelopmentList = false, threadOpen = false } = {}) {
  if (isFocus) return { mountInCard: false, showButton: true, buttonAction: 'scroll', feedShowsThread: true };
  if (isDevelopmentList) return { mountInCard: true, showButton: false, buttonAction: 'none', feedShowsThread: false };
  return { mountInCard: Boolean(threadOpen), showButton: true, buttonAction: 'toggle', feedShowsThread: false };
}
