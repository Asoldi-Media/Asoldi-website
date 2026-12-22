// Draft checks for a generated post (lib/seo-ops/blog-qa.js). Invented businesses only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { acceptDraft, countPhrase, countWords, firstParagraph, h2Count, isRegulatedBrief, linkFindings } from '../lib/seo-ops/blog-qa.js';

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

test('an h2Count outside 2..3 is clamped, so a one-heading post still fails', async () => {
  for (const h2 of [0, 1]) {
    const result = await verdict({ h2 }, { h2Count: h2 });
    assert.equal(result.ok, false, `h2Count ${h2}`);
  }
  const asked = await verdict({ h2: 2 }, { h2Count: 0 });
  assert.equal(asked.ok, true, asked.reason);
});

test('only an attribute named href counts, and markup outside the allow-list is rejected', async () => {
  const disguised = await verdict({ tail: '<p><a data-href="/kontakt" href="https://example.invalid/">Les</a></p>' });
  assert.equal(disguised.reason, 'link');
  const titleAttr = await verdict({ tail: `<p><a title='se href="/kontakt"' href="https://example.invalid/">Les</a></p>` });
  assert.equal(titleAttr.reason, 'link');
  const image = await verdict({ tail: '<p><img src="https://example.invalid/pixel.png" alt="x"></p>' });
  assert.equal(image.reason, 'link');
  const click = await verdict({ tail: '<p><a href="/kontakt" onclick="location=\'https://example.invalid/\'">Les</a></p>' });
  assert.equal(click.reason, 'link');
});

test('disease and substance wording is caught after HTML entities are decoded', async () => {
  const disease = await verdict({ tail: '<p>Mange sliter med s&oslash;vnl&oslash;shet.</p>' });
  assert.equal(disease.ok, false);
  const numeric = await verdict({ tail: '<p>Mange sliter med s&#248;vnl&#248;shet.</p>' });
  assert.equal(numeric.ok, false);
  const substance = await verdict({ tail: '<p>Noen spør om mel&#97;tonin.</p>' });
  assert.equal(substance.reason, 'regulated-substance');
  const lead = await verdict(
    { keyword: 'årskontroll', lead: '&Aring;rskontroll er det dette innlegget handler om.' },
    { keyword: 'årskontroll' },
  );
  assert.equal(lead.ok, true, lead.reason);
});

test('a place in the genitive counts, and a regulated brief rejects any claims failure', async () => {
  const genitive = await verdict({ place: 'Solvik', placeTimes: 1, tail: '<p>Solviks.</p><p>Solviks.</p>' });
  assert.equal(genitive.reason, 'place');
  const statement = 'Vitamin C bidrar til sterk funksjon av immunsystemet.';
  const off = await verdict(
    { tail: `<p>${statement}</p>`, extract: async () => ({ claims: [{ text: statement }] }) },
    { industry: 'kosttilskudd', regulated: true },
  );
  assert.equal(off.ok, false);
  const exact = 'Vitamin C bidrar til normal funksjon av immunsystemet.';
  const unmet = await verdict(
    { tail: `<p>${exact}</p>`, extract: async () => ({ claims: [{ text: exact }] }) },
    { industry: 'kosttilskudd', regulated: true },
  );
  assert.equal(unmet.ok, false);
  const met = await verdict(
    { tail: `<p>${exact}</p>`, extract: async () => ({ claims: [{ text: exact }] }) },
    { industry: 'kosttilskudd', regulated: true, productFacts: { dailyDoseMg: 12 } },
  );
  assert.equal(met.ok, true, met.reason);
});

test('a claims check sees the decoded text, so inline markup is not an extractor error', async () => {
  const sentence = 'En godt justert sykkel gir en tryggere tur.';
  const result = await verdict({
    tail: '<p>En godt justert sykkel gir en <strong>tryggere</strong> tur.</p>',
    extract: async () => ({ claims: [{ text: sentence }] }),
  });
  assert.notEqual(result.reason, 'extractor-error');
  assert.equal(result.ok, true, result.reason);
});

