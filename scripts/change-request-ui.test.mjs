// Change-request actions, the client list and the admin card.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';

const actionDir = mkdtempSync(join(tmpdir(), 'asoldi-cr-ui-'));
const routeDir = mkdtempSync(join(tmpdir(), 'asoldi-cr-route-'));
process.env.APP_DATA_DIR = actionDir;
process.env.HUB_SAFE_MODE = '1';

const loc = { hostname: 'hub.example', protocol: 'https:', pathname: '/admin', href: 'https://hub.example/admin', search: '' };
if (!globalThis.location) globalThis.location = loc;
if (!globalThis.window) globalThis.window = globalThis;
if (!globalThis.localStorage) {
  const memory = new Map();
  globalThis.localStorage = {
    getItem: (key) => (memory.has(key) ? memory.get(key) : null),
    setItem: (key, value) => memory.set(key, String(value)),
    removeItem: (key) => memory.delete(key),
    clear: () => memory.clear(),
  };
}
if (!globalThis.document) {
  globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {}, createElement() { return { style: {} }; }, body: { appendChild() {}, removeChild() {} } };
}

const store = await import('../lib/change-requests.js');
const mail = await import('../lib/change-request-mail.js');
const jobs = await import('../lib/delivery-jobs.js');
const settingsStore = await import('../data/automation-settings.js');
const credentials = await import('../lib/site-credentials.js');
const clientRoutes = await import('../lib/routes/change-request-client-routes.js');

const root = dirname(fileURLToPath(import.meta.url));
const repo = join(root, '..');
const esbuild = (await import('esbuild')).default;
const { createElement } = await import('react');
const { renderToStaticMarkup } = await import('react-dom/server');
const bundleDir = join(repo, 'build', 'change-ui-render');
mkdirSync(bundleDir, { recursive: true });
const bundleFile = join(bundleDir, 'render.mjs');
const bundled = await esbuild.build({
  stdin: {
    sourcefile: 'change-ui-entry.tsx',
    resolveDir: repo,
    loader: 'tsx',
    contents: [
      "export { ChangeRequestCard, ChangeRequestBoard, statusLabel, actionsFor, actionFailure, boardClosed, finishedCount } from './app/pages/Admin/sections/ChangeRequestCard';",
    ].join('\n'),
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  jsx: 'automatic',
  logLevel: 'silent',
  define: { 'import.meta.env': '{}' },
  external: ['react', 'react-dom', 'react-dom/server', 'react-router-dom', 'lucide-react'],
});
writeFileSync(bundleFile, bundled.outputFiles[0].text);
const ui = await import(pathToFileURL(bundleFile).href);

const CRED_A = 'A'.repeat(43);
const CRED_B = 'B'.repeat(43);
const CRED_C = 'C'.repeat(43);
const sites = {
  'key-a': { id: 'site-a', site_key: 'key-a', planSource: { salesClientId: 'client-a' } },
  'key-b': { id: 'site-b', site_key: 'key-b', planSource: { salesClientId: 'client-b' } },
  'key-c': { id: 'site-c', site_key: 'key-c', planSource: { salesClientId: 'client-a' } },
};
const clients = {
  'client-a': { id: 'client-a', businessName: 'Fjordglimt Bakeri', contactEmail: 'post@fjordglimt.example.com' },
  'client-b': { id: 'client-b', businessName: 'Lysvik Snekkerverksted', contactEmail: 'post@lysvik.example.com' },
};
const liveClient = {
  ...clients['client-a'],
  makerRun: { goLive: { target: 'production', liveVerifiedAt: '2026-11-01T00:00:00.000Z' } },
  sitePlan: { tierId: 'tier-1-standard', services: ['site'], billing: 'month', changesPerMonth: 4, enforcement: 'track', status: 'active' },
};
const credentialStore = credentials.createSiteCredentialStore({ dataDir: routeDir });
credentialStore.enroll(sites['key-a'].id, CRED_A);
credentialStore.enroll(sites['key-b'].id, CRED_B);
credentialStore.enroll(sites['key-c'].id, CRED_C);

function row(id, extra = {}) {
  return {
    id,
    salesClientId: 'client-a',
    siteKey: 'key-a',
    source: 'cms',
    sourceVerified: true,
    requestedBy: 'cms:admin',
    type: 'text',
    title: `Tittel ${id}`,
    description: '',
    pageUrl: '',
    elementRef: null,
    attachments: [],
    priority: 'normal',
    size: 'small',
    outOfScope: false,
    summary: 'Kort',
    status: 'received',
    month: '',
    quotaUnits: 0,
    countedAt: '',
    overQuota: false,
    dueAt: '',
    jobId: '',
    agentQuotaUnits: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    doneAt: '',
    history: [{ at: '2026-12-01T10:00:00.000Z', by: 'cms:admin', action: 'create', to: 'received' }],
    ...extra,
  };
}

function plant(rows, dir = actionDir) {
  writeFileSync(store.changeRequestStorePath(dir), JSON.stringify({ version: 1, requests: rows }));
}

function readRow(id, dir = actionDir) {
  return store.readChangeRequests(dir).find((item) => item.id === id);
}

function jobCount() {
  return jobs.listJobs({ dataDir: actionDir, fresh: true, kind: 'change_request' }).length;
}

function clearJobs() {
  const path = jobs.jobsPath({ dataDir: actionDir });
  if (existsSync(path)) unlinkSync(path);
}

function saveOneTime(enabled) {
  const saved = settingsStore.saveAutomationSettings(
    { oneTimePurchase: { enabled, paused: null } },
    { dataDir: actionDir, by: 'test' },
  );
  assert.equal(saved.ok, true, JSON.stringify(saved.errors));
}

function snapshot(dir) {
  const out = {};
  function walk(rel) {
    const abs = join(dir, rel);
    if (statSync(abs).isDirectory()) {
      for (const name of readdirSync(abs)) walk(rel ? `${rel}/${name}` : name);
      return;
    }
    out[rel] = readFileSync(abs);
  }
  for (const name of readdirSync(dir)) walk(name);
  return out;
}

function assertSame(before, after) {
  assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort());
  for (const key of Object.keys(before)) assert.deepEqual(after[key], before[key], key);
}

