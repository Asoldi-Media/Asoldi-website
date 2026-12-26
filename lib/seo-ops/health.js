/**
 * SEO health for the sites the hub already stores, plus the daily owner digest.
 *
 * computeSeoHealth is pure. runSeoHealthDigest probes live sites (60 at most, one
 * request a second) and calls notifyOwner once per Oslo day, and only when the
 * digest has something to say. Safe mode returns before any fetch or send.
 * A site is included only when the health-probe feature key allows it.
 */
import { osloYmd } from './blog-queue.js';
import { seoFeaturesForSite, seoJobAllowed } from './features.js';
import { probeSeoLive } from './live-probe.js';
import { isSafeModeActive } from '../safe-mode.js';
import { defaultSeoOpsSettings } from './store.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const STALE_PULL_MS = 48 * HOUR_MS;
const WINDOW_30_MS = 30 * DAY_MS;
const WINDOW_14_MS = 14 * DAY_MS;
const WINDOW_7_MS = 7 * DAY_MS;
const DIGEST_LINES = 40;
const MAX_PROBES = 60;
const ACK_STATUSES = new Set(['published', 'pending-client', 'ack-failed']);
const JOB_IDS = Object.freeze([
  'rank-tracker.maps', 'rank-tracker.organic', 'report', 'blog-scheduler', 'local-pack', 'ai-visibility', 'live-audit',
]);
const SEVERITY_ORDER = ['high', 'medium', 'low'];
const SEVERITY_LABEL = { high: 'Høy', medium: 'Middels', low: 'Lav' };

function asMs(now) {
  if (now instanceof Date) return now.getTime();
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  const parsed = Date.parse(String(now ?? ''));
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function round6(value) {
  return Math.round((Number(value) || 0) * 1e6) / 1e6;
}

function siteKeyOf(site) {
  return String(site?.site_key || site?.siteKey || site?.id || site?.key || '').trim();
}

function alertSiteKey(site) {
  return siteKeyOf(site) || null;
}

function isLive(site) {
  return site?.live === true || site?.status === 'live';
}

function floorUsd(settings) {
  const value = Number(settings?.balanceFloorUsd);
  if (Number.isFinite(value)) return value;
  return Number(defaultSeoOpsSettings().balanceFloorUsd) || 0;
}

function ledgerDocs(ledger) {
  if (!ledger) return [];
  if (Array.isArray(ledger)) return ledger.filter(Boolean);
  if (Array.isArray(ledger.months)) return ledger.months.filter(Boolean);
  return [ledger];
}

function inWindow(at, now, span) {
  return Number.isFinite(at) && at <= now && at > now - span;
}

function pullMs(item) {
  if (!item || typeof item !== 'object') return NaN;
  if (item.ackedAt) return NaN;
  if (ACK_STATUSES.has(item.status)) return NaN;
  if (item.pulledAt) {
    const pulled = Date.parse(item.pulledAt);
    if (Number.isFinite(pulled)) return pulled;
  }
  if (item.status !== 'delivered') return NaN;
  const rows = Array.isArray(item.statuses) ? item.statuses : [];
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (rows[i]?.status !== 'delivered') continue;
    const at = Date.parse(rows[i].at || '');
    if (Number.isFinite(at)) return at;
  }
  return Date.parse(item.updatedAt || item.createdAt || '');
}

function stalePulls(site, now) {
  const seen = new Set();
  const moments = [];
  const lists = [site?.blogQueue, site?.pulls, site?.blogPulls];
  for (const list of lists) {
    for (const item of Array.isArray(list) ? list : []) {
      const id = item?.id ? String(item.id) : '';
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      const at = pullMs(item);
      if (Number.isFinite(at) && now - at > STALE_PULL_MS) moments.push(at);
    }
  }
  return moments;
}

function rankCadence(site, settings) {
  const tier = site?.sitePlan?.tierId || site?.websitePlan || site?.tierId || '';
  const days = Number(settings?.rankCadenceDays?.[tier]);
  if (Number.isFinite(days) && days > 0) return days;
  const fallback = Number(defaultSeoOpsSettings().rankCadenceDays?.[tier]);
  return Number.isFinite(fallback) && fallback > 0 ? fallback : 14;
}

