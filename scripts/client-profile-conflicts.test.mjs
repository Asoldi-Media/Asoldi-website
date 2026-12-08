// Conflicts between sources of one profile field: phrasings from one call are one answer, and social links
// compare by account. Synthetic values only; no network, no files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateJson } from '../packages/suite/core/llm/json.js';
import { deliveryBriefSchema } from '../lib/delivery-brief/facts-contract.js';
import { buildProfile, profileMemoSize, profileValueHash, sameSocialAccount, socialAccount } from '../lib/delivery-brief/profile.js';

const schema = deliveryBriefSchema();
const profileSchema = { ...schema.$defs.profile, $defs: schema.$defs };
const PROMPT_HASH = 'abcdef1234567890';

function assertProfileValid(profile) {
  const check = validateJson(profile, profileSchema, { maxErrors: 8 });
  assert.equal(check.valid, true, JSON.stringify(check.errors));
}

/** One extracted fact. Its meetingId names the call and its purpose is the kind of call. */
function fact(path, value, { meetingId = 'call-sales-1', purpose = 'sales', confidence = 0.9 } = {}) {
  return {
    id: `${meetingId}:${path}:${value}`,
    type: 'fact',
    path,
    value,
    quote: value,
    speaker: 'Kunde',
    meetingId,
    purpose,
    startedAt: '2026-11-05T09:00:00.000Z',
    confidence,
    status: 'active',
    promptHash: PROMPT_HASH,
  };
}

function build({ items, facts = {}, bank = {} }) {
  return buildProfile({ items, facts, sources: { bank, promptHash: PROMPT_HASH } });
}

function questionFor(profile, path) {
  return profile.openQuestions.find((row) => row.path === path);
}

/** A conflict question holds at least two mutually different values. */
function assertDifferentValues(question) {
  const values = question.candidates.map((row) => row.value);
  assert.ok(new Set(values).size >= 2, `question lists one value: ${JSON.stringify(values)}`);
}

test('phrasings of one sales call are one answer on the free-text fields: no conflict, no question', () => {
  const cases = [
    { path: 'positioning.businessWhat', key: 'businessWhat', field: 'business.businessWhat', values: ['Vi driver med bilpleie', 'Vi vasker og polerer biler', 'Bilvask og polering for privatkunder'] },
    { path: 'positioning.audience', key: 'audience', field: 'business.audience', values: ['Folk i nabolaget', 'Småbarnsfamilier i bydelen', 'Pensjonister som vil ha hjelp med hagen'] },
    { path: 'positioning.toneOfVoice', key: 'toneOfVoice', field: 'business.tone', values: ['Rolig og vennlig', 'Varm og direkte', 'Humoristisk og lett'] },
    { path: 'website.goal.text', key: '', field: 'website.goal.text', values: ['Bestill time på nettet', 'Ring oss for en prat', 'Send oss en melding'] },
  ];
  for (const { path, key, field, values } of cases) {
    const items = values.map((value, index) => fact(path, value, { confidence: 0.9 - index / 10 }));
    const facts = key ? { positioning: { [key]: values[0] } } : {};
    const profile = build({ items, facts });
    assert.equal(profile.fieldStatus[field], 'filled', field);
    assert.equal(questionFor(profile, field), undefined, field);
    assertProfileValid(profile);
  }
});

test('a sales call and a booker call that disagree stay a conflict, and the question lists only values that differ', () => {
  const items = [
    fact('positioning.businessWhat', 'Vi driver med bilpleie', { confidence: 0.95 }),
    fact('positioning.businessWhat', 'Vi vasker og polerer biler', { confidence: 0.8 }),
    fact('positioning.businessWhat', 'Bilvask og polering for privatkunder', { confidence: 0.7 }),
    fact('positioning.businessWhat', 'Vi leier ut lunsjlokaler', { meetingId: 'call-booker-1', purpose: 'booker' }),
  ];
  const profile = build({ items, facts: { positioning: { businessWhat: 'Vi driver med bilpleie' } } });
  assert.equal(profile.fieldStatus['business.businessWhat'], 'conflict');
  const question = questionFor(profile, 'business.businessWhat');
  assert.equal(question.winner, 'sales');
  assert.equal(question.candidates[0].value, 'Vi driver med bilpleie');
  assert.deepEqual(question.candidates.map((row) => row.value), ['Vi driver med bilpleie', 'Vi vasker og polerer biler', 'Bilvask og polering for privatkunder', 'Vi leier ut lunsjlokaler']);
  assertDifferentValues(question);
  assertProfileValid(profile);
});

test('a call phrasing against the Kundedata value is a conflict, the Kundedata value wins and the call is listed once', () => {
  const items = [
    fact('positioning.businessWhat', 'Vi driver med bilpleie', { confidence: 0.95 }),
    fact('positioning.businessWhat', 'Vi vasker og polerer biler', { confidence: 0.8 }),
  ];
  const profile = build({
    items,
    facts: { positioning: { businessWhat: 'Vi driver med bilpleie' } },
    bank: { websiteCreatorQuestions: { businessWhat: 'Vi vasker biler' } },
  });
  assert.equal(profile.fieldStatus['business.businessWhat'], 'conflict');
  const question = questionFor(profile, 'business.businessWhat');
  assert.equal(question.winner, 'portal');
  assert.equal(question.candidates[0].kind, 'client');
  assert.equal(question.candidates[0].value, 'Vi vasker biler');
  assertDifferentValues(question);
  assert.deepEqual(question.candidates.map((row) => row.value), ['Vi vasker biler', 'Vi driver med bilpleie', 'Vi vasker og polerer biler']);
  assert.deepEqual(profile.business.businessWhat, { kundedata: 'business-what' });
  assertProfileValid(profile);
});

test('an enum and the company name from one call with two values still conflict: the rule is free text only', () => {
  const items = [
    fact('website.goal.category', 'visit', { confidence: 0.9 }),
    fact('website.goal.category', 'book', { confidence: 0.5 }),
    fact('identity.brandName', 'Fiktiv Frisør AS', { confidence: 0.9 }),
    fact('identity.brandName', 'Helt Annen Bedrift', { confidence: 0.5 }),
  ];
  const profile = build({ items, facts: { identity: { brandName: 'Fiktiv Frisør AS' } } });
  assert.equal(profile.fieldStatus['website.goal.category'], 'conflict');
  assert.equal(questionFor(profile, 'website.goal.category').candidates.length, 2);
  assert.equal(profile.fieldStatus['business.companyName'], 'conflict');
  assert.equal(questionFor(profile, 'business.companyName').candidates.length, 2);
});

test('two phrasings count as one call only with the same non-empty meetingId and the same purpose', () => {
  const otherPurpose = build({
    items: [
      fact('positioning.audience', 'Folk i nabolaget', { meetingId: 'call-1', purpose: 'sales' }),
      fact('positioning.audience', 'Pensjonister som vil ha hjelp med hagen', { meetingId: 'call-1', purpose: 'booker' }),
    ],
  });
  assert.equal(otherPurpose.fieldStatus['business.audience'], 'conflict');

  const noMeetingId = build({
    items: [
      fact('positioning.audience', 'Folk i nabolaget', { meetingId: '' }),
      fact('positioning.audience', 'Pensjonister som vil ha hjelp med hagen', { meetingId: '' }),
    ],
  });
  assert.equal(noMeetingId.fieldStatus['business.audience'], 'conflict');
});

