// Brevo webhook: enqueue and answer, then the disk. One process, one data dir.
import test from 'node:test';
import assert from 'node:assert/strict';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-email-webhook-'));
process.env.APP_DATA_DIR = dataDir;
delete process.env.BREVO_API_KEY;

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const store = await import('../data/email-store.js');
const auth = await import('../lib/email-site-auth.js');
const unsub = await import('../lib/email-unsubscribe.js');
const { createEmailLog, emailEventFeedActive } = await import('../lib/email-log.js');
const { createBrevoWebhook, emailWebhookIdle } = await import('../lib/email-webhook.js');
const { createEmailQuota, memoryLedgerStore } = await import('../lib/email-quota.js');
const relay = await import('../lib/email-relay.js');

const NOW = Date.parse('2026-11-05T10:00:00Z');
const log = createEmailLog({ flushMs: 0, dir: join(dataDir, 'email-log'), now: () => NOW });

function webhook(extra = {}) {
  return createBrevoWebhook({ log, now: () => NOW, enabled: () => true, ...extra });
}

function seed(id, siteId, providerMessageId = '') {
  log.appendMessage({
    id,
    siteId,
    kind: 'campaign',
    to: 'reader@example.com',
    providerMessageId,
    status: 'accepted',
    createdAt: '2026-11-05T10:00:00.000Z',
  });
}

