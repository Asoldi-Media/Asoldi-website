// The blog queue tick. The switch and the per-site allow list are dark: off, paused, or a site
// that is not listed reads nothing and writes nothing. Cadence, tier, cancellation, keyword
// rotation and the regulated brief are decided here. Every business is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-seo-blog-scheduler-'));
process.env.APP_DATA_DIR = dataDir;
process.env.DATA_DIR = dataDir;
const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const { createSeoOpsStore, MAX_SITE_FILE_BYTES } = await import('../lib/seo-ops/store.js');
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
  await tick({ site: weekly, now: new Date(monday).toISOString() });
  await tick({ site: weekly, now: new Date(sunday).toISOString() });
  assert.equal(queueOf('site-week').length, 1);
  await tick({ site: weekly, now: new Date(nextMonday).toISOString() });
  const weekPosts = queueOf('site-week');
  assert.equal(weekPosts.length, 2);
  assert.equal(weekPosts[0].keyword, 'kafé');
  assert.equal(weekPosts[1].keyword, 'lunsj');

  const rolling = site('site-roll', { postsPerWeek: 3, keywords: ['lunsj', 'kafé', 'blåbær', 'brød'] });
  const start = Date.parse('2026-03-02T10:00:00.000Z');
  const gap = minBlogGapMs(3);
  await tick({ site: rolling, now: new Date(start).toISOString() });
  await tick({ site: rolling, now: new Date(start + gap - 60_000).toISOString() });
  assert.equal(queueOf('site-roll').length, 1, 'inside the minimum gap: nothing');
  await tick({ site: rolling, now: new Date(start + gap).toISOString() });
  assert.equal(queueOf('site-roll').length, 2);
  await tick({ site: rolling, now: new Date(start + gap * 2).toISOString() });
  assert.equal(queueOf('site-roll').length, 3);
  await tick({ site: rolling, now: new Date(start + gap * 3).toISOString() });
  assert.equal(queueOf('site-roll').length, 3, 'the rolling week still caps at 3');
  await tick({ site: rolling, now: new Date(start + 7 * DAY).toISOString() });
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
      candidates: [{ phrase: 'kafé i bergen', role: 'local' }, { phrase: 'hva koster kaffe', role: 'question' }],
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

test.after(() => {
  rmSync(dataDir, { recursive: true, force: true });
});