test('one account written three ways in calls is one social value, not a conflict', () => {
  const items = [
    fact('socials.instagram', '@kari.frisor', { meetingId: 'call-sales-1', purpose: 'sales', confidence: 0.9 }),
    fact('socials.instagram', 'https://www.instagram.com/kari.frisor/', { meetingId: 'call-booker-1', purpose: 'booker' }),
    fact('socials.instagram', 'instagram.com/kari.frisor', { meetingId: 'call-demo-1', purpose: 'demo' }),
  ];
  const profile = build({ items, facts: { socials: { instagram: 'instagram.com/kari.frisor' } } });
  assert.equal(profile.fieldStatus['business.socials'], 'filled');
  assert.equal(questionFor(profile, 'business.socials'), undefined);
  assertProfileValid(profile);
});

test('a call handle for the Kundedata account is not a conflict, and the brief keeps the Kundedata value', () => {
  const profile = build({
    items: [fact('socials.instagram', '@kari.frisor', { meetingId: 'call-sales-1' })],
    facts: { socials: { instagram: '@kari.frisor' } },
    bank: { generalInfo: { instagramUrl: 'https://www.instagram.com/kari.frisor/' } },
  });
  assert.equal(profile.fieldStatus['business.socials'], 'filled');
  assert.equal(questionFor(profile, 'business.socials'), undefined);
  assert.equal(profile.setBy['business.socials'], 'client');
  assert.deepEqual(profile.business.socials, { kundedata: 'instagram' });
  assertProfileValid(profile);
});

test('a website goal from two calls that disagree lists only values that differ', () => {
  const items = [
    fact('website.goal.text', 'Bestill time på nettet', { confidence: 0.9 }),
    fact('website.goal.text', 'Ring oss for en prat', { confidence: 0.8 }),
    fact('website.goal.text', 'Send oss en melding', { confidence: 0.7 }),
    fact('website.goal.text', 'Kom innom butikken', { meetingId: 'call-booker-1', purpose: 'booker' }),
  ];
  const profile = build({ items });
  assert.equal(profile.fieldStatus['website.goal.text'], 'conflict');
  const question = questionFor(profile, 'website.goal.text');
  assert.equal(question.winner, 'sales');
  assert.deepEqual(question.candidates.map((row) => row.value), ['Bestill time på nettet', 'Ring oss for en prat', 'Send oss en melding', 'Kom innom butikken']);
  assertDifferentValues(question);
  assertProfileValid(profile);
});

test('two different accounts on one host conflict, and two different post links are not one account', () => {
  const accounts = build({
    items: [
      fact('socials.instagram', 'https://www.instagram.com/kari.frisor', { meetingId: 'call-sales-1' }),
      fact('socials.instagram', 'https://www.instagram.com/ola.ror', { meetingId: 'call-booker-1', purpose: 'booker' }),
    ],
  });
  assert.equal(accounts.fieldStatus['business.socials'], 'conflict');
  assert.equal(questionFor(accounts, 'business.socials').candidates.length, 2);

  const posts = build({
    items: [
      fact('socials.instagram', 'https://www.instagram.com/p/AAA111/', { meetingId: 'call-sales-1' }),
      fact('socials.instagram', 'https://www.instagram.com/p/BBB222/', { meetingId: 'call-booker-1', purpose: 'booker' }),
    ],
  });
  assert.equal(posts.fieldStatus['business.socials'], 'conflict');
});

test('a social link names an account by platform and handle', () => {
  assert.deepEqual(socialAccount('https://www.facebook.com/profile.php?id=100000000000001'), { platform: 'facebook.com', handle: '100000000000001' });
  assert.deepEqual(socialAccount('@kari.frisor'), { platform: '', handle: 'kari.frisor' });
  assert.deepEqual(socialAccount('https://www.instagram.com/p/AAA111/'), { platform: 'instagram.com', handle: '' });
  assert.deepEqual(socialAccount('https://l.facebook.com/l.php?u=https%3A%2F%2Fexample.test'), { platform: 'facebook.com', handle: '' });
});

test('the same account in other words is the same social value', () => {
  const same = [
    ['https://www.instagram.com/kari.frisor/?hl=nb', 'instagram.com/kari.frisor'],
    ['https://m.facebook.com/karifrisor', 'facebook.com/karifrisor'],
    ['https://web.facebook.com/karifrisor', 'https://nb-nb.facebook.com/karifrisor/'],
    ['https://business.facebook.com/karifrisor', 'https://m.facebook.com/karifrisor/'],
    ['https://www.linkedin.com/company/fiktiv-firma', 'linkedin.com/company/fiktiv-firma/'],
    ['https://www.tiktok.com/@kari.frisor', 'tiktok.com/@Kari.Frisor/'],
    ['https://www.youtube.com/@kari-frisor', 'youtube.com/@Kari-Frisor/'],
    ['https://www.youtube.com/c/kari-frisor', 'm.youtube.com/c/Kari-Frisor'],
    ['https://www.linkedin.com/in/kari-frisor', 'https://no.linkedin.com/in/kari-frisor/'],
    ['https://www.instagram.com/Kari.Frisor/', 'https://instagram.com/kari.frisor'],
    ['https://linktr.ee/kari.frisor', 'linktr.ee/kari.frisor/'],
    // The same text is the same value, even when it names no account.
    ['https://www.instagram.com/p/AAA111/', 'https://www.instagram.com/p/AAA111/'],
  ];
  for (const [a, b] of same) assert.equal(sameSocialAccount(a, b), true, `${a} ~ ${b}`);
  // A bare handle (with or without a label) takes the platform it is kept under.
  for (const bare of ['@kari.frisor', 'kari.frisor', 'Instagram: @kari.frisor', 'Kari.Frisor.']) {
    assert.equal(sameSocialAccount(bare, 'https://www.instagram.com/kari.frisor/', 'instagram.com', ''), true, bare);
  }
});

test('different accounts, other platforms, post and redirect links and empty values are not the same social value', () => {
  const different = [
    ['https://www.instagram.com/kari.frisor', 'https://www.instagram.com/ola.ror'],
    ['https://www.instagram.com/p/AAA111/', 'https://www.instagram.com/p/BBB222/'],
    ['https://www.facebook.com/share/p/AAA111/', 'https://www.facebook.com/share/p/BBB222/'],
    ['https://www.instagram.com/kari.frisor', 'https://www.facebook.com/kari.frisor'],
    ['https://www.instagram.com/explore/tags/kaffe/', 'https://www.instagram.com/kaffe/'],
    ['https://www.facebook.com/groups/123456', 'https://www.facebook.com/groups/654321'],
    ['https://l.facebook.com/l.php?u=https%3A%2F%2Fexample.test', 'https://lm.facebook.com/l.php?u=https%3A%2F%2Fexample.test%2F'],
    ['', 'https://www.instagram.com/kari.frisor'],
    ['vi har ikke instagram', 'vi har ikke facebook'],
  ];
  for (const [a, b] of different) assert.equal(sameSocialAccount(a, b), false, `${a} vs ${b}`);
});

