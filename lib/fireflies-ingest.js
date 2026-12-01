/**
 * The Fireflies pull ingest, one tick a minute from server.js (scheduleFirefliesTranscriptIngest).
 *
 *   list     the newest transcripts every tick (the cheap fast path), plus a paged scan through
 *            a date window (fromDate = last good scan minus a day, 14 days on the first run)
 *            every 10 minutes, or at once when the fast page holds nothing the hub knows, so an
 *            outage longer than one page is caught up;
 *   hydrate  full transcript(id) fetches for rows that are not final and for ids on client
 *            cards with no stored copy, longest-waiting first; final copies are only relinked
 *            when a card shows less than the store;
 *   then the server's own steps (meet-link backfill, relink, follow-up e-mail and media, the
 *   missing-recording watchdog).
 *
 * Every step and every id runs in its own try/catch. "Try later" errors (rate limit, budget
 * reserve, timeout, network, safe mode) stop the step for this tick and never count against a
 * meeting. firefliesIngestStatus() reports the health; the owner gets one e-mail when the pull
 * keeps failing or has not succeeded for 30 minutes, or when the catch-up scan or the
 * missing-recording lookups have failed for an hour while the fast page still works. The
 * live-join health alert (lib/fireflies-live-alerts.js) keeps its 12-hour stamp here the same way.
 */
import { SafeModeBlockedError, safeModeAllows } from './safe-mode.js';
import { firefliesRateLimitStatus, isTransientFirefliesError } from './fireflies-graphql.js';
import { firefliesStoreHealth, readFirefliesStore, updateFirefliesStore } from './fireflies-store.js';
import {
  buildFirefliesListRecord,
  buildFirefliesMeetingRecord,
  fetchFirefliesTranscript,
  fetchRecentFirefliesTranscripts,
  firefliesFetchDue,
  firefliesFetchDueSince,
  listStoredFirefliesMeetings,
  noteFirefliesFetchFailure,
  resolveFirefliesApiKey,
  storeFetchedFirefliesMeeting,
  storedMeetingHasTalk,
  storedMeetingIsFinal,
  storedMeetingsNeedingHydration,
  upsertListedFirefliesMeetings,
} from './fireflies-webhook.js';
import { erasedFirefliesMeetingIds } from './fireflies-erased.js';

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;

export const INGEST_FAST_LIMIT = 20;
export const INGEST_PAGE_LIMIT = 50;
export const INGEST_SCAN_EVERY_MS = 10 * MINUTE_MS;
const INGEST_MAX_PAGES = 20;
const FIRST_SCAN_DAYS = 14;
const SCAN_OVERLAP_MS = DAY_MS;
// The last good list call is written to disk at most this often, so a restart keeps it.
const PERSIST_OK_EVERY_MS = 5 * MINUTE_MS;
export const INGEST_ALERT_AFTER_FAILURES = 10;
export const INGEST_ALERT_STALE_MS = 30 * MINUTE_MS;
export const INGEST_ALERT_EVERY_MS = 12 * 60 * MINUTE_MS;
/** The catch-up scan or the missing-recording lookups failing this long (while the fast page works) also alerts. */
export const INGEST_ALERT_PART_FAILING_MS = 60 * MINUTE_MS;
const DEFAULT_ALERT_EMAIL = 'damian@asoldi.com';

function text(value) {
  return String(value ?? '').trim();
}

function iso(ms) {
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : '';
}

function errorText(error) {
  return text(error?.message || error) || 'unknown error';
}

/** "Try later": the budget, the network or safe mode said no. Never a fact about the meeting. */
export function isTryLaterError(error) {
  return isTransientFirefliesError(error)
    || error instanceof SafeModeBlockedError
    || error?.code === 'ESAFEMODE'
    || error?.code === 'no-api-key';
}

export function readFirefliesIngestState() {
  return { ...readFirefliesStore('ingest') };
}

/** False when the write failed (full disk): callers keep what they need in memory as well. */
/**
 * Claim an owner alert's 12-hour stamp (`field` in the ingest state, `memory` in health) before the send. The
 * check and the write happen under the store's lock, so of two hub processes on one data dir only one sends;
 * the stamp is kept in memory too, so a disk that refuses the write does not turn it into one e-mail a minute.
 * `everyMs: Infinity` makes it once until the stamp is cleared (an alert sent once per state change).
 * True when the caller may send now.
 */
