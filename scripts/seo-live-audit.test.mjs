// Monthly live-site audit. Fake fetch only; hosts are invented and end in example.invalid.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'hub-live-audit-'));
process.env.APP_DATA_DIR = dataDir;
after(() => rmSync(dataDir, { recursive: true, force: true }));

const {
  OVERSIZED_BYTES,
  auditLiveSite,
  brokenLinkFinding,
  canonicalMismatchFinding,
  duplicateFindings,
  missingH1Finding,
  noindexFinding,
  oversizedFinding,
  proposalsForFindings,
  robotsNoSitemapFinding,
  runLiveAuditForSites,
  sitemapUrlNot200Finding,
} = await import('../lib/seo-ops/live-audit.js');
const { safeFetch } = await import('../lib/seo-ops/safe-fetch.js');
const { createSeoOpsStore } = await import('../lib/seo-ops/store.js');

const HOST = 'harbor.example.invalid';
const ORIGIN = `https://${HOST}`;
const NOW = new Date('2026-12-08T12:00:00.000Z');
const LIVE_ON = { seo: { liveAudit: { enabled: true } } };
const noop = async () => {};

function doc({ status = 200, type = 'text/html; charset=utf-8', body = '', headers = {}, bytes } = {}) {
  const text = String(body);
  return {
    status,
    headers: { 'content-type': type, ...headers },
    body: text,
    bytes: bytes == null ? Buffer.byteLength(text) : bytes,
    truncated: false,
    text: () => text,
  };
}

function htmlPage({ title, description, canonical, h1 = true, robots = '', extra = '' }) {
  return doc({
    body: `<!doctype html><html><head><title>${title}</title>`
      + `<meta name="description" content="${description}">`
      + `<link rel="canonical" href="${canonical}">${robots}</head><body>`
      + `${h1 ? `<h1>${title}</h1>` : '<p>No heading</p>'}${extra}</body></html>`,
  });
}

function robotsTxt(origin = ORIGIN) {
  return doc({ type: 'text/plain', body: `User-agent: *\nDisallow:\n\nSitemap: ${origin}/sitemap.xml\n` });
}

function sitemapXml(locs) {
  const body = `<?xml version="1.0"?><urlset>${locs.map((loc) => `<url><loc>${loc}</loc></url>`).join('')}</urlset>`;
  return doc({ type: 'application/xml', body });
}

function entitled(over = {}) {
  return {
    site_key: 'harbor-tools',
    domain: HOST,
    websitePlan: 'tier-2-seo',
    name: 'Harbor Tools',
    ...over,
  };
}

function routesFetch(routes) {
  const requested = [];
  const options = [];
  const fetchImpl = async (url, opts) => {
    requested.push(String(url));
    options.push(opts);
    const path = new URL(url).pathname;
    return routes[path] || doc({ status: 404, type: 'text/plain', body: 'missing' });
  };
  return { fetchImpl, requested, options };
}

test('finding helpers cover each code', () => {
  const url = `${ORIGIN}/page`;
  assert.equal(brokenLinkFinding({ url, status: 200 }), null);
  assert.equal(brokenLinkFinding({ url, status: 399 }), null);
  assert.equal(brokenLinkFinding({ url, status: 404 }).code, 'broken-link');
  assert.equal(brokenLinkFinding({ url, status: 500 }).severity, 'error');

  assert.equal(sitemapUrlNot200Finding({ url, status: 200 }), null);
  assert.equal(sitemapUrlNot200Finding({ url, status: 503 }).code, 'sitemap-url-not-200');

  assert.equal(noindexFinding({ url, noindex: false, inSitemap: true, isHome: true }), null);
  assert.equal(noindexFinding({ url, noindex: true, inSitemap: false, isHome: false }), null);
  assert.equal(noindexFinding({ url, noindex: true, inSitemap: true, isHome: false }).code, 'sitemap-url-noindex');
  assert.equal(noindexFinding({ url, noindex: true, inSitemap: false, isHome: true }).code, 'accidental-noindex');
  assert.equal(noindexFinding({ url, noindex: true, inSitemap: true, isHome: true }).code, 'accidental-noindex');

  assert.equal(canonicalMismatchFinding({
    pageUrl: `${ORIGIN}/a`, canonicalHref: `${ORIGIN}/a`, finalUrl: `${ORIGIN}/a`,
  }), null);
  assert.equal(canonicalMismatchFinding({
    pageUrl: `${ORIGIN}/old`, canonicalHref: `${ORIGIN}/new`, finalUrl: `${ORIGIN}/new`,
  }), null, 'a redirect that lands on the canonical is not a mismatch');
  assert.equal(canonicalMismatchFinding({
    pageUrl: `${ORIGIN}/a`, canonicalHref: 'https://other.example.invalid/a', finalUrl: `${ORIGIN}/a`,
  }).code, 'canonical-mismatch');
  assert.equal(canonicalMismatchFinding({
    pageUrl: `${ORIGIN}/a`, canonicalHref: `${ORIGIN}/b`, finalUrl: `${ORIGIN}/a`,
  }).code, 'canonical-mismatch');

  const dupes = duplicateFindings([
    { url: `${ORIGIN}/`, title: 'Harbor Tools', description: 'One' },
    { url: `${ORIGIN}/b`, title: '  harbor tools ', description: 'Two' },
  ], 'title', 'duplicate-title');
  assert.equal(dupes.length, 1);
  assert.equal(dupes[0].code, 'duplicate-title');
  assert.equal(dupes[0].url, `${ORIGIN}/b`);
  const descriptions = duplicateFindings([
    { url: `${ORIGIN}/`, description: 'Same words' },
    { url: `${ORIGIN}/b`, description: 'same words' },
  ], 'description', 'duplicate-description');
  assert.equal(descriptions.length, 1);
  assert.equal(descriptions[0].code, 'duplicate-description');

  assert.equal(missingH1Finding({ url, html: '<h1>Hi</h1>', status: 200 }), null);
  assert.equal(missingH1Finding({ url, html: '<p>Hi</p>', status: 200 }).code, 'missing-h1');
  assert.equal(missingH1Finding({ url, html: '<p>Hi</p>', status: 404 }), null);

  assert.equal(oversizedFinding({ url, bytes: OVERSIZED_BYTES }), null);
  assert.equal(oversizedFinding({ url, bytes: OVERSIZED_BYTES + 1 }).code, 'oversized-page');

  assert.equal(robotsNoSitemapFinding({ url: `${ORIGIN}/robots.txt`, status: 200, text: `Sitemap: ${ORIGIN}/sitemap.xml\n` }), null);
  assert.equal(robotsNoSitemapFinding({ url: `${ORIGIN}/robots.txt`, status: 200, text: 'User-agent: *\nDisallow: /\n' }).code, 'robots-no-sitemap-line');
});

