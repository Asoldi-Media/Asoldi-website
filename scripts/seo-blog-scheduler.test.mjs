// The blog queue tick. The switch and the per-site allow list are dark: off, paused, or a site
// that is not listed reads nothing and writes nothing. Cadence, tier, cancellation, keyword
// rotation and the regulated brief are decided here. Every business is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-seo-blog-scheduler-'));
process.env.APP_DATA_DIR = dataDir;
process.env.DATA_DIR = dataDir;
const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const { applySiteRetention, createSeoOpsStore, MAX_SITE_FILE_BYTES, RETENTION } = await import('../lib/seo-ops/store.js');
const blogQueue = await import('../lib/seo-ops/blog-queue.js');
const { runBlogQueueTick, blogQueueSwitchMode } = await import('../lib/seo-ops/blog-scheduler.js');
const { minBlogGapMs } = await import('../lib/seo-ops/blog-queue.js');
const { BLOG_CLAIMS_POLICY } = await import('../lib/seo-ops/blog-brief.js');
const { STOP_EFFECTS } = await import('../lib/cancellation-stops.js');
const { defaultAutomationSettings, validateAutomationSettings } = await import('../data/automation-settings.js');
const { BACKGROUND_JOBS } = await import('../lib/safe-mode.js');
const { KNOWN_LOOPS } = await import('../lib/runtime-mode.js');
const { servicesForTier } = await import('../packages/suite/core/delivery/vocab.js');

const DAY = 24 * 60 * 60 * 1000;
const store = createSeoOpsStore();

function settingsFor(mode) {
  const blogQueue = mode === 'off'
    ? { enabled: false, mode: 'shadow', paused: null }
    : mode === 'paused'
      ? { enabled: true, mode: 'auto', paused: { reason: 'hold' } }
      : { enabled: true, mode, paused: null };
  return {
    pilotClientIds: ['client-stop'],
    seo: {
      jobGating: { enabled: false, mode: 'shadow', paused: null },
      blogQueue,
    },
    lifecycle: { cancellationGraceDays: 30, cancellation: { enabled: true, mode: 'auto', paused: null } },
    releases: { 'lifecycle.cancellation': { passedAt: '2026-01-01T00:00:00.000Z' } },
  };
}

function allow(keys) {
  return { safeMode: { schedulers: { 'blog-scheduler': { allowSites: keys } } } };
}

function site(key, extra = {}) {
  return {
    id: key,
    site_key: key,
    name: 'Eksempel Bakeri',
    websitePlan: 'tier-2-seo',
    features: { blog: true, analytics: true },
    postsPerWeek: 1,
    keywords: ['kafé', 'lunsj', 'blåbær'],
    ...extra,
  };
}

function throwingStore() {
  const boom = (name) => () => { throw new Error(name); };
  return {
    readSite: boom('readSite'),
    updateSite: boom('updateSite'),
    readSettings: boom('readSettings'),
    readClient: boom('readClient'),
  };
}

async function tick(opts) {
  return runBlogQueueTick({
    store,
    settings: settingsFor('auto'),
    seoSettings: allow([opts.site.site_key]),
    sites: [opts.site],
    clientForSite: () => null,
    ...opts,
  });
}

function queueOf(key) {
  return store.readSite(key).blogQueue;
}

test('the switch is dark, the loop is off in safe mode, and cancellation lists both stops', () => {
  assert.deepEqual(defaultAutomationSettings().seo.blogQueue, { enabled: false, mode: 'shadow', paused: null });
  assert.equal(blogQueueSwitchMode(defaultAutomationSettings()), 'off');
  assert.equal(BACKGROUND_JOBS.blogQueue.safe, 'off');
  assert.equal(BACKGROUND_JOBS.blogQueue.key, 'blogQueue');
  assert.ok(KNOWN_LOOPS.includes('blogQueue'));
  assert.ok(STOP_EFFECTS.includes('auto-posts'));
  assert.ok(STOP_EFFECTS.includes('backlink-network'));
  const saved = validateAutomationSettings({ seo: { blogQueue: { enabled: true, mode: 'auto' } } }, { by: 'test' });
  assert.equal(saved.ok, true, JSON.stringify(saved.errors));
  assert.equal(blogQueueSwitchMode(saved.value), 'auto');
  const server = readFileSync(join(root, 'server.js'), 'utf8');
  assert.match(server, /blogQueue: \(\) => startBlogQueueLoop\(\)/);
});

test('switch off, paused, or a site that is not allow-listed reads nothing and writes nothing', async () => {
  const one = site('site-closed');
  const generate = () => { throw new Error('generate'); };
  for (const mode of ['off', 'paused']) {
    const result = await runBlogQueueTick({
      settings: settingsFor(mode),
      store: throwingStore(),
      sites: [one],
      seoSettings: allow([one.site_key]),
      generate,
      clientForSite: () => { throw new Error('clients'); },
    });
    assert.equal(result.mode, mode === 'paused' ? 'paused' : 'off');
    assert.equal(result.read, false);
    assert.equal(result.wrote, false);
    assert.deepEqual(result.results, []);
  }
  for (const seoSettings of [allow([]), allow(['someone-else'])]) {
    const result = await runBlogQueueTick({
      settings: settingsFor('auto'),
      store: throwingStore(),
      sites: [one],
      seoSettings,
      generate,
    });
    assert.equal(result.read, false);
    assert.equal(result.wrote, false);
    assert.ok(result.results.every((row) => row.read === false && row.wrote === false));
  }
});

test('shadow decides and does not write or call the generator', async () => {
  const one = site('site-shadow');
  let generated = 0;
  const shadowStore = {
    readSite(key) { return { siteKey: key, blogQueue: [] }; },
    updateSite() { throw new Error('write'); },
    readSettings() { throw new Error('settings'); },
  };
  const result = await runBlogQueueTick({
    settings: settingsFor('shadow'),
    store: shadowStore,
    sites: [one],
    seoSettings: allow([one.site_key]),
    generate() { generated += 1; },
    clientForSite: () => null,
  });
  assert.equal(result.mode, 'shadow');
  assert.equal(result.wrote, false);
  assert.equal(generated, 0);
  assert.equal(result.results[0].action, 'shadow');
  assert.equal(result.results[0].keyword, 'kafé');
});

test('tier 1 and a site whose blog is off get nothing', async () => {
  for (const one of [
    site('site-tier1', { websitePlan: 'tier-1-standard' }),
    site('site-noblog', { features: { blog: false, analytics: true } }),
  ]) {
    const result = await runBlogQueueTick({
      settings: settingsFor('auto'),
      store: throwingStore(),
      sites: [one],
      seoSettings: allow([one.site_key]),
      generate() { throw new Error('generate'); },
    });
    assert.equal(result.results[0].action, 'not-entitled');
    assert.equal(result.read, false);
    assert.equal(result.wrote, false);
  }
});

test('1 per Oslo week, 3 per rolling 7 days with at most one per tick, and 0 gives none', async () => {
  const weekly = site('site-week', { postsPerWeek: 1, keywords: ['kafé', 'lunsj'] });
  const monday = Date.parse('2026-03-02T08:00:00.000Z');
  const sunday = Date.parse('2026-03-08T20:00:00.000Z');
  const nextMonday = Date.parse('2026-03-08T23:30:00.000Z');
  const draft = () => ({ ok: true, title: 'T', html: '<p>x</p>' });
  await tick({ site: weekly, now: new Date(monday).toISOString(), generate: draft });
  await tick({ site: weekly, now: new Date(sunday).toISOString(), generate: draft });
  assert.equal(queueOf('site-week').length, 1);
  await tick({ site: weekly, now: new Date(monday + minBlogGapMs(1)).toISOString(), generate: draft });
  const weekPosts = queueOf('site-week');
  assert.equal(weekPosts.length, 2);
  assert.equal(weekPosts[0].keyword, 'kafé');
  assert.equal(weekPosts[1].keyword, 'lunsj');

  const rolling = site('site-roll', { postsPerWeek: 3, keywords: ['lunsj', 'kafé', 'blåbær', 'brød'] });
  const start = Date.parse('2026-03-02T10:00:00.000Z');
  const gap = minBlogGapMs(3);
  const rollingDraft = () => ({ ok: true, title: 'T', html: '<p>x</p>' });
  await tick({ site: rolling, now: new Date(start).toISOString(), generate: rollingDraft });
  await tick({ site: rolling, now: new Date(start + gap - 60_000).toISOString(), generate: rollingDraft });
  assert.equal(queueOf('site-roll').length, 1, 'inside the minimum gap: nothing');
  await tick({ site: rolling, now: new Date(start + gap).toISOString(), generate: rollingDraft });
  assert.equal(queueOf('site-roll').length, 2);
  await tick({ site: rolling, now: new Date(start + gap * 2).toISOString(), generate: rollingDraft });
  assert.equal(queueOf('site-roll').length, 3);
  await tick({ site: rolling, now: new Date(start + gap * 3).toISOString(), generate: rollingDraft });
  assert.equal(queueOf('site-roll').length, 3, 'the rolling week still caps at 3');
  await tick({ site: rolling, now: new Date(start + 7 * DAY).toISOString(), generate: rollingDraft });
  assert.equal(queueOf('site-roll').length, 4);

  let generated = 0;
  const none = site('site-zero', { postsPerWeek: 0, keywords: ['kafé'] });
  await tick({ site: none, now: new Date(monday).toISOString(), generate() { generated += 1; } });
  assert.equal(queueOf('site-zero').length, 0);
  assert.equal(generated, 0);
});

