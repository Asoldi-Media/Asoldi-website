/**
 * Checks for a prospect's public pages. Pure: it does not fetch, write or read the clock.
 * The caller fetches with safeFetch from ./safe-fetch.js and passes the pages in.
 * Anything copied into a finding is capped and stripped of control characters.
 *
 * Score weights: high 15, medium 7, low 3, never below 0.
 * Grades: A from 90, B from 75, C from 50, otherwise D.
 * An unreachable home page is not graded: score 0 and grade D.
 * Caps: 30 pages, 2 MB of HTML each.
 *
 * Title length is counted after whitespace is collapsed: short below 30, long above 60.
 * The search snippet is short below 70 and long above 160.
 * Image text is thin when fewer than 80 percent of images have a non-empty alt.
 * A page is client-rendered when the visible text is under 40 characters, the body has a div
 * and at least three scripts (structured-data scripts do not count), or a card list is empty.
 * A card list is a ul, ol, section or div whose class or id names a product list or catalog.
 * An empty icon, image or single item is not a card list.
 * A home or page that is not a 2xx answer, including status 0, is unreachable. Redirects are not.
 */
import { decodeHtmlEntities, stripInvisible } from '../html-entities.js';
import { parseRobotsTxt, robotsAllows } from './safe-fetch.js';

export const PROSPECT_LIMITS = Object.freeze({
  maxPages: 30,
  maxHtmlChars: 2 * 1024 * 1024,
  maxFindingChars: 200,
  maxVisibleChars: 4000,
  titleShort: 30,
  titleLong: 60,
  descriptionShort: 70,
  descriptionLong: 160,
  altCoverageMin: 0.8,
  thinTextChars: 40,
  shellScripts: 3,
  gradeA: 90,
  gradeB: 75,
  gradeC: 50,
});

export const PROSPECT_SCORE_WEIGHTS = Object.freeze({ high: 15, medium: 7, low: 3 });

export const PROSPECT_FINDINGS = Object.freeze({
  'title-missing': Object.freeze({ severity: 'high', textNb: 'Siden har ingen tittel som vises i søkeresultatet.' }),
  'title-short': Object.freeze({ severity: 'medium', textNb: 'Tittelen er for kort til å si hva siden handler om.' }),
  'title-long': Object.freeze({ severity: 'medium', textNb: 'Tittelen er så lang at den blir kuttet i søkeresultatet.' }),
  'meta-description-missing': Object.freeze({ severity: 'medium', textNb: 'Siden mangler den korte teksten som vises under tittelen i søk.' }),
  'meta-description-short': Object.freeze({ severity: 'medium', textNb: 'Teksten under tittelen i søk er for kort.' }),
  'meta-description-long': Object.freeze({ severity: 'medium', textNb: 'Teksten under tittelen i søk er så lang at den blir kuttet.' }),
  'h1-missing': Object.freeze({ severity: 'medium', textNb: 'Siden har ingen hovedoverskrift på toppen.' }),
  'h1-multiple': Object.freeze({ severity: 'medium', textNb: 'Siden har flere hovedoverskrifter, så det er uklart hva som er viktigst.' }),
  'html-lang-missing': Object.freeze({ severity: 'medium', textNb: 'Siden sier ikke hvilket språk den er skrevet på.' }),
  'html-lang-mismatch': Object.freeze({ severity: 'medium', textNb: 'Språket siden oppgir stemmer ikke med språket i teksten.' }),
  'canonical-missing': Object.freeze({ severity: 'medium', textNb: 'Siden oppgir ikke hvilken adresse som er den riktige å bruke.' }),
  'canonical-elsewhere': Object.freeze({ severity: 'medium', textNb: 'Siden peker til en annen adresse enn den besøkende står på.' }),
  'robots-meta-noindex': Object.freeze({ severity: 'high', textNb: 'Siden ber søkemotorer om ikke å vise den i søk.' }),
  'x-robots-noindex': Object.freeze({ severity: 'high', textNb: 'Svaret fra nettstedet ber søkemotorer om ikke å vise siden.' }),
  'sitemap-missing': Object.freeze({ severity: 'medium', textNb: 'Vi fant ingen oversikt over sidene på nettstedet.' }),
  'robots-missing': Object.freeze({ severity: 'medium', textNb: 'Nettstedet mangler beskjeden som forteller søkemotorer hva de kan lese.' }),
  'robots-blocks-all': Object.freeze({ severity: 'high', textNb: 'Nettstedet ber søkemotorer om ikke å lese noen av sidene.' }),
  'robots-no-sitemap': Object.freeze({ severity: 'low', textNb: 'Beskjeden til søkemotorer sier ikke hvor oversikten over sidene ligger.' }),
  'not-https': Object.freeze({ severity: 'high', textNb: 'Adressen har ingen lås, så den er ikke sikker.' }),
  'http-no-https-redirect': Object.freeze({ severity: 'high', textNb: 'Den usikre adressen sendes ikke videre til en adresse med lås.' }),
  'jsonld-missing': Object.freeze({ severity: 'low', textNb: 'Siden har ingen opplysninger som hjelper søkemotorer å forstå innholdet.' }),
  'image-alt-low': Object.freeze({ severity: 'medium', textNb: 'For mange bilder mangler en tekst som sier hva som vises på bildet.' }),
  'viewport-missing': Object.freeze({ severity: 'medium', textNb: 'Siden er ikke tilpasset små skjermer som en telefon.' }),
  'client-only-content': Object.freeze({ severity: 'high', textNb: 'Mye av innholdet kommer først frem i nettleseren og er usynlig i søk.' }),
  'page-unreachable': Object.freeze({ severity: 'high', textNb: 'Siden svarte ikke, så vi kunne ikke lese den.' }),
});

