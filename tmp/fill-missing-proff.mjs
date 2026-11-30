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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

function normalize(value = '') {
  return String(value || '')
    .replace(/[æÆ]/g, 'ae')
    .replace(/[øØ]/g, 'o')
    .replace(/[åÅ]/g, 'a')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function searchBrreg(name) {
  const url = `https://data.brreg.no/enhetsregisteret/api/enheter?navn=${encodeURIComponent(name)}&size=10`;
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) return [];
  const data = await res.json();
  return Array.isArray(data?._embedded?.enheter) ? data._embedded.enheter : [];
}

function scoreMatch(client, unit) {
  const name = normalize(client.businessName);
  const unitName = normalize(unit.navn);
  let score = 0;
  if (!name || !unitName) return 0;
  if (unitName === name) score += 8;
  if (unitName.includes(name) || name.includes(unitName)) score += 5;
  const tokens = name.split(' ').filter((t) => t.length >= 3);
  const hit = tokens.filter((t) => unitName.includes(t)).length;
  score += hit;
  const place = normalize(client.meetingPlace || client.details?.city || '');
  const city = normalize(unit?.forretningsadresse?.poststed || unit?.postadresse?.poststed || '');
  if (place && city && (place.includes(city) || city.includes(place.split(' ').pop()))) score += 3;
  return score;
}

const TARGET_NAMES = new Set([
  'Bilrigg Varebilinnredning Trondheim',
  'Deles Are Terjesen',
  'S & S',
  'Maler Nord Trondheim',
]);

const token = mintAdminToken();
const probe = await api('/api/admin/sales', { token });
if (!probe.ok) {
  console.error('auth failed', probe.status);
  process.exit(1);
}

const clients = (probe.data?.clients || []).filter((c) => TARGET_NAMES.has(c.businessName));
console.log('targets', clients.map((c) => c.businessName));

for (const client of clients) {
  if (client.details?.proffUrl) {
    console.log('skip already has proff', client.businessName, client.details.proffUrl);
    continue;
  }

  const queries = [
    client.businessName,
    client.businessName.replace(/\s+AS$/i, ''),
    client.businessName.split(' ').slice(0, 2).join(' '),
  ].filter(Boolean);

  let best = null;
  for (const q of queries) {
    const units = await searchBrreg(q);
    await sleep(300);
    for (const unit of units) {
      const score = scoreMatch(client, unit);
      if (!best || score > best.score) best = { unit, score, q };
    }
  }

  if (!best || best.score < 5 || !best.unit?.organisasjonsnummer) {
    console.log('NO MATCH', client.businessName, best);
    continue;
  }

  const orgnr = String(best.unit.organisasjonsnummer).replace(/\D+/g, '');
  const proffUrl = `https://www.proff.no/selskap/x/x/x/${orgnr}`;
  console.log('MATCH', client.businessName, '->', best.unit.navn, orgnr, `score=${best.score}`, `q=${best.q}`);

  const details = {
    ...(client.details || {}),
    organizationNumber: orgnr,
    proffUrl,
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
  console.log(put.ok ? 'OK' : 'FAIL', client.businessName, put.status, put.data?.message || '');
}

console.log('done');