test('a cancelled site past its service end is stopped and gets nothing new', async () => {
  const one = site('site-stop', { postsPerWeek: 3, keywords: ['kafé'] });
  const now = '2026-06-01T10:00:00.000Z';
  await store.updateSite(one.site_key, (doc) => {
    doc.blogQueue.push({
      id: 'open-1', siteKey: one.site_key, status: 'ready', keyword: 'kafé',
      createdAt: now, updatedAt: now, title: 'Utkast',
    });
  });
  const client = {
    id: 'client-stop',
    businessName: 'Eksempel Bakeri',
    progression: { contractSigned: true },
    sitePlan: {
      version: 1, status: 'ended', tierId: 'tier-2-seo', services: servicesForTier('tier-2-seo'),
      pages: 5, billing: 'month', source: 'portal-accept', offerId: 'offer-stop', alternativeIndex: 0,
      signedAt: '2026-01-01T00:00:00.000Z', history: [],
    },
    delivery: {
      events: {
        cancelled: { at: '2026-02-01T00:00:00.000Z', source: 'client', reason: 'test' },
        serviceEndsAt: '2026-04-01T00:00:00.000Z',
      },
    },
  };
  let generated = 0;
  await tick({
    site: one, now, generate() { generated += 1; return { ok: true, title: 'Nei' }; },
    clientForSite: () => client,
  });
  assert.equal(generated, 0);
  assert.equal(queueOf('site-stop').length, 1);
  assert.equal(queueOf('site-stop')[0].status, 'stopped');
  await tick({ site: one, now, generate() { generated += 1; }, clientForSite: () => client });
  assert.equal(queueOf('site-stop').length, 1);
  assert.equal(generated, 0);
});

test('keyword rotation follows 30 days and at most two uses in 90 days', async () => {
  const one = site('site-words', { postsPerWeek: 3, keywords: ['kafé', 'lunsj', 'blåbær'] });
  const now = Date.parse('2026-06-15T10:00:00.000Z');
  await store.updateSite(one.site_key, (doc) => {
    doc.blogQueue.push(
      { id: 'w1', siteKey: one.site_key, keyword: 'Kafé', status: 'ready', createdAt: new Date(now - 10 * DAY).toISOString() },
      { id: 'w2', siteKey: one.site_key, keyword: 'lunsj', status: 'ready', createdAt: new Date(now - 40 * DAY).toISOString() },
      { id: 'w3', siteKey: one.site_key, keyword: 'lunsj', status: 'published', createdAt: new Date(now - 50 * DAY).toISOString() },
    );
  });
  await tick({ site: one, now: new Date(now).toISOString() });
  const added = queueOf('site-words').find((item) => !['w1', 'w2', 'w3'].includes(item.id));
  assert.equal(added.keyword, 'blåbær');
  const only = site('site-wait', { postsPerWeek: 3, keywords: ['kafé'] });
  await store.updateSite(only.site_key, (doc) => {
    doc.blogQueue.push({ id: 'recent', siteKey: only.site_key, keyword: 'kafé', status: 'ready', createdAt: new Date(now - 10 * DAY).toISOString() });
  });
  await tick({ site: only, now: new Date(now).toISOString() });
  assert.equal(queueOf('site-wait').length, 1);
});

test('a regulated site is drafted as pending-asoldi with the claims policy, and a failed generator is failed', async () => {
  const seen = [];
  const regulated = site('site-reg', { regulated: true, postsPerWeek: 1, keywords: ['kafé'], industry: 'Klinikk' });
  await tick({
    site: regulated,
    now: '2026-03-02T10:00:00.000Z',
    generate(brief, topic, ctx) {
      seen.push({ brief, topic, ctx });
      return { ok: true, title: 'Rolige råd', html: '<p>Ingen løfter.</p>', excerpt: 'Kort' };
    },
  });
  assert.equal(seen[0].brief.approval, 'asoldi+client');
  assert.deepEqual(seen[0].brief.claimsPolicy, BLOG_CLAIMS_POLICY);
  assert.equal(seen[0].topic, 'kafé');
  assert.equal(seen[0].ctx.siteKey, 'site-reg');
  assert.equal(queueOf('site-reg')[0].status, 'pending-asoldi');
  assert.equal(queueOf('site-reg')[0].title, 'Rolige råd');

  const broken = site('site-fail', { postsPerWeek: 1, keywords: ['lunsj'] });
  await tick({
    site: broken,
    now: '2026-03-02T10:00:00.000Z',
    generate() { throw new Error('generator down'); },
  });
  const failed = queueOf('site-fail')[0];
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.statuses.map((entry) => entry.status), ['queued', 'drafting', 'failed']);
});

test('an undelivered post expires 14 days after it was created', async () => {
  const one = site('site-old', { postsPerWeek: 0, keywords: ['kafé'] });
  const now = Date.parse('2026-04-01T10:00:00.000Z');
  await store.updateSite(one.site_key, (doc) => {
    doc.blogQueue.push({
      id: 'stale', siteKey: one.site_key, status: 'ready', keyword: 'kafé',
      createdAt: new Date(now - 14 * DAY).toISOString(),
    });
  });
  await tick({ site: one, now: new Date(now).toISOString() });
  assert.equal(queueOf('site-old').length, 1);
  assert.equal(queueOf('site-old')[0].status, 'expired');
});

test('two ticks at once claim one post', async () => {
  const one = site('site-race', { postsPerWeek: 1, keywords: ['kafé'] });
  const now = '2026-05-04T10:00:00.000Z';
  await Promise.all([
    tick({ site: one, now }),
    tick({ site: one, now }),
  ]);
  assert.equal(queueOf('site-race').length, 1);
});

test('two ticks in one slot claim one post when three a week are allowed', async () => {
  const one = site('site-slot', { postsPerWeek: 3, keywords: ['kafé', 'lunsj', 'brød', 'kake'] });
  const now = '2026-05-04T10:00:00.000Z';
  await Promise.all([tick({ site: one, now }), tick({ site: one, now })]);
  assert.equal(queueOf('site-slot').length, 1);
});

test('an empty draft is failed, and a hung generator times out', async () => {
  await tick({
    site: site('site-empty'),
    now: '2026-05-04T10:00:00.000Z',
    generate: () => ({ ok: true, title: '  ', html: '' }),
  });
  const empty = queueOf('site-empty')[0];
  assert.equal(empty.status, 'failed');
  assert.equal(empty.statuses.at(-1).reason, 'empty-draft');

  await tick({
    site: site('site-timeout'),
    now: '2026-05-04T10:00:00.000Z',
    generateTimeoutMs: 30,
    generate: () => new Promise(() => {}),
  });
  const hung = queueOf('site-timeout')[0];
  assert.equal(hung.status, 'failed');
  assert.equal(hung.statuses.at(-1).reason, 'timeout');
});

test('no topics skips the generator, raises one developer task, and a candidate becomes the topic', async () => {
  let generated = 0;
  const none = site('site-none', { keywords: undefined });
  const first = await tick({
    site: none,
    now: '2026-05-04T10:00:00.000Z',
    clientForSite: () => ({ id: 'client-none' }),
    clientRecordForSite: () => ({
      agreedKeywords: [{ phrase: 'kafé', status: 'proposed' }],
      planSummary: { candidates: [], primaries: [] },
    }),
    generate() { generated += 1; return { ok: true, title: 'T', html: '<p>x</p>' }; },
  });
  assert.equal(generated, 0);
  assert.equal(queueOf('site-none').length, 0);
  assert.equal(first.results[0].reason, 'no-topics');
  assert.equal(first.results[0].developerTask.id, 'blog-no-topics');
  await tick({
    site: none,
    now: '2026-05-05T10:00:00.000Z',
    clientForSite: () => ({ id: 'client-none' }),
    clientRecordForSite: () => ({ agreedKeywords: [], planSummary: { candidates: [] } }),
    generate() { generated += 1; return { ok: true, title: 'T', html: '<p>x</p>' }; },
  });
  assert.equal(store.readSite('site-none').blogTasks.filter((task) => task.id === 'blog-no-topics').length, 1);
  assert.equal(generated, 0);

  await store.updateClient('client-topics', (doc) => {
    doc.planSummary = {
      town: 'Bergen',
      candidates: [
        { phrase: 'kafé i bergen', role: 'home', volume: 40 },
        { phrase: 'hva koster kaffe', role: 'faq', intent: 'informational' },
      ],
      pageMap: [{ primary: 'lunsjmeny', indexable: true }],
    };
  });
  await tick({
    site: site('site-topics', { keywords: undefined }),
    now: '2026-05-04T10:00:00.000Z',
    clientForSite: () => ({ id: 'client-topics' }),
    generate: () => ({ ok: true, title: 'Kafé', html: '<p>Kaffe.</p>' }),
  });
  assert.equal(queueOf('site-topics')[0].keyword, 'kafé i bergen');

  await tick({
    site: site('site-town', { keywords: undefined }),
    now: '2026-05-04T10:00:00.000Z',
    clientForSite: () => ({ id: 'client-town' }),
    clientRecordForSite: () => ({ planSummary: { town: 'Stavanger', candidates: [] } }),
    generate: () => ({ ok: true, title: 'Byen', html: '<p>Stavanger.</p>' }),
  });
  assert.equal(queueOf('site-town')[0].keyword, 'Stavanger');
});

test('a sales-client industry of Tannlegeklinikk needs Asoldi sign-off', async () => {
  const seen = [];
  await tick({
    site: site('site-clinic'),
    now: '2026-05-04T10:00:00.000Z',
    clientForSite: () => ({ id: 'client-clinic', businessName: 'Eksempel Tannklinikk', industry: 'Tannlegeklinikk' }),
    clientRecordForSite: () => ({ compliance: { regulated: false, signoffs: [] } }),
    generate(brief) {
      seen.push(brief.approval);
      return { ok: true, title: 'Råd', html: '<p>Ingen løfter.</p>' };
    },
  });
  assert.equal(seen[0], 'asoldi+client');
  assert.equal(queueOf('site-clinic')[0].status, 'pending-asoldi');
});

test('a tier-1 site still expires an old queued post', async () => {
  const key = 'site-tier-old';
  const created = Date.parse('2026-05-01T10:00:00.000Z');
  await store.updateSite(key, (doc) => {
    doc.blogQueue.push({
      id: 'old', siteKey: key, status: 'queued', keyword: 'kafé',
      createdAt: new Date(created).toISOString(),
      statuses: [{ status: 'queued', at: new Date(created).toISOString() }],
    });
  });
  await tick({
    site: site(key, { websitePlan: 'tier-1-standard' }),
    now: new Date(created + 20 * DAY).toISOString(),
  });
  assert.equal(queueOf(key)[0].status, 'expired');
});

