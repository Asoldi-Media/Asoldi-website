#!/usr/bin/env node
/**
 * Safe-mode soak: run the hub (API only) in safe mode with the egress recorder, drive the
 * actions that would touch the outside world, and prove that nothing left the PC except
 * loopback and the read-only hosts in scripts/safe-mode/soak-allowlist.json.
 *
 *   node scripts/safe-mode-soak.mjs --minutes 3 [--env-file <live .env>] [--port 3191] [--keep] [--plain]
 *
 * - Fresh data dir .local-data/soak (or soak-plain), seeded with synthetic clients on example.invalid.
 * - Default: the dev:safe profile (HUB_SAFE_MODE=1, APP_URL and HUB_PUBLIC_URL_FOR_MAKER local).
 * - --plain: behave like a plain `node server.js` with that .env. APP_URL, HUB_PUBLIC_URL_FOR_MAKER
 *   and HUB_SAFE_MODE come from the env file (with the live .env, APP_URL is https://asoldi.com).
 * - Both: an empty HUB_SAFE_MODE_ALLOW, and the Maker is a fake loopback server in this process
 *   (WEBSITE_MAKER_LOCAL_URL/BASE_URL point at it), so the real local Maker is never touched.
 * - EGRESS_AUDIT_ENFORCE=1: an unlisted host is also refused by the recorder (safety net), and
 *   still fails the soak.
 * - Seeded fixtures (scripts/fixtures/safe-mode-soak): two booked meetings with calendar records,
 *   two Fireflies meetings and three handled inbox messages. The soak drives the calendar write,
 *   the Fireflies refresh and live join and the inbox read on them, and each guard must refuse.
 * Pass: /api/health safeMode:true, 0 unlisted hosts, >= 1 outbox email for the due reminder,
 * an intent for every blocked drive action, 423 for the safe-mode refusals, and every URL the
 * hub hands the Maker (or returns from create-maker-run) local. Prints names, counts and the
 * local push/callback URLs only, never env values.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, createWriteStream } from 'node:fs';
import http from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { safeModeState } from '../lib/runtime-mode.js';
import { nonLocalUrlsIn } from '../lib/safe-mode-maker-urls.js';
import { planDevSafe, portInUse, readEnvFile } from './dev-safe.mjs';
import { buildCalendarClients, buildCalendarTokens, buildFirefliesStore, buildInboxStore, loadSoakFixtures, mailEgress } from './safe-mode-soak-fixtures.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ALLOWLIST = join(REPO_ROOT, 'scripts', 'safe-mode', 'soak-allowlist.json');
// Shell variables that would change what is being soaked; the soak decides these itself.
const SHELL_DROP = /^(HUB_SAFE_MODE|HUB_LISTEN_HOST|HOSTINGER|EMAIL_REDIRECT_TO|WEBSITE_MAKER_|SALES_PREVIEW_PUSH_URL|SALES_MAKER_STATUS|HUB_PUBLIC_URL_FOR_MAKER|APP_URL$)/;

function argValue(argv, flag) {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : '';
}

const SAFE_MODE_MEET_PLACEHOLDER = 'https://meet.google.com/safe-mode';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Synthetic data: one client with a due 24h reminder, a website snapshot for the prod-publish probe. */
export function seedSoakData(dataDir, now = new Date(), fixtures = loadSoakFixtures()) {
  mkdirSync(dataDir, { recursive: true });
  const iso = (offsetMs) => new Date(now.getTime() + offsetMs).toISOString();
  const client = {
    id: 'soak-client-1',
    product: 'asoldi',
    businessName: 'Soak Test Bakeri AS',
    contactPerson: 'Soak Testperson',
    contactEmail: 'soak-client@example.invalid',
    phone: '+47 400 00 000',
    city: 'Oslo',
    ownerId: 'sales:soak-rep',
    status: 'booked',
    agreedTime: true,
    meetingAt: iso(2 * 60 * 60 * 1000),
    meetingMode: 'in-person',
    meetingAddress: 'Testveien 1, 0000 Oslo',
    createdAt: iso(-3 * 24 * 60 * 60 * 1000),
    updatedAt: iso(-60 * 1000),
    reminders: {
      thankYouSentAt: iso(-24 * 60 * 60 * 1000),
      reminder3dAt: '',
      reminder3dSentAt: '',
      reminder24hAt: iso(-5 * 60 * 1000),
      reminder24hSentAt: '',
      reminder1hAt: iso(60 * 60 * 1000),
      reminder1hSentAt: '',
    },
  };
  const calendarClients = buildCalendarClients(fixtures.calendar, now);
  writeFileSync(join(dataDir, 'sales-clients.json'), JSON.stringify([client, ...calendarClients], null, 2));
  writeFileSync(join(dataDir, 'google-calendar-tokens.json'), JSON.stringify(buildCalendarTokens(fixtures.calendar), null, 2));
  writeFileSync(join(dataDir, 'fireflies-meetings.json'), JSON.stringify(buildFirefliesStore(fixtures.fireflies, now), null, 2));
  writeFileSync(join(dataDir, 'inbox-bot.json'), JSON.stringify(buildInboxStore(fixtures.inbox, now), null, 2));
  const snapshot = join(dataDir, 'sales-site-imports', client.id);
  mkdirSync(snapshot, { recursive: true });
  writeFileSync(join(snapshot, 'index.html'), '<!doctype html><title>soak</title><p>soak snapshot</p>');
  return {
    clientId: client.id,
    onlineClientId: calendarClients.find((row) => row.meetingMode === 'online')?.id || '',
    meetingIds: fixtures.fireflies.meetings.map((row) => row.meetingId),
    inboxMessages: fixtures.inbox.messages.length,
  };
}

