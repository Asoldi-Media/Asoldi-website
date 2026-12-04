// Profile facts and booker meetings in the brief extractor. Stubbed answers only: no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-intake-profile-'));
process.env.APP_DATA_DIR = dataDir;
delete process.env.DATA_DIR;

const {
  BRIEF_PROMPT_VERSION,
  createMemoryChunkCache,
  extractMeeting,
  normalizeMapOutput,
  normalizePurpose,
  promptFor,
  taskForPurpose,
} = await import('../lib/delivery-brief/extract.js');
const { canonicalJson, sha256 } = await import('../lib/delivery-brief/text.js');
const { readClientTranscripts } = await import('../lib/delivery-brief/sources.js');

test.after(() => rmSync(dataDir, { recursive: true, force: true }));

function emptyAnswer() {
  return { facts: [], directives: [], iterations: [], promises: [], followUps: [], approvalSignals: [], requests: [], openQuestions: [] };
}

test('prompts differ by purpose, carry the goal rules, and the hash follows the prompt version', () => {
  const booker = promptFor('booker');
  const sales = promptFor('sales');
  const workshop = promptFor('workshop');
  assert.notEqual(booker.system, sales.system);
  assert.notEqual(sales.system, workshop.system);
  assert.notEqual(booker.promptHash, sales.promptHash);
  assert.equal(booker.task, 'brief.map');
  assert.equal(sales.task, 'brief.map');
  assert.equal(taskForPurpose('booker'), 'brief.map');
  for (const prompt of [booker, sales, workshop]) {
    assert.match(prompt.system, /website\.goal\.category/);
    assert.match(prompt.system, /contact \(write or a contact form\)/);
    assert.match(prompt.system, /lead-capture/);
    assert.match(prompt.system, /never guessed/);
  }
  assert.match(booker.system, /meeting booker/);
  assert.match(sales.system, /website\.outOfScope/);
  assert.match(sales.system, /website\.routing\.nav/);
  assert.match(workshop.system, /website\.outOfScope/);
  assert.match(workshop.system, /website\.routing\.nav/);
  assert.equal(sales.schema.properties.facts.items.required.includes('route'), false);
  assert.equal(typeof sales.schema.properties.facts.items.properties.route, 'object');
  assert.equal(typeof sales.schema.properties.facts.items.properties.parent, 'object');
  assert.equal(BRIEF_PROMPT_VERSION, 3);
  const hashFor = (version) => sha256(canonicalJson({ version, purpose: sales.purpose, system: sales.system, schema: sales.schema }));
  assert.equal(sales.promptHash, hashFor(BRIEF_PROMPT_VERSION));
  assert.notEqual(hashFor(1), hashFor(BRIEF_PROMPT_VERSION));
  assert.notEqual(hashFor(2), hashFor(BRIEF_PROMPT_VERSION));
});

test('normalizePurpose keeps booker and falls back to sales', () => {
  assert.equal(normalizePurpose('booker'), 'booker');
  assert.equal(normalizePurpose(' Booker '), 'booker');
  assert.equal(normalizePurpose('nope'), 'sales');
  assert.equal(normalizePurpose(''), 'sales');
});

test('an invalid goal category is dropped, call is kept, and a domain url becomes a host', () => {
  const { items, invalid } = normalizeMapOutput({
    ...emptyAnswer(),
    facts: [
      { path: 'website.goal.category', value: 'ring', quote: 'et sitat', speaker: 'Kunde' },
      { path: 'website.goal.category', value: 'call', quote: 'et sitat', speaker: 'Kunde' },
      { path: 'website.domain.name', value: 'https://www.Example.no/x', quote: 'et sitat', speaker: 'Kunde' },
      { path: 'website.domain.ownership', value: 'lease', quote: 'et sitat', speaker: 'Kunde' },
      { path: 'website.goal.url', value: 'ring oss', quote: 'et sitat', speaker: 'Kunde' },
    ],
  });
  assert.equal(invalid, 3);
  assert.deepEqual(items.map((item) => [item.path, item.value]), [
    ['website.goal.category', 'call'],
    ['website.domain.name', 'example.no'],
  ]);
});

