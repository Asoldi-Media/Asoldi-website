// Publish request rules and the per-client payments-live record.
// Invented clients only. Temp data dir. No network.
//
// Run: APP_DATA_DIR=$(mktemp -d) node --test scripts/publish-request.test.mjs
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { evaluatePublishRequest, publishJobInput } from '../lib/publish-request.js';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-publish-request-'));
process.env.APP_DATA_DIR = dataDir;
process.env.DATA_DIR = '';
process.env.PERSIST_PRODUCTION_ENV = '0';

const payments = await import('../lib/payments-live.js');

test.after(() => rmSync(dataDir, { recursive: true, force: true }));

const HASH = 'ab'.repeat(32);
const OTHER = 'cd'.repeat(32);
const RUN = 'run-example-shop';
const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const T1 = Date.parse('2026-12-01T11:00:00.000Z');

const SETTINGS = {
  publish: {
    staging: { mode: 'shadow', tiers: ['tier-3-ecommerce'], paused: null },
    production: { mode: 'shadow', paused: null },
  },
};

function plan(tierId) {
  return { status: 'active', tierId, services: ['site'] };
}

function client(tierId, extra = {}) {
  return {
    id: 'shop-example',
    businessName: 'Example Shop',
    websiteDomain: 'shop.example.com',
    contactEmail: 'owner@example.com',
    sitePlan: plan(tierId),
    makerRun: {
      runId: RUN,
      previewPush: { at: '2026-12-01T09:00:00.000Z', sha256: HASH, runId: RUN },
    },
    delivery: {
      events: {
        previewReady: { at: '2026-12-01T09:05:00.000Z', previewHash: HASH, variant: 'first' },
        approval: { at: '2026-12-01T09:30:00.000Z', by: 'owner@example.com', source: 'portal', previewHash: HASH },
      },
    },
    ...extra,
  };
}

function gate(status, extra = {}) {
  return { readyComplete: true, missingReady: [], lines: [{ id: 'payment', status }], ...extra };
}

function stagingJob({ runId = RUN, previewHash = '', ok = true, status = 'done', target = 'staging', salesClientId = 'shop-example' } = {}) {
  const input = { target, runId };
  if (previewHash) input.previewHash = previewHash;
  return {
    id: 'job_example_publish',
    kind: 'publish',
    status,
    salesClientId,
    runId,
    input,
    result: { ok, target, status: ok ? 'live' : 'failed' },
  };
}

function ask(overrides = {}) {
  return evaluatePublishRequest({
    client: client('tier-3-ecommerce'),
    settings: SETTINGS,
    jobs: [],
    gate: gate('have'),
    paymentsLive: { live: false },
    now: T0,
    ...overrides,
  });
}

test('a shop tier without a staging publish is missing staging and the next target is staging', () => {
  const result = ask();
  assert.equal(result.ok, false);
  assert.deepEqual(result.missing, ['staging']);
  assert.equal(result.target, 'staging');
  assert.equal(result.reasons.next, 'staging');
  assert.equal(result.reasons.staging.needed, true);
  assert.equal(result.reasons.staging.met, false);
});

test('a staging publish of another run, or of another preview, is still missing', () => {
  const otherRun = ask({ jobs: [stagingJob({ runId: 'run-other-example' })] });
  assert.deepEqual(otherRun.missing, ['staging']);

  const otherHash = ask({ jobs: [stagingJob({ previewHash: OTHER })] });
  assert.deepEqual(otherHash.missing, ['staging']);
  assert.equal(otherHash.reasons.staging.met, false);

  const failed = ask({ jobs: [stagingJob({ ok: false })] });
  assert.deepEqual(failed.missing, ['staging']);

  const queued = ask({ jobs: [stagingJob({ status: 'running' })] });
  assert.deepEqual(queued.missing, ['staging']);

  const production = ask({ jobs: [stagingJob({ target: 'production' })] });
  assert.deepEqual(production.missing, ['staging']);

  const otherClient = ask({ jobs: [stagingJob({ salesClientId: 'other-example' })] });
  assert.deepEqual(otherClient.missing, ['staging']);

  const matched = ask({ jobs: [stagingJob()] });
  assert.equal(matched.reasons.staging.met, true);
  assert.deepEqual(matched.missing, []);
  assert.equal(matched.ok, true);
  assert.equal(matched.target, 'production');
});

