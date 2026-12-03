// The inbox-contract accept route with stand-ins for the store and the signer.
// 401 without credentials; an accept with the alternative index signs that alternative; a dual offer without an
// index changes nothing; a second accept is idempotent and signs nothing again.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const routes = await import('../lib/routes/inbox-contract-accept-routes.js');
const settings = await import('../data/automation-settings.js');

function setup({ dual = false, accept = true, salesUser = null, onRead = null } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'inbox-accept-'));
  if (accept) {
    const saved = settings.saveAutomationSettings({ inbox: { contractAccept: true } }, { dataDir, by: 'test' });
    assert.equal(saved.ok, true, JSON.stringify(saved.errors));
  }
  const state = {
    items: [{ id: 'inbox-1', kind: 'signed_contract', status: 'pending', salesClientId: 'c1' }],
    client: { id: 'c1', ownerId: 'rep-1', progression: {} },
    signCalls: [],
    updates: 0,
  };
  const deps = {
    getDataDir: () => dataDir,
    salesAuth: (req, res, next) => {
      const who = String(req.headers['x-test-user'] || '');
      if (!who) return res.status(401).json({ message: 'Unauthorized' });
      const built = typeof salesUser === 'function' ? salesUser(who) : salesUser;
      req.salesUser = built || { role: who === 'admin' ? 'admin' : 'sales', isAdmin: who === 'admin', userId: who, username: who };
      return next();
    },
    sales: { getSalesClientById: (id) => (id === state.client.id ? state.client : null) },
    listInboxItems: ({ kind }) => {
      if (onRead) onRead();
      return state.items.filter((item) => !kind || item.kind === kind);
    },
    updateInboxItem: (id, patch) => {
      state.updates += 1;
      Object.assign(state.items.find((item) => item.id === id), patch);
    },
    needsChoice: (_client, index) => dual && index === null,
    sign: async (clientId, options) => {
      state.signCalls.push({ clientId, ...options });
      state.client = { ...state.client, progression: { contractSigned: true }, chosen: options.alternativeIndex ?? null };
      return state.client;
    },
  };
  const app = express();
  routes.register(app, deps);
  return { app, state, dataDir };
}

async function serve(app, fn) {
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try { return await fn(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); }
}
const post = (base, path, { user, body } = {}) => fetch(base + path, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(user ? { 'x-test-user': user } : {}) },
  body: JSON.stringify(body || {}),
});
const PATH = '/api/admin/inbox/contracts/inbox-1/accept';

test('401 without credentials and nothing signed', async () => {
  const { app, state } = setup();
  await serve(app, async (base) => {
    assert.equal((await post(base, PATH)).status, 401);
  });
  assert.equal(state.signCalls.length, 0);
  assert.equal(state.items[0].status, 'pending');
});

test('a rep who does not own the card is refused', async () => {
  const { app, state } = setup();
  await serve(app, async (base) => {
    assert.equal((await post(base, PATH, { user: 'rep-2' })).status, 403);
  });
  assert.equal(state.signCalls.length, 0);
});

test('a dual offer without an index changes nothing; with the index it signs that alternative; a second accept is idempotent', async () => {
  const { app, state } = setup({ dual: true });
  await serve(app, async (base) => {
    const none = await post(base, PATH, { user: 'admin' });
    assert.equal(none.status, 409);
    assert.equal((await none.json()).code, 'needs-choice');
    assert.equal(state.signCalls.length, 0);
    assert.equal(state.items[0].status, 'pending');
    assert.equal(state.client.progression.contractSigned, undefined);

    const bad = await post(base, PATH, { user: 'admin', body: { alternativeIndex: 'x' } });
    assert.equal(bad.status, 400);

    const ok = await post(base, PATH, { user: 'admin', body: { alternativeIndex: 1 } });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).alreadyAccepted, false);
    assert.equal(state.signCalls.length, 1);
    assert.equal(state.signCalls[0].alternativeIndex, 1);
    assert.equal(state.signCalls[0].source, 'inbox-contract');
    assert.equal(state.signCalls[0].actor, 'admin');
    assert.equal(state.items[0].status, 'accepted');
    assert.equal(state.client.chosen, 1);

    const again = await post(base, PATH, { user: 'admin', body: { alternativeIndex: 0 } });
    assert.equal(again.status, 200);
    assert.equal((await again.json()).alreadyAccepted, true);
    assert.equal(state.signCalls.length, 1, 'a second accept signs nothing');
    assert.equal(state.client.chosen, 1, 'the first choice stands');
  });
});

test('a single offer is accepted without an index by the owning rep', async () => {
  const { app, state } = setup();
  await serve(app, async (base) => {
    const ok = await post(base, PATH, { user: 'rep-1' });
    assert.equal(ok.status, 200);
  });
  assert.equal(state.signCalls.length, 1);
  assert.equal(state.signCalls[0].alternativeIndex, undefined);
  assert.equal(state.signCalls[0].source, 'inbox-contract');
  assert.equal(state.signCalls[0].actor, 'rep-1');
  assert.equal(state.items[0].status, 'accepted');
});

test('the sign actor is the staff username when the user has no id', async () => {
  const { app, state } = setup({ salesUser: () => ({ role: 'admin', isAdmin: true, username: 'ada' }) });
  await serve(app, async (base) => {
    assert.equal((await post(base, PATH, { user: 'ada' })).status, 200);
  });
  assert.equal(state.signCalls.length, 1);
  assert.equal(state.signCalls[0].actor, 'ada');
  assert.equal(state.signCalls[0].source, 'inbox-contract');
});

test('while inbox.contractAccept is off the route answers 404 disabled and writes nothing', async () => {
  let reads = 0;
  const { app, state } = setup({ accept: false, onRead: () => { reads += 1; } });
  await serve(app, async (base) => {
    const res = await post(base, PATH, { user: 'admin' });
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { ok: false, code: 'disabled' });
  });
  assert.equal(reads, 0);
  assert.equal(state.signCalls.length, 0);
  assert.equal(state.updates, 0);
  assert.equal(state.items[0].status, 'pending');
});

test('an unknown item is 404 and a failed signing leaves the item pending', async () => {
  const { app, state } = setup();
  state.items[0].salesClientId = 'gone';
  await serve(app, async (base) => {
    assert.equal((await post(base, '/api/admin/inbox/contracts/nope/accept', { user: 'admin' })).status, 404);
    assert.equal((await post(base, PATH, { user: 'admin' })).status, 404);
  });
  const second = setup();
  second.state.client = { id: 'c1', ownerId: 'rep-1', progression: {} };
  const failing = express();
  routes.register(failing, { ...{
    getDataDir: () => second.dataDir,
    salesAuth: (req, _res, next) => { req.salesUser = { role: 'admin', isAdmin: true, username: 'ada' }; next(); },
    sales: { getSalesClientById: () => second.state.client },
    listInboxItems: () => second.state.items,
    updateInboxItem: () => { throw new Error('must not update'); },
    needsChoice: () => false,
    sign: async () => ({ progression: {} }),
  } });
  await serve(failing, async (base) => {
    assert.equal((await post(base, PATH)).status, 409);
  });
  assert.equal(second.state.items[0].status, 'pending');
});
