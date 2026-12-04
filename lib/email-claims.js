/**
 * Regulated-claims check for e-mail text. Substances count for every site. Disease names always
 * count for shop-written kinds (campaign, win-back). Automatic product kinds (cart recovery,
 * back-in-stock, review request) follow the site's regulatedClaims flag, and so does treat wording
 * on every kind. A sentence that matches an authorised claim word for word is not a hit, even when
 * it names that claim's nutrient. The lint route and the relay both call lintEmailClaims.
 */
import {
  CHECK_BUDGET_MS,
  CheckBudgetExceeded,
  PIECE_KIND,
  budgetTick,
  claimReadings,
  claimStreams,
  hasBidiControl,
  hasDirectionMark,
  isTransactionalKind,
  scanMarkup,
  withCheckBudget,
} from './email-relay.js';
import { decodeHtmlEntities, stripInvisible } from './html-entities.js';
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
  // Default-ignorable characters, the other format characters (U+0600, U+FFFA, U+13430), NUL and the
  // other C0 and C1 controls (except tab, newline, form feed and carriage return) are drawn with no
  // width, so they cannot split a word; numeric references to them are decoded first. The markup
  // scanner looks through the same list at a word edge (stripInvisible). NBSP is a space.
  return stripInvisible(value).replace(/\u00a0/g, ' ');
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
  // Latin letter small capitals (ᴀ ʙ ᴄ ᴅ ᴇ ꜰ ɢ ʜ ɪ ᴊ ᴋ ʟ ᴍ ɴ ᴏ ᴘ ꞯ ʀ ꜱ ᴛ ᴜ ᴠ ᴡ ʏ ᴢ): NFKC leaves them as they are.
  ['\u1D00', 'a'], ['\u0299', 'b'], ['\u1D04', 'c'], ['\u1D05', 'd'], ['\u1D07', 'e'], ['\uA730', 'f'], ['\u0262', 'g'],
  ['\u029C', 'h'], ['\u026A', 'i'], ['\u1D0A', 'j'], ['\u1D0B', 'k'], ['\u029F', 'l'], ['\u1D0D', 'm'], ['\u0274', 'n'],
  ['\u1D0F', 'o'], ['\u1D18', 'p'], ['\uA7AF', 'q'], ['\u0280', 'r'], ['\uA731', 's'], ['\u1D1B', 't'], ['\u1D1C', 'u'],
  ['\u1D20', 'v'], ['\u1D21', 'w'], ['\u028F', 'y'], ['\u1D22', 'z'],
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
  if (seg.kind === 'join') {
    return (seg.parts || []).map((part) => (part.attr != null ? decodeHtmlEntities(part.attr, { attribute: true }) : (part.css || ''))).join('');
  }
  return '';
}

/**
 * Most characters of distinct sentences one check reads. A real 200 KB mail stays far below it (its
 * readings repeat the same sentences); past it the mail is refused (`claims_overflow`), so a crafted
 * body cannot make the matcher run for long.
 */
export const CLAIM_TEXT_CAP = 1_500_000;

/**
 * The distinct sentences of all the texts, in first-seen order, each once. A sentence ends at a line
 * break, or after . ! ? followed by an ASCII space; both stay sentence ends after prepare(), so the
 * matcher's own split sees the same sentences. `overflow` is set past CLAIM_TEXT_CAP characters.
 */
function uniqueSentences(texts) {
  const seen = new Set();
  let size = 0;
  let overflow = false;
  const add = (raw) => {
    const sentence = raw.trim();
    if (!sentence || seen.has(sentence)) return;
    size += sentence.length + 1;
    if (size > CLAIM_TEXT_CAP) { overflow = true; return; }
    seen.add(sentence);
  };
  for (const text of texts) {
    const n = text.length;
    let start = 0;
    for (let i = 0; i < n && !overflow; i += 1) {
      budgetTick();
      const c = text.charCodeAt(i);
      if (c === 10) {
        add(text.slice(start, i));
        start = i + 1;
      } else if ((c === 46 || c === 33 || c === 63) && i + 1 < n) {
        const d = text.charCodeAt(i + 1);
        if (d === 32 || d === 9 || d === 10 || d === 12 || d === 13) {
          add(text.slice(start, i + 1));
          start = i + 1;
        }
      }
    }
    if (overflow) break;
    add(text.slice(start));
    if (overflow) break;
  }
  return { text: [...seen].join('\n'), overflow };
}

/* ------------------------------------------------------------------ words split by whole elements */

