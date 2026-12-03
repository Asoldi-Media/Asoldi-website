// Draft checks for a generated post (lib/seo-ops/blog-qa.js). Invented businesses only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { acceptDraft, countPhrase, countWords, h2Count } from '../lib/seo-ops/blog-qa.js';

const cleanExtract = async () => ({ claims: [] });

function draft({
  keyword = 'sykkelverksted',
  title,
  lead,
  h2 = 3,
  words = 700,
  hrefs = [],
  place = '',
  placeTimes = 0,
  tail = '',
} = {}) {
  const titleText = title === undefined ? `${keyword} for hverdagen` : title;
  const leadText = lead === undefined ? `${keyword} er arbeidet dette innlegget handler om.` : lead;
  const skeleton = (filler) => {
    let html = `<p>${leadText}</p>`;
    for (let i = 0; i < h2; i += 1) {
      const extra = i === h2 - 1 && filler > 0 ? ` ${Array.from({ length: filler }, () => 'ord').join(' ')}` : '';
      html += `<h2>Del ${i + 1}</h2><p>Avsnitt${extra}</p>`;
    }
    if (h2 === 0 && filler > 0) html += `<p>${Array.from({ length: filler }, () => 'ord').join(' ')}</p>`;
    for (const href of hrefs) html += `<p><a href="${href}">Mer</a></p>`;
    for (let i = 0; i < placeTimes; i += 1) html += `<p>${place}.</p>`;
    html += tail;
    return html;
  };
  const base = countWords(skeleton(0));
  const html = skeleton(Math.max(0, words - base));
  return { title: titleText, html, words: countWords(html) };
}

const brief = (extra = {}) => ({
  keyword: 'sykkelverksted',
  h2Count: 3,
  places: ['Solvik'],
  allowLinks: ['/kontakt'],
  networkLinks: [],
  contactPath: '/kontakt',
  industry: 'verksted',
  ...extra,
});

async function verdict(spec, extraBrief) {
  const built = draft(spec);
  const result = await acceptDraft(
    { title: built.title, html: built.html },
    { brief: brief(extraBrief), extract: spec.extract || cleanExtract },
  );
  return { ...result, words: built.words };
}

test('a draft in range with the keyword, three h2s and an allowed link is accepted', async () => {
  const result = await verdict({ hrefs: ['/kontakt'] });
  assert.equal(result.words, 700);
  assert.equal(result.ok, true);
  assert.equal(result.post.keyword, 'sykkelverksted');
  assert.equal(h2Count(result.post.html), 3);
});

test('the keyword must be in the title and the first paragraph, and at most twice', async () => {
  const missingTitle = await verdict({ title: 'Hjul og bremser' });
  assert.deepEqual([missingTitle.ok, missingTitle.reason], [false, 'keyword-title']);
  const missingLead = await verdict({ lead: 'Her står det om verkstedarbeid uten nøkkelordet.' });
  assert.deepEqual([missingLead.ok, missingLead.reason], [false, 'keyword-lead']);
  const stuffed = await verdict({ tail: '<p>sykkelverksted en gang til.</p>' });
  assert.equal(stuffed.ok, false);
  assert.equal(stuffed.reason, 'keyword-count');
  assert.equal(countPhrase('Kjøkken på mål', 'kjøkken'), 1);
  assert.equal(countPhrase('kjøkkeninnredning', 'kjøkken'), 0);
});

test('under 600 or over 1300 words is rejected, and the two edges are kept', async () => {
  for (const words of [599, 1301]) {
    const result = await verdict({ words });
    assert.equal(result.words, words, String(words));
    assert.equal(result.reason, 'length', String(words));
  }
  for (const words of [600, 1300]) {
    const result = await verdict({ words });
    assert.equal(result.words, words);
    assert.equal(result.ok, true, String(words));
  }
});

test('the h2 count must match the brief, and two or three pass when the brief names none', async () => {
  const wrong = await verdict({ h2: 2 });
  assert.equal(wrong.reason, 'h2-count');
  const four = await verdict({ h2: 4 }, { h2Count: undefined });
  assert.equal(four.reason, 'h2-count');
  const two = await verdict({ h2: 2 }, { h2Count: undefined });
  assert.equal(two.ok, true);
  const three = await verdict({ h2: 3 }, { h2Count: undefined });
  assert.equal(three.ok, true);
});

test('a link outside the allow-list is rejected, and more than one network link is rejected', async () => {
  const outside = await verdict({ hrefs: ['https://other.example.invalid/side'] });
  assert.equal(outside.reason, 'link');
  const network = 'https://partner.example.invalid/solvik-sykkel';
  const one = await verdict({ hrefs: [network] }, { networkLinks: [network], allowLinks: ['/kontakt', network] });
  assert.equal(one.ok, true);
  const two = await verdict(
    { hrefs: [network, 'https://partner.example.invalid/annen'] },
    { networkLinks: [network, 'https://partner.example.invalid/annen'], allowLinks: [network, 'https://partner.example.invalid/annen'] },
  );
  assert.equal(two.reason, 'network-link');
});

test('a place name more than twice is rejected, including a name with æ ø å', async () => {
  const twice = await verdict({ place: 'Solvik', placeTimes: 2 });
  assert.equal(twice.ok, true);
  const thrice = await verdict({ place: 'Solvik', placeTimes: 3 });
  assert.equal(thrice.reason, 'place');
  const norwegian = await verdict(
    { keyword: 'kjøkkeninnredning', place: 'Ærøya', placeTimes: 3, h2: 3 },
    { keyword: 'kjøkkeninnredning', places: ['Ærøya'] },
  );
  assert.equal(norwegian.reason, 'place');
  assert.equal(norwegian.detail, 'Ærøya');
});

test('a claims-extractor error rejects the draft, and a blocked substance or disease wording does too', async () => {
  const missing = await acceptDraft(draft(), { brief: brief(), extract: undefined });
  assert.equal(missing.reason, 'extractor-error');
  const thrown = await verdict({ extract: async () => { throw new Error('down'); } });
  assert.equal(thrown.reason, 'extractor-error');
  const malformed = await verdict({ extract: async () => ({ nope: true }) });
  assert.equal(malformed.reason, 'extractor-error');
  const invented = await verdict({ extract: async () => ({ claims: [{ text: 'en setning som ikke står her' }] }) });
  assert.equal(invented.reason, 'extractor-error');
  const substance = await verdict({ tail: '<p>Noen spør om melatonin.</p>' });
  assert.equal(substance.reason, 'regulated-substance');
  const disease = await verdict({ tail: '<p>Teksten nevner demens uten grunn.</p>' }, { industry: 'bakeri' });
  assert.equal(disease.reason, 'disease-claim');
  const lead = 'sykkelverksted er arbeidet dette innlegget handler om.';
  const ordinary = await verdict({ extract: async () => ({ claims: [{ text: lead }] }) });
  assert.equal(ordinary.ok, true);
});

test('an empty draft is rejected', async () => {
  const result = await acceptDraft({ title: '  ', html: '' }, { brief: brief(), extract: cleanExtract });
  assert.equal(result.reason, 'empty');
});
