// 5-word shingles and a 128-value MinHash stored as plain numbers (lib/seo-ops/blog-similarity.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { MINHASH_VALUES, SHINGLE_SIZE, minhash, shingles, similarity, textOfPost, tokens } from '../lib/seo-ops/blog-similarity.js';

test('shingles are five words, and Norwegian letters stay inside the word', () => {
  assert.equal(SHINGLE_SIZE, 5);
  const grams = shingles('en to tre fire fem seks syv');
  assert.deepEqual(grams, ['en to tre fire fem', 'to tre fire fem seks', 'tre fire fem seks syv']);
  assert.deepEqual(shingles('en to tre fire fem en to tre fire fem'), [
    'en to tre fire fem',
    'to tre fire fem en',
    'tre fire fem en to',
    'fire fem en to tre',
    'fem en to tre fire',
    'en to tre fire fem #2',
  ]);
  assert.deepEqual(tokens('Blåbærsyltetøy og øl i Ærøya!'), ['blåbærsyltetøy', 'og', 'øl', 'i', 'ærøya']);
  assert.deepEqual(shingles('bare fire ord her'), []);
});

test('the signature has 128 values, is stable, and empty text matches only empty text', () => {
  assert.equal(MINHASH_VALUES, 128);
  const text = 'Solvik sykkel verksted reparerer hjul bremser kjede dekk og gir for folk som sykler hver uke gjennom vinteren og våren.';
  const left = minhash(text);
  const right = minhash(text);
  assert.equal(left.length, 128);
  assert.deepEqual(left, right);
  assert.ok(left.every((value) => Number.isInteger(value) && value >= 0));
  assert.equal(similarity(left, right), 1);
  const empty = minhash('for kort');
  assert.deepEqual(empty, Array.from({ length: 128 }, () => 0));
  assert.equal(similarity(empty, minhash('')), 1);
  assert.equal(similarity(empty, left), 0);
  const other = minhash('Nordhamn bakeri steker surdeig boller rundstykker formkake og vafler tidlig om morgenen for nabolaget.');
  assert.ok(similarity(left, other) < 1);
});

test('the post signature is taken from the title and the text of the body', () => {
  const post = { title: 'Sykkelverksted', html: '<p>Et <strong>verksted</strong> i Solvik.</p>' };
  assert.equal(textOfPost(post).includes('verksted'), true);
  assert.equal(textOfPost(post).includes('<strong>'), false);
  assert.deepEqual(minhash(textOfPost(post)), minhash('Sykkelverksted\nEt verksted i Solvik.'));
  const encoded = textOfPost({ title: 'S&oslash;vn', html: '<p>mel<em>a</em>tonin</p>' });
  assert.equal(encoded.includes('melatonin'), true);
  assert.equal(encoded.includes('Søvn'), true);
  assert.equal(encoded.includes('<em>'), false);
});
