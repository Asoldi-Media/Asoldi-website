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
  assert.match(three, /Vis siste meldinger/);
  // nothing is read before the click, so no list and no empty text yet
  assert.equal(three.includes('data-step-message>'), false);
  assert.equal(three.includes('Ingen meldinger ennå'), false);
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
  assert.match(src, /\{open && showMessages \? \(/);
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
  assert.equal(src.split('<AdminCardComms').length - 1, 2);
  assert.equal(src.split('<StepsButton onClick={onSteg} />').length - 1, 2);
  assert.match(src, /<StepsButton onClick=\{onSteg\} \/>[\s\S]{0,400}<AdminCardComms\s+client=\{client\}\s+unread=\{thread\?\.unreadForAdmin \|\| 0\}/);
  assert.match(src, /onIteration=\{\(\) => openIteration\(entry\.id\)\}/);
  assert.match(src, /onIteration=\{\(\) => openIteration\(client\.id\)\}/);
  assert.equal(/openSteps\([^)]*, 3\)/.test(src), false);
  assert.match(src, /data-admin-card-actions/);
  assert.equal(src.includes('DeveloperRequestThread'), false);
  // the unread count comes from the list the board already loads
  assert.match(src, /\/admin\/dev-requests/);
});

test('step 3 reuses the thread hook and adds no route or timer of its own', () => {
  const page = read('app/pages/Admin/sections/WorkshopStepsPage.tsx');
  assert.match(page, /function MeetingMessages/);
  assert.match(page, /available && asked && !open/);
  assert.match(page, /lastThreadMessages\(messages\)/);
  assert.match(page, /Åpne meldinger/);
  assert.match(page, /<MeetingMessages client=\{client\}[^>]*\/>\s*<NoteBox kind="iteration"/);
  assert.equal(/dev-requests/.test(page), false);
  const hook = read('app/pages/Admin/sections/useClientThread.ts');
  assert.match(hook, /fetchThread\(/);
  assert.match(hook, /if \(!enabled \|\| !salesClientId\)/);
  assert.match(hook, /createThreadReader\(/);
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

// ---- fix round: read only after the click, SSU, badge, robustness ----

const flush = () => new Promise((resolve) => setImmediate(resolve));

function fakeTimers() {
  const timers = new Map();
  let next = 1;
  return {
    setTimer(fn) {
      const id = next++;
      timers.set(id, fn);
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    count: () => timers.size,
    tick: () => [...timers.values()].forEach((fn) => fn()),
  };
}

test('a thread is only read when it is enabled, which needs the click', () => {
  const { shouldFetchThread } = helpers;
  assert.equal(shouldFetchThread({ salesClientId: 'c1' }), false);
  assert.equal(shouldFetchThread({ salesClientId: 'c1', enabled: false }), false);
  assert.equal(shouldFetchThread({ salesClientId: 'c1', enabled: 'yes' }), false);
  assert.equal(shouldFetchThread({ salesClientId: 'c1', enabled: true }), true);
  assert.equal(shouldFetchThread({ salesClientId: '', enabled: true }), false);
  assert.equal(shouldFetchThread({ salesClientId: 5, enabled: true }), false);
  assert.equal(shouldFetchThread({ salesClientId: 'c1', enabled: true, visible: false }), false);
  assert.equal(shouldFetchThread({ salesClientId: 'c1', enabled: true, blocked: true }), false);
  assert.doesNotThrow(() => shouldFetchThread(null));
  assert.equal(shouldFetchThread(undefined), false);
});

test('the thread reader makes no request before start, then reads once and on the timer', async () => {
  const { createThreadReader } = helpers;
  const timers = fakeTimers();
  const calls = [];
  let visible = true;
  let loaded = 0;
  const reader = createThreadReader({
    salesClientId: 'c1',
    fetchThread: async (id) => {
      calls.push(id);
      return { messages: [{ id: 'a', text: 'Hei', at: '2026-01-01T10:00:00.000Z' }] };
    },
    onLoaded: () => { loaded += 1; },
    isVisible: () => visible,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  await flush();
  timers.tick();
  await flush();
  assert.equal(calls.length, 0, 'nothing is read before start');
  assert.equal(timers.count(), 0, 'no timer before start');
  assert.deepEqual(reader.getState().messages, []);
  reader.start();
  await flush();
  assert.deepEqual(calls, ['c1']);
  assert.equal(reader.getState().messages.length, 1);
  assert.equal(loaded, 1);
  timers.tick();
  await flush();
  assert.equal(calls.length, 2, 'the timer reads again while visible');
  visible = false;
  timers.tick();
  await flush();
  assert.equal(calls.length, 2, 'a hidden page is not read');
  visible = true;
  timers.tick();
  await flush();
  assert.equal(calls.length, 3);
  assert.equal(loaded, 1, 'the loaded callback runs once');
  reader.stop();
  assert.equal(timers.count(), 0);
  timers.tick();
  await flush();
  assert.equal(calls.length, 3);
});

test('the thread reader does not start without a client id', async () => {
  const timers = fakeTimers();
  let calls = 0;
  const reader = helpers.createThreadReader({
    salesClientId: '',
    fetchThread: async () => { calls += 1; return { messages: [] }; },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  reader.start();
  await flush();
  assert.equal(calls, 0);
  assert.equal(timers.count(), 0);
});

test('isFinalThreadStatus stops on 400, 401, 403 and 404 and on nothing else', () => {
  const { isFinalThreadStatus } = helpers;
  for (const status of [400, 401, 403, 404, '401', '403', '404']) {
    assert.equal(isFinalThreadStatus(status), true, String(status));
  }
  for (const status of [200, 402, 405, 408, 429, 500, 502, 503, null, '', 'abc']) {
    assert.equal(isFinalThreadStatus(status), false, String(status));
  }
});

test('a 400 answer stops the polling for good', async () => {
  const { createThreadReader, isFinalThreadStatus } = helpers;
  assert.equal(isFinalThreadStatus(400), true);
  assert.equal(isFinalThreadStatus('400'), true);
  assert.equal(isFinalThreadStatus(500), false);
  assert.equal(isFinalThreadStatus(undefined), false);
  const timers = fakeTimers();
  let calls = 0;
  let loaded = 0;
  const reader = createThreadReader({
    salesClientId: 'c1',
    fetchThread: async () => {
      calls += 1;
      throw Object.assign(new Error('SSU-kunder har ikke utviklertråd.'), { status: 400 });
    },
    onLoaded: () => { loaded += 1; },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  reader.start();
  await flush();
  assert.equal(calls, 1);
  assert.equal(timers.count(), 0, 'the timer is gone');
  assert.equal(reader.getState().blocked, true);
  assert.equal(reader.getState().loading, false);
  assert.match(reader.getState().error, /SSU/);
  timers.tick();
  await flush();
  assert.equal(calls, 1);
  assert.equal(loaded, 0);
  // another kind of failure keeps the timer so a later read can recover
  const timers2 = fakeTimers();
  let n = 0;
  const flaky = createThreadReader({
    salesClientId: 'c2',
    fetchThread: async () => {
      n += 1;
      if (n === 1) throw new Error('nett');
      return { messages: [{ id: 'x', text: 'ok', at: '2026-01-01T10:00:00.000Z' }] };
    },
    setTimer: timers2.setTimer,
    clearTimer: timers2.clearTimer,
  });
  flaky.start();
  await flush();
  assert.equal(timers2.count(), 1);
  timers2.tick();
  await flush();
  assert.equal(flaky.getState().messages.length, 1);
  assert.equal(flaky.getState().error, '');
});

test('the hook state is empty when disabled or for another client', () => {
  const { visibleThreadState } = helpers;
  const state = { key: 'c1', messages: [{ id: 'a' }], loading: false, error: '' };
  assert.equal(visibleThreadState(state, { salesClientId: 'c1', enabled: true }).messages.length, 1);
  assert.deepEqual(visibleThreadState(state, { salesClientId: 'c1', enabled: false }).messages, []);
  assert.deepEqual(visibleThreadState(state, { salesClientId: 'c1' }).messages, []);
  const other = visibleThreadState(state, { salesClientId: 'c2', enabled: true });
  assert.deepEqual(other.messages, []);
  assert.equal(other.loading, true);
  for (const junk of [undefined, null, 4, 'x', [], { key: 'c1', messages: 'no', error: 5 }]) {
    assert.doesNotThrow(() => visibleThreadState(junk, { salesClientId: 'c1', enabled: true }));
    assert.ok(Array.isArray(visibleThreadState(junk, { salesClientId: 'c1', enabled: true }).messages));
  }
  assert.doesNotThrow(() => visibleThreadState(state, null));
  const hook = read('app/pages/Admin/sections/useClientThread.ts');
  assert.match(hook, /visibleThreadState\(/);
  assert.match(hook, /setState\(EMPTY\(salesClientId/);
});

test('SSU clients get no Meldinger button and no step 3 messages block', () => {
  const { hasMessageThread } = helpers;
  assert.equal(hasMessageThread(baseClient), true);
  assert.equal(hasMessageThread({ ...baseClient, product: 'asoldi' }), true);
  assert.equal(hasMessageThread({ ...baseClient, product: 'ssu' }), false);
  assert.equal(hasMessageThread({ ...baseClient, product: ' SSU ' }), false);
  for (const junk of [undefined, null, 3, 'x', [], { product: 7 }]) {
    assert.doesNotThrow(() => hasMessageThread(junk));
  }
  const ssu = { ...baseClient, product: 'ssu', makerRun: { runId: 'run-9' } };
  const card = renderToStaticMarkup(createElement(ui.AdminCardComms, { client: ssu, unread: 2, onIteration() {} }));
  assert.equal(card.includes('data-open-messages'), false);
  assert.equal(card.includes('Meldinger'), false);
  assert.equal(card.includes('data-thread-unread'), false);
  const ssuNoRun = renderToStaticMarkup(createElement(ui.AdminCardComms, { client: { ...baseClient, product: 'ssu' }, unread: 0, onIteration() {} }));
  assert.equal(ssuNoRun.includes('data-admin-card-comms'), false);
  const page = renderToStaticMarkup(
    createElement(ui.WorkshopStepsPage, { client: ssu, step: 3, onStep() {}, onClose() {}, onClient() {}, onDeskEmail() {} }),
  );
  assert.equal(page.includes('data-step-messages'), false);
  assert.equal(page.includes('Vis siste meldinger'), false);
  assert.match(page, /data-note-box="iteration"/);
});

test('step 3 offers the click with the unread label when the page has a count', () => {
  const render = (unread) => renderToStaticMarkup(
    createElement(ui.WorkshopStepsPage, { client: baseClient, step: 3, unread, onStep() {}, onClose() {}, onClient() {}, onDeskEmail() {} }),
  );
  const withUnread = render(2);
  assert.match(withUnread, /Vis siste meldinger/);
  assert.match(withUnread, /2 uleste/);
  assert.match(withUnread, /data-show-latest-messages/);
  const none = render(0);
  assert.equal(none.includes('uleste'), false);
  assert.match(none, /Vis siste meldinger/);
});

test('opening a thread clears the shown count for that client only', () => {
  const { clearThreadUnread } = helpers;
  const map = {
    c1: { salesClientId: 'c1', unreadForAdmin: 3, lastKindLabel: 'Endring' },
    c2: { salesClientId: 'c2', unreadForAdmin: 1 },
  };
  const next = clearThreadUnread(map, 'c1');
  assert.equal(next.c1.unreadForAdmin, 0);
  assert.equal(next.c1.lastKindLabel, 'Endring');
  assert.equal(next.c2.unreadForAdmin, 1);
  assert.equal(map.c1.unreadForAdmin, 3, 'the input is not changed');
  assert.equal(clearThreadUnread(map, 'c9'), map);
  assert.equal(clearThreadUnread(next, 'c1'), next);
  for (const junk of [undefined, null, 3, 'x', []]) {
    assert.doesNotThrow(() => clearThreadUnread(junk, 'c1'));
    assert.doesNotThrow(() => clearThreadUnread(map, junk));
  }
  // wiring: the card and the page report the open and the load, and the board refreshes the list
  const comms = read('app/pages/Admin/sections/AdminCardComms.tsx');
  assert.match(comms, /if \(!open\) onThreadOpened\?\.\(client\.id\)/);
  assert.match(comms, /onLoaded=\{\(\) => onThreadLoaded\?\.\(client\.id\)\}/);
  const page = read('app/pages/Admin/sections/WorkshopStepsPage.tsx');
  assert.match(page, /onThreadOpened\?\.\(client\.id\)/);
  assert.match(page, /onThreadLoaded\?\.\(client\.id\)/);
  const board = read('app/pages/Admin/sections/AdminBoardSection.tsx');
  assert.match(board, /clearThreadUnread\(prev, clientId\)/);
  assert.match(board, /refreshThreadList[\s\S]{0,160}void loadThreads\(\)/);
  assert.equal(board.split('onThreadOpened={clearThreadBadge}').length - 1, 3);
  assert.equal(board.split('onThreadLoaded={refreshThreadList}').length - 1, 3);
  const panel = read('app/pages/developer/DeveloperRequestThread.tsx');
  assert.match(panel, /onLoaded\?: \(\) => void/);
  assert.match(panel, /failure\.status = response\.status/);
});

test('hostile counts never throw and read as zero', () => {
  const { unreadCountLabel, hasUnread } = helpers;
  const hostile = [
    Symbol('x'),
    { valueOf() { throw new Error('boom'); } },
    { valueOf: () => 5 },
    { [Symbol.toPrimitive]() { throw new Error('boom'); } },
    () => 3,
    10n,
    Object.create(null),
  ];
  for (const value of hostile) {
    assert.doesNotThrow(() => unreadCountLabel(value));
    assert.doesNotThrow(() => hasUnread(value));
    assert.equal(unreadCountLabel(value), '0');
    assert.equal(hasUnread(value), false);
  }
  assert.equal(unreadCountLabel('4'), '4 uleste');
  assert.equal(unreadCountLabel(2.9), '2 uleste');
});

test('a message without a valid time keeps its place and is not dropped', () => {
  const { lastThreadMessages } = helpers;
  const ids = (list) => list.map((m) => m.id);
  // the newest message in the input has no time: it stays last
  const lastNoTime = [
    { id: 'a', text: 'a', at: '2026-01-01T10:00:00.000Z' },
    { id: 'b', text: 'b', at: '2026-01-01T11:00:00.000Z' },
    { id: 'c', text: 'c', at: '2026-01-01T12:00:00.000Z' },
    { id: 'd', text: 'd' },
  ];
  assert.deepEqual(ids(lastThreadMessages(lastNoTime)), ['b', 'c', 'd']);
  assert.deepEqual(ids(lastThreadMessages([...lastNoTime.slice(0, 3), { id: 'e', text: 'e', at: 'not a date' }])), ['b', 'c', 'e']);
  // valid times are still ordered among their own slots, the invalid one stays between
  const mixed = [
    { id: 'x2', text: 'x', at: '2026-01-01T12:00:00.000Z' },
    { id: 'n', text: 'n', at: 7 },
    { id: 'x1', text: 'x', at: '2026-01-01T09:00:00.000Z' },
  ];
  assert.deepEqual(ids(lastThreadMessages(mixed)), ['x1', 'n', 'x2']);
  // all without time: input order
  assert.deepEqual(ids(lastThreadMessages([{ id: 'p', text: 'p' }, { id: 'q', text: 'q' }, { id: 'r', text: 'r' }, { id: 's', text: 's' }])), ['q', 'r', 's']);
});

test('the board builds the iteration link from the helper', () => {
  const { iterationSearchParams, iterationStepsTarget } = helpers;
  const next = iterationSearchParams(new URLSearchParams('fane=kunder&steg=old&trinn=1'), 'c-comms-1');
  assert.equal(next.get('steg'), 'c-comms-1');
  assert.equal(next.get('trinn'), '3');
  assert.equal(next.get('fane'), 'kunder');
  assert.deepEqual(
    { steg: next.get('steg'), trinn: next.get('trinn') },
    iterationStepsTarget('c-comms-1'),
  );
  assert.equal(iterationSearchParams(new URLSearchParams(), ''), null);
  assert.equal(iterationSearchParams(undefined, 'c1').get('trinn'), '3');
  assert.equal(iterationSearchParams('a=1', 'c1').get('a'), '1');
  assert.equal(iterationSearchParams({}, 7), null);
  const src = read('app/pages/Admin/sections/AdminBoardSection.tsx');
  assert.match(src, /function openIteration\(id: string\) \{\s+const next = iterationSearchParams\(searchParams, id\);\s+if \(next\) setSearchParams\(next, \{ replace: true \}\);/);
});
