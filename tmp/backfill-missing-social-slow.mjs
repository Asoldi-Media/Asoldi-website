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
const SERPAPI_API_KEY = process.env.SERPAPI_API_KEY || process.env.SERP_API_KEY || '';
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

const sanitizeText = (value = '') => String(value ?? '').trim();
function coerceHttpUrl(value = '') {
  const raw = sanitizeText(value);
  if (!raw) return '';
  const candidate = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(raw) ? raw : `https://${raw}`;
  try {
    const parsed = new URL(candidate);
    return /^https?:$/i.test(parsed.protocol) ? parsed.toString() : '';
  } catch {
    return '';
  }
}
function normalizeSearchText(value = '') {
  return String(value || '')
    .replace(/[æÆ]/g, 'ae')
    .replace(/[øØ]/g, 'o')
    .replace(/[åÅ]/g, 'a')
    .replace(/caf(?=e|é)/gi, 'kaf')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function buildBusinessSearchTokens(values = []) {
  const stopWords = new Set(['as', 'og', 'the', 'for', 'and', 'med', 'til', 'hos', 'butikk', 'norge', 'holding', 'gruppen', 'group', 'invest', 'konsern', 'ans', 'enk']);
  return [...new Set(normalizeSearchText((Array.isArray(values) ? values : [values]).join(' ')).split(' ').filter((t) => t.length >= 3 && !stopWords.has(t)))].slice(0, 10);
}
function extractCityTokenFromLocationHint(value = '') {
  const parts = sanitizeText(value).split(',').map((p) => sanitizeText(p)).filter(Boolean);
  const tail = parts[parts.length - 1] || sanitizeText(value);
  return normalizeSearchText(tail.replace(/^\d{4}\s+/, '')).split(' ')[0] || '';
}
function canonicalizeInstagramProfileUrl(value = '') {
  const normalized = coerceHttpUrl(value);
  if (!normalized) return '';
  try {
    const parsed = new URL(normalized);
    if (!parsed.host.toLowerCase().includes('instagram.com')) return '';
    const segments = parsed.pathname.split('/').map((e) => sanitizeText(e)).filter(Boolean);
    const first = sanitizeText(segments[0]).toLowerCase();
    if (!first || ['p', 'reel', 'reels', 'stories', 'explore', 'accounts'].includes(first)) return '';
    return `https://www.instagram.com/${segments[0]}/`;
  } catch {
    return '';
  }
}
function canonicalizeFacebookProfileUrl(value = '') {
  const normalized = coerceHttpUrl(value);
  if (!normalized) return '';
  try {
    const parsed = new URL(normalized);
    const host = parsed.host.toLowerCase();
    if (!(host.includes('facebook.com') || host.includes('fb.com'))) return '';
    const segments = parsed.pathname.split('/').map((e) => sanitizeText(e)).filter(Boolean);
    if (!segments.length) return '';
    const first = sanitizeText(segments[0]).toLowerCase();
    if (first === 'profile.php') {
      const id = sanitizeText(parsed.searchParams.get('id'));
      return id ? `https://www.facebook.com/profile.php?id=${encodeURIComponent(id)}` : '';
    }
    if (['share', 'photos', 'events', 'groups', 'watch', 'reel', 'search', 'login', 'p'].includes(first)) return '';
    if ((first === 'pages' || first === 'people') && segments[1]) return `https://www.facebook.com/${segments[0]}/${segments[1]}/`;
    return `https://www.facebook.com/${segments[0]}/`;
  } catch {
    return '';
  }
}
function scoreCandidate(entry, context) {
  const haystack = normalizeSearchText(`${entry.title || ''} ${entry.snippet || ''} ${entry.url || ''}`);
  let score = 0;
  for (const token of context.businessTokens || []) if (token && haystack.includes(token)) score += 2;
  if (context.cityToken && ` ${haystack} `.includes(` ${context.cityToken} `)) score += 2;
  return score;
}
function selectBest(results, { context, normalizeUrl, requireIdentifierMatch = false }) {
  const businessTokens = context.businessTokens || [];
  const name = normalizeSearchText(context.businessName || '');
  const scored = results
    .map((entry) => {
      const url = normalizeUrl(entry.url || '');
      if (!url) return null;
      const haystack = normalizeSearchText(`${entry.title || ''} ${entry.snippet || ''} ${entry.url || ''}`);
      const score = scoreCandidate(entry, context);
      const tokenMatches = businessTokens.filter((t) => t && haystack.includes(t)).length;
      const exact = Boolean(name && haystack.includes(name));
      return { url, score, tokenMatches, exact, confidence: score + (exact ? 2 : 0) + Math.min(2, tokenMatches) };
    })
    .filter(Boolean)
    .sort((a, b) => b.confidence - a.confidence || b.score - a.score);
  if (!scored.length) return { url: '', reason: 'no-valid-candidates' };
  const top = scored[0];
  const second = scored[1];
  if (top.score < 4) return { url: '', reason: 'score-below-min' };
  if (top.tokenMatches < 2 && !top.exact) return { url: '', reason: 'insufficient-token-matches' };
  if (requireIdentifierMatch && !top.exact && top.tokenMatches < 2) return { url: '', reason: 'missing-handle-match' };
  if (second && top.confidence - second.confidence < 2) return { url: '', reason: 'ambiguous-top-candidates' };
  return { url: top.url, reason: 'resolved' };
}

async function searchSerpApi(query) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);
    try {
      const params = new URLSearchParams({ engine: 'google', q: query, api_key: SERPAPI_API_KEY, num: '20', hl: 'no', gl: 'no' });
      const response = await fetch(`https://serpapi.com/search.json?${params}`, { headers: { Accept: 'application/json' }, signal: controller.signal });
      clearTimeout(timeout);
      if (response.status === 429) {
        const wait = 15000 * (attempt + 1);
        console.warn(`  429 for "${query}" — waiting ${wait}ms`);
        await sleep(wait);
        continue;
      }
      if (!response.ok) {
        console.warn(`  HTTP ${response.status} for "${query}"`);
        return [];
      }
      const payload = await response.json().catch(() => ({}));
      return (payload.organic_results || [])
        .map((entry) => ({
          url: coerceHttpUrl(entry.link || entry.redirect_link || ''),
          title: sanitizeText(entry.title || ''),
          snippet: sanitizeText(entry.snippet || ''),
        }))
        .filter((e) => e.url)
        .slice(0, 20);
    } catch (error) {
      clearTimeout(timeout);
      console.warn(`  error: ${error?.message || error}`);
      await sleep(5000);
    }
  }
  return [];
}