test('nav and out-of-scope facts parse, and invalid ones are dropped', () => {
  const { items, invalid } = normalizeMapOutput({
    ...emptyAnswer(),
    facts: [
      { path: 'website.routing.nav', value: 'Tjenester', route: '/tjenester', parent: 'Mer', quote: 'et sitat', speaker: 'Kunde' },
      { path: 'website.routing.nav', value: 'Om oss', quote: 'et sitat', speaker: 'Kunde' },
      { path: 'website.routing.nav', value: 'Butikk', route: 'butikk', quote: 'et sitat', speaker: 'Kunde' },
      { path: 'website.routing.nav', value: '   ', route: '/tom', quote: 'et sitat', speaker: 'Kunde' },
      { path: 'website.outOfScope', value: 'Nettbutikk', quote: 'et sitat', speaker: 'Kunde' },
      { path: 'website.outOfScope', value: '   ', quote: 'et sitat', speaker: 'Kunde' },
    ],
  });
  assert.equal(invalid, 3);
  assert.deepEqual(items.map((item) => ({ path: item.path, value: item.value, route: item.route, parent: item.parent })), [
    { path: 'website.routing.nav', value: 'Tjenester', route: '/tjenester', parent: 'Mer' },
    { path: 'website.routing.nav', value: 'Om oss', route: undefined, parent: undefined },
    { path: 'website.outOfScope', value: 'Nettbutikk', route: undefined, parent: undefined },
  ]);
});

test('a real nav or out-of-scope quote is kept and an invented one is dropped', async () => {
  const transcript = [
    'Kunde: Vi skal ikke ha nettbutikk, det ligger utenfor oppdraget.',
    'Selger: Menyen skal ha Tjenester som peker til tjenester.',
  ].join('\n');
  const llm = {
    json: async () => ({
      data: {
        ...emptyAnswer(),
        facts: [
          { path: 'website.outOfScope', value: 'Nettbutikk', quote: 'Vi skal ikke ha nettbutikk', speaker: 'Kunde' },
          { path: 'website.routing.nav', value: 'Tjenester', route: '/tjenester', quote: 'Menyen skal ha Tjenester som peker til tjenester', speaker: 'Selger' },
          { path: 'website.outOfScope', value: 'App', quote: 'dette sitatet finnes ikke her', speaker: 'Kunde' },
          { path: 'website.routing.nav', value: 'Butikk', route: 'ikke en sti', quote: 'Menyen skal ha Tjenester som peker til tjenester', speaker: 'Selger' },
        ],
      },
    }),
  };
  const result = await extractMeeting({
    meeting: { meetingId: 'm-scope', purpose: 'workshop', transcript },
    llm,
    cache: createMemoryChunkCache(),
    clientId: 'syn-scope',
  });
  assert.equal(result.droppedInvalid, 1);
  assert.equal(result.droppedUnverified, 1);
  assert.deepEqual(result.items.map((item) => [item.path, item.value, item.route]), [
    ['website.outOfScope', 'Nettbutikk', undefined],
    ['website.routing.nav', 'Tjenester', '/tjenester'],
  ]);
  assert.ok(result.items.every((item) => item.quoteVerified === true && item.quote && item.speaker));
});

test('a booker call drops contact phone and email, and keeps the address', async () => {
  const transcript = [
    'Kunde: Vi holder til i Storgata 4 i Fjordvik sentrum.',
    'Kunde: Ring meg på +47 000 00 000, det er mitt direkte nummer.',
    'Kunde: E-posten min er nils.holm@example.no for denne samtalen.',
  ].join('\n');
  const llm = {
    json: async () => ({
      data: {
        ...emptyAnswer(),
        facts: [
          { path: 'contact.address', value: 'Storgata 4', quote: 'Vi holder til i Storgata 4 i Fjordvik', speaker: 'Kunde' },
          { path: 'contact.phone', value: '+47 000 00 000', quote: 'Ring meg på +47 000 00 000', speaker: 'Kunde' },
          { path: 'contact.email', value: 'nils.holm@example.no', quote: 'E-posten min er nils.holm@example.no', speaker: 'Kunde' },
        ],
      },
    }),
  };
  const result = await extractMeeting({
    meeting: { meetingId: 'm-booker', purpose: 'booker', startedAt: '2026-09-01T09:00:00.000Z', transcript },
    llm,
    cache: createMemoryChunkCache(),
    clientId: 'syn-booker',
  });
  assert.equal(result.purpose, 'booker');
  assert.equal(result.droppedBookerContact, 2);
  assert.deepEqual(result.items.map((item) => item.path), ['contact.address']);
  assert.equal(result.items.some((item) => item.path === 'contact.phone' || item.path === 'contact.email'), false);
});

