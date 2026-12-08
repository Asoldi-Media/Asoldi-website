// Pilot ids are sales card ids. A write that adds an id naming no sales client is refused (422);
// a stored one stays visible as a warning in the settings view and as a promotion blocker, and it
// does not block an unrelated save. Fictional clients on a temp data dir behind a fake adminAuth.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DATA_DIR = mkdtempSync(join(tmpdir(), 'asoldi-pilot-ids-'));
process.env.APP_DATA_DIR = DATA_DIR;
delete process.env.WORKSHOP_DESK_EMAIL_AUTOSEND;

const express = (await import('express')).default;
const { registerDeliveryRoutes } = await import('../lib/routes/delivery-routes.js');
const { register: registerPromotion } = await import('../lib/routes/promotion-routes.js');
const store = await import('../data/automation-settings.js');
const { promotionBlockers } = await import('../lib/automation-promotion.js');
const sales = await import('../data/sales.js');
const hub = await import('../data/hub.js');
const salesOffers = await import('../data/sales-offers.js');

const CARD_ID = 'card-alpha-1';
const OTHER_CARD_ID = 'card-beta-2';
const HASH_ID = 'a1b2c3d4e5'; // valid shape, names no client
const HASH_ID_2 = 'f6a7b8c9d0';
writeFileSync(join(DATA_DIR, 'sales-clients.json'), JSON.stringify([
  { id: CARD_ID, product: 'asoldi', businessName: 'Alpha Testfirma AS', status: 'active' },
  { id: OTHER_CARD_ID, product: 'asoldi', businessName: 'Beta Testfirma AS', status: 'active' },
], null, 2));

const app = express();
app.use(express.json());
const adminAuth = (req, res, next) => {
  if (req.get('authorization') !== 'Bearer admin') return res.status(401).json({ message: 'Unauthorized' });
  req.admin = { username: 'superadmin' };
  next();
};
registerDeliveryRoutes(app, { adminAuth, sales, hub, salesOffers });
registerPromotion(app, { adminAuth, sales, getDataDir: () => DATA_DIR });
const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
test.after(() => server.close());

