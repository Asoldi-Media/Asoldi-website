/**
 * After a valid workshop transcript is saved: rebuild the delivery brief once
 * (shadow or auto), and when that rebuild is busy leave a pending mark for the
 * next brief tick. Never throws into the workshop save.
 */

import * as sales from '../data/sales.js';
import { getAutomationSettings } from '../data/automation-settings.js';
import { briefModeForClient, clientNeedsBrief, rebuildBrief, REBUILD_DEBOUNCE_MS } from './delivery-brief/index.js';
import { gatherBriefSources } from './delivery-brief/sources.js';
import { readBriefState, updateBriefState } from './delivery-brief/store.js';
import { clientInLoopScope, globalLoopMode } from './delivery-loop.js';
import { getWorkshopRecord, mergeWorkshopRecord } from './workshop-record.js';

const REBUILD_DEADLINE_MS = 5 * 60 * 1000;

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
    deadline: options?.deadline,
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
    const state = readBriefState(id, { dataDir: deps.dataDir });
    if (state.builtInputHash === sources.inputHash) return;
    updateBriefState(id, {
      pendingHash: sources.inputHash,
      pendingSince: new Date(Date.now() - REBUILD_DEBOUNCE_MS - 1000).toISOString(),
    }, { dataDir: deps.dataDir });
  } catch {
    // briefRebuildFor is already stored. A brief store that cannot be written must not fail the save.
  }
}

function settingsOf(deps) {
  return deps?.settings || getAutomationSettings({ dataDir: deps?.dataDir });
}

function evalOf(result) {
  return result?.eval ?? result?.workshop?.transcriptEval;
}

function rebuildOutcome(outcome) {
  const status = text(outcome?.status);
  if (status === 'lease-lost' || status === 'partial') return { rebuilt: false, reason: status };
  return { rebuilt: true, reason: status || 'rebuilt' };
}

async function runAfterWorkshop(client, result, deps) {
  const evalRow = evalOf(result);
  if (result?.skipped || evalRow?.valid !== true) {
    return { rebuilt: false, reason: result?.skipped ? 'skipped' : 'invalid' };
  }
  const mode = modeOf(client, deps);
  if (mode !== 'shadow' && mode !== 'auto') {
    return { rebuilt: false, reason: mode === 'paused' ? 'paused' : 'off' };
  }
  const settings = settingsOf(deps);
  const loopMode = globalLoopMode(settings);
  if (loopMode !== 'shadow' && loopMode !== 'auto') {
    return { rebuilt: false, reason: 'loop-off' };
  }
  const current = liveClient(client, deps);
  if (!clientNeedsBrief(current, { settings })) {
    return { rebuilt: false, reason: 'no-input' };
  }
  if (!clientInLoopScope(current)) {
    return { rebuilt: false, reason: 'out-of-scope' };
  }
  const key = workshopBriefTriggerKey(evalRow);
  const record = getWorkshopRecord(current);
  if (key && record.briefRebuildFor === key) {
    return { rebuilt: false, reason: 'already' };
  }
  if (key) saveWorkshop(client, { briefRebuildFor: key }, deps);
  const rebuild = typeof deps.rebuildBrief === 'function'
    ? deps.rebuildBrief
    : (next, options) => defaultRebuild(next, deps, options);
  try {
    const outcome = await rebuild(client, {
      ignoreBackoff: true,
      dataDir: deps.dataDir,
      deadline: Date.now() + REBUILD_DEADLINE_MS,
    });
    return rebuildOutcome(outcome);
  } catch (error) {
    if (error?.code === 'brief-busy') {
      await markBriefStatePending(client, deps);
      return { rebuilt: false, reason: 'brief-busy' };
    }
    logFailure(client, error, deps);
    return { rebuilt: false, reason: reasonCode(error) };
  }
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