test('a youtube bare handle is the @handle, a channel id keeps its case and other hosts keep path and query', () => {
  assert.equal(sameSocialAccount('kari-frisor', 'https://www.youtube.com/@kari-frisor', 'youtube.com', ''), true);
  assert.equal(sameSocialAccount('@kari', 'https://www.youtube.com/user/kari', 'youtube.com', ''), false);
  assert.equal(sameSocialAccount('Youtube: @kari-frisor', 'https://www.youtube.com/@kari-frisor'), true);
  assert.deepEqual(socialAccount('https://www.youtube.com/channel/UCfiktivAAA'), { platform: 'youtube.com', handle: 'channel/UCfiktivAAA' });
  assert.deepEqual(socialAccount('https://www.LinkedIn.com/in/Kari-Frisor/'), { platform: 'linkedin.com', handle: 'in/kari-frisor' });
  assert.equal(sameSocialAccount('https://Bit.ly/AbC?x=1', 'https://bit.ly/AbC?x=1'), true);
  assert.deepEqual(socialAccount('Facebook: kari.frisor'), { platform: 'facebook.com', handle: 'kari.frisor' });
});

test('a bare handle is the same as a link only on the platform it is kept under', () => {
  assert.equal(sameSocialAccount('https://www.instagram.com/kari.frisor/?hl=nb', 'kari.frisor', '', 'instagram.com'), true);
  assert.equal(sameSocialAccount('kari.frisor', 'https://www.instagram.com/kari.frisor', 'instagram.com', ''), true);
  assert.equal(sameSocialAccount('https://www.facebook.com/profile.php?id=100000000000001', '100000000000001', '', 'facebook.com'), true);
  assert.equal(sameSocialAccount('https://www.facebook.com/kari.frisor', 'kari.frisor', '', 'instagram.com'), false);
  assert.equal(sameSocialAccount('https://www.instagram.com/kari.frisor', 'kari.frisor'), false);
  assert.equal(sameSocialAccount('@kari.frisor', 'kari.frisor'), true);
  assert.equal(sameSocialAccount('@kari.frisor', '@ola.ror'), false);
});

// Finding 1: only the allow-listed forms name an account. Every other link names none, and no account is never the same as another.
const NO_ACCOUNT = [
  'https://no.linkedin.com/company',
  'https://www.linkedin.com/feed/update/urn:li:activity:1000000000000000001/',
  'https://www.linkedin.com/pulse/fiktiv-artikkel-kari-ror',
  'https://www.linkedin.com/jobs/view/1000000001',
  'https://www.facebook.com/pages/category/Hair-Salon/Fiktiv-Frisor-100000000000001/',
  'https://www.facebook.com/pages/Fiktiv-Kaffe',
  'https://www.facebook.com/sharer/sharer.php?u=https%3A%2F%2Fexample.test',
  'https://www.facebook.com/sharer.php?u=https%3A%2F%2Fexample.test',
  'https://www.facebook.com/media/set/?set=a.100000000000001',
  'https://www.facebook.com/photo.php?fbid=100000000000001',
  'https://www.facebook.com/profile.php',
  'https://www.instagram.com/explore/tags/kaffe/',
  'https://www.instagram.com/reel/AAA111/',
  'https://www.youtube.com/playlist?list=PLaaa111',
  'https://www.youtube.com/results?search_query=fiktiv',
  'https://www.youtube.com/watch?v=AAA111',
  'https://youtu.be/AAA111',
  'https://www.tiktok.com/tag/fiktiv',
  'https://www.tiktok.com/@kari.frisor/video/100000000000001',
  'https://fb.me/',
];

test('a link outside the allow-list names no account', () => {
  for (const link of NO_ACCOUNT) assert.equal(socialAccount(link).handle, '', link);
  for (const link of NO_ACCOUNT) assert.equal(sameSocialAccount(link, 'https://www.instagram.com/kari.frisor'), false, link);
});

test('different accounts that used to parse to one handle are not the same social value', () => {
  const different = [
    ['https://no.linkedin.com/company/fiktiv-a', 'https://no.linkedin.com/company/fiktiv-b'],
    ['https://www.facebook.com/people/Fiktiv-A/100000000000001/', 'https://www.facebook.com/people/Fiktiv-B/100000000000002/'],
    ['https://www.facebook.com/pages/Fiktiv-A/100000000000001', 'https://www.facebook.com/pages/Fiktiv-B/100000000000002'],
    ['https://www.facebook.com/pages/category/Hair-Salon/Fiktiv-A-100000000000001/', 'https://www.facebook.com/pages/category/Hair-Salon/Fiktiv-B-100000000000002/'],
    ['https://www.facebook.com/pg/fiktiv-a/', 'https://www.facebook.com/pg/fiktiv-b/'],
    ['https://www.facebook.com/sharer/sharer.php?u=a', 'https://www.facebook.com/sharer/sharer.php?u=b'],
    ['https://www.facebook.com/media/set/?set=a.1', 'https://www.facebook.com/media/set/?set=a.2'],
    ['https://www.linkedin.com/feed/update/urn:li:activity:1/', 'https://www.linkedin.com/feed/update/urn:li:activity:2/'],
    ['https://www.linkedin.com/pulse/fiktiv-a', 'https://www.linkedin.com/pulse/fiktiv-b'],
    ['https://www.youtube.com/playlist?list=PLa', 'https://www.youtube.com/playlist?list=PLb'],
    ['https://www.youtube.com/results?search_query=a', 'https://www.youtube.com/results?search_query=b'],
    ['https://www.tiktok.com/tag/a', 'https://www.tiktok.com/tag/b'],
    ['https://linktr.ee/kari.frisor', 'https://linktr.ee/ola.ror'],
    // The section is part of the account: the same slug in another section is another account.
    ['https://www.linkedin.com/in/kari-frisor', 'https://www.linkedin.com/company/kari-frisor'],
    ['https://no.linkedin.com/in/kari-frisor', 'https://www.linkedin.com/company/kari-frisor'],
    ['https://www.linkedin.com/company/kari-frisor', 'https://www.linkedin.com/showcase/kari-frisor'],
    ['https://www.linkedin.com/school/kari-frisor', 'https://www.linkedin.com/company/kari-frisor'],
    ['https://www.youtube.com/user/kari', 'https://www.youtube.com/@kari'],
    ['https://www.youtube.com/c/kari', 'https://www.youtube.com/@kari'],
    ['https://www.youtube.com/user/kari', 'https://www.youtube.com/c/kari'],
    ['https://www.youtube.com/channel/UCfiktivA1', 'https://www.youtube.com/@UCfiktivA1'],
    // A youtube channel id is case-sensitive.
    ['https://www.youtube.com/channel/UCfiktivAAA', 'https://www.youtube.com/channel/UCfiktivaaa'],
    // On other hosts the path keeps its case and the query stays.
    ['https://bit.ly/AbC', 'https://bit.ly/abc'],
    ['https://maps.example.test/place?cid=1', 'https://maps.example.test/place?cid=2'],
    // A label that names another platform is the platform of the handle.
    ['Facebook: kari.frisor', 'https://www.instagram.com/kari.frisor'],
  ];
  for (const [a, b] of different) {
    assert.equal(sameSocialAccount(a, b), false, `${a} vs ${b}`);
    assert.equal(sameSocialAccount(a, a), true, `${a} vs itself`);
  }
});