test('a duplicate event is stored once', () => {
  const own = createEmailLog({ flushMs: 0, dir: join(dataDir, 'dup-log'), now: () => NOW });
  own.appendMessage({ id: 'msg_dup', siteId: 'site_a', kind: 'campaign', to: 'reader@example.com', status: 'accepted', createdAt: '2026-11-05T10:00:00.000Z' });
  const hook = createBrevoWebhook({ log: own, now: () => NOW, enabled: () => true });
  const body = { event: 'delivered', id: 'evt-1', messageId: 'msg_dup', email: 'reader@example.com', ts: NOW / 1000 };
  assert.equal(hook.handle(body).status, 200);
  assert.equal(hook.handle(body).body.accepted, 0, 'same event id');
  assert.equal(hook.handle({ event: 'delivered', messageId: 'msg_dup', email: 'reader@example.com', ts: NOW / 1000 }).body.accepted, 0, 'same message, event and time');
  assert.equal(own.pendingEvents(), 1);
  own.flushEvents();
  const file = readdirSync(join(dataDir, 'dup-log')).find((name) => name.startsWith('events-'));
  const lines = readFileSync(join(dataDir, 'dup-log', file), 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(lines.length, 1);
});

test('a complaint for another site does not change this site', () => {
  seed('msg_b', 'site_b', '<b@example.invalid>');
  const before = log.siteTotals('site_a').complaints;
  const hook = webhook();
  const result = hook.handle({
    event: 'complaint',
    id: 'evt-foreign',
    messageId: 'msg_b',
    email: 'reader@example.com',
    tags: ['cms', 'site_a', 'campaign'],
    'X-Mailin-custom': 'site:site_a|campaign|msg_b',
    ts: NOW / 1000,
  });
  assert.equal(result.status, 200);
  log.flushEvents();
  assert.equal(log.siteTotals('site_a').complaints, before);
  assert.equal(log.siteTotals('site_b').complaints, 1);
  const unknown = hook.handle({
    event: 'hard_bounce',
    id: 'evt-unknown',
    messageId: 'msg_missing',
    email: 'lost@example.com',
    tags: ['cms', 'site_a'],
    ts: NOW / 1000 + 1,
  });
  assert.equal(unknown.body.accepted, 1);
  log.flushEvents();
  const file = readdirSync(join(dataDir, 'email-log')).find((name) => name.startsWith('events-'));
  const rows = readFileSync(join(dataDir, 'email-log', file), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const unmatched = rows.find((row) => row.messageId === 'msg_missing');
  assert.equal(unmatched.siteId, '');
  assert.equal(store.readEmailSuppressions().site_a, undefined);
});

test('a hard bounce writes one suppression row and a second bounce adds none', async () => {
  seed('msg_hb', 'site_c');
  const hook = webhook();
  const first = { event: 'hard_bounce', id: 'evt-hb', messageId: 'msg_hb', email: 'gone@example.com', ts: NOW / 1000 };
  assert.equal(hook.handle(first).body.accepted, 1);
  assert.equal(hook.handle(first).body.accepted, 0);
  await emailWebhookIdle();
  const rows = () => Object.keys(store.readEmailSuppressions().site_c || {});
  assert.deepEqual(rows(), ['gone@example.com']);
  hook.handle({ event: 'hard_bounce', id: 'evt-hb-2', messageId: 'msg_hb', email: 'gone@example.com', ts: NOW / 1000 + 5 });
  await emailWebhookIdle();
  assert.deepEqual(rows(), ['gone@example.com']);
});

test('an unsubscribed event removes the contact row once', async () => {
  seed('msg_un', 'site_d');
  await unsub.putEmailContact('site_d', 'list@example.com', { source: 'import' });
  const hook = webhook();
  const body = { event: 'unsubscribed', id: 'evt-un', messageId: 'msg_un', email: 'list@example.com', ts: NOW / 1000 };
  hook.handle(body);
  await emailWebhookIdle();
  assert.equal(unsub.contactRow('site_d', 'list@example.com'), null);
  hook.handle(body);
  await emailWebhookIdle();
  assert.equal(unsub.contactRow('site_d', 'list@example.com'), null);
  assert.equal(store.readEmailSuppressions().site_d['list@example.com'].source, 'unsubscribed');
});

test('skipping the unsubscribe handler leaves the contact row', async () => {
  seed('msg_skip', 'site_e');
  await unsub.putEmailContact('site_e', 'stay@example.com', { source: 'import' });
  const hook = webhook();
  hook.handle(
    { event: 'unsubscribed', id: 'evt-skip', messageId: 'msg_skip', email: 'stay@example.com', ts: NOW / 1000 },
    { skipUnsubscribe: true },
  );
  await emailWebhookIdle();
  assert.ok(unsub.contactRow('site_e', 'stay@example.com'));
});

test('the handler answers without waiting, and the event-loop delay stays under 50 ms', async () => {
  const fake = { appendEvent() { return { queued: true }; }, readIndex() { return { messages: new Map(), byProvider: new Map() }; } };
  const hook = createBrevoWebhook({ log: fake, now: () => NOW, enabled: () => true });
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  const seconds = 3;
  let n = 0;
  for (let second = 0; second < seconds; second += 1) {
    const started = performance.now();
    for (let i = 0; i < 200; i += 1) {
      n += 1;
      const result = hook.handle({
        events: [{ event: 'delivered', id: `load-${n}`, email: 'load@example.com', 'message-id': `<${n}@example.invalid>`, ts: NOW / 1000 }],
      }, { bytes: 200 });
      assert.equal(result.status, 200);
    }
    const wait = 1000 - (performance.now() - started);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  }
  histogram.disable();
  const p99 = histogram.percentile(99) / 1e6;
  assert.ok(p99 < 50, `p99 event-loop delay ${p99.toFixed(2)} ms`);
  assert.equal(n, 600);
});

test('handling events does not turn the event feed on', () => {
  const hook = webhook();
  hook.handle({ event: 'delivered', id: 'evt-feed', messageId: 'msg_dup', ts: NOW / 1000 + 9 });
  assert.equal(emailEventFeedActive(), false);
  const source = readFileSync(join(root, 'lib/email-webhook.js'), 'utf8');
  assert.equal(source.includes('markEmailEventFeed'), false);
});

test('double opt-in defaults to true', () => {
  assert.equal(store.defaultEmailSettings().doubleOptIn, true);
  const flipped = { ...store.defaultEmailSettings(), doubleOptIn: false };
  assert.throws(() => assert.equal(flipped.doubleOptIn, true));
});

test('every marketing-class mail the relay builds carries List-Unsubscribe', async () => {
  const site = {
    id: 'site_shop',
    site_key: 'pk-shop',
    domain: 'shop.example.com',
    name: 'Example Shop',
    features: { emailMarketing: true, ecommerce: true },
    clientAdmin: { email: 'owner@example.com' },
  };
  await store.saveEmailSettings({
    enabled: true,
    rollout: { mode: 'allowlist', siteIds: [site.id] },
    brevo: { planTier: 'starter', termsConfirmedAt: '2026-10-23' },
  });
  await auth.issuePending(site.id, { now: NOW });
  const key = store.readEmailSiteKeys()[site.id].pending.key;
  await auth.confirmProvision(key, { now: NOW });
  await store.patchEmailSite(site.id, { dpa: { acceptedAt: '2026-10-01T00:00:00.000Z', version: 'v1' } });
  const quota = createEmailQuota({ store: memoryLedgerStore(), settings: () => store.readEmailSettings() });
  const calls = [];
  const brevo = {
    brevoConfigured: () => true,
    sendBrevoEmail: async (payload) => {
      calls.push(payload);
      return { providerMessageId: `<m${calls.length}@example.invalid>`, mode: 'brevo' };
    },
  };
  const relayLog = createEmailLog({ flushMs: 0, dir: join(dataDir, 'relay-log'), now: () => NOW });
  const sender = { legalName: 'Example Shop AS', orgNumber: '000 000 000', address: '1 Example Street', email: 'post@shop.example.com' };
  const kinds = ['welcome', 'cart-recovery', 'review-request', 'winback', 'campaign'];
  for (const [index, kind] of kinds.entries()) {
    const result = await relay.relaySend(site, {
      kind,
      ref: `ref_${kind}`,
      step: 1,
      to: { email: `buyer${index}@example.com`, name: 'Buyer' },
      subject: 'A note from the shop',
      html: '<p>Hello</p><p><a href="https://shop.example.com/cart">Cart</a> <a href="{{unsubscribeUrl}}">Stop</a></p>',
      text: 'Hello https://shop.example.com/cart {{unsubscribeUrl}}',
      replyTo: 'post@shop.example.com',
      consent: { basis: 'explicit', scope: kind, grade: 'checkout', at: '2026-11-05T09:00:00.000Z', textHash: 'sha256:ab' },
      sender,
      brand: { name: 'Example Shop', accent: '#112233' },
    }, { now: NOW, emailKey: key, deps: { settings: store.readEmailSettings(), brevo, log: relayLog, quota } });
    assert.equal(result.status, 200, `${kind} ${JSON.stringify(result.body)}`);
  }
  assert.ok(calls.length > 0);
  assert.equal(calls.length, kinds.length);
  for (const payload of calls) {
    assert.match(payload.headers['List-Unsubscribe'], /^<https?:\/\/.+>$/);
    assert.equal(payload.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
  }
});