test('a < that is not a tag leaves the following text in the checks', async () => {
  for (const tail of [
    '<p>Hold dekktrykket <3 bar. Noen spør om melatonin. Over >5 bar er for hardt.</p>',
    '<p>Hvis a < b sliter mange med søvnløshet, og c > d.</p>',
    '<p>Pil <- mange tar melatonin -> før de sover.</p>',
  ]) {
    const result = await verdict({ tail });
    assert.equal(result.ok, false, tail);
  }
  const seen = [];
  const visible = await verdict({
    tail: '<p>Trykk <3 bar. Denne setningen skal sees av kontrollen. Og >2.</p>',
    extract: async (text) => { seen.push(text); return { claims: [] }; },
  });
  assert.equal(visible.ok, true, visible.reason);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].includes('Denne setningen skal sees av kontrollen'), true);
});

test('a named entity the decoder leaves behind rejects the draft', async () => {
  for (const tail of [
    '<p>Noen spør om mel&ZeroWidthSpace;atonin.</p>',
    '<p>Noen spør om mel&it;atonin.</p>',
    '<p>Mange sliter med s&oslash;vnl&NoBreak;&oslash;shet.</p>',
  ]) {
    const result = await verdict({ tail });
    assert.equal(result.reason, 'entity', tail);
  }
});

test('condition-unmet and an unauthorised nutrient statement are refused on an ordinary brief', async () => {
  const exact = 'Vitamin C bidrar til normal funksjon av immunsystemet.';
  const unmet = await verdict(
    { tail: `<p>${exact}</p>`, extract: async () => ({ claims: [{ text: exact }] }) },
    { industry: 'bakeri' },
  );
  assert.equal(unmet.reason, 'condition-unmet');
  const loose = 'Vitamin C gjør kaken sunnere.';
  const named = await verdict(
    { tail: `<p>${loose}</p>`, extract: async () => ({ claims: [{ text: loose }] }) },
    { industry: 'bakeri' },
  );
  assert.equal(named.reason, 'unauthorised-claim');
  const ordinary = 'Behandlingen styrker immunforsvaret ditt.';
  const kept = await verdict(
    { tail: `<p>${ordinary}</p>`, extract: async () => ({ claims: [{ text: ordinary }] }) },
    { industry: 'bakeri' },
  );
  assert.equal(kept.ok, true, kept.reason);
});

test('approval asoldi+client or a claims policy rejects an unauthorised claim', async () => {
  const statement = 'Behandlingen styrker immunforsvaret ditt.';
  const extract = async () => ({ claims: [{ text: statement }] });
  const byApproval = await verdict(
    { tail: `<p>${statement}</p>`, extract },
    { industry: 'velvære og skjønnhet', approval: 'asoldi+client' },
  );
  assert.equal(byApproval.reason, 'unauthorised-claim');
  const byPolicy = await verdict(
    { tail: `<p>${statement}</p>`, extract },
    { industry: 'velvære og skjønnhet', claimsPolicy: { failClosed: true } },
  );
  assert.equal(byPolicy.reason, 'unauthorised-claim');
});

test('only href on an anchor is allowed, and a title containing < is rejected', async () => {
  const ping = await verdict({ tail: '<p><a href="/kontakt" ping="https://tracker.example.invalid/hit">Kontakt</a></p>' });
  assert.equal(ping.reason, 'link');
  const cite = await verdict({ tail: '<blockquote cite="https://kilde.example.invalid/side"><p>Sitat</p></blockquote>' });
  assert.equal(cite.reason, 'link');
  const titled = await verdict({ tail: '<p><a href="/kontakt" title="Les mer">Kontakt</a></p>' });
  assert.equal(titled.reason, 'link');
  const markup = await verdict({ title: 'sykkelverksted <a href="https://other.example.invalid/her">her</a>' });
  assert.equal(markup.reason, 'title');
});

test('a soft hyphen does not hide a repeated keyword', async () => {
  const result = await verdict({ tail: '<p>sykkel&shy;verksted, sykkel&shy;verksted, sykkel&shy;verksted.</p>' });
  assert.equal(result.reason, 'keyword-count');
});

