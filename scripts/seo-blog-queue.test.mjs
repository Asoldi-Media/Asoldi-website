// Blog queue statuses are append-only, and a post only moves along the allowed edges.
// Every business is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-seo-blog-queue-'));
process.env.APP_DATA_DIR = dataDir;
process.env.DATA_DIR = dataDir;

const { createSeoOpsStore } = await import('../lib/seo-ops/store.js');
const queue = await import('../lib/seo-ops/blog-queue.js');

const DAY = 24 * 60 * 60 * 1000;
const T0 = '2026-03-02T10:00:00.000Z';
const at = (iso) => iso;

function queued(extra = {}) {
  return queue.newQueuedPost({ id: 'post-1', siteKey: 'site-a', keyword: 'kafé', at: T0, ...extra });
}

test('statuses follow the allowed edges, and a sign-off is the only way out of pending-asoldi', () => {
  let item = queued();
  item = queue.withBlogStatus(item, 'drafting', { at: at('2026-03-02T11:00:00.000Z') });
  item = queue.withBlogStatus(item, 'pending-asoldi', { at: at('2026-03-02T12:00:00.000Z') });
  assert.throws(() => queue.withBlogStatus(item, 'ready', { at: T0 }), /cannot move/);
  item = queue.signOffBlogPost(item, { at: '2026-03-03T09:00:00.000Z', by: 'Ada' });
  assert.equal(item.status, 'ready-client');
  assert.equal(item.statuses.at(-1).reason, 'sign-off:Ada');
  const signed = queue.signOffBlogPost(
    queue.withBlogStatus(queue.withBlogStatus(queued({ id: 'signed' }), 'drafting', { at: T0 }), 'pending-asoldi', { at: T0 }),
    { at: '2026-03-03T09:00:00.000Z', name: 'Ada Kontroll', role: 'redaktør' },
  );
  assert.deepEqual(signed.signOff, { name: 'Ada Kontroll', role: 'redaktør', at: '2026-03-03T09:00:00.000Z' });
  assert.equal(signed.statuses.at(-1).reason, 'sign-off:Ada Kontroll');
  item = queue.withBlogStatus(item, 'delivered', { at: '2026-03-04T09:00:00.000Z' });
  const published = queue.withBlogStatus(item, 'published', { at: '2026-03-04T10:00:00.000Z' });
  const waiting = queue.withBlogStatus(item, 'pending-client', { at: '2026-03-04T10:00:00.000Z' });
  const acked = queue.withBlogStatus(item, 'ack-failed', { at: '2026-03-04T10:00:00.000Z' });
  assert.deepEqual([published.status, waiting.status, acked.status], ['published', 'pending-client', 'ack-failed']);
  assert.throws(() => queue.withBlogStatus(published, 'queued', { at: T0 }), /cannot move/);
  assert.deepEqual(published.statuses.map((entry) => entry.status), ['queued', 'drafting', 'pending-asoldi', 'ready-client', 'delivered', 'published']);
});

test('a ready post can be delivered, and drafting can fail or become ready', () => {
  const ready = queue.withBlogStatus(queue.withBlogStatus(queued(), 'drafting', { at: T0 }), 'ready', { at: T0 });
  assert.equal(queue.withBlogStatus(ready, 'delivered', { at: T0 }).status, 'delivered');
  assert.equal(queue.withBlogStatus(ready, 'stopped', { at: T0 }).status, 'stopped');
  assert.equal(queue.withBlogStatus(ready, 'expired', { at: T0 }).status, 'expired');
  const drafting = queue.withBlogStatus(queued(), 'drafting', { at: T0 });
  assert.equal(queue.withBlogStatus(drafting, 'failed', { at: T0 }).status, 'failed');
  assert.throws(() => queue.withBlogStatus(queued(), 'published', { at: T0 }), (error) => error.code === 'invalid-transition');
});

test('an undelivered post expires 14 days after it was created, and a delivered one does not', () => {
  const now = Date.parse('2026-04-01T10:00:00.000Z');
  const old = new Date(now - 14 * DAY).toISOString();
  const fresh = new Date(now - 14 * DAY + 60_000).toISOString();
  const items = queue.expireUndelivered([
    { ...queued(), id: 'old', createdAt: old, status: 'ready', statuses: [{ status: 'queued', at: old }, { status: 'ready', at: old }] },
    { ...queued(), id: 'fresh', createdAt: fresh, status: 'queued', statuses: [{ status: 'queued', at: fresh }] },
    { ...queued(), id: 'out', createdAt: old, status: 'delivered', statuses: [{ status: 'delivered', at: old }] },
  ], now, 14);
  assert.deepEqual(items.map((item) => item.status), ['expired', 'queued', 'delivered']);
  const stopped = queue.stopUndelivered(items, new Date(now).toISOString());
  assert.equal(stopped.find((item) => item.id === 'fresh').status, 'stopped');
  assert.equal(stopped.find((item) => item.id === 'out').status, 'delivered');
});