/**
 * The readings choose one way for all elements at once (every hidden element dropped, every image
 * off, every element inside a word squeezed). Inside one word a crafted mail can need a different
 * choice per element: a tiny filler dropped next to a bold part kept, a filler at the start of the
 * word, an image on next to a hidden element. For each word that holds whole elements (and image
 * alt text), this search decides exactly whether dropping some of them turns the word into a
 * regulated term, or into one word of a term of several words, with one bit-parallel pass per term
 * over the word's letters, its element edges stepped over in one move when nothing is left to match.
 * A found one-word term is read as a line of its own; a word of a longer term is read with the four
 * words on each side (each also as the search formed it, when it did). A whole longer term is also
 * searched in a word whose spaces sit inside elements. In the joined pass (block tags with nothing)
 * the words a boundary runs through and the four words on each side are searched.
 */
let oneWordTermList = null;
/** For each word of a longer term that another word follows (`høyt` in `høyt blodtrykk`), the term's words and where the split falls. */
const termSplits = new Map();
function oneWordTerms() {
  if (oneWordTermList) return oneWordTermList;
  const data = loadClaimsData();
  const raw = [];
  for (const substance of data.substances.substances || []) for (const term of substance.terms || []) raw.push(term);
  for (const file of [data.diseasesNb, data.diseasesEn]) {
    for (const term of file.diseases || []) raw.push(term);
    for (const term of file.treatWording || []) raw.push(term);
  }
  const byNeedle = new Map();
  // One entry per word and role (a term of its own, or a word of a longer term), so a whole-word
  // term is never read with the prefix rule of a longer term that ends in the same word.
  const add = (needle, { prefix, whole, single }) => {
    if (!needle || needle.length > 30) return;
    const key = `${single ? 's' : 'p'}|${needle}`;
    const entry = byNeedle.get(key) || { needle, prefix: false, whole: false, single, part: !single };
    if (prefix) entry.prefix = true;
    if (whole) entry.whole = true;
    byNeedle.set(key, entry);
  };
  for (const term of raw) {
    const needle = normalizeClaimText(term);
    if (!needle) continue;
    for (const hit of findRegulatedTerms(needle, { healthContext: true })) {
      if (normalizeClaimText(hit.term) !== needle) continue;
      const whole = termIsWholeWord(hit, needle);
      const words = needle.split(' ');
      if (words.length === 1) {
        add(needle, { prefix: !whole, whole, single: true });
        continue;
      }
      // Every word but the last is a whole word; the last follows the term.
      words.forEach((word, k) => {
        const last = k === words.length - 1;
        add(word, { prefix: last && !whole, whole: !last || whole, single: false });
        if (!last) {
          const list = termSplits.get(word) || [];
          list.push({ words, at: k + 1 });
          termSplits.set(word, list);
        }
      });
      // The whole term too, for a word whose spaces sit inside elements (`høyt<span> blod</span>trykk`).
      add(needle, { prefix: !whole, whole, single: true });
    }
  }
  // Indexed by first letter: a word can only turn into a term whose first letter it holds.
  oneWordTermList = new Map();
  for (const entry of byNeedle.values()) {
    const masks = new Map();
    for (let k = 0; k < entry.needle.length; k += 1) {
      const code = entry.needle.charCodeAt(k);
      masks.set(code, (masks.get(code) || 0) | (1 << k));
    }
    const list = oneWordTermList.get(entry.needle[0]) || [];
    list.push({ ...entry, masks, chars: [...new Set(entry.needle)] });
    oneWordTermList.set(entry.needle[0], list);
  }
  return oneWordTermList;
}

/**
 * Lines across the block boundaries of the readings (claimReadings' onLines). Each line of a reading
 * is normalised once (invisible characters gone, look-alike letters folded, runs of blanks and
 * punctuation one space; a line with nothing visible, or only blanks, is skipped as if not there),
 * so padding cannot push a term past a limit.
 * - Spaced: where the words before a boundary end with the first words of a longer term and the word
 *   after it starts its next word, the four words on each side are added as a line.
 * - Joined: where a word character meets a word character, the joined word (from its start, at most
 *   TERM_REACH characters before the boundary) is checked against the term words; a match adds the
 *   joined word with the four words on each side.
 * A boundary is read again in another reading only when a line near it differs from the first one.
 */
const BOUNDARY_WORDS = 4;
const TERM_REACH = 31;
const WORD_CAP = 96;
const CONTEXT_CHARS = 128;
// Items read on each side of a changed line: enough for every boundary whose window holds the changed
// line to be read with its whole window (each item is at least one word or one character).
const SPACED_REACH = 2 * BOUNDARY_WORDS;
const JOINED_REACH = 2 * (TERM_REACH + WORD_CAP + 2 * CONTEXT_CHARS);
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

