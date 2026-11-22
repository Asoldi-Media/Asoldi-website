// The stops after a cancellation: what ends when the paid period plus the grace days has passed, who is told
// and when, and the hosting-stop record. Runs under the `lifecycle.cancellation` switch, per client, exactly
// as lib/delivery-lifecycle.js does (off: nothing; shadow: audit rows only; auto: pilot clients).
//
// A client who cancels keeps every service until `events.serviceEndsAt` (the end of the paid period plus
// lifecycle.cancellationGraceDays). From that time, and only in auto:
//   - CMS updates through the fleet skip list: cmsUpdateSkipList() names the sites a fleet update leaves out;
//   - hub-brokered e-mail is refused with the reason 'contract-ended' (serviceStopBlock('hub-email'), asked
//     by lib/email-relay.js);
//   - the hosting-stop record: one stop record, one e-mail to the client and exactly one open developer task
//     to suspend the hPanel site by hand. Nothing here calls Hostinger, and nothing is deleted for at least
//     HOSTING_KEEP_DAYS after the stop (deleteNotBefore on the record; the retention purge reads it).
// Automatic posts and the backlink network do not exist in the hub yet: their stop is the same question
// (serviceStopBlock) when they are built; lib/delivery-lifecycle.js lifecycleEvents() carries the times.
//
// The three notices (at cancellation, NOTICE_LEAD_DAYS before the stop, at the stop) are lib/cancellation-notices.js.
// All stamps live in client.delivery.events.cancellationStops, keyed by the cancellation they belong to, so a
// replay of the same event or a second tick sends and records nothing more.
import { effectiveSwitchMode, getAutomationSettings } from '../data/automation-settings.js';
import { appendDeliveryAudit } from './delivery-audit.js';
import { CANCELLATION_SWITCH, lifecycleModeForClient, lifecycleState } from './delivery-lifecycle.js';
import { normalizeDelivery } from './delivery-state.js';
import { normalizeSitePlan } from './site-plan-model.js';
import { sendCancellationNotice } from './cancellation-notices.js';

export const STOP_EFFECTS = Object.freeze(['cms-updates', 'hub-email', 'change-requests']);
export const STOP_REASON = 'contract-ended';
export const HOSTING_KEEP_DAYS = 90;
export const NOTICE_LEAD_DAYS = 7;
export const HOSTING_STOP_TASK_ID = 'hosting-stop';
const DAY_MS = 24 * 60 * 60 * 1000;
const TASKS_MAX = 20;

function text(value, max = 200) {
  return String(value ?? '').trim().slice(0, max);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function toMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (value instanceof Date) return value.getTime();
  const parsed = Date.parse(text(value, 60));
  return Number.isFinite(parsed) ? parsed : NaN;
}

function nowMs(now) {
  const ms = toMs(now);
  return Number.isFinite(ms) ? ms : Date.now();
}

const iso = (ms) => new Date(ms).toISOString();

/** The stop record of the client's current cancellation: { cycle, notices, stoppedAt, deleteNotBefore, ... }. */
export function stopRecord(client) {
  const events = normalizeDelivery(client?.delivery).events;
  const cycle = text(events.cancelled?.at, 40);
  const stored = isPlainObject(events.cancellationStops) ? events.cancellationStops : {};
  // A record of an earlier, lifted cancellation does not count for this one.
  if (!cycle || stored.cycle !== cycle) return { cycle, notices: {}, stoppedAt: '', deleteNotBefore: '', hostingTaskAt: '' };
  return {
    cycle,
    notices: isPlainObject(stored.notices) ? { ...stored.notices } : {},
    stoppedAt: text(stored.stoppedAt, 40),
    deleteNotBefore: text(stored.deleteNotBefore, 40),
    hostingTaskAt: text(stored.hostingTaskAt, 40),
  };
}

/**
 * Whether the stops are in force for the client now: { inForce, mode, state, serviceEndsAt, deleteNotBefore }.
 * In force only when the client's cancellation switch runs in auto and the service end has passed.
 */
export function stopState(client, { now, settings } = {}) {
  if (!client?.id) return { inForce: false, mode: 'off', state: 'active', serviceEndsAt: '', deleteNotBefore: '' };
  const resolved = settings || getAutomationSettings();
  const mode = lifecycleModeForClient('cancellation', client, { settings: resolved });
  const life = lifecycleState(client, { now, settings: resolved });
  const endMs = toMs(life.serviceEndsAt);
  const ended = life.state === 'ended';
  const deleteNotBefore = Number.isFinite(endMs) ? iso(endMs + HOSTING_KEEP_DAYS * DAY_MS) : '';
  return { inForce: mode === 'auto' && ended, mode, state: life.state, serviceEndsAt: life.serviceEndsAt, deleteNotBefore };
}

