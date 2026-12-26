// Staff preview of the assistant-answer checks for one site. Registered through lib/routes/optional-routes.js.
//
//   GET /api/admin/seo/ai-visibility?siteKey=<key>   { ok, mode, month, calls, checks, skipped, estimatedCents }
//
// Read only. It lists the checks a monthly cycle would make for the site: one question per agreed
// keyword, within what is left of the month's budget. No question is asked, nothing is stored, no
// loop runs it, and no outbound call is made, so it answers in safe mode too. The module that
// would ask the questions does not exist in this build, and the switch takes no mode that could.
// The admin check runs first, so a caller who is not signed in gets 401 whether the switch is on
// or off. With a session the route answers 404 { code: 'disabled' } while seo.aiVisibility is off,
// paused, or set to anything but shadow, and 404 { code: 'unknown-site' } for a key the hub does
// not know. The answers after the admin check carry Cache-Control: no-store; the 401 is the
// admin check's own answer and is left as it is.
//
// The agreed keywords come from the client record. The sales list is read only through the
// injectable salesClients function, because the sales store's own reader may write a migration
// back to its file. When none is injected the site has no client record here and is skipped as
// no_keywords. An injected clientRecordFor replaces the whole lookup.
//
// What is checked against the budget, read the way the spend ledger reads its caps: the purpose
// cap (budgets.byPurpose.aiVisibility, required), the monthly cap (budgets.monthlyUsd) against all
// spend of the month, the per-site cap (budgets.perSiteMonthlyUsd for the site's tier) against
// what is booked for the site, and the balance floor (balanceFloorUsd) against the last known
// balance. A cap that is not set is not applied, except the purpose cap. A set value that is not a
// non-negative number or a plain decimal string, or a ledger that cannot be read, is an unreadable
// budget and the site is skipped as cap. The ledger counts a cap as reached when spend plus the
// next call equals it; this preview lists checks up to and including the cap.
import * as hubData from '../../data/hub.js';
import { getAutomationSettings } from '../../data/automation-settings.js';
import { salesClientForSite } from '../local-blog-brief.js';
import { planAiVisibilityCycle } from '../seo-ops/ai-visibility.js';
import * as seoStore from '../seo-ops/store.js';

const KEY_RE = /^[A-Za-z0-9._:-]{1,80}$/;
const OSLO_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Oslo', year: 'numeric', month: '2-digit', day: '2-digit' });
// What one answer costs, in cents, for the estimate shown to staff.
const CENTS_PER_CHECK = 2;

function readSettings(getSettings) {
  try {
    return typeof getSettings === 'function' ? getSettings() : getSettings;
  } catch {
    return null;
  }
}

/** 'shadow' while the switch is on, not paused and in shadow; null otherwise (any other mode is off). */
function checkMode(settings) {
  const node = settings?.seo?.aiVisibility;
  if (!node || typeof node !== 'object' || Array.isArray(node) || node.enabled !== true) return null;
  // The settings validator takes null, undefined or false as not paused and a reason object as
  // paused. Any other value is read as paused, so a value it would refuse never switches the route on.
  if (node.paused !== null && node.paused !== undefined && node.paused !== false) return null;
  return node.mode === 'shadow' ? 'shadow' : null;
}

function clockOf(now) {
  const value = typeof now === 'function' ? now() : now;
  return value ?? Date.now();
}

function toMs(value) {
  if (typeof value === 'number') return value;
  if (value instanceof Date) return value.getTime();
  return Date.parse(String(value ?? ''));
}

/** Europe/Oslo calendar month (YYYY-MM) of an instant; '' when it is not one. */
function osloMonth(value) {
  const ms = toMs(value);
  if (!Number.isFinite(ms)) return '';
  return OSLO_DAY.format(new Date(ms)).slice(0, 7);
}

/** The Europe/Oslo month of the newest stored check; '' when there is none. */
function lastCheckMonth(doc) {
  const rows = Array.isArray(doc?.aiVisibility?.checks) ? doc.aiVisibility.checks : [];
  let newest = NaN;
  for (const row of rows) {
    const at = toMs(row && typeof row === 'object' ? row.at : '');
    if (Number.isFinite(at) && !(at <= newest)) newest = at;
  }
  return Number.isFinite(newest) ? osloMonth(newest) : '';
}

/** Cents of a dollar amount; null unless it is a finite non-negative number or a plain decimal string. */
function centsOfUsd(value) {
  let usd = null;
  if (typeof value === 'number') usd = value;
  else if (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value)) usd = Number(value);
  return Number.isFinite(usd) && usd >= 0 ? Math.round(usd * 100) : null;
}

/** Cents spent under one total; a total that is not there is 0, one that is there but unreadable is null. */
function spentCents(value) {
  return value === undefined ? 0 : centsOfUsd(value);
}

function ownValue(object, key) {
  return object && typeof object === 'object' && key && Object.prototype.hasOwnProperty.call(object, key) ? object[key] : undefined;
}

/**
 * The totals and the last known balance of this month's ledger; null when it cannot be read. A missing ledger is empty.
 * The ledger files are named by the UTC month, the way the ledger books them, while the checks below are counted by
 * the Oslo month. For a few hours around a month change the two differ on purpose: the spend is read from the file
 * the ledger is writing to, not from the calendar month the cycle is counted in.
 */
