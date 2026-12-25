import {
  PRESET_LABELS,
  clientMeetingAtIso,
  decorateNextActions,
  isSsuSalesProduct,
  osloWallClockToIso,
} from './sales-next-actions.js';
import {
  PLAYBOOK_STEP_LABELS,
  SALES_FOCUS_CATEGORIES,
  salesEntryNextDueMs,
  salesFocusEntries,
  salesMissedMeeting,
} from './sales-playbook.js';
import { cachedDateTimeFormat } from './date-format-cache.js';

// Ren utvelgelse av «neste opp» for selgersiden. Ingen I/O, ingen klokke, ingen env.
// Hver funksjon er skrevet for aldri å kaste: ugyldig input gir et tomt svar.

const DAY_MS = 24 * 60 * 60 * 1000;
const NEXT_UP_TIMEZONE = 'Europe/Oslo';
const UP_NEXT_COUNT = 3;
const RESURFACE_HOUR = 9;

/** De seks kategoriene på tavla. Tildel selger er ikke en kategori her. */
const BOARD_CATEGORIES = SALES_FOCUS_CATEGORIES.filter((category) => !category.adminOnly);
const CATEGORY_ORDER = new Map(BOARD_CATEGORIES.map((category, index) => [category.id, index]));
const CATEGORY_LABELS = new Map(BOARD_CATEGORIES.map((category) => [category.id, category.label]));
const ASSIGN_LABEL = SALES_FOCUS_CATEGORIES.find((category) => category.id === 'assign')?.label || 'Tildel selger';

function text(value) {
  return String(value ?? '').trim();
}

/** ms, ISO text or Date to epoch ms; null when it is not a real instant. */
function toMs(value) {
  if (value == null || value === '' || typeof value === 'boolean') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'string') {
    const raw = value.trim();
    // Uten sone i teksten gjelder Oslo-klokka, aldri vertens sone.
    const wall = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?)?$/.exec(raw);
    if (wall) {
      const iso = osloWallClockToIso(Number(wall[1]), Number(wall[2]), Number(wall[3]), Number(wall[4] || 0), Number(wall[5] || 0));
      const wallMs = Date.parse(iso);
      return Number.isFinite(wallMs) ? wallMs : null;
    }
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function emptyCounts() {
  const counts = {};
  for (const category of BOARD_CATEGORIES) counts[category.id] = 0;
  counts.pastDue = 0;
  return counts;
}

function emptyResult() {
  return { next: null, upNext: [], pastDue: [], counts: emptyCounts(), toAssign: [], entriesByClient: {} };
}

function offBoard(client) {
  return !client || typeof client !== 'object' || Array.isArray(client) || isSsuSalesProduct(client.product) || text(client.status) === 'not-sold';
}

function ownerKeys(repKey) {
  const list = Array.isArray(repKey) ? repKey : [repKey];
  const owners = new Set();
  for (const raw of list) {
    const key = text(raw).replace(/^sales:/, '');
    if (key) owners.add(`sales:${key}`);
  }
  return owners;
}

function osloYmd(ms) {
  const [year, month, day] = cachedDateTimeFormat('en-CA', {
    timeZone: NEXT_UP_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms)).split('-').map(Number);
  return { year, month, day };
}

/** 09:00 Europe/Oslo on the calendar day `dayOffset` days from the Oslo day of `ms`. */
function osloNineOnDay(ms, dayOffset) {
  const { year, month, day } = osloYmd(ms);
  const shifted = new Date(Date.UTC(year, month - 1, day + dayOffset));
  const iso = osloWallClockToIso(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, shifted.getUTCDate(), RESURFACE_HOUR, 0);
  return toMs(iso);
}

/**
 * Neste gang en handling som ikke er gjort skal dukke opp igjen: 09:00 Oslo hver dag etter fristen.
 * Første gang er første 09:00 etter fristen, deretter hver kalenderdag (en sommertidsdag har 23 eller 25 timer).
 * Gir første slike tidspunkt som er etter både fristen og `now`. Null ved ugyldig input.
 */
