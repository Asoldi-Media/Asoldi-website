#!/usr/bin/env node
// Replay intake extraction for fixture clients and score the assembled brief.
// website.* comes from profile.website, other facts from brief.facts, business.* refs are resolved.
//
//   node scripts/intake-replay.mjs --fixtures <dir> --out <dir> [--live --max-usd <n>] [--record]
//
// <dir>/<client>/meetings/*.json   { meetingId, purpose, startedAt, transcript }
// <dir>/<client>/expected.json     { "<field path>": <value> }
// <dir>/<client>/answers/          <chunkSha>-<promptHash>.json (the model's map answer)
// <dir>/<client>/client.json and bank.json are optional.
//
// Default: a stub reads answers/ and never calls a provider. A missing answer is a gap.
// --live uses the hub LLM facade the way a brief rebuild does: the same feature keys and the
// same merge step. --record needs --live and writes answers under --out/answers/<client>/,
// never into the fixtures folder. The report goes under --out. Transcript text and quotes are
// not printed. --live needs --max-usd (at most $10, the owner's limit for a spend without its own
// card): a call is refused once the spend so far plus a reserve (the costliest call so far, at
// least $0.25) would pass the cap. Billed failures count too (their ledger rows), and a call or
// failure without a reported cost counts as the reserve. The cap is checked before each call, so
// the one call that crosses it can go over by its own cost beyond the reserve; the next is refused.
// The run then stops with exit code 1 and no report. Stdout masks contact.*, identity.orgNumber and any email or phone-looking value.
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createMemoryChunkCache, extractMeeting, promptFor } from '../lib/delivery-brief/extract.js';
import { llmMergeItems, reduceItems } from '../lib/delivery-brief/reduce.js';
import { CLIENT_DATA_POINTS } from '../lib/client-data-points.js';
import { isPlainObject, jaccard, normalizeSpace, sha256, tokenSet } from '../lib/delivery-brief/text.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLIP = 40;

function fail(message) {
  console.error(message);
  process.exit(1);
}

// A spend above $10 needs its own owner card with the cost, so the harness never accepts more.
const MAX_USD_LIMIT = 10;

function parseArgs(argv) {
  const args = { live: false, record: false };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === '--fixtures') args.fixtures = argv[++i];
    else if (key === '--out') args.out = argv[++i];
    else if (key === '--live') args.live = true;
    else if (key === '--record') args.record = true;
    else if (key === '--max-usd') args.maxUsd = Number(argv[++i]);
    else fail(`Unknown argument ${key}`);
  }
  if (!args.fixtures) fail('--fixtures <dir> is required');
  if (!args.out) fail('--out <dir> is required');
  if (args.live && args.maxUsd === undefined) fail('--live needs --max-usd <dollars>');
  if (args.maxUsd !== undefined && !(Number.isFinite(args.maxUsd) && args.maxUsd > 0 && args.maxUsd <= MAX_USD_LIMIT)) {
    fail(`--max-usd must be a number above 0 and at most ${MAX_USD_LIMIT} (dollars)`);
  }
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

function maskTail(value) {
  return `•••${String(value ?? '').slice(-2)}`;
}

const EMAIL_RE = /[^\s@]+@[^\s@]+\.[^\s@]+/g;
const PHONE_RE = /(?:\+|\b)\d[\d\s().-]{6,}\d/g;
const LINK_RE = /\b(?:tel|mailto):\S+/gi;

function maskLookalikes(value) {
  return String(value ?? '')
    .replace(LINK_RE, (match) => maskTail(match))
    .replace(EMAIL_RE, (match) => maskTail(match))
    .replace(PHONE_RE, (match) => maskTail(match));
}

/** What stdout may show for one scored value. The report file keeps the real value. */
export function maskStdoutValue(path, value) {
  if (value == null || value === '') return value == null ? '' : value;
  if (String(path).startsWith('contact.') || path === 'identity.orgNumber') {
    const raw = typeof value === 'string' ? value : JSON.stringify(value);
    return maskTail(raw);
  }
  if (typeof value === 'string') return maskLookalikes(value);
  return maskLookalikes(JSON.stringify(value));
}

