// Export package builder: the zip a cancelling client (or a handover) receives.
//
//   buildExportPackage({ clientId, site, cms, media, now }) -> { manifest, files, zip }
//   verifyExportPackage(zip, manifest)                      -> { ok, missing, extra, mismatched, counts }
//   customersCsv(customers) / toCsv(columns, rows)          CSV with fixed columns, RFC 4180 quoting
//
// Input (all plain data; the caller reads the Maker static export, the CMS export endpoint and the
// media store):
//   site:  [{ path, content }]           the rendered static site, content a Buffer or string
//   cms:   { products, orders, customers, posts, forms, consent }   arrays of records
//   media: [{ path, content }]
// Every record may carry clientId; a record of another client is dropped, so one client's zip never
// holds another's data. Files whose path is CMS server code (server/, node_modules/, .env, ...) are
// refused and listed in manifest.refused, never zipped.
//
// Layout: site/<path>, media/<path>, data/<section>.json and data/<section>.csv, manifest.json.
// The manifest lists every file with its size and sha256, plus the record counts per section; the
// zip holds exactly the manifest's files and manifest.json itself.
// Pure: no disk, no network, no clock (now is passed in).
import { createHash } from 'node:crypto';
import AdmZip from 'adm-zip';

export const EXPORT_MANIFEST_KIND = 'asoldi.client-export';
export const EXPORT_MANIFEST_VERSION = 1;
export const EXPORT_MANIFEST_FILE = 'manifest.json';
export const DATA_SECTIONS = Object.freeze(['products', 'orders', 'customers', 'posts', 'forms', 'consent']);

// Consent evidence columns of the customers CSV (consent source, text shown, time, double opt-in).
export const CONSENT_EVIDENCE_COLUMNS = Object.freeze([
  'consentStatus',
  'consentSource',
  'consentTextShown',
  'consentTime',
  'doubleOptInState',
]);

export const CSV_COLUMNS = Object.freeze({
  products: ['id', 'name', 'sku', 'price', 'currency', 'status', 'description'],
  orders: ['id', 'createdAt', 'status', 'customerId', 'email', 'total', 'currency', 'items'],
  customers: ['id', 'name', 'email', 'phone', 'createdAt', ...CONSENT_EVIDENCE_COLUMNS],
  posts: ['id', 'title', 'slug', 'status', 'publishedAt', 'body'],
  forms: ['id', 'form', 'submittedAt', 'name', 'email', 'message'],
  consent: ['id', 'subject', 'purpose', 'status', 'source', 'textShown', 'time', 'doubleOptInState'],
});

// Paths that belong to CMS server code or secrets; never part of a client's export.
// Only the CMS server folder at the root and the dependency, git and secret names anywhere: a rendered page under
// a folder that merely is called "server" (a "server hosting" page) stays in the site export.
const SERVER_CODE_RE = /^(server|package(-lock)?\.json)(\/|$)|(^|\/)(node_modules|\.git|\.maker-secrets)(\/|$)|(^|\/)(\.env(\.[^/]*)?|cms\.site\.json)(\/|$)/i;

const text = (v) => String(v ?? '').trim();
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const toBuffer = (v) => (Buffer.isBuffer(v) ? v : Buffer.from(String(v ?? ''), 'utf8'));

export function isServerCodePath(path) {
  return SERVER_CODE_RE.test(String(path || '').replace(/\\/g, '/'));
}

// A safe relative path inside the zip: no drive, no leading slash, no dot segments.
export function safeZipPath(path) {
  const clean = String(path || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!clean || /^[A-Za-z]:/.test(clean)) return '';
  const parts = clean.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return '';
  return parts.join('/');
}