export function resurfaceAt(dueAt, now) {
  try {
    const dueMs = toMs(dueAt);
    const nowMs = toMs(now);
    if (dueMs == null || nowMs == null) return null;
    const baseMs = Math.max(dueMs, nowMs);
    const sameDay = osloNineOnDay(baseMs, 0);
    if (sameDay != null && sameDay > baseMs) return sameDay;
    return osloNineOnDay(baseMs, 1);
  } catch {
    return null;
  }
}

function actionLabelFor(client, entry) {
  const known = PLAYBOOK_STEP_LABELS[entry.stepId] || PRESET_LABELS[entry.stepId];
  if (known) return known;
  if (entry.focusRowId) {
    const row = decorateNextActions(client).find((action) => action.id === entry.focusRowId);
    if (text(row?.name)) return text(row.name);
  }
  return text(entry.stepId);
}

function isoOrEmpty(ms) {
  return ms == null || !Number.isFinite(ms) ? '' : new Date(ms).toISOString();
}

function toItem(record, nowMs) {
  const { client, entry, dueMs, overdue } = record;
  return {
    clientId: text(client.id),
    clientName: text(client.businessName),
    categoryId: entry.category,
    categoryLabel: CATEGORY_LABELS.get(entry.category) || '',
    actionKey: text(entry.focusRowId) || text(entry.stepId),
    actionLabel: actionLabelFor(client, entry),
    dueAt: isoOrEmpty(dueMs),
    overdueMs: overdue ? Math.max(0, nowMs - dueMs) : 0,
    state: overdue ? 'overdue' : text(entry.state),
  };
}

function compareStrings(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** Overdue first; inside each group the earliest due time first (so the longest overdue leads). */
function compareRecords(a, b) {
  if (a.overdue !== b.overdue) return a.overdue ? -1 : 1;
  if (a.dueMs !== b.dueMs) return a.dueMs - b.dueMs;
  const byClient = compareStrings(a.clientId, b.clientId);
  if (byClient) return byClient;
  const byCategory = (CATEGORY_ORDER.get(a.entry.category) ?? 99) - (CATEGORY_ORDER.get(b.entry.category) ?? 99);
  if (byCategory) return byCategory;
  return compareStrings(a.key, b.key);
}

function toAssignItem(client, entry) {
  return {
    clientId: text(client.id),
    clientName: text(client.businessName),
    categoryId: '',
    categoryLabel: ASSIGN_LABEL,
    actionKey: 'assign',
    actionLabel: ASSIGN_LABEL,
    dueAt: isoOrEmpty(Number.isFinite(entry.sortMs) ? entry.sortMs : null),
    overdueMs: 0,
    state: 'assign',
  };
}

/**
 * Den mest presserende åpne handlingen, de tre neste og alt som er forfalt.
 * `entriesByClient` har alle åpne handlinger per klient (ikke bare de fire øverste), i samme rekkefølge;
 * en klient som er synlig for denne selgeren, men ikke har noen åpne handlinger, har en tom liste.
 * Én gjennomgang over klientene: hver klient vurderes én gang. `entriesFor` kan byttes ut i tester.
 */
export function pickNextUp(clients, options) {
  const result = emptyResult();
  try {
    const { now, repKey, isAdmin = false, entriesFor = salesFocusEntries } = options && typeof options === 'object' ? options : {};
    const nowMs = toMs(now);
    if (nowMs == null || !Array.isArray(clients) || typeof entriesFor !== 'function') return result;
    const admin = isAdmin === true;
    const owners = ownerKeys(repKey);
    if (!admin && !owners.size) return result;

    const records = [];
    const assign = [];
    let overdueTotal = 0;

    for (const client of clients) {
      if (offBoard(client) || !text(client.id)) continue;
      if (!admin && !owners.has(text(client.ownerId))) continue;
      let entries;
      try {
        entries = entriesFor(client, nowMs, { isAdmin: admin });
      } catch {
        continue;
      }
      if (!Array.isArray(entries)) continue;
      result.entriesByClient[text(client.id)] = [];
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object') continue;
        if (entry.category === 'assign') {
          if (admin) assign.push({ client, entry, sortMs: Number.isFinite(entry.sortMs) ? entry.sortMs : Number.POSITIVE_INFINITY });
          continue;
        }
        if (!CATEGORY_ORDER.has(entry.category) || entry.state === 'done') continue;
        result.counts[entry.category] += 1;
        if (entry.state === 'waiting') continue;
        let dueMs = toMs(entry.dueAt);
        if (dueMs == null) dueMs = salesEntryNextDueMs(entry);
        if (dueMs == null || !Number.isFinite(dueMs)) continue;
        // Innenfor nådetiden (state «due») og ved «send nå» er handlingen ikke rød ennå.
        const overdue = dueMs < nowMs && entry.state !== 'due' && entry.state !== 'sendNow';
        if (overdue) overdueTotal += 1;
        records.push({
          client,
          entry,
          dueMs,
          overdue,
          clientId: text(client.id),
          key: text(entry.focusRowId) || text(entry.stepId),
        });
      }
    }

    records.sort(compareRecords);
    result.counts.pastDue = overdueTotal;
    if (records.length) {
      const items = records.map((record) => toItem(record, nowMs));
      result.next = items[0];
      result.upNext = items.slice(1, 1 + UP_NEXT_COUNT);
      result.pastDue = records.map((record, index) => (index > 0 && record.overdue ? items[index] : null)).filter(Boolean);
      for (const item of items) result.entriesByClient[item.clientId].push(item);
    }

    assign.sort((a, b) => (a.sortMs - b.sortMs) || compareStrings(text(a.client.id), text(b.client.id)));
    result.toAssign = assign.map(({ client, entry }) => toAssignItem(client, entry));
    return result;
  } catch {
    return emptyResult();
  }
}