function boundaryReader(out) {
  const terms = oneWordTerms();
  const cache = new Map();
  const info = (line) => {
    let item = cache.get(line);
    if (item !== undefined) return item;
    const lower = PRINTABLE_ASCII.test(line) ? line.toLowerCase() : prepare(line).normalize('NFKC').replace(/\p{Cf}+/gu, '').toLowerCase();
    const trimmed = lower.replace(/^[\s ]+|[\s ]+$/g, '');
    const norm = trimmed.replace(/[^\p{L}\p{N}]+/gu, ' ');
    const core = norm.trim();
    item = { empty: trimmed === '', sentenceEnd: /[.!?]$/.test(trimmed), norm, words: core ? core.split(' ') : [] };
    cache.set(line, item);
    return item;
  };
  // The lines that need reading, as ranges [lo, hi] of line numbers: each dirty line with `reach`
  // items (lines that count, see isItem) on each side. Lines are built only when a walk reaches them,
  // and no line is walked twice, so a reading that differs in a few places costs little.
  const ranges = (n, dirty, reach, isItem) => {
    const found = [];
    let hiEnd = -1;
    for (let k = 0; k < n; k += 1) {
      budgetTick();
      if (!dirty[k]) continue;
      if (k > hiEnd) {
        let lo = k;
        for (let j = k - 1, count = 0; j > hiEnd && count < reach; j -= 1) {
          budgetTick();
          lo = j;
          if (isItem(j)) count += 1;
        }
        if (found.length && lo <= hiEnd + 1) found[found.length - 1][1] = k;
        else found.push([lo, k]);
        hiEnd = k;
      }
      let j = hiEnd + 1;
      for (let count = 0; j < n && count < reach; j += 1) {
        budgetTick();
        if (isItem(j)) count += 1;
      }
      hiEnd = j - 1;
      found[found.length - 1][1] = hiEnd;
    }
    return found;
  };
  const spaced = (n, dirty, at) => {
    for (const [lo, hi] of ranges(n, dirty, SPACED_REACH, (k) => at(k).words.length > 0)) {
      const items = [];
      budgetTick(hi - lo + 1);
      for (let k = lo; k <= hi; k += 1) if (at(k).words.length) items.push(at(k));
      for (let c = 1; c < items.length; c += 1) {
        budgetTick();
        const left = items[c - 1];
        if (left.sentenceEnd) continue;
        const splits = termSplits.get(left.words[left.words.length - 1]);
        if (!splits) continue;
        const head = items[c].words[0];
        const tail = [];
        for (let k = c - 1; k >= 0 && tail.length < BOUNDARY_WORDS; k -= 1) {
          if (k < c - 1 && items[k].sentenceEnd) break;
          const words = items[k].words;
          for (let w = words.length - 1; w >= 0 && tail.length < BOUNDARY_WORDS; w -= 1) tail.push(words[w]);
        }
        const crosses = splits.some(({ words, at: split }) => split <= tail.length
          && words.slice(0, split).every((word, m) => word === tail[split - 1 - m]) && head.startsWith(words[split]));
        if (!crosses) continue;
        const after = [];
        for (let k = c; k < items.length && after.length < BOUNDARY_WORDS; k += 1) {
          for (const word of items[k].words) { if (after.length < BOUNDARY_WORDS) after.push(word); }
        }
        out.add(`${tail.reverse().join(' ')} ${after.join(' ')}`);
      }
    }
  };
  const joined = (n, dirty, at) => {
    for (const [lo, hi] of ranges(n, dirty, JOINED_REACH, (k) => !at(k).empty)) {
      // The visible lines of the range, set side by side (a blank or empty one is no separation).
      const parts = [];
      const bounds = [];
      let length = 0;
      for (let k = lo; k <= hi; k += 1) {
        budgetTick();
        const item = at(k);
        if (item.empty) continue;
        let norm = item.norm;
        if (length && norm[0] === ' ' && parts[parts.length - 1].endsWith(' ')) norm = norm.slice(1);
        if (parts.length) bounds.push(length);
        parts.push(norm);
        length += norm.length;
      }
      const str = parts.join('');
      let lastStart = -1;
      for (const b of bounds) {
        budgetTick(TERM_REACH);
        if (b <= 0 || b >= str.length || str[b - 1] === ' ' || str[b] === ' ') continue;
        // The start of the word that runs through the boundary, if it is near enough to hold a term across it.
        let s = b - 1;
        while (s > 0 && b - s < TERM_REACH && str[s - 1] !== ' ') s -= 1;
        if (s > 0 && str[s - 1] !== ' ') continue;
        if (s === lastStart) continue;
        const list = terms.get(str[s]);
        if (!list || !list.some((term) => s + term.needle.length > b && str.startsWith(term.needle, s))) continue;
        lastStart = s;
        let e = b;
        while (e < str.length && e - s < WORD_CAP && str[e] !== ' ') e += 1;
        // Four words before and after it (each side within CONTEXT_CHARS).
        let a = s;
        for (let words = 0; a > 0 && s - a < CONTEXT_CHARS; a -= 1) {
          if (str[a - 1] === ' ') { words += 1; if (words > BOUNDARY_WORDS) break; }
        }
        let z = e;
        for (let words = 0; z < str.length && z - e < CONTEXT_CHARS; z += 1) {
          if (str[z] === ' ' && z > e) { words += 1; if (words >= BOUNDARY_WORDS) break; }
        }
        out.add(str.slice(a, z).trim());
      }
    }
  };
  // (n lines, which differ from the first reading, line(k) builds line k, the reading's mode)
  return (n, dirty, line, mode) => {
    const built = new Array(n);
    const at = (k) => {
      let item = built[k];
      if (item === undefined) {
        item = info(line(k));
        built[k] = item;
      }
      return item;
    };
    if (mode !== 'joined') spaced(n, dirty, at);
    if (mode !== 'spaced') joined(n, dirty, at);
  };
}

