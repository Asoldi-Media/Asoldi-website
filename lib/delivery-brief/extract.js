/**
 * Map step of the brief extractor: one LLM call per transcript chunk, with a prompt per meeting
 * purpose (sales, demo, workshop, iteration, booker) and a closed JSON schema. Every item the model returns
 * must carry a quote and a speaker; items without them are counted as invalid, and every quote is
 * verified against the meeting's transcript (verify-quotes.js) before an item is kept.
 *
 * Calls go only through the hub LLM facade (lib/llm): task brief.iteration for iteration meetings,
 * brief.map otherwise, both data class `transcript`. There is no other provider path: a failed call
 * leaves its chunk for a later rebuild, with backoff, and an answer that would repeat on a retry
 * (refusal, output limit, broken schema) is cached as a gap instead of being paid for again. Results
 * are cached per chunk sha and prompt hash, so a rebuild that was cut short redoes only the chunks
 * that have no cached result.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { isIP } from 'node:net';
import { domainToASCII, domainToUnicode } from 'node:url';
import { writeJsonAtomic } from '../../data/atomic-json.js';
import { chunkTranscript } from './chunk.js';
import { QUOTE_MAX_CHARS, verifyItemQuotes } from './verify-quotes.js';
import { canonicalJson, clampNumber, isPlainObject, sha256, text, wordTokens } from './text.js';

export const BRIEF_PROMPT_VERSION = 3;
export const MEETING_PURPOSES = Object.freeze(['sales', 'demo', 'workshop', 'iteration', 'booker']);
export const BRIEF_DATA_CLASS = 'transcript';

export const SINGLE_FACT_PATHS = Object.freeze([
  'identity.brandName',
  'identity.legalName',
  'identity.orgNumber',
  'logo.wordmarkSpec.text',
  'logo.wordmarkSpec.case',
  'logo.wordmarkSpec.weight',
  'logo.wordmarkSpec.letterSpacing',
  'contact.email',
  'contact.phone',
  'contact.address',
  'contact.town',
  'contact.addressVisibility',
  'contact.onlineOnly',
  'contact.serviceArea',
  'contact.openingHours',
  'socials.instagram',
  'socials.facebook',
  'socials.linkedin',
  'socials.tiktok',
  'socials.youtube',
  'positioning.businessWhat',
  'positioning.audience',
  'positioning.toneOfVoice',
  'positioning.story',
  'products.focusProduct',
  'products.salesStatus',
  'shop.shipping',
  'shop.returns',
  'timeline.targetLaunchAt',
  'content.density',
  'content.structure',
  'content.mediaPlan',
  'content.reuseOldSite',
  'website.goal.category',
  'website.goal.text',
  'website.goal.url',
  'website.domain.name',
  'website.domain.ownership',
]);

export const LIST_FACT_PATHS = Object.freeze([
  'importantLinks',
  'positioning.services',
  'positioning.differentiators',
  'positioning.priorities',
  'positioning.brandCues',
  'claims.stats',
  'claims.awards',
  'claims.certifications',
  'claims.guarantees',
  'claims.regulated',
  'products.productFacts',
  'content.pagesRequested',
  'content.pagesExcluded',
  'content.keepAsIs',
  'previewFeedback',
  // Lists. A nav item's value is the label; optional route (a site path) and parent
  // (the parent item's label) are separate fields, recorded only when the meeting agreed them.
  'website.outOfScope',
  'website.routing.nav',
]);

export const FACT_PATHS = Object.freeze([...SINGLE_FACT_PATHS, ...LIST_FACT_PATHS]);
export const GOAL_CATEGORIES = Object.freeze(['contact', 'call', 'book', 'quote', 'buy', 'visit', 'lead-capture', 'portal', 'learn', 'other']);
export const DOMAIN_OWNERSHIP = Object.freeze(['owned', 'buy']);
const BOOKER_CONTACT_PATHS = new Set(['contact.phone', 'contact.email']);
export const DIRECTIVE_KINDS = Object.freeze(['change', 'add', 'remove', 'keep']);
export const DIRECTIVE_SCOPES = Object.freeze(['site', 'page', 'section', 'element']);
export const PRIORITIES = Object.freeze(['must', 'should', 'could']);
export const REQUEST_KINDS = Object.freeze(['consent', 'contact-info']);
export const ITEM_LISTS = Object.freeze(['facts', 'directives', 'iterations', 'promises', 'followUps', 'approvalSignals', 'requests', 'openQuestions']);
const LIST_TYPE = {
  facts: 'fact',
  directives: 'directive',
  iterations: 'iteration',
  promises: 'promise',
  followUps: 'followUp',
  approvalSignals: 'approvalSignal',
  requests: 'request',
  openQuestions: 'openQuestion',
};

// ---------------------------------------------------------------- prompts

const quoted = {
  quote: { type: 'string', description: 'The exact words from the transcript, copied character for character, at most 15 words.' },
  speaker: { type: 'string', description: 'The speaker label of the line the quote comes from.' },
};

function closedObject(properties, required) {
  return { type: 'object', additionalProperties: false, required, properties };
}

function listOf(item) {
  return { type: 'array', items: item };
}

/** The closed JSON schema of one map answer. Lengths and ranges are enforced after parsing. */
export function mapSchema() {
  return closedObject({
    facts: listOf(closedObject({
      path: { enum: [...FACT_PATHS] },
      value: { type: 'string' },
      number: { type: 'number' },
      unit: { type: 'string' },
      label: { type: 'string' },
      route: { type: 'string' },
      parent: { type: 'string' },
      confidence: { type: 'number' },
      ...quoted,
    }, ['path', 'value', 'quote', 'speaker'])),
    directives: listOf(closedObject({
      kind: { enum: [...DIRECTIVE_KINDS] },
      scope: { enum: [...DIRECTIVE_SCOPES] },
      area: { type: 'string' },
      route: { type: 'string' },
      pageKind: { type: 'string' },
      sectionKind: { type: 'string' },
      ask: { type: 'string' },
      priority: { enum: [...PRIORITIES] },
      confidence: { type: 'number' },
      ...quoted,
    }, ['kind', 'area', 'ask', 'quote', 'speaker'])),
    iterations: listOf(closedObject({
      area: { type: 'string' },
      route: { type: 'string' },
      ask: { type: 'string' },
      keepAsIs: { type: 'boolean' },
      confidence: { type: 'number' },
      ...quoted,
    }, ['area', 'ask', 'keepAsIs', 'quote', 'speaker'])),
    promises: listOf(closedObject({
      featureKey: { type: 'string' },
      text: { type: 'string' },
      confidence: { type: 'number' },
      ...quoted,
    }, ['text', 'quote', 'speaker'])),
    followUps: listOf(closedObject({
      dueAt: { type: 'string' },
      who: { type: 'string' },
      channel: { type: 'string' },
      text: { type: 'string' },
      confidence: { type: 'number' },
      ...quoted,
    }, ['text', 'quote', 'speaker'])),
    approvalSignals: listOf(closedObject({ text: { type: 'string' }, ...quoted }, ['text', 'quote', 'speaker'])),
    requests: listOf(closedObject({ kind: { enum: [...REQUEST_KINDS] }, text: { type: 'string' }, ...quoted }, ['kind', 'text', 'quote', 'speaker'])),
    openQuestions: listOf(closedObject({ text: { type: 'string' }, ...quoted }, ['text', 'quote', 'speaker'])),
  }, [...ITEM_LISTS]);
}

