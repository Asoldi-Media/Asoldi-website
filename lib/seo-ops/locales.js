/**
 * Per-locale keyword sub-plans and hreflang link sets.
 * Pure: no I/O. A phrase listed under two locales stays in the one whose
 * stopwords it carries; the other copies are dropped as cross_language.
 */

const MAX_TEXT = 200;

/** Function words that mark one language. Shared words (for) are left out. A tie stays in every listed locale whose language tied. */
const STOPWORDS = Object.freeze({
  nb: Object.freeze(['og', 'ikke', 'eller', 'dette', 'hva', 'hvordan', 'uten', 'hos', 'ikkje', 'nær', 'naer', 'denne', 'disse', 'i', 'på', 'paa', 'til', 'av', 'fra', 'med', 'som']),
  en: Object.freeze(['the', 'and', 'with', 'your', 'our', 'this', 'that', 'from', 'how', 'what', 'near', 'not', 'in', 'to', 'of', 'on']),
  sv: Object.freeze(['och', 'inte', 'hur', 'vad', 'utan', 'nära', 'nara', 'för', 'detta', 'från', 'fran', 'i', 'på', 'paa', 'av', 'med', 'som', 'till']),
  da: Object.freeze(['af', 'hvad', 'uden', 'eller', 'dette', 'hvordan', 'ikke', 'og', 'denne', 'i', 'på', 'paa', 'til', 'med', 'som']),
  de: Object.freeze(['und', 'nicht', 'der', 'das', 'mit', 'von', 'für', 'fur', 'auf', 'oder', 'aber', 'auch', 'sich', 'ein', 'eine', 'in']),
});

const TAG_RE = /^([A-Za-z]{2,3})(?:[-_]([A-Za-z]{2}|[A-Za-z]{4}))?$/;

function cleanCopied(value, max = MAX_TEXT) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .trim();
}

function phraseOf(row) {
  if (typeof row === 'string') return cleanCopied(row);
  if (row && typeof row === 'object') return cleanCopied(row.phrase ?? row.keyword ?? row.text ?? '');
  return '';
}

function phraseKey(phrase) {
  return phrase.toLocaleLowerCase('nb-NO');
}

function languageOf(tag) {
  return String(tag || '').split('-')[0];
}

function tokens(phrase) {
  return phraseKey(phrase).split(/[^\p{L}\p{N}]+/u).filter((token) => token.length >= 1);
}

/** Languages whose stopwords occur most often in the phrase. Empty when none do. */
function markerLanguages(phrase) {
  const words = new Set(tokens(phrase));
  if (!words.size) return [];
  const scores = [];
  let best = 0;
  for (const [lang, list] of Object.entries(STOPWORDS)) {
    let score = 0;
    for (const word of list) if (words.has(word)) score += 1;
    if (score > 0) scores.push([lang, score]);
    if (score > best) best = score;
  }
  return scores.filter(([, score]) => score === best).map(([lang]) => lang);
}

/**
 * A shared phrase stays where a winning marker language is one of the locales
 * that listed it. No marker: each listing keeps its copy. Markers that match
 * none of those locales: every copy is dropped.
 */
function keepSharedPhrase(tag, phrase, holders) {
  const winners = markerLanguages(phrase);
  if (!winners.length) return true;
  const matched = holders.filter((holder) => winners.includes(languageOf(holder)));
  if (!matched.length) return false;
  return matched.includes(tag);
}

function rowsFor(map, tag) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return [];
  if (Array.isArray(map[tag])) return map[tag];
  for (const [key, value] of Object.entries(map)) {
    if (normalizeLocaleTag(key) === tag && Array.isArray(value)) return value;
  }
  return [];
}

function phrasesOf(rows) {
  const out = [];
  const seen = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    const phrase = phraseOf(row);
    if (!phrase) continue;
    const key = phraseKey(phrase);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(phrase);
  }
  return out;
}

