/**
 * Brief-wide backstop for the owner's hard rule (client-internal data never in the delivery brief).
 * It runs on the finished brief, after the per-field name and number pass (redact.js), and does not
 * depend on that pass's heuristics:
 *   - numbers: in every string, the digits are read with everything between them that is not a letter
 *     or a digit taken out (any space, newline, dash, dot, comma, slash, colon, parenthesis, ...); a
 *     blocked 8-digit key found in them (inside a 40-character window) is replaced by "[nummer]";
 *     with '*' (the internal store could not be read) any run of 8 or more digits in meeting text is;
 *   - names: with NFKC, case folding and all whitespace collapsed, a known FULL name (nameForms: the
 *     name, "Last First", first + last, both orders of "Holt, Kristine") becomes its role word.
 * Single name parts stay with redact.js (a documented precision trade-off).
 *
 * Exempt: values whose source is Kundedata or an admin review (facts paths in `exemptFacts`, profile
 * paths whose profile factSource kind is client or admin, and conflict candidates of kind client or
 * admin), machine fields (ids, hashes, timestamps), and, for names only, identity and logo values whose
 * words stand in the card or Kundedata brand or legal name (accepted limit, see the contract).
 * Returns the number of strings it changed; the brief is changed in place.
 */
import { NUMBER_WORD, ROLE_WORDS, brandPhrases, nameForms } from './redact.js';

const MACHINE_KEYS = new Set([
  'id', 'factId', 'meetingId', 'sha256', 'inputHash', 'offerHash', 'planHash', 'gateHash', 'promptHash',
  'bankRevision', 'seoRevision', 'supersededBy', 'mediaId', 'schema', 'salesClientId', 'setBy', 'ref',
  'kundedata', 'reviewedBy', 'kind', 'status', 'purpose', 'speaker', 'who', 'source',
]);
const ISO_RE = /^\d{4}-\d{2}-\d{2}(?:T[\d:.]+Z?)?$/;
const WINDOW = 40;
const GAP_MAX = 4;
const SPACE_RE = /[\s\p{Zs}​-‍⁠﻿]/u;
const LETTER_DIGIT = /[\p{L}\p{N}]/u;
// Sections whose text comes from meetings (for the '*' rule).
const MEETING_SECTIONS = new Set(['directives', 'iterations', 'followUps', 'promises', 'requests', 'approvalSignals', 'openQuestions', 'todos', 'openDecisions', 'outOfScope', 'facts', 'factSources', 'profile']);

function sideOf(role) {
  if (role === 'sales') return 'sales';
  if (role === 'developer' || role === 'admin') return 'developer';
  return 'client';
}

/** Digit clusters: digits joined by up to GAP_MAX characters that are neither letters nor digits. */
function digitClusters(value) {
  const out = [];
  let current = null;
  let gap = 0;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char >= '0' && char <= '9') {
      if (current && gap <= GAP_MAX) current.positions.push(index);
      else {
        current = { positions: [index] };
        out.push(current);
      }
      gap = 0;
    } else if (current && !/\p{L}/u.test(char)) gap += 1;
    else current = null;
  }
  return out;
}

/** Spans [start, end) of `value` to replace for blocked keys (and with `all`, any 8+ digit cluster). */
function numberSpans(value, keys, all) {
  const spans = [];
  for (const cluster of digitClusters(value)) {
    const digits = cluster.positions.map((index) => value[index]).join('');
    for (const key of keys) {
      let from = digits.indexOf(key);
      while (from >= 0) {
        const start = cluster.positions[from];
        const end = cluster.positions[from + key.length - 1] + 1;
        if (end - start <= WINDOW) spans.push([start, end]);
        from = digits.indexOf(key, from + 1);
      }
    }
    if (all && digits.length >= 8) {
      const start = cluster.positions[0];
      const end = cluster.positions[cluster.positions.length - 1] + 1;
      const text = value.slice(start, end).trim();
      if (!/^(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[./]\d{1,2}[./]\d{2,4})$/.test(text)) spans.push([start, end]);
    }
  }
  return spans;
}

/** NFKC + lower case + collapsed whitespace, with the source index of every output character. */
function folded(value) {
  let out = '';
  const map = [];
  const ends = [];
  let index = 0;
  for (const char of value) {
    const width = char.length;
    if (SPACE_RE.test(char)) {
      if (!out.endsWith(' ')) {
        out += ' ';
        map.push(index);
        ends.push(index + width);
      } else ends[ends.length - 1] = index + width;
    } else {
      for (const piece of char.normalize('NFKC').toLowerCase()) {
        out += piece;
        map.push(index);
        ends.push(index + width);
      }
    }
    index += width;
  }
  return { out, map, ends };
}

