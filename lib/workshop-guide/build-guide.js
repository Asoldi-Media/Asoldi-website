/**
 * Pure workshop guide. One question-bank entry becomes one line, in bank order.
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

function sourceLabel(token) {
  const raw = String(token ?? '').trim();
  if (!raw) return '';
  const lower = raw.toLowerCase();
  if (lower === 'client' || lower === 'kundedata') return 'Kundedata';
  if (lower === 'admin' || lower.startsWith('admin:')) return 'admin';
  if (lower === 'portal' || lower === 'kundeportalen') return 'kundeportalen';
  if (lower.includes('workshop')) return 'workshop';
  if (lower.includes('booker')) return 'bookersamtale';
  if (lower.includes('iteration')) return 'iterasjon';
  if (lower.includes('sales') || lower === 'salg' || lower === 'salgsmøte') return 'salgsmøte';
  if (lower.includes('assistant') || lower.startsWith('ai:')) return 'AI-assistent';
  if (lower === 'demo') return 'demoen';
  if (lower === 'card') return 'salgskortet';
  if (lower === 'template') return 'malanalysen';
  return raw;
}

function applyTemplate(template, value, source) {
  return String(template || '').replaceAll('{value}', value).replaceAll('{source}', source);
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

function resolveRef(slot, facts) {
  if (!slot || typeof slot !== 'object' || !slot.ref || !facts || typeof facts !== 'object') return undefined;
  const path = String(slot.ref).startsWith('facts.') ? String(slot.ref).slice('facts.'.length) : String(slot.ref);
  const value = getPath(facts, path);
  return presentValue(value) ? value : undefined;
}

function businessRaw(ctx, fieldPath) {
  const key = fieldPath.slice('business.'.length);
  const slot = ctx.profile?.business?.[key];
  const fromRef = resolveRef(slot, ctx.facts);
  if (fromRef !== undefined) return { value: fromRef, fromBank: false };
  if (typeof slot === 'string' || typeof slot === 'number' || typeof slot === 'boolean') {
    return { value: slot, fromBank: false };
  }
  if (slot && typeof slot === 'object' && !Array.isArray(slot) && slot.kundedata) {
    const via = pointText(ctx.bank, String(slot.kundedata));
    if (via) return { value: via, fromBank: true };
  }
  const lens = lensForField(ctx.bank, fieldPath);
  if (lens) return { value: lens, fromBank: true };
  return { value: '', fromBank: false };
}

function labelTable(labels, fieldPath) {
  const table = labels?.[fieldPath];
  return table && typeof table === 'object' ? table : null;
}

function displayRaw(fieldPath, raw, labels) {
  if (raw == null) return '';
  if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') {
    const text = String(raw);
    const table = labelTable(labels, fieldPath);
    if (table && Object.prototype.hasOwnProperty.call(table, text)) return String(table[text]);
    return text;
  }
  if (Array.isArray(raw)) {
    return raw.map((item) => displayRaw(fieldPath, item, labels)).filter(Boolean).join(', ');
  }
  if (typeof raw === 'object') {
    if (isRefSlot(raw)) return '';
    if (fieldPath === 'website.sections' || raw.sectionKind || raw.action) {
      const actionTable = labelTable(labels, 'website.sections.action');
      const action = actionTable && raw.action != null && Object.prototype.hasOwnProperty.call(actionTable, String(raw.action))
        ? actionTable[String(raw.action)]
        : raw.action;
      return [raw.route, raw.sectionKind, action, raw.note].filter(Boolean).join(' ');
    }
    if (raw.name || raw.role || raw.phone || raw.email) {
      return [raw.name, raw.role, raw.phone, raw.email].filter(Boolean).join(', ');
    }
    if (raw.title || raw.label || raw.route || raw.ask || raw.kind) {
      return [raw.title || raw.label, raw.route, raw.kind, raw.ask].filter(Boolean).join(' ');
    }
  }
  return '';
}

function displayValue(fieldPath, raw, labels) {
  return clip(displayRaw(fieldPath, raw, labels));
}

function factOf(ctx, fieldPath) {
  const fact = ctx.profile?.factSources?.[fieldPath] || ctx.internalProfile?.factSources?.[fieldPath];
  return fact && typeof fact === 'object' ? fact : null;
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

function provenance(ctx, fieldPath, fromBank) {
  const setBy = ctx.profile?.setBy?.[fieldPath] || ctx.internalProfile?.setBy?.[fieldPath];
  if (setBy) return sourceLabel(setBy);
  const fact = factOf(ctx, fieldPath);
  if (fact?.purpose) return sourceLabel(fact.purpose);
  if (fact?.kind) return sourceLabel(fact.kind);
  if (assistantOwns(ctx.assistant, fieldPath)) return 'AI-assistent';
  if (fromBank) return 'Kundedata';
  return '';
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
  const winner = String(row.winner || '');
  const first = [];
  const rest = [];
  for (const candidate of Array.isArray(row.candidates) ? row.candidates : []) {
    if (!candidate || typeof candidate !== 'object') continue;
    const item = {
      value: displayValue(fieldPath, candidate.value, labels),
      source: sourceLabel(candidate.source),
    };
    const rawSource = String(candidate.source || '');
    const rawValue = candidate.value == null ? '' : String(candidate.value);
    if (winner && (rawSource === winner || rawValue === winner)) first.push(item);
    else rest.push(item);
  }
  return first.concat(rest);
}

function explicitStatus(ctx, fieldPath) {
  const fromProfile = ctx.profile?.fieldStatus?.[fieldPath];
  if (isStatus(fromProfile)) return fromProfile;
  const fromInternal = ctx.internalProfile?.fieldStatus?.[fieldPath];
  if (isStatus(fromInternal)) return fromInternal;
  return '';
}

function rawFor(ctx, entry) {
  const path = entry.fieldPath;
  if (entry.dataSet === 'internal' || String(path).startsWith('internal.')) {
    const key = String(path).slice('internal.'.length);
    return { value: ctx.internalProfile?.internal?.[key], fromBank: false };
  }
  if (entry.dataSet === 'business' || String(path).startsWith('business.')) return businessRaw(ctx, path);
  const value = getPath(ctx.profile, path);
  if (isRefSlot(value)) return { value: '', fromBank: false };
  return { value, fromBank: false };
}

function derivedStatus(entry, raw, candidates) {
  if (candidates.length) return 'conflict';
  if (entry.dataSet === 'website' || String(entry.fieldPath).startsWith('website.')) return 'open';
  if (entry.dataSet === 'business' || String(entry.fieldPath).startsWith('business.')) {
    return presentValue(raw.value) ? 'filled' : 'open';
  }
  return presentValue(raw.value) ? 'filled' : 'open';
}

function buildLine(entry, ctx) {
  const labels = ctx.labels;
  const path = String(entry.fieldPath || '');
  const candidates = orderedCandidates(ctx, path, labels);
  const raw = rawFor(ctx, entry);
  const status = explicitStatus(ctx, path) || derivedStatus(entry, raw, candidates);
  const value = status === 'conflict'
    ? (candidates[0]?.value || displayValue(path, raw.value, labels))
    : displayValue(path, raw.value, labels);
  const fromBank = Boolean(raw.fromBank);
  const source = status === 'conflict'
    ? (candidates[0]?.source || provenance(ctx, path, fromBank))
    : provenance(ctx, path, fromBank);
  const quote = String(factOf(ctx, path)?.quote || '').trim();
  const spoken = entry.dataSet === 'internal' ? false : entry.spoken !== false;
  const followUps = Array.isArray(entry.followUps) ? entry.followUps : [];
  let text = String(entry.question || '');
  if (status === 'filled') {
    const template = entry.confirm || (entry.dataSet === 'internal' ? entry.staffLine : '') || entry.question || '';
    text = applyTemplate(template, value, source);
  }
  const line = {
    id: entry.id,
    fieldPath: path,
    dataSet: entry.dataSet,
    status,
    text,
    spoken,
  };
  if (quote) line.quote = quote;
  if (status === 'filled' || status === 'conflict') {
    line.value = value;
    line.source = source;
  }
  if (status === 'conflict') line.candidates = candidates;
  if (status === 'open' && followUps.length) {
    line.items = followUps.map((item) => ({ text: String(item) }));
  }
  if (entry.dataSet === 'internal') {
    const staff = applyTemplate(entry.staffLine || 'Intern: {value} ({source})', value, source)
      .replace(/\s*\(\s*\)\s*$/, '')
      .trim();
    line.staffLine = staff;
  }
  return line;
}

export function buildWorkshopGuide(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const questionBank = source.questionBank && typeof source.questionBank === 'object' ? source.questionBank : {};
  const entries = Array.isArray(questionBank.entries) ? questionBank.entries : [];
  const stages = Array.isArray(questionBank.stages) ? questionBank.stages : [];
  const ctx = {
    profile: source.profile && typeof source.profile === 'object' ? source.profile : null,
    internalProfile: source.internalProfile && typeof source.internalProfile === 'object' ? source.internalProfile : null,
    bank: source.bank && typeof source.bank === 'object' ? source.bank : null,
    facts: source.facts && typeof source.facts === 'object' ? source.facts : null,
    assistant: source.assistant && typeof source.assistant === 'object' ? source.assistant : null,
    needsDoc: source.needsDoc && typeof source.needsDoc === 'object' ? source.needsDoc : null,
    labels: questionBank.valueLabels && typeof questionBank.valueLabels === 'object' ? questionBank.valueLabels : {},
  };
  const grouped = new Map(stages.map((stage) => [stage, []]));
  const extraStages = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const stage = String(entry.stage || '');
    if (!grouped.has(stage)) {
      grouped.set(stage, []);
      extraStages.push(stage);
    }
    grouped.get(stage).push(buildLine(entry, ctx));
  }
  const order = stages.concat(extraStages);
  const sections = [];
  const counts = { total: 0, open: 0, conflict: 0, filled: 0 };
  for (const stage of order) {
    const lines = grouped.get(stage) || [];
    if (!lines.length) continue;
    let open = 0;
    for (const line of lines) {
      counts.total += 1;
      if (line.status === 'conflict') counts.conflict += 1;
      else if (line.status === 'filled') counts.filled += 1;
      else counts.open += 1;
      if (line.status === 'open' || line.status === 'conflict') open += 1;
    }
    sections.push({
      stage,
      title: stage,
      goal: `${open} felt åpne`,
      lines,
    });
  }
  return { schema: SCHEMA, counts, sections };
}
