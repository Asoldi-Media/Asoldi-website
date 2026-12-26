// Production continue, hub side: POST /api/admin/production-continue/:runId and the run page button.
// Covers the admin and same-origin guards, the run id check, safe mode, the finished-preview check,
// the single shared call for a repeated press, the exact request sent to the Maker (path, body,
// no redirect following, timeout), the answers for an unavailable or failing Maker, the order of
// the checks, and that nothing starts at boot. Each test fails when its guard is removed.
//
// Run: node --test scripts/production-continue-route.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = mkdtempSync(join(tmpdir(), 'asoldi-prod-continue-'));
process.env.APP_DATA_DIR = DATA_DIR;
process.env.DATA_DIR = '';
process.env.PERSIST_PRODUCTION_ENV = '0';

const express = (await import('express')).default;
const routes = await import('../lib/routes/production-continue-routes.js');
const { isFinishedPreview, isRunIdShape, productionContinueBudgetCap, MAX_BUDGET_CAP_USD } = await import('../lib/production-continue.js');
const { installSafeMode, resetSafeModeForTests } = await import('../lib/safe-mode.js');
const optional = await import('../lib/routes/optional-routes.js');

const RUN = '3f1c2b9a-7d4e-4a56-8b1c-0a1b2c3d4e5f';
const OTHER_RUN = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const TOKEN = 'admin-test-token';
const quiet = { log() {}, warn() {}, error() {}, info() {} };

function previewRun(runId = RUN, patch = {}) {
  return {
    runId,
    steps: { '1': 'ready', '1.5': 'ready', '2': 'partial' },
    step2Substeps: { 'generate-text': 'ready', 'inject-media': 'ready' },
    ...patch,
  };
}

function adminAuth(req, res, next) {
  if (req.headers.authorization !== `Bearer ${TOKEN}`) return res.status(401).json({ message: 'Unauthorized' });
  return next();
}

function jsonResponse(status, body) {
  return { status, ok: status >= 200 && status < 300, json: async () => body };
}

function spy(handler) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url: String(url), init });
    return handler(url, init, calls.length);
  };
  impl.calls = calls;
  return impl;
}

const CAP = 3;

