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

async function fetchText(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, redirect: 'follow' });
  const t = await r.text();
  return { status: r.status, final: r.url, len: t.length, text: t };
}

function extract(html) {
  const urls = [...html.matchAll(/https?:\/\/(?:www\.)?(?:instagram|facebook|fb)\.com\/[^\s"'<>]+/gi)].map(
    (m) => m[0]
  );
  const org = [
    ...html.matchAll(/(?:org(?:\.?\s*nr|anisasjonsnummer)|orgnr)[^\d]{0,20}(\d{3}\s?\d{3}\s?\d{3}|\d{9})/gi),
  ].map((m) => m[1].replace(/\s/g, ''));
  return { urls: [...new Set(urls)].slice(0, 20), org: [...new Set(org)] };
}

function canonicalizeInstagram(value = '') {
  try {
    const parsed = new URL(value);
    if (!parsed.host.includes('instagram.com')) return '';
    const first = parsed.pathname.split('/').filter(Boolean)[0] || '';
    if (!first || ['p', 'reel', 'reels', 'stories', 'explore', 'accounts'].includes(first.toLowerCase())) return '';
    return `https://www.instagram.com/${first}/`;
  } catch {
    return '';
  }
}

function canonicalizeFacebook(value = '') {
  try {
    const parsed = new URL(value);
    if (!(parsed.host.includes('facebook.com') || parsed.host.includes('fb.com'))) return '';
    const first = parsed.pathname.split('/').filter(Boolean)[0] || '';
    if (!first || ['pages', 'profile.php', 'groups', 'share', 'watch', 'events'].includes(first.toLowerCase())) {
      if (first.toLowerCase() === 'pages') {
        const segs = parsed.pathname.split('/').filter(Boolean);
        if (segs.length >= 2) return `https://www.facebook.com/pages/${segs[1]}/`;
      }
      return '';
    }
    return `https://www.facebook.com/${first}/`;
  } catch {
    return '';
  }
}

for (const url of ['https://www.bilrigg.no/', 'https://www.malernord.no/']) {
  try {
    const page = await fetchText(url);
    console.log('\nSITE', url, page.status, page.final, page.len);
    console.log(extract(page.text));
  } catch (e) {
    console.log(url, e.message);
  }
}

for (const q of ['BILRIGG', 'Malernord', 'MALER NORD', 'S&S TRONDHEIM']) {
  const r = await fetch(
    `https://data.brreg.no/enhetsregisteret/api/enheter?navn=${encodeURIComponent(q)}&size=10`
  );
  const d = await r.json();
  console.log(
    'BRREG',
    q,
    (d?._embedded?.enheter || [])
      .slice(0, 6)
      .map((u) =>
        [u.organisasjonsnummer, u.navn, u.forretningsadresse?.adresse?.[0], u.forretningsadresse?.poststed].join(
          ' | '
        )
      )
  );
}

const token = mintAdminToken();
const sales = await api('/api/admin/sales', { token });
const byName = Object.fromEntries((sales.data?.clients || []).map((c) => [c.businessName, c]));

// Clear junk ss/ socials on S & S
const ss = byName['S & S'];
if (ss) {
  const ig = ss.details?.instagramUrl || '';
  const fb = ss.details?.facebookUrl || '';
  if (/instagram\.com\/ss\/?$/i.test(ig) || /facebook\.com\/ss\/?$/i.test(fb)) {
    const details = { ...(ss.details || {}), instagramUrl: '', facebookUrl: '', proffUrl: '' };
    const put = await api(`/api/admin/sales/${encodeURIComponent(ss.id)}`, {
      method: 'PUT',
      token,
      body: {
        businessName: ss.businessName,
        contactPerson: ss.contactPerson,
        contactEmail: ss.contactEmail,
        contactPhone: ss.contactPhone,
        industry: ss.industry,
        websiteDomain: ss.websiteDomain,
        meetingMode: ss.meetingMode,
        meetingPlace: ss.meetingPlace,
        agreedTime: ss.agreedTime,
        meetingAt: ss.meetingAt,
        details,
      },
    });
    console.log('\ncleared junk S&S social+proff', put.ok, put.status);
  }
}

// Apply website-found links for Bilrigg / Maler Nord
async function enrichFromSite(name, siteUrl) {
  const client = byName[name];
  if (!client) return;
  const page = await fetchText(siteUrl);
  const found = extract(page.text);
  const ig = found.urls.map(canonicalizeInstagram).find(Boolean) || '';
  const fb = found.urls.map(canonicalizeFacebook).find(Boolean) || '';
  const orgnr = found.org[0] || '';
  const proffUrl = orgnr ? `https://www.proff.no/selskap/x/x/x/${orgnr}` : client.details?.proffUrl || '';
  console.log('\nENRICH', name, { ig, fb, orgnr, proffUrl, rawUrls: found.urls });
  if (!ig && !fb && !orgnr) return;
  const details = {
    ...(client.details || {}),
    ...(ig ? { instagramUrl: ig } : {}),
    ...(fb ? { facebookUrl: fb } : {}),
    ...(orgnr ? { organizationNumber: orgnr, proffUrl } : {}),
    website: client.details?.website || siteUrl,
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
      websiteDomain: client.websiteDomain || new URL(siteUrl).hostname.replace(/^www\./, ''),
      meetingMode: client.meetingMode,
      meetingPlace: client.meetingPlace,
      agreedTime: client.agreedTime,
      meetingAt: client.meetingAt,
      details,
    },
  });
  console.log(put.ok ? 'OK' : 'FAIL', name, put.status);
}

await enrichFromSite('Bilrigg Varebilinnredning Trondheim', 'https://www.bilrigg.no/');
await enrichFromSite('Maler Nord Trondheim', 'https://www.malernord.no/');
