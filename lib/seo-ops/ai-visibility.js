/**
 * Assistant-answer visibility. Pure: prompt text, answer parsing and the monthly
 * check list. No I/O, and nothing runs at import.
 *
 *   buildAiPrompt({ keyword, language, location }) -> string
 *   parseAiAnswer({ text, citations }, { brand, domain, competitors })
 *       -> { mentioned, cited, position, competitors, snippet }
 *   planAiVisibilityCycle({ sites, month, settings, ledgerSpentCents, capCents })
 *       -> { checks, skipped }
 *   summarizeAiVisibility(results) -> { checked, mentionedCount, citedCount, share }
 *
 * share is the fraction of answers that name the brand. A citation matches when
 * its host is the domain, www, or a subdomain. List position is the 1-based order
 * of the item that first names the brand, or null when the name is not in a list.
 * A written number is that order. Nested items do not count, and a blank line or a
 * heading starts a new list. snippet is raw answer text and must be escaped by the
 * caller that renders it.
 */
import { approvedAgreedPhrases } from './contract-text.js';

const TEXT_CAP = 20000;
const COPY_CAP = 200;
const PART_CAP = 80;
const DEFAULT_ENGINE = 'assistant-a';

function cleanCopy(value, max = COPY_CAP) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .trim();
}

function cleanPromptPart(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/["'«»“”„‟`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, PART_CAP)
    .trim();
}

/** Keep line breaks. Other control characters become spaces, then the text is capped. */
function prepareText(value) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .slice(0, TEXT_CAP);
}

function isWordCode(code) {
  if (code >= 48 && code <= 57) return true;
  if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) return true;
  if (code < 128) return false;
  return /\p{L}|\p{N}|\p{M}/u.test(String.fromCharCode(code));
}

function foldWord(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/æ/g, 'ae')
    .replace(/ø/g, 'o')
    .replace(/å/g, 'a')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '');
}

function wordsOf(text) {
  const words = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    if (!isWordCode(text.charCodeAt(i))) {
      i += 1;
      continue;
    }
    const start = i;
    i += 1;
    while (i < n && isWordCode(text.charCodeAt(i))) i += 1;
    words.push({ start, end: i, folded: foldWord(text.slice(start, i)) });
  }
  return words;
}

function needleWords(value) {
  const folded = foldWord(cleanCopy(value, COPY_CAP));
  if (!folded) return [];
  return folded.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/**
 * First whole-word hit. A word walk stays linear on a long run of near-matches,
 * which a backtracking search would not.
 */
function findMention(words, needle) {
  const n = needle.length;
  if (!n) return null;
  const last = words.length - n;
  for (let i = 0; i <= last; i += 1) {
    let ok = true;
    for (let k = 0; k < n; k += 1) {
      if (words[i + k].folded !== needle[k]) {
        ok = false;
        break;
      }
    }
    if (ok) return { index: words[i].start, end: words[i + n - 1].end };
  }
  return null;
}

function siteHost(value) {
  const raw = String(value ?? '').trim().slice(0, 2000);
  if (!raw || /[\s]/.test(raw)) return '';
  const stripped = raw.replace(/^\/\//, '');
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(stripped) ? stripped : `http://${stripped}`;
  let hostname = '';
  try {
    hostname = new URL(withScheme).hostname;
  } catch {
    return '';
  }
  hostname = hostname.toLowerCase().replace(/\.$/, '');
  if (hostname.startsWith('www.')) hostname = hostname.slice(4);
  return hostname;
}

function hostMatches(url, domain) {
  const host = siteHost(url);
  const base = siteHost(domain);
  if (!host || !base) return false;
  return host === base || host.endsWith(`.${base}`);
}

function citationList(value) {
  const list = Array.isArray(value) ? value : (value ? [value] : []);
  const out = [];
  for (const entry of list) {
    if (out.length >= 40) break;
    if (typeof entry === 'string') out.push(entry.slice(0, 2000));
    else if (entry && typeof entry === 'object') {
      const url = entry.url || entry.href || entry.link || '';
      if (url) out.push(String(url).slice(0, 2000));
    }
  }
  return out;
}

function isAtxHeading(line) {
  return /^[ \t]{0,3}#{1,6}[ \t]+\S/.test(line);
}

/** A 4-digit marker is a year. Other markers are list items; content is the line tail. */
function parseListLine(line) {
  const lead = /^[ \t]{0,12}/.exec(line);
  const indent = lead[0].length;
  const rest = line.slice(indent).replace(/^#{1,6}[ \t]+/, '');
  if (/^(?:\*\*)?\d{4,}[.)]/.test(rest)) return null;
  const wrapped = /^\*\*(\d{1,3})[.)]\*\*[ \t]+(.*)$/.exec(rest);
  if (wrapped) return { indent, numbered: true, written: Number(wrapped[1]), content: wrapped[2] };
  const plain = /^(\d{1,3})[.)][ \t]+(.*)$/.exec(rest);
  if (plain) return { indent, numbered: true, written: Number(plain[1]), content: plain[2] };
  const bullet = /^[-*\u2022][ \t]+(.*)$/.exec(rest);
  if (bullet) return { indent, numbered: false, written: 0, content: bullet[1] };
  return null;
}