const BASE_RULES = [
  'You read one part of a recorded meeting between a web agency and its client and extract what matters for building the client\'s website.',
  'Answer with JSON only, in the given schema. Use empty lists when the part holds nothing for a list.',
  'Every item needs `quote` and `speaker`. `quote` is copied exactly from the transcript (same words, same spelling), one sentence or less, at most 15 words. Never paraphrase a quote, never join words from different lines, never invent one. If you cannot quote it, leave the item out.',
  '`speaker` is the label before the colon on the quoted line.',
  'Write `value`, `ask` and `text` in the transcript\'s language, short and neutral. Do not copy long passages.',
  'facts: what the client said about the business. `path` names the fact. For claims.stats give `number`, `unit` and `label`, and the quote must contain the number.',
  'directives: wishes about the website. kind change | add | remove | keep. `area` names the part of the site (for example chrome.header, hero, services, products, footer, page:contact). priority must when the client insists, otherwise should or could.',
  'promises: what the agency promised to deliver; `featureKey` is the closest key from the list, or empty.',
  'followUps: agreed next contacts (when, who, channel). approvalSignals: the client approving the site or a preview. requests: the client asking for consent to be contacted or for contact information. openQuestions: questions left open.',
  'Only facts stated by a participant count. Nothing about people outside the business: no health, family or private details.',
  'Profile facts, only when a participant stated them or they were clearly agreed, never guessed. website.goal.category is the one main action a visitor should take, exactly one of: contact (write or a contact form; kontaktskjema), call (a phone call; Norwegian cues: ringe, vakttelefon), book (a booking or an appointment; bestille time, booke time), quote (ask for an offer or a befaring; tilbud, befaring, pris på jobben), buy (buy online; nettbutikk, kjøpe på nett), visit (come to the shop or the location; komme innom, besøke butikken), lead-capture (leave an email or sign up; nyhetsbrev, påmelding), portal (log in to an existing system of theirs; Min side, logg inn), learn (read or understand), other. A form that asks for a price is quote, not contact. Cue words count only when they describe what the site\'s visitors should do; the agency\'s own tilbud or price to the client, and calls between the agency and the client, are not a goal. website.goal.text is that action in the client\'s words. website.goal.url is its link: an http(s) url, a tel:, a mailto:, or a site path starting with /. website.domain.name is the domain they own or want. website.domain.ownership is owned or buy.',
  'website.outOfScope is one thing the agency said it will not build in the website (a custom platform, an app, or an integration beyond the site). website.routing.nav is one menu item: value is the label, route is an optional site path starting with /, and parent is an optional parent label. Record either only when it was stated or agreed in the meeting.',
];

