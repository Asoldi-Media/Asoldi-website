/**
 * Pure workshop guide. One question-bank entry becomes one line.
 * Spoken stages stay in order; internal lines sit in a separate staff box.
 * Missing profile, bank or internal profile leaves those lines open; it does not throw.
 */
import { CLIENT_DATA_POINTS } from '../client-data-points.js';
import { NUMBER_WORD, ROLE_WORDS } from '../delivery-brief/redact.js';
import { sha256 } from '../delivery-brief/text.js';

const SCHEMA = 'asoldi.workshop-guide/1';
const VALUE_MAX = 120;
const STATUSES = new Set(['open', 'filled', 'conflict']);
const LANGUAGE_PLACEHOLDER = 'norsk (norge)';
const DEFAULT_OPENING_DAYS = [
  { day: 'Mandag', opensAt: '08:00', closesAt: '16:00', closed: false },
  { day: 'Tirsdag', opensAt: '08:00', closesAt: '16:00', closed: false },
  { day: 'Onsdag', opensAt: '08:00', closesAt: '16:00', closed: false },
  { day: 'Torsdag', opensAt: '08:00', closesAt: '16:00', closed: false },
  { day: 'Fredag', opensAt: '08:00', closesAt: '16:00', closed: false },
  { day: 'Lørdag', opensAt: '10:00', closesAt: '14:00', closed: true },
  { day: 'Søndag', opensAt: '10:00', closesAt: '14:00', closed: true },
];

const FIELD_POINTS = {
  'business.companyName': ['business-name'],
  'business.industry': ['industry'],
  'business.orgNumber': ['org-number'],
  'business.email': ['company-email'],
  'business.phone': ['phone'],
  'business.address': ['address', 'town'],
  'business.openingHours': ['opening-hours'],
  'business.socials': ['instagram', 'facebook', 'social-links'],
  'business.businessWhat': ['business-what'],
  'business.audience': ['target-audience'],
  'business.tone': ['tone'],
  'business.language': ['language'],
};

const WEBSITE_PORTAL = {
  'website.goal.text': 'main-cta',
  'website.goal.url': 'main-cta-url',
  'website.sections': 'custom-sections',
  'website.pages.important': 'wanted-pages',
};

// Spoken parts of a multi-ref business field. Visibility and service area are staff facts, never quoted.
const SPOKEN_CHILDREN = {
  'business.address': ['address', 'town'],
};

const SECTION_KIND_LABELS = {
  reviews: 'anmeldelser',
  gallery: 'galleri',
  menu: 'meny',
  team: 'teamet',
  hero: 'toppseksjonen',
  about: 'om oss',
  contact: 'kontakt',
  faq: 'vanlige spørsmål',
  services: 'tjenester',
  pricing: 'priser',
  testimonials: 'omtaler',
  products: 'produkter',
  blog: 'blogg',
  map: 'kart',
  booking: 'booking',
};

const ASSISTANT_FIELD = {
  hours: 'business.openingHours',
};

const PAGE_NAMES = {
  kontakt: 'kontaktsiden',
  'om-oss': 'siden om oss',
  om: 'siden om oss',
  priser: 'prissiden',
  pris: 'prissiden',
  tjenester: 'tjenestesiden',
  tjeneste: 'tjenestesiden',
  blogg: 'bloggen',
  galleri: 'gallerisiden',
  meny: 'menysiden',
  booking: 'bookingsiden',
  faq: 'siden for vanlige spørsmål',
  team: 'teamsiden',
  produkter: 'produktsiden',
  anmeldelser: 'anmeldelsessiden',
  portefolje: 'porteføljesiden',
};

const SPOKEN_ACTIONS = { keep: 'beholdes', drop: 'fjernes', custom: 'legges til' };

const LANGUAGE_WORDS = {
  no: 'norsk (bokmål)', nb: 'norsk (bokmål)', nob: 'norsk (bokmål)', nn: 'nynorsk', nno: 'nynorsk',
  en: 'engelsk', eng: 'engelsk', sv: 'svensk', swe: 'svensk', da: 'dansk', dan: 'dansk', de: 'tysk', deu: 'tysk',
};
const LANGUAGE_CODE = /^[a-z]{2,3}(?:[-_][a-z]{2,4})?$/i;

const POINTS = new Map(CLIENT_DATA_POINTS.map((point) => [point.id, point]));

function getPath(root, path) {
  const parts = String(path || '').split('.').filter(Boolean);
  let cursor = root;
  for (const part of parts) {
    if (!cursor || typeof cursor !== 'object') return undefined;
    cursor = cursor[part];
  }
  return cursor;
}

const NEW_PAGE_WORDS = 'en ny side';

function newPages(count) {
  return count === 1 ? NEW_PAGE_WORDS : `${count} nye sider`;
}

/** Adds "og N nye sider" to the last spoken part, or says it alone when nothing is left. */
function withDropped(parts, dropped) {
  if (!dropped) return parts;
  const list = parts.filter(Boolean);
  if (!list.length) return [newPages(dropped)];
  list[list.length - 1] = `${list[list.length - 1]} og ${newPages(dropped)}`;
  return list;
}

/** The hashes P1 puts after a name-free route: sha256(directive id), first six characters. */
export function routeHashesOf(directives) {
  return new Set((Array.isArray(directives) ? directives : []).map((item) => sha256(String(item?.id || '')).slice(0, 6)));
}

