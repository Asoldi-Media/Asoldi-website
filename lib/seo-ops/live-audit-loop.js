/**
 * Background loop for the monthly live-site audit and the daily health digest.
 *
 * Both switches (seo.liveAudit, seo.healthDigest) default to off. A tick does
 * nothing in safe mode, nothing while a switch is off or paused, and nothing at
 * boot (the first run waits several minutes).
 *
 * Shadow: the audit is computed and stored, the health probe runs and its result
 * is recorded, and no owner mail is sent.
 * Auto: the same, and the owner digest goes out once per Oslo day.
 */
import { getAutomationSettings } from '../../data/automation-settings.js';
import * as hub from '../../data/hub.js';
import { isSafeModeActive } from '../safe-mode.js';
import { osloYmd } from './blog-queue.js';
import { runSeoHealthDigest } from './health.js';
import { runLiveAuditForSites } from './live-audit.js';
import * as seoStore from './store.js';

const EVERY_MS = 6 * 60 * 60 * 1000;
const FIRST_DELAY_MS = 7 * 60 * 1000;
const ACTIVE = Object.freeze(['shadow', 'auto']);
const DOC_FIELDS = Object.freeze(['ranks', 'reports', 'blogQueue', 'aiVisibility', 'localPack', 'liveAudit']);

/**
 * 'off' | 'paused' | 'shadow' | 'auto'. A missing switch node is off.
 * @param {object} settings
 * @param {'liveAudit'|'healthDigest'} name
 */
export function liveAuditSwitchMode(settings, name) {
  const node = settings?.seo?.[name];
  if (!node || typeof node !== 'object' || Array.isArray(node) || node.enabled !== true) return 'off';
  if (node.paused) return 'paused';
  return node.mode === 'auto' ? 'auto' : 'shadow';
}

function monthKey(when) {
  return new Date(when).toISOString().slice(0, 7);
}

/** Hub sites with the stored search-optimisation fields merged in. */
export function loadLiveSites({ store = seoStore, hubSites = null } = {}) {
  let rows = hubSites;
  if (!Array.isArray(rows)) {
    try {
      rows = hub.getAllSites();
    } catch {
      rows = [];
    }
  }
  const out = [];
  for (const site of rows) {
    if (!site || typeof site !== 'object') continue;
    const siteKey = String(site.site_key || site.siteKey || '').trim();
    let merged = { ...site };
    if (siteKey) {
      try {
        const doc = store.readSite(siteKey);
        for (const field of DOC_FIELDS) if (doc && doc[field] !== undefined) merged[field] = doc[field];
        merged = seoStore.siteWithLifecycleStops(merged, siteKey, store);
      } catch {
        // An unreadable store file leaves the site as the hub knows it.
      }
    }
    out.push(merged);
  }
  return out;
}

/**
 * One pass. Returns { ran:false, reason } when held, else { ran:true, audit, health }.
 * Every dependency is injectable; none of them is touched while the tick is held.
 */
export async function runLiveAuditTick({
  settings = null,
  sites = null,
  store = seoStore,
  fetchImpl = null,
  now = Date.now(),
  safeMode = null,
  notifyOwner = null,
  runAudit = runLiveAuditForSites,
  runDigest = runSeoHealthDigest,
  sleep = null,
} = {}) {
  const safe = typeof safeMode === 'boolean' ? safeMode : isSafeModeActive();
  if (safe) return { ran: false, reason: 'safe-mode' };
  let current = settings;
  if (!current) {
    try {
      current = getAutomationSettings();
    } catch {
      return { ran: false, reason: 'off' };
    }
  }
  const auditMode = liveAuditSwitchMode(current, 'liveAudit');
  const healthMode = liveAuditSwitchMode(current, 'healthDigest');
  const auditOn = ACTIVE.includes(auditMode);
  const healthOn = ACTIVE.includes(healthMode);
  if (!auditOn && !healthOn) {
    return { ran: false, reason: auditMode === 'paused' || healthMode === 'paused' ? 'paused' : 'off' };
  }

  const list = Array.isArray(sites) ? sites : loadLiveSites({ store });
  const out = { ran: true, audit: null, health: null };

  if (auditOn) {
    // The runner skips shadow on its own. The tick records in shadow too, so it hands the runner an open switch.
    const open = { seo: { liveAudit: { enabled: true, mode: 'auto', paused: null } } };
    out.audit = await runAudit({ sites: list, settings: open, safeMode: false, fetchImpl, now, store, sleep });
  }

  if (healthOn) {
    const day = osloYmd(typeof now === 'number' ? now : new Date(now).getTime());
    const live = healthMode === 'auto';
    let stored = null;
    try {
      stored = store.readGlobal('health');
    } catch {
      stored = null;
    }
    const lastKey = live ? 'lastDigestDay' : 'lastShadowDay';
    const state = { lastDigestDay: stored && typeof stored[lastKey] === 'string' ? stored[lastKey] : '' };
    let ledger = null;
    try {
      ledger = store.readLedger(monthKey(typeof now === 'number' ? now : new Date(now).getTime()));
    } catch {
      ledger = null;
    }
    const open = { ...current, seo: { ...(current.seo || {}), health: { enabled: true, mode: 'auto', paused: null } } };
    const result = await runDigest({
      sites: list,
      ledger,
      settings: open,
      safeMode: false,
      fetchImpl,
      // Shadow computes and records. It never mails.
      notifyOwner: live ? notifyOwner : null,
      now,
      state,
      sleep,
    });
    out.health = { skipped: result?.skipped || null, probed: result?.probed || 0, notified: result?.notified === true };
    if (!result?.skipped && typeof store.updateGlobal === 'function') {
      // Shadow has no mail to wait for, so it counts the day as done once the probe has run.
      const doneDay = live ? result?.state?.lastDigestDay : day;
      await store.updateGlobal('health', (doc) => {
        doc[lastKey] = doneDay || doc[lastKey] || '';
        doc.lastRun = { at: new Date(typeof now === 'number' ? now : new Date(now).getTime()).toISOString(), mode: healthMode, probed: out.health.probed, notified: out.health.notified };
      });
    }
  }
  return out;
}

export function startLiveAuditLoop({ everyMs = EVERY_MS, firstDelayMs = FIRST_DELAY_MS, logger = console, notifyOwner = null, tickImpl = runLiveAuditTick } = {}) {
  const tick = () => {
    Promise.resolve()
      .then(() => tickImpl({ notifyOwner }))
      .catch((error) => logger?.error?.('[live-audit] tick failed:', error?.code || error?.message || 'error'));
  };
  let interval = null;
  const first = setTimeout(() => {
    tick();
    interval = setInterval(tick, everyMs);
    interval.unref?.();
  }, firstDelayMs);
  first.unref?.();
  return {
    stop() {
      clearTimeout(first);
      if (interval) clearInterval(interval);
      interval = null;
    },
  };
}
