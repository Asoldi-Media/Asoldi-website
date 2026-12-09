/**
 * Near-duplicate signature for a blog post: 5-word shingles, then a 128-value MinHash.
 * The signature is plain numbers so it can be stored on the post. Comparison is an
 * estimate of the Jaccard overlap of the shingle sets.
 */

import { decodeHtmlEntities } from '../email-claims.js';
import { stripTags } from './blog-qa.js';

export const SHINGLE_SIZE = 5;
export const MINHASH_VALUES = 128;
export const MINHASH_VERSION = 2;

const COEFF_A = new Uint32Array(MINHASH_VALUES);
const COEFF_B = new Uint32Array(MINHASH_VALUES);
(() => {
  let state = 0x9e3779b9;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
  for (let i = 0; i < MINHASH_VALUES; i += 1) {
    COEFF_A[i] = next() | 1;
    COEFF_B[i] = next();
  }
})();

/** Letters and digits, lowercased, so æ, ø and å stay inside a word. */
export function tokens(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
}

/**
 * Overlapping 5-word shingles. Fewer than 5 words is an empty list.
 * A later copy is `gram #2` so a set keeps every copy; the first stays the plain gram.
 * shortcut: occurrence marks, drop them if a weighted MinHash replaces set Jaccard.
 */
export function shingles(text) {
  const words = tokens(text);
  const out = [];
  const seen = new Map();
  for (let i = 0; i + SHINGLE_SIZE <= words.length; i += 1) {
    const gram = words.slice(i, i + SHINGLE_SIZE).join(' ');
    const n = (seen.get(gram) || 0) + 1;
    seen.set(gram, n);
    out.push(n === 1 ? gram : `${gram} #${n}`);
  }
  return out;
}

function hash32(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * 128 unsigned minimum hashes. A text with no shingle gets 128 zeros, which
 * similarity() treats as empty rather than as a real signature.
 * @returns {number[]}
 */
export function minhash(text) {
  const grams = shingles(text);
  if (!grams.length) return Array.from({ length: MINHASH_VALUES }, () => 0);
  const sig = Array.from({ length: MINHASH_VALUES }, () => 0xffffffff);
  for (const gram of grams) {
    const hashed = hash32(gram);
    for (let i = 0; i < MINHASH_VALUES; i += 1) {
      const value = (Math.imul(COEFF_A[i], hashed) + COEFF_B[i]) >>> 0;
      if (value < sig[i]) sig[i] = value;
    }
  }
  return sig;
}

function emptySignature(list) {
  return list.every((value) => value === 0);
}

/** Estimated Jaccard similarity, 0 to 1. An empty text matches only another empty text. */
export function similarity(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== MINHASH_VALUES || right.length !== MINHASH_VALUES) return 0;
  const leftEmpty = emptySignature(left);
  const rightEmpty = emptySignature(right);
  if (leftEmpty || rightEmpty) return leftEmpty && rightEmpty ? 1 : 0;
  let same = 0;
  for (let i = 0; i < MINHASH_VALUES; i += 1) if (left[i] === right[i]) same += 1;
  return same / MINHASH_VALUES;
}

/** Title plus the post body with tags removed and entities decoded, which is what the signature is built from. */
export function textOfPost(post = {}) {
  const title = decodeHtmlEntities(stripTags(post?.title));
  const body = decodeHtmlEntities(stripTags(post?.html || post?.body));
  return `${title}\n${body}`;
}
