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
import { acquireLease } from '../../data/email-store.js';
import * as hub from '../../data/hub.js';
import { resolveSiteDeliveryPhase } from '../development-phase.js';
import { isSafeModeActive } from '../safe-mode.js';
import { isTestSite } from '../test-clients.js';
import { osloYmd } from './blog-queue.js';
import { runSeoHealthDigest } from './health.js';
import { lifecycleStopReason } from './job-gating.js';
import { runLiveAuditForSites } from './live-audit.js';
import * as seoStore from './store.js';

const EVERY_MS = 6 * 60 * 60 * 1000;
const FIRST_DELAY_MS = 7 * 60 * 1000;
const LEASE_NAME = 'seo-live-audit';
const LEASE_MS = 2 * 60 * 60 * 1000;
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

function hasPublicDomain(site) {
  const host = String(site?.canonicalHost || site?.domain || '').trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
  return host.includes('.') && !/\s/.test(host);
}

/**
 * A live site has a public domain and its delivery phase is the client phase. A site in development,
 * a test site, a cancelled or archived site, a site whose hub services are off and a site without a
 * domain is not live. The phase comes from the same helper the hub uses for its client list.
 */
export function isLiveSiteRecord(site) {
  if (!site || typeof site !== 'object') return false;
  if (isTestSite(site) || site.hubServicesActive === false) return false;
  if (!hasPublicDomain(site)) return false;
  return resolveSiteDeliveryPhase(site) === 'client';
}

/**
 * Hub sites with the stored search-optimisation fields merged in. Each row carries live:true when the
 * record is a live site, which is what the health probe reads. By default only live sites are returned,
 * so sites in development, test sites and sites without a domain do not use up the per-run site cap.
 * A site with a lifecycle stop for the live audit, or whose stop file cannot be read, is not live and is left out as well.
 * A caller that names one site on purpose passes liveOnly:false and gets such a site back marked live:false.
 */
export function loadLiveSites({ store = seoStore, hubSites = null, liveOnly = true } = {}) {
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
    let live = isLiveSiteRecord(site);
    if (liveOnly && !live) continue;
    const siteKey = String(site.site_key || site.siteKey || '').trim();
    let merged = { ...site };
    if (siteKey) {
      try {
        const doc = store.readSite(siteKey);
        for (const field of DOC_FIELDS) if (doc && doc[field] !== undefined) merged[field] = doc[field];
      } catch {
        // An unreadable store file adds no stored fields. The stop check below fails closed on it.
      }
      merged = seoStore.siteWithLifecycleStops(merged, siteKey, store);
    }
    // A stored lifecycle stop (or a stop file that cannot be read) holds the audit and the probe.
    const stopped = Boolean(lifecycleStopReason(merged, 'live-audit'));
    if (stopped) live = false;
    if (liveOnly && !live) continue;
    merged.live = !stopped && (live || site.live === true);
    out.push(merged);
  }
  return out;
}

/**
 * The sender for the owner digest. It throws while mail is not set up, so the loop keeps the digest
 * as pending and sends it on a later pass instead of counting it as sent.
 */
export function createHealthDigestNotifier({ canSend, send, to, clean = (value) => String(value ?? '').trim() } = {}) {
  return async ({ subject = '', text = '' } = {}) => {
    if (typeof canSend !== 'function' || !canSend()) {
      const error = new Error('mail is not configured');
      error.code = 'mail-not-configured';
      throw error;
    }
    await send({ to: typeof to === 'function' ? to() : to, subject: clean(subject) || 'Nettsteder: daglig status', text: String(text || ''), bcc: false });
  };
}

let tickRunning = false;

function toMs(now) {
  return typeof now === 'number' ? now : new Date(now).getTime();
}

