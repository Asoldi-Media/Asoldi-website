/**
 * Regulated-claims check for e-mail text. Substances count for every site. Disease names always
 * count for shop-written kinds (campaign, win-back). Automatic product kinds (cart recovery,
 * back-in-stock, review request) follow the site's regulatedClaims flag, and so does treat wording
 * on every kind. A sentence that matches an authorised claim word for word is not a hit, even when
 * it names that claim's nutrient. The lint route and the relay both call lintEmailClaims.
 */
import { isTransactionalKind, scanMarkup } from './email-relay.js';
import { decodeHtmlEntities } from './html-entities.js';
import { findRegulatedTerms, matchAuthorisedClaim, normalizeClaimText } from './seo-ops/claims/check.js';
import { loadClaimsData } from './seo-ops/claims/data.js';

export { decodeHtmlEntities };

function clean(value) {
  return String(value ?? '');
}

function clip(value, max) {
  return String(value ?? '').trim().slice(0, max);
}

/** Shop name and sender lines the hub footer prints. Same limits as the footer builder. */
function footerClaimText({ brand, sender, shop } = {}) {
  const brandName = brand && typeof brand === 'object' ? brand.name : '';
  const shopName = shop && typeof shop === 'object' ? shop.name : '';
  const shopDomain = shop && typeof shop === 'object' ? shop.domain : '';
  const name = clip(brandName, 120) || clip(shopName, 120) || clip(shopDomain, 120);
  const row = sender && typeof sender === 'object' ? sender : {};
  const id = clip(row.orgNumber, 40) || clip(row.personalName, 200);
  return [name, clip(row.legalName, 200), id, clip(row.address, 300), clip(row.email, 320)].filter(Boolean).join('\n');
}

function stripHidden(value) {
  // Default-ignorable characters and the other format characters (U+0600, U+FFFA, U+13430)
  // are invisible. U+0000 is too: it is not in those classes, and it splits a word. The needle
  // prefilter must see the same letters as normalizeClaimText. NBSP is a space. The C0 and C1
  // controls (except tab, newline, form feed and carriage return) are drawn with no width by some
  // clients, so they cannot split a word either; numeric references to them are decoded first.
  return String(value).replace(/[\u0000-\u0008\u000B\u000E-\u001F\u007F-\u009F\p{Default_Ignorable_Code_Point}\p{Cf}]/gu, '').replace(/\u00a0/g, ' ');
}

// Cyrillic а е о р с у х і ј к м н т в and the Greek letters that look like the same Latin ones,
// plus letters that are not the same character but look like one in a mail client.
const CONFUSABLES = new Map([
  ['\u0410', 'a'], ['\u0430', 'a'], ['\u0391', 'a'], ['\u03b1', 'a'], ['\u0251', 'a'], ['\u2C6D', 'a'],
  ['\u0415', 'e'], ['\u0435', 'e'], ['\u0395', 'e'], ['\u03b5', 'e'],
  ['\u041e', 'o'], ['\u043e', 'o'], ['\u039f', 'o'], ['\u03bf', 'o'],
  ['\u0420', 'p'], ['\u0440', 'p'], ['\u03a1', 'p'], ['\u03c1', 'p'],
  ['\u0421', 'c'], ['\u0441', 'c'], ['\u03f9', 'c'], ['\u03f2', 'c'],
  ['\u0423', 'y'], ['\u0443', 'y'], ['\u03a5', 'y'], ['\u03c5', 'y'],
  ['\u0425', 'x'], ['\u0445', 'x'], ['\u03a7', 'x'], ['\u03c7', 'x'],
  ['\u0406', 'i'], ['\u0456', 'i'], ['\u0399', 'i'], ['\u03b9', 'i'], ['\u0131', 'i'], ['\u04C0', 'i'], ['\u04CF', 'i'],
  ['\u0408', 'j'], ['\u0458', 'j'], ['\u0237', 'j'],
  ['\u041a', 'k'], ['\u043a', 'k'], ['\u039a', 'k'], ['\u03ba', 'k'],
  ['\u041c', 'm'], ['\u043c', 'm'], ['\u039c', 'm'],
  ['\u041d', 'h'], ['\u043d', 'h'], ['\u0397', 'h'],
  ['\u0422', 't'], ['\u0442', 't'], ['\u03a4', 't'], ['\u03c4', 't'],
  ['\u0412', 'b'], ['\u0432', 'b'], ['\u0392', 'b'],
  ['\u039d', 'n'], ['\u0578', 'n'], ['\u0548', 'n'],
  ['\u0261', 'g'], ['\uA7AC', 'g'],
  ['\u0455', 's'], ['\u0405', 's'],
  ['\u0501', 'd'], ['\u0500', 'd'],
  ['\u057D', 'u'], ['\u054D', 'u'],
  ['\u03BD', 'v'],
]);
const CONFUSABLE_RE = new RegExp(`[${[...CONFUSABLES.keys()].join('')}]`, 'g');