/** P1 swaps a route that held a name for a hashed one ("/side-1711e1", "/om-81327a"): it must not be spoken. */
function isHashedRoute(route, hashes) {
  const path = String(route ?? '').trim().split(/[?#]/)[0].replace(/\/+$/, '');
  if (!path.startsWith('/')) return false;
  const match = /-([0-9a-f]{6})$/.exec(path);
  if (!match) return false;
  // The set only matters for all-digit hashes: P1's directives can be cut after the profile is built, so a hash with a
  // hex letter counts without it. Without any set, any six hex characters count.
  return !(hashes instanceof Set) || hashes.has(match[1]) || /[a-f]/.test(match[1]);
}

function pageWords(route, hashes) {
  const raw = String(route ?? '').trim();
  if (!raw) return '';
  if (!raw.startsWith('/')) return raw;
  const path = raw.split(/[?#]/)[0].replace(/\/+$/, '');
  if (!path || path === '/index' || path === '/hjem') return 'forsiden';
  if (isHashedRoute(path, hashes)) return NEW_PAGE_WORDS;
  const slug = path.slice(1);
  return PAGE_NAMES[slug.toLowerCase()] || `siden ${path}`;
}

function routesToWords(text, hashes) {
  const pieces = String(text ?? '').split(/\s*,\s*/).filter(Boolean);
  const kept = pieces.filter((piece) => !isHashedRoute(piece, hashes));
  if (kept.length < pieces.length) {
    const words = kept.length ? routesToWords(kept.join(', '), hashes) : '';
    return withDropped(words ? [words] : [], pieces.length - kept.length).join('');
  }
  return String(text ?? '').replace(/(^|[\s,;])(\/[^\s,;]*)/g, (_all, lead, route) => `${lead}${pageWords(route, hashes)}`);
}

function stripPeriod(value) {
  return String(value ?? '').replace(/[.\s]+$/, '');
}

const REDACTED_NOTE = ' (redigert, ikke les opp)';
const UNREADABLE_NOTICE = 'Interne data kunne ikke leses';
const UNVERIFIED_NOTE = ' (ikke bekreftet: interne data kunne ikke leses)';
const ROLE_WORD_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:${Object.values(ROLE_WORDS).flat().sort((a, b) => b.length - a.length).join('|')})(?![\\p{L}\\p{N}])`,
  'iu',
);

/** True when a VALUE holds a P1 placeholder: a role word as a whole word, or the number word. Never test a template. */
export function isRedacted(value) {
  const text = String(value ?? '');
  return text.includes(NUMBER_WORD) || ROLE_WORD_RE.test(text);
}

function joinList(items) {
  const list = items.filter(Boolean);
  if (list.length < 2) return list.join('');
  return `${list.slice(0, -1).join(', ')} og ${list[list.length - 1]}`;
}

function languageInfo(value) {
  const tokens = (Array.isArray(value) ? value : [value])
    .flatMap((item) => String(item ?? '').split(/[,;/]+|\s+og\s+/))
    .map((item) => item.trim())
    .filter(Boolean);
  const words = [];
  const unknown = [];
  for (const token of tokens) {
    const key = token.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(LANGUAGE_WORDS, key)) {
      if (!words.includes(LANGUAGE_WORDS[key])) words.push(LANGUAGE_WORDS[key]);
    } else if (LANGUAGE_CODE.test(token) && token.length <= 3) {
      unknown.push(token);
    } else if (!words.includes(token)) words.push(token);
  }
  return { words: joinList(words), unknown };
}

function clipWords(text, max) {
  if (text.length <= max) return text;
  let cut = text.slice(0, max - 1);
  // Never cut mid-word: when the cut falls inside a word, step back to the last space.
  if (!/\s/.test(text.charAt(max - 1))) {
    const space = cut.search(/\s\S*$/);
    if (space > 0) cut = cut.slice(0, space);
  }
  return `${cut.trimEnd()}…`;
}

function clip(value) {
  return clipWords(String(value ?? '').replace(/\s+/g, ' ').trim(), VALUE_MAX);
}

/** Joins a spoken list; when too long it is cut at an item boundary and ends "og N til". */
function joinCapped(items, separator) {
  const list = items.map((item) => String(item ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean);
  const full = list.join(separator);
  if (full.length <= VALUE_MAX) return full;
  if (list.length === 1) return clipWords(list[0], VALUE_MAX);
  for (let count = list.length - 1; count >= 1; count -= 1) {
    const text = `${list.slice(0, count).join(separator)} og ${list.length - count} til`;
    if (text.length <= VALUE_MAX) return text;
  }
  return `${clipWords(list[0], VALUE_MAX - ` og ${list.length - 1} til`.length)} og ${list.length - 1} til`;
}

function fillSlot(template, token, value) {
  return String(template ?? '').replaceAll(`{${token}}`, () => String(value ?? ''));
}

function collapseSpaces(text) {
  return String(text || '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([,.])/g, '$1')
    .replace(/(?<!\.)\.\.(?!\.)/g, '.')
    .replace(/([?!])\./g, '$1')
    .replace(/\(\s*\)/g, '')
    .replace(/«\s*»/g, '')
    .trim();
}

function capitalizeSentence(text) {
  const trimmed = collapseSpaces(text);
  if (!trimmed) return '';
  const first = trimmed.charAt(0);
  if ((first >= 'a' && first <= 'z') || 'æøå'.includes(first)) return first.toUpperCase() + trimmed.slice(1);
  return trimmed;
}

function withoutSource(template, value) {
  let text = String(template || '');
  const rules = [
    [/Fra \{source\} har vi at/g, 'Vi har notert at'],
    [/Fra \{source\} har vi/g, 'Vi har'],
    [/I \{source\} står det at/g, 'Vi har notert at'],
    [/I \{source\} ble vi enige om at/g, 'Vi ble enige om at'],
    [/E-posten \{value\} står i \{source\}/g, 'Vi har e-postadressen {value}'],
    [/Telefonnummeret \{value\} står i \{source\}/g, 'Vi har telefonnummeret {value}'],
    [/Ifølge \{source\} er/g, 'Så vidt vi vet er'],
    [/ står i \{source\}/g, ' er notert'],
    [/,\s*ifølge \{source\}/g, ''],
    [/\s*[Ii]følge \{source\}/g, ''],
    [/ i \{source\}/g, ''],
    [/I \{source\}/g, ''],
    [/ fra \{source\}/g, ''],
    [/Fra \{source\}/g, ''],
    [/\s*\(\{source\}\)/g, ''],
    [/\{source\}/g, ''],
  ];
  for (const [pattern, replacement] of rules) text = text.replace(pattern, replacement);
  return capitalizeSentence(fillSlot(text, 'value', value));
}

function applyTemplate(template, value, source) {
  const safeSource = String(source ?? '').trim();
  const safeValue = stripPeriod(value);
  if (!safeSource) return withoutSource(template, safeValue);
  let text = String(template || '');
  if (/^kundedata$/i.test(safeSource)) text = text.replace(/I \{source\} ble vi enige om at/g, 'I {source} står det at');
  return collapseSpaces(fillSlot(fillSlot(text, 'value', safeValue), 'source', safeSource));
}

function isStatus(value) {
  return STATUSES.has(value);
}

function isRefSlot(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && (value.ref || value.kundedata) && !value.sectionKind && !value.name && !value.ask);
}

function presentValue(value) {
  if (value == null) return false;
  if (typeof value === 'string') return value.trim() !== '';
  if (typeof value === 'number' || typeof value === 'boolean') return true;
  if (Array.isArray(value)) return value.length > 0;
  if (isRefSlot(value)) return false;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return false;
}

function readBankPath(bank, token) {
  const key = String(token || '');
  if (!key.startsWith('bank.')) return undefined;
  return getPath(bank, key.slice(5));
}

function asText(value) {
  if (typeof value === 'string' || typeof value === 'number') return String(value).trim();
  if (!Array.isArray(value)) return '';
  return value.map((item) => {
    if (typeof item === 'string' || typeof item === 'number') return String(item).trim();
    if (item && typeof item === 'object') return String(item.url || item.href || item.name || item.phrase || '').trim();
    return '';
  }).filter(Boolean).join(', ');
}

function hoursAreDefault(days) {
  if (!Array.isArray(days) || days.length !== DEFAULT_OPENING_DAYS.length) return false;
  return DEFAULT_OPENING_DAYS.every((expected, index) => {
    const row = days[index] || {};
    return String(row.day || '').trim() === expected.day
      && String(row.opensAt || '').trim() === expected.opensAt
      && String(row.closesAt || '').trim() === expected.closesAt
      && Boolean(row.closed) === expected.closed;
  });
}

function hoursText(bank) {
  const hours = bank?.openingHours;
  if (!hours || typeof hours !== 'object') return '';
  const url = String(hours.googleBusinessSyncUrl || '').trim();
  if (url) return url;
  const days = Array.isArray(hours.days) ? hours.days : [];
  if (!days.length || hoursAreDefault(days)) return '';
  return days.map((day) => {
    if (!day || day.closed) return '';
    const opens = String(day.opensAt || '').trim();
    const closes = String(day.closesAt || '').trim();
    if (!opens && !closes) return '';
    return `${String(day.day || '').trim()} ${opens}${closes ? `–${closes}` : ''}`.trim();
  }).filter(Boolean).join(', ');
}

function pointText(bank, pointId) {
  const point = POINTS.get(pointId);
  if (!point || !bank || typeof bank !== 'object') return '';
  if (point.kind === 'hours') return hoursText(bank);
  if (point.kind === 'language') {
    for (const token of point.texts || []) {
      const value = asText(readBankPath(bank, token));
      if (value && value.toLowerCase() !== LANGUAGE_PLACEHOLDER) return value;
    }
    return '';
  }
  if (point.list) {
    const listed = asText(readBankPath(bank, point.list));
    if (listed) return listed;
  }
  for (const token of point.texts || []) {
    const value = asText(readBankPath(bank, token));
    if (value) return value;
  }
  return '';
}

function lensForField(bank, fieldPath) {
  const ids = FIELD_POINTS[fieldPath] || [];
  const parts = [];
  for (const id of ids) {
    const value = pointText(bank, id);
    if (value && !parts.includes(value)) parts.push(value);
  }
  return parts.join(', ');
}

function factPathOf(ref) {
  const raw = String(ref || '');
  return raw.startsWith('facts.') ? raw.slice('facts.'.length) : raw;
}

function resolveRef(slot, facts) {
  if (!slot || typeof slot !== 'object' || !slot.ref || !facts || typeof facts !== 'object') return undefined;
  const factPath = factPathOf(slot.ref);
  const value = getPath(facts, factPath);
  return presentValue(value) ? { value, factPath } : undefined;
}

function childRefText(fieldPath, child, ctx) {
  if (!isRefSlot(child)) return null;
  if (child.ref) {
    const resolved = resolveRef(child, ctx.facts);
    if (!resolved) return null;
    const text = clip(displayRaw(fieldPath, resolved.value, ctx.labels, false, ctx.routeHashes));
    if (!text) return null;
    return { text, factPath: resolved.factPath };
  }
  const via = pointText(ctx.bank, String(child.kundedata || ''));
  if (!via) return null;
  return { text: via, factPath: '', fromBank: true };
}

function businessRaw(ctx, fieldPath) {
  const key = fieldPath.slice('business.'.length);
  const slot = ctx.profile?.business?.[key];
  let wrongRef = false;
  if (isRefSlot(slot)) {
    const spokenKeys = SPOKEN_CHILDREN[fieldPath];
    const lastSegment = String(slot.ref || '').split('.').filter(Boolean).pop() || '';
    const spokenRef = !slot.ref || !spokenKeys || spokenKeys.includes(lastSegment);
    const resolved = spokenRef ? resolveRef(slot, ctx.facts) : undefined;
    if (!spokenRef) wrongRef = true;
    if (resolved) return { value: resolved.value, fromBank: false, factPaths: [resolved.factPath] };
    if (slot.kundedata) {
      const multi = SPOKEN_CHILDREN[fieldPath] && (FIELD_POINTS[fieldPath] || []).includes(String(slot.kundedata));
      const via = multi ? lensForField(ctx.bank, fieldPath) : pointText(ctx.bank, String(slot.kundedata));
      if (via) return { value: via, fromBank: true, factPaths: [], clientSource: wrongRef };
    }
  } else if (slot && typeof slot === 'object' && !Array.isArray(slot)) {
    const parts = [];
    const factPaths = [];
    let anyRef = false;
    let fromBank = false;
    const spokenKeys = SPOKEN_CHILDREN[fieldPath];
    for (const [childKey, child] of Object.entries(slot)) {
      if (spokenKeys && !spokenKeys.includes(childKey)) continue;
      if (!isRefSlot(child)) continue;
      anyRef = true;
      const resolved = childRefText(fieldPath, child, ctx);
      if (!resolved) continue;
      parts.push(resolved.text);
      if (resolved.factPath) factPaths.push(resolved.factPath);
      if (resolved.fromBank) fromBank = true;
    }
    if (anyRef && parts.length) return { value: parts.join(', '), fromBank, factPaths };
    if (anyRef) return { value: '', fromBank: false, factPaths: [] };
  } else if (typeof slot === 'string' || typeof slot === 'number' || typeof slot === 'boolean') {
    return { value: slot, fromBank: false, factPaths: [] };
  }
  const lens = lensForField(ctx.bank, fieldPath);
  if (lens) return { value: lens, fromBank: true, factPaths: [], clientSource: wrongRef };
  return { value: '', fromBank: false, factPaths: [] };
}

function portalDomain(bank) {
  if (!bank || typeof bank !== 'object') return '';
  const setup = bank.domainSetup && typeof bank.domainSetup === 'object' ? bank.domainSetup.domain : '';
  const primary = typeof setup === 'string' ? setup.trim() : '';
  if (primary) return primary;
  const alt = bank.websiteCreatorQuestions?.websiteDomain;
  return typeof alt === 'string' ? alt.trim() : '';
}

function storedMeaningful(fieldPath, value, labels) {
  if (Array.isArray(value)) return true;
  if (presentValue(value)) return true;
  if (value === '') {
    const table = labelTable(labels, fieldPath);
    if (table && Object.prototype.hasOwnProperty.call(table, '')) return true;
  }
  return false;
}

function websiteRaw(ctx, fieldPath) {
  const value = getPath(ctx.profile, fieldPath);
  if (isRefSlot(value)) return { value: '', fromBank: false, factPaths: [] };
  if (storedMeaningful(fieldPath, value, ctx.labels)) return { value, fromBank: false, factPaths: [] };
  if (fieldPath === 'website.domain.name') {
    const domain = portalDomain(ctx.bank);
    if (domain) return { value: domain, fromPortal: true, fromBank: true, factPaths: [] };
  }
  const pointId = WEBSITE_PORTAL[fieldPath];
  if (pointId) {
    const via = pointText(ctx.bank, pointId);
    if (via) return { value: via, fromPortal: true, fromBank: true, factPaths: [] };
  }
  return { value: value ?? '', fromBank: false, factPaths: [] };
}

function labelTable(labels, fieldPath) {
  const table = labels?.[fieldPath];
  return table && typeof table === 'object' ? table : null;
}

const ROUTE_LIST_FIELDS = new Set(['website.pages.important', 'website.pages.new', 'website.routing.nav']);

function splitTarget(target) {
  const tokens = String(target || '').trim().split(/\s+/).filter(Boolean);
  const route = tokens.find((token) => token.startsWith('/')) || '';
  const area = tokens.filter((token) => token !== route);
  return { route, area };
}

function spokenSection(raw, labels, hashes) {
  const kind = raw.sectionKind == null ? '' : String(raw.sectionKind);
  const known = Object.prototype.hasOwnProperty.call(SECTION_KIND_LABELS, kind) ? SECTION_KIND_LABELS[kind] : '';
  const action = raw.action == null ? '' : String(raw.action);
  let actionWord = '';
  if (Object.prototype.hasOwnProperty.call(SPOKEN_ACTIONS, action)) actionWord = SPOKEN_ACTIONS[action];
  const page = raw.route ? pageWords(raw.route, hashes) : '';
  const note = stripPeriod(String(raw.note || '').replace(/\s+/g, ' ').trim());
  const bits = [known || 'en seksjon', page ? `på ${page}` : '', actionWord].filter(Boolean).join(' ');
  return !known && note && note.length <= 40 ? `${bits} (${note})` : bits;
}

function spokenEdit(raw, hashes) {
  const ask = stripPeriod(raw.ask);
  if (!ask) return '';
  const { route, area } = splitTarget(raw.target || raw.route);
  let prefix = '';
  if (route) prefix = `på ${pageWords(route, hashes)}`;
  else if (area.includes('site')) prefix = 'på hele nettsiden';
  return prefix ? `${prefix} «${ask}»` : ask;
}

function listSeparator(fieldPath, staff) {
  return !staff && (fieldPath === 'website.edits' || fieldPath === 'website.sections') ? '; ' : ', ';
}

function displayRaw(fieldPath, raw, labels, staff = false, hashes = null) {
  if (raw == null) return '';
  if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') {
    const text = String(raw);
    const table = labelTable(labels, fieldPath);
    if (table && Object.prototype.hasOwnProperty.call(table, text)) return String(table[text]);
    if (!staff && ROUTE_LIST_FIELDS.has(fieldPath)) return routesToWords(text, hashes);
    return text;
  }
  if (Array.isArray(raw)) {
    if (staff) return raw.map((item) => displayRaw(fieldPath, item, labels, staff, hashes)).filter(Boolean).join(listSeparator(fieldPath, true));
    const spoken = spokenParts(fieldPath, raw, labels, hashes);
    return withDropped(spoken.parts, spoken.dropped).filter(Boolean).join(listSeparator(fieldPath, false));
  }
  if (typeof raw === 'object') {
    if (isRefSlot(raw)) return '';
    if (fieldPath === 'website.sections' || raw.sectionKind || raw.action) {
      if (!staff) return spokenSection(raw, labels, hashes);
      const actionTable = labelTable(labels, 'website.sections.action');
      const action = actionTable && raw.action != null && Object.prototype.hasOwnProperty.call(actionTable, String(raw.action))
        ? actionTable[String(raw.action)]
        : raw.action;
      return [raw.route, raw.sectionKind, action, raw.note].filter(Boolean).join(' ');
    }
    if (raw.name || raw.role || raw.phone || raw.email) {
      return [raw.name, raw.role, raw.phone, raw.email].filter(Boolean).join(', ');
    }
    if (fieldPath === 'website.edits' || raw.target) {
      if (!staff) return spokenEdit(raw, hashes);
      const target = String(raw.target || raw.route || '').trim();
      const ask = String(raw.ask || '').trim();
      if (target || ask) return target && ask ? `${target}: ${ask}` : (target || ask);
    }
    if (raw.title || raw.label || raw.route || raw.ask || raw.kind) {
      if (!staff) return stripPeriod(raw.title || raw.label || pageWords(raw.route, hashes) || raw.ask || '');
      return [raw.title || raw.label, raw.route, raw.kind, raw.ask].filter(Boolean).join(' ');
    }
  }
  return '';
}

function displayValue(fieldPath, raw, labels, staff = false, hashes = null) {
  if (Array.isArray(raw)) {
    // Staff text keeps every item; only the spoken join is cut at an item boundary.
    if (staff) return raw.map((item) => displayRaw(fieldPath, item, labels, staff, hashes)).filter(Boolean).join(listSeparator(fieldPath, true));
    const spoken = spokenParts(fieldPath, raw, labels, hashes);
    return joinCapped(withDropped(spoken.parts, spoken.dropped), listSeparator(fieldPath, false));
  }
  return clip(displayRaw(fieldPath, raw, labels, staff, hashes));
}

function spokenParts(fieldPath, raw, labels, hashes) {
  const items = ROUTE_LIST_FIELDS.has(fieldPath) ? raw.filter((item) => !(typeof item === 'string' && isHashedRoute(item, hashes))) : raw;
  return { parts: items.map((item) => displayRaw(fieldPath, item, labels, false, hashes)), dropped: raw.length - items.length };
}

/** The value as it may be said aloud: redacted list items are dropped, a redacted scalar becomes empty. */
function spokenValueOf(fieldPath, raw, labels, preview, hashes) {
  if (Array.isArray(raw)) {
    const spoken = spokenParts(fieldPath, raw, labels, hashes);
    const parts = spoken.parts.filter(Boolean);
    const kept = parts.filter((part) => !isRedacted(part));
    if (kept.length === parts.length) return { text: preview, redacted: false };
    // Hashed routes are counted after the redacted items are filtered out.
    return { text: joinCapped(withDropped(kept, spoken.dropped), listSeparator(fieldPath, false)), redacted: true };
  }
  if (isRedacted(preview)) return { text: '', redacted: true };
  return { text: preview, redacted: false };
}

function emptySource() {
  return { label: '', staffOnly: false };
}

function labelToken(token, bank) {
  const key = String(token || '').trim();
  if (!key || !bank || typeof bank !== 'object') return emptySource();
  const staff = bank.staffOnlySourceKinds && typeof bank.staffOnlySourceKinds === 'object' ? bank.staffOnlySourceKinds : {};
  if (Object.prototype.hasOwnProperty.call(staff, key) && key !== 'note') {
    return { label: String(staff[key] || ''), staffOnly: true };
  }
  const map = bank.sourceKindMap && typeof bank.sourceKindMap === 'object' ? bank.sourceKindMap : {};
  const byPurpose = map.transcript && typeof map.transcript === 'object' ? map.transcript.byPurpose : null;
  if (byPurpose && typeof byPurpose[key] === 'string') return { label: byPurpose[key], staffOnly: false };
  if (typeof map[key] === 'string') return { label: map[key], staffOnly: false };
  const labels = bank.sourceLabels && typeof bank.sourceLabels === 'object' ? bank.sourceLabels : {};
  if (typeof labels[key] === 'string') return { label: labels[key], staffOnly: false };
  return emptySource();
}

function labelFact(fact, bank) {
  if (!fact || typeof fact !== 'object') return emptySource();
  const kind = String(fact.kind || '').trim();
  const purpose = String(fact.purpose || '').trim();
  if (kind === 'transcript') {
    const byPurpose = bank?.sourceKindMap?.transcript?.byPurpose;
    if (purpose && byPurpose && typeof byPurpose[purpose] === 'string') return { label: byPurpose[purpose], staffOnly: false };
    return emptySource();
  }
  if (kind) return labelToken(kind, bank);
  if (purpose) return labelToken(purpose, bank);
  return emptySource();
}

function labelSetBy(setBy, bank) {
  const raw = String(setBy || '').trim();
  if (!raw) return emptySource();
  if (raw === 'client') return labelToken('client', bank);
  if (raw === 'admin' || raw.startsWith('admin:')) return labelToken('admin', bank);
  if (raw.startsWith('ai:')) {
    const byPurpose = bank?.sourceKindMap?.transcript?.byPurpose || {};
    const found = Object.keys(byPurpose).sort((a, b) => b.length - a.length).find((purpose) => raw.includes(purpose));
    if (found) return { label: byPurpose[found], staffOnly: false };
    return labelToken('assistant', bank);
  }
  return labelToken(raw, bank);
}

function factRecord(ctx, factPath) {
  if (!factPath) return null;
  const brief = ctx.factSources?.[factPath];
  if (brief && typeof brief === 'object') return brief;
  const onProfile = ctx.profile?.factSources?.[factPath];
  return onProfile && typeof onProfile === 'object' ? onProfile : null;
}

function normText(value) {
  return (Array.isArray(value) ? value.join(', ') : String(value ?? '')).replace(/\s+/g, ' ').trim();
}

/** A client fact is Kundedata only when its value equals the Kundedata value (or, with none to compare, it was not reviewed). */
function isKundedataValue(ctx, fieldPath, record, value) {
  if (!record || record.kind !== 'client') return false;
  const lens = lensForField(ctx.bank, fieldPath);
  // A value equal to the Kundedata value is client text, whoever reviewed it. P1 cuts it to 500 characters and lower-cases emails.
  if (lens) return normText(value).toLowerCase() === normText(String(lens).trim().slice(0, 500)).toLowerCase();
  // Without a Kundedata value to compare to (the fact came from the client record), an unreviewed client fact stands.
  return !record.reviewedBy;
}

function fieldSource(ctx, fieldPath, raw) {
  if (raw?.clientSource) return labelToken('client', ctx.bankMeta);
  for (const factPath of raw?.factPaths || []) {
    const record = factRecord(ctx, factPath);
    const notKundedata = record?.kind === 'client' && !isKundedataValue(ctx, fieldPath, record, raw.value);
    // An admin-supplied value is never a spoken source: leave the label empty.
    const info = notKundedata ? emptySource() : labelFact(record, ctx.bankMeta);
    if (info.label) return info;
  }
  const profileFact = ctx.profile?.factSources?.[fieldPath] || ctx.internalProfile?.factSources?.[fieldPath];
  const fromFact = labelFact(profileFact, ctx.bankMeta);
  if (fromFact.label) return fromFact;
  const setBy = ctx.profile?.setBy?.[fieldPath] || ctx.internalProfile?.setBy?.[fieldPath];
  const fromSetBy = labelSetBy(setBy, ctx.bankMeta);
  if (fromSetBy.label) return fromSetBy;
  if (assistantOwns(ctx.assistant, fieldPath)) {
    const assistant = labelToken('assistant', ctx.bankMeta);
    if (assistant.label) return assistant;
  }
  if (raw?.fromBank || raw?.fromPortal) return labelToken('client', ctx.bankMeta);
  return emptySource();
}

function assistantOwns(assistant, fieldPath) {
  if (!assistant || typeof assistant !== 'object') return false;
  const done = new Set();
  if (Array.isArray(assistant.doneSteps)) {
    for (const step of assistant.doneSteps) done.add(step);
  }
  const bags = [assistant.steps, assistant.intake, assistant.assistantIntake];
  for (const bag of bags) {
    if (!bag || typeof bag !== 'object') continue;
    for (const [step, state] of Object.entries(bag)) {
      if (state === 'done') done.add(step);
    }
  }
  if (Array.isArray(assistant.doneFields) && assistant.doneFields.includes(fieldPath)) return true;
  for (const step of done) {
    if (ASSISTANT_FIELD[step] === fieldPath) return true;
  }
  return false;
}

function candidateFromShape(candidate, fieldPath, labels, bank, ctx) {
  let value = displayValue(fieldPath, candidate.value, labels, false, ctx.routeHashes);
  let rawCode = false;
  if (fieldPath === 'business.language' && value) {
    const info = languageInfo(candidate.value);
    rawCode = info.unknown.length > 0;
    value = rawCode ? clip(asText(candidate.value)) : info.words;
  }
  const kind = String(candidate.kind || '');
  const genuineClient = kind === 'client' && isKundedataValue(ctx, fieldPath, { kind, reviewedBy: candidate.reviewedBy || candidate.by }, candidate.value);
  const staffKinds = bank?.staffOnlySourceKinds && typeof bank.staffOnlySourceKinds === 'object' ? bank.staffOnlySourceKinds : {};
  const staffKind = kind && kind !== 'note' && Object.prototype.hasOwnProperty.call(staffKinds, kind);
  const token = staffKind ? kind : (candidate.source || candidate.purpose || kind);
  const info = !staffKind && kind === 'transcript' && !candidate.source
    ? labelFact(candidate, bank)
    : labelToken(token, bank);
  return { value, source: info.label, staffOnly: Boolean(info.staffOnly && info.label), rawCode, redacted: !genuineClient && isRedacted(value) };
}

function orderedCandidates(ctx, fieldPath, labels) {
  const lists = [ctx.profile?.openQuestions, ctx.internalProfile?.conflicts, ctx.internalProfile?.openQuestions];
  let row = null;
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    row = list.find((item) => item && (item.path === fieldPath || item.fieldPath === fieldPath)) || null;
    if (row) break;
  }
  if (!row) return [];
  if (Array.isArray(row.candidates)) {
    return row.candidates
      .filter((candidate) => candidate && typeof candidate === 'object')
      .map((candidate) => candidateFromShape(candidate, fieldPath, labels, ctx.bankMeta, ctx));
  }
  if (Object.prototype.hasOwnProperty.call(row, 'stored') || Object.prototype.hasOwnProperty.call(row, 'card')) {
    const storedInfo = labelToken('admin', ctx.bankMeta);
    const cardInfo = labelToken('card', ctx.bankMeta);
    const storedValue = displayValue(fieldPath, row.stored, labels, false, ctx.routeHashes);
    const cardValue = displayValue(fieldPath, row.card, labels, false, ctx.routeHashes);
    const stored = { value: storedValue, source: storedInfo.label, staffOnly: false, redacted: isRedacted(storedValue) };
    const card = { value: cardValue, source: cardInfo.label, staffOnly: Boolean(cardInfo.staffOnly), redacted: isRedacted(cardValue) };
    return row.winner === 'card' ? [card, stored] : [stored, card];
  }
  return [];
}

function explicitStatus(ctx, fieldPath) {
  const fromProfile = ctx.profile?.fieldStatus?.[fieldPath];
  if (isStatus(fromProfile)) return fromProfile;
  const fromInternal = ctx.internalProfile?.fieldStatus?.[fieldPath];
  if (isStatus(fromInternal)) return fromInternal;
  return '';
}

function rawFor(ctx, entry) {
  const path = String(entry.fieldPath || '');
  if (entry.dataSet === 'internal' || path.startsWith('internal.')) {
    const key = path.slice('internal.'.length);
    return { value: ctx.internalProfile?.internal?.[key], fromBank: false, factPaths: [] };
  }
  if (entry.dataSet === 'business' || path.startsWith('business.')) return businessRaw(ctx, path);
  return websiteRaw(ctx, path);
}

function isWebsite(entry) {
  return entry.dataSet === 'website' || String(entry.fieldPath || '').startsWith('website.');
}

function resolveStatus(entry, raw, explicit, candidates, shown, emptyConfirmed) {
  if (explicit === 'conflict' || (!explicit && candidates.length)) return 'conflict';
  if (Array.isArray(raw.value) && raw.value.length === 0) return emptyConfirmed ? 'filled' : 'open';
  if (!shown) return 'open';
  if (raw.fromPortal) return 'filled';
  if (explicit) return explicit;
  if (isWebsite(entry)) return 'open';
  return 'filled';
}

function isAdminSetBy(ctx, path, raw = null) {
  if ((raw?.factPaths || []).some((factPath) => factRecord(ctx, factPath)?.kind === 'admin')) return true;
  const setBy = String(ctx.profile?.setBy?.[path] || ctx.internalProfile?.setBy?.[path] || '').trim();
  return setBy === 'admin' || setBy.startsWith('admin:');
}

function capitalizeLabel(label) {
  const text = String(label || '');
  if (!text) return '';
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const KUNDEDATA = /^kundedata$/i;

// Kundedata is a data source, not a speaker: "I Kundedata står det A", never "Kundedata sa A".
function saidBy(candidate, first) {
  const value = stripPeriod(candidate.value);
  if (KUNDEDATA.test(candidate.source)) return `${first ? 'I' : 'i'} ${candidate.source} står det ${value}`;
  return `${first ? capitalizeLabel(candidate.source) : candidate.source} sa ${value}`;
}

function conflictQuote(candidates, template, question) {
  const speakable = candidates.filter((candidate) => candidate.value && candidate.source && !candidate.staffOnly && !candidate.rawCode);
  const spoken = speakable.filter((candidate) => !candidate.redacted);
  if (!spoken.length || (spoken.length < 2 && spoken.length < speakable.length)) return question || '';
  const plainTemplate = typeof template === 'string' && template.includes('{') && spoken.length > 1
    && !spoken.slice(0, 2).some((candidate) => KUNDEDATA.test(candidate.source));
  if (plainTemplate) {
    const map = {
      firstSource: capitalizeLabel(spoken[0].source),
      firstValue: stripPeriod(spoken[0].value),
      secondSource: spoken[1]?.source || '',
      secondValue: stripPeriod(spoken[1]?.value || ''),
    };
    let text = template;
    for (const [key, val] of Object.entries(map)) text = fillSlot(text, key, val);
    return collapseSpaces(text);
  }
  if (spoken.length === 1) return collapseSpaces(`${saidBy(spoken[0], true)}. Stemmer det?`);
  if (spoken.every((candidate) => candidate.source === spoken[0].source)) {
    const both = `${spoken.length === 2 ? 'både ' : ''}${joinList(spoken.map((candidate) => stripPeriod(candidate.value)))}`;
    if (KUNDEDATA.test(spoken[0].source)) return collapseSpaces(`I ${spoken[0].source} står det ${both}. Hvilken er riktig?`);
    return collapseSpaces(`${capitalizeLabel(spoken[0].source)} har ${both}. Hvilken er riktig?`);
  }
  const bits = spoken.map((candidate, index) => saidBy(candidate, index === 0));
  return collapseSpaces(`${bits.join(', ')}. Hva er riktig?`);
}

function candidateItem(candidate, spoken) {
  const item = { text: candidate.value };
  if (candidate.source) item.lead = candidate.source;
  if (spoken && candidate.source && !candidate.staffOnly && !candidate.rawCode && !candidate.redacted) item.quote = `${saidBy(candidate, true)}.`;
  return item;
}

function followItems(entry, spoken) {
  return (Array.isArray(entry.followUps) ? entry.followUps : []).map((item) => {
    if (item && typeof item === 'object') {
      const text = String(item.text || '');
      const quote = item.quote != null ? String(item.quote) : text;
      const out = {};
      if (item.lead) out.lead = String(item.lead);
      if (text) out.text = text;
      if (spoken && quote) out.quote = quote;
      else if (!spoken && text) out.text = text;
      return out.text || out.quote ? out : null;
    }
    const text = String(item || '').trim();
    if (!text) return null;
    return spoken ? { text, quote: text } : { text };
  }).filter(Boolean);
}

function spokenFor(entry, status) {
  if (entry.dataSet === 'internal' || String(entry.fieldPath || '').startsWith('internal.')) {
    if (status !== 'open') return false;
    return entry.spoken === true;
  }
  return entry.spoken !== false;
}

function staffValueLine(value, source) {
  return source ? `${value} (fra ${source})` : String(value || '');
}

const EMPTY_CONFIRM = 'Vi har notert at dere ikke ønsker noe her. Stemmer det?';

function buildLine(entry, ctx) {
  const labels = ctx.labels;
  const path = String(entry.fieldPath || '');
  const candidates = orderedCandidates(ctx, path, labels);
  const raw = rawFor(ctx, entry);
  const emptyList = Array.isArray(raw.value) && raw.value.length === 0;
  const explicit = explicitStatus(ctx, path);
  const sourceInfo = fieldSource(ctx, path, raw);
  const admin = isAdminSetBy(ctx, path, raw);
  const emptyConfirmed = emptyList && explicit === 'filled' && Boolean(admin || sourceInfo.label);
  let preview = emptyList ? '' : displayValue(path, raw.value, labels, false, ctx.routeHashes);
  let staffPreview = emptyList ? '' : displayValue(path, raw.value, labels, true, ctx.routeHashes);
  let languageCode = '';
  if (path === 'business.language' && !emptyList && preview) {
    const info = languageInfo(raw.value);
    preview = info.words;
    staffPreview = info.words;
    if (info.unknown.length) {
      languageCode = info.unknown.join(', ');
      preview = '';
      staffPreview = '';
    }
  }
  // Kundedata is never redacted by P1, and the guide reads the client bank directly: skip the check for it.
  const factPaths = raw.factPaths || [];
  const clientData = Boolean(raw.fromBank) || (factPaths.length > 0 && factPaths.every((factPath) => isKundedataValue(ctx, path, factRecord(ctx, factPath), raw.value)));
  const spokenInfo = emptyList || clientData ? { text: preview, redacted: false } : spokenValueOf(path, raw.value, labels, preview, ctx.routeHashes);
  if (path === 'business.language' && !emptyList && !clientData && !spokenInfo.redacted && isRedacted(preview)) spokenInfo.redacted = true;
  const unsourcedLanguage = path === 'business.language' && !emptyList && !languageCode && Boolean(preview)
    && !sourceInfo.label && !raw.fromBank;
  let status = resolveStatus(entry, raw, explicit, candidates, preview, emptyConfirmed);
  if (status !== 'conflict' && (languageCode || unsourcedLanguage)) status = 'open';
  const value = status === 'conflict' ? (candidates[0]?.value || preview) : (status === 'filled' && emptyList ? '' : preview);
  const spokenLabel = sourceInfo.staffOnly || admin ? '' : sourceInfo.label;
  const staffLabel = sourceInfo.label;
  const winner = candidates[0] || null;
  const lineSource = status === 'conflict' ? (winner?.source || staffLabel) : staffLabel;
  const spoken = spokenFor(entry, status);
  const question = String(entry.question || '');
  const line = {
    id: entry.id,
    fieldPath: path,
    dataSet: entry.dataSet,
    status,
    spoken,
    text: question,
  };
  if (status === 'open') {
    if (spoken) line.quote = question;
    if (languageCode) line.text = `Språkkode${staffLabel ? ` (fra ${staffLabel})` : ''}: ${languageCode}`;
    const items = followItems(entry, spoken);
    if (items.length) line.items = items;
    return line;
  }
  if (status === 'conflict') {
    const quote = conflictQuote(candidates, ctx.bankMeta?.conflictTemplate, question);
    if (spoken && quote) line.quote = quote;
    else if (quote && !spoken) line.text = quote;
    if (winner) line.text = `Brukes nå: ${winner.redacted ? 'verdien er redigert' : winner.value}${winner.source ? ` (${winner.source})` : ''}`;
    else line.text = value ? `Nåværende verdi: ${value}${staffLabel ? ` (${staffLabel})` : ''}` : 'Ingen verdi ennå';
    if (value) line.value = value;
    if (lineSource) line.source = lineSource;
    line.candidates = candidates.map((candidate) => (candidate.redacted
      ? { value: candidate.value, source: candidate.source, redacted: true }
      : { value: candidate.value, source: candidate.source }));
    line.items = candidates.map((candidate) => candidateItem(candidate, spoken));
    return line;
  }
  const internal = entry.dataSet === 'internal' || path.startsWith('internal.');
  if (emptyList) {
    const staffNone = admin ? 'Ingen (bekreftet av admin)' : `Ingen${staffLabel ? ` (fra ${staffLabel})` : ''}`;
    if (internal) {
      line.staffLine = `Intern: ${staffNone.toLowerCase()}`;
      line.text = line.staffLine;
      if (staffLabel) line.source = staffLabel;
      return line;
    }
    line.quote = spokenLabel ? `Fra ${spokenLabel} har vi notert at dere ikke ønsker noe her. Stemmer det?` : EMPTY_CONFIRM;
    line.text = staffNone;
    if (staffLabel) line.source = staffLabel;
    const noneFollow = followItems(entry, spoken);
    if (noneFollow.length) line.items = noneFollow;
    return line;
  }
  if (internal) {
    const staff = applyTemplate(entry.staffLine || 'Intern: {value} ({source})', value, staffLabel);
    line.staffLine = staff;
    line.text = staff;
    if (value && entry.valueShown !== false) line.value = value;
    if (staffLabel) line.source = staffLabel;
    return line;
  }
  const template = entry.confirm || question;
  const spokenValue = path === 'business.language' ? (spokenInfo.redacted ? '' : value) : (spokenInfo.redacted ? spokenInfo.text : value);
  line.quote = spokenValue ? applyTemplate(template, spokenValue, spokenLabel) : question;
  line.text = `${staffValueLine(staffPreview, staffLabel)}${spokenInfo.redacted ? REDACTED_NOTE : ''}`;
  if (spokenInfo.redacted) {
    line.redacted = true;
    // Partly redacted list: the quote still confirms the kept items.
    if (spokenValue) line.redactedPart = true;
  }
  if (value) line.value = value;
  if (staffLabel) line.source = staffLabel;
  const follow = followItems(entry, spoken);
  if (follow.length) line.items = follow;
  return line;
}

function tally(lines, counts) {
  let open = 0;
  for (const line of lines) {
    counts.total += 1;
    if (line.status === 'conflict') counts.conflict += 1;
    else if (line.status === 'filled') counts.filled += 1;
    else counts.open += 1;
    if (line.status === 'open' || line.status === 'conflict') open += 1;
  }
  return open;
}

export function buildWorkshopGuide(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const questionBank = source.questionBank && typeof source.questionBank === 'object' ? source.questionBank : {};
  const entries = Array.isArray(questionBank.entries) ? questionBank.entries : [];
  const stages = Array.isArray(questionBank.stages) ? questionBank.stages : [];
  const spokenStages = Array.isArray(questionBank.spokenStages) && questionBank.spokenStages.length
    ? questionBank.spokenStages
    : stages.filter((stage) => stage !== questionBank.staffBox);
  const staffTitle = typeof questionBank.staffBox === 'string' ? questionBank.staffBox : '';
  const ctx = {
    routeHashes: source.routeHashes instanceof Set ? source.routeHashes : null,
    profile: source.profile && typeof source.profile === 'object' ? source.profile : null,
    internalProfile: source.internalProfile && typeof source.internalProfile === 'object' ? source.internalProfile : null,
    bank: source.bank && typeof source.bank === 'object' ? source.bank : null,
    facts: source.facts && typeof source.facts === 'object' ? source.facts : null,
    factSources: source.factSources && typeof source.factSources === 'object' ? source.factSources : null,
    assistant: source.assistant && typeof source.assistant === 'object' ? source.assistant : null,
    needsDoc: source.needsDoc && typeof source.needsDoc === 'object' ? source.needsDoc : null,
    labels: questionBank.valueLabels && typeof questionBank.valueLabels === 'object' ? questionBank.valueLabels : {},
    bankMeta: questionBank,
  };
  const grouped = new Map(spokenStages.map((stage) => [stage, []]));
  const extraStages = [];
  const staffLines = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const line = buildLine(entry, ctx);
    const stage = String(entry.stage || '');
    const internal = entry.dataSet === 'internal' || (staffTitle && stage === staffTitle);
    if (internal) {
      staffLines.push(line);
      continue;
    }
    if (!grouped.has(stage)) {
      grouped.set(stage, []);
      extraStages.push(stage);
    }
    grouped.get(stage).push(line);
  }
  const counts = { total: 0, open: 0, conflict: 0, filled: 0 };
  const sections = [];
  for (const stage of spokenStages.concat(extraStages)) {
    const lines = grouped.get(stage) || [];
    if (!lines.length) continue;
    const open = tally(lines, counts);
    sections.push({ stage, title: stage, goal: `${open} felt åpne`, lines });
  }
  let staffBox = null;
  if (staffLines.length) {
    const open = tally(staffLines, counts);
    if (source.internalUnreadable === true) {
      // Stored overrides could not be read, so a filled value may be the card value alone: mark it unverified.
      for (const line of staffLines) {
        if (line.status === 'open') continue;
        line.unverified = true;
        line.text = `${line.text}${UNVERIFIED_NOTE}`;
        if (line.staffLine) line.staffLine = `${line.staffLine}${UNVERIFIED_NOTE}`;
      }
    }
    staffBox = {
      stage: staffTitle || 'Internt',
      title: staffTitle || 'Internt',
      goal: `${open} felt åpne`,
      box: 'staff-only-collapsed',
      lines: staffLines,
    };
    if (source.internalUnreadable === true) {
      staffBox.unreadable = true;
      staffBox.notice = UNREADABLE_NOTICE;
    }
  }
  return { schema: SCHEMA, counts, sections, staffBox };
}