test('a stale approval is missing approval, and so is no approval', () => {
  const staleClient = client('tier-3-ecommerce');
  staleClient.delivery.events.approval = {
    at: '2026-12-01T08:00:00.000Z',
    by: 'owner@example.com',
    source: 'portal',
    previewHash: OTHER,
  };
  const stale = ask({ client: staleClient, jobs: [stagingJob()] });
  assert.equal(stale.ok, false);
  assert.deepEqual(stale.missing, ['approval']);
  assert.equal(stale.reasons.approval.stale, true);
  assert.equal(stale.reasons.approval.met, false);
  assert.equal(stale.target, 'production');

  const none = client('tier-3-ecommerce');
  none.delivery.events.approval = {};
  const missing = ask({ client: none, jobs: [stagingJob()] });
  assert.deepEqual(missing.missing, ['approval']);
  assert.equal(missing.reasons.approval.stale, false);

  const pushed = client('tier-3-ecommerce');
  pushed.makerRun = {
    runId: RUN,
    previewPush: { at: '2026-12-01T12:00:00.000Z', sha256: OTHER, runId: RUN },
  };
  const pushedOver = ask({ client: pushed, jobs: [stagingJob()] });
  assert.deepEqual(pushedOver.missing, ['approval']);
  assert.equal(pushedOver.reasons.approval.stale, true);
});

test('an unsatisfied stored payment line is missing payment and is not re-checked', () => {
  const missing = ask({ jobs: [stagingJob()], gate: gate('missing') });
  assert.deepEqual(missing.missing, ['payment']);
  assert.equal(missing.reasons.payment.met, false);
  assert.equal(missing.reasons.payment.status, 'missing');

  const declined = ask({ jobs: [stagingJob()], gate: gate('declined') });
  assert.deepEqual(declined.missing, ['payment']);

  const waived = ask({ jobs: [stagingJob()], gate: gate('waived') });
  assert.deepEqual(waived.missing, []);

  const absent = ask({ jobs: [stagingJob()], gate: gate('have', { lines: [{ id: 'logo', status: 'missing' }] }) });
  assert.deepEqual(absent.missing, ['payment']);
  assert.equal(absent.reasons.payment.met, false);
  assert.equal(absent.reasons.payment.status, '');

  const noGate = ask({ jobs: [stagingJob()], gate: null });
  assert.ok(noGate.missing.includes('payment'));
  assert.equal(noGate.reasons.payment.required, true);
});

test('a shop with staging, a fresh approval and a satisfied payment line may go to production', () => {
  const result = ask({ jobs: [stagingJob()], paymentsLive: { live: true } });
  assert.equal(result.ok, true);
  assert.equal(result.target, 'production');
  assert.deepEqual(result.missing, []);
  assert.equal(result.reasons.next, 'production');
  assert.equal(result.reasons.paymentsLive.live, true);
  assert.equal(result.reasons.approval.met, true);
  assert.equal(result.reasons.payment.met, true);
});

test('several gaps stay in the order staging, approval, payment', () => {
  const bare = client('tier-3-ecommerce');
  bare.delivery.events.approval = {};
  const result = ask({ client: bare, jobs: [], gate: gate('missing') });
  assert.deepEqual(result.missing, ['staging', 'approval', 'payment']);
  assert.equal(result.reasons.next, 'staging');
  assert.equal(result.target, 'staging');
});

test('production needs a ready gate, and the missing id lists the ready lines', () => {
  const open = ask({
    jobs: [stagingJob()],
    gate: gate('have', { readyComplete: false, missingReady: ['products', 'seller'] }),
  });
  assert.equal(open.ok, false);
  assert.deepEqual(open.missing, ['gate']);
  assert.equal(open.target, 'production');
  assert.equal(open.reasons.gate.met, false);
  assert.deepEqual(open.reasons.gate.missingReady, ['products', 'seller']);

  const empty = ask({ jobs: [stagingJob()], gate: null });
  assert.ok(empty.missing.includes('gate'));
  assert.deepEqual(empty.reasons.gate.missingReady, []);
});

test('a plan with e-commerce needs a payment line even when the tier is not staged, and a brochure does not', () => {
  const shop = client('custom', {
    sitePlan: { status: 'active', tierId: 'custom', services: ['site', 'ecom'] },
  });
  const unpaid = ask({
    client: shop,
    jobs: [],
    gate: gate('have', { lines: [{ id: 'logo', status: 'have' }] }),
  });
  assert.equal(unpaid.reasons.staging.needed, false);
  assert.deepEqual(unpaid.missing, ['payment']);
  assert.equal(unpaid.reasons.payment.required, true);

  const brochure = ask({
    client: client('tier-2-seo'),
    jobs: [],
    gate: gate('have', { lines: [{ id: 'logo', status: 'have' }] }),
  });
  assert.equal(brochure.ok, true);
  assert.equal(brochure.reasons.payment.met, true);
  assert.equal(brochure.reasons.payment.required, false);
  assert.deepEqual(brochure.missing, []);
});