/** --record writes here, under the report directory, never beside the fixtures. */
export function recordedAnswersDir(outDir, clientId) {
  return join(outDir, 'answers', clientId);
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

/** Case and whitespace folded, and a leading "/ " route prefix removed ("hero" matches "/ hero"). */
function normString(value) {
  let out = normalizeSpace(value);
  if (out.startsWith('/ ')) out = out.slice(2).trim();
  return out;
}

function sameScalar(expected, got) {
  if (typeof expected === 'string' || typeof got === 'string' || expected == null || got == null) return normString(expected) === normString(got);
  return JSON.stringify(expected) === JSON.stringify(got);
}

/** Lists are order-insensitive. Object entries compare only the keys the expected entry has. */
function entryMatch(expected, got) {
  if (Array.isArray(expected) || Array.isArray(got)) return valuesMatch(expected, got);
  if (isPlainObject(expected)) {
    if (!isPlainObject(got)) return false;
    return Object.keys(expected).every((key) => {
      const want = expected[key];
      const have = got[key];
      if (key === 'target' || typeof want === 'string') return normString(want) === normString(have);
      return valuesMatch(want, have);
    });
  }
  return sameScalar(expected, got);
}

function valuesMatch(expected, got) {
  const empty = (value) => value == null || value === '' || (Array.isArray(value) && value.length === 0);
  if (empty(expected)) return empty(got);
  if (Array.isArray(expected) || Array.isArray(got)) {
    if (!Array.isArray(expected) || !Array.isArray(got) || expected.length !== got.length) return false;
    const used = new Set();
    for (const want of expected) {
      const index = got.findIndex((have, i) => !used.has(i) && entryMatch(want, have));
      if (index < 0) return false;
      used.add(index);
    }
    return true;
  }
  if (isPlainObject(expected) || isPlainObject(got)) return entryMatch(expected, got);
  return sameScalar(expected, got);
}

// Fact paths scored from brief.facts, and the business field whose conflict status they inherit.
const FACT_BUSINESS = {
  'identity.brandName': 'business.companyName',
  'identity.orgNumber': 'business.orgNumber',
  'contact.email': 'business.email',
  'contact.phone': 'business.phone',
  'contact.address': 'business.address',
  'contact.town': 'business.address',
  'contact.addressVisibility': 'business.address',
  'contact.serviceArea': 'business.address',
  'contact.onlineOnly': 'business.onlineOnly',
  'contact.openingHours': 'business.openingHours',
  'socials.instagram': 'business.socials',
  'socials.facebook': 'business.socials',
  'socials.linkedin': 'business.socials',
  'socials.tiktok': 'business.socials',
  'socials.youtube': 'business.socials',
  'positioning.businessWhat': 'business.businessWhat',
  'positioning.audience': 'business.audience',
  'positioning.toneOfVoice': 'business.tone',
  language: 'business.language',
};

function hasFact(value) {
  if (typeof value === 'boolean' || typeof value === 'number') return true;
  if (Array.isArray(value)) return value.length > 0;
  if (isPlainObject(value)) return Object.keys(value).length > 0;
  return normalizeSpace(value) !== '';
}

function sourceFor(factSources, path) {
  if (!factSources || typeof factSources !== 'object') return null;
  if (factSources[path]) return factSources[path];
  const prefix = `${path}[`;
  const key = Object.keys(factSources).filter((name) => name.startsWith(prefix)).sort()[0];
  return key ? factSources[key] : null;
}

function quoteVerifiedFor(source, path, items) {
  if (source?.quoteVerified === true) return true;
  return (Array.isArray(items) ? items : []).some((item) => item && item.status !== 'superseded' && item.quoteVerified === true && item.path === path);
}

function bankPointValue(pointId, bank) {
  if (!bank || typeof bank !== 'object') return null;
  const point = CLIENT_DATA_POINTS.find((row) => row.id === pointId);
  if (!point) return null;
  if (pointId === 'opening-hours') {
    const direct = normalizeSpace(bank.openingHours?.text || bank.openingHours?.summary) ? String(bank.openingHours?.text || bank.openingHours?.summary).trim() : '';
    return direct || null;
  }
  for (const token of point.texts || []) {
    if (!String(token).startsWith('bank.')) continue;
    const value = dig(bank, token.slice('bank.'.length));
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  if (point.list && String(point.list).startsWith('bank.')) {
    const raw = dig(bank, point.list.slice('bank.'.length));
    if (Array.isArray(raw)) {
      const joined = raw.map((entry) => {
        if (typeof entry === 'string') return entry.trim();
        return String(entry?.url || entry?.href || entry?.name || '').trim();
      }).filter(Boolean).join(', ');
      if (joined) return joined;
    }
  }
  return null;
}

/** `{ref:"facts.x"}` from brief.facts, `{kundedata}` from the fixture bank, multi-ref objects joined. */
function resolveRef(node, facts, bank) {
  if (!isPlainObject(node)) return null;
  if (typeof node.ref === 'string') {
    const path = node.ref.startsWith('facts.') ? node.ref.slice('facts.'.length) : node.ref;
    const value = dig(facts, path);
    return hasFact(value) ? value : null;
  }
  if (typeof node.kundedata === 'string') return bankPointValue(node.kundedata, bank);
  const parts = [];
  for (const value of Object.values(node)) {
    const resolved = resolveRef(value, facts, bank);
    if (resolved == null || resolved === '') continue;
    parts.push(typeof resolved === 'string' ? resolved : JSON.stringify(resolved));
  }
  return parts.length ? parts.join(', ') : null;
}

function derivedList(path, active) {
  const directives = active.filter((item) => item.type === 'directive');
  if (path === 'website.outOfScope') return directives.filter((item) => item.kind === 'remove' && item.scope !== 'section').map((item) => item.ask);
  if (path === 'website.sections') {
    return directives.filter((item) => item.scope === 'section').map((item) => ({
      route: item.route || '',
      sectionKind: item.sectionKind || '',
      action: item.kind === 'keep' ? 'keep' : item.kind === 'remove' ? 'drop' : 'custom',
      note: item.kind === 'keep' ? '' : item.ask,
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

function dig(obj, path) {
  return String(path || '').split('.').reduce((node, key) => (node == null ? undefined : node[key]), obj);
}

function scoreWebsite(path, brief, items) {
  const status = brief.profile?.fieldStatus?.[path] || 'open';
  const got = dig(brief.profile, path);
  const source = brief.profile?.factSources?.[path];
  return { got: got === undefined ? null : got, status, quoteVerified: quoteVerifiedFor(source, path, items) };
}

function scoreFact(path, brief, items) {
  const got = dig(brief.facts, path);
  const filled = hasFact(got);
  const businessStatus = brief.profile?.fieldStatus?.[FACT_BUSINESS[path]] || '';
  const status = !filled ? 'open' : businessStatus === 'conflict' ? 'conflict' : 'filled';
  return { got: filled ? got : null, status, quoteVerified: quoteVerifiedFor(sourceFor(brief.factSources, path), path, items) };
}

function scoreBusiness(path, brief, bank, items) {
  const status = brief.profile?.fieldStatus?.[path] || 'open';
  const got = resolveRef(dig(brief.profile, path), brief.facts, bank);
  const source = brief.profile?.factSources?.[path];
  return { got: got == null ? null : got, status, quoteVerified: quoteVerifiedFor(source, path, items) };
}

function scoreExpected(path, brief, bank, items) {
  if (path.startsWith('website.')) return scoreWebsite(path, brief, items);
  if (path.startsWith('business.')) return scoreBusiness(path, brief, bank, items);
  return scoreFact(path, brief, items);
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

const CALL_RESERVE_USD = 0.25;

// Counts what the provider reports per call and refuses the next call before it can pass the cap.
export function budgetLlm(inner, budget) {
  return {
    async json(request) {
      const reserve = Math.max(CALL_RESERVE_USD, budget.largest || 0);
      if (budget.spent + reserve > budget.max) {
        budget.stopped = true;
        throw Object.assign(new Error('replay-budget'), { code: 'replay-budget' });
      }
      const count = (cost) => {
        budget.spent += cost;
        budget.largest = Math.max(budget.largest || 0, cost);
      };
      let result;
      try {
        result = await inner.json(request);
      } catch (error) {
        const rows = Array.isArray(error?.allRows) ? error.allRows : Array.isArray(error?.ledgerRows) ? error.ledgerRows : null;
        count(rows ? rows.reduce((sum, row) => sum + (Number(row?.usd) || 0), 0) : reserve);
        throw error;
      }
      const usd = Number(result?.usd);
      count(Number.isFinite(usd) && usd >= 0 ? usd : reserve);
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

async function briefFor(bundle, reduced) {
  let assembleBrief;
  try {
    ({ assembleBrief } = await import('../lib/delivery-brief/assemble.js'));
  } catch {
    return null;
  }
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
  return brief?.profile && typeof brief.profile === 'object' ? brief : null;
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
    console.log(`  ${path} expected=${clip(maskStdoutValue(path, field.expected))} got=${clip(maskStdoutValue(path, field.got))} status=${field.status} quoteVerified=${field.quoteVerified} match=${field.match}`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.record && !args.live) fail('--record needs --live');
  const out = outAllowed(args.out);
  if (!out) fail('refusing --out inside the repository');
  const clients = loadClients(args.fixtures);
  if (args.live) console.warn('warning: live mode sends transcripts to the routed provider');
  let llm = null;
  let featureKeys = [];
  const budget = { max: args.maxUsd, spent: 0, stopped: false };
  if (args.live) {
    const { getHubLlm } = await import('../lib/llm/index.js');
    llm = budgetLlm(getHubLlm(), budget);
    const features = await import('../lib/cms-features.js');
    featureKeys = (features?.FEATURE_NODES || []).map((node) => String(node?.key || '').trim()).filter(Boolean);
  }
  const reportClients = [];
  for (const bundle of clients) {
    const gaps = { count: 0 };
    const answersDir = args.record ? recordedAnswersDir(out, bundle.id) : join(bundle.dir, 'answers');
    let clientLlm = args.live ? llm : stubLlm(answersDir, gaps);
    if (args.record) clientLlm = recordingLlm(clientLlm, answersDir);
    const extracted = [];
    const cache = createMemoryChunkCache();
    for (const meeting of bundle.meetings) {
      extracted.push(await extractMeeting({
        meeting,
        llm: clientLlm,
        cache,
        clientId: bundle.id,
        ...(args.live ? { featureKeys } : {}),
      }));
    }
    let reduced = reduceItems(extracted.flatMap((meeting) => meeting.items));
    if (args.live) {
      const merge = await llmMergeItems(reduced, { llm: clientLlm, cache, clientId: bundle.id });
      reduced = merge.reduced;
    }
    if (budget.stopped) fail(`replay-budget: stopped at $${budget.spent.toFixed(4)} of $${budget.max}`);
    const brief = await briefFor(bundle, reduced);
    const fields = {};
    for (const [path, expected] of Object.entries(bundle.expected)) {
      const scored = brief ? scoreExpected(path, brief, bundle.bank, reduced.items) : scoreFromItems(path, reduced.items);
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
  if (args.live) console.log(`spend: $${budget.spent.toFixed(4)} of $${budget.max}`);
  console.log(`overall: expected ${overall.fieldsExpected}, filled ${overall.filledPct}%, matched ${overall.matchedPct}%, verified ${overall.verifiedQuotePct}%, conflicts ${overall.conflicts.length}`);
}

const invoked = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invoked) {
  main().catch((error) => fail(error?.code || 'replay-failed'));
}
