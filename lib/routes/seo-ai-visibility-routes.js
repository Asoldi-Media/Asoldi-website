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
// not know. Nothing here is cached.
import * as hubData from '../../data/hub.js';
import { getAutomationSettings } from '../../data/automation-settings.js';
import * as salesData from '../../data/sales.js';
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
  if (node.paused) return null;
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

function centsOfUsd(value) {
  const usd = Number(value);
  return Number.isFinite(usd) && usd >= 0 ? Math.round(usd * 100) : null;
}

/** What is spent so far this month, in cents; null when the ledger cannot be read. A missing ledger is 0. */
function spentOf(store, nowMs) {
  let spent = null;
  try {
    const month = new Date(nowMs).toISOString().slice(0, 7);
    const totals = store.readLedger(month)?.totals;
    spent = centsOfUsd(totals?.byPurpose?.aiVisibility ?? 0);
  } catch {
    spent = null;
  }
  return spent;
}

function clientRecordOf(site, store, salesClients) {
  const client = salesClientForSite(site, salesClients());
  return client?.id ? store.readClient(client.id) : null;
}

export function register(app, {
  getSiteByKey = (key) => hubData.getSiteByKey(key),
  settings = getAutomationSettings,
  adminAuth = null,
  store = seoStore,
  clientRecordFor = null,
  salesClients = () => salesData.getSalesClients(),
  now = null,
} = {}) {
  const admin = typeof adminAuth === 'function'
    ? adminAuth
    : (_req, res) => res.status(401).json({ message: 'Unauthorized' });
  const gate = (_req, res, next) => {
    if (!checkMode(readSettings(settings))) return res.status(404).json({ code: 'disabled' });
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
      // A cap or a ledger that cannot be read is null, and the schedule then skips the site as over budget.
      const cap = centsOfUsd(seoSettings?.budgets?.byPurpose?.aiVisibility);
      const spent = spentOf(store, nowMs);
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