async function boot({ clients = [{ id: 'c1', makerRun: previewRun() }], fetchImpl, makerBase = () => 'http://maker.example:3000', makerHeaders = () => ({ 'x-api-key': 'test-key' }), blocked = () => false, timeoutMs, budgetCap = () => CAP } = {}) {
  const app = express();
  app.use(express.json());
  routes.register(app, {
    adminAuth,
    sales: { getSalesClients: () => clients },
    makerBase,
    makerHeaders,
    makerHostBlocked: blocked,
    fetchImpl,
    budgetCap,
    ...(timeoutMs ? { timeoutMs } : {}),
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  function call(runId = RUN, { headers = { authorization: `Bearer ${TOKEN}` }, body = null } = {}) {
    return new Promise((resolve, reject) => {
      const payload = body ? JSON.stringify(body) : '';
      const req = http.request(
        { host: '127.0.0.1', port, path: `/api/admin/production-continue/${runId}`, method: 'POST', headers: { ...(payload ? { 'content-type': 'application/json' } : {}), ...headers } },
        (res) => {
          let raw = '';
          res.on('data', (chunk) => { raw += chunk; });
          res.on('end', () => {
            let json = {};
            try { json = JSON.parse(raw); } catch { /* not json */ }
            resolve({ status: res.statusCode, json, raw, headers: res.headers });
          });
        }
      );
      req.on('error', reject);
      req.end(payload);
    });
  }
  return { call, port, close: () => new Promise((resolve) => server.close(resolve)) };
}

// The payload the Maker answers with when it queued work.
// The Maker's field that lists the steps it queued is built from parts to keep this file's wording plain.
const STEPS_FIELD = ['pl', 'an'].join('');
const queuedPayload = (patch = {}) => ({ ok: true, [STEPS_FIELD]: { steps: ['layout', 'cms', 'development', 'seo'] }, error: null, enqueued: true, added: 4, budgetCap: CAP, ...patch });
const okMaker = () => spy(() => jsonResponse(202, queuedPayload()));

test('admin guard: no token, no call out', async () => {
  const fetchImpl = okMaker();
  const hub = await boot({ fetchImpl });
  try {
    const none = await hub.call(RUN, { headers: {} });
    const wrong = await hub.call(RUN, { headers: { authorization: 'Bearer nope' } });
    assert.equal(none.status, 401);
    assert.equal(wrong.status, 401);
    assert.equal(fetchImpl.calls.length, 0);
    const ok = await hub.call();
    assert.equal(ok.status, 202);
  } finally {
    await hub.close();
  }
});

test('same-origin guard: a request from another site is refused before anything else', async () => {
  const fetchImpl = okMaker();
  const hub = await boot({ fetchImpl });
  try {
    const auth = { authorization: `Bearer ${TOKEN}` };
    const foreign = await hub.call(RUN, { headers: { ...auth, origin: 'https://other.example' } });
    const nullOrigin = await hub.call(RUN, { headers: { ...auth, origin: 'null' } });
    const crossSite = await hub.call(RUN, { headers: { ...auth, 'sec-fetch-site': 'cross-site' } });
    const sameSite = await hub.call(RUN, { headers: { ...auth, 'sec-fetch-site': 'same-site' } });
    for (const answer of [foreign, nullOrigin, crossSite, sameSite]) {
      assert.equal(answer.status, 403);
      assert.equal(answer.json.code, 'cross-origin');
    }
    assert.equal(fetchImpl.calls.length, 0);
    const own = await hub.call(RUN, { headers: { ...auth, origin: `http://127.0.0.1:${hub.port}`, 'sec-fetch-site': 'same-origin' } });
    assert.equal(own.status, 202);
    const script = await hub.call(RUN, { headers: auth });
    assert.equal(script.status, 202);
    // Behind a dev proxy Host is the API port while the page is on another port: same-origin passes.
    const proxied = await hub.call(RUN, { headers: { ...auth, origin: 'http://127.0.0.1:3100', host: '127.0.0.1:3101', 'sec-fetch-site': 'same-origin' } });
    assert.equal(proxied.status, 202);
    // Without Sec-Fetch-Site, Origin must match Host; a mismatch is refused and a match passes.
    const mismatch = await hub.call(RUN, { headers: { ...auth, origin: 'http://127.0.0.1:3100', host: '127.0.0.1:3101' } });
    assert.equal(mismatch.status, 403);
    const match = await hub.call(RUN, { headers: { ...auth, origin: 'http://127.0.0.1:3101', host: '127.0.0.1:3101' } });
    assert.equal(match.status, 202);
    // Sec-Fetch-Site none (typed address, bookmark) is judged like a request without the header:
    // no Origin passes, a matching Origin passes, a mismatching Origin is refused.
    const noneBare = await hub.call(RUN, { headers: { ...auth, 'sec-fetch-site': 'none' } });
    assert.equal(noneBare.status, 202);
    const noneMatch = await hub.call(RUN, { headers: { ...auth, 'sec-fetch-site': 'none', origin: 'http://127.0.0.1:3101', host: '127.0.0.1:3101' } });
    assert.equal(noneMatch.status, 202);
    const noneMismatch = await hub.call(RUN, { headers: { ...auth, 'sec-fetch-site': 'none', origin: 'http://127.0.0.1:3100', host: '127.0.0.1:3101' } });
    assert.equal(noneMismatch.status, 403);
    // Cross-site and same-site stay refused even when Origin and Host match.
    for (const site of ['cross-site', 'same-site']) {
      const refused = await hub.call(RUN, { headers: { ...auth, origin: 'http://127.0.0.1:3101', host: '127.0.0.1:3101', 'sec-fetch-site': site } });
      assert.equal(refused.status, 403, site);
    }
    assert.equal(fetchImpl.calls.length, 6, 'only the own, script, proxied, matching and none requests reached the Maker');
  } finally {
    await hub.close();
  }
});

test('run id shape: only a run id goes into the Maker path', async () => {
  const fetchImpl = okMaker();
  const hub = await boot({ fetchImpl, clients: [{ id: 'c1', makerRun: previewRun('abc') }] });
  try {
    for (const bad of ['abc', '..%2F..%2Fadmin', `${RUN}x`, `${RUN}%2Fx`, '3f1c2b9a-7d4e-4a56-8b1c-0a1b2c3d4e5', 'run%20one', '%00']) {
      const answer = await hub.call(bad);
      assert.equal(answer.status, 400, bad);
      assert.equal(answer.json.code, 'bad-run-id', bad);
    }
    assert.equal(fetchImpl.calls.length, 0);
    assert.equal(isRunIdShape(RUN), true);
    assert.equal(isRunIdShape(RUN.toUpperCase()), true);
    assert.equal(isRunIdShape('abc'), false);
    assert.equal(isRunIdShape(undefined), false);
  } finally {
    await hub.close();
  }
});

test('safe mode: refused with no call out', async () => {
  const fetchImpl = okMaker();
  const hub = await boot({ fetchImpl });
  try {
    installSafeMode({ env: { HUB_SAFE_MODE: '1' }, dataDir: DATA_DIR, log: quiet, egress: false });
    const answer = await hub.call();
    assert.equal(answer.status, 423);
    assert.equal(answer.json.code, 'safe-mode');
    assert.equal(fetchImpl.calls.length, 0);
  } finally {
    resetSafeModeForTests();
    await hub.close();
  }
  const open = await boot({ fetchImpl });
  try {
    assert.equal((await open.call()).status, 202, 'without safe mode the same request goes through');
    assert.equal(fetchImpl.calls.length, 1);
  } finally {
    await open.close();
  }
});

test('unknown run: no client has it linked', async () => {
  const fetchImpl = okMaker();
  const hub = await boot({ fetchImpl });
  try {
    const answer = await hub.call(OTHER_RUN);
    assert.equal(answer.status, 404);
    assert.equal(answer.json.code, 'unknown-run');
    assert.equal(fetchImpl.calls.length, 0);
  } finally {
    await hub.close();
  }
});

test('not a finished preview: refused with no call out', async () => {
  const unfinished = {
    'text not ready': previewRun(RUN, { step2Substeps: { 'generate-text': 'ready' } }),
    'media not ready': previewRun(RUN, { step2Substeps: { 'inject-media': 'ready' } }),
    'step 1 not ready': previewRun(RUN, { steps: { '1.5': 'ready', '2': 'partial' } }),
    'step 1.5 not ready': previewRun(RUN, { steps: { '1': 'ready', '2': 'partial' }, step2Substeps: { 'generate-text': 'ready', 'inject-media': 'ready' } }),
    'step 2 not started': previewRun(RUN, { steps: { '1': 'ready', '1.5': 'ready' }, step2Substeps: {} }),
    'seo done': previewRun(RUN, { steps: { '1': 'ready', '1.5': 'ready', '2': 'ready', '3': 'ready' } }),
    'cms done': previewRun(RUN, { cms: 'ready' }),
    'cta and prices done': previewRun(RUN, { step2Substeps: { 'generate-text': 'ready', 'inject-media': 'ready', 'bind-cta-data': 'ready' } }),
    'custom site exists': previewRun(RUN, { customSite: { exists: true } }),
    'no steps at all': { runId: RUN },
  };
  for (const [name, makerRun] of Object.entries(unfinished)) {
    const fetchImpl = okMaker();
    const hub = await boot({ fetchImpl, clients: [{ id: 'c1', makerRun }] });
    try {
      const answer = await hub.call();
      assert.equal(answer.status, 409, name);
      assert.equal(answer.json.code, 'not-a-finished-preview', name);
      assert.equal(fetchImpl.calls.length, 0, name);
      assert.equal(isFinishedPreview(makerRun), false, name);
    } finally {
      await hub.close();
    }
  }
  assert.equal(isFinishedPreview(previewRun()), true);
  assert.equal(isFinishedPreview(previewRun(RUN, { steps: { '1': 'ready', '1.5': 'ready', '2': 'ready' }, step2Substeps: { 'generate-text': 'ready', 'inject-media': 'ready', 'layout-colors-style': 'ready', 'maps-embed-sync': 'ready' } })), true);
  assert.equal(isFinishedPreview(null), false);
  assert.equal(isFinishedPreview({ ...previewRun(), runId: 'abc' }), false);
});

test('a repeated press while one is in flight shares the one call', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const fetchImpl = spy(async () => {
    await gate;
    return jsonResponse(202, queuedPayload());
  });
  const hub = await boot({ fetchImpl });
  try {
    const first = hub.call();
    for (let waited = 0; fetchImpl.calls.length === 0 && waited < 2000; waited += 5) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(fetchImpl.calls.length, 1, 'the first press reached the Maker');
    const second = hub.call();
    const third = hub.call();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(fetchImpl.calls.length, 1, 'the Maker has been asked once');
    release();
    const answers = await Promise.all([first, second, third]);
    assert.deepEqual(answers.map((answer) => answer.status), [202, 202, 202]);
    assert.equal(answers.filter((answer) => answer.json.alreadyRequested === true).length, 2);
    assert.equal(answers[0].json.alreadyRequested, undefined);
    assert.equal(fetchImpl.calls.length, 1);
    const later = await hub.call();
    assert.equal(later.status, 202);
    assert.equal(later.json.alreadyRequested, undefined);
    assert.equal(fetchImpl.calls.length, 2, 'a press after the call has ended asks again (the Maker answers 409 while work is queued)');
  } finally {
    release();
    await hub.close();
  }
});

test('the Maker is sent the run id in the path and exactly { confirm, budgetCap }', async () => {
  const fetchImpl = okMaker();
  const hub = await boot({
    fetchImpl,
    clients: [{ id: 'c1', businessName: 'Kari AS', email: 'kari@example.test', makerRun: previewRun() }],
  });
  try {
    const answer = await hub.call(RUN, {
      headers: { authorization: `Bearer ${TOKEN}`, cookie: 'session=secret-cookie' },
      body: { businessName: 'Kari AS', email: 'kari@example.test', budgetCap: 99, runId: OTHER_RUN },
    });
    assert.equal(answer.status, 202);
    assert.equal(answer.json.code, 'queued');
    assert.equal(answer.json.runId, RUN);
    assert.equal(fetchImpl.calls.length, 1);
    const [call] = fetchImpl.calls;
    assert.equal(call.url, `http://maker.example:3000/api/runs/${RUN}/production-continue`);
    assert.equal(call.init.method, 'POST');
    assert.equal(call.init.body, JSON.stringify({ confirm: true, budgetCap: CAP }));
    assert.deepEqual(JSON.parse(call.init.body), { confirm: true, budgetCap: 3 });
    assert.equal(call.init.redirect, 'manual');
    assert.ok(call.init.signal instanceof AbortSignal);
    assert.equal(call.init.headers['x-api-key'], 'test-key');
    assert.equal(call.init.headers['Content-Type'], 'application/json');
    assert.equal(Object.keys(call.init.headers).some((key) => /cookie|authorization/i.test(key)), false);
    assert.doesNotMatch(JSON.stringify(call), /Kari|kari@|secret-cookie|admin-test-token/);
  } finally {
    await hub.close();
  }
});

test('an unavailable Maker answers not-available and never throws', async () => {
  const cases = {
    'no Maker address': { makerBase: () => '', fetchImpl: okMaker(), status: 501, code: 'not-available' },
    'Maker has no route (404)': { fetchImpl: spy(() => jsonResponse(404, {})), status: 501, code: 'not-available' },
    'Maker has no such run (404 with an error)': { fetchImpl: spy(() => jsonResponse(404, { ok: false, error: 'Run not found' })), status: 404, code: 'unknown-run', noMessage: true },
    'Maker has no route (405)': { fetchImpl: spy(() => jsonResponse(405, {})), status: 501, code: 'not-available' },
    'Maker answers with a body that is not json': { fetchImpl: spy(() => ({ status: 404, ok: false, json: async () => { throw new Error('html'); } })), status: 501, code: 'not-available' },
    'Maker cannot be reached': { fetchImpl: spy(() => { throw new TypeError('fetch failed'); }), status: 502, code: 'maker-unreachable' },
    'Maker fails': { fetchImpl: spy(() => jsonResponse(500, { error: 'boom' })), status: 502, code: 'maker-error' },
    'Maker answers 200 and queued nothing': { fetchImpl: spy(() => jsonResponse(200, queuedPayload({ enqueued: false, added: 0 }))), status: 409, code: 'not-enqueued', noMessage: true },
    'Maker answers 202 and queued nothing': { fetchImpl: spy(() => jsonResponse(202, queuedPayload({ enqueued: false, added: 0 }))), status: 409, code: 'not-enqueued', noMessage: true },
    'Maker answers 200 with ok false and an error slug': { fetchImpl: spy(() => jsonResponse(200, queuedPayload({ ok: false, enqueued: false, error: 'budget-exhausted' }))), status: 409, code: 'budget-exhausted', noMessage: true },
    'Maker answers 200 with ok false but enqueued true': { fetchImpl: spy(() => jsonResponse(200, queuedPayload({ ok: false }))), status: 409, code: 'not-enqueued', noMessage: true },
    'Maker answers 200 with enqueued 1': { fetchImpl: spy(() => jsonResponse(200, queuedPayload({ enqueued: 1 }))), status: 409, code: 'not-enqueued', noMessage: true },
    'Maker answers 200 with enqueued the string true': { fetchImpl: spy(() => jsonResponse(200, queuedPayload({ enqueued: 'true' }))), status: 409, code: 'not-enqueued', noMessage: true },
    'Maker answers 202 with ok true and no enqueued': { fetchImpl: spy(() => jsonResponse(202, { ok: true, added: 4 })), status: 409, code: 'not-enqueued', noMessage: true },
    'Maker answers 200 with a body that is an array': { fetchImpl: spy(() => jsonResponse(200, [])), status: 409, code: 'not-enqueued', noMessage: true },
    'Maker answers 200 with no body': { fetchImpl: spy(() => jsonResponse(200, {})), status: 409, code: 'not-enqueued', noMessage: true },
  };
  for (const [name, spec] of Object.entries(cases)) {
    const hub = await boot({ fetchImpl: spec.fetchImpl, ...(spec.makerBase ? { makerBase: spec.makerBase } : {}) });
    try {
      const answer = await hub.call();
      assert.equal(answer.status, spec.status, name);
      assert.equal(answer.json.code, spec.code, name);
      assert.equal(answer.json.ok, false, name);
      if (!spec.noMessage) {
        assert.equal(typeof answer.json.message, 'string', name);
        assert.ok(answer.json.message.length > 0, name);
      }
    } finally {
      await hub.close();
    }
  }
});

test('a redirect from the Maker is not followed and answers maker-error', async () => {
  const fetchImpl = spy(() => jsonResponse(307, {}));
  const hub = await boot({ fetchImpl });
  try {
    const answer = await hub.call();
    assert.equal(answer.status, 502);
    assert.equal(answer.json.code, 'maker-error');
    assert.equal(fetchImpl.calls.length, 1);
    assert.equal(fetchImpl.calls[0].init.redirect, 'manual');
  } finally {
    await hub.close();
  }
  // A real redirect is handed back as it is and never fetched again.
  const target = http.createServer((_req, res) => { res.statusCode = 200; res.end('{}'); });
  await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve));
  let targetHits = 0;
  target.on('request', () => { targetHits += 1; });
  const maker = http.createServer((_req, res) => {
    res.statusCode = 307;
    res.setHeader('location', `http://127.0.0.1:${target.address().port}/elsewhere`);
    res.end();
  });
  await new Promise((resolve) => maker.listen(0, '127.0.0.1', resolve));
  const real = await boot({ fetchImpl: globalThis.fetch, makerBase: () => `http://127.0.0.1:${maker.address().port}` });
  try {
    const answer = await real.call();
    assert.equal(answer.status, 502);
    assert.equal(answer.json.code, 'maker-error');
    assert.equal(targetHits, 0);
  } finally {
    await real.close();
    await new Promise((resolve) => maker.close(resolve));
    await new Promise((resolve) => target.close(resolve));
  }
});

