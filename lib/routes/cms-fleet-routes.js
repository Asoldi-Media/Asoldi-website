// CMS fleet monitor routes (Superadmin). Registered through lib/routes/optional-routes.js.
//
//   GET  /api/admin/cms-fleet           switches, every CMS site evaluated now (contact, block hits,
//                                       conflicts, migrations, last health ping, proposal state and why
//                                       a site is not proposed), the proposals, the last review and
//                                       digest, and the last flips. Reads only.
//   POST /api/admin/cms-fleet/flip      { siteIds?: [id], all?: true, reason? }: featureEnforcement
//                                       'on' for the listed sites (each must be in 'log'), or with
//                                       all for every current proposal nobody dismissed
//   POST /api/admin/cms-fleet/revert    { siteId, reason? }: back from 'on' to 'log'
//   POST /api/admin/cms-fleet/dismiss   { siteId, reason? }: an objection to a proposal (no bulk flip
//                                       and no automatic apply for it)
//
//   GET  /api/admin/cms-fleet/rollout  the staged rollout card: the switch, the last job the Maker reported
//                                       (state, batches, stop reason), the older jobs and the last health
//                                       ping of each site in the job. Reads only.
//   POST /api/admin/cms-fleet/rollout/record  { job }: the operator browser relays the Maker's rollout
//                                       job; the hub keeps a bounded record (no personal data). The hub
//                                       never starts, pushes or reverts anything: that is the Maker's.
// The two rollout routes answer 404 { code: 'disabled' } while cmsFleetRollout is off or paused (after the
// Superadmin check, so no token is still 401) and write nothing.
//
// Every route needs the Superadmin token (401 without it). They act only on a Superadmin request and
// work whatever the cmsFleet switches say; the background jobs live in lib/cms-fleet-monitor.js.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dismissProposal, evaluateSite, fleetOverview, flipSites, readFleetState } from '../cms-fleet-monitor.js';
import { readCmsFeatureSettings } from '../../data/cms-feature-settings.js';
import { updateJsonLocked } from '../../data/atomic-json.js';
import { getAutomationSettings } from '../../data/automation-settings.js';
import { getPersistentDataDir } from '../../data/storage-path.js';

const MAX_SITE_IDS = 500;

// ---------------------------------------------------------------- rollout record
export const ROLLOUT_FILE = 'cms-fleet-rollout.json';
export const ROLLOUT_JOBS_KEPT = 20;
const MAX_BATCHES = 60;
const MAX_REPOS_PER_BATCH = 20;
const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const SHA_RE = /^[0-9a-f]{7,40}$/;
const VERSION_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}(?:[-+][0-9A-Za-z.-]{1,30})?$/;
const WORD_RE = /^[a-z][a-z0-9_-]{0,39}$/;

export function rolloutRecordPath({ dataDir } = {}) {
  return join(dataDir || getPersistentDataDir(), ROLLOUT_FILE);
}

