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
  const urls = [...html.matchAll(/https?:\/\/(?:www\.)?(?:instagram|facebook)\.com\/[^\s"'<>]+/gi)].map(
    (m) => m[0]
  );
  return [...new Set(urls)].slice(0, 15);
}

const jobs = [
  'Malernord Urheim instagram',
  'Malernord Trondheim facebook',
  '"city Bilpleie" Trondheim instagram',
  '"city Bilpleie" facebook',
  '"Deles Are Terjesen" facebook',
  '"Lundamo Camping" instagram',
  '"S & S" Kirkegata Trondheim facebook',
  'bilrigg.no orgnr OR "organisasjonsnummer"',
];

for (const q of jobs) {
  const urls = await brave(q);
  console.log('\nQ', q);
  console.log(urls);
  await sleep(1200);
}

// Apply known-good manual finds if present
const token = mintAdminToken();
const sales = await api('/api/admin/sales', { token });
const maler = (sales.data?.clients || []).find((c) => c.businessName === 'Maler Nord Trondheim');
if (maler) {
  const igCandidates = await brave('site:instagram.com Malernord');
  const fbCandidates = await brave('site:facebook.com Malernord');
  console.log('\nMalernord candidates', { igCandidates, fbCandidates });
}
