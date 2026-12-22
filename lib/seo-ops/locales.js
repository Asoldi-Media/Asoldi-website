/**
 * Per-locale keyword sub-plans and hreflang link sets.
 * Pure: no I/O. A phrase listed under two locales stays in the one whose
 * stopwords it carries; the other copies are dropped as cross_language.
 */

const MAX_TEXT = 200;
const COPY_SCAN = 1000;
const MAX_ROWS = 500;
const MAX_LOCALES = 200;
const MAX_PATH = 200;

/** ISO 639-1 languages. Tags outside this set, including und, are rejected. */
const LANGUAGES = new Set(`
aa ab ae af ak am an ar as av ay az
ba be bg bh bi bm bn bo br bs
ca ce ch co cr cs cu cv cy
da de dv dz
ee el en eo es et eu
fa ff fi fj fo fr fy
ga gd gl gn gu gv
ha he hi ho hr ht hu hy hz
ia id ie ig ii ik io is it iu
ja jv
ka kg ki kj kk kl km kn ko kr ks ku kv kw ky
la lb lg li ln lo lt lu lv
mg mh mi mk ml mn mr ms mt my
na nb nd ne ng nl nn no nr nv ny
oc oj om or os
pa pi pl ps pt
qu
rm rn ro ru rw
sa sc sd se sg si sk sl sm sn so sq sr ss st su sv sw
ta te tg th ti tk tl tn to tr ts tt tw ty
ug uk ur uz
ve vi vo
wa wo
xh
yi yo
za zh zu
`.trim().split(/\s+/));

/** ISO 3166-1 alpha-2 regions. A 3-digit UN M.49 code is accepted separately. */
const REGIONS = new Set(`
AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ
BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ
CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ
DE DJ DK DM DO DZ
EC EE EG EH ER ES ET
FI FJ FK FM FO FR
GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY
HK HM HN HR HT HU
ID IE IL IM IN IO IQ IR IS IT
JE JM JO JP
KE KG KH KI KM KN KP KR KW KY KZ
LA LB LC LI LK LR LS LT LU LV LY
MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ
NA NC NE NF NG NI NL NO NP NR NU NZ
OM
PA PE PF PG PH PK PL PM PN PR PS PT PW PY
QA
RE RO RS RU RW
SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ
TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ
UA UG UM US UY UZ
VA VC VE VG VI VN VU
WF WS
YE YT
ZA ZM ZW
`.trim().split(/\s+/));

/** Function words that mark one language. Shared words (for) are left out. A tie stays in every listed locale whose language tied. */
const STOPWORDS = Object.freeze({
  nb: Object.freeze(['og', 'ikke', 'eller', 'dette', 'hva', 'hvordan', 'uten', 'hos', 'ikkje', 'nær', 'naer', 'denne', 'disse', 'i', 'på', 'paa', 'til', 'av', 'fra', 'med', 'som']),
  en: Object.freeze(['the', 'and', 'with', 'your', 'our', 'this', 'that', 'from', 'how', 'what', 'near', 'not', 'in', 'to', 'of', 'on']),
  sv: Object.freeze(['och', 'inte', 'hur', 'vad', 'utan', 'nära', 'nara', 'för', 'detta', 'från', 'fran', 'i', 'på', 'paa', 'av', 'med', 'som', 'till']),
  da: Object.freeze(['af', 'hvad', 'uden', 'eller', 'dette', 'hvordan', 'ikke', 'og', 'denne', 'i', 'på', 'paa', 'til', 'med', 'som']),
  de: Object.freeze(['und', 'nicht', 'der', 'das', 'mit', 'von', 'für', 'fur', 'auf', 'oder', 'aber', 'auch', 'sich', 'ein', 'eine', 'in']),
});

