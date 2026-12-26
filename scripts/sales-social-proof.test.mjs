// Sales social proof: counts from live sites and signed clients, consent on testimonials,
// rank stats only when a caller supplies them, and a 24 hour cache.
// node --test scripts/sales-social-proof.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

const DAY = 24 * 60 * 60 * 1000;
const root = fileURLToPath(new URL('..', import.meta.url));

const proof = await import('../lib/sales-social-proof.js');
const routes = await import('../lib/routes/sales-social-proof-routes.js');
const optionalRoutes = await import('../lib/routes/optional-routes.js');

function signed(id, extra = {}) {
  return { id, businessName: `Sample ${id}`, progression: { contractSigned: true }, ...extra };
}

function open(id) {
  return { id, businessName: `Sample ${id}`, progression: { contractSigned: false } };
}

function clientPhase(id, extra = {}) {
  return { id, site_key: `key-${id}`, deliveryPhase: 'client', domain: `${id}.example.test`, ...extra };
}

function quoteRow(id, extra = {}) {
  return {
    quote: 'Arbeidet var ryddig og tydelig.',
    name: `Sample Voice ${id}`,
    consentAt: '2026-06-01T00:00:00.000Z',
    ...extra,
  };
}

function many(count, make) {
  return Array.from({ length: count }, (_, index) => make(index + 1));
}

test('fixture counts match, and test clients and test sites are left out', () => {
  const clients = [
    ...many(6, (n) => signed(`real-${n}`)),
    open('open-1'),
    signed('canary', { isTest: true, businessName: 'Canary Sample' }),
    signed('string-flag', { isTest: 'true' }),
    {
      id: 'canary-link',
      isTest: true,
      businessName: 'Linked Canary',
      hubSite: { id: 'dev-canary', liveUrl: 'https://canary.example.test' },
    },
  ];
  const sites = [
    ...many(5, (n) => clientPhase(`live-${n}`)),
    { id: 'url-live', site_key: 'key-url-live', deliveryPhase: 'development', liveUrl: 'https://url-live.example.test' },
    { id: 'dev-plain', site_key: 'key-dev-plain', deliveryPhase: 'development' },
    { id: 'dev-blank', site_key: 'key-dev-blank', deliveryPhase: 'development', liveUrl: '   ' },
    { id: 'dev-canary', site_key: 'key-dev-canary', deliveryPhase: 'development' },
    clientPhase('site-canary', { isTest: true, liveUrl: 'https://site-canary.example.test' }),
    {
      id: 'url-from-client',
      site_key: 'key-url-from-client',
      deliveryPhase: 'development',
    },
  ];
  clients.push({
    id: 'real-url',
    businessName: 'Sample real-url',
    progression: { contractSigned: false },
    hubSite: { id: 'url-from-client', liveUrl: 'https://from-client.example.test' },
  });
  const testimonials = [
    ...many(6, (n) => quoteRow(n)),
    { quote: 'Dette skal ikke vises.', name: 'Hidden Voice', clientId: 'real-1' },
    quoteRow('canary-voice', { name: 'Canary Voice', isTest: true }),
    quoteRow('linked', { name: 'Linked Canary Voice', clientId: 'canary' }),
  ];
  const result = proof.computeSocialProof({ clients, sites, testimonials, now: Date.parse('2026-06-01T00:00:00.000Z') });
  assert.equal(result.liveSites, 7);
  assert.equal(result.signedClients, 7);
  assert.equal(result.testimonials.length, 6);
  const blob = JSON.stringify(result);
  assert.equal(blob.includes('Canary Sample'), false);
  assert.equal(blob.includes('Linked Canary'), false);
  assert.equal(blob.includes('Hidden Voice'), false);
  assert.equal(blob.includes('Canary Voice'), false);
  assert.equal(blob.includes('Sample Voice 1'), true);
  assert.equal(result.testimonials.every((row) => row.consentAt), true);
  assert.equal('clientId' in result.testimonials[0], false);
  assert.equal('ranks' in result, false);
});

test('a count under 5 is omitted rather than returned as zero', () => {
  const result = proof.computeSocialProof({
    clients: many(4, (n) => signed(`few-${n}`)),
    sites: many(4, (n) => clientPhase(`few-site-${n}`)),
    testimonials: many(4, (n) => quoteRow(n, { name: `Few Voice ${n}` })),
    portfolioStats: { method: 'median of latest organic positions', medianOrganic: 3, n: 4 },
    now: 0,
  });
  assert.deepEqual(result, {});
  const blob = JSON.stringify(result);
  assert.equal(blob.includes('Few Voice'), false);
  assert.equal(blob.includes('median of latest organic positions'), false);
});

