import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLIENT_DATA_POINTS } from '../lib/client-data-points.js';
import { validateJson } from '../packages/suite/core/llm/json.js';
import { isFixturePhone } from '../packages/suite/core/llm/policy.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const spec = readFileSync(join(root, 'docs', 'contracts', 'client-profile.md'), 'utf8');
const bank = JSON.parse(readFileSync(join(root, 'lib', 'workshop-guide', 'question-bank.json'), 'utf8'));
const schema = JSON.parse(readFileSync(join(root, 'scripts', 'schemas', 'delivery-brief.schema.json'), 'utf8'));
const fixDir = join(root, 'scripts', 'fixtures', 'client-profile');

const specPaths = [...spec.matchAll(/^\| `((?:website|business|internal)\.[A-Za-z.]+)` \|/gm)].map((m) => m[1]);
const profilePaths = specPaths.filter((p) => !p.startsWith('internal.'));
const internalPaths = specPaths.filter((p) => p.startsWith('internal.'));
const STATUSES = ['filled', 'open', 'conflict'];
const CATEGORIES = ['contact', 'call', 'book', 'quote', 'buy', 'visit', 'lead-capture', 'portal', 'learn', 'other'];
const LISTS = new Set(['website.sections', 'website.pages.important', 'website.pages.new', 'website.routing.nav', 'website.edits', 'website.outOfScope', 'internal.contactPersons']);
const SET_BY = /^(ai:[a-z0-9-]+@[0-9a-f]{4,64}|admin:.+|client)$/;
const factsDef = schema.$defs.facts.properties;
const kundedataIds = new Set(CLIENT_DATA_POINTS.map((p) => p.id));

function get(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

test('spec lists the fields, with the three data sets and the owner decisions', () => {
  assert.ok(specPaths.length >= 25);
  assert.equal(new Set(specPaths).size, specPaths.length);
  for (const set of ['website', 'business', 'internal']) assert.ok(specPaths.some((p) => p.startsWith(`${set}.`)), set);
  for (const c of CATEGORIES) assert.ok(spec.includes(`| ${c} |`), `category ${c} mapped`);
  assert.ok(!/pending owner decision/i.test(spec));
  assert.match(spec, /J-125/);
  assert.match(spec, /speaker-to-role redaction/);
  assert.match(spec, /\| `directive\.source`/);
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
    assert.match(e.question, /^[A-ZÆØÅ]/, `${e.id} question capitalised`);
    assert.ok(Array.isArray(e.followUps) && e.followUps.length > 0, `${e.id} followUps`);
    if (e.dataSet === 'internal') {
      assert.equal(e.spoken, !['internal.callNumber', 'internal.salesRead'].includes(e.fieldPath), e.id);
      assert.ok(e.staffLine, `${e.id} staffLine`);
      assert.equal(e.confirm, undefined, `${e.id} has no client-facing confirm`);
      assert.ok(!/stemmer det/i.test(JSON.stringify(e)), `${e.id} stemmer det`);
      assert.equal(e.stage, bank.staffBox);
    } else {
      assert.equal(e.spoken, true, e.id);
      assert.match(e.confirm, /\{value\}/);
      assert.match(e.confirm, /\{source\}/);
      assert.ok(!e.confirm.startsWith('{source}'), `${e.id} confirm starts with source`);
      assert.ok(!/\bditt\b|\bdin\b/i.test(e.confirm + e.question), `${e.id} du-form`);
      assert.ok(!bank.spokenStages.includes(bank.staffBox));
    }
  }
  assert.ok(new Set(bank.entries.filter((e) => e.confirm).map((e) => e.confirm.replace(/\{[a-z]+\}/g, '').split(' ').slice(0, 2).join(' '))).size > 8, 'confirm lines vary');
  for (const c of CATEGORIES) assert.ok(bank.valueLabels['website.goal.category'][c], `label ${c}`);
  for (const k of ['admin', 'scrape', 'offer', 'plan', 'client']) assert.ok(bank.sourceLabels[k], `sourceLabel ${k}`);
  for (const k of ['card', 'template']) assert.ok(!bank.sourceLabels[k] && bank.staffOnlySourceKinds[k], `staff-only ${k}`);
});

const files = readdirSync(fixDir).filter((f) => f.endsWith('.json'));
test('three fictional fixtures exist', () => {
  assert.equal(files.length, 3);
});

