/**
 * Brief-wide backstop for the owner's hard rule (client-internal data never in the delivery brief).
 * It runs on the finished brief, after the per-field name and number pass (redact.js), and does not
 * depend on that pass's heuristics:
 *   - numbers: in every string, digits are grouped when at most GAP_MAX (4) characters that are not
 *     letters or digits stand between them (any space, newline, dash, dot, comma, slash, colon,
 *     parenthesis, ...); a blocked 8-digit key found in a group, spanning at most WINDOW (40)
 *     characters, is replaced by "[nummer]" (the key's own digits and digits glued to them); with '*' (the internal store
 *     could not be read) any group of 8 or more digits in meeting text is. A number value (a stat) that
 *     holds a blocked key is dropped with its list entry;
 *   - names: with NFKC, case folding, diacritics stripped, all whitespace collapsed and a dash between
 *     letters read as a space, a known FULL name (nameForms: the name, "Last First", first + last, both
 *     orders of "Holt, Kristine") becomes its role word ("Andre Kundesen" matches a stored
 *     "André Kundesen", "Anne-Kari Berg" a stored "Anne Kari Berg").
 * Single name parts stay with redact.js (a documented precision trade-off).
 *
 * Published fields never carry a role word or "[nummer]": an seo.agreedKeywords entry whose keyword the
 * backstop would change is dropped, and a media credit it would change becomes ''. A media fileName and
 * a changeRequests title (not published) keep the role word.
 *
 * Names never change inside an e-mail address, URL or domain (redact.js addressSpans), and a one-token
 * value at a URL, e-mail, domain or socials key or a per-field as-is path gets the number pass only;
 * free text at those keys gets both passes.
 *
 * Exempt: values whose source is Kundedata or an admin review (facts paths in `exemptFacts`, profile
 * paths whose profile factSource kind is client or admin, and conflict candidates of kind client or
 * admin), machine fields (ids, hashes, kinds, ISO timestamps, sizes), and, for names only, identity and
 * logo values whose words stand in the card or Kundedata brand or legal name (accepted limit, see the
 * contract). A string nothing is replaced in is returned as it was (no Unicode rewrite, not counted).
 * Returns the number of values it changed or dropped; the brief is changed in place.
 */
import { NUMBER_WORD, addressSpans, createFullNameReplacer, cutKeyRun, foldText, isPhoneKey, nameFreePath } from './redact.js';

