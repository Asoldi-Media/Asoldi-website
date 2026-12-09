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
    metrics: { lcpMs: 3820.7, cls: 0.042, inpMs: 186, fcpMs: 2410.4, tbtMs: 210, ttfbMs: 180.2 },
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
  assert.deepEqual(parsed.metrics, { lcpMs: 2010, cls: 0.01, inpMs: 120, fcpMs: 1400, tbtMs: 40, ttfbMs: 90 });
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
  assert.equal(fieldOnly.metrics.inpMs, 240);
  assert.equal(fieldOnly.metrics.lcpMs, 2600);
  assert.equal(fieldOnly.metrics.cls, 0.08);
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
  assert.equal(decimalCls.metrics.cls, 0.08);
  assert.equal(parsePagespeed({
    loadingExperience: { metrics: { CUMULATIVE_LAYOUT_SHIFT_SCORE: { percentile: 8 } } },
  }).metrics.cls, 0.08);
  const labWins = parsePagespeed({
    lighthouseResult: { audits: { 'largest-contentful-paint': { numericValue: 3820.7 } } },
    loadingExperience: { metrics: { LARGEST_CONTENTFUL_PAINT_MS: { percentile: 2600 } } },
  });
  assert.equal(labWins.metrics.lcpMs, 3820.7);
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
      seen = { url, method: init.method, timeoutMs: init.timeoutMs, signal: init.signal };
      return { ok: true, status: 200, json: async () => fixture };
    },
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.reason, undefined);
  assert.deepEqual(ok.result, parsePagespeed(fixture));
  assert.equal(seen.url, buildPagespeedUrl({ url: 'https://harbor-lantern.example.invalid/', strategy: 'mobile', key: 'test-key' }));
  assert.equal(seen.method, 'GET');
  assert.equal(seen.timeoutMs, 10_000);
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