function cadenceDays(site, settings, job) {
  if (job === 'rank-tracker.organic' || job === 'rank-tracker.maps') return rankCadence(site, settings);
  if (job === 'report') {
    try {
      return seoFeaturesForSite(site).reports === 'advanced' ? 7 : 14;
    } catch {
      return 14;
    }
  }
  if (job === 'blog-scheduler') {
    const perWeek = Number(settings?.blog?.defaultPostsPerWeek);
    const posts = Number.isFinite(perWeek) && perWeek > 0 ? perWeek : (Number(defaultSeoOpsSettings().blog?.defaultPostsPerWeek) || 1);
    return 7 / posts;
  }
  if (job === 'ai-visibility') {
    const days = Number(settings?.aiVisibility?.cadenceDays);
    if (Number.isFinite(days) && days > 0) return days;
    return Number(defaultSeoOpsSettings().aiVisibility?.cadenceDays) || 30;
  }
  return 30;
}

function dueIn30(cadence) {
  if (!Number.isFinite(cadence) || cadence <= 0) return 0;
  return Math.floor(30 / cadence);
}

function summarizeRuns(runs, cadence, now) {
  let last = null;
  let done = 0;
  for (const run of runs) {
    if (!run?.ok || !Number.isFinite(run.at) || run.at > now) continue;
    if (last == null || run.at > last) last = run.at;
    if (inWindow(run.at, now, WINDOW_30_MS)) done += 1;
  }
  return { lastSuccess: last == null ? null : new Date(last).toISOString(), due: dueIn30(cadence), done };
}

function rowsOf(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  if (Array.isArray(value.runs)) return value.runs;
  if (Array.isArray(value.checks)) return value.checks;
  if (Array.isArray(value.snapshots)) return value.snapshots;
  if (value.at || value.ranAt || value.generatedAt) return [value];
  return [];
}

function runFrom(row, atFields) {
  const at = Date.parse(atFields.map((field) => row?.[field]).find((value) => value) || '');
  return { at, ok: row?.ok !== false && row?.status !== 'failed' };
}

function liveAuditRuns(value) {
  if (!value || typeof value !== 'object') return [];
  const history = Array.isArray(value) ? value : (Array.isArray(value.history) ? value.history : []);
  const rows = history.map((row) => runFrom(row, ['checkedAt', 'at', 'ranAt', 'generatedAt']));
  if (Array.isArray(value)) return rows;
  const own = runFrom(value, ['checkedAt', 'at', 'ranAt', 'generatedAt']);
  const seen = new Set(rows.map((run) => run.at).filter((at) => Number.isFinite(at)));
  if (Number.isFinite(own.at) && !seen.has(own.at)) rows.push(own);
  return rows;
}

function openReportFailures(reports) {
  const rows = [];
  for (const report of Array.isArray(reports) ? reports : []) {
    if (!report) continue;
    rows.push({
      at: Date.parse(report.generatedAt || report.at || ''),
      failed: report.status === 'failed' || report.ok === false,
      report,
    });
  }
  return rows.filter((row) => {
    if (!row.failed) return false;
    if (!Number.isFinite(row.at)) return true;
    return !rows.some((other) => !other.failed && Number.isFinite(other.at) && other.at > row.at);
  });
}

function countsForKind(snap, kind) {
  const keywords = Array.isArray(snap?.keywords) ? snap.keywords : null;
  if (!keywords || !keywords.length) return true;
  return keywords.some((keyword) => keyword && keyword[kind] != null);
}

function runsFor(site, job) {
  if (job === 'rank-tracker.organic' || job === 'rank-tracker.maps') {
    const kind = job.endsWith('maps') ? 'maps' : 'organic';
    return (Array.isArray(site?.ranks?.snapshots) ? site.ranks.snapshots : [])
      .filter((snap) => countsForKind(snap, kind))
      .map((snap) => runFrom(snap, ['ranAt', 'at']));
  }
  if (job === 'report') return (Array.isArray(site?.reports) ? site.reports : []).map((row) => runFrom(row, ['generatedAt', 'at']));
  if (job === 'blog-scheduler') {
    return (Array.isArray(site?.blogQueue) ? site.blogQueue : []).map((item) => ({
      at: Date.parse(item?.createdAt || ''),
      ok: item?.status !== 'failed',
    }));
  }
  if (job === 'ai-visibility') return rowsOf(site?.aiVisibility).map((row) => runFrom(row, ['at', 'ranAt']));
  if (job === 'local-pack') return rowsOf(site?.localPack).map((row) => runFrom(row, ['at', 'ranAt']));
  if (job === 'live-audit') return liveAuditRuns(site?.liveAudit);
  return [];
}

