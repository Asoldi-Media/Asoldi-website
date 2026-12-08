/**
 * Builds the asoldi.delivery-brief/1 envelope from the gathered sources (sources.js), the reduced
 * extraction (reduce.js) and the stored reviews (store.js). Pure: no I/O, no clock except `now`.
 *
 * Precedence of facts, highest first: a developer review with a value, client data (Kundedata in
 * the portal), the transcript (iteration > workshop > demo > sales, decided in reduce.js), then the
 * sales card as a fallback. Product catalogs come only from Kundedata.
 *
 * The brief never carries transcript text: transcripts are referenced by sha256, quotes are short,
 * and a final pass clips any string that repeats 20 words in a row from a transcript.
 */
import { BRIEF_FACTS_SCHEMA_ID, DELIVERY_BRIEF_SCHEMA_ID } from './facts-contract.js';
import { LIST_FACT_PATHS, SINGLE_FACT_PATHS } from './extract.js';
import { blockedContactFact, buildProfile, clientFirstNames, nameFreeRoute, phoneBlockKeysFrom, speakerRole } from './profile.js';
import { backstopBrief } from './backstop.js';
import { AS_IS_FACT_PATHS, buildRedactor } from './redact.js';
import { MAX_BRIEF_BYTES, storedBytes } from './store.js';
import { isPlainObject, isoOrEmpty, text } from './text.js';

export const MAX_TRANSCRIPT_RUN_WORDS = 19;
const RUN_WORDS = MAX_TRANSCRIPT_RUN_WORDS + 1;
const LIST_PATHS = new Set(LIST_FACT_PATHS);
const SINGLE_PATHS = new Set(SINGLE_FACT_PATHS);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const URL_RE = /https?:\/\/[^\s)>\]"']+/i;
const CASES = { upper: 'upper', uppercase: 'upper', store: 'upper', lower: 'lower', lowercase: 'lower', små: 'lower', title: 'title', capitalize: 'title', 'as-is': 'as-is' };
const WEIGHTS = { light: 300, regular: 400, normal: 400, medium: 500, semibold: 600, bold: 700, fet: 700, black: 900 };
const SPACING = { none: 0, tight: -0.01, normal: 0.02, wide: 0.12, wider: 0.24 };
const TRUE_WORDS = new Set(['true', 'ja', 'yes', '1', 'kun nett', 'online']);

function emptyFacts(language) {
  return {
    schema: BRIEF_FACTS_SCHEMA_ID,
    language,
    identity: { brandName: '', legalName: '', orgNumber: '' },
    logo: { status: 'unknown', mediaId: null, wordmarkSpec: null },
    contact: { email: '', scope: '', phone: '', address: '', town: '', addressVisibility: '', serviceArea: '' },
    socials: {},
    importantLinks: [],
    positioning: { businessWhat: '', services: [], audience: '', differentiators: [], priorities: [], brandCues: [], toneOfVoice: '', story: '' },
    claims: { stats: [], awards: [], certifications: [], guarantees: [], regulated: { domain: '', approvedClaims: [], mentions: [] } },
    products: { catalogs: [], focusProductId: null, productFacts: [], salesStatus: '' },
    shop: { shipping: '', returns: '' },
    timeline: { targetLaunchAt: '' },
    content: { density: '', structure: '', pagesRequested: [], pagesExcluded: [], keepAsIs: [], mediaPlan: '', reuseOldSite: { url: '', quote: '' } },
    previewFeedback: [],
    media: { manifest: [] },
  };
}

function setPath(target, path, value) {
  const keys = path.split('.');
  let node = target;
  for (const key of keys.slice(0, -1)) {
    if (!isPlainObject(node[key])) node[key] = {};
    node = node[key];
  }
  node[keys[keys.length - 1]] = value;
}

function getPath(target, path) {
  return path.split('.').reduce((node, key) => (isPlainObject(node) ? node[key] : undefined), target);
}

function roleSpeaker(speaker, sources) {
  return speakerRole(speaker, sources?.staff, clientFirstNames(sources?.knownNames));
}

/** Known names when sources.js did not pass them (tests, older callers): staff and the card's people. */
function namesFor(client, sources) {
  if (Array.isArray(sources?.knownNames)) return sources.knownNames;
  const out = [];
  const add = (name, role) => {
    const clean = text(name, 120);
    if (clean) out.push({ name: clean, role: role === 'admin' ? 'developer' : role });
  };
  for (const person of Array.isArray(sources?.staff) ? sources.staff : []) add(person?.name, person?.role);
  add(client?.contactPerson, 'client');
  add(client?.contactName, 'client');
  for (const guest of Array.isArray(client?.meetingGuests) ? client.meetingGuests : []) add(typeof guest === 'string' ? guest : guest?.name, 'client');
  for (const person of Array.isArray(client?.contactPersons) ? client.contactPersons : []) add(person?.name, 'client');
  return out;
}

/** Brand name, legal name and domain from the card, Kundedata and the hub site (never from a meeting). */
function brandValuesFor(client, sources) {
  const bank = sources?.bank || {};
  return [
    client?.brandName,
    client?.businessName,
    client?.legalName,
    bank?.generalInfo?.companyName,
    bank?.businessCard?.companyName,
    bank?.websiteCreatorQuestions?.websiteDomain,
    bank?.domainSetup?.domain,
    client?.domainSetup?.domain,
    sources?.hubSite?.domain,
  ].map((value) => text(value, 200)).filter(Boolean);
}

