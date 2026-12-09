import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PROSPECT_FINDINGS,
  PROSPECT_SCORE_WEIGHTS,
  checkProspectPages,
  findingTextNb,
  scoreProspect,
} from '../lib/seo-ops/presales-checks.js';

const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures/seo-ops/presales');
const readFixture = (name) => readFileSync(join(fixtureDir, name), 'utf8');

const TITLE = 'Nordlys Verksted lager lamper av tre';
const DESCRIPTION = 'Vi lager lamper av tre og messing til stua og kjøkkenet. Hver lampe settes sammen for hånd, og lyset blir mykt om kvelden.';
const BODY = 'Vi lager lamper av tre og messing. Det er lamper som ikke skal ligne hverandre, eller også denne gangen uten å jage trender. Når lyset blir mykt fordi kvelden kommer, ser hele rommet roligere ut. Alle lampene blir satt sammen for hånd, og ingen del er tilfeldig.';
const H1 = 'Håndlagde lamper til hjemmet';
const HOME = 'https://example.invalid/';
const ROBOTS_OK = readFixture('robots.txt');
const SITEMAP_OK = readFixture('sitemap.xml');

function pageHtml({
  title = TITLE,
  description = DESCRIPTION,
  lang = 'nb',
  canonical = HOME,
  viewport = true,
  jsonld = true,
  h1 = H1,
  body = BODY,
  images = '<img src="/lampe.jpg" alt="Lampe av tre på et bord"><img src="/verksted.jpg" alt="Verkstedet med benk og lys">',
  robotsMeta = '',
  extraHead = '',
} = {}) {
  return `<!doctype html><html${lang ? ` lang="${lang}"` : ''}>
<head>
<meta charset="utf-8">
${title == null ? '' : `<title>${title}</title>`}
${description == null ? '' : `<meta name="description" content="${description}">`}
${viewport ? '<meta name="viewport" content="width=device-width, initial-scale=1">' : ''}
${robotsMeta ? `<meta name="robots" content="${robotsMeta}">` : ''}
${canonical == null ? '' : `<link rel="canonical" href="${canonical}">`}
${jsonld ? '<script type="application/ld+json">{"@type":"WebSite","name":"Nordlys Verksted"}</script>' : ''}
${extraHead}
</head>
<body>
${h1 ? `<h1>${h1}</h1>` : ''}
${body}
${images || ''}
</body>
</html>`;
}

function bundle(html, home = {}) {
  return [
    { url: HOME, status: 200, headers: {}, html, kind: 'home', ...home },
    { url: 'https://example.invalid/robots.txt', status: 200, headers: {}, html: ROBOTS_OK, kind: 'robots' },
    { url: 'https://example.invalid/sitemap.xml', status: 200, headers: {}, html: SITEMAP_OK, kind: 'sitemap' },
  ];
}

function withHome(htmlName, home = {}) {
  return [
    { url: HOME, status: 200, headers: {}, html: readFixture(htmlName), kind: 'home', ...home },
    { url: 'https://example.invalid/robots.txt', status: 200, headers: {}, html: ROBOTS_OK, kind: 'robots' },
    { url: 'https://example.invalid/sitemap.xml', status: 200, headers: {}, html: SITEMAP_OK, kind: 'sitemap' },
  ];
}

const codesOf = (result) => result.findings.map((finding) => finding.code);

test('a clean fixture scores A with no high findings', () => {
  const pages = withHome('clean-home.html');
  const result = checkProspectPages(pages);
  assert.deepEqual(codesOf(result), []);
  const scored = scoreProspect(result.findings);
  assert.equal(scored.score, 100);
  assert.equal(scored.grade, 'A');
  assert.equal(scored.topIssues.some((finding) => finding.severity === 'high'), false);
  assert.deepEqual(checkProspectPages(pages), result);
});

test('a fixture with no meta description flags it', () => {
  const result = checkProspectPages(withHome('no-meta-description.html'));
  assert.deepEqual(codesOf(result), ['meta-description-missing']);
  assert.equal(result.findings[0].severity, 'medium');
  assert.equal(result.findings[0].textNb, findingTextNb('meta-description-missing', result.findings[0].detail));
});

test('a fixture with an empty client-hydrated product list flags it', () => {
  const result = checkProspectPages(withHome('empty-product-list.html'));
  assert.deepEqual(codesOf(result), ['client-only-content']);
  assert.equal(result.findings[0].severity, 'high');
});