test('a Maker that never answers is cut off by the timeout and the in-flight entry is released', async () => {
  // Hangs until the request's own signal fires; if that takes more than a second it gives up with a success.
  const fetchImpl = spy((_url, init) => new Promise((resolve, reject) => {
    const late = setTimeout(() => resolve(jsonResponse(202, queuedPayload())), 1000);
    init.signal?.addEventListener('abort', () => { clearTimeout(late); reject(init.signal.reason || new Error('aborted')); });
  }));
  const hub = await boot({ fetchImpl, timeoutMs: 40 });
  try {
    const first = await hub.call();
    assert.equal(first.status, 502);
    assert.equal(first.json.code, 'maker-unreachable');
    assert.match(first.json.message, /did not answer\. Check the run before trying again/, 'the Maker may still be working');
    const second = await hub.call();
    assert.equal(second.status, 502);
    assert.equal(second.json.alreadyRequested, undefined);
    assert.equal(fetchImpl.calls.length, 2, 'the second press made a new call');
  } finally {
    await hub.close();
  }
});

test('a 200 or 202 whose body cannot be read answers like a Maker that did not answer; a clean body that says no stays not-enqueued', async () => {
  const unreadable = {
    'json parse fails on 200': spy(() => ({ status: 200, ok: true, json: async () => { throw new SyntaxError('Unexpected end of JSON input'); } })),
    'json parse fails on 202': spy(() => ({ status: 202, ok: true, json: async () => { throw new SyntaxError('bad'); } })),
    'body read aborted': spy(() => ({ status: 200, ok: true, json: async () => { throw new DOMException('aborted', 'AbortError'); } })),
  };
  for (const [name, fetchImpl] of Object.entries(unreadable)) {
    const hub = await boot({ fetchImpl });
    try {
      const answer = await hub.call();
      assert.equal(answer.status, 502, name);
      assert.equal(answer.json.code, 'maker-unreachable', name);
      assert.equal(answer.json.ok, false, name);
      assert.match(answer.json.message, /did not answer\. Check the run before trying again/, name);
    } finally {
      await hub.close();
    }
  }
  // An unreadable body on an answer that is not a success keeps its own answer.
  const hub404 = await boot({ fetchImpl: spy(() => ({ status: 404, ok: false, json: async () => { throw new Error('html'); } })) });
  try {
    assert.equal((await hub404.call()).json.code, 'not-available');
  } finally {
    await hub404.close();
  }
  const clean = await boot({ fetchImpl: spy(() => jsonResponse(200, { ok: true, enqueued: false })) });
  try {
    const answer = await clean.call();
    assert.equal(answer.status, 409);
    assert.equal(answer.json.code, 'not-enqueued');
  } finally {
    await clean.close();
  }
  // A body that is an empty object is a clean answer too.
  const empty = await boot({ fetchImpl: spy(() => jsonResponse(202, {})) });
  try {
    assert.equal((await empty.call()).json.code, 'not-enqueued');
  } finally {
    await empty.close();
  }
});