// How the name and number pass treats a meeting fact value:
//   as-is    contact email and phone (blocked as a whole in profile.js), socials, goal link, domains,
//            the old-site link and enum-like values;
//   brand    identity.* and the logo text: full names only (a brand or legal name from the card or
//            Kundedata is kept as written, see brandValuesFor) and blocked numbers;
//   names    important links: names in the label only (a link holding a blocked number is dropped);
//   full     addresses: full names only (street names keep first names and surnames) and numbers;
//   text     everything else: names and numbers.
const FULL_NAMES_ONLY = new Set(['contact.address', 'contact.town', 'contact.serviceArea']);

function valueMode(path) {
  const value = String(path || '');
  if (AS_IS_FACT_PATHS.has(value) || value.startsWith('socials.')) return 'as-is';
  if (value.startsWith('identity.') || value === 'logo.wordmarkSpec.text') return 'brand';
  if (value === 'importantLinks') return 'names';
  if (FULL_NAMES_ONLY.has(value)) return 'full';
  return 'text';
}

function redactFactValue(value, path, redactor) {
  switch (valueMode(path)) {
    case 'as-is': return value;
    // A logo text or identity value whose words stand, in that order, in the card or Kundedata brand or
    // legal name ("Kari Fiktivsen" for "Kari Fiktivsen Frisør AS") is that public name: numbers only.
    case 'brand': return redactor.insideBrand(value) ? redactor.numbers(value) : redactor.text(value, { fullOnly: true });
    case 'names': return redactor.names(value);
    case 'full': return redactor.text(value, { fullOnly: true });
    default: return redactor.text(value);
  }
}

/** A route made from the (already redacted) page title, without role words; never a person's name. */
function routeFromTitle(item, title) {
  // The given route held a name: the new one always carries a hash, so it never lands on an existing page.
  return nameFreeRoute(title, item.id, { always: true });
}

/** A kind label (sectionKind, pageKind) without name segments and blocked numbers; null when nothing is left. */
function cleanKind(value, redactor) {
  const named = redactor.numbers(redactor.names(value));
  const cleaned = redactor.slugHasName(named) ? redactor.slugWithoutNames(named) : named;
  return cleaned || null;
}

/**
 * Replaces known names with role words and blocked numbers with "[nummer]" in the meeting text the brief
 * carries: quote, ask, text, value, area, channel, dueAt, stat label and unit, a fact's parent and route, free-text fact values, and the
 * LLM-given route, sectionKind and pageKind (a route that holds a name is made again from the redacted
 * title). Kundedata and admin values are not meeting text and stay. Leaves quoteVerified untouched.
 * Returns the items and the ids whose ask, area or route changed.
 */
function redactMeetingText(items, redactor) {
  const renamed = new Set();
  const out = items.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const next = { ...item };
    if (typeof next.quote === 'string') next.quote = redactor.text(next.quote);
    if (item.type === 'fact') {
      const kind = item.kind || item.sourceKind;
      if (kind === 'client' || kind === 'admin') return next;
      if (typeof next.value === 'string') next.value = redactFactValue(next.value, item.path, redactor);
      for (const key of ['label', 'unit', 'parent']) if (typeof next[key] === 'string') next[key] = redactor.text(next[key]);
      // A route on a fact (a nav entry) that holds a name is made again from the redacted label, like a
      // directive route.
      if (typeof next.route === 'string' && next.route) {
        const route = String(item.route).normalize('NFC');
        if (redactor.slugHasName(route) || redactor.text(route) !== route) next.route = routeFromTitle(item, text(next.label) || text(next.value));
      }
      return next;
    }
    // dueAt is LLM free text ("etter Kari er tilbake", "fredag, ring ..."), not a timestamp.
    for (const key of ['ask', 'text', 'value', 'channel', 'dueAt']) {
      if (typeof next[key] !== 'string') continue;
      next[key] = redactor.text(next[key]);
      if (key === 'ask' && next[key] !== String(item[key]).normalize('NFC') && redactor.names(item[key]) !== String(item[key]).normalize('NFC')) renamed.add(item.id);
    }
    if (typeof next.area === 'string') {
      next.area = redactor.slugNames(redactor.text(next.area));
      if (next.area !== String(item.area).normalize('NFC')) renamed.add(item.id);
    }
    for (const key of ['sectionKind', 'pageKind']) if (typeof next[key] === 'string' && next[key]) next[key] = cleanKind(next[key], redactor);
    if (typeof next.route === 'string' && next.route) {
      const route = String(item.route).normalize('NFC');
      if (redactor.slugHasName(route) || redactor.text(route) !== route) {
        next.route = routeFromTitle(item, text(next.area).replace(/^page:/, '') || text(next.ask) || text(next.text));
        renamed.add(item.id);
      }
    }
    return next;
  });
  return { items: out, renamed };
}

/** The per-field pass on extracted items, for tests (the brief runs it inside assembleBrief). */
export function redactMeetingItems(items, { names = [], brandValues = [], phoneBlockKeys = [] } = {}) {
  return redactMeetingText(Array.isArray(items) ? items : [], buildRedactor({ names, brandValues, phoneBlockKeys })).items;
}

/** Facts paths whose value is Kundedata (or the card fallback, kind client) or an admin review value. */
function exemptFactPaths(factSources, reviews) {
  const out = new Set();
  for (const [key, source] of Object.entries(factSources || {})) if (source?.kind === 'client' || source?.kind === 'admin') out.add(key);
  for (const [key, review] of Object.entries(reviews?.facts || {})) if (isPlainObject(review) && review.value !== undefined && SINGLE_PATHS.has(key)) out.add(key);
  return out;
}