function render(element) {
  return renderToStaticMarkup(element);
}

function button(html, action) {
  const match = html.match(new RegExp(`<button\\b(?=[^>]*data-action="${action}")[^>]*>`));
  return match ? match[0] : '';
}

test.describe('change request ui', { concurrency: 1 }, () => {
  let base;
  let close;
  test.before(async () => {
    plant([
      row('cr_old', { title: 'Gammel', createdAt: '2026-12-01T10:00:00.000Z', status: 'received' }),
      row('cr_new', { title: 'Ny', status: 'done', createdAt: '2026-12-03T10:00:00.000Z', dueAt: '2026-12-20', doneAt: '2026-12-04T10:00:00.000Z' }),
      row('cr_other', { salesClientId: 'client-b', title: 'Annen', status: 'accepted', createdAt: '2026-12-05T10:00:00.000Z' }),
    ], routeDir);
    const app = express();
    app.use(express.json());
    clientRoutes.register(app, {
      hub: { getSiteByKey: (key) => sites[key] || null },
      sales: { getSalesClientById: (id) => clients[id] || null },
      getDataDir: () => routeDir,
      credentialStore,
    });
    const started = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => started.once('listening', resolve));
    base = `http://127.0.0.1:${started.address().port}`;
    close = () => new Promise((resolve) => started.close(resolve));
  });
  test.after(async () => {
    await close();
    rmSync(bundleDir, { recursive: true, force: true });
  });

  async function call(path, { headers = {} } = {}) {
    const response = await fetch(`${base}${path}`, { headers });
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: response.status, json, cache: response.headers.get('cache-control') };
  }

  async function refused(path, headers, status, code) {
    const before = snapshot(routeDir);
    const response = await call(path, { headers });
    assert.equal(response.status, status);
    assert.equal(response.json.code, code);
    assert.equal(response.cache, 'no-store');
    assertSame(before, snapshot(routeDir));
    return response;
  }

  function saveSwitch(changeRequests) {
    const saved = settingsStore.saveAutomationSettings({ changeRequests }, { dataDir: routeDir, by: 'test' });
    assert.equal(saved.ok, true, JSON.stringify(saved.errors));
  }

  test('accept, reject and start touch only that request and add one history entry', async () => {
    clearJobs();
    plant([row('cr_one'), row('cr_two', { title: 'Urort' })]);
    const otherBefore = JSON.stringify(readRow('cr_two'));
    const accepted = await store.applyChangeAction('cr_one', { action: 'accept' }, { dataDir: actionDir, by: 'staff', client: liveClient });
    await mail.awaitPendingChangeMails();
    assert.equal(accepted.ok, true);
    assert.equal(accepted.request.status, 'accepted');
    assert.equal(accepted.request.history.length, 2);
    assert.equal(accepted.request.history.at(-1).action, 'accept');
    assert.equal(JSON.stringify(readRow('cr_two')), otherBefore);

    plant([row('cr_no'), row('cr_keep')]);
    const keepBefore = JSON.stringify(readRow('cr_keep'));
    const rejected = await store.applyChangeAction('cr_no', { action: 'reject' }, { dataDir: actionDir, by: 'staff', client: liveClient });
    await mail.awaitPendingChangeMails();
    assert.equal(rejected.ok, true);
    assert.equal(rejected.request.status, 'rejected');
    assert.equal(rejected.request.history.length, 2);
    assert.equal(rejected.request.history.at(-1).action, 'reject');
    assert.equal(JSON.stringify(readRow('cr_keep')), keepBefore);

    clearJobs();
    plant([row('cr_go', { status: 'accepted' }), row('cr_stay', { title: 'Står' })]);
    const stayBefore = JSON.stringify(readRow('cr_stay'));
    const started = await store.applyChangeAction('cr_go', { action: 'start' }, { dataDir: actionDir, by: 'staff', client: liveClient });
    await mail.awaitPendingChangeMails();
    assert.equal(started.ok, true, started.code);
    assert.equal(started.request.status, 'in-progress');
    assert.equal(started.request.history.length, 2);
    assert.equal(started.request.history.at(-1).action, 'start');
    assert.equal(jobCount(), 1);
    assert.equal(jobs.listJobs({ dataDir: actionDir, fresh: true, kind: 'change_request' })[0].kind, 'change_request');
    assert.equal(JSON.stringify(readRow('cr_stay')), stayBefore);
    const again = await store.applyChangeAction('cr_go', { action: 'start' }, { dataDir: actionDir, by: 'staff', client: liveClient });
    await mail.awaitPendingChangeMails();
    assert.equal(again.ok, false);
    assert.equal(again.status, 409);
    assert.equal(again.code, 'invalid-transition');
    assert.equal(jobCount(), 1);
    assert.equal(readRow('cr_go').status, 'in-progress');
    assert.equal(readRow('cr_go').history.length, 2);
    assert.equal(JSON.stringify(readRow('cr_stay')), stayBefore);
  });

  test('start over quota after handover with once billing quotes and does not queue', async () => {
    clearJobs();
    plant([
      row('cr_over', { status: 'accepted', overQuota: true, jobId: '' }),
      row('cr_side', { title: 'Siden' }),
    ]);
    const once = {
      ...liveClient,
      delivery: { events: { handover: { completedAt: '2026-11-02T00:00:00.000Z' } } },
      sitePlan: { ...liveClient.sitePlan, billing: 'once' },
    };
    const sideBefore = JSON.stringify(readRow('cr_side'));
    assert.equal(store.needsQuoteFor(readRow('cr_over'), once, '2026-12-15T12:00:00.000Z'), true);
    assert.equal(store.needsQuoteFor(readRow('cr_over'), liveClient, '2026-12-15T12:00:00.000Z'), false);
    const beforeHandover = { ...once, delivery: { events: {} } };
    assert.equal(store.needsQuoteFor(readRow('cr_over'), beforeHandover, '2026-12-15T12:00:00.000Z'), false);
    saveOneTime(true);
    const quoted = await store.applyChangeAction('cr_over', { action: 'start' }, { dataDir: actionDir, by: 'staff', client: once });
    await mail.awaitPendingChangeMails();
    assert.equal(quoted.ok, false);
    assert.equal(quoted.status, 409);
    assert.equal(quoted.code, 'needs_quote');
    assert.equal(quoted.request.status, 'accepted');
    assert.equal(quoted.request.jobId, '');
    assert.equal(quoted.request.history.length, 2);
    assert.deepEqual(quoted.request.history.at(-1), {
      at: quoted.request.history.at(-1).at,
      by: 'staff',
      action: 'needs_quote',
      from: 'accepted',
      to: 'accepted',
    });
    assert.equal(jobCount(), 0);
    assert.equal(JSON.stringify(readRow('cr_side')), sideBefore);
    const started = await store.applyChangeAction('cr_over', { action: 'start' }, { dataDir: actionDir, by: 'staff', client: liveClient });
    await mail.awaitPendingChangeMails();
    assert.equal(started.ok, true, started.code);
    assert.equal(started.request.status, 'in-progress');
    assert.equal(jobCount(), 1);
    assert.equal(JSON.stringify(readRow('cr_side')), sideBefore);

    saveOneTime(false);
    clearJobs();
    plant([row('cr_off', { status: 'accepted', overQuota: true, jobId: '' })]);
    const queued = await store.applyChangeAction('cr_off', { action: 'start' }, { dataDir: actionDir, by: 'staff', client: once });
    await mail.awaitPendingChangeMails();
    assert.equal(queued.ok, true, queued.code);
    assert.equal(queued.request.status, 'in-progress');
    assert.equal(queued.request.history.at(-1).action, 'start');
    assert.equal(jobCount(), 1);
  });

  test('the client list stays closed, credential-only, and limited to that client', async () => {
    await refused('/api/hub/change-requests/mine', { 'x-site-key': 'key-a', 'x-site-credential': CRED_A }, 404, 'disabled');
    saveSwitch({ enabled: true, paused: { reason: 'hold' } });
    await refused('/api/hub/change-requests/mine', { 'x-site-key': 'key-a', 'x-site-credential': CRED_A }, 404, 'disabled');
    saveSwitch({ enabled: true, paused: null });
    await refused('/api/hub/change-requests/mine', {}, 401, 'unauthorized');
    await refused('/api/hub/change-requests/mine', { 'x-site-key': 'key-a' }, 401, 'unauthorized');
    await refused('/api/hub/change-requests/mine', { 'x-site-credential': CRED_A }, 401, 'unauthorized');
    await refused('/api/hub/change-requests/mine', { 'x-site-key': 'missing', 'x-site-credential': CRED_A }, 404, 'unknown-site');
    await refused('/api/hub/change-requests/mine', { 'x-site-key': 'key-a', 'x-site-credential': 'Z'.repeat(43) }, 401, 'unauthorized');
    await refused('/api/hub/change-requests/mine', { 'x-site-key': 'key-a', 'x-site-credential': CRED_B }, 403, 'forbidden');
    credentialStore.revoke(sites['key-c'].id, { by: 'test' });
    await refused('/api/hub/change-requests/mine', { 'x-site-key': 'key-c', 'x-site-credential': CRED_C }, 401, 'unauthorized');
    await refused('/api/hub/change-requests/mine?limit=0', { 'x-site-key': 'key-a', 'x-site-credential': CRED_A }, 400, 'bad-request');
    await refused('/api/hub/change-requests/mine?limit=101', { 'x-site-key': 'key-a', 'x-site-credential': CRED_A }, 400, 'bad-request');
    await refused('/api/hub/change-requests/mine?limit=abc', { 'x-site-key': 'key-a', 'x-site-credential': CRED_A }, 400, 'bad-request');

    const before = snapshot(routeDir);
    const listed = await call('/api/hub/change-requests/mine', { headers: { 'x-site-key': 'key-a', 'x-site-credential': CRED_A } });
    assert.equal(listed.status, 200);
    assert.equal(listed.cache, 'no-store');
    assert.equal(listed.json.ok, true);
    assert.deepEqual(listed.json.items.map((item) => item.id), ['cr_new', 'cr_old']);
    const allowed = ['createdAt', 'doneAt', 'dueAt', 'id', 'status', 'statusLabel', 'title'];
    for (const item of listed.json.items) {
      assert.deepEqual(Object.keys(item).sort(), allowed);
      assert.equal(item.statusLabel, ui.statusLabel(item.status));
    }
    assert.equal(listed.json.items[0].statusLabel, 'Ferdig');
    assert.equal(listed.json.items[1].statusLabel, 'Mottatt');
    assert.equal(JSON.stringify(listed.json).includes('jobId'), false);
    assert.equal(JSON.stringify(listed.json).includes('summary'), false);
    assert.equal(JSON.stringify(listed.json).includes('history'), false);
    assert.equal(JSON.stringify(listed.json).includes('quota'), false);
    const one = await call('/api/hub/change-requests/mine?limit=1', { headers: { 'x-site-key': 'key-a', 'x-site-credential': CRED_A } });
    assert.deepEqual(one.json.items.map((item) => item.id), ['cr_new']);
    assertSame(before, snapshot(routeDir));
  });

  test('the card shows the buttons, the urgent badge and the quote message', () => {
    const table = {
      received: ['accept', 'reject'],
      accepted: ['start', 'reject'],
      'in-progress': ['done'],
      done: [],
      rejected: [],
    };
    for (const [status, actions] of Object.entries(table)) {
      assert.deepEqual(ui.actionsFor(status).map((item) => item.action), actions, status);
    }
    assert.deepEqual(ui.actionsFor('received').map((item) => item.label), ['Godkjenn', 'Avvis']);
    assert.equal(ui.actionFailure(409, 'needs_quote'), '');
    assert.equal(ui.boardClosed(404, 'disabled'), true);
    assert.equal(render(createElement(ui.ChangeRequestBoard, { disabled: true, authHeaders: () => ({}) })), '');

    const received = render(createElement(ui.ChangeRequestCard, {
      request: { id: 'cr_card', title: 'Bytt bildet', type: 'text', status: 'received', size: 'small', priority: 'urgent', businessName: 'Fjordglimt Bakeri', flags: ['over-quota'] },
      onAction: () => {},
    }));
    assert.match(received, /Fjordglimt Bakeri/);
    assert.match(received, /Haster/);
    assert.match(received, /Godkjenn/);
    assert.match(received, /Avvis/);
    assert.match(received, /over-quota/);
    assert.match(received, /Mottatt/);
    assert.equal(button(received, 'start'), '');

    const busy = render(createElement(ui.ChangeRequestCard, {
      request: { id: 'cr_busy', title: 'Startes', status: 'accepted', priority: 'normal' },
      busy: true,
      needsQuote: true,
    }));
    assert.match(button(busy, 'start'), /disabled=""/);
    assert.doesNotMatch(button(busy, 'reject'), /disabled=""/);
    assert.match(busy, /Utenfor planen: send et tilbud\./);
    assert.equal(busy.includes('Kunne ikke oppdatere'), false);
    assert.match(busy, /cr_busy/);

    const open = render(createElement(ui.ChangeRequestBoard, { authHeaders: () => ({}) }));
    assert.match(open, /Ferdige/);
    const board = readFileSync(new URL('../app/pages/Admin/sections/AdminBoardSection.tsx', import.meta.url), 'utf8');
    assert.equal((board.match(/import \{ ChangeRequestBoard \} from '\.\/ChangeRequestCard';/g) || []).length, 1);
    assert.equal((board.match(/<ChangeRequestBoard\b/g) || []).length, 1);
  });
});
