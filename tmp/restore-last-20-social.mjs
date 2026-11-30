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

// Snapshot from first successful production read before force-clear.
const RESTORE = {
  '1782040627408-q64ocl': {
    instagramUrl: 'https://www.instagram.com/rosatattoo000/',
    facebookUrl: 'https://www.facebook.com/61556547734296/',
    proffUrl: 'https://www.proff.no/selskap/x/x/x/933166996',
  },
  '1783860555699-tjw68v': {
    instagramUrl: 'https://www.instagram.com/61557894064744/',
    facebookUrl: 'https://www.facebook.com/61557894064744/',
    proffUrl: 'https://www.proff.no/selskap/x/x/x/933941752',
  },
  '1786099863809-3exhkp': {
    instagramUrl: 'https://www.instagram.com/mekverksted/',
    facebookUrl: 'https://www.facebook.com/people/Sunnset-Mek-Verksted/',
    proffUrl: 'https://www.proff.no/selskap/x/x/x/993601128',
  },
  '1786089679351-aka7xc': {
    instagramUrl: 'https://www.instagram.com/mpsbilskade/',
    facebookUrl: 'https://www.facebook.com/mpsbilskade/',
    proffUrl: 'https://www.proff.no/selskap/x/x/x/911665867',
  },
  '1786012631064-8vy8ct': {
    instagramUrl: 'https://www.instagram.com/61556143326459/',
    facebookUrl: 'https://www.facebook.com/61556143326459/',
    proffUrl: 'https://www.proff.no/selskap/x/x/x/932805065',
  },
  '1786010541129-71hvoz': {
    instagramUrl: 'https://www.instagram.com/100063689165023/',
    facebookUrl: 'https://www.facebook.com/100063689165023/',
    proffUrl: 'https://www.proff.no/selskap/x/x/x/931697269',
  },
  '1786009967979-blg31d': {
    instagramUrl: '',
    facebookUrl: '',
    proffUrl: 'https://www.proff.no/selskap/x/x/x/973226509',
  },
  '1786008626682-mnq0nz': {
    instagramUrl: 'https://www.instagram.com/odinsmekaniske/',
    facebookUrl: 'https://www.facebook.com/people/Odins-mekaniske/',
    proffUrl: 'https://www.proff.no/selskap/x/x/x/932867575',
  },
  '1786005541352-sge1f0': {
    instagramUrl: '',
    facebookUrl: '',
    proffUrl: '',
  },
  '1785922708451-wzunqc': {
    instagramUrl: 'https://www.instagram.com/rolandsenbetong/',
    facebookUrl: 'https://www.facebook.com/rolandsenbetong/',
    proffUrl: 'https://www.proff.no/selskap/x/x/x/912521044',
  },
  '1785840600827-241kwk': {
    instagramUrl: '',
    facebookUrl: '',
    proffUrl: '',
  },
  '1785835834488-xz9wdd': {
    instagramUrl: 'https://www.instagram.com/ss/',
    facebookUrl: 'https://www.facebook.com/ss/',
    proffUrl: '',
  },
  '1782045931024-6l5ar7': {
    // city Bilpleie had junk /p/ links — leave empty rather than restore bad data
    instagramUrl: '',
    facebookUrl: '',
    proffUrl: 'https://www.proff.no/selskap/x/x/x/920371078',
  },
  '1784805234997-1c47m9': {
    instagramUrl: '',
    facebookUrl: '',
    proffUrl: '',
  },
  '1784798533156-jg0ifv': {
    instagramUrl: 'https://www.instagram.com/100057610864196/',
    facebookUrl: 'https://www.facebook.com/100057610864196/',
    proffUrl: 'https://www.proff.no/selskap/x/x/x/916002394',
  },
  '1784636674358-d1ysai': {
    instagramUrl: 'https://www.instagram.com/bakerietpub/',
    facebookUrl: 'https://www.facebook.com/bakerietpub/',
    proffUrl: 'https://www.proff.no/selskap/x/x/x/924074167',
  },
  '1783418257835-e0m2cn': {
    instagramUrl: 'https://www.instagram.com/hairbeauty/',
    facebookUrl: 'https://www.facebook.com/hairbeauty/',
    proffUrl: 'https://www.proff.no/selskap/x/x/x/912183882',
  },
  '1783330863123-i4x1wi': {
    instagramUrl: 'https://www.instagram.com/shalaw20frisc383c2b8r20shalaw2/',
    facebookUrl: 'https://www.facebook.com/pages/Shalaw%20Fris%C3%83%C2%B8r%20Shalaw%20Hasan%20Gerdi/',
    proffUrl: 'https://www.proff.no/selskap/x/x/x/983988598',
  },
  '1783327687584-260ir2': {
    instagramUrl: 'https://www.instagram.com/far_mor_og_barn/',
    facebookUrl: 'https://www.facebook.com/morfarbarn.no/',
    proffUrl: 'https://www.proff.no/selskap/x/x/x/998050030',
  },
  '1782221822111-3bdzjn': {
    instagramUrl: 'https://www.instagram.com/rosto.oslo/',
    facebookUrl: 'https://www.facebook.com/rosto.oslo/',
    proffUrl: 'https://www.proff.no/selskap/x/x/x/989221744',
  },
};

const token = mintAdminToken();
const sales = await api('/api/admin/sales', { token });
const clients = Array.isArray(sales.data?.clients) ? sales.data.clients : [];
const byId = new Map(clients.map((c) => [c.id, c]));

let restored = 0;
for (const [id, links] of Object.entries(RESTORE)) {
  const client = byId.get(id);
  if (!client) {
    console.warn('missing client', id);
    continue;
  }
  const details = {
    ...(client.details || {}),
    instagramUrl: links.instagramUrl || '',
    facebookUrl: links.facebookUrl || '',
    proffUrl: links.proffUrl || client.details?.proffUrl || '',
  };
  const put = await api(`/api/admin/sales/${encodeURIComponent(id)}`, {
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
  console.log(put.ok ? 'RESTORED' : 'FAIL', client.businessName, put.status);
  if (put.ok) restored += 1;
}
console.log('restored', restored);
