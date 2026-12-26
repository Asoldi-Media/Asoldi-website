// PageSpeed: read a v5 response, grade it, space the next measurements, and perform one GET.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildPagespeedUrl,
  gradePagespeed,
  parsePagespeed,
  planPagespeedRuns,
  runPagespeed,
} from '../lib/seo-ops/pagespeed.js';

const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'seo-ops', 'pagespeed');
const load = (name) => JSON.parse(readFileSync(join(fixtureDir, name), 'utf8'));

const ENDPOINT = 'https://www.googleapis.com/pagespeedonline/v5/runPagespeed';
const CATEGORIES = 'category=performance&category=seo&category=accessibility&category=best-practices';
const DAY = 24 * 60 * 60 * 1000;

test('the mobile fixture parses to scores, lab metrics and the five largest savings', () => {
  const parsed = parsePagespeed(load('mobile.json'));
  assert.deepEqual(parsed, {
    strategy: 'mobile',
    finalUrl: 'https://harbor-lantern.example.invalid/',
    scores: { performance: 61, seo: 92, accessibility: 88, bestPractices: 96 },
    metrics: {
      lcpMs: { value: 3820.7, source: 'lab' },
      cls: { value: 0.042, source: 'lab' },
      inpMs: { value: 186, source: 'lab' },
      fcpMs: { value: 2410.4, source: 'lab' },
      tbtMs: { value: 210, source: 'lab' },
      ttfbMs: { value: 180.2, source: 'lab' },
    },
    opportunities: [
      { id: 'unused-javascript', title: 'Reduce unused JavaScript', savingsMs: 1280 },
      { id: 'render-blocking-resources', title: 'Eliminate render-blocking resources', savingsMs: 740 },
      { id: 'modern-image-formats', title: 'Serve images in next-gen formats', savingsMs: 430 },
      { id: 'offscreen-images', title: 'Defer offscreen images', savingsMs: 360 },
      { id: 'unused-css-rules', title: 'Reduce unused CSS', savingsMs: 210 },
    ],
  });
  assert.equal(gradePagespeed(parsed.scores), 'needs-work');
});

test('the desktop fixture parses to its own scores and metrics', () => {
  const parsed = parsePagespeed(load('desktop.json'));
  assert.equal(parsed.strategy, 'desktop');
  assert.equal(parsed.finalUrl, 'https://north-pier.example.invalid/');
  assert.deepEqual(parsed.scores, { performance: 94, seo: 100, accessibility: 91, bestPractices: 83 });
  assert.deepEqual(parsed.metrics, {
    lcpMs: { value: 2010, source: 'lab' },
    cls: { value: 0.01, source: 'lab' },
    inpMs: { value: 120, source: 'lab' },
    fcpMs: { value: 1400, source: 'lab' },
    tbtMs: { value: 40, source: 'lab' },
    ttfbMs: { value: 90, source: 'lab' },
  });
  assert.deepEqual(parsed.opportunities, [
    { id: 'unused-javascript', title: 'Reduce unused JavaScript', savingsMs: 300 },
    { id: 'offscreen-images', title: 'Defer offscreen images', savingsMs: 150 },
  ]);
  assert.equal(gradePagespeed(parsed.scores), 'good');
});

test('a partial or malformed response yields nulls and does not throw', () => {
  const truncated = {
    lighthouseResult: {
      configSettings: { formFactor: 'tablet', emulatedFormFactor: 'mobile' },
      categories: {
        performance: { score: 'high' },
        seo: {},
        accessibility: { score: null },
        'best-practices': { score: 2 },
      },
      audits: {
        'largest-contentful-paint': { numericValue: 'slow' },
        'cumulative-layout-shift': { numericValue: -1 },
        'unused-javascript': { id: 'unused-javascript', title: 'x', details: { type: 'opportunity' } },
        broken: null,
      },
    },
  };
  const parsed = parsePagespeed(truncated);
  assert.equal(parsed.strategy, null);
  assert.equal(parsed.finalUrl, null);
  assert.deepEqual(parsed.scores, { performance: null, seo: null, accessibility: null, bestPractices: null });
  assert.deepEqual(parsed.metrics, { lcpMs: null, cls: null, inpMs: null, fcpMs: null, tbtMs: null, ttfbMs: null });
  assert.deepEqual(parsed.opportunities, []);
  for (const value of [null, undefined, 'nope', 4, [], { lighthouseResult: null }]) {
    const empty = parsePagespeed(value);
    assert.equal(empty.strategy, null);
    assert.equal(empty.finalUrl, null);
    assert.equal(empty.scores.performance, null);
    assert.equal(empty.metrics.lcpMs, null);
    assert.deepEqual(empty.opportunities, []);
  }
  const tied = parsePagespeed({
    lighthouseResult: {
      audits: {
        b: { id: 'b-audit', title: 'B', details: { type: 'opportunity', overallSavingsMs: 100 } },
        a: { id: 'a-audit', title: 'A', details: { type: 'opportunity', overallSavingsMs: 100 } },
        c: { id: 'c-audit', title: 'C', details: { type: 'opportunity', overallSavingsMs: 50 } },
      },
    },
  });
  assert.deepEqual(tied.opportunities.map((row) => row.id), ['a-audit', 'b-audit', 'c-audit']);
});

