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

const token = mintAdminToken();
const sales = await api('/api/admin/sales', { token });
const clients = sales.data?.clients || [];
const faaness = clients.find((c) => /faa?ness/i.test(c.businessName || ''));
const mad = clients.find((c) => /mad performance/i.test(c.businessName || ''));
console.log('faa ness', {
  id: faaness?.id,
  ownerId: faaness?.ownerId,
  meet: faaness?.meetingAt,
  cal: faaness?.calendar,
  mode: faaness?.meetingMode,
});
console.log('mad', {
  id: mad?.id,
  ownerId: mad?.ownerId,
  meet: mad?.meetingAt,
  cal: mad?.calendar,
  mode: mad?.meetingMode,
});

const gStatus = await api('/api/admin/sales/google/status', { token });
console.log('google status', gStatus.status, gStatus.data);

// Probe whether new endpoints are live yet
const products = await api('/api/admin/sales/backfill-products', {
  method: 'POST',
  token,
  body: { forceFromList: true },
});
console.log('backfill-products', products.status, products.data?.ok ? products.data : products.data?.message || products.data?.raw?.slice?.(0, 120));
