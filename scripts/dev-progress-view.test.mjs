import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEV_PROGRESS_GENERIC_ERROR,
  DEV_PROGRESS_STEPS,
  devProgressDisplayLabel,
  devProgressHeadline,
  devProgressView,
  mapDevProgressStatus,
  safeDevPreviewPath,
  trimDevProgressError,
} from '../lib/dev-progress-view.js';

const CONTACT_FIELDS = {
  salesContact: { name: 'Kari Test', email: 'kari@example.invalid', phone: '22 00 00 01' },
  salesAddress: 'Testveien 1, 0000 Teststed',
  contactEmail: 'kari@example.invalid',
  contactPhone: '22 00 00 02',
  contactPerson: 'Kari Test',
  email: 'kari@example.invalid',
  phone: '22 00 00 03',
};

function sampleRun(extra = {}) {
  return {
    runId: 'run-1',
    ...CONTACT_FIELDS,
    steps: {
      '1': 'ready',
      '1.5': { status: 'ready', updatedAt: '2026-01-02T10:00:00.000Z' },
      '2': { status: 'running', substeps: { 'generate-text': 'ready' } },
      '3': 'idle',
    },
    cms: 'partial',
    statusUpdatedAt: '2026-01-03T08:30:00Z',
    previewUrl: '/preview/run-1/index.html',
    ...extra,
  };
}

test('the helper returns exactly the fixed field set', () => {
  const view = devProgressView(sampleRun());
  assert.deepEqual(Object.keys(view).sort(), ['previewPath', 'steps', 'updatedAt']);
  assert.deepEqual(view.steps.map((step) => step.key), ['1', '1.5', '2', 'cms', '3']);
  for (const step of view.steps) {
    assert.deepEqual(Object.keys(step).sort(), ['error', 'key', 'status', 'updatedAt']);
  }
});

test('contact fields never reach the output, anywhere', () => {
  const view = devProgressView(sampleRun({
    steps: {
      '1': { status: 'failed', error: 'kari@example.invalid sa nei', salesContact: { email: 'kari@example.invalid' } },
    },
  }));
  const json = JSON.stringify(view);
  for (const needle of ['salesContact', 'salesAddress', 'contactEmail', 'contactPhone', 'contactPerson', 'Kari', 'kari@', 'Testveien', '22 00 00']) {
    assert.ok(!json.includes(needle), `output must not contain ${needle}`);
  }
});

test('status mapping covers the six states and synonyms', () => {
  const view = devProgressView(sampleRun());
  const byKey = Object.fromEntries(view.steps.map((step) => [step.key, step.status]));
  assert.deepEqual(byKey, { '1': 'ready', '1.5': 'ready', '2': 'running', '3': 'idle', cms: 'partial' });
  assert.equal(mapDevProgressStatus('done'), 'ready');
  assert.equal(mapDevProgressStatus('In_Progress'), 'running');
  assert.equal(mapDevProgressStatus('error'), 'failed');
  assert.equal(mapDevProgressStatus('outdated'), 'stale');
  assert.equal(mapDevProgressStatus({ status: 'partial' }), 'partial');
  assert.equal(mapDevProgressStatus('something else'), 'idle');
  assert.equal(mapDevProgressStatus(undefined), 'idle');
});

test('inherited object keys are not statuses', () => {
  for (const token of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
    assert.equal(mapDevProgressStatus(token), 'idle', token);
    assert.equal(mapDevProgressStatus({ status: token }), 'idle', token);
  }
  const view = devProgressView({ steps: { '1': 'constructor', '2': { status: '__proto__' } }, cms: 'toString' });
  assert.ok(view.steps.every((step) => step.status === 'idle'));
});

test('step times and the run time are normalised', () => {
  const view = devProgressView(sampleRun());
  assert.equal(view.steps[1].updatedAt, '2026-01-02T10:00:00.000Z');
  assert.equal(view.updatedAt, '2026-01-03T08:30:00.000Z');
  assert.equal(devProgressView(sampleRun({ statusUpdatedAt: 'not a date' })).updatedAt, '2026-01-02T10:00:00.000Z');
});

test('failed steps show a generic text, never the raw sentence', () => {
  const raw = 'Kunne ikke finne Kari Test på Testveien 1';
  const view = devProgressView({ steps: { '1': { status: 'failed', error: raw }, '2': { status: 'ready', error: 'old problem' } } });
  assert.equal(view.steps[0].error, DEV_PROGRESS_GENERIC_ERROR);
  assert.equal(DEV_PROGRESS_GENERIC_ERROR, 'Steget feilet. Se loggen i Maker.');
  assert.equal(view.steps[1].error, '');
  assert.ok(!JSON.stringify(view).includes('Kari'));
  assert.ok(!JSON.stringify(view).includes('Testveien'));
  assert.equal(trimDevProgressError('Ring 22 00 00 04 eller skriv kari@example.invalid'), DEV_PROGRESS_GENERIC_ERROR);
  assert.equal(trimDevProgressError({ message: ' kort ' }), DEV_PROGRESS_GENERIC_ERROR);
  assert.equal(trimDevProgressError(42), DEV_PROGRESS_GENERIC_ERROR);
  assert.equal(trimDevProgressError(undefined), DEV_PROGRESS_GENERIC_ERROR);
  assert.ok(trimDevProgressError('x'.repeat(500)).length <= 80);
});

