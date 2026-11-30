import dotenv from 'dotenv';
import { createHmac } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { resolve } from 'path';

dotenv.config({ path: resolve('.env') });
if (existsSync(resolve('.env.hostinger'))) {
  dotenv.config({ path: resolve('.env.hostinger'), override: true });
}

const BASE = (process.env.BACKFILL_BASE_URL || process.env.APP_URL || 'https://asoldi.com').replace(/\/$/, '');
const ADMIN_SECRET = String(process.env.ADMIN_SECRET || '').trim();
const ADMIN_USERNAME = String(process.env.ADMIN_USERNAME || '').trim();
const ADMIN_PASSWORD = String(process.env.ADMIN_PASSWORD || '').trim();

console.log('BASE', BASE);
console.log('ADMIN_SECRET', ADMIN_SECRET ? `set len=${ADMIN_SECRET.length}` : 'missing');
console.log('ADMIN_USERNAME', ADMIN_USERNAME || 'missing');
console.log('ADMIN_PASSWORD', ADMIN_PASSWORD ? `set len=${ADMIN_PASSWORD.length}` : 'missing');

function mintAdminToken() {
  const payload = { role: 'admin', username: ADMIN_USERNAME || 'asoldi.com', at: Date.now() };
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
    data = { raw: text?.slice(0, 300) };
  }
  return { status: res.status, ok: res.ok, data };
}

let token = '';
if (ADMIN_SECRET) {
  token = mintAdminToken();
  const probe = await api('/api/admin/sales', { token });
  console.log('minted-token sales', probe.status, Array.isArray(probe.data?.clients) ? probe.data.clients.length : probe.data?.message || probe.data);
  if (probe.ok) {
    const clients = probe.data.clients || [];
    const hits = clients.filter((c) => /mad|performance|faa?ness|arm bil|dekkteam|rosendal|ssu/i.test(JSON.stringify(c)));
    console.log('interesting hits', hits.length);
    for (const c of hits) {
      console.log({
        biz: c.businessName,
        product: c.product,
        list: c.myphoner?.listName,
        listId: c.myphoner?.listId,
        leadId: c.myphoner?.leadId,
        status: c.status,
        meet: c.meetingAt,
        cal: c.calendar?.eventId || '',
      });
    }
    const lists = {};
    for (const c of clients) {
      const k = `${c.myphoner?.listId || 'none'}|${c.myphoner?.listName || '(nolist)'}|${c.product || 'noprod'}`;
      lists[k] = (lists[k] || 0) + 1;
    }
    console.log('list/product distribution', lists);
    process.exit(0);
  }
}

if (ADMIN_USERNAME && ADMIN_PASSWORD) {
  const login = await api('/api/admin/login', {
    method: 'POST',
    body: { username: ADMIN_USERNAME, password: ADMIN_PASSWORD },
  });
  console.log('login', login.status, login.data?.message || Object.keys(login.data || {}));
  token = login.data?.token || '';
  if (token) {
    const probe = await api('/api/admin/sales', { token });
    console.log('login-token sales', probe.status, Array.isArray(probe.data?.clients) ? probe.data.clients.length : probe.data?.message);
  }
}