function claimOwnerAlertStamp(field, memory, nowMs, { everyMs = INGEST_ALERT_EVERY_MS } = {}) {
  const recent = (ms) => Number.isFinite(ms) && ms > 0 && nowMs - ms < everyMs;
  if (recent(health[memory])) return false;
  let claimed = false;
  try {
    updateFirefliesStore('ingest', (state) => {
      if (recent(Date.parse(state[field] || ''))) return false;
      state[field] = iso(nowMs);
      claimed = true;
      return true;
    }, { backups: false, nowMs, rebuildUnreadable: true });
    health.stateError = '';
  } catch (error) {
    health.stateError = errorText(error).slice(0, 300);
    console.warn(`[fireflies] ingest state not saved: ${health.stateError}`);
    // Not on disk: this process still sends it, once per 12 hours (or once per state change).
    claimed = true;
  }
  if (claimed) health[memory] = nowMs;
  return claimed;
}

function writeIngestState(patch, nowMs) {
  try {
    // Derived state: an unreadable file starts over (a 14-day scan) instead of blocking every write.
    updateFirefliesStore('ingest', (state) => {
      let changed = false;
      for (const [key, value] of Object.entries(patch)) {
        if (state[key] !== value) {
          state[key] = value;
          changed = true;
        }
      }
      return changed;
    }, { backups: false, nowMs, rebuildUnreadable: true });
    health.stateError = '';
    return true;
  } catch (error) {
    health.stateError = errorText(error).slice(0, 300);
    console.warn(`[fireflies] ingest state not saved: ${health.stateError}`);
    return false;
  }
}

/** Where the paged scan starts: a day before the last good scan, or 14 days back on the first run. */
export function firefliesScanFromMs(state = {}, nowMs = Date.now()) {
  const ok = Date.parse(state?.lastIngestOkAt || '');
  return Number.isFinite(ok) ? ok - SCAN_OVERLAP_MS : nowMs - FIRST_SCAN_DAYS * DAY_MS;
}

function collect(results, into) {
  for (const row of results) {
    if (row.isNew) into.newIds.push(row.id);
    else if (row.changed) into.changedIds.push(row.id);
    if (row.queued) into.queuedIds.push(row.id);
  }
}

/**
 * Page through transcripts(fromDate, limit 50, skip) until a page holds only known, unchanged
 * ids (everything older was seen before), a short page, or INGEST_MAX_PAGES.
 */
export async function scanFirefliesTranscripts({
  apiKey,
  fromMs,
  listTranscripts = fetchRecentFirefliesTranscripts,
  nowMs = Date.now(),
  pageLimit = INGEST_PAGE_LIMIT,
  maxPages = INGEST_MAX_PAGES,
} = {}) {
  const summary = { pages: 0, rows: 0, newIds: [], changedIds: [], queuedIds: [], complete: false };
  for (let skip = 0; summary.pages < maxPages; skip += pageLimit) {
    const rows = await listTranscripts({ apiKey, limit: pageLimit, skip, fromDate: fromMs });
    summary.pages += 1;
    summary.rows += rows.length;
    const results = upsertListedFirefliesMeetings(rows.map(buildFirefliesListRecord), { nowMs });
    collect(results, summary);
    if (rows.length < pageLimit || results.every((row) => !row.isNew && !row.changed)) {
      summary.complete = true;
      break;
    }
  }
  return summary;
}

/**
 * The list step: the fast page every tick, and the paged scan when it is due. Throws when the
 * fast page fails (the tick counts that for health); a failing scan logs, waits ten minutes and
 * says so in the result (scanError, scanTryLater) so the tick can tell a scan that keeps failing.
 */