/** The digest part of a tick. Returns the value for out.health. */
async function runHealthPart({ healthMode, list, store, fetchImpl, now, notifyOwner, runDigest, sleep }) {
  const when = toMs(now);
  const day = osloYmd(when);
  const live = healthMode === 'auto';
  let stored = null;
  try {
    stored = store.readGlobal('health');
  } catch {
    stored = null;
  }
  const str = (key) => (stored && typeof stored[key] === 'string' ? stored[key] : '');
  const canWrite = typeof store.updateGlobal === 'function';

  // Auto: the probe already ran today but the owner mail did not go out. Only the mail is retried.
  if (live && day && str('lastProbeDay') === day && str('lastDigestDay') !== day) {
    const pending = stored && stored.pendingMail && typeof stored.pendingMail === 'object' ? stored.pendingMail : null;
    if (!pending || pending.day !== day || typeof notifyOwner !== 'function') {
      return { skipped: 'already-probed', probed: 0, notified: false };
    }
    let sent = false;
    try {
      await notifyOwner({ subject: String(pending.subject || ''), text: String(pending.text || '') });
      sent = true;
    } catch {
      sent = false;
    }
    if (sent && canWrite) {
      await store.updateGlobal('health', (doc) => {
        doc.lastDigestDay = day;
        doc.pendingMail = null;
        doc.lastRun = { at: new Date(when).toISOString(), mode: healthMode, probed: 0, notified: true };
      });
    }
    return { skipped: null, probed: 0, notified: sent };
  }

  const lastKey = live ? 'lastDigestDay' : 'lastShadowDay';
  const state = { lastDigestDay: str(lastKey) };
  let ledger = null;
  try {
    ledger = store.readLedger(monthKey(when));
  } catch {
    ledger = null;
  }
  // The digest reads its floor and cadences from the search-optimisation settings, not the hub automation settings.
  let seoOps = null;
  try {
    // A store instance has readSettings; the default store is the module namespace, which names it readSeoOpsSettings.
    if (typeof store.readSettings === 'function') seoOps = store.readSettings();
    else if (store === seoStore) seoOps = seoStore.readSeoOpsSettings();
  } catch {
    seoOps = null;
  }
  seoOps = seoOps && typeof seoOps === 'object' ? seoOps : {};
  const open = { ...seoOps, seo: { ...(seoOps.seo || {}), health: { enabled: true, mode: 'auto', paused: null } } };
  // The mail is remembered as it is handed over, so a failed send can be retried without probing again.
  let handed = null;
  const mailer = live && typeof notifyOwner === 'function'
    ? async (mail) => {
      handed = { day, subject: String(mail?.subject || ''), text: String(mail?.text || '') };
      return notifyOwner(mail);
    }
    : null;
  const result = await runDigest({
    sites: list,
    ledger,
    settings: open,
    safeMode: false,
    fetchImpl,
    // Shadow computes and records. It never mails.
    notifyOwner: mailer,
    now,
    state,
    sleep,
  });
  const health = { skipped: result?.skipped || null, probed: result?.probed || 0, notified: result?.notified === true };
  if (!result?.skipped && canWrite) {
    // Shadow has no mail to wait for, so it counts the day as done once the probe has run.
    const doneDay = live ? result?.state?.lastDigestDay : day;
    await store.updateGlobal('health', (doc) => {
      doc[lastKey] = doneDay || doc[lastKey] || '';
      if (live) {
        // The probe is done for the day whether or not the mail went out.
        doc.lastProbeDay = day;
        doc.pendingMail = !health.notified && handed ? handed : null;
      }
      doc.lastRun = { at: new Date(when).toISOString(), mode: healthMode, probed: health.probed, notified: health.notified };
    });
  }
  return health;
}

/**
 * One pass. Returns { ran:false, reason } when held, else { ran:true, audit, health }.
 * A pass that starts while another is still running returns { ran:false, reason:'busy' }, and one that
 * finds the cross-process lease taken returns { ran:false, busy:true }.
 * The audit and the health parts are isolated: a failure in one is reported as { skipped:'error' }
 * and the other still runs. Every dependency is injectable; none of them is touched while the tick is held.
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
  acquire = acquireLease,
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
  if (tickRunning) return { ran: false, reason: 'busy' };
  tickRunning = true;
  let lease = null;
  try {
    // A second hub process holding the lease makes this pass skip, the way a second pass in this process does.
    try {
      lease = await acquire(LEASE_NAME, LEASE_MS);
    } catch {
      lease = null;
    }
    if (!lease) return { ran: false, busy: true };
    const list = Array.isArray(sites) ? sites : loadLiveSites({ store });
    const out = { ran: true, audit: null, health: null };

    if (auditOn) {
      try {
        // The runner skips shadow on its own. The tick records in shadow too, so it hands the runner an open switch.
        const open = { seo: { liveAudit: { enabled: true, mode: 'auto', paused: null } } };
        out.audit = await runAudit({ sites: list, settings: open, safeMode: false, fetchImpl, now, store, sleep });
      } catch {
        out.audit = { skipped: 'error' };
      }
    }

    if (healthOn) {
      try {
        out.health = await runHealthPart({ healthMode, list, store, fetchImpl, now, notifyOwner, runDigest, sleep });
      } catch {
        out.health = { skipped: 'error', probed: 0, notified: false };
      }
    }
    return out;
  } finally {
    tickRunning = false;
    if (lease && typeof lease.release === 'function') {
      try {
        await lease.release();
      } catch {
        // The lease expires on its own.
      }
    }
  }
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
