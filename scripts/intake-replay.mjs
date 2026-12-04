#!/usr/bin/env node
// Replay intake extraction for fixture clients and score profile fields.
//
//   node scripts/intake-replay.mjs --fixtures <dir> --out <dir> [--live] [--record]
//
// <dir>/<client>/meetings/*.json   { meetingId, purpose, startedAt, transcript }
// <dir>/<client>/expected.json     { "<field path>": <value> }
// <dir>/<client>/answers/          <chunkSha>-<promptHash>.json (the model's map answer)
// <dir>/<client>/client.json and bank.json are optional.
//
// Default: a stub reads answers/ and never calls a provider. A missing answer is a gap.
// --live uses the hub LLM facade the way a brief rebuild does. --record writes answers/.
// The report goes under --out. Transcript text and quotes are not printed.
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createMemoryChunkCache, extractMeeting, promptFor } from '../lib/delivery-brief/extract.js';
import { reduceItems } from '../lib/delivery-brief/reduce.js';
import { jaccard, normalizeSpace, sha256, tokenSet } from '../lib/delivery-brief/text.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLIP = 40;

function fail(message) {
  console.error(message);
  process.exit(1);
}

function parseArgs(argv) {
  const args = { live: false, record: false };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === '--fixtures') args.fixtures = argv[++i];
    else if (key === '--out') args.out = argv[++i];
    else if (key === '--live') args.live = true;
    else if (key === '--record') args.record = true;
    else fail(`Unknown argument ${key}`);
  }
  if (!args.fixtures) fail('--fixtures <dir> is required');
  if (!args.out) fail('--out <dir> is required');
  return args;
}