function foldConfusables(value) {
  return String(value).normalize('NFKC').replace(CONFUSABLE_RE, (ch) => CONFUSABLES.get(ch));
}

/**
 * Visible words of an e-mail. Character references are decoded only in the HTML body, once.
 * The subject and the plain-text part are shown as written.
 */
function segmentText(seg) {
  if (!seg) return '';
  if (seg.kind === 'attr') return decodeHtmlEntities(seg.value, { attribute: true });
  if (seg.kind === 'css') return seg.value || '';
  if (seg.kind === 'html') return decodeHtmlEntities(seg.value);
  if (seg.kind === 'join') {
    return (seg.parts || []).map((part) => (part.attr != null ? decodeHtmlEntities(part.attr, { attribute: true }) : (part.css || ''))).join('');
  }
  return '';
}

function claimSurface({ html = '', text = '', subject = '', extra = '' } = {}) {
  const scanned = scanMarkup(clean(html));
  // Browser text, then each other view (Outlook, hidden elements dropped, an inline element inside
  // a word dropped, images off, block tags joined with nothing), then each extra (conditional text,
  // CSS content, attribute text) as its own segment. A newline keeps one view from gluing onto another.
  const pieces = [clean(subject), decodeHtmlEntities(scanned.visible)];
  for (const view of [scanned.outlook, scanned.droppedHidden, scanned.droppedInline, scanned.imagesOff, scanned.blocksFlat]) {
    if (typeof view === 'string' && view !== scanned.visible) pieces.push(decodeHtmlEntities(view));
  }
  for (const seg of scanned.segments || []) {
    const extraText = segmentText(seg);
    if (extraText) pieces.push(extraText);
  }
  pieces.push(clean(text), clean(extra));
  return {
    text: stripHidden(pieces.join('\n')).replace(/[ \t]+\n/g, '\n').trim(),
    contentOverflow: scanned.contentOverflow === true,
    cssLetters: scanned.cssLetters === true,
  };
}

export function visibleEmailText(input) {
  return claimSurface(input).text;
}