test('keyword rotation waits 30 days and allows at most two uses in 90 days', () => {
  const now = Date.parse('2026-06-01T10:00:00.000Z');
  const post = (keyword, daysAgo, status = 'ready') => ({
    keyword, createdAt: new Date(now - daysAgo * DAY).toISOString(), status,
  });
  assert.equal(queue.keywordBlock('kafé', [post('Kafé', 10)], now), 'cooldown-30d');
  for (const status of ['queued', 'ready', 'delivered', 'pending-client', 'pending-asoldi', 'ready-client', 'drafting']) {
    assert.equal(queue.keywordBlock('kafé', [post('Kafé', 40, status)], now), 'cooldown-30d', status);
  }
  assert.equal(queue.keywordBlock('kafé', [post('Kafé', 30, 'published')], now), '');
  const publishedLate = {
    keyword: 'kafé', status: 'published', createdAt: new Date(now - 40 * DAY).toISOString(),
    statuses: [{ status: 'published', at: new Date(now - 2 * DAY).toISOString() }],
  };
  assert.equal(queue.keywordBlock('kafé', [publishedLate], now), 'cooldown-30d');
  const acked = {
    keyword: 'kafé', status: 'ack-failed', createdAt: new Date(now - 40 * DAY).toISOString(),
    statuses: [{ status: 'ack-failed', at: new Date(now - 3 * DAY).toISOString() }],
  };
  assert.equal(queue.keywordBlock('kafé', [acked], now), 'cooldown-30d');
  assert.equal(queue.keywordBlock('lunsj', [post('lunsj', 40, 'published'), post('lunsj', 60, 'published')], now), 'cap-90d');
  assert.equal(queue.keywordBlock('ozempic', [], now), 'regulated');
  assert.equal(queue.pickBlogKeyword(['Kafé', 'lunsj', 'blåbær'], [post('Kafé', 5)], now), 'lunsj');
  assert.equal(queue.pickBlogKeyword(['kafé'], [post('Kafé', 5)], now), '');
  assert.equal(queue.pickBlogKeyword(['ozempic', 'blåbær'], [], now), 'blåbær');
  assert.equal(queue.pickBlogKeyword(['blaabaer'], [post('blåbær', 5)], now), 'blaabaer');
});

test('one post per Oslo week, and the rolling week is a different rule', () => {
  const monday = Date.parse('2026-03-02T08:00:00.000Z');
  const sundayNight = Date.parse('2026-03-08T20:00:00.000Z');
  const nextMonday = Date.parse('2026-03-08T23:30:00.000Z');
  assert.equal(queue.osloWeekKey(monday), queue.osloWeekKey(sundayNight));
  assert.notEqual(queue.osloWeekKey(sundayNight), queue.osloWeekKey(nextMonday));
  const made = [{ createdAt: new Date(monday).toISOString(), status: 'published' }];
  assert.equal(queue.blogCadenceAllows(made, sundayNight, 1), false);
  assert.equal(queue.blogCadenceAllows(made, nextMonday, 1), false, 'a new Oslo week inside the 167h gap is still too soon');
  const weekGap = queue.minBlogGapMs(1);
  assert.equal(queue.blogCadenceAllows(made, monday + weekGap, 1), true);
  assert.equal(queue.blogCadenceAllows([], monday, 0), false);
  const gap = queue.minBlogGapMs(3);
  assert.equal(gap, 2 * DAY, '3/week waits two days; 55h is not a daily tick and would drop under 3/week');
  assert.equal(weekGap, 7 * DAY - 60 * 60 * 1000, '1/week is 168 hours minus 1 hour');
  assert.equal(queue.blogCadenceAllows(made, monday + gap - 1, 3), false);
  assert.equal(queue.blogCadenceAllows(made, monday + gap, 3), true);
  const failed = [{ createdAt: new Date(monday).toISOString(), status: 'failed', keyword: 'kafé' }];
  const expired = [{ createdAt: new Date(monday).toISOString(), status: 'expired', keyword: 'kafé' }];
  assert.equal(queue.blogCadenceAllows(failed, monday + 60 * 60 * 1000, 1), false, 'a failed draft blocks the next one for 24 hours');
  assert.equal(queue.blogCadenceAllows(failed, monday + 25 * 60 * 60 * 1000, 1), false, 'after the backoff the failure still takes the weekly slot');
  assert.equal(queue.blogCadenceAllows(failed, monday + 8 * DAY, 1), true);
  assert.equal(queue.blogCadenceAllows(expired, monday + 60 * 60 * 1000, 1), true);
  assert.equal(queue.keywordBlock('kafé', failed, monday + DAY), '');
  assert.equal(queue.keywordBlock('kafé', expired, monday + DAY), '');
});