const PURPOSE_FOCUS = {
  booker: 'This is a short phone call where a meeting booker books the sales meeting. Focus on the business identity, what it does, the address, town and opening hours, the domain they own or want, and the website goal (website.goal.*) only when the client states it. A contact email or phone said in this call is the person we call, not the business\'s public contact.',
  sales: 'This is a sales meeting. Focus on what the business does, who it serves, what the client wants from the website, the website goal (website.goal.*), scope, what is out of scope (website.outOfScope when the agency will not build it, directives with kind remove, and openQuestions), agreed menu items (website.routing.nav), important and new pages, what the agency promised, and agreed follow-ups.',
  demo: 'This is a demo meeting where the agency showed a draft. Focus on the client\'s reactions: directives, previewFeedback facts and approval signals. When the client restates the website goal, record website.goal.*.',
  workshop: 'This is a workshop meeting. Focus on concrete facts (names, contact, services, products, shop terms, launch date, content), the website goal (website.goal.*), sections to keep, drop or add (directives with scope section), pages and navigation (directives with scope page or site, and website.routing.nav for each agreed menu item), concrete edits (directives with scope element: texts, images, links and products), the domain name and ownership (website.domain.*) and access, what the agency will not build (website.outOfScope), and on directives for pages and sections.',
  iteration: 'This is an iteration meeting about a built preview. Focus on iterations (keepAsIs true when the client wants something left as it is), directives, previewFeedback facts and approval signals. When the client restates the website goal, record website.goal.*.',
};

export function normalizePurpose(value) {
  const purpose = text(value).toLowerCase();
  return MEETING_PURPOSES.includes(purpose) ? purpose : 'sales';
}

export function taskForPurpose(purpose) {
  return normalizePurpose(purpose) === 'iteration' ? 'brief.iteration' : 'brief.map';
}

/** { purpose, task, system, schema, promptHash } for one meeting purpose. */
export function promptFor(purpose, { featureKeys = [] } = {}) {
  const which = normalizePurpose(purpose);
  const keys = [...new Set((Array.isArray(featureKeys) ? featureKeys : []).map((key) => text(key)).filter(Boolean))].sort();
  const system = [
    ...BASE_RULES,
    PURPOSE_FOCUS[which],
    keys.length ? `Feature keys: ${keys.join(', ')}.` : '',
  ].filter(Boolean).join('\n');
  const schema = mapSchema();
  const promptHash = sha256(canonicalJson({ version: BRIEF_PROMPT_VERSION, purpose: which, system, schema }));
  return { purpose: which, task: taskForPurpose(which), system, schema, promptHash };
}