test('copied strings lose control characters and stay within 200 characters', () => {
  const title = `Slow images\u0000\n${'z'.repeat(240)}`;
  const id = `unused-javascript-${'i'.repeat(250)}`;
  const finalUrl = `https://harbor-lantern.example.invalid/${'a'.repeat(220)}\n`;
  const parsed = parsePagespeed({
    lighthouseResult: {
      finalUrl,
      audits: {
        'unused-javascript': {
          id,
          title,
          details: { type: 'opportunity', overallSavingsMs: 80 },
        },
      },
    },
  });
  assert.equal(parsed.finalUrl, `https://harbor-lantern.example.invalid/${'a'.repeat(161)}`);
  assert.equal(parsed.finalUrl.length, 200);
  assert.equal(parsed.opportunities[0].title, `Slow images${'z'.repeat(189)}`);
  assert.equal(parsed.opportunities[0].title.length, 200);
  assert.equal(parsed.opportunities[0].id.length, 200);
  assert.equal(parsed.opportunities[0].id.startsWith('unused-javascript-'), true);
  assert.equal(parsed.opportunities[0].title.includes('\n'), false);
  assert.equal(parsed.finalUrl.includes('\n'), false);
});

test('a missing lab metric falls back to the field percentile, and CLS hundredths are scaled', () => {
  const fieldOnly = parsePagespeed({
    loadingExperience: {
      metrics: {
        INTERACTION_TO_NEXT_PAINT: { percentile: 240 },
        LARGEST_CONTENTFUL_PAINT_MS: { percentile: 2600 },
        CUMULATIVE_LAYOUT_SHIFT_SCORE: {
          percentile: 8,
          distributions: [{ min: 0, max: 10 }, { min: 10, max: 25 }, { min: 25 }],
        },
      },
    },
  });
  assert.deepEqual(fieldOnly.metrics.inpMs, { value: 240, source: 'field' });
  assert.deepEqual(fieldOnly.metrics.lcpMs, { value: 2600, source: 'field' });
  assert.deepEqual(fieldOnly.metrics.cls, { value: 0.08, source: 'field' });
  assert.equal(fieldOnly.metrics.tbtMs, null);
  const decimalCls = parsePagespeed({
    loadingExperience: {
      metrics: {
        CUMULATIVE_LAYOUT_SHIFT_SCORE: {
          percentile: 0.08,
          distributions: [{ min: 0, max: 0.1 }, { min: 0.1, max: 0.25 }],
        },
      },
    },
  });
  assert.deepEqual(decimalCls.metrics.cls, { value: 0.08, source: 'field' });
  assert.deepEqual(parsePagespeed({
    loadingExperience: { metrics: { CUMULATIVE_LAYOUT_SHIFT_SCORE: { percentile: 8 } } },
  }).metrics.cls, { value: 0.08, source: 'field' });
  const labWins = parsePagespeed({
    lighthouseResult: { audits: { 'largest-contentful-paint': { numericValue: 3820.7 } } },
    loadingExperience: { metrics: { LARGEST_CONTENTFUL_PAINT_MS: { percentile: 2600 } } },
  });
  assert.deepEqual(labWins.metrics.lcpMs, { value: 3820.7, source: 'lab' });
  assert.equal(parsePagespeed({
    lighthouseResult: { configSettings: { formFactor: 'desktop', emulatedFormFactor: 'mobile' } },
  }).strategy, 'desktop');
});

test('grades are good at 90, needs-work from 50 to 89, poor under 50, otherwise unknown', () => {
  assert.equal(gradePagespeed({ performance: 100 }), 'good');
  assert.equal(gradePagespeed({ performance: 90 }), 'good');
  assert.equal(gradePagespeed({ performance: 89 }), 'needs-work');
  assert.equal(gradePagespeed({ performance: 50 }), 'needs-work');
  assert.equal(gradePagespeed({ performance: 49 }), 'poor');
  assert.equal(gradePagespeed({ performance: 0 }), 'poor');
  assert.equal(gradePagespeed({ performance: null }), 'unknown');
  assert.equal(gradePagespeed({}), 'unknown');
  assert.equal(gradePagespeed(null), 'unknown');
  assert.equal(gradePagespeed({ performance: 101 }), 'unknown');
  assert.equal(gradePagespeed({ performance: -1 }), 'unknown');
});

