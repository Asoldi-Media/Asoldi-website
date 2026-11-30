/**
 * Re-enrich the latest 20 MyPhoner wins using LOCAL SerpAPI credentials,
 * then write Instagram/Facebook/Proff back to production Sales.
 */
import dotenv from 'dotenv';
import { createHmac } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { resolve } from 'path';
import * as myphonerApi from '../lib/myphoner-api.js';

dotenv.config({ path: resolve('.env') });
if (existsSync(resolve('.env.hostinger'))) {
  dotenv.config({ path: resolve('.env.hostinger'), override: true });
}

const BASE = (process.env.BACKFILL_BASE_URL || 'https://asoldi.com').replace(/\/$/, '');
const ADMIN_SECRET = process.env.ADMIN_SECRET;
const SERPAPI_API_KEY = process.env.SERPAPI_API_KEY || process.env.SERP_API_KEY || '';

if (!ADMIN_SECRET) {
  console.error('Missing ADMIN_SECRET');
  process.exit(1);
}
if (!SERPAPI_API_KEY) {
  console.error('Missing SERPAPI_API_KEY in local .env');
  process.exit(1);
}

// Load helpers from verify harness by evaling shared pieces — keep in sync with server defaults.
const sanitizeText = (value = '') => String(value ?? '').trim();
function coerceHttpUrl(value = '') {
  const raw = sanitizeText(value);
  if (!raw) return '';
  const hasProtocol = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(raw);
  const candidate = hasProtocol ? raw : `https://${raw}`;
  try {
    const parsed = new URL(candidate);
    if (!/^https?:$/i.test(parsed.protocol)) return '';
    return parsed.toString();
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
  const stopWords = new Set([
    'as', 'og', 'the', 'for', 'and', 'med', 'til', 'hos', 'butikk', 'norge',
    'holding', 'gruppen', 'group', 'invest', 'konsern', 'ans', 'enk',
  ]);
  const tokens = normalizeSearchText((Array.isArray(values) ? values : [values]).join(' '))
    .split(' ')
    .map((entry) => sanitizeText(entry))
    .filter((entry) => entry.length >= 3 && !stopWords.has(entry));
  return [...new Set(tokens)].slice(0, 10);
}
function extractCityTokenFromLocationHint(value = '') {
  const raw = sanitizeText(value);
  if (!raw) return '';
  const parts = raw.split(',').map((p) => sanitizeText(p)).filter(Boolean);
  const tail = parts[parts.length - 1] || raw;
  const withoutZip = tail.replace(/^\d{4}\s+/, '').trim();
  return normalizeSearchText(withoutZip).split(' ')[0] || '';
}
function haystackHasCityToken(haystack = '', cityToken = '') {
  const token = sanitizeText(cityToken);
  if (!token || !haystack) return false;
  return ` ${haystack} `.includes(` ${token} `);
}
function scoreSalesSearchCandidate(candidate = {}, context = {}) {
  const haystack = normalizeSearchText(
    `${sanitizeText(candidate.title)} ${sanitizeText(candidate.snippet)} ${sanitizeText(candidate.url)}`
  );
  if (!haystack) return 0;
  const businessTokens = Array.isArray(context.businessTokens) ? context.businessTokens : [];
  const cityToken = sanitizeText(context.cityToken);
  const organizationNumber = sanitizeText(context.organizationNumber);
  let score = 0;
  for (const token of businessTokens) {
    if (token && haystack.includes(token)) score += 2;
  }
  if (haystackHasCityToken(haystack, cityToken)) score += 2;
  if (organizationNumber && haystack.includes(organizationNumber)) score += 3;
  return score;
}
function canonicalizeInstagramProfileUrl(value = '') {
  const normalized = coerceHttpUrl(value);
  if (!normalized) return '';
  try {
    const parsed = new URL(normalized);
    if (!parsed.host.toLowerCase().includes('instagram.com')) return '';
    const segments = parsed.pathname.split('/').map((entry) => sanitizeText(entry)).filter(Boolean);
    const first = sanitizeText(segments[0]).toLowerCase();
    const blocked = new Set(['p', 'reel', 'reels', 'stories', 'explore', 'accounts', 'developer', 'legal', 'about']);
    if (!first || blocked.has(first)) return '';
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
    if (!(host.includes('facebook.com') || host.includes('fb.com') || host.includes('m.me'))) return '';
    if (host.includes('m.me')) return normalized;
    const segments = parsed.pathname.split('/').map((entry) => sanitizeText(entry)).filter(Boolean);
    if (!segments.length) return '';
    const first = sanitizeText(segments[0]).toLowerCase();
    if (first === 'profile.php') {
      const profileId = sanitizeText(parsed.searchParams.get('id'));
      if (!profileId) return '';
      return `https://www.facebook.com/profile.php?id=${encodeURIComponent(profileId)}`;
    }
    const blocked = new Set([
      'share', 'sharer', 'photos', 'photo', 'events', 'groups', 'watch', 'reel', 'reels',
      'story.php', 'permalink.php', 'marketplace', 'search', 'plugins', 'dialog', 'login',
    ]);
    if (blocked.has(first)) return '';
    if ((first === 'pages' || first === 'people') && segments[1]) {
      return `https://www.facebook.com/${segments[0]}/${segments[1]}/`;
    }
    return `https://www.facebook.com/${segments[0]}/`;
  } catch {
    return '';
  }
}
function buildSocialSearchQueries({ provider = 'instagram', context = {} } = {}) {
  const businessName = sanitizeText(context.businessName);
  const city = sanitizeText(context.cityToken);
  const site = provider === 'facebook' ? 'facebook.com' : 'instagram.com';
  const queries = [
    `"${businessName}" site:${site}`,
    `${businessName} ${city} site:${site}`.trim(),
    `${businessName} ${provider}`,
    `${businessName} ${city} ${provider}`.trim(),
  ];
  return [...new Set(queries.map((q) => sanitizeText(q)).filter(Boolean))];
}
function collectMatchedBusinessTokens(haystack = '', businessTokens = []) {
  return (Array.isArray(businessTokens) ? businessTokens : []).filter((token) => token && haystack.includes(token));
}
function selectBestSearchCandidate(results = [], options = {}) {
  const context = options.context || {};
  const normalizeUrl = options.normalizeUrl || ((value) => value);
  const minScore = Number(options.minScore || 4);
  const minConfidenceMargin = Number(options.minConfidenceMargin || 2);
  const minBusinessTokenMatches = Number(options.minBusinessTokenMatches || 2);
  const requireIdentifierMatch = Boolean(options.requireIdentifierMatch);
  const businessTokens = Array.isArray(context.businessTokens) ? context.businessTokens : [];
  const normalizedBusinessName = normalizeSearchText(context.businessName || '');
  const scored = (Array.isArray(results) ? results : [])
    .map((entry) => {
      const url = normalizeUrl(entry?.url || '');
      if (!url) return null;
      const haystack = normalizeSearchText(
        `${sanitizeText(entry.title)} ${sanitizeText(entry.snippet)} ${sanitizeText(entry.url)}`
      );
      const score = scoreSalesSearchCandidate({ ...entry, url }, context);
      const matchedTokens = collectMatchedBusinessTokens(haystack, businessTokens);
      const tokenMatches = matchedTokens.length;
      const exactBusinessNameMatch = Boolean(normalizedBusinessName && haystack.includes(normalizedBusinessName));
      const confidencePoints = score + (exactBusinessNameMatch ? 2 : 0) + Math.min(2, tokenMatches);
      return { url, score, tokenMatches, confidencePoints, exactBusinessNameMatch, entry };
    })
    .filter(Boolean)
    .sort((a, b) => b.confidencePoints - a.confidencePoints || b.score - a.score);
  if (!scored.length) return { url: '', reason: 'no-valid-candidates' };
  const top = scored[0];
  const runnerUp = scored[1] || null;
  if (top.score < minScore) return { url: '', reason: 'score-below-min', top, runnerUp };
  if (top.tokenMatches < minBusinessTokenMatches && !top.exactBusinessNameMatch) {
    return { url: '', reason: 'insufficient-token-matches', top, runnerUp };
  }
  if (requireIdentifierMatch && !top.exactBusinessNameMatch && top.tokenMatches < Math.max(2, minBusinessTokenMatches)) {
    return { url: '', reason: 'missing-handle-match', top, runnerUp };
  }
  if (runnerUp && top.confidencePoints - runnerUp.confidencePoints < minConfidenceMargin) {
    return { url: '', reason: 'ambiguous-top-candidates', top, runnerUp };
  }
  return { url: top.url, reason: 'resolved', top, runnerUp };
}

async function searchSerpApi(query) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const params = new URLSearchParams({
      engine: 'google',
      q: query,
      api_key: SERPAPI_API_KEY,
      num: '20',
      hl: 'no',
      gl: 'no',
    });
    const response = await fetch(`https://serpapi.com/search.json?${params}`, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) {
      console.warn(`  serpapi HTTP ${response.status} for: ${query}`);
      return [];
    }
    const payload = await response.json().catch(() => ({}));
    return (Array.isArray(payload?.organic_results) ? payload.organic_results : [])
      .map((entry) => ({
        url: coerceHttpUrl(entry?.link || entry?.redirect_link || ''),
        title: sanitizeText(entry?.title || ''),
        snippet: sanitizeText(entry?.snippet || ''),
      }))
      .filter((entry) => entry.url)
      .slice(0, 20);
  } catch (error) {
    console.warn(`  serpapi error: ${error?.message || error}`);
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

async function resolveBest({ queries, context, normalizeUrl, requireIdentifierMatch = false }) {
  const pooledByUrl = new Map();
  for (const query of queries) {
    const results = await searchSerpApi(query);
    await new Promise((r) => setTimeout(r, 350));
    results.forEach((entry, index) => {
      const existing = pooledByUrl.get(entry.url);
      if (existing) {
        if (index < existing.position) existing.position = index;
        return;
      }
      pooledByUrl.set(entry.url, { ...entry, query, position: index });
    });
  }
  const pooled = [...pooledByUrl.values()];
  if (!pooled.length) return { url: '', reason: 'no-search-results' };
  return selectBestSearchCandidate(pooled, {
    context,
    normalizeUrl,
    minScore: 4,
    minConfidenceMargin: 2,
    minBusinessTokenMatches: 2,
    requireIdentifierMatch,
  });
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
  return client?.myphoner?.lastWinnerWebhookAt || client?.myphoner?.latestEventAt || client?.createdAt || '';
}

function extractOrgnr(client = {}, lead = {}) {
  const fromProff = String(client?.details?.proffUrl || '').match(/(\d{9})(?:\/)?$/);
  if (fromProff?.[1]) return fromProff[1];
  const leadData = lead?.lead_data || {};
  const raw = String(leadData.orgnr || leadData.organization_number || '').replace(/\D+/g, '');
  return raw.length === 9 ? raw : '';
}

function buildProffUrl(orgnr = '') {
  const digits = String(orgnr || '').replace(/\D+/g, '');
  if (digits.length !== 9) return '';
  return `https://www.proff.no/selskap/x/x/x/${digits}`;
}

function pickLeadSocial(lead = {}) {
  const leadData = lead?.lead_data && typeof lead.lead_data === 'object' ? lead.lead_data : {};
  const values = Object.values(leadData).map((v) => String(v || ''));
  let instagram = '';
  let facebook = '';
  for (const value of values) {
    if (!instagram) instagram = canonicalizeInstagramProfileUrl(value);
    if (!facebook) facebook = canonicalizeFacebookProfileUrl(value);
  }
  return { instagram, facebook };
}

const token = mintAdminToken();
const sales = await api('/api/admin/sales', { token });
const clients = Array.isArray(sales.data?.clients) ? sales.data.clients : [];
const last20 = clients
  .filter((c) => c?.myphoner?.leadId || c?.myphoner?.lastWinnerWebhookAt)
  .sort((a, b) => new Date(winStamp(b)).getTime() - new Date(winStamp(a)).getTime())
  .slice(0, 20);

console.log('Enriching', last20.length, 'clients with local SerpAPI...');
const report = [];

for (const client of last20) {
  const leadId = sanitizeText(client?.myphoner?.leadId);
  let lead = null;
  if (leadId) {
    const leadRes = await myphonerApi.fetchMyPhonerLeadById(leadId);
    if (leadRes.success) lead = leadRes.data;
  }
  const orgnr = extractOrgnr(client, lead || {});
  const meetingPlace = sanitizeText(client.meetingPlace || lead?.lead_data?.address || '');
  const cityToken = extractCityTokenFromLocationHint(meetingPlace);
  const context = {
    businessName: client.businessName,
    locationHint: meetingPlace,
    cityToken,
    organizationNumber: orgnr,
    businessTokens: buildBusinessSearchTokens([client.businessName]),
  };
  const leadSocial = pickLeadSocial(lead || {});

  let instagramUrl = leadSocial.instagram;
  let facebookUrl = leadSocial.facebook;
  let igReason = instagramUrl ? 'myphoner' : '';
  let fbReason = facebookUrl ? 'myphoner' : '';

  if (!instagramUrl) {
    const ig = await resolveBest({
      queries: buildSocialSearchQueries({ provider: 'instagram', context }),
      context,
      normalizeUrl: canonicalizeInstagramProfileUrl,
      requireIdentifierMatch: true,
    });
    instagramUrl = ig.url || '';
    igReason = ig.reason || 'none';
  }
  if (!facebookUrl) {
    const fb = await resolveBest({
      queries: buildSocialSearchQueries({ provider: 'facebook', context }),
      context,
      normalizeUrl: canonicalizeFacebookProfileUrl,
      requireIdentifierMatch: false,
    });
    facebookUrl = fb.url || '';
    fbReason = fb.reason || 'none';
  }

  // Mirror verified opposite handle only.
  if (!instagramUrl && facebookUrl) {
    try {
      const parsed = new URL(facebookUrl);
      const seg = parsed.pathname.split('/').filter(Boolean)[0];
      if (seg && !['people', 'pages', 'profile.php'].includes(seg.toLowerCase())) {
        instagramUrl = `https://www.instagram.com/${seg}/`;
        igReason = 'mirror-facebook-handle';
      }
    } catch {
      // ignore
    }
  }
  if (!facebookUrl && instagramUrl) {
    try {
      const parsed = new URL(instagramUrl);
      const seg = parsed.pathname.split('/').filter(Boolean)[0];
      if (seg) {
        facebookUrl = `https://www.facebook.com/${seg}/`;
        fbReason = 'mirror-instagram-handle';
      }
    } catch {
      // ignore
    }
  }

  const proffUrl = sanitizeText(client.details?.proffUrl) || buildProffUrl(orgnr);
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

  const row = {
    name: client.businessName,
    ok: put.ok,
    ig: instagramUrl || '-',
    fb: facebookUrl || '-',
    proff: proffUrl || '-',
    igReason,
    fbReason,
  };
  report.push(row);
  console.log(
    `${put.ok ? 'OK' : 'FAIL'} ${client.businessName} | ig=${igReason} ${instagramUrl || '-'} | fb=${fbReason} ${facebookUrl || '-'} | proff=${proffUrl || '-'}`
  );
}

console.log('\n=== DONE ===');
console.log(
  JSON.stringify(
    {
      total: report.length,
      withIg: report.filter((r) => r.ig !== '-').length,
      withFb: report.filter((r) => r.fb !== '-').length,
      withProff: report.filter((r) => r.proff !== '-').length,
      failedPuts: report.filter((r) => !r.ok).length,
    },
    null,
    2
  )
);
