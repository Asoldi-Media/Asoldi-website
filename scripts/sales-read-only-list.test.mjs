// The read-only sales client list: it returns what getSalesClients returns, and it never writes. A stored
// file that the normal reader would rewrite stays byte for byte the same, and a missing file stays missing.
// The assistant-answer preview lists agreed keywords for a client found through that list.
// Every client, host and keyword is invented (example.invalid). Nothing is opened on the network.
//
// Run: HUB_SAFE_MODE=1 node --test scripts/sales-read-only-list.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-sales-read-only-'));
process.env.APP_DATA_DIR = dataDir;
process.env.DATA_DIR = '';
process.env.PERSIST_PRODUCTION_ENV = '0';
const SALES_FILE = join(dataDir, 'sales-clients.json');

const sales = await import('../data/sales.js');
const routes = await import('../lib/routes/seo-ai-visibility-routes.js');

test.after(() => rmSync(dataDir, { recursive: true, force: true }));

// A row without the stored one-time marker: the normal reader saves it again, the read-only one must not.
function storedRow(id, createdAt, siteKey) {
  return {
    id,
    product: 'asoldi',
    status: 'active',
    businessName: `Nordlys ${id} AS`,
    contactEmail: `${id}@example.invalid`,
    createdAt,
    updatedAt: createdAt,
    hubSite: siteKey ? { siteKey } : undefined,
  };
}

function seed(rows) {
  writeFileSync(SALES_FILE, JSON.stringify(rows, null, 2));
}

test('a missing file gives an empty list and nothing is created', () => {
  rmSync(SALES_FILE, { force: true });
  assert.deepEqual(sales.getSalesClientsReadOnly(), []);
  assert.equal(existsSync(SALES_FILE), false);
});

test('a file that is not a list, or not JSON, gives an empty list and stays as it is', () => {
  writeFileSync(SALES_FILE, '{"not":"a list"}');
  assert.deepEqual(sales.getSalesClientsReadOnly(), []);
  assert.equal(readFileSync(SALES_FILE, 'utf8'), '{"not":"a list"}');
  writeFileSync(SALES_FILE, '[{"id":');
  assert.deepEqual(sales.getSalesClientsReadOnly(), []);
  assert.equal(readFileSync(SALES_FILE, 'utf8'), '[{"id":');
});

test('a file the normal reader would rewrite is left byte for byte and time for time', async () => {
  seed([storedRow('c-old', '2026-01-02T08:00:00.000Z', 'alpha'), storedRow('c-new', '2026-03-04T08:00:00.000Z', 'beta')]);
  const before = readFileSync(SALES_FILE);
  const stampBefore = statSync(SALES_FILE).mtimeMs;
  const revisionBefore = sales.salesDataRevision();
  await new Promise((resolve) => setTimeout(resolve, 25));
  const list = sales.getSalesClientsReadOnly();
  assert.equal(list.length, 2);
  assert.deepEqual(readFileSync(SALES_FILE), before);
  assert.equal(statSync(SALES_FILE).mtimeMs, stampBefore);
  assert.equal(sales.salesDataRevision(), revisionBefore);
});

test('the list has the rows, the order and the shape of the normal reader', () => {
  const rows = [storedRow('c-a', '2026-01-02T08:00:00.000Z', 'alpha'), storedRow('c-b', '2026-03-04T08:00:00.000Z', 'beta'), storedRow('c-c', '2026-02-03T08:00:00.000Z', '')];
  seed(rows);
  const readOnly = sales.getSalesClientsReadOnly();
  assert.deepEqual(readOnly.map((row) => row.id), ['c-b', 'c-c', 'c-a']);
  assert.equal(readOnly.find((row) => row.id === 'c-a').hubSite.siteKey, 'alpha');
  // The normal reader may save its migration; its answer is the same list.
  const normal = sales.getSalesClients();
  // Actions made while reading carry the moment they were made; everything else is the same.
  const stable = (list) => list.map((row) => ({ ...row, nextActions: row.nextActions.map((action) => ({ ...action, createdAt: '' })) }));
  assert.deepEqual(stable(readOnly), stable(normal));
});

test('the check that the seed is one the normal reader rewrites', () => {
  seed([storedRow('c-seed', '2026-01-02T08:00:00.000Z', 'alpha')]);
  const before = readFileSync(SALES_FILE, 'utf8');
  sales.getSalesClients();
  assert.notEqual(readFileSync(SALES_FILE, 'utf8'), before);
});