const SEVERITY_RANK = Object.freeze({ high: 0, medium: 1, low: 2 });
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'wbr']);
const SKIP_TAGS = new Set(['script', 'style', 'svg', 'template', 'textarea']);
const KEEP_ATTRS = new Set(['name', 'content', 'property', 'rel', 'href', 'lang', 'alt', 'type', 'class', 'id', 'itemtype', 'xml:lang']);
const CARD_LIST_TAGS = new Set(['ul', 'ol', 'section', 'div']);
const CARD_LIST_RE = /(?:^|[\s_-])(?:products|product-list|product-grid|productlist|productgrid|catalog|produkter|produktliste|vareliste|itemlist)(?:$|[\s_-])/;
const CARD_CLASS_SKIP = /-(?:image|icon|img|thumb|badge|label|item|banner|bg|spacer|divider|header|title|hero)$/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NB_WORDS = new Set('og det som ikke skal eller også denne dette være etter hvis hvor noe uten mellom bare slik når fordi både gjennom siden deres våre hvilket hvilken mange hele andre samme alle ingen noen mye blir ble vært hadde gjøre gjør vårt vår'.split(' '));
const EN_WORDS = new Set('the and that with this from have your they their which would there about been were what when these those because should could our not are was has will than them you its but his she who how just also such only other into'.split(' '));

function collapse(value) {
  return String(value ?? '').replace(/[ \t\f\r\n\u00a0]+/g, ' ').trim();
}

function plain(value) {
  return collapse(decodeHtmlEntities(stripInvisible(value)));
}

function clipData(value) {
  const clean = plain(value);
  return clean.length > PROSPECT_LIMITS.maxFindingChars ? clean.slice(0, PROSPECT_LIMITS.maxFindingChars) : clean;
}

/** The bokmål sentence for a finding code. Page text in detail stays out of the sentence. */
export function findingTextNb(code, detail) {
  const row = PROSPECT_FINDINGS[String(code || '')];
  if (!row) return '';
  void detail;
  return row.textNb;
}

function addFinding(findings, code, url, detail) {
  const row = PROSPECT_FINDINGS[code];
  if (!row) return;
  findings.push({
    code,
    severity: row.severity,
    url: clipData(url),
    detail: clipData(detail),
    textNb: row.textNb,
  });
}