test('an ended contract blocks new posts even when the cancellation switch is off', async () => {
  const settings = settingsFor('auto');
  settings.lifecycle.cancellation = { enabled: false, mode: 'shadow', paused: null };
  const client = {
    id: 'client-ended',
    businessName: 'Eksempel Bakeri',
    progression: { contractSigned: true },
    sitePlan: {
      version: 1, status: 'ended', tierId: 'tier-2-seo', services: servicesForTier('tier-2-seo'),
      pages: 5, billing: 'month', source: 'portal-accept', offerId: 'offer-ended', alternativeIndex: 0,
      signedAt: '2026-01-01T00:00:00.000Z', history: [],
    },
    delivery: {
      events: {
        cancelled: { at: '2026-02-01T00:00:00.000Z', source: 'client', reason: 'test' },
        serviceEndsAt: '2026-03-01T00:00:00.000Z',
      },
    },
  };
  const one = site('site-ended', { postsPerWeek: 3 });
  const now = '2026-06-01T10:00:00.000Z';
  await store.updateSite(one.site_key, (doc) => {
    doc.blogQueue.push({
      id: 'keep', siteKey: one.site_key, status: 'ready', keyword: 'kafé', createdAt: now,
      statuses: [{ status: 'queued', at: now }, { status: 'ready', at: now }],
    });
  });
  let generated = 0;
  await tick({
    site: one, now, settings, clientForSite: () => client,
    generate() { generated += 1; return { ok: true, title: 'Nei', html: '<p>x</p>' }; },
  });
  assert.equal(generated, 0);
  assert.equal(queueOf('site-ended').length, 1);
  assert.equal(queueOf('site-ended')[0].status, 'ready');
});

test('a site with no sales client gets no posts', async () => {
  let generated = 0;
  const result = await runBlogQueueTick({
    store,
    settings: settingsFor('auto'),
    seoSettings: allow(['site-noclient']),
    sites: [site('site-noclient')],
    now: '2026-05-04T10:00:00.000Z',
    generate() { generated += 1; return { ok: true, title: 'T', html: '<p>x</p>' }; },
  });
  assert.equal(result.results[0].reason, 'no-client');
  assert.equal(generated, 0);
  assert.equal(queueOf('site-noclient').length, 0);
});

test('three posts waiting on approval stop the queue, and acknowledged html is dropped', async () => {
  const key = 'site-approval';
  const at = '2026-05-04T10:00:00.000Z';
  await store.updateSite(key, (doc) => {
    for (let i = 0; i < 3; i += 1) {
      doc.blogQueue.push({
        id: `wait-${i}`, siteKey: key, status: 'pending-client', keyword: `tema ${i}`,
        title: `Innlegg ${i}`, html: '<p>Lang tekst som ikke skal bli liggende.</p>',
        createdAt: at, updatedAt: at,
        statuses: [{ status: 'pending-client', at }],
      });
    }
  });
  assert.equal(store.readSite(key).blogQueue.every((item) => item.html === ''), true);
  assert.equal(store.readSite(key).blogQueue[0].title, 'Innlegg 0');
  let generated = 0;
  const result = await tick({
    site: site(key, { postsPerWeek: 3, keywords: ['kafé', 'lunsj', 'brød', 'kake'] }),
    now: '2026-05-06T10:00:00.000Z',
    generate() { generated += 1; return { ok: true, title: 'T', html: '<p>x</p>' }; },
  });
  assert.equal(generated, 0);
  assert.equal(result.results[0].reason, 'waiting-on-approval');
  assert.equal(queueOf(key).length, 3);

  const old = new Date(Date.parse(at) - 60 * DAY).toISOString();
  await store.updateSite('site-stale-client', (doc) => {
    doc.blogQueue.push({
      id: 'stale', siteKey: 'site-stale-client', status: 'pending-client', keyword: 'kafé',
      title: 'Gammel', html: '<p>x</p>', createdAt: old, updatedAt: old,
      statuses: [{ status: 'pending-client', at: old }],
    });
  });
  await tick({ site: site('site-stale-client', { postsPerWeek: 0 }), now: at });
  assert.equal(queueOf('site-stale-client')[0].status, 'expired');
});

test('a post that does not fit does not drop rank snapshots', async () => {
  const key = 'site-keep-ranks';
  await store.updateSite(key, (doc) => {
    doc.ranks.snapshots = [{ ranAt: '2026-05-01T00:00:00.000Z', pad: 'keep' }];
  });
  await assert.rejects(() => store.updateSite(key, (doc) => {
    doc.blogQueue.push({
      id: 'big', status: 'drafting', title: 'T', html: 'y'.repeat(MAX_SITE_FILE_BYTES),
      createdAt: '2026-05-02T00:00:00.000Z',
      statuses: [{ status: 'drafting', at: '2026-05-02T00:00:00.000Z' }],
    });
  }), (error) => error.code === 'too-large');
  const kept = store.readSite(key);
  assert.equal(kept.ranks.snapshots[0].pad, 'keep');
  assert.equal(kept.blogQueue.length, 0);
});

test('a shadow tick logs one line, and a site error is logged with its code', async () => {
  const logs = [];
  const errors = [];
  const log = console.log;
  const errorLog = console.error;
  console.log = (...args) => { logs.push(args.join(' ')); };
  console.error = (...args) => { errors.push(args.join(' ')); };
  try {
    await runBlogQueueTick({
      settings: settingsFor('shadow'),
      store: {
        readSite(key) { return { siteKey: key, blogQueue: [] }; },
        updateSite() { throw new Error('write'); },
        readSettings() { throw new Error('settings'); },
      },
      sites: [site('site-log'), site('site-quiet', { postsPerWeek: 0 })],
      seoSettings: allow(['site-log', 'site-quiet']),
      clientForSite: () => null,
      now: '2026-05-04T10:00:00.000Z',
    });
    const broken = {
      readSite() { return { blogQueue: [] }; },
      updateSite() { const error = new Error('full'); error.code = 'disk-full'; throw error; },
      readClient() { return null; },
    };
    const result = await runBlogQueueTick({
      settings: settingsFor('auto'),
      store: broken,
      sites: [site('site-boom')],
      seoSettings: allow(['site-boom']),
      clientForSite: () => null,
      now: '2026-05-04T10:00:00.000Z',
      generate: () => ({ ok: true, title: 'T', html: '<p>x</p>' }),
    });
    assert.equal(result.results[0].code, 'disk-full');
  } finally {
    console.log = log;
    console.error = errorLog;
  }
  assert.match(logs.join('\n'), /\[blog-queue\] shadow sites=2 would-create=1/);
  assert.match(errors.join('\n'), /site-boom disk-full/);
});

test('client erasure removes blog post text and the sign-off name', async () => {
  const personal = await import('../lib/personal-data.js');
  await personal.loadStoreModules();
  const key = 'site-erase';
  const at = '2026-05-04T10:00:00.000Z';
  await store.updateSite(key, (doc) => {
    doc.ranks.snapshots = [{ ranAt: at, keyword: 'kafé' }];
    doc.blogQueue.push({
      id: 'post-1', status: 'ready-client', title: 'Hemmelig tittel', html: '<p>Hemmelig tekst</p>',
      excerpt: 'Utdrag', keyword: 'kafé', createdAt: at, updatedAt: at,
      statuses: [
        { status: 'queued', at },
        { status: 'pending-asoldi', at },
        { status: 'ready-client', at, reason: 'sign-off:Test Kontroll' },
      ],
    });
  });
  assert.ok(personal.retentionText('seo-blog-posts').length > 20);
  const ctx = {
    clientId: 'client-erase',
    client: { id: 'client-erase', hubSite: { siteKey: key } },
    site: { site_key: key },
    dataDir,
    dryRun: false,
  };
  const exported = await personal.getStore('seo-blog-posts').export('client-erase', ctx);
  assert.equal(exported.records[0].title, 'Hemmelig tittel');
  assert.match(exported.records[0].html, /Hemmelig tekst/);
  assert.deepEqual(exported.records[0].signOff, ['Test Kontroll']);
  const erased = await personal.getStore('seo-blog-posts').erase('client-erase', ctx);
  assert.equal(erased.action, 'delete');
  const saved = store.readSite(key);
  assert.equal(saved.blogQueue.length, 0);
  assert.equal(saved.ranks.snapshots[0].keyword, 'kafé');
  const backups = readdirSync(join(dataDir, 'backups')).filter((name) => name.startsWith(`seo-ops__sites__${key}.json`));
  assert.ok(backups.length > 0);
  for (const name of backups) {
    const copy = JSON.parse(readFileSync(join(dataDir, 'backups', name), 'utf8'));
    assert.equal(copy.blogQueue.length, 0, name);
  }
});

test('maker roles: faq is a question and a phrase that names the town is local', async () => {
  await tick({
    site: site('site-faq', { keywords: undefined }),
    now: '2026-05-04T10:00:00.000Z',
    clientForSite: () => ({ id: 'client-faq', businessName: 'Eksempel Bakeri' }),
    clientRecordForSite: () => ({
      agreedKeywords: [],
      planSummary: { town: 'Stavanger', candidates: [{ phrase: 'hvordan bake surdeig', role: 'faq' }] },
    }),
    generate: () => ({ ok: true, title: 'Surdeig', html: '<p>Deig.</p>' }),
  });
  assert.equal(queueOf('site-faq')[0].keyword, 'hvordan bake surdeig');
});

test('a blocked keyword and a brand phrase never become the topic', async () => {
  const record = {
    agreedKeywords: [{ phrase: 'billig bakst stavanger', status: 'blocked' }],
    planSummary: {
      town: 'Stavanger',
      brand: ['Eksempel Bakeri meny'],
      candidates: [{ phrase: 'billig bakst stavanger', role: 'faq' }],
      pageMap: [{ primary: 'Eksempel Bakeri meny', indexable: true }, { primary: 'surdeig stavanger', indexable: true }],
    },
  };
  await tick({
    site: site('site-blocked', { keywords: undefined, name: 'Eksempel Bakeri' }),
    now: '2026-05-04T10:00:00.000Z',
    clientForSite: () => ({ id: 'client-blocked', businessName: 'Eksempel Bakeri' }),
    clientRecordForSite: () => record,
    generate: () => ({ ok: true, title: 'Surdeig', html: '<p>Deig.</p>' }),
  });
  assert.equal(queueOf('site-blocked')[0].keyword, 'surdeig stavanger');
});