function jobAllowed(site, job) {
  try {
    return seoJobAllowed(site, job).allowed === true;
  } catch {
    return false;
  }
}

function jobsFor(site, settings, now) {
  const jobs = {};
  for (const job of JOB_IDS) {
    const runs = runsFor(site, job);
    if (!jobAllowed(site, job) && !runs.length) continue;
    jobs[job] = summarizeRuns(runs, cadenceDays(site, settings, job), now);
  }
  return jobs;
}

function probeView(probe) {
  if (!probe || typeof probe !== 'object') return null;
  const alerts = Array.isArray(probe.alerts) ? probe.alerts.filter((item) => item && item.code) : [];
  return { ok: probe.ok === true, alerts };
}

function pushAlert(alerts, siteKey, code, severity, message) {
  alerts.push({ siteKey: siteKey || null, code, severity, message });
}

function recent(at, now, span = WINDOW_30_MS) {
  if (!at) return true;
  const ms = Date.parse(String(at));
  if (!Number.isFinite(ms)) return true;
  return inWindow(ms, now, span);
}

function capSiteKey(alert) {
  if (alert?.siteKey) return String(alert.siteKey);
  const key = String(alert?.key || '');
  return key.startsWith('site:') ? key.slice(5) : null;
}

function ledgerBalance(docs) {
  let best = null;
  let bestAt = -1;
  for (const doc of docs) {
    const value = Number(doc?.balance?.usd ?? doc?.balanceUsd);
    if (!Number.isFinite(value)) continue;
    const at = Date.parse(doc?.balance?.at || '') || 0;
    if (best == null || at >= bestAt) {
      best = value;
      bestAt = at;
    }
  }
  return best;
}

function emptyLedger(settings) {
  return { balanceUsd: null, floorUsd: round6(floorUsd(settings)), burnPerDay: 0, projectedFloorDate: null, daysToFloor: null };
}

/**
 * @param {{ sites?: object[], ledger?: object|object[]|null, settings?: object|null, now?: Date|number|string }} [input]
 */