function listSpans(text) {
  const lines = text.split('\n');
  const spans = [];
  let offset = 0;
  let group = [];
  let open = null;

  function closeGroup() {
    if (open) {
      group.push(open);
      open = null;
    }
    if (!group.length) return;
    let min = group[0].indent;
    for (const item of group) if (item.indent < min) min = item.indent;
    let counted = 0;
    for (const item of group) {
      if (item.indent !== min) continue;
      counted += 1;
      spans.push({
        start: item.start,
        end: item.end,
        order: item.numbered ? item.written : counted,
      });
    }
    group = [];
  }

  for (const line of lines) {
    const parsed = parseListLine(line);
    const brk = !line.trim() || (isAtxHeading(line) && !parsed);
    if (brk) {
      closeGroup();
    } else if (parsed) {
      if (isAtxHeading(line)) closeGroup();
      if (open) group.push(open);
      const content = parsed.content;
      open = {
        start: offset + line.length - content.length,
        end: offset + line.length,
        indent: parsed.indent,
        numbered: parsed.numbered,
        written: parsed.written,
      };
    } else if (open && /^[ \t]{1,12}\S/.test(line)) {
      open.end = offset + line.length;
    } else if (open) {
      group.push(open);
      open = null;
    }
    offset += line.length + 1;
  }
  closeGroup();
  return spans;
}

/** 1-based list order when a whole-word hit sits inside one item, otherwise null. */
function positionInList(spans, words, needle) {
  const n = needle.length;
  if (!spans.length || !n) return null;
  for (let i = 0; i + n <= words.length; i += 1) {
    let ok = true;
    for (let k = 0; k < n; k += 1) {
      if (words[i + k].folded !== needle[k]) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    const start = words[i].start;
    const end = words[i + n - 1].end;
    for (const span of spans) {
      if (start >= span.start && end <= span.end) return span.order;
    }
  }
  return null;
}

/** Raw answer text around the mention. The caller that renders it must escape it. */
function snippetAround(text, mention) {
  if (!mention) return '';
  let from = 0;
  for (let i = mention.index - 1; i >= 0; i -= 1) {
    const ch = text[i];
    if (ch === '\n' || ch === '!' || ch === '?') {
      from = i + 1;
      break;
    }
    if (ch === '.' && text[i - 1] !== '.' && !isDigit(text.charCodeAt(i + 1))) {
      from = i + 1;
      break;
    }
  }
  let to = text.length;
  for (let i = mention.end; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\n' || ch === '!' || ch === '?') {
      to = ch === '\n' ? i : i + 1;
      break;
    }
    if (ch === '.' && text[i + 1] !== '.' && !isDigit(text.charCodeAt(i + 1))) {
      to = i + 1;
      break;
    }
  }
  const sentence = text.slice(from, to).replace(/\s+/g, ' ').trim();
  if (sentence.length <= COPY_CAP) return sentence;
  const rel = text.slice(from, mention.index).replace(/\s+/g, ' ').trimStart().length;
  let start = Math.max(0, rel - 80);
  if (start + COPY_CAP > sentence.length) start = Math.max(0, sentence.length - COPY_CAP);
  return sentence.slice(start, start + COPY_CAP).trim();
}

function isDigit(code) {
  return code >= 48 && code <= 57;
}

function competitorEntries(list) {
  const raw = Array.isArray(list) ? list : [];
  const out = [];
  for (const entry of raw) {
    if (out.length >= 20) break;
    if (typeof entry === 'string') {
      const name = cleanCopy(entry, COPY_CAP);
      if (name) out.push({ name, domain: '' });
    } else if (entry && typeof entry === 'object') {
      const name = cleanCopy(entry.name ?? entry.brand ?? '', COPY_CAP);
      if (!name) continue;
      out.push({ name, domain: entry.domain || entry.url || '' });
    }
  }
  return out;
}

function keywordRows(site) {
  const raw = Array.isArray(site?.agreedKeywords)
    ? site.agreedKeywords
    : (Array.isArray(site?.seo?.agreedKeywords)
      ? site.seo.agreedKeywords
      : (Array.isArray(site?.record?.agreedKeywords) ? site.record.agreedKeywords : []));
  const rows = [];
  for (const entry of raw) {
    if (typeof entry === 'string') rows.push({ phrase: entry, status: 'approved' });
    else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const status = typeof entry.status === 'string' ? entry.status : 'approved';
      rows.push({ phrase: entry.phrase ?? entry.keyword ?? '', status });
    }
  }
  return approvedAgreedPhrases({ agreedKeywords: rows });
}

