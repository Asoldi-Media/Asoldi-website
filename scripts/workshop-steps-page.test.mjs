// Admin client card and the steps page: the guide leaves the card dropdown and gets its own page.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const sections = join(root, 'app/pages/Admin/sections');

const loc = {
  hostname: 'hub.example',
  protocol: 'https:',
  pathname: '/admin',
  href: 'https://hub.example/admin',
  search: '',
};
if (!globalThis.location) globalThis.location = loc;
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

const esbuild = (await import('esbuild')).default;
const { createElement } = await import('react');
const { renderToStaticMarkup } = await import('react-dom/server');

const bundleDir = join(root, 'build', 'workshop-steps-page');
mkdirSync(bundleDir, { recursive: true });
const stepsFile = join(sections, 'WorkshopStepsPage.tsx');
const stepsExists = existsSync(stepsFile);
let ui = {};
if (stepsExists) {
  const bundled = await esbuild.build({
    stdin: {
      sourcefile: 'workshop-steps-page-entry.tsx',
      resolveDir: root,
      loader: 'tsx',
      contents: [
        "export { WorkshopStepsPage } from './app/pages/Admin/sections/WorkshopStepsPage';",
        "export { WorkshopGuideLineReview, reviewActionsFor, canRejectShownValue } from './app/pages/Admin/sections/WorkshopGuideLineReview';",
        "export { MeetingScriptAside } from './app/components/MeetingScriptAside';",
        "export { guideNeeded, refreshesAfterNote } from './app/pages/Admin/sections/useWorkshopGuide';",
        "export { materialsChecklist } from './app/pages/Admin/sections/materialsChecklist';",
        "export { WorkshopMaterials } from './app/pages/Admin/sections/WorkshopMaterials';",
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

const client = {
  id: 'c-steps-1',
  businessName: 'Eksempel Bakeri',
  contactPerson: 'Kari Eksempel',
  contactEmail: 'kari@example.invalid',
  contactPhone: '22 00 00 11',
  meetingPlace: 'Oslo',
  industry: 'Bakeri',
  notes: 'Vil ha enkel nettside.',
  portalTierId: 'tier-1-standard',
  workshop: { notes: [{ id: 'n1', text: 'Første notat', at: '2026-01-01T10:00:00.000Z' }] },
};

function renderPage(step) {
  return renderToStaticMarkup(
    createElement(ui.WorkshopStepsPage, {
      client,
      step,
      onStep() {},
      onClose() {},
      onClient() {},
      onDeskEmail() {},
    }),
  );
}

test('the steps page file exists and is a full-screen overlay', () => {
  assert.equal(stepsExists, true);
  const src = read('app/pages/Admin/sections/WorkshopStepsPage.tsx');
  assert.match(src, /fixed inset-0 z-\[100\]/);
  assert.match(src, /export function WorkshopStepsPage/);
});

test('the steps page mounts the question aside with the guide, the needs list and the iteration log', () => {
  const src = read('app/pages/Admin/sections/WorkshopStepsPage.tsx');
  assert.match(src, /<MeetingScriptAside/);
  assert.match(src, /title="Spørsmål til workshop"/);
  assert.match(src, /useWorkshopGuide\(/);
  assert.match(src, /<WorkshopMaterials clientId=/);
  assert.match(src, /<WorkshopIterationLog/);
  assert.match(src, /\/workshop\/notes/);
  assert.match(src, /guideCountsText\(/);
  assert.match(read('app/pages/Admin/sections/useWorkshopGuide.ts'), /åpne · \$\{filled\} å bekrefte/);
});

test('the guide fetch lives in a hook that the panel and the page share', () => {
  const hook = read('app/pages/Admin/sections/useWorkshopGuide.ts');
  assert.match(hook, /export function useWorkshopGuide/);
  assert.match(hook, /\/workshop-guide/);
  const panel = read('app/pages/Admin/sections/WorkshopGuidePanel.tsx');
  assert.match(panel, /useWorkshopGuide\(clientId\)/);
  assert.equal(panel.includes('/workshop-guide`'), false);
});

test('step 1 shows the client summary and contact facts with the three step labels', () => {
  const html = renderPage(1);
  assert.match(html, /Eksempel Bakeri/);
  assert.match(html, /Kari Eksempel/);
  assert.match(html, /22 00 00 11/);
  assert.match(html, /kari@example\.invalid/);
  assert.match(html, /1 · Kundekort|1<!-- --> · <!-- -->Kundekort/);
  assert.match(html, /Workshopnotater/);
  assert.match(html, /Etter workshop/);
  assert.match(html, /aria-current="step"/);
  assert.match(html, />Lagre</);
  assert.match(html, />Lukk</);
  assert.match(html, />Forrige</);
  assert.match(html, />Neste</);
});

test('step 2 has the Materialer checklist, its hint, the workshop notes box and the guide aside', () => {
  const html = renderPage(2);
  assert.match(html, /data-materials/);
  assert.match(html, />Materialer</);
  assert.match(html, /data-materials-hint/);
  assert.match(html, /data-guide-aside/);
  assert.match(html, /data-note-box="workshop"/);
  assert.match(html, /Første notat/);
  assert.ok(html.indexOf('data-materials') < html.indexOf('data-note-box="workshop"'));
  assert.equal(html.includes('data-field-status'), false);
  assert.equal(html.includes('Workshop-behov'), false);
});

test('step 3 has the iteration log, an iteration note box and the summary actions', () => {
  const html = renderPage(3);
  assert.match(html, /data-note-box="iteration"/);
  assert.match(html, /Lag utviklersammendrag/);
  assert.match(html, /Send faktura/);
  assert.match(html, /disabled=""[^>]*>Neste|>Neste</);
});

test('a guide line shows confirm, reject and none actions through the aside footer', () => {
  const footer = (line) => createElement(ui.WorkshopGuideLineReview, { clientId: client.id, line, onSaved() {} });
  const html = renderToStaticMarkup(
    createElement(ui.MeetingScriptAside, {
      title: 'Spørsmål til workshop',
      sections: [{
        title: 'Bli kjent',
        lines: [
          { text: 'Hva heter firmaet?', fieldPath: 'business.companyName', status: 'filled', value: 'Eksempel Bakeri', source: 'kundekort' },
          { text: 'Hvilken bransje?', fieldPath: 'business.industry', status: 'open' },
          { text: 'Les høyt', status: 'open' },
        ],
      }],
      lineFooter: footer,
    }),
  );
  assert.match(html, /Spørsmål til workshop/);
  assert.match(html, /data-line-review="brief"/);
  assert.match(html, />Bekreft</);
  assert.match(html, />Avvis</);
  // Ingen is read back on list fields only, so a text line has none.
  assert.equal(html.includes('>Ingen<'), false);
  // A line without a field path gets no controls.
  assert.equal(html.split('data-line-review').length - 1, 2);
});

test('the admin card no longer mounts the guide panels or the three-bar icon', () => {
  const src = read('app/pages/Admin/sections/AdminBoardSection.tsx');
  assert.equal(src.includes('<WorkshopNeedsPanel'), false);
  assert.equal(src.includes('<WorkshopGuidePanel'), false);
  assert.equal(src.includes('AdminGoalProgressIcon'), false);
  assert.equal(src.includes('adminGoalFilledCount'), false);
});

test('both admin cards carry the Steg button after the Handlinger box', () => {
  const src = read('app/pages/Admin/sections/AdminBoardSection.tsx');
  assert.match(src, /function StepsButton/);
  assert.match(src, />\s*Steg\s*</);
  const board = src.slice(src.indexOf('function AdminBoardCard'), src.indexOf('function AdminFocusCard'));
  const focus = src.slice(src.indexOf('function AdminFocusCard'), src.indexOf('export function AdminBoardSection'));
  for (const slice of [board, focus]) {
    assert.ok(slice.includes('<StepsButton onClick={onSteg} />'));
    assert.ok(slice.indexOf('Handlinger') < slice.indexOf('<StepsButton'));
    assert.ok(slice.indexOf('<StepsButton') < slice.indexOf('<AdminCardDetails'));
    assert.ok(slice.includes('<CategoryLabel client={client} />'));
    assert.ok(slice.includes('<TierChip client={client} />'));
  }
});

test('the page opens and closes through URL parameters that do not clash with the sales flow', () => {
  const src = read('app/pages/Admin/sections/AdminBoardSection.tsx');
  assert.match(src, /searchParams\.get\('steg'\)/);
  assert.match(src, /searchParams\.get\('trinn'\)/);
  assert.match(src, /next\.set\('steg'/);
  assert.match(src, /next\.set\('trinn'/);
  assert.match(src, /next\.delete\('steg'\)/);
  assert.match(src, /next\.delete\('trinn'\)/);
  assert.match(src, /<WorkshopStepsPage/);
  assert.equal(src.includes("searchParams.get('flow')"), false);
});

test('the shared aside keeps its look when no footer is given', () => {
  const html = renderToStaticMarkup(
    createElement(ui.MeetingScriptAside, {
      title: 'Spørsmål',
      sections: [{ title: 'Bli kjent', lines: [{ text: 'Hva heter firmaet?', status: 'open' }] }],
    }),
  );
  assert.match(html, /Hva heter firmaet\?/);
  assert.equal(html.includes('data-line-review'), false);
});

const CHOICE_PATHS = ['website.goal.category', 'website.domain.ownership', 'website.domain.setup'];
const LIST_PATHS = [
  'website.sections',
  'website.pages.important',
  'website.pages.new',
  'website.routing.nav',
  'website.edits',
  'website.outOfScope',
];

test('choice and list fields can only be confirmed as they stand or cleared', () => {
  for (const path of [...CHOICE_PATHS, ...LIST_PATHS]) {
    const actions = ui.reviewActionsFor(path);
    assert.equal(actions.reject, false, `${path} must not offer Avvis`);
    assert.equal(actions.freeText, false, `${path} must not offer typed text`);
    assert.equal(actions.accept, true, path);
    // The server only reads a stored "none" on list fields, so a choice field gets no such button.
    assert.equal(actions.none, LIST_PATHS.includes(path), path);
    assert.equal(actions.kind, CHOICE_PATHS.includes(path) ? 'choice' : 'list');
  }
});

const PLAIN_PATHS = [
  'business.companyName', 'business.industry', 'business.orgNumber', 'business.email', 'business.phone',
  'business.businessWhat', 'business.audience', 'business.tone',
  'website.goal.text', 'website.goal.url', 'website.domain.name',
];
const SHAPED_PATHS = ['business.address', 'business.onlineOnly', 'business.openingHours', 'business.socials', 'business.language'];

test('plain string fields keep Avvis and typed text, and no text field offers Ingen', () => {
  for (const path of PLAIN_PATHS) {
    const actions = ui.reviewActionsFor(path);
    assert.deepEqual(actions, { kind: 'text', accept: true, reject: true, none: false, freeText: true }, path);
  }
});

test('object, boolean and label fields can be confirmed but never rejected or cleared', () => {
  for (const path of SHAPED_PATHS) {
    const actions = ui.reviewActionsFor(path);
    assert.deepEqual(actions, { kind: 'text', accept: true, reject: false, none: false, freeText: true }, path);
  }
});

test('Avvis is offered only for a whole plain string that is shown unclipped', () => {
  assert.equal(ui.canRejectShownValue('business.companyName', 'Eksempel Bakeri'), true);
  assert.equal(ui.canRejectShownValue('website.goal.text', 'x'.repeat(119)), true);
  assert.equal(ui.canRejectShownValue('website.goal.text', 'x'.repeat(120)), false);
  assert.equal(ui.canRejectShownValue('website.goal.text', 'Vi vil ha flere kunder og…'), false);
  assert.equal(ui.canRejectShownValue('business.companyName', 'Eksempel Bakeri', true), false);
  assert.equal(ui.canRejectShownValue('business.companyName', '   '), false);
  assert.equal(ui.canRejectShownValue('business.openingHours', 'Man-fre 08-16'), false);
  assert.equal(ui.canRejectShownValue('business.language', 'norsk'), false);
  assert.equal(ui.canRejectShownValue('website.sections', 'Hjem'), false);
});

test('a text line shows Avvis for a whole string, not for a clipped one or an opening hours line', () => {
  const render = (line) =>
    renderToStaticMarkup(createElement(ui.WorkshopGuideLineReview, { clientId: client.id, line, onSaved() {} }));
  assert.match(render({ fieldPath: 'business.companyName', status: 'filled', value: 'Eksempel Bakeri' }), />Avvis</);
  const clipped = render({ fieldPath: 'business.businessWhat', status: 'filled', value: `${'ord '.repeat(30).trim()}…` });
  assert.equal(clipped.includes('>Avvis<'), false);
  assert.match(clipped, />Bekreft</);
  const hours = render({ fieldPath: 'business.openingHours', status: 'filled', value: 'Man-fre 08-16' });
  assert.equal(hours.includes('>Avvis<'), false);
  assert.match(hours, />Bekreft</);
  assert.equal(hours.includes('>Ingen<'), false);
});

test('a choice line shows Bekreft only, a list line also Ingen, never Avvis, and an open one has no typed text', () => {
  const render = (line) =>
    renderToStaticMarkup(createElement(ui.WorkshopGuideLineReview, { clientId: client.id, line, onSaved() {} }));
  const filled = render({ fieldPath: 'website.goal.category', status: 'filled', value: 'Ringe oss' });
  assert.match(filled, />Bekreft</);
  assert.equal(filled.includes('>Ingen<'), false);
  assert.equal(filled.includes('>Avvis<'), false);
  const list = render({ fieldPath: 'website.sections', status: 'filled', value: 'Hjem, Kontakt' });
  assert.match(list, />Ingen</);
  assert.equal(list.includes('>Avvis<'), false);
  const open = render({ fieldPath: 'website.domain.setup', status: 'open' });
  assert.equal(open.includes('>Bekreft<'), false);
  assert.equal(open.includes('>Ingen<'), false);
  // A choice line with no value has nothing to confirm: no empty row at all.
  assert.equal(open, '');
  const openList = render({ fieldPath: 'website.sections', status: 'open' });
  assert.match(openList, />Ingen</);
  assert.equal(openList.includes('>Bekreft<'), false);
  const text = render({ fieldPath: 'business.companyName', status: 'filled', value: 'Eksempel Bakeri' });
  assert.match(text, />Avvis</);
  assert.equal(text.includes('>Ingen<'), false);
});

test('a saved note or a reviewed line reads the needs list and the guide again', () => {
  const page = read('app/pages/Admin/sections/WorkshopStepsPage.tsx');
  assert.match(page, /<WorkshopMaterials clientId=\{client\.id\} refreshKey=\{refreshKey\}/);
  assert.match(page, /void refreshGuide\(\)/);
  assert.match(page, /\/workshop\/notes/);
  assert.match(page, /form\.append\('kind', kind\)/);
  assert.match(page, /<NoteBox kind="workshop"/);
  assert.match(page, /setRefreshKey\(\(value\) => value \+ 1\);\s*await loadGuide\(\)/);
  assert.match(page, /onSaved=\{onReviewed\}/);
  assert.match(page, /onReviewed=\{refreshGuide\}/);
  const needs = read('app/pages/Admin/sections/WorkshopNeedsPanel.tsx');
  assert.match(needs, /refreshKey\?: number/);
  assert.match(needs, /\[load, refreshKey\]/);
  const materials = read('app/pages/Admin/sections/WorkshopMaterials.tsx');
  assert.match(materials, /refreshKey\?: number|refreshKey = 0/);
  assert.match(materials, /\[load, refreshKey\]/);
});

test('the guide hook applies only the latest response and nothing after unmount', () => {
  const hook = read('app/pages/Admin/sections/useWorkshopGuide.ts');
  assert.match(hook, /requestId\.current \+= 1/);
  assert.match(hook, /mine === requestId\.current/);
  assert.match(hook, /alive\.current = false/);
  assert.match(hook, /if \(current\(\)\) setGuide\(/);
  assert.match(hook, /if \(current\(\)\) setLoading\(false\)/);
});

const idx = (rows) => Object.fromEntries(rows.map((row) => [row.key, row]));

test('the checklist always gives four open groups in a fixed order, also without lines', () => {
  for (const input of [undefined, null, [], 'x', [null, 3, {}]]) {
    const groups = ui.materialsChecklist(input);
    assert.deepEqual(groups.map((g) => g.key), ['logo', 'products', 'images', 'hours']);
    assert.deepEqual(groups.map((g) => g.label), ['Logo', 'Produkter', 'Bilder', 'Åpningstider']);
    assert.equal(groups.every((g) => g.done === false && g.lines.length === 0), true);
  }
});

test('the checklist marks every group done when the have lines are present', () => {
  const groups = ui.materialsChecklist([
    { id: 'have.logo', title: 'Logo mottatt', detail: '', status: 'filled' },
    { id: 'have.product-count', title: 'Produkter', detail: '5', status: 'filled' },
    { id: 'have.media-count', title: 'Bilder', detail: '3', status: 'filled' },
    { id: 'have.opening-hours', title: 'Åpningstider satt', detail: '', status: 'filled' },
  ]);
  assert.equal(groups.every((g) => g.done), true);
  assert.equal(idx(groups).products.lines[0].text, 'Produkter: 5');
});

test('the checklist keeps every group open when only need and heard lines exist', () => {
  const groups = ui.materialsChecklist([
    { id: 'need.logo', title: 'Mangler logo', status: 'open' },
    { id: 'need.products', title: 'Mangler produkter', status: 'open' },
    { id: 'need.media', title: 'Mangler bilder', status: 'open' },
    { id: 'heard.hours', title: 'Åpningstider nevnt', status: 'open' },
  ]);
  assert.equal(groups.some((g) => g.done), false);
  assert.equal(groups.every((g) => g.lines.length === 1), true);
});

test('the checklist leaves out domain lines and unknown lines', () => {
  const groups = ui.materialsChecklist([
    { id: 'have.domain', title: 'Domene', status: 'filled' },
    { id: 'need.domain', title: 'Mangler domene', status: 'open' },
    { id: 'unknown.x', title: 'Ukjent', status: 'open' },
    { title: 'Uten id' },
  ]);
  assert.equal(groups.flatMap((g) => g.lines).length, 0);
});

test('the checklist drops zero counts so an empty group stays open', () => {
  const groups = idx(ui.materialsChecklist([
    { id: 'have.product-count', title: 'Produkter', detail: '0', status: 'filled' },
    { id: 'have.media-count', title: 'Bilder', detail: '0', status: 'filled' },
    { id: 'have.maker-uploads', title: 'Opplastinger', detail: '0', status: 'filled' },
  ]));
  assert.equal(groups.products.lines.length, 0);
  assert.equal(groups.products.done, false);
  assert.equal(groups.images.lines.length, 0);
  assert.equal(groups.images.done, false);
});

test('a need line counts as done when filled, received or checked, and a received one says so', () => {
  const state = (status) => idx(ui.materialsChecklist([{ id: 'need.logo', title: 'Logo', status }])).logo;
  assert.equal(state('open').done, false);
  assert.equal(state('received').done, true);
  assert.equal(state('received').lines[0].note, 'Mottatt på e-post');
  assert.equal(state('checked').done, true);
  assert.equal(state('checked').lines[0].note, 'Avkrysset');
  assert.equal(state('filled').done, true);
});

test('a group with a have line and an open need line is not done', () => {
  const group = idx(ui.materialsChecklist([
    { id: 'have.media-count', title: 'Bilder', detail: '2' },
    { id: 'need.media', title: 'Mangler bilder', status: 'open' },
  ])).images;
  assert.equal(group.lines.length, 2);
  assert.equal(group.done, false);
});

test('the Materialer component renders the four groups and the hint before data arrives', () => {
  const html = renderToStaticMarkup(createElement(ui.WorkshopMaterials, { clientId: client.id }));
  assert.match(html, /Henter/);
  for (const label of ['Logo', 'Produkter', 'Bilder', 'Åpningstider']) assert.match(html, new RegExp(label));
  assert.match(html, /data-materials-hint/);
  assert.match(html, /Noter dem i notatfeltet under\./);
  assert.equal(html.includes('Endringsliste'), false);
});

test('the guide is read, and read again after a note, only on step 2', () => {
  assert.equal(ui.guideNeeded(1), false);
  assert.equal(ui.guideNeeded(2), true);
  assert.equal(ui.guideNeeded(3), false);
  assert.equal(ui.refreshesAfterNote(1), false);
  assert.equal(ui.refreshesAfterNote(2), true);
  assert.equal(ui.refreshesAfterNote(3), false);
  const page = read('app/pages/Admin/sections/WorkshopStepsPage.tsx');
  assert.match(page, /useWorkshopGuide\(client\.id, guideNeeded\(step\)\)/);
  assert.match(page, /if \(refreshesAfterNote\(step\)\) void refreshGuide\(\)/);
  const hook = read('app/pages/Admin/sections/useWorkshopGuide.ts');
  assert.match(hook, /if \(!enabled\) return undefined/);
});