function within(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Reports stay out of the working tree. A temp dir is allowed even when it sits inside the tree. */
export function outAllowed(outDir, root = repoRoot) {
  let target = resolve(outDir);
  try {
    const parent = dirname(target);
    if (existsSync(target)) target = realpathSync(target);
    else if (existsSync(parent)) target = join(realpathSync(parent), basename(target));
  } catch {
    target = resolve(outDir);
  }
  const temp = resolve(tmpdir());
  if (within(temp, target)) return target;
  if (within(resolve(root), target)) return null;
  return target;
}

function clip(value) {
  const raw = value == null ? '' : typeof value === 'string' ? value : JSON.stringify(value);
  return raw.length > CLIP ? `${raw.slice(0, CLIP)}…` : raw;
}

function pct(part, whole) {
  if (!whole) return 0;
  return Math.round((1000 * part) / whole) / 10;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function different(a, b) {
  const left = normalizeSpace(a);
  const right = normalizeSpace(b);
  if (left === right) return false;
  return jaccard(tokenSet(left), tokenSet(right)) < 0.7;
}

function valuesMatch(expected, got) {
  const empty = (value) => value == null || value === '' || (Array.isArray(value) && value.length === 0);
  if (empty(expected)) return empty(got);
  return JSON.stringify(expected) === JSON.stringify(got);
}

function derivedList(path, active) {
  const directives = active.filter((item) => item.type === 'directive');
  if (path === 'website.outOfScope') return directives.filter((item) => item.kind === 'remove' && item.scope !== 'section').map((item) => item.ask);
  if (path === 'website.sections') {
    return directives.filter((item) => item.scope === 'section').map((item) => ({
      route: item.route || '',
      sectionKind: item.sectionKind || '',
      action: item.kind === 'keep' ? 'keep' : item.kind === 'remove' ? 'drop' : 'custom',
      note: item.ask,
    }));
  }
  if (path === 'website.pages.important') {
    return directives.filter((item) => item.scope === 'page' && (item.kind === 'keep' || item.kind === 'change')).map((item) => item.route).filter(Boolean);
  }
  if (path === 'website.pages.new') {
    return directives.filter((item) => item.scope === 'page' && item.kind === 'add').map((item) => ({ title: item.ask, route: item.route || '', cloneFrom: '' }));
  }
  if (path === 'website.routing.nav') {
    return directives.filter((item) => item.scope === 'site' && item.kind !== 'remove').map((item) => ({ label: item.ask, route: item.route || '' }));
  }
  if (path === 'website.edits') {
    return directives.filter((item) => item.scope === 'element').map((item) => ({ kind: 'text', target: item.area || '', ask: item.ask }));
  }
  return null;
}

function scoreFromItems(path, items) {
  const derived = derivedList(path, items.filter((item) => item.status !== 'superseded'));
  if (derived) {
    const filled = derived.length > 0;
    return { got: filled ? derived : [], status: filled ? 'filled' : 'open', quoteVerified: filled };
  }
  const facts = items.filter((item) => item.type === 'fact' && item.path === path);
  const active = facts.filter((item) => item.status === 'active');
  if (!active.length) return { got: null, status: 'open', quoteVerified: false };
  const got = active[0].value;
  const conflict = facts.some((item) => item.status === 'superseded' && different(item.value, got));
  return { got, status: conflict ? 'conflict' : 'filled', quoteVerified: true };
}

function profileValue(profile, path) {
  return path.split('.').reduce((node, key) => (node == null ? undefined : node[key]), profile);
}

function scoreFromProfile(path, profile) {
  const status = profile.fieldStatus?.[path] || 'open';
  const got = profileValue(profile, path);
  const source = profile.factSources?.[path];
  const quoteVerified = source ? source.quoteVerified === true : false;
  const value = got === undefined ? null : got;
  return { got: value, status, quoteVerified };
}

function chunkOf(user) {
  const marker = 'Transcript part:\n';
  const at = String(user || '').indexOf(marker);
  return at >= 0 ? user.slice(at + marker.length) : '';
}

function answerFile(dir, user) {
  const purpose = /Meeting purpose: ([a-z-]+)/.exec(String(user))?.[1] || 'sales';
  const chunk = chunkOf(user);
  return join(dir, `${sha256(chunk)}-${promptFor(purpose).promptHash}.json`);
}

function emptyAnswer() {
  return { facts: [], directives: [], iterations: [], promises: [], followUps: [], approvalSignals: [], requests: [], openQuestions: [] };
}

function stubLlm(answersDir, gaps) {
  return {
    async json(request) {
      const file = answerFile(answersDir, request.user);
      if (!existsSync(file)) {
        gaps.count += 1;
        return { data: emptyAnswer(), usd: 0, provider: 'stub', model: 'stub' };
      }
      return { data: readJson(file), usd: 0, provider: 'stub', model: 'stub' };
    },
  };
}

function recordingLlm(inner, answersDir) {
  return {
    async json(request) {
      const result = await inner.json(request);
      const file = answerFile(answersDir, request.user);
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file, `${JSON.stringify(result?.data ?? emptyAnswer(), null, 2)}\n`, { mode: 0o600 });
      return result;
    },
  };
}

function loadClients(fixtures) {
  const root = resolve(fixtures);
  if (!existsSync(root)) fail(`No fixtures directory ${root}`);
  const clients = [];
  for (const name of readdirSync(root).sort()) {
    const dir = join(root, name);
    if (!existsSync(join(dir, 'expected.json')) || !existsSync(join(dir, 'meetings'))) continue;
    const meetings = readdirSync(join(dir, 'meetings')).filter((file) => file.endsWith('.json')).map((file) => readJson(join(dir, 'meetings', file)));
    meetings.sort((a, b) => (Date.parse(a.startedAt) || 0) - (Date.parse(b.startedAt) || 0) || String(a.meetingId).localeCompare(String(b.meetingId)));
    const client = existsSync(join(dir, 'client.json')) ? readJson(join(dir, 'client.json')) : {};
    clients.push({
      id: name,
      dir,
      meetings,
      expected: readJson(join(dir, 'expected.json')),
      client: { id: name, ...client },
      bank: existsSync(join(dir, 'bank.json')) ? readJson(join(dir, 'bank.json')) : null,
    });
  }
  return clients;
}

async function profileFor(bundle, reduced) {
  try {
    await import(new URL('../lib/delivery-brief/profile.js', import.meta.url).href);
  } catch {
    return null;
  }
  try {
    const { assembleBrief } = await import('../lib/delivery-brief/assemble.js');
    const meetings = bundle.meetings.map((meeting) => ({
      meetingId: String(meeting.meetingId || ''),
      purpose: String(meeting.purpose || ''),
      startedAt: String(meeting.startedAt || ''),
      transcript: String(meeting.transcript || ''),
      sha256: sha256(String(meeting.transcript || '')),
      chars: String(meeting.transcript || '').length,
    }));
    const brief = assembleBrief({
      client: bundle.client,
      sources: {
        meetings,
        bank: bundle.bank,
        offer: null,
        offerHash: '',
        sitePlan: null,
        media: [],
        seo: null,
        cmsSetup: null,
        changeRequests: [],
        gate: null,
        projectDocument: null,
        availabilityOf: null,
        promptHash: '',
        inputHash: '',
        parts: { meetings: [], plan: '', bank: '', gate: '', seo: '' },
      },
      extraction: { items: reduced.items, meetings: [] },
      reviews: {},
    });
    return brief?.profile && typeof brief.profile === 'object' ? brief.profile : null;
  } catch {
    return null;
  }
}

function tally(fields) {
  const list = Object.values(fields);
  const expected = list.length;
  const filled = list.filter((field) => field.status === 'filled' || field.status === 'conflict').length;
  const matched = list.filter((field) => field.match).length;
  const verified = list.filter((field) => (field.status === 'filled' || field.status === 'conflict') && field.quoteVerified).length;
  return {
    fieldsExpected: expected,
    filled,
    matched,
    verified,
    filledPct: pct(filled, expected),
    matchedPct: pct(matched, expected),
    verifiedQuotePct: pct(verified, filled),
    conflicts: Object.entries(fields).filter(([, field]) => field.status === 'conflict').map(([path]) => path),
  };
}

function printClient(id, summary, fields) {
  console.log(`${id}: expected ${summary.fieldsExpected}, filled ${summary.filledPct}%, matched ${summary.matchedPct}%, verified ${summary.verifiedQuotePct}%, conflicts ${summary.conflicts.length}`);
  for (const [path, field] of Object.entries(fields)) {
    console.log(`  ${path} expected=${clip(field.expected)} got=${clip(field.got)} status=${field.status} quoteVerified=${field.quoteVerified} match=${field.match}`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const out = outAllowed(args.out);
  if (!out) fail('refusing --out inside the repository');
  const clients = loadClients(args.fixtures);
  if (args.live) console.warn('warning: live mode sends transcripts to the routed provider');
  let llm = null;
  if (args.live) {
    const { getHubLlm } = await import('../lib/llm/index.js');
    llm = getHubLlm();
  }
  const reportClients = [];
  for (const bundle of clients) {
    const gaps = { count: 0 };
    const answersDir = join(bundle.dir, 'answers');
    let clientLlm = args.live ? llm : stubLlm(answersDir, gaps);
    if (args.record && args.live) clientLlm = recordingLlm(clientLlm, answersDir);
    const extracted = [];
    const cache = createMemoryChunkCache();
    for (const meeting of bundle.meetings) {
      extracted.push(await extractMeeting({ meeting, llm: clientLlm, cache, clientId: bundle.id }));
    }
    const reduced = reduceItems(extracted.flatMap((meeting) => meeting.items));
    const profile = await profileFor(bundle, reduced);
    const fields = {};
    for (const [path, expected] of Object.entries(bundle.expected)) {
      const scored = profile ? scoreFromProfile(path, profile) : scoreFromItems(path, reduced.items);
      fields[path] = { expected, got: scored.got, status: scored.status, quoteVerified: scored.quoteVerified, match: valuesMatch(expected, scored.got) };
    }
    const summary = tally(fields);
    const row = {
      id: bundle.id,
      ...summary,
      gaps: gaps.count,
      droppedBookerContact: extracted.reduce((sum, meeting) => sum + (Number(meeting.droppedBookerContact) || 0), 0),
      fields,
    };
    reportClients.push(row);
    printClient(bundle.id, summary, fields);
  }
  const fields = reportClients.flatMap((client) => Object.entries(client.fields).map(([path, field]) => ({ ...field, path, id: client.id })));
  const overall = tally(Object.fromEntries(fields.map((field, index) => [`${field.id}:${field.path}:${index}`, field])));
  overall.conflicts = reportClients.flatMap((client) => client.conflicts.map((path) => `${client.id}:${path}`));
  overall.gaps = reportClients.reduce((sum, client) => sum + client.gaps, 0);
  const report = { clients: reportClients, overall };
  mkdirSync(out, { recursive: true, mode: 0o700 });
  writeFileSync(join(out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  console.log(`overall: expected ${overall.fieldsExpected}, filled ${overall.filledPct}%, matched ${overall.matchedPct}%, verified ${overall.verifiedQuotePct}%, conflicts ${overall.conflicts.length}`);
}

const invoked = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invoked) {
  main().catch((error) => fail(error?.code || 'replay-failed'));
}