function languageOf(site) {
  return String(site?.language || site?.locale || '').trim().toLowerCase().startsWith('en') ? 'en' : 'nb';
}

function engineOf(engines) {
  const first = Array.isArray(engines) ? engines[0] : '';
  const clean = typeof first === 'string' ? cleanCopy(first, 40) : '';
  return clean || DEFAULT_ENGINE;
}

function centsOf(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 1 ? n : 1;
}

/** null means the amount is unusable, so the cycle has no budget. */
function budgetCents(value) {
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())) value = Number(value);
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return value;
}

function monthKeyOf(value) {
  const raw = String(value ?? '').trim();
  return /^\d{4}-\d{2}$/.test(raw) ? raw : '';
}

export function buildAiPrompt({ keyword, language, location } = {}) {
  const kw = cleanPromptPart(keyword);
  if (!kw) return '';
  const loc = cleanPromptPart(location);
  const en = String(language ?? '').trim().toLowerCase().startsWith('en');
  if (en) return loc ? `What are the best providers of ${kw} in ${loc}?` : `What are the best providers of ${kw}?`;
  return loc ? `Hva er de beste tilbyderne av ${kw} i ${loc}?` : `Hva er de beste tilbyderne av ${kw}?`;
}

export function parseAiAnswer(answer, options) {
  const text = typeof answer?.text === 'string' ? prepareText(answer.text) : '';
  const citations = citationList(answer?.citations);
  const words = wordsOf(text);
  const brand = options?.brand;
  const brandWords = needleWords(brand);
  const mention = findMention(words, brandWords);
  const competitors = competitorEntries(options?.competitors).map((entry) => ({
    name: entry.name,
    mentioned: Boolean(findMention(words, needleWords(entry.name))),
    cited: citations.some((url) => hostMatches(url, entry.domain)),
  }));
  return {
    mentioned: Boolean(mention),
    cited: citations.some((url) => hostMatches(url, options?.domain)),
    position: positionInList(listSpans(text), words, brandWords),
    competitors,
    snippet: snippetAround(text, mention),
  };
}

export function planAiVisibilityCycle({ sites, month, settings, ledgerSpentCents, capCents } = {}) {
  const list = Array.isArray(sites) ? sites : [];
  const ai = settings && typeof settings.aiVisibility === 'object' && !Array.isArray(settings.aiVisibility)
    ? settings.aiVisibility
    : {};
  const enabled = ai.enabled === true;
  const engine = engineOf(ai.engines);
  const cost = centsOf(ai.centsPerCheck);
  const spent = budgetCents(ledgerSpentCents);
  const cap = budgetCents(capCents);
  const budgetOk = spent !== null && cap !== null;
  const monthKey = monthKeyOf(month);
  const checks = [];
  const skipped = [];
  let planned = 0;
  let blocked = false;

  for (const site of list) {
    const siteId = cleanCopy(site?.siteId ?? site?.id ?? site?.siteKey ?? '', 80);
    if (!enabled) {
      skipped.push({ siteId, reason: 'disabled' });
      continue;
    }
    if (!budgetOk) {
      skipped.push({ siteId, reason: 'cap' });
      continue;
    }
    if (!monthKey || String(site?.lastAiCheckMonth ?? '').trim() === monthKey) {
      skipped.push({ siteId, reason: 'already_done' });
      continue;
    }
    const keywords = keywordRows(site);
    if (!keywords.length) {
      skipped.push({ siteId, reason: 'no_keywords' });
      continue;
    }
    if (blocked) {
      skipped.push({ siteId, reason: 'cap' });
      continue;
    }
    const location = site?.location || site?.locationLabel || '';
    const language = languageOf(site);
    let added = 0;
    for (const keyword of keywords) {
      if (spent + planned + cost > cap) {
        blocked = true;
        break;
      }
      planned += cost;
      added += 1;
      checks.push({
        siteId,
        keyword,
        engine,
        prompt: buildAiPrompt({ keyword, language, location }),
      });
    }
    if (blocked && added === 0) skipped.push({ siteId, reason: 'cap' });
  }
  return { checks, skipped };
}

export function summarizeAiVisibility(results) {
  const rows = Array.isArray(results) ? results : (results && typeof results === 'object' ? [results] : []);
  let mentionedCount = 0;
  let citedCount = 0;
  for (const row of rows) {
    if (row?.mentioned === true) mentionedCount += 1;
    if (row?.cited === true) citedCount += 1;
  }
  const checked = rows.length;
  return { checked, mentionedCount, citedCount, share: checked ? mentionedCount / checked : 0 };
}