export async function ingestFirefliesTranscriptList({
  apiKey,
  listTranscripts = fetchRecentFirefliesTranscripts,
  nowMs = Date.now(),
  fastLimit = INGEST_FAST_LIMIT,
  scanEveryMs = INGEST_SCAN_EVERY_MS,
  log = console,
} = {}) {
  if (!text(apiKey)) return { skipped: 'no-api-key' };
  const rows = await listTranscripts({ apiKey, limit: fastLimit });
  const results = upsertListedFirefliesMeetings(rows.map(buildFirefliesListRecord), { nowMs });
  const summary = { listed: rows.length, newIds: [], changedIds: [], queuedIds: [], scan: null };
  collect(results, summary);

  const state = readFirefliesIngestState();
  const lastTry = Math.max(Date.parse(state.lastScanAt || '') || 0, Date.parse(state.lastScanAttemptAt || '') || 0);
  // A full fast page with nothing known on it: more may be waiting beyond it.
  const gap = rows.length >= fastLimit && results.length > 0 && results.every((row) => row.isNew || row.changed);
  if (gap || !lastTry || nowMs - lastTry >= scanEveryMs) {
    const fromMs = firefliesScanFromMs(state, nowMs);
    try {
      summary.scan = await scanFirefliesTranscripts({ apiKey, fromMs, listTranscripts, nowMs });
      if (!summary.scan.complete) log.warn?.(`[fireflies] recent-transcripts scan stopped after ${summary.scan.pages} pages from=${iso(fromMs)}`);
      writeIngestState({ lastScanAt: iso(nowMs), lastScanAttemptAt: iso(nowMs), lastIngestOkAt: iso(nowMs), lastScanFrom: iso(fromMs) }, nowMs);
    } catch (error) {
      writeIngestState({ lastScanAttemptAt: iso(nowMs) }, nowMs);
      summary.scanError = errorText(error).slice(0, 300);
      summary.scanTryLater = isTryLaterError(error);
      log.warn?.(`[fireflies] recent-transcripts scan from=${iso(fromMs)} ${summary.scanError}`);
    }
  }
  return summary;
}

/** The client card shows less than the stored copy (no transcript, an older summary, no action items). */
export function clientMeetingRefIsStale(ref = {}, stored = {}) {
  if (!stored || !storedMeetingHasTalk(stored)) return false;
  if (!ref?.hasTranscript && text(stored.transcript)) return true;
  // As the card keeps it: cut at 2000 characters, then trimmed (data/sales.js normalizeMeetings).
  const summary = text(text(stored.summary).slice(0, 2000));
  if (summary && text(ref?.summary) !== summary) return true;
  const items = Array.isArray(stored.actionItems) ? stored.actionItems.length : 0;
  return Boolean(items && !(Array.isArray(ref?.actionItems) && ref.actionItems.length));
}

function isPlaceholderId(id = '') {
  return text(id).toLowerCase().startsWith('live:');
}

/**
 * What this tick fetches and relinks.
 *   fetch:  at most `max` ids, longest-waiting first: stored rows that are not final (or have a
 *           queued fetch), and ids on client cards with no stored copy;
 *   relink: client rows whose stored copy is final and has more than the card shows.
 * clientRows: [{ clientId, row }] with row a client.meetings entry. Placeholders are skipped.
 */
export function planFirefliesHydration({
  storedRows = [],
  clientRows = [],
  readStored = () => null,
  nowMs = Date.now(),
  max = 8,
  maxRelinks = 10,
} = {}) {
  const due = new Map();
  for (const row of storedMeetingsNeedingHydration(storedRows, { nowMs })) {
    due.set(text(row.meetingId), firefliesFetchDueSince(row));
  }
  const relink = [];
  const seen = new Set();
  for (const entry of Array.isArray(clientRows) ? clientRows : []) {
    const id = text(entry?.row?.meetingId);
    const clientId = text(entry?.clientId);
    if (!id || !clientId || isPlaceholderId(id) || seen.has(`${clientId}|${id}`)) continue;
    // An erased recording is never fetched again (lib/fireflies-erased.js; empty until an erase).
    if (erasedFirefliesMeetingIds().has(id)) continue;
    seen.add(`${clientId}|${id}`);
    if (due.has(id)) continue;
    const stored = readStored(id);
    if (!stored) {
      // On a card but never stored (or lost from the archive): fetch it.
      due.set(id, 0);
      continue;
    }
    if (firefliesFetchDue(stored, { nowMs })) {
      due.set(id, firefliesFetchDueSince(stored));
      continue;
    }
    if (relink.length < maxRelinks && clientMeetingRefIsStale(entry.row, stored)) relink.push({ clientId, meetingId: id });
  }
  const fetch = [...due.entries()].sort((a, b) => a[1] - b[1]).slice(0, Math.max(0, max)).map(([id]) => id);
  return { fetch, relink };
}

