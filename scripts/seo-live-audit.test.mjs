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
  assert.ok(options.every((opts) => opts.respectRobots === true));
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
    sites: [site], store, fetchImpl, now: NOW, safeMode: false, sleep: noop,
  });
  assert.equal(calls, 0);
  assert.equal(again.results[0].skipped, 'already-audited');

  const next = await runLiveAuditForSites({
    sites: [site], store, fetchImpl, now: new Date('2027-01-03T00:00:00.000Z'), safeMode: false, sleep: noop,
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
      sites: [site], store, fetchImpl, now: new Date(`${month}T00:00:00.000Z`), safeMode: false, sleep: noop,
    });
    assert.equal(run.results[0].ok, true, month);
  }
  const saved = store.readSite(site.site_key);
  assert.equal(saved.liveAudit.history.length, 3);
  assert.equal(saved.liveAudit.checkedAt, '2026-04-15T00:00:00.000Z');
  assert.deepEqual(saved.liveAudit.history.map((row) => row.checkedAt.slice(0, 7)), ['2026-02', '2026-03', '2026-04']);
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