export function scoreProspect(findings) {
  const list = Array.isArray(findings) ? findings : [];
  const topIssues = list
    .map((finding, index) => ({ finding, index }))
    .sort((a, b) => (SEVERITY_RANK[a.finding?.severity] ?? 9) - (SEVERITY_RANK[b.finding?.severity] ?? 9) || a.index - b.index)
    .slice(0, 5)
    .map(({ finding }) => finding);
  if (list.some((finding) => finding?.code === 'page-unreachable' && finding.detail === 'hjem')) {
    return { score: 0, grade: 'D', graded: false, topIssues };
  }
  let penalty = 0;
  for (const finding of list) penalty += PROSPECT_SCORE_WEIGHTS[finding?.severity] || 0;
  const score = Math.max(0, 100 - penalty);
  const grade = score >= PROSPECT_LIMITS.gradeA ? 'A' : score >= PROSPECT_LIMITS.gradeB ? 'B' : score >= PROSPECT_LIMITS.gradeC ? 'C' : 'D';
  return { score, grade, topIssues };
}

function family(code) {
  const primary = String(code || '').trim().toLowerCase().split(/[-_]/)[0];
  if (primary === 'nb' || primary === 'nn' || primary === 'no') return 'no';
  if (!/^[a-z]{2,3}$/.test(primary)) return '';
  return primary;
}

// shortcut: stopword lists cover Norwegian and English only, add a list when another language shows up in real pages.
function detectLang(text) {
  const words = String(text || '').toLowerCase().split(/[^a-z0-9æøå]+/).filter(Boolean);
  if (words.length < 12) return '';
  let nb = 0;
  let en = 0;
  for (const word of words) {
    if (NB_WORDS.has(word)) nb += 1;
    else if (EN_WORDS.has(word)) en += 1;
  }
  const best = nb >= en ? ['no', nb, en] : ['en', en, nb];
  if (best[1] < 4) return '';
  if (best[1] < best[2] * 2 && best[1] - best[2] < 3) return '';
  return best[0];
}

function hasNoindex(value) {
  const tokens = String(value || '').toLowerCase().split(/[^a-z]+/);
  return tokens.includes('noindex') || tokens.includes('none');
}

function isCardList(tag) {
  if (!CARD_LIST_TAGS.has(tag.name)) return false;
  const className = String(tag.attrs?.class || '').toLowerCase();
  if (className.split(/\s+/).some((token) => CARD_CLASS_SKIP.test(token))) return false;
  if (CARD_LIST_RE.test(className)) return true;
  return CARD_LIST_RE.test(String(tag.attrs?.id || '').toLowerCase());
}

function headerValue(page, name) {
  const headers = page?.headers;
  if (!headers || typeof headers !== 'object') return '';
  const want = name.toLowerCase();
  let value;
  if (typeof headers.get === 'function') value = headers.get(name) ?? headers.get(want);
  else {
    for (const key of Object.keys(headers)) {
      if (String(key).toLowerCase() === want) {
        value = headers[key];
        break;
      }
    }
  }
  if (Array.isArray(value)) return value.map((item) => String(item)).join(', ');
  return value == null ? '' : String(value);
}

// not-https: the scheme is not http or https, so there is no redirect to check.
// http-no-https-redirect: http that does not send the visitor on to https.
function httpsProblem(page) {
  let url;
  try {
    url = new URL(String(page?.url || ''));
  } catch {
    return null;
  }
  if (url.protocol === 'https:') return null;
  if (url.protocol !== 'http:') return 'not-https';
  const status = Number(page.status);
  if (REDIRECT_STATUSES.has(status)) {
    try {
      const next = new URL(headerValue(page, 'location'), url);
      if (next.protocol === 'https:') return null;
    } catch {
      // The redirect target is not a usable address.
    }
  }
  return 'http-no-https-redirect';
}

function sameDocument(pageUrl, href) {
  let page;
  try {
    page = new URL(String(pageUrl || ''));
  } catch {
    return true;
  }
  let canon;
  try {
    canon = new URL(String(href || ''), page);
  } catch {
    return false;
  }
  const pathOf = (value) => value.pathname.replace(/\/+$/, '') || '/';
  const hostOf = (value) => {
    const name = value.hostname.toLowerCase();
    const bare = name.startsWith('www.') ? name.slice(4) : name;
    return value.port ? `${bare}:${value.port}` : bare;
  };
  return hostOf(page) === hostOf(canon) && pathOf(page) === pathOf(canon);
}