/**
 * One full fetch: store the answer (which plans the next fetch, if any) or note the failure.
 * Outcomes: 'fetched' (with record), 'later' (try-later error, nothing counted), 'failed'.
 * `keep(record)` false leaves an answer the caller only looks at out of the archive (the
 * watchdog's look at a meeting that may still be running); it comes back with stored: false.
 */
export async function hydrateFirefliesTranscript(meetingId, {
  apiKey,
  fetchTranscript = fetchFirefliesTranscript,
  nowMs = Date.now(),
  keep,
} = {}) {
  const id = text(meetingId);
  if (!id || isPlaceholderId(id)) return { outcome: 'failed', error: new Error('Not a Fireflies id.') };
  let transcript;
  try {
    transcript = await fetchTranscript(id, { apiKey });
  } catch (error) {
    if (isTryLaterError(error)) return { outcome: 'later', error };
    noteFirefliesFetchFailure(id, error, { nowMs });
    return { outcome: 'failed', error };
  }
  const built = buildFirefliesMeetingRecord({ meeting_id: id }, transcript);
  if (typeof keep === 'function' && !keep(built)) return { outcome: 'fetched', record: built, stored: false };
  const record = storeFetchedFirefliesMeeting(built, { nowMs });
  return { outcome: 'fetched', record, stored: true };
}

/**
 * Run the planned fetches. onFetched(record) links the client (server.js). A try-later
 * answer ends the step for this tick; a failure or a link error only skips that id.
 */
export async function runFirefliesHydration(ids = [], { hydrate, onFetched, log = console } = {}) {
  const summary = { fetched: [], failed: [], later: '' };
  for (const id of ids) {
    let result;
    try {
      result = await hydrate(id);
    } catch (error) {
      summary.failed.push(id);
      log.warn?.(`[fireflies] hydrate id=${id} ${errorText(error)}`);
      continue;
    }
    if (result?.outcome === 'later') {
      summary.later = errorText(result.error);
      log.warn?.(`[fireflies] hydrate id=${id} paused: ${summary.later}`);
      break;
    }
    if (result?.outcome !== 'fetched') {
      summary.failed.push(id);
      log.warn?.(`[fireflies] hydrate id=${id} ${errorText(result?.error)}`);
      continue;
    }
    summary.fetched.push(id);
    if (typeof onFetched !== 'function') continue;
    try {
      await onFetched(result.record);
    } catch (error) {
      log.warn?.(`[fireflies] hydrate id=${id} link ${errorText(error)}`);
    }
  }
  return summary;
}

// --- health -----------------------------------------------------------------------------------

function freshHealth() {
  return {
    firstTickAt: 0,
    lastTickAt: 0,
    lastOkAt: 0,
    lastError: '',
    lastErrorAt: 0,
    consecutiveFailures: 0,
    lastRateLimitedAt: 0,
    missingPlaceholders: 0,
    // Parts that can fail while the fast page works: the paged catch-up scan and the
    // missing-recording lookups. failingSince is the first failure of the current run.
    scan: { lastOkAt: 0, lastError: '', failingSince: 0 },
    watchdog: { lastOkAt: 0, lastError: '', failingSince: 0 },
    stateError: '',
    // The alert stamp lives here too: a full disk must not turn it into one e-mail a minute.
    lastAlertAt: 0,
    // Same for the live-join health alert (lib/fireflies-live-alerts.js).
    lastLiveJoinAlertAt: 0,
    // Since when the meet-link backfill has found the archive empty while cards hold recordings (0: it has
    // not), and when the owner was told about this time (cleared once the archive holds meetings again).
    archiveEmptySince: 0,
    archiveEmptyAlertAt: 0,
    steps: {},
  };
}

const health = freshHealth();