export function userPromptFor({ meeting, chunk, total }) {
  return [
    `Meeting purpose: ${normalizePurpose(meeting?.purpose)}.`,
    meeting?.startedAt ? `Meeting date: ${String(meeting.startedAt).slice(0, 10)}.` : '',
    `Part ${chunk.index + 1} of ${total}.`,
    '',
    'Transcript part:',
    chunk.text,
  ].filter((line) => line !== '').join('\n');
}

// ---------------------------------------------------------------- normalizing one answer

function cleanQuote(value) {
  return text(value).replace(/\s+/g, ' ');
}

function optional(value, max) {
  const out = text(value, max);
  return out || '';
}

function numberFrom(item) {
  if (typeof item.number === 'number' && Number.isFinite(item.number)) return item.number;
  const match = /-?\d+(?:[.,]\d+)?/.exec(String(item.value ?? ''));
  return match ? Number(match[0].replace(',', '.')) : null;
}

const BLOCKED_DOMAINS = new Set([
  'gmail.com', 'gmail.no', 'hotmail.com', 'hotmail.no', 'outlook.com', 'live.com', 'live.no', 'online.no', 'yahoo.com', 'icloud.com',
  'asoldi.com', 'asoldi.no',
]);

function blockedDomain(host) {
  for (const name of BLOCKED_DOMAINS) {
    if (host === name || host.endsWith(`.${name}`)) return true;
  }
  return false;
}

