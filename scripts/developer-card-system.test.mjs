// Developer client card: same header system as the sales and admin cards, a workshop summary,
// a build progress block, the thread button, and the local Maker entry left as it was.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const dev = join(root, 'app/pages/developer');

if (!globalThis.location) {
  globalThis.location = { hostname: 'hub.example', protocol: 'https:', pathname: '/developer', href: 'https://hub.example/developer', search: '' };
}
if (!globalThis.window) globalThis.window = globalThis;
if (!globalThis.localStorage) {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
    clear: () => store.clear(),
  };
}

const { devThreadPlacement, devProgressView } = await import('../lib/dev-progress-view.js');
const esbuild = (await import('esbuild')).default;
const { createElement } = await import('react');
const { renderToStaticMarkup } = await import('react-dom/server');

const bundleDir = join(root, 'build', 'developer-card-system');
mkdirSync(bundleDir, { recursive: true });
const summaryFile = join(dev, 'DeveloperWorkshopSummary.tsx');
const blockFile = join(dev, 'DeveloperProgressBlock.tsx');
let ui = {};
if (existsSync(summaryFile) && existsSync(blockFile)) {
  const bundled = await esbuild.build({
    stdin: {
      sourcefile: 'developer-card-system-entry.tsx',
      resolveDir: root,
      loader: 'tsx',
      contents: [
        "export { DeveloperWorkshopSummary, adminStepsHref, openGuideLines } from './app/pages/developer/DeveloperWorkshopSummary';",
        "export { DeveloperProgressBlock } from './app/pages/developer/DeveloperProgressBlock';",
      ].join('\n'),
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
    external: ['react', 'react-dom', 'react-dom/server', 'react-dom/client', 'lucide-react'],
  });
  const bundleFile = join(bundleDir, 'render.mjs');
  writeFileSync(bundleFile, bundled.outputFiles[0].text);
  ui = await import(pathToFileURL(bundleFile).href);
}
test.after(() => {
  rmSync(bundleDir, { recursive: true, force: true });
});

const read = (rel) => readFileSync(join(root, rel), 'utf8');
const card = () => read('app/pages/developer/DeveloperClientCard.tsx');

test('the header has name, tier chip, category label and one next-action line, in that order', () => {
  const src = card();
  const name = src.indexOf('{item.businessName}</h3>');
  const tier = src.indexOf('data-card-tier');
  const category = src.indexOf('data-card-category');
  const next = src.indexOf('data-card-next-action');
  assert.ok(name > 0 && tier > name && category > tier && next > category, 'header parts in order');
  assert.equal(src.match(/data-card-next-action/g).length, 1, 'one next-action line');
  assert.equal(src.match(/data-card-category/g).length, 1, 'one category label');
  assert.match(src, /devProgressHeadline\(/);
  assert.match(src, /WEBSITE_TIERS/);
});

test('the header comes before the developer tools', () => {
  const src = card();
  assert.ok(src.indexOf('data-card-next-action') < src.indexOf('<DeveloperGoalTimeline'));
  assert.ok(src.indexOf('data-card-next-action') < src.indexOf('<MakerRunTools'));
});

test('the header carries text only: no icon or progress component between the name and the next-action line', () => {
  const src = card();
  const from = src.indexOf('{item.businessName}</h3>');
  const to = src.indexOf('data-card-next-action');
  assert.ok(from > 0 && to > from);
  const header = src.slice(from, to);
  assert.equal(/<svg|Progress|Goal|Icon|Loader2|<[A-Z][A-Za-z]*Icon/.test(header), false, 'no icon or progress component in the header');
  assert.match(header, /data-card-tier/);
  assert.match(header, /data-card-category/);
});

test('Fra workshop and Åpne i admin are on the card, with the admin step URL parameters', () => {
  const card_ = card();
  assert.match(card_, /<DeveloperWorkshopSummary salesClientId=\{salesClientId\}/);
  const src = read('app/pages/developer/DeveloperWorkshopSummary.tsx');
  assert.match(src, /Fra workshop/);
  assert.match(src, /Åpne i admin/);
  assert.match(src, /params\.set\('steg'/);
  assert.match(src, /params\.set\('trinn'/);
  assert.match(src, /target="_blank"/);
  assert.match(src, /rel="noopener noreferrer"/);
  assert.match(src, /useWorkshopGuide/);
  const hook = read('app/pages/Admin/sections/useWorkshopGuide.ts');
  assert.match(hook, /workshop-guide/);
});

test('the guide is only fetched once the block is opened', () => {
  const src = read('app/pages/developer/DeveloperWorkshopSummary.tsx');
  const body = src.slice(src.indexOf('function SummaryBody'), src.indexOf('export function DeveloperWorkshopSummary'));
  assert.match(body, /useWorkshopGuide\(/);
  const outer = src.slice(src.indexOf('export function DeveloperWorkshopSummary'));
  assert.equal(outer.includes('useWorkshopGuide('), false, 'the outer component must not call the hook');
  assert.match(outer, /\{open \? <SummaryBody/);
  assert.match(outer, /useState\(defaultOpen\)/);
});

test('the summary block is collapsed by default and links to the admin steps page', () => {
  const html = renderToStaticMarkup(createElement(ui.DeveloperWorkshopSummary, { salesClientId: 'c-dev-1' }));
  assert.match(html, /Fra workshop/);
  assert.match(html, /Åpne i admin/);
  assert.match(html, /href="\/admin\?steg=c-dev-1&amp;trinn=2"/);
  assert.match(html, /aria-expanded="false"/);
  assert.equal(html.includes('data-workshop-summary-state'), false);
  assert.equal(renderToStaticMarkup(createElement(ui.DeveloperWorkshopSummary, { salesClientId: '  ' })), '');
});

test('open and conflict lines are listed, filled lines are not', () => {
  const rows = ui.openGuideLines({
    sections: [
      { title: 'Bli kjent', lines: [
        { text: 'Hva heter firmaet?', status: 'open' },
        { text: 'Åpningstider', status: 'conflict' },
        { text: 'Telefon', status: 'filled', value: '22 00 00 05' },
        { text: '   ', status: 'open' },
      ] },
      { stage: 'Mål', lines: [{ text: 'Hovedmål', status: 'open' }] },
    ],
  });
  assert.deepEqual(rows.map((row) => row.text), ['Hva heter firmaet?', 'Åpningstider', 'Hovedmål']);
  assert.equal(rows[1].conflict, true);
  assert.equal(rows[2].section, 'Mål');
  assert.deepEqual(ui.openGuideLines(null), []);
  assert.equal(ui.adminStepsHref(' c 1 ', 3), '/admin?steg=c+1&trinn=3');
});

test('the progress block shows status per step, the time, a trimmed error and the preview path only', () => {
  const view = {
    steps: [
      { key: '1', status: 'ready', updatedAt: '', error: '' },
      { key: '1.5', status: 'running', updatedAt: '', error: '' },
      { key: '2', status: 'failed', updatedAt: '', error: 'Tidsavbrudd' },
      { key: 'cms', status: 'stale', updatedAt: '', error: '' },
      { key: '3', status: 'idle', updatedAt: '', error: '' },
    ],
    updatedAt: '2026-01-03T08:30:00.000Z',
    previewPath: '/preview/run-1/',
  };
  const html = renderToStaticMarkup(createElement(ui.DeveloperProgressBlock, { view }));
  for (const key of ['1', '1.5', '2', '3', 'cms']) assert.match(html, new RegExp(`data-dev-progress-step="${key.replace('.', '\\.')}"`));
  assert.match(html, /data-status="failed"/);
  assert.match(html, /Tidsavbrudd/);
  assert.match(html, /\/preview\/run-1\//);
  assert.match(html, /data-dev-progress-updated/);
  // One label per step: the same numbers as the progress chips on the card.
  assert.match(html, /Steg 3 CMS/);
  assert.match(html, /Steg 5 SEO/);
  assert.equal(/Steg cms|Steg 3 SEO/.test(html), false);
  assert.ok(html.indexOf('Steg 3 CMS') < html.indexOf('Steg 5 SEO'), 'CMS is listed before SEO');
});

test('a failed step in the block shows the generic text and nothing from the raw error', () => {
  const view = devProgressView({ steps: { '1': { status: 'failed', error: 'Kunne ikke finne Kari Test på Testveien 1' }, '1.5': 'failed' } });
  const html = renderToStaticMarkup(createElement(ui.DeveloperProgressBlock, { view }));
  assert.match(html, /Steget feilet\. Se loggen i Maker\./);
  assert.equal(/Kari|Testveien/.test(html), false);
  assert.equal((html.match(/data-dev-progress-error/g) || []).length, 2);
});

test('the card feeds the progress block through the helper and adds no request or timer of its own', () => {
  const src = card();
  assert.match(src, /devProgressView\(progressSource, item\.makerRun\)/);
  assert.match(src, /<DeveloperProgressBlock view=\{progressView\}/);
  for (const rel of ['app/pages/developer/DeveloperProgressBlock.tsx', 'lib/dev-progress-view.js']) {
    const own = read(rel);
    assert.equal(/fetch\(|setInterval|setTimeout|XMLHttpRequest|EventSource/.test(own), false, `${rel} must not make requests or timers`);
  }
  const summary = read('app/pages/developer/DeveloperWorkshopSummary.tsx');
  assert.equal(/setInterval|setTimeout/.test(summary), false);
  // The card still has exactly its former two timers (poll and visibility), none added.
  assert.equal((src.match(/setInterval\(/g) || []).length <= 1, true);
});

test('contact fields stay out of the progress block and the helper', () => {
  for (const rel of ['app/pages/developer/DeveloperProgressBlock.tsx', 'lib/dev-progress-view.js']) {
    const own = read(rel);
    assert.equal(/salesContact|salesAddress|contactEmail|contactPhone|contactPerson/.test(own.replace(/\/\/.*$/gm, '')), false, rel);
  }
});

test('the local Maker entry is labelled and its key calls are still there', () => {
  const src = card();
  assert.match(src, /Egendefinert utvikling \(lokal Maker\)/);
  assert.match(src, /data-local-maker-label/);
  // The label sits in front of the Open in maker button.
  assert.ok(src.indexOf('data-local-maker-label') < src.indexOf('Open in maker'));
  assert.match(src, /async function openInMaker\(\)/);
  assert.match(src, /onClick=\{\(\) => void openInMaker\(\)\}/);
  assert.match(src, /window\.open\(fallbackUrl, '_blank'\)/);
  assert.match(src, /refresh-maker-handoff/);
  assert.match(src, /Maker preview/);
  assert.match(src, /window\.open\(makerPreviewHref, '_blank'\)/);
  assert.match(src, /window\.open\(customEditUrl, '_blank'\)/);
  assert.match(src, /window\.open\(customPreviewUrl, '_blank'\)/);
  assert.match(src, /Custom edit/);
  assert.match(src, /Custom site/);
  assert.equal((src.match(/await ensureLocalMaker\(\)/g) || []).length, 2);
  const queue = read('app/pages/developer/makerQueue.ts');
  assert.match(queue, /export async function ensureLocalMaker|export function ensureLocalMaker|export const ensureLocalMaker/);
  assert.match(src, /import \{[^}]*ensureLocalMaker[^}]*\} from '\.\/makerQueue'/);
});

test('the thread is mounted once per layout, and the button only appears where it adds something', () => {
  const layouts = [];
  for (const isFocus of [false, true]) {
    for (const isDevelopmentList of [false, true]) {
      for (const threadOpen of [false, true]) {
        const placement = devThreadPlacement({ isFocus, isDevelopmentList, threadOpen });
        // The card's own thread plus the one the notes feed shows in focus layout.
        const mounted = Number(placement.mountInCard) + Number(placement.feedShowsThread);
        assert.ok(mounted <= 1, `thread twice in ${JSON.stringify({ isFocus, isDevelopmentList, threadOpen })}`);
        if (isFocus) {
          assert.equal(placement.mountInCard, false);
          assert.equal(placement.feedShowsThread, true);
          assert.equal(placement.buttonAction, 'scroll');
        } else if (isDevelopmentList) {
          assert.deepEqual(placement, { mountInCard: true, showButton: false, buttonAction: 'none', feedShowsThread: false });
        } else {
          assert.equal(placement.showButton, true);
          assert.equal(placement.buttonAction, 'toggle');
          assert.equal(placement.mountInCard, threadOpen);
        }
      }
    }
  }
});

test('the card wires the thread through that placement: one mount, one feed, a scroll target', () => {
  const src = card();
  assert.equal((src.match(/<DeveloperRequestThread/g) || []).length, 1, 'one thread mount in the card');
  assert.equal((src.match(/<ClientNotesFeed/g) || []).length, 1, 'one notes feed in the card');
  assert.match(src, /devThreadPlacement\(\{ isFocus, isDevelopmentList, threadOpen \}\)/);
  assert.match(src, /\{threadPlacement\.mountInCard \? \(/);
  assert.match(src, /\{threadPlacement\.showButton \? \(/);
  assert.equal(/\{threadOpen \? \(/.test(src), false, 'no mount that bypasses the placement');
  assert.match(src, /ref=\{notesFeedRef\} data-notes-feed/);
  assert.match(src, /notesFeedRef\.current\?\.scrollIntoView/);
  // The feed is only rendered for the focus layout.
  assert.ok(src.indexOf('<ClientNotesFeed') > src.indexOf('if (!isFocus) return card;'));
  assert.match(src, /data-open-thread/);
  assert.match(src, /data-thread-unread/);
  const admin = read('app/pages/Admin/sections/AdminBoardSection.tsx');
  assert.equal(admin.includes('DeveloperRequestThread'), false, 'the admin card gets nothing new');
});

test('the admin page starts on the Admin view when the link carries a steg parameter', () => {
  const src = read('app/pages/Admin/Admin.tsx');
  assert.match(src, /get\('steg'\) \? 'admin' : 'clients'/);
});