test('proposals are one seo-fix per code and url, and skip broken or oversized pages', () => {
  const findings = [
    { code: 'broken-link', url: `${ORIGIN}/missing`, detail: 'HTTP 404' },
    { code: 'oversized-page', url: `${ORIGIN}/big`, detail: 'too big' },
    { code: 'sitemap-url-not-200', url: `${ORIGIN}/gone`, detail: 'HTTP 500' },
    { code: 'robots-no-sitemap-line', url: `${ORIGIN}/robots.txt`, detail: 'none' },
    { code: 'duplicate-title', url: `${ORIGIN}/about`, detail: 'Same title' },
    { code: 'duplicate-title', url: `${ORIGIN}/about`, detail: 'Same title again' },
  ];
  for (let i = 0; i < 25; i += 1) {
    findings.push({ code: 'missing-h1', url: `${ORIGIN}/p${i}`, detail: 'Page has no h1.' });
  }
  const proposals = proposalsForFindings(findings);
  assert.equal(proposals.length, 20);
  assert.equal(proposals.filter((row) => row.code === 'duplicate-title').length, 1);
  assert.ok(proposals.every((row) => row.kind === 'seo-fix' && row.code !== 'broken-link' && row.code !== 'oversized-page'));
});

test('stored finding text is capped and treated as data', () => {
  const nasty = `${ORIGIN}/<<<${'a'.repeat(400)}>>>`;
  const finding = brokenLinkFinding({ url: nasty, status: 404 });
  assert.equal(finding.url.length, 300);
  assert.equal(finding.detail.length <= 300, true);
  assert.equal(finding.url.includes('<<<'), false);
  assert.equal(finding.detail.includes('<<<'), false);
});

test('acceptance fixture: one broken link, one noindexed sitemap page, one repeated title', async () => {
  const gaps = [];
  const { fetchImpl, requested, options } = routesFetch({
    '/robots.txt': robotsTxt(),
    '/sitemap.xml': sitemapXml([`${ORIGIN}/`, `${ORIGIN}/about`, `${ORIGIN}/hidden`]),
    '/': htmlPage({
      title: 'Harbor Tools',
      description: 'Harbor tools for the workshop.',
      canonical: `${ORIGIN}/`,
      extra: '<a href="/about">About</a><a href="/missing">Missing</a>'
        + '<a href="https://other.example.invalid/out">Out</a>'
        + '<script>var gone = "/secret-from-script";</script>',
    }),
    '/about': htmlPage({
      title: 'Harbor Tools',
      description: 'About the harbor shop.',
      canonical: `${ORIGIN}/about`,
    }),
    '/hidden': htmlPage({
      title: 'Quiet page',
      description: 'A quiet page that should not be indexed.',
      canonical: `${ORIGIN}/hidden`,
      robots: '<meta name="robots" content="noindex, nofollow">',
    }),
  });
  const result = await auditLiveSite({
    site: entitled(),
    siteKey: 'harbor-tools',
    fetchImpl,
    now: NOW,
    sleep: async (ms) => gaps.push(ms),
  });
  assert.equal(result.ok, true);
  assert.equal(result.cost, 0);
  assert.equal(result.siteKey, 'harbor-tools');
  assert.deepEqual(result.findings.map((row) => row.code).sort(), ['broken-link', 'duplicate-title', 'sitemap-url-noindex']);
  assert.equal(result.proposals.length, 2);
  assert.deepEqual(result.proposals.map((row) => row.code).sort(), ['duplicate-title', 'sitemap-url-noindex']);
  assert.ok(result.proposals.every((row) => row.kind === 'seo-fix'));
  assert.ok(requested.every((url) => new URL(url).hostname === HOST));
  assert.equal(requested.some((url) => url.includes('secret-from-script')), false);
  assert.equal(requested.some((url) => url.includes('other.example.invalid')), false);
  assert.ok(options.every((opts) => opts.respectRobots === true && opts.maxRedirects === 5));
  assert.equal(gaps.length, requested.length - 1);
  assert.ok(gaps.every((ms) => ms === 1000));
  assert.ok(result.findings.every((row) => row.detail.length <= 300 && row.url.length <= 300));
});