const MACHINE_KEYS = new Set([
  'id', 'factId', 'meetingId', 'sha256', 'inputHash', 'offerHash', 'planHash', 'gateHash', 'promptHash',
  'bankRevision', 'seoRevision', 'supersededBy', 'mediaId', 'schema', 'salesClientId', 'setBy', 'ref',
  'kundedata', 'reviewedBy', 'kind', 'status', 'purpose', 'speaker', 'who', 'source',
]);
// Number fields that are sizes, counts or settings, never a number someone said.
const NUMBER_MACHINE_KEYS = new Set(['bytes', 'chars', 'pages', 'index', 'weight', 'letterSpacingEm', 'confidence', 'version', 'reviewsRevision']);
// Keys whose value is a URL, an e-mail address, a domain or a social profile.
// A plain "domain" key is no address key (claims.regulated.domain is a subject area); the website domain
// is a profile path (website.domain.name) and the CMS one is productionDomain.
const ADDRESS_KEY_RE = /^(?:url|uri|href|link|email|e-mail|socials?|[a-z]+(?:Url|Uri|Href|Email|Domain))$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}(?:T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const WINDOW = 40;
const GAP_MAX = 4;
const DROP = Symbol('drop');
// Sections whose text comes from meetings (for the '*' rule).
const MEETING_SECTIONS = new Set(['directives', 'iterations', 'followUps', 'promises', 'requests', 'approvalSignals', 'openQuestions', 'todos', 'openDecisions', 'outOfScope', 'facts', 'factSources', 'profile']);

function isDigit(char) {
  return char >= '0' && char <= '9';
}

/** Digit clusters: digits joined by up to GAP_MAX characters that are neither letters nor digits. */
function digitClusters(value) {
  const out = [];
  let current = null;
  let gap = 0;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (isDigit(char)) {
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
function numberSpans(value, keys, all, edge = true) {
  const spans = [];
  for (const cluster of digitClusters(value)) {
    const digits = cluster.positions.map((index) => value[index]).join('');
    for (const key of keys) {
      let from = digits.indexOf(key);
      while (from >= 0) {
        let start = cluster.positions[from];
        let end = cluster.positions[from + key.length - 1] + 1;
        if (end - start <= WINDOW) {
          // Digits glued to the key belong to the same written number ("Kr 400 001 230", "4700000123").
          while (start > 0 && isDigit(value[start - 1])) start -= 1;
          while (end < value.length && isDigit(value[end])) end += 1;
          spans.push([start, end]);
        }
        from = digits.indexOf(key, from + 1);
      }
    }
    // A string that starts or ends inside a blocked number keeps only a piece of it ("... +47 90 01 23").
    if (keys.length && edge) {
      const start = cluster.positions[0];
      const end = cluster.positions[cluster.positions.length - 1] + 1;
      const blank = /^[^\p{L}\p{N}]*$/u;
      if (cutKeyRun(value.slice(start, end), new Set(keys), blank.test(value.slice(0, start)), blank.test(value.slice(end)))) spans.push([value[start - 1] === '+' ? start - 1 : start, end]);
    }
    // A piece of a blocked key at a string edge: the cluster starts with the last 4-7 digits of a key (string start) or ends with
    // the first 4-7 (string end), whole digit tokens only (a glued 47/0047 before the piece counts as its own); a piece of zeros is skipped.
    if (keys.length && edge) {
      const pos = cluster.positions;
      const blank = /^[^\p{L}\p{N}]*$/u;
      if (blank.test(value.slice(0, pos[0]))) {
        for (let k = Math.min(7, digits.length); k >= 4; k -= 1) {
          const piece = digits.slice(0, k);
          const end = pos[k - 1] + 1;
          if (isDigit(value[end] || "") || /^0+$/.test(piece) || !keys.some((key) => key.endsWith(piece))) continue;
          spans.push([value[pos[0] - 1] === "+" ? pos[0] - 1 : pos[0], end]);
          break;
        }
      }
      if (blank.test(value.slice(pos[pos.length - 1] + 1))) {
        for (let k = Math.min(7, digits.length); k >= 4; k -= 1) {
          const piece = digits.slice(-k);
          if (/^0+$/.test(piece) || !keys.some((key) => key.startsWith(piece))) continue;
          let start = pos[digits.length - k];
          let token = start;
          while (token > 0 && isDigit(value[token - 1])) token -= 1;
          const glued = value.slice(token, start);
          if (glued && glued !== "47" && glued !== "0047") continue;
          if (token > 0 && value[token - 1] === "+") token -= 1;
          spans.push([token, pos[pos.length - 1] + 1]);
          break;
        }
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
  const keys = [...new Set((Array.isArray(phoneBlockKeys) ? phoneBlockKeys : []).filter(isPhoneKey))];
  const all = Array.isArray(phoneBlockKeys) && phoneBlockKeys.includes('*');
  const fullNames = createFullNameReplacer({ names, brandValues });
  const brandSequences = (Array.isArray(brandValues) ? brandValues : []).map((value) => (foldText(value).out.match(/[\p{L}\p{N}]+/gu) || [])).filter((run) => run.length);

  function insideBrand(value) {
    const words = foldText(value).out.match(/[\p{L}\p{N}]+/gu) || [];
    if (!words.length) return false;
    return brandSequences.some((run) => {
      for (let start = 0; start + words.length <= run.length; start += 1) {
        if (words.every((word, index) => run[start + index] === word)) return true;
      }
      return false;
    });
  }

  /** The string with blocked numbers and known full names replaced; the same string when nothing is. */
  function clean(value, { numbersAll = false, namesToo = true, edge = true } = {}) {
    let text = String(value);
    const numberHits = mergeSpans(numberSpans(text, keys, all && numbersAll, edge));
    for (let index = numberHits.length - 1; index >= 0; index -= 1) {
      const [start, end] = numberHits[index];
      text = `${text.slice(0, start)}${NUMBER_WORD}${text.slice(end)}`;
    }
    return namesToo ? fullNames.replace(text) : text;
  }

  return { clean, insideBrand, active: keys.length > 0 || all || fullNames.active };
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

/** After list entries under facts were dropped, the positional factSources keys follow their entries. */
function reindexFactSources(factSources, prefix, removed) {
  if (!factSources || typeof factSources !== 'object' || !removed.length) return;
  const gone = new Set(removed);
  const pattern = new RegExp(`^${escapeRe(prefix)}\\[(\\d+)\\](.*)$`, 's');
  const entries = Object.entries(factSources);
  for (const key of Object.keys(factSources)) delete factSources[key];
  for (const [key, value] of entries) {
    const match = pattern.exec(key);
    if (!match) {
      factSources[key] = value;
      continue;
    }
    const index = Number(match[1]);
    if (gone.has(index)) continue;
    const shift = removed.filter((at) => at < index).length;
    factSources[`${prefix}[${index - shift}]${match[2]}`] = value;
  }
}

/**
 * Walks the brief and cleans every string (and checks every number). `exemptFacts`: facts paths set by
 * Kundedata or an admin review value. Returns the number of values changed or dropped.
 */
export function backstopBrief(brief, { names = [], brandValues = [], phoneBlockKeys = [], exemptFacts = new Set() } = {}) {
  const stop = createBackstop({ names, brandValues, phoneBlockKeys });
  if (!stop.active || !brief || typeof brief !== 'object') return 0;
  const profileSources = brief.profile?.factSources || {};
  const factRemovals = new Map(); // facts list path ("claims.stats") -> dropped indexes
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

  function addressValue(path) {
    if (path.some((part) => typeof part === 'string' && ADDRESS_KEY_RE.test(part))) return true;
    const named = path.filter((part) => typeof part === 'string');
    if (path[0] === 'facts') return nameFreePath(named.slice(1).join('.'));
    if (path[0] === 'profile' && (path[1] === 'website' || path[1] === 'business')) return nameFreePath(named.slice(1).join('.'));
    return false;
  }

  const isKeywordEntry = (path) => path.length === 3 && path[0] === 'seo' && path[1] === 'agreedKeywords' && typeof path[2] === 'number';
  const isCredit = (path) => path.length === 5 && path[0] === 'facts' && path[1] === 'media' && path[2] === 'manifest' && path[4] === 'credit';

  function visitString(node, path, parent) {
    const key = path[path.length - 1];
    if (typeof key === 'string' && MACHINE_KEYS.has(key)) return node;
    if (ISO_RE.test(node) || exempt(path, parent)) return node;
    const brandLike = path[0] === 'facts' && (path[1] === 'identity' || (path[1] === 'logo' && path[2] === 'wordmarkSpec'));
    // A value at a URL, e-mail, domain or socials key or a per-field as-is path that is one token (an
    // address or a handle) gets the number pass only. Free text there ("Kari Fiktivsen sin jobbmail",
    // a bare full name) gets the name pass too, which never changes a real address inside the text.
    // Zero-width characters count as spaces, and a one-token value is an address only when it holds
    // "@", "://" or a domain, or is all lower case (a handle): "Kari-Fiktivsen" and "Fiktivsen,Kari" are names.
    const trimmed = node.trim();
    const singleToken = !/[\s\u200B-\u200D\u2060\uFEFF]/u.test(trimmed);
    const addressLike = /@|:\/\//.test(trimmed) || addressSpans(trimmed).length > 0 || !/\p{Lu}/u.test(trimmed);
    const namesToo = !(singleToken && addressLike && addressValue(path)) && !(brandLike && stop.insideBrand(node));
    const next = stop.clean(node, { numbersAll: MEETING_SECTIONS.has(path[0]), namesToo });
    if (next === node) return node;
    changed += 1;
    // A published credit never carries a role word or "[nummer]".
    return isCredit(path) ? '' : next;
  }

  function visitNumber(node, path, parent) {
    const key = path[path.length - 1];
    if (!Number.isFinite(node) || (typeof key === 'string' && (MACHINE_KEYS.has(key) || NUMBER_MACHINE_KEYS.has(key)))) return node;
    if (exempt(path, parent)) return node;
    const digits = String(Math.abs(node));
    // A number value is a whole number, never the cut end of a quote: only the key itself drops it.
    if (stop.clean(digits, { numbersAll: MEETING_SECTIONS.has(path[0]), namesToo: false, edge: false }) === digits) return node;
    changed += 1;
    return DROP;
  }

  function visit(node, path, parent) {
    if (typeof node === 'string') return visitString(node, path, parent);
    if (typeof node === 'number') return visitNumber(node, path, parent);
    if (Array.isArray(node)) {
      const kept = [];
      const removed = [];
      for (let index = 0; index < node.length; index += 1) {
        const next = visit(node[index], [...path, index], node);
        if (next === DROP) removed.push(index);
        else kept.push(next);
      }
      for (let index = 0; index < kept.length; index += 1) node[index] = kept[index];
      node.length = kept.length;
      if (removed.length) {
        if (path[0] === 'facts' && path.length > 1 && path.every((part) => typeof part === 'string')) {
          const listPath = path.slice(1).join('.');
          factRemovals.set(listPath, [...(factRemovals.get(listPath) || []), ...removed]);
        }
      }
      return node;
    }
    if (node && typeof node === 'object') {
      if (path.length === 1 && (path[0] === 'inputs' || path[0] === 'stats')) return node;
      // A published keyword never carries a role word or "[nummer]": the entry is dropped.
      if (isKeywordEntry(path) && typeof node.keyword === 'string') {
        if (stop.clean(node.keyword) !== node.keyword) {
          changed += 1;
          return DROP;
        }
      }
      for (const key of Object.keys(node)) {
        const next = visit(node[key], [...path, key], node);
        if (next !== DROP) node[key] = next;
        // A number value inside a list entry (a stat) drops the entry; elsewhere it becomes null.
        else if (typeof path[path.length - 1] === 'number') return DROP;
        else node[key] = null;
      }
      return node;
    }
    return node;
  }

  for (const key of Object.keys(brief)) {
    const next = visit(brief[key], [key], brief);
    brief[key] = next === DROP ? null : next;
  }
  for (const [listPath, removed] of factRemovals) reindexFactSources(brief.factSources, listPath, removed);
  return changed;
}