function cleanCopied(value, max = MAX_TEXT) {
  return String(value ?? '')
    .slice(0, COPY_SCAN)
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

/** Exact tag wins. Otherwise the first key that normalises to that tag. */
function rowsByNormalisedTag(map) {
  const indexed = new Map();
  if (!map || typeof map !== 'object' || Array.isArray(map)) return indexed;
  const fallback = new Map();
  for (const [key, value] of Object.entries(map)) {
    if (!Array.isArray(value)) continue;
    const tag = normalizeLocaleTag(key);
    if (!tag) continue;
    if (key === tag) indexed.set(tag, value);
    else if (!fallback.has(tag)) fallback.set(tag, value);
  }
  for (const [tag, value] of fallback) {
    if (!indexed.has(tag)) indexed.set(tag, value);
  }
  return indexed;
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

/** Exact tag wins. Otherwise the first listed tag with the same language. */
function pickDefault(tags, defaultLocale) {
  const exact = normalizeLocaleTag(defaultLocale);
  if (!exact) return null;
  const lang = languageOf(exact);
  let fallback = null;
  for (const tag of tags) {
    if (tag === exact) return tag;
    if (!fallback && languageOf(tag) === lang) fallback = tag;
  }
  return fallback;
}

function orderedLocales(defaultLocale, locales, maps, problems) {
  const seen = new Set();
  const tags = [];
  const wanted = normalizeLocaleTag(defaultLocale);
  const wantedLang = wanted ? languageOf(wanted) : '';
  // The explicit default is never lost to the cap: the first exact match, or else the first
  // same-language tag, past the cap takes the last slot.
  let reservedExact = null;
  let reservedLang = null;
  let capped = false;
  const take = (items) => {
    for (const item of items) {
      const tag = normalizeLocaleTag(item);
      if (!tag || seen.has(tag)) continue;
      if (tags.length >= MAX_LOCALES) {
        capped = true;
        if (!wanted) return;
        if (tag === wanted && !reservedExact) reservedExact = tag;
        else if (!reservedLang && languageOf(tag) === wantedLang) reservedLang = tag;
        continue;
      }
      seen.add(tag);
      tags.push(tag);
    }
  };
  if (Array.isArray(locales)) take(locales);
  else {
    for (const map of maps) {
      if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
      take(Object.keys(map));
      if (capped && !wanted) break;
    }
  }
  if (capped) {
    problems.push({ code: 'too_many_locales' });
    const swapIn = tags.includes(wanted) ? null : reservedExact ?? (pickDefault(tags, wanted) ? null : reservedLang);
    if (swapIn) tags[tags.length - 1] = swapIn;
  }
  const defaultTag = pickDefault(tags, defaultLocale);
  if (defaultTag && tags[0] !== defaultTag) {
    const ordered = [defaultTag];
    for (const tag of tags) if (tag !== defaultTag) ordered.push(tag);
    return { tags: ordered, defaultTag };
  }
  return { tags, defaultTag };
}

function capRows(list, problems) {
  const rows = Array.isArray(list) ? list : [];
  if (rows.length <= MAX_ROWS) return rows;
  if (!problems.some((problem) => problem.code === 'too_many_rows')) {
    problems.push({ code: 'too_many_rows' });
  }
  return rows.slice(0, MAX_ROWS);
}

function decodeSegment(part) {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

function isDotDot(part) {
  return part === '..' || decodeSegment(part) === '..';
}

/**
 * One leading slash. A `.` segment is dropped. Only a whole `..` segment is an error.
 * Blank or unsafe input is an error.
 * A path longer than MAX_PATH is path_too_long and is never shortened.
 * Control characters are an error only when rejectControls is set; otherwise they are removed.
 */
function classifyPath(value, rejectControls) {
  const original = String(value ?? '');
  if (rejectControls && /[\u0000-\u001f\u007f]/.test(original)) return { error: 'bad_variant' };
  let raw = original.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!raw) return { error: 'bad_variant' };
  const pathHead = raw.split(/[?#]/)[0].replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '');
  for (const part of pathHead.split('/')) {
    if (isDotDot(part)) return { error: 'bad_variant' };
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
    let url;
    try {
      url = new URL(raw);
    } catch {
      return { error: 'bad_variant' };
    }
    if (url.protocol !== 'https:') return { error: 'bad_variant' };
    raw = url.pathname || '/';
  }
  raw = raw.split(/[?#]/)[0];
  if (raw.includes('\\')) return { error: 'bad_variant' };
  const segs = [];
  for (const part of raw.split('/')) {
    if (!part || part === '.' || decodeSegment(part) === '.') continue;
    if (isDotDot(part)) return { error: 'bad_variant' };
    segs.push(part);
  }
  const path = `/${segs.join('/')}`;
  if (path.length > MAX_PATH) return { error: 'path_too_long' };
  return { path };
}

function oneSlashPath(value) {
  return classifyPath(value, false).path ?? null;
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

/** The encoded path, or null when a segment cannot be encoded (a lone surrogate). Never throws. */
function encodePath(path) {
  try {
    const parts = String(path ?? '').split('/').filter(Boolean);
    if (!parts.length) return '/';
    // Decode first so an already encoded segment is not encoded again.
    return `/${parts.map((part) => encodeURIComponent(decodeSegment(part))).join('/')}`;
  } catch {
    return null;
  }
}

function absoluteHref(origin, encoded) {
  return encoded === '/' ? `${origin}/` : `${origin}${encoded}`;
}

/** `nb`, `nb-NO`, `en_GB`, `zh-Hant-TW` and `en-001`. Unknown language or region is null. */
export function normalizeLocaleTag(tag) {
  const raw = String(tag ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!raw) return null;
  const parts = raw.split(/[-_]/);
  if (parts.some((part) => !part)) return null;
  const lang = parts[0].toLowerCase();
  if (!LANGUAGES.has(lang)) return null;
  let script = '';
  let region = '';
  for (let index = 1; index < parts.length; index += 1) {
    const part = parts[index];
    if (!script && !region && /^[A-Za-z]{4}$/.test(part)) {
      script = `${part[0].toUpperCase()}${part.slice(1).toLowerCase()}`;
      continue;
    }
    if (!region && /^[0-9]{3}$/.test(part)) {
      region = part;
      continue;
    }
    if (!region && /^[A-Za-z]{2}$/.test(part)) {
      const code = part.toUpperCase();
      if (!REGIONS.has(code)) return null;
      region = code;
      continue;
    }
    return null;
  }
  if (!script && !region) return lang;
  return [lang, script, region].filter(Boolean).join('-');
}

/**
 * One sub-plan per locale. The default locale is the first key.
 * Cross-listed phrases are kept only for the locale their stopwords match.
 */
export function buildLocalePlans(input) {
  const { defaultLocale, locales, candidatesByLocale, pageMapByLocale } = input ?? {};
  const problems = [];
  const { tags, defaultTag } = orderedLocales(defaultLocale, locales, [candidatesByLocale, pageMapByLocale], problems);
  const candidateRows = rowsByNormalisedTag(candidatesByLocale);
  const pageRows = rowsByNormalisedTag(pageMapByLocale);
  const listed = new Map(tags.map((tag) => [tag, phrasesOf(capRows(candidateRows.get(tag) ?? [], problems))]));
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
    for (const row of capRows(pageRows.get(tag) ?? [], problems)) {
      if (!row || typeof row !== 'object') continue;
      const rawRoute = cleanCopied(row.route ?? row.path ?? '', COPY_SCAN);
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
      // One cluster per kept phrase.
      clusters: phrases.map((phrase, index) => ({ id: `c-${index + 1}`, head: phrase, keywords: [phrase] })),
      pageMap,
      isDefault: tag === defaultTag,
    };
  }
  return { locales: plans, dropped, problems };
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
 * A one-member group yields no set. A bad variant, a duplicate locale or a duplicate path withholds the group.
 * Href values are absolute on an https origin only, with each path segment percent-encoded.
 */
export function buildHreflangSets(input) {
  const { variants, defaultLocale, origin } = input ?? {};
  const base = httpsOrigin(origin);
  const problems = [];
  const all = Array.isArray(variants) ? variants : [];
  const cutGroups = new Set();
  let kept = all;
  if (all.length > MAX_ROWS) {
    problems.push({ code: 'too_many_rows' });
    kept = all.slice(0, MAX_ROWS);
    for (let index = MAX_ROWS; index < all.length; index += 1) {
      const group = cleanCopied(all[index]?.group);
      if (group) cutGroups.add(group);
    }
  }
  const groups = new Map();
  for (const row of kept) {
    const group = cleanCopied(row?.group);
    // A group that lost a row to the cap is withheld whole.
    if (!group || cutGroups.has(group)) continue;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(row);
  }
  const sets = [];
  for (const [group, rows] of groups) {
    const members = [];
    let badVariant = false;
    let pathTooLong = false;
    for (const row of rows) {
      const locale = normalizeLocaleTag(row?.locale);
      const found = classifyPath(row?.path, true);
      if (!locale || found.error === 'bad_variant') badVariant = true;
      else if (found.error === 'path_too_long') pathTooLong = true;
      else {
        const encoded = encodePath(found.path);
        if (encoded === null) badVariant = true;
        else members.push({ locale, path: found.path, encoded });
      }
    }
    if (badVariant || pathTooLong) {
      if (badVariant) problems.push({ group, code: 'bad_variant' });
      if (pathTooLong) problems.push({ group, code: 'path_too_long' });
      continue;
    }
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
    const paths = new Set();
    let duplicatePath = false;
    for (const member of members) {
      if (paths.has(member.encoded)) duplicatePath = true;
      paths.add(member.encoded);
    }
    if (duplicatePath) {
      problems.push({ group, code: 'duplicate_path' });
      continue;
    }
    if (members.length < 2) {
      problems.push({ group, code: 'single_member' });
      continue;
    }
    const chosen = pickDefault(members.map((member) => member.locale), defaultLocale);
    if (!chosen) problems.push({ group, code: 'missing_default' });
    if (!base) continue;
    const target = chosen ? members.find((member) => member.locale === chosen) : members[0];
    const links = members.map((member) => ({ hreflang: member.locale, href: absoluteHref(base, member.encoded) }));
    links.push({ hreflang: 'x-default', href: absoluteHref(base, target.encoded) });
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
