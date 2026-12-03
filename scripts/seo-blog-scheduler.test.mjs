// The blog queue tick. The switch and the per-site allow list are dark: off, paused, or a site
// that is not listed reads nothing and writes nothing. Cadence, tier, cancellation, keyword
// rotation and the regulated brief are decided here. Every business is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-seo-blog-scheduler-'));
process.env.APP_DATA_DIR = dataDir;
process.env.DATA_DIR = dataDir;
const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const { createSeoOpsStore } = await import('../lib/seo-ops/store.js');
const { runBlogQueueTick, blogQueueSwitchMode } = await import('../lib/seo-ops/blog-scheduler.js');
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
  let made = 0;
  for (let day = 0; day < 4; day += 1) {
    const before = queueOf('site-roll').length;
    await tick({ site: rolling, now: new Date(start + day * DAY).toISOString() });
    const after = queueOf('site-roll').length;
    assert.ok(after - before <= 1, 'at most one post per tick');
    if (after > before) made += 1;
  }
  assert.equal(made, 3);
  assert.equal(queueOf('site-roll').length, 3);
  await tick({ site: rolling, now: new Date(start + 7 * DAY + 60 * 60 * 1000).toISOString() });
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

test.after(() => {
  rmSync(dataDir, { recursive: true, force: true });
});
