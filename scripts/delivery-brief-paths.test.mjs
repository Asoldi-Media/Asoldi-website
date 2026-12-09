// Brief hash, save rules, a failed rebuild, and review and version reads.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'asoldi-brief-paths-'));
process.env.APP_DATA_DIR = root;

const brief = await import('../lib/delivery-brief/index.js');
const store = await import('../lib/delivery-brief/store.js');
const { gatherBriefSources } = await import('../lib/delivery-brief/sources.js');
const { backoffDelayMs } = await import('../lib/delivery-brief/extract.js');
const { defaultAutomationSettings } = await import('../data/automation-settings.js');
const { testReleases } = await import('./fixtures/test-releases.mjs');

test.after(() => rmSync(root, { recursive: true, force: true }));

const SCHEMA = 'asoldi.delivery-brief/1';
const CLIENT_ID = 'syn-brief-paths';
const TRANSCRIPT = 'Selger: Vi lager siden for Fiktiv Kaffe.\nKunde: Det er fint.';
const MINUTE = 60_000;

function tempDir() {
  return mkdtempSync(join(root, 'case-'));
}

async function withTemp(fn) {
  const dir = tempDir();
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function briefWith(manifest, extra = {}) {
  return { schema: SCHEMA, facts: { media: { manifest } }, ...extra };
}

function clientFolder(dir, clientId = CLIENT_ID) {
  return join(dir, 'delivery-briefs', clientId);
}

function versionNames(dir, clientId = CLIENT_ID) {
  const folder = clientFolder(dir, clientId);
  if (!existsSync(folder)) return [];
  return readdirSync(folder).filter((name) => /^v\d+\.json$/.test(name)).sort();
}

function clientRecord(overrides = {}) {
  return {
    id: CLIENT_ID,
    businessName: 'Fiktiv Kaffe',
    language: 'no',
    portalBusinessId: 'biz-syn-paths',
    sitePlan: {
      status: 'active',
      tierId: 'tier-2-seo',
      services: ['site', 'changes', 'blog', 'seo', 'social', 'email', 'backlinks'],
      pages: 7,
      billing: 'month',
      signedAt: '2026-10-02T10:00:00.000Z',
      offerId: 'offer-syn-paths',
    },
    meetings: [
      { meetingId: 'syn-m-paths', purpose: 'sales', startedAt: '2026-10-01T10:00:00.000Z', hasTranscript: true },
    ],
    delivery: { stage: 'gathering' },
    ...overrides,
  };
}

function depsFor(dir) {
  return {
    dataDir: dir,
    staff: [],
    readArchivedTranscripts: () => [],
    readStoredMeeting: (meetingId) => (meetingId === 'syn-m-paths' ? { meetingId, transcript: TRANSCRIPT } : null),
    offer: () => ({ offer: null, offerHash: '' }),
    sites: () => [],
    profiles: () => [],
    gate: () => null,
    mediaManifest: () => [],
    agreedKeywords: () => null,
    cmsSetup: () => null,
    featureKeys: ['blog'],
    availabilityOf: () => 'available',
  };
}

function countingCaller() {
  const state = { calls: 0 };
  return {
    state,
    json: async () => {
      state.calls += 1;
      return {
        data: { facts: [], directives: [], iterations: [], promises: [], followUps: [], approvalSignals: [], requests: [], openQuestions: [] },
        usd: 0,
        provider: 'stub',
        route: { route: 'stub:stub:medium' },
      };
    },
  };
}

// Throws before any answer is asked, so the rebuild fails outright.
function failingCache() {
  return {
    key(sha, promptHash) {
      return `${sha}-${String(promptHash).slice(0, 16)}`;
    },
    get() {
      throw Object.assign(new Error('cache down'), { code: 'cache-down' });
    },
    set() {},
    delete() {},
    keys() {
      return [];
    },
  };
}

function settingsWith(briefNode) {
  const settings = defaultAutomationSettings();
  settings.brief = { ...settings.brief, ...briefNode };
  return { ...settings, releases: testReleases() };
}

test('brief hash ignores object key order and undefined keys, and keeps array order', () => {
  const left = {
    schema: SCHEMA,
    alpha: 1,
    zeta: { nested: { b: 1, a: { y: 2, x: 1 } } },
    facts: { media: { manifest: [{ id: 'm-1', fileName: 'a.jpg' }, { id: 'm-2', fileName: 'b.jpg' }] } },
  };
  const right = {
    zeta: { nested: { a: { x: 1, y: 2 }, b: 1 } },
    facts: { media: { manifest: [{ fileName: 'a.jpg', id: 'm-1' }, { fileName: 'b.jpg', id: 'm-2' }] } },
    alpha: 1,
    schema: SCHEMA,
  };
  assert.equal(store.computeBriefHash(left), store.computeBriefHash(right), 'key order, including two levels down');

  const swapped = {
    ...left,
    facts: { media: { manifest: [{ id: 'm-2', fileName: 'b.jpg' }, { id: 'm-1', fileName: 'a.jpg' }] } },
  };
  assert.notEqual(store.computeBriefHash(left), store.computeBriefHash(swapped), 'array order');

  const withHoles = {
    schema: SCHEMA,
    note: 'kaffe',
    absent: undefined,
    nested: { keep: 1, drop: undefined, deeper: { a: 1, b: undefined } },
  };
  const solid = {
    nested: { deeper: { a: 1 }, keep: 1 },
    note: 'kaffe',
    schema: SCHEMA,
  };
  assert.equal(store.computeBriefHash(withHoles), store.computeBriefHash(solid), 'undefined is the same as a missing key');

  const empty = store.computeBriefHash({});
  assert.equal(store.computeBriefHash(null), empty);
  assert.equal(store.computeBriefHash([]), empty);
  assert.match(empty, /^sha256:[0-9a-f]{64}$/);
});

test('a url signature is left out of the brief hash and other signature text is kept', () => {
  const signed = briefWith(['https://example.com/m/1?sig=abc&exp=1', 'plain']);
  const resigned = briefWith(['https://example.com/m/1?sig=zzz&exp=99', 'plain']);
  assert.equal(store.computeBriefHash(signed), store.computeBriefHash(resigned), 'signature values in a nested array');
  assert.notEqual(
    store.computeBriefHash(signed),
    store.computeBriefHash(briefWith(['https://example.com/m/2?sig=abc&exp=1', 'plain'])),
    'the rest of the url still counts',
  );

  const note = (text) => ({ schema: SCHEMA, note: text });
  assert.notEqual(store.computeBriefHash(note('exp=1&sig=abc')), store.computeBriefHash(note('exp=9&sig=xyz')));
});

test('saving the same brief twice writes no new version', async () => {
  await withTemp(async (dir) => {
    const now = new Date('2026-11-04T08:30:00.000Z');
    const body = { schema: SCHEMA, note: 'same' };
    const first = store.saveBrief(CLIENT_ID, body, { dataDir: dir, now });
    const folder = clientFolder(dir);
    const before = readdirSync(folder).sort();
    const second = store.saveBrief(CLIENT_ID, { ...body }, { dataDir: dir, now: new Date('2026-11-05T08:30:00.000Z') });
    assert.equal(second.changed, false);
    assert.equal(second.version, first.version);
    assert.deepEqual(readdirSync(folder).sort(), before);
    assert.deepEqual(versionNames(dir), ['v1.json']);
  });
});

test('a builder that throws writes nothing and the error is unchanged', async () => {
  await withTemp(async (dir) => {
    const now = new Date('2026-11-04T08:30:00.000Z');
    store.saveBrief(CLIENT_ID, { schema: SCHEMA, note: 'kept' }, { dataDir: dir, now });
    const folder = clientFolder(dir);
    const beforeNames = readdirSync(folder).sort();
    const beforeLatest = readFileSync(join(folder, 'latest.json'));
    const error = Object.assign(new Error('builder stopped'), { code: 'builder-stopped' });
    assert.throws(
      () => store.saveBrief(CLIENT_ID, () => { throw error; }, { dataDir: dir, now }),
      (caught) => caught === error,
    );
    assert.deepEqual(readdirSync(folder).sort(), beforeNames);
    assert.deepEqual(readFileSync(join(folder, 'latest.json')), beforeLatest);
    assert.deepEqual(versionNames(dir), ['v1.json']);
  });
});

test('a brief over the size limit writes nothing after a good save', async () => {
  await withTemp(async (dir) => {
    const now = new Date('2026-11-04T08:30:00.000Z');
    store.saveBrief(CLIENT_ID, { schema: SCHEMA, note: 'kept' }, { dataDir: dir, now });
    const folder = clientFolder(dir);
    const beforeNames = readdirSync(folder).sort();
    const beforeLatest = readFileSync(join(folder, 'latest.json'));
    const beforeVersions = versionNames(dir);
    assert.throws(
      () => store.saveBrief(CLIENT_ID, { schema: SCHEMA, blob: 'x'.repeat(store.MAX_BRIEF_BYTES) }, { dataDir: dir, now }),
      (error) => error.code === 'brief-too-large',
    );
    assert.deepEqual(readdirSync(folder).sort(), beforeNames);
    assert.deepEqual(readFileSync(join(folder, 'latest.json')), beforeLatest);
    assert.deepEqual(versionNames(dir), beforeVersions);
  });
});

test('deleting latest.json by hand does not reuse a version number', async () => {
  await withTemp(async (dir) => {
    const now = new Date('2026-11-04T08:30:00.000Z');
    store.saveBrief(CLIENT_ID, { schema: SCHEMA, note: 'one' }, { dataDir: dir, now });
    const folder = clientFolder(dir);
    writeFileSync(join(folder, 'v7.json'), '{"version":7}\n');
    unlinkSync(join(folder, 'latest.json'));
    const saved = store.saveBrief(CLIENT_ID, { schema: SCHEMA, note: 'two' }, { dataDir: dir, now });
    assert.equal(saved.version, 8);
    assert.equal(existsSync(join(folder, 'v1.json')), true);
    assert.equal(existsSync(join(folder, 'v7.json')), true);
    assert.equal(existsSync(join(folder, 'v8.json')), true);
    assert.equal(store.readLatestBrief(CLIENT_ID, { dataDir: dir }).version, 8);
  });
});

test('a given generatedAt is kept and a missing one uses now', async () => {
  await withTemp(async (dir) => {
    const now = new Date('2026-11-04T08:30:00.000Z');
    const keptAt = '2026-01-15T00:00:00.000Z';
    store.saveBrief(CLIENT_ID, { schema: SCHEMA, note: 'one', generatedAt: keptAt }, { dataDir: dir, now });
    assert.equal(store.readLatestBrief(CLIENT_ID, { dataDir: dir }).generatedAt, keptAt);
    store.saveBrief(CLIENT_ID, { schema: SCHEMA, note: 'two' }, { dataDir: dir, now });
    assert.equal(store.readLatestBrief(CLIENT_ID, { dataDir: dir }).generatedAt, now.toISOString());
  });
});

test('a failed rebuild backs off, retries, and does not hold a new input', async () => {
  await withTemp(async (dir) => {
    const client = clientRecord();
    const caller = countingCaller();
    const settings = settingsWith({ enabled: true });
    const warnings = [];
    const log = { warn: (line) => warnings.push(line), info() {}, log() {}, error() {} };
    const deps = depsFor(dir);
    const ctx = (now, extra = {}) => ({
      now,
      mode: 'shadow',
      settings,
      dataDir: dir,
      llm: caller,
      log,
      briefDeps: deps,
      tickId: `tick-${now}`,
      ...extra,
    });
    brief.resetBriefTickForTests();
    const t0 = Date.parse('2026-11-01T10:00:00.000Z');
    assert.equal((await brief.runBriefRebuildStep(ctx(t0), client)).status, 'debounce');
    const built = await brief.runBriefRebuildStep(ctx(t0 + 10 * MINUTE), client);
    assert.equal(built.status, 'built');
    assert.ok(caller.state.calls > 0);
    const callsAfterBuild = caller.state.calls;
    const folder = clientFolder(dir);
    const latestBefore = readFileSync(join(folder, 'latest.json'));
    const versionsBefore = {};
    for (const name of versionNames(dir)) versionsBefore[name] = readFileSync(join(folder, name));

    const changed = clientRecord({ delivery: { stage: 'development' } });
    assert.equal((await brief.runBriefRebuildStep(ctx(t0 + 20 * MINUTE), changed)).status, 'debounce');
    const failingDeps = { ...deps, chunkCache: failingCache() };
    const failAt = t0 + 30 * MINUTE;
    const failed = await brief.runBriefRebuildStep(ctx(failAt, { briefDeps: failingDeps }), changed);
    assert.deepEqual(failed, { wrote: true, status: 'failed', error: 'cache-down' });
    assert.deepEqual(warnings, [`[delivery-brief] rebuild failed for ${client.id}: cache-down`]);
    assert.equal(caller.state.calls, callsAfterBuild);

    const sources = await gatherBriefSources(changed, { deps, log: { warn() {}, info() {}, log() {}, error() {} } });
    const state = store.readBriefState(client.id, { dataDir: dir });
    assert.equal(state.failures, 1);
    assert.equal(state.failedInputHash, sources.inputHash);
    assert.equal(backoffDelayMs(1), 15 * MINUTE);
    assert.equal(state.failureRetryAt, new Date(failAt + 15 * MINUTE).toISOString());

    const held = await brief.runBriefRebuildStep(ctx(failAt + 5 * MINUTE, { briefDeps: failingDeps }), changed);
    assert.equal(held.status, 'backoff');
    assert.equal(caller.state.calls, callsAfterBuild);
    assert.equal(warnings.length, 1);

    const againAt = failAt + 15 * MINUTE;
    const again = await brief.runBriefRebuildStep(ctx(againAt, { briefDeps: failingDeps }), changed);
    assert.deepEqual(again, { wrote: true, status: 'failed', error: 'cache-down' });
    const retried = store.readBriefState(client.id, { dataDir: dir });
    assert.equal(retried.failures, 2);
    assert.equal(backoffDelayMs(2), 30 * MINUTE);
    assert.equal(retried.failureRetryAt, new Date(againAt + 30 * MINUTE).toISOString());
    assert.deepEqual(warnings, [
      `[delivery-brief] rebuild failed for ${client.id}: cache-down`,
      `[delivery-brief] rebuild failed for ${client.id}: cache-down`,
    ]);
    assert.equal(caller.state.calls, callsAfterBuild);
    assert.deepEqual(readFileSync(join(folder, 'latest.json')), latestBefore);
    const versionsAfter = {};
    for (const name of versionNames(dir)) versionsAfter[name] = readFileSync(join(folder, name));
    assert.deepEqual(versionsAfter, versionsBefore);

    const moved = clientRecord({ delivery: { stage: 'iterating' } });
    const during = await brief.runBriefRebuildStep(ctx(againAt + 5 * MINUTE, { briefDeps: failingDeps }), moved);
    assert.equal(during.status, 'debounce');
    assert.equal(during.wrote, true);
    assert.equal(caller.state.calls, callsAfterBuild);
    assert.equal(warnings.length, 2);
  });
});

test('broken latest and reviews files read as empty', async () => {
  await withTemp(async (dir) => {
    const emptyReviews = { version: 1, revision: 0, directives: {}, facts: {}, profile: {} };
    assert.deepEqual(store.readReviews('syn-missing', { dataDir: dir }), emptyReviews);

    const badLatest = 'syn-bad-latest';
    const badList = 'syn-bad-list';
    mkdirSync(clientFolder(dir, badLatest), { recursive: true });
    writeFileSync(join(clientFolder(dir, badLatest), 'latest.json'), '{');
    assert.equal(store.readLatestBrief(badLatest, { dataDir: dir }), null);
    mkdirSync(clientFolder(dir, badList), { recursive: true });
    writeFileSync(join(clientFolder(dir, badList), 'latest.json'), '[1,2]');
    assert.equal(store.readLatestBrief(badList, { dataDir: dir }), null);

    for (const [id, body] of [['syn-reviews-bad', '{'], ['syn-reviews-list', '[1,2]']]) {
      mkdirSync(clientFolder(dir, id), { recursive: true });
      writeFileSync(join(clientFolder(dir, id), 'reviews.json'), body);
      assert.deepEqual(store.readReviews(id, { dataDir: dir }), emptyReviews);
    }

    const mixedId = 'syn-reviews-mixed';
    mkdirSync(clientFolder(dir, mixedId), { recursive: true });
    for (const bad of ['text', []]) {
      for (const section of ['directives', 'facts', 'profile']) {
        const raw = { revision: 4, directives: { d: 1 }, facts: { f: 1 }, profile: { p: 1 } };
        raw[section] = bad;
        writeFileSync(join(clientFolder(dir, mixedId), 'reviews.json'), JSON.stringify(raw));
        const read = store.readReviews(mixedId, { dataDir: dir });
        assert.equal(read.version, 1);
        assert.equal(read.revision, 4);
        assert.deepEqual(read[section], {});
        for (const other of ['directives', 'facts', 'profile']) {
          if (other !== section) assert.deepEqual(read[other], raw[other]);
        }
      }
    }
  });
});

test('readBriefVersion rejects a version that is not a positive integer', async () => {
  await withTemp(async (dir) => {
    const folder = clientFolder(dir);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'v1.json'), '{"marker":"version-one","version":1}\n');
    writeFileSync(join(folder, 'latest.json'), '{"marker":"latest-copy","version":1}\n');
    assert.equal(store.readBriefVersion(CLIENT_ID, 1, { dataDir: dir }).marker, 'version-one');
    for (const bad of [0, -1, 1.5, 'abc', '../latest']) {
      assert.equal(store.readBriefVersion(CLIENT_ID, bad, { dataDir: dir }), null, String(bad));
    }
  });
});