test('home noindex, canonical mismatch, missing h1, oversized page, robots and sitemap status', async () => {
  const homeNoindex = routesFetch({
    '/robots.txt': robotsTxt(),
    '/sitemap.xml': sitemapXml([]),
    '/': doc({
      headers: { 'x-robots-tag': 'noindex' },
      body: `<!doctype html><html><head><title>Home</title><meta name="description" content="Home page.">`
        + `<link rel="canonical" href="${ORIGIN}/"></head><body><h1>Home</h1></body></html>`,
    }),
  });
  const noindex = await auditLiveSite({
    site: entitled(), siteKey: 'harbor-tools', fetchImpl: homeNoindex.fetchImpl, now: NOW, sleep: noop,
  });
  assert.ok(noindex.findings.some((row) => row.code === 'accidental-noindex'));

  const mismatched = routesFetch({
    '/robots.txt': robotsTxt(),
    '/sitemap.xml': sitemapXml([]),
    '/': htmlPage({ title: 'Home', description: 'Home page.', canonical: 'https://other.example.invalid/' }),
  });
  const canonical = await auditLiveSite({
    site: entitled(), siteKey: 'harbor-tools', fetchImpl: mismatched.fetchImpl, now: NOW, sleep: noop,
  });
  assert.ok(canonical.findings.some((row) => row.code === 'canonical-mismatch'));

  const headless = routesFetch({
    '/robots.txt': robotsTxt(),
    '/sitemap.xml': sitemapXml([`${ORIGIN}/plain`]),
    '/': htmlPage({ title: 'Home', description: 'Home page.', canonical: `${ORIGIN}/` }),
    '/plain': htmlPage({ title: 'Plain', description: 'A plain page.', canonical: `${ORIGIN}/plain`, h1: false }),
  });
  const missing = await auditLiveSite({
    site: entitled(), siteKey: 'harbor-tools', fetchImpl: headless.fetchImpl, now: NOW, sleep: noop,
  });
  assert.ok(missing.findings.some((row) => row.code === 'missing-h1' && row.url.endsWith('/plain')));

  const heavy = routesFetch({
    '/robots.txt': robotsTxt(),
    '/sitemap.xml': sitemapXml([]),
    '/': htmlPage({ title: 'Home', description: 'Home page.', canonical: `${ORIGIN}/` }),
  });
  const realFetch = heavy.fetchImpl;
  const oversized = await auditLiveSite({
    site: entitled(),
    siteKey: 'harbor-tools',
    now: NOW,
    sleep: noop,
    fetchImpl: async (url, opts) => {
      const res = await realFetch(url, opts);
      if (new URL(url).pathname === '/') return { ...res, bytes: OVERSIZED_BYTES + 8 };
      return res;
    },
  });
  assert.ok(oversized.findings.some((row) => row.code === 'oversized-page'));
  assert.equal(oversized.proposals.some((row) => row.code === 'oversized-page'), false);

  const noLine = routesFetch({
    '/robots.txt': doc({ type: 'text/plain', body: 'User-agent: *\nDisallow:\n' }),
    '/sitemap.xml': sitemapXml([]),
    '/': htmlPage({ title: 'Home', description: 'Home page.', canonical: `${ORIGIN}/` }),
  });
  const robots = await auditLiveSite({
    site: entitled(), siteKey: 'harbor-tools', fetchImpl: noLine.fetchImpl, now: NOW, sleep: noop,
  });
  assert.ok(robots.findings.some((row) => row.code === 'robots-no-sitemap-line'));

  const brokenSitemap = routesFetch({
    '/robots.txt': robotsTxt(),
    '/sitemap.xml': sitemapXml([`${ORIGIN}/gone`]),
    '/': htmlPage({ title: 'Home', description: 'Home page.', canonical: `${ORIGIN}/` }),
    '/gone': doc({ status: 500, type: 'text/plain', body: 'down' }),
  });
  const listed = await auditLiveSite({
    site: entitled(), siteKey: 'harbor-tools', fetchImpl: brokenSitemap.fetchImpl, now: NOW, sleep: noop,
  });
  assert.ok(listed.findings.some((row) => row.code === 'sitemap-url-not-200'));
  assert.equal(listed.findings.some((row) => row.code === 'broken-link'), false);

  const repeated = routesFetch({
    '/robots.txt': robotsTxt(),
    '/sitemap.xml': sitemapXml([`${ORIGIN}/about`]),
    '/': htmlPage({ title: 'Home', description: 'Shared sentence.', canonical: `${ORIGIN}/`, extra: '<a href="/about">About</a>' }),
    '/about': htmlPage({ title: 'About', description: 'Shared sentence.', canonical: `${ORIGIN}/about` }),
  });
  const description = await auditLiveSite({
    site: entitled(), siteKey: 'harbor-tools', fetchImpl: repeated.fetchImpl, now: NOW, sleep: noop,
  });
  assert.ok(description.findings.some((row) => row.code === 'duplicate-description'));
  assert.ok(description.proposals.some((row) => row.code === 'duplicate-description'));
});

test('a private address and a redirect to one are refused by safeFetch', async () => {
  let calls = 0;
  const direct = await auditLiveSite({
    site: { domain: '10.0.0.5', websitePlan: 'tier-2-seo' },
    siteKey: 'priv',
    fetchImpl: async () => { calls += 1; return doc({ body: 'no' }); },
    sleep: noop,
  });
  assert.equal(calls, 0);
  assert.equal(direct.ok, false);
  assert.equal(direct.error, 'private-address');
  assert.equal(direct.cost, 0);

  const redirected = await auditLiveSite({
    site: { domain: 'relay.example.invalid' },
    siteKey: 'relay',
    sleep: noop,
    fetchImpl: async (url, opts) => {
      const host = new URL(url).hostname;
      if (host === '10.2.0.5') return safeFetch(url, { ...opts, timeoutMs: 2000, maxRedirects: 0, respectRobots: false });
      return doc({ status: 302, type: 'text/plain', body: '', headers: { location: 'http://10.2.0.5/admin' } });
    },
  });
  assert.equal(redirected.ok, false);
  assert.equal(redirected.error, 'private-address');

  const resolved = await auditLiveSite({
    site: { domain: 'hidden.example.invalid' },
    siteKey: 'hidden',
    sleep: noop,
    fetchImpl: (url, opts) => safeFetch(url, {
      ...opts,
      timeoutMs: 2000,
      lookup: async () => [{ address: '10.9.8.7', family: 4 }],
    }),
  });
  assert.equal(resolved.ok, false);
  assert.equal(resolved.error, 'private-address');
});