function plain(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function word(value) {
  const v = String(value ?? '').trim().toLowerCase();
  return WORD_RE.test(v) ? v : '';
}

function isoTime(value) {
  const t = Date.parse(String(value ?? ''));
  return Number.isFinite(t) ? new Date(t).toISOString() : '';
}

function repoList(value) {
  if (!Array.isArray(value)) return [];
  return value.map((repo) => String(repo ?? '').trim()).filter((repo) => REPO_RE.test(repo)).slice(0, MAX_REPOS_PER_BATCH);
}

/**
 * One job as the Maker reports it -> the stored shape: a fixed list of fields, each cut to its type.
 * Anything else the request carries is dropped. Returns null without a usable job id.
 */
export function normalizeRolloutJob(raw) {
  if (!plain(raw)) return null;
  const jobId = String(raw.jobId ?? raw.id ?? '').trim();
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(jobId)) return null;
  const job = { jobId, state: word(raw.state) || 'unknown' };
  const sha = String(raw.sha ?? '').trim().toLowerCase();
  if (SHA_RE.test(sha)) job.sha = sha;
  for (const field of ['targetVersion', 'fromVersion', 'revertTarget']) {
    const v = String(raw[field] ?? '').trim();
    if (VERSION_RE.test(v)) job[field] = v;
  }
  const stopRule = word(raw.stopRule);
  if (stopRule) job.stopRule = stopRule;
  if (raw.stopReason) job.stopReason = String(raw.stopReason).replace(/[\r\n]+/g, ' ').trim().slice(0, 300);
  if (raw.needsDeveloperRestore === true) job.needsDeveloperRestore = true;
  if (raw.window && plain(raw.window)) {
    const from = isoTime(raw.window.from);
    const to = isoTime(raw.window.to);
    if (from && to) job.window = { from, to };
  }
  const canary = repoList([raw.canary?.repo ?? raw.canary])[0];
  if (canary) job.canary = { repo: canary, state: word(raw.canary?.state) || 'unknown' };
  job.batches = (Array.isArray(raw.batches) ? raw.batches : []).filter(plain).slice(0, MAX_BATCHES).map((batch, i) => {
    const row = { index: Number.isInteger(batch.index) && batch.index >= 0 && batch.index < 1000 ? batch.index : i + 1, state: word(batch.state) || 'unknown', repos: repoList(batch.repos) };
    const firstBackup = isoTime(batch.firstBackup);
    if (firstBackup) row.firstBackup = firstBackup;
    return row;
  });
  const startedAt = isoTime(raw.startedAt);
  if (startedAt) job.startedAt = startedAt;
  job.updatedAt = isoTime(raw.updatedAt) || new Date().toISOString();
  return job;
}

export function normalizeRolloutRecord(raw) {
  const source = plain(raw) ? raw : {};
  const jobs = (Array.isArray(source.jobs) ? source.jobs : []).map(normalizeRolloutJob).filter(Boolean).slice(-ROLLOUT_JOBS_KEPT);
  return { version: 1, jobs };
}

export function readRolloutRecord({ dataDir } = {}) {
  try {
    return normalizeRolloutRecord(JSON.parse(readFileSync(rolloutRecordPath({ dataDir }), 'utf8')));
  } catch {
    return normalizeRolloutRecord(null);
  }
}

/** Stores a job: a job with the same id is replaced (a later report wins), a new id is appended. */
export function recordRolloutJob(job, { dataDir } = {}) {
  updateJsonLocked(rolloutRecordPath({ dataDir }), (current) => {
    const record = normalizeRolloutRecord(current);
    const rest = record.jobs.filter((row) => row.jobId !== job.jobId);
    return { version: 1, jobs: [...rest, job].slice(-ROLLOUT_JOBS_KEPT) };
  });
}

/** The cmsFleetRollout switch as a state: 'off' | 'paused' | 'shadow' (card reads only) | 'auto' (card also controls). */
export function rolloutSwitch({ dataDir } = {}) {
  try {
    const node = getAutomationSettings({ dataDir }).cmsFleetRollout;
    if (!plain(node) || node.enabled !== true) return 'off';
    if (plain(node.paused)) return 'paused';
    return node.mode === 'auto' ? 'auto' : 'shadow';
  } catch {
    return 'off';
  }
}

/** The last wake ping per repo of a job: ok, failing or unknown (no ping stored). Reads the monitor state only. */
export function jobHealth(job, { hub, dataDir } = {}) {
  const repos = new Set();
  if (job?.canary?.repo) repos.add(job.canary.repo);
  for (const batch of job?.batches || []) for (const repo of batch.repos) repos.add(repo);
  const state = readFleetState({ dataDir });
  const sites = typeof hub?.getAllSites === 'function' ? hub.getAllSites() : [];
  const byRepo = new Map();
  for (const site of sites) {
    const repo = String(site?.cms?.githubRepo || '').trim().toLowerCase();
    if (repo) byRepo.set(repo, site.id);
  }
  const out = {};
  for (const repo of repos) {
    const wake = state.sites[byRepo.get(repo.toLowerCase())]?.wake;
    out[repo] = !plain(wake) || !wake.at ? { badge: 'unknown' } : { badge: wake.ok === true ? 'ok' : 'failing', at: String(wake.at).slice(0, 40) };
  }
  return out;
}

function bodyOf(req) {
  return req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
}

function text(value, max = 300) {
  return String(value ?? '').trim().slice(0, max);
}

function actor(req) {
  return `admin:${text(req.admin?.username || 'admin', 100)}`;
}