function orderedLocales(defaultLocale, locales, maps) {
  const raw = [];
  if (Array.isArray(locales)) raw.push(...locales);
  else {
    for (const map of maps) {
      if (map && typeof map === 'object' && !Array.isArray(map)) raw.push(...Object.keys(map));
    }
  }
  const tags = [];
  for (const item of raw) {
    const tag = normalizeLocaleTag(item);
    if (tag && !tags.includes(tag)) tags.push(tag);
  }
  const def = normalizeLocaleTag(defaultLocale);
  if (def && tags.includes(def)) {
    tags.splice(tags.indexOf(def), 1);
    tags.unshift(def);
  }
  return tags;
}

/** One leading slash, no `.` or `..` segments. Blank or unsafe input is null. `/` stays the root. */
function oneSlashPath(value) {
  let raw = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!raw) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
    let url;
    try {
      url = new URL(raw);
    } catch {
      return null;
    }
    if (url.protocol !== 'https:') return null;
    raw = url.pathname || '/';
  }
  raw = raw.split(/[?#]/)[0];
  if (raw.includes('\\')) return null;
  const segs = [];
  for (const part of raw.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') return null;
    segs.push(part);
  }
  const path = `/${segs.join('/')}`;
  return path.length > MAX_TEXT ? path.slice(0, MAX_TEXT) : path;
}

function httpsOrigin(value) {
  const raw = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:') return '';
    return url.origin;
  } catch {
    return '';
  }
}

function absoluteHref(origin, path) {
  const href = path === '/' ? `${origin}/` : `${origin}${path}`;
  return href.length > MAX_TEXT ? href.slice(0, MAX_TEXT) : href;
}

