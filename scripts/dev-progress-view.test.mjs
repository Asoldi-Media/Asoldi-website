import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEV_PROGRESS_STEPS,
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
  assert.deepEqual(view.steps.map((step) => step.key), ['1', '1.5', '2', '3', 'cms']);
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

test('step times and the run time are normalised', () => {
  const view = devProgressView(sampleRun());
  assert.equal(view.steps[1].updatedAt, '2026-01-02T10:00:00.000Z');
  assert.equal(view.updatedAt, '2026-01-03T08:30:00.000Z');
  assert.equal(devProgressView(sampleRun({ statusUpdatedAt: 'not a date' })).updatedAt, '2026-01-02T10:00:00.000Z');
});

test('error text is trimmed, shortened and only kept for failed steps', () => {
  const long = `${'x'.repeat(400)}`;
  const view = devProgressView({ steps: { '1': { status: 'failed', error: `  Fikk   ikke\nkontakt ${long}  ` }, '2': { status: 'ready', error: 'old problem' } } });
  assert.ok(view.steps[0].error.startsWith('Fikk ikke kontakt'));
  assert.ok(view.steps[0].error.length <= 160);
  assert.equal(view.steps[1].error, '');
  assert.equal(trimDevProgressError('Ring 22 00 00 04 eller skriv kari@example.invalid'), 'Ring [skjult] eller skriv [skjult]');
  assert.equal(trimDevProgressError({ message: ' kort ' }), 'kort');
  assert.equal(trimDevProgressError(42), '');
});

test('preview path is a safe site path only', () => {
  assert.equal(devProgressView(sampleRun()).previewPath, '/preview/run-1/index.html');
  assert.equal(safeDevPreviewPath('https://maker.example.invalid/preview/a/?x=1'), '/preview/a/?x=1');
  assert.equal(safeDevPreviewPath('//evil.example.invalid/a'), '');
  assert.equal(safeDevPreviewPath('/a/../b'), '');
  assert.equal(safeDevPreviewPath('javascript:alert(1)'), '');
  assert.equal(safeDevPreviewPath('relative/path'), '');
  assert.equal(devProgressView(sampleRun({ previewUrl: '', customSite: { previewPath: '/custom/x/' } })).previewPath, '/custom/x/');
});

test('junk input never throws and gives the idle shape', () => {
  const cyclic = {};
  cyclic.steps = cyclic;
  cyclic.self = cyclic;
  const throwing = new Proxy({}, { get() { throw new Error('boom'); } });
  const junk = [undefined, null, 0, 1, 'text', [], [1, 2], () => 1, Symbol('s'), cyclic, throwing, { steps: 'x' }, { steps: [] }, { steps: { '1': null, '2': [], '3': 7 }, cms: {} }];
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