test('a failing generator is not called again inside 24 hours, and the failure takes the weekly slot', async () => {
  const one = site('site-backoff', { postsPerWeek: 1, keywords: ['kafé', 'lunsj'] });
  const start = Date.parse('2026-05-04T08:00:00.000Z');
  let calls = 0;
  const generate = () => { calls += 1; return { ok: false }; };
  await tick({ site: one, now: new Date(start).toISOString(), generate });
  await tick({ site: one, now: new Date(start + 60 * 60 * 1000).toISOString(), generate });
  await tick({ site: one, now: new Date(start + 25 * 60 * 60 * 1000).toISOString(), generate });
  assert.equal(calls, 1);
  assert.equal(queueOf('site-backoff').filter((item) => item.status === 'failed').length, 1);
});

test('failed rows do not evict a published post, so its keyword stays on cooldown', () => {
  const now = new Date('2026-06-01T10:00:00.000Z');
  const failed = Array.from({ length: 12 }, (_, i) => ({
    id: `fail-${i}`, status: 'failed', keyword: `tema ${i}`, html: '<p>feil</p>',
    createdAt: new Date(Date.parse('2026-05-25T10:00:00.000Z') + i * 60 * 60 * 1000).toISOString(),
  }));
  const doc = {
    blogQueue: [
      { id: 'old', status: 'published', keyword: 'gammel', createdAt: '2024-01-01T00:00:00.000Z', html: '<p>gammel</p>', slug: 'gammel', contentHash: 'old' },
      { id: 'pub', status: 'published', keyword: 'kafé', createdAt: '2026-05-20T10:00:00.000Z', html: '<p>Kaffe.</p>', slug: 'kafe', contentHash: 'abc123' },
      ...failed,
    ],
  };
  applySiteRetention(doc, now);
  const kept = doc.blogQueue;
  assert.equal(kept.filter((item) => item.status === 'failed').length, RETENTION.blogFailed);
  assert.equal(kept.some((item) => item.id === 'old'), false);
  const pub = kept.find((item) => item.id === 'pub');
  assert.equal(pub.html, '');
  assert.equal(pub.slug, 'kafe');
  assert.equal(pub.contentHash, 'abc123');
  assert.equal(blogQueue.pickBlogKeyword(['kafé', 'lunsj'], kept, now.getTime()), 'lunsj');
});

test('shadow does not write when a tier-1 site or a site with no client would only expire', async () => {
  const created = Date.parse('2026-05-01T10:00:00.000Z');
  for (const key of ['site-shadow-tier', 'site-shadow-none']) {
    await store.updateSite(key, (doc) => {
      doc.blogQueue.push({
        id: key, siteKey: key, status: 'queued', keyword: 'kafé',
        createdAt: new Date(created).toISOString(),
        statuses: [{ status: 'queued', at: new Date(created).toISOString() }],
      });
    });
  }
  const beforeTier = readFileSync(store.sitePath('site-shadow-tier'), 'utf8');
  const beforeNone = readFileSync(store.sitePath('site-shadow-none'), 'utf8');
  const tier = await runBlogQueueTick({
    store, settings: settingsFor('shadow'), seoSettings: allow(['site-shadow-tier']),
    sites: [site('site-shadow-tier', { websitePlan: 'tier-1-standard' })],
    clientForSite: () => null, now: new Date(created + 20 * DAY).toISOString(),
  });
  const none = await runBlogQueueTick({
    store, settings: settingsFor('shadow'), seoSettings: allow(['site-shadow-none']),
    sites: [site('site-shadow-none')], clients: [], now: new Date(created + 20 * DAY).toISOString(),
  });
  assert.equal(tier.wrote, false);
  assert.equal(tier.results[0].wouldWrite, true);
  assert.equal(readFileSync(store.sitePath('site-shadow-tier'), 'utf8'), beforeTier);
  assert.equal(none.wrote, false);
  assert.equal(none.results[0].wouldWrite, true);
  assert.equal(readFileSync(store.sitePath('site-shadow-none'), 'utf8'), beforeNone);
});

test('three delivered posts block the queue, and one unacked for 14 days is blanked', async () => {
  const key = 'site-delivered';
  const at = '2026-05-04T10:00:00.000Z';
  await store.updateSite(key, (doc) => {
    for (let i = 0; i < 3; i += 1) {
      doc.blogQueue.push({
        id: `del-${i}`, siteKey: key, status: 'delivered', keyword: `tema ${i}`,
        title: `Innlegg ${i}`, html: '<p>Venter.</p>', createdAt: at, updatedAt: at,
        statuses: [{ status: 'delivered', at }],
      });
    }
  });
  let generated = 0;
  const blocked = await tick({
    site: site(key, { postsPerWeek: 3, keywords: ['kafé', 'lunsj', 'brød', 'kake'] }),
    now: '2026-05-05T10:00:00.000Z',
    generate() { generated += 1; return { ok: true, title: 'T', html: '<p>x</p>' }; },
  });
  assert.equal(generated, 0);
  assert.equal(blocked.results[0].reason, 'waiting-on-approval');
  const old = '2026-04-01T10:00:00.000Z';
  await store.updateSite('site-ack', (doc) => {
    doc.blogQueue.push({
      id: 'late', siteKey: 'site-ack', status: 'delivered', keyword: 'kafé',
      title: 'Sen', html: '<p>Sen tekst</p>', slug: 'sen', contentHash: 'bead',
      createdAt: old, updatedAt: old, statuses: [{ status: 'delivered', at: old }],
    });
  });
  await tick({ site: site('site-ack', { postsPerWeek: 0 }), now: '2026-04-20T10:00:00.000Z' });
  const late = queueOf('site-ack')[0];
  assert.equal(late.status, 'ack-failed');
  assert.equal(late.html, '');
  assert.equal(late.slug, 'sen');
  assert.equal(late.contentHash, 'bead');
});

test('a paused client gets no new post', async () => {
  const settings = settingsFor('auto');
  settings.pilotClientIds = ['client-paused'];
  const client = {
    id: 'client-paused', businessName: 'Eksempel Bakeri', progression: { contractSigned: true },
    sitePlan: {
      version: 1, status: 'active', tierId: 'tier-2-seo', services: servicesForTier('tier-2-seo'),
      pages: 5, billing: 'month', source: 'portal-accept', offerId: 'offer-paused', alternativeIndex: 0,
      signedAt: '2026-01-01T00:00:00.000Z', history: [],
    },
    delivery: { events: { pausedAt: '2026-04-20T00:00:00.000Z', pauseReason: 'payment' } },
  };
  let generated = 0;
  await tick({
    site: site('site-paused'), now: '2026-05-04T10:00:00.000Z', settings,
    clientForSite: () => client,
    generate() { generated += 1; return { ok: true, title: 'Nei', html: '<p>x</p>' }; },
  });
  assert.equal(generated, 0);
  assert.equal(queueOf('site-paused').length, 0);
});

test('postsPerWeek 0 with no topics does not raise a developer task', async () => {
  const result = await tick({
    site: site('site-zero-topics', { keywords: undefined, postsPerWeek: 0 }),
    now: '2026-05-04T10:00:00.000Z',
    clientForSite: () => ({ id: 'client-zero' }),
    clientRecordForSite: () => ({ agreedKeywords: [] }),
  });
  assert.equal(result.results[0].developerTask, undefined);
  assert.equal(result.wrote, false);
});

test('an unreadable client record skips the site and makes no post', async () => {
  const errors = [];
  const errorLog = console.error;
  console.error = (...args) => { errors.push(args.join(' ')); };
  try {
    await store.updateClient('client-corrupt', (doc) => { doc.compliance = { regulated: true }; });
    writeFileSync(store.clientPath('client-corrupt'), '{"compliance": {"regulated": true', 'utf8');
    const result = await tick({
      site: site('site-corrupt', { keywords: undefined }),
      now: '2026-05-04T10:00:00.000Z',
      clientForSite: () => ({ id: 'client-corrupt', businessName: 'Eksempel Bakeri' }),
      generate: () => ({ ok: true, title: 'Nei', html: '<p>x</p>' }),
    });
    assert.equal(result.results[0].code, 'corrupt');
    assert.equal(result.wrote, false);
  } finally {
    console.error = errorLog;
  }
  assert.match(errors.join('\n'), /site-corrupt corrupt/);
  assert.equal(queueOf('site-corrupt').length, 0);
});

test('cadence wins over postsPerWeek, and a draft keeps slug, hash, rel and external hosts', async () => {
  await tick({
    site: site('site-cadence', { cadence: 1, postsPerWeek: 3 }),
    now: '2026-05-04T10:00:00.000Z',
    generate: () => ({ ok: true, title: 'Første', html: '<p>En.</p>' }),
  });
  await tick({
    site: site('site-cadence', { cadence: 1, postsPerWeek: 3 }),
    now: '2026-05-07T10:00:00.000Z',
    generate: () => ({ ok: true, title: 'Andre', html: '<p>To.</p>' }),
  });
  assert.equal(queueOf('site-cadence').length, 1);

  const html = '<p>Brød.</p><a href="https://cdn.example.invalid/bilde">bilde</a><a href="/lokal">her</a>';
  await tick({
    site: site('site-shape'),
    now: '2026-05-04T10:00:00.000Z',
    generate: () => ({ ok: true, title: 'Gode råd', html, excerpt: 'Kort', slug: 'gode-rad', contentHash: 'sha256-abc', rel: 'network' }),
  });
  const kept = queueOf('site-shape')[0];
  assert.equal(kept.slug, 'gode-rad');
  assert.equal(kept.contentHash, createHash('sha256').update(html, 'utf8').digest('hex'));
  assert.equal(kept.rel, 'network');
  assert.deepEqual(kept.allowedExternalDomains, ['cdn.example.invalid']);

  const plain = '<p>Bare tekst.</p>';
  await tick({
    site: site('site-hash', { keywords: ['lunsj', 'brød', 'kake'] }),
    now: '2026-05-04T10:00:00.000Z',
    generate: () => ({ ok: true, title: 'Lunsj', html: plain, slug: 'lunsj-rett' }),
  });
  const hashed = queueOf('site-hash')[0];
  assert.equal(hashed.contentHash, createHash('sha256').update(plain, 'utf8').digest('hex'));
  await store.updateSite('site-hash', (doc) => {
    const item = doc.blogQueue[0];
    item.status = 'published';
    item.statuses.push({ status: 'published', at: '2026-05-05T10:00:00.000Z' });
  });
  const blanked = queueOf('site-hash')[0];
  assert.equal(blanked.html, '');
  assert.equal(blanked.slug, hashed.slug);
  assert.equal(blanked.contentHash, hashed.contentHash);
});