/** One piece in the matcher's letters: prepare() and normalizeClaimText() without collapsing spaces, so offsets stay per piece. */
function matcherLetters(piece) {
  return prepare(piece).normalize('NFKC').replace(/\p{Cf}+/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, ' ');
}

/** The longest run of text dropped as a filler whatever its colour (see searchWords). */
const SHORT_PIECE = 3;
const EV_CHAR = 0;
const EV_OPEN = 1;
const EV_OPEN_FREE = 2;
const EV_CLOSE = 3;
/**
 * { prefix, whole }: whether dropping some of the word's elements leaves a word that starts with, or
 * is, the term. At most three dropped elements may be ones not known to be hidden: a coloured letter
 * and a filler in the background colour look the same to this check, so a word in per-letter coloured
 * spans could otherwise spell any term its letters hold in order. An element the client hides, one
 * whose text is faint (under 8 px, transparent) or pale (white) and image alt text drop for free, at
 * the edges too; a plain element (a bare <b> nothing styles) is never dropped; a word that needs
 * every element dropped is read by the squeeze. The pass ends as soon as no state is left and no
 * open element was entered with one (dropping it cannot bring one back). Of
 * those three, at most one may come before the term starts and one after a whole-word term ends
 * (`Be|kreft`, `Kols|ås` in per-letter spans stay words of their own; a single filler at an edge is
 * still caught). One bit mask of matched lengths per number of drops used (m0 to m3); bit `len` is
 * a completed term, bit `len + 1` a completed term after one dropped element.
 */
function wordForms(evType, evVal, count, term) {
  budgetTick(count);
  const acc = 1 << term.needle.length;
  const accDropped = acc << 1;
  // A paid drop moves every state one level up, except a second drop before the term starts and a
  // second drop after it ended.
  const carry = (before, level) => {
    let moved = before & ~accDropped;
    if (moved & acc) moved = (moved & ~acc) | accDropped;
    return level === 0 ? moved : moved & ~1;
  };
  let m0 = 1;
  let m1 = 0;
  let m2 = 0;
  let m3 = 0;
  const stack = [];
  // Open elements entered with some state alive: dropping one of them can still bring a state back.
  let live = 0;
  let prefix = false;
  for (let e = 0; e < count; e += 1) {
    const type = evType[e];
    if (type === EV_OPEN || type === EV_OPEN_FREE) {
      const any = (m0 | m1 | m2 | m3) !== 0 ? 1 : 0;
      live += any;
      stack.push(m0, m1, m2, m3, evVal[e], type * 2 + any);
      continue;
    }
    if (type === EV_CLOSE) {
      // The element dropped: the states from before it are open again, one drop further on unless it is hidden.
      const tag = stack.pop();
      const kind = tag >> 1;
      live -= tag & 1;
      stack.pop();
      const b3 = stack.pop();
      const b2 = stack.pop();
      const b1 = stack.pop();
      const b0 = stack.pop();
      if (kind === EV_OPEN_FREE) {
        m0 |= b0; m1 |= b1; m2 |= b2; m3 |= b3;
      } else {
        m1 |= carry(b0, 0); m2 |= carry(b1, 1); m3 |= carry(b2, 2);
      }
      continue;
    }
    const mask = term.masks.get(evVal[e]) || 0;
    m0 = (m0 & mask) << 1;
    m1 = (m1 & mask) << 1;
    m2 = (m2 & mask) << 1;
    m3 = (m3 & mask) << 1;
    if ((m0 | m1 | m2 | m3) & acc) {
      prefix = true;
      if (!term.whole) return { prefix, whole: false };
    }
    // (A kept letter after a completed term clears both completion bits: masks only hold bits below len.)
    if ((m0 | m1 | m2 | m3) === 0) {
      // No open element can bring a state back: the word cannot turn into the term any more.
      if (!stack.length || live === 0) return { prefix, whole: false };
      // Nothing left on the kept path: go to the end of the innermost open element entered with some
      // state alive, where dropping it is tried. The elements opened inside it since were entered with
      // nothing alive, so dropping them brings nothing back: they are left at once.
      while ((stack[stack.length - 1] & 1) === 0) stack.length -= 6;
      e = stack[stack.length - 2] - 1;
    }
  }
  return { prefix, whole: ((m0 | m1 | m2 | m3) & (acc | accDropped)) !== 0 };
}