/** A domain the brief can store: lowercase host, Unicode kept when it is punycode-safe. No mail address, free-mail host or agency host. */
function normalizeDomainName(value) {
  const raw = text(value);
  if (!raw || raw.includes('@')) return null;
  let host = raw.toLowerCase();
  host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  host = host.split(/[/?#]/)[0].replace(/:\d+$/, '');
  if (host.startsWith('www.')) host = host.slice(4);
  if (!host.includes('.') || host.startsWith('.') || host.endsWith('.') || host.includes('..')) return null;
  let ascii = '';
  try {
    ascii = domainToASCII(host).toLowerCase();
  } catch {
    return null;
  }
  if (!ascii || !ascii.includes('.') || ascii.startsWith('.') || ascii.endsWith('.') || ascii.includes('..')) return null;
  if (!/^[a-z0-9.-]+$/.test(ascii)) return null;
  const labels = ascii.split('.');
  // No label may start or end with a hyphen, and the last label (the top-level name) is not a number: no IP address.
  if (labels.some((label) => !label || label.length > 63 || label.startsWith('-') || label.endsWith('-'))) return null;
  if (/^\d+$/.test(labels[labels.length - 1]) || isIP(ascii)) return null;
  // One spelling for punycode and Unicode input: the Unicode host.
  const unicode = domainToUnicode(ascii).toLowerCase();
  if (!unicode || unicode.includes('..')) return null;
  if (blockedDomain(ascii) || blockedDomain(unicode)) return null;
  // The profile shows the name, so the value stays the Unicode host.
  return unicode;
}

/** A site path: starts with a single slash and contains no whitespace. */
function isSitePath(value) {
  return value.startsWith('/') && !value.startsWith('//') && !/\s/.test(value);
}

/** A goal link: http(s), tel:, mailto:, or a site path. Null when it is none of those. */
function normalizeGoalUrl(value) {
  const raw = text(value);
  if (!raw) return null;
  if (raw.startsWith('/') && !raw.startsWith('//')) return /\s/.test(raw) ? null : raw;
  const tel = /^tel:(\+?[0-9][0-9()\s.-]*)$/i.exec(raw);
  if (tel) {
    const compact = tel[1].replace(/[^\d+]/g, '');
    return compact.replace(/\D/g, '').length >= 3 ? `tel:${compact}` : null;
  }
  const mail = /^mailto:(\S+@\S+\.\S+)$/i.exec(raw);
  if (mail && !/\s/.test(mail[1])) return `mailto:${mail[1]}`;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.href;
  } catch {
    return null;
  }
}

/** Profile fact values are checked here, where other lengths and ranges are checked. Null drops the item. */
function normalizeFactValue(path, value) {
  if (path === 'website.goal.category') {
    const category = value.toLowerCase();
    return GOAL_CATEGORIES.includes(category) ? category : null;
  }
  if (path === 'website.domain.ownership') {
    const ownership = value.toLowerCase();
    return DOMAIN_OWNERSHIP.includes(ownership) ? ownership : null;
  }
  if (path === 'website.domain.name') return normalizeDomainName(value);
  if (path === 'website.goal.url') return normalizeGoalUrl(value);
  return value;
}

/**
 * The model's answer as flat items: [{ type, quote, speaker, confidence, ...fields }], plus the count of
 * items dropped for a missing quote or speaker or an unusable field. Never throws.
 */
export function normalizeMapOutput(raw, { featureKeys = null } = {}) {
  const items = [];
  let invalid = 0;
  const known = featureKeys ? new Set(featureKeys) : null;
  const source = isPlainObject(raw) ? raw : {};
  for (const list of ITEM_LISTS) {
    for (const entry of Array.isArray(source[list]) ? source[list].slice(0, 200) : []) {
      if (!isPlainObject(entry)) {
        invalid += 1;
        continue;
      }
      const quote = cleanQuote(entry.quote);
      const speaker = text(entry.speaker, 120);
      if (!quote || !speaker || quote.length > QUOTE_MAX_CHARS) {
        invalid += 1;
        continue;
      }
      const base = { type: LIST_TYPE[list], quote, speaker, confidence: clampNumber(entry.confidence, 0, 1, 0.7) };
      let item = null;
      if (list === 'facts') {
        const path = text(entry.path);
        const value = text(entry.value, 500);
        if (!FACT_PATHS.includes(path)) {
          invalid += 1;
          continue;
        }
        if (path === 'claims.stats') {
          const number = numberFrom(entry);
          if (number === null) {
            invalid += 1;
            continue;
          }
          item = { ...base, path, value: value || String(number), number, unit: optional(entry.unit, 40), label: optional(entry.label, 120) };
        } else if (value) {
          const normalized = normalizeFactValue(path, value);
          if (normalized) {
            item = { ...base, path, value: normalized };
            if (path === 'website.routing.nav') {
              const route = text(entry.route, 200);
              const parent = text(entry.parent, 200);
              if (route && !isSitePath(route)) item = null;
              else {
                if (route) item.route = route;
                if (parent) item.parent = parent;
              }
            }
          }
        }
      } else if (list === 'directives') {
        const kind = text(entry.kind);
        const ask = text(entry.ask, 500);
        if (DIRECTIVE_KINDS.includes(kind) && ask) {
          const scope = DIRECTIVE_SCOPES.includes(text(entry.scope)) ? text(entry.scope) : 'section';
          item = {
            ...base,
            kind,
            scope,
            area: text(entry.area, 120) || 'site',
            route: optional(entry.route, 200),
            pageKind: optional(entry.pageKind, 60),
            sectionKind: optional(entry.sectionKind, 60),
            ask,
            priority: PRIORITIES.includes(text(entry.priority)) ? text(entry.priority) : 'should',
          };
        }
      } else if (list === 'iterations') {
        const ask = text(entry.ask, 500);
        if (ask) item = { ...base, area: text(entry.area, 120) || 'site', route: optional(entry.route, 200), ask, keepAsIs: entry.keepAsIs === true };
      } else if (list === 'promises') {
        const body = text(entry.text, 500);
        let featureKey = text(entry.featureKey, 120);
        if (featureKey && known && !known.has(featureKey)) featureKey = '';
        if (body) item = { ...base, featureKey, text: body };
      } else if (list === 'followUps') {
        const body = text(entry.text, 500);
        if (body) item = { ...base, text: body, dueAt: optional(entry.dueAt, 40), who: optional(entry.who, 120), channel: optional(entry.channel, 40) };
      } else if (list === 'requests') {
        const kind = text(entry.kind);
        const body = text(entry.text, 500);
        if (REQUEST_KINDS.includes(kind) && body) item = { ...base, kind, text: body };
      } else {
        const body = text(entry.text, 500);
        if (body) item = { ...base, text: body };
      }
      if (item) items.push(item);
      else invalid += 1;
    }
  }
  return { items, invalid };
}

/** Word tokens of a quote, plus digit groups joined the way numbers are written ("20 000" also gives 20000). */
function numberTokens(quote) {
  const words = wordTokens(quote);
  const tokens = new Set(words);
  for (let i = 0; i < words.length; i += 1) {
    if (!/^\d{1,3}$/.test(words[i])) continue;
    let joined = words[i];
    for (let j = i + 1; j < words.length && /^\d{3}$/.test(words[j]); j += 1) {
      joined += words[j];
      tokens.add(joined);
    }
  }
  return tokens;
}

/** A stat counts only when its number is a whole token of its (verified) quote ("20" is not in "2020"). */
export function statHasQuotedNumber(item) {
  if (item?.type !== 'fact' || item.path !== 'claims.stats') return true;
  const tokens = numberTokens(item.quote);
  const number = Number(item.number);
  if (!Number.isFinite(number)) return false;
  const forms = new Set([String(number), String(number).replace('.', ','), String(Math.trunc(number))]);
  if (String(number).includes('.')) {
    const [whole, fraction] = String(number).split('.');
    if (tokens.has(whole) && tokens.has(fraction)) return true;
  }
  return [...forms].some((form) => tokens.has(form));
}

// ---------------------------------------------------------------- chunk cache

/**
 * Map results on disk: <dir>/<chunkSha>-<promptHash 16>.json. `beforeWrite()` runs right before each
 * write and may throw to refuse it (the brief passes its erase check, code brief-erased).
 */
export function createChunkCache(dir, { beforeWrite = null } = {}) {
  const pathFor = (key) => join(dir, `${key}.json`);
  return Object.freeze({
    dir,
    key: (chunkSha, promptHash) => `${chunkSha}-${String(promptHash).slice(0, 16)}`,
    get(key) {
      const path = pathFor(key);
      if (!existsSync(path)) return null;
      try {
        const value = JSON.parse(readFileSync(path, 'utf8'));
        return isPlainObject(value) && Array.isArray(value.items) ? value : null;
      } catch {
        return null;
      }
    },
    set(key, value) {
      if (typeof beforeWrite === 'function') beforeWrite();
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeJsonAtomic(pathFor(key), value);
    },
    delete(key) {
      try {
        unlinkSync(pathFor(key));
      } catch {
        // Already gone.
      }
    },
    keys() {
      if (!existsSync(dir)) return [];
      return readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -5));
    },
  });
}