async function resolveProvider(provider, context) {
  const site = provider === 'facebook' ? 'facebook.com' : 'instagram.com';
  const queries = [
    `"${context.businessName}" site:${site}`,
    `${context.businessName} ${context.cityToken} site:${site}`.trim(),
    `${context.businessName} ${provider}`,
  ].filter(Boolean);
  const pooled = new Map();
  for (const query of queries) {
    const results = await searchSerpApi(query);
    await sleep(2000);
    for (const [index, entry] of results.entries()) {
      if (!pooled.has(entry.url)) pooled.set(entry.url, { ...entry, position: index });
    }
  }
  return selectBest([...pooled.values()], {
    context,
    normalizeUrl: provider === 'facebook' ? canonicalizeFacebookProfileUrl : canonicalizeInstagramProfileUrl,
    requireIdentifierMatch: provider === 'instagram',
  });
}

function winStamp(client = {}) {
  return client?.myphoner?.lastWinnerWebhookAt || client?.myphoner?.latestEventAt || client?.createdAt || '';
}

function needsSocial(client) {
  const ig = canonicalizeInstagramProfileUrl(client?.details?.instagramUrl || '');
  const fb = canonicalizeFacebookProfileUrl(client?.details?.facebookUrl || '');
  return !ig || !fb;
}

function extractOrgnr(client, lead) {
  const fromProff = String(client?.details?.proffUrl || '').match(/(\d{9})(?:\/)?$/);
  if (fromProff?.[1]) return fromProff[1];
  const raw = String(lead?.lead_data?.orgnr || '').replace(/\D+/g, '');
  return raw.length === 9 ? raw : '';
}

const token = mintAdminToken();
const sales = await api('/api/admin/sales', { token });
const clients = Array.isArray(sales.data?.clients) ? sales.data.clients : [];
const last20 = clients
  .filter((c) => c?.myphoner?.leadId || c?.myphoner?.lastWinnerWebhookAt)
  .sort((a, b) => new Date(winStamp(b)) - new Date(winStamp(a)))
  .slice(0, 20);
const targets = last20.filter(needsSocial);
console.log(`Last 20 wins: ${last20.length}. Missing/invalid social: ${targets.length}`);

for (const client of targets) {
  const leadId = sanitizeText(client?.myphoner?.leadId);
  let lead = null;
  if (leadId) {
    const leadRes = await myphonerApi.fetchMyPhonerLeadById(leadId);
    if (leadRes.success) lead = leadRes.data;
  }
  const orgnr = extractOrgnr(client, lead);
  const meetingPlace = sanitizeText(client.meetingPlace || lead?.lead_data?.address || '');
  const context = {
    businessName: client.businessName,
    cityToken: extractCityTokenFromLocationHint(meetingPlace),
    businessTokens: buildBusinessSearchTokens([client.businessName]),
    organizationNumber: orgnr,
  };

  let instagramUrl = canonicalizeInstagramProfileUrl(client.details?.instagramUrl || '');
  let facebookUrl = canonicalizeFacebookProfileUrl(client.details?.facebookUrl || '');
  let igReason = instagramUrl ? 'kept' : '';
  let fbReason = facebookUrl ? 'kept' : '';

  if (!instagramUrl) {
    const ig = await resolveProvider('instagram', context);
    instagramUrl = ig.url || '';
    igReason = ig.reason;
  }
  if (!facebookUrl) {
    const fb = await resolveProvider('facebook', context);
    facebookUrl = fb.url || '';
    fbReason = fb.reason;
  }

  const proffUrl =
    sanitizeText(client.details?.proffUrl) ||
    (orgnr ? `https://www.proff.no/selskap/x/x/x/${orgnr}` : '');

  const details = {
    ...(client.details || {}),
    instagramUrl,
    facebookUrl,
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
  console.log(
    `${put.ok ? 'OK' : 'FAIL'} ${client.businessName} | ig=${igReason} ${instagramUrl || '-'} | fb=${fbReason} ${facebookUrl || '-'} | proff=${proffUrl || '-'}`
  );
}

console.log('done');