function searchWords(stream, flat, lines) {
  const { text, kind, elements } = stream;
  const count = text.length;
  if (!stream.letters) stream.letters = text.map((piece, p) => (kind[p] === PIECE_KIND.gap ? ' ' : matcherLetters(piece)));
  const offsets = new Int32Array(count + 1);
  const parts = new Array(count);
  let at = 0;
  for (let p = 0; p < count; p += 1) {
    budgetTick();
    offsets[p] = at;
    parts[p] = kind[p] === PIECE_KIND.gap && flat ? '' : stream.letters[p];
    at += parts[p].length;
  }
  offsets[count] = at;
  // In the joined pass, only a word a block boundary runs through is new; the rest was searched spaced.
  const joinedAt = flat ? new Uint8Array(at + 1) : null;
  if (flat) for (let p = 0; p < count; p += 1) if (kind[p] === PIECE_KIND.gap) joinedAt[offsets[p]] = 1;
  const letters = parts.join('');
  const n = letters.length;
  if (!n) return;
  // Elements and alt texts that show something, as letter ranges.
  const units = [];
  for (const el of elements) {
    // A plain element looks like the text around it: never dropped.
    if (el.plain) continue;
    const from = offsets[el.start];
    const to = offsets[Math.min(el.end, count)];
    if (to > from) units.push([from, to, el.free === true]);
  }
  for (let p = 0; p < count; p += 1) if (kind[p] === PIECE_KIND.alt && parts[p]) units.push([offsets[p], offsets[p + 1], true]);
  // A short run of text (at most SHORT_PIECE letters, its own piece: markup on both sides) with letters
  // of the same word right before and after it can be dropped too, as a paid drop, whatever colours the
  // model read for it: `mela<span>x</span>tonin` and `<span>Prøv mela</span>x<span>tonin</span>` spell
  // the term without x however the x is hidden. (Not next to a block boundary in the joined pass:
  // pieces of different blocks are not one word on screen.)
  for (let p = 0; p < count; p += 1) {
    if (kind[p] !== PIECE_KIND.text) continue;
    const from = offsets[p];
    const to = offsets[p + 1];
    if (to - from < 1 || to - from > SHORT_PIECE || from === 0 || to >= n) continue;
    if (parts[p].includes(' ') || letters[from - 1] === ' ' || letters[to] === ' ') continue;
    if (flat && (joinedAt[from] || joinedAt[to])) continue;
    units.push([from, to, false]);
  }
  if (!units.length) return;
  units.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  // A space inside an element that sits between two letters (a tiny space) does not end the word.
  const bridged = new Int32Array(n + 1);
  for (const [from, to] of units) {
    if (from > 0 && to < n && letters[from - 1] !== ' ' && letters[to] !== ' ') {
      bridged[from] += 1;
      bridged[to] -= 1;
    }
  }
  const terms = oneWordTerms();
  const words = [];
  const formed = new Map();
  let unit = 0;
  let covered = 0;
  let wordStart = -1;
  const evType = new Uint8Array(n + 2 * units.length);
  const evVal = new Int32Array(n + 2 * units.length);
  // A word a block boundary runs through (joined pass only).
  const joinedWord = (w) => {
    for (let i = words[w][0] + 1; i < words[w][1]; i += 1) if (joinedAt[i]) return true;
    return false;
  };
  const searchWord = (index) => {
    const [ws, we] = words[index];
    budgetTick(we - ws);
    while (unit < units.length && units[unit][0] < ws) unit += 1;
    const inside = [];
    for (let u = unit; u < units.length && units[u][0] < we; u += 1) if (units[u][1] <= we) inside.push(units[u]);
    if (!inside.length) return;
    const word = letters.slice(ws, we);
    const present = new Set(word);
    const candidates = [];
    for (const ch of present) {
      const list = terms.get(ch);
      if (list) for (const term of list) candidates.push(term);
    }
    if (!candidates.length) return;
    // Events: letters, and each element's start and end (ends first at the same place, outer first at a start).
    let count2 = 0;
    const closes = [];
    let next = 0;
    for (let i = ws; i <= we; i += 1) {
      while (closes.length && closes[closes.length - 1].to === i) {
        const open = closes.pop();
        evVal[open.at] = count2;
        evType[count2] = EV_CLOSE;
        count2 += 1;
      }
      if (i === we) break;
      while (next < inside.length && inside[next][0] === i) {
        closes.push({ to: inside[next][1], at: count2 });
        evType[count2] = inside[next][2] ? EV_OPEN_FREE : EV_OPEN;
        count2 += 1;
        next += 1;
      }
      evType[count2] = EV_CHAR;
      evVal[count2] = letters.charCodeAt(i);
      count2 += 1;
    }
    for (const term of candidates) {
      // Read as written: a spaced reading has it; a word only a joined reading forms is added here.
      if ((term.whole ? word === term.needle : word.startsWith(term.needle)) || (term.prefix && word.startsWith(term.needle))) {
        if (joinedAt && joinedWord(index)) {
          // (Its start is enough: a term sits at the start of a word.)
          const start = word.length > WORD_CAP ? word.slice(0, WORD_CAP) : word;
          if (term.single) lines.add(start);
          if (term.part && !formed.has(index)) formed.set(index, start);
        }
        continue;
      }
      if (!term.chars.every((ch) => present.has(ch))) continue;
      const result = wordForms(evType, evVal, count2, term);
      const hit = result.whole || (result.prefix && term.prefix);
      if (!hit) continue;
      // A word that only starts with the term reads as the term plus a letter, so no whole-word term
      // with the same letters (`kreft` in `kreftx`) is read in it.
      const read = result.whole ? term.needle : `${term.needle}q`;
      if (term.single) lines.add(read);
      if (term.part && !formed.has(index)) formed.set(index, read);
    }
  };
  for (let i = 0; i <= n; i += 1) {
    budgetTick();
    if (i < n) covered += bridged[i];
    const separator = i === n || (letters[i] === ' ' && covered === 0);
    if (separator) {
      if (wordStart >= 0) words.push([wordStart, i]);
      wordStart = -1;
    } else if (wordStart < 0) {
      wordStart = i;
    }
  }
  if (!joinedAt) {
    for (let w = 0; w < words.length; w += 1) searchWord(w);
  } else {
    // A word a block boundary runs through, and the words next to it (they complete a longer term
    // with it: `høy</p><p>t blod<i>x</i>trykk`). The rest was searched spaced.
    let lastJoined = -Infinity;
    let nextJoined = -1;
    const findNext = (from) => {
      for (let w = from; w < words.length; w += 1) if (joinedWord(w)) return w;
      return Infinity;
    };
    nextJoined = findNext(0);
    for (let w = 0; w < words.length; w += 1) {
      budgetTick();
      if (w === nextJoined) {
        lastJoined = w;
        nextJoined = findNext(w + 1);
      }
      if (w - lastJoined <= 4 || nextJoined - w <= 4) searchWord(w);
    }
  }
  // A word of a longer term, read with its neighbours (each as formed, when the search formed it).
  for (const index of formed.keys()) {
    budgetTick(9);
    const around = [];
    for (let w = Math.max(0, index - 4); w <= Math.min(words.length - 1, index + 4); w += 1) {
      const [ws, we] = words[w];
      // A long word keeps its start (a term starts a word); one before the term can only be a whole
      // word of it, which a long word never is.
      around.push(formed.get(w) ?? (we - ws <= WORD_CAP ? letters.slice(ws, we) : w < index ? 'q' : letters.slice(ws, ws + WORD_CAP)));
    }
    lines.add(around.join(' '));
  }
}