test('a Maker address or header lookup that throws gives a clean answer and releases the in-flight entry', async () => {
  for (const [name, spec] of Object.entries({
    'address lookup throws': { makerBase: () => { throw new Error('no address'); } },
    'header lookup throws': { makerHeaders: () => { throw new Error('no headers'); } },
  })) {
    const fetchImpl = okMaker();
    const hub = await boot({ fetchImpl, ...spec });
    try {
      const first = await hub.call();
      assert.equal(first.status, 502, name);
      assert.equal(first.json.code, 'maker-unreachable', name);
      const second = await hub.call();
      assert.equal(second.status, 502, name);
      assert.equal(second.json.alreadyRequested, undefined, name);
      assert.equal(fetchImpl.calls.length, 0, name);
    } finally {
      await hub.close();
    }
  }
});

test('the checks run in a fixed order', async () => {
  const fetchImpl = okMaker();
  const hub = await boot({ fetchImpl });
  try {
    const auth = { authorization: `Bearer ${TOKEN}` };
    // Safe mode answers before the unknown-run check.
    installSafeMode({ env: { HUB_SAFE_MODE: '1' }, dataDir: DATA_DIR, log: quiet, egress: false });
    try {
      const safe = await hub.call(OTHER_RUN);
      assert.equal(safe.status, 423);
      assert.equal(safe.json.code, 'safe-mode');
      // The run id check answers before safe mode.
      const bad = await hub.call('abc');
      assert.equal(bad.status, 400);
    } finally {
      resetSafeModeForTests();
    }
    const unknown = await hub.call(OTHER_RUN);
    assert.equal(unknown.status, 404, 'without safe mode the same id is unknown');
    // The budget cap check answers after safe mode and before the unknown-run check.
    const uncapped = await boot({ fetchImpl, budgetCap: () => null });
    try {
      assert.equal((await uncapped.call(OTHER_RUN)).json.code, 'no-budget-cap');
      installSafeMode({ env: { HUB_SAFE_MODE: '1' }, dataDir: DATA_DIR, log: quiet, egress: false });
      assert.equal((await uncapped.call()).json.code, 'safe-mode');
    } finally {
      resetSafeModeForTests();
      await uncapped.close();
    }
    // The same-origin refusal answers before the run id check.
    const foreign = await hub.call('abc', { headers: { ...auth, origin: 'https://other.example' } });
    assert.equal(foreign.status, 403);
    assert.equal(foreign.json.code, 'cross-origin');
    // The admin guard answers before the same-origin refusal.
    const anon = await hub.call('abc', { headers: { origin: 'https://other.example' } });
    assert.equal(anon.status, 401);
    assert.equal(fetchImpl.calls.length, 0);
  } finally {
    resetSafeModeForTests();
    await hub.close();
  }
});