export function analyzeEgress(lines = []) {
  const parsed = lines.map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  }).filter(Boolean);
  const startedPids = parsed.filter((row) => row.event === 'audit-start').map((row) => row.pid);
  const rows = parsed.filter((row) => !row.event);
  const byHost = {};
  for (const row of rows) {
    const key = `${row.host}:${row.port}`;
    byHost[key] = byHost[key] || { host: row.host, port: row.port, listed: row.listed, count: 0 };
    byHost[key].count += 1;
  }
  const unlisted = Object.values(byHost).filter((row) => !row.listed);
  return { total: rows.length, hosts: Object.values(byHost), unlisted, startedPids };
}

/** A loopback stand-in for the Website Maker that records every POST /api/runs/v2 body. */
export function startFakeMaker() {
  const captured = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (req.method === 'POST' && String(req.url).startsWith('/api/runs/v2')) {
        try {
          captured.push(JSON.parse(body || '{}'));
        } catch {
          captured.push({ unparsable: true });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ runId: `soak-run-${captured.length}`, handoff: {} }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  return new Promise((resolveStart) => server.listen(0, '127.0.0.1', () => {
    resolveStart({ server, captured, base: `http://127.0.0.1:${server.address().port}` });
  }));
}

/** Env for --plain: the env file as a plain `node server.js` would load it, plus the soak plumbing. */
export function plainSoakEnv({ fileEnv = {}, shellEnv = {}, plan }) {
  const env = { ...fileEnv, ...shellEnv };
  delete env.ADMIN_SECRET;
  env.PORT = plan.apiEnv.PORT;
  env.APP_DATA_DIR = plan.apiEnv.APP_DATA_DIR;
  env.NODE_OPTIONS = plan.apiEnv.NODE_OPTIONS;
  env.EGRESS_AUDIT_FILE = plan.apiEnv.EGRESS_AUDIT_FILE;
  return env;
}

async function waitForHealth(base, timeoutMs = 60_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return await res.json();
    } catch {
      // not up yet
    }
    await sleep(500);
  }
  throw new Error('hub did not answer /api/health');
}

async function call(base, path, { method = 'GET', token = '', body } = {}) {
  try {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(60_000),
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json };
  } catch (error) {
    return { status: 0, json: { message: String(error?.message || error) } };
  }
}

/** POST with a chosen Host header (fetch cannot set one). */
function postWithHost(base, path, { token = '', host, body = {} } = {}) {
  return new Promise((resolvePost) => {
    const payload = JSON.stringify(body);
    const req = http.request(new URL(path, base), {
      method: 'POST',
      headers: { Host: host, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      timeout: 60_000,
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        let json = {};
        try {
          json = JSON.parse(text || '{}');
        } catch {
          json = {};
        }
        resolvePost({ status: res.statusCode, json });
      });
    });
    req.on('error', (error) => resolvePost({ status: 0, json: { message: String(error?.message || error) } }));
    req.end(payload);
  });
}

function localAdminPassword(dataDir, envMap) {
  if (String(envMap.ADMIN_PASSWORD || '').trim()) return String(envMap.ADMIN_PASSWORD).trim();
  const file = join(dataDir, 'secrets', 'initial-admin-password');
  return existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
}

function hostOf(value) {
  try {
    return new URL(String(value || '')).hostname || '(unset)';
  } catch {
    return value ? '(not a URL)' : '(unset)';
  }
}

