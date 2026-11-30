import dotenv from 'dotenv';
import { createHmac } from 'crypto';
import { existsSync } from 'fs';
import { resolve } from 'path';

dotenv.config({ path: resolve('.env') });
if (existsSync(resolve('.env.hostinger'))) {
  dotenv.config({ path: resolve('.env.hostinger'), override: true });
}

const BASE = (process.env.BACKFILL_BASE_URL || process.env.APP_URL || 'https://asoldi.com').replace(/\/$/, '');
const ADMIN_SECRET = String(process.env.ADMIN_SECRET || '').trim();
const SSU_LIST_ID = '210172';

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
    data = { raw: String(text || '').slice(0, 500) };
  }
  return { status: res.status, ok: res.ok, data };
}

function isSsuClient(client = {}) {
  return (
    String(client?.product || '').toLowerCase() === 'ssu' ||
    String(client?.myphoner?.listId || '') === SSU_LIST_ID ||
    /\bssu\b/i.test(String(client?.myphoner?.listName || ''))
  );
}

const token = mintAdminToken();

console.log('Syncing SSU clients missing calendar via connected admin account...');
const sales = await api('/api/admin/sales', { token });
if (!sales.ok) {
  console.error(sales.status, sales.data);
  process.exit(1);
}
const clients = (sales.data?.clients || []).filter(isSsuClient);
const missing = clients.filter((c) => c.agreedTime && c.meetingAt && !c.calendar?.eventId);
console.log('ssu', clients.length, 'missing calendar', missing.length);

for (const client of missing) {
  const put = await api(`/api/admin/sales/${encodeURIComponent(client.id)}`, {
    method: 'PUT',
    token,
    body: {
      product: 'ssu',
      businessName: client.businessName,
      contactPerson: client.contactPerson,
      contactEmail: client.contactEmail,
      contactPhone: client.contactPhone,
      industry: client.industry,
      websiteDomain: '',
      meetingMode: client.meetingMode,
      meetingPlace: client.meetingPlace,
      agreedTime: true,
      meetingAt: client.meetingAt,
      details: client.details || {},
    },
  });
  console.log({
    biz: client.businessName,
    status: put.status,
    warnings: put.data?.warnings || [],
    cal: put.data?.client?.calendar?.eventId || '',
    meetLink: put.data?.client?.calendar?.meetLink || '',
    accountKey: put.data?.client?.calendar?.accountKey || '',
  });
}

console.log('\nWaiting/checking deploy for product backfill...');
for (let attempt = 1; attempt <= 12; attempt += 1) {
  const products = await api('/api/admin/sales/backfill-products', {
    method: 'POST',
    token,
    body: { forceFromList: true },
  });
  console.log(`attempt ${attempt}`, products.status, products.data?.ok ? products.data : products.data?.message || 'not live');
  if (products.ok) break;
  await new Promise((r) => setTimeout(r, 15000));
}

const final = await api('/api/admin/sales', { token });
const finalSsu = (final.data?.clients || []).filter(isSsuClient);
console.log('\nFinal SSU snapshot', finalSsu.length, 'products', final.data?.products);
for (const client of finalSsu) {
  console.log({
    biz: client.businessName,
    product: client.product || '(none)',
    meet: client.meetingAt || '',
    cal: client.calendar?.eventId ? 'Y' : 'N',
    account: client.calendar?.accountKey || '',
  });
}