test('an invented quote on a profile path is rejected and a real one is kept', async () => {
  const transcript = 'Kunde: Vi er enige om at besøkende skal ringe oss.';
  const llm = {
    json: async () => ({
      data: {
        ...emptyAnswer(),
        facts: [
          { path: 'website.goal.category', value: 'call', quote: 'besøkende skal ringe oss', speaker: 'Kunde' },
          { path: 'website.goal.text', value: 'Oppspinn', quote: 'dette sitatet finnes ikke her', speaker: 'Kunde' },
        ],
      },
    }),
  };
  const result = await extractMeeting({
    meeting: { meetingId: 'm-workshop', purpose: 'workshop', transcript },
    llm,
    cache: createMemoryChunkCache(),
    clientId: 'syn-booker',
  });
  assert.deepEqual(result.items.map((item) => item.value), ['call']);
  assert.equal(result.droppedUnverified, 1);
});

test('a stored booker meeting keeps its purpose for extraction', async () => {
  const client = { id: 'syn-booker', meetings: [{ meetingId: 'm-booker', purpose: 'booker', startedAt: '2026-09-01T09:00:00.000Z' }] };
  const meetings = await readClientTranscripts(client, {
    deps: {
      readArchivedTranscripts: () => [],
      readStoredMeeting: () => ({ meetingId: 'm-booker', transcript: 'Kunde: Hei fra verkstedet.' }),
    },
  });
  assert.equal(meetings.length, 1);
  assert.equal(meetings[0].purpose, 'booker');
});

// ---------------------------------------------------------------- booker transcript endpoint

const hosts = await import('../data/maker-hosts.js');
const hardening = await import('../lib/auth-hardening.js');
const makerAuthLib = await import('../lib/maker-auth.js');
const meta = await import('../lib/maker-host-meta.js');
const sales = await import('../data/sales.js');
const routes = await import('../lib/routes/brief-routes.js');
const { defaultAutomationSettings } = await import('../data/automation-settings.js');
const { testReleases } = await import('./fixtures/test-releases.mjs');
const { readStoredFirefliesMeeting } = await import('../lib/fireflies-webhook.js');

function settingsWith(brief, extra = {}) {
  const settings = defaultAutomationSettings();
  return { ...settings, releases: testReleases(), brief: { ...settings.brief, ...brief }, ...extra };
}

const TOKEN = 'bokmerke-alfa-991';
const TRANSCRIPT = `Kunde: Ring meg på +47 000 00 000, det er mitt direkte nummer ${TOKEN}.`;

function spyConsole() {
  const lines = [];
  const keys = ['log', 'info', 'warn', 'error', 'debug'];
  const previous = {};
  const push = (...args) => lines.push(args.map((part) => (typeof part === 'string' ? part : JSON.stringify(part))).join(' '));
  for (const key of keys) {
    previous[key] = console[key];
    console[key] = (...args) => push(...args);
  }
  return {
    lines,
    restore() {
      for (const key of keys) console[key] = previous[key];
    },
  };
}