/** The offer text (titles, includes, summary, intent) goes through the same name and number pass. */
function redactOffer(view, redactor) {
  if (!view) return view;
  const clean = (value) => (typeof value === 'string' ? redactor.text(value) : value);
  const out = { ...view, title: clean(view.title), contractSummary: clean(view.contractSummary), includes: (view.includes || []).map(clean) };
  if (Array.isArray(view.alternatives)) out.alternatives = view.alternatives.map((row) => ({ ...row, title: clean(row.title) }));
  if (view.clientIntent) out.clientIntent = { headline: clean(view.clientIntent.headline), wants: (view.clientIntent.wants || []).map(clean) };
  return out;
}

function transcriptSource(item, sources) {
  return {
    kind: 'transcript',
    quote: item.quote,
    meetingId: item.meetingId,
    purpose: item.purpose,
    speaker: roleSpeaker(item.speaker, sources),
    confidence: item.confidence,
    status: 'proposed',
    quoteVerified: true,
    factId: item.id,
  };
}

function shortSource(item, sources) {
  return { kind: 'transcript', meeting: item.purpose, meetingId: item.meetingId, quote: item.quote, speaker: roleSpeaker(item.speaker, sources) };
}

function boolOf(value) {
  if (typeof value === 'boolean') return value;
  return TRUE_WORDS.has(text(value).toLowerCase());
}

function wordmarkFrom(facts) {
  if (!isPlainObject(facts.logo.wordmarkSpec)) facts.logo.wordmarkSpec = { text: '', case: 'as-is', weight: 700, letterSpacingEm: 0.02 };
  return facts.logo.wordmarkSpec;
}

/** Applies one single-valued transcript fact. */
function applySingleFact(facts, factSources, item, sources) {
  const { path, value } = item;
  switch (path) {
    case 'logo.wordmarkSpec.text':
      wordmarkFrom(facts).text = text(value, 120);
      wordmarkFrom(facts).source = shortSource(item, sources);
      break;
    case 'logo.wordmarkSpec.case':
      wordmarkFrom(facts).case = CASES[text(value).toLowerCase()] || 'as-is';
      break;
    case 'logo.wordmarkSpec.weight': {
      const number = Number.parseInt(value, 10);
      wordmarkFrom(facts).weight = Number.isFinite(number) && number >= 100 && number <= 900 ? Math.round(number / 100) * 100 : WEIGHTS[text(value).toLowerCase()] || 700;
      break;
    }
    case 'logo.wordmarkSpec.letterSpacing': {
      const word = text(value).toLowerCase();
      const number = Number.parseFloat(word);
      wordmarkFrom(facts).letterSpacingEm = Object.prototype.hasOwnProperty.call(SPACING, word) ? SPACING[word] : Number.isFinite(number) ? number : 0.02;
      break;
    }
    case 'contact.onlineOnly':
      facts.contact.onlineOnly = boolOf(value);
      break;
    case 'contact.addressVisibility': {
      const visibility = text(value).toLowerCase();
      facts.contact.addressVisibility = ['full', 'town-only', 'hidden'].includes(visibility) ? visibility : '';
      break;
    }
    case 'timeline.targetLaunchAt':
      if (!DATE_RE.test(text(value))) return false;
      facts.timeline.targetLaunchAt = text(value);
      break;
    case 'content.reuseOldSite':
      facts.content.reuseOldSite = { url: (URL_RE.exec(String(value)) || [''])[0], quote: item.quote };
      break;
    case 'products.focusProduct':
      facts.products.focusProduct = text(value, 200);
      break;
    default:
      setPath(facts, path, text(value, 500));
  }
  factSources[path] = transcriptSource(item, sources);
  if (path.startsWith('logo.wordmarkSpec')) facts.logo.status = facts.logo.status === 'present' ? 'present' : 'text-logo';
  return true;
}

/** Applies one list transcript fact; returns its key in factSources. */
function applyListFact(facts, factSources, item, sources) {
  const { path, value } = item;
  let list;
  let entry;
  switch (path) {
    case 'claims.stats':
      list = facts.claims.stats;
      entry = { id: item.id, value: Number(item.number), unit: text(item.unit, 40), label: text(item.label, 120), status: 'proposed', quoteVerified: true, source: shortSource(item, sources) };
      break;
    case 'claims.regulated':
      list = facts.claims.regulated.mentions;
      entry = { text: text(value, 300), quote: item.quote, meetingId: item.meetingId };
      break;
    case 'products.productFacts':
      list = facts.products.productFacts;
      entry = { text: text(value, 300), quote: item.quote, meetingId: item.meetingId };
      break;
    case 'importantLinks':
      list = facts.importantLinks;
      entry = { label: text(value.replace(URL_RE, ''), 120) || text(value, 120), url: (URL_RE.exec(String(value)) || [''])[0], placement: 'header', quote: item.quote };
      break;
    case 'previewFeedback':
      list = facts.previewFeedback;
      entry = { text: text(value, 300), quote: item.quote, meetingId: item.meetingId };
      break;
    default:
      list = getPath(facts, path);
      if (!Array.isArray(list)) {
        list = [];
        setPath(facts, path, list);
      }
      if (list.some((existing) => text(existing).toLowerCase() === text(value).toLowerCase())) return '';
      entry = text(value, 300);
  }
  list.push(entry);
  const key = `${path}[${list.length - 1}]`;
  factSources[key] = transcriptSource(item, sources);
  return key;
}