test('maxUrls caps distinct fetches', async () => {
  const links = Array.from({ length: 10 }, (_, i) => `<a href="/p${i}">P${i}</a>`).join('');
  const { fetchImpl, requested } = routesFetch({
    '/robots.txt': robotsTxt(),
    '/sitemap.xml': sitemapXml([]),
    '/': htmlPage({ title: 'Home', description: 'Home page.', canonical: `${ORIGIN}/`, extra: links }),
  });
  const result = await auditLiveSite({
    site: entitled(), siteKey: 'harbor-tools', fetchImpl, now: NOW, sleep: noop, maxUrls: 4,
  });
  assert.equal(requested.length, 4);
  assert.equal(result.urlsChecked, 4);
});

test('safe mode makes no fetch', async () => {
  let calls = 0;
  const out = await runLiveAuditForSites({
    sites: [entitled()],
    safeMode: true,
    now: NOW,
    sleep: noop,
    fetchImpl: async () => { calls += 1; return doc({ body: 'no' }); },
  });
  assert.deepEqual(out, { skipped: 'safe-mode' });
  assert.equal(calls, 0);
});

test('an explicit off or shadow switch makes no fetch', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return doc({ body: 'no' }); };
  const off = await runLiveAuditForSites({
    sites: [entitled()], settings: { seo: { liveAudit: { enabled: false } } }, safeMode: false, fetchImpl, now: NOW, sleep: noop,
  });
  const shadow = await runLiveAuditForSites({
    sites: [entitled()], settings: { seo: { liveAudit: { enabled: true, mode: 'shadow' } } }, safeMode: false, fetchImpl, now: NOW, sleep: noop,
  });
  assert.equal(off.skipped, 'off');
  assert.equal(shadow.skipped, 'shadow');
  assert.equal(calls, 0);
});

test('cancelled and unlicensed sites are skipped', async () => {
  const calls = [];
  const out = await runLiveAuditForSites({
    sites: [
      entitled({ site_key: 'old-shop', domain: 'old.example.invalid', deliveryPhase: 'cancelled' }),
      entitled({ site_key: 'basic-shop', domain: 'basic.example.invalid', websitePlan: 'tier-1-standard' }),
      entitled({ site_key: 'ended-shop', domain: 'ended.example.invalid', hubServicesActive: false }),
      entitled({ site_key: 'plain-shop', domain: 'plain.example.invalid', licensed: false }),
    ],
    settings: LIVE_ON,
    safeMode: false,
    now: NOW,
    sleep: noop,
    fetchImpl: async (url) => { calls.push(String(url)); return doc({ body: 'no' }); },
  });
  assert.equal(calls.length, 0);
  assert.deepEqual(out.results.map((row) => row.skipped), ['cancelled', 'unlicensed', 'cancelled', 'unlicensed']);
});

test('an audit already done this month is not repeated, and a later month is', async () => {
  const store = createSeoOpsStore();
  const site = entitled({ site_key: 'month-shop', domain: 'month.example.invalid' });
  await store.updateSite(site.site_key, (doc) => {
    doc.liveAudit = {
      checkedAt: '2026-12-02T00:00:00.000Z',
      findings: [],
      proposals: [],
      history: [{ checkedAt: '2026-12-02T00:00:00.000Z', findings: [], proposals: [] }],
    };
  });
  let calls = 0;
  const origin = 'https://month.example.invalid';
  const fetchImpl = async (url) => {
    calls += 1;
    const path = new URL(url).pathname;
    if (path === '/robots.txt') return robotsTxt(origin);
    if (path === '/sitemap.xml') return sitemapXml([]);
    return htmlPage({ title: 'Month', description: 'Month page.', canonical: `${origin}/` });
  };
  const again = await runLiveAuditForSites({
    sites: [site], store, fetchImpl, now: NOW, safeMode: false, sleep: noop, settings: LIVE_ON,
  });
  assert.equal(calls, 0);
  assert.equal(again.results[0].skipped, 'already-audited');

  const next = await runLiveAuditForSites({
    sites: [site], store, fetchImpl, now: new Date('2027-01-03T00:00:00.000Z'), safeMode: false, sleep: noop, settings: LIVE_ON,
  });
  assert.equal(next.results[0].ok, true);
  assert.ok(calls > 0);
  const saved = store.readSite(site.site_key);
  assert.equal(saved.liveAudit.checkedAt, '2027-01-03T00:00:00.000Z');
});

test('one failing site does not stop the others', async () => {
  const store = createSeoOpsStore();
  const bad = entitled({ site_key: 'bad-shop', domain: 'bad.example.invalid' });
  const good = entitled({ site_key: 'good-shop', domain: 'good.example.invalid' });
  const out = await runLiveAuditForSites({
    sites: [bad, good],
    store,
    now: NOW,
    safeMode: false,
    sleep: noop,
    settings: LIVE_ON,
    fetchImpl: async (url) => {
      const host = new URL(url).hostname;
      if (host === 'bad.example.invalid') {
        const error = new Error('down');
        error.code = 'network';
        throw error;
      }
      const origin = `https://${host}`;
      const path = new URL(url).pathname;
      if (path === '/robots.txt') return robotsTxt(origin);
      if (path === '/sitemap.xml') return sitemapXml([]);
      return htmlPage({ title: 'Good', description: 'Good page.', canonical: `${origin}/` });
    },
  });
  assert.equal(out.results[0].ok, false);
  assert.equal(out.results[0].error, 'network');
  assert.equal(out.results[1].ok, true);
  assert.equal(out.results[1].cost, 0);
  assert.equal(store.readSite('good-shop').liveAudit.checkedAt, NOW.toISOString());
  assert.equal(store.readSite('bad-shop').liveAudit, null);
});