/** Kort etikett for klientkortet ut fra utfallet; tom når det ikke er noe å si. */
export function outcomeLabel(client, now) {
  try {
    const nowMs = toMs(now);
    if (offBoard(client) || nowMs == null) return '';
    if (text(client.status) === 'secondary') return 'Sekundær';
    const missed = salesMissedMeeting(client, nowMs);
    if (!missed) return '';
    if (missed.kind === 'noShow') return 'Møtte ikke opp';
    if (missed.kind === 'auto') return 'Møtet ble ikke markert';
    if (missed.kind === 'skipped') {
      const callDueMs = toMs(missed.calledAt ? missed.recallDueAt : missed.callDueAt);
      const lateMs = callDueMs == null ? 0 : nowMs - callDueMs;
      if (lateMs <= 0) return 'Hoppet over';
      return `Hoppet over · ring forfalt ${Math.max(1, Math.floor(lateMs / DAY_MS))} d`;
    }
    return '';
  } catch {
    return '';
  }
}

/** Utfallsknappene som passer for klienten akkurat nå, i fast rekkefølge. */
export function availableOutcomes(client, now) {
  try {
    const nowMs = toMs(now);
    if (offBoard(client) || nowMs == null) return [];
    const outcomes = [{ key: 'notSold', label: 'Ikke solgt' }];
    if (text(client.status) !== 'secondary') outcomes.push({ key: 'secondary', label: 'Sekundær' });

    const progression = client.progression || {};
    const meetingMs = client.agreedTime ? toMs(clientMeetingAtIso(client)) : null;
    const passed = meetingMs != null && meetingMs <= nowMs;
    const held = Boolean(progression.meetingHeld || progression.offerSent);
    const missed = meetingMs != null && !held ? salesMissedMeeting(client, nowMs) : null;
    const marked = missed?.kind === 'noShow' || missed?.kind === 'skipped';
    const markable = meetingMs != null && !held && !marked;
    if (markable && passed) outcomes.push({ key: 'noShow', label: 'Ikke møtt' });
    // Skip needs a booked meeting that is neither held nor already marked.
    if (markable) outcomes.push({ key: 'skip', label: 'Skip' });
    return outcomes;
  } catch {
    return [];
  }
}