test('the generator receives an AbortSignal and a timeout aborts it', async () => {
  let signal;
  await tick({
    site: site('site-abort'),
    now: '2026-05-04T10:00:00.000Z',
    generateTimeoutMs: 30,
    generate(_brief, _topic, ctx) {
      signal = ctx.signal;
      return new Promise(() => {});
    },
  });
  assert.equal(signal?.aborted, true);
  assert.equal(queueOf('site-abort')[0].statuses.at(-1).reason, 'timeout');
});

test('a tick that changes nothing reports wrote false', async () => {
  const one = site('site-nowrite', { postsPerWeek: 1, keywords: ['kafé'] });
  await tick({ site: one, now: '2026-05-04T10:00:00.000Z', generate: () => ({ ok: true, title: 'T', html: '<p>x</p>' }) });
  const again = await tick({ site: one, now: '2026-05-04T11:00:00.000Z', generate: () => ({ ok: true, title: 'T', html: '<p>x</p>' }) });
  assert.equal(again.wrote, false);
  assert.equal(again.results[0].wrote, false);
});

test('erasure clears backups when the live queue is already empty, and a dry run lists them', async () => {
  const personal = await import('../lib/personal-data.js');
  await personal.loadStoreModules();
  const key = 'site-erase-backup';
  const at = '2026-05-04T10:00:00.000Z';
  await store.updateSite(key, (doc) => { doc.blogQueue = []; });
  const backupDir = join(dataDir, 'backups');
  mkdirSync(backupDir, { recursive: true });
  const backupName = `seo-ops__sites__${key}.json.2026-05-04T10-00-00-000Z.json`;
  writeFileSync(join(backupDir, backupName), `${JSON.stringify({
    siteKey: key,
    blogQueue: [{
      id: 'secret', status: 'ready', title: 'Hemmelig backup', html: '<p>Hemmelig backuptekst</p>',
      keyword: 'kafé', createdAt: at, updatedAt: at, statuses: [{ status: 'ready', at }],
    }],
  })}\n`);
  const ctx = {
    clientId: 'client-erase-backup',
    client: { id: 'client-erase-backup', hubSite: { siteKey: key } },
    site: { site_key: key },
    dataDir,
    dryRun: true,
  };
  const plan = await personal.getStore('seo-blog-posts').erase('client-erase-backup', ctx);
  assert.equal(plan.action, 'delete');
  assert.ok(plan.files.some((file) => file.includes('backups/')), plan.files.join(','));
  const still = readdirSync(join(dataDir, 'backups')).filter((name) => name.startsWith(`seo-ops__sites__${key}.json`));
  assert.ok(still.some((name) => readFileSync(join(dataDir, 'backups', name), 'utf8').includes('Hemmelig backuptekst')));
  const erased = await personal.getStore('seo-blog-posts').erase('client-erase-backup', { ...ctx, dryRun: false });
  assert.equal(erased.action, 'delete');
  const leaks = still.filter((name) => readFileSync(join(dataDir, 'backups', name), 'utf8').includes('Hemmelig backuptekst'));
  assert.deepEqual(leaks, []);
});

test('a missing slug is derived from the title', async () => {
  await tick({
    site: site('site-slug'),
    now: '2026-05-04T10:00:00.000Z',
    generate: () => ({ ok: true, title: 'Ærlig øyeblikk i Ås', html: '<p>x</p>' }),
  });
  assert.equal(queueOf('site-slug')[0].slug, 'aerlig-oyeblikk-i-as');
  await tick({
    site: site('site-slug-accent', { keywords: ['lunsj'] }),
    now: '2026-05-05T10:00:00.000Z',
    generate: () => ({ ok: true, title: 'Kafétips', html: '<p>x</p>' }),
  });
  assert.equal(queueOf('site-slug-accent')[0].slug, 'kafetips');
  const longTitle = Array.from({ length: 40 }, (_, i) => `ord${i}`).join(' ');
  await tick({
    site: site('site-slug-long', { keywords: ['lunsj', 'brød', 'kake'] }),
    now: '2026-05-04T10:00:00.000Z',
    generate: () => ({ ok: true, title: longTitle, html: '<p>x</p>' }),
  });
  const slug = queueOf('site-slug-long')[0].slug;
  assert.ok(slug.length <= 80 && slug.length > 0, slug);
  assert.equal(slug, slug.replace(/^-|-$/g, ''));
  assert.match(slug, /^ord0-ord1-/);
});

test('a town matches a word, including a genitive s, and not a longer word', async () => {
  await tick({
    site: site('site-town-word', { keywords: undefined }),
    now: '2026-05-04T10:00:00.000Z',
    clientForSite: () => ({ id: 'client-town-word', businessName: 'Eksempel Verksted' }),
    clientRecordForSite: () => ({
      agreedKeywords: [],
      planSummary: { town: 'Ski', candidates: [{ phrase: 'skiltmaker pris', role: 'services' }] },
    }),
    generate: () => ({ ok: true, title: 'T', html: '<p>x</p>' }),
  });
  assert.equal(queueOf('site-town-word')[0].keyword, 'Ski');
  await tick({
    site: site('site-town-genitive', { keywords: undefined }),
    now: '2026-05-04T10:00:00.000Z',
    clientForSite: () => ({ id: 'client-town-genitive', businessName: 'Eksempel Verksted' }),
    clientRecordForSite: () => ({
      agreedKeywords: [],
      planSummary: { town: 'Ski', candidates: [{ phrase: 'skis tak', role: 'services' }] },
    }),
    generate: () => ({ ok: true, title: 'T', html: '<p>x</p>' }),
  });
  assert.equal(queueOf('site-town-genitive')[0].keyword, 'skis tak');
});

test('a published post ages from its status time, so one published on day 73 is still present on day 100', () => {
  const day0 = Date.parse('2026-01-01T00:00:00.000Z');
  const statusAt = new Date(day0 + 73 * DAY).toISOString();
  const createdAt = new Date(day0).toISOString();
  const doc = {
    blogQueue: [
      { id: 'pub', status: 'published', keyword: 'kafé', createdAt, updatedAt: statusAt, html: '', slug: 'kafe', contentHash: 'abc' },
      { id: 'ack', status: 'ack-failed', keyword: 'lunsj', createdAt, updatedAt: statusAt, html: '', slug: 'lunsj', contentHash: 'def' },
      { id: 'old-expired', status: 'expired', keyword: 'brød', createdAt, updatedAt: statusAt },
    ],
  };
  applySiteRetention(doc, new Date(day0 + 100 * DAY));
  assert.deepEqual(doc.blogQueue.map((item) => item.id), ['pub', 'ack']);
});

test('auto mode applies retention on not-entitled, no-client and cadence-0 sites, and does not write when nothing aged out', async () => {
  const now = Date.parse('2026-06-01T10:00:00.000Z');
  const old = new Date(now - 100 * DAY).toISOString();
  const fresh = new Date(now - 10 * DAY).toISOString();
  const row = (id, at) => ({
    id, status: 'published', keyword: id, createdAt: at, updatedAt: at, html: '', slug: id, contentHash: id,
  });
  const seed = async (key) => {
    store.setNow(() => new Date(fresh));
    await store.updateSite(key, (doc) => {
      doc.blogQueue.push(row('old', old), row('fresh', fresh));
    });
    assert.deepEqual(queueOf(key).map((item) => item.id), ['old', 'fresh']);
  };
  await seed('site-ret-tier');
  await seed('site-ret-none');
  await seed('site-ret-zero');
  store.setNow(() => new Date(fresh));
  await store.updateSite('site-ret-quiet', (doc) => {
    doc.blogQueue.push(row('fresh', fresh));
  });
  const quietBefore = readFileSync(store.sitePath('site-ret-quiet'), 'utf8');

  const tier = await runBlogQueueTick({
    store, settings: settingsFor('auto'), seoSettings: allow(['site-ret-tier']),
    sites: [site('site-ret-tier', { websitePlan: 'tier-1-standard' })],
    clientForSite: () => null, now: new Date(now).toISOString(),
  });
  assert.equal(tier.results[0].action, 'not-entitled');
  assert.equal(tier.results[0].wrote, true);
  assert.deepEqual(queueOf('site-ret-tier').map((item) => item.id), ['fresh']);

  const none = await runBlogQueueTick({
    store, settings: settingsFor('auto'), seoSettings: allow(['site-ret-none']),
    sites: [site('site-ret-none')], clients: [], now: new Date(now).toISOString(),
  });
  assert.equal(none.results[0].reason, 'no-client');
  assert.equal(none.results[0].wrote, true);
  assert.deepEqual(queueOf('site-ret-none').map((item) => item.id), ['fresh']);

  const zero = await tick({ site: site('site-ret-zero', { postsPerWeek: 0 }), now: new Date(now).toISOString() });
  assert.equal(zero.results[0].wrote, true);
  assert.deepEqual(queueOf('site-ret-zero').map((item) => item.id), ['fresh']);

  const quiet = await tick({ site: site('site-ret-quiet', { postsPerWeek: 0 }), now: new Date(now).toISOString() });
  assert.equal(quiet.results[0].wrote, false);
  assert.equal(readFileSync(store.sitePath('site-ret-quiet'), 'utf8'), quietBefore);
  assert.deepEqual(queueOf('site-ret-quiet').map((item) => item.id), ['fresh']);
});

