// Hourly Brevo account sync: plan tier and monthly quota from a synthetic account, unknown plans
// stay off, and the two loops are named and stay off in safe mode.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-email-account-'));
process.env.APP_DATA_DIR = dataDir;
delete process.env.BREVO_API_KEY;

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixturePath = join(root, 'scripts/fixtures/email/brevo-account-starter.json');
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));

const store = await import('../data/email-store.js');
const { campaignsPlanAllows } = await import('../lib/email-site-config.js');
const sync = await import('../lib/email-account-sync.js');
const safeMode = await import('../lib/safe-mode.js');

function emailsIn(text) {
  return text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/g) || [];
}

test('the starter fixture has no real address, key or scanned name', () => {
  const raw = readFileSync(fixturePath, 'utf8');
  const bad = emailsIn(raw).filter((email) => !email.endsWith('@example.invalid'));
  assert.deepEqual(bad, []);
  assert.equal(/xkeysib-[a-z0-9]/i.test(raw), false);
  const names = String(process.env.SECRET_SCAN_NAMES || '').split(',').map((name) => name.trim()).filter(Boolean);
  for (const name of names) assert.equal(raw.includes(name), false, name);
  const planted = raw.replace('owner@example.invalid', 'owner@planted.test');
  const found = emailsIn(planted).filter((email) => !email.endsWith('@example.invalid'));
  assert.deepEqual(found, ['owner@planted.test']);
});

test('sync sets the Starter tier and the monthly quota from the fixture', async () => {
  const saved = await sync.syncBrevoAccount({ account: fixture, now: Date.parse('2026-11-06T00:00:00Z') });
  assert.equal(saved.brevo.planTier, 'starter');
  assert.equal(saved.quota.mode, 'monthly');
  assert.equal(saved.quota.limit, 10000);
  assert.equal(saved.brevo.termsConfirmedAt, '2026-10-23');
  assert.equal(sync.BREVO_TERMS_RECORDED_AT, '2026-10-23');
  const again = await sync.syncBrevoAccount({
    account: { ...fixture, termsConfirmedAt: '1999-01-01' },
    now: Date.parse('2026-11-06T01:00:00Z'),
  });
  assert.equal(again.brevo.termsConfirmedAt, '2026-10-23', 'the account payload does not set the terms date');
});

test('an unknown plan string keeps campaigns off', async () => {
  const saved = await sync.syncBrevoAccount({
    account: { plan: [{ type: 'not-a-real-plan', creditsType: 'sendLimit', credits: 10 }] },
  });
  assert.equal(saved.brevo.planTier, 'unknown');
  assert.deepEqual(campaignsPlanAllows(saved), { allowed: false, reason: 'plan_unknown' });
});

test('a downgrade to the free plan drops the monthly quota and an unknown plan leaves it alone', async () => {
  const paid = await sync.syncBrevoAccount({ account: { plan: [{ type: 'starter', creditsType: 'sendLimit', credits: 20000 }] } });
  assert.equal(paid.quota.mode, 'monthly');
  assert.equal(paid.quota.limit, 20000);
  const unknown = await sync.syncBrevoAccount({ account: { plan: [{ type: 'mystery', creditsType: 'sendLimit', credits: 1 }] } });
  assert.equal(unknown.quota.mode, 'monthly', 'unknown does not change the quota');
  const free = await sync.syncBrevoAccount({ account: { plan: [{ type: 'free', creditsType: 'sendLimit', credits: 300 }] } });
  assert.equal(free.quota.mode, 'daily');
  assert.equal(free.quota.limit, 300);
});

test('the terms note names the plan, the quota and the date', () => {
  const doc = readFileSync(join(root, 'docs/email-brevo-terms.md'), 'utf8');
  assert.match(doc, /plan/i);
  assert.match(doc, /quota/i);
  assert.match(doc, /2026-10-23/);
});

test('the account sync and the health sweep are named loops and do not run in safe mode', async () => {
  const server = readFileSync(join(root, 'server.js'), 'utf8');
  assert.equal(server.split('emailAccountSync: () => startEmailAccountSyncLoop(),').length - 1, 1);
  assert.equal(server.split('emailHealth: () => startEmailHealthLoop(),').length - 1, 1);
  const runtime = await import('../lib/runtime-mode.js');
  assert.ok(runtime.KNOWN_LOOPS.includes('emailAccountSync'));
  assert.ok(runtime.KNOWN_LOOPS.includes('emailHealth'));
  assert.equal(safeMode.BACKGROUND_JOBS.emailAccountSync.safe, 'off');
  assert.equal(safeMode.BACKGROUND_JOBS.emailHealth.safe, 'off');

  safeMode.installSafeMode({ env: { HUB_SAFE_MODE: '1' }, dataDir, log: null, egress: false });
  let calls = 0;
  const held = await sync.runEmailAccountSync({
    getAccount: async () => { calls += 1; return fixture; },
  });
  assert.equal(held.ran, false);
  assert.equal(held.reason, 'safe-mode');
  assert.equal(calls, 0);

  safeMode.resetSafeModeForTests();
  await store.saveEmailSettings({ enabled: false });
  const off = await sync.runEmailAccountSync({
    getAccount: async () => { calls += 1; return fixture; },
  });
  assert.equal(off.reason, 'disabled');
  assert.equal(calls, 0);
});