test('a stored gate tier is used when the plan does not name one', () => {
  const bare = client('tier-2-seo');
  delete bare.sitePlan;
  const result = ask({
    client: bare,
    jobs: [],
    gate: gate('missing', { tierId: 'tier-3-ecommerce' }),
  });
  assert.equal(result.reasons.staging.needed, true);
  assert.ok(result.missing.includes('staging'));
  assert.ok(result.missing.includes('payment'));
});

test('with no plan, an e-commerce tier still needs a payment line when it is not a staging tier', () => {
  const bare = client('tier-2-seo');
  delete bare.sitePlan;
  const result = ask({
    client: bare,
    settings: { publish: { ...SETTINGS.publish, staging: { ...SETTINGS.publish.staging, tiers: [] } } },
    gate: { readyComplete: true, missingReady: [], lines: [], tierId: 'tier-3-ecommerce' },
  });
  assert.equal(result.reasons.staging.needed, false);
  assert.deepEqual(result.missing, ['payment']);
});

test('a publish job input carries a passing gate only when the check passed, and a staging job carries the preview hash', () => {
  const passed = publishJobInput({ target: 'production', paymentsLive: true, previewHash: HASH, ok: true });
  assert.equal(passed.target, 'production');
  assert.equal(passed.paymentsLive, true);
  assert.equal(passed.previewHash, undefined);
  assert.equal(passed.gate && typeof passed.gate === 'object' && !Array.isArray(passed.gate) && passed.gate.ok === true, true);

  const staging = publishJobInput({ target: 'staging', paymentsLive: false, previewHash: HASH, ok: true });
  assert.equal(staging.target, 'staging');
  assert.equal(staging.previewHash, HASH);
  assert.equal(staging.gate.ok, true);

  const refused = publishJobInput({ target: 'staging', previewHash: HASH, ok: false });
  assert.equal(Object.hasOwn(refused, 'gate'), false);
  assert.equal(refused.previewHash, HASH);
});

test('a tier that is not listed never needs staging', () => {
  const brochure = client('tier-2-seo');
  brochure.delivery.events.approval = {};
  const both = ask({ client: brochure, jobs: [], gate: gate('missing') });
  assert.deepEqual(both.missing, ['approval', 'payment']);
  assert.equal(both.reasons.staging.needed, false);
  assert.equal(both.target, 'production');

  const ready = ask({
    client: client('tier-2-seo'),
    jobs: [],
    gate: gate('have'),
  });
  assert.equal(ready.ok, true);
  assert.equal(ready.target, 'production');
  assert.deepEqual(ready.missing, []);

  const otherRun = ask({ client: client('tier-2-seo'), jobs: [stagingJob({ runId: 'run-other-example' })] });
  assert.equal(otherRun.ok, true);
  assert.deepEqual(otherRun.missing, []);
});

test('evaluation does not touch the network or the clock', () => {
  let requests = 0;
  let clock = 0;
  const origFetch = globalThis.fetch;
  const origHttp = http.request;
  const origHttps = https.request;
  const origNow = Date.now;
  globalThis.fetch = (...args) => { requests += 1; return origFetch?.(...args); };
  http.request = (...args) => { requests += 1; return origHttp(...args); };
  https.request = (...args) => { requests += 1; return origHttps(...args); };
  Date.now = () => { clock += 1; return origNow(); };
  let calls = 0;
  try {
    const cases = [
      ask(),
      ask({ jobs: [stagingJob({ runId: 'run-other-example' })] }),
      ask({ jobs: [stagingJob()], gate: gate('missing') }),
      ask({ client: client('tier-2-seo'), jobs: [], gate: gate('have') }),
      ask({ jobs: [stagingJob()], paymentsLive: { live: false } }),
    ];
    calls = cases.length;
    assert.ok(cases.every((result) => result && Array.isArray(result.missing)));
  } finally {
    globalThis.fetch = origFetch;
    http.request = origHttp;
    https.request = origHttps;
    Date.now = origNow;
  }
  console.log(`requests observed ${requests}; evaluator calls ${calls}; clock calls ${clock}`);
  assert.equal(requests, 0);
  assert.ok(calls > 0);
  assert.equal(clock, 0);
});