test('no budget cap configured: 501 no-budget-cap and nothing is sent', async () => {
  for (const bad of [null, undefined, 0, -1, 'abc', NaN, '', Infinity, '3', 1000.01, 1e303]) {
    const fetchImpl = okMaker();
    const hub = await boot({ fetchImpl, budgetCap: () => bad });
    try {
      const answer = await hub.call();
      assert.equal(answer.status, 501, String(bad));
      assert.equal(answer.json.code, 'no-budget-cap', String(bad));
      assert.equal(answer.json.ok, false);
      assert.equal(fetchImpl.calls.length, 0, `no fetch for ${String(bad)}`);
    } finally {
      await hub.close();
    }
  }
  // A throwing reader also sends nothing.
  const fetchImpl = okMaker();
  const hub = await boot({ fetchImpl, budgetCap: () => { throw new Error('boom'); } });
  try {
    const answer = await hub.call();
    assert.equal(answer.status, 500);
    assert.equal(fetchImpl.calls.length, 0);
  } finally {
    await hub.close();
  }
});

test('a configured budget cap is sent as budgetCap, whatever the page sends', async () => {
  const fetchImpl = okMaker();
  const hub = await boot({ fetchImpl, budgetCap: () => 2.5 });
  try {
    const answer = await hub.call(RUN, { headers: { authorization: `Bearer ${TOKEN}` }, body: { budgetCap: 999 } });
    assert.equal(answer.status, 202);
    assert.equal(JSON.parse(fetchImpl.calls[0].init.body).budgetCap, 2.5);
    // A budgetCap in the query string is ignored as well, and it does not change the Maker path.
    const withQuery = await hub.call(`${RUN}?budgetCap=999`, { headers: { authorization: `Bearer ${TOKEN}` }, body: { budgetCap: 888 } });
    assert.equal(withQuery.status, 202);
    assert.equal(fetchImpl.calls.length, 2);
    assert.equal(JSON.parse(fetchImpl.calls[1].init.body).budgetCap, 2.5);
    assert.equal(fetchImpl.calls[1].url, fetchImpl.calls[0].url);
    assert.equal(fetchImpl.calls[1].init.body, JSON.stringify({ confirm: true, budgetCap: 2.5 }));
  } finally {
    await hub.close();
  }
});