test('a client-phase site of a test client is not counted', () => {
  const clients = [
    ...many(5, (n) => signed(`real-${n}`)),
    {
      id: 'canary-owner',
      isTest: true,
      businessName: 'Canary Owner',
      progression: { contractSigned: true },
      hubSite: { id: 'canary-by-id', siteKey: 'key-canary-by-key' },
    },
  ];
  const sites = [
    ...many(5, (n) => clientPhase(`live-${n}`)),
    clientPhase('canary-by-id', { site_key: 'key-unrelated', domain: 'by-id.example.invalid' }),
    clientPhase('other-live', { site_key: 'key-canary-by-key', domain: 'by-key.example.invalid' }),
  ];
  const result = proof.computeSocialProof({
    clients,
    sites,
    testimonials: [],
    now: Date.parse('2026-06-01T00:00:00.000Z'),
  });
  assert.equal(result.liveSites, 5);
  assert.equal(result.signedClients, 5);
});

test('a testimonial without consent is never returned', () => {
  const result = proof.computeSocialProof({
    clients: many(5, (n) => signed(`c-${n}`)),
    sites: many(5, (n) => clientPhase(`s-${n}`)),
    testimonials: [
      ...many(5, (n) => quoteRow(n)),
      { quote: 'Uten samtykke.', name: 'No Consent Voice', consentAt: '' },
      { quote: 'Mangler tidspunkt.', name: 'Missing Consent Voice' },
    ],
  });
  assert.equal(result.testimonials.length, 5);
  const blob = JSON.stringify(result);
  assert.equal(blob.includes('No Consent Voice'), false);
  assert.equal(blob.includes('Missing Consent Voice'), false);
  assert.equal(blob.includes('Uten samtykke'), false);
});

test('consent must be a past time, and a withdrawn or revoked row is dropped', () => {
  const now = Date.parse('2026-06-15T00:00:00.000Z');
  const result = proof.computeSocialProof({
    clients: [],
    sites: [],
    now,
    testimonials: [
      ...many(5, (n) => quoteRow(n)),
      quoteRow('future', { name: 'Future Voice', consentAt: '2026-06-16T00:00:00.000Z' }),
      quoteRow('bad-date', { name: 'Bad Date Voice', consentAt: 'not-a-date' }),
      quoteRow('withdrawn', { name: 'Withdrawn Voice', consentWithdrawnAt: '2026-06-02T00:00:00.000Z' }),
      quoteRow('revoked', { name: 'Revoked Voice', revoked: true }),
    ],
  });
  assert.equal(result.testimonials.length, 5);
  const blob = JSON.stringify(result);
  assert.equal(blob.includes('Future Voice'), false);
  assert.equal(blob.includes('Bad Date Voice'), false);
  assert.equal(blob.includes('Withdrawn Voice'), false);
  assert.equal(blob.includes('Revoked Voice'), false);
});

test('absent rank stats leave no rank block; supplied stats keep their method', () => {
  const base = {
    clients: many(5, (n) => signed(`c-${n}`)),
    sites: many(5, (n) => clientPhase(`s-${n}`)),
    testimonials: [],
    now: 0,
  };
  const absent = proof.computeSocialProof(base);
  assert.equal('ranks' in absent, false);
  const method = 'median of the latest organic position per live site';
  const present = proof.computeSocialProof({
    ...base,
    portfolioStats: { method, medianOrganic: 4.5, n: 8, label: 'not a figure' },
  });
  assert.equal(present.ranks.method, method);
  assert.equal(present.ranks.medianOrganic, 4.5);
  assert.equal(present.ranks.n, 8);
  assert.equal('label' in present.ranks, false);
});

test('rank stats without a finite sample or a method are omitted', () => {
  const base = { clients: [], sites: [], testimonials: [], now: 0 };
  const method = 'median of latest organic positions';
  const missingN = proof.computeSocialProof({
    ...base,
    portfolioStats: { method, medianOrganic: 3 },
  });
  assert.equal('ranks' in missingN, false);
  const stringN = proof.computeSocialProof({
    ...base,
    portfolioStats: { method, medianOrganic: 3, n: '2' },
  });
  assert.equal('ranks' in stringN, false);
  const missingMethod = proof.computeSocialProof({
    ...base,
    portfolioStats: { medianOrganic: 3, n: 8 },
  });
  assert.equal('ranks' in missingMethod, false);
});