test('listBriefVersions keeps version files only, newest first, with their sizes', async () => {
  await withTemp(async (dir) => {
    const folder = clientFolder(dir);
    mkdirSync(folder, { recursive: true });
    const bodies = {
      2: '{"hash":"sha256:aa","generatedAt":"2026-11-01T00:00:00.000Z","version":2}\n',
      9: '{"hash":"sha256:bb","generatedAt":"2026-11-02T00:00:00.000Z","version":9,"extra":"xx"}\n',
      10: '{"hash":"sha256:cc","generatedAt":"2026-11-03T00:00:00.000Z","version":10}\n',
    };
    for (const [version, body] of Object.entries(bodies)) writeFileSync(join(folder, `v${version}.json`), body);
    writeFileSync(join(folder, 'v2.json.tmp'), '{"version":2}\n');
    writeFileSync(join(folder, 'notes.json'), '{"note":"ignore"}\n');
    const rows = store.listBriefVersions(CLIENT_ID, { dataDir: dir });
    assert.deepEqual(rows.map((row) => row.version), [10, 9, 2]);
    assert.equal(rows.length, 3);
    for (const row of rows) assert.equal(row.bytes, statSync(join(folder, `v${row.version}.json`)).size);
  });
});

test('setDirectiveStatus keeps both job ids and rejects a short id', async () => {
  await withTemp(async (dir) => {
    const firstAt = new Date('2026-11-06T10:00:00.000Z');
    const secondAt = new Date('2026-11-06T11:00:00.000Z');
    const directiveId = 'dir-abcdef';
    const first = store.setDirectiveStatus(CLIENT_ID, directiveId, {
      status: 'accepted', by: 'fiktiv-anna', jobId: 'job-one', note: 'hold', now: firstAt,
    }, { dataDir: dir });
    assert.equal(first.revision, 1);
    const second = store.setDirectiveStatus(CLIENT_ID, directiveId, {
      status: 'done', by: 'fiktiv-anna', jobId: 'job-two', now: secondAt,
    }, { dataDir: dir });
    assert.equal(second.revision, 2);
    assert.deepEqual(second.directives[directiveId].appliedInJobs, ['job-one', 'job-two']);
    const stored = store.readReviews(CLIENT_ID, { dataDir: dir });
    assert.equal(stored.revision, 2);
    assert.deepEqual(stored.directives[directiveId].appliedInJobs, ['job-one', 'job-two']);
    assert.throws(
      () => store.setDirectiveStatus(CLIENT_ID, 'dir-ab', { status: 'open', now: secondAt }, { dataDir: dir }),
      (error) => error.code === 'bad-directive-id',
    );
    const after = store.readReviews(CLIENT_ID, { dataDir: dir });
    assert.equal(after.revision, 2);
    assert.equal(Object.hasOwn(after.directives, 'dir-ab'), false);
    assert.deepEqual(after.directives[directiveId].appliedInJobs, ['job-one', 'job-two']);
  });
});