test('inline tags and comments do not hide a blocked word', async () => {
  const cases = [
    ['<p>Noen spør om melatonin.</p>', '<p>Noen spør om mel<em>a</em>tonin.</p>'],
    ['<p>Mange sliter med søvnløshet.</p>', '<p>Mange sliter med s<strong>øvnløshet</strong>.</p>'],
    ['<p>Noen spør om melatonin.</p>', '<p>Noen spør om mel<!-- -->atonin.</p>'],
    ['<p>Noen spør om melatonin.</p>', '<p>Noen spør om mel<?x?>atonin.</p>'],
  ];
  for (const [plainTail, splitTail] of cases) {
    const plainResult = await verdict({ tail: plainTail });
    const split = await verdict({ tail: splitTail });
    assert.equal(plainResult.ok, false, plainTail);
    assert.equal(split.reason, plainResult.reason, splitTail);
  }
  assert.equal(linkFindings('<p>mel<!-- -->atonin</p>').blocked, true);
  assert.equal(linkFindings('<p>mel<?x?>atonin</p>').blocked, true);
  assert.equal(linkFindings('<p>Trykk <3</p>').blocked, false);
  const note = await verdict({ tail: '<p>En merknad <!-- intern --> her.</p>' });
  assert.equal(note.reason, 'link');
});