test('no other file appears in the data folder', () => {
  seed([storedRow('c-x', '2026-01-02T08:00:00.000Z', 'alpha')]);
  const before = readdirSync(dataDir).sort();
  sales.getSalesClientsReadOnly();
  assert.deepEqual(readdirSync(dataDir).sort(), before);
});

// --- the route with the real list
const NOW = Date.parse('2026-12-09T08:00:00.000Z');
const SHADOW = { seo: { aiVisibility: { enabled: true, mode: 'shadow', paused: null } } };

function recordingStore(clients) {
  const calls = [];
  return {
    calls,
    readSite(key) { calls.push(`read:${key}`); return { siteKey: key }; },
    readClient(id) { calls.push(`client:${id}`); return clients[id] || null; },
    readSeoOpsSettings() {
      return { aiVisibility: { enabled: false, engines: ['assistant-a'], cadenceDays: 30 }, budgets: { byPurpose: { aiVisibility: 3 } } };
    },
    readLedger() { return { totals: { byPurpose: { aiVisibility: 0 } } }; },
    async updateSite(key) { calls.push(`write:${key}`); return null; },
    async updateGlobal() { calls.push('write-global'); return null; },
    listSites() { calls.push('list'); return []; },
  };
}

async function withRoute(store, salesClients, fn) {
  const app = express();
  routes.register(app, {
    adminAuth: (_req, _res, next) => next(),
    settings: () => SHADOW,
    store,
    getSiteByKey: (key) => (key === 'alpha' ? { site_key: 'alpha', name: 'Nordlys Testverksted', language: 'nb', location: 'Testby' } : null),
    ...(salesClients ? { salesClients } : {}),
    now: NOW,
  });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/seo/ai-visibility?siteKey=alpha`);
    return await fn(await response.json());
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('the preview lists the keywords of a seeded client through the read-only list, and leaves the file alone', async () => {
  seed([storedRow('c-alpha', '2026-01-02T08:00:00.000Z', 'alpha'), storedRow('c-beta', '2026-03-04T08:00:00.000Z', 'beta')]);
  const before = readFileSync(SALES_FILE);
  const store = recordingStore({
    'c-alpha': { agreedKeywords: ['taktekker testby', 'takrenne testby'] },
    'c-beta': { agreedKeywords: ['feil sted'] },
  });
  await withRoute(store, () => sales.getSalesClientsReadOnly(), (out) => {
    assert.equal(out.ok, true);
    assert.deepEqual(out.checks.map((row) => row.keyword), ['taktekker testby', 'takrenne testby']);
    assert.deepEqual(out.skipped, []);
  });
  assert.deepEqual(store.calls.filter((row) => row.startsWith('client:')), ['client:c-alpha']);
  assert.deepEqual(store.calls.filter((row) => row.startsWith('write') || row === 'list'), []);
  assert.deepEqual(readFileSync(SALES_FILE), before);
});

test('with no client for the site, the preview skips it as no_keywords', async () => {
  seed([storedRow('c-beta', '2026-03-04T08:00:00.000Z', 'beta')]);
  const store = recordingStore({ 'c-beta': { agreedKeywords: ['feil sted'] } });
  await withRoute(store, () => sales.getSalesClientsReadOnly(), (out) => {
    assert.deepEqual(out.skipped, [{ siteId: 'alpha', reason: 'no_keywords' }]);
  });
  assert.deepEqual(store.calls.filter((row) => row.startsWith('client:')), []);
});

test('the server hands the route the read-only list and no other reader', () => {
  const source = readFileSync(fileURLToPath(new URL('../server.js', import.meta.url)), 'utf8');
  const line = source.split('\n').find((row) => row.includes('registerOptionalRoutes(app, {'));
  assert.ok(line, 'registerOptionalRoutes call not found');
  assert.match(line, /salesClients: \(\) => sales\.getSalesClientsReadOnly\(\)/);
  assert.doesNotMatch(line, /salesClients: [^,]*getSalesClients\(/);
});

test('the read-only reader has no write, lock or folder call in its body', () => {
  const source = readFileSync(fileURLToPath(new URL('../data/sales.js', import.meta.url)), 'utf8');
  const start = source.indexOf('export function getSalesClientsReadOnly');
  const body = source.slice(start, source.indexOf('\nexport function', start + 10));
  assert.ok(body.length > 50);
  assert.doesNotMatch(body, /writeSalesFile|writeState|writeFileSync|writeDataJson|withFileLock|ensureDataDir|readState\(|readSalesFile/);
});