test('only the last 3 audits are kept', async () => {
  const store = createSeoOpsStore();
  const site = entitled({ site_key: 'history-shop', domain: 'history.example.invalid' });
  const origin = 'https://history.example.invalid';
  const fetchImpl = async (url) => {
    const path = new URL(url).pathname;
    if (path === '/robots.txt') return robotsTxt(origin);
    if (path === '/sitemap.xml') return sitemapXml([]);
    return htmlPage({ title: 'History', description: 'History page.', canonical: `${origin}/` });
  };
  for (const month of ['2026-01-15', '2026-02-15', '2026-03-15', '2026-04-15']) {
    const run = await runLiveAuditForSites({
      sites: [site], store, fetchImpl, now: new Date(`${month}T00:00:00.000Z`), safeMode: false, sleep: noop, settings: LIVE_ON,
    });
    assert.equal(run.results[0].ok, true, month);
  }
  const saved = store.readSite(site.site_key);
  assert.equal(saved.liveAudit.checkedAt, '2026-04-15T00:00:00.000Z');
  assert.equal(saved.liveAudit.history.length, 2);
  assert.deepEqual(saved.liveAudit.history.map((row) => row.checkedAt.slice(0, 7)), ['2026-02', '2026-03']);
  assert.equal(saved.liveAudit.history.some((row) => row.checkedAt === saved.liveAudit.checkedAt), false);
  assert.deepEqual(
    [saved.liveAudit.checkedAt.slice(0, 7), ...saved.liveAudit.history.map((row) => row.checkedAt.slice(0, 7))].sort(),
    ['2026-02', '2026-03', '2026-04'],
  );
});

test('a run fetches at most 40 sites', async () => {
  const hosts = [];
  const sites = Array.from({ length: 41 }, (_, i) => entitled({
    site_key: `shop-${i}`,
    domain: `shop${i}.example.invalid`,
  }));
  const out = await runLiveAuditForSites({
    sites,
    now: NOW,
    safeMode: false,
    sleep: noop,
    settings: LIVE_ON,
    fetchImpl: async (url) => {
      const host = new URL(url).hostname;
      if (!hosts.includes(host)) hosts.push(host);
      const origin = `https://${host}`;
      const path = new URL(url).pathname;
      if (path === '/robots.txt') return robotsTxt(origin);
      if (path === '/sitemap.xml') return sitemapXml([]);
      return htmlPage({ title: 'Shop', description: 'Shop page.', canonical: `${origin}/` });
    },
  });
  assert.equal(hosts.length, 40);
  assert.equal(hosts.includes('shop40.example.invalid'), false);
  assert.equal(out.results.at(-1).error, 'cap');
  assert.equal(out.results.filter((row) => row.ok === true).length, 40);
});

test('no live-audit settings, and a paused switch, skip the run', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return doc({ body: 'no' }); };
  const cases = [
    undefined,
    {},
    { seo: {} },
    { seo: { liveAudit: { paused: true, enabled: true } } },
  ];
  for (const settings of cases) {
    const out = await runLiveAuditForSites({
      sites: [entitled()], settings, safeMode: false, fetchImpl, now: NOW, sleep: noop,
    });
    assert.equal(out.skipped, 'off');
  }
  assert.equal(calls, 0);
});

test('a numeric now, a Date and an ISO string share one month, and a blank month is not already audited', async () => {
  const store = createSeoOpsStore();
  const site = entitled({ site_key: 'clock-shop', domain: 'clock.example.invalid' });
  const origin = 'https://clock.example.invalid';
  const stamp = Date.parse('2026-06-15T00:00:00.000Z');
  let calls = 0;
  const fetchImpl = async (url) => {
    calls += 1;
    const path = new URL(url).pathname;
    if (path === '/robots.txt') return robotsTxt(origin);
    if (path === '/sitemap.xml') return sitemapXml([]);
    return htmlPage({ title: 'Clock', description: 'Clock page.', canonical: `${origin}/` });
  };
  await store.updateSite(site.site_key, (row) => {
    row.liveAudit = { checkedAt: 'not-a-date', findings: [], proposals: [], history: [] };
  });
  const first = await runLiveAuditForSites({
    sites: [site], store, fetchImpl, now: stamp, safeMode: false, sleep: noop, settings: LIVE_ON,
  });
  assert.equal(first.results[0].ok, true);
  assert.equal(first.results[0].skipped, undefined);
  assert.equal(store.readSite(site.site_key).liveAudit.checkedAt, new Date(stamp).toISOString());

  calls = 0;
  const sameNumber = await runLiveAuditForSites({
    sites: [site], store, fetchImpl, now: stamp, safeMode: false, sleep: noop, settings: LIVE_ON,
  });
  const sameDate = await runLiveAuditForSites({
    sites: [site], store, fetchImpl, now: new Date(stamp), safeMode: false, sleep: noop, settings: LIVE_ON,
  });
  const sameIso = await runLiveAuditForSites({
    sites: [site], store, fetchImpl, now: '2026-06-15T00:00:00.000Z', safeMode: false, sleep: noop, settings: LIVE_ON,
  });
  assert.equal(sameNumber.results[0].skipped, 'already-audited');
  assert.equal(sameDate.results[0].skipped, 'already-audited');
  assert.equal(sameIso.results[0].skipped, 'already-audited');
  assert.equal(calls, 0);

  const later = await runLiveAuditForSites({
    sites: [site], store, fetchImpl, now: '2026-07-01T00:00:00.000Z', safeMode: false, sleep: noop, settings: LIVE_ON,
  });
  assert.equal(later.results[0].ok, true);
  assert.ok(calls > 0);
});

