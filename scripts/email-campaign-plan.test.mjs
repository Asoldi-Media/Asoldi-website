// Finish time inside Oslo sending hours, create refusals, chunking, and a round-robin
// tick that will not send the same recipient twice. No storage and no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'crypto';
import {
  chunkRecipients,
  checkCreate,
  estimateFinish,
  pickSendBatch,
  unsubscribeTokenFor,
  verifyUnsubscribeToken,
} from '../lib/email-campaign-plan.js';

const TZ = 'Europe/Oslo';

function osloHour(ms) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms));
  const hour = Number(parts.find((part) => part.type === 'hour')?.value || 0);
  return hour === 24 ? 0 : hour % 24;
}

function osloDay(ms) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

function recipients(prefix, count, state = 'pending') {
  return Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-${index}`,
    email: `${prefix}-${index}@example.invalid`,
    state,
  }));
}

function campaign(id, siteId, count, extra = {}) {
  return {
    id,
    siteId,
    status: 'running',
    mustFinishBy: '2026-12-31T16:00:00.000Z',
    recipients: recipients(id, count),
    ...extra,
  };
}

test('300 recipients at a share of 100 finish on the third sending day', () => {
  const now = Date.parse('2026-06-01T08:00:00.000Z');
  const estimate = estimateFinish({ pending: 300, dailyShare: 100, now });
  assert.equal(estimate.days, 3);
  assert.equal(osloDay(Date.parse(estimate.finishAt)), '2026-06-03');
  assert.equal(osloHour(Date.parse(estimate.finishAt)), 8);

  const one = estimateFinish({ pending: 1, dailyShare: 100, now });
  assert.equal(one.days, 1);
  assert.equal(one.finishAt, new Date(now).toISOString());

  const none = estimateFinish({ pending: 0, dailyShare: 100, now });
  assert.equal(none.days, 0);
  assert.equal(none.finishAt, new Date(now).toISOString());
});

test('a share of 0 has no finish time', () => {
  const estimate = estimateFinish({ pending: 40, dailyShare: 0, now: Date.parse('2026-06-01T08:00:00.000Z') });
  assert.equal(estimate.finishAt, null);
  assert.equal(estimate.days, null);
});

test('sending stays inside 08:00-20:00 Oslo across both clock changes', () => {
  const before = Date.parse('2026-01-15T06:30:00.000Z');
  const opens = estimateFinish({ pending: 10, dailyShare: 100, now: before });
  assert.equal(opens.days, 1);
  assert.equal(opens.finishAt, '2026-01-15T07:00:00.000Z');
  assert.equal(osloHour(Date.parse(opens.finishAt)), 8);

  const after = Date.parse('2026-01-15T19:30:00.000Z');
  const nextMorning = estimateFinish({ pending: 10, dailyShare: 100, now: after });
  assert.equal(nextMorning.finishAt, '2026-01-16T07:00:00.000Z');
  assert.equal(osloDay(Date.parse(nextMorning.finishAt)), '2026-01-16');

  const opensAt = estimateFinish({ pending: 1, dailyShare: 100, now: Date.parse('2026-01-15T07:00:00.000Z') });
  assert.equal(opensAt.finishAt, '2026-01-15T07:00:00.000Z');
  const closedAt = estimateFinish({ pending: 1, dailyShare: 100, now: Date.parse('2026-01-15T19:00:00.000Z') });
  assert.equal(closedAt.finishAt, '2026-01-16T07:00:00.000Z');

  const spring = estimateFinish({ pending: 250, dailyShare: 100, now: Date.parse('2026-03-28T09:00:00.000Z') });
  assert.equal(spring.days, 3);
  assert.equal(spring.finishAt, '2026-03-30T06:00:00.000Z');
  assert.equal(osloHour(Date.parse(spring.finishAt)), 8);
  assert.equal(osloDay(Date.parse(spring.finishAt)), '2026-03-30');

  const autumn = estimateFinish({ pending: 200, dailyShare: 100, now: Date.parse('2026-10-24T08:00:00.000Z') });
  assert.equal(autumn.days, 2);
  assert.equal(autumn.finishAt, '2026-10-25T07:00:00.000Z');
  assert.equal(osloHour(Date.parse(autumn.finishAt)), 8);
  assert.equal(osloDay(Date.parse(autumn.finishAt)), '2026-10-25');

  const custom = estimateFinish({
    pending: 1,
    dailyShare: 10,
    now: Date.parse('2026-01-15T08:00:00.000Z'),
    sendingHours: { start: 10, end: 12 },
  });
  assert.equal(custom.finishAt, '2026-01-15T09:00:00.000Z');
  assert.equal(osloHour(Date.parse(custom.finishAt)), 10);
});

test('two sites with 300 recipients and a share of 100 interleave and finish in 3 days', () => {
  const campaigns = [campaign('north-list', 'site-north', 300), campaign('south-list', 'site-south', 300)];
  const days = ['2026-06-01', '2026-06-02', '2026-06-03', '2026-06-04'];
  const sentByDay = [];
  const order = [];

  for (const day of days) {
    const now = Date.parse(`${day}T08:00:00.000Z`);
    const sent = [];
    for (let tick = 0; tick < 30; tick += 1) {
      const batch = pickSendBatch({
        campaigns,
        now,
        perTickMax: 20,
        shareBySite: { 'site-north': 100, 'site-south': 100 },
        recentBySite: {},
        isSuppressed: () => false,
      });
      if (!batch.send.length) break;
      for (const item of batch.send) {
        const row = campaigns.find((entry) => entry.id === item.campaignId);
        const recipient = row.recipients.find((entry) => entry.id === item.recipientId);
        assert.equal(recipient.state, 'pending');
        recipient.state = 'sent';
        recipient.sentAt = new Date(now).toISOString();
        sent.push(item.campaignId);
        order.push(item.campaignId);
      }
    }
    sentByDay.push(sent);
  }

  assert.equal(sentByDay[0].length, 200);
  assert.equal(sentByDay[1].length, 200);
  assert.equal(sentByDay[2].length, 200);
  assert.equal(sentByDay[3].length, 0);
  assert.equal(order.length, 600);
  for (let index = 0; index < order.length; index += 1) {
    assert.equal(order[index], index % 2 === 0 ? 'north-list' : 'south-list');
  }
  const estimate = estimateFinish({ pending: 300, dailyShare: 100, now: Date.parse('2026-06-01T08:00:00.000Z') });
  assert.equal(estimate.days, 3);
});

test('a recipient suppressed after queueing is skipped and does not take a share slot', () => {
  const rows = recipients('guest', 2);
  const blocked = new Set(['guest-1@example.invalid']);
  const batch = pickSendBatch({
    campaigns: [campaign('shop-list', 'site-shop', 0, { recipients: rows })],
    now: Date.parse('2026-06-01T08:00:00.000Z'),
    perTickMax: 10,
    shareBySite: { 'site-shop': 1 },
    isSuppressed: (email) => blocked.has(email),
  });
  assert.deepEqual(batch.send, [{ campaignId: 'shop-list', recipientId: 'guest-0' }]);
  assert.deepEqual(batch.skipped, [{ campaignId: 'shop-list', recipientId: 'guest-1', reason: 'suppressed' }]);
});

test('a contact mailed one day ago is deferred and one mailed three days ago is sent', () => {
  const now = Date.parse('2026-06-04T08:00:00.000Z');
  const batch = pickSendBatch({
    campaigns: [{
      id: 'june-list',
      siteId: 'site-june',
      status: 'running',
      mustFinishBy: '2026-12-31T16:00:00.000Z',
      recipients: [
        { id: 'recent', email: 'recent@example.invalid', state: 'pending' },
        { id: 'older', email: 'older@example.invalid', state: 'pending' },
      ],
    }],
    now,
    perTickMax: 10,
    shareBySite: { 'site-june': 10 },
    recentBySite: { 'site-june': { 'recent@example.invalid': '2026-06-03' } },
    lastSentByEmail: { 'site-june': { 'older@example.invalid': '2026-06-01' } },
  });
  assert.deepEqual(batch.send, [{ campaignId: 'june-list', recipientId: 'older' }]);
  assert.deepEqual(batch.skipped, [{ campaignId: 'june-list', recipientId: 'recent', reason: 'deferred' }]);
});

test('past the deadline the remaining recipients are expired', () => {
  const rows = recipients('late', 3);
  rows[0].state = 'sent';
  const batch = pickSendBatch({
    campaigns: [campaign('late-list', 'site-late', 0, {
      recipients: rows,
      mustFinishBy: '2026-06-01T06:00:00.000Z',
    })],
    now: Date.parse('2026-06-01T08:00:00.000Z'),
    perTickMax: 10,
    shareBySite: { 'site-late': 100 },
  });
  assert.deepEqual(batch.send, []);
  assert.deepEqual(batch.skipped, [
    { campaignId: 'late-list', recipientId: 'late-1', reason: 'expired' },
    { campaignId: 'late-list', recipientId: 'late-2', reason: 'expired' },
  ]);
});

test('a cancelled campaign sends nothing', () => {
  const batch = pickSendBatch({
    campaigns: [campaign('stop-list', 'site-stop', 4, { status: 'cancelled' })],
    now: Date.parse('2026-06-01T08:00:00.000Z'),
    perTickMax: 10,
    shareBySite: { 'site-stop': 100 },
  });
  assert.deepEqual(batch.send, []);
  assert.equal(batch.skipped.length, 4);
  assert.ok(batch.skipped.every((row) => row.reason === 'cancelled'));
});

test('marking a pick as sent keeps the next pick from sending them again', () => {
  const rows = recipients('once', 3);
  const input = {
    campaigns: [campaign('once-list', 'site-once', 0, { recipients: rows })],
    now: Date.parse('2026-06-01T08:00:00.000Z'),
    perTickMax: 2,
    shareBySite: { 'site-once': 10 },
  };
  const first = pickSendBatch(input);
  assert.deepEqual(first.send.map((row) => row.recipientId), ['once-0', 'once-1']);
  for (const item of first.send) {
    rows.find((row) => row.id === item.recipientId).state = 'sent';
  }
  const second = pickSendBatch(input);
  assert.deepEqual(second.send.map((row) => row.recipientId), ['once-2']);
  for (const item of first.send) {
    assert.equal(second.send.some((row) => row.recipientId === item.recipientId), false);
    assert.equal(second.skipped.some((row) => row.recipientId === item.recipientId), false);
  }
});

test('create refuses a campaign that is off, too large, undated or too slow', () => {
  const estimate = { finishAt: '2026-06-03T06:00:00.000Z', days: 3 };
  const base = { recipientCount: 300, mustFinishBy: '2026-06-10T16:00:00.000Z', estimate, campaignsAllowed: true };
  assert.deepEqual(checkCreate(base), { ok: true });

  const off = checkCreate({ ...base, campaignsAllowed: false });
  assert.equal(off.ok, false);
  assert.equal(off.status, 403);
  assert.equal(off.code, 'campaigns_off');

  const many = checkCreate({ ...base, recipientCount: 5001 });
  assert.equal(many.ok, false);
  assert.equal(many.status, 422);
  assert.equal(many.code, 'too_many');

  const atCap = checkCreate({ ...base, recipientCount: 5000 });
  assert.equal(atCap.ok, true);

  const bad = checkCreate({ ...base, mustFinishBy: 'not-a-date' });
  assert.equal(bad.ok, false);
  assert.equal(bad.status, 422);
  assert.equal(bad.code, 'bad_deadline');

  const late = checkCreate({ ...base, mustFinishBy: '2026-06-02T16:00:00.000Z' });
  assert.equal(late.ok, false);
  assert.equal(late.status, 409);
  assert.equal(late.code, 'cannot_finish');
  assert.match(late.message, /2026-06-03/);
  assert.match(late.message, /juni 2026/);

  const noShare = checkCreate({ ...base, estimate: { finishAt: null, days: null } });
  assert.equal(noShare.status, 409);
  assert.equal(noShare.code, 'cannot_finish');

  const exact = checkCreate({ ...base, mustFinishBy: estimate.finishAt });
  assert.equal(exact.ok, true);
});

test('recipients are split into chunks of 500', () => {
  const list = recipients('chunk', 501);
  const chunks = chunkRecipients(list);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].length, 500);
  assert.equal(chunks[1].length, 1);
  assert.equal(chunks[0][0], list[0]);
  assert.deepEqual(chunkRecipients(list, 200).map((chunk) => chunk.length), [200, 200, 101]);
  assert.equal(chunkRecipients(recipients('full', 500)).length, 1);
  assert.deepEqual(chunkRecipients([]), []);
});

test('two campaigns on one site share that site\'s daily cap', () => {
  const now = Date.parse('2026-06-01T08:00:00.000Z');
  const campaigns = [campaign('first-list', 'site-one', 5), campaign('second-list', 'site-one', 5)];
  const batch = pickSendBatch({
    campaigns,
    now,
    perTickMax: 20,
    shareBySite: { 'site-one': 4 },
  });
  assert.deepEqual(batch.send.map((row) => row.campaignId), ['first-list', 'second-list', 'first-list', 'second-list']);
  assert.deepEqual(batch.skipped, []);
});

test('an id that cleaning would change is skipped as invalid and a clean id comes back as given', () => {
  const batch = pickSendBatch({
    campaigns: [{
      id: 'cmp',
      siteId: 'site-copy',
      status: 'running',
      recipients: [
        { id: `${'a'.repeat(210)}`, email: 'long@example.invalid', state: 'pending' },
        { id: 'ctl\u0001', email: 'ctl@example.invalid', state: 'pending' },
        { id: ' pad ', email: 'pad@example.invalid', state: 'pending' },
        { id: 42, email: 'num@example.invalid', state: 'pending' },
        { id: 'a'.repeat(200), email: 'ok@example.invalid', state: 'pending' },
      ],
    }, {
      id: 'cmp\u0000',
      siteId: 'site-copy',
      status: 'running',
      recipients: [{ id: 'fine', email: 'fine@example.invalid', state: 'pending' }],
    }],
    now: Date.parse('2026-06-01T08:00:00.000Z'),
    perTickMax: 10,
    shareBySite: { 'site-copy': 10 },
  });
  assert.deepEqual(batch.send, [{ campaignId: 'cmp', recipientId: 'a'.repeat(200) }]);
  assert.equal(batch.skipped.length, 5);
  assert.ok(batch.skipped.every((row) => row.reason === 'invalid'));
});

test('unsubscribe tokens are stable per recipient and differ across recipients', () => {
  const secret = 'campaign-secret-example';
  const first = unsubscribeTokenFor({ campaignId: 'list-a', recipientId: 'r1', secret });
  const second = unsubscribeTokenFor({ campaignId: 'list-a', recipientId: 'r2', secret });
  const third = unsubscribeTokenFor({ campaignId: 'list-a', recipientId: 'r3', secret });
  assert.equal(first, unsubscribeTokenFor({ campaignId: 'list-a', recipientId: 'r1', secret }));
  assert.equal(new Set([first, second, third]).size, 3);
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.notEqual(first, unsubscribeTokenFor({ campaignId: 'list-b', recipientId: 'r1', secret }));
  assert.notEqual(first, unsubscribeTokenFor({ campaignId: 'list-a', recipientId: 'r1', secret: 'other-secret' }));
});

test('a missing, empty, short or non-text secret has no unsubscribe token', () => {
  const row = { campaignId: 'list-a', recipientId: 'r1' };
  assert.equal(unsubscribeTokenFor(row), null);
  assert.equal(unsubscribeTokenFor({ ...row, secret: '' }), null);
  assert.equal(unsubscribeTokenFor({ ...row, secret: '0123456789abcde' }), null);
  assert.equal(unsubscribeTokenFor({ ...row, secret: {} }), null);
  assert.equal(unsubscribeTokenFor({ ...row, secret: Buffer.alloc(15, 1) }), null);
  assert.equal(unsubscribeTokenFor(null), null);
  const secret = '0123456789abcdef';
  assert.match(unsubscribeTokenFor({ ...row, secret }), /^[0-9a-f]{64}$/);
  const buf = Buffer.from('campaign-secret-example');
  assert.equal(
    unsubscribeTokenFor({ ...row, secret: buf }),
    unsubscribeTokenFor({ ...row, secret: 'campaign-secret-example' }),
  );
});

test('raw ids keep a control character and the tail past 200 characters distinct', () => {
  const secret = 'campaign-secret-example';
  const plain = unsubscribeTokenFor({ campaignId: 'a', recipientId: 'r1', secret });
  assert.equal(plain, createHmac('sha256', secret).update('unsub:v1\na\nr1').digest('hex'));
  assert.equal(unsubscribeTokenFor({ campaignId: 'a\u0001', recipientId: 'r1', secret }), null);
  assert.notEqual(unsubscribeTokenFor({ campaignId: 'a\u0001', recipientId: 'r1', secret }), plain);
  assert.equal(unsubscribeTokenFor({ campaignId: 'a ', recipientId: 'r1', secret }), null);
  const head = 'm'.repeat(200);
  const tailA = `${head}a`;
  const tailB = `${head}b`;
  const tokenA = unsubscribeTokenFor({ campaignId: tailA, recipientId: 'r1', secret });
  const tokenB = unsubscribeTokenFor({ campaignId: tailB, recipientId: 'r1', secret });
  const tokenHead = unsubscribeTokenFor({ campaignId: head, recipientId: 'r1', secret });
  assert.match(tokenA, /^[0-9a-f]{64}$/);
  assert.notEqual(tokenA, tokenB);
  assert.notEqual(tokenA, tokenHead);
  const longR1 = `${'r'.repeat(200)}1`;
  const longR2 = `${'r'.repeat(200)}2`;
  assert.notEqual(
    unsubscribeTokenFor({ campaignId: 'list', recipientId: longR1, secret }),
    unsubscribeTokenFor({ campaignId: 'list', recipientId: longR2, secret }),
  );
});

test('verify accepts the signed recipient and rejects a different length or body', () => {
  const secret = 'campaign-secret-example';
  const args = { campaignId: 'list-a', recipientId: 'r1', secret };
  const token = unsubscribeTokenFor(args);
  assert.equal(verifyUnsubscribeToken(token, args), true);
  assert.equal(verifyUnsubscribeToken(token, { ...args, recipientId: 'r2' }), false);
  assert.equal(verifyUnsubscribeToken(token.slice(0, -1), args), false);
  assert.equal(verifyUnsubscribeToken(`${token}00`, args), false);
  assert.equal(verifyUnsubscribeToken(token.replace(/^./, token[0] === '0' ? '1' : '0'), args), false);
  assert.equal(verifyUnsubscribeToken(null, args), false);
  assert.equal(verifyUnsubscribeToken(token, null), false);
});

test('one tick does not send the same person or the same address twice', () => {
  const seen = [];
  const batch = pickSendBatch({
    campaigns: [
      {
        id: 'dup-list',
        siteId: 'site-dup',
        status: 'running',
        mustFinishBy: '2026-12-31T16:00:00.000Z',
        recipients: [
          { id: 'a', email: '  Ada@Example.invalid ', state: 'pending' },
          { id: 'a', email: 'second@example.invalid', state: 'pending' },
          { id: 'b', email: 'ada@example.invalid', state: 'pending' },
        ],
      },
      {
        id: 'other-list',
        siteId: 'site-other',
        status: 'running',
        mustFinishBy: '2026-12-31T16:00:00.000Z',
        recipients: [
          { id: 'a', email: 'other-a@example.invalid', state: 'pending' },
          { id: 'c', email: 'ADA@example.invalid', state: 'pending' },
          { id: 'd', email: 'fresh@example.invalid', state: 'pending' },
        ],
      },
    ],
    now: Date.parse('2026-06-01T08:00:00.000Z'),
    perTickMax: 10,
    shareBySite: { 'site-dup': 10, 'site-other': 10 },
    isSuppressed: (email) => {
      seen.push(email);
      return false;
    },
  });
  assert.deepEqual(batch.send, [
    { campaignId: 'dup-list', recipientId: 'a' },
    { campaignId: 'other-list', recipientId: 'a' },
    { campaignId: 'other-list', recipientId: 'd' },
  ]);
  assert.deepEqual(batch.skipped, [
    { campaignId: 'dup-list', recipientId: 'a', reason: 'duplicate' },
    { campaignId: 'dup-list', recipientId: 'b', reason: 'duplicate' },
    { campaignId: 'other-list', recipientId: 'c', reason: 'duplicate' },
  ]);
  assert.deepEqual(seen, ['ada@example.invalid', 'other-a@example.invalid', 'fresh@example.invalid']);
});

test('a missing or malformed address is skipped', () => {
  const batch = pickSendBatch({
    campaigns: [{
      id: 'mail-list',
      siteId: 'site-mail',
      status: 'running',
      mustFinishBy: '2026-12-31T16:00:00.000Z',
      recipients: [
        { id: 'missing', state: 'pending' },
        { id: 'empty', email: '   ', state: 'pending' },
        { id: 'noat', email: 'ada.example.invalid', state: 'pending' },
        { id: 'nodot', email: 'ada@example', state: 'pending' },
        { id: 'two', email: 'a@b@example.invalid', state: 'pending' },
        { id: 'ok', email: ' ada@example.invalid ', state: 'pending' },
      ],
    }],
    now: Date.parse('2026-06-01T08:00:00.000Z'),
    perTickMax: 10,
    shareBySite: { 'site-mail': 10 },
  });
  assert.deepEqual(batch.send, [{ campaignId: 'mail-list', recipientId: 'ok' }]);
  assert.deepEqual(batch.skipped.map((row) => row.reason), ['invalid', 'invalid', 'invalid', 'invalid', 'invalid']);
});

test('a recipient who is not waiting is listed as state', () => {
  const batch = pickSendBatch({
    campaigns: [{
      id: 'state-list',
      siteId: 'site-state',
      status: 'running',
      mustFinishBy: '2026-12-31T16:00:00.000Z',
      recipients: [
        { id: 'out', email: 'out@example.invalid', state: 'unsubscribed' },
        { id: 'hold', email: 'hold@example.invalid', state: 'paused' },
        { id: 'go', email: 'go@example.invalid', state: 'pending' },
      ],
    }],
    now: Date.parse('2026-06-01T08:00:00.000Z'),
    perTickMax: 10,
    shareBySite: { 'site-state': 10 },
  });
  assert.deepEqual(batch.send, [{ campaignId: 'state-list', recipientId: 'go' }]);
  assert.deepEqual(batch.skipped, [
    { campaignId: 'state-list', recipientId: 'out', reason: 'state' },
    { campaignId: 'state-list', recipientId: 'hold', reason: 'state' },
  ]);
});

test('an omitted tick cap does not block sends, and a sent row without a time counts today', () => {
  const open = pickSendBatch({
    campaigns: [campaign('cap-list', 'site-cap', 4)],
    now: Date.parse('2026-06-01T08:00:00.000Z'),
    shareBySite: { 'site-cap': 10 },
  });
  assert.equal(open.send.length, 4);
  const inf = pickSendBatch({
    campaigns: [campaign('cap-list', 'site-cap', 4)],
    now: Date.parse('2026-06-01T08:00:00.000Z'),
    perTickMax: Infinity,
    shareBySite: { 'site-cap': 10 },
  });
  assert.equal(inf.send.length, 4);

  const blocked = pickSendBatch({
    campaigns: [campaign('used-list', 'site-used', 0, {
      recipients: [
        { id: 'done', email: 'done@example.invalid', state: 'sent' },
        { id: 'go', email: 'go@example.invalid', state: 'pending' },
      ],
    })],
    now: Date.parse('2026-06-01T08:00:00.000Z'),
    perTickMax: 5,
    shareBySite: { 'site-used': 1 },
  });
  assert.deepEqual(blocked.send, []);

  const yesterday = pickSendBatch({
    campaigns: [campaign('old-list', 'site-old', 0, {
      recipients: [
        { id: 'old', email: 'old@example.invalid', state: 'sent', sentAt: '2026-05-01T08:00:00.000Z' },
        { id: 'go', email: 'go@example.invalid', state: 'pending' },
      ],
    })],
    now: Date.parse('2026-06-01T08:00:00.000Z'),
    perTickMax: 5,
    shareBySite: { 'site-old': 1 },
  });
  assert.deepEqual(yesterday.send, [{ campaignId: 'old-list', recipientId: 'go' }]);
});

test('ticks alternate when a cursor is passed back', () => {
  let cursor;
  const order = [];
  for (let step = 0; step < 6; step += 1) {
    const batch = pickSendBatch({
      campaigns: [campaign('alpha', 'site-a', 6), campaign('beta', 'site-b', 6)],
      now: Date.parse('2026-06-01T08:00:00.000Z'),
      perTickMax: 1,
      shareBySite: { 'site-a': 10, 'site-b': 10 },
      cursor,
    });
    assert.equal(batch.send.length, 1);
    order.push(batch.send[0].campaignId);
    cursor = batch.cursor;
  }
  assert.deepEqual(order, ['alpha', 'beta', 'alpha', 'beta', 'alpha', 'beta']);

  const fromId = pickSendBatch({
    campaigns: [campaign('alpha', 'site-a', 2), campaign('beta', 'site-b', 2)],
    now: Date.parse('2026-06-01T08:00:00.000Z'),
    perTickMax: 1,
    shareBySite: { 'site-a': 10, 'site-b': 10 },
    cursor: 'alpha',
  });
  assert.equal(fromId.send[0].campaignId, 'beta');
  const fromIndex = pickSendBatch({
    campaigns: [campaign('alpha', 'site-a', 2), campaign('beta', 'site-b', 2)],
    now: Date.parse('2026-06-01T08:00:00.000Z'),
    perTickMax: 1,
    shareBySite: { 'site-a': 10, 'site-b': 10 },
    cursor: 1,
  });
  assert.equal(fromIndex.send[0].campaignId, 'beta');
});

test('a date-only deadline ends at the end of that Oslo day', () => {
  const during = { finishAt: '2026-06-01T21:00:00.000Z', days: 1 };
  const after = { finishAt: '2026-06-01T22:00:00.000Z', days: 1 };
  const base = { recipientCount: 1, campaignsAllowed: true };
  assert.equal(checkCreate({ ...base, mustFinishBy: '2026-06-01', estimate: during }).ok, true);
  assert.equal(checkCreate({ ...base, mustFinishBy: '2026-06-01', estimate: after }).code, 'cannot_finish');
  assert.equal(checkCreate({ ...base, mustFinishBy: '2026-02-31', estimate: during }).code, 'bad_deadline');

  const winterStill = pickSendBatch({
    campaigns: [campaign('day-list', 'site-day', 1, { mustFinishBy: '2026-01-15' })],
    now: Date.parse('2026-01-15T22:30:00.000Z'),
    perTickMax: 5,
    shareBySite: { 'site-day': 5 },
  });
  assert.equal(winterStill.send.length, 1);
  const winterGone = pickSendBatch({
    campaigns: [campaign('day-list', 'site-day', 1, { mustFinishBy: '2026-01-15' })],
    now: Date.parse('2026-01-15T23:00:00.000Z'),
    perTickMax: 5,
    shareBySite: { 'site-day': 5 },
  });
  assert.equal(winterGone.skipped[0].reason, 'expired');
});

test('a time with no zone is read as Oslo local time', () => {
  const opens = estimateFinish({ pending: 10, dailyShare: 100, now: '2026-01-15T06:30:00' });
  assert.equal(opens.finishAt, '2026-01-15T07:00:00.000Z');
  const summer = estimateFinish({ pending: 1, dailyShare: 10, now: '2026-06-15T08:00:00' });
  assert.equal(summer.finishAt, '2026-06-15T06:00:00.000Z');
  const gap = estimateFinish({ pending: 10, dailyShare: 10, now: '2026-03-29T02:30:00' });
  assert.deepEqual(gap, { finishAt: null, days: null });
  const zoned = estimateFinish({ pending: 1, dailyShare: 10, now: '2026-06-15T06:00:00+02:00' });
  assert.equal(zoned.finishAt, '2026-06-15T06:00:00.000Z');

  const early = pickSendBatch({
    campaigns: [campaign('z-list', 'site-z', 1, { mustFinishBy: '2026-01-15T08:00:00' })],
    now: Date.parse('2026-01-15T06:30:00.000Z'),
    perTickMax: 5,
    shareBySite: { 'site-z': 5 },
  });
  assert.equal(early.send.length, 1);
  const late = pickSendBatch({
    campaigns: [campaign('z-list', 'site-z', 1, { mustFinishBy: '2026-01-15T08:00:00' })],
    now: Date.parse('2026-01-15T07:30:00.000Z'),
    perTickMax: 5,
    shareBySite: { 'site-z': 5 },
  });
  assert.equal(late.skipped[0].reason, 'expired');
});

test('a far finish, a broken clock, and a throwing suppression check are refusals', () => {
  const started = Date.now();
  const far = estimateFinish({ pending: 1e9, dailyShare: 1, now: Date.parse('2026-06-01T08:00:00.000Z') });
  assert.ok(Date.now() - started < 1000);
  assert.deepEqual(far, { finishAt: null, reason: 'too_far' });
  const over = estimateFinish({ pending: 401, dailyShare: 1, now: Date.parse('2026-06-01T08:00:00.000Z') });
  assert.deepEqual(over, { finishAt: null, reason: 'too_far' });
  const near = estimateFinish({ pending: 400, dailyShare: 1, now: Date.parse('2026-06-01T08:00:00.000Z') });
  assert.equal(near.days, 400);
  assert.equal(typeof near.finishAt, 'string');

  const huge = checkCreate({
    recipientCount: 1,
    mustFinishBy: 8.64e15 + 1,
    estimate: { finishAt: '2026-06-01T08:00:00.000Z', days: 1 },
    campaignsAllowed: true,
  });
  assert.equal(huge.code, 'bad_deadline');
  const edge = checkCreate({
    recipientCount: 1,
    mustFinishBy: 8.64e15,
    estimate: { finishAt: '2026-06-01T08:00:00.000Z', days: 1 },
    campaignsAllowed: true,
  });
  assert.equal(edge.ok, true);

  assert.equal(checkCreate(null).ok, false);
  assert.equal(estimateFinish(null).finishAt, null);
  assert.deepEqual(estimateFinish({ pending: 4, dailyShare: 2, now: 'not-a-clock' }), { finishAt: null, days: null });
  assert.deepEqual(pickSendBatch(null).send, []);
  assert.deepEqual(pickSendBatch(null).skipped, []);
  assert.equal(unsubscribeTokenFor(null), null);
  assert.equal(verifyUnsubscribeToken(null, null), false);
  assert.deepEqual(chunkRecipients(null), []);

  const blind = pickSendBatch({
    campaigns: [campaign('blind-list', 'site-blind', 1)],
    perTickMax: 5,
    shareBySite: { 'site-blind': 10 },
  });
  assert.deepEqual(blind.send, []);
  assert.deepEqual(blind.skipped, []);
  const badClock = pickSendBatch({
    campaigns: [campaign('blind-list', 'site-blind', 1)],
    now: 'not-a-clock',
    perTickMax: 5,
    shareBySite: { 'site-blind': 10 },
  });
  assert.deepEqual(badClock.send, []);

  const thrown = pickSendBatch({
    campaigns: [campaign('throw-list', 'site-throw', 1)],
    now: Date.parse('2026-06-01T08:00:00.000Z'),
    perTickMax: 5,
    shareBySite: { 'site-throw': 10 },
    isSuppressed: () => { throw new Error('down'); },
  });
  assert.deepEqual(thrown.send, []);
  assert.equal(thrown.skipped[0].reason, 'suppressed');
});

test('thousands of sites are counted in one pass', () => {
  const total = 8000;
  const campaigns = [];
  const shareBySite = {};
  for (let index = 0; index < total; index += 1) {
    const siteId = `site-${index}`;
    shareBySite[siteId] = 2;
    campaigns.push({
      id: `list-${index}`,
      siteId,
      status: 'running',
      mustFinishBy: '2026-12-31T16:00:00.000Z',
      recipients: [
        { id: `sent-${index}`, email: `sent-${index}@example.invalid`, state: 'sent', sentAt: '2026-06-01T08:00:00.000Z' },
        { id: `next-${index}`, email: `next-${index}@example.invalid`, state: 'pending' },
      ],
    });
  }
  const started = Date.now();
  const batch = pickSendBatch({
    campaigns,
    now: Date.parse('2026-06-01T08:00:00.000Z'),
    perTickMax: total,
    shareBySite,
  });
  const elapsed = Date.now() - started;
  assert.equal(batch.send.length, total);
  assert.ok(elapsed < 1000, `elapsed ${elapsed}`);
});

function timed(run) {
  const started = Date.now();
  const value = run();
  return { value, elapsed: Date.now() - started };
}

test('thousands of idle campaigns do not slow each send', () => {
  const campaigns = [];
  for (let index = 0; index < 8000; index += 1) campaigns.push(campaign(`idle-${index}`, `idle-site-${index}`, 1));
  campaigns.push(campaign('big', 'site-big', 5000));
  const { value, elapsed } = timed(() => pickSendBatch({
    campaigns,
    now: Date.parse('2026-06-01T08:00:00.000Z'),
    perTickMax: 5000,
    shareBySite: { 'site-big': 5000 },
  }));
  assert.equal(value.send.length, 5000);
  assert.ok(elapsed < 2000, `elapsed ${elapsed}`);
});

test('date-only deadlines on thousands of campaigns and a long finish estimate stay fast', () => {
  const campaigns = [];
  for (let index = 0; index < 5000; index += 1) campaigns.push(campaign(`dl-${index}`, `dl-site-${index}`, 1, { mustFinishBy: '2026-12-30' }));
  const picked = timed(() => pickSendBatch({
    campaigns,
    now: Date.parse('2026-06-01T08:00:00.000Z'),
    perTickMax: 10,
    shareBySite: Object.fromEntries(campaigns.map((row) => [row.siteId, 1])),
  }));
  assert.equal(picked.value.send.length, 10);
  assert.ok(picked.elapsed < 3000, `elapsed ${picked.elapsed}`);
  const est = timed(() => estimateFinish({ pending: 1995, dailyShare: 5, now: Date.parse('2026-06-01T08:00:00.000Z') }));
  assert.equal(est.value.days, 399);
  assert.ok(est.elapsed < 1000, `elapsed ${est.elapsed}`);
});

test('the cached day boundaries match the Oslo clock across both clock changes', () => {
  for (const [pending, from, hour] of [[2, '2026-03-27T10:00:00.000Z', 8], [2, '2026-10-24T10:00:00.000Z', 8]]) {
    const out = estimateFinish({ pending, dailyShare: 1, now: Date.parse(from) });
    assert.equal(osloHour(Date.parse(out.finishAt)), hour);
  }
  const gapDay = pickSendBatch({
    campaigns: [campaign('gap', 'site-gap', 1, { mustFinishBy: '2026-03-29' })],
    now: Date.parse('2026-03-29T20:59:59.000Z'),
    perTickMax: 1,
    shareBySite: { 'site-gap': 1 },
  });
  assert.equal(gapDay.send.length, 1);
  const after = pickSendBatch({
    campaigns: [campaign('gap', 'site-gap', 1, { mustFinishBy: '2026-03-29' })],
    now: Date.parse('2026-03-29T22:00:00.000Z'),
    perTickMax: 1,
    shareBySite: { 'site-gap': 1 },
  });
  assert.equal(after.skipped[0].reason, 'expired');
});

test('the newest stamp decides, whichever ledger lists it first', () => {
  const now = Date.parse('2026-06-04T08:00:00.000Z');
  const run = (extra) => pickSendBatch({
    campaigns: [campaign('late', 'site-late', 1)],
    now,
    perTickMax: 5,
    shareBySite: { 'site-late': 5 },
    ...extra,
  });
  const email = 'late-0@example.invalid';
  const oldFirst = run({
    recentBySite: { 'site-late': { [email]: '2026-05-01' } },
    lastSentByEmail: { [email]: '2026-06-03' },
  });
  assert.equal(oldFirst.skipped[0].reason, 'deferred');
  const newFirst = run({
    recentBySite: { 'site-late': { [email]: '2026-06-03' } },
    lastSentByEmail: { [email]: '2026-05-01' },
  });
  assert.equal(newFirst.skipped[0].reason, 'deferred');
  const bothOld = run({
    recentBySite: { 'site-late': { [email]: '2026-05-01' } },
    lastSentByEmail: { [email]: '2026-05-02' },
  });
  assert.equal(bothOld.send.length, 1);
  const unreadable = run({ recentBySite: { 'site-late': { [email]: 'sometime' } } });
  assert.equal(unreadable.skipped[0].reason, 'deferred');
});

test('ledger keys match in any case and with stray space', () => {
  const now = Date.parse('2026-06-04T08:00:00.000Z');
  const run = (extra) => pickSendBatch({
    campaigns: [campaign('mix', 'site-mix', 1)],
    now,
    perTickMax: 5,
    shareBySite: { 'site-mix': 5 },
    ...extra,
  });
  assert.equal(run({ recentBySite: { 'site-mix': { 'MIX-0@Example.Invalid': '2026-06-03' } } }).skipped[0].reason, 'deferred');
  assert.equal(run({ lastSentByEmail: { ' Mix-0@example.invalid ': '2026-06-03' } }).skipped[0].reason, 'deferred');
  assert.equal(run({ lastSentByEmail: { 'SITE-Mix': { 'mix-0@example.invalid': '2026-06-03' } } }).skipped[0].reason, 'deferred');
});

test('an unsubscribe token needs non-empty text ids', () => {
  const secret = 'campaign-secret-example';
  assert.equal(unsubscribeTokenFor({ campaignId: '', recipientId: 'r1', secret }), null);
  assert.equal(unsubscribeTokenFor({ campaignId: 'c1', recipientId: '', secret }), null);
  assert.equal(unsubscribeTokenFor({ campaignId: 5, recipientId: 'r1', secret }), null);
  assert.equal(unsubscribeTokenFor({ campaignId: 'c1', recipientId: ['r1'], secret }), null);
  assert.equal(verifyUnsubscribeToken('x', { campaignId: '', recipientId: '', secret }), false);
});

test('a finish estimate refuses a pending count that is not a count', () => {
  const now = Date.parse('2026-06-01T08:00:00.000Z');
  assert.equal(estimateFinish({ pending: Infinity, dailyShare: 5, now }).finishAt, null);
  assert.equal(estimateFinish({ pending: Infinity, dailyShare: 5, now }).reason, 'too_far');
  for (const pending of ['abc', -3, NaN, {}]) {
    const out = estimateFinish({ pending, dailyShare: 5, now });
    assert.equal(out.finishAt, null, String(pending));
    assert.equal(typeof out.reason, 'string');
  }
  assert.equal(estimateFinish({ pending: 0, dailyShare: 5, now }).days, 0);
  assert.equal(estimateFinish({ dailyShare: 5, now }).days, 0);
});

test('a zone-less text in another shape is refused instead of read in the host zone', () => {
  for (const text of ['June 1, 2026 08:00', '2026/06/01 08:00', '06/01/2026', '2026-06-01T08']) {
    assert.deepEqual(estimateFinish({ pending: 1, dailyShare: 5, now: text }), { finishAt: null, days: null }, text);
    const out = checkCreate({
      recipientCount: 1,
      mustFinishBy: text,
      estimate: { finishAt: '2026-06-01T08:00:00.000Z', days: 1 },
      campaignsAllowed: true,
    });
    assert.equal(out.code, 'bad_deadline', text);
  }
  assert.deepEqual(estimateFinish({ pending: 1, dailyShare: 5, now: 'Mon, 01 Jun 2026 06:00:00 GMT' }), { finishAt: null, days: null });
});

test('loose addresses are refused', () => {
  const bad = ['a@b.', 'a@.', 'a@b..c', '.@.', 'a@-.-', 'a b@example.invalid', 'a@exa mple.invalid', 'a@example', 'a@-b.invalid',
    'a@b-.invalid', `${'x'.repeat(250)}@example.invalid`, `a@${'x'.repeat(64)}.invalid`, 'a@@example.invalid'];
  const rows = bad.map((email, index) => ({ id: `r${index}`, email, state: 'pending' }));
  rows.push({ id: 'good', email: ' Good.Name+tag@Example.invalid ', state: 'pending' });
  const batch = pickSendBatch({
    campaigns: [{ id: 'addr', siteId: 'site-addr', status: 'running', recipients: rows }],
    now: Date.parse('2026-06-01T08:00:00.000Z'),
    perTickMax: 50,
    shareBySite: { 'site-addr': 50 },
  });
  assert.deepEqual(batch.send, [{ campaignId: 'addr', recipientId: 'good' }]);
  assert.equal(batch.skipped.length, bad.length);
  assert.ok(batch.skipped.every((row) => row.reason === 'invalid'));
});

test('an address already sent in another campaign waits out the gap', () => {
  const now = Date.parse('2026-06-04T08:00:00.000Z');
  const make = (sentAt) => pickSendBatch({
    campaigns: [
      { id: 'first', siteId: 'site-a', status: 'running', recipients: [{ id: 's1', email: 'shared@example.invalid', state: 'sent', sentAt }] },
      { id: 'second', siteId: 'site-b', status: 'running', recipients: [{ id: 'p1', email: 'Shared@example.invalid', state: 'pending' }] },
    ],
    now,
    perTickMax: 5,
    shareBySite: { 'site-a': 5, 'site-b': 5 },
  });
  assert.deepEqual(make('2026-06-03T09:00:00.000Z').skipped, [{ campaignId: 'second', recipientId: 'p1', reason: 'deferred' }]);
  assert.equal(make('2026-06-03T09:00:00.000Z').send.length, 0);
  assert.equal(make('2026-06-01T09:00:00.000Z').send.length, 1);
  assert.equal(make(undefined).send.length, 0);
});

test('a sent row with an unreadable time counts as sent today', () => {
  const now = Date.parse('2026-06-04T08:00:00.000Z');
  const batch = pickSendBatch({
    campaigns: [{
      id: 'cap',
      siteId: 'site-cap',
      status: 'running',
      recipients: [
        { id: 's1', email: 's1@example.invalid', state: 'sent', sentAt: 'yesterday-ish' },
        { id: 's2', email: 's2@example.invalid', state: 'sent', sentAt: { when: 1 } },
        { id: 'p1', email: 'p1@example.invalid', state: 'pending' },
      ],
    }],
    now,
    perTickMax: 5,
    shareBySite: { 'site-cap': 2 },
  });
  assert.deepEqual(batch.send, []);
});

test('the cursor follows the campaign id when other campaigns finish', () => {
  const now = Date.parse('2026-06-01T08:00:00.000Z');
  const share = { a: 9, b: 9, c: 9 };
  const first = pickSendBatch({
    campaigns: [campaign('ca', 'a', 1), campaign('cb', 'b', 1), campaign('cc', 'c', 3)],
    now, perTickMax: 2, shareBySite: share,
  });
  assert.deepEqual(first.send.map((row) => row.campaignId), ['ca', 'cb']);
  assert.equal(first.cursor, 'cb');
  // ca and cb are drained now; the next campaign after cb is cc, not whatever sits at an old index.
  const second = pickSendBatch({
    campaigns: [campaign('ca', 'a', 0), campaign('cb', 'b', 0), campaign('cc', 'c', 3), campaign('cd', 'd', 1)],
    now, perTickMax: 1, shareBySite: { ...share, d: 9 }, cursor: first.cursor,
  });
  assert.deepEqual(second.send.map((row) => row.campaignId), ['cc']);
  assert.equal(second.cursor, 'cc');
  const third = pickSendBatch({
    campaigns: [campaign('ca', 'a', 0), campaign('cc', 'c', 2), campaign('cd', 'd', 1)],
    now, perTickMax: 1, shareBySite: { ...share, d: 9 }, cursor: second.cursor,
  });
  assert.deepEqual(third.send.map((row) => row.campaignId), ['cd']);
});

const STRICT_ESTIMATE = { finishAt: '2026-06-01T08:00:00.000Z', days: 1 };

function createCode(text) {
  const out = checkCreate({ recipientCount: 1, mustFinishBy: text, estimate: STRICT_ESTIMATE, campaignsAllowed: true });
  return out.ok ? 'ok' : out.code;
}

function pickReason(text) {
  const batch = pickSendBatch({
    campaigns: [campaign('strict', 'site-strict', 1, { mustFinishBy: text })],
    now: Date.parse('2026-06-01T06:00:00.000Z'),
    perTickMax: 5,
    shareBySite: { 'site-strict': 5 },
  });
  return batch.send.length ? 'sent' : batch.skipped[0]?.reason;
}

test('only strict date shapes are read; a trailing year is not a zone', () => {
  for (const text of ['12-22-2026', '1-1-2026', '12/21/2026', 'Dec 21 2026', '2026-06-01+02:00', '2026-06-01T08:00 GMT',
    'Mon, 01 Jun 2026 06:00:00 GMT', '2026-06-01T08:00:00+2', '2026-06-01T08:00:00+25:00', '2026-06-01T08:00:00+02:60']) {
    assert.equal(createCode(text), 'bad_deadline', text);
    assert.equal(pickReason(text), 'invalid-deadline', text);
    assert.deepEqual(estimateFinish({ pending: 1, dailyShare: 5, now: text }), { finishAt: null, days: null }, text);
  }
  for (const text of ['2026-06-01T08:00:00Z', '2026-06-01T10:00:00+02:00', '2026-06-01T10:00:00+0200', '2026-06-01 08:00:00.000Z', '2026-06-01T08:00Z']) {
    assert.equal(createCode(text), 'ok', text);
  }
  assert.equal(estimateFinish({ pending: 1, dailyShare: 5, now: '2026-06-01T10:00:00+0200' }).finishAt, '2026-06-01T08:00:00.000Z');
  assert.equal(estimateFinish({ pending: 1, dailyShare: 5, now: '2026-06-01T08:30-02:30' }).finishAt, '2026-06-01T11:00:00.000Z');
});

test('a deadline that is present but unreadable sends nothing and refuses a create', () => {
  for (const bad of ['not-a-date', '', '   ', {}, [], true, NaN, 8.64e15 + 1, '2026-02-31', Symbol('x')]) {
    assert.equal(pickReason(bad), 'invalid-deadline', String(typeof bad));
    assert.equal(createCode(bad), 'bad_deadline', String(typeof bad));
  }
  for (const absent of [undefined, null]) {
    const batch = pickSendBatch({
      campaigns: [campaign('nodl', 'site-nodl', 1, { mustFinishBy: absent })],
      now: Date.parse('2026-06-01T06:00:00.000Z'), perTickMax: 5, shareBySite: { 'site-nodl': 5 },
    });
    assert.equal(batch.send.length, 1, String(absent));
    assert.deepEqual(batch.skipped, [], String(absent));
  }
  assert.equal(pickReason(''), 'invalid-deadline');
  const other = pickSendBatch({
    campaigns: [campaign('bad-dl', 'site-a', 2, { mustFinishBy: 'soon' }), campaign('ok-dl', 'site-b', 1)],
    now: Date.parse('2026-06-01T06:00:00.000Z'), perTickMax: 5, shareBySite: { 'site-a': 5, 'site-b': 5 },
  });
  assert.deepEqual(other.send.map((row) => row.campaignId), ['ok-dl']);
  assert.equal(other.skipped.filter((row) => row.reason === 'invalid-deadline').length, 2);
});

function caseVariants(address, total) {
  const letters = [];
  for (let i = 0; i < address.length; i += 1) if (address[i].toLowerCase() !== address[i].toUpperCase()) letters.push(i);
  const keys = [];
  for (let n = 0; n < total; n += 1) {
    const chars = address.split('');
    letters.forEach((pos, bit) => { if ((n >> bit) & 1) chars[pos] = chars[pos].toUpperCase(); });
    keys.push(' '.repeat(Math.floor(n / 32768)) + chars.join(''));
  }
  return keys;
}

test('262144 case variants of one address in the ledger do not throw', () => {
  const keys = caseVariants('v-0@example.invalid', 262144);
  assert.equal(new Set(keys).size, 262144);
  const bag = {};
  const byEmail = {};
  for (const key of keys) { bag[key] = '2026-06-03'; byEmail[key] = '2026-06-03'; }
  const now = Date.parse('2026-06-04T08:00:00.000Z');
  for (const extra of [{ recentBySite: { 'site-v': bag } }, { lastSentByEmail: byEmail }]) {
    const batch = pickSendBatch({
      campaigns: [campaign('v', 'site-v', 1)], now, perTickMax: 5, shareBySite: { 'site-v': 5 }, ...extra,
    });
    assert.equal(batch.skipped[0].reason, 'deferred');
  }
});

test('a Symbol in a count or a share does not throw', () => {
  const sym = Symbol('n');
  assert.doesNotThrow(() => estimateFinish({ pending: sym, dailyShare: 5, now: Date.parse('2026-06-01T08:00:00.000Z') }));
  assert.doesNotThrow(() => estimateFinish({ pending: 5, dailyShare: sym, now: Date.parse('2026-06-01T08:00:00.000Z') }));
  assert.doesNotThrow(() => estimateFinish({ pending: 5, dailyShare: 5, now: sym }));
  assert.doesNotThrow(() => estimateFinish({ pending: 5, dailyShare: 5, now: 1, sendingHours: { start: sym, end: sym } }));
  assert.equal(estimateFinish({ pending: sym, dailyShare: 5, now: Date.parse('2026-06-01T08:00:00.000Z') }).finishAt, null);
  assert.doesNotThrow(() => checkCreate({ recipientCount: sym, mustFinishBy: '2026-06-02', estimate: STRICT_ESTIMATE, campaignsAllowed: true }));
  assert.equal(checkCreate({ recipientCount: sym, mustFinishBy: '2026-06-02', estimate: STRICT_ESTIMATE, campaignsAllowed: true }).ok, false);
  const now = Date.parse('2026-06-01T08:00:00.000Z');
  let batch;
  assert.doesNotThrow(() => { batch = pickSendBatch({ campaigns: [campaign('sy', 'site-sy', 1)], now, perTickMax: sym, shareBySite: { 'site-sy': 5 } }); });
  assert.deepEqual(batch.send, []);
  assert.doesNotThrow(() => { batch = pickSendBatch({ campaigns: [campaign('sy', 'site-sy', 1)], now, perTickMax: 5, shareBySite: { 'site-sy': sym } }); });
  assert.deepEqual(batch.send, []);
  assert.doesNotThrow(() => pickSendBatch({ campaigns: [campaign('sy', 'site-sy', 1)], now, perTickMax: 5, shareBySite: { 'site-sy': 5 }, recentBySite: { 'site-sy': { 'sy-0@example.invalid': sym } } }));
  assert.doesNotThrow(() => pickSendBatch({ campaigns: [campaign('sy', 'site-sy', 1)], now: sym, perTickMax: 5 }));
});

test('a clock near the end of time returns instead of throwing', () => {
  for (const now of [8.64e15, 8.64e15 - 1, 8.64e15 - 86400000 * 3, 8.64e15 - 86400000 * 200, -8.64e15, -8.64e15 + 1]) {
    let out;
    assert.doesNotThrow(() => { out = estimateFinish({ pending: 1000, dailyShare: 1, now }); }, String(now));
    assert.equal(out.finishAt === null || typeof out.finishAt === 'string', true);
    assert.doesNotThrow(() => estimateFinish({ pending: 1, dailyShare: 1, now }), String(now));
    assert.doesNotThrow(() => pickSendBatch({ campaigns: [campaign('end', 'site-end', 2)], now, perTickMax: 5, shareBySite: { 'site-end': 5 } }), String(now));
  }
  const out = estimateFinish({ pending: 1000, dailyShare: 1, now: 8.64e15 - 86400000 * 200 });
  assert.ok(['too_far', 'invalid'].includes(out.reason), JSON.stringify(out));
  assert.doesNotThrow(() => checkCreate({ recipientCount: 1, mustFinishBy: '9999-12-31', estimate: STRICT_ESTIMATE, campaignsAllowed: true }));
});

test('5000 colliding ledger keys with 5000 recipients stay fast', () => {
  const collide = {};
  for (let i = 0; i < 5000; i += 1) {
    const name = 'site-x'.split('').map((ch, pos) => (pos < 4 && (i >> pos) & 1 ? ch.toUpperCase() : ch)).join('');
    collide[`${' '.repeat(Math.floor(i / 16))}${name}`] = { [`other-${i}@example.invalid`]: '2026-05-01' };
  }
  assert.equal(Object.keys(collide).length, 5000);
  const started = Date.now();
  const batch = pickSendBatch({
    campaigns: [campaign('coll', 'site-x', 5000)],
    now: Date.parse('2026-06-04T08:00:00.000Z'),
    perTickMax: 5000,
    shareBySite: { 'site-x': 5000 },
    recentBySite: collide,
  });
  const took = Date.now() - started;
  assert.ok(took < 500, `took ${took} ms`);
  assert.equal(batch.send.length, 5000);
});

test('a date-shaped sent time that is not a date counts as sent today', () => {
  const now = Date.parse('2026-06-04T08:00:00.000Z');
  for (const at of ['9999-99-99', '2026-02-31', '2026-13-01', '0000-00-00']) {
    const batch = pickSendBatch({
      campaigns: [{
        id: 'td', siteId: 'site-td', status: 'running',
        recipients: [{ id: 's1', email: 's1@example.invalid', state: 'sent', sentAt: at }, { id: 'p1', email: 'p1@example.invalid', state: 'pending' }],
      }],
      now, perTickMax: 5, shareBySite: { 'site-td': 1 },
    });
    assert.deepEqual(batch.send, [], at);
    const ledger = pickSendBatch({
      campaigns: [campaign('td2', 'site-td2', 1)], now, perTickMax: 5, shareBySite: { 'site-td2': 5 },
      recentBySite: { 'site-td2': { 'td2-0@example.invalid': at } },
    });
    assert.equal(ledger.skipped[0].reason, 'deferred', at);
  }
});

test('Postgres style stamps with long fractions and a bare hour zone are read', () => {
  const at = (text) => estimateFinish({ pending: 1, dailyShare: 5, now: text }).finishAt;
  assert.equal(at('2026-06-01T08:00:00.123456+00:00'), '2026-06-01T08:00:00.123Z');
  assert.equal(at('2026-06-01 08:00:00.999999999+00'), '2026-06-01T08:00:00.999Z');
  assert.equal(at('2026-06-01 10:00:00+02'), '2026-06-01T08:00:00.000Z');
  assert.equal(at('2026-06-01T05:00-03'), '2026-06-01T08:00:00.000Z');
  assert.equal(at('2026-06-01T08:00:00.1234567890Z'), null);
  assert.equal(at('2026-06-01T08:00:00+24'), null);
  assert.equal(at('2026-06-01T08:00:00+0'), null);
  assert.equal(at('2026-06-01+00'), null);
  assert.equal(createCode('2026-06-01 08:00:00.000456+00'), 'ok');
  assert.equal(createCode('2026-06-01 07:59:59.999999+00'), 'cannot_finish');
  assert.equal(createCode('2026-06-01T08:00:00.000001+00:00'), 'ok');
  assert.equal(pickReason('2026-06-01 08:00:00.123456+00'), 'sent');
  const stamp = pickSendBatch({
    campaigns: [campaign('pg', 'site-pg', 1)],
    now: Date.parse('2026-06-04T08:00:00.000Z'), perTickMax: 5, shareBySite: { 'site-pg': 5 },
    recentBySite: { 'site-pg': { 'pg-0@example.invalid': '2026-06-03T08:00:00.123456+00:00' } },
  });
  assert.equal(stamp.skipped[0].reason, 'deferred');
});

test('hostile inputs never throw from an exported function', () => {
  const boom = () => { throw new Error('boom'); };
  const getter = { get campaigns() { return boom(); }, get now() { return boom(); }, get pending() { return boom(); },
    get recipientCount() { return boom(); }, get secret() { return boom(); }, get campaignId() { return boom(); } };
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  const trap = new Proxy({}, { get: boom, has: boom, ownKeys: boom, getOwnPropertyDescriptor: boom });
  for (const input of [getter, proxy, trap]) {
    assert.doesNotThrow(() => estimateFinish(input));
    assert.deepEqual(estimateFinish(input).finishAt, null);
    assert.doesNotThrow(() => checkCreate(input));
    assert.equal(checkCreate(input).ok, false);
    assert.doesNotThrow(() => pickSendBatch(input));
    assert.deepEqual(pickSendBatch(input).send, []);
    assert.doesNotThrow(() => unsubscribeTokenFor(input));
    assert.equal(unsubscribeTokenFor(input), null);
    assert.equal(verifyUnsubscribeToken('x', input), false);
    assert.doesNotThrow(() => chunkRecipients(input));
    assert.doesNotThrow(() => chunkRecipients(input, input));
  }
  assert.deepEqual(chunkRecipients(proxy), []);
  assert.deepEqual(chunkRecipients(new Proxy([], { get: boom })), []);
  const now = Date.parse('2026-06-01T08:00:00.000Z');
  const hostile = { id: 'h', siteId: 's', get recipients() { return boom(); } };
  assert.doesNotThrow(() => pickSendBatch({ campaigns: [hostile], now, perTickMax: 5 }));
  assert.doesNotThrow(() => pickSendBatch({ campaigns: [campaign('h', 's', 1)], now, perTickMax: 5, shareBySite: { s: 5 }, recentBySite: trap, lastSentByEmail: proxy }));
  assert.doesNotThrow(() => pickSendBatch({ campaigns: [campaign('h', 's', 1)], now, perTickMax: 5, shareBySite: trap }));
  assert.doesNotThrow(() => verifyUnsubscribeToken(Symbol('t'), { secret: 'x'.repeat(20), campaignId: 'a', recipientId: 'b' }));
});

test('a ledger value that is not a readable stamp counts as recent', () => {
  const now = Date.parse('2026-06-04T08:00:00.000Z');
  const email = 'led-0@example.invalid';
  const run = (extra) => pickSendBatch({
    campaigns: [campaign('led', 'site-led', 1)], now, perTickMax: 5, shareBySite: { 'site-led': 5 }, ...extra,
  });
  for (const value of [true, false, 7n, {}, { at: {} }, { at: null }, { at: true }, [], ['2026-01-01'], 'sometime']) {
    assert.equal(run({ recentBySite: { 'site-led': { [email]: value } } }).skipped[0]?.reason, 'deferred', String(typeof value) + JSON.stringify(value, (k, v) => (typeof v === 'bigint' ? 'big' : v)));
    assert.equal(run({ lastSentByEmail: { [email]: value } }).skipped[0]?.reason, 'deferred', String(typeof value));
    assert.equal(run({ lastSentByEmail: { 'site-led': { [email]: value } } }).skipped[0]?.reason, 'deferred', String(typeof value));
  }
  for (const value of [undefined, null, '', '   ']) {
    assert.equal(run({ recentBySite: { 'site-led': { [email]: value } } }).send.length, 1, String(value));
  }
  assert.equal(run({ recentBySite: { 'site-led': { [email]: '2026-05-01' } } }).send.length, 1);
});