test('a fixture with a thin shell and several scripts flags it', () => {
  const result = checkProspectPages(withHome('spa-shell.html'));
  assert.deepEqual(codesOf(result), ['client-only-content']);
});

test('the same input gives the same output', () => {
  const pages = withHome('empty-product-list.html');
  assert.deepEqual(checkProspectPages(pages), checkProspectPages(pages));
  assert.deepEqual(scoreProspect(checkProspectPages(pages).findings), scoreProspect(checkProspectPages(pages).findings));
});

test('every finding code has a short bokmål sentence', () => {
  const codes = Object.keys(PROSPECT_FINDINGS);
  assert.ok(codes.length > 0);
  for (const code of codes) {
    for (const detail of ['', '3/10', 'x'.repeat(400)]) {
      const text = findingTextNb(code, detail);
      assert.equal(typeof text, 'string');
      assert.ok(text.length > 0, code);
      assert.ok(text.length < 200, `${code} is ${text.length} chars`);
      assert.match(text, /[æøåÆØÅ]/);
      assert.doesNotMatch(text, /placeholder|lorem|ipsum|\bTODO\b|\bFIXME\b|\bTBD\b|\bXXX\b|\[insert|your text here/i);
      assert.equal(text.includes(code), false);
    }
  }
  assert.equal(findingTextNb('not-a-code', 'placeholder'), '');
});

test('score uses fixed weights, a floor of zero, and the first five by severity', () => {
  assert.deepEqual(PROSPECT_SCORE_WEIGHTS, { high: 15, medium: 7, low: 3 });
  const row = (code, severity) => ({ code, severity, url: '', detail: '', textNb: 'x' });
  assert.equal(scoreProspect([row('a', 'high')]).score, 85);
  assert.equal(scoreProspect([row('a', 'high')]).grade, 'B');
  assert.equal(scoreProspect([row('a', 'medium')]).score, 93);
  assert.equal(scoreProspect([row('a', 'medium')]).grade, 'A');
  assert.equal(scoreProspect([row('a', 'high'), row('b', 'medium'), row('c', 'low')]).score, 75);
  assert.equal(scoreProspect([row('a', 'high'), row('b', 'medium'), row('c', 'low')]).grade, 'B');
  assert.equal(scoreProspect([
    row('a', 'high'), row('b', 'high'), row('c', 'medium'), row('d', 'medium'), row('e', 'low'), row('f', 'low'),
  ]).score, 50);
  assert.equal(scoreProspect([
    row('a', 'high'), row('b', 'high'), row('c', 'medium'), row('d', 'medium'), row('e', 'low'), row('f', 'low'),
  ]).grade, 'C');
  const many = Array.from({ length: 8 }, (_, i) => row(String(i), 'high'));
  assert.equal(scoreProspect(many).score, 0);
  assert.equal(scoreProspect(many).grade, 'D');
  assert.deepEqual(scoreProspect([]), { score: 100, grade: 'A', topIssues: [] });
  assert.deepEqual(scoreProspect(null), { score: 100, grade: 'A', topIssues: [] });

  const findings = [
    row('a', 'low'), row('b', 'high'), row('c', 'medium'), row('d', 'high'),
    row('e', 'low'), row('f', 'medium'), row('g', 'low'),
  ];
  const order = findings.map((finding) => finding.code);
  assert.deepEqual(scoreProspect(findings).topIssues.map((finding) => finding.code), ['b', 'd', 'c', 'f', 'a']);
  assert.deepEqual(findings.map((finding) => finding.code), order);
});

test('on-page checks', () => {
  const expectCodes = (opts, expected, home = {}) => {
    assert.deepEqual(codesOf(checkProspectPages(bundle(pageHtml(opts), home))), expected);
  };
  expectCodes({ title: null }, ['title-missing']);
  expectCodes({ title: 'Kort' }, ['title-short']);
  expectCodes({ title: 'T'.repeat(70) }, ['title-long']);
  expectCodes({ description: null }, ['meta-description-missing']);
  expectCodes({ description: 'Kort tekst' }, ['meta-description-short']);
  expectCodes({ description: 'D'.repeat(180) }, ['meta-description-long']);
  expectCodes({ h1: '' }, ['h1-missing']);
  expectCodes({ h1: '', body: `<h1>En lampe</h1><h1>En annen lampe</h1>${BODY}` }, ['h1-multiple']);
  expectCodes({ lang: '' }, ['html-lang-missing']);
  expectCodes({ lang: 'en' }, ['html-lang-mismatch']);
  expectCodes({
    lang: 'en',
    title: 'Harbour Pine benches for small gardens',
    description: 'The bench is made from pine and the seat is wide enough for two people who want a quiet place outside in the garden.',
    h1: 'Benches for small city gardens',
    body: 'The bench is made from pine and the seat is wide enough for two people. We build each bench with care and we finish the wood so it can stay outside. Your garden gets a quiet place to sit and the colour stays even when the rain comes. This is the bench that we would choose because it has been tested through the winter.',
    images: '<img src="/bench.jpg" alt="A pine bench in a small garden">',
  }, []);
  expectCodes({ lang: 'nn' }, []);
  expectCodes({ canonical: null }, ['canonical-missing']);
  expectCodes({ canonical: 'https://example.invalid/annen' }, ['canonical-elsewhere']);
  expectCodes({ canonical: 'https://example.invalid' }, []);
  expectCodes({ canonical: 'http://www.example.invalid/?kampanje=1' }, []);
  expectCodes({ canonical: 'https://www.example.invalid/annen/' }, ['canonical-elsewhere']);
  expectCodes({ canonical: 'https://shop.example.invalid/' }, ['canonical-elsewhere']);
  expectCodes(
    { canonical: 'http://www.example.invalid/om/?ref=1' },
    [],
    { url: 'https://example.invalid/om' },
  );
  expectCodes({ robotsMeta: 'noindex, nofollow' }, ['robots-meta-noindex']);
  expectCodes({ extraHead: '<meta content="none" name="googlebot">' }, ['robots-meta-noindex']);
  expectCodes({}, ['x-robots-noindex'], { headers: { 'X-Robots-Tag': 'noindex, nofollow' } });
  expectCodes({}, ['x-robots-noindex'], { headers: { 'x-robots-tag': ['googlebot: noindex'] } });
  expectCodes({ viewport: false }, ['viewport-missing']);
  expectCodes({ jsonld: false }, ['jsonld-missing']);
  expectCodes({
    images: '<img alt="En lampe av tre" src="/a.jpg"><img alt="En benk" src="/b.jpg"><img alt="Et vindu" src="/c.jpg"><img src="/d.jpg"><img alt="" src="/e.jpg">',
  }, ['image-alt-low']);
  expectCodes({
    images: '<img alt="En lampe" src="/a.jpg"><img alt="En benk" src="/b.jpg"><img alt="Et vindu" src="/c.jpg"><img alt="Et tak" src="/d.jpg"><img src="/e.jpg">',
  }, []);
  expectCodes({ images: '' }, []);
  expectCodes({ body: `${BODY}<ul class="products"></ul>` }, ['client-only-content']);
  expectCodes({ body: `${BODY}<ul class="products"><li>Lampe av tre med messingfot</li></ul>` }, []);
  expectCodes({ body: `${BODY}<div class="production"></div>` }, []);
  expectCodes({ body: `${BODY}<div itemscope itemtype="https://schema.org/Product"></div>` }, []);
  expectCodes({ body: `${BODY}<div itemscope itemtype="https://schema.org/Product"><p>Lampe av tre med messingfot og mykt lys.</p></div>` }, []);
  expectCodes({
    h1: '',
    images: '',
    body: '<p>Laster</p><script src="/a.js"></script><script src="/b.js"></script>',
  }, ['h1-missing']);
  expectCodes({
    h1: 'Laster',
    images: '',
    extraHead: '<script type="application/ld+json">{"@type":"WebSite"}</script><script type="application/ld+json">{"@type":"Organization","name":"Nordlys"}</script>',
    body: '<div><p>Laster</p></div>',
  }, []);
});

test('address, sitemap and robots file', () => {
  const home = (url, extra = {}) => ({ url, status: 200, headers: {}, html: pageHtml({ canonical: url }), kind: 'home', ...extra });
  const robots = (html, status = 200) => ({ url: 'https://example.invalid/robots.txt', status, headers: {}, html, kind: 'robots' });
  const sitemap = (html = SITEMAP_OK, status = 200) => ({ url: 'https://example.invalid/sitemap.xml', status, headers: {}, html, kind: 'sitemap' });

  assert.deepEqual(codesOf(checkProspectPages([home('http://example.invalid/'), robots(ROBOTS_OK), sitemap()])), ['http-no-https-redirect']);
  assert.deepEqual(codesOf(checkProspectPages([
    { url: 'http://example.invalid/', status: 301, headers: { Location: 'https://example.invalid/' }, html: '', kind: 'home' },
    robots(ROBOTS_OK),
    sitemap(),
  ])), []);
  assert.deepEqual(codesOf(checkProspectPages([
    { url: 'http://example.invalid/', status: 302, headers: { location: 'http://example.invalid/neste' }, html: '', kind: 'home' },
    robots(ROBOTS_OK),
    sitemap(),
  ])), ['http-no-https-redirect']);
  assert.ok(codesOf(checkProspectPages([home('ftp://example.invalid/fil'), robots(ROBOTS_OK), sitemap()])).includes('not-https'));

  assert.deepEqual(codesOf(checkProspectPages([home(HOME), robots(ROBOTS_OK)])), ['sitemap-missing']);
  assert.deepEqual(codesOf(checkProspectPages([home(HOME), robots(ROBOTS_OK), sitemap('<html><title>Ingen liste</title></html>')])), ['sitemap-missing']);
  assert.deepEqual(codesOf(checkProspectPages([home(HOME), sitemap()])), ['robots-missing']);
  assert.deepEqual(codesOf(checkProspectPages([
    home(HOME),
    robots('User-agent: *\nDisallow: /\n', 404),
    sitemap(),
  ])), ['robots-missing']);
  assert.deepEqual(codesOf(checkProspectPages([home(HOME), robots('ned', 503), sitemap()])), ['robots-blocks-all']);
  assert.deepEqual(codesOf(checkProspectPages([
    home(HOME),
    robots('User-agent: *\nDisallow: /\n'),
    sitemap(),
  ])), ['robots-blocks-all', 'robots-no-sitemap']);
  assert.deepEqual(codesOf(checkProspectPages([
    home(HOME),
    robots('User-agent: *\nAllow: /\n'),
    sitemap(),
  ])), ['robots-no-sitemap']);
  assert.deepEqual(codesOf(checkProspectPages([
    home(HOME),
    robots('User-agent: *\nDisallow: /privat\nAllow: /offentlig\nSitemap: https://example.invalid/sitemap.xml\n'),
    sitemap(),
  ])), []);
  assert.deepEqual(codesOf(checkProspectPages([home(HOME)])).filter((code) => code.startsWith('robots-')), ['robots-missing']);
});

test('broken markup, caps and copied text', () => {
  assert.doesNotThrow(() => checkProspectPages([
    { url: 'https://example.invalid/', status: 200, headers: {}, html: '<html lang="nb"><title>Nordlys Verksted lager lamper av tre<body><h1>Hei', kind: 'home' },
    { url: 'not a url', status: 200, headers: null, html: null, kind: 'page' },
    null,
    { kind: 'robots' },
  ]));
  assert.deepEqual(checkProspectPages(null), { findings: [] });
  assert.deepEqual(checkProspectPages(undefined), { findings: [] });

  const dirty = checkProspectPages([{
    url: 'https://example.invalid/\u0007side',
    status: 200,
    headers: {},
    html: pageHtml({ canonical: `https://example.invalid/\u0001${'a'.repeat(500)}` }),
    kind: 'home',
  }]);
  const elsewhere = dirty.findings.find((finding) => finding.code === 'canonical-elsewhere');
  assert.ok(elsewhere);
  for (const finding of dirty.findings) {
    for (const value of [finding.url, finding.detail, finding.textNb, finding.code]) {
      assert.equal(/[\u0000-\u001F\u007F]/.test(value), false);
      assert.ok(value.length <= 200);
    }
  }

  const pages = [];
  for (let i = 0; i < 30; i += 1) {
    const url = `https://example.invalid/s${i}`;
    pages.push({ url, status: 200, headers: {}, html: pageHtml({ canonical: url }), kind: 'page' });
  }
  pages.push({ url: 'https://example.invalid/extra', status: 200, headers: {}, html: pageHtml({ title: null, canonical: 'https://example.invalid/extra' }), kind: 'page' });
  const capped = checkProspectPages(pages);
  assert.equal(capped.findings.some((finding) => finding.url.includes('/extra')), false);
  assert.equal(capped.findings.some((finding) => finding.code === 'title-missing'), false);

  const oversized = 'x'.repeat(2 * 1024 * 1024) + pageHtml();
  const hidden = checkProspectPages([{ url: HOME, status: 200, headers: {}, html: oversized, kind: 'home' }]);
  assert.ok(hidden.findings.some((finding) => finding.code === 'title-missing'));

  const kept = pageHtml() + 'x'.repeat(2 * 1024 * 1024);
  const visible = checkProspectPages(bundle(kept));
  assert.equal(visible.findings.some((finding) => finding.code === 'title-missing'), false);
});

test('only an empty card list counts as client-only content', () => {
  const expectCodes = (opts, expected) => {
    assert.deepEqual(codesOf(checkProspectPages(bundle(pageHtml(opts)))), expected);
  };
  expectCodes({ body: `${BODY}<i class="icon-product"></i>` }, []);
  expectCodes({ body: `${BODY}<div class="product-image" style="background:url(a.jpg)"></div>` }, []);
  expectCodes({ body: `${BODY}<div class="product"></div>` }, []);
  expectCodes({ body: `${BODY}<div class="products-label"></div>` }, []);
  expectCodes({ body: `${BODY}<span id="products"></span>` }, []);
  expectCodes({ body: `${BODY}<ul class="products"></ul>` }, ['client-only-content']);
  expectCodes({ body: `${BODY}<section id="catalog"></section>` }, ['client-only-content']);
  expectCodes({ body: `${BODY}<div class="product-grid"> \n\t</div>` }, ['client-only-content']);
  expectCodes({ body: `${BODY}<ol id="product-list"><script src="/hydrate.js"></script></ol>` }, ['client-only-content']);
  expectCodes({ body: `${BODY}<ul class="produkter"></ul>` }, ['client-only-content']);
  expectCodes({ body: `${BODY}<div class="product-list"><p>Lampe av tre med messingfot</p></div>` }, []);
  expectCodes({ body: `${BODY}<ul class="products"><li><img src="/a.jpg" alt="Lampe av tre"></li></ul>` }, []);
});

test('a page that did not answer is unreachable', () => {
  const robots = { url: 'https://example.invalid/robots.txt', status: 200, headers: {}, html: ROBOTS_OK, kind: 'robots' };
  const sitemap = { url: 'https://example.invalid/sitemap.xml', status: 200, headers: {}, html: SITEMAP_OK, kind: 'sitemap' };
  for (const status of [0, 404, 503]) {
    const result = checkProspectPages([
      { url: HOME, status, headers: {}, html: pageHtml({ body: `${BODY}<ul class="products"></ul>` }), kind: 'home' },
      robots,
      sitemap,
    ]);
    assert.deepEqual(codesOf(result), ['page-unreachable']);
    assert.equal(result.findings[0].severity, 'high');
    assert.equal(result.findings[0].textNb, findingTextNb('page-unreachable', result.findings[0].detail));
    const scored = scoreProspect(result.findings);
    assert.equal(scored.score, 0);
    assert.equal(scored.grade, 'D');
    assert.equal(scored.graded, false);
    assert.equal(scored.topIssues[0].code, 'page-unreachable');
  }
  const sub = checkProspectPages([
    ...bundle(pageHtml()),
    { url: 'https://example.invalid/om', status: 0, headers: {}, html: '<ul class="products"></ul>', kind: 'page' },
  ]);
  assert.deepEqual(codesOf(sub), ['page-unreachable']);
  const subScore = scoreProspect(sub.findings);
  assert.equal(subScore.score, 85);
  assert.equal(subScore.grade, 'B');
  assert.equal(subScore.graded, undefined);
});

test('a hostile 2 MB page finishes quickly', () => {
  const twoMb = 2 * 1024 * 1024;
  const fill = (unit) => unit.repeat(Math.ceil(twoMb / unit.length)).slice(0, twoMb);
  const bombs = [
    '<div "'.repeat(Math.floor(twoMb / 6)).slice(0, twoMb),
    `<script>${'<'.repeat(twoMb)}`,
    'a'.repeat(twoMb),
    fill('<div class="product">a'),
    fill('<span id="products">.'),
    fill('<div class="products"><img>'),
  ];
  for (const html of bombs) {
    const start = Date.now();
    const result = checkProspectPages([{ url: HOME, status: 200, headers: {}, html, kind: 'home' }]);
    const ms = Date.now() - start;
    assert.ok(Array.isArray(result.findings));
    assert.ok(ms < 1000, `took ${ms}ms`);
  }
});

test('the checker does not fetch', () => {
  const src = readFileSync(new URL('../lib/seo-ops/presales-checks.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /\bfetch\s*\(/);
  assert.doesNotMatch(src, /\bawait\b/);
  assert.doesNotMatch(src, /node:fs|node:http|node:https/);
});
