// Client export jobs: the zip a cancelling client asks for in the portal (lib/export-package.js builds it),
// the one download link, and the folder it lives in.
//
//   requestClientExport({ clientId, now, dataDir, sources, baseUrl, dryRun }) -> { ok, link, expiresAt, counts }
//                                                            (dryRun builds and counts, stores nothing)
//   downloadClientExport(token, { now, dataDir })                     -> { ok, zip, filename } | { ok:false, code }
//   purgeClientExports({ now, dataDir })                              deletes expired and used zips
//
// Folder: <data dir>/client-exports/. Every zip is a file named by the sha256 of its link token; the index
// (client-exports/index.json) holds only ids, times, sizes, counts and hashes: no customer data, and no
// token. The link carries the token, is valid EXPORT_LINK_DAYS and works once: the file is deleted by the
// first download, or by the purge at the expiry, whichever comes first. The folder is registered in the
// personal-data registry (retention rule, export, erase), so an erase of the client removes its zips too.
//
// `sources` is the Maker/CMS side, injected so this module stays pure of network calls:
//   { site(client) -> [{ path, content }], cms(client) -> { products, orders, ... }, media(client) -> [{ path, content }] }
// each a function that may be async. A missing source is a refused request ('sources-unavailable'), never an
// empty zip.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { updateJsonLocked, readJsonFresh } from '../data/atomic-json.js';
import { getPersistentDataDir } from '../data/storage-path.js';
import { buildExportPackage } from './export-package.js';
import { registerStore } from './personal-data.js';

export const EXPORT_LINK_DAYS = 7;
export const EXPORT_DIR = 'client-exports';
export const EXPORT_INDEX_FILE = `${EXPORT_DIR}/index.json`;
const DAY_MS = 24 * 60 * 60 * 1000;
const ID_RE = /^[A-Za-z0-9._-]{1,80}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

function text(value, max = 200) {
  return String(value ?? '').trim().slice(0, max);
}

function nowMs(now) {
  const n = typeof now === 'number' ? now : Date.parse(text(now, 60));
  return Number.isFinite(n) ? n : Date.now();
}

const dirOf = (dataDir) => join(dataDir || getPersistentDataDir(), EXPORT_DIR);
const indexPath = (dataDir) => join(dataDir || getPersistentDataDir(), EXPORT_INDEX_FILE);
const hashToken = (token) => createHash('sha256').update(String(token)).digest('hex');
const zipPathFor = (dataDir, tokenHash) => join(dirOf(dataDir), `${tokenHash}.zip`);

function readJobs(dataDir) {
  const doc = readJsonFresh(indexPath(dataDir));
  return Array.isArray(doc?.jobs) ? doc.jobs.filter((row) => row && typeof row === 'object') : [];
}

function mutateJobs(dataDir, fn) {
  let result;
  updateJsonLocked(indexPath(dataDir), (current) => {
    const jobs = Array.isArray(current?.jobs) ? current.jobs.filter((row) => row && typeof row === 'object') : [];
    const next = fn(jobs);
    result = next.result;
    return next.write ? { version: 1, jobs: next.jobs } : undefined;
  });
  return result;
}

function removeZip(dataDir, job) {
  try {
    rmSync(zipPathFor(dataDir, job.tokenHash), { force: true });
  } catch {
    /* an unreadable folder is retried by the next purge */
  }
}

/** The jobs of one client, without the token hash: [{ id, createdAt, expiresAt, usedAt, bytes, counts }]. */
export function exportJobsFor(clientId, { dataDir } = {}) {
  return readJobs(dataDir)
    .filter((row) => row.clientId === clientId)
    .map(({ tokenHash, ...rest }) => rest);
}

/**
 * Builds the export of one client and stores it behind a new link. Refused ('sources-unavailable') when a
 * source is missing or fails. A second request replaces the client's earlier unused zip (one live link).
 */
export async function requestClientExport({ clientId, client = null, now, dataDir, sources = null, baseUrl = '', dryRun = false } = {}) {
  const id = text(clientId, 80);
  if (!ID_RE.test(id)) return { ok: false, code: 'bad-client' };
  if (!sources || typeof sources.site !== 'function' || typeof sources.cms !== 'function' || typeof sources.media !== 'function') {
    return { ok: false, code: 'sources-unavailable' };
  }
  const at = nowMs(now);
  let built;
  try {
    const subject = client || { id };
    const [site, cms, media] = await Promise.all([sources.site(subject), sources.cms(subject), sources.media(subject)]);
    built = buildExportPackage({ clientId: id, site, cms, media, now: at });
  } catch {
    return { ok: false, code: 'sources-unavailable' };
  }
  if (dryRun) return { ok: true, dryRun: true, counts: built.manifest.counts, bytes: built.zip.length };
  const token = randomBytes(32).toString('base64url');
  const tokenHash = hashToken(token);
  mkdirSync(dirOf(dataDir), { recursive: true, mode: 0o700 });
  writeFileSync(zipPathFor(dataDir, tokenHash), built.zip, { mode: 0o600 });
  const job = {
    id: `exp-${tokenHash.slice(0, 12)}`,
    clientId: id,
    tokenHash,
    createdAt: new Date(at).toISOString(),
    expiresAt: new Date(at + EXPORT_LINK_DAYS * DAY_MS).toISOString(),
    usedAt: '',
    bytes: built.zip.length,
    counts: built.manifest.counts,
  };
  const replaced = mutateJobs(dataDir, (jobs) => {
    const earlier = jobs.filter((row) => row.clientId === id && !row.usedAt);
    return { write: true, jobs: [...jobs.filter((row) => !earlier.includes(row)), job], result: earlier };
  });
  for (const row of replaced) removeZip(dataDir, row);
  const path = `/api/client/export/download/${token}`;
  return { ok: true, jobId: job.id, link: `${text(baseUrl, 300).replace(/\/+$/, '')}${path}`, path, expiresAt: job.expiresAt, counts: job.counts, bytes: job.bytes };
}