test('the URL builder encodes an https page and rejects http and credentials', () => {
  const page = 'https://harbor-lantern.example.invalid/menu?item=1';
  const desktop = buildPagespeedUrl({ url: `${page}#top`, strategy: 'desktop' });
  assert.equal(desktop, `${ENDPOINT}?url=${encodeURIComponent(page)}&strategy=desktop&${CATEGORIES}`);
  assert.equal(desktop.includes('key='), false);
  const mobile = buildPagespeedUrl({ url: `https://harbor-lantern.example.invalid/\npath`, strategy: 'Mobile', key: 'test-key' });
  assert.equal(
    mobile,
    `${ENDPOINT}?url=${encodeURIComponent('https://harbor-lantern.example.invalid/path')}&strategy=mobile&${CATEGORIES}&key=test-key`
  );
  assert.throws(
    () => buildPagespeedUrl({ url: 'http://harbor-lantern.example.invalid/', strategy: 'mobile' }),
    (err) => err instanceof Error && err.code === 'unsupported-protocol'
  );
  assert.throws(
    () => buildPagespeedUrl({ url: 'https://user:pw@harbor-lantern.example.invalid/', strategy: 'mobile' }),
    (err) => err instanceof Error && err.code === 'credentials-in-url'
  );
  assert.throws(
    () => buildPagespeedUrl({ url: 'http://user:pw@harbor-lantern.example.invalid/', strategy: 'desktop' }),
    (err) => err.code === 'credentials-in-url'
  );
  assert.throws(() => buildPagespeedUrl({ url: 'not a url', strategy: 'mobile' }), (err) => err.code === 'invalid-url');
  assert.throws(
    () => buildPagespeedUrl({ url: 'https://harbor-lantern.example.invalid/', strategy: 'tablet' }),
    (err) => err.code === 'invalid-strategy'
  );
});

test('one GET returns the parsed body, a 429, a thrown fetch, or a bad response, and never throws', async () => {
  const fixture = load('mobile.json');
  let seen;
  const ok = await runPagespeed({
    url: 'https://harbor-lantern.example.invalid/',
    strategy: 'mobile',
    key: 'test-key',
    fetchFn: async (url, init) => {
      seen = { url, method: init.method, timeoutMs: init.timeoutMs, maxBytes: init.maxBytes, maxRedirects: init.maxRedirects, signal: init.signal };
      return { ok: true, status: 200, json: async () => fixture };
    },
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.reason, undefined);
  assert.deepEqual(ok.result, parsePagespeed(fixture));
  assert.equal(seen.url, buildPagespeedUrl({ url: 'https://harbor-lantern.example.invalid/', strategy: 'mobile', key: 'test-key' }));
  assert.equal(seen.method, 'GET');
  assert.equal(seen.timeoutMs, 60_000);
  assert.equal(seen.maxBytes, 8 * 1024 * 1024);
  assert.equal(seen.maxRedirects, 0);
  assert.equal(seen.signal instanceof AbortSignal, true);

  const textBody = JSON.stringify(fixture);
  const viaText = await runPagespeed({
    url: 'https://harbor-lantern.example.invalid/',
    strategy: 'desktop',
    fetchFn: async () => ({ ok: true, status: 200, text: () => textBody }),
  });
  assert.equal(viaText.ok, true);
  assert.equal(viaText.result.strategy, 'mobile');

  const limited = await runPagespeed({
    url: 'https://harbor-lantern.example.invalid/',
    strategy: 'mobile',
    fetchFn: async () => ({ ok: false, status: 429, json: async () => { throw new Error('unread'); } }),
  });
  assert.deepEqual(limited, { ok: false, reason: 'rate_limited' });

  const offline = await runPagespeed({
    url: 'https://harbor-lantern.example.invalid/',
    strategy: 'mobile',
    fetchFn: async () => { throw new Error('offline'); },
  });
  assert.deepEqual(offline, { ok: false, reason: 'network' });

  const serverError = await runPagespeed({
    url: 'https://harbor-lantern.example.invalid/',
    strategy: 'mobile',
    fetchFn: async () => ({ ok: false, status: 500, json: async () => ({}) }),
  });
  assert.deepEqual(serverError, { ok: false, reason: 'bad_response' });

  const badJson = await runPagespeed({
    url: 'https://harbor-lantern.example.invalid/',
    strategy: 'mobile',
    fetchFn: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad'); } }),
  });
  assert.deepEqual(badJson, { ok: false, reason: 'bad_response' });

  const failedRun = await runPagespeed({
    url: 'https://harbor-lantern.example.invalid/',
    strategy: 'mobile',
    fetchFn: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ lighthouseResult: { runtimeError: { code: 'NO_FCP', message: 'did not paint' } } }),
    }),
  });
  assert.deepEqual(failedRun, { ok: false, reason: 'bad_response' });

  let called = 0;
  const refused = await runPagespeed({
    url: 'http://harbor-lantern.example.invalid/',
    strategy: 'mobile',
    fetchFn: () => { called += 1; },
  });
  const credentialed = await runPagespeed({
    url: 'https://user:pw@harbor-lantern.example.invalid/',
    strategy: 'desktop',
    fetchFn: () => { called += 1; },
  });
  assert.equal(called, 0);
  assert.deepEqual(refused, { ok: false, reason: 'bad_response' });
  assert.deepEqual(credentialed, { ok: false, reason: 'bad_response' });
});