/** Client data from the portal (Kundedata): wins over transcript facts. */
function applyClientData(facts, factSources, bank) {
  const general = bank?.generalInfo || {};
  const questions = bank?.websiteCreatorQuestions || {};
  const set = (path, value, extra = null) => {
    const clean = typeof value === 'string' ? text(value, 500) : value;
    if (clean === '' || clean === null || clean === undefined) return;
    setPath(facts, path, clean);
    if (extra) for (const [key, other] of Object.entries(extra)) setPath(facts, key, other);
    factSources[path] = { kind: 'client', status: 'client-confirmed' };
  };
  set('identity.brandName', general.companyName || bank?.businessCard?.companyName);
  set('identity.orgNumber', bank?.brandIdentity?.orgNumber);
  set('contact.email', text(general.companyEmail).toLowerCase(), { 'contact.scope': 'public' });
  set('contact.phone', general.companyPhone);
  set('contact.address', general.companyAddress);
  set('contact.town', questions.town);
  set('socials.instagram', general.instagramUrl);
  set('socials.facebook', general.facebookUrl);
  set('positioning.businessWhat', questions.businessWhat);
  set('positioning.audience', questions.targetAudience);
  set('positioning.toneOfVoice', questions.toneOfVoice);
  set('positioning.story', questions.businessStory);
  const differentiator = text(questions.differentiator, 300);
  if (differentiator && !facts.positioning.differentiators.some((entry) => text(entry).toLowerCase() === differentiator.toLowerCase())) {
    facts.positioning.differentiators.unshift(differentiator);
    // Indexes of transcript differentiators moved by one: collect them first, then write them back
    // shifted, so no entry is overwritten whatever the number of entries.
    const prefix = 'positioning.differentiators[';
    const moved = Object.keys(factSources)
      .filter((name) => name.startsWith(prefix))
      .map((name) => [Number(/\[(\d+)\]$/.exec(name)?.[1]), name])
      .filter(([index]) => Number.isInteger(index));
    const sources = moved.map(([index, name]) => [index, factSources[name]]);
    for (const [, name] of moved) delete factSources[name];
    for (const [index, source] of sources) factSources[`${prefix}${index + 1}]`] = source;
    factSources[`${prefix}0]`] = { kind: 'client', status: 'client-confirmed' };
  }
  for (const link of Array.isArray(general.extraLinks) ? general.extraLinks : []) {
    const url = text(link?.url, 500);
    if (!url) continue;
    facts.importantLinks.push({ label: text(link?.name, 120), url, placement: 'header' });
    factSources[`importantLinks[${facts.importantLinks.length - 1}]`] = { kind: 'client', status: 'client-confirmed' };
  }
  const catalogs = Array.isArray(bank?.productCatalogs) ? bank.productCatalogs.filter(isPlainObject) : [];
  facts.products.catalogs = catalogs;
  if (catalogs.length) factSources['products.catalogs'] = { kind: 'client', status: 'client-confirmed' };
}

/** Sales-card values only fill what nothing else gave. Phone and email are not card fallbacks. */
function applyCardFallbacks(facts, factSources, client) {
  const fill = (path, value) => {
    const clean = text(value, 300);
    if (!clean || text(getPath(facts, path))) return;
    setPath(facts, path, clean);
    factSources[path] = { kind: 'client', status: 'proposed' };
  };
  fill('identity.brandName', client?.brandName || client?.businessName);
  fill('identity.legalName', client?.legalName || client?.businessName);
  fill('identity.orgNumber', client?.orgNumber);
}

function reviewFor(reviews, ...keys) {
  for (const key of keys) {
    const review = reviews?.facts?.[key];
    if (isPlainObject(review)) return review;
  }
  return null;
}

/**
 * Developer reviews: status on every reviewed fact, a value where one was given, rejected values
 * removed. A list entry is found only by its fact id (never by its position, which a rebuild can
 * change), and values are set only on single-valued fact paths.
 */
function applyFactReviews(facts, factSources, reviews) {
  for (const [key, source] of Object.entries(factSources)) {
    const review = /\[\d+\]$/.test(key) ? reviewFor(reviews, source.factId) : reviewFor(reviews, key, source.factId);
    if (!review) continue;
    source.status = review.status;
    source.reviewedBy = text(review.by, 120);
    source.reviewedAt = isoOrEmpty(review.at);
    const match = /^([a-zA-Z.]+)\[(\d+)\]$/.exec(key);
    if (match && match[1] === 'claims.stats') {
      const stat = facts.claims.stats[Number(match[2])];
      if (stat) stat.status = review.status;
      continue;
    }
    if (review.status === 'rejected' && !match && source.kind === 'transcript') setPath(facts, key, typeof getPath(facts, key) === 'boolean' ? false : '');
  }
  for (const [key, review] of Object.entries(reviews?.facts || {})) {
    if (!isPlainObject(review) || review.value === undefined || !SINGLE_PATHS.has(key)) continue;
    setPath(facts, key, review.value);
    // The value is the admin's own: kind admin, whatever the fact's earlier source was. The meeting's
    // quote, speaker, meeting, purpose, confidence and quote check belong to the old value and go; factId stays.
    const { quote: _quote, speaker: _speaker, meetingId: _meetingId, quoteVerified: _verified, purpose: _purpose, confidence: _confidence, ...kept } = factSources[key] || {};
    factSources[key] = { ...kept, kind: 'admin', status: review.status, reviewedBy: text(review.by, 120), reviewedAt: isoOrEmpty(review.at) };
    // The logo text carries its own source: it is the admin's too, without the meeting's quote.
    if (key === 'logo.wordmarkSpec.text' && isPlainObject(facts.logo.wordmarkSpec)) facts.logo.wordmarkSpec.source = { kind: 'admin' };
  }
}