/** An in-memory cache with the same interface (tests, the eval script). */
export function createMemoryChunkCache() {
  const store = new Map();
  return Object.freeze({
    dir: '',
    key: (chunkSha, promptHash) => `${chunkSha}-${String(promptHash).slice(0, 16)}`,
    get: (key) => (store.has(key) ? structuredClone(store.get(key)) : null),
    set: (key, value) => store.set(key, structuredClone(value)),
    delete: (key) => store.delete(key),
    keys: () => [...store.keys()],
  });
}

function errorCode(error) {
  return text(error?.code || error?.name || 'error', 60);
}

function isAbort(error, signal) {
  return Boolean(signal?.aborted) || error?.name === 'AbortError' || error?.code === 'ABORT_ERR' || error?.aborted === true;
}

// ---------------------------------------------------------------- failures and retries

/**
 * Answers that would come out the same on a retry of the same chunk and prompt (the model declined,
 * ran out of output after the core's doubled retry, or broke the schema). They are cached as a gap:
 * the meeting completes without that chunk, the brief counts the gap, and nothing is paid again until
 * the prompt changes or a person asks for the gaps to be retried.
 */
export const FINAL_ERROR_CODES = Object.freeze(['refusal', 'max_tokens', 'schema_invalid']);
/**
 * Failures that stop before any provider answers (safe mode, the facade or route switched off, a
 * route or budget configuration the core refuses, the data policy, the spend or loop guard, a missing
 * cassette, a rejected key). Nothing is paid for them, so they never turn a chunk into a gap: the chunk
 * keeps backing off (at most once a day) and is extracted as soon as the cause is gone.
 */
export const UNPAID_ERROR_CODES = Object.freeze(['safe_mode', 'facade_off', 'route_unavailable', 'route_config', 'policy_blocked', 'budget_exceeded', 'loop_detected', 'cassette_miss', 'provider_dead']);
/** Other failures (provider errors, time-outs, ...) are retried with backoff, at most this often, then the chunk is a gap. */
export const MAX_CHUNK_ATTEMPTS = 6;
export const BACKOFF_BASE_MS = 15 * 60 * 1000;
export const BACKOFF_MAX_MS = 24 * 60 * 60 * 1000;