test('two sites become four requests a gap apart, and a site measured under 20 days ago is skipped', () => {
  const now = Date.parse('2026-08-01T12:00:00.000Z');
  const gap = 10_000;
  const spaced = planPagespeedRuns({
    sites: [
      { siteKey: 'zeta', homeUrl: 'https://north-pier.example.invalid/' },
      { siteKey: 'cedar', homeUrl: 'https://cedar-archive.example.invalid/' },
      'not-a-site',
      { siteKey: 'alpha', homeUrl: 'https://harbor-lantern.example.invalid/' },
    ],
    now: new Date(now),
    lastRunBySite: new Map([['cedar', new Date(now - 20 * DAY + 1).toISOString()]]),
  });
  assert.deepEqual(spaced, {
    requests: [
      { siteKey: 'zeta', url: 'https://north-pier.example.invalid/', strategy: 'mobile', at: now },
      { siteKey: 'zeta', url: 'https://north-pier.example.invalid/', strategy: 'desktop', at: now + gap },
      { siteKey: 'alpha', url: 'https://harbor-lantern.example.invalid/', strategy: 'mobile', at: now + 2 * gap },
      { siteKey: 'alpha', url: 'https://harbor-lantern.example.invalid/', strategy: 'desktop', at: now + 3 * gap },
    ],
    skipped: [{ siteKey: 'cedar', reason: 'recent' }],
  });
  assert.deepEqual(planPagespeedRuns({ sites: null, now: 0 }), { requests: [], skipped: [] });
});

test('a money-page URL is measured after the home URL, and a site measured exactly 20 days ago is due', () => {
  const now = Date.parse('2026-08-01T12:00:00.000Z');
  const withMoney = planPagespeedRuns({
    sites: [{
      site_key: 'pier',
      homeUrl: 'https://north-pier.example.invalid',
      moneyPageUrl: 'https://north-pier.example.invalid/visit',
    }],
    now,
    minGapMs: 5000,
  });
  assert.deepEqual(withMoney.requests, [
    { siteKey: 'pier', url: 'https://north-pier.example.invalid/', strategy: 'mobile', at: now },
    { siteKey: 'pier', url: 'https://north-pier.example.invalid/', strategy: 'desktop', at: now + 5000 },
    { siteKey: 'pier', url: 'https://north-pier.example.invalid/visit', strategy: 'mobile', at: now + 10_000 },
    { siteKey: 'pier', url: 'https://north-pier.example.invalid/visit', strategy: 'desktop', at: now + 15_000 },
  ]);
  assert.deepEqual(withMoney.skipped, []);

  const samePage = planPagespeedRuns({
    sites: [{
      id: 'lantern',
      homeUrl: 'https://harbor-lantern.example.invalid/',
      moneyPageUrl: 'https://harbor-lantern.example.invalid/#top',
    }],
    now: 0,
    minGapMs: 1000,
  });
  assert.equal(samePage.requests.length, 2);

  const dropped = planPagespeedRuns({
    sites: [
      { siteKey: 'bad', homeUrl: 'http://bad.example.invalid/' },
      { siteKey: 'secret', homeUrl: 'https://user:pw@harbor-lantern.example.invalid/' },
      { siteKey: 'lantern', homeUrl: 'https://harbor-lantern.example.invalid/' },
    ],
    now: 0,
    minGapMs: 1000,
  });
  assert.deepEqual(dropped.requests.map((row) => row.siteKey), ['lantern', 'lantern']);
  assert.deepEqual(dropped.skipped, []);

  const due = planPagespeedRuns({
    sites: [{ siteKey: 'cedar', homeUrl: 'https://cedar-archive.example.invalid/' }],
    now,
    minGapMs: 1000,
    lastRunBySite: { cedar: now - 20 * DAY },
  });
  assert.equal(due.requests.length, 2);
  assert.deepEqual(due.skipped, []);
  const stillRecent = planPagespeedRuns({
    sites: [{ siteKey: 'cedar', homeUrl: 'https://cedar-archive.example.invalid/' }],
    now,
    lastRunBySite: { cedar: now - 20 * DAY + 1 },
  });
  assert.deepEqual(stillRecent.requests, []);
  assert.deepEqual(stillRecent.skipped, [{ siteKey: 'cedar', reason: 'recent' }]);
});

