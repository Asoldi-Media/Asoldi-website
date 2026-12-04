/**
 * Pure workshop guide. One question-bank entry becomes one line.
 * Spoken stages stay in order; internal lines sit in a separate staff box.
 * Missing profile, bank or internal profile leaves those lines open; it does not throw.
 */
import { CLIENT_DATA_POINTS } from '../client-data-points.js';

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

function clip(value) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (text.length <= VALUE_MAX) return text;
  return `${text.slice(0, VALUE_MAX - 1).trimEnd()}…`;
}

function fillSlot(template, token, value) {
  return String(template ?? '').replaceAll(`{${token}}`, () => String(value ?? ''));
}

function collapseSpaces(text) {
  return String(text || '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([,.])/g, '$1')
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
    [/Ifølge \{source\} er/g, 'Så vidt vi vet er'],
    [/ står i \{source\}/g, ' står hos oss'],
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
  if (!safeSource) return withoutSource(template, value);
  return collapseSpaces(fillSlot(fillSlot(template, 'value', value), 'source', safeSource));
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
    const text = clip(displayRaw(fieldPath, resolved.value, ctx.labels));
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
  if (isRefSlot(slot)) {
    const resolved = resolveRef(slot, ctx.facts);
    if (resolved) return { value: resolved.value, fromBank: false, factPaths: [resolved.factPath] };
    if (slot.kundedata) {
      const via = pointText(ctx.bank, String(slot.kundedata));
      if (via) return { value: via, fromBank: true, factPaths: [] };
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
  if (lens) return { value: lens, fromBank: true, factPaths: [] };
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

function displayRaw(fieldPath, raw, labels, staff = false) {
  if (raw == null) return '';
  if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') {
    const text = String(raw);
    const table = labelTable(labels, fieldPath);
    if (table && Object.prototype.hasOwnProperty.call(table, text)) return String(table[text]);
    return text;
  }
  if (Array.isArray(raw)) {
    return raw.map((item) => displayRaw(fieldPath, item, labels, staff)).filter(Boolean).join(', ');
  }
  if (typeof raw === 'object') {
    if (isRefSlot(raw)) return '';
    if (fieldPath === 'website.sections' || raw.sectionKind || raw.action) {
      const actionTable = labelTable(labels, 'website.sections.action');
      const action = actionTable && raw.action != null && Object.prototype.hasOwnProperty.call(actionTable, String(raw.action))
        ? actionTable[String(raw.action)]
        : raw.action;
      const kind = raw.sectionKind == null ? '' : String(raw.sectionKind);
      const known = Object.prototype.hasOwnProperty.call(SECTION_KIND_LABELS, kind) ? SECTION_KIND_LABELS[kind] : '';
      return [raw.route, known || (staff ? kind : ''), action, raw.note].filter(Boolean).join(' ');
    }
    if (raw.name || raw.role || raw.phone || raw.email) {
      return [raw.name, raw.role, raw.phone, raw.email].filter(Boolean).join(', ');
    }
    if (fieldPath === 'website.edits' || raw.target) {
      const target = String(raw.target || raw.route || '').trim();
      const ask = String(raw.ask || '').trim();
      if (target || ask) return target && ask ? `${target}: ${ask}` : (target || ask);
    }
    if (raw.title || raw.label || raw.route || raw.ask || raw.kind) {
      return [raw.title || raw.label, raw.route, staff ? raw.kind : '', raw.ask].filter(Boolean).join(' ');
    }
  }
  return '';
}

function displayValue(fieldPath, raw, labels, staff = false) {
  return clip(displayRaw(fieldPath, raw, labels, staff));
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

function fieldSource(ctx, fieldPath, raw) {
  for (const factPath of raw?.factPaths || []) {
    const info = labelFact(factRecord(ctx, factPath), ctx.bankMeta);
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

function candidateFromShape(candidate, fieldPath, labels, bank) {
  const value = displayValue(fieldPath, candidate.value, labels);
  const kind = String(candidate.kind || '');
  const staffKinds = bank?.staffOnlySourceKinds && typeof bank.staffOnlySourceKinds === 'object' ? bank.staffOnlySourceKinds : {};
  const staffKind = kind && kind !== 'note' && Object.prototype.hasOwnProperty.call(staffKinds, kind);
  const token = staffKind ? kind : (candidate.source || candidate.purpose || kind);
  const info = !staffKind && kind === 'transcript' && !candidate.source
    ? labelFact(candidate, bank)
    : labelToken(token, bank);
  return { value, source: info.label, staffOnly: Boolean(info.staffOnly && info.label) };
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
      .map((candidate) => candidateFromShape(candidate, fieldPath, labels, ctx.bankMeta));
  }
  if (Object.prototype.hasOwnProperty.call(row, 'stored') || Object.prototype.hasOwnProperty.call(row, 'card')) {
    const storedInfo = labelToken('admin', ctx.bankMeta);
    const cardInfo = labelToken('card', ctx.bankMeta);
    const stored = { value: displayValue(fieldPath, row.stored, labels), source: storedInfo.label, staffOnly: false };
    const card = { value: displayValue(fieldPath, row.card, labels), source: cardInfo.label, staffOnly: Boolean(cardInfo.staffOnly) };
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

function resolveStatus(entry, raw, explicit, candidates, shown) {
  if (explicit === 'conflict' || (!explicit && candidates.length)) return 'conflict';
  if (Array.isArray(raw.value) && raw.value.length === 0) return explicit === 'filled' ? 'filled' : 'open';
  if (!shown) return 'open';
  if (raw.fromPortal) return 'filled';
  if (explicit) return explicit;
  if (isWebsite(entry)) return 'open';
  return 'filled';
}

function capitalizeLabel(label) {
  const text = String(label || '');
  if (!text) return '';
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function conflictQuote(candidates, template) {
  const spoken = candidates.filter((candidate) => candidate.value && candidate.source && !candidate.staffOnly);
  if (!spoken.length) return '';
  if (typeof template === 'string' && template.includes('{')) {
    const map = {
      firstSource: capitalizeLabel(spoken[0].source),
      firstValue: spoken[0].value,
      secondSource: spoken[1]?.source || '',
      secondValue: spoken[1]?.value || '',
    };
    let text = template;
    for (const [key, val] of Object.entries(map)) text = fillSlot(text, key, val);
    return collapseSpaces(text);
  }
  const bits = spoken.map((candidate, index) => {
    const label = index === 0 ? capitalizeLabel(candidate.source) : candidate.source;
    return `${label} sa ${candidate.value}`;
  });
  return `${bits.join(', ')}. Hva er riktig?`;
}

function candidateItem(candidate, spoken) {
  const item = { text: candidate.value };
  if (candidate.source) item.lead = candidate.source;
  if (spoken && candidate.source && !candidate.staffOnly) item.quote = `${capitalizeLabel(candidate.source)} sa ${candidate.value}`;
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

function buildLine(entry, ctx) {
  const labels = ctx.labels;
  const path = String(entry.fieldPath || '');
  const candidates = orderedCandidates(ctx, path, labels);
  const raw = rawFor(ctx, entry);
  const preview = Array.isArray(raw.value) && raw.value.length === 0 ? '' : displayValue(path, raw.value, labels);
  const explicit = explicitStatus(ctx, path);
  const status = resolveStatus(entry, raw, explicit, candidates, preview);
  const value = status === 'filled' && Array.isArray(raw.value) && raw.value.length === 0
    ? 'ingen'
    : (status === 'conflict' ? (candidates[0]?.value || preview) : preview);
  const staffPreview = Array.isArray(raw.value) && raw.value.length === 0 ? '' : displayValue(path, raw.value, labels, true);
  const staffValue = status === 'filled' && Array.isArray(raw.value) && raw.value.length === 0 ? 'ingen' : staffPreview;
  const sourceInfo = fieldSource(ctx, path, raw);
  const spokenLabel = sourceInfo.staffOnly ? '' : sourceInfo.label;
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
    const items = followItems(entry, spoken);
    if (items.length) line.items = items;
    return line;
  }
  if (status === 'conflict') {
    const quote = conflictQuote(candidates, ctx.bankMeta?.conflictTemplate);
    if (spoken && quote) line.quote = quote;
    else if (quote && !spoken) line.text = quote;
    if (winner) line.text = `Brukes nå: ${winner.value}${winner.source ? ` (${winner.source})` : ''}`;
    if (value) line.value = value;
    if (lineSource) line.source = lineSource;
    line.candidates = candidates.map((candidate) => ({ value: candidate.value, source: candidate.source }));
    line.items = candidates.map((candidate) => candidateItem(candidate, spoken));
    return line;
  }
  const internal = entry.dataSet === 'internal' || path.startsWith('internal.');
  if (internal) {
    const staff = applyTemplate(entry.staffLine || 'Intern: {value} ({source})', value, staffLabel);
    line.staffLine = staff;
    line.text = staff;
    if (value) line.value = value;
    if (staffLabel) line.source = staffLabel;
    return line;
  }
  const template = entry.confirm || question;
  line.quote = applyTemplate(template, value, spokenLabel);
  line.text = staffValueLine(staffValue, staffLabel);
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
    staffBox = {
      stage: staffTitle || 'Internt',
      title: staffTitle || 'Internt',
      goal: `${open} felt åpne`,
      box: 'staff-only-collapsed',
      lines: staffLines,
    };
  }
  return { schema: SCHEMA, counts, sections, staffBox };
}