/** Lines naming each one-word term some word of the mail turns into when some of its elements are dropped. */
function elementSplitTerms(streams) {
  const lines = new Set();
  for (const stream of streams) {
    searchWords(stream, false, lines);
    if (stream.kind.includes(PIECE_KIND.gap)) searchWords(stream, true, lines);
    // A stream with a narrow space (see narrowJoined) is searched again with every narrow space taken out.
    if (!stream.text.some((piece) => NARROW_SPACE.test(piece))) continue;
    const joined = { ...stream, letters: stream.text.map((piece, p) => (stream.kind[p] === PIECE_KIND.gap ? ' ' : matcherLetters(piece.replace(NARROW_SPACES, '')))) };
    searchWords(joined, false, lines);
    if (stream.kind.includes(PIECE_KIND.gap)) searchWords(joined, true, lines);
  }
  return [...lines];
}

function claimSurface({ html = '', text = '', subject = '', extra = '' } = {}, scanned = scanMarkup(clean(html))) {
  const streams = claimStreams(scanned);
  // The subject, every reading of the body (a browser and Outlook, each with hidden elements shown
  // and dropped, images on and off, block tags spaced and joined, with and without the squeeze),
  // each term a word turns into when only some of its elements are dropped, the other text a
  // client paints on its own (alt, title, form text, CSS content), the plain-text part and the
  // footer fields. Each sentence is read once, however many readings hold it.
  const across = new Set();
  const onLines = boundaryReader(across);
  const texts = [clean(subject), ...claimReadings(scanned, streams, onLines), ...elementSplitTerms(streams)];
  for (const seg of scanned.segments || []) {
    const extraText = segmentText(seg);
    if (extraText) texts.push(extraText);
  }
  // The plain-text part wraps its lines: a term across a line break is read in a boundary line.
  const textLines = clean(text).split(/\r?\n|\r/);
  if (textLines.length > 1) onLines(textLines.length, textLines.map(() => true), (k) => textLines[k], 'spaced');
  texts.push(clean(text), ...across, clean(extra));
  const unique = uniqueSentences(texts);
  return {
    text: unique.text,
    overflow: unique.overflow,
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

/**
 * Whether the matcher reads a found term as a whole word ("kols" must not hit "kolsås") or as a word
 * start (inflections count): asked of the matcher itself, so the exact prefilter below agrees with it.
 */
const wholeWordTerms = new Map();
function hitKey(hit) {
  return `${hit.kind}|${hit.id}|${hit.term}`;
}
function termIsWholeWord(hit, needle) {
  const key = hitKey(hit);
  let whole = wholeWordTerms.get(key);
  if (whole === undefined) {
    whole = !findRegulatedTerms(`${needle}zq`, { healthContext: true }).some((other) => hitKey(other) === key);
    wholeWordTerms.set(key, whole);
  }
  return whole;
}

/** Most sentences one check reads in full (term search and authorised-claim match). Past this the mail is refused. */
const FULL_CHECK_CAP = 2000;

function prepare(text) {
  // Combining marks written as such (a + U+0301) are taken out before NFKC, which would otherwise
  // compose them into an accented letter (melátonin): only the ring of a decomposed å stays. Then Cf
  // and Mn after NFKC: a leftover combining mark (i + U+0307) must not split a word. Precomposed
  // accented letters (é, ö) stay as they are written, so French and Nordic words keep their meaning.
  return foldConfusables(stripCombining(stripHidden(text))).replace(/[\p{Cf}\p{Mn}]/gu, '');
}

/** The combining marks of a text, except the ring above a / A (a decomposed å, Å). */
function stripCombining(value) {
  if (PRINTABLE_ASCII.test(value)) return value;
  return value.replace(/(?<![aA])\u030a|(?!\u030a)\p{Mn}/gu, '');
}

/**
 * Spaces narrower than a normal one (U+2000-U+200A, U+202F, U+205F, U+3000, U+180E), which NFKC makes
 * plain spaces. Between two letters a reader may see no gap at all (`mela&#8202;tonin`), so a line
 * that has one is also read with them taken out (narrowJoined), next to the reading with a space.
 */
const NARROW_SPACE = /[\u2000-\u200a\u202f\u205f\u3000\u180e]/;
const NARROW_SPACES = /[\u2000-\u200a\u202f\u205f\u3000\u180e]+/g;
const NARROW_BETWEEN = /(?<=[\p{L}\p{N}][\p{Cf}\p{Mn}]*)[\u2000-\u200a\u202f\u205f\u3000\u180e]+(?=[\p{Cf}\p{Mn}]*[\p{L}\p{N}])/gu;

/** The lines of a text that hold a narrow space between letters, each with those spaces removed (prepared), after a line break; or ''. */
function narrowJoined(text) {
  if (!NARROW_SPACE.test(text)) return '';
  const out = [];
  for (const line of text.split('\n')) {
    budgetTick(line.length);
    if (!NARROW_SPACE.test(line)) continue;
    const joined = line.replace(NARROW_BETWEEN, '');
    if (joined !== line) out.push(prepare(joined));
  }
  return out.length ? `\n${out.join('\n')}` : '';
}

/**
 * Hits that are not inside an exact authorised sentence: { claims, overflow }. The whole text is
 * scanned once for the terms it holds. Then each distinct sentence is read only while some found term
 * has not been reported yet, and only for those terms: a cheap word search first, then the exact
 * word-start test on the normalised sentence (the matcher's own rule), and only a sentence that
 * passes both is searched in full and compared with the authorised wording. A text full of hits stops
 * as soon as every term is reported. `overflow` is set when more than FULL_CHECK_CAP sentences would
 * be read in full (only authorised-looking sentences can keep a term open that long).
 */
function collectClaims(prepared, healthContext) {
  const found = findRegulatedTerms(prepared, { healthContext });
  if (!found.length) return { claims: [], overflow: false };
  const byKey = new Map();
  for (const hit of found) {
    const needle = normalizeClaimText(hit.term);
    if (!needle || byKey.has(hitKey(hit))) continue;
    byKey.set(hitKey(hit), { key: hitKey(hit), needle, probe: termIsWholeWord(hit, needle) ? ` ${needle} ` : ` ${needle}` });
  }
  let open = [...byKey.values()];
  const claims = [];
  const seen = new Set();
  let fullChecks = 0;
  for (const sentence of new Set(sentencesOf(prepared))) {
    budgetTick(sentence.length);
    if (!open.length) break;
    const lower = sentence.toLowerCase();
    if (!open.some(({ needle }) => holdsNeedle(lower, needle))) continue;
    const normal = ` ${normalizeClaimText(sentence)} `;
    if (!open.some(({ probe }) => normal.includes(probe))) continue;
    fullChecks += 1;
    if (fullChecks > FULL_CHECK_CAP) return { claims, overflow: true };
    const hits = findRegulatedTerms(sentence, { healthContext });
    if (!hits.length || matchAuthorisedClaim(sentence)) continue;
    for (const hit of hits) {
      const key = hitKey(hit);
      if (seen.has(key)) continue;
      seen.add(key);
      claims.push({ kind: hit.kind, term: hit.term, id: String(hit.id) });
    }
    open = open.filter(({ key }) => !seen.has(key));
  }
  return { claims, overflow: false };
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
  const { claims, overflow } = collectClaims(prepare(text) + narrowJoined(String(text ?? '')), healthContext);
  return { ok: claims.length === 0 && !overflow, terms: claims, ...(overflow ? { overflow: true } : {}) };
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
 *
 * Known limits, accepted: table rows drawn in another order than the markup (a <tfoot> written first,
 * caption-side:bottom, display:table-header-group) are read in markup order, and an invisible
 * sentence end (a tiny or white `.` between the words of a longer term) still ends the sentence.
 * Floats are read in markup order too.
 */
export function lintEmailClaims({ html = '', text = '', subject = '', kind, brand, sender, shop } = {}, site = {}, { budgetEnd, scan } = {}) {
  if (isTransactionalKind(kind)) return { ok: true, terms: [], checked: false };
  // The whole check runs under a CPU budget (by default CHECK_BUDGET_MS from now; the relay passes the
  // end of the budget it shares with its unsubscribe checks, and its own scan of the html). A mail
  // whose check runs past it is refused, never let through.
  try {
    return withCheckBudget(budgetEnd ?? performance.now() + CHECK_BUDGET_MS, () => lintChecked({ html, text, subject, kind, brand, sender, shop }, site, scan));
  } catch (error) {
    if (!(error instanceof CheckBudgetExceeded)) throw error;
    return { ok: false, terms: [], checked: true, reason: 'markup_unsupported', markup: 'too_complex' };
  }
}

function lintChecked({ html, text, subject, kind, brand, sender, shop }, site, scan) {
  const input = {
    html: typeof html === 'string' ? html : '',
    text: typeof text === 'string' ? text : '',
    subject: typeof subject === 'string' ? subject : '',
    extra: footerClaimText({ brand, sender, shop }),
  };
  // Markup whose rendering differs between mail clients in ways this check does not model is refused,
  // not read: an Outlook condition other than the plain ones, Word's <![if …]>, a bidi override
  // (<bdo>, unicode-bidi, bidi controls in the text), a ::first-letter / ::first-line rule that
  // hides or shrinks text and VML WordArt text (`<v:textpath string>`). `markup` names what to change.
  const scanned = scan ? scan() : scanMarkup(clean(input.html));
  const markup = scanned.unsupported[0]
    || ([input.subject, input.text, input.extra].some(hasBidiControl) ? 'bidi_control' : '')
    || ([input.subject, input.text, input.extra].some(hasDirectionMark) ? 'bidi_direction' : '');
  if (markup) return { ok: false, terms: [], checked: true, reason: 'markup_unsupported', markup };
  const surface = claimSurface(input, scanned);
  const healthContext = site?.regulatedClaims === true || !PRODUCT_KINDS.has(kindKey(kind));
  const result = surface.overflow ? { ok: false, terms: [], overflow: true } : checkCampaignClaims(surface.text, { regulatedClaims: healthContext });
  // Letters CSS can paint on its own (a quoted string in content, quotes, list-style, @counter-style,
  // text-overflow ...; a counter with a letter style; an @counter-style rule; an attr() that reads an
  // attribute with letters) are refused for every kind this check runs on: a client can paint them
  // as part of a word, and guessing which ones is not safe. Past the attr() cap the unread values are
  // refused too, and so is a mail with more distinct text than the check reads (claims_overflow).
  // `reason` tells the author what to change.
  const reason = surface.cssLetters ? 'css_text' : surface.contentOverflow ? 'css_attr_overflow' : result.overflow ? 'claims_overflow' : '';
  if (site?.regulatedClaims === true) return { ok: result.ok && !reason, terms: result.terms, checked: true, ...(reason ? { reason } : {}) };
  const terms = result.terms.filter((hit) => !treatTerms().has(normalizeClaimText(hit.term)));
  return { ok: terms.length === 0 && !reason, terms, checked: true, ...(reason ? { reason } : {}) };
}