test('the same cache is reused within 24 hours and recomputed after that', () => {
  assert.equal(proof.SOCIAL_PROOF_TTL_MS, DAY);
  const t0 = Date.parse('2026-06-01T00:00:00.000Z');
  const cache = new Map();
  const small = {
    clients: many(6, (n) => signed(`c-${n}`)),
    sites: many(6, (n) => clientPhase(`s-${n}`)),
    testimonials: many(6, (n) => quoteRow(n)),
  };
  const large = {
    clients: many(9, (n) => signed(`c-${n}`)),
    sites: many(9, (n) => clientPhase(`s-${n}`)),
    testimonials: many(9, (n) => quoteRow(n)),
  };
  const first = proof.computeSocialProof({ ...small, now: t0, cache });
  const within = proof.computeSocialProof({ ...large, now: t0 + DAY - 1, cache });
  assert.deepEqual(within, first);
  assert.equal(within.signedClients, 6);
  const after = proof.computeSocialProof({ ...large, now: t0 + DAY, cache });
  assert.equal(after.signedClients, 9);
  assert.equal(after.liveSites, 9);
  assert.equal(after.testimonials.length, 9);
  const fresh = proof.computeSocialProof({ ...large, now: t0 + 1 });
  assert.equal(fresh.signedClients, 9);
});

test('a cached proof is a copy, and invalidateSocialProofCache drops it', () => {
  const t0 = Date.parse('2026-06-01T00:00:00.000Z');
  const cache = new Map();
  const small = {
    clients: many(6, (n) => signed(`c-${n}`)),
    sites: many(6, (n) => clientPhase(`s-${n}`)),
    testimonials: many(6, (n) => quoteRow(n)),
  };
  const first = proof.computeSocialProof({ ...small, now: t0, cache });
  first.signedClients = 1;
  first.testimonials[0].quote = 'tampered';
  const hit = proof.computeSocialProof({
    clients: many(9, (n) => signed(`c-${n}`)),
    sites: many(9, (n) => clientPhase(`s-${n}`)),
    testimonials: many(9, (n) => quoteRow(n)),
    now: t0 + 1,
    cache,
  });
  assert.equal(hit.signedClients, 6);
  assert.equal(hit.testimonials[0].quote.includes('tampered'), false);
  assert.notEqual(hit, first);
  proof.invalidateSocialProofCache(cache);
  const next = proof.computeSocialProof({
    clients: many(9, (n) => signed(`c-${n}`)),
    sites: many(9, (n) => clientPhase(`s-${n}`)),
    testimonials: many(9, (n) => quoteRow(n)),
    now: t0 + 1,
    cache,
  });
  assert.equal(next.signedClients, 9);
  assert.equal(next.testimonials.length, 9);
});

test('the module has no hard-coded plus figures', () => {
  const source = readFileSync(join(root, 'lib/sales-social-proof.js'), 'utf8');
  assert.doesNotMatch(source, /\d\s*\+/);
  const route = readFileSync(join(root, 'lib/routes/sales-social-proof-routes.js'), 'utf8');
  const card = readFileSync(join(root, 'app/pages/sales/SocialProofCard.tsx'), 'utf8');
  assert.doesNotMatch(route, /\d\s*\+/);
  assert.doesNotMatch(card, /\d\s*\+/);
  assert.match(card, /ranks\.method/);
  assert.match(card, /\/admin\/sales\/social-proof/);
  const workspace = readFileSync(join(root, 'app/pages/sales/SalesWorkspace.tsx'), 'utf8');
  assert.match(workspace, /SocialProofCard/);
});

function staff(user) {
  return (req, res, next) => {
    if (!user) return res.status(401).json({ message: 'Unauthorized' });
    req.salesUser = user;
    return next();
  };
}

