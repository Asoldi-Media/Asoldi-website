import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const spec = readFileSync(join(root, 'docs', 'contracts', 'client-profile.md'), 'utf8');
const bank = JSON.parse(readFileSync(join(root, 'lib', 'workshop-guide', 'question-bank.json'), 'utf8'));
const fixDir = join(root, 'test', 'fixtures', 'client-profile');

const specPaths = [...spec.matchAll(/^\| `((?:website|business|internal)\.[A-Za-z.]+)` \|/gm)].map((m) => m[1]);
const STATUSES = ['filled', 'open', 'conflict'];
const CATEGORIES = ['contact', 'call', 'book', 'quote', 'buy', 'visit', 'lead-capture', 'portal', 'learn', 'other'];
const SETS = ['website', 'business', 'internal'];
const LISTS = new Set(['website.sections', 'website.pages.important', 'website.pages.new', 'website.routing.nav', 'website.edits', 'website.outOfScope', 'internal.contactPersons']);

function get(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

test('spec lists the fields, with the three data sets', () => {
  assert.ok(specPaths.length >= 25);
  assert.equal(new Set(specPaths).size, specPaths.length);
  for (const set of SETS) assert.ok(specPaths.some((p) => p.startsWith(`${set}.`)), set);
  for (const c of CATEGORIES) assert.ok(spec.includes(`| ${c} |`), `category ${c} mapped`);
  assert.ok(!/pending owner decision/i.test(spec));
  assert.match(spec, /J-125/);
});

test('question bank has exactly one complete entry per spec field', () => {
  assert.deepEqual(bank.entries.map((e) => e.fieldPath).sort(), [...specPaths].sort());
  const ids = new Set();
  for (const e of bank.entries) {
    assert.ok(!ids.has(e.id), `duplicate id ${e.id}`);
    ids.add(e.id);
    assert.equal(e.dataSet, e.fieldPath.split('.')[0]);
    assert.ok(bank.stages.includes(e.stage), `${e.id} stage`);
    assert.ok(e.question && e.question.length < 200, `${e.id} question`);
    assert.match(e.confirm, /\{value\}/);
    assert.match(e.confirm, /\{source\}/);
    assert.ok(Array.isArray(e.followUps) && e.followUps.length > 0, `${e.id} followUps`);
  }
});

const files = readdirSync(fixDir).filter((f) => f.endsWith('.json'));
test('three fictional fixtures exist', () => {
  assert.equal(files.length, 3);
});

for (const f of files) {
  test(`fixture ${f} validates against the spec field list`, () => {
    const p = JSON.parse(readFileSync(join(fixDir, f), 'utf8'));
    assert.equal(p.schema, 'asoldi.brief.profile/1');
    assert.equal(p.fictional, true);
    for (const path of specPaths) {
      assert.ok(STATUSES.includes(p.fieldStatus[path]), `${f} fieldStatus ${path}`);
      if (p.fieldStatus[path] === 'filled') {
        const v = get(p, path);
        assert.ok(v !== undefined && v !== '' && !(Array.isArray(v) && !v.length && !p.fieldStatus[path]), `${f} value ${path}`);
      }
      if (LISTS.has(path)) assert.ok(Array.isArray(get(p, path)), `${f} list ${path}`);
    }
    for (const k of Object.keys(p.fieldStatus)) assert.ok(specPaths.includes(k), `${f} unknown fieldStatus ${k}`);
    for (const k of Object.keys(p.setBy)) assert.ok(specPaths.includes(k), `${f} unknown setBy ${k}`);
    for (const set of SETS) {
      const known = new Set(specPaths.filter((s) => s.startsWith(`${set}.`)).map((s) => s.split('.')[1]));
      for (const k of Object.keys(p[set])) assert.ok(known.has(k), `${f} unknown ${set}.${k}`);
    }
    assert.ok(CATEGORIES.includes(p.website.goal.category));
    for (const s of p.website.sections) assert.ok(['keep', 'drop', 'custom'].includes(s.action));
    for (const e of p.website.edits) assert.ok(['media', 'text', 'link', 'product'].includes(e.kind));
    for (const [k, v] of Object.entries(p.setBy)) assert.match(v, /^(ai:[a-z0-9-]+@[0-9a-f]{4,64}|admin:.+|client)$/, `${f} setBy ${k}`);
    // internal data never appears in business or website
    assert.ok(!JSON.stringify(p.website).includes(p.internal.ownerName));
  });
}

test('portal-vs-workshop conflict fixture: both values and sources kept, workshop wins website fields', () => {
  const p = JSON.parse(readFileSync(join(fixDir, 'law-firm.json'), 'utf8'));
  const c = p.conflicts;
  assert.equal(p.fieldStatus['website.goal.category'], 'conflict');
  assert.ok(c.length >= 2);
  const web = c.find((x) => x.fieldPath === 'website.goal.category');
  const biz = c.find((x) => x.fieldPath === 'business.phone');
  for (const x of c) {
    assert.ok(specPaths.includes(x.fieldPath));
    assert.equal(x.candidates.length, 2);
    assert.ok(x.candidates.every((k) => k.value && k.source));
  }
  assert.equal(web.winner, 'workshop');
  assert.equal(biz.winner, 'portal');
  assert.equal(get(p, 'website.goal.category'), web.candidates.find((k) => k.source === 'workshop').value);
  assert.equal(p.fieldStatus['business.phone'], 'conflict');
});