test('a paused site still drops finished posts older than 90 days', async () => {
  const settings = settingsFor('auto');
  settings.pilotClientIds = ['client-prune'];
  const client = {
    id: 'client-prune', businessName: 'Eksempel Bakeri', progression: { contractSigned: true },
    sitePlan: {
      version: 1, status: 'active', tierId: 'tier-2-seo', services: servicesForTier('tier-2-seo'),
      pages: 5, billing: 'month', source: 'portal-accept', offerId: 'offer-prune', alternativeIndex: 0,
      signedAt: '2026-01-01T00:00:00.000Z', history: [],
    },
    delivery: { events: { pausedAt: '2026-04-20T00:00:00.000Z', pauseReason: 'payment' } },
  };
  const key = 'site-prune';
  store.setNow(() => new Date('2026-02-15T00:00:00.000Z'));
  await store.updateSite(key, (doc) => {
    doc.blogQueue.push(
      { id: 'old-pub', status: 'published', keyword: 'gammel', createdAt: '2026-01-01T10:00:00.000Z', html: '<p>gammel</p>' },
      { id: 'new-pub', status: 'published', keyword: 'kafé', createdAt: '2026-04-20T10:00:00.000Z', html: '<p>ny</p>', slug: 'ny', contentHash: 'abc' },
    );
  });
  assert.deepEqual(queueOf(key).map((item) => item.id), ['old-pub', 'new-pub']);
  let generated = 0;
  await tick({
    site: site(key), now: '2026-05-04T10:00:00.000Z', settings, clientForSite: () => client,
    generate() { generated += 1; return { ok: true, title: 'Nei', html: '<p>x</p>' }; },
  });
  assert.equal(generated, 0);
  assert.deepEqual(queueOf(key).map((item) => item.id), ['new-pub']);
});

test('shadow logs a code when the expiry preview cannot read the site', async () => {
  const errors = [];
  const errorLog = console.error;
  console.error = (...args) => { errors.push(args.join(' ')); };
  try {
    const result = await runBlogQueueTick({
      settings: settingsFor('shadow'),
      store: {
        readSite() {
          const error = new Error('broken');
          error.code = 'corrupt';
          throw error;
        },
        updateSite() { throw new Error('write'); },
      },
      sites: [site('site-preview-read', { websitePlan: 'tier-1-standard' })],
      seoSettings: allow(['site-preview-read']),
      clientForSite: () => null,
      now: '2026-05-04T10:00:00.000Z',
    });
    assert.equal(result.results[0].read, false);
    assert.equal(result.wrote, false);
  } finally {
    console.error = errorLog;
  }
  assert.match(errors.join('\n'), /site-preview-read corrupt/);
});

test('erasure counts each post once when the live file and a backup share it', async () => {
  const personal = await import('../lib/personal-data.js');
  await personal.loadStoreModules();
  const key = 'site-erase-count';
  const at = '2026-05-04T10:00:00.000Z';
  const post = (id) => ({
    id, status: 'ready', title: id, html: `<p>${id}</p>`, keyword: 'kafé', createdAt: at, updatedAt: at, statuses: [],
  });
  mkdirSync(dirname(store.sitePath(key)), { recursive: true });
  writeFileSync(store.sitePath(key), `${JSON.stringify({ siteKey: key, blogQueue: [post('a')] })}\n`);
  const backupDir = join(dataDir, 'backups');
  mkdirSync(backupDir, { recursive: true });
  const backupName = `seo-ops__sites__${key}.json.2026-05-04T10-00-00-000Z.json`;
  writeFileSync(join(backupDir, backupName), `${JSON.stringify({ siteKey: key, blogQueue: [post('a'), post('b')] })}\n`);
  const ctx = {
    clientId: 'client-erase-count',
    client: { id: 'client-erase-count', hubSite: { siteKey: key } },
    site: { site_key: key },
    dataDir,
    dryRun: true,
  };
  const plan = await personal.getStore('seo-blog-posts').erase('client-erase-count', ctx);
  assert.equal(plan.records, 2);
  assert.ok(plan.files.length >= 2);
});

test('a site that is not entitled stops a ready post and a ready-client post', async () => {
  const key = 'site-not-entitled';
  const at = '2026-05-04T10:00:00.000Z';
  await store.updateSite(key, (doc) => {
    doc.blogQueue.push(
      { id: 'ready-1', siteKey: key, status: 'ready', keyword: 'kafé', title: 'A', html: '<p>a</p>', createdAt: at, updatedAt: at, statuses: [{ status: 'ready', at }] },
      { id: 'client-1', siteKey: key, status: 'ready-client', keyword: 'lunsj', title: 'B', html: '<p>b</p>', createdAt: at, updatedAt: at, statuses: [{ status: 'ready-client', at }] },
    );
  });
  const result = await runBlogQueueTick({
    store,
    settings: settingsFor('auto'),
    seoSettings: allow([key]),
    sites: [site(key, { websitePlan: 'tier-1-standard' })],
    clientForSite: () => null,
    now: at,
  });
  assert.equal(result.results[0].action, 'not-entitled');
  assert.equal(result.results[0].wrote, true);
  const saved = queueOf(key);
  assert.deepEqual(saved.map((item) => item.status), ['stopped', 'stopped']);
  assert.deepEqual(saved.map((item) => item.statuses.at(-1).reason), ['not-entitled', 'not-entitled']);
});

test('a given slug is folded, and two identical titles do not share a slug', async () => {
  const cases = [
    ['site-slug-dot', '../x', 'x'],
    ['site-slug-slash', 'A/B', 'a-b'],
    ['site-slug-space', 'Foo Bar', 'foo-bar'],
    ['site-slug-upper', 'HELLO', 'hello'],
  ];
  for (const [key, slug, expect] of cases) {
    await tick({
      site: site(key, { keywords: ['kafé'] }),
      now: '2026-05-04T10:00:00.000Z',
      generate: () => ({ ok: true, title: 'Tittel', html: '<p>x</p>', slug }),
    });
    assert.equal(queueOf(key)[0].slug, expect, slug);
  }
  await tick({
    site: site('site-slug-fold', { keywords: ['kafé'] }),
    now: '2026-05-04T10:00:00.000Z',
    generate: () => ({ ok: true, title: 'Straße i Łódź', html: '<p>x</p>' }),
  });
  assert.equal(queueOf('site-slug-fold')[0].slug, 'strasse-i-lodz');
  await tick({
    site: site('site-slug-fallback', { keywords: ['lunsj'] }),
    now: '2026-05-04T10:00:00.000Z',
    generate: () => ({ ok: true, title: '日本語', html: '<p>x</p>' }),
  });
  assert.equal(queueOf('site-slug-fallback')[0].slug, 'post');

  const start = Date.parse('2026-05-04T10:00:00.000Z');
  const gap = minBlogGapMs(3);
  const same = site('site-slug-same', { postsPerWeek: 3, keywords: ['kafé', 'lunsj', 'brød'] });
  const draft = () => ({ ok: true, title: 'Same Title', html: '<p>a</p>' });
  await tick({ site: same, now: new Date(start).toISOString(), generate: draft });
  await tick({ site: same, now: new Date(start + gap).toISOString(), generate: draft });
  const slugs = queueOf('site-slug-same').map((item) => item.slug);
  assert.equal(slugs.length, 2);
  assert.ok(slugs.includes('same-title'), slugs.join(','));
  assert.ok(slugs.includes('same-title-2'), slugs.join(','));
});

test('a queued post with no draft is failed on a later tick', async () => {
  const key = 'site-orphan';
  const start = Date.parse('2026-05-04T10:00:00.000Z');
  const one = site(key, { postsPerWeek: 1, keywords: ['kafé'] });
  await tick({ site: one, now: new Date(start).toISOString() });
  assert.equal(queueOf(key)[0].status, 'queued');
  await tick({ site: one, now: new Date(start + 10 * 60 * 1000).toISOString() });
  assert.equal(queueOf(key)[0].status, 'queued');
  await tick({ site: one, now: new Date(start + 16 * 60 * 1000).toISOString() });
  const row = queueOf(key)[0];
  assert.equal(row.status, 'failed');
  assert.equal(row.statuses.at(-1).reason, 'orphan-queued');
  assert.equal(blogQueue.keywordBlock('kafé', queueOf(key), start + 16 * 60 * 1000), '');
});

test('keywords close the no-topics task, and a closed developer task stays closed for 7 days', async () => {
  const key = 'site-close-topics';
  const at = '2026-05-04T10:00:00.000Z';
  await store.updateSite(key, (doc) => {
    doc.blogTasks = [{ id: 'blog-no-topics', kind: 'blog_no_topics', status: 'open', at, siteKey: key, hint: 'Ingen emner' }];
  });
  await tick({
    site: site(key),
    now: at,
    clientForSite: () => ({ id: 'client-close-topics' }),
    generate: () => ({ ok: true, title: 'T', html: '<p>x</p>' }),
  });
  const closed = store.readSite(key).blogTasks.find((task) => task.id === 'blog-no-topics');
  assert.equal(closed.status, 'closed');
  assert.equal(closed.closedAt, at);

  const sales = await import('../data/sales.js');
  sales.createSalesClient({ id: 'client-dev-task', product: 'asoldi', businessName: 'Eksempel Bakeri', contactEmail: 'devtask@example.com' });
  const doneAt = '2026-05-04T10:00:00.000Z';
  sales.setSalesDelivery('client-dev-task', {
    tasks: [{ id: 'blog-no-topics', kind: 'blog_no_topics', status: 'done', doneAt, at: '2026-05-01T10:00:00.000Z' }],
  }, { by: 'developer', reason: 'closed' });
  const quiet = site('site-dev-task', { keywords: undefined });
  const again = {
    site: quiet,
    clientForSite: () => ({ id: 'client-dev-task' }),
    clientRecordForSite: () => ({ agreedKeywords: [] }),
  };
  await tick({ ...again, now: '2026-05-10T10:00:00.000Z' });
  const held = sales.getSalesClientById('client-dev-task').delivery.tasks.find((task) => task.id === 'blog-no-topics');
  assert.equal(held.status, 'done');
  assert.equal(held.doneAt, doneAt);
  await tick({ ...again, now: '2026-05-11T10:00:00.000Z' });
  assert.equal(sales.getSalesClientById('client-dev-task').delivery.tasks.find((task) => task.id === 'blog-no-topics').status, 'open');
});