test('a known-safe error code is kept next to the generic text', () => {
  assert.equal(
    devProgressView({ steps: { '1': { status: 'failed', errorCode: 'PREVIEW_CSS_MISSING', error: 'Kari Test mangler' } } }).steps[0].error,
    `${DEV_PROGRESS_GENERIC_ERROR} (PREVIEW_CSS_MISSING)`,
  );
  assert.equal(trimDevProgressError({ code: 'Kari Test' }), DEV_PROGRESS_GENERIC_ERROR);
  assert.equal(trimDevProgressError({ code: `A${'B'.repeat(60)}` }), DEV_PROGRESS_GENERIC_ERROR);
});

test('only a code-shaped value is kept: an underscore or a digit is required', () => {
  const code = (value) => trimDevProgressError({ errorCode: value });
  assert.equal(code('HANSEN'), DEV_PROGRESS_GENERIC_ERROR);
  assert.equal(code('KARI'), DEV_PROGRESS_GENERIC_ERROR);
  assert.equal(code('MAKER_TIMEOUT'), `${DEV_PROGRESS_GENERIC_ERROR} (MAKER_TIMEOUT)`);
  assert.equal(code('E500'), `${DEV_PROGRESS_GENERIC_ERROR} (E500)`);
  assert.equal(trimDevProgressError('HANSEN'), DEV_PROGRESS_GENERIC_ERROR);
  assert.equal(trimDevProgressError('MAKER_TIMEOUT'), `${DEV_PROGRESS_GENERIC_ERROR} (MAKER_TIMEOUT)`);
});

test('CMS comes before SEO: with both idle the block lists Steg 3 first and the headline says so', () => {
  const view = devProgressView({ steps: { '1': 'ready', '1.5': 'ready', '2': 'ready' } });
  assert.deepEqual(view.steps.map((step) => step.key), ['1', '1.5', '2', 'cms', '3']);
  assert.deepEqual(view.steps.slice(3).map((step) => step.status), ['idle', 'idle']);
  const headline = devProgressHeadline({ view, workshopHeld: true, hasRun: true });
  assert.equal(headline.action, 'Neste: Steg 3 CMS');
  assert.equal(headline.category, 'Steg 3 CMS');
});

test('a plain failed string still gets text for the header line to point at', () => {
  const view = devProgressView({ steps: { '1': 'ready', '1.5': 'failed' } });
  assert.equal(view.steps[1].status, 'failed');
  assert.equal(view.steps[1].error, DEV_PROGRESS_GENERIC_ERROR);
  const failed = devProgressHeadline({ view, workshopHeld: true, hasRun: true });
  assert.match(failed.action, /Se feilen/);
});

test('preview path is a safe site path only, without query or hash', () => {
  assert.equal(devProgressView(sampleRun()).previewPath, '/preview/run-1/index.html');
  assert.equal(safeDevPreviewPath('https://maker.example.invalid/preview/a/?x=1#top'), '/preview/a/');
  assert.equal(safeDevPreviewPath('/preview/a/?token=abc'), '/preview/a/');
  assert.equal(safeDevPreviewPath('/preview/a/#frag'), '/preview/a/');
  assert.equal(safeDevPreviewPath('//evil.example.invalid/a'), '');
  assert.equal(safeDevPreviewPath('/a/../b'), '');
  assert.equal(safeDevPreviewPath('javascript:alert(1)'), '');
  assert.equal(safeDevPreviewPath('relative/path'), '');
  assert.equal(devProgressView(sampleRun({ previewUrl: '', customSite: { previewPath: '/custom/x/' } })).previewPath, '/custom/x/');
  assert.ok(!devProgressView(sampleRun({ previewUrl: '/p/?email=kari@example.invalid' })).previewPath.includes('kari'));
});

test('latestReadyStep counts earlier steps as ready when no node says otherwise', () => {
  const byKey = (view) => Object.fromEntries(view.steps.map((step) => [step.key, step.status]));
  assert.deepEqual(byKey(devProgressView({ latestReadyStep: '2' })), { '1': 'ready', '1.5': 'ready', '2': 'ready', '3': 'idle', cms: 'idle' });
  assert.deepEqual(byKey(devProgressView({ latestReadyStep: '1.5' })), { '1': 'ready', '1.5': 'ready', '2': 'idle', '3': 'idle', cms: 'idle' });
  assert.equal(byKey(devProgressView({ latestReadyStep: '3' }))['3'], 'ready');
  // A node that says something else wins.
  assert.equal(byKey(devProgressView({ latestReadyStep: '2', steps: { '1.5': 'failed' } }))['1.5'], 'failed');
  assert.equal(byKey(devProgressView({ latestReadyStep: 'bogus' }))['1'], 'idle');
  // Step two with only a ready substep is partial, not ready.
  assert.equal(byKey(devProgressView({ step2Substeps: { 'generate-text': 'ready' } }))['2'], 'partial');
});