function directiveOf(item, reviews, sources) {
  const review = isPlainObject(reviews?.directives?.[item.id]) ? reviews.directives[item.id] : null;
  const superseded = item.status === 'superseded';
  return {
    id: item.id,
    kind: item.kind,
    target: {
      scope: item.scope || 'section',
      area: item.area,
      route: item.route || null,
      pageKind: item.pageKind || null,
      sectionKind: item.sectionKind || null,
    },
    ask: item.ask,
    quote: item.quote,
    meetingId: item.meetingId,
    source: item.purpose,
    speaker: roleSpeaker(item.speaker, sources),
    confidence: item.confidence,
    priority: item.priority || 'should',
    status: superseded ? 'superseded' : review?.status || 'open',
    ...(superseded ? { supersededBy: item.supersededBy } : {}),
    reviewedBy: text(review?.by, 120),
    reviewedAt: isoOrEmpty(review?.at),
    appliedInJobs: Array.isArray(review?.appliedInJobs) ? review.appliedInJobs.map((job) => text(job, 120)).filter(Boolean) : [],
  };
}

function iterationOf(item, reviews, sources) {
  const review = isPlainObject(reviews?.directives?.[item.id]) ? reviews.directives[item.id] : null;
  const superseded = item.status === 'superseded';
  return {
    id: item.id,
    area: item.area,
    route: item.route || null,
    ask: item.ask,
    keepAsIs: item.keepAsIs === true,
    quote: item.quote,
    meetingId: item.meetingId,
    speaker: roleSpeaker(item.speaker, sources),
    status: superseded ? 'superseded' : review?.status || 'open',
    ...(superseded ? { supersededBy: item.supersededBy } : {}),
  };
}

function availability(availabilityOf, featureKey) {
  if (!featureKey || typeof availabilityOf !== 'function') return 'unknown';
  try {
    const value = text(availabilityOf(featureKey));
    return ['available', 'partial', 'missing'].includes(value) ? value : 'unknown';
  } catch {
    return 'unknown';
  }
}

function projectItems(doc, redactor) {
  const todos = [];
  const openDecisions = [];
  const outOfScope = [];
  for (const row of Array.isArray(doc?.todos) ? doc.todos : []) {
    if (!isPlainObject(row)) continue;
    const item = { id: text(row.id, 80), category: text(row.category, 60), title: text(redactor.text(text(row.title, 180)), 180), detail: text(redactor.text(text(row.detail, 800)), 800), done: row.done === true };
    if (item.category === 'Åpne beslutninger') openDecisions.push(item);
    else if (item.category === 'Utenfor scope') outOfScope.push(item);
    else todos.push(item);
  }
  return { todos, openDecisions, outOfScope };
}

export function offerView(offer, sitePlan) {
  if (!isPlainObject(offer)) return null;
  const alternatives = Array.isArray(offer.alternatives) ? offer.alternatives : [];
  const chosenIndex = offer.chosenOfferIndex === 0 || offer.chosenOfferIndex === 1 ? offer.chosenOfferIndex : null;
  const chosen = alternatives[chosenIndex ?? 0] || null;
  const products = Array.isArray(chosen?.products) ? chosen.products : Array.isArray(offer.products) ? offer.products : [];
  const includes = [];
  for (const product of products) {
    for (const entry of [product?.name, ...(Array.isArray(product?.includes) ? product.includes : [])]) {
      const value = text(entry, 160);
      if (value && !includes.includes(value)) includes.push(value);
    }
  }
  const summary = isPlainObject(offer.contract?.summary) ? offer.contract.summary : null;
  const intent = isPlainObject(offer.clientIntent) ? offer.clientIntent : null;
  return {
    id: text(offer.id, 80),
    status: text(offer.status, 40),
    acceptedAt: sitePlan && text(sitePlan.offerId) === text(offer.id) ? isoOrEmpty(sitePlan.signedAt) : '',
    title: text(summary?.title || products[0]?.name, 160),
    includes: includes.slice(0, 40),
    contractSummary: text(summary?.scopeSummary, 1200),
    ...(alternatives.length >= 2
      ? { alternatives: alternatives.slice(0, 2).map((alternative, index) => ({ index, tierId: text(alternative?.tierId, 40), title: text(alternative?.products?.[0]?.name, 160), chosen: chosenIndex === index })) }
      : {}),
    clientIntent: intent ? { headline: text(intent.headline, 280), wants: (Array.isArray(intent.wants) ? intent.wants : []).map((want) => text(want, 200)).filter(Boolean).slice(0, 8) } : null,
  };
}

export function sitePlanView(plan) {
  if (!isPlainObject(plan)) return null;
  return {
    tierId: text(plan.tierId, 40),
    services: Array.isArray(plan.services) ? plan.services.map((service) => text(service, 40)) : [],
    pages: Math.max(0, Math.round(Number(plan.pages) || 0)),
    billing: plan.billing === 'once' ? 'once' : 'month',
    catalogType: plan.catalogType || null,
    languages: Array.isArray(plan.languages) ? plan.languages.map((lang) => text(lang, 10)).filter(Boolean) : [],
    signedAt: isoOrEmpty(plan.signedAt),
  };
}

function notes(items, type, sources) {
  return items.filter((item) => item.type === type && item.status === 'active').map((item) => ({
    id: item.id,
    text: item.text,
    quote: item.quote,
    meetingId: item.meetingId,
    speaker: roleSpeaker(item.speaker, sources),
  }));
}

// ---------------------------------------------------------------- transcript runs

const WORD_RE = /[\p{L}\p{N}]+/gu;

function wordsWithEnds(value) {
  const nfc = String(value).normalize('NFC');
  const out = [];
  WORD_RE.lastIndex = 0;
  let match;
  while ((match = WORD_RE.exec(nfc))) out.push({ word: match[0].toLowerCase(), end: match.index + match[0].length });
  return { nfc, words: out };
}

