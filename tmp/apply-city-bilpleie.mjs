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

async function brave(query) {
  const targetUrl = `https://search.brave.com/search?q=${encodeURIComponent(query)}&source=web`;
  const res = await fetch(targetUrl, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      Accept: 'text/html',
    },
  });
  const html = await res.text();
  return [...new Set([...html.matchAll(/https?:\/\/(?:www\.)?instagram\.com\/[^\s"'<>]+/gi)].map((m) => m[0]))];
}

const token = mintAdminToken();
const sales = await api('/api/admin/sales', { token });
const client = (sales.data?.clients || []).find((c) => c.businessName === 'city Bilpleie');
if (!client) {
  console.error('not found');
  process.exit(1);
}

const igHits = await brave('"citybilpleie" OR "city bilpleie" site:instagram.com');
console.log('ig hits', igHits.slice(0, 10));

const instagramUrl =
  igHits
    .map((u) => {
      try {
        const p = new URL(u);
        const h = (p.pathname.split('/').filter(Boolean)[0] || '').toLowerCase();
        if (!h || ['p', 'reel', 'explore'].includes(h)) return '';
        if (h.includes('city') && h.includes('bil')) return `https://www.instagram.com/${h}/`;
        return '';
      } catch {
        return '';
      }
    })
    .find(Boolean) || '';

const details = {
  ...(client.details || {}),
  facebookUrl: 'https://www.facebook.com/citybilpleie/',
  ...(instagramUrl ? { instagramUrl } : {}),
};

const put = await api(`/api/admin/sales/${encodeURIComponent(client.id)}`, {
  method: 'PUT',
  token,
  body: {
    businessName: client.businessName,
    contactPerson: client.contactPerson,
    contactEmail: client.contactEmail,
    contactPhone: client.contactPhone,
    industry: client.industry,
    websiteDomain: client.websiteDomain,
    meetingMode: client.meetingMode,
    meetingPlace: client.meetingPlace,
    agreedTime: client.agreedTime,
    meetingAt: client.meetingAt,
    details,
  },
});
console.log(put.ok ? 'OK' : 'FAIL', put.status, { facebookUrl: details.facebookUrl, instagramUrl: details.instagramUrl || null });