test('an unparsable now is the real clock, so the same month is not audited again', async () => {
  const store = createSeoOpsStore();
  const site = entitled({ site_key: 'bad-clock', domain: 'badclock.example.invalid' });
  const origin = 'https://badclock.example.invalid';
  let calls = 0;
  const fetchImpl = async (url) => {
    calls += 1;
    const path = new URL(url).pathname;
    if (path === '/robots.txt') return robotsTxt(origin);
    if (path === '/sitemap.xml') return sitemapXml([]);
    return htmlPage({ title: 'Clock', description: 'Clock page.', canonical: `${origin}/` });
  };
  const first = await runLiveAuditForSites({
    sites: [site], store, fetchImpl, now: 'not-a-clock', safeMode: false, sleep: noop, settings: LIVE_ON,
  });
  assert.equal(first.results[0].ok, true);
  const checkedAt = store.readSite(site.site_key).liveAudit.checkedAt;
  assert.ok(Math.abs(Date.parse(checkedAt) - Date.now()) < 60_000, checkedAt);

  calls = 0;
  const second = await runLiveAuditForSites({
    sites: [site], store, fetchImpl, now: 'still-not-a-clock', safeMode: false, sleep: noop, settings: LIVE_ON,
  });
  assert.equal(second.results[0].skipped, 'already-audited');
  assert.equal(calls, 0);
});