/** Wait after the n-th failure in a row: 15 min, 30 min, 1 h, 2 h, ... at most 24 h. */
export function backoffDelayMs(failures) {
  const n = Math.max(1, Math.round(Number(failures) || 1));
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (n - 1));
}

function usdOfError(error) {
  const rows = Array.isArray(error?.allRows) ? error.allRows : Array.isArray(error?.ledgerRows) ? error.ledgerRows : [];
  return rows.reduce((sum, row) => sum + (Number(row?.usd) || 0), 0);
}

function gapEntry({ key, chunk, prompt, code, usd, attempts, at }) {
  return {
    key,
    chunkSha: chunk.sha,
    promptHash: prompt.promptHash,
    task: prompt.task,
    items: [],
    invalid: 0,
    usd: Math.round(usd * 1e6) / 1e6,
    route: '',
    gap: true,
    error: code,
    needsReview: true,
    attempts,
    at,
  };
}

/**
 * Extracts one meeting. meeting: { meetingId, purpose, startedAt, transcript }.
 * Returns { meetingId, purpose, startedAt, complete, keys, chunks: {total, cached, extracted, failed,
 *   skipped, waiting, gaps}, items (verified), droppedUnverified, droppedInvalid, costUsd, routes, errors,
 *   promptHash }.
 *
 * - `deadline` (ms) stops starting new LLM calls; the remaining chunks are `skipped` for the next rebuild.
 * - A final answer (FINAL_ERROR_CODES) is cached as a gap and counted in `gaps`; the meeting can still
 *   complete. `retryGaps` drops cached gaps first, so they are asked again.
 * - Any other failure stops new calls for the rest of the run (`run`, shared by the meetings of one
 *   rebuild): the remaining uncached chunks are `waiting`. With `retry` ({ failures, nowMs,
 *   ignoreBackoff }), each failure is recorded per chunk key in `retry.failures` (mutated), a chunk is
 *   not called again before its backoff ends (`waiting`, unless ignoreBackoff), and after
 *   MAX_CHUNK_ATTEMPTS failures in a row the chunk becomes a cached gap (never for UNPAID_ERROR_CODES,
 *   which keep backing off until the cause is gone).
 * - `beforeCall()` runs before each LLM call; false (the lease is gone) stops the run.
 */
