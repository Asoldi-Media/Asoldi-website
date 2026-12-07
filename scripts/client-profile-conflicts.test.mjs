// Conflicts between sources of one profile field: phrasings from one call are one answer, and social links
// compare by account. Synthetic values only; no network, no files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateJson } from '../packages/suite/core/llm/json.js';
import { deliveryBriefSchema } from '../lib/delivery-brief/facts-contract.js';
import { buildProfile, sameSocialAccount, socialAccount } from '../lib/delivery-brief/profile.js';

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

test('a sales call and a booker call that disagree stay a conflict, and the question lists each call once', () => {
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
  assert.deepEqual(question.candidates.map((row) => row.meetingId), ['call-sales-1', 'call-booker-1']);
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
  assert.equal(question.candidates.filter((row) => row.meetingId === 'call-sales-1').length, 1);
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

test('a website goal from two calls that disagree lists each call once', () => {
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
  assert.deepEqual(question.candidates.map((row) => row.meetingId), ['call-sales-1', 'call-booker-1']);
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
    ['@kari.frisor', 'https://www.instagram.com/kari.frisor/'],
    ['@kari.frisor', 'instagram.com/kari.frisor'],
    ['https://www.instagram.com/kari.frisor/?hl=nb', 'kari.frisor'],
    ['https://www.facebook.com/profile.php?id=100000000000001', '100000000000001'],
    ['https://m.facebook.com/karifrisor', 'facebook.com/karifrisor'],
    ['https://web.facebook.com/karifrisor', 'https://nb-nb.facebook.com/karifrisor/'],
    ['https://www.facebook.com/pages/Fiktiv-Kaffe/123456', 'https://facebook.com/fiktiv-kaffe'],
    ['https://www.linkedin.com/company/fiktiv-firma', 'linkedin.com/company/fiktiv-firma/'],
    ['https://www.tiktok.com/@kari.frisor', '@kari.frisor'],
    ['https://www.youtube.com/@kari-frisor', 'youtube.com/c/kari-frisor'],
    ['https://linktr.ee/kari.frisor', 'linktr.ee/kari.frisor/'],
    // The same text is the same value, even when it names no account.
    ['https://www.instagram.com/p/AAA111/', 'https://www.instagram.com/p/AAA111/'],
  ];
  for (const [a, b] of same) assert.equal(sameSocialAccount(a, b), true, `${a} ~ ${b}`);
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