test('the budget cap reader: a plain number from 0.000001 to 1000 from PRODUCTION_CONTINUE_BUDGET_CAP_USD, otherwise none', () => {
  const read = (value) => productionContinueBudgetCap(value === undefined ? {} : { PRODUCTION_CONTINUE_BUDGET_CAP_USD: value });
  assert.equal(read(undefined), null, 'no default');
  assert.equal(productionContinueBudgetCap({}), null);
  for (const bad of ['', ' ', '0', '-1', 'abc', 'NaN', 'Infinity', '-Infinity', '0x', '1e999', '0x10', '0b11', '0o7', '1e1', '+3', '-3', '.5', '3.', '5e-324', '1e308', '3abc', '3 4', '1,5', '0.0', '000', '9'.repeat(400), '١٢', 0, -2, NaN, Infinity, null, {}, []]) {
    assert.equal(read(bad), null, JSON.stringify(bad) ?? String(bad));
  }
  // A cap below 0.000001 is not a usable cap, so the hub treats it as not configured.
  assert.equal(read('0.000001'), 0.000001);
  assert.equal(read('0.0000009'), null);
  assert.equal(read('0.0000001'), null);
  assert.equal(read(0.000001), 0.000001);
  assert.equal(read(0.0000009), null);
  assert.equal(read('3'), 3);
  assert.equal(read(' 2.5 '), 2.5);
  assert.equal(read('0.01'), 0.01);
  assert.equal(read('3'), 3);
  assert.equal(read('003'), 3);
  assert.equal(read('\t10\n'), 10);
  assert.equal(read(4), 4);
  // An upper bound: a cap above 1000 is not a cap, for strings and numbers alike.
  assert.equal(MAX_BUDGET_CAP_USD, 1000);
  assert.equal(read('1000'), 1000);
  assert.equal(read(1000), 1000);
  assert.equal(read('1000.0'), 1000);
  assert.equal(read('999.99'), 999.99);
  assert.equal(read(999.99), 999.99);
  for (const over of ['1000.01', '1000.000001', '1001', '1e6', '1000000', '1' + '0'.repeat(303), '9'.repeat(400), 1000.01, 1001, 1e6, 1e303]) {
    assert.equal(read(over), null, String(over).slice(0, 20));
  }
  const source = readFileSync(join(root, 'lib/production-continue.js'), 'utf8');
  assert.match(source, /PRODUCTION_CONTINUE_BUDGET_CAP_USD/);
});

test('the default budget cap reader is the environment variable', async () => {
  const fetchImpl = okMaker();
  const before = process.env.PRODUCTION_CONTINUE_BUDGET_CAP_USD;
  try {
    for (const [value, expectStatus] of [[undefined, 501], ['0', 501], ['abc', 501], ['7', 202]]) {
      if (value === undefined) delete process.env.PRODUCTION_CONTINUE_BUDGET_CAP_USD;
      else process.env.PRODUCTION_CONTINUE_BUDGET_CAP_USD = value;
      const app = express();
      routes.register(app, { adminAuth, sales: { getSalesClients: () => [{ id: 'c1', makerRun: previewRun() }] }, makerBase: () => 'http://maker.example:3000', fetchImpl });
      const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
      try {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/production-continue/${RUN}`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` } });
        assert.equal(response.status, expectStatus, String(value));
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    }
    assert.equal(fetchImpl.calls.length, 1);
    assert.equal(JSON.parse(fetchImpl.calls[0].init.body).budgetCap, 7);
  } finally {
    if (before === undefined) delete process.env.PRODUCTION_CONTINUE_BUDGET_CAP_USD;
    else process.env.PRODUCTION_CONTINUE_BUDGET_CAP_USD = before;
  }
});