test('two meetings with different accounts on the shapes above give a conflict that lists both', () => {
  const shapes = [
    ['socials.linkedin', 'https://no.linkedin.com/company/fiktiv-a', 'https://no.linkedin.com/company/fiktiv-b'],
    ['socials.facebook', 'https://www.facebook.com/people/Fiktiv-A/100000000000001/', 'https://www.facebook.com/people/Fiktiv-B/100000000000002/'],
    ['socials.facebook', 'https://www.facebook.com/pages/category/Hair-Salon/Fiktiv-A-100000000000001/', 'https://www.facebook.com/pages/category/Hair-Salon/Fiktiv-B-100000000000002/'],
    ['socials.facebook', 'https://www.facebook.com/pg/fiktiv-a/', 'https://www.facebook.com/pg/fiktiv-b/'],
    ['socials.facebook', 'https://www.facebook.com/sharer/sharer.php?u=a', 'https://www.facebook.com/sharer/sharer.php?u=b'],
    ['socials.facebook', 'https://www.facebook.com/media/set/?set=a.1', 'https://www.facebook.com/media/set/?set=a.2'],
    ['socials.linkedin', 'https://www.linkedin.com/pulse/fiktiv-a', 'https://www.linkedin.com/pulse/fiktiv-b'],
    ['socials.youtube', 'https://www.youtube.com/playlist?list=PLa', 'https://www.youtube.com/playlist?list=PLb'],
    ['socials.youtube', 'https://www.youtube.com/results?search_query=a', 'https://www.youtube.com/results?search_query=b'],
    ['socials.tiktok', 'https://www.tiktok.com/tag/a', 'https://www.tiktok.com/tag/b'],
  ];
  for (const [path, a, b] of shapes) {
    const profile = build({ items: [fact(path, a), fact(path, b, { meetingId: 'call-booker-1', purpose: 'booker' })] });
    assert.equal(profile.fieldStatus['business.socials'], 'conflict', `${a} vs ${b}`);
    assert.equal(questionFor(profile, 'business.socials').candidates.length, 2, a);
  }
});

test('a call link against the Kundedata link on another account, or on none, is a conflict', () => {
  const cases = [
    ['https://www.facebook.com/people/Fiktiv-A/100000000000001/', 'https://www.facebook.com/people/Fiktiv-B/100000000000002/'],
    ['https://www.facebook.com/sharer/sharer.php?u=a', 'https://www.facebook.com/sharer/sharer.php?u=b'],
    ['https://www.facebook.com/pg/fiktiv-a/', 'https://www.facebook.com/pg/fiktiv-b/'],
  ];
  for (const [call, portal] of cases) {
    const profile = build({ items: [fact('socials.facebook', call)], bank: { generalInfo: { facebookUrl: portal } } });
    assert.equal(profile.fieldStatus['business.socials'], 'conflict', call);
    assert.equal(questionFor(profile, 'business.socials').winner, 'portal', call);
  }
});

test('the same account in other forms is one social value, also between two calls', () => {
  const same = [
    ['https://no.linkedin.com/company/fiktiv-firma', 'https://www.linkedin.com/company/fiktiv-firma/', 'socials.linkedin'],
    ['https://www.facebook.com/profile.php?id=100000000000001', 'https://www.facebook.com/people/Fiktiv-A/100000000000001/', 'socials.facebook'],
    ['https://www.facebook.com/people/Fiktiv-A/100000000000001/', 'https://www.facebook.com/p/Fiktiv-A-100000000000001/', 'socials.facebook'],
    ['https://www.facebook.com/p/Fiktiv-A-100000000000001/', 'https://www.facebook.com/p/Fiktiv-A-100000000000001/?locale=nb_NO', 'socials.facebook'],
    ['https://www.facebook.com/pages/Fiktiv-A/100000000000001', 'https://m.facebook.com/profile.php?id=100000000000001', 'socials.facebook'],
    ['https://m.facebook.com/karifrisor', 'https://web.facebook.com/karifrisor', 'socials.facebook'],
    ['https://business.facebook.com/karifrisor', 'https://www.facebook.com/KariFrisor/', 'socials.facebook'],
    ['https://fb.me/karifrisor', 'https://facebook.com/karifrisor', 'socials.facebook'],
    ['https://fb.com/karifrisor', 'https://www.facebook.com/karifrisor', 'socials.facebook'],
    ['https://www.facebook.com/pg/karifrisor/', 'https://www.facebook.com/karifrisor', 'socials.facebook'],
    ['https://www.instagram.com/kari.frisor', '@kari.frisor', 'socials.instagram'],
    ['https://www.instagram.com/kari.frisor', 'kari.frisor', 'socials.instagram'],
    ['Instagram: @kari.frisor', 'https://www.instagram.com/kari.frisor/', 'socials.instagram'],
  ];
  for (const [a, b, path] of same) {
    const facts = { socials: { [path.split('.')[1]]: a } };
    const profile = build({ items: [fact(path, a), fact(path, b, { meetingId: 'call-booker-1', purpose: 'booker' })], facts });
    assert.equal(profile.fieldStatus['business.socials'], 'filled', `${a} ~ ${b}`);
    assert.equal(questionFor(profile, 'business.socials'), undefined, `${a} ~ ${b}`);
    if (!/^[@\w. :]+$/.test(a) && !/^[@\w. :]+$/.test(b)) assert.equal(sameSocialAccount(a, b), true, `${a} ~ ${b}`);
  }
});

// Finding 2.
test('a conflict question always lists two different values and lists the portal value once', () => {
  const sales = build({
    items: [
      fact('positioning.businessWhat', 'Vi driver med bilpleie', { confidence: 0.95 }),
      fact('positioning.businessWhat', 'Vi leier ut lunsjlokaler', { confidence: 0.6 }),
      fact('positioning.businessWhat', 'Vi driver med bilpleie', { meetingId: 'call-booker-1', purpose: 'booker' }),
    ],
    facts: { positioning: { businessWhat: 'Vi driver med bilpleie' } },
  });
  assert.equal(sales.fieldStatus['business.businessWhat'], 'conflict');
  const question = questionFor(sales, 'business.businessWhat');
  // The booker call agrees with the sales call's best phrasing, but disagrees with its second phrasing: both calls are listed.
  assert.deepEqual(question.candidates.map((row) => row.value), ['Vi driver med bilpleie', 'Vi leier ut lunsjlokaler', 'Vi driver med bilpleie']);
  assert.deepEqual(question.candidates.map((row) => row.meetingId), ['call-sales-1', 'call-sales-1', 'call-booker-1']);
  assertDifferentValues(question);

  const portal = build({
    items: [
      fact('positioning.businessWhat', 'Vi vasker biler', { confidence: 0.95 }),
      fact('positioning.businessWhat', 'Vi leier ut lunsjlokaler', { confidence: 0.6 }),
    ],
    bank: { websiteCreatorQuestions: { businessWhat: 'Vi vasker biler' } },
  });
  assert.equal(portal.fieldStatus['business.businessWhat'], 'conflict');
  const portalQuestion = questionFor(portal, 'business.businessWhat');
  assert.equal(portalQuestion.winner, 'portal');
  assert.deepEqual(portalQuestion.candidates.map((row) => row.value), ['Vi vasker biler', 'Vi leier ut lunsjlokaler']);
  assertDifferentValues(portalQuestion);

  const goal = build({
    items: [
      fact('website.goal.text', 'Bestill time på nettet', { confidence: 0.9 }),
      fact('website.goal.text', 'Ring oss for en prat', { confidence: 0.6 }),
      fact('website.goal.text', 'Bestill time på nettet', { meetingId: 'call-booker-1', purpose: 'booker' }),
    ],
  });
  assert.equal(goal.fieldStatus['website.goal.text'], 'conflict');
  const goalQuestion = questionFor(goal, 'website.goal.text');
  assert.deepEqual(goalQuestion.candidates.map((row) => row.value), ['Bestill time på nettet', 'Ring oss for en prat', 'Bestill time på nettet']);
  assertDifferentValues(goalQuestion);
  for (const profile of [sales, portal, goal]) assertProfileValid(profile);
});

