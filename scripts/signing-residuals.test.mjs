// Re-check of the earlier signing residuals against the current tree (invented businesses on a temp data dir).
// Residuals 1, 3, 4, 5 and 6 are covered by scripts/delivery-residuals.test.mjs (listed below by title; each
// failed before the fix commit 73e2889 and passes now). This file adds what that file does not exercise:
// the ownership check for a site found only through a site KEY (a hub link without an id or domain, and a key
// passed as a hint), the second route into residual 2.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DATA_DIR = mkdtempSync(join(tmpdir(), 'asoldi-signing-residuals-'));
process.env.APP_DATA_DIR = DATA_DIR;
delete process.env.DATA_DIR;
test.after(() => rmSync(DATA_DIR, { recursive: true, force: true }));

const T0 = '2026-10-20T09:00:00.000Z';
const client = (id, extra = {}) => ({
  id, product: 'asoldi', status: 'active', ownerId: '', businessName: `Invented ${id} AS`, contactEmail: `${id}@example.com`,
  clientEmail: `${id}@example.com`, progression: { meetingHeld: true, offerSent: true }, createdAt: T0, updatedAt: T0, ...extra,
});
writeFileSync(join(DATA_DIR, 'sales-clients.json'), JSON.stringify([
  client('sr-owner', { hubSite: { id: 'site-sr', siteKey: 'key-sr', domain: 'sr.example.com' } }),
  client('sr-keyonly', { hubSite: { siteKey: 'key-sr' } }),
  client('sr-nolink'),
], null, 2));
writeFileSync(join(DATA_DIR, 'sites.json'), JSON.stringify([{
  id: 'site-sr', site_key: 'key-sr', name: 'Invented sr-owner AS', domain: 'sr.example.com', websitePlan: 'tier-1-standard',
  features: {}, deliveryPhase: 'client', createdAt: T0,
  planSource: { kind: 'offer', salesClientId: 'sr-owner', tierId: 'tier-1-standard', services: [] },
}], null, 2));

const sales = await import('../data/sales.js');
const apply = await import('../lib/site-plan-apply.js');

test('a client whose hub link holds only another client\'s site key is told the site is owned elsewhere', () => {
  const located = apply.locateSiteForClient(sales.getSalesClientById('sr-keyonly'));
  assert.equal(located.via, 'key');
  assert.equal(located.owner, 'sr-owner');
  assert.equal(apply.findSiteForClient(sales.getSalesClientById('sr-keyonly')), null, 'the site is never handed to a client that does not own it');
});

test('a key passed as a hint is checked the same way, and the real owner finds its own site', () => {
  const hinted = apply.locateSiteForClient(sales.getSalesClientById('sr-nolink'), { siteKey: 'key-sr' });
  assert.equal(hinted.owner, 'sr-owner');
  const own = apply.locateSiteForClient(sales.getSalesClientById('sr-owner'));
  assert.equal(own.owner, '');
  assert.equal(own.site.id, 'site-sr');
});

test('the changed site file is not touched by the lookups', () => {
  assert.ok(JSON.parse(readFileSync(join(DATA_DIR, 'sites.json'), 'utf8'))[0].planSource.salesClientId === 'sr-owner');
});

test('the other residuals have their tests in delivery-residuals.test.mjs', () => {
  const source = readFileSync(new URL('./delivery-residuals.test.mjs', import.meta.url), 'utf8');
  for (const title of [
    'an already-signed client whose own hub link points at another client',
    'a pilot with a two-alternative offer signed on paper or by e-mail',
    'with the gate in shadow, today',
    'the desk post-workshop mail in shadow is recorded, never sent',
    'a post-workshop due time that has already passed is stored as now',
  ]) assert.ok(source.includes(title), title);
});
