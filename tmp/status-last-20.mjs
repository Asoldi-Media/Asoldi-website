import dotenv from 'dotenv';
import { createHmac } from 'crypto';
import { existsSync } from 'fs';
import { resolve } from 'path';

dotenv.config({ path: resolve('.env') });
if (existsSync(resolve('.env.hostinger'))) {
  dotenv.config({ path: resolve('.env.hostinger'), override: true });
}

const BASE = (process.env.BACKFILL_BASE_URL || 'https://asoldi.com').replace(/\/$/, '');
const ADMIN_SECRET = process.env.ADMIN_SECRET;

function mintAdminToken() {
  const payload = { role: 'admin', username: 'asoldi.com', at: Date.now() };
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
    data = { raw: text };
  }
  return { status: res.status, ok: res.ok, data };
}

function winStamp(client = {}) {
  return (
    client?.myphoner?.lastWinnerWebhookAt ||
    client?.myphoner?.latestEventAt ||
    client?.createdAt ||
    ''
  );
}

function proffLabel(url = '') {
  const raw = String(url || '');
  if (!raw) return 'N';
  if (/\/selskap\/x\/x\/x\/\d{9}/i.test(raw)) return 'ORGNR';
  return 'Y';
}

const token = mintAdminToken();
const probe = await api('/api/admin/sales', { token });
if (!probe.ok) {
  console.error('auth failed', probe.status, probe.data);
  process.exit(1);
}

const clients = Array.isArray(probe.data?.clients) ? probe.data.clients : [];
const last20 = clients
  .filter((c) => c?.myphoner?.leadId || c?.myphoner?.lastWinnerWebhookAt)
  .sort((a, b) => new Date(winStamp(b)).getTime() - new Date(winStamp(a)).getTime())
  .slice(0, 20);

let missingAny = 0;
for (const c of last20) {
  const ig = c.details?.instagramUrl || '';
  const fb = c.details?.facebookUrl || '';
  const pr = c.details?.proffUrl || '';
  if (!ig || !fb || !pr) missingAny += 1;
  console.log(
    [
      c.businessName,
      `ig=${ig ? 'Y' : 'N'}`,
      `fb=${fb ? 'Y' : 'N'}`,
      `proff=${proffLabel(pr)}`,
      `id=${c.id}`,
    ].join(' | ')
  );
  if (!ig || !fb || !pr) {
    console.log('  missing detail', {
      ig: ig || null,
      fb: fb || null,
      pr: pr || null,
      phone: c.contactPhone || null,
      place: c.meetingPlace || null,
    });
  }
}
console.log(`complete: ${20 - missingAny}/20 have ig+fb+proff; ${missingAny} still missing at least one`);