test('a fetch or a body that never settles is a network refusal', { timeout: 2_000 }, async () => {
  const started = Date.now();
  let seen;
  const stalled = await runPagespeed({
    url: 'https://harbor-lantern.example.invalid/',
    strategy: 'mobile',
    timeoutMs: 40,
    fetchFn: (_url, init) => {
      seen = init;
      return new Promise(() => {});
    },
  });
  assert.deepEqual(stalled, { ok: false, reason: 'network' });
  assert.equal(seen.timeoutMs, 40);
  assert.equal(seen.maxBytes, 8 * 1024 * 1024);
  assert.ok(Date.now() - started < 1_500);

  const unread = await runPagespeed({
    url: 'https://harbor-lantern.example.invalid/',
    strategy: 'desktop',
    timeoutMs: 40,
    fetchFn: async () => ({ ok: true, status: 200, json: () => new Promise(() => {}) }),
  });
  assert.deepEqual(unread, { ok: false, reason: 'network' });
});

test('null and a missing or invalid clock yield no requests or a refusal', async () => {
  const sites = [{ siteKey: 'alpha', homeUrl: 'https://harbor-lantern.example.invalid/' }];
  assert.deepEqual(planPagespeedRuns(null), { requests: [], skipped: [] });
  assert.deepEqual(planPagespeedRuns({ sites }), { requests: [], skipped: [] });
  assert.deepEqual(planPagespeedRuns({ sites, now: 'yesterday' }), { requests: [], skipped: [] });
  assert.deepEqual(planPagespeedRuns({ sites, now: Number.NaN }), { requests: [], skipped: [] });
  assert.deepEqual(planPagespeedRuns({ sites, now: new Date(Number.NaN) }), { requests: [], skipped: [] });
  assert.deepEqual(await runPagespeed(null), { ok: false, reason: 'bad_response' });
});

test('the gap stays between 1s and 1h, requests stop at the cap, and repeats and blank keys are dropped', () => {
  const now = 1_000;
  const tight = planPagespeedRuns({
    sites: [{ siteKey: 'alpha', homeUrl: 'https://harbor-lantern.example.invalid/' }],
    now,
    minGapMs: 1,
  });
  assert.equal(tight.requests[1].at - tight.requests[0].at, 1_000);
  const negative = planPagespeedRuns({
    sites: [{ siteKey: 'alpha', homeUrl: 'https://harbor-lantern.example.invalid/' }],
    now,
    minGapMs: -50,
  });
  assert.equal(negative.requests[1].at - negative.requests[0].at, 1_000);
  const hour = planPagespeedRuns({
    sites: [{ siteKey: 'alpha', homeUrl: 'https://harbor-lantern.example.invalid/' }],
    now,
    minGapMs: 9_999_999,
  });
  assert.equal(hour.requests[1].at - hour.requests[0].at, 3_600_000);
  const atCap = planPagespeedRuns({
    sites: [{ siteKey: 'alpha', homeUrl: 'https://harbor-lantern.example.invalid/' }],
    now,
    minGapMs: 3_600_000,
  });
  assert.equal(atCap.requests[1].at - atCap.requests[0].at, 3_600_000);

  const capped = planPagespeedRuns({
    sites: [
      { siteKey: 'alpha', homeUrl: 'https://harbor-lantern.example.invalid/' },
      { siteKey: 'pier', homeUrl: 'https://north-pier.example.invalid/', moneyPageUrl: 'https://north-pier.example.invalid/visit' },
    ],
    now,
    minGapMs: 1_000,
    maxRequests: 3,
  });
  assert.deepEqual(capped.requests.map((row) => [row.siteKey, row.strategy]), [
    ['alpha', 'mobile'],
    ['alpha', 'desktop'],
    ['pier', 'mobile'],
  ]);

  const many = [];
  for (let i = 0; i < 101; i += 1) many.push({ siteKey: `site-${i}`, homeUrl: `https://s${i}.example.invalid/` });
  const wide = planPagespeedRuns({ sites: many, now });
  assert.equal(wide.requests.length, 200);
  assert.equal(wide.requests[199].siteKey, 'site-99');
  assert.equal(wide.requests[199].strategy, 'desktop');

  const repeated = planPagespeedRuns({
    sites: [
      { siteKey: 'alpha', homeUrl: 'https://harbor-lantern.example.invalid' },
      { siteKey: 'alpha', homeUrl: 'https://north-pier.example.invalid/' },
      { siteKey: 'pier', homeUrl: 'https://harbor-lantern.example.invalid/#top', moneyPageUrl: 'https://north-pier.example.invalid/visit' },
      { siteKey: '   ', homeUrl: 'https://cedar-archive.example.invalid/' },
      { homeUrl: 'https://cedar-archive.example.invalid/about' },
    ],
    now,
    minGapMs: 1_000,
  });
  assert.deepEqual(repeated.requests.map((row) => [row.siteKey, row.url]), [
    ['alpha', 'https://harbor-lantern.example.invalid/'],
    ['alpha', 'https://harbor-lantern.example.invalid/'],
    ['pier', 'https://north-pier.example.invalid/visit'],
    ['pier', 'https://north-pier.example.invalid/visit'],
  ]);
});