/** `nb`, `nb-NO` and `en_GB` become `nb`, `nb-NO` and `en-GB`. Anything else is null. */
export function normalizeLocaleTag(tag) {
  const raw = String(tag ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  const match = TAG_RE.exec(raw);
  if (!match) return null;
  const lang = match[1].toLowerCase();
  const sub = match[2] || '';
  if (!sub) return lang;
  if (sub.length === 2) return `${lang}-${sub.toUpperCase()}`;
  return `${lang}-${sub[0].toUpperCase()}${sub.slice(1).toLowerCase()}`;
}

/**
 * One sub-plan per locale. The default locale is the first key.
 * Cross-listed phrases are kept only for the locale their stopwords match.
 */
export function buildLocalePlans({ defaultLocale, locales, candidatesByLocale, pageMapByLocale } = {}) {
  const tags = orderedLocales(defaultLocale, locales, [candidatesByLocale, pageMapByLocale]);
  const defaultTag = normalizeLocaleTag(defaultLocale);
  const listed = new Map(tags.map((tag) => [tag, phrasesOf(rowsFor(candidatesByLocale, tag))]));
  const holders = new Map();
  for (const [tag, phrases] of listed) {
    for (const phrase of phrases) {
      const key = phraseKey(phrase);
      if (!holders.has(key)) holders.set(key, []);
      holders.get(key).push(tag);
    }
  }
  const dropped = [];
  const kept = new Map();
  const keptKeys = new Map();
  const droppedKeys = new Map();
  for (const tag of tags) {
    const phrases = [];
    const keys = new Set();
    const droppedHere = new Set();
    for (const phrase of listed.get(tag)) {
      const key = phraseKey(phrase);
      const who = holders.get(key);
      if (who.length > 1 && !keepSharedPhrase(tag, phrase, who)) {
        dropped.push({ locale: tag, phrase, reason: 'cross_language' });
        droppedHere.add(key);
        continue;
      }
      phrases.push(phrase);
      keys.add(key);
    }
    kept.set(tag, phrases);
    keptKeys.set(tag, keys);
    droppedKeys.set(tag, droppedHere);
  }
  const plans = {};
  for (const tag of tags) {
    const phrases = kept.get(tag);
    const pageMap = [];
    const seenRoutes = new Set();
    for (const row of rowsFor(pageMapByLocale, tag)) {
      if (!row || typeof row !== 'object') continue;
      const rawRoute = cleanCopied(row.route ?? row.path ?? '');
      if (!rawRoute) continue;
      const route = oneSlashPath(rawRoute);
      if (!route || seenRoutes.has(route)) continue;
      seenRoutes.add(route);
      let primary = phraseOf(row.primary ?? row.keyword);
      if (primary && foreignPrimary(primary, tag, tags, keptKeys, droppedKeys)) {
        const key = phraseKey(primary);
        // A phrase this locale still keeps as a candidate is not listed again; only the primary is cleared.
        if (!keptKeys.get(tag)?.has(key) && !droppedKeys.get(tag).has(key)) {
          dropped.push({ locale: tag, phrase: primary, reason: 'cross_language' });
          droppedKeys.get(tag).add(key);
        }
        primary = '';
      }
      const page = { route, primary };
      const pageKey = cleanCopied(row.key ?? row.pageKey ?? '');
      if (pageKey && pageKey !== route) page.key = pageKey;
      pageMap.push(page);
    }
    plans[tag] = {
      locale: tag,
      seeds: phrases.slice(),
      candidates: phrases.slice(),
      // shortcut: one cluster per kept phrase, upgrade when a caller needs overlap grouping.
      clusters: phrases.map((phrase, index) => ({ id: `c-${index + 1}`, head: phrase, keywords: [phrase] })),
      pageMap,
      isDefault: tag === defaultTag,
    };
  }
  return { locales: plans, dropped };
}

/** True when this primary is another locale's keyword (by stopwords or by who kept the phrase). */
function foreignPrimary(phrase, tag, tags, keptKeys, droppedKeys) {
  const key = phraseKey(phrase);
  if (droppedKeys.get(tag)?.has(key)) return true;
  const mine = keptKeys.get(tag);
  if (tags.some((other) => other !== tag && keptKeys.get(other)?.has(key) && !mine?.has(key))) return true;
  const winners = markerLanguages(phrase);
  const mineLang = languageOf(tag);
  if (!winners.length || winners.includes(mineLang)) return false;
  return tags.some((other) => other !== tag && winners.includes(languageOf(other)));
}

/**
 * Reciprocal hreflang for each group, plus x-default.
 * A one-member group yields no set. Duplicate locales and a missing default are reported.
 * Href values are absolute on an https origin only.
 */
export function buildHreflangSets({ variants, defaultLocale, origin } = {}) {
  const base = httpsOrigin(origin);
  const defaultTag = normalizeLocaleTag(defaultLocale);
  const groups = new Map();
  for (const row of Array.isArray(variants) ? variants : []) {
    const group = cleanCopied(row?.group);
    const locale = normalizeLocaleTag(row?.locale);
    const path = oneSlashPath(row?.path);
    if (!group || !locale || !path) continue;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push({ locale, path });
  }
  const sets = [];
  const problems = [];
  for (const [group, members] of groups) {
    const seen = new Set();
    let duplicate = false;
    for (const member of members) {
      if (seen.has(member.locale)) duplicate = true;
      seen.add(member.locale);
    }
    if (duplicate) {
      problems.push({ group, code: 'duplicate_locale' });
      continue;
    }
    if (members.length < 2) {
      problems.push({ group, code: 'single_member' });
      continue;
    }
    const hasDefault = Boolean(defaultTag) && members.some((member) => member.locale === defaultTag);
    if (!hasDefault) problems.push({ group, code: 'missing_default' });
    if (!base) continue;
    const target = hasDefault ? members.find((member) => member.locale === defaultTag) : members[0];
    const links = members.map((member) => ({ hreflang: member.locale, href: absoluteHref(base, member.path) }));
    links.push({ hreflang: 'x-default', href: absoluteHref(base, target.path) });
    sets.push({ group, links });
  }
  return { sets, problems };
}

/** The page's primary keyword on this locale's page map only. */
export function titleSourcePhrase(localePlan, pageKey) {
  const pages = Array.isArray(localePlan?.pageMap) ? localePlan.pageMap : [];
  const raw = cleanCopied(pageKey);
  if (!raw) return '';
  const asPath = oneSlashPath(raw);
  const page = pages.find((row) => row && (row.route === raw || row.key === raw || row.route === asPath));
  return typeof page?.primary === 'string' ? page.primary : '';
}