// Finding 3.
test('a rejected bare handle drops nothing on another platform', () => {
  const items = [
    fact('socials.facebook', 'https://www.facebook.com/kari.frisor'),
    fact('socials.facebook', 'https://www.facebook.com/ola.ror', { meetingId: 'call-booker-1', purpose: 'booker' }),
  ];
  assert.equal(build({ items }).fieldStatus['business.socials'], 'conflict');
  const rejected = buildProfile({
    items,
    facts: {},
    reviews: { profile: { 'business.socials': { status: 'rejected', value: 'kari.frisor' } } },
    sources: { bank: {}, promptHash: PROMPT_HASH },
  });
  assert.equal(rejected.fieldStatus['business.socials'], 'conflict');
  assert.equal(questionFor(rejected, 'business.socials').candidates.length, 2);
  // The bare handle itself is still dropped, by its wording.
  const bare = buildProfile({
    items: [fact('socials.instagram', '@kari.frisor'), fact('socials.instagram', 'https://www.instagram.com/ola.ror', { meetingId: 'call-booker-1', purpose: 'booker' })],
    facts: { socials: { instagram: 'https://www.instagram.com/ola.ror' } },
    reviews: { profile: { 'business.socials': { status: 'rejected', value: 'kari.frisor' } } },
    sources: { bank: {}, promptHash: PROMPT_HASH },
  });
  assert.equal(bare.fieldStatus['business.socials'], 'filled');
});

test('a bare handle against a link on another platform than its own group is a conflict', () => {
  const other = build({
    items: [
      fact('socials.instagram', '@kari.frisor'),
      fact('socials.instagram', 'https://www.facebook.com/kari.frisor', { meetingId: 'call-booker-1', purpose: 'booker' }),
    ],
  });
  assert.equal(other.fieldStatus['business.socials'], 'conflict');
  const same = build({
    items: [
      fact('socials.instagram', '@kari.frisor'),
      fact('socials.instagram', 'https://www.instagram.com/kari.frisor', { meetingId: 'call-booker-1', purpose: 'booker' }),
    ],
    facts: { socials: { instagram: '@kari.frisor' } },
  });
  assert.equal(same.fieldStatus['business.socials'], 'filled');
});

test('an admin value and a value-less confirm still close the field', () => {
  const items = [
    fact('website.goal.text', 'Bestill time på nettet', { confidence: 0.9 }),
    fact('website.goal.text', 'Kom innom butikken', { meetingId: 'call-booker-1', purpose: 'booker' }),
  ];
  const open = build({ items });
  assert.equal(open.fieldStatus['website.goal.text'], 'conflict');
  const run = (review) => buildProfile({ items, facts: {}, reviews: { profile: { 'website.goal.text': review } }, sources: { bank: {}, promptHash: PROMPT_HASH } });
  const admin = run({ status: 'accepted', value: 'Ring oss for en prat', by: 'owner-1' });
  assert.equal(admin.fieldStatus['website.goal.text'], 'filled');
  assert.equal(questionFor(admin, 'website.goal.text'), undefined);
  const confirmed = run({ status: 'accepted', by: 'owner-1', confirmedHash: profileValueHash('website.goal.text', 'Bestill time på nettet') });
  assert.equal(confirmed.fieldStatus['website.goal.text'], 'filled');
  assert.equal(questionFor(confirmed, 'website.goal.text'), undefined);
});

test('two calls on another section or another label are a conflict, the same section is one account', () => {
  const pairs = [
    ['socials.linkedin', 'https://www.linkedin.com/in/kari-frisor', 'https://no.linkedin.com/company/kari-frisor', 'conflict'],
    ['socials.linkedin', 'https://no.linkedin.com/in/kari-frisor', 'https://www.linkedin.com/company/kari-frisor', 'conflict'],
    ['socials.linkedin', 'https://www.linkedin.com/in/kari-frisor', 'https://no.linkedin.com/in/kari-frisor/', 'filled'],
    ['socials.youtube', 'https://www.youtube.com/user/kari', 'https://www.youtube.com/@kari', 'conflict'],
    ['socials.youtube', 'https://www.youtube.com/channel/UCfiktivA1', 'https://www.youtube.com/@UCfiktivA1', 'conflict'],
    ['socials.instagram', 'Facebook: kari.frisor', 'https://www.instagram.com/kari.frisor', 'conflict'],
    ['socials.instagram', 'Instagram: kari.frisor', 'https://www.instagram.com/kari.frisor', 'filled'],
    ['socials.instagram', 'https://bit.ly/AbC', 'https://bit.ly/abc', 'conflict'],
  ];
  for (const [path, a, b, status] of pairs) {
    const profile = build({ items: [fact(path, a), fact(path, b, { meetingId: 'call-booker-1', purpose: 'booker' })], facts: { socials: { [path.split('.')[1]]: a } } });
    assert.equal(profile.fieldStatus['business.socials'], status, `${a} vs ${b}`);
  }
});

test('a question never lists two phrasings of one call as the conflict while skipping the other call', () => {
  // The workshop's own second phrasing differs from its first. The sales phrasing says what the first one says, so it is no new value
  // for the list, but the sales call still disagrees with the second workshop phrasing and must show.
  const profile = build({
    items: [
      fact('positioning.businessWhat', 'Vi driver med bilpleie', { meetingId: 'call-w', purpose: 'workshop', confidence: 0.9 }),
      fact('positioning.businessWhat', 'lunsjlokaler utleie sentrum', { meetingId: 'call-w', purpose: 'workshop', confidence: 0.8 }),
      fact('positioning.businessWhat', 'Vi driver med bilpleie', { meetingId: 'call-s', purpose: 'sales' }),
    ],
    facts: { positioning: { businessWhat: 'Vi driver med bilpleie' } },
  });
  assert.equal(profile.fieldStatus['business.businessWhat'], 'conflict');
  const question = questionFor(profile, 'business.businessWhat');
  assert.equal(question.winner, 'workshop');
  assert.ok(question.candidates.some((row) => row.meetingId === 'call-s'), JSON.stringify(question.candidates));
  assert.ok(question.candidates.some((row) => row.value === 'lunsjlokaler utleie sentrum'));
});

