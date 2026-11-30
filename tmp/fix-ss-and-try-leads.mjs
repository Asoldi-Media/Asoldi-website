import dotenv from 'dotenv';
import { createHmac } from 'crypto';
import { existsSync } from 'fs';
import { resolve } from 'path';
import * as myphonerApi from '../lib/myphoner-api.js';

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

async function putClient(token, client, details) {
  return api(`/api/admin/sales/${encodeURIComponent(client.id)}`, {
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
}

const NAMES = [
  'S & S',
  'Bilrigg Varebilinnredning Trondheim',
  'Maler Nord Trondheim',
  'Deles Are Terjesen',
  'city Bilpleie',
  'Lundamo Camping',
];

const token = mintAdminToken();
const sales = await api('/api/admin/sales', { token });
const clients = (sales.data?.clients || []).filter((c) => NAMES.includes(c.businessName));

for (const client of clients) {
  const leadId = String(client?.myphoner?.leadId || '').trim();
  let lead = null;
  if (leadId) {
    const leadRes = await myphonerApi.fetchMyPhonerLeadById(leadId);
    if (leadRes.success) lead = leadRes.data;
  }
  const ld = lead?.lead_data || {};
  console.log('\n===', client.businessName, '===');
  console.log('leadId', leadId || '-');
  console.log('current', {
    ig: client.details?.instagramUrl || null,
    fb: client.details?.facebookUrl || null,
    proff: client.details?.proffUrl || null,
  });
  console.log('lead_data keys', Object.keys(ld));
  console.log('lead_data sample', {
    orgnr: ld.orgnr || ld.organization_number || ld.organisasjonsnummer || null,
    company: ld.company || ld.business_name || ld.name || null,
    address: ld.address || ld.adresse || null,
    city: ld.city || ld.poststed || null,
    website: ld.website || ld.web || null,
    facebook: ld.facebook || null,
    instagram: ld.instagram || null,
    comment: String(lead?.comment || '').slice(0, 200),
  });

  if (client.businessName === 'S & S' && /937086946/.test(client.details?.proffUrl || '')) {
    const details = { ...(client.details || {}), proffUrl: '', organizationNumber: '' };
    const put = await putClient(token, client, details);
    console.log('cleared bad S&S proff', put.ok, put.status);
  }

  const orgRaw = String(ld.orgnr || ld.organization_number || ld.organisasjonsnummer || '').replace(/\D+/g, '');
  if (orgRaw.length === 9 && !client.details?.proffUrl) {
    const proffUrl = `https://www.proff.no/selskap/x/x/x/${orgRaw}`;
    const details = {
      ...(client.details || {}),
      organizationNumber: orgRaw,
      proffUrl,
    };
    const put = await putClient(token, client, details);
    console.log('set proff from lead', put.ok, proffUrl);
  }
}
