import dotenv from 'dotenv';
import { createHmac } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { resolve, join } from 'path';

dotenv.config({ path: resolve('.env') });
if (existsSync(resolve('.env.hostinger'))) {
  dotenv.config({ path: resolve('.env.hostinger'), override: true });
}

const BASE = (process.env.BACKFILL_BASE_URL || process.env.APP_URL || 'https://asoldi.com').replace(/\/$/, '');
const ADMIN_SECRET = String(process.env.ADMIN_SECRET || '').trim();

const FILES = [
  '52d33686bcbd.wav',
  'd9977cf80ce9.wav',
  'ffc173e1c462.wav',
  '3326d48e9a7c.wav',
  'ab1a44523301.wav',
  '4892f2f66d74.wav',
  'f9daea242ead.wav',
  '480800c909d5.wav',
  'ed2800ef078f.wav',
  '71848900d2d1.wav',
  '92b37a1c1de2.wav',
];

function mintAdminToken() {
  const payload = { role: 'admin', username: process.env.ADMIN_USERNAME || 'asoldi.com', at: Date.now() };
  const data = JSON.stringify(payload);
  const sig = createHmac('sha256', ADMIN_SECRET).update(data).digest('hex');
  return Buffer.from(JSON.stringify({ data, sig })).toString('base64url');
}

function extractPhone(buffer) {
  const metadataText = buffer.toString('latin1');
  const compactText = metadataText.replace(/[^\x20-\x7E]+/g, ' ');
  const explicitMatch = compactText.match(/(?:Recording|Destination|Phone|To)\s*[:#-]?\s*(\+?\d[\d\s()./-]{6,}\d)/i);
  if (explicitMatch?.[1]) return String(explicitMatch[1]).trim();
  const m = compactText.match(/\+?47[\d\s()./-]{6,14}/);
  return m?.[0] ? String(m[0]).trim() : '';
}

function digits(value = '') {
  return String(value || '').replace(/\D/g, '');
}

function phonesMatch(a = '', b = '') {
  const left = digits(a);
  const right = digits(b);
  if (!left || !right) return false;
  const a8 = left.slice(-8);
  const b8 = right.slice(-8);
  return a8 === b8 || left.endsWith(right) || right.endsWith(left);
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
    data = { raw: String(text || '').slice(0, 300) };
  }
  return { status: res.status, ok: res.ok, data };
}

async function waitForAudioFile(fileName, attempts = 24) {
  const url = `${BASE}/myphoner-audio/${encodeURIComponent(fileName)}`;
  for (let i = 1; i <= attempts; i += 1) {
    try {
      const res = await fetch(url, { method: 'HEAD' });
      if (res.ok) return true;
      // Some hosts reject HEAD; try a tiny GET range.
      const get = await fetch(url, { headers: { Range: 'bytes=0-1' } });
      if (get.ok || get.status === 206) return true;
      console.log(`wait ${fileName} attempt ${i}: ${res.status}/${get.status}`);
    } catch (error) {
      console.log(`wait ${fileName} attempt ${i}: ${error.message}`);
    }
    await new Promise((r) => setTimeout(r, 15000));
  }
  return false;
}

const token = mintAdminToken();
console.log('1) Load production sales');
const sales = await api('/api/admin/sales', { token });
if (!sales.ok) {
  console.error(sales);
  process.exit(1);
}
const clients = Array.isArray(sales.data?.clients) ? sales.data.clients : [];

const mappings = [];
for (const fileName of FILES) {
  const localPath = join('public', 'myphoner-audio', fileName);
  if (!existsSync(localPath)) {
    console.warn('missing local file', fileName);
    continue;
  }
  const phone = extractPhone(readFileSync(localPath));
  const matches = clients.filter((client) => phonesMatch(client.contactPhone, phone));
  mappings.push({
    fileName,
    callId: fileName.replace(/\.wav$/i, ''),
    phone,
    matches: matches.map((client) => ({
      id: client.id,
      biz: client.businessName,
      hasRec: Boolean(client.myphoner?.latestRecordingUrl),
      leadId: client.myphoner?.leadId || '',
    })),
  });
}

console.log('\n2) Mapping preview');
for (const row of mappings) {
  console.log(row);
}

console.log('\n3) Wait for first audio file on production CDN/static');
const ready = await waitForAudioFile(FILES[0]);
if (!ready) {
  console.error('Audio files not reachable on production yet. Deploy may still be running.');
  process.exit(1);
}
console.log('audio host ready');

console.log('\n4) sync-local-recordings fillMissingOnly');
const sync = await api('/api/admin/sales/sync-local-recordings', {
  method: 'POST',
  token,
  body: { dryRun: false, fillMissingOnly: true },
});
console.log(sync.status, {
  updated: sync.data?.updated?.length ?? sync.data?.applied?.length ?? sync.data?.updated,
  skippedExisting: sync.data?.skippedExistingRecording ?? sync.data?.skippedExisting,
  unmatched: sync.data?.unmatchedByPhone?.length,
  noPhone: sync.data?.filesWithoutPhone?.length,
  message: sync.data?.message,
  keys: sync.data ? Object.keys(sync.data) : [],
});

console.log('\n5) Explicit attach for missing-only phone matches');
const attachResults = [];
for (const row of mappings) {
  const target = row.matches.find((entry) => !entry.hasRec) || null;
  if (!target) {
    attachResults.push({ fileName: row.fileName, action: 'skip-has-audio-or-no-match', matches: row.matches });
    continue;
  }
  const recordingUrl = `${BASE}/myphoner-audio/${encodeURIComponent(row.fileName)}`;
  const attached = await api('/api/admin/integrations/myphoner/attach-recording', {
    method: 'POST',
    token,
    body: {
      clientId: target.id,
      leadId: target.leadId,
      recordingUrl,
      callId: row.callId,
      destinationNumber: row.phone,
    },
  });
  attachResults.push({
    fileName: row.fileName,
    biz: target.biz,
    status: attached.status,
    ok: attached.ok,
    url: attached.data?.client?.myphoner?.latestRecordingUrl || '',
    message: attached.data?.message,
  });
}
for (const row of attachResults) console.log(row);

console.log('\n6) Final missing-audio check for mapped businesses');
const final = await api('/api/admin/sales', { token });
const finalClients = Array.isArray(final.data?.clients) ? final.data.clients : [];
for (const row of mappings) {
  const matched = finalClients.filter((client) => phonesMatch(client.contactPhone, row.phone));
  for (const client of matched) {
    console.log({
      fileName: row.fileName,
      biz: client.businessName,
      hasRec: Boolean(client.myphoner?.latestRecordingUrl),
      url: client.myphoner?.latestRecordingUrl || '',
    });
  }
}