export function computeSeoHealth({ sites, ledger, settings, now } = {}) {
  const clock = asMs(now);
  const list = Array.isArray(sites) ? sites.filter((site) => site && typeof site === 'object') : [];
  const docs = ledgerDocs(ledger);
  const alerts = [];
  const capHits = [];
  const siteRows = [];

  for (const site of list) {
    const siteKey = alertSiteKey(site);
    const probe = probeView(site.probe || site.liveProbe);
    siteRows.push({ siteKey: siteKey || '', jobs: jobsFor(site, settings, clock), probe });
    const noindex = (probe?.alerts || []).some((item) => item.code === 'noindex-header' || item.code === 'noindex-meta');
    if (noindex) pushAlert(alerts, siteKey, 'live-noindex', 'high', 'Nettstedet svarer med noindex.');
    const stale = stalePulls(site, clock).length;
    if (stale > 0) {
      pushAlert(alerts, siteKey, 'stale-pull', 'medium', `${stale} blogginnlegg er hentet uten bekreftelse i over 48 timer.`);
    }
    for (const row of openReportFailures(site.reports)) {
      if (!recent(row.report.generatedAt || row.report.at, clock)) continue;
      pushAlert(alerts, siteKey, 'report-failed', 'medium', 'En rapport feilet.');
    }
    for (const hit of Array.isArray(site.llmCapHits) ? site.llmCapHits : []) {
      if (!hit || !recent(hit.at, clock, WINDOW_7_MS)) continue;
      const key = hit.siteKey ? String(hit.siteKey) : siteKey;
      capHits.push({ key: 'llm', siteKey: key, at: hit.at || null });
      pushAlert(alerts, key, 'cap-hit', 'medium', 'Et forbrukstak er nådd.');
    }
  }

  for (const doc of docs) {
    for (const hit of Array.isArray(doc?.llmCapHits) ? doc.llmCapHits : []) {
      if (!hit || !recent(hit.at, clock, WINDOW_7_MS)) continue;
      capHits.push({ key: 'llm', siteKey: hit.siteKey ? String(hit.siteKey) : null, at: hit.at || null });
      pushAlert(alerts, hit.siteKey || null, 'cap-hit', 'medium', 'Et forbrukstak er nådd.');
    }
    for (const item of Array.isArray(doc?.alerts) ? doc.alerts : []) {
      if (!item || !recent(item.at, clock, WINDOW_7_MS)) continue;
      const key = capSiteKey(item);
      capHits.push({ key: String(item.key || item.kind || 'cap'), siteKey: key, at: item.at || null });
      pushAlert(alerts, key, 'cap-hit', 'medium', 'Et forbrukstak er nådd.');
    }
  }
  for (const hit of Array.isArray(settings?.llmCapHits) ? settings.llmCapHits : []) {
    if (!hit || !recent(typeof hit === 'string' ? hit : hit.at, clock, WINDOW_7_MS)) continue;
    const key = typeof hit === 'object' && hit?.siteKey ? String(hit.siteKey) : null;
    capHits.push({ key: 'llm', siteKey: key, at: typeof hit === 'object' ? hit.at || null : hit });
    pushAlert(alerts, key, 'cap-hit', 'medium', 'Et forbrukstak er nådd.');
  }

  const balance = ledgerBalance(docs);
  const floor = floorUsd(settings);
  let spent = 0;
  for (const doc of docs) {
    for (const entry of Array.isArray(doc?.entries) ? doc.entries : []) {
      const at = Date.parse(entry?.at || '');
      const cost = Number(entry?.costUsd ?? entry?.usd);
      if (!inWindow(at, clock, WINDOW_14_MS) || !Number.isFinite(cost) || cost <= 0) continue;
      spent += cost;
    }
  }
  const burnPerDay = round6(spent / 14);
  let projectedFloorDate = null;
  let daysToFloor = null;
  if (burnPerDay > 0 && balance != null) {
    daysToFloor = round6((balance - floor) / burnPerDay);
    projectedFloorDate = new Date(clock + ((balance - floor) / burnPerDay) * DAY_MS).toISOString().slice(0, 10);
    if (daysToFloor <= 7) {
      const message = daysToFloor <= 0
        ? 'Saldoen er på eller under gulvet.'
        : `Saldoen når gulvet ${projectedFloorDate}.`;
      pushAlert(alerts, null, 'balance-projected-floor', 'high', message);
    }
  }

  return {
    generatedAt: new Date(clock).toISOString(),
    sites: siteRows,
    ledger: {
      balanceUsd: balance == null ? null : round6(balance),
      floorUsd: round6(floor),
      burnPerDay,
      projectedFloorDate,
      daysToFloor,
    },
    capHits,
    alerts,
  };
}

function publicSiteKey(value) {
  const key = String(value ?? '').trim();
  if (!key || key.length > 80 || /[@\s./:\\]/.test(key)) return '';
  return key;
}