function escapeRe(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function mergeSpans(spans) {
  const sorted = spans.filter(([start, end]) => end > start).sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const out = [];
  for (const span of sorted) {
    const last = out[out.length - 1];
    if (last && span[0] < last[1]) {
      if (span[1] > last[1]) last[1] = span[1];
      continue;
    }
    out.push([...span]);
  }
  return out;
}

/** Builds the backstop for one brief. */
export function createBackstop({ names = [], brandValues = [], phoneBlockKeys = [] } = {}) {
  const keys = [...new Set((Array.isArray(phoneBlockKeys) ? phoneBlockKeys : []).filter((key) => /^\d{8}$/.test(key)))];
  const all = Array.isArray(phoneBlockKeys) && phoneBlockKeys.includes('*');
  const forms = new Map();
  for (const entry of Array.isArray(names) ? names : []) {
    const side = sideOf(entry?.role);
    for (const form of nameForms(entry?.name).fulls) {
      const key = folded(form).out.trim();
      if (!key.includes(' ')) continue;
      const had = forms.get(key);
      forms.set(key, had && had !== side ? 'ambiguous' : side);
    }
  }
  const nameRules = [...forms.entries()].sort((a, b) => b[0].length - a[0].length).map(([form, side]) => ({
    re: new RegExp(`(?<![\\p{L}\\p{N}])${form.split(' ').map(escapeRe).join(' ')}('s|’s|s|'|’)?(?![\\p{L}\\p{N}])`, 'gu'),
    side,
  }));
  // Brand and legal names with and without the company form ("Hansen Rør AS" and "Hansen Rør") stay.
  const brandFolded = brandPhrases(brandValues).map((value) => folded(value).out.trim()).filter((value) => value.includes(' '));
  const brandSequences = (Array.isArray(brandValues) ? brandValues : []).map((value) => (String(value || '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [])).filter((run) => run.length);

  function insideBrand(value) {
    const words = String(value || '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
    if (!words.length) return false;
    return brandSequences.some((run) => {
      for (let start = 0; start + words.length <= run.length; start += 1) {
        if (words.every((word, index) => run[start + index] === word)) return true;
      }
      return false;
    });
  }

  /** The string with blocked numbers and known full names replaced. */
  function clean(value, { numbersAll = false, namesToo = true } = {}) {
    let text = String(value).normalize('NFC');
    const numberHits = mergeSpans(numberSpans(text, keys, all && numbersAll));
    for (let index = numberHits.length - 1; index >= 0; index -= 1) {
      const [start, end] = numberHits[index];
      text = `${text.slice(0, start)}${NUMBER_WORD}${text.slice(end)}`;
    }
    if (!namesToo || !nameRules.length) return text;
    const { out, map, ends } = folded(text);
    const brandHits = [];
    for (const brand of brandFolded) {
      let at = out.indexOf(brand);
      while (at >= 0) {
        brandHits.push([at, at + brand.length]);
        at = out.indexOf(brand, at + 1);
      }
    }
    const hits = [];
    for (const rule of nameRules) {
      for (const match of out.matchAll(rule.re)) {
        const start = match.index;
        const end = start + match[0].length;
        if (brandHits.some(([from, to]) => start < to && end > from)) continue;
        if (hits.some((hit) => start < hit.end && end > hit.start)) continue;
        hits.push({ start, end, word: (ROLE_WORDS[rule.side] || ROLE_WORDS.client)[match[1] ? 1 : 0] });
      }
    }
    hits.sort((a, b) => b.start - a.start);
    for (const hit of hits) text = `${text.slice(0, map[hit.start])}${hit.word}${text.slice(ends[hit.end - 1])}`;
    return text;
  }

  return { clean, insideBrand, active: keys.length > 0 || all || nameRules.length > 0 };
}

/** The factSources key for a path under brief.facts ("contact.phone", "importantLinks[0]"), each prefix. */
function factKeys(path) {
  const out = [];
  let key = '';
  for (const part of path) {
    if (typeof part === 'number') key = `${key}[${part}]`;
    else key = key ? `${key}.${part}` : part;
    out.push(key);
  }
  return out;
}

/**
 * Walks the brief and cleans every string. `exemptFacts`: facts paths set by Kundedata or an admin
 * review value. Returns the number of strings changed.
 */
export function backstopBrief(brief, { names = [], brandValues = [], phoneBlockKeys = [], exemptFacts = new Set() } = {}) {
  const stop = createBackstop({ names, brandValues, phoneBlockKeys });
  if (!stop.active || !brief || typeof brief !== 'object') return 0;
  const profileSources = brief.profile?.factSources || {};
  let changed = 0;

  function exempt(path, parent) {
    if (path[0] === 'facts' && path.length > 1) return factKeys(path.slice(1)).some((key) => exemptFacts.has(key));
    if (path[0] === 'profile' && (path[1] === 'website' || path[1] === 'business')) {
      const keysOf = factKeys(path.slice(1));
      if (keysOf.some((key) => ['client', 'admin'].includes(profileSources[key]?.kind))) return true;
    }
    // A conflict candidate from Kundedata or an admin review keeps its value.
    if (path[path.length - 1] === 'value' && parent && ['client', 'admin'].includes(parent.kind)) return true;
    return false;
  }

  function visit(node, path, parent) {
    if (typeof node === 'string') {
      const key = path[path.length - 1];
      if (typeof key === 'string' && (MACHINE_KEYS.has(key) || /At$/.test(key))) return node;
      if (ISO_RE.test(node) || exempt(path, parent)) return node;
      const brandLike = path[0] === 'facts' && (path[1] === 'identity' || (path[1] === 'logo' && path[2] === 'wordmarkSpec'));
      const next = stop.clean(node, { numbersAll: MEETING_SECTIONS.has(path[0]), namesToo: !(brandLike && stop.insideBrand(node)) });
      if (next !== node) changed += 1;
      return next;
    }
    if (Array.isArray(node)) {
      for (let index = 0; index < node.length; index += 1) node[index] = visit(node[index], [...path, index], node);
      return node;
    }
    if (node && typeof node === 'object') {
      if (path.length === 1 && (path[0] === 'inputs' || path[0] === 'stats')) return node;
      for (const key of Object.keys(node)) node[key] = visit(node[key], [...path, key], node);
      return node;
    }
    return node;
  }

  for (const key of Object.keys(brief)) brief[key] = visit(brief[key], [key], brief);
  return changed;
}
