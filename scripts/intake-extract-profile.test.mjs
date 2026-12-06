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
    assert.match(prompt.system, /contact \(write or a contact form; kontaktskjema\)/);
    assert.match(prompt.system, /lead-capture/);
    assert.match(prompt.system, /never guessed/);
  }
  assert.match(booker.system, /meeting booker/);
  assert.match(booker.system, /only when the client states it/);
  assert.equal(/any hint/.test(booker.system), false);
  assert.match(booker.system, /bestille time/);
  assert.match(booker.system, /pris på jobben/);
  assert.match(booker.system, /vakttelefon/);
  assert.match(booker.system, /quote, not contact/);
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

test('a domain keeps unicode, and a mail address or a free-mail or agency host is dropped', () => {
  const fact = (value) => ({ path: 'website.domain.name', value, quote: 'et sitat', speaker: 'Kunde' });
  const kept = (value) => normalizeMapOutput({ ...emptyAnswer(), facts: [fact(value)] }).items.map((item) => item.value);
  assert.deepEqual(kept('rørlegger-nord.example'), ['rørlegger-nord.example']);
  assert.deepEqual(kept('https://www.Rørlegger-Nord.example/om'), ['rørlegger-nord.example']);
  assert.deepEqual(kept('example.no'), ['example.no']);
  for (const blocked of [
    'gmail.com', 'hotmail.com', 'outlook.com', 'live.no', 'online.no', 'yahoo.com', 'icloud.com',
    'asoldi.com', 'asoldi.no', 'www.gmail.com', 'post@verksted.example', 'navn@rorlegger.example',
    'hotmail.no', 'live.com', 'gmail.no', 'mail.hotmail.no', '192.0.2.10', 'http://192.0.2.10/side',
    '-rorlegger.example', 'rorlegger-.example', 'ror.-nord.example', 'ror.nord-.example',
  ]) {
    assert.deepEqual(kept(blocked), [], blocked);
  }
  // Punycode and Unicode spellings of one host are the same value.
  assert.deepEqual(kept('xn--rrlegger-nord-bnb.example'), ['rørlegger-nord.example']);
  assert.deepEqual(kept('rørlegger-nord.example'), kept('xn--rrlegger-nord-bnb.example'));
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
const accessLog = await import('../lib/maker-access-log.js');
const sales = await import('../data/sales.js');
const routes = await import('../lib/routes/brief-routes.js');
const { defaultAutomationSettings } = await import('../data/automation-settings.js');
const { testReleases } = await import('./fixtures/test-releases.mjs');
const fireflies = await import('../lib/fireflies-webhook.js');
const { readStoredFirefliesMeeting } = fireflies;
const followUp = await import('../lib/fireflies-pull-followup.js');
const { createFirefliesLinker, setFirefliesLinkerProvider } = await import('../lib/fireflies-linking.js');

function settingsWith(brief, extra = {}) {
  const settings = defaultAutomationSettings();
  return { ...settings, releases: testReleases(), brief: { ...settings.brief, ...brief }, ...extra };
}

const TOKEN = 'bokmerke-alfa-991';
const BOOKER_API_KEY = 'maker-api-key-for-tests-0001';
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
  });
  const current = { settings };
  const { host, token } = hosts.createMakerHost({ label: 'Intake host', scopes: ['booker-push'] }, { dataDir });
  const { token: otherToken } = hosts.createMakerHost({ label: 'Jobs host', scopes: ['jobs'] }, { dataDir });
  // A host made with the default scopes: booker-push is opt-in, so it is left out.
  const { token: defaultToken } = hosts.createMakerHost({ label: 'Default host' }, { dataDir });
  const revoked = hosts.createMakerHost({ label: 'Revoked intake', scopes: ['booker-push'] }, { dataDir });
  hosts.revokeMakerHost(revoked.host.hostId, { dataDir });
  const legacy = hardening.createHubSecretHolder({ envValue: '', envRule: 'any', lazy: true, dataDir, name: 'maker-callback-token', bytes: 32 });
  const makerAuth = makerAuthLib.createMakerAuth({
    legacyHolder: legacy,
    dataDir,
    env: { WEBSITE_MAKER_API_KEY: BOOKER_API_KEY },
  });
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  const seen = [];
  await routes.register(app, {
    developmentAuth: (_req, _res, next) => next(),
    makerAuth,
    sales,
    getDataDir: () => dataDir,
    settings: () => current.settings,
    log: { log(...args) { seen.push(args.join(' ')); }, warn(...args) { seen.push(args.join(' ')); }, error(...args) { seen.push(args.join(' ')); } },
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, { token: hostToken = token, body, method = 'POST', headers = {} } = {}) => fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(hostToken ? { 'x-maker-host-token': hostToken } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return {
    client,
    hostId: host.hostId,
    token,
    otherToken,
    defaultToken,
    revokedToken: revoked.token,
    legacyToken: legacy.get(),
    seen,
    call,
    setSettings(next) { current.settings = next; },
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

  const on = await serveBooker({ settings: settingsWith({ enabled: true, mode: 'shadow' }) });
  assert.equal(on.client.makerRun?.runId || '', '');
  assert.deepEqual(hosts.getMakerHost(on.hostId, { dataDir }).runIds, []);
  sales.createSalesClient({ id: 'syn-booker-shadow', businessName: 'Skygge Ror' });
  const shadowText = 'Kunde: Skyggesamtalen handler om et verksted.';
  const shadowRes = await on.call('/api/maker/clients/syn-booker-shadow/booker-transcript', {
    body: { provider: 'soniox', transcript: shadowText },
  });
  assert.equal(shadowRes.status, 200);
  const shadowBody = await shadowRes.json();
  assert.equal(shadowBody.stored, true);
  assert.equal(readStoredFirefliesMeeting(shadowBody.meetingId).transcript, shadowText);
  const shadowRow = accessLog.readMakerAccessLog({ dataDir }).find((row) => row.clientId === 'syn-booker-shadow');
  assert.equal(shadowRow.kind, 'booker-transcript');
  assert.equal(shadowRow.allowed, true);

  // Paused is the owner's stop: the booker post refuses and stores nothing, as the board routes do.
  on.setSettings(settingsWith({ enabled: true, mode: 'shadow', paused: { reason: 'test stop', at: new Date().toISOString() } }));
  const pausedText = 'Kunde: Denne samtalen kommer mens bryteren står på pause.';
  const paused = await on.call('/api/maker/clients/syn-booker-shadow/booker-transcript', { body: { provider: 'soniox', transcript: pausedText } });
  assert.equal(paused.status, 404);
  assert.equal((await paused.json()).code, 'brief-disabled');
  assert.equal(readStoredFirefliesMeeting(`booker-${sha256(pausedText).slice(0, 16)}`), null);

  // The API key never stands in for a host token here, and a booker-push token reads no transcript.
  on.setSettings(settingsWith({ enabled: true, mode: 'auto' }, { pilotClientIds: ['syn-booker', 'syn-booker-shadow'] }));
  const byKey = await on.call('/api/maker/clients/syn-booker-shadow/booker-transcript', {
    token: '',
    headers: { 'x-api-key': BOOKER_API_KEY },
    body: { provider: 'soniox', transcript: pausedText },
  });
  assert.equal(byKey.status, 401);
  assert.equal(readStoredFirefliesMeeting(`booker-${sha256(pausedText).slice(0, 16)}`), null);
  const readBack = await on.call(`/api/maker/clients/syn-booker-shadow/transcripts/${sha256(shadowText)}`, { method: 'GET' });
  assert.equal(readBack.status, 403);
  assert.equal((await readBack.json()).code, 'maker-scope');
  on.setSettings(settingsWith({ enabled: true, mode: 'auto' }, { pilotClientIds: ['syn-booker'] }));
  const spy = spyConsole();
  const linkedCalls = [];
  const linker = createFirefliesLinker({
    sales,
    onLinked: (clientId, meetingId) => linkedCalls.push({ clientId, meetingId }),
  });
  setFirefliesLinkerProvider(() => linker);
  try {
    const missing = await on.call('/api/maker/clients/syn-missing/booker-transcript', { body: { provider: 'soniox', transcript: TRANSCRIPT } });
    assert.equal(missing.status, 403);
    assert.equal(missing.headers.get('cache-control'), 'no-store');
    assert.equal((await missing.json()).code, 'maker-client-scope');
    const denied = accessLog.readMakerAccessLog({ dataDir }).find((row) => row.clientId === 'syn-missing');
    assert.equal(denied.kind, 'booker-transcript');
    assert.equal(denied.allowed, false);
    const other = await on.call('/api/maker/clients/syn-booker/booker-transcript', { token: on.otherToken, body: { provider: 'soniox', transcript: TRANSCRIPT } });
    assert.equal(other.status, 403);
    assert.equal((await other.json()).code, 'maker-scope');
    const byDefault = await on.call('/api/maker/clients/syn-booker/booker-transcript', { token: on.defaultToken, body: { provider: 'soniox', transcript: TRANSCRIPT } });
    assert.equal(byDefault.status, 403);
    assert.equal((await byDefault.json()).code, 'maker-scope');
    const revoked = await on.call('/api/maker/clients/syn-booker/booker-transcript', { token: on.revokedToken, body: { provider: 'soniox', transcript: TRANSCRIPT } });
    assert.equal(revoked.status, 401);
    const legacy = await on.call('/api/maker/clients/syn-booker/booker-transcript', {
      token: '',
      headers: { 'x-sales-callback-token': on.legacyToken },
      body: { provider: 'soniox', transcript: TRANSCRIPT },
    });
    assert.equal(legacy.status, 403);
    assert.equal((await legacy.json()).code, 'maker-host-token-required');
    assert.equal(readStoredFirefliesMeeting(`booker-${sha256(TRANSCRIPT).slice(0, 16)}`), null);
    const brief = await on.call('/api/maker/clients/syn-booker/brief', { method: 'GET' });
    assert.equal(brief.status, 403);
    assert.equal((await brief.json()).code, 'maker-scope');

    const huge = await on.call('/api/maker/clients/syn-booker/booker-transcript', {
      body: { provider: 'soniox', transcript: 'a'.repeat(200 * 1024 + 1) },
    });
    assert.equal(huge.status, 413);
    assert.equal((await huge.json()).code, 'transcript-too-large');

    const meetingId = `booker-${sha256(TRANSCRIPT).slice(0, 16)}`;
    const stored = await on.call('/api/maker/clients/syn-booker/booker-transcript', {
      body: { provider: 'soniox', meetingId: 'ror-booker-1', startedAt: new Date().toISOString(), transcript: TRANSCRIPT, durationSec: 180, language: 'nb' },
    });
    assert.equal(stored.status, 200);
    const first = await stored.json();
    assert.deepEqual(first, { stored: true, meetingId });
    const record = readStoredFirefliesMeeting(meetingId);
    assert.equal(record.transcript, TRANSCRIPT);
    assert.equal(record.purpose, 'booker');
    assert.equal(record.title, 'Booker-samtale');
    assert.equal(record.sourceMeetingId, 'ror-booker-1');
    assert.notEqual(record.meetingId, 'ror-booker-1');
    const linked = sales.getSalesClientById('syn-booker');
    assert.equal(linked.meetings.find((row) => row.meetingId === meetingId).purpose, 'booker');
    assert.equal(linkedCalls.length, 1);
    assert.deepEqual(linkedCalls[0], { clientId: 'syn-booker', meetingId });
    assert.equal(fireflies.wasFirefliesMeetingNotified(meetingId), true);
    const candidates = followUp.firefliesFollowUpCandidates([record], { isNotified: () => false });
    assert.equal(candidates.notify.includes(meetingId), false);

    const again = await on.call('/api/maker/clients/syn-booker/booker-transcript', {
      body: { provider: 'soniox', meetingId: 'ror-booker-2', transcript: TRANSCRIPT },
    });
    assert.equal(again.status, 200);
    assert.deepEqual(await again.json(), { stored: false, duplicate: true, meetingId });
    assert.equal(sales.getSalesClientById('syn-booker').meetings.filter((row) => row.purpose === 'booker').length, 1);

    const padded = await on.call('/api/maker/clients/syn-booker/booker-transcript', {
      body: { provider: 'soniox', meetingId: 'ror-booker-3', transcript: `${TRANSCRIPT}\n` },
    });
    assert.equal(padded.status, 200);
    assert.deepEqual(await padded.json(), { stored: false, duplicate: true, meetingId });
    assert.equal(sales.getSalesClientById('syn-booker').meetings.filter((row) => row.meetingId === meetingId).length, 1);

    const otherClient = sales.createSalesClient({ id: 'syn-booker-b', businessName: 'Synk Bakeri' });
    const salesId = 'ff-syn-sales';
    const workshopId = 'ff-syn-workshop';
    fireflies.storeFirefliesMeeting({
      meetingId: salesId, purpose: 'sales', title: 'Salgsmøte', transcript: 'Selger: En salgssamtale om nettsiden.',
      summaryStatus: 'processed', final: true, startedAt: new Date().toISOString(),
    });
    fireflies.storeFirefliesMeeting({
      meetingId: workshopId, purpose: 'workshop', title: 'Verksted', transcript: 'Verksted: Vi går gjennom siden.',
      summaryStatus: 'processed', final: true, startedAt: new Date().toISOString(),
    });
    sales.linkMeetingToSalesClient(otherClient.id, { meetingId: salesId, purpose: 'sales', title: 'Salgsmøte', hasTranscript: true, sentenceCount: 1, linkedBy: 'manual' });
    sales.linkMeetingToSalesClient(otherClient.id, { meetingId: workshopId, purpose: 'workshop', title: 'Verksted', hasTranscript: true, sentenceCount: 1, linkedBy: 'manual' });
    const beforeRows = JSON.stringify(sales.getSalesClientById(otherClient.id).meetings);
    const named = await on.call('/api/maker/clients/syn-booker/booker-transcript', {
      body: { provider: 'soniox', meetingId: salesId, transcript: 'Kunde: Dette er en annen bookersamtale om rør.' },
    });
    assert.equal(named.status, 200);
    const namedBody = await named.json();
    assert.equal(namedBody.stored, true);
    assert.equal(namedBody.meetingId.startsWith('booker-'), true);
    assert.notEqual(namedBody.meetingId, salesId);
    const namedWorkshop = await on.call('/api/maker/clients/syn-booker/booker-transcript', {
      body: { provider: 'soniox', meetingId: workshopId, transcript: 'Kunde: Enda en bookersamtale om varme.' },
    });
    assert.equal(namedWorkshop.status, 200);
    assert.notEqual((await namedWorkshop.json()).meetingId, workshopId);
    assert.equal(JSON.stringify(sales.getSalesClientById(otherClient.id).meetings), beforeRows);
    assert.equal(readStoredFirefliesMeeting(salesId).purpose, 'sales');
    assert.equal(readStoredFirefliesMeeting(salesId).title, 'Salgsmøte');
    assert.equal(readStoredFirefliesMeeting(workshopId).purpose, 'workshop');
    assert.equal(readStoredFirefliesMeeting(workshopId).title, 'Verksted');

    const clashText = 'Kunde: Bookeren snakket med bakeriet først.';
    const clashId = `booker-${sha256(clashText).slice(0, 16)}`;
    fireflies.storeFirefliesMeeting({
      meetingId: clashId, purpose: 'booker', title: 'Booker-samtale', transcript: clashText, provider: 'soniox',
      summaryStatus: 'processed', final: true, startedAt: new Date().toISOString(),
      match: { clientId: otherClient.id, businessName: 'Synk Bakeri', linkedBy: 'maker', purpose: 'booker' },
    });
    sales.linkMeetingToSalesClient(otherClient.id, { meetingId: clashId, purpose: 'booker', title: 'Booker-samtale', hasTranscript: true, sentenceCount: 1, linkedBy: 'maker' });
    const beforeOther = JSON.stringify(sales.getSalesClientById(otherClient.id));
    const beforeClash = JSON.stringify(readStoredFirefliesMeeting(clashId));
    const callsBefore = linkedCalls.length;
    const clash = await on.call('/api/maker/clients/syn-booker/booker-transcript', {
      body: { provider: 'soniox', meetingId: 'maker-chosen', transcript: clashText },
    });
    assert.equal(clash.status, 409);
    assert.equal((await clash.json()).code, 'meeting-other-client');
    assert.equal(JSON.stringify(sales.getSalesClientById(otherClient.id)), beforeOther);
    assert.equal(JSON.stringify(readStoredFirefliesMeeting(clashId)), beforeClash);
    assert.equal(linkedCalls.length, callsBefore);
    assert.equal(sales.getSalesClientById('syn-booker').meetings.some((row) => row.meetingId === clashId), false);

    const storeOnly = 'Kunde: Bare lagret hos bakeriet uten rad.';
    const storeOnlyId = `booker-${sha256(storeOnly).slice(0, 16)}`;
    fireflies.storeFirefliesMeeting({
      meetingId: storeOnlyId,
      purpose: 'sales',
      title: 'Salgsmøte',
      transcript: storeOnly,
      summaryStatus: 'processed',
      final: true,
      startedAt: new Date().toISOString(),
      match: { clientId: otherClient.id, businessName: 'Synk Bakeri', linkedBy: 'auto', purpose: 'sales' },
    });
    const beforeStoreOnly = JSON.stringify(readStoredFirefliesMeeting(storeOnlyId));
    const beforeSalesRecord = JSON.stringify(readStoredFirefliesMeeting(salesId));
    const storeClash = await on.call('/api/maker/clients/syn-booker/booker-transcript', {
      body: { provider: 'soniox', meetingId: salesId, transcript: storeOnly },
    });
    assert.equal(storeClash.status, 409);
    assert.equal((await storeClash.json()).code, 'meeting-other-client');
    assert.equal(JSON.stringify(readStoredFirefliesMeeting(storeOnlyId)), beforeStoreOnly);
    assert.equal(JSON.stringify(readStoredFirefliesMeeting(salesId)), beforeSalesRecord);
    assert.equal(sales.getSalesClientById(otherClient.id).meetings.some((row) => row.meetingId === storeOnlyId), false);
    assert.equal(sales.getSalesClientById('syn-booker').meetings.some((row) => row.meetingId === storeOnlyId), false);

    // startedAt: a value that is not a date is refused, a valid one is stored as an ISO string, none means now.
    const badDate = await on.call('/api/maker/clients/syn-booker/booker-transcript', {
      body: { provider: 'soniox', startedAt: 'not a date', transcript: 'Kunde: Bookerdato er feil.' },
    });
    assert.equal(badDate.status, 400);
    assert.equal((await badDate.json()).code, 'bad-started-at');
    // Only an ISO instant with Z or an offset on a real calendar day counts; nothing is stored for the others.
    for (const startedAt of ['1', '2026-02-30T10:00:00Z', '2026-09-01T10:00:00', '2026-09-01 (x)', 1767225600000]) {
      const loose = await on.call('/api/maker/clients/syn-booker/booker-transcript', {
        body: { provider: 'soniox', startedAt, transcript: 'Kunde: Bookerdato er løs.' },
      });
      assert.equal(loose.status, 400, String(startedAt));
      assert.equal((await loose.json()).code, 'bad-started-at');
    }
    const dated = await on.call('/api/maker/clients/syn-booker/booker-transcript', {
      body: { provider: 'soniox', startedAt: ' 2026-09-01T10:00:00+02:00 ', transcript: 'Kunde: Bookerdato er riktig.' },
    });
    assert.equal(dated.status, 200);
    assert.equal(readStoredFirefliesMeeting((await dated.json()).meetingId).startedAt, '2026-09-01T08:00:00.000Z');

    // A booker post at the sales meeting's time never takes the sales action's recording.
    const atTime = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const actionClient = { id: 'syn-booker' };
    fireflies.storeFirefliesMeeting({
      meetingId: 'ff-syn-act-sales', purpose: 'sales', startedAt: atTime, title: 'Salgsmøte', summaryStatus: 'processed',
      isLive: false, final: true, transcript: 'Selger: hei\nKunde: hei', sentenceCount: 2,
    });
    const moteAction = { id: 'act-1', goalKey: 'meetingHeld', presetKey: 'meeting', format: 'mote', dueAt: atTime, title: 'Salgsmøte' };
    sales.updateSalesClient(actionClient.id, { meetingAt: atTime, agreedTime: true, nextActions: [{ ...moteAction, firefliesMeetingId: 'ff-syn-act-sales' }] });
    sales.linkMeetingToSalesClient(actionClient.id, { meetingId: 'ff-syn-act-sales', purpose: 'sales', title: 'Salgsmøte', startedAt: atTime, hasTranscript: true, sentenceCount: 2 });
    const sameTime = await on.call(`/api/maker/clients/${actionClient.id}/booker-transcript`, {
      body: { provider: 'soniox', startedAt: atTime, transcript: 'Kunde: Bookeren ringer samtidig med salgsmøtet.' },
    });
    assert.equal(sameTime.status, 200);
    const actionNow = sales.getSalesClientById(actionClient.id).nextActions.find((action) => action.id === 'act-1');
    assert.equal(actionNow.firefliesMeetingId, 'ff-syn-act-sales');

    // At most 5 booker rows per client: the 6th distinct transcript is refused with nothing stored.
    const bookerRows = () => sales.getSalesClientById('syn-booker').meetings.filter((row) => row.purpose === 'booker').length;
    const fill = [];
    while (bookerRows() < 5) {
      const n = fill.length;
      const res = await on.call('/api/maker/clients/syn-booker/booker-transcript', {
        body: { provider: 'soniox', transcript: `Kunde: Ekstra bookersamtale nummer ${n}.` },
      });
      assert.equal(res.status, 200);
      fill.push(await res.json());
      assert.ok(n < 10);
    }
    const sixthText = 'Kunde: Den sjette bookersamtalen.';
    const sixthId = `booker-${sha256(sixthText).slice(0, 16)}`;
    const sixth = await on.call('/api/maker/clients/syn-booker/booker-transcript', {
      body: { provider: 'soniox', transcript: sixthText },
    });
    assert.equal(sixth.status, 429);
    assert.equal((await sixth.json()).code, 'booker-limit');
    assert.equal(readStoredFirefliesMeeting(sixthId), null);
    assert.equal(bookerRows(), 5);
    const dupe = await on.call('/api/maker/clients/syn-booker/booker-transcript', {
      body: { provider: 'soniox', transcript: TRANSCRIPT },
    });
    assert.equal(dupe.status, 200);
    assert.deepEqual(await dupe.json(), { stored: false, duplicate: true, meetingId });

    const logged = [...spy.lines, ...on.seen].join('\n');
    assert.equal(logged.includes(TOKEN), false);
    assert.equal(logged.includes(TRANSCRIPT), false);
  } finally {
    setFirefliesLinkerProvider(null);
    spy.restore();
    await on.close();
  }
});