test('a delivered post that is not acknowledged in 14 days becomes ack-failed and loses its html', () => {
  const now = Date.parse('2026-06-01T10:00:00.000Z');
  const oldAt = new Date(now - 14 * DAY).toISOString();
  const freshAt = new Date(now - 13 * DAY).toISOString();
  const aged = queue.withBlogStatus(queue.withBlogStatus(queued({ id: 'aged', at: oldAt }), 'drafting', { at: oldAt }), 'ready', { at: oldAt });
  const delivered = { ...queue.withBlogStatus(aged, 'delivered', { at: oldAt }), html: '<p>Lang</p>', slug: 'lang', contentHash: 'abc123' };
  const fresh = queue.withBlogStatus(queued({ id: 'fresh', at: freshAt }), 'drafting', { at: freshAt });
  const kept = { ...queue.withBlogStatus(queue.withBlogStatus(fresh, 'ready', { at: freshAt }), 'delivered', { at: freshAt }), html: '<p>Ny</p>', slug: 'ny', contentHash: 'def456' };
  const items = queue.expireUnacked([delivered, kept], now);
  assert.equal(items[0].status, 'ack-failed');
  assert.equal(items[0].html, '');
  assert.equal(items[0].slug, 'lang');
  assert.equal(items[0].contentHash, 'abc123');
  assert.equal(items[1].status, 'delivered');
  assert.equal(items[1].html, '<p>Ny</p>');
});

test('a pending-client post expires after 60 days', () => {
  const now = Date.parse('2026-06-01T10:00:00.000Z');
  const freshAt = new Date(now - 59 * DAY).toISOString();
  const oldAt = new Date(now - 60 * DAY).toISOString();
  let fresh = queue.newQueuedPost({ id: 'fresh', siteKey: 'site-a', keyword: 'kafé', at: freshAt });
  fresh = queue.withBlogStatus(fresh, 'drafting', { at: freshAt });
  fresh = queue.withBlogStatus(fresh, 'pending-asoldi', { at: freshAt });
  fresh = queue.withBlogStatus(fresh, 'ready-client', { at: freshAt });
  fresh = queue.withBlogStatus(fresh, 'delivered', { at: freshAt });
  fresh = queue.withBlogStatus(fresh, 'pending-client', { at: freshAt });
  let old = queue.newQueuedPost({ id: 'old', siteKey: 'site-a', keyword: 'lunsj', at: oldAt });
  for (const status of ['drafting', 'pending-asoldi', 'ready-client', 'delivered', 'pending-client']) {
    old = queue.withBlogStatus(old, status, { at: oldAt });
  }
  const items = queue.expirePendingClient([fresh, old], now);
  assert.equal(items[0].status, 'pending-client');
  assert.equal(items[1].status, 'expired');
  assert.equal(items[1].statuses.at(-1).reason, 'pending-client-60d');
});

test('the store keeps a status history that a later write tried to replace', async () => {
  const store = createSeoOpsStore();
  const key = 'site-history';
  await store.updateSite(key, (doc) => {
    doc.blogQueue.push(queued({ id: 'kept' }));
  });
  await store.updateSite(key, (doc) => {
    const item = doc.blogQueue[0];
    item.status = 'ready';
    item.statuses = [{ status: 'ready', at: '2026-03-03T00:00:00.000Z' }];
    item.updatedAt = '2026-03-03T00:00:00.000Z';
  });
  const saved = store.readSite(key).blogQueue[0];
  assert.equal(saved.status, 'ready');
  assert.equal(saved.statuses[0].status, 'queued');
  assert.equal(saved.statuses.at(-1).status, 'ready');
  assert.ok(saved.statuses.length >= 2);
});

test('an unreadable or future time, or an unknown status, blocks the keyword and takes a cadence slot', () => {
  const now = Date.parse('2026-06-01T10:00:00.000Z');
  const future = new Date(now + DAY).toISOString();
  const old = new Date(now - 40 * DAY).toISOString();
  const row = (extra) => ({ keyword: 'kafé', ...extra });
  assert.equal(queue.keywordBlock('kafé', [row({ status: 'published', createdAt: future })], now), 'cooldown-30d');
  assert.equal(queue.keywordBlock('kafé', [row({ status: 'mystery', createdAt: old })], now), 'cooldown-30d');
  // A finished row with no readable time at all holds nothing (see the test for finished rows below).
  assert.equal(queue.keywordBlock('kafé', [row({ status: 'published', createdAt: 'not-a-date' })], now), '');
  assert.equal(queue.keywordBlock('kafé', [row({ status: 'stopped', createdAt: 'not-a-date' })], now), '');
  assert.equal(queue.blogCadenceAllows([row({ status: 'published', createdAt: 'not-a-date' })], now, 1), true);
  assert.equal(queue.blogCadenceAllows([row({ status: 'ready', createdAt: 'not-a-date' })], now, 1), false);
  assert.equal(queue.blogCadenceAllows([row({ status: 'ready', createdAt: future })], now, 1), false);
  assert.equal(queue.blogCadenceAllows([row({ status: 'mystery', createdAt: old })], now, 1), false);
  assert.equal(queue.blogCadenceAllows([row({ status: 'ready', createdAt: old })], now, 1), true);
});