test('an unreadable site file or backup is reported and left unchanged', async () => {
  const personal = await import('../lib/personal-data.js');
  await personal.loadStoreModules();
  const siteKey = 'site-unreadable';
  const backupKey = 'site-unreadable-bak';
  const sitePath = store.sitePath(siteKey);
  const truncated = '{"siteKey":"site-unreadable","blogQueue":[{"id":"secret"';
  mkdirSync(dirname(sitePath), { recursive: true });
  writeFileSync(sitePath, truncated, 'utf8');
  const ctx = {
    clientId: 'client-unreadable',
    client: { id: 'client-unreadable', hubSite: { siteKey } },
    site: { site_key: siteKey },
    dataDir,
    dryRun: false,
  };
  const exported = await personal.getStore('seo-blog-posts').export('client-unreadable', ctx);
  assert.equal(exported.error, 'unreadable');
  assert.ok(exported.files.some((file) => file.path === `seo-ops/sites/${siteKey}.json` && file.error === 'unreadable'));
  const erased = await personal.getStore('seo-blog-posts').erase('client-unreadable', ctx);
  assert.equal(erased.action, 'hold');
  assert.equal(erased.error, 'unreadable');
  assert.ok(erased.files.includes(`seo-ops/sites/${siteKey}.json`));
  assert.equal(readFileSync(sitePath, 'utf8'), truncated);

  const backupDir = join(dataDir, 'backups');
  mkdirSync(backupDir, { recursive: true });
  await store.updateSite(backupKey, (doc) => { doc.blogQueue = []; });
  const backupName = `seo-ops__sites__${backupKey}.json.2026-05-04T10-00-00-000Z.json`;
  const backupBody = '{"blogQueue":[{"id":"secret"';
  writeFileSync(join(backupDir, backupName), backupBody, 'utf8');
  const backupCtx = {
    clientId: 'client-unreadable-bak',
    client: { id: 'client-unreadable-bak', hubSite: { siteKey: backupKey } },
    site: { site_key: backupKey },
    dataDir,
    dryRun: false,
  };
  const backupExport = await personal.getStore('seo-blog-posts').export('client-unreadable-bak', backupCtx);
  assert.equal(backupExport.error, 'unreadable');
  assert.ok(backupExport.files.some((file) => file.path.includes('backups/') && file.error === 'unreadable'));
  const backupErase = await personal.getStore('seo-blog-posts').erase('client-unreadable-bak', backupCtx);
  assert.equal(backupErase.action, 'hold');
  assert.equal(backupErase.error, 'unreadable');
  assert.ok(backupErase.files.some((file) => file.includes(backupName)));
  assert.equal(readFileSync(join(backupDir, backupName), 'utf8'), backupBody);
});

test('a throwing gate leaves a ready post ready', async () => {
  const key = 'site-gate-throws';
  const at = '2026-05-04T10:00:00.000Z';
  await store.updateSite(key, (doc) => {
    doc.blogQueue.push({
      id: 'ready-throw', siteKey: key, status: 'ready', keyword: 'kafé',
      title: 'A', html: '<p>a</p>', createdAt: at, updatedAt: at,
      statuses: [{ status: 'ready', at }],
    });
  });
  const one = site(key);
  Object.defineProperty(one, 'features', { get() { throw new Error('gate-down'); } });
  await tick({ site: one, now: at });
  const saved = queueOf(key)[0];
  assert.equal(saved.status, 'ready');
  assert.equal(saved.statuses.some((entry) => entry.status === 'stopped'), false);
});

test('keywords flipping off reuse the same no-topics task id', async () => {
  const key = 'site-flip-topics';
  const quiet = {
    site: site(key, { keywords: undefined }),
    clientForSite: () => ({ id: 'client-flip-topics' }),
    clientRecordForSite: () => ({ agreedKeywords: [], planSummary: { candidates: [] } }),
  };
  await tick({ ...quiet, now: '2026-05-04T10:00:00.000Z' });
  assert.equal(store.readSite(key).blogTasks.filter((task) => task.id === 'blog-no-topics').length, 1);

  await tick({
    site: site(key, { keywords: ['kafé'] }),
    now: '2026-05-05T10:00:00.000Z',
    clientForSite: () => ({ id: 'client-flip-topics' }),
    generate: () => ({ ok: true, title: 'T', html: '<p>x</p>' }),
  });
  const closed = store.readSite(key).blogTasks.filter((task) => task.id === 'blog-no-topics');
  assert.equal(closed.length, 1);
  assert.equal(closed[0].status, 'closed');

  await tick({ ...quiet, now: '2026-05-06T10:00:00.000Z' });
  const again = store.readSite(key).blogTasks.filter((task) => task.id === 'blog-no-topics');
  assert.equal(again.length, 1);
  assert.equal(again[0].status, 'open');
  assert.equal(again[0].id, 'blog-no-topics');
});

test('a slug with no latin letters uses the title, and the numeric cap does not collide', async () => {
  await tick({
    site: site('site-slug-title', { keywords: ['kafé'] }),
    now: '2026-05-04T10:00:00.000Z',
    generate: () => ({ ok: true, title: 'Kafé i Oslo', html: '<p>x</p>', slug: '日本語' }),
  });
  assert.equal(queueOf('site-slug-title')[0].slug, 'kafe-i-oslo');

  await tick({
    site: site('site-slug-dots', { keywords: ['lunsj'] }),
    now: '2026-05-04T10:00:00.000Z',
    generate: () => ({ ok: true, title: 'Fersk brød', html: '<p>x</p>', slug: '..' }),
  });
  assert.equal(queueOf('site-slug-dots')[0].slug, 'fersk-brod');

  const key = 'site-slug-cap';
  const now = new Date('2026-05-04T10:00:00.000Z');
  const taken = ['post'];
  for (let n = 2; n < 1000; n += 1) taken.push(`post-${n}`);
  store.setNow(() => now);
  await store.updateSite(key, (doc) => {
    taken.forEach((slug, index) => {
      doc.blogQueue.push({
        id: `old-${index}`, status: 'expired', slug, keyword: 'kake',
        createdAt: now.toISOString(),
      });
    });
  });
  await tick({
    site: site(key, { keywords: ['kafé'] }),
    now: now.toISOString(),
    createId: () => 'row-abc',
    generate: () => ({ ok: true, title: '日本語', html: '<p>x</p>', slug: '..' }),
  });
  const fresh = queueOf(key).find((item) => item.id === 'row-abc');
  assert.ok(fresh, 'the new post was saved');
  assert.equal(fresh.slug, 'post-rowabc');
  assert.equal(taken.includes(fresh.slug), false);
});

test('a site that is not listed answers not-listed, and an entitled unlisted site is never read or written', async () => {
  const key = 'site-unlisted';
  const at = '2026-05-04T10:00:00.000Z';
  await store.updateSite(key, (doc) => {
    doc.blogQueue.push({
      id: 'unlisted-old', siteKey: key, status: 'queued', keyword: 'kafé', createdAt: at, updatedAt: at,
      statuses: [{ status: 'queued', at }],
    });
  });
  const before = readFileSync(store.sitePath(key), 'utf8');
  const calls = [];
  const counting = {
    readSite: (...args) => { calls.push('readSite'); return store.readSite(...args); },
    updateSite: (...args) => { calls.push('updateSite'); return store.updateSite(...args); },
    readSettings: (...args) => { calls.push('readSettings'); return store.readSettings(...args); },
    readClient: (...args) => { calls.push('readClient'); return store.readClient(...args); },
  };
  let generated = 0;
  const result = await runBlogQueueTick({
    store: counting,
    settings: settingsFor('auto'),
    seoSettings: allow(['someone-else']),
    sites: [site(key)],
    clientForSite: () => ({ id: 'client-unlisted' }),
    now: new Date(Date.parse(at) + 30 * DAY).toISOString(),
    generate() { generated += 1; return { ok: true, title: 'T', html: '<p>x</p>' }; },
  });
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].action, 'not-listed');
  assert.equal(result.results[0].siteKey, key);
  assert.equal(result.read, false);
  assert.equal(result.wrote, false);
  assert.deepEqual(calls, []);
  assert.equal(generated, 0);
  assert.equal(readFileSync(store.sitePath(key), 'utf8'), before);

  // The same site with an empty list is skipped before any site is looked at.
  const empty = await runBlogQueueTick({
    store: counting, settings: settingsFor('auto'), seoSettings: allow([]), sites: [site(key)],
  });
  assert.equal(empty.skipped, 'allow-list');
  assert.deepEqual(empty.results, []);
  assert.deepEqual(calls, []);
  assert.equal(readFileSync(store.sitePath(key), 'utf8'), before);
});

test('shadow with a throwing gate does not write, and reports what an auto tick would do', async () => {
  const key = 'site-shadow-gate';
  const created = Date.parse('2026-05-01T10:00:00.000Z');
  const at = new Date(created).toISOString();
  await store.updateSite(key, (doc) => {
    doc.blogQueue.push({
      id: 'would-expire', siteKey: key, status: 'queued', keyword: 'kafé', createdAt: at, updatedAt: at,
      statuses: [{ status: 'queued', at }],
    });
  });
  const before = readFileSync(store.sitePath(key), 'utf8');
  const throwing = () => {
    const one = site(key);
    Object.defineProperty(one, 'features', { get() { throw new Error('gate-down'); } });
    return one;
  };
  let writes = 0;
  const watching = { ...store, readSite: store.readSite, updateSite: (...args) => { writes += 1; return store.updateSite(...args); } };
  const now = new Date(created + 20 * DAY).toISOString();
  const shadow = await runBlogQueueTick({
    store: watching, settings: settingsFor('shadow'), seoSettings: allow([key]), sites: [throwing()],
    clientForSite: () => null, now,
  });
  assert.equal(shadow.wrote, false);
  assert.equal(shadow.results[0].action, 'skipped');
  assert.equal(shadow.results[0].reason, 'gate-unreadable');
  assert.equal(shadow.results[0].wrote, false);
  assert.equal(shadow.results[0].wouldWrite, true);
  assert.equal(writes, 0);
  assert.equal(readFileSync(store.sitePath(key), 'utf8'), before);

  // Auto mode with the same broken gate ages the row out, and does not mark it stopped.
  const auto = await runBlogQueueTick({
    store: watching, settings: settingsFor('auto'), seoSettings: allow([key]), sites: [throwing()],
    clientForSite: () => null, now,
  });
  assert.equal(auto.results[0].reason, 'gate-unreadable');
  assert.equal(auto.results[0].wrote, true);
  assert.equal(writes, 1);
  assert.equal(queueOf(key)[0].status, 'expired');
});