test('ip literals, single-label hosts, private suffixes, and other ports are refused', () => {
  const blocked = [
    'https://127.0.0.1/',
    'https://0x7f.1/',
    'https://2130706433/',
    'https://[::1]/',
    'https://localhost/',
    'https://localhost./',
    'https://printer/',
    'https://nas.local/',
    'https://db.internal/',
    'https://app.localhost/',
    'https://office.lan/',
    'https://harbor-lantern.example.invalid:8443/',
    'https://harbor-lantern.example.invalid:80/',
  ];
  for (const url of blocked) {
    assert.throws(
      () => buildPagespeedUrl({ url, strategy: 'mobile' }),
      (err) => err instanceof Error && err.code === 'blocked-host',
      url
    );
  }
  const allowed = buildPagespeedUrl({ url: 'https://harbor-lantern.example.invalid:443/menu', strategy: 'mobile' });
  assert.equal(allowed, buildPagespeedUrl({ url: 'https://harbor-lantern.example.invalid/menu', strategy: 'mobile' }));
  assert.doesNotThrow(() => buildPagespeedUrl({ url: 'https://local-news.example.invalid/', strategy: 'desktop' }));
  assert.doesNotThrow(() => buildPagespeedUrl({ url: 'https://my.lan.example.invalid/', strategy: 'desktop' }));
  const scheduled = planPagespeedRuns({
    sites: [
      { siteKey: 'local', homeUrl: 'https://127.0.0.1/' },
      { siteKey: 'kept', homeUrl: 'https://harbor-lantern.example.invalid/' },
    ],
    now: 0,
    minGapMs: 1_000,
  });
  assert.deepEqual(scheduled.requests.map((row) => row.siteKey), ['kept', 'kept']);
});

test('an empty answer or a non-success status is a refusal, and 403 or 429 is rate limited', async () => {
  const page = { url: 'https://harbor-lantern.example.invalid/', strategy: 'mobile' };
  const empty = await runPagespeed({
    ...page,
    fetchFn: async () => ({ ok: true, status: 200, json: async () => ({}) }),
  });
  assert.deepEqual(empty, { ok: false, reason: 'bad_response' });
  const list = await runPagespeed({
    ...page,
    fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ lighthouseResult: [] }) }),
  });
  assert.deepEqual(list, { ok: false, reason: 'bad_response' });
  const bodyStatus = await runPagespeed({
    ...page,
    fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ status: 500, lighthouseResult: {} }) }),
  });
  assert.deepEqual(bodyStatus, { ok: false, reason: 'bad_response' });
  const quota = await runPagespeed({
    ...page,
    fetchFn: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ error: { code: 429, message: 'slow down' }, lighthouseResult: {} }),
    }),
  });
  assert.deepEqual(quota, { ok: false, reason: 'rate_limited' });
  const forbiddenBody = await runPagespeed({
    ...page,
    fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ error: { code: 403 } }) }),
  });
  assert.deepEqual(forbiddenBody, { ok: false, reason: 'rate_limited' });
  const forbidden = await runPagespeed({
    ...page,
    fetchFn: async () => ({ ok: false, status: 403, json: async () => { throw new Error('unread'); } }),
  });
  assert.deepEqual(forbidden, { ok: false, reason: 'rate_limited' });
  let called = 0;
  const literal = await runPagespeed({
    url: 'https://0x7f.1/',
    strategy: 'mobile',
    fetchFn: () => { called += 1; },
  });
  assert.equal(called, 0);
  assert.deepEqual(literal, { ok: false, reason: 'bad_response' });
});