test('a ready post with an unreadable createdAt expires', () => {
  const now = Date.parse('2026-06-01T10:00:00.000Z');
  const fresh = new Date(now - DAY).toISOString();
  const items = queue.expireUndelivered([
    { id: 'bad', status: 'ready', keyword: 'kafé', createdAt: 'not-a-date', statuses: [{ status: 'ready', at: 'not-a-date' }] },
    { id: 'queued-bad', status: 'queued', keyword: 'lunsj', createdAt: '', statuses: [{ status: 'queued', at: '' }] },
    { id: 'fresh', status: 'ready', keyword: 'brød', createdAt: fresh, statuses: [{ status: 'ready', at: fresh }] },
    { id: 'future', status: 'ready', keyword: 'kake', createdAt: new Date(now + DAY).toISOString(), statuses: [{ status: 'ready', at: fresh }] },
  ], now, 14);
  assert.equal(items.find((item) => item.id === 'bad').status, 'expired');
  assert.equal(items.find((item) => item.id === 'queued-bad').status, 'expired');
  assert.equal(items.find((item) => item.id === 'fresh').status, 'ready');
  assert.equal(items.find((item) => item.id === 'future').status, 'ready');
});

test('a post with no status blocks its keyword and takes a cadence slot', () => {
  const now = Date.parse('2026-06-01T10:00:00.000Z');
  const old = new Date(now - 40 * DAY).toISOString();
  const missing = { keyword: 'kafé', createdAt: old };
  assert.equal(queue.keywordBlock('kafé', [missing], now), 'cooldown-30d');
  assert.equal(queue.blogCadenceAllows([missing], now, 1), false);
  assert.equal(queue.keywordBlock('kafé', [{ ...missing, status: '' }], now), 'cooldown-30d');
  assert.equal(queue.keywordBlock('kafé', [{ ...missing, status: null }], now), 'cooldown-30d');
  assert.equal(queue.blogCadenceAllows([{ ...missing, status: 2 }], now, 1), false);
});

test('a delivered post with an unreadable time becomes ack-failed', () => {
  const now = Date.parse('2026-06-01T10:00:00.000Z');
  const item = {
    id: 'bad-ack', status: 'delivered', keyword: 'kafé', html: '<p>hold</p>',
    createdAt: 'not-a-date', updatedAt: '', statuses: [{ status: 'delivered', at: 'not-a-date' }],
  };
  const [next] = queue.expireUnacked([item], now);
  assert.equal(next.status, 'ack-failed');
  assert.equal(next.html, '');
  assert.equal(next.statuses.at(-1).reason, 'ack-timeout');
});

test('a pending-client post with an unreadable time expires', () => {
  const now = Date.parse('2026-06-01T10:00:00.000Z');
  const item = {
    id: 'bad-wait', status: 'pending-client', keyword: 'kafé',
    createdAt: '', updatedAt: '', statuses: [{ status: 'pending-client', at: '' }],
  };
  const [next] = queue.expirePendingClient([item], now);
  assert.equal(next.status, 'expired');
  assert.equal(next.statuses.at(-1).reason, 'pending-client-60d');
});

test('a queued post with no draft is failed after 15 minutes', () => {
  const now = Date.parse('2026-06-01T10:00:00.000Z');
  const old = new Date(now - 16 * 60 * 1000).toISOString();
  const recent = new Date(now - 10 * 60 * 1000).toISOString();
  const drafted = new Date(now - 60 * 60 * 1000).toISOString();
  const items = queue.failOrphanedQueued([
    { id: 'stuck', status: 'queued', keyword: 'kafé', title: '', html: '', createdAt: old, statuses: [{ status: 'queued', at: old }] },
    { id: 'young', status: 'queued', keyword: 'lunsj', title: '', html: '', createdAt: recent, statuses: [{ status: 'queued', at: recent }] },
    { id: 'has-draft', status: 'queued', keyword: 'brød', title: 'Utkast', html: '', createdAt: drafted, statuses: [{ status: 'queued', at: drafted }] },
  ], now, new Date(now).toISOString());
  const stuck = items.find((item) => item.id === 'stuck');
  assert.equal(stuck.status, 'failed');
  assert.equal(stuck.statuses.at(-1).reason, 'orphan-queued');
  assert.equal(items.find((item) => item.id === 'young').status, 'queued');
  assert.equal(items.find((item) => item.id === 'has-draft').status, 'queued');
  assert.equal(queue.keywordBlock('kafé', items, now), '');
  assert.equal(queue.blogCadenceAllows(items.filter((item) => item.id === 'stuck'), now, 1), false);
});