/** Every run of RUN_WORDS consecutive words in the transcripts. */
export function transcriptRunSet(transcripts, runWords = RUN_WORDS) {
  const set = new Set();
  for (const transcript of transcripts) {
    const { words } = wordsWithEnds(transcript);
    for (let i = 0; i + runWords <= words.length; i += 1) set.add(words.slice(i, i + runWords).map((entry) => entry.word).join(' '));
  }
  return set;
}

function clipString(value, runs, runWords) {
  const { nfc, words } = wordsWithEnds(value);
  if (words.length < runWords) return { value, clipped: false };
  for (let i = 0; i + runWords <= words.length; i += 1) {
    if (runs.has(words.slice(i, i + runWords).map((entry) => entry.word).join(' '))) {
      return { value: `${nfc.slice(0, words[i + runWords - 2].end)}…`, clipped: true };
    }
  }
  return { value, clipped: false };
}

/** Clips every string in `value` that repeats RUN_WORDS words in a row from a transcript. Returns { value, clipped }. */
export function clipTranscriptRuns(value, transcripts, { runWords = RUN_WORDS } = {}) {
  const runs = transcriptRunSet(transcripts, runWords);
  let clipped = 0;
  const walk = (node) => {
    if (typeof node === 'string') {
      if (!runs.size) return node;
      const result = clipString(node, runs, runWords);
      if (result.clipped) clipped += 1;
      return result.value;
    }
    if (Array.isArray(node)) return node.map(walk);
    if (!isPlainObject(node)) return node;
    const out = {};
    for (const [key, child] of Object.entries(node)) out[key] = walk(child);
    return out;
  };
  return { value: walk(value), clipped };
}

// ---------------------------------------------------------------- size

/** Drops the least useful parts until the stored brief fits `maxBytes`. Returns the list of steps taken. */
export function fitBriefSize(brief, maxBytes = MAX_BRIEF_BYTES - 8 * 1024) {
  const steps = [];
  const cuts = [];
  // What is cut from the profile's lists is recorded in the stats (outside the brief hash) as
  // { path: { kept, total } }. It is kept up to date inside fits(), so its own bytes count against the limit.
  const recordCuts = () => {
    if (!cuts.length || !brief.stats || typeof brief.stats !== 'object') return;
    const trimmedLists = {};
    for (const cut of cuts) {
      if (cut.holder[cut.key].length < cut.rows.length) trimmedLists[cut.path] = { kept: cut.holder[cut.key].length, total: cut.rows.length };
    }
    if (Object.keys(trimmedLists).length) brief.stats.trimmedLists = trimmedLists;
    else delete brief.stats.trimmedLists;
  };
  // The last answer of fits() stands until something in the brief changes (`touch()`), so a state that
  // was just measured is not measured again.
  let known = null;
  const touch = () => { known = null; };
  const fits = () => {
    if (known !== null) return known;
    recordCuts();
    known = storedBytes(brief) <= maxBytes;
    return known;
  };
  const trims = [
    ['superseded', () => {
      brief.directives = brief.directives.filter((item) => item.status !== 'superseded');
      brief.iterations = brief.iterations.filter((item) => item.status !== 'superseded');
    }],
    // Right after superseded items: the profile repeats directive asks, and the Maker reads directives
    // and media today. Only the tails of the profile's lists go (edits, sections, menu items, new pages,
    // out-of-scope rows, important pages, in that order); each list keeps its first N rows in order, N the
    // largest count that makes the brief fit (at least one row), and the profile object itself stays.
    // A list with fewer than two rows is left alone. When a later step frees room, the cut rows come back
    // (see the end of this function).
    ['profile', () => {
      const website = brief.profile?.website;
      if (!website || typeof website !== 'object') return;
      const holders = [
        ['website.edits', website, 'edits'],
        ['website.sections', website, 'sections'],
        ['website.routing.nav', website.routing, 'nav'],
        ['website.pages.new', website.pages, 'new'],
        ['website.outOfScope', website, 'outOfScope'],
        ['website.pages.important', website.pages, 'important'],
      ];
      for (const [path, holder, key] of holders) {
        if (fits()) break;
        if (!holder || typeof holder !== 'object' || !Array.isArray(holder[key]) || holder[key].length < 2) continue;
        const rows = holder[key];
        cuts.push({ path, holder, key, rows });
        holder[key] = rows.slice(0, 1);
        touch();
        if (!fits()) continue;
        let low = 1;
        let high = rows.length;
        // Halving finds the largest count that fits. The list's own entry in stats.trimmedLists makes the
        // sizes uneven by a few bytes, never by a whole row, and the whole list was measured before.
        while (low < high) {
          const mid = Math.ceil((low + high) / 2);
          holder[key] = rows.slice(0, mid);
          touch();
          if (fits()) low = mid;
          else high = mid - 1;
        }
        holder[key] = rows.slice(0, low);
        recordCuts();
        known = true; // `low` was measured as fitting (1 above, or a halving step)
      }
    }],
    ['notes', () => {
      brief.followUps = brief.followUps.slice(0, 30);
      brief.approvalSignals = brief.approvalSignals.slice(0, 20);
      brief.requests = brief.requests.slice(0, 20);
      brief.openQuestions = brief.openQuestions.slice(0, 30);
    }],
    ['media', () => {
      brief.facts.media.manifest = brief.facts.media.manifest.slice(0, 200);
    }],
    ['lists', () => {
      brief.directives = brief.directives.slice(0, 200);
      brief.iterations = brief.iterations.slice(0, 100);
      brief.promises = brief.promises.slice(0, 100);
      brief.facts.previewFeedback = brief.facts.previewFeedback.slice(0, 50);
      brief.facts.products.productFacts = brief.facts.products.productFacts.slice(0, 50);
    }],
    ['catalogs', () => {
      // The Maker reads catalogs from the CMS setup or the client data when the brief has none.
      brief.facts.products.catalogs = [];
    }],
    ['hard', () => {
      brief.directives = brief.directives.slice(0, 60);
      brief.iterations = brief.iterations.slice(0, 30);
      brief.facts.media.manifest = brief.facts.media.manifest.slice(0, 50);
    }],
  ];
  for (const [name, trim] of trims) {
    if (fits()) break;
    trim();
    // The profile step leaves what it knows about the brief in `known`; every other step just changes it.
    if (name !== 'profile') touch();
    steps.push(name);
  }
  // The profile step ran first and cut lists to what fit with the directives, notes and media still whole.
  // A later step may have freed room: the cut lists get rows back, most important list first (the whole
  // list first, then as many as fit). The menu never gets a row back whose route is a new page that is
  // still cut, and rows that already point at such a page go.
  if (cuts.length) {
    const room = fits();
    const newCut = cuts.find((cut) => cut.path === 'website.pages.new');
    const routeOf = (row) => (row && typeof row === 'object' ? row.route : undefined);
    for (const cut of [...cuts].reverse()) {
      const { holder, key, rows } = cut;
      let limit = rows.length;
      if (cut.path === 'website.routing.nav' && newCut && newCut.holder[newCut.key].length < newCut.rows.length) {
        const gone = new Set(newCut.rows.slice(newCut.holder[newCut.key].length).map(routeOf).filter((route) => typeof route === 'string' && route));
        const first = rows.findIndex((row) => gone.has(routeOf(row)));
        // No row may point at a cut page, so the menu may end up empty here (the one-row floor of the
        // other lists does not apply).
        if (first !== -1) limit = first;
      }
      let low = Math.min(holder[key].length, limit);
      if (room) {
        let high = limit;
        holder[key] = rows.slice(0, limit);
        touch();
        if (fits()) low = limit;
        while (low < high) {
          const mid = Math.ceil((low + high) / 2);
          holder[key] = rows.slice(0, mid);
          touch();
          if (fits()) low = mid;
          else high = mid - 1;
        }
      }
      holder[key] = rows.slice(0, low);
      touch();
    }
  }
  recordCuts();
  return steps;
}