function endedClient(id) {
  return {
    id,
    businessName: 'Eksempel Bakeri',
    progression: { contractSigned: true },
    sitePlan: {
      version: 1, status: 'ended', tierId: 'tier-2-seo', services: servicesForTier('tier-2-seo'),
      pages: 5, billing: 'month', source: 'portal-accept', offerId: `offer-${id}`, alternativeIndex: 0,
      signedAt: '2026-01-01T00:00:00.000Z', history: [],
    },
    delivery: {
      events: {
        cancelled: { at: '2026-02-01T00:00:00.000Z', source: 'client', reason: 'test' },
        serviceEndsAt: '2026-03-01T00:00:00.000Z',
      },
    },
  };
}

test('an ended client claims no post under the default cancellation settings, and an active client does', async () => {
  const settings = defaultAutomationSettings();
  settings.seo.blogQueue = { enabled: true, mode: 'auto', paused: null };
  assert.equal(settings.lifecycle.cancellation.enabled, false, 'the cancellation switch stays at its default');
  const now = '2026-06-01T10:00:00.000Z';
  const run = async (key, client) => {
    let generated = 0;
    await runBlogQueueTick({
      store, settings, seoSettings: allow([key]), sites: [site(key, { postsPerWeek: 3 })],
      clientForSite: () => client, now,
      generate() { generated += 1; return { ok: true, title: 'T', html: '<p>x</p>' }; },
    });
    return generated;
  };
  assert.equal(await run('site-default-ended', endedClient('client-default-ended')), 0);
  assert.equal(queueOf('site-default-ended').length, 0);
  const active = endedClient('client-default-active');
  active.sitePlan.status = 'active';
  delete active.delivery;
  assert.equal(await run('site-default-active', active), 1);
  assert.equal(queueOf('site-default-active').length, 1);
});

test('an unreadable lifecycle claims no post and leaves a ready post alone', async () => {
  const now = '2026-06-01T10:00:00.000Z';
  const readable = endedClient('client-lifecycle-ok');
  readable.sitePlan.status = 'active';
  delete readable.delivery;
  let generated = 0;
  const generate = () => { generated += 1; return { ok: true, title: 'T', html: '<p>x</p>' }; };
  // Control: with a readable plan the same site and settings claim a post.
  await tick({ site: site('site-lifecycle-ok', { postsPerWeek: 3 }), now, clientForSite: () => readable, generate });
  assert.equal(generated, 1);
  assert.equal(queueOf('site-lifecycle-ok').length, 1);

  const key = 'site-lifecycle-throws';
  const broken = endedClient('client-lifecycle-broken');
  broken.sitePlan.status = 'active';
  delete broken.delivery;
  Object.defineProperty(broken, 'sitePlan', { get() { throw new Error('plan-unreadable'); } });
  await store.updateSite(key, (doc) => {
    doc.blogQueue.push({
      id: 'keep-ready', siteKey: key, status: 'ready', keyword: 'kafé', title: 'A', html: '<p>a</p>',
      createdAt: '2026-05-29T10:00:00.000Z', updatedAt: '2026-05-29T10:00:00.000Z',
      statuses: [{ status: 'ready', at: '2026-05-29T10:00:00.000Z' }],
    });
  });
  const before = readFileSync(store.sitePath(key), 'utf8');
  generated = 0;
  const result = await tick({ site: site(key, { postsPerWeek: 3 }), now, clientForSite: () => broken, generate });
  assert.equal(generated, 0);
  assert.notEqual(result.results[0].action, 'queued');
  const saved = queueOf(key);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].status, 'ready');
  assert.equal(saved[0].statuses.some((entry) => entry.status === 'stopped'), false);
  assert.equal(readFileSync(store.sitePath(key), 'utf8'), before);
});

test('retention ends the life of finished rows with no readable time, and keeps their own times alone', () => {
  const start = new Date('2026-06-01T10:00:00.000Z');
  const later = new Date(start.getTime() + 91 * DAY);
  const bare = (status) => ({
    id: `bare-${status}`, status, keyword: `tema ${status}`, createdAt: 'garbage', updatedAt: 'garbage',
    html: '<p>x</p>', statuses: [{ status, at: 'garbage' }],
  });
  const statuses = ['published', 'ack-failed', 'stopped', 'failed', 'expired'];
  const doc = { blogQueue: statuses.map(bare) };
  applySiteRetention(doc, start);
  assert.deepEqual(doc.blogQueue.map((item) => item.id), statuses.map((status) => `bare-${status}`), 'kept on first sight');
  for (const item of doc.blogQueue) {
    assert.equal(item.retentionSeenAt, start.toISOString(), item.status);
    assert.equal(item.createdAt, 'garbage');
    assert.equal(item.updatedAt, 'garbage');
  }
  // Seen again a little later: the first stamp is kept, so the row does not stay forever.
  applySiteRetention(doc, new Date(start.getTime() + 30 * DAY));
  assert.ok(doc.blogQueue.every((item) => item.retentionSeenAt === start.toISOString()));
  applySiteRetention(doc, later);
  assert.deepEqual(doc.blogQueue, []);

  // A row with a readable history time ages by that time and takes no stamp.
  const viaHistory = {
    id: 'via-history', status: 'stopped', keyword: 'kafé', createdAt: 'garbage',
    statuses: [{ status: 'stopped', at: new Date(start.getTime() - 100 * DAY).toISOString() }],
  };
  const second = { blogQueue: [viaHistory] };
  applySiteRetention(second, start);
  assert.deepEqual(second.blogQueue, []);

  // An open row with no readable time is left to expire; retention does not stamp it.
  const open = { blogQueue: [{ id: 'open', status: 'queued', keyword: 'kafé', createdAt: 'garbage' }] };
  applySiteRetention(open, start);
  assert.equal(open.blogQueue.length, 1);
  assert.equal(open.blogQueue[0].retentionSeenAt, undefined);
});

test('a stamped finished row does not take a cadence slot or hold its keyword', () => {
  const start = new Date('2026-06-01T10:00:00.000Z');
  const doc = { blogQueue: ['failed', 'stopped', 'published'].map((status) => ({
    id: `s-${status}`, status, keyword: 'kafé', createdAt: 'garbage',
  })) };
  applySiteRetention(doc, start);
  for (const cap of [1, 3]) assert.equal(blogQueue.blogCadenceAllows(doc.blogQueue, start.getTime(), cap), true, `cap ${cap}`);
  assert.equal(blogQueue.keywordBlock('kafé', doc.blogQueue, start.getTime()), '');
});

test('a dry-run erase counts the live queue and leaves the file byte for byte as it was', async () => {
  const personal = await import('../lib/personal-data.js');
  await personal.loadStoreModules();
  const key = 'site-erase-dry-live';
  const at = '2026-05-04T10:00:00.000Z';
  const post = (id) => ({
    id, siteKey: key, status: 'ready', title: id, html: `<p>${id}</p>`, keyword: id, createdAt: at, updatedAt: at,
    statuses: [{ status: 'ready', at }],
  });
  await store.updateSite(key, (doc) => { doc.blogQueue.push(post('one'), post('two'), post('three')); });
  const before = readFileSync(store.sitePath(key), 'utf8');
  const ctx = {
    clientId: 'client-erase-dry-live',
    client: { id: 'client-erase-dry-live', hubSite: { siteKey: key } },
    site: { site_key: key },
    dataDir,
    dryRun: true,
  };
  const plan = await personal.getStore('seo-blog-posts').erase('client-erase-dry-live', ctx);
  assert.equal(plan.action, 'delete');
  assert.equal(plan.records, 3);
  assert.ok(plan.files.some((file) => file.includes(`${key}.json`)), plan.files.join(','));
  assert.equal(readFileSync(store.sitePath(key), 'utf8'), before);
  assert.equal(store.readSite(key).blogQueue.length, 3);
  // The real erase does clear it, so the dry run above was a real preview of the same work.
  const erased = await personal.getStore('seo-blog-posts').erase('client-erase-dry-live', { ...ctx, dryRun: false });
  assert.equal(erased.action, 'delete');
  assert.equal(store.readSite(key).blogQueue.length, 0);
});

test('a site file that exists but cannot be read blocks the tick; a missing file does not', async () => {
  let generated = 0;
  const generate = () => { generated += 1; return { ok: true, title: 'Nei', html: '<p>x</p>' }; };
  const bad = site('site-stop-unreadable', { postsPerWeek: 3 });
  mkdirSync(dirname(store.sitePath(bad.site_key)), { recursive: true });
  writeFileSync(store.sitePath(bad.site_key), '{"stopped": {"blog.autoPosts": tru', 'utf8');
  const blocked = await tick({ site: bad, now: '2026-05-04T10:00:00.000Z', generate });
  assert.equal(blocked.results[0].action, 'lifecycle-stopped');
  assert.equal(blocked.results[0].reason, 'lifecycle-unreadable');
  assert.equal(blocked.wrote, false);
  assert.equal(generated, 0);
  assert.equal(readFileSync(store.sitePath(bad.site_key), 'utf8'), '{"stopped": {"blog.autoPosts": tru');
  const fresh = await tick({ site: site('site-stop-missing', { postsPerWeek: 3 }), now: '2026-05-04T10:00:00.000Z', generate });
  assert.notEqual(fresh.results[0].action, 'lifecycle-stopped');
});

test.after(() => {
  rmSync(dataDir, { recursive: true, force: true });
});