function walkKeys(o, fn) {
  if (Array.isArray(o)) o.forEach((x) => walkKeys(x, fn));
  else if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) { fn(k); walkKeys(v, fn); }
}

for (const f of files) {
  test(`fixture ${f} validates against the spec field list`, () => {
    const fx = JSON.parse(readFileSync(join(fixDir, f), 'utf8'));
    const { profile: p, internalProfile: ip } = fx;
    assert.equal(fx.fictional, true);
    assert.equal(p.schema, 'asoldi.brief.profile/1');
    const flat = { ...p, internal: ip.internal };
    for (const path of profilePaths) {
      assert.ok(STATUSES.includes(p.fieldStatus[path]), `${f} fieldStatus ${path}`);
      if (p.fieldStatus[path] === 'filled') {
        const v = get(p, path);
        if (path === 'website.domain.setup' && v === '') assert.match(p.setBy[path] || '', /^admin:/, `${f} empty setup confirmed by admin`);
        else assert.ok(v !== undefined && v !== '', `${f} value ${path}`);
      }
      if (LISTS.has(path)) assert.ok(Array.isArray(get(p, path)), `${f} list ${path}`);
    }
    for (const path of internalPaths) {
      assert.ok(STATUSES.includes(ip.fieldStatus[path]), `${f} internal fieldStatus ${path}`);
      if (LISTS.has(path)) assert.ok(Array.isArray(get(flat, path)), `${f} list ${path}`);
    }
    // keys in the profile record only name website/business paths
    for (const rec of ['fieldStatus', 'setBy', 'factSources']) {
      for (const k of Object.keys(p[rec])) assert.match(k, /^(website|business)\./, `${f} ${rec} ${k}`);
    }
    for (const q of p.openQuestions) assert.match(q.path, /^(website|business)\./);
    for (const k of Object.keys(ip.fieldStatus)) assert.ok(internalPaths.includes(k), `${f} ${k}`);
    // profile has no internal key anywhere
    walkKeys(p, (k) => assert.notEqual(k, 'internal', `${f} internal key in profile`));
    for (const set of ['website', 'business']) {
      const known = new Set(profilePaths.filter((s) => s.startsWith(`${set}.`)).map((s) => s.split('.')[1]));
      for (const k of Object.keys(p[set])) assert.ok(known.has(k), `${f} unknown ${set}.${k}`);
    }
    assert.ok(CATEGORIES.includes(p.website.goal.category));
    assert.ok(['owned', 'buy'].includes(p.website.domain.ownership));
    assert.ok(['', 'help-requested', 'waiting-purchase', 'nameservers-submitted'].includes(p.website.domain.setup));
    for (const s of p.website.sections) assert.ok(['keep', 'drop', 'custom'].includes(s.action));
    for (const e of p.website.edits) assert.ok(['media', 'text', 'link', 'product'].includes(e.kind));
    for (const rec of [p.setBy, ip.setBy]) for (const [k, v] of Object.entries(rec)) assert.match(v, SET_BY, `${f} setBy ${k}`);
    // business refs resolve
    const refOk = (k, v) => {
      if (v.ref) {
        const [, top, sub] = v.ref.split('.');
        assert.ok(v.ref.startsWith('facts.') && factsDef[top], `${f} ref ${v.ref}`);
        const subs = factsDef[top].properties;
        if (subs && sub) assert.ok(subs[sub], `${f} ref ${v.ref}`);
      } else assert.ok(kundedataIds.has(v.kundedata), `${f} kundedata ${k}`);
    };
    for (const [k, v] of Object.entries(p.business)) {
      if (v.ref || v.kundedata) refOk(k, v);
      else {
        assert.ok(['business.address', 'business.socials'].includes(`business.${k}`), `${f} multi-ref only on address/socials: ${k}`);
        for (const [sk, sv] of Object.entries(v)) refOk(`${k}.${sk}`, sv);
      }
    }
    assert.deepEqual(p.business.onlineOnly, { ref: 'facts.contact.onlineOnly' });
    assert.equal(Object.hasOwn(p.website.domain, 'connected'), false, 'hub never writes domain.connected');
    // fictional phones only; internal values never leak into the profile record
    const text = JSON.stringify(fx);
    for (const phone of text.match(/\+47[\d ]{8,12}/g) || []) assert.equal(isFixturePhone(phone), true, phone);
    const profileText = JSON.stringify(p);
    const leaves = [];
    const collect = (o) => { if (typeof o === 'string') leaves.push(o); else if (Array.isArray(o)) o.forEach(collect); else if (o && typeof o === 'object') Object.values(o).forEach(collect); };
    collect(ip.internal);
    collect(ip.conflicts);
    assert.ok(leaves.length >= 3, `${f} internal leaves`);
    for (const v of leaves.filter(Boolean)) assert.ok(!profileText.includes(v), `${f} leaks ${v}`);
    assert.ok(!/stemmer det/.test(JSON.stringify(ip)));
  });
}