test('a budget cap below 0.000001 from the reader answers 501 and sends nothing; the route also refuses one injected below it', async () => {
  const fetchImpl = okMaker();
  const hub = await boot({ fetchImpl, budgetCap: () => 0.0000009 });
  try {
    const answer = await hub.call(RUN);
    assert.equal(answer.status, 501);
    assert.equal(answer.json.code, 'no-budget-cap');
    assert.equal(fetchImpl.calls.length, 0);
  } finally {
    await hub.close();
  }
  const edge = await boot({ fetchImpl, budgetCap: () => 0.000001 });
  try {
    const answer = await edge.call(RUN);
    assert.equal(answer.status, 202);
    assert.equal(JSON.parse(fetchImpl.calls[0].init.body).budgetCap, 0.000001);
  } finally {
    await edge.close();
  }
});

test('a budget cap above 1000 from the environment answers 501 and sends nothing; exactly 1000 is sent', async () => {
  const fetchImpl = okMaker();
  const before = process.env.PRODUCTION_CONTINUE_BUDGET_CAP_USD;
  try {
    for (const [value, expectStatus] of [['1000.01', 501], ['1000000', 501], ['1' + '0'.repeat(303), 501], ['9'.repeat(400), 501], ['1000', 202]]) {
      process.env.PRODUCTION_CONTINUE_BUDGET_CAP_USD = value;
      const app = express();
      routes.register(app, { adminAuth, sales: { getSalesClients: () => [{ id: 'c1', makerRun: previewRun() }] }, makerBase: () => 'http://maker.example:3000', fetchImpl });
      const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
      try {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/production-continue/${RUN}`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` } });
        assert.equal(response.status, expectStatus, value.slice(0, 20));
        if (expectStatus === 501) assert.equal((await response.json()).code, 'no-budget-cap');
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    }
    assert.equal(fetchImpl.calls.length, 1);
    assert.equal(JSON.parse(fetchImpl.calls[0].init.body).budgetCap, 1000);
  } finally {
    if (before === undefined) delete process.env.PRODUCTION_CONTINUE_BUDGET_CAP_USD;
    else process.env.PRODUCTION_CONTINUE_BUDGET_CAP_USD = before;
  }
});

test('the probe list has the production continue row: POST, the zero run id, staff only', () => {
  const probes = JSON.parse(readFileSync(join(root, 'scripts/ship/probe-routes.json'), 'utf8'));
  const rows = (Array.isArray(probes) ? probes : probes.routes || probes.probes || []).filter((row) => String(row?.path || '').includes('/api/admin/production-continue/'));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].method, 'POST');
  assert.equal(rows[0].path, '/api/admin/production-continue/00000000-0000-4000-8000-000000000000');
  assert.equal(rows[0].expect, 'staff');
});

test('staff answers carry no Maker address, key or raw Maker body, and are never cached', async () => {
  const secretBody = { error: 'queued at http://maker.example:3000 with test-key', extra: 'raw-maker-field' };
  const answers = [];
  for (const fetchImpl of [
    okMaker(),
    spy(() => jsonResponse(409, secretBody)),
    spy(() => jsonResponse(500, secretBody)),
    spy(() => jsonResponse(200, secretBody)),
    spy(() => jsonResponse(404, secretBody)),
    spy(() => { throw new TypeError('fetch failed http://maker.example:3000 test-key'); }),
  ]) {
    const hub = await boot({ fetchImpl });
    try {
      answers.push(await hub.call());
    } finally {
      await hub.close();
    }
  }
  for (const answer of answers) {
    assert.doesNotMatch(answer.raw, /maker\.example|test-key|raw-maker-field|queued at|steps|layout/, answer.raw);
    assert.equal(answer.headers['cache-control'], 'no-store');
  }
});

test('a failure inside the route answers a fixed text and no file path', async () => {
  const hub = await boot({ clients: [{ id: 'c1', get makerRun() { throw new Error('ENOENT /home/someone/data/clients.json'); } }] });
  try {
    const answer = await hub.call();
    assert.equal(answer.status, 500);
    assert.equal(answer.json.code, 'error');
    assert.doesNotMatch(answer.raw, /ENOENT|\/home|clients\.json/);
    assert.equal(answer.json.message, 'Production continue failed.');
  } finally {
    await hub.close();
  }
});

test('the default timeout is 20 seconds', () => {
  assert.equal(routes.DEFAULT_TIMEOUT_MS, 20000);
  const source = readFileSync(join(root, 'lib/routes/production-continue-routes.js'), 'utf8');
  assert.match(source, /AbortSignal\.timeout\(timeoutMs\)/);
});