function hasSitemapLine(text) {
  for (const raw of String(text || '').split(/\r?\n/)) {
    const hash = raw.indexOf('#');
    const line = (hash >= 0 ? raw.slice(0, hash) : raw).trim();
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    if (line.slice(0, idx).trim().toLowerCase() === 'sitemap' && line.slice(idx + 1).trim()) return true;
  }
  return false;
}

function robotsBlocksAll(text) {
  const groups = parseRobotsTxt(String(text || '').slice(0, 512 * 1024));
  const star = groups.filter((group) => group.agents.includes('*'));
  if (!star.length) return false;
  const rules = star.flatMap((group) => group.rules);
  if (!rules.some((rule) => rule.allow === false && rule.path)) return false;
  if (rules.some((rule) => rule.allow)) return false;
  return ['/', '/side', '/a/b'].every((probe) => robotsAllows(star, probe, '*') === false);
}

function isNameChar(ch) {
  return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch === ':' || ch === '-' || ch === '_';
}

function isSpace(ch) {
  return ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t' || ch === '\f';
}

function readTag(src, i) {
  const n = src.length;
  if (src.startsWith('<!--', i)) {
    const end = src.indexOf('-->', i + 4);
    return { type: 'skip', next: end < 0 ? n : end + 3 };
  }
  if (src.startsWith('<!', i) || src.startsWith('<?', i)) {
    const end = src.indexOf('>', i + 2);
    return { type: 'skip', next: end < 0 ? n : end + 1 };
  }
  const closing = src[i + 1] === '/';
  let j = i + 1 + (closing ? 1 : 0);
  const nameStart = j;
  while (j < n && isNameChar(src[j])) j += 1;
  const name = src.slice(nameStart, j).toLowerCase();
  if (!name) return { type: 'skip', next: Math.min(n, i + 1) };
  const attrs = {};
  const keep = (attrName, value) => {
    if (!KEEP_ATTRS.has(attrName)) return;
    const cap = attrName === 'href' || attrName === 'content' ? 2000 : 1000;
    attrs[attrName] = value.length > cap ? value.slice(0, cap) : value;
  };
  while (j < n) {
    const ch = src[j];
    if (ch === '>') {
      j += 1;
      break;
    }
    if (ch === '/' && src[j + 1] === '>') {
      j += 2;
      break;
    }
    if (isSpace(ch) || ch === '"' || ch === "'" || ch === '/') {
      j += 1;
      continue;
    }
    const attrStart = j;
    while (j < n && isNameChar(src[j])) j += 1;
    const attrName = src.slice(attrStart, j).toLowerCase();
    if (!attrName) {
      j += 1;
      continue;
    }
    while (j < n && isSpace(src[j])) j += 1;
    let value = '';
    if (src[j] === '=') {
      j += 1;
      while (j < n && isSpace(src[j])) j += 1;
      if (src[j] === '"' || src[j] === "'") {
        const quote = src[j];
        j += 1;
        const valueStart = j;
        const endQuote = src.indexOf(quote, j);
        if (endQuote < 0) {
          keep(attrName, src.slice(valueStart, Math.min(n, valueStart + 2000)));
          return { type: closing ? 'end' : 'start', name, attrs, next: n };
        }
        value = src.slice(valueStart, endQuote);
        j = endQuote + 1;
      } else {
        const valueStart = j;
        while (j < n && !isSpace(src[j]) && src[j] !== '>') j += 1;
        value = src.slice(valueStart, j);
      }
    }
    keep(attrName, value);
  }
  return { type: closing ? 'end' : 'start', name, attrs, next: j };
}