/** '' when the effect still runs for the client, else STOP_REASON. Effects: STOP_EFFECTS (and later auto posts, backlinks). */
export function serviceStopBlock(client, effect, { now, settings } = {}) {
  if (!STOP_EFFECTS.includes(effect)) return '';
  return stopState(client, { now, settings }).inForce ? STOP_REASON : '';
}

/**
 * '' or STOP_REASON for a hub site: hub-brokered e-mail for a site whose sales client's contract has ended
 * (stops in force) is refused. Nothing is read from the client store while the cancellation switch is off.
 * getSalesClients: a function or an array (default: the sales store).
 */
export async function hubEmailStopForSite(site, { getSalesClients = null, now, settings } = {}) {
  let resolved;
  try {
    resolved = settings || getAutomationSettings();
  } catch {
    return '';
  }
  if (effectiveSwitchMode(CANCELLATION_SWITCH, { settings: resolved }) === 'off') return '';
  let clients = [];
  try {
    const source = getSalesClients || (await import('../data/sales.js')).getSalesClients;
    clients = typeof source === 'function' ? source() : source;
  } catch {
    return '';
  }
  if (!Array.isArray(clients)) return '';
  const { salesClientLinkedToSite } = await import('./owner-recipients.js');
  const linked = clients.filter((client) => salesClientLinkedToSite(site, client));
  return linked.some((client) => serviceStopBlock(client, 'hub-email', { now, settings: resolved })) ? STOP_REASON : '';
}

/**
 * The sites a fleet CMS update leaves out: [{ clientId, siteId, serviceEndsAt }] for every client whose stops
 * are in force. `findSite(client)` gives the client's hub site (default: lib/site-plan-apply.js).
 */
export async function cmsUpdateSkipList({ clients = [], now, settings, findSite = null } = {}) {
  const find = findSite || (await import('./site-plan-apply.js')).findSiteForClient;
  const out = [];
  for (const client of clients) {
    const state = stopState(client, { now, settings });
    if (!state.inForce) continue;
    let site = null;
    try {
      site = find(client);
    } catch {
      site = null;
    }
    if (site?.id) out.push({ clientId: client.id, siteId: text(site.id, 80), serviceEndsAt: state.serviceEndsAt });
  }
  return out;
}

/** True when the site, by its sales client, is in the skip list of a CMS update. */
export function siteInSkipList(siteId, skipList = []) {
  return skipList.some((row) => row.siteId === siteId);
}

function openTasks(client) {
  const tasks = isPlainObject(client?.delivery) && Array.isArray(client.delivery.tasks) ? client.delivery.tasks : [];
  return tasks.filter(isPlainObject);
}

function withHostingTask(client, at, { siteId, domain, deleteNotBefore }) {
  const tasks = openTasks(client);
  if (tasks.some((row) => row.id === HOSTING_STOP_TASK_ID && row.status === 'open')) return null;
  const hint = `Hosting stopper: suspender hPanel-siden for kunden for hånd${domain ? ` (${domain})` : ''}. Ingenting slettes før ${deleteNotBefore.slice(0, 10)}.`;
  const task = { id: HOSTING_STOP_TASK_ID, kind: 'hosting_stop', status: 'open', at, hint, siteId: text(siteId, 80), deleteNotBefore };
  return [...tasks.filter((row) => row.id !== HOSTING_STOP_TASK_ID), task].slice(-TASKS_MAX);
}

function recordPatch(client, record) {
  const events = normalizeDelivery(client.delivery).events;
  return { events: { cancellationStops: { ...(isPlainObject(events.cancellationStops) ? events.cancellationStops : {}), ...record, cycle: record.cycle } } };
}

/**
 * One client in the delivery tick, after the lifecycle step. For a client whose cancellation switch runs in
 * auto (and a loop in auto): the cancellation notice, the notice before the stop, and at the stop the
 * hosting-stop record, one developer task and the stop notice, each once. A loop in shadow writes one audit
 * row per due event and nothing else. deps: { sendEmail, sales, findSite }.
 */