function readLedgerOf(store, nowMs) {
  try {
    const month = new Date(nowMs).toISOString().slice(0, 7);
    const doc = store.readLedger(month);
    return { totals: doc?.totals, balance: doc?.balance };
  } catch {
    return null;
  }
}

/** Cents left under one cap: undefined when no cap is set, null when the cap or the spend cannot be read. */
function leftUnder(capValue, spentValue) {
  if (capValue === undefined) return undefined;
  const cap = centsOfUsd(capValue);
  const spent = spentCents(spentValue);
  return cap === null || spent === null ? null : cap - spent;
}

/**
 * { spent, cap } in cents for the schedule: spent is what the purpose has booked, and cap is that
 * plus the room left under the tightest cap that applies. Both are null when anything is unreadable.
 */
function budgetOf({ seoSettings, ledger, siteKey, tierId }) {
  const unreadable = { spent: null, cap: null };
  if (!ledger) return unreadable;
  const budgets = seoSettings?.budgets;
  const totals = ledger.totals;
  const spent = spentCents(totals?.byPurpose?.aiVisibility);
  const purposeCap = centsOfUsd(budgets?.byPurpose?.aiVisibility);
  if (spent === null || purposeCap === null) return unreadable;
  const rooms = [purposeCap - spent];
  const more = [
    leftUnder(budgets?.monthlyUsd, totals?.usd),
    tierId ? leftUnder(ownValue(budgets?.perSiteMonthlyUsd, tierId), ownValue(totals?.bySite, siteKey)) : undefined,
  ];
  const floorValue = seoSettings?.balanceFloorUsd;
  if (floorValue !== undefined) {
    const floor = centsOfUsd(floorValue);
    if (floor === null) return unreadable;
    if (ledger.balance !== null && ledger.balance !== undefined) {
      const balance = centsOfUsd(ledger.balance?.usd);
      if (balance === null) return unreadable;
      more.push(balance - floor);
    }
  }
  for (const room of more) {
    if (room === null) return unreadable;
    if (room !== undefined) rooms.push(room);
  }
  return { spent, cap: spent + Math.max(0, Math.min(...rooms)) };
}

function clientRecordOf(site, store, salesClients) {
  // Without an injected list there is no safe reader: the sales store's own one may write.
  if (typeof salesClients !== 'function') return null;
  const client = salesClientForSite(site, salesClients());
  return client?.id ? store.readClient(client.id) : null;
}

export function register(app, {
  getSiteByKey = (key) => hubData.getSiteByKey(key),
  settings = getAutomationSettings,
  adminAuth = null,
  store = seoStore,
  clientRecordFor = null,
  salesClients = null,
  now = null,
} = {}) {
  const admin = typeof adminAuth === 'function'
    ? adminAuth
    : (_req, res) => res.status(401).json({ message: 'Unauthorized' });
  const gate = (_req, res, next) => {
    if (!checkMode(readSettings(settings))) {
      res.set('Cache-Control', 'no-store');
      return res.status(404).json({ code: 'disabled' });
    }
    return next();
  };

  app.get('/api/admin/seo/ai-visibility', admin, gate, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const siteKey = typeof req.query?.siteKey === 'string' ? req.query.siteKey.trim() : '';
    if (!KEY_RE.test(siteKey)) return res.status(400).json({ message: 'siteKey is required.' });
    try {
      const site = getSiteByKey(siteKey);
      if (!site) return res.status(404).json({ code: 'unknown-site' });
      const nowMs = toMs(clockOf(now));
      // The Oslo month names the cycle; the ledger read further down uses the UTC month of its file names.
      const month = osloMonth(nowMs);
      // The stored document is keyed by the site's current key, which differs from an old alias.
      const current = typeof site.site_key === 'string' && KEY_RE.test(site.site_key) ? site.site_key : siteKey;
      const siteDoc = store.readSite(current);
      let record = null;
      try {
        record = typeof clientRecordFor === 'function' ? clientRecordFor(site) : clientRecordOf(site, store, salesClients);
      } catch {
        record = null;
      }
      let seoSettings = null;
      try {
        seoSettings = store.readSeoOpsSettings();
      } catch {
        seoSettings = null;
      }
      // A cap, a spend or a ledger that cannot be read is null, and the schedule then skips the site as over budget.
      const tierId = String(site.sitePlan?.tierId || site.websitePlan || '').trim().slice(0, 40);
      const { spent, cap } = budgetOf({ seoSettings, ledger: readLedgerOf(store, nowMs), siteKey: current, tierId });
      const result = planAiVisibilityCycle({
        sites: [{
          siteId: current,
          agreedKeywords: Array.isArray(record?.agreedKeywords) ? record.agreedKeywords : [],
          location: site.location || site.locationLabel || record?.planSummary?.town || '',
          language: site.language || site.locale || '',
          lastAiCheckMonth: lastCheckMonth(siteDoc),
        }],
        month,
        settings: {
          aiVisibility: {
            enabled: true,
            engines: seoSettings?.aiVisibility?.engines,
            centsPerCheck: CENTS_PER_CHECK,
          },
        },
        ledgerSpentCents: spent,
        capCents: cap,
      });
      return res.json({
        ok: true,
        mode: 'shadow',
        month,
        calls: 0,
        checks: result.checks,
        skipped: result.skipped,
        estimatedCents: result.checks.length * CENTS_PER_CHECK,
      });
    } catch {
      return res.status(500).json({ message: 'Could not build the preview.' });
    }
  });
}