function publicMessage(value) {
  return String(value ?? '')
    .replace(/\b[\w.+-]+@[\w.-]+\b/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
}

function digestLine(item) {
  const key = publicSiteKey(item.siteKey);
  const message = publicMessage(item.message || item.code);
  return key ? `- ${key}: ${message}` : `- ${message}`;
}

function subjectFor(count) {
  return `SEO-helse: ${count} ${count === 1 ? 'varsel' : 'varsler'}`;
}

/** Norwegian bokmål. Null when there is nothing to send. At most 40 lines. */
export function buildOwnerDigest(health) {
  const alerts = Array.isArray(health?.alerts) ? health.alerts.filter((item) => item && item.code) : [];
  if (!alerts.length) return null;
  const groups = new Map(SEVERITY_ORDER.map((severity) => [severity, []]));
  for (const item of alerts) {
    const severity = groups.has(item.severity) ? item.severity : 'medium';
    groups.get(severity).push(item);
  }
  const full = ['SEO-helse', ''];
  for (const severity of SEVERITY_ORDER) {
    const items = groups.get(severity);
    if (!items.length) continue;
    full.push(SEVERITY_LABEL[severity]);
    for (const item of items) full.push(digestLine(item));
  }
  if (full.length <= DIGEST_LINES) return { subject: subjectFor(alerts.length), text: full.join('\n') };
  const lines = ['SEO-helse', ''];
  let used = 0;
  for (const severity of SEVERITY_ORDER) {
    const items = groups.get(severity);
    if (!items.length) continue;
    if (lines.length + 1 >= DIGEST_LINES) break;
    lines.push(SEVERITY_LABEL[severity]);
    for (const item of items) {
      if (lines.length + 1 >= DIGEST_LINES) break;
      lines.push(digestLine(item));
      used += 1;
    }
  }
  const hidden = alerts.length - used;
  if (hidden > 0) {
    const last = lines[lines.length - 1];
    if (last === 'Høy' || last === 'Middels' || last === 'Lav') lines.pop();
    lines.push(`Og ${hidden} varsler til.`);
  }
  return { subject: subjectFor(alerts.length), text: lines.slice(0, DIGEST_LINES).join('\n') };
}

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function healthGate(settings) {
  const node = settings?.seo?.health;
  if (!node || typeof node !== 'object' || node.enabled !== true) return 'off';
  if (node.paused) return 'paused';
  if (node.mode === 'shadow') return 'shadow';
  return 'on';
}

/**
 * Probes live sites, then sends the digest at most once per Oslo day.
 * In safe mode nothing is fetched and nothing is sent.
 * The runner is off unless settings.seo.health.enabled is true. Paused and shadow skip too.
 * @returns {Promise<object>}
 */
export async function runSeoHealthDigest({
  sites,
  ledger = null,
  settings = null,
  safeMode = null,
  fetchImpl = null,
  notifyOwner = null,
  now = Date.now(),
  state = null,
  sleep = null,
} = {}) {
  const safe = typeof safeMode === 'boolean' ? safeMode : isSafeModeActive();
  if (safe) return { skipped: 'safe-mode' };
  const gate = healthGate(settings);
  if (gate !== 'on') return { skipped: gate };
  const list = Array.isArray(sites) ? sites.filter((site) => site && typeof site === 'object') : [];
  if (!list.some((site) => jobAllowed(site, 'health-probe'))) return { skipped: 'feature-off' };

  const day = osloYmd(asMs(now));
  // A missing state means no dedupe: every call may probe and notify.
  const digestState = state && typeof state === 'object' && !Array.isArray(state) ? state : null;
  if (digestState && day && digestState.lastDigestDay === day) {
    return { skipped: 'already-sent', notified: false, probed: 0, state: digestState };
  }

  const prepared = list.map((site) => ({ ...site }));
  const wait = typeof sleep === 'function' ? sleep : delay;
  const paceState = { n: 0 };
  const pace = async () => {
    if (paceState.n > 0) await wait(1000);
    paceState.n += 1;
  };
  let probed = 0;
  for (const site of prepared) {
    if (probed >= MAX_PROBES) break;
    if (!isLive(site) || ['cancelled', 'canceled'].includes(String(site.deliveryPhase || '').toLowerCase()) || site.hubServicesActive === false || !jobAllowed(site, 'health-probe')) continue;
    probed += 1;
    try {
      site.probe = await probeSeoLive({ site, fetchImpl, now, pace });
    } catch {
      site.probe = { ok: false, alerts: [{ code: 'unreachable', detail: 'Probe failed.' }] };
    }
  }

  const health = computeSeoHealth({ sites: prepared, ledger, settings, now });
  const digest = buildOwnerDigest(health);
  let notified = false;
  if (digest && typeof notifyOwner === 'function' && (!digestState || digestState.lastDigestDay !== day)) {
    try {
      await notifyOwner({ subject: digest.subject, text: digest.text });
      notified = true;
    } catch {
      notified = false;
    }
  }
  if (digestState && day && (notified || !digest)) digestState.lastDigestDay = day;
  return { health, digest, notified, probed, state: digestState };
}