export async function runCancellationStopsStep(ctx = {}, client = null) {
  if (!client?.id) return { wrote: false };
  const settings = ctx.settings || getAutomationSettings({ dataDir: ctx.dataDir });
  if (lifecycleModeForClient('cancellation', client, { settings }) !== 'auto') return { wrote: false, skipped: 'switch' };
  const loopMode = text(ctx.mode) || 'shadow';
  if (loopMode === 'off' || loopMode === 'paused') return { wrote: false, skipped: `loop-${loopMode}` };
  const at = nowMs(ctx.now);
  const life = lifecycleState(client, { now: at, settings });
  if (life.state !== 'cancelled' && life.state !== 'ended') return { wrote: false };
  const record = stopRecord(client);
  const endMs = toMs(life.serviceEndsAt);
  const due = [];
  if (life.state === 'cancelled') {
    if (!record.notices.cancelled) due.push('cancelled');
    if (Number.isFinite(endMs) && at >= endMs - NOTICE_LEAD_DAYS * DAY_MS && !record.notices.soon) due.push('soon');
  } else if (!record.stoppedAt) {
    due.push('stopped');
  }
  // Cancelled late (inside the lead time): one mail, not two with different wording. The notice before the stop is covered by it.
  const coveredSoon = due.includes('cancelled') && due.includes('soon');
  if (coveredSoon) due.splice(due.indexOf('soon'), 1);
  if (!due.length) return { wrote: false };
  if (loopMode !== 'auto') {
    for (const kind of due) {
      const key = `cancellation-stops:${client.id}:${record.cycle}:${kind}`;
      const row = { kind: 'lifecycle-shadow', clientId: client.id, event: `cancellation-${kind}-due` };
      if (typeof ctx.shadow === 'function') ctx.shadow(key, row);
      else appendDeliveryAudit(row, { dataDir: ctx.dataDir });
    }
    return { wrote: true, shadow: true, due };
  }
  const sales = ctx.sales || await import('../data/sales.js');
  const sent = [];
  let stopped = false;
  for (const kind of due) {
    // Claim first (one write), then send; a failed send releases the claim so the next tick tries again.
    const fresh = sales.getSalesClientById(client.id) || client;
    const current = stopRecord(fresh);
    if (kind === 'stopped' ? current.stoppedAt : current.notices[kind]) continue;
    const when = iso(at);
    const claim = { ...current, notices: { ...current.notices, [kind]: when, ...(kind === 'cancelled' && coveredSoon ? { soon: when } : {}) } };
    let task = null;
    if (kind === 'stopped') {
      const site = await ownSite(fresh, ctx);
      claim.stoppedAt = when;
      claim.deleteNotBefore = iso((Number.isFinite(endMs) ? endMs : at) + HOSTING_KEEP_DAYS * DAY_MS);
      claim.hostingTaskAt = when;
      task = withHostingTask(fresh, when, { siteId: site?.id, domain: text(site?.domain || site?.liveUrl, 200), deleteNotBefore: claim.deleteNotBefore });
    }
    const patch = recordPatch(fresh, claim);
    if (task) patch.tasks = task;
    sales.setSalesDelivery(client.id, patch, { by: 'lifecycle', reason: `cancellation-${kind}` });
    try {
      const result = await sendCancellationNotice(kind, fresh, { now: at, settings, serviceEndsAt: life.serviceEndsAt, deleteNotBefore: claim.deleteNotBefore, deps: ctx.deps || {} });
      if (result?.status === 'no-recipient') appendDeliveryAudit({ kind: 'lifecycle', clientId: client.id, by: 'lifecycle', event: 'cancellation-notice-no-recipient', notice: kind }, { dataDir: ctx.dataDir });
    } catch (error) {
      const back = stopRecord(sales.getSalesClientById(client.id) || fresh);
      const notices = { ...back.notices };
      delete notices[kind];
      if (kind === 'cancelled' && coveredSoon) delete notices.soon;
      const released = { ...back, notices };
      if (kind === 'stopped') Object.assign(released, { stoppedAt: '', hostingTaskAt: '' });
      sales.setSalesDelivery(client.id, recordPatch(fresh, released), { by: 'lifecycle', reason: `cancellation-${kind}-failed` });
      appendDeliveryAudit({ kind: 'lifecycle', clientId: client.id, by: 'lifecycle', event: 'cancellation-notice-failed', notice: kind }, { dataDir: ctx.dataDir });
      continue;
    }
    appendDeliveryAudit({ kind: 'lifecycle', clientId: client.id, by: 'lifecycle', event: kind === 'stopped' ? 'hosting-stop-recorded' : `cancellation-notice-${kind}` }, { dataDir: ctx.dataDir });
    sent.push(kind);
    if (kind === 'stopped') stopped = true;
  }
  return { wrote: sent.length > 0, sent, stopped };
}

async function ownSite(client, ctx) {
  const find = ctx.findSite || (await import('./site-plan-apply.js')).findSiteForClient;
  try {
    return find(client);
  } catch {
    return null;
  }
}

/** Whether the plan of this client is ended (used by tests and the staff view). */
export function planEnded(client) {
  return normalizeSitePlan(client?.sitePlan)?.status === 'ended';
}