test('an ampersand left in front of a name or a hash is rejected', async () => {
  const legacy = await verdict({ tail: '<p>Mange sliter med s&oslashvnl&oslashshet.</p>' });
  assert.equal(legacy.reason, 'entity');
  assert.match(legacy.detail, /&oslashvnl/);
  const hash = await verdict({ tail: '<p>Noen spør om mel&#atonin.</p>' });
  assert.equal(hash.reason, 'entity');
  assert.match(hash.detail, /&#atonin/);
  const named = await verdict({ tail: '<p>Noen spør om mel&it;atonin.</p>' });
  assert.equal(named.reason, 'entity');
  assert.equal(named.detail, '&it;');
});

test('a known entity is accepted and an unterminated one is still rejected', async () => {
  for (const tail of [
    '<p>Verkstedet heter B&amp;B og holder åpent.</p>',
    '<p>Skiltet sier AT&amp;T ved døren.</p>',
    '<p>Spørsmålet er et Q&amp;A for kundene.</p>',
    '<p>Skriv &lt; og &gt; og &quot;sitat&quot; og &#39;apostrof&#39; og et&nbsp;mellomrom.</p>',
    '<p>Kode &#48; og &#x41; står i teksten.</p>',
  ]) {
    const result = await verdict({ tail });
    assert.equal(result.ok, true, `${tail} ${result.reason} ${result.detail}`);
  }
  const open = await verdict({ tail: '<p>Verkstedet heter B&amp og holder åpent.</p>' });
  assert.equal(open.reason, 'entity');
  assert.match(open.detail, /&amp/);
});

test('an invisible reference is refused and a common one is kept', async () => {
  for (const entity of ['&it;', '&ZeroWidthSpace;', '&#8203;', '&#x2062;']) {
    const result = await verdict({ tail: `<p>Noen spør om mel${entity}atonin.</p>` });
    assert.equal(result.reason, 'entity', entity);
    assert.equal(result.detail, entity);
  }
  for (const tail of [
    '<p>Verkstedet heter B&amp;B og holder åpent.</p>',
    '<p>Ett&nbsp;mellomrom holder setningen sammen.</p>',
    '<p>Bokstaven &oslash; står i navnet.</p>',
    '<p>Bokstaven &#248; står i navnet.</p>',
  ]) {
    const result = await verdict({ tail });
    assert.equal(result.ok, true, `${tail} ${result.reason} ${result.detail}`);
  }
});

test('a stray or broken end tag does not hide a blocked word', async () => {
  const hidden = [
    'mel</>atonin',
    'mel</ x>atonin',
    'mel</1>atonin',
    'søv</>nløshet',
    'mel</div>atonin',
    'mel</x>atonin',
    'mel</u>atonin',
    'mel</h2>atonin',
    'mel</li>atonin',
    'mel</blockquote>atonin',
    'mel</ul>atonin',
  ];
  for (const word of hidden) {
    const result = await verdict({ tail: `<p>${word}</p>` });
    assert.equal(result.ok, false, word);
  }
  assert.equal(linkFindings('<p>mel</>atonin</p>').blocked, true);
  assert.equal(linkFindings('<p>mel</ x>atonin</p>').blocked, true);
  assert.equal(linkFindings('<p>mel</1>atonin</p>').blocked, true);
  assert.equal(linkFindings('<p>søv</>nløshet</p>').blocked, true);
  assert.equal(linkFindings('<p>mel</div>atonin</p>').blocked, true);
  assert.equal(linkFindings('<p>mel</x>atonin</p>').blocked, true);
  assert.equal(linkFindings('<p>mel</u>atonin</p>').blocked, true);
  assert.equal(linkFindings('<p>mel</h2>atonin</p>').blocked, false);
  assert.equal(linkFindings('<p>mel</li>atonin</p>').blocked, false);
  assert.equal(linkFindings('<p>mel</blockquote>atonin</p>').blocked, false);
  assert.equal(linkFindings('<p>mel</ul>atonin</p>').blocked, false);
  const nested = await verdict({
    tail: '<blockquote><p>En <strong>godt</strong> justert <em>sykkel</em> står klar.</p><ul><li>Dekk</li><li><a href="/kontakt">Bremser</a></li></ul></blockquote>',
  });
  assert.equal(nested.ok, true, nested.reason);
});

test('an href must be a site path or an http(s) url', async () => {
  const script = await verdict({ hrefs: ['javascript:alert(1)'] }, { allowLinks: ['javascript:alert(1)'] });
  assert.equal(script.reason, 'link');
  const mail = await verdict({ hrefs: ['mailto:post@example.invalid'] }, { allowLinks: ['mailto:post@example.invalid'] });
  assert.equal(mail.reason, 'link');
  const path = await verdict({ hrefs: ['/kontakt'] });
  assert.equal(path.ok, true, path.reason);
  const https = await verdict(
    { hrefs: ['https://partner.example.invalid/side'] },
    { allowLinks: ['https://partner.example.invalid/side'] },
  );
  assert.equal(https.ok, true, https.reason);
});

test('invisible and control characters in the title or the text are refused', async () => {
  for (const ch of ['\u200B', '\uFEFF', '\u202E', '\u2028', '\uFFFD']) {
    const inTitle = await verdict({ title: `sykkelverksted for hverdagen${ch}` });
    assert.equal(inTitle.reason, 'control', `title U+${ch.codePointAt(0).toString(16)}`);
    const inText = await verdict({ tail: `<p>Vanlig${ch}tekst.</p>` });
    assert.equal(inText.reason, 'control', `text U+${ch.codePointAt(0).toString(16)}`);
  }
  const spaced = await verdict({ tail: '<p>Linje en.\nLinje\tto.\rSlutt.</p>' });
  assert.equal(spaced.ok, true, spaced.reason);
});

test('an entity that decodes to the replacement character is refused', async () => {
  for (const entity of ['&#0;', '&#9999999;', '&#x110000;']) {
    const result = await verdict({ tail: `<p>Kode ${entity} i teksten.</p>` });
    assert.equal(result.reason, 'entity', entity);
    assert.equal(result.detail, entity);
  }
});

test('a very long draft is refused quickly, and an unclosed paragraph is read quickly', async () => {
  const huge = '<p>'.repeat(100000);
  assert.equal(huge.length, 300000);
  const start = Date.now();
  const result = await acceptDraft(
    { title: 'sykkelverksted for hverdagen', html: huge },
    { brief: brief(), extract: cleanExtract },
  );
  assert.equal(result.reason, 'too_long');
  assert.ok(Date.now() - start < 200, String(Date.now() - start));
  const under = '<p>'.repeat(30000);
  assert.ok(under.length <= 100000);
  const startRead = Date.now();
  assert.equal(firstParagraph(under).includes('<p>'), false);
  assert.ok(Date.now() - startRead < 200, String(Date.now() - startRead));
});

test('a v2 brief wrapper is regulated the same way as a flat brief', () => {
  assert.equal(isRegulatedBrief({ version: 2, brief: { industry: 'klinikk' } }), true);
  assert.equal(isRegulatedBrief({ version: 2, brief: { industry: 'verksted', regulated: true } }), true);
  assert.equal(isRegulatedBrief({ version: 2, brief: { industry: 'bakeri' }, approval: 'asoldi+client' }), true);
  assert.equal(isRegulatedBrief({ version: 2, brief: { industry: 'bakeri' }, claimsPolicy: { failClosed: true } }), true);
  assert.equal(isRegulatedBrief({ version: 2, brief: { industry: 'bakeri' } }), false);
  assert.equal(isRegulatedBrief({ industry: 'klinikk' }), true);
  assert.equal(isRegulatedBrief({ industry: 'verksted' }), false);
});

test('a null brief and a prototype-less html are refused without throwing', async () => {
  const extract = async () => ({ claims: [] });
  const draft = { title: 'sykkelverksted for hverdagen', html: '<p>sykkelverksted</p>' };
  const noBrief = await acceptDraft(draft, { brief: null, extract });
  assert.equal(noBrief.ok, false);
  const bare = await acceptDraft({ title: 'x', html: Object.create(null) }, { brief: { keyword: 'x' }, extract });
  assert.equal(bare.ok, false);
  const bareTitle = await acceptDraft({ title: Object.create(null), html: '<p>x</p>' }, { brief: { keyword: 'x' }, extract });
  assert.equal(bareTitle.ok, false);
  const bareKeyword = await acceptDraft(draft, { brief: { keyword: Object.create(null) }, extract });
  assert.equal(bareKeyword.ok, false);
  assert.doesNotThrow(() => isRegulatedBrief(null));
});

test('a huge keyword or place list is refused or capped without throwing', async () => {
  const extract = async () => ({ claims: [] });
  const d = draft();
  for (const keyword of ['a '.repeat(25000), 'k'.repeat(5 * 1024 * 1024)]) {
    const start = Date.now();
    const out = await acceptDraft(d, { brief: brief({ keyword }), extract });
    assert.equal(out.ok, false);
    assert.ok(Date.now() - start < 1000, String(Date.now() - start));
  }
  const places = Array.from({ length: 5000 }, (_, i) => `Sted${i}`);
  const start = Date.now();
  const out = await acceptDraft(d, { brief: brief({ places }), extract });
  assert.ok(Date.now() - start < 1000);
  assert.equal(typeof out.ok, 'boolean');
});

test('a keyword that cannot be matched is keyword-invalid', async () => {
  const extract = async () => ({ claims: [] });
  const out = await acceptDraft(draft(), { brief: brief({ keyword: 'a '.repeat(25000) }), extract });
  assert.equal(out.reason, 'keyword-invalid');
});

test('the keyword cap reads the trimmed keyword the same way the phrase count does', async () => {
  const keyword = 'a'.repeat(120);
  assert.equal(countPhrase(keyword, `${' '.repeat(10)}${keyword}`), 1);
  const padded = await acceptDraft(draft({ keyword }), { brief: brief({ keyword: `  ${keyword}  ` }), extract: async () => ({ claims: [] }) });
  assert.notEqual(padded.reason, 'keyword-invalid');
});

test('unreadable places and links never throw and are refused', async () => {
  const boom = () => { throw new Error('boom'); };
  const places = new Proxy([], { get(target, key) { if (key === 'length') boom(); return Reflect.get(target, key); } });
  const extract = async () => ({ claims: [] });
  const out = await acceptDraft(draft(), { brief: brief({ places }), extract });
  assert.equal(out.ok, false);
  const odd = await acceptDraft(draft(), { brief: brief({ places: [{ toString: boom }], allowLinks: [{ toString: boom }] }), extract });
  // An item that cannot be read is dropped: the draft is still judged on the rest of the brief.
  assert.equal(odd.ok, true, odd.reason);
  const noLinks = await acceptDraft(draft({ hrefs: ['/kontakt'] }), { brief: brief({ allowLinks: [{ toString: boom }], contactPath: '' }), extract });
  assert.equal(noLinks.ok, false);
  assert.equal(noLinks.reason, 'link');
  const contact = await acceptDraft(draft(), { brief: brief({ contactPath: { toString: boom } }), extract });
  assert.equal(contact.ok, true, contact.reason);
  const getter = brief();
  Object.defineProperty(getter, 'industry', { get: boom });
  const read = await acceptDraft(draft(), { brief: getter, extract });
  assert.equal(read.ok, false);
  assert.equal(read.reason, 'extractor-error');
  const regulatedGetter = brief();
  Object.defineProperty(regulatedGetter, 'regulated', { get: boom });
  const refused = await acceptDraft(draft(), { brief: regulatedGetter, extract });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'brief-invalid');
});

test('lists that claim a huge length are read up to a cap and finish fast', async () => {
  for (const field of ['allowLinks', 'networkLinks', 'places']) {
    const built = draft({ hrefs: ['/kontakt'] });
    const cpu = process.cpuUsage();
    const out = await acceptDraft(
      { title: built.title, html: built.html },
      { brief: brief({ [field]: new Array(5e7) }), extract: cleanExtract },
    );
    const used = (process.cpuUsage(cpu).user + process.cpuUsage(cpu).system) / 1000;
    assert.equal(out.ok, true, `${field}: ${out.reason}`);
    assert.ok(used < 1500, `${field} took ${used} ms CPU`);
  }
});