/** Runs a synchronous handler and answers 500 when it throws (a sites.json lock that timed out). */
function guarded(handler) {
  return (req, res) => {
    try {
      handler(req, res);
    } catch (error) {
      res.status(500).json({ message: text(error?.message || error, 200) || 'Failed' });
    }
  };
}

/**
 * @param {import('express').Express} app
 * @param {{ adminAuth: Function, hub: object, getDataDir?: () => string }} deps
 */
export function register(app, { adminAuth, hub, getDataDir = null } = {}) {
  const dataDir = () => (typeof getDataDir === 'function' ? getDataDir() : undefined);

  app.get('/api/admin/cms-fleet', adminAuth, guarded((_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(fleetOverview({ hub, dataDir: dataDir() }));
  }));

  app.get('/api/admin/cms-fleet/rollout', adminAuth, guarded((_req, res) => {
    res.set('Cache-Control', 'no-store');
    const state = rolloutSwitch({ dataDir: dataDir() });
    if (state === 'off' || state === 'paused') return res.status(404).json({ code: 'disabled' });
    const record = readRolloutRecord({ dataDir: dataDir() });
    const current = record.jobs[record.jobs.length - 1] || null;
    res.json({ switch: state, controls: state === 'auto', current, history: record.jobs.slice(0, -1).reverse(), health: current ? jobHealth(current, { hub, dataDir: dataDir() }) : {} });
  }));

  app.post('/api/admin/cms-fleet/rollout/record', adminAuth, guarded((req, res) => {
    res.set('Cache-Control', 'no-store');
    const state = rolloutSwitch({ dataDir: dataDir() });
    if (state === 'off' || state === 'paused') return res.status(404).json({ code: 'disabled' });
    const job = normalizeRolloutJob(bodyOf(req).job);
    if (!job) return res.status(400).json({ code: 'bad-job', message: 'Send job with a jobId.' });
    recordRolloutJob(job, { dataDir: dataDir() });
    res.json({ ok: true, jobId: job.jobId });
  }));

  app.post('/api/admin/cms-fleet/flip', adminAuth, guarded((req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = bodyOf(req);
    const reason = text(body.reason) || 'fleet monitor proposal approved';
    let siteIds;
    if (body.all === true) {
      siteIds = fleetOverview({ hub, dataDir: dataDir() }).proposals;
    } else if (Array.isArray(body.siteIds) && body.siteIds.length && body.siteIds.length <= MAX_SITE_IDS && body.siteIds.every((id) => typeof id === 'string' && id.trim())) {
      siteIds = body.siteIds.map((id) => text(id, 80));
    } else {
      return res.status(400).json({ message: 'Send siteIds (a list of site ids) or all: true.' });
    }
    const results = flipSites({ hub, siteIds, to: 'on', by: actor(req), reason, dataDir: dataDir() });
    res.json({ ok: results.every((row) => row.ok), results });
  }));

  app.post('/api/admin/cms-fleet/revert', adminAuth, guarded((req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = bodyOf(req);
    const siteId = text(body.siteId, 80);
    if (!siteId || !hub.getSiteById(siteId)) return res.status(404).json({ message: 'Site not found' });
    const [result] = flipSites({ hub, siteIds: [siteId], to: 'log', by: actor(req), reason: text(body.reason) || 'enforcement reverted', dataDir: dataDir() });
    if (!result.ok) return res.status(result.status || 409).json({ message: 'Enforcement is not on for this site.', code: result.error, result });
    res.json({ ok: true, result });
  }));

  app.post('/api/admin/cms-fleet/dismiss', adminAuth, guarded((req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = bodyOf(req);
    const siteId = text(body.siteId, 80);
    const site = siteId ? hub.getSiteById(siteId) : null;
    if (!site) return res.status(404).json({ message: 'Site not found' });
    const row = evaluateSite(site, { state: readFleetState({ dataDir: dataDir() }), featureSettings: readCmsFeatureSettings({ dataDir: dataDir() }) });
    const result = dismissProposal({ siteId, by: actor(req), reason: text(body.reason), dataDir: dataDir(), proposable: row.proposable });
    if (!result.ok) return res.status(409).json({ message: 'No open proposal for this site.', code: result.error });
    res.json({ ok: true });
  }));
}