function notePart(part, error, nowMs) {
  if (!error) {
    Object.assign(part, { lastOkAt: nowMs, lastError: '', failingSince: 0 });
    return;
  }
  part.lastError = errorText(error).slice(0, 300);
  if (!part.failingSince) part.failingSince = nowMs;
}

/**
 * The meet-link backfill's word on the archive: empty while cards hold recordings (it skipped), or not. Once
 * it holds meetings again the told-stamp is cleared, so the next time it happens is told again.
 */
function noteArchiveEmpty(empty, nowMs) {
  if (empty) {
    if (!health.archiveEmptySince) health.archiveEmptySince = nowMs;
    return;
  }
  health.archiveEmptySince = 0;
  if (!health.archiveEmptyAlertAt && !text(readFirefliesIngestState().archiveEmptyAlertAt)) return;
  health.archiveEmptyAlertAt = 0;
  writeIngestState({ archiveEmptyAlertAt: '' }, nowMs);
}

/**
 * A step's own counts: the watchdog's missing placeholders and whether its lookups all failed, and the
 * backfill's archiveEmpty.
 */
function noteStepHealth(counts, nowMs) {
  if (typeof counts.archiveEmpty === 'boolean') noteArchiveEmpty(counts.archiveEmpty, nowMs);
  if (Number.isFinite(counts.missingPlaceholders)) health.missingPlaceholders = counts.missingPlaceholders;
  const lookups = Number(counts.lookups) || 0;
  if (!lookups) return;
  notePart(health.watchdog, (Number(counts.lookupErrors) || 0) >= lookups ? (counts.lastLookupError || 'lookup failed') : null, nowMs);
}

function noteListResult(result, error, nowMs) {
  if (!error) {
    if (result?.skipped) return;
    health.lastOkAt = nowMs;
    health.consecutiveFailures = 0;
    health.lastError = '';
    if (result?.scan) notePart(health.scan, null, nowMs);
    else if (result?.scanError && !result.scanTryLater) notePart(health.scan, result.scanError, nowMs);
    const persisted = Date.parse(readFirefliesIngestState().lastListOkAt || '') || 0;
    if (nowMs - persisted >= PERSIST_OK_EVERY_MS) writeIngestState({ lastListOkAt: iso(nowMs) }, nowMs);
    return;
  }
  // A rate-limit pause is Fireflies asking to wait, not a failure of the pull.
  if (error?.code === 'rate-limited' || error?.code === 'reserve') {
    health.lastRateLimitedAt = nowMs;
    return;
  }
  health.consecutiveFailures += 1;
  health.lastError = errorText(error).slice(0, 300);
  health.lastErrorAt = nowMs;
}

/**
 * Run one tick: steps are [name, run] pairs, each in its own try/catch. The 'list' step decides
 * health, its scan the scan health. A step result with a `health` object (the watchdog's counts:
 * missingPlaceholders, lookups, lookupErrors; the backfill's archiveEmpty) is copied into it.
 */
export async function runFirefliesIngestTick(steps = [], { nowMs = Date.now(), log = console } = {}) {
  if (!health.firstTickAt) health.firstTickAt = nowMs;
  health.lastTickAt = nowMs;
  const results = {};
  for (const [name, run] of steps) {
    const started = Date.now();
    try {
      results[name] = await run();
      health.steps[name] = { at: iso(nowMs), ok: true, error: '', ms: Date.now() - started };
      if (name === 'list') noteListResult(results[name], null, nowMs);
      if (results[name]?.health && typeof results[name].health === 'object') noteStepHealth(results[name].health, nowMs);
    } catch (error) {
      health.steps[name] = { at: iso(nowMs), ok: false, error: errorText(error).slice(0, 300), ms: Date.now() - started };
      log.warn?.(`[fireflies] ingest step=${name} ${errorText(error)}`);
      if (name === 'list') noteListResult(null, error, nowMs);
      if (name === 'watchdog' && !isTryLaterError(error)) notePart(health.watchdog, error, nowMs);
    }
  }
  return results;
}

function partStatus(part) {
  return { lastOkAt: iso(part.lastOkAt), lastError: part.lastError, failingSince: iso(part.failingSince) };
}