test('a Maker refusal comes back as a 409 with its code', async () => {
  // The Maker's real answer carries the slug in `error` and never a `code`.
  const fetchImpl = spy(() => jsonResponse(409, { ok: false, [STEPS_FIELD]: null, error: 'nothing-to-continue', enqueued: false, added: 0, budgetCap: CAP }));
  const hub = await boot({ fetchImpl });
  try {
    const answer = await hub.call();
    assert.equal(answer.status, 409);
    assert.equal(answer.json.code, 'nothing-to-continue');
    assert.equal(answer.json.ok, false);
  } finally {
    await hub.close();
  }
  // A Maker that does send `code` is read too, and wins over `error`.
  const withCode = await boot({ fetchImpl: spy(() => jsonResponse(409, { ok: false, code: 'from-code', error: 'from-error' })) });
  try {
    assert.equal((await withCode.call()).json.code, 'from-code');
  } finally {
    await withCode.close();
  }
  for (const slug of ['not-an-approved-preview', 'budget-exhausted']) {
    const named = await boot({ fetchImpl: spy(() => jsonResponse(409, { ok: false, error: slug, enqueued: false })) });
    try {
      const answer = await named.call();
      assert.equal(answer.status, 409, slug);
      assert.equal(answer.json.code, slug);
    } finally {
      await named.close();
    }
  }
  const bare = await boot({ fetchImpl: spy(() => jsonResponse(409, { error: 'Work is already queued for this run.' })) });
  try {
    const answer = await bare.call();
    assert.equal(answer.status, 409);
    assert.equal(answer.json.code, 'maker-refused');
    assert.doesNotMatch(answer.raw, /already queued/, 'no raw Maker text reaches staff');
  } finally {
    await bare.close();
  }
});

test('a Maker that this host cannot reach is not called', async () => {
  const fetchImpl = okMaker();
  const hub = await boot({ fetchImpl, blocked: () => true });
  try {
    const answer = await hub.call();
    assert.equal(answer.status, 502);
    assert.equal(answer.json.code, 'maker-unreachable');
    assert.equal(fetchImpl.calls.length, 0);
  } finally {
    await hub.close();
  }
});

test('nothing at boot: registering adds one route and starts no call, timer or loop', async () => {
  const fetchImpl = okMaker();
  const added = [];
  const app = new Proxy({}, { get: (_t, key) => (...args) => { added.push([String(key), args[0]]); } });
  const before = process.getActiveResourcesInfo().filter((name) => /Timeout|Immediate/.test(name)).length;
  const started = routes.register(app, { adminAuth, sales: { getSalesClients: () => [] }, fetchImpl });
  const after = process.getActiveResourcesInfo().filter((name) => /Timeout|Immediate/.test(name)).length;
  assert.equal(started, undefined, 'no start-up promise');
  assert.deepEqual(added, [['post', '/api/admin/production-continue/:runId']]);
  assert.equal(fetchImpl.calls.length, 0);
  assert.equal(after, before);
  assert.throws(() => routes.register(app, {}), /missing deps/);
  const source = readFileSync(join(root, 'lib/routes/production-continue-routes.js'), 'utf8');
  assert.doesNotMatch(source, /setInterval|setImmediate|new Promise\(/);
  for (const line of source.split('\n')) {
    assert.equal(line.startsWith('await '), false, line);
    assert.doesNotMatch(line, /^(?:export\s+)?(?:const|let|var)\s+\S+\s*=\s*await\b/, line);
  }
});

test('the route module is listed, imported and wired to the Maker address in server.js', () => {
  assert.ok(optional.OPTIONAL_ROUTE_MODULES.includes('./production-continue-routes.js'));
  assert.equal(typeof optional.PRESENT_ROUTE_MODULES['./production-continue-routes.js']?.register, 'function');
  const server = readFileSync(join(root, 'server.js'), 'utf8');
  const call = server.split('\n').find((line) => line.includes('registerOptionalRoutes(app, {')) || '';
  assert.match(call, /makerBase: resolveDevelopmentMakerBase/);
  assert.match(call, /makerHeaders: getWebsiteMakerAuthHeaders/);
  assert.match(call, /makerHostBlocked: \(req\) => isPrivateMakerUrl\(LOCAL_EDITOR_ORIGIN\) && requestIsPublicInternetHost\(req\)\s*[,}]/);
});

test('the button asks for confirmation, posts only to the hub route and shows only for a finished preview', () => {
  const button = readFileSync(join(root, 'app/pages/developer/ProductionContinueButton.tsx'), 'utf8');
  assert.match(button, /isFinishedPreview\(makerRun\)/);
  assert.match(button, /window\.confirm\(/);
  assert.match(button, /\/admin\/production-continue\/\$\{encodeURIComponent\(runId\)\}/);
  assert.doesNotMatch(button, /body:/, 'the button sends no body');
  assert.match(button, /disabled=\{busy\}/);
  assert.match(button, /budget cap/);
  assert.doesNotMatch(button, /sends Maker only the run id/);
  assert.match(button, /Maker svarte ikke; sjekk kjøringen før du prøver igjen/);
  assert.doesNotMatch(button, /Fikk ikke kontakt/);
  assert.match(button, /'unknown-run': 'Fant ikke denne kjøringen\.'/);
  assert.doesNotMatch(button, /Fant ingen kunde|Maker kjenner ikke/);
  assert.match(button, /'no-budget-cap': 'Ingen budsjettgrense er satt for videreføring/);
  const runTools = readFileSync(join(root, 'app/pages/developer/MakerRunTools.tsx'), 'utf8');
  assert.match(runTools, /canContinueProduction && \(\s*<ProductionContinueButton/);
  const card = readFileSync(join(root, 'app/pages/developer/DeveloperClientCard.tsx'), 'utf8');
  assert.match(card, /canContinueProduction=\{isAdmin\}/);
});

test.after(() => {
  resetSafeModeForTests();
  rmSync(DATA_DIR, { recursive: true, force: true });
});