function csvCell(value) {
  let s = value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
  // Spreadsheet formula injection: a cell starting with = @ (or + or - when it is not a number or phone shape) is prefixed with an apostrophe.
  if (/^[=@\t\r]/.test(s) || (/^[+-]/.test(s) && !/^[+-]?[\d\s().\-]+$/.test(s))) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(columns, rows) {
  const lines = [columns.map(csvCell).join(',')];
  for (const row of rows || []) lines.push(columns.map((c) => csvCell(row?.[c])).join(','));
  return `${lines.join('\r\n')}\r\n`;
}

export function customersCsv(customers) {
  return toCsv(CSV_COLUMNS.customers, customers);
}

function ownRecords(list, clientId) {
  return (Array.isArray(list) ? list : []).filter((r) => r && (r.clientId == null || text(r.clientId) === clientId));
}

function stripClientId(record) {
  const { clientId, ...rest } = record;
  return rest;
}

export function buildExportPackage({ clientId, site = [], cms = {}, media = [], now } = {}) {
  const id = text(clientId);
  if (!id) throw new Error('clientId is required');
  const stamp = now instanceof Date ? now.toISOString() : typeof now === 'number' ? new Date(now).toISOString() : text(now);
  if (!stamp) throw new Error('now is required');

  const entries = new Map(); // zip path -> Buffer
  const refused = [];
  const addFiles = (prefix, list) => {
    for (const f of Array.isArray(list) ? list : []) {
      const rel = safeZipPath(f?.path);
      if (!rel || isServerCodePath(rel)) {
        refused.push(`${prefix}/${text(f?.path)}`);
        continue;
      }
      entries.set(`${prefix}/${rel}`, toBuffer(f.content));
    }
  };
  addFiles('site', site);
  addFiles('media', media);

  const counts = {};
  for (const section of DATA_SECTIONS) {
    const rows = ownRecords(cms[section], id).map(stripClientId);
    counts[section] = rows.length;
    entries.set(`data/${section}.json`, Buffer.from(`${JSON.stringify(rows, null, 2)}\n`, 'utf8'));
    entries.set(`data/${section}.csv`, Buffer.from(toCsv(CSV_COLUMNS[section], rows), 'utf8'));
  }
  counts.siteFiles = [...entries.keys()].filter((p) => p.startsWith('site/')).length;
  counts.mediaFiles = [...entries.keys()].filter((p) => p.startsWith('media/')).length;

  const files = [...entries.keys()].sort().map((path) => ({ path, bytes: entries.get(path).length, sha256: sha256(entries.get(path)) }));
  const manifest = {
    kind: EXPORT_MANIFEST_KIND,
    version: EXPORT_MANIFEST_VERSION,
    clientId: id,
    createdAt: stamp,
    counts,
    files,
    refused: refused.sort(),
  };

  const zip = new AdmZip();
  for (const f of files) zip.addFile(f.path, entries.get(f.path));
  zip.addFile(EXPORT_MANIFEST_FILE, Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'));
  return { manifest, files, zip: zip.toBuffer() };
}

// Compares the zip's listing with the manifest: a file the manifest does not list is "extra", a listed
// file that is absent is "missing", a different hash or size is "mismatched".
export function verifyExportPackage(zipBuffer, manifest) {
  const zip = new AdmZip(zipBuffer);
  const present = new Map();
  for (const e of zip.getEntries()) {
    if (e.isDirectory || e.entryName === EXPORT_MANIFEST_FILE) continue;
    present.set(e.entryName, e.getData());
  }
  const listed = new Map((manifest?.files || []).map((f) => [f.path, f]));
  const missing = [...listed.keys()].filter((p) => !present.has(p)).sort();
  const extra = [...present.keys()].filter((p) => !listed.has(p)).sort();
  const mismatched = [...listed.keys()]
    .filter((p) => present.has(p) && (sha256(present.get(p)) !== listed.get(p).sha256 || present.get(p).length !== listed.get(p).bytes))
    .sort();
  const serverFiles = [...present.keys()].filter((p) => isServerCodePath(p.startsWith('site/') ? p.slice(5) : p)).sort();
  return {
    ok: !missing.length && !extra.length && !mismatched.length && !serverFiles.length,
    missing,
    extra,
    mismatched,
    serverFiles,
    counts: manifest?.counts || {},
  };
}
