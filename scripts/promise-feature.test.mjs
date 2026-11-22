// A promise of a feature that is not shipping yet has to be listed, or the check fails.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.APP_DATA_DIR = mkdtempSync(join(tmpdir(), 'asoldi-promise-'));
process.env.HUB_SAFE_MODE = '1';

const { CATALOG } = await import('../lib/legal/catalog.js');
const { FEATURE_NODES } = await import('../lib/cms-features.js');
const {
  DEFERRED_FEATURES, KNOWN_DEFERRED_PROMISES, checkPromises, promiseFeatureMap,
} = await import('../lib/promise-check.js');

const NODE_KEYS = new Set(FEATURE_NODES.map((node) => node.key));

test('deferred features are real keys, and the current promises of them are exactly the known list', () => {
  for (const key of DEFERRED_FEATURES) assert.equal(NODE_KEYS.has(key), true, key);
  const result = checkPromises();
  assert.deepEqual(result.problems, KNOWN_DEFERRED_PROMISES);
  assert.equal(result.ok, KNOWN_DEFERRED_PROMISES.length === 0);
});

test('a planted promise of a deferred feature is found once, and an empty deferred list adds none', () => {
  const planted = {
    id: 'service.planted',
    kind: 'service',
    docs: ['contract'],
    covers: { features: ['blog.autoPosts'], services: [], addOns: [] },
    nb: { title: 'Plantet', contract: ['Automatiske innlegg'] },
  };
  const catalog = [...CATALOG, planted];
  const extra = checkPromises({ catalog }).problems.filter((problem) => problem.id === 'service.planted');
  assert.equal(extra.length, 1);
  assert.deepEqual(extra[0], { source: 'catalog', id: 'service.planted', feature: 'blog.autoPosts' });
  assert.equal(checkPromises({ catalog }).problems.length, KNOWN_DEFERRED_PROMISES.length + 1);
  const cleared = checkPromises({ catalog, deferred: [] }).problems.filter((problem) => problem.id === 'service.planted');
  assert.equal(cleared.length, 0);
});

test('every promise maps a feature or is a general clause, and every mapped key exists', () => {
  const rows = promiseFeatureMap();
  assert.ok(rows.length > 0);
  const bare = [];
  for (const row of rows) {
    for (const feature of row.features) assert.equal(NODE_KEYS.has(feature), true, `${row.id} ${feature}`);
    if (!row.features.length && !row.id.startsWith('general.')) bare.push(row.id);
    if (row.id.startsWith('general.')) assert.equal(row.unmapped, false, row.id);
  }
  // These two sell a bundle that lists no feature key, so they map nothing and are not general clauses.
  assert.deepEqual(bare.sort(), ['addon.thirdpartyhost', 'service.unlimited']);
  const orphan = promiseFeatureMap([{
    id: 'service.orphan',
    kind: 'service',
    docs: ['terms'],
    covers: { features: [], services: ['not-a-bundle'], addOns: [] },
  }], []);
  assert.equal(orphan[0].unmapped, true);
  const general = promiseFeatureMap([{
    id: 'general.note',
    kind: 'general',
    docs: ['terms'],
    covers: { features: [], services: ['not-a-bundle'] },
  }], []);
  assert.equal(general[0].unmapped, false);
  assert.equal(general[0].features.length, 0);
});
