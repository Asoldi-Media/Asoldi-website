// Admin card: Meldinger button, Iterasjonsmøte button, and the last messages on step 3.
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

const read = (rel) => readFileSync(join(root, rel), 'utf8');
const helpersFile = join(root, 'lib/admin-comms.js');
const helpersExist = existsSync(helpersFile);
const helpers = helpersExist ? await import(pathToFileURL(helpersFile).href) : {};

const esbuild = (await import('esbuild')).default;
const { createElement } = await import('react');
const { renderToStaticMarkup } = await import('react-dom/server');

const bundleDir = join(root, 'build', 'admin-comms');
mkdirSync(bundleDir, { recursive: true });
const commsFile = join(sections, 'AdminCardComms.tsx');
const commsExists = existsSync(commsFile);
let ui = {};
if (commsExists) {
  const bundled = await esbuild.build({
    stdin: {
      sourcefile: 'admin-comms-entry.tsx',
      resolveDir: root,
      loader: 'tsx',
      contents: [
        "export { AdminCardComms } from './app/pages/Admin/sections/AdminCardComms';",
        "export { WorkshopStepsPage } from './app/pages/Admin/sections/WorkshopStepsPage';",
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

const baseClient = {
  id: 'c-comms-1',
  businessName: 'Eksempel Bakeri',
  contactPerson: 'Kari Eksempel',
  contactEmail: 'kari@example.invalid',
  contactPhone: '22 00 00 12',
  meetingPlace: 'Oslo',
  industry: 'Bakeri',
  notes: '',
  portalTierId: 'tier-1-standard',
  workshop: { notes: [] },
};

// ---- helpers (behaviour) ----

test('the helper module exists and exports the card helpers', () => {
  assert.equal(helpersExist, true);
  for (const name of ['unreadCountLabel', 'hasUnread', 'showIterationMeeting', 'iterationStepsTarget', 'senderLabel', 'roleLabel', 'lastThreadMessages']) {
    assert.equal(typeof helpers[name], 'function', name);
  }
});

test('unread count label: zero, one, many, capped, junk', () => {
  const { unreadCountLabel, hasUnread } = helpers;
  assert.equal(unreadCountLabel(0), '0');
  assert.equal(unreadCountLabel(1), '1 ulest');
  assert.equal(unreadCountLabel(2), '2 uleste');
  assert.equal(unreadCountLabel('7'), '7 uleste');
  assert.equal(unreadCountLabel(99), '99 uleste');
  assert.equal(unreadCountLabel(100), '99+ uleste');
  for (const junk of [undefined, null, NaN, -4, 'abc', {}, [], Infinity]) {
    assert.doesNotThrow(() => unreadCountLabel(junk));
  }
  assert.equal(unreadCountLabel(undefined), '0');
  assert.equal(unreadCountLabel(-3), '0');
  assert.equal(hasUnread(3), true);
  assert.equal(hasUnread(0), false);
  assert.equal(hasUnread(null), false);
});

test('Iterasjonsmøte shows with a run or a site preview, otherwise not', () => {
  const { showIterationMeeting, iterationStepsTarget } = helpers;
  assert.equal(showIterationMeeting(baseClient), false);
  assert.equal(showIterationMeeting({ ...baseClient, makerRun: { runId: 'run-1' } }), true);
  assert.equal(showIterationMeeting({ ...baseClient, makerRun: { previewUrl: 'https://preview.example.invalid/a' } }), true);
  assert.equal(showIterationMeeting({ ...baseClient, websiteImport: { previewUrl: 'https://preview.example.invalid/b' } }), true);
  assert.equal(showIterationMeeting({ ...baseClient, makerRun: { runId: '  ' }, websiteImport: { previewUrl: '' } }), false);
  for (const junk of [undefined, null, 5, 'x', [], { makerRun: 'x' }, { makerRun: { runId: 7 } }]) {
    assert.equal(showIterationMeeting(junk), false);
  }
  assert.deepEqual(iterationStepsTarget('c-comms-1'), { steg: 'c-comms-1', trinn: '3' });
  assert.equal(iterationStepsTarget(''), null);
  assert.equal(iterationStepsTarget(undefined), null);
  assert.equal(iterationStepsTarget({}), null);
});

test('sender labels use the author label, else the role', () => {
  const { senderLabel, roleLabel } = helpers;
  assert.equal(roleLabel('admin'), 'Admin');
  assert.equal(roleLabel('developer'), 'Utvikler');
  assert.equal(roleLabel('client'), 'Kunde');
  assert.equal(roleLabel('other'), 'Ukjent');
  assert.equal(senderLabel({ authorLabel: 'Ola Eksempel', authorRole: 'developer' }), 'Ola Eksempel');
  assert.equal(senderLabel({ authorRole: 'developer' }), 'Utvikler');
  assert.equal(senderLabel({ authorLabel: '   ', authorRole: 'admin' }), 'Admin');
  assert.equal(senderLabel(null), 'Ukjent');
  assert.equal(senderLabel('x'), 'Ukjent');
  assert.ok(senderLabel({ authorLabel: 'a'.repeat(200) }).length <= 61);
});

test('last three messages: newest last, oldest dropped, empty ones skipped', () => {
  const { lastThreadMessages } = helpers;
  const messages = [
    { id: 'm1', text: 'En', authorRole: 'admin', at: '2026-01-01T10:00:00.000Z' },
    { id: 'm2', text: 'To', authorRole: 'developer', at: '2026-01-01T11:00:00.000Z' },
    { id: 'm3', text: '', files: [], authorRole: 'admin', at: '2026-01-01T11:30:00.000Z' },
    { id: 'm4', text: 'Tre', authorLabel: 'Ola Eksempel', authorRole: 'developer', at: '2026-01-01T12:00:00.000Z' },
    { id: 'm5', text: 'Fire', authorRole: 'admin', at: '2026-01-01T13:00:00.000Z' },
  ];
  const last = lastThreadMessages(messages);
  assert.deepEqual(last.map((m) => m.id), ['m2', 'm4', 'm5']);
  assert.equal(last[1].sender, 'Ola Eksempel');
  assert.equal(last[1].role, 'Utvikler');
  assert.equal(last[2].sender, 'Admin');
  assert.equal(last[2].at, '2026-01-01T13:00:00.000Z');
  // out of order input is sorted by time
  const shuffled = [messages[4], messages[0], messages[1], messages[3]];
  assert.deepEqual(lastThreadMessages(shuffled).map((m) => m.id), ['m2', 'm4', 'm5']);
  assert.deepEqual(lastThreadMessages(messages, 1).map((m) => m.id), ['m5']);
  assert.deepEqual(lastThreadMessages(messages, 0), []);
  // file-only message is kept with its count
  const withFile = lastThreadMessages([{ id: 'f1', text: '', files: [{}, {}], authorRole: 'client', at: '2026-02-01T10:00:00.000Z' }]);
  assert.equal(withFile.length, 1);
  assert.equal(withFile[0].fileCount, 2);
  // long text is shortened
  const long = lastThreadMessages([{ id: 'l', text: 'x'.repeat(1000), authorRole: 'admin', at: '2026-02-01T10:00:00.000Z' }]);
  assert.ok(long[0].text.length <= 401);
});

test('junk input never throws', () => {
  const { lastThreadMessages, senderLabel, showIterationMeeting, unreadCountLabel } = helpers;
  const junk = [undefined, null, 0, 1, 'text', true, {}, [], [null, undefined, 3, 'x', [], {}], [{ at: 5, text: 7 }], [{ text: 'a', at: 'not a date' }, { text: 'b', at: '2026-01-01T00:00:00.000Z' }]];
  for (const value of junk) {
    assert.doesNotThrow(() => lastThreadMessages(value));
    assert.ok(Array.isArray(lastThreadMessages(value)));
    assert.doesNotThrow(() => senderLabel(value));
    assert.doesNotThrow(() => showIterationMeeting(value));
    assert.doesNotThrow(() => unreadCountLabel(value));
  }
  for (const limit of [undefined, null, 'x', -1, NaN, 2.7]) {
    assert.doesNotThrow(() => lastThreadMessages([{ text: 'a', at: '2026-01-01T00:00:00.000Z' }], limit));
  }
  // an invalid time sorts as oldest and shows no time
  const mixed = lastThreadMessages([{ id: 'a', text: 'a', at: 'not a date' }, { id: 'b', text: 'b', at: '2026-01-01T00:00:00.000Z' }]);
  assert.deepEqual(mixed.map((m) => m.id), ['a', 'b']);
  assert.equal(mixed[0].at, '');
});

// ---- rendering ----

test('the card buttons render: Meldinger with the count, Iterasjonsmøte only with a run or preview', () => {
  assert.equal(commsExists, true);
  const noRun = renderToStaticMarkup(createElement(ui.AdminCardComms, { client: baseClient, unread: 0, onIteration() {} }));
  assert.match(noRun, /Meldinger/);
  assert.match(noRun, /data-open-messages/);
  assert.equal(noRun.includes('data-open-iteration'), false);
  assert.equal(noRun.includes('Iterasjonsmøte'), false);
  assert.equal(noRun.includes('data-thread-unread'), false);

  const withRun = renderToStaticMarkup(
    createElement(ui.AdminCardComms, { client: { ...baseClient, makerRun: { runId: 'run-1' } }, unread: 3, onIteration() {} }),
  );
  assert.match(withRun, /Iterasjonsmøte/);
  assert.match(withRun, /data-open-iteration/);
  assert.match(withRun, /3 uleste/);
  assert.match(withRun, /data-thread-unread="3"/);
  // the thread panel is not mounted before the button is pressed
  assert.equal(withRun.includes('data-request-thread'), false);
});

test('step 3 shows the messages block above the iteration notes, step 1 does not', () => {
  assert.equal(commsExists, true);
  const render = (step) => renderToStaticMarkup(
    createElement(ui.WorkshopStepsPage, { client: baseClient, step, onStep() {}, onClose() {}, onClient() {}, onDeskEmail() {} }),
  );
  const three = render(3);
  assert.match(three, /data-step-messages/);
  assert.match(three, /Åpne meldinger/);
  assert.match(three, /Ingen meldinger ennå/);
  const messagesAt = three.indexOf('data-step-messages');
  const notesAt = three.indexOf('data-note-box="iteration"');
  assert.ok(messagesAt >= 0);
  assert.ok(notesAt > 0, 'iteration notes box is on step 3');
  assert.ok(messagesAt < notesAt, 'messages come before the iteration notes');
  assert.equal(render(1).includes('data-step-messages'), false);
});

// ---- static checks ----

test('the card component opens the shared thread panel read-only for commits, lazily', () => {
  assert.equal(commsExists, true);
  const src = read('app/pages/Admin/sections/AdminCardComms.tsx');
  assert.match(src, /<RequestThreadPanel/);
  assert.match(src, /allowCommit=\{false\}/);
  assert.match(src, /authHeaders=\{authHeaders\(\)\}/);
  assert.match(src, /\{open \? \(/);
  assert.match(src, /data-open-messages/);
  assert.match(src, /data-open-iteration/);
  assert.match(src, />\s*Meldinger\s*</s);
  assert.match(src, /Iterasjonsmøte/);
  assert.equal(/\bfetch\(/.test(src), false);
  assert.equal(/setInterval/.test(src), false);
});

test('the board places the buttons after Steg in both cards and opens step 3', () => {
  const src = read('app/pages/Admin/sections/AdminBoardSection.tsx');
  assert.match(src, /import \{ AdminCardComms \} from '\.\/AdminCardComms'/);
  assert.equal(src.split('<AdminCardComms ').length - 1, 2);
  assert.equal(src.split('<StepsButton onClick={onSteg} />').length - 1, 2);
  assert.match(src, /<StepsButton onClick=\{onSteg\} \/>[\s\S]{0,400}<AdminCardComms client=\{client\} unread=\{thread\?\.unreadForAdmin \|\| 0\}/);
  assert.match(src, /onIteration=\{\(\) => openSteps\(entry\.id, 3\)\}/);
  assert.match(src, /onIteration=\{\(\) => openSteps\(client\.id, 3\)\}/);
  assert.match(src, /data-admin-card-actions/);
  assert.equal(src.includes('DeveloperRequestThread'), false);
  // the unread count comes from the list the board already loads
  assert.match(src, /\/admin\/dev-requests/);
});

test('step 3 reuses the thread hook and adds no route or timer of its own', () => {
  const page = read('app/pages/Admin/sections/WorkshopStepsPage.tsx');
  assert.match(page, /function MeetingMessages/);
  assert.match(page, /useClientThread\(client\.id, !open\)/);
  assert.match(page, /lastThreadMessages\(messages\)/);
  assert.match(page, /Åpne meldinger/);
  assert.match(page, /<MeetingMessages client=\{client\} \/>\s*<NoteBox kind="iteration"/);
  assert.equal(/dev-requests/.test(page), false);
  const hook = read('app/pages/Admin/sections/useClientThread.ts');
  assert.match(hook, /fetchThread\(/);
  assert.match(hook, /REFRESH_MS = 30_000/);
  assert.match(hook, /if \(!enabled/);
  assert.match(hook, /clearInterval/);
  assert.equal(/\/api\//.test(hook), false);
});

test('new files: no top-level await, no outbound call at load, public-safe wording', () => {
  const files = [
    'lib/admin-comms.js',
    'app/pages/Admin/sections/AdminCardComms.tsx',
    'app/pages/Admin/sections/useClientThread.ts',
  ];
  for (const file of files) {
    const src = read(file);
    assert.equal(/^await\s/m.test(src), false, `${file} top-level await`);
    assert.equal(/^(?:fetch|axios)\(/m.test(src), false, `${file} outbound at load`);
    assert.equal(/\b(wave|ticket|grok|cursor|claude|workflow|track)\b/i.test(src), false, `${file} wording`);
  }
  const helpersSrc = read('lib/admin-comms.js');
  assert.equal(/\b(fetch|localStorage|window|document|process)\b/.test(helpersSrc), false);
});