// ---------------------------------------------------------------- the envelope

/**
 * @param {object} input
 * @param {object} input.client       the sales client record
 * @param {object} input.sources      gatherBriefSources() result
 * @param {object} input.extraction   { items (reduced), meetings: [{meetingId, chunks, droppedUnverified, droppedInvalid, costUsd, routes}], durationMs }
 * @param {object} input.reviews      readReviews() result
 * @param {Date}   [input.now]
 * @returns the brief without version and hash (store.saveBrief adds them)
 */
export function assembleBrief({ client, sources: given, extraction = {}, reviews = {}, now = new Date() }) {
  const sources = { ...given, knownNames: namesFor(client, given) };
  const givenKeys = Array.isArray(sources.phoneBlockKeys) ? sources.phoneBlockKeys : [];
  const blockKeys = [...(givenKeys.includes('*') ? ['*'] : []), ...phoneBlockKeysFrom(client, givenKeys)];
  const redactor = buildRedactor({ names: sources.knownNames, brandValues: brandValuesFor(client, sources), phoneBlockKeys: blockKeys });
  const { items, renamed } = redactMeetingText(Array.isArray(extraction.items) ? extraction.items : [], redactor);
  const active = items.filter((item) => item.status !== 'superseded');
  const language = text(client?.language, 10) || 'no';
  const facts = emptyFacts(language);
  const factSources = {};

  for (const item of active.filter((entry) => entry.type === 'fact')) {
    // Website and business paths belong to the profile, never to brief.facts.
    if (String(item.path || '').startsWith('website.') || String(item.path || '').startsWith('business.')) continue;
    // Card, MyPhoner and booker phone/email stay out. Kundedata and admin reviews are applied later.
    if (blockedContactFact(item, client, sources?.phoneBlockKeys)) continue;
    if (LIST_PATHS.has(item.path)) applyListFact(facts, factSources, item, sources);
    else applySingleFact(facts, factSources, item, sources);
  }
  applyClientData(facts, factSources, sources.bank);
  applyCardFallbacks(facts, factSources, client);
  applyFactReviews(facts, factSources, reviews);
  facts.media.manifest = Array.isArray(sources.media) ? sources.media : [];
  if (facts.media.manifest.some((item) => /logo/i.test(item.bucket))) facts.logo.status = 'present';
  else if (facts.logo.status === 'unknown') facts.logo.status = facts.logo.wordmarkSpec ? 'text-logo' : 'missing';
  const cmsSetup = isPlainObject(sources.cmsSetup) ? structuredClone(sources.cmsSetup) : null;
  if (isPlainObject(cmsSetup?.seller)) {
    if (!text(cmsSetup.seller.legalName)) cmsSetup.seller.legalName = facts.identity.legalName;
    if (!text(cmsSetup.seller.orgNumber)) cmsSetup.seller.orgNumber = facts.identity.orgNumber;
  }

  const promises = active.filter((item) => item.type === 'promise').map((item) => ({
    id: item.id,
    featureKey: item.featureKey || '',
    text: item.text,
    quote: item.quote,
    meetingId: item.meetingId,
    speaker: roleSpeaker(item.speaker, sources),
    availability: availability(sources.availabilityOf, item.featureKey),
  }));
  const unbuiltPromises = [...new Set(promises.filter((item) => ['partial', 'missing'].includes(item.availability)).map((item) => item.featureKey))].sort();
  const project = projectItems(sources.projectDocument, redactor);
  const directiveList = items.filter((item) => item.type === 'directive').map((item) => directiveOf(item, reviews, sources));
  const iterationList = items.filter((item) => item.type === 'iteration').map((item) => iterationOf(item, reviews, sources));
  const profile = buildProfile({
    items,
    facts,
    factSources,
    directives: directiveList,
    outOfScope: project.outOfScope,
    client,
    sources,
    reviews,
    renamed,
  });
  const targetLaunchAt = DATE_RE.test(facts.timeline.targetLaunchAt) ? facts.timeline.targetLaunchAt : DATE_RE.test(text(client?.websiteDueOverride)) ? text(client.websiteDueOverride) : '';
  const targetLaunchSource = DATE_RE.test(facts.timeline.targetLaunchAt) ? factSources['timeline.targetLaunchAt']?.kind || 'transcript' : targetLaunchAt ? 'due-override' : '';

  const meetingStats = Array.isArray(extraction.meetings) ? extraction.meetings : [];
  const routes = [...new Set(meetingStats.flatMap((meeting) => meeting.routes || []))].sort();
  const chunkTotals = meetingStats.reduce((sum, meeting) => {
    for (const key of ['total', 'cached', 'extracted', 'failed', 'skipped', 'waiting', 'gaps']) sum[key] = (sum[key] || 0) + (Number(meeting.chunks?.[key]) || 0);
    return sum;
  }, {});

  let brief = {
    schema: DELIVERY_BRIEF_SCHEMA_ID,
    generatedAt: now.toISOString(),
    salesClientId: text(client?.id),
    inputs: {
      meetings: sources.parts.meetings,
      offerHash: sources.offerHash || '',
      planHash: sources.parts.plan || '',
      bankRevision: sources.parts.bank || '',
      gateHash: sources.gate?.inputHash || sources.parts.gate || '',
      reviewsRevision: Number(reviews?.revision) || 0,
      seoRevision: sources.seo?.revision || sources.parts.seo || '',
      promptHash: sources.promptHash || '',
      inputHash: sources.inputHash || '',
    },
    sitePlan: sitePlanView(sources.sitePlan),
    offer: redactOffer(offerView(sources.offer, sources.sitePlan), redactor),
    facts,
    profile,
    factSources,
    directives: directiveList,
    iterations: iterationList,
    clientApproved: Boolean(text(cmsSetup?.approval?.clientApprovedAt)),
    changeRequests: Array.isArray(sources.changeRequests) ? sources.changeRequests : [],
    todos: project.todos,
    openDecisions: project.openDecisions,
    outOfScope: project.outOfScope,
    transcripts: sources.meetings.map((meeting) => ({ meetingId: meeting.meetingId, purpose: meeting.purpose, startedAt: isoOrEmpty(meeting.startedAt), sha256: meeting.sha256, chars: meeting.chars })),
    promises,
    unbuiltPromises,
    followUps: active.filter((item) => item.type === 'followUp').map((item) => ({
      id: item.id,
      dueAt: text(item.dueAt, 40),
      who: roleSpeaker(item.who, sources),
      channel: text(item.channel, 40),
      text: item.text,
      quote: item.quote,
      meetingId: item.meetingId,
      confidence: item.confidence,
    })),
    approvalSignals: notes(items, 'approvalSignal', sources),
    requests: active.filter((item) => item.type === 'request').map((item) => ({ id: item.id, kind: item.kind, text: item.text, quote: item.quote, meetingId: item.meetingId, speaker: roleSpeaker(item.speaker, sources) })),
    openQuestions: notes(items, 'openQuestion', sources),
    seo: { agreedKeywords: Array.isArray(sources.seo?.agreedKeywords) ? sources.seo.agreedKeywords : [] },
    cmsSetup,
    gate: sources.gate ? { devComplete: sources.gate.devComplete, missingDev: sources.gate.missingDev, inputHash: sources.gate.inputHash, lines: sources.gate.lines } : null,
    delivery: { stage: text(client?.delivery?.stage, 40), targetLaunchAt, targetLaunchSource },
    stats: {
      extractedItems: Number(extraction.extractedItems) || items.length,
      keptItems: active.length,
      droppedUnverifiedQuotes: meetingStats.reduce((sum, meeting) => sum + (Number(meeting.droppedUnverified) || 0), 0),
      droppedInvalid: meetingStats.reduce((sum, meeting) => sum + (Number(meeting.droppedInvalid) || 0), 0),
      supersededItems: items.length - active.length,
      costUsd: Math.round(meetingStats.reduce((sum, meeting) => sum + (Number(meeting.costUsd) || 0), Number(extraction.mergeUsd) || 0) * 1e6) / 1e6,
      route: routes.join('|'),
      chunks: chunkTotals,
      durationMs: Math.max(0, Math.round(Number(extraction.durationMs) || 0)),
      bytes: 0,
      clipped: 0,
    },
  };

  const clipped = clipTranscriptRuns(brief, sources.meetings.map((meeting) => meeting.transcript));
  brief = clipped.value;
  brief.stats.clipped = clipped.clipped;
  // Brief-wide backstop (backstop.js): blocked numbers and known full names in every string, whatever
  // field they ended up in. Kundedata and admin-review values are exempt.
  brief.stats.backstopRedactions = backstopBrief(brief, {
    names: sources.knownNames,
    brandValues: brandValuesFor(client, sources),
    phoneBlockKeys: blockKeys,
    exemptFacts: exemptFactPaths(factSources, reviews),
  });
  const trimmed = fitBriefSize(brief);
  if (trimmed.length) brief.stats.trimmed = trimmed;
  brief.stats.bytes = storedBytes(brief);
  return brief;
}