async function serveBooker({ settings }) {
  const client = sales.getSalesClientById('syn-booker') || sales.createSalesClient({
    id: 'syn-booker',
    businessName: 'Rørlegger Nord',
    makerRun: { runId: 'run-booker' },
  });
  const { host, token } = hosts.createMakerHost({ label: 'Intake host' }, { dataDir });
  const { token: otherToken } = hosts.createMakerHost({ label: 'Other host' }, { dataDir });
  meta.recordHostHeartbeat(host.hostId, { runIds: ['run-booker'] }, { dataDir });
  const makerAuth = makerAuthLib.createMakerAuth({
    legacyHolder: hardening.createHubSecretHolder({ envValue: '', envRule: 'any', lazy: true, dataDir, name: 'maker-callback-token', bytes: 32 }),
    dataDir,
    env: {},
  });
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  const seen = [];
  await routes.register(app, {
    developmentAuth: (_req, _res, next) => next(),
    makerAuth,
    sales,
    getDataDir: () => dataDir,
    settings: () => settings,
    log: { log(...args) { seen.push(args.join(' ')); }, warn(...args) { seen.push(args.join(' ')); }, error(...args) { seen.push(args.join(' ')); } },
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, { token: hostToken = token, body } = {}) => fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(hostToken ? { 'x-maker-host-token': hostToken } : {}) },
    body: JSON.stringify(body),
  });
  return {
    client,
    token,
    otherToken,
    seen,
    call,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('the booker transcript route follows the Maker guards, stores once, and never logs the text', async () => {
  const off = await serveBooker({ settings: defaultAutomationSettings() });
  try {
    const disabled = await off.call('/api/maker/clients/syn-booker/booker-transcript', { body: { provider: 'soniox', transcript: TRANSCRIPT } });
    assert.equal(disabled.status, 404);
    assert.equal((await disabled.json()).code, 'brief-disabled');
  } finally {
    await off.close();
  }

  const on = await serveBooker({ settings: settingsWith({ enabled: true, mode: 'auto' }, { pilotClientIds: ['syn-booker'] }) });
  const spy = spyConsole();
  try {
    const missing = await on.call('/api/maker/clients/syn-missing/booker-transcript', { body: { provider: 'soniox', transcript: TRANSCRIPT } });
    assert.equal(missing.status, 403);
    assert.equal((await missing.json()).code, 'maker-client-scope');
    const other = await on.call('/api/maker/clients/syn-booker/booker-transcript', { token: on.otherToken, body: { provider: 'soniox', transcript: TRANSCRIPT } });
    assert.equal(other.status, 403);

    const huge = await on.call('/api/maker/clients/syn-booker/booker-transcript', {
      body: { provider: 'soniox', transcript: 'a'.repeat(200 * 1024 + 1) },
    });
    assert.equal(huge.status, 413);
    assert.equal((await huge.json()).code, 'transcript-too-large');

    const stored = await on.call('/api/maker/clients/syn-booker/booker-transcript', {
      body: { provider: 'soniox', meetingId: 'ror-booker-1', startedAt: '2026-09-01T09:00:00.000Z', transcript: TRANSCRIPT, durationSec: 180, language: 'nb' },
    });
    assert.equal(stored.status, 200);
    const first = await stored.json();
    assert.deepEqual(first, { stored: true, meetingId: 'ror-booker-1' });
    const record = readStoredFirefliesMeeting('ror-booker-1');
    assert.equal(record.transcript, TRANSCRIPT);
    assert.equal(record.purpose, 'booker');
    const linked = sales.getSalesClientById('syn-booker');
    assert.equal(linked.meetings.find((row) => row.meetingId === 'ror-booker-1').purpose, 'booker');

    const again = await on.call('/api/maker/clients/syn-booker/booker-transcript', {
      body: { provider: 'soniox', meetingId: 'ror-booker-2', transcript: TRANSCRIPT },
    });
    assert.equal(again.status, 200);
    assert.deepEqual(await again.json(), { stored: false, duplicate: true, meetingId: 'ror-booker-1' });
    assert.equal(sales.getSalesClientById('syn-booker').meetings.filter((row) => row.purpose === 'booker').length, 1);

    const logged = [...spy.lines, ...on.seen].join('\n');
    assert.equal(logged.includes(TOKEN), false);
    assert.equal(logged.includes(TRANSCRIPT), false);
  } finally {
    spy.restore();
    await on.close();
  }
});