test('a row with no usable status ages out, frees its keyword and slot, and a young one still holds them', () => {
  const now = Date.parse('2026-12-09T10:00:00.000Z');
  const young = new Date(now - 2 * DAY).toISOString();
  const old = '2026-01-01T00:00:00.000Z';
  const cases = [
    { keyword: 'kafé', createdAt: old },
    { keyword: 'kafé', status: 'weird', createdAt: old },
    { keyword: 'kafé', status: 7, createdAt: old },
    { keyword: 'kafé', status: null, createdAt: '', updatedAt: old },
    { keyword: 'kafé' },
    null,
    'garbage',
    42,
  ];
  for (const entry of cases) {
    const [next] = queue.expireUndelivered([entry], now, 14);
    assert.equal(queue.keywordBlock('kafé', [next], now), '', JSON.stringify(entry));
    assert.equal(queue.blogCadenceAllows([next], now, 1), true, JSON.stringify(entry));
    if (entry && typeof entry === 'object') {
      assert.equal(next.status, 'expired');
      assert.equal(next.statuses.at(-1).reason, 'unknown-status');
    }
  }
  for (const entry of [{ keyword: 'kafé', createdAt: young }, { keyword: 'kafé', status: 'weird', createdAt: young }]) {
    const [next] = queue.expireUndelivered([entry], now, 14);
    assert.equal(next, entry);
    assert.equal(queue.keywordBlock('kafé', [next], now), 'cooldown-30d');
    assert.equal(queue.blogCadenceAllows([next], now, 1), false);
  }
});

test('a fresh delivered or pending-client post keeps its text when its history time is unreadable', () => {
  const now = Date.parse('2026-12-09T10:00:00.000Z');
  const fresh = new Date(now - 60 * 1000).toISOString();
  const delivered = {
    id: 'garbled-ack', status: 'delivered', keyword: 'kafé', html: '<p>hold</p>',
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: fresh, statuses: [{ status: 'delivered', at: 'garbage' }],
  };
  const waiting = {
    id: 'garbled-wait', status: 'pending-client', keyword: 'lunsj', html: '<p>hold</p>',
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: fresh, statuses: [{ status: 'pending-client', at: 'garbage' }],
  };
  const [stillDelivered] = queue.expireUnacked([delivered], now);
  assert.equal(stillDelivered.status, 'delivered');
  assert.equal(stillDelivered.html, '<p>hold</p>');
  const [stillWaiting] = queue.expirePendingClient([waiting], now);
  assert.equal(stillWaiting.status, 'pending-client');
  assert.equal(stillWaiting.html, '<p>hold</p>');
});