test('an off-host final URL after the first request is a finding-free skip', async () => {
  const options = [];
  const result = await auditLiveSite({
    site: entitled(),
    siteKey: 'harbor-tools',
    now: NOW,
    sleep: noop,
    fetchImpl: async (url, opts) => {
      options.push(opts);
      const path = new URL(url).pathname;
      if (path === '/robots.txt') return robotsTxt();
      return {
        ...htmlPage({
          title: 'Foreign shop',
          description: 'A page on another host.',
          canonical: 'https://elsewhere.example.invalid/',
        }),
        url: 'https://elsewhere.example.invalid/landed',
      };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.findings, []);
  assert.ok(options.every((opts) => opts.maxRedirects === 5));
});

test('an off-host redirect on a later url keeps the other findings', async () => {
  const result = await auditLiveSite({
    site: entitled(),
    siteKey: 'harbor-tools',
    now: NOW,
    sleep: noop,
    fetchImpl: async (url) => {
      const path = new URL(url).pathname;
      if (path === '/robots.txt') return robotsTxt();
      if (path === '/sitemap.xml') return sitemapXml([`${ORIGIN}/about`]);
      if (path === '/') {
        return htmlPage({
          title: 'Harbor Tools',
          description: 'Home page.',
          canonical: `${ORIGIN}/`,
          h1: false,
          extra: '<a href="/book">Book</a>',
        });
      }
      if (path === '/about') {
        return htmlPage({
          title: 'About the shop',
          description: 'About page.',
          canonical: `${ORIGIN}/about`,
          robots: '<meta name="robots" content="noindex">',
        });
      }
      if (path === '/book') {
        return {
          ...doc({ status: 200, type: 'text/html', body: '<html><title>Book</title></html>' }),
          url: 'https://bookings.example.invalid/book',
        };
      }
      return doc({ status: 404, type: 'text/plain', body: 'missing' });
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.error, undefined);
  assert.ok(result.findings.some((row) => row.code === 'missing-h1'));
  assert.ok(result.findings.some((row) => row.code === 'sitemap-url-noindex'));
  assert.equal(result.findings.some((row) => String(row.url).includes('/book')), false);
});

test('an apex home that lands on www is still audited', async () => {
  const apex = 'apex.example.invalid';
  const wwwOrigin = `https://www.${apex}`;
  const requested = [];
  const result = await auditLiveSite({
    site: entitled({ site_key: 'apex-shop', domain: apex }),
    siteKey: 'apex-shop',
    now: NOW,
    sleep: noop,
    fetchImpl: async (url) => {
      requested.push(String(url));
      const path = new URL(url).pathname;
      if (path === '/robots.txt') return robotsTxt(wwwOrigin);
      if (path === '/sitemap.xml') return sitemapXml([]);
      if (path === '/') {
        return {
          ...htmlPage({
            title: 'Apex Shop',
            description: 'Home page.',
            canonical: `${wwwOrigin}/`,
            h1: false,
            extra: `<a href="${wwwOrigin}/visit">Visit</a>`,
          }),
          url: `${wwwOrigin}/`,
        };
      }
      if (path === '/visit') {
        return htmlPage({
          title: 'Visit',
          description: 'Visit page.',
          canonical: `${wwwOrigin}/visit`,
        });
      }
      return doc({ status: 404, type: 'text/plain', body: 'missing' });
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.error, undefined);
  assert.ok(result.findings.some((row) => row.code === 'missing-h1' && row.url === `${wwwOrigin}/`));
  assert.ok(requested.some((url) => url === `${wwwOrigin}/visit`));
});

test('a trailing slash and a redirect to a queued URL are one page', async () => {
  const requested = [];
  const slash = await auditLiveSite({
    site: entitled(),
    siteKey: 'harbor-tools',
    now: NOW,
    sleep: noop,
    fetchImpl: async (url) => {
      requested.push(String(url));
      const path = new URL(url).pathname;
      const key = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
      if (key === '/robots.txt') return robotsTxt();
      if (key === '/sitemap.xml') return sitemapXml([`${ORIGIN}/`, `${ORIGIN}/about`, `${ORIGIN}/about/`]);
      if (key === '/') return htmlPage({
        title: 'Harbor Tools',
        description: 'Home page.',
        canonical: `${ORIGIN}/`,
        extra: '<a href="/about/">About</a>',
      });
      if (key === '/about') return htmlPage({
        title: 'About the shop',
        description: 'About page.',
        canonical: `${ORIGIN}/about`,
      });
      return doc({ status: 404, type: 'text/plain', body: 'missing' });
    },
  });
  const abouts = requested.filter((url) => {
    const path = new URL(url).pathname;
    return path === '/about' || path === '/about/';
  });
  assert.equal(abouts.length, 1);
  assert.equal(requested.filter((url) => new URL(url).pathname === '/').length, 1);
  assert.equal(slash.findings.some((row) => row.code === 'duplicate-title'), false);

  const alias = await auditLiveSite({
    site: entitled(),
    siteKey: 'harbor-tools',
    now: NOW,
    sleep: noop,
    fetchImpl: async (url) => {
      const path = new URL(url).pathname;
      if (path === '/robots.txt') return robotsTxt();
      if (path === '/sitemap.xml') return sitemapXml([`${ORIGIN}/old`, `${ORIGIN}/new`]);
      if (path === '/') return htmlPage({ title: 'Home', description: 'Home page.', canonical: `${ORIGIN}/` });
      if (path === '/old') return doc({ status: 301, type: 'text/plain', body: '', headers: { location: `${ORIGIN}/new` } });
      if (path === '/new') return htmlPage({ title: 'Same Title', description: 'One page.', canonical: `${ORIGIN}/new` });
      return doc({ status: 404, type: 'text/plain', body: 'missing' });
    },
  });
  assert.equal(alias.findings.some((row) => row.code === 'duplicate-title'), false);
});

test('home-page links keep 15 slots when the sitemap lists 100 urls', async () => {
  const locs = Array.from({ length: 100 }, (_, i) => `${ORIGIN}/s${i}`);
  const extra = Array.from({ length: 15 }, (_, i) => `<a href="/h${i}">H${i}</a>`).join('');
  const requested = [];
  const result = await auditLiveSite({
    site: entitled(),
    siteKey: 'harbor-tools',
    now: NOW,
    sleep: noop,
    fetchImpl: async (url) => {
      requested.push(String(url));
      const path = new URL(url).pathname;
      if (path === '/robots.txt') return robotsTxt();
      if (path === '/sitemap.xml') return sitemapXml(locs);
      if (path === '/') return htmlPage({ title: 'Home', description: 'Home page.', canonical: `${ORIGIN}/`, extra });
      const name = path.slice(1) || 'page';
      return htmlPage({ title: name, description: `${name} page.`, canonical: `${ORIGIN}${path}` });
    },
  });
  assert.equal(result.ok, true);
  assert.ok(requested.length <= 60);
  for (let i = 0; i < 15; i += 1) {
    assert.ok(requested.some((url) => new URL(url).pathname === `/h${i}`), `/h${i}`);
  }
  assert.ok(requested.some((url) => new URL(url).pathname === '/s0'));
  assert.equal(requested.some((url) => new URL(url).pathname === '/s99'), false);
});

test('timeout, dns, network and too many redirects on a later url are broken links', async () => {
  const result = await auditLiveSite({
    site: entitled(),
    siteKey: 'harbor-tools',
    now: NOW,
    sleep: noop,
    fetchImpl: async (url) => {
      const path = new URL(url).pathname;
      if (path === '/robots.txt') return robotsTxt();
      if (path === '/sitemap.xml') return sitemapXml([]);
      if (path === '/') {
        return htmlPage({
          title: 'Home',
          description: 'Home page.',
          canonical: `${ORIGIN}/`,
          extra: '<a href="/slow">Slow</a><a href="/lookup">Lookup</a><a href="/loop">Loop</a>'
            + '<a href="/reset">Reset</a><a href="/bots">Bots</a>',
        });
      }
      if (path === '/slow') {
        const error = new Error('slow');
        error.code = 'timeout';
        throw error;
      }
      if (path === '/lookup') {
        const error = new Error('dns');
        error.code = 'dns-failed';
        throw error;
      }
      if (path === '/reset') {
        const error = new Error('reset');
        error.code = 'network';
        throw error;
      }
      if (path === '/bots') {
        const error = new Error('robots');
        error.code = 'robots-disallowed';
        throw error;
      }
      if (path.startsWith('/loop')) {
        return doc({ status: 302, type: 'text/plain', body: '', headers: { location: `${ORIGIN}/loop/x${path.length}` } });
      }
      return doc({ status: 404, type: 'text/plain', body: 'missing' });
    },
  });
  const byPath = new Map(result.findings.filter((row) => row.code === 'broken-link').map((row) => [new URL(row.url).pathname, row.detail]));
  assert.equal(byPath.get('/slow'), 'timeout');
  assert.equal(byPath.get('/lookup'), 'dns-failed');
  assert.equal(byPath.get('/loop'), 'too-many-redirects');
  assert.equal(byPath.get('/reset'), 'network');
  assert.equal(byPath.has('/bots'), false);
  assert.equal(result.ok, true);
});

test('a hostile sitemap, repeated style and script, and long meta tags finish quickly', async () => {
  async function timed(fetchImpl) {
    const started = performance.now();
    const result = await auditLiveSite({
      site: entitled(),
      siteKey: 'harbor-tools',
      now: NOW,
      sleep: noop,
      fetchImpl,
    });
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1000, `took ${Math.round(elapsed)}ms`);
    return result;
  }

  const listed = `${ORIGIN}/listed`;
  const hostileSitemap = `<?xml version="1.0"?><urlset><url><loc>${listed}</loc></url><loc>${' '.repeat(1024 * 1024)}`;
  const requested = [];
  const sitemap = await timed(async (url) => {
    requested.push(String(url));
    const path = new URL(url).pathname;
    if (path === '/robots.txt') return robotsTxt();
    if (path === '/sitemap.xml') return doc({ type: 'application/xml', body: hostileSitemap });
    if (path === '/listed') return htmlPage({ title: 'Listed', description: 'Listed page.', canonical: listed });
    return htmlPage({ title: 'Home', description: 'Home page.', canonical: `${ORIGIN}/` });
  });
  assert.equal(sitemap.ok, true);
  assert.ok(requested.some((url) => new URL(url).pathname === '/listed'));

  const stylePrefix = '<!doctype html><title>Kept</title><a href="/keep-style">Keep</a><style><a href="/secret-style">No</a></style>';
  const styleBody = stylePrefix + '<style></style>'.repeat(30000);
  const styleHits = [];
  await timed(async (url) => {
    styleHits.push(new URL(url).pathname);
    const path = new URL(url).pathname;
    if (path === '/robots.txt') return robotsTxt();
    if (path === '/sitemap.xml') return sitemapXml([]);
    if (path === '/') return doc({ body: styleBody });
    return doc({ status: 404, type: 'text/plain', body: 'missing' });
  });
  assert.ok(styleHits.includes('/keep-style'));
  assert.equal(styleHits.includes('/secret-style'), false);

  const scriptPrefix = '<!doctype html><title>Kept</title><a href="/keep-script">Keep</a><script><a href="/secret-script">No</a></script>';
  const scriptBody = scriptPrefix + '<script></script>'.repeat(30000);
  const scriptHits = [];
  await timed(async (url) => {
    scriptHits.push(new URL(url).pathname);
    const path = new URL(url).pathname;
    if (path === '/robots.txt') return robotsTxt();
    if (path === '/sitemap.xml') return sitemapXml([]);
    if (path === '/') return doc({ body: scriptBody });
    return doc({ status: 404, type: 'text/plain', body: 'missing' });
  });
  assert.ok(scriptHits.includes('/keep-script'));
  assert.equal(scriptHits.includes('/secret-script'), false);

  const metaFillLen = 3900 - '<meta '.length - '>'.length;
  const longMeta = `<meta ${'"'.repeat(metaFillLen - 3)}="'>`;
  assert.equal(longMeta.length, 3900);
  assert.ok(longMeta.includes('=') && longMeta.includes('"') && longMeta.includes("'"));
  const head = '<!doctype html><html><head><title>Kept</title><h1>Kept</h1>';
  const metaBody = head + longMeta.repeat(375) + '</head><body></body></html>';
  const metas = await timed(async (url) => {
    const path = new URL(url).pathname;
    if (path === '/robots.txt') return robotsTxt();
    if (path === '/sitemap.xml') return sitemapXml([]);
    return doc({ body: metaBody });
  });
  assert.equal(metas.ok, true);
});

test('only the first 1 KB of a meta tag is read for the robots directive', async () => {
  const filler = 'data-pad="0123456789" '.repeat(60);
  assert.ok(filler.length > 1024);
  async function homeFindings(meta) {
    return auditLiveSite({
      site: entitled(),
      siteKey: 'harbor-tools',
      now: NOW,
      sleep: noop,
      fetchImpl: async (url) => {
        const path = new URL(url).pathname;
        if (path === '/robots.txt') return robotsTxt();
        if (path === '/sitemap.xml') return sitemapXml([]);
        return doc({
          body: `<!doctype html><html><head><title>Kept</title>${meta}</head><body><h1>Kept</h1></body></html>`,
        });
      },
    });
  }
  const late = await homeFindings(`<meta ${filler}name="robots" content="noindex">`);
  assert.equal(late.ok, true);
  assert.equal(late.findings.some((row) => row.code === 'accidental-noindex'), false);
  const early = await homeFindings(`<meta name="robots" content="noindex" ${filler}>`);
  assert.equal(early.ok, true);
  assert.ok(early.findings.some((row) => row.code === 'accidental-noindex'));
});

test('sitemap locations on www are audited when every apex request redirects to www', async () => {
  const apex = 'apex.example.invalid';
  const wwwOrigin = `https://www.${apex}`;
  const requested = [];
  const result = await auditLiveSite({
    site: entitled({ site_key: 'apex-shop', domain: apex }),
    siteKey: 'apex-shop',
    now: NOW,
    sleep: noop,
    fetchImpl: async (url) => {
      requested.push(String(url));
      const parsed = new URL(url);
      if (parsed.hostname === apex) {
        return doc({
          status: 301,
          type: 'text/plain',
          headers: { location: `${wwwOrigin}${parsed.pathname}` },
        });
      }
      const path = parsed.pathname;
      if (path === '/robots.txt') return robotsTxt(wwwOrigin);
      if (path === '/sitemap.xml') return sitemapXml([`${wwwOrigin}/about`]);
      if (path === '/about') {
        return htmlPage({
          title: 'About',
          description: 'About page.',
          canonical: `${wwwOrigin}/about`,
          robots: '<meta name="robots" content="noindex">',
        });
      }
      if (path === '/') {
        return htmlPage({ title: 'Apex Shop', description: 'Home page.', canonical: `${wwwOrigin}/` });
      }
      return doc({ status: 404, type: 'text/plain', body: 'missing' });
    },
  });
  assert.equal(result.ok, true);
  assert.ok(result.findings.some((row) => row.code === 'sitemap-url-noindex' && new URL(row.url).pathname === '/about'));
  assert.ok(requested.some((url) => new URL(url).pathname === '/about'));
  const aboutHits = requested.filter((url) => new URL(url).hostname === `www.${apex}` && new URL(url).pathname === '/about');
  assert.equal(aboutHits.length, 1);
});

test('a link to the other host form is crawled once when nothing redirects', async () => {
  for (const domain of ['apex.example.invalid', 'www.apex.example.invalid']) {
    const other = domain.startsWith('www.') ? domain.slice(4) : `www.${domain}`;
    const requested = [];
    const result = await auditLiveSite({
      site: entitled({ site_key: 'both-forms', domain }),
      siteKey: 'both-forms',
      now: NOW,
      sleep: noop,
      fetchImpl: async (url) => {
        requested.push(String(url));
        const path = new URL(url).pathname;
        if (path === '/robots.txt') return robotsTxt(`https://${domain}`);
        if (path === '/sitemap.xml') return sitemapXml([`https://${other}/team`]);
        if (path === '/') {
          return htmlPage({
            title: 'Both Forms',
            description: 'Home page.',
            canonical: `https://${domain}/`,
            extra: `<a href="https://${other}/team">Team</a><a href="/team">Team</a>`,
          });
        }
        if (path === '/team') {
          return htmlPage({ title: 'Team', description: 'Team page.', canonical: `https://${domain}/team` });
        }
        return doc({ status: 404, type: 'text/plain', body: 'missing' });
      },
    });
    assert.equal(result.ok, true, domain);
    assert.equal(requested.filter((url) => new URL(url).pathname === '/team').length, 1, domain);
  }
});
