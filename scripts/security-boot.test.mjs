// Boots the real hub (server.js) on a random local port with a throwaway data dir and no
// real credentials, then probes the security behaviour over HTTP. Nothing leaves 127.0.0.1:
// the child gets only fake env values, so background jobs have no keys to call out with.
//
// Run: node --test scripts/security-boot.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const LEAKED_SECRET = 'fake-leaked-fireflies-signing-secret-boot';
const LEAKED_TOKEN = 'fake-leaked-fireflies-url-token-boot';
const BODY = '{"meeting_id":"BOOTTEST","event":"meeting.bot_joined"}';

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function forge(secret, payload) {
  const data = JSON.stringify(payload);
  const sig = createHmac('sha256', secret).update(data).digest('hex');
  return Buffer.from(JSON.stringify({ data, sig })).toString('base64url');
}

function hubSign(secret, body) {
  return `sha256=${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`;
}

async function waitFor(check, { timeoutMs = 45_000, stepMs = 150, what = 'condition' } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  throw new Error(`timed out waiting for ${what}`);
}

test('local hub boot: forged and stale tokens, logout everywhere, Fireflies rotation, counters', { timeout: 120_000 }, async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-security-boot-'));
  const home = mkdtempSync(join(tmpdir(), 'asoldi-security-home-'));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot || '',
    TEMP: process.env.TEMP || tmpdir(),
    TMP: process.env.TMP || tmpdir(),
    HOME: home,
    USERPROFILE: home,
    APP_DATA_DIR: dataDir,
    PORT: String(port),
    PERSIST_PRODUCTION_ENV: '0',
    SALES_EMAIL_AUTOSEND: '0',
    // The public default must be ignored: the hub falls back to a disk secret.
    ADMIN_SECRET: 'change-me-in-production',
    FIREFLIES_WEBHOOK_SECRET: LEAKED_SECRET,
    FIREFLIES_WEBHOOK_TOKEN: LEAKED_TOKEN,
    WEBSITE_MAKER_LOCAL_URL: 'http://127.0.0.1:9',
  };
  let logs = '';
  const child = spawn(process.execPath, ['server.js'], { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (chunk) => { logs += chunk; });
  child.stderr.on('data', (chunk) => { logs += chunk; });
  t.after(async () => {
    child.kill();
    await new Promise((resolve) => setTimeout(resolve, 300));
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  try {
    await waitFor(() => logs.includes('Server running on port'), { what: 'server start' });
    const passwordFile = join(dataDir, 'secrets', 'initial-admin-password');
    await waitFor(() => existsSync(passwordFile) && existsSync(join(dataDir, 'admin.json')), { what: 'initial admin' });
    const diskSecret = readFileSync(join(dataDir, 'secrets', 'admin-secret'), 'utf8').trim();
    const adminPassword = readFileSync(passwordFile, 'utf8').trim();
    const now = Date.now();

    // 1. Tokens signed with public defaults are refused; the env default was ignored.
    for (const fake of ['change-me-in-production', 'change-me']) {
      const res = await fetch(`${base}/api/hub/sites`, {
        headers: { authorization: `Bearer ${forge(fake, { role: 'admin', username: 'asoldi.com', at: now })}` },
      });
      assert.equal(res.status, 401, `forged with ${fake.length}-char default`);
    }

    // 2. Real admin login works; a 31-day-old token signed with the real secret is refused.
    const login = await fetch(`${base}/api/admin/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'asoldi.com', password: adminPassword }),
    });
    assert.equal(login.status, 200);
    let adminToken = (await login.json()).token;
    const admin = () => ({ authorization: `Bearer ${adminToken}` });
    assert.equal((await fetch(`${base}/api/hub/sites`, { headers: admin() })).status, 200);
    const stale = forge(diskSecret, { role: 'admin', username: 'asoldi.com', at: now - 31 * 24 * 60 * 60 * 1000 });
    assert.equal((await fetch(`${base}/api/hub/sites`, { headers: { authorization: `Bearer ${stale}` } })).status, 401);

    // 3. Security overview: sources, never values.
    const overviewRes = await fetch(`${base}/api/admin/system/security`, { headers: admin() });
    assert.equal(overviewRes.status, 200);
    const overviewText = await overviewRes.text();
    assert.equal(overviewText.includes(diskSecret), false);
    const overview = JSON.parse(overviewText);
    assert.equal(overview.adminSecretSource, 'disk');
    assert.equal(overview.adminSecretEnvRejected, 'known-default');
    assert.equal(overview.tokens.maxTokenAgeDays, 30);

    // 4. Fireflies: the leaked env credentials get 401; the disk secret gets 200.
    const leakedSigned = await fetch(`${base}/api/webhooks/fireflies`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hub-signature': hubSign(LEAKED_SECRET, BODY) },
      body: BODY,
    });
    assert.equal(leakedSigned.status, 401);
    const leakedQuery = await fetch(`${base}/api/webhooks/fireflies?token=${encodeURIComponent(LEAKED_TOKEN)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: BODY,
    });
    assert.equal(leakedQuery.status, 401);
    const reveal = await (await fetch(`${base}/api/admin/security/fireflies-webhook/reveal`, { method: 'POST', headers: admin() })).json();
    assert.match(reveal.secret, /^[0-9a-f]{64}$/);
    const good = await fetch(`${base}/api/webhooks/fireflies`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hub-signature': hubSign(reveal.secret, BODY) },
      body: BODY,
    });
    assert.equal(good.status, 200);
    assert.equal((await good.json()).reason, 'ignored-event');
    const ffStatus = await (await fetch(`${base}/api/admin/security/fireflies-webhook`, { headers: admin() })).json();
    assert.equal(ffStatus.lastVerified.via, 'data-signature');
    assert.equal(ffStatus.counters['fireflies-webhook-retired-credential'].total, 2);
    assert.deepEqual(ffStatus.retiredEnvPresent, { secret: true, token: true });

    const rotated = await (await fetch(`${base}/api/admin/security/fireflies-webhook/rotate`, { method: 'POST', headers: admin() })).json();
    const oldSecret = await fetch(`${base}/api/webhooks/fireflies`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hub-signature': hubSign(reveal.secret, BODY) },
      body: BODY,
    });
    assert.equal(oldSecret.status, 401);
    assert.notEqual(rotated.secret, reveal.secret);

    // 5. Client portal: log out everywhere.
    const signup = await fetch(`${base}/api/client/auth/signup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'boot-client@example.com', password: 'boot-password-1' }),
    });
    assert.equal(signup.status, 201);
    const deviceA = (await signup.json()).token;
    const loginB = await fetch(`${base}/api/client/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'boot-client@example.com', password: 'boot-password-1' }),
    });
    const deviceB = (await loginB.json()).token;
    const profile = (token) => fetch(`${base}/api/client/profile`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal((await profile(deviceA)).status, 200);
    assert.equal((await profile(deviceB)).status, 200);
    const out = await fetch(`${base}/api/client/account/logout-everywhere`, { method: 'POST', headers: { authorization: `Bearer ${deviceA}` } });
    assert.equal(out.status, 200);
    assert.equal((await profile(deviceA)).status, 401);
    assert.equal((await profile(deviceB)).status, 401);
    const relogin = await fetch(`${base}/api/client/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'boot-client@example.com', password: 'boot-password-1' }),
    });
    const deviceC = (await relogin.json()).token;
    assert.equal((await profile(deviceC)).status, 200);

    // 6. Admin revokes every client token; the admin keeps working with a fresh token after revoking admins.
    const revokeClients = await fetch(`${base}/api/admin/security/revoke-tokens`, {
      method: 'POST',
      headers: { ...admin(), 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'client' }),
    });
    assert.equal(revokeClients.status, 200);
    assert.equal((await profile(deviceC)).status, 401);
    const oldAdmin = adminToken;
    const revokeAdmins = await (await fetch(`${base}/api/admin/security/revoke-tokens`, {
      method: 'POST',
      headers: { ...admin(), 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'admin' }),
    })).json();
    adminToken = revokeAdmins.token;
    assert.equal((await fetch(`${base}/api/hub/sites`, { headers: { authorization: `Bearer ${oldAdmin}` } })).status, 401);
    assert.equal((await fetch(`${base}/api/hub/sites`, { headers: admin() })).status, 200);

    // 7. Maker callbacks with a wrong token are refused and counted.
    const callback = await fetch(`${base}/api/admin/sales/maker-status-callback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sales-callback-token': 'wrong-token-value' },
      body: JSON.stringify({ event: 'run.step.updated' }),
    });
    assert.equal(callback.status, 401);
    const counters = (await (await fetch(`${base}/api/admin/system/security`, { headers: admin() })).json()).counters;
    assert.equal(counters['maker-callback-rejected'].total, 1);

    // 8. The read-only probe (WS0.32) passes against the real hub; only the Fireflies API key is
    //    missing here because the boot env has none on purpose (no calls to Fireflies).
    const { runProbe } = await import('./security/probe-hub.mjs');
    const report = await runProbe({ target: base, adminToken, siteDomain: 'probe.example' });
    const byId = Object.fromEntries(report.checks.map((check) => [check.id, check]));
    for (const id of ['health', 'forged-token:23', 'forged-token:9', 'site-config', 'recordings', 'counters']) {
      assert.equal(byId[id].ok, true, `${id}: ${byId[id].detail}`);
    }
    assert.equal(byId.fireflies.ok, false);
  } catch (error) {
    console.error(logs.split(/\r?\n/).slice(-40).join('\n'));
    throw error;
  }
});
