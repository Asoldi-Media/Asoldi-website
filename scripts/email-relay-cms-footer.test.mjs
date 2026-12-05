// A CMS campaign the hub relays gets one footer. The fixture with a local footer still gets a second.
// Same doubles as scripts/email-relay.test.mjs: fake Brevo, log, quota, settings. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-email-relay-cms-'));
process.env.APP_DATA_DIR = dataDir;
delete process.env.BREVO_API_KEY;

const store = await import('../data/email-store.js');
const auth = await import('../lib/email-site-auth.js');
const relay = await import('../lib/email-relay.js');
const { createEmailLog } = await import('../lib/email-log.js');
const { createEmailQuota, memoryLedgerStore } = await import('../lib/email-quota.js');

const NOW = Date.parse('2026-11-03T10:00:00Z');
const root = new URL('.', import.meta.url);
const relayedHtml = readFileSync(new URL('./fixtures/cms-relayed-campaign.html', root), 'utf8');
const fullFooterHtml = readFileSync(new URL('./fixtures/cms-full-footer-campaign.html', root), 'utf8');
const site = {
  id: 'site_shop',
  site_key: 'pk-shop',
  domain: 'shop.example.invalid',
  name: 'Eksempelhandel',
  features: { emailMarketing: true },
};
const sender = {
  legalName: 'Eksempelhandel AS',
  orgNumber: '123 456 780',
  address: 'Eksempelgata 1, 0001 Testby',
  email: 'post@example.invalid',
};
const log = createEmailLog({ flushMs: 0, dir: join(dataDir, 'email-log') });

test.before(async () => {
  await store.saveEmailSettings({
    enabled: true,
    rollout: { mode: 'allowlist', siteIds: [site.id] },
    brevo: { planTier: 'starter', termsConfirmedAt: '2026-10-30T10:00:00.000Z' },
  });
  await auth.issuePending(site.id, { now: NOW });
  const pending = store.readEmailSiteKeys()[site.id].pending.key;
  await auth.confirmProvision(pending, { now: NOW });
  await store.patchEmailSite(site.id, { dpa: { acceptedAt: '2026-10-01T00:00:00.000Z', version: 'v1' } });
});

function unsubHrefCount(html) {
  return (String(html).match(/\/api\/hub\/email\/unsubscribe\?t=/g) || []).length;
}

function brevoStub() {
  const calls = [];
  return {
    calls,
    brevoConfigured: () => true,
    sendBrevoEmail: async (payload) => {
      calls.push(payload);
      return { providerMessageId: '<m1@smtp.example.com>', mode: 'brevo' };
    },
  };
}

function campaign(html, ref, email) {
  return {
    kind: 'campaign',
    ref,
    to: { email, name: 'Kari' },
    subject: 'Nyhetsbrev fra Eksempelhandel',
    html,
    text: 'Siste nytt fra Eksempelhandel.',
    replyTo: 'post@example.invalid',
    consent: { basis: 'explicit', scope: 'newsletter', grade: 'checkout', at: '2026-11-03T09:58:00.000Z', textHash: 'sha256:ab12' },
    sender,
    brand: { name: 'Eksempelhandel' },
  };
}

async function send(html, ref, email) {
  const settings = store.readEmailSettings();
  const brevo = brevoStub();
  const quota = createEmailQuota({ store: memoryLedgerStore(), settings: () => settings });
  const result = await relay.relaySend(site, campaign(html, ref, email), {
    now: NOW,
    authenticated: true,
    deps: { settings, brevo, log, quota },
  });
  return { result, html: brevo.calls[0]?.htmlContent || '' };
}

test('a relayed CMS campaign is sent with exactly one unsubscribe link and one sender name', async () => {
  const { result, html } = await send(relayedHtml, 'cms_relayed_1', 'kunde@example.com');
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.notEqual(result.body?.code, 'unsubscribe_hidden');
  assert.equal(unsubHrefCount(html), 1);
  assert.equal(html.split('Eksempelhandel AS').length - 1, 1);
  assert.equal(html.includes('{{'), false);
  const footerAt = html.lastIndexOf('margin-top:24px;padding-top:12px');
  const bodyAt = html.lastIndexOf('</body>');
  assert.ok(footerAt >= 0 && bodyAt > footerAt, 'the relay footer sits before </body>');
});

test('a campaign that already has a local footer is sent with the local link and the relay footer', async () => {
  const { result, html } = await send(fullFooterHtml, 'cms_full_footer_1', 'annen@example.com');
  assert.equal(result.status, 200, JSON.stringify(result.body));
  // The local footer has an unsubscribe link and a preferences link. Both are rewritten to the
  // hub unsubscribe URL, and the relay adds its own, so the href count is 3 (the relayed mail is 1).
  assert.equal(unsubHrefCount(html), 3);
  assert.equal((html.match(/Meld deg av/g) || []).length, 2);
  assert.equal(html.includes('{{'), false);
});