function inspectHtml(raw) {
  const src = String(raw ?? '').slice(0, PROSPECT_LIMITS.maxHtmlChars);
  const low = src.toLowerCase();
  const n = src.length;
  let i = 0;
  let inHead = false;
  let inBody = false;
  let sawBody = false;
  let depth = 0;
  let skipName = '';
  let skipFrom = 0;
  let pendingLd = false;
  let capturingTitle = false;
  let titleRaw = '';
  let description = '';
  let canonical = '';
  let lang = null;
  let h1 = 0;
  let viewport = false;
  let robotsMeta = false;
  let jsonld = false;
  let scriptCount = 0;
  let divInBody = false;
  let imgTotal = 0;
  let imgAlt = 0;
  let visible = '';
  let emptyProduct = false;
  let productText = 0;
  // Start offset, not a per-frame add: nested lists must stay linear on a large page.
  const productFrames = [];

  const textVisible = () => (sawBody ? inBody : !inHead);

  const openDepth = (name) => {
    if (!VOID_TAGS.has(name)) depth += 1;
  };
  const closeDepth = (name) => {
    if (VOID_TAGS.has(name)) return;
    depth = Math.max(0, depth - 1);
    while (productFrames.length && productFrames[productFrames.length - 1].depth > depth) {
      const frame = productFrames.pop();
      if (productText - frame.start < 1) emptyProduct = true;
    }
  };
  const addVisible = (value) => {
    const chunk = String(value ?? '');
    const sliced = chunk.length > 8000 ? chunk.slice(0, 8000) : chunk;
    const decoded = collapse(decodeHtmlEntities(sliced.replace(/[\u0000-\u0008\u000B\u000E-\u001F\u007F]/g, '')));
    if (!decoded) return;
    if (visible.length < PROSPECT_LIMITS.maxVisibleChars) {
      visible = visible ? `${visible} ${decoded}` : decoded;
      if (visible.length > PROSPECT_LIMITS.maxVisibleChars) visible = visible.slice(0, PROSPECT_LIMITS.maxVisibleChars);
    }
    productText += decoded.length;
  };
  const noteLd = (body) => {
    const trimmed = String(body || '').trim();
    if (!trimmed) return;
    // shortcut: structured data above 256 KB is accepted from its first character, parse it in full if huge pages become common.
    if (trimmed.length > 256 * 1024) {
      if (trimmed[0] === '{' || trimmed[0] === '[') jsonld = true;
      return;
    }
    try {
      const data = JSON.parse(trimmed);
      if (data && typeof data === 'object') jsonld = true;
    } catch {
      // Broken structured data does not count.
    }
  };

  while (i < n) {
    if (skipName) {
      const end = low.indexOf(`</${skipName}`, i);
      if (end < 0) {
        if (pendingLd) noteLd(src.slice(skipFrom, Math.min(n, skipFrom + 256 * 1024 + 1)));
        break;
      }
      if (pendingLd) noteLd(src.slice(skipFrom, end));
      pendingLd = false;
      const gt = src.indexOf('>', end);
      closeDepth(skipName);
      skipName = '';
      i = gt < 0 ? n : gt + 1;
      continue;
    }
    const lt = src.indexOf('<', i);
    if (lt < 0) {
      if (capturingTitle) {
        if (titleRaw.length < 1000) titleRaw += src.slice(i, i + (1000 - titleRaw.length));
      } else if (textVisible()) addVisible(src.slice(i));
      break;
    }
    if (lt > i) {
      const chunk = src.slice(i, lt);
      if (capturingTitle) {
        if (titleRaw.length < 1000) titleRaw += chunk.slice(0, 1000 - titleRaw.length);
      } else if (textVisible()) addVisible(chunk);
    }
    const tag = readTag(src, lt);
    if (tag.next <= lt) {
      i = lt + 1;
      continue;
    }
    if (tag.type === 'end') {
      if (tag.name === 'title') capturingTitle = false;
      if (tag.name === 'head') inHead = false;
      if (tag.name === 'body') inBody = false;
      closeDepth(tag.name);
      i = tag.next;
      continue;
    }
    if (tag.type === 'start') {
      if (tag.name === 'html' && lang === null) lang = plain(tag.attrs.lang || tag.attrs['xml:lang'] || '');
      if (tag.name === 'head') inHead = true;
      if (tag.name === 'body') {
        inBody = true;
        sawBody = true;
        inHead = false;
      }
      if (tag.name === 'title') capturingTitle = true;
      if (tag.name === 'meta') {
        const name = plain(tag.attrs.name || '').toLowerCase();
        const content = tag.attrs.content || '';
        if (name === 'description' && !plain(description)) description = content;
        if (name === 'viewport' && plain(content)) viewport = true;
        if ((name === 'robots' || name.endsWith('bot')) && hasNoindex(plain(content))) robotsMeta = true;
      }
      if (tag.name === 'link' && !canonical) {
        const rels = String(tag.attrs.rel || '').toLowerCase().split(/\s+/);
        if (rels.includes('canonical') && tag.attrs.href) canonical = tag.attrs.href;
      }
      if (tag.name === 'h1' && textVisible()) h1 += 1;
      if (tag.name === 'div' && textVisible()) divInBody = true;
      if (tag.name === 'img') {
        imgTotal += 1;
        const alt = plain(tag.attrs.alt || '');
        if (Object.prototype.hasOwnProperty.call(tag.attrs, 'alt') && alt && textVisible()) addVisible(tag.attrs.alt);
        if (Object.prototype.hasOwnProperty.call(tag.attrs, 'alt') && alt) imgAlt += 1;
        productText += 1;
      }
      if (SKIP_TAGS.has(tag.name)) {
        if (tag.name === 'script') {
          const type = String(tag.attrs.type || '').toLowerCase().trim();
          if (type.startsWith('application/ld+json')) pendingLd = true;
          else scriptCount += 1;
        }
        openDepth(tag.name);
        skipName = tag.name;
        skipFrom = tag.next;
        i = tag.next;
        continue;
      }
      openDepth(tag.name);
      if (isCardList(tag)) productFrames.push({ depth, start: productText });
    }
    i = tag.next;
  }
  while (productFrames.length) {
    const frame = productFrames.pop();
    if (productText - frame.start < 1) emptyProduct = true;
  }
  const visibleText = collapse(stripInvisible(visible));
  const shell = visibleText.length < PROSPECT_LIMITS.thinTextChars && divInBody && scriptCount >= PROSPECT_LIMITS.shellScripts;
  return {
    title: plain(titleRaw),
    description: plain(description),
    canonical: plain(canonical),
    lang: lang || '',
    h1,
    viewport,
    robotsMeta,
    jsonld,
    imgTotal,
    imgAlt,
    visible: visibleText,
    clientOnly: shell || emptyProduct,
    emptyProduct,
  };
}