function sentencesOf(text) {
  const parts = String(text || '')
    .split(/\n+|(?<=[.!?])\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length ? parts : [];
}

function holdsNeedle(lower, needle) {
  let from = 0;
  for (const word of needle.split(' ')) {
    if (!word) continue;
    const at = lower.indexOf(word, from);
    if (at < 0) return false;
    from = at + word.length;
  }
  return true;
}

function prepare(text) {
  // Cf and Mn after NFKC. A leftover combining mark (i + U+0307) must not split a word.
  // Precomposed letters (å, é) are already composed by NFKC, so they stay.
  return foldConfusables(stripHidden(text)).replace(/[\p{Cf}\p{Mn}]/gu, '');
}

/**
 * Hits that are not inside an exact authorised sentence. The whole text is scanned once.
 * Sentences are split only after a hit, and only a sentence that contains a hit term is normalised again.
 */
function collectClaims(prepared, healthContext) {
  const found = findRegulatedTerms(prepared, { healthContext });
  if (!found.length) return [];
  const needles = [...new Set(found.map((hit) => normalizeClaimText(hit.term)).filter(Boolean))];
  const claims = [];
  const seen = new Set();
  for (const sentence of sentencesOf(prepared)) {
    const lower = sentence.toLowerCase();
    if (!needles.some((needle) => holdsNeedle(lower, needle))) continue;
    if (matchAuthorisedClaim(sentence)) continue;
    for (const hit of findRegulatedTerms(sentence, { healthContext })) {
      const key = `${hit.kind}|${hit.id}|${hit.term}`;
      if (seen.has(key)) continue;
      seen.add(key);
      claims.push({ kind: hit.kind, term: hit.term, id: String(hit.id) });
    }
  }
  return claims;
}

let treatTermSet = null;
function treatTerms() {
  if (treatTermSet) return treatTermSet;
  const data = loadClaimsData();
  const set = new Set();
  for (const file of [data.diseasesNb, data.diseasesEn]) {
    for (const term of file.treatWording || []) set.add(normalizeClaimText(term));
  }
  treatTermSet = set;
  return set;
}

/**
 * { ok, terms }. `site.regulatedClaims` turns disease names and treat wording on.
 * terms are { kind, term, id } for hits that are not an authorised claim's exact wording.
 */
export function checkCampaignClaims(text, site = {}) {
  const healthContext = site?.regulatedClaims === true;
  const claims = collectClaims(prepare(text), healthContext);
  return { ok: claims.length === 0, terms: claims };
}

/** Kinds whose product name is filled in by the shop system, not written as a letter. */
const PRODUCT_KINDS = new Set(['cart-recovery', 'back-in-stock', 'review-request']);

function kindKey(kind) {
  return typeof kind === 'string' ? kind.trim().slice(0, 40) : '';
}

/**
 * The check the lint route and the relay share. Substances always count. Disease names always
 * count for campaign and win-back (and for a kind that is not an automatic product kind).
 * Cart recovery, back-in-stock and review request follow `site.regulatedClaims` for disease names.
 * Treat wording follows that flag for every kind. Welcome, double-opt-in and test are not checked
 * (`checked: false`). Any other kind, including an unknown one, is checked.
 */
export function lintEmailClaims({ html = '', text = '', subject = '', kind, brand, sender, shop } = {}, site = {}) {
  if (isTransactionalKind(kind)) return { ok: true, terms: [], checked: false };
  const surface = claimSurface({
    html: typeof html === 'string' ? html : '',
    text: typeof text === 'string' ? text : '',
    subject: typeof subject === 'string' ? subject : '',
    extra: footerClaimText({ brand, sender, shop }),
  });
  const healthContext = site?.regulatedClaims === true || !PRODUCT_KINDS.has(kindKey(kind));
  const result = checkCampaignClaims(surface.text, { regulatedClaims: healthContext });
  // Letters in a quoted CSS string (content, quotes, list-style, @counter-style, text-overflow ...)
  // are refused for every kind this check runs on: a client can paint them as part of a word, and
  // guessing which ones is not safe. An attr() that names an attribute with letters is the same.
  // Past the attr() cap the unread values are refused too. `reason` tells the author what to change.
  const reason = surface.cssLetters ? 'css_text' : surface.contentOverflow ? 'css_attr_overflow' : '';
  if (site?.regulatedClaims === true) return { ok: result.ok && !reason, terms: result.terms, checked: true, ...(reason ? { reason } : {}) };
  const terms = result.terms.filter((hit) => !treatTerms().has(normalizeClaimText(hit.term)));
  return { ok: terms.length === 0 && !reason, terms, checked: true, ...(reason ? { reason } : {}) };
}
