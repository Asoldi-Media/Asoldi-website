/**
 * After a valid workshop transcript is saved: rebuild the delivery brief once
 * (shadow or auto), and when that rebuild is busy leave a pending mark for the
 * next brief tick. Never throws into the workshop save.
 */

import * as sales from '../data/sales.js';
import { briefModeForClient, rebuildBrief, REBUILD_DEBOUNCE_MS } from './delivery-brief/index.js';
import { gatherBriefSources } from './delivery-brief/sources.js';
import { updateBriefState } from './delivery-brief/store.js';
import { getWorkshopRecord, mergeWorkshopRecord } from './workshop-record.js';

function text(value) {
  return String(value ?? '').trim();
}

const quietLog = { warn() {}, error() {}, info() {}, debug() {}, log() {} };

function workshopBriefTriggerKey(evalRow = {}) {
  const meetingId = text(evalRow?.meetingId);
  const evaluatedAt = text(evalRow?.evaluatedAt);
  if (!meetingId && !evaluatedAt) return '';
  return `${meetingId}|${evaluatedAt}`.slice(0, 200);
}

function reasonCode(error) {
  const code = text(error?.code);
  if (/^[a-z0-9_-]{1,40}$/i.test(code)) return code;
  return 'rebuild-failed';
}

function logFailure(client, error, deps) {
  const line = `[workshop-after] ${text(client?.id)}: ${reasonCode(error)}`;
  const log = deps?.log?.warn ? deps.log : console;
  log.warn(line);
}

function salesApi(deps) {
  return deps?.sales || sales;
}

function liveClient(client, deps) {
  const id = text(client?.id);
  const api = salesApi(deps);
  return (id && api.getSalesClientById?.(id)) || client;
}

function saveWorkshop(client, patch, deps) {
  const api = salesApi(deps);
  const id = text(client?.id);
  const current = (id && api.getSalesClientById?.(id)) || client || {};
  const next = mergeWorkshopRecord(getWorkshopRecord(current), patch);
  if (id && typeof api.setSalesWorkshop === 'function') return api.setSalesWorkshop(id, next) || current;
  return { ...current, id, workshop: next };
}

function modeOf(client, deps) {
  if (typeof deps.briefMode === 'function') return deps.briefMode(client);
  return briefModeForClient(client, { settings: deps.settings, dataDir: deps.dataDir });
}

async function defaultRebuild(client, deps, options) {
  return rebuildBrief(client, {
    ignoreBackoff: true,
    dataDir: options?.dataDir || deps.dataDir,
    llm: deps.llm,
    deps: deps.briefDeps,
    log: deps.log || console,
  });
}

/**
 * The in-flight rebuild holds the lease. Stamp the brief so the next tick does
 * not treat it as unchanged and does not wait out the debounce again.
 */
async function markBriefStatePending(client, deps) {
  const id = text(client?.id);
  if (!id) return;
  try {
    const sources = await gatherBriefSources(liveClient(client, deps), {
      deps: deps.briefDeps || {},
      log: quietLog,
    });
    updateBriefState(id, {
      pendingHash: sources.inputHash,
      pendingSince: new Date(Date.now() - REBUILD_DEBOUNCE_MS - 1000).toISOString(),
      builtInputHash: '',
      partial: false,
      retryAt: '',
      failureRetryAt: '',
    }, { dataDir: deps.dataDir });
  } catch {
    // The workshop flag is already set. A brief store that cannot be written must not fail the save.
  }
}

async function runAfterWorkshop(client, result, deps) {
  if (result?.skipped || result?.eval?.valid !== true) {
    return { rebuilt: false, reason: result?.skipped ? 'skipped' : 'invalid' };
  }
  const mode = modeOf(client, deps);
  if (mode !== 'shadow' && mode !== 'auto') {
    return { rebuilt: false, reason: mode === 'paused' ? 'paused' : 'off' };
  }
  const key = workshopBriefTriggerKey(result.eval);
  const record = getWorkshopRecord(liveClient(client, deps));
  if (key && record.briefRebuildFor === key) {
    return { rebuilt: false, reason: 'already' };
  }
  if (key) saveWorkshop(client, { briefRebuildFor: key, briefRebuildPending: false }, deps);
  const rebuild = typeof deps.rebuildBrief === 'function'
    ? deps.rebuildBrief
    : (next, options) => defaultRebuild(next, deps, options);
  try {
    await rebuild(client, { ignoreBackoff: true, dataDir: deps.dataDir });
  } catch (error) {
    if (error?.code === 'brief-busy') {
      saveWorkshop(client, { briefRebuildPending: true }, deps);
      await markBriefStatePending(client, deps);
      return { rebuilt: false, reason: 'brief-busy' };
    }
    logFailure(client, error, deps);
    return { rebuilt: false, reason: reasonCode(error) };
  }
  return { rebuilt: true, reason: 'rebuilt' };
}

/**
 * @returns {Promise<{ rebuilt: boolean, reason: string }>}
 */
export async function afterWorkshopTranscript(client, result, deps = {}) {
  try {
    return await runAfterWorkshop(client, result, deps);
  } catch (error) {
    logFailure(client, error, deps);
    return { rebuilt: false, reason: reasonCode(error) };
  }
}