test('a cut-off body is its own refusal', async () => {
  const fixture = load('mobile.json');
  const cut = await runPagespeed({
    url: 'https://harbor-lantern.example.invalid/',
    strategy: 'mobile',
    fetchFn: async () => ({ ok: true, status: 200, truncated: true, json: async () => fixture }),
  });
  assert.deepEqual(cut, { ok: false, reason: 'truncated' });
});

test('copied text drops the key and any key query value', async () => {
  const key = 'psi-test-key-9f3c';
  const parsed = parsePagespeed({
    lighthouseResult: {
      finalUrl: `https://harbor-lantern.example.invalid/path?key=${key}&item=1`,
      audits: {
        slow: {
          id: `opt-${key}`,
          title: `Shorten ${key} and key=another-secret`,
          details: { type: 'opportunity', overallSavingsMs: 20 },
        },
      },
    },
  }, { key });
  const parsedText = JSON.stringify(parsed);
  assert.equal(parsedText.includes(key), false);
  assert.equal(parsedText.includes('another-secret'), false);
  assert.equal(parsed.finalUrl.includes('item=1'), true);
  const echoed = parsePagespeed({
    id: `https://harbor-lantern.example.invalid/start?key=${key}`,
  });
  assert.equal(String(echoed.finalUrl).includes(key), false);

  const measured = await runPagespeed({
    url: 'https://harbor-lantern.example.invalid/',
    strategy: 'mobile',
    key,
    fetchFn: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        lighthouseResult: {
          finalUrl: `https://harbor-lantern.example.invalid/?x=${key}`,
          categories: { performance: { score: 0.7 } },
          audits: {
            a: { id: 'save-bytes', title: `See ${key}`, details: { type: 'opportunity', overallSavingsMs: 5 } },
          },
        },
      }),
    }),
  });
  assert.equal(measured.ok, true);
  assert.equal(JSON.stringify(measured).includes(key), false);
  assert.equal(measured.result.opportunities[0].title.includes('See'), true);
});

test('a field layout score of 1 stays 1 and each metric names its source', () => {
  const parsed = parsePagespeed({
    loadingExperience: {
      metrics: { CUMULATIVE_LAYOUT_SHIFT_SCORE: { percentile: 1 } },
    },
    lighthouseResult: {
      audits: { 'largest-contentful-paint': { numericValue: 1800 } },
    },
  });
  assert.deepEqual(parsed.metrics.cls, { value: 1, source: 'field' });
  assert.deepEqual(parsed.metrics.lcpMs, { value: 1800, source: 'lab' });
  assert.equal(parsed.metrics.inpMs, null);
  assert.equal(parsed.metrics.tbtMs, null);
});

test('repeated opportunity ids are kept once', () => {
  const parsed = parsePagespeed({
    lighthouseResult: {
      audits: {
        first: { id: 'same-id', title: 'Lower', details: { type: 'opportunity', overallSavingsMs: 40 } },
        second: { id: 'same-id', title: 'Higher', details: { type: 'opportunity', overallSavingsMs: 90 } },
        third: { id: 'other-id', title: 'Other', details: { type: 'opportunity', overallSavingsMs: 10 } },
      },
    },
  });
  assert.deepEqual(parsed.opportunities.map((row) => [row.id, row.savingsMs, row.title]), [
    ['same-id', 90, 'Higher'],
    ['other-id', 10, 'Other'],
  ]);
});

test('a timeout is clamped to a timer range and a zero, negative or non-number falls back to the default', async () => {
  const warnings = [];
  const onWarning = (w) => warnings.push(w.name);
  process.on('warning', onWarning);
  const seenTimeouts = [];
  const run = async (timeoutMs) => {
    await runPagespeed({
      url: 'https://harbor-lantern.example.invalid/',
      strategy: 'mobile',
      timeoutMs,
      fetchFn: async (_url, init) => {
        seenTimeouts.push(init.timeoutMs);
        return { ok: true, status: 200, json: async () => ({ lighthouseResult: { categories: {} } }) };
      },
    });
  };
  for (const value of [1e12, Infinity, 0, -5, NaN, 'abc', 0.2]) await run(value);
  await new Promise((resolve) => setTimeout(resolve, 20));
  process.off('warning', onWarning);
  assert.deepEqual(seenTimeouts, [2147483647, 60_000, 60_000, 60_000, 60_000, 60_000, 1]);
  assert.deepEqual(warnings.filter((name) => name === 'TimeoutOverflowWarning'), []);
});