function checkHtmlPage(findings, page, info) {
  const url = page.url;
  const title = info.title;
  if (!title) addFinding(findings, 'title-missing', url, '');
  else if (title.length < PROSPECT_LIMITS.titleShort) addFinding(findings, 'title-short', url, String(title.length));
  else if (title.length > PROSPECT_LIMITS.titleLong) addFinding(findings, 'title-long', url, String(title.length));

  const description = info.description;
  if (!description) addFinding(findings, 'meta-description-missing', url, '');
  else if (description.length < PROSPECT_LIMITS.descriptionShort) addFinding(findings, 'meta-description-short', url, String(description.length));
  else if (description.length > PROSPECT_LIMITS.descriptionLong) addFinding(findings, 'meta-description-long', url, String(description.length));

  if (info.h1 < 1) addFinding(findings, 'h1-missing', url, '');
  else if (info.h1 > 1) addFinding(findings, 'h1-multiple', url, String(info.h1));

  if (!info.lang) addFinding(findings, 'html-lang-missing', url, '');
  else {
    const detected = detectLang(info.visible);
    const want = family(info.lang);
    const got = family(detected);
    if (want && got && want !== got) addFinding(findings, 'html-lang-mismatch', url, `${want}/${got}`);
  }

  if (!info.canonical) addFinding(findings, 'canonical-missing', url, '');
  else if (!sameDocument(page.url, info.canonical)) addFinding(findings, 'canonical-elsewhere', url, info.canonical);

  if (info.robotsMeta) addFinding(findings, 'robots-meta-noindex', url, '');
  if (hasNoindex(headerValue(page, 'x-robots-tag'))) addFinding(findings, 'x-robots-noindex', url, '');
  if (!info.viewport) addFinding(findings, 'viewport-missing', url, '');
  if (info.imgTotal > 0 && info.imgAlt / info.imgTotal < PROSPECT_LIMITS.altCoverageMin) {
    addFinding(findings, 'image-alt-low', url, `${info.imgAlt}/${info.imgTotal}`);
  }
  if (info.clientOnly) addFinding(findings, 'client-only-content', url, info.emptyProduct ? 'tom vareliste' : 'lite synlig tekst');
}

