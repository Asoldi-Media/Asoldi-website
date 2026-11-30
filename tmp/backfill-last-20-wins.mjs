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
const FORCE_REFRESH_SOCIAL = String(process.env.FORCE_REFRESH_SOCIAL || '1') !== '0';

if (!ADMIN_SECRET) {
  console.error('Missing ADMIN_SECRET');
  process.exit(1);
}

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
console.log('auth probe', probe.status, Array.isArray(probe.data?.clients) ? probe.data.clients.length : 'no-clients');
if (!probe.ok) process.exit(1);

const clients = Array.isArray(probe.data?.clients) ? probe.data.clients : [];
const withWinner = clients
  .filter((c) => c?.myphoner?.leadId || c?.myphoner?.lastWinnerWebhookAt)
  .sort((a, b) => new Date(winStamp(b)).getTime() - new Date(winStamp(a)).getTime());
const last20 = withWinner.slice(0, 20);
const clientIds = last20.map((c) => c.id).filter(Boolean);

console.log('selected', last20.length);
for (const c of last20) {
  console.log(
    [
      c.businessName,
      `win=${String(winStamp(c)).slice(0, 10)}`,
      `ig=${c.details?.instagramUrl ? 'Y' : 'N'}`,
      `fb=${c.details?.facebookUrl ? 'Y' : 'N'}`,
      `proff=${proffLabel(c.details?.proffUrl)}`,
      c.id,
    ].join(' | ')
  );
}

if (FORCE_REFRESH_SOCIAL) {
  console.log('\nClearing Instagram/Facebook on selected clients so the new finder can re-resolve...');
  let cleared = 0;
  for (const client of last20) {
    const details = {
      ...(client.details || {}),
      instagramUrl: '',
      facebookUrl: '',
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
    if (!put.ok) {
      console.warn('clear failed', client.businessName, put.status, put.data?.message || '');
      continue;
    }
    cleared += 1;
  }
  console.log('cleared social on', cleared, 'clients');
}

console.log('\nRunning backfill-links (onlyMissing=false, repairLeadLinks=true)...');
const backfill = await api('/api/admin/sales/backfill-links', {
  method: 'POST',
  token,
  body: {
    dryRun: false,
    onlyMissing: false,
    repairLeadLinks: true,
    clientIds,
    limit: 0,
  },
});

console.log('backfill status', backfill.status);
const summary = backfill.data?.summary || {};
console.log(
  JSON.stringify(
    {
      ok: backfill.data?.ok,
      updatedClients: summary.updatedClients,
      unchangedClients: summary.unchangedClients,
      unresolvedClients: summary.unresolvedClients,
      leadFetched: summary.leadFetched,
      coverageBefore: summary.coverageBefore,
      coverageAfter: summary.coverageAfter,
      reasonCounts: summary.reasonCounts,
      changed: (backfill.data?.changed || []).map((entry) => ({
        businessName: entry.businessName,
        changedFields: entry.changedFields,
        socialDiagnostics: entry.socialDiagnostics,
      })),
    },
    null,
    2
  )
);

const afterSales = await api('/api/admin/sales', { token });
const afterClients = Array.isArray(afterSales.data?.clients) ? afterSales.data.clients : [];
const byId = new Map(afterClients.map((c) => [c.id, c]));
console.log('\nAfter:');
for (const before of last20) {
  const after = byId.get(before.id);
  if (!after) continue;
  console.log(
    [
      after.businessName,
      `ig:${before.details?.instagramUrl ? 'Y' : 'N'}->${after.details?.instagramUrl ? 'Y' : 'N'}`,
      `fb:${before.details?.facebookUrl ? 'Y' : 'N'}->${after.details?.facebookUrl ? 'Y' : 'N'}`,
      `proff:${proffLabel(before.details?.proffUrl)}->${proffLabel(after.details?.proffUrl)}`,
      after.details?.instagramUrl || '-',
      after.details?.facebookUrl || '-',
      after.details?.proffUrl || '-',
    ].join(' | ')
  );
}