async function boot(deps) {
  const app = express();
  routes.register(app, deps);
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('admin GET returns the proof; other staff are refused before any read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'asoldi-social-proof-'));
  writeFileSync(join(dir, 'testimonials.json'), JSON.stringify([
    ...many(5, (n) => quoteRow(n)),
    { quote: 'Uten samtykke.', name: 'Hidden Voice' },
  ]));
  let reads = 0;
  const clients = () => {
    reads += 1;
    return many(5, (n) => signed(`c-${n}`));
  };
  const sites = () => many(5, (n) => clientPhase(`s-${n}`));
  const shared = { getDataDir: () => dir, clients, sites, now: () => Date.parse('2026-06-01T00:00:00.000Z'), cache: new Map() };

  const anonymous = await boot({ ...shared, salesAuth: staff(null) });
  try {
    const res = await fetch(`${anonymous.base}/api/admin/sales/social-proof`);
    assert.equal(res.status, 401);
    assert.equal(reads, 0);
  } finally {
    await anonymous.close();
  }

  const seller = await boot({ ...shared, salesAuth: staff({ role: 'sales', isAdmin: false }), cache: new Map() });
  try {
    const res = await fetch(`${seller.base}/api/admin/sales/social-proof`);
    assert.equal(res.status, 403);
    assert.equal(reads, 0);
  } finally {
    await seller.close();
  }

  const admin = await boot({ ...shared, salesAuth: staff({ role: 'admin', isAdmin: true }), cache: new Map() });
  try {
    const res = await fetch(`${admin.base}/api/admin/sales/social-proof`);
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(body.liveSites, 5);
    assert.equal(body.signedClients, 5);
    assert.equal(body.testimonials.length, 5);
    assert.equal(JSON.stringify(body).includes('Hidden Voice'), false);
    assert.equal('ranks' in body, false);
    assert.equal(reads, 1);
  } finally {
    await admin.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('without a staff check the route refuses with 401 and reads nothing', async () => {
  let reads = 0;
  const read = () => {
    reads += 1;
    return [];
  };
  for (const deps of [{}, { salesAuth: 'not-a-function' }]) {
    const app = await boot({ ...deps, clients: read, sites: read, testimonials: read, cache: new Map() });
    try {
      const res = await fetch(`${app.base}/api/admin/sales/social-proof`);
      assert.equal(res.status, 401);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await res.json(), { message: 'Unauthorized' });
      assert.equal(reads, 0);
    } finally {
      await app.close();
    }
  }
});

test('the social proof route registers, and anonymous and non-admin requests get no data', async () => {
  assert.ok(optionalRoutes.OPTIONAL_ROUTE_MODULES.includes('./sales-social-proof-routes.js'));
  let reads = 0;
  const marker = 'HiddenProofMarker';
  let user = null;
  const app = express();
  const { registered, ready } = optionalRoutes.registerOptionalRoutes(app, {
    salesAuth: (req, res, next) => {
      if (!user) return res.status(401).json({ message: 'Unauthorized' });
      req.salesUser = user;
      return next();
    },
    clients: () => {
      reads += 1;
      return many(5, (n) => signed(`c-${n}`, { businessName: marker }));
    },
    sites: () => {
      reads += 1;
      return many(5, (n) => clientPhase(`s-${n}`));
    },
    testimonials: () => {
      reads += 1;
      return many(5, (n) => quoteRow(n, { quote: marker }));
    },
    cache: new Map(),
    now: () => Date.parse('2026-06-01T00:00:00.000Z'),
  }, { modules: ['./sales-social-proof-routes.js'] });
  assert.deepEqual(registered, ['./sales-social-proof-routes.js']);
  assert.deepEqual(await ready, ['./sales-social-proof-routes.js']);

  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    user = null;
    const anon = await fetch(`${base}/api/admin/sales/social-proof`);
    const anonBody = await anon.text();
    assert.equal(anon.status, 401);
    assert.equal(anonBody.includes(marker), false);
    assert.equal(reads, 0);

    user = { role: 'sales', isAdmin: false };
    const seller = await fetch(`${base}/api/admin/sales/social-proof`);
    const sellerBody = await seller.text();
    assert.equal(seller.status, 403);
    assert.equal(sellerBody.includes(marker), false);
    assert.equal(reads, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('invalidateSocialProofCache clears the cache the route serves', async () => {
  proof.invalidateSocialProofCache();
  let clients = many(6, (n) => signed(`c-${n}`));
  const server = await boot({
    salesAuth: staff({ role: 'admin', isAdmin: true }),
    clients: () => clients,
    sites: () => [],
    testimonials: () => [],
    now: () => Date.parse('2026-06-01T00:00:00.000Z'),
  });
  try {
    const first = await fetch(`${server.base}/api/admin/sales/social-proof`);
    assert.equal((await first.json()).signedClients, 6);
    clients = many(8, (n) => signed(`c-${n}`));
    const cached = await fetch(`${server.base}/api/admin/sales/social-proof`);
    assert.equal((await cached.json()).signedClients, 6);
    proof.invalidateSocialProofCache();
    const next = await fetch(`${server.base}/api/admin/sales/social-proof`);
    assert.equal((await next.json()).signedClients, 8);
  } finally {
    proof.invalidateSocialProofCache();
    await server.close();
  }
});