test('portal-vs-workshop conflict (J-125): both values and sources kept, workshop wins website, portal wins business', () => {
  const { profile: p } = JSON.parse(readFileSync(join(fixDir, 'law-firm.json'), 'utf8'));
  const web = p.openQuestions.find((x) => x.path === 'website.goal.category');
  const biz = p.openQuestions.find((x) => x.path === 'business.phone');
  for (const x of [web, biz]) {
    assert.equal(x.candidates.length, 2);
    assert.ok(x.candidates.every((k) => k.value && k.source));
    assert.equal(p.fieldStatus[x.path], 'conflict');
  }
  assert.equal(web.winner, 'workshop');
  assert.equal(biz.winner, 'portal');
  assert.equal(p.website.goal.category, web.candidates.find((k) => k.source === 'workshop').value);
  assert.equal(p.setBy['website.goal.category'], 'ai:extract-workshop@1a2b3c4d');
});

test('website portal-vs-workshop pair: workshop wins at the goal text, portal ranks below meetings (J-125)', () => {
  const { profile: p } = JSON.parse(readFileSync(join(fixDir, 'law-firm.json'), 'utf8'));
  const q = p.openQuestions.find((x) => x.path === 'website.goal.text');
  assert.equal(q.winner, 'workshop');
  assert.deepEqual(q.candidates.map((c) => [c.source, c.value]).sort(), [['portal', 'Kontakt oss'], ['workshop', 'Ring oss']]);
  assert.equal(p.fieldStatus['website.goal.text'], 'conflict');
  assert.equal(p.website.goal.text, 'Ring oss');
  assert.match(spec, /portal value ranks 0\.25/);
  assert.match(spec, /hub-only/);
  assert.match(spec, /internal-profiles\/<clientId>\.json/);
});

test('schema profile keys match the question bank, one list for status, setBy, sources and business', () => {
  const bankPaths = bank.entries.filter((entry) => entry.dataSet === 'website' || entry.dataSet === 'business').map((entry) => entry.fieldPath);
  assert.deepEqual(schema.$defs.profileFieldPaths, bankPaths);
  for (const name of ['profileFieldStatus', 'profileSetByMap', 'profileFactSources']) {
    assert.deepEqual(Object.keys(schema.$defs[name].properties), bankPaths, name);
  }
  const leaves = bankPaths.filter((path) => path.startsWith('business.')).map((path) => path.slice('business.'.length));
  assert.deepEqual(Object.keys(schema.$defs.profileBusiness.properties), leaves);
  const fieldStatus = {};
  for (const path of bankPaths) fieldStatus[path] = 'open';
  const profileSchema = { ...schema.$defs.profile, $defs: schema.$defs };
  const ok = validateJson({
    schema: 'asoldi.brief.profile/1',
    business: {
      onlineOnly: { ref: 'facts.contact.onlineOnly' },
      email: { ref: 'facts.contact.email' },
      address: { address: { ref: 'facts.contact.address' }, town: { ref: 'facts.contact.town' } },
      socials: { instagram: { ref: 'facts.socials.instagram' }, facebook: { ref: 'facts.socials.facebook' } },
    },
    fieldStatus,
  }, profileSchema);
  assert.equal(ok.valid, true, JSON.stringify(ok.errors));
  const extra = validateJson({ schema: 'asoldi.brief.profile/1', fieldStatus: { ...fieldStatus, 'business.notAField': 'open' } }, profileSchema);
  assert.equal(extra.valid, false);
  const emailMap = validateJson({
    schema: 'asoldi.brief.profile/1',
    business: { email: { left: { ref: 'facts.contact.email' }, right: { ref: 'facts.contact.phone' } } },
  }, profileSchema);
  assert.equal(emailMap.valid, false);
});

test('one fixture uses a multi-ref address', () => {
  const { profile: p } = JSON.parse(readFileSync(join(fixDir, 'cafe.json'), 'utf8'));
  assert.ok(p.business.address.address.ref && p.business.address.serviceArea.ref);
});