/** Health of the pull ingest for the admin pages and the owner alert. */
export function firefliesIngestStatus({ nowMs = Date.now(), env = process.env } = {}) {
  const keyConfigured = Boolean(resolveFirefliesApiKey(env).apiKey);
  const state = readFirefliesIngestState();
  let pendingHydrations = 0;
  let unfinishedSummaries = 0;
  let gaveUp = 0;
  for (const row of listStoredFirefliesMeetings({ includeStubs: true })) {
    if (row.fetch?.gaveUpAt) {
      gaveUp += 1;
      continue;
    }
    if (storedMeetingIsFinal(row, { nowMs })) continue;
    pendingHydrations += 1;
    if (storedMeetingHasTalk(row)) unfinishedSummaries += 1;
  }
  const persistedOk = Date.parse(state.lastListOkAt || '') || 0;
  return {
    keyConfigured,
    safeModeBlocked: keyConfigured && !safeModeAllows('firefliesIngest'),
    lastTickAt: iso(health.lastTickAt),
    lastOkAt: iso(Math.max(health.lastOkAt, persistedOk)),
    lastError: health.lastError,
    lastErrorAt: iso(health.lastErrorAt),
    consecutiveFailures: health.consecutiveFailures,
    lastRateLimitedAt: iso(health.lastRateLimitedAt),
    rateLimit: firefliesRateLimitStatus(nowMs),
    pendingHydrations,
    unfinishedSummaries,
    gaveUp,
    missingPlaceholders: health.missingPlaceholders,
    scan: partStatus(health.scan),
    watchdog: partStatus(health.watchdog),
    lastScanAt: text(state.lastScanAt),
    lastIngestOkAt: text(state.lastIngestOkAt),
    lastHealthAlertAt: iso(Math.max(Date.parse(state.lastHealthAlertAt || '') || 0, health.lastAlertAt)),
    lastLiveJoinAlertAt: lastLiveJoinAlertIso(state),
    archiveEmptySince: iso(health.archiveEmptySince),
    archiveEmptyAlertAt: iso(Math.max(Date.parse(state.archiveEmptyAlertAt || '') || 0, health.archiveEmptyAlertAt)),
    stateError: health.stateError,
    steps: { ...health.steps },
    store: firefliesStoreHealth(),
  };
}

const UNREADABLE_ALERT_FILES = ['meetings', 'notified'];

/**
 * Why the owner should hear about the ingest now ('' when all is well). 'archive-empty' (the archive holds no
 * meetings while cards hold recordings, so the meet-link backfill stands still) is told once each time it
 * happens: not again while archiveEmptyAlertAt says it was.
 */
export function firefliesIngestAlertReason(status = {}, { nowMs = Date.now() } = {}) {
  if (!status.keyConfigured || status.safeModeBlocked) return '';
  if (UNREADABLE_ALERT_FILES.some((name) => status.store?.[name]?.source === 'unreadable')) return 'store-unreadable';
  if (status.consecutiveFailures > INGEST_ALERT_AFTER_FAILURES) return 'failures';
  const since = Date.parse(status.lastOkAt || '') || health.firstTickAt;
  if (since && nowMs - since > INGEST_ALERT_STALE_MS) return 'stale';
  if (text(status.archiveEmptySince) && !text(status.archiveEmptyAlertAt)) return 'archive-empty';
  const failingFor = (part) => {
    const at = Date.parse(part?.failingSince || '');
    return Number.isFinite(at) ? nowMs - at : 0;
  };
  if (failingFor(status.scan) > INGEST_ALERT_PART_FAILING_MS) return 'scan-failing';
  if (failingFor(status.watchdog) > INGEST_ALERT_PART_FAILING_MS) return 'watchdog-failing';
  return '';
}