test('a call handle with the same words as the Kundedata handle never replaces it: the conflict, a confirm and a reject all show the Kundedata value', () => {
  const items = [fact('socials.instagram', 'kari_frisor')];
  const facts = { socials: { instagram: 'kari_frisor' } };
  const bank = { generalInfo: { instagramUrl: 'kari.frisor' } };
  const run = (review) => buildProfile({
    items,
    facts,
    reviews: review ? { profile: { 'business.socials': review } } : {},
    sources: { bank, promptHash: PROMPT_HASH },
  });

  const conflict = run(null);
  assert.equal(conflict.fieldStatus['business.socials'], 'conflict');
  assert.equal(questionFor(conflict, 'business.socials').winner, 'portal');
  assert.deepEqual(conflict.business.socials, { kundedata: 'instagram' });

  const confirmed = run({ status: 'accepted', by: 'owner-1', confirmedHash: profileValueHash('business.socials', 'kari.frisor') });
  assert.equal(confirmed.fieldStatus['business.socials'], 'filled');
  assert.equal(questionFor(confirmed, 'business.socials'), undefined);
  assert.deepEqual(confirmed.business.socials, { kundedata: 'instagram' });

  const rejected = run({ status: 'rejected', value: 'kari_frisor' });
  assert.deepEqual(rejected.business.socials, { kundedata: 'instagram' });
  assertProfileValid(conflict);
  assertProfileValid(confirmed);
  assertProfileValid(rejected);

  // The same account in other words still keeps the Kundedata value.
  const same = buildProfile({
    items: [fact('socials.instagram', '@kari.frisor')],
    facts: { socials: { instagram: '@kari.frisor' } },
    sources: { bank, promptHash: PROMPT_HASH },
  });
  assert.equal(same.fieldStatus['business.socials'], 'filled');
  assert.equal(questionFor(same, 'business.socials'), undefined);
});

test('a link with a user name names no account, and a fragment is part of a link on another host', () => {
  const AT = String.fromCharCode(64); // the user-name separator, built so the file holds no address-shaped text
  assert.equal(socialAccount(`https://kari${AT}host.example`).handle, '');
  assert.equal(socialAccount(`https://kari:pw${AT}host.example/x`).handle, '');
  assert.equal(socialAccount(`https://kari${AT}instagram.com/kari.frisor`).handle, '');
  assert.equal(sameSocialAccount(`https://kari${AT}host.example`, `https://post${AT}host.example`), false);
  assert.equal(sameSocialAccount('https://twitter.test/#!/kari', 'https://twitter.test/#!/ola'), false);
  assert.equal(sameSocialAccount('https://twitter.test/#!/kari', 'twitter.test/#!/kari'), true);
});

test('the parse memo is empty after a profile is built, also after a throw', () => {
  build({ items: [fact('socials.instagram', 'https://www.instagram.com/kari.frisor'), fact('socials.instagram', '@ola.ror', { meetingId: 'call-booker-1', purpose: 'booker' })] });
  assert.equal(profileMemoSize(), 0);
  // The facts read throws only once the memo holds entries, so the finally (not an early exit) must clear it.
  let sizeAtThrow = 0;
  const facts = new Proxy({}, {
    get(target, prop) {
      if (typeof prop === 'string' && profileMemoSize() > 0) {
        sizeAtThrow = profileMemoSize();
        throw new Error('boom');
      }
      return target[prop];
    },
  });
  const throwing = [
    fact('socials.instagram', 'https://www.instagram.com/kari.frisor'),
    fact('socials.instagram', '@ola.ror', { meetingId: 'call-booker-1', purpose: 'booker' }),
  ];
  assert.throws(() => buildProfile({ items: throwing, facts }), /boom/);
  assert.ok(sizeAtThrow > 0, 'the build threw while the memo held entries');
  assert.equal(profileMemoSize(), 0);
  sameSocialAccount('https://www.instagram.com/kari.frisor', '@ola.ror');
  assert.equal(profileMemoSize(), 0);
});

// Tab pages of an account, short hosts and x.com / twitter.com: the same account in more forms, still read conservatively.
test('a tab page of an account is the same account as its main page', () => {
  const same = [
    ['https://www.instagram.com/kari.frisor/reels/', 'https://www.instagram.com/kari.frisor'],
    ['https://www.instagram.com/kari.frisor/tagged/', 'instagram.com/Kari.Frisor/'],
    ['https://www.instagram.com/kari.frisor/guides/', 'https://www.instagram.com/kari.frisor/guide/'],
    ['https://www.facebook.com/karifrisor/about', 'https://www.facebook.com/karifrisor'],
    ['https://www.facebook.com/karifrisor/photos/', 'https://m.facebook.com/KariFrisor/reviews'],
    ['https://www.facebook.com/karifrisor/followers', 'https://www.facebook.com/karifrisor/live/'],
    ['https://www.facebook.com/profile.php?id=100000000000001&sk=about', 'https://www.facebook.com/profile.php?id=100000000000001'],
    ['https://www.facebook.com/profile.php?id=100000000000001&sk=about', 'https://www.facebook.com/people/Fiktiv-A/100000000000001/'],
    ['https://www.facebook.com/pg/karifrisor/about/', 'https://www.facebook.com/karifrisor'],
    ['https://www.youtube.com/@kari-frisor/videos', 'https://www.youtube.com/@kari-frisor'],
    ['https://www.youtube.com/@kari-frisor/shorts', 'youtube.com/@Kari-Frisor/podcasts'],
    ['https://www.youtube.com/c/kari-frisor/featured', 'https://www.youtube.com/c/kari-frisor'],
    ['https://www.youtube.com/user/kari/playlists', 'https://www.youtube.com/user/kari/community'],
    ['https://www.youtube.com/channel/UCfiktivAAA/streams', 'https://www.youtube.com/channel/UCfiktivAAA'],
    ['https://www.linkedin.com/company/fiktiv-firma/about/', 'https://www.linkedin.com/company/fiktiv-firma'],
    ['https://www.linkedin.com/company/fiktiv-firma/posts/?feedView=all', 'https://no.linkedin.com/company/fiktiv-firma/jobs'],
    ['https://www.linkedin.com/school/fiktiv-skole/people/', 'https://www.linkedin.com/school/fiktiv-skole'],
    ['https://www.linkedin.com/showcase/fiktiv-linje/life', 'https://www.linkedin.com/showcase/fiktiv-linje/mycompany/'],
    ['https://www.linkedin.com/in/kari-frisor/details/experience/', 'https://www.linkedin.com/in/kari-frisor'],
    ['https://www.linkedin.com/in/kari-frisor/recent-activity/all/', 'https://no.linkedin.com/in/kari-frisor/details/skills'],
    ['https://instagr.am/kari.frisor', 'https://www.instagram.com/kari.frisor/'],
    ['https://instagr.am/kari.frisor/reels', 'instagram.com/kari.frisor'],
  ];
  for (const [a, b] of same) {
    assert.equal(sameSocialAccount(a, b), true, `${a} ~ ${b}`);
    assert.equal(sameSocialAccount(b, a), true, `${b} ~ ${a}`);
  }
  assert.deepEqual(socialAccount('https://www.youtube.com/@kari/videos'), socialAccount('https://www.youtube.com/@kari'));
  assert.deepEqual(socialAccount('https://www.youtube.com/channel/UCfiktivAAA/videos'), { platform: 'youtube.com', handle: 'channel/UCfiktivAAA' });
  assert.deepEqual(socialAccount('https://www.linkedin.com/company/fiktiv-firma/about'), { platform: 'linkedin.com', handle: 'company/fiktiv-firma' });
  assert.deepEqual(socialAccount('https://www.linkedin.com/in/Kari-Frisor/details/experience'), { platform: 'linkedin.com', handle: 'in/kari-frisor' });
  assert.deepEqual(socialAccount('https://instagr.am/kari.frisor'), { platform: 'instagram.com', handle: 'kari.frisor' });
});