describe('payments-live record', { concurrency: false }, () => {
test('setting and clearing payments-live appends history, and an absent client is not live', () => {
  assert.deepEqual(payments.readPaymentsLive('shop-example', { dataDir }), { live: false });
  const on = payments.setPaymentsLive('shop-example', {
    live: true,
    by: 'owner',
    reason: 'Shop on example.com can take real charges',
    now: T0,
    client: { id: 'shop-example', isTest: false, businessName: 'Example Shop' },
    dataDir,
  });
  assert.equal(on.ok, true);
  assert.equal(on.record.live, true);
  assert.equal(on.record.history.length, 1);
  assert.equal(on.record.history[0].live, true);
  assert.equal(on.record.history[0].reason, 'Shop on example.com can take real charges');

  const off = payments.setPaymentsLive('shop-example', {
    live: false,
    by: 'owner',
    reason: 'Back to test charges',
    now: T1,
    client: { id: 'shop-example', isTest: false },
    dataDir,
  });
  assert.equal(off.ok, true);
  assert.equal(off.record.live, false);
  assert.equal(off.record.history.length, 2);
  assert.equal(off.record.history[0].live, true);
  assert.equal(off.record.history[1].live, false);
  assert.equal(payments.readPaymentsLive('shop-example', { dataDir }).live, false);
  assert.equal(payments.readPaymentsLive('nobody-example', { dataDir }).live, false);
});

test('a test client or a test site is refused and the file bytes stay the same', () => {
  const path = join(dataDir, payments.PAYMENTS_LIVE_FILE);
  const before = existsSync(path) ? readFileSync(path) : null;
  const testClient = payments.setPaymentsLive('canary-example', {
    live: true,
    by: 'owner',
    reason: 'should not stick',
    now: T0,
    client: { id: 'canary-example', isTest: true, businessName: 'Example Canary' },
    dataDir,
  });
  assert.deepEqual(testClient, { ok: false, code: 'test-site' });
  const testSite = payments.setPaymentsLive('shop-example', {
    live: true,
    by: 'owner',
    reason: 'should not stick',
    now: T0,
    client: { id: 'shop-example', isTest: false },
    site: { id: 'site-example', isTest: true, domain: 'preview.example.com' },
    dataDir,
  });
  assert.deepEqual(testSite, { ok: false, code: 'test-site' });
  const after = existsSync(path) ? readFileSync(path) : null;
  assert.deepEqual(after, before);
  assert.equal(payments.readPaymentsLive('canary-example', { dataDir }).live, false);
});

test('history keeps the newest 50 entries', () => {
  for (let i = 0; i < 55; i += 1) {
    const written = payments.setPaymentsLive('shop-cap', {
      live: i % 2 === 0,
      by: 'owner',
      reason: `change ${i}`,
      now: T0 + i,
      client: { id: 'shop-cap', isTest: false },
      dataDir,
    });
    assert.equal(written.ok, true);
  }
  const record = payments.readPaymentsLive('shop-cap', { dataDir });
  assert.equal(record.history.length, 50);
  assert.equal(record.history[0].reason, 'change 5');
  assert.equal(record.history[49].reason, 'change 54');
  assert.equal(record.live, true);
});

test('two writers through the lock both keep a history entry', async () => {
  const moduleUrl = pathToFileURL(join(import.meta.dirname, '..', 'lib', 'payments-live.js')).href;
  function writer(reason, now) {
    const script = `
      const mod = await import(${JSON.stringify(moduleUrl)});
      const out = mod.setPaymentsLive('shop-race', {
        live: true,
        by: 'owner',
        reason: ${JSON.stringify(reason)},
        now: ${now},
        client: { id: 'shop-race', isTest: false, businessName: 'Example Shop' },
        dataDir: ${JSON.stringify(dataDir)},
        afterRead() { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300); },
      });
      if (!out.ok) throw new Error(out.code || 'write failed');
      process.stdout.write(JSON.stringify({ history: out.record.history.length }));
    `;
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        env: { ...process.env, APP_DATA_DIR: dataDir },
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.stderr.on('data', (chunk) => { err += chunk; });
      child.on('error', reject);
      child.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(`exit ${code}: ${err}`))));
    });
  }
  await Promise.all([writer('first owner note', T0), writer('second owner note', T1)]);
  const record = payments.readPaymentsLive('shop-race', { dataDir });
  assert.equal(record.history.length, 2);
  assert.deepEqual(record.history.map((entry) => entry.reason).sort(), ['first owner note', 'second owner note']);
});
});