test('a lighthouse result with neither categories nor audits as objects is a bad response', async () => {
  const body = (lighthouseResult) => async () => ({ ok: true, status: 200, json: async () => ({ lighthouseResult }) });
  for (const lighthouseResult of [{}, { categories: [], audits: 'x' }, { categories: null }]) {
    const out = await runPagespeed({ url: 'https://harbor-lantern.example.invalid/', strategy: 'mobile', fetchFn: body(lighthouseResult) });
    assert.deepEqual(out, { ok: false, reason: 'bad_response' });
  }
  const ok = await runPagespeed({
    url: 'https://harbor-lantern.example.invalid/',
    strategy: 'mobile',
    fetchFn: body({ categories: { performance: { score: 0.5 } } }),
  });
  assert.equal(ok.ok, true);
  const labOnly = await runPagespeed({
    url: 'https://harbor-lantern.example.invalid/',
    strategy: 'mobile',
    fetchFn: body({ audits: { 'largest-contentful-paint': { numericValue: 1800 } } }),
  });
  assert.equal(labOnly.ok, true);
});

test('a lighthouse result with no numeric performance score and no usable audit metric is a bad response', async () => {
  const body = (lighthouseResult) => async () => ({ ok: true, status: 200, json: async () => ({ lighthouseResult }) });
  const empties = [
    { categories: {} },
    { audits: {} },
    { categories: {}, audits: {} },
    { categories: { performance: {} } },
    { categories: { performance: { score: null } }, audits: {} },
    { categories: { performance: { score: 'high' } }, audits: { 'largest-contentful-paint': {} } },
  ];
  for (const lighthouseResult of empties) {
    const out = await runPagespeed({ url: 'https://harbor-lantern.example.invalid/', strategy: 'mobile', fetchFn: body(lighthouseResult) });
    assert.deepEqual(out, { ok: false, reason: 'bad_response' }, JSON.stringify(lighthouseResult));
  }
});

test('a timeout or request cap that cannot be read never throws', async () => {
  const page = { url: 'https://harbor-lantern.example.invalid/', strategy: 'mobile' };
  const seen = [];
  const fetchFn = async (_url, init) => {
    seen.push(init.timeoutMs);
    return { ok: true, status: 200, json: async () => ({ lighthouseResult: { categories: { performance: { score: 1 } } } }) };
  };
  const hostile = [Symbol('t'), { valueOf() { throw new Error('boom'); } }, { toString() { throw new Error('boom'); } }, true, false];
  for (const timeoutMs of hostile) {
    const out = await runPagespeed({ ...page, timeoutMs, fetchFn });
    assert.equal(out.ok, true);
  }
  assert.deepEqual(seen, [60_000, 60_000, 60_000, 60_000, 60_000]);
  const sites = [{ siteKey: 'a', homeUrl: 'https://harbor-lantern.example.invalid/' }];
  for (const maxRequests of [Symbol('m'), { valueOf() { throw new Error('boom'); } }, NaN, 'abc']) {
    const plan = planPagespeedRuns({ sites, now: 0, maxRequests });
    assert.equal(plan.requests.length, 2);
  }
  for (const maxRequests of [-Infinity, -1, -0.5, '-3']) {
    assert.deepEqual(planPagespeedRuns({ sites, now: 0, maxRequests }).requests, []);
  }
});

test('a numeric site id is kept as text and a negative request cap plans nothing', () => {
  const sites = [{ id: 5, homeUrl: 'https://harbor-lantern.example.invalid/' }];
  const plan = planPagespeedRuns({ sites, now: 0 });
  assert.deepEqual(plan.requests.map((row) => row.siteKey), ['5', '5']);
  assert.deepEqual(planPagespeedRuns({ sites, now: 0, maxRequests: -1 }).requests, []);
  assert.deepEqual(planPagespeedRuns({ sites, now: 0, maxRequests: 0 }).requests, []);
});

test('a gap that cannot be read falls back to the default and never throws', () => {
  const sites = [{ siteKey: 'alpha', homeUrl: 'https://harbor-lantern.example.invalid/' }];
  for (const minGapMs of [Symbol('gap'), { valueOf() { throw new Error('boom'); } }]) {
    const plan = planPagespeedRuns({ sites, now: 0, minGapMs });
    assert.equal(plan.requests.length, 2);
  }
});