test('a tab page keeps its section and its handle: another handle, another section and a post are not the same account', () => {
  const different = [
    ['https://www.instagram.com/kari.frisor/reels/', 'https://www.instagram.com/ola.ror/reels/'],
    ['https://www.instagram.com/kari.frisor/tagged/', 'https://www.instagram.com/ola.ror'],
    ['https://instagr.am/kari.frisor', 'https://instagr.am/ola.ror'],
    ['https://www.facebook.com/karifrisor/about', 'https://www.facebook.com/olaror/about'],
    ['https://www.facebook.com/karifrisor/photos', 'https://www.facebook.com/olaror'],
    ['https://www.facebook.com/profile.php?id=100000000000001&sk=about', 'https://www.facebook.com/profile.php?id=100000000000002&sk=about'],
    ['https://www.youtube.com/@kari/videos', 'https://www.youtube.com/@ola/videos'],
    ['https://www.youtube.com/@kari/videos', 'https://www.youtube.com/user/kari/videos'],
    ['https://www.youtube.com/c/kari/about', 'https://www.youtube.com/user/kari/about'],
    ['https://www.youtube.com/channel/UCfiktivAAA/videos', 'https://www.youtube.com/channel/UCfiktivaaa/videos'],
    ['https://www.linkedin.com/company/fiktiv-a/about', 'https://www.linkedin.com/company/fiktiv-b/about'],
    ['https://www.linkedin.com/company/kari-frisor/about', 'https://www.linkedin.com/in/kari-frisor'],
    ['https://www.linkedin.com/showcase/kari-frisor/posts', 'https://www.linkedin.com/company/kari-frisor/posts'],
    ['https://www.linkedin.com/in/kari-frisor/details/experience', 'https://www.linkedin.com/in/ola-ror/details/experience'],
    ['https://www.linkedin.com/in/kari-frisor/recent-activity/all', 'https://www.linkedin.com/company/kari-frisor'],
  ];
  for (const [a, b] of different) assert.equal(sameSocialAccount(a, b), false, `${a} vs ${b}`);
  // A post, a photo or any other second segment names no account, and no account is never the same as another.
  const posts = [
    'https://www.instagram.com/kari.frisor/p/AAA111/',
    'https://www.instagram.com/kari.frisor/reel/AAA111/',
    'https://www.instagram.com/kari.frisor/reels/AAA111/',
    'https://www.instagram.com/kari.frisor/followers/',
    'https://www.facebook.com/karifrisor/posts/100000000000001',
    'https://www.facebook.com/karifrisor/photos/a.1/2',
    'https://www.facebook.com/karifrisor/videos/100000000000001',
    'https://www.facebook.com/karifrisor/status/1',
    'https://www.facebook.com/karifrisor/settings',
    'https://www.facebook.com/photo.php?fbid=100000000000001',
    'https://www.facebook.com/profile.php?sk=about',
    'https://www.facebook.com/groups/123456/about',
    'https://www.facebook.com/events/about',
    'https://www.youtube.com/@kari/videos/AAA111',
    'https://www.youtube.com/@kari/store',
    'https://www.youtube.com/channel/UCfiktivAAA/search',
    'https://www.youtube.com/watch/videos',
    'https://www.linkedin.com/company/fiktiv-firma/posts/fiktiv-innlegg-100000000000001',
    'https://www.linkedin.com/company/fiktiv-firma/admin',
    'https://www.linkedin.com/in/kari-frisor/about',
    'https://www.linkedin.com/in/kari-frisor/overlay/photo',
    'https://www.linkedin.com/in/kari-frisor/details/a/b/c/d',
    'https://www.linkedin.com/posts/kari-frisor_fiktiv-innlegg-activity-1000000000000000001',
    'https://www.linkedin.com/feed/update/urn:li:activity:1000000000000000001/',
    'https://www.tiktok.com/@kari.frisor/video/100000000000001',
    'https://instagr.am/p/AAA111/',
  ];
  for (const link of posts) {
    assert.equal(socialAccount(link).handle, '', link);
    assert.equal(sameSocialAccount(link, 'https://www.instagram.com/kari.frisor'), false, link);
  }
  assert.equal(sameSocialAccount('https://www.instagram.com/p/AAA111/', 'https://instagr.am/p/BBB222/'), false);
});

test('x.com and twitter.com are one platform, an account page and its tabs are one account', () => {
  const same = [
    ['https://twitter.com/KariFrisor', 'https://x.com/karifrisor'],
    ['https://mobile.twitter.com/karifrisor/', 'https://www.x.com/KariFrisor'],
    ['https://www.twitter.com/karifrisor?lang=nb', 'https://x.com/karifrisor/'],
    ['https://x.com/karifrisor/with_replies', 'https://twitter.com/karifrisor'],
    ['https://x.com/karifrisor/media', 'https://mobile.twitter.com/KariFrisor/likes'],
    ['https://twitter.com/karifrisor/highlights', 'https://x.com/karifrisor/articles/'],
    ['twitter.com/karifrisor', 'x.com/karifrisor'],
    ['https://twitter.com/Kari_Frisor/with_replies', 'https://twitter.com/kari_frisor'],
  ];
  for (const [a, b] of same) assert.equal(sameSocialAccount(a, b), true, `${a} ~ ${b}`);
  assert.deepEqual(socialAccount('https://twitter.com/KariFrisor'), { platform: 'x.com', handle: 'karifrisor' });
  assert.deepEqual(socialAccount('https://mobile.twitter.com/karifrisor/media'), { platform: 'x.com', handle: 'karifrisor' });
  // A bare handle kept under socials.twitter or socials.x is the x.com account; under another platform it is not.
  assert.equal(sameSocialAccount('@KariFrisor', 'https://twitter.com/karifrisor', 'x.com', ''), true);
  assert.equal(sameSocialAccount('https://x.com/karifrisor/media', 'karifrisor', '', 'x.com'), true);
  assert.equal(sameSocialAccount('@karifrisor', 'https://x.com/karifrisor', 'instagram.com', ''), false);
  assert.equal(sameSocialAccount('@karifrisor', 'https://x.com/karifrisor'), false);
});

test('on x.com another handle, a post, a reserved word and another subdomain are not the same account', () => {
  const different = [
    ['https://twitter.com/karifrisor', 'https://x.com/olaror'],
    ['https://x.com/karifrisor/media', 'https://x.com/olaror/media'],
    ['https://x.com/karifrisor', 'https://www.instagram.com/karifrisor'],
    ['https://x.com/karifrisor/status/100000000000001', 'https://x.com/karifrisor'],
    ['https://twitter.com/karifrisor/status/100000000000001', 'https://x.com/olaror/status/100000000000002'],
  ];
  for (const [a, b] of different) assert.equal(sameSocialAccount(a, b), false, `${a} vs ${b}`);
  const none = [
    'https://x.com/karifrisor/status/100000000000001',
    'https://twitter.com/karifrisor/status/100000000000001/photo/1',
    'https://x.com/karifrisor/following',
    'https://x.com/karifrisor/status',
    'https://x.com/i/web/status/100000000000001',
    'https://x.com/i/flow/login',
    'https://x.com/home',
    'https://x.com/explore',
    'https://x.com/search?q=fiktiv',
    'https://twitter.com/intent/follow?screen_name=karifrisor',
    'https://twitter.com/share?url=https%3A%2F%2Fexample.test',
    'https://twitter.com/hashtag/fiktiv',
    'https://x.com/settings/account',
    'https://x.com/messages',
    'https://x.com/notifications',
    'https://x.com/login',
    'https://x.com/signup',
    'https://x.com/tos',
    'https://x.com/privacy',
    'https://x.com/compose/post',
    'https://x.com/status',
    'https://x.com/home/media',
    'https://x.com/status/media',
    'https://help.x.com/karifrisor',
    'https://developer.twitter.com/karifrisor',
    'https://x.com/',
  ];
  for (const link of none) {
    assert.equal(socialAccount(link).handle, '', link);
    assert.equal(sameSocialAccount(link, 'https://x.com/karifrisor'), false, link);
  }
  assert.equal(sameSocialAccount('https://x.com/status/media', 'https://x.com/home/media'), false);
  // Another host that only looks like x.com is another host.
  assert.equal(sameSocialAccount('https://twitter.test/karifrisor', 'https://x.com/karifrisor'), false);
  assert.equal(sameSocialAccount('https://max.com/karifrisor', 'https://x.com/karifrisor'), false);
});