function osloTime(value = '') {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return '';
  return new Date(ms).toLocaleString('nb-NO', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Oslo' });
}

const UNREADABLE_FILE_LINES = {
  meetings: 'Fireflies-arkivet (fireflies-meetings.json) kan ikke leses, og ingen sikkerhetskopi kan leses. Nye opptak lagres ikke før filen er reparert (se backups/ i datamappen).',
  notified: 'Listen over sendte opptaks-e-poster (fireflies-notified.json) kan ikke leses, og ingen sikkerhetskopi kan leses. Ingen opptaks-e-post sendes før filen er reparert (se backups/ i datamappen).',
};

const ALERT_COPY = {
  failures: {
    subject: 'Fireflies: opptak hentes ikke inn',
    lead: 'Asoldi har ikke fått hentet Fireflies-opptak på en stund. Nye møter kommer ikke inn i kundekortet, tilbudet eller workshopen før dette er løst.',
  },
  'scan-failing': {
    subject: 'Fireflies: eldre opptak hentes ikke inn',
    lead: 'Asoldi henter de nyeste Fireflies-opptakene, men gjennomgangen av eldre opptak har feilet i over en time. Møter fra et avbrudd kan mangle i kundekortet, tilbudet og workshopen.',
  },
  'watchdog-failing': {
    subject: 'Fireflies: bookede møter blir ikke sjekket',
    lead: 'Asoldi får ikke sjekket om bookede møter har fått Fireflies-opptak: søket i Fireflies har feilet i over en time. Et møte uten opptak blir ikke varslet før dette er løst.',
  },
  'archive-empty': {
    subject: 'Fireflies: arkivet er tomt',
    lead: 'Fireflies-arkivet (fireflies-meetings.json) har ingen møter, men kundekortene har Fireflies-opptak. Asoldi flytter og fjerner derfor ingen opptak på kundekortene før arkivet har møter igjen.',
  },
};

export function buildFirefliesIngestAlertEmail(status = {}, reason = '', to = DEFAULT_ALERT_EMAIL) {
  const unreadable = reason === 'store-unreadable';
  const archiveEmpty = reason === 'archive-empty';
  const copy = ALERT_COPY[reason] || ALERT_COPY.failures;
  const lead = unreadable
    ? UNREADABLE_ALERT_FILES.filter((name) => status.store?.[name]?.source === 'unreadable').map((name) => UNREADABLE_FILE_LINES[name]).join('\n')
      || UNREADABLE_FILE_LINES.meetings
    : copy.lead;
  const paused = text(status.rateLimit?.pausedUntil?.api);
  const partError = reason === 'scan-failing'
    ? text(status.scan?.lastError)
    : reason === 'watchdog-failing' ? text(status.watchdog?.lastError) : '';
  const lines = [
    lead,
    '',
    `Sist vellykket henting: ${osloTime(status.lastOkAt) || 'ikke siden oppstart'}`,
    `Feil på rad: ${Number(status.consecutiveFailures) || 0}`,
    `Siste feil: ${partError || text(status.lastError) || '—'}`,
    paused ? `Fireflies ba oss vente til: ${osloTime(paused)}` : '',
    `Venter på henting: ${Number(status.pendingHydrations) || 0} · uten ferdig sammendrag: ${Number(status.unfinishedSummaries) || 0} · møter uten opptak: ${Number(status.missingPlaceholders) || 0}`,
    '',
    unreadable
      ? 'Legg en lesbar kopi tilbake fra backups/, så fortsetter innhentingen av seg selv.'
      : archiveEmpty
        ? 'Mangler fireflies-meetings.json, leser Asoldi den selv fra backups/. Dette betyr at det ikke fantes noen kopi der, eller at arkivet ble tømt. Er datamappen byttet? Legg en eldre kopi av fireflies-meetings.json tilbake i datamappen. Nye opptak lagres som før.'
        : 'Sjekk at Fireflies-nøkkelen fortsatt er gyldig, og at Fireflies-kontoen ikke er stengt eller over API-grensen. Innhentingen prøver videre hvert minutt.',
    archiveEmpty
      ? 'Denne e-posten sendes én gang hver gang arkivet blir tomt.'
      : 'Denne e-posten sendes høyst én gang hver 12. time.',
  ].filter((line, index, all) => line !== '' || (index > 0 && all[index - 1] !== ''));
  return {
    to,
    subject: unreadable ? 'Fireflies: arkivet kan ikke leses' : copy.subject,
    text: lines.join('\n'),
  };
}

/**
 * E-mail the owner (FIREFLIES_ALERT_EMAIL, default damian@asoldi.com) when the pull keeps
 * failing, has not succeeded for 30 minutes, the catch-up scan or the missing-recording lookups
 * have failed for an hour, or the archive or the e-mail list cannot be read. At most once per
 * 12 hours: the stamp is claimed in memory and on disk before the send (claimOwnerAlertStamp),
 * so neither a restart, a second hub process, nor a disk that refuses the write sends it again
 * sooner. An archive that reads empty while cards hold recordings is told once each time it
 * happens, on its own stamp.
 */
export async function maybeAlertFirefliesIngest({
  sendEmail,
  nowMs = Date.now(),
  env = process.env,
  log = console,
} = {}) {
  if (typeof sendEmail !== 'function') return null;
  const status = firefliesIngestStatus({ nowMs, env });
  const reason = firefliesIngestAlertReason(status, { nowMs });
  if (!reason) return null;
  // An empty archive is told once each time it happens; the other reasons at most every 12 hours.
  const claimed = reason === 'archive-empty'
    ? claimOwnerAlertStamp('archiveEmptyAlertAt', 'archiveEmptyAlertAt', nowMs, { everyMs: Infinity })
    : claimOwnerAlertStamp('lastHealthAlertAt', 'lastAlertAt', nowMs);
  if (!claimed) return null;
  const email = buildFirefliesIngestAlertEmail(status, reason, text(env.FIREFLIES_ALERT_EMAIL) || DEFAULT_ALERT_EMAIL);
  try {
    await sendEmail(email);
    log.warn?.(`[fireflies] ingest alert sent reason=${reason} to=${email.to}`);
  } catch (error) {
    log.warn?.(`[fireflies] ingest alert reason=${reason} not sent: ${errorText(error)}`);
  }
  return { reason, to: email.to };
}

function lastLiveJoinAlertIso(state = readFirefliesIngestState()) {
  return iso(Math.max(Date.parse(state.lastLiveJoinAlertAt || '') || 0, health.lastLiveJoinAlertAt));
}

/** When the live-join health alert last went out ('' never): the later of memory and disk. */
export function lastFirefliesLiveJoinAlertAt() {
  return lastLiveJoinAlertIso();
}

/**
 * The live-join health alert's throttle, kept like the ingest alert's: at most once per 12 hours for each
 * reason, claimed in memory and on disk (under the store's lock) before the send. A new kind of trouble (the
 * key is back, then Fireflies refuses every send) is told at once. lastLiveJoinAlertAt is the latest of any
 * reason. True when the caller may send now.
 */
export function claimFirefliesLiveJoinAlert({ nowMs = Date.now(), reason = '' } = {}) {
  const field = reason ? `lastLiveJoinAlertAt:${reason}` : 'lastLiveJoinAlertAt';
  if (!claimOwnerAlertStamp(field, field, nowMs)) return false;
  if (field !== 'lastLiveJoinAlertAt') {
    health.lastLiveJoinAlertAt = nowMs;
    writeIngestState({ lastLiveJoinAlertAt: iso(nowMs) }, nowMs);
  }
  return true;
}

/**
 * Per-key pause for work that keeps finding nothing to do (an offer letter fill that changes
 * nothing): doubles from baseMs up to maxMs. A new fingerprint (the input changed) ends it.
 */
export function createKeyedBackoff({ baseMs = 10 * MINUTE_MS, maxMs = 6 * 60 * MINUTE_MS, maxKeys = 2000 } = {}) {
  const entries = new Map();
  return {
    due(key, fingerprint = '', nowMs = Date.now()) {
      const entry = entries.get(key);
      return !entry || entry.fingerprint !== fingerprint || nowMs >= entry.nextAt;
    },
    idle(key, fingerprint = '', nowMs = Date.now()) {
      const entry = entries.get(key);
      const delay = entry && entry.fingerprint === fingerprint ? Math.min(maxMs, entry.delay * 2) : baseMs;
      entries.set(key, { fingerprint, delay, nextAt: nowMs + delay });
      if (entries.size > maxKeys) entries.delete(entries.keys().next().value);
    },
    clear(key) {
      entries.delete(key);
    },
  };
}

export function resetFirefliesIngestForTests() {
  // The per-reason live-join stamps are added as they are claimed: a restart starts without them.
  for (const key of Object.keys(health)) delete health[key];
  Object.assign(health, freshHealth());
}