test.after(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

test('a finished row with an unreadable createdAt neither blocks the slot nor locks the keyword for good', () => {
  const now = Date.parse('2026-06-01T10:00:00.000Z');
  const row = (status, extra = {}) => ({ id: `r-${status}`, keyword: 'kafé', status, createdAt: 'garbage', ...extra });
  for (const status of ['failed', 'stopped', 'published', 'ack-failed']) {
    for (const bare of [row(status), row(status, { updatedAt: 'garbage', statuses: [{ status, at: 'garbage' }] })]) {
      for (const cap of [1, 3, 7]) {
        assert.equal(queue.blogCadenceAllows([bare], now, cap), true, `${status} cap ${cap}`);
      }
      assert.equal(queue.keywordBlock('kafé', [bare], now), '', status);
      assert.equal(queue.keywordBlock('kafé', [bare], now + 400 * DAY), '', status);
    }
  }
  // An open row with the same damage still holds both (it expires on its own).
  for (const status of ['queued', 'ready', 'pending-asoldi', 'delivered', 'pending-client']) {
    // One damaged open row fills the single weekly slot; at the higher caps it takes one slot of several.
    assert.equal(queue.blogCadenceAllows([row(status)], now, 1), false, `${status} cap 1`);
    for (const cap of [3, 7]) {
      const full = Array.from({ length: cap }, (_, index) => ({ ...row(status), id: `open-${index}` }));
      assert.equal(queue.blogCadenceAllows(full, now, cap), false, `${status} cap ${cap}`);
    }
    assert.equal(queue.keywordBlock('kafé', [row(status)], now), 'cooldown-30d', status);
  }
});

test('a finished row with an unreadable createdAt counts from its next readable time', () => {
  const now = Date.parse('2026-06-01T10:00:00.000Z');
  const hoursAgo = (hours) => new Date(now - hours * 60 * 60 * 1000).toISOString();
  const row = (status, extra) => ({ id: `t-${status}`, keyword: 'kafé', status, createdAt: 'garbage', ...extra });
  // updatedAt placed a day ago: it takes the slot for the week and the cadence gap.
  for (const status of ['stopped', 'published', 'ack-failed', 'failed']) {
    const recent = row(status, { updatedAt: hoursAgo(24 + 1) });
    for (const cap of [1, 3]) assert.equal(queue.blogCadenceAllows([recent], now, cap), false, `${status} cap ${cap}`);
  }
  // The history time is used when both row times are unreadable.
  const viaHistory = row('stopped', { updatedAt: 'garbage', statuses: [{ status: 'queued', at: 'garbage' }, { status: 'stopped', at: hoursAgo(1) }] });
  assert.equal(queue.blogCadenceAllows([viaHistory], now, 3), false);
  // The same row 40 days ago takes no slot.
  const old = row('stopped', { updatedAt: new Date(now - 40 * DAY).toISOString() });
  for (const cap of [1, 3, 7]) assert.equal(queue.blogCadenceAllows([old], now, cap), true, `old cap ${cap}`);
  // A published row holds the keyword for 30 days from its own publish time, and no longer.
  const publishedAt = (days) => row('published', { statuses: [{ status: 'published', at: new Date(now - days * DAY).toISOString() }] });
  assert.equal(queue.keywordBlock('kafé', [publishedAt(10)], now), 'cooldown-30d');
  assert.equal(queue.keywordBlock('kafé', [publishedAt(31)], now), '');
  const ackedViaUpdated = row('ack-failed', { updatedAt: new Date(now - 5 * DAY).toISOString() });
  assert.equal(queue.keywordBlock('kafé', [ackedViaUpdated], now), 'cooldown-30d');
  assert.equal(queue.keywordBlock('kafé', [{ ...ackedViaUpdated, updatedAt: new Date(now - 31 * DAY).toISOString() }], now), '');
  // A stopped row never holds the keyword.
  assert.equal(queue.keywordBlock('kafé', [row('stopped', { updatedAt: hoursAgo(1) })], now), '');
  // A failed row with no readable createdAt still backs off 24 hours from its next readable time.
  const failedRecent = row('failed', { updatedAt: hoursAgo(2) });
  for (const cap of [1, 3, 7]) assert.equal(queue.blogCadenceAllows([failedRecent], now, cap), false, `failed cap ${cap}`);
});

test('a finished row with a future createdAt counts from its next readable time at or before now', () => {
  const now = Date.parse('2026-06-01T10:00:00.000Z');
  const updated = new Date(now - 10 * DAY).toISOString();
  const probe = { id: 'probe', keyword: 'kafé', status: 'published', createdAt: '2099-01-01T00:00:00.000Z', updatedAt: updated };
  // It takes no forced slot: a single weekly slot and a cap of three with two recent rows stay open.
  assert.equal(queue.blogCadenceAllows([probe], now, 1), true);
  const recent = [6, 4].map((days) => ({ id: `r-${days}`, keyword: 'lunsj', status: 'published', createdAt: new Date(now - days * DAY).toISOString() }));
  assert.equal(queue.blogCadenceAllows([...recent, probe], now, 3), true);
  // It counts from updatedAt: a day-old updatedAt holds the cadence gap, a ten-day-old one does not.
  const inside = { ...probe, updatedAt: new Date(now - DAY).toISOString() };
  assert.equal(queue.blogCadenceAllows([inside], now, 3), false);
  assert.equal(queue.blogCadenceAllows([inside], now, 1), false);
  const uses = queue.keywordUses([probe], 'kafé', now);
  assert.deepEqual(uses, { recent: 1, inWindow: 1, last: now - 10 * DAY });
  assert.equal(queue.keywordBlock('kafé', [probe], now), 'cooldown-30d');
  const oldProbe = { ...probe, updatedAt: new Date(now - 40 * DAY).toISOString() };
  assert.equal(queue.keywordBlock('kafé', [oldProbe], now), '');
  assert.deepEqual(queue.keywordUses([oldProbe], 'kafé', now), { recent: 0, inWindow: 1, last: now - 40 * DAY });
  // When every readable time is in the future, the first one is still used and the row holds a slot.
  const allFuture = { ...probe, updatedAt: '2099-02-01T00:00:00.000Z' };
  assert.equal(queue.blogCadenceAllows([allFuture], now, 1), false);
  assert.equal(queue.keywordBlock('kafé', [allFuture], now), 'cooldown-30d');
});

test('a finished row stamped up to a day ahead of now (clock skew) still counts as fresh', () => {
  const now = Date.parse('2026-06-01T10:00:00.000Z');
  const skewed = new Date(now + 2000).toISOString();
  const row = {
    id: 'skew',
    keyword: 'kafé',
    status: 'published',
    createdAt: skewed,
    updatedAt: skewed,
    statuses: [{ status: 'draft', at: new Date(now - 30 * DAY).toISOString() }],
  };
  for (const cap of [1, 3]) assert.equal(queue.blogCadenceAllows([row], now, cap), false, `cap ${cap}`);
  assert.deepEqual(queue.keywordUses([row], 'kafé', now), { recent: 1, inWindow: 1, last: now });
  assert.equal(queue.keywordBlock('kafé', [row], now), 'cooldown-30d');
  // A time more than a day ahead is not trusted: the row counts from its older readable time.
  const far = new Date(now + 2 * DAY).toISOString();
  const farRow = { ...row, createdAt: far, updatedAt: new Date(now - 40 * DAY).toISOString() };
  assert.equal(queue.keywordUses([farRow], 'kafé', now).recent, 0);
});

test('a publish entry far in the future counts from the row time without skew, a skewed one counts as now', () => {
  const now = Date.parse('2026-06-01T10:00:00.000Z');
  const row = (updatedDays, entryAt) => ({
    id: 'p',
    keyword: 'kafé',
    status: 'published',
    createdAt: '2099-01-01T00:00:00.000Z',
    updatedAt: new Date(now - updatedDays * DAY).toISOString(),
    statuses: [{ status: 'published', at: entryAt }],
  });
  const future = '2099-01-01T00:00:00.000Z';
  assert.equal(queue.keywordUses([row(10, future)], 'kafé', now).recent, 1);
  assert.equal(queue.keywordUses([row(40, future)], 'kafé', now).recent, 0);
  assert.equal(queue.keywordBlock('kafé', [row(40, future)], now), '');
  // The newest entry that is not ahead of now wins over a newer entry that is.
  const mixed = { ...row(40, future), statuses: [{ status: 'published', at: new Date(now - 5 * DAY).toISOString() }, { status: 'ack-failed', at: future }] };
  assert.equal(queue.keywordUses([mixed], 'kafé', now).recent, 1);
  // An entry a few seconds ahead counts as now.
  assert.equal(queue.keywordUses([row(40, new Date(now + 2000).toISOString())], 'kafé', now).recent, 1);
});

test('the one-day allowance for a time ahead of now holds at the edge and not a millisecond beyond', () => {
  const now = Date.parse('2026-06-01T10:00:00.000Z');
  const old = new Date(now - 40 * DAY).toISOString();
  const rowAt = (ms) => ({
    id: 'edge',
    keyword: 'kafé',
    status: 'published',
    createdAt: new Date(ms).toISOString(),
    updatedAt: new Date(ms).toISOString(),
    statuses: [{ status: 'draft', at: old }],
  });
  // Exactly one day ahead is trusted: it counts as now and holds its slot and the keyword.
  const edge = rowAt(now + DAY);
  assert.equal(queue.blogCadenceAllows([edge], now, 1), false);
  assert.equal(queue.blogCadenceAllows([edge], now, 3), false);
  assert.deepEqual(queue.keywordUses([edge], 'kafé', now), { recent: 1, inWindow: 1, last: now });
  // One millisecond more is not trusted: the row counts from its older readable time.
  const beyond = rowAt(now + DAY + 1);
  assert.equal(queue.blogCadenceAllows([beyond], now, 1), true);
  assert.equal(queue.blogCadenceAllows([beyond], now, 3), true);
  assert.deepEqual(queue.keywordUses([beyond], 'kafé', now), { recent: 0, inWindow: 1, last: now - 40 * DAY });
  // The same pair for a publish entry, with the row times far in the past.
  const entryAt = (ms) => ({
    id: 'entry',
    keyword: 'kafé',
    status: 'published',
    createdAt: old,
    updatedAt: new Date(now - 35 * DAY).toISOString(),
    statuses: [{ status: 'published', at: new Date(ms).toISOString() }],
  });
  assert.equal(queue.keywordUses([entryAt(now + DAY)], 'kafé', now).recent, 1);
  assert.equal(queue.keywordUses([entryAt(now + DAY + 1)], 'kafé', now).recent, 0);
});

test('with no usable publish entry the row counts from updatedAt before createdAt', () => {
  const now = Date.parse('2026-06-01T10:00:00.000Z');
  const row = (extra) => ({
    id: 'order',
    keyword: 'kafé',
    status: 'published',
    createdAt: new Date(now - 40 * DAY).toISOString(),
    updatedAt: new Date(now - 5 * DAY).toISOString(),
    statuses: [{ status: 'published', at: '2099-01-01T00:00:00.000Z' }],
    ...extra,
  });
  assert.equal(queue.keywordUses([row()], 'kafé', now).recent, 1);
  assert.equal(queue.keywordBlock('kafé', [row()], now), 'cooldown-30d');
  // Once updatedAt is old as well, the keyword is free again.
  assert.equal(queue.keywordUses([row({ updatedAt: new Date(now - 35 * DAY).toISOString() })], 'kafé', now).recent, 0);
});

test('a finished row with an unreadable createdAt is counted in the weekly, rolling and keyword counts', () => {
  const now = Date.parse('2026-06-01T10:00:00.000Z');
  const published = (id, extra) => ({ id, keyword: 'lunsj', status: 'published', ...extra });
  const at = (days) => new Date(now - days * DAY).toISOString();
  // Rolling count at cap 3: two valid rows plus a damaged one reach the cap.
  const valid = [published('v6', { createdAt: at(6), updatedAt: at(6) }), published('v4', { createdAt: at(4), updatedAt: at(4) })];
  const damaged = published('d', { createdAt: 'garbage', updatedAt: at(2.5) });
  assert.equal(queue.blogCadenceAllows(valid, now, 3), true);
  assert.equal(queue.blogCadenceAllows([...valid, damaged], now, 3), false);
  // The keyword use is counted in the window and is the last one.
  const uses = queue.keywordUses([{ keyword: 'kafé', status: 'published', createdAt: 'garbage', updatedAt: at(40) }], 'kafé', now);
  assert.equal(uses.inWindow, 1);
  assert.equal(uses.last, now - 40 * DAY);
  assert.equal(uses.recent, 0);
  // Weekly count at cap 1. The cadence gap is an hour short of seven days, so only a row from the
  // first hour of the Oslo week can reach the weekly count: it is late on Sunday 7 June, the row is early on Monday 1 June.
  const sunday = Date.parse('2026-06-07T21:50:00.000Z');
  const sameWeekAt = '2026-05-31T22:10:00.000Z';
  const previousWeekAt = '2026-05-31T21:50:00.000Z';
  assert.equal(queue.osloWeekKey(sunday), queue.osloWeekKey(Date.parse(sameWeekAt)));
  assert.notEqual(queue.osloWeekKey(sunday), queue.osloWeekKey(Date.parse(previousWeekAt)));
  assert.ok(sunday - Date.parse(sameWeekAt) >= queue.minBlogGapMs(1));
  const sameWeek = published('sw', { createdAt: 'garbage', updatedAt: sameWeekAt });
  assert.equal(queue.blogCadenceAllows([sameWeek], sunday, 1), false);
  assert.equal(queue.blogCadenceAllows([{ ...sameWeek, createdAt: '2099-01-01T00:00:00.000Z' }], sunday, 1), false);
  assert.equal(queue.blogCadenceAllows([published('pw', { createdAt: 'garbage', updatedAt: previousWeekAt })], sunday, 1), true);
  // A future createdAt on a row with a readable updatedAt in the rolling window counts it as well.
  const futureRow = published('f', { createdAt: '2099-01-01T00:00:00.000Z', updatedAt: at(3) });
  assert.equal(queue.blogCadenceAllows([valid[0], published('v5', { createdAt: at(5) }), futureRow], now, 3), false);
  assert.equal(queue.blogCadenceAllows([valid[0], published('v5', { createdAt: at(5) })], now, 3), true);
});

test('at seven posts a week the failure back-off of 24 hours is longer than the gap of 23 hours', () => {
  const now = Date.parse('2026-06-01T10:00:00.000Z');
  const hoursAgo = (hours) => new Date(now - hours * 60 * 60 * 1000).toISOString();
  assert.equal(queue.minBlogGapMs(7), 23 * 60 * 60 * 1000);
  const withStatus = (status, hours) => [{ id: 'x', keyword: 'kafé', status, createdAt: hoursAgo(hours) }];
  assert.equal(queue.blogCadenceAllows(withStatus('published', 22), now, 7), false, 'inside the gap');
  assert.equal(queue.blogCadenceAllows(withStatus('published', 23.5), now, 7), true, 'past the gap');
  assert.equal(queue.blogCadenceAllows(withStatus('failed', 23.5), now, 7), false, 'failed: still inside the back-off');
  assert.equal(queue.blogCadenceAllows(withStatus('failed', 24.5), now, 7), true, 'failed: past the back-off');
});

test('an unknown-status row with an unreadable createdAt ages from updatedAt', () => {
  const now = Date.parse('2026-12-09T10:00:00.000Z');
  const row = (updatedAt) => ({ id: 'odd', keyword: 'kafé', status: 'mystery', createdAt: 'bad', updatedAt });
  const young = row(new Date(now - 2 * DAY).toISOString());
  const [kept] = queue.expireUndelivered([young], now, 14);
  assert.equal(kept, young);
  assert.equal(queue.keywordBlock('kafé', [kept], now), 'cooldown-30d');
  assert.equal(queue.blogCadenceAllows([kept], now, 1), false);
  const [gone] = queue.expireUndelivered([row(new Date(now - 20 * DAY).toISOString())], now, 14);
  assert.equal(gone.status, 'expired');
  assert.equal(gone.statuses.at(-1).reason, 'unknown-status');
  assert.equal(queue.keywordBlock('kafé', [gone], now), '');
  assert.equal(queue.blogCadenceAllows([gone], now, 1), true);
});