/**
 * The zip behind a link token, once. { ok:false, code:'not-found' | 'expired' | 'used' } otherwise.
 * The first call marks the job used and deletes the file after reading it; so does an expired job.
 */
export function downloadClientExport(token, { now, dataDir } = {}) {
  const raw = text(token, 120);
  if (!TOKEN_RE.test(raw)) return { ok: false, code: 'not-found' };
  const tokenHash = hashToken(raw);
  const at = nowMs(now);
  const claim = mutateJobs(dataDir, (jobs) => {
    const job = jobs.find((row) => row.tokenHash === tokenHash);
    if (!job) return { write: false, jobs, result: { code: 'not-found' } };
    if (job.usedAt) return { write: false, jobs, result: { code: 'used', job } };
    if (Date.parse(job.expiresAt) <= at) return { write: false, jobs, result: { code: 'expired', job } };
    job.usedAt = new Date(at).toISOString();
    return { write: true, jobs, result: { code: 'ok', job: { ...job } } };
  });
  if (claim.code === 'expired') removeZip(dataDir, claim.job);
  if (claim.code !== 'ok') return { ok: false, code: claim.code };
  const path = zipPathFor(dataDir, tokenHash);
  let zip = null;
  try {
    zip = existsSync(path) ? readFileSync(path) : null;
  } finally {
    removeZip(dataDir, claim.job);
  }
  if (!zip) return { ok: false, code: 'not-found' };
  return { ok: true, zip, filename: `export-${claim.job.createdAt.slice(0, 10)}.zip`, clientId: claim.job.clientId, counts: claim.job.counts };
}

/**
 * Deletes the zip of every used or expired job, and of a job without its file. A job row stays 30 days
 * after its link ended as a record that it existed, then goes. Returns { removed }.
 */
export function purgeClientExports({ now, dataDir } = {}) {
  const at = nowMs(now);
  const gone = [];
  mutateJobs(dataDir, (jobs) => {
    const keep = [];
    for (const job of jobs) {
      const ended = job.usedAt || Date.parse(job.expiresAt) <= at;
      if (ended) {
        gone.push(job);
        const endMs = job.usedAt ? Date.parse(job.usedAt) : Date.parse(job.expiresAt);
        if (Number.isFinite(endMs) && endMs + 30 * DAY_MS > at) keep.push(job);
      } else keep.push(job);
    }
    return { write: gone.length > 0, jobs: keep, result: null };
  });
  for (const job of gone) removeZip(dataDir, job);
  return { removed: gone.length };
}

registerStore({
  id: 'client-exports',
  label: 'Eksport av nettside og data',
  files: [EXPORT_INDEX_FILE, `${EXPORT_DIR}/<hash>.zip`],
  clientKey: 'clientId',
  retention: { text: `Eksportfilen slettes ved første nedlasting og senest ${EXPORT_LINK_DAYS} dager etter at den ble laget. Jobblisten har bare tider, størrelser og antall, og slettes 30 dager etter at lenken er brukt eller utløpt.` },
  personalData: 'The zip holds the client\'s website, CMS data (products, orders, customers, posts, forms, consent records) and media; the job list holds ids, times, sizes and counts only',
  purpose: 'Giving the client their website and data when the agreement ends',
  legalBasis: 'Contract',
  processors: ['Hostinger'],
  writers: ['lib/export-jobs.js:indexPath(dataDir)', 'lib/export-jobs.js:zipPathFor(dataDir, tokenHash)'],
  order: 45,
  export(clientId, ctx = {}) {
    return { records: exportJobsFor(clientId, { dataDir: ctx.dataDir }), files: [] };
  },
  erase(clientId, ctx = {}) {
    const mine = readJobs(ctx.dataDir).filter((row) => row.clientId === clientId);
    if (!mine.length) return { action: 'none', records: 0, files: [] };
    if (ctx.dryRun === false) {
      mutateJobs(ctx.dataDir, (jobs) => ({ write: true, jobs: jobs.filter((row) => row.clientId !== clientId), result: null }));
      for (const job of mine) removeZip(ctx.dataDir, job);
    }
    return { action: 'delete', records: mine.length, files: [EXPORT_INDEX_FILE, ...mine.map((job) => `${EXPORT_DIR}/${job.tokenHash}.zip`)] };
  },
  purge(ctx = {}) {
    const now = ctx.now instanceof Date ? ctx.now.getTime() : Date.now();
    if (ctx.dryRun === false) {
      const { removed } = purgeClientExports({ now, dataDir: ctx.dataDir });
      return { items: removed ? [{ file: EXPORT_DIR, removed }] : [] };
    }
    const due = readJobs(ctx.dataDir).filter((row) => row.usedAt || Date.parse(row.expiresAt) <= now);
    return { items: due.length ? [{ file: EXPORT_DIR, removed: due.length }] : [] };
  },
});