test('two calls on the same account in tab and short-host forms are no conflict, another account or a post is', () => {
  const pairs = [
    ['socials.instagram', 'https://www.instagram.com/kari.frisor/reels/', 'https://instagr.am/kari.frisor', 'filled'],
    ['socials.instagram', 'https://www.instagram.com/kari.frisor/tagged/', 'https://www.instagram.com/ola.ror/tagged/', 'conflict'],
    ['socials.facebook', 'https://www.facebook.com/karifrisor/about', 'https://www.facebook.com/karifrisor/photos', 'filled'],
    ['socials.facebook', 'https://www.facebook.com/profile.php?id=100000000000001&sk=about', 'https://www.facebook.com/p/Fiktiv-A-100000000000001/', 'filled'],
    ['socials.facebook', 'https://www.facebook.com/karifrisor/posts/100000000000001', 'https://www.facebook.com/karifrisor/posts/100000000000002', 'conflict'],
    ['socials.youtube', 'https://www.youtube.com/@kari/videos', 'https://www.youtube.com/@kari/shorts', 'filled'],
    ['socials.youtube', 'https://www.youtube.com/@kari/videos', 'https://www.youtube.com/user/kari/videos', 'conflict'],
    ['socials.linkedin', 'https://www.linkedin.com/company/fiktiv-firma/about', 'https://no.linkedin.com/company/fiktiv-firma/posts', 'filled'],
    ['socials.linkedin', 'https://www.linkedin.com/in/kari-frisor/details/experience', 'https://no.linkedin.com/in/kari-frisor/', 'filled'],
    ['socials.linkedin', 'https://www.linkedin.com/company/fiktiv-a/about', 'https://www.linkedin.com/company/fiktiv-b/about', 'conflict'],
  ];
  for (const [path, a, b, status] of pairs) {
    const profile = build({ items: [fact(path, a), fact(path, b, { meetingId: 'call-booker-1', purpose: 'booker' })], facts: { socials: { [path.split('.')[1]]: a } } });
    assert.equal(profile.fieldStatus['business.socials'], status, `${a} vs ${b}`);
  }
});

test('a call link on a tab page against the Kundedata link is no conflict on the same account and a conflict on another', () => {
  const same = build({
    items: [fact('socials.facebook', 'https://www.facebook.com/karifrisor/about')],
    bank: { generalInfo: { facebookUrl: 'https://www.facebook.com/karifrisor' } },
  });
  assert.equal(same.fieldStatus['business.socials'], 'filled');
  assert.equal(questionFor(same, 'business.socials'), undefined);
  const other = build({
    items: [fact('socials.facebook', 'https://www.facebook.com/olaror/about')],
    bank: { generalInfo: { facebookUrl: 'https://www.facebook.com/karifrisor' } },
  });
  assert.equal(other.fieldStatus['business.socials'], 'conflict');
  assert.equal(questionFor(other, 'business.socials').winner, 'portal');
});

test('Meta Business Suite links and non-account roots with a tab word name no account', () => {
  const different = [
    ['https://business.facebook.com/latest/posts?asset_id=111', 'https://business.facebook.com/latest/posts?asset_id=222'],
    ['https://business.facebook.com/latest/posts?asset_id=111', 'https://business.facebook.com/latest/events?asset_id=111'],
    ['https://business.facebook.com/latest?asset_id=111', 'https://business.facebook.com/latest?asset_id=222'],
    ['https://www.facebook.com/me/about', 'https://www.facebook.com/me/photos'],
    ['https://www.instagram.com/web/reels', 'https://www.instagram.com/web/tagged'],
  ];
  for (const [a, b] of different) assert.equal(sameSocialAccount(a, b), false, `${a} vs ${b}`);
  for (const link of [
    'https://business.facebook.com/latest',
    'https://business.facebook.com/latest/posts?asset_id=111',
    'https://www.facebook.com/me/about',
    'https://www.facebook.com/me',
    'https://www.instagram.com/web/reels',
    'https://www.instagram.com/reels/tagged',
    'https://www.facebook.com/photos/about',
  ]) assert.equal(socialAccount(link).handle, '', link);
  assert.equal(sameSocialAccount('https://www.facebook.com/latestfrisor/about', 'https://www.facebook.com/latestfrisor'), true);
});

test('a tab page whose query carries a post names no account', () => {
  const none = [
    'https://www.youtube.com/@kari/community?lb=AAA111',
    'https://www.facebook.com/karifrisor/photos?fbid=100000000000001',
    'https://www.facebook.com/karifrisor/videos?v=100000000000001',
    'https://www.facebook.com/karifrisor/posts?story_fbid=100000000000001',
    'https://www.facebook.com/karifrisor/photos?set=a.100000000000001',
    'https://www.facebook.com/pg/karifrisor/photos?fbid=100000000000001',
    'https://www.linkedin.com/company/fiktiv-firma/posts?v=1',
    'https://www.instagram.com/kari.frisor/reels?v=1',
    'https://x.com/karifrisor/media?fbid=1',
  ];
  for (const link of none) {
    assert.equal(socialAccount(link).handle, '', link);
    assert.equal(sameSocialAccount(link, link.replace(/\?.*$/, '')), false, link);
  }
  assert.equal(sameSocialAccount('https://www.facebook.com/karifrisor/photos?fbid=1', 'https://www.facebook.com/karifrisor/photos?fbid=2'), false);
  // A query that is no post keeps the tab page on its account.
  assert.equal(sameSocialAccount('https://www.facebook.com/karifrisor/photos?locale=nb_NO', 'https://www.facebook.com/karifrisor'), true);
  assert.equal(sameSocialAccount('https://www.youtube.com/@kari/community?hl=nb', 'https://www.youtube.com/@kari'), true);
});

test('a Twitter or X label names x.com', () => {
  assert.deepEqual(socialAccount('Twitter: @KariFrisor'), { platform: 'x.com', handle: 'karifrisor' });
  assert.deepEqual(socialAccount('X: kari'), { platform: 'x.com', handle: 'kari' });
  assert.equal(sameSocialAccount('Twitter: @KariFrisor', 'https://x.com/karifrisor/media'), true);
  assert.equal(sameSocialAccount('X: kari', 'https://twitter.com/Kari'), true);
  assert.equal(sameSocialAccount('X: kari', 'https://twitter.com/ola'), false);
  assert.equal(sameSocialAccount('Twitter: kari', 'https://www.instagram.com/kari'), false);
  assert.equal(sameSocialAccount('Twitter: kari', 'kari', '', 'instagram.com'), false);
  assert.equal(sameSocialAccount('Twitter: kari', 'kari', '', 'x.com'), true);
});