export async function main(argv = process.argv.slice(2)) {
  const minutes = Math.max(1, Number(argValue(argv, '--minutes')) || 3);
  const port = Number(argValue(argv, '--port')) || 3191;
  const envFile = argValue(argv, '--env-file');
  const plain = argv.includes('--plain');
  const profile = plain ? 'soak-plain' : 'soak';
  const fileEnv = envFile ? readEnvFile(resolve(envFile)) : {};
  const shellEnv = { ...process.env };
  for (const key of Object.keys(shellEnv)) if (SHELL_DROP.test(key)) delete shellEnv[key];
  const plan = planDevSafe({ argv: ['--profile', profile, '--api-port', String(port), '--ui-port', String(port + 1), '--egress-audit'], shellEnv, fileEnv, repoRoot: REPO_ROOT });
  if (await portInUse(port)) throw new Error(`port ${port} is in use`);
  const maker = await startFakeMaker();
  const env = {
    ...(plain ? plainSoakEnv({ fileEnv, shellEnv, plan }) : { ...plan.apiEnv, HUB_SAFE_MODE: '1', APP_URL: `http://127.0.0.1:${port}` }),
    HUB_SAFE_MODE_ALLOW: '',
    EMAIL_REDIRECT_TO: '',
    SALES_EMAIL_AUTOSEND: '1',
    SALES_REMINDER_POLL_MS: '15000',
    PROD_ADMIN_URL: String(plan.apiEnv.PROD_ADMIN_URL || 'https://asoldi.com'),
    WEBSITE_MAKER_LOCAL_URL: maker.base,
    WEBSITE_MAKER_BASE_URL: maker.base,
    EGRESS_AUDIT_ALLOW: ALLOWLIST,
    EGRESS_AUDIT_ENFORCE: '1',
    // A made-up key: it makes the Fireflies guards the thing that stops a call, not a missing key.
    FIREFLIES_API_KEY: 'soak-not-a-real-key',
    // Made-up Google settings and (in the seeded data) a made-up connected account: the calendar
    // sync then gets as far as the safe-mode guard, which is the thing under test.
    GOOGLE_OAUTH_CLIENT_ID: 'soak-not-a-real-client',
    GOOGLE_OAUTH_CLIENT_SECRET: 'soak-not-a-real-secret',
    GOOGLE_OAUTH_REDIRECT_URI: `http://127.0.0.1:${port}/api/google/callback`,
  };
  const decided = safeModeState(env);
  if (!decided.on) {
    maker.server.close();
    throw new Error(`refusing to soak: safe mode would be OFF (${decided.reason}). The soak never runs the hub with live keys outside safe mode.`);
  }
  rmSync(plan.dataDir, { recursive: true, force: true });
  const { clientId, onlineClientId, meetingIds, inboxMessages } = seedSoakData(plan.dataDir);
  const auditFile = env.EGRESS_AUDIT_FILE;
  const logFile = join(plan.dataDir, 'hub.log');
  const log = createWriteStream(logFile);
  console.log(`[soak] ${plain ? 'plain node server.js' : 'dev:safe profile'}, ${minutes} min, port ${port}, data .local-data/${profile}, env file ${envFile ? 'loaded' : '(none)'} (${Object.keys(fileEnv).length} keys), APP_URL host ${hostOf(env.APP_URL)}`);
  const child = spawn(process.execPath, ['server.js'], { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  const base = `http://127.0.0.1:${port}`;
  const report = { ok: false, mode: plain ? 'plain' : 'dev:safe', checks: {}, drive: {}, egress: null, intents: {}, outbox: 0, maker: {} };
  try {
    const health = await waitForHealth(base);
    report.checks.healthSafeMode = health.safeMode === true;
    // The hub makes its first admin password a moment after it starts listening; a loaded PC takes
    // longer than a fixed pause, so wait for the file instead.
    let password = localAdminPassword(plan.dataDir, env);
    for (let waited = 0; !password && waited < 60_000; waited += 500) {
      await sleep(500);
      password = localAdminPassword(plan.dataDir, env);
    }
    await sleep(1000);
    // The hub stores the hashed password a moment after it writes the file, so an early sign-in
    // is refused: try again for a while before calling it a failure.
    let login = { status: 0, json: {} };
    for (let waited = 0; waited <= 60_000; waited += 1000) {
      login = await call(base, '/api/admin/login', { method: 'POST', body: { username: env.ADMIN_USERNAME || 'asoldi.com', password } });
      if (login.json?.token) break;
      await sleep(1000);
    }
    const token = login.json?.token || '';
    report.checks.localAdminLogin = Boolean(token);
    // Drive: each of these would reach a real system without safe mode.
    const drive = {
      prodPublish: await call(base, `/api/admin/sales/${clientId}/publish-preview-to-prod`, { method: 'POST', token }),
      stripeWebhookAdmin: await call(base, '/api/hub/payments-platform/stripe-webhook', { method: 'POST', token }),
      publicTunnel: await call(base, '/api/admin/sales/maker-tunnel/start', { method: 'POST', token, body: {} }),
      infokort: await call(base, '/api/admin/sales/refresh-upcoming-links', { method: 'POST', token, body: {} }),
      firefliesRefresh: await call(base, '/api/admin/fireflies/meetings/soak-meeting/refresh', { method: 'POST', token }),
    };
    for (const [name, result] of Object.entries(drive)) report.drive[name] = result.status;
    report.checks.refusalsAre423 = [drive.prodPublish, drive.stripeWebhookAdmin, drive.publicTunnel].every((result) => result.status === 423);
    // Calendar, Fireflies and inbox on the seeded records. Each would reach Google, Fireflies or a
    // mailbox without safe mode; here each must be refused or answer from local data only.
    const guards = {
      calendarOpenMeet: await call(base, `/api/admin/sales/${onlineClientId}/open-meet`, { method: 'POST', token, body: {} }),
      calendarBackfill: await call(base, '/api/admin/sales/backfill-calendar', { method: 'POST', token, body: { dryRun: false, notifyAttendees: false } }),
      firefliesRefreshSeeded: await call(base, `/api/admin/fireflies/meetings/${meetingIds[0]}/refresh`, { method: 'POST', token }),
      firefliesLiveJoin: await call(base, `/api/admin/sales/${onlineClientId}/fireflies/live-join`, { method: 'POST', token, body: { slotKey: 'soak-slot' } }),
      firefliesList: await call(base, '/api/admin/fireflies/meetings', { token }),
      inboxStatus: await call(base, '/api/admin/inbox-bot/status', { token }),
      inboxPeek: await call(base, '/api/admin/inbox-bot/peek', { token }),
      inboxBackfill: await call(base, '/api/admin/inbox-bot/backfill', { method: 'POST', token, body: { apply: false } }),
    };
    for (const [name, result] of Object.entries(guards)) report.drive[name] = result.status;
    const rowsOf = (result) => (Array.isArray(result.json?.meetings) ? result.json.meetings : []);
    const listedIds = new Set(rowsOf(guards.firefliesList).map((row) => row.meetingId));
    report.seeded = {
      firefliesListed: meetingIds.filter((id) => listedIds.has(id)).length,
      inboxListed: Array.isArray(guards.inboxStatus.json?.items) ? guards.inboxStatus.json.items.length : 0,
      inboxSeeded: inboxMessages,
    };
    report.checks.firefliesRefreshRefused = guards.firefliesRefreshSeeded.status === 502;
    report.checks.firefliesLiveJoinRefused = guards.firefliesLiveJoin.status === 423;
    report.checks.firefliesSeededListed = report.seeded.firefliesListed === meetingIds.length;
    report.checks.inboxSeededListed = report.seeded.inboxListed === inboxMessages;
    report.checks.inboxReadStaysLocal = guards.inboxPeek.json?.skipped === true && guards.inboxBackfill.json?.skipped === true;
    // Maker handoff: the URL typed in Sales, then a request that looks like it reached asoldi.com
    // with no Maker URL (before the fix this returned a browser handoff carrying asoldi.com URLs).
    const typed = await call(base, `/api/admin/sales/${clientId}/create-maker-run`, { method: 'POST', token, body: { websiteMakerBaseUrl: maker.base } });
    const asIfPublic = await postWithHost(base, `/api/admin/sales/${clientId}/create-maker-run`, { token, host: 'asoldi.com', body: { forceNewRun: true } });
    report.drive.makerTyped = typed.status;
    report.drive.makerAsIfPublic = asIfPublic.status;
    // The calendar guard answers with a placeholder Meet link (lib/google-calendar.js, safeModeCalendarEvent):
    // it points nowhere and is the proof the guard stood in, so it is not an off-machine URL.
    const offMachine = [...nonLocalUrlsIn(maker.captured), ...nonLocalUrlsIn([typed.json, asIfPublic.json])]
      .filter((url) => url !== SAFE_MODE_MEET_PLACEHOLDER);
    report.maker = {
      runsCreated: maker.captured.length,
      browserHandoff: [typed.json?.browserHandoff, asIfPublic.json?.browserHandoff].some((value) => value === true),
      pushUrls: [...new Set(maker.captured.map((body) => String(body.salesPreviewPushUrl || '')))],
      callbackUrls: [...new Set(maker.captured.map((body) => String(body.salesCallbackUrl || '')))],
      offMachineUrls: offMachine.length,
    };
    report.checks.makerServerToServer = typed.status === 200 && asIfPublic.status === 200 && maker.captured.length >= 2 && !report.maker.browserHandoff;
    report.checks.makerUrlsLocal = offMachine.length === 0 && report.maker.pushUrls.length > 0 && report.maker.pushUrls.every(Boolean) && report.maker.callbackUrls.every(Boolean);
    const deadline = Date.now() + minutes * 60_000;
    while (Date.now() < deadline) await sleep(5000);
    const state = await call(base, '/api/admin/system/safe-mode?intents=500', { token });
    const outbox = await call(base, '/api/admin/system/outbox?limit=50', { token });
    report.outbox = Number(outbox.json?.total || 0);
    for (const intent of state.json?.intents || []) report.intents[intent.kind] = (report.intents[intent.kind] || 0) + 1;
    report.counters = state.json?.counters || {};
    report.jobs = state.json?.jobs || {};
    report.checks.inboxLoopOff = report.jobs.inboxBot === 'off' && report.jobs.firefliesIngest === 'off' && report.jobs.firefliesLiveJoin === 'off';
  } finally {
    child.kill('SIGTERM');
    await sleep(1500);
    if (child.exitCode === null) child.kill('SIGKILL');
    log.end();
    maker.server.close();
  }
  const lines = existsSync(auditFile) ? readFileSync(auditFile, 'utf8').split('\n').filter(Boolean) : [];
  report.egress = analyzeEgress(lines);
  report.checks.recorderActiveInHub = report.egress.startedPids.includes(child.pid);
  report.checks.zeroUnlistedEgress = report.egress.unlisted.length === 0;
  report.checks.outboxHasReminder = report.outbox >= 1;
  report.mailEgress = mailEgress(report.egress.hosts).length;
  report.checks.noMailLeftTheMachine = report.mailEgress === 0;
  report.checks.calendarWriteIntent = Boolean(report.intents.calendarWrite);
  report.checks.firefliesIngestIntent = Boolean(report.intents.firefliesIngest);
  report.checks.prodPublishIntent = Boolean(report.intents.prodPublish);
  report.checks.stripeWebhookAdminIntent = Boolean(report.intents.stripeWebhookAdmin);
  report.checks.publicTunnelIntent = Boolean(report.intents.publicTunnel);
  report.ok = Object.values(report.checks).every(Boolean);
  writeFileSync(join(plan.dataDir, 'soak-report.json'), JSON.stringify(report, null, 2));
  console.log(`[soak] egress connections=${report.egress.total} hosts=${report.egress.hosts.map((h) => `${h.host}:${h.port}x${h.count}${h.listed ? '' : ' UNLISTED'}`).join(', ') || '(none)'}`);
  console.log(`[soak] intents ${JSON.stringify(report.intents)}`);
  console.log(`[soak] seeded ${JSON.stringify(report.seeded || {})} jobs inboxBot=${report.jobs?.inboxBot} firefliesIngest=${report.jobs?.firefliesIngest}`);
  console.log(`[soak] outbox=${report.outbox} drive=${JSON.stringify(report.drive)}`);
  console.log(`[soak] maker runs=${report.maker.runsCreated ?? 0} push=${(report.maker.pushUrls || []).join(',') || '(none)'} callback=${(report.maker.callbackUrls || []).join(',') || '(none)'} offMachine=${report.maker.offMachineUrls ?? '?'} browserHandoff=${Boolean(report.maker.browserHandoff)}`);
  for (const [name, pass] of Object.entries(report.checks)) console.log(`[soak] ${pass ? 'PASS' : 'FAIL'} ${name}`);
  console.log(`[soak] ${report.ok ? 'PASSED' : 'FAILED'} (report: .local-data/${profile}/soak-report.json, hub log: .local-data/${profile}/hub.log)`);
  if (!argv.includes('--keep') && report.ok) {
    // keep the report and log, drop the seeded data and outbox
    for (const name of ['sales-clients.json', 'sales-site-imports', 'outbox', 'fireflies-meetings.json', 'inbox-bot.json', 'google-calendar-tokens.json']) rmSync(join(plan.dataDir, name), { recursive: true, force: true });
  }
  return report.ok ? 0 : 1;
}

function isDirectRun() {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  main().then((code) => process.exit(code)).catch((error) => {
    console.error(`[soak] ${error?.message || error}`);
    process.exit(1);
  });
}
