// The e-mail log keeps a list of listeners. The delivery guard (installed when its module loads)
// and a second listener each see one bounce once. A single-slot helper, the old behaviour, drops one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-email-listeners-'));
process.env.APP_DATA_DIR = dataDir;

const { createEmailLog, addEmailEventListener, setEmailEventListener, clearEmailEventListeners } = await import('../lib/email-log.js');
const guards = await import('../lib/delivery-guards.js');

const log = createEmailLog({ flushMs: 0, dir: join(dataDir, 'email-log') });

function message(id, kind) {
  log.appendMessage({
    id,
    siteId: 'site_a',
    kind,
    to: 'reader@example.com',
    status: 'accepted',
    createdAt: '2026-11-01T12:00:00.000Z',
  });
}

test('a bounce reaches the delivery guard and a second listener, each once', async () => {
  let second = 0;
  addEmailEventListener(() => { second += 1; });
  message('m-bounce', 'delivery:invoice');
  const stored = log.appendEvent({ messageId: 'm-bounce', t: 'hardBounce', at: '2026-11-01T12:00:01.000Z', siteId: 'site_a' });
  assert.ok(stored, 'the append itself still happens');
  assert.equal(second, 1);
  let bounce = 0;
  for (let i = 0; i < 20 && bounce !== 1; i += 1) {
    bounce = guards.guardStats({ dataDir }).kinds.invoice?.bounce || 0;
    if (bounce !== 1) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(bounce, 1);
  log.appendEvent({ messageId: 'm-bounce', t: 'delivered', at: '2026-11-01T12:00:02.000Z', siteId: 'site_a' });
  assert.equal(second, 2, 'a later event is a new call, not a replay of the bounce');
  assert.equal(guards.guardStats({ dataDir }).kinds.invoice?.bounce || 0, 1, 'a delivery is not a second bounce');
});

test('the same function is not added twice, a throw does not stop the others, and null clears the list', () => {
  clearEmailEventListeners();
  const order = [];
  const once = () => order.push('once');
  setEmailEventListener(once);
  setEmailEventListener(once);
  addEmailEventListener(() => { order.push('throw'); throw new Error('listener failed'); });
  addEmailEventListener(() => order.push('after'));
  message('m-order', 'welcome');
  assert.ok(log.appendEvent({ messageId: 'm-order', t: 'opened', at: '2026-11-01T12:01:00.000Z', siteId: 'site_a' }));
  assert.deepEqual(order, ['once', 'throw', 'after']);
  setEmailEventListener(null);
  log.appendEvent({ messageId: 'm-order', t: 'click', at: '2026-11-01T12:02:00.000Z', siteId: 'site_a' });
  assert.deepEqual(order, ['once', 'throw', 'after'], 'null clears the list');
});

test('a single-slot listener drops the first of two (the old behaviour)', () => {
  const slot = { fn: null };
  const set = (fn) => { slot.fn = typeof fn === 'function' ? fn : null; };
  let first = 0;
  let second = 0;
  set(() => { first += 1; });
  set(() => { second += 1; });
  slot.fn?.();
  assert.equal(first, 0, 'the first listener was replaced');
  assert.equal(second, 1);
  assert.equal(first + second, 1, 'a single slot cannot deliver the event twice');
});
