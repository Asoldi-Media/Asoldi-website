// Cancellation stops and notices (lib/cancellation-stops.js, lib/cancellation-notices.js) on invented clients
// and a temp data dir: services run until the period end plus the grace days, the three notices go once each,
// the stops fire once (CMS updates skipped, hub e-mail refused, one hosting-stop task, no Hostinger call),
// nothing is deleted for 90 days, and every path with the switch off or in shadow changes nothing.
//
// node --test scripts/cancellation-stops.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DATA_DIR = mkdtempSync(join(tmpdir(), 'asoldi-cancel-stops-'));
process.env.APP_DATA_DIR = DATA_DIR;
delete process.env.DATA_DIR;
for (const key of Object.keys(process.env)) if (/^(SMTP|RESEND|EMAIL_REDIRECT|HUB_SAFE)/.test(key)) delete process.env[key];
test.after(() => rmSync(DATA_DIR, { recursive: true, force: true }));

const T0 = Date.parse('2026-10-20T09:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const vocab = await import('../packages/suite/core/delivery/vocab.js');
const plan = (tierId) => ({
  version: 1, status: 'active', tierId, services: vocab.servicesForTier(tierId), pages: 5, billing: 'month',
  source: 'portal-accept', offerId: `offer-${tierId}`, alternativeIndex: 0, signedAt: new Date(T0).toISOString(), history: [],
});
function client(id, name) {
  return {
    id, product: 'asoldi', status: 'active', ownerId: '', businessName: name, contactEmail: `${id}@example.com`,
    progression: { meetingHeld: true, offerSent: true, contractSigned: true },
    contractSignedAt: new Date(T0).toISOString(), createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(),
    sitePlan: plan('tier-2-seo'),
  };
}
const IDS = ['cs-mid', 'cs-replay', 'cs-off', 'cs-shadow', 'cs-active', 'cs-late', 'cs-lead'];
writeFileSync(join(DATA_DIR, 'sales-clients.json'), JSON.stringify(IDS.map((id) => client(id, `Fjordbris ${id} AS`)), null, 2));
writeFileSync(join(DATA_DIR, 'sites.json'), '[]');

const RELEASED = { passedAt: '2026-10-31T10:00:00.000Z', suite: 'cancellation-stops-test', evidence: '', by: 'test' };
function writeSettings(cancellation, pilots = IDS) {
  writeFileSync(join(DATA_DIR, 'automation-settings.json'), JSON.stringify({
    pilotClientIds: pilots,
    delivery: { loop: { enabled: true, mode: 'auto', paused: null } },
    lifecycle: { paymentGraceDays: 14, cancellationGraceDays: 30, planChange: { enabled: false, mode: 'shadow', paused: null }, cancellation },
    retention: { afterContractMonths: 1 },
    releases: { 'delivery.loop': RELEASED, 'lifecycle.cancellation': RELEASED },
  }, null, 2));
}
writeSettings({ enabled: true, mode: 'auto', paused: null });

const settingsStore = await import('../data/automation-settings.js');
const sales = await import('../data/sales.js');
const lifecycle = await import('../lib/delivery-lifecycle.js');
const stops = await import('../lib/cancellation-stops.js');
const notices = await import('../lib/cancellation-notices.js');
const relay = await import('../lib/email-relay.js');
const personalData = await import('../lib/personal-data.js');
const promises = await import('../lib/export-promises.js');
settingsStore.invalidateAutomationSettingsCache();

const fresh = (id) => sales.getSalesClientById(id);
const subscriptionFor = (id, periodDays = 10) => ({
  customer: 'cus_test', metadata: { salesClientId: id }, current_period_end: Math.floor((T0 + periodDays * DAY) / 1000),
});
function harness() {
  const sent = [];
  const sites = new Map();
  return {
    sent,
    sites,
    ctx(at, mode = 'auto') {
      return {
        now: at, mode, sales, settings: settingsStore.getAutomationSettings(),
        findSite: (c) => sites.get(c.id) || null,
        deps: { sendEmail: async (message) => { sent.push(message); } },
      };
    },
  };
}
// Hostinger spy: any outgoing request during a stop counts.
const outgoing = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (...args) => { outgoing.push(String(args[0])); return realFetch(...args); };
test.after(() => { globalThis.fetch = realFetch; });

test('a cancellation mid-period keeps every service; the notices go once each; the stops fire once after the grace days', async () => {
  const h = harness();
  h.sites.set('cs-mid', { id: 'site-mid', domain: 'fjordbris-mid.example.com' });
  const ended = await lifecycle.onSubscriptionEnded(subscriptionFor('cs-mid'), { now: T0 });
  assert.equal(ended.ok, true);
  const serviceEnds = Date.parse(ended.serviceEndsAt);
  assert.equal(serviceEnds, T0 + 10 * DAY + 30 * DAY, 'paid period end plus the grace days');

  // The day of cancellation: notice 1, everything still runs.
  await lifecycle.runLifecycleStep(h.ctx(T0), fresh('cs-mid'));
  assert.deepEqual(h.sent.map((m) => m.subject), ['Oppsigelsen er registrert']);
  assert.equal(stops.serviceStopBlock(fresh('cs-mid'), 'hub-email', { now: T0 + 5 * DAY }), '');
  assert.deepEqual(await stops.cmsUpdateSkipList({ clients: [fresh('cs-mid')], now: T0 + 5 * DAY, findSite: (c) => h.sites.get(c.id) }), []);

  // Replaying the same tick sends nothing more.
  await lifecycle.runLifecycleStep(h.ctx(T0 + 1000), fresh('cs-mid'));
  assert.equal(h.sent.length, 1);

  // Six days before the stop: nothing is due; seven days before: notice 2, once.
  await lifecycle.runLifecycleStep(h.ctx(serviceEnds - 8 * DAY), fresh('cs-mid'));
  assert.equal(h.sent.length, 1);
  await lifecycle.runLifecycleStep(h.ctx(serviceEnds - 7 * DAY), fresh('cs-mid'));
  await lifecycle.runLifecycleStep(h.ctx(serviceEnds - 3 * DAY), fresh('cs-mid'));
  assert.deepEqual(h.sent.map((m) => m.subject), ['Oppsigelsen er registrert', 'Tjenestene stopper om 7 dager']);
  assert.equal(stops.serviceStopBlock(fresh('cs-mid'), 'hub-email', { now: serviceEnds - DAY }), '');

  // The day after the grace days: the stops fire exactly once.
  const calls = [];
  const dayAfter = serviceEnds + DAY;
  const before = outgoing.length;
  await lifecycle.runLifecycleStep(h.ctx(dayAfter), fresh('cs-mid'));
  await lifecycle.runLifecycleStep(h.ctx(dayAfter + 3600_000), fresh('cs-mid'));
  await lifecycle.runLifecycleStep(h.ctx(dayAfter + 3 * DAY), fresh('cs-mid'));
  assert.deepEqual(h.sent.map((m) => m.subject), ['Oppsigelsen er registrert', 'Tjenestene stopper om 7 dager', 'Tjenestene er stoppet']);
  const after = fresh('cs-mid');
  const tasks = after.delivery.tasks.filter((t) => t.id === stops.HOSTING_STOP_TASK_ID && t.status === 'open');
  assert.equal(tasks.length, 1, 'exactly one developer task');
  assert.equal(tasks[0].kind, 'hosting_stop');
  assert.equal(stops.serviceStopBlock(after, 'hub-email', { now: dayAfter }), 'contract-ended');
  assert.equal(stops.serviceStopBlock(after, 'cms-updates', { now: dayAfter }), 'contract-ended');
  assert.deepEqual(await stops.cmsUpdateSkipList({ clients: [after], now: dayAfter, findSite: (c) => h.sites.get(c.id) }), [
    { clientId: 'cs-mid', siteId: 'site-mid', serviceEndsAt: new Date(serviceEnds).toISOString() },
  ]);
  calls.push(...outgoing.slice(before));
  assert.deepEqual(calls.filter((url) => /hostinger|hpanel/i.test(url)), [], 'Hostinger is called 0 times');
  assert.equal(after.delivery.events.cancellationStops.deleteNotBefore, new Date(serviceEnds + 90 * DAY).toISOString());
});

test('nothing is deleted for 90 days after the stop: the retention check holds until the record date', () => {
  const stored = fresh('cs-mid');
  const serviceEnds = Date.parse(stored.delivery.events.serviceEndsAt);
  // The contract end falls back to the card's last write (wall clock); pin it to the service end so the
  // day counts below do not move with the real clock.
  const endIso = new Date(serviceEnds).toISOString();
  const after = { ...stored, updatedAt: endIso, delivery: { ...stored.delivery, stageAt: endIso } };
  const settings = settingsStore.getAutomationSettings();
  // afterContractMonths is 1 in these settings, so the plain rule would expire the data 30 days after the end.
  assert.equal(personalData.clientRetentionExpired({ ...after, delivery: { ...after.delivery, events: { ...after.delivery.events, cancellationStops: undefined } } }, { settings, now: new Date(serviceEnds + 40 * DAY) }), true, 'control: without the record the data would be due');
  assert.equal(personalData.clientRetentionExpired(after, { settings, now: new Date(serviceEnds + 40 * DAY) }), false);
  assert.equal(personalData.clientRetentionExpired(after, { settings, now: new Date(serviceEnds + 89 * DAY) }), false);
  assert.equal(personalData.clientRetentionExpired(after, { settings, now: new Date(serviceEnds + 91 * DAY) }), true);
});

test('a replay of the same cancellation event sends 0 more notices', async () => {
  const h = harness();
  await lifecycle.onSubscriptionEnded(subscriptionFor('cs-replay'), { now: T0 });
  await lifecycle.runLifecycleStep(h.ctx(T0), fresh('cs-replay'));
  assert.equal(h.sent.length, 1);
  await lifecycle.onSubscriptionEnded(subscriptionFor('cs-replay'), { now: T0 + 60_000 });
  await lifecycle.runLifecycleStep(h.ctx(T0 + 120_000), fresh('cs-replay'));
  assert.equal(h.sent.length, 1, 'the second event and tick send nothing');
});

test('a failed send releases its stamp, so the next tick sends the notice once', async () => {
  const h = harness();
  await lifecycle.onSubscriptionEnded(subscriptionFor('cs-late'), { now: T0 });
  const failing = h.ctx(T0);
  failing.deps = { sendEmail: async () => { throw new Error('smtp down'); } };
  await lifecycle.runLifecycleStep(failing, fresh('cs-late'));
  assert.equal(h.sent.length, 0);
  assert.equal(stops.stopRecord(fresh('cs-late')).notices.cancelled, undefined);
  await lifecycle.runLifecycleStep(h.ctx(T0 + 60_000), fresh('cs-late'));
  assert.equal(h.sent.length, 1);
});

test('switch off or shadow: no notice, no task, no stop, only audit rows in shadow', async () => {
  const h = harness();
  for (const id of ['cs-off', 'cs-shadow']) {
    writeSettings({ enabled: true, mode: 'auto', paused: null });
    settingsStore.invalidateAutomationSettingsCache();
    await lifecycle.onSubscriptionEnded(subscriptionFor(id), { now: T0 });
  }
  writeSettings({ enabled: false, mode: 'auto', paused: null });
  settingsStore.invalidateAutomationSettingsCache();
  const late = T0 + 100 * DAY;
  await lifecycle.runLifecycleStep(h.ctx(late), fresh('cs-off'));
  assert.equal(h.sent.length, 0);
  assert.equal(stops.serviceStopBlock(fresh('cs-off'), 'hub-email', { now: late }), '');
  writeSettings({ enabled: true, mode: 'shadow', paused: null });
  settingsStore.invalidateAutomationSettingsCache();
  await lifecycle.runLifecycleStep(h.ctx(late), fresh('cs-shadow'));
  await lifecycle.runLifecycleStep(h.ctx(late, 'shadow'), fresh('cs-shadow'));
  assert.equal(h.sent.length, 0);
  assert.equal(stops.serviceStopBlock(fresh('cs-shadow'), 'hub-email', { now: late }), '');
  assert.equal((fresh('cs-shadow').delivery.tasks || []).filter((t) => t.id === stops.HOSTING_STOP_TASK_ID).length, 0);
  assert.equal(fresh('cs-shadow').delivery.events.cancellationStops, undefined);
  writeSettings({ enabled: true, mode: 'auto', paused: null });
  settingsStore.invalidateAutomationSettingsCache();
});

test('hub-brokered e-mail is refused with a reason once the stops are in force, and not before or for an active client', async () => {
  const mid = { ...fresh('cs-mid'), hubSite: { id: 'site-mid', siteKey: 'key-mid' } };
  const site = { id: 'site-mid', site_key: 'key-mid', planSource: { salesClientId: 'cs-mid' } };
  const serviceEnds = Date.parse(mid.delivery.events.serviceEndsAt);
  const stopped = await relay.relaySend(site, {}, { authenticated: true, now: serviceEnds + DAY, deps: { getSalesClients: () => [mid] } });
  assert.equal(stopped.status, 403);
  assert.equal(stopped.body.code, 'contract_ended');
  // A client who cancelled but whose period has not ended (its plan is still active), and one who never
  // cancelled, go on to the relay's own checks: the stop does not answer.
  const running = { ...fresh('cs-replay'), hubSite: { id: 'site-running', siteKey: 'key-running' } };
  const runningSite = { id: 'site-running', site_key: 'key-running' };
  const before = await relay.relaySend(runningSite, {}, { authenticated: true, now: T0 + 5 * DAY, deps: { getSalesClients: () => [running] } });
  assert.notEqual(before.body.code, 'contract_ended');
  const active = { ...fresh('cs-active'), hubSite: { id: 'site-active', siteKey: 'key-active' } };
  const activeSite = { id: 'site-active', site_key: 'key-active', planSource: { salesClientId: 'cs-active' } };
  const other = await relay.relaySend(activeSite, {}, { authenticated: true, now: serviceEnds + DAY, deps: { getSalesClients: () => [active] } });
  assert.notEqual(other.body.code, 'contract_ended');
});

test('the notice text is the catalog\'s cancellation lines, filled, with the dates', () => {
  const message = notices.buildCancellationNotice('soon', fresh('cs-mid'), { serviceEndsAt: '2026-11-29T09:00:00.000Z' });
  const lines = notices.cancellationClauseLines();
  assert.ok(lines.length >= 4);
  for (const line of lines) assert.ok(message.text.includes(line), line);
  assert.match(message.text, /Nettsiden er oppe i 30 dager etter den betalte perioden/);
  assert.match(message.text, /29\. november 2026/);
  assert.equal(message.to, 'cs-mid@example.com');
  assert.throws(() => notices.buildCancellationNotice('other', fresh('cs-mid')));
});

test('every promise in the cancellation and export clause has a built feature; hiding the export route fails the check', () => {
  assert.deepEqual(promises.unbuiltExportPromises(), []);
  // The clause as it is to read once the export is wired: the check names what the tree does not build yet.
  const heldClause = { nb: { terms: ['Kunden kan bestille eksport av nettsiden, CMS-data og mediefiler i kundeportalen fram til hostingen stopper. Eksporten er en zip-fil med den ferdige nettsiden, CMS-data (produkter, bestillinger, kunder, innlegg, skjemaer og samtykkeregister) som JSON og CSV, og mediefilene. Nedlastingslenken kan brukes én gang og gjelder i 7 dager. Koden til Asoldi CMS følger ikke med.'], contract: [] }, en: { contract: [] } };
  const unwired = (file) => (file === 'server.js' ? 'registerOptionalRoutes(app, {})' : realRead(file));
  assert.deepEqual(promises.unbuiltExportPromises({ clause: heldClause, read: unwired }).sort(), ['export-contents', 'link-once-seven-days', 'portal-export'], 'a clause that promises the export fails while server.js passes no exportSources');
  const wired = (file) => (file === 'server.js' ? 'registerOptionalRoutes(app, { exportSources: () => null })' : realRead(file));
  assert.deepEqual(promises.unbuiltExportPromises({ clause: heldClause, read: wired }), [], 'control: with the wiring the same clause passes');
  const noRoute = (file) => (file === 'lib/routes/export-routes.js' ? '' : wired(file));
  assert.deepEqual(promises.unbuiltExportPromises({ clause: heldClause, read: noRoute }), ['portal-export'], 'hiding the export route fails the check');
});

test('a cancellation made inside the lead time sends one notice, with the days left when the notice comes late', async () => {
  const h = harness();
  const ended = await lifecycle.onSubscriptionEnded(subscriptionFor('cs-lead', 5), { now: T0 });
  const serviceEnds = Date.parse(ended.serviceEndsAt);
  // First tick two days before the stop: the cancellation notice only; the notice before the stop is covered by it.
  await lifecycle.runLifecycleStep(h.ctx(serviceEnds - 2 * DAY), fresh('cs-lead'));
  assert.deepEqual(h.sent.map((m) => m.subject), ['Oppsigelsen er registrert']);
  await lifecycle.runLifecycleStep(h.ctx(serviceEnds - DAY), fresh('cs-lead'));
  assert.equal(h.sent.length, 1, 'the covered notice is not sent later');
  const text = notices.buildCancellationNotice('soon', fresh('cs-lead'), { serviceEndsAt: new Date(serviceEnds).toISOString(), now: serviceEnds - 2 * DAY });
  assert.match(text.subject, /om 2 dager/);
  assert.match(text.text, /om 2 dager/);
  assert.doesNotMatch(text.text, /om 7 dager/);
});

import { readFileSync } from 'node:fs';
const realRead = (file) => {
  try { return readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'); } catch { return ''; }
};

test('the stops add no top-level await and no Hostinger host to the modules', () => {
  for (const file of ['lib/cancellation-stops.js', 'lib/cancellation-notices.js', 'lib/export-jobs.js', 'lib/routes/export-routes.js']) {
    const src = realRead(file);
    assert.ok(src.length > 0, file);
    assert.doesNotMatch(src, /^await\s/m, `${file} has a top-level await`);
    assert.doesNotMatch(src, /hostinger\.com|hpanel\.\w/i, `${file} names a Hostinger host`);
  }
  assert.deepEqual(readdirSync(DATA_DIR).filter((f) => /export/.test(f)), [], 'the stops write no export file');
});