function call(method, path, body) {
  return fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: 'Bearer admin' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const put = (body) => call('PUT', '/api/admin/automation-settings', body);
const known = (id) => id === CARD_ID || id === OTHER_CARD_ID;

test('adding a pilot id that names no sales client gets 422 and lists the entry as given', async () => {
  const res = await put({ pilotClientIds: [HASH_ID] });
  assert.equal(res.status, 422);
  const body = await res.json();
  assert.match(body.message, new RegExp(HASH_ID));
  assert.match(body.message, /sales card id/);
  const error = body.errors.find((entry) => entry.code === 'pilot-unknown');
  assert.deepEqual(error.entries, [HASH_ID]);
  assert.deepEqual(store.getAutomationSettings({ dataDir: DATA_DIR, fresh: true }).pilotClientIds, []);
});

test('a mix of a real card id and unknown ids lists only the unknown ones and saves nothing', async () => {
  const res = await put({ pilotClientIds: [CARD_ID, HASH_ID, HASH_ID_2] });
  assert.equal(res.status, 422);
  const body = await res.json();
  assert.match(body.message, new RegExp(`${HASH_ID}, ${HASH_ID_2}`));
  assert.doesNotMatch(body.message, new RegExp(CARD_ID));
  assert.doesNotMatch(JSON.stringify(body), /Testfirma/);
  assert.deepEqual(store.getAutomationSettings({ dataDir: DATA_DIR, fresh: true }).pilotClientIds, []);
});

test('adding a real sales card id saves, with no warning', async () => {
  const res = await put({ settings: { pilotClientIds: [CARD_ID] }, reason: 'first pilot' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.settings.pilotClientIds, [CARD_ID]);
  assert.equal(body.warnings, undefined);
});

test('a stored unknown id does not block an unrelated save and comes back as a warning', async () => {
  // A list written before the check existed (or by hand): the shape is fine, the id names no client.
  const { settings, audit } = store.readAutomationSettingsFile({ dataDir: DATA_DIR });
  writeFileSync(join(DATA_DIR, 'automation-settings.json'), JSON.stringify({ ...settings, pilotClientIds: [CARD_ID, HASH_ID], audit }));
  store.invalidateAutomationSettingsCache();

  const res = await put({ development: { previewJobs: true } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.settings.pilotClientIds, [CARD_ID, HASH_ID]);
  const warning = body.warnings.find((entry) => entry.code === 'pilot-unknown');
  assert.equal(warning.path, 'pilotClientIds');
  assert.equal(warning.count, 1);
  assert.deepEqual(warning.entries, [HASH_ID]);
  assert.match(warning.message, /sales card id/);

  // Resending the stored list is not an addition either.
  assert.equal((await put({ pilotClientIds: [CARD_ID, HASH_ID] })).status, 200);
  // A new unknown id next to the stored one is refused, and only the new one is named.
  const added = await put({ pilotClientIds: [CARD_ID, HASH_ID, HASH_ID_2] });
  assert.equal(added.status, 422);
  assert.deepEqual((await added.json()).errors.find((entry) => entry.code === 'pilot-unknown').entries, [HASH_ID_2]);
  // Removing the unknown entry is fine and clears the warning.
  const removed = await put({ pilotClientIds: [CARD_ID] });
  assert.equal(removed.status, 200);
  assert.equal((await removed.json()).warnings, undefined);
});

test('the settings view and the promotion dashboard show a stored unknown id', async () => {
  const { settings, audit } = store.readAutomationSettingsFile({ dataDir: DATA_DIR });
  writeFileSync(join(DATA_DIR, 'automation-settings.json'), JSON.stringify({ ...settings, pilotClientIds: [CARD_ID, HASH_ID], audit }));
  store.invalidateAutomationSettingsCache();

  const view = await (await call('GET', '/api/admin/automation-settings')).json();
  assert.deepEqual(view.warnings.find((entry) => entry.code === 'pilot-unknown').entries, [HASH_ID]);

  const promotion = await (await call('GET', '/api/admin/automation/promotion')).json();
  assert.deepEqual(promotion.unknownPilots, [HASH_ID]);
  const signing = promotion.switches.find((entry) => entry.id === 'signing');
  assert.ok(signing.blockers.includes('pilot-unknown'));
  assert.equal(signing.autoReachable, false);
});

test('promotionBlockers names pilot-unknown only when a lookup is given and an entry misses', () => {
  const settings = { ...store.defaultAutomationSettings(), pilotClientIds: [CARD_ID, HASH_ID] };
  assert.ok(promotionBlockers(settings, 'signing', { knownClient: known }).includes('pilot-unknown'));
  assert.ok(!promotionBlockers(settings, 'signing').includes('pilot-unknown'));
  assert.ok(!promotionBlockers({ ...settings, pilotClientIds: [CARD_ID] }, 'signing', { knownClient: known }).includes('pilot-unknown'));
});

test('validateAutomationSettings stays pure without a lookup and refuses added unknown ids with one', () => {
  assert.equal(store.validateAutomationSettings({ pilotClientIds: [HASH_ID] }).ok, true);
  const refused = store.validateAutomationSettings({ pilotClientIds: [HASH_ID] }, { knownClient: known });
  assert.equal(refused.ok, false);
  assert.equal(refused.errors[0].code, 'pilot-unknown');
  const current = { ...store.defaultAutomationSettings(), pilotClientIds: [HASH_ID] };
  assert.equal(store.validateAutomationSettings({}, { current, knownClient: known }).ok, true);
  // A lookup that throws never blocks a save.
  assert.equal(store.validateAutomationSettings({ pilotClientIds: [HASH_ID] }, { knownClient: () => { throw new Error('store down'); } }).ok, true);
});
