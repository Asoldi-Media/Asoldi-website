import dotenv from 'dotenv';
import { createHmac } from 'crypto';
import { existsSync } from 'fs';
import { resolve } from 'path';
import * as myphonerApi from '../lib/myphoner-api.js';

dotenv.config({ path: resolve('.env') });
if (existsSync(resolve('.env.hostinger'))) {
  dotenv.config({ path: resolve('.env.hostinger'), override: true });
}

const BASE = (process.env.BACKFILL_BASE_URL || process.env.APP_URL || 'https://asoldi.com').replace(/\/$/, '');
const ADMIN_SECRET = String(process.env.ADMIN_SECRET || '').trim();
const WEBHOOK_SECRET = String(process.env.MYPHONER_WEBHOOK_SECRET || '').trim();
const SSU_LIST_ID = '210172';

if (!ADMIN_SECRET) {
  console.error('Missing ADMIN_SECRET');
  process.exit(1);
}

function mintAdminToken() {
  const payload = { role: 'admin', username: process.env.ADMIN_USERNAME || 'asoldi.com', at: Date.now() };
  const data = JSON.stringify(payload);
  const sig = createHmac('sha256', ADMIN_SECRET).update(data).digest('hex');
  return Buffer.from(JSON.stringify({ data, sig })).toString('base64url');
}

async function api(path, { method = 'GET', token, body } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: String(text || '').slice(0, 400) };
  }
  return { status: res.status, ok: res.ok, data };
}

function isSsuClient(client = {}) {
  const listId = String(client?.myphoner?.listId || '').trim();
  const listName = String(client?.myphoner?.listName || '').trim();
  const product = String(client?.product || '').trim().toLowerCase();
  if (product === 'ssu') return true;
  if (listId === SSU_LIST_ID) return true;
  return /^ssu$/i.test(listName) || /\bssu\b/i.test(listName);
}

async function ensureSsuWinnerWebhook() {
  if (!myphonerApi.isMyPhonerConfigured()) {
    return { ok: false, error: 'MyPhoner not configured' };
  }
  if (!WEBHOOK_SECRET) {
    return { ok: false, error: 'MYPHONER_WEBHOOK_SECRET missing' };
  }
  const targetUrl =
    `${BASE}/api/integrations/myphoner/webhook/winner` +
    `?secret=${encodeURIComponent(WEBHOOK_SECRET)}&listId=${encodeURIComponent(SSU_LIST_ID)}`;

  const create = await myphonerApi.createMyPhonerListWebhook({
    listId: SSU_LIST_ID,
    targetUrl,
    event: 'winner',
  });
  if (create.success) {
    return {
      ok: true,
      created: true,
      webhookId: myphonerApi.extractWebhookId(create.data),
      targetUrl,
    };
  }
  // Already exists is fine — subscription is live on MyPhoner side.
  const msg = String(create.error || '');
  if (/already|taken|exists|unique/i.test(msg) || create.status === 422 || create.status === 409) {
    return { ok: true, created: false, reused: true, status: create.status, error: msg, targetUrl };
  }
  return { ok: false, status: create.status, error: msg, targetUrl };
}

async function replaySsuWinners() {
  const won = [];
  for (let page = 1; page <= 30; page += 1) {
    const response = await myphonerApi.listMyPhonerLeadsInList(SSU_LIST_ID, { page, per_page: 100 });
    if (!response.success) throw new Error(response.error || 'Failed listing SSU leads');
    const leads = Array.isArray(response.data) ? response.data : [];
    won.push(...leads.filter((lead) => String(lead?.state || '').toLowerCase() === 'won'));
    if (leads.length < 100) break;
  }

  const results = [];
  for (const lead of won) {
    const resourceUrl = lead.location || `/api/v2/leads/${lead.id}`;
    const res = await fetch(
      `${BASE}/api/integrations/myphoner/webhook/winner?secret=${encodeURIComponent(WEBHOOK_SECRET)}&listId=${encodeURIComponent(SSU_LIST_ID)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          resource_url: resourceUrl,
          category: lead.category || 'online',
          comment: lead.last_event?.comment || lead.last_action_or_note?.comment || '',
        }),
      }
    );
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { raw: text.slice(0, 300) };
    }
    results.push({
      name: lead.primary_identifier,
      leadId: lead.id,
      scheduled_for: lead.scheduled_for,
      status: res.status,
      ok: res.ok,
      created: data?.created,
      duplicate: data?.duplicate,
      message: data?.message,
      meetingAt: data?.client?.meetingAt,
      calendarEventId: data?.client?.calendar?.eventId,
      product: data?.client?.product,
    });
  }
  return { wonCount: won.length, results };
}

const token = mintAdminToken();
console.log('1) Ensure SSU winner webhook');
const webhook = await ensureSsuWinnerWebhook();
console.log(webhook);

console.log('\n2) Load production sales');
const salesProbe = await api('/api/admin/sales', { token });
if (!salesProbe.ok) {
  console.error('sales probe failed', salesProbe.status, salesProbe.data);
  process.exit(1);
}
const clients = Array.isArray(salesProbe.data?.clients) ? salesProbe.data.clients : [];
const ssuClients = clients.filter(isSsuClient);
console.log('total clients', clients.length, 'ssu-list clients', ssuClients.length);
for (const client of ssuClients) {
  console.log({
    biz: client.businessName,
    product: client.product || '(none)',
    leadId: client.myphoner?.leadId,
    meet: client.meetingAt || '',
    cal: client.calendar?.eventId || '',
    status: client.status,
  });
}

console.log('\n3) Replay MyPhoner SSU won leads into production winner webhook');
const replay = await replaySsuWinners();
console.log('won in MyPhoner', replay.wonCount);
for (const row of replay.results) console.log(row);

console.log('\n4) Backfill products (if endpoint exists on this deploy)');
const products = await api('/api/admin/sales/backfill-products', {
  method: 'POST',
  token,
  body: { forceFromList: true },
});
console.log(products.status, products.data);

console.log('\n5) Backfill missing calendar events');
const calendarDry = await api('/api/admin/sales/backfill-calendar', {
  method: 'POST',
  token,
  body: { dryRun: true },
});
console.log('calendar dry-run', calendarDry.status, {
  scanned: calendarDry.data?.scanned,
  missing: calendarDry.data?.missing,
  wouldSync: calendarDry.data?.wouldSync || calendarDry.data?.synced,
  message: calendarDry.data?.message,
});
const calendar = await api('/api/admin/sales/backfill-calendar', {
  method: 'POST',
  token,
  body: { dryRun: false },
});
console.log('calendar apply', calendar.status, calendar.data);

console.log('\n6) Reconcile MyPhoner webhooks');
const reconcile = await api('/api/admin/integrations/myphoner/reconcile', {
  method: 'POST',
  token,
});
console.log(reconcile.status, reconcile.data);

console.log('\n7) Final SSU snapshot');
const finalProbe = await api('/api/admin/sales', { token });
const finalClients = Array.isArray(finalProbe.data?.clients) ? finalProbe.data.clients : [];
const finalSsu = finalClients.filter(isSsuClient);
console.log('ssu clients', finalSsu.length, 'products payload', finalProbe.data?.products);
for (const client of finalSsu) {
  console.log({
    biz: client.businessName,
    product: client.product || '(none)',
    meet: client.meetingAt || '',
    cal: client.calendar?.eventId ? 'Y' : 'N',
    mode: client.meetingMode,
    status: client.status,
  });
}