test('a saved ready or partial step is kept against a live idle', () => {
  const live = { steps: { '1': 'idle', '1.5': { status: 'running' } } };
  const saved = { steps: { '1': 'ready', '1.5': 'ready', '2': 'partial' }, previewPath: '/preview/saved/' };
  const view = devProgressView(live, saved);
  const byKey = Object.fromEntries(view.steps.map((step) => [step.key, step.status]));
  assert.deepEqual(byKey, { '1': 'ready', '1.5': 'running', '2': 'partial', '3': 'idle', cms: 'idle' });
  assert.equal(view.previewPath, '/preview/saved/');
  assert.equal(devProgressView(null, saved).steps[0].status, 'ready');
  assert.equal(devProgressView(live, 'junk').steps[0].status, 'idle');
});

test('one label per step, matching the numbers the card chips use', () => {
  assert.equal(devProgressDisplayLabel('cms'), 'Steg 3 CMS');
  assert.equal(devProgressDisplayLabel('3'), 'Steg 5 SEO');
  assert.equal(devProgressDisplayLabel('1.5'), 'Steg 1.5 Analyse');
  assert.equal(devProgressDisplayLabel('constructor'), 'Steg constructor');
  const cmsIdle = { steps: { '1': 'ready', '1.5': 'ready', '2': 'ready', '3': 'ready' } };
  const next = devProgressHeadline({ view: devProgressView(cmsIdle), workshopHeld: true, hasRun: true });
  assert.equal(next.category, 'Steg 3 CMS');
  assert.equal(next.action, 'Neste: Steg 3 CMS');
  assert.ok(!/cms CMS|Steg cms/.test(JSON.stringify(next)));
  const running = devProgressHeadline({ view: devProgressView({ cms: 'running' }), workshopHeld: true, hasRun: true });
  assert.equal(running.action, 'Steg 3 CMS kjører nå');
  const seoRunning = devProgressHeadline({ view: devProgressView({ steps: { '3': 'running' } }), workshopHeld: true, hasRun: true });
  assert.equal(seoRunning.category, 'Steg 5 SEO');
});

test('junk input never throws and gives the idle shape', () => {
  const cyclic = {};
  cyclic.steps = cyclic;
  cyclic.self = cyclic;
  const throwing = new Proxy({}, { get() { throw new Error('boom'); } });
  const junk = [undefined, null, 0, 1, 'text', [], [1, 2], () => 1, Symbol('s'), cyclic, throwing, { steps: 'x' }, { steps: [] }, { steps: { '1': null, '2': [], '3': 7 }, cms: {} }, { steps: { '1': 'constructor', '2': '__proto__' }, cms: 'constructor' }, { latestReadyStep: {} }];
  for (const value of junk) {
    let view;
    assert.doesNotThrow(() => { view = devProgressView(value); });
    assert.equal(view.steps.length, DEV_PROGRESS_STEPS.length);
    assert.ok(view.steps.every((step) => step.status === 'idle'));
    assert.equal(view.updatedAt, '');
    assert.equal(view.previewPath, '');
  }
});

test('the input is not changed and not spread into the output', () => {
  const run = sampleRun();
  const before = JSON.stringify(run);
  const view = devProgressView(run);
  assert.equal(JSON.stringify(run), before);
  assert.equal(view.steps[0].salesContact, undefined);
  assert.notEqual(view, run);
});

test('the headline gives one category and one next action', () => {
  const view = devProgressView(sampleRun());
  const waiting = devProgressHeadline({ view, workshopHeld: false, hasRun: true });
  assert.equal(waiting.category, 'Venter på workshop');
  const noRun = devProgressHeadline({ view: devProgressView(null), workshopHeld: true, hasRun: false });
  assert.match(noRun.action, /Opprett en Maker-kjøring/);
  const running = devProgressHeadline({ view, workshopHeld: true, hasRun: true, unread: 2 });
  assert.match(running.category, /Steg 2/);
  assert.match(running.action, /kjører nå/);
  assert.match(running.action, /2 uleste meldinger/);
  const failed = devProgressHeadline({ view: devProgressView({ steps: { '1': 'ready', '1.5': { status: 'failed', error: 'x' } } }), workshopHeld: true, hasRun: true });
  assert.equal(failed.tone, 'error');
  const done = devProgressHeadline({ view: devProgressView({ steps: { '1': 'ready', '1.5': 'ready', '2': 'ready', '3': 'ready' }, cms: 'ready' }), workshopHeld: true, hasRun: true });
  assert.equal(done.tone, 'done');
  assert.doesNotThrow(() => devProgressHeadline());
});