function addSitemap(findings, list, homeUrl) {
  const maps = list.filter((page) => page && typeof page === 'object' && String(page.kind || '').toLowerCase() === 'sitemap');
  if (!maps.length) {
    addFinding(findings, 'sitemap-missing', homeUrl, '');
    return;
  }
  const ok = maps.some((page) => {
    const status = Number(page.status);
    if (!(status >= 200 && status < 300)) return false;
    const body = String(page.html || '').slice(0, PROSPECT_LIMITS.maxHtmlChars).toLowerCase();
    return body.includes('<urlset') || body.includes('<sitemapindex');
  });
  if (!ok) addFinding(findings, 'sitemap-missing', maps[0].url || homeUrl, '');
}

function addRobots(findings, list, homeUrl) {
  const files = list.filter((page) => page && typeof page === 'object' && String(page.kind || '').toLowerCase() === 'robots');
  if (!files.length) {
    addFinding(findings, 'robots-missing', homeUrl, '');
    return;
  }
  const file = files[0];
  const status = Number(file.status);
  const url = file.url || homeUrl;
  if (!(status >= 200 && status < 300)) {
    // A server error on this file makes crawlers stay away from the whole site.
    if (status >= 500) addFinding(findings, 'robots-blocks-all', url, '');
    else addFinding(findings, 'robots-missing', url, '');
    return;
  }
  const body = String(file.html || '').slice(0, 512 * 1024);
  if (robotsBlocksAll(body)) addFinding(findings, 'robots-blocks-all', url, '');
  if (!hasSitemapLine(body)) addFinding(findings, 'robots-no-sitemap', url, '');
}

export function checkProspectPages(pages) {
  if (!Array.isArray(pages)) return { findings: [] };
  const findings = [];
  const list = pages.slice(0, PROSPECT_LIMITS.maxPages);
  let sawHtml = false;
  let sawJsonLd = false;
  let httpsCode = '';
  let httpsUrl = '';
  let homeUrl = '';
  for (const page of list) {
    if (!page || typeof page !== 'object') continue;
    const kind = String(page.kind || '').toLowerCase();
    if ((kind === 'home' || kind === 'page') && !homeUrl && page.url) homeUrl = page.url;
    if (kind !== 'home' && kind !== 'page') continue;
    if (!httpsCode) {
      const problem = httpsProblem(page);
      if (problem) {
        httpsCode = problem;
        httpsUrl = page.url;
      }
    }
    const status = Number(page.status);
    if (!(status >= 200 && status < 300)) {
      // "hjem" marks the start page so the score can refuse a grade. A redirect is a response, not a failed fetch.
      if (!REDIRECT_STATUSES.has(status)) addFinding(findings, 'page-unreachable', page.url, kind === 'home' ? 'hjem' : '');
      continue;
    }
    sawHtml = true;
    let info;
    try {
      info = inspectHtml(page.html == null ? '' : String(page.html));
    } catch {
      continue;
    }
    if (info.jsonld) sawJsonLd = true;
    checkHtmlPage(findings, page, info);
  }
  if (httpsCode) addFinding(findings, httpsCode, httpsUrl, '');
  if (sawHtml && !sawJsonLd) addFinding(findings, 'jsonld-missing', homeUrl, '');
  addSitemap(findings, list, homeUrl);
  addRobots(findings, list, homeUrl);
  return { findings };
}
