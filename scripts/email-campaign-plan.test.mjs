// Finish time inside Oslo sending hours, create refusals, chunking, and a round-robin
// tick that will not send the same recipient twice. No storage and no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chunkRecipients,
  checkCreate,
  estimateFinish,
  pickSendBatch,
  unsubscribeTokenFor,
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

test('copied ids drop control characters and stay within 200 characters', () => {
  const batch = pickSendBatch({
    campaigns: [{
      id: 'cmp\u0000',
      siteId: 'site-copy',
      status: 'running',
      recipients: [{ id: `${'a'.repeat(210)}\n`, email: 'copy@example.invalid', state: 'pending' }],
    }],
    now: Date.parse('2026-06-01T08:00:00.000Z'),
    perTickMax: 5,
    shareBySite: { 'site-copy': 5 },
  });
  assert.equal(batch.send.length, 1);
  assert.equal(batch.send[0].campaignId, 'cmp');
  assert.equal(batch.send[0].recipientId, 'a'.repeat(200));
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