export async function extractMeeting({
  meeting,
  llm,
  cache,
  clientId = '',
  featureKeys = [],
  deadline = Infinity,
  now = () => Date.now(),
  signal = null,
  chunkOptions = {},
  retry = null,
  run = null,
  retryGaps = false,
  beforeCall = null,
} = {}) {
  const state = run || { halted: false, reason: '' };
  const purpose = normalizePurpose(meeting?.purpose);
  const prompt = promptFor(purpose, { featureKeys });
  const transcript = String(meeting?.transcript ?? '');
  const chunks = chunkTranscript(transcript, chunkOptions);
  const out = {
    meetingId: text(meeting?.meetingId),
    purpose,
    startedAt: text(meeting?.startedAt),
    promptHash: prompt.promptHash,
    complete: true,
    keys: [],
    chunks: { total: chunks.length, cached: 0, extracted: 0, failed: 0, skipped: 0, waiting: 0, gaps: 0 },
    items: [],
    droppedUnverified: 0,
    droppedInvalid: 0,
    droppedBookerContact: 0,
    costUsd: 0,
    routes: [],
    errors: [],
  };
  const stampMs = () => (retry && Number.isFinite(retry.nowMs) ? retry.nowMs : now());
  const failures = retry && isPlainObject(retry.failures) ? retry.failures : null;
  const raw = [];
  const routes = new Set();
  for (const chunk of chunks) {
    const key = cache.key(chunk.sha, prompt.promptHash);
    out.keys.push(key);
    let entry = cache.get(key);
    if (entry?.gap && retryGaps) {
      cache.delete?.(key);
      if (failures) delete failures[key];
      entry = null;
    }
    if (entry) {
      if (entry.gap) {
        out.chunks.gaps += 1;
        out.errors.push(text(entry.error, 60) || 'gap');
      } else out.chunks.cached += 1;
    } else {
      if (state.halted) {
        out.chunks.waiting += 1;
        continue;
      }
      if (now() >= deadline || signal?.aborted) {
        out.chunks.skipped += 1;
        continue;
      }
      const record = failures && isPlainObject(failures[key]) ? failures[key] : null;
      if (record && !retry.ignoreBackoff && stampMs() < (Date.parse(record.nextAt || '') || 0)) {
        out.chunks.waiting += 1;
        continue;
      }
      if (beforeCall && !(await beforeCall())) {
        state.halted = true;
        state.reason = 'lease-lost';
        out.chunks.skipped += 1;
        continue;
      }
      try {
        const result = await llm.json({
          task: prompt.task,
          system: prompt.system,
          user: userPromptFor({ meeting: { ...meeting, purpose }, chunk, total: chunks.length }),
          schema: prompt.schema,
          ctx: { salesClientId: clientId, dataClass: BRIEF_DATA_CLASS },
          ...(signal ? { signal } : {}),
        });
        const normalized = normalizeMapOutput(result?.data, { featureKeys: featureKeys.length ? featureKeys : null });
        const route = text(result?.route?.route || [result?.provider, result?.model].filter(Boolean).join(':'), 120);
        entry = {
          key,
          chunkSha: chunk.sha,
          promptHash: prompt.promptHash,
          task: prompt.task,
          items: normalized.items,
          invalid: normalized.invalid,
          usd: Number(result?.usd) || 0,
          route,
          at: new Date(now()).toISOString(),
        };
        cache.set(key, entry);
        if (failures) delete failures[key];
        out.chunks.extracted += 1;
        out.costUsd += entry.usd;
      } catch (error) {
        // The client's brief was erased while this call ran: stop, write nothing more.
        if (error?.code === 'brief-erased') throw error;
        if (isAbort(error, signal)) {
          out.chunks.skipped += 1;
          continue;
        }
        const code = errorCode(error);
        const usd = usdOfError(error);
        out.errors.push(code);
        out.costUsd += usd;
        const final = FINAL_ERROR_CODES.includes(code);
        const attempts = (Number(record?.count) || 0) + 1;
        if (!final) {
          // Most likely the provider, the budget or safe mode: no more calls in this run.
          state.halted = true;
          state.reason = code;
        }
        const unpaid = UNPAID_ERROR_CODES.includes(code);
        if (final || (failures && !unpaid && attempts >= MAX_CHUNK_ATTEMPTS)) {
          // Asking again would give the same answer, or it failed too often: a gap, not a retry loop.
          cache.set(key, gapEntry({ key, chunk, prompt, code, usd, attempts, at: new Date(stampMs()).toISOString() }));
          if (failures) delete failures[key];
          out.chunks.gaps += 1;
          continue;
        }
        if (failures) {
          const at = stampMs();
          failures[key] = { count: attempts, code, lastAt: new Date(at).toISOString(), nextAt: new Date(at + backoffDelayMs(attempts)).toISOString() };
        }
        out.chunks.failed += 1;
        continue;
      }
    }
    if (entry.route) routes.add(entry.route);
    out.droppedInvalid += Number(entry.invalid) || 0;
    for (const item of entry.items) {
      // A booker's phone and email are who we call, not the business's public contact.
      if (purpose === 'booker' && item.type === 'fact' && BOOKER_CONTACT_PATHS.has(item.path)) {
        out.droppedBookerContact += 1;
        continue;
      }
      raw.push({ ...item, meetingId: out.meetingId, purpose, startedAt: out.startedAt, chunkSha: chunk.sha, ordinal: raw.length });
    }
  }
  out.complete = out.chunks.failed === 0 && out.chunks.skipped === 0 && out.chunks.waiting === 0;
  const { kept, dropped } = verifyItemQuotes(raw, new Map([[out.meetingId, transcript]]));
  out.items = kept.filter((item) => statHasQuotedNumber(item));
  out.droppedUnverified = dropped.length + (kept.length - out.items.length);
  out.routes = [...routes].sort();
  out.costUsd = Math.round(out.costUsd * 1e6) / 1e6;
  return out;
}
