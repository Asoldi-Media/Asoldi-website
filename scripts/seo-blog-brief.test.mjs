// Version 2 of the local blog brief wraps version 1. The v1 object is byte-identical, and the
// hub route that serves it still returns that object alone. A regulated business carries
// approval asoldi+client and the claims policy. Every business is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildLocalBlogBrief } from '../lib/local-blog-brief.js';
import { BLOG_CLAIMS_POLICY, buildBlogBriefV2 } from '../lib/seo-ops/blog-brief.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const settings = { seo: { jobGating: { enabled: false, mode: 'shadow', paused: null } } };

function input(extra = {}) {
  return {
    settings,
    site: {
      name: 'Blåbær & Sønn',
      site_key: 'site-blaabaer',
      websitePlan: 'tier-2-seo',
      features: { blog: true },
    },
    salesClient: { businessName: 'Blåbær & Sønn', businessAddress: 'Øvre sti 4, 5003 Bergen' },
    profile: {
      businessName: 'Blåbær & Sønn',
      clientDataBank: {
        generalInfo: { companyName: 'Blåbær & Sønn', companyAddress: 'Øvre sti 4, 5003 Bergen', websiteLanguage: 'Norsk (Norge)' },
        businessCard: { industry: 'Bakeri' },
        websiteCreatorQuestions: {
          businessWhat: 'Vi baker brød og kaker til bedrifter som vil ha noe å tilby i lunsjen.',
          town: 'Bergen',
          country: 'Norge',
          mainCtaUrl: '/kontakt',
        },
      },
    },
    ...extra,
  };
}

test('version 2 nests version 1 unchanged, including Norwegian letters', () => {
  const source = input();
  const v1 = buildLocalBlogBrief(source);
  const v2 = buildBlogBriefV2(source);
  assert.equal(v2.version, 2);
  assert.equal(JSON.stringify(v2.brief), JSON.stringify(v1));
  assert.equal(v2.brief.businessName, 'Blåbær & Sønn');
  assert.match(v2.brief.address, /Øvre sti/);
  assert.equal(v2.brief.approval, undefined);
  assert.equal(v2.approval, 'auto');
  assert.equal(v2.claimsPolicy, null);
  assert.equal(Object.hasOwn(v2, 'blogEnabled'), false);
});

test('a regulated flag or a regulated industry carries asoldi+client and the claims policy', () => {
  const flagged = buildBlogBriefV2(input({ regulated: true }));
  assert.equal(flagged.approval, 'asoldi+client');
  assert.deepEqual(flagged.claimsPolicy, BLOG_CLAIMS_POLICY);
  assert.equal(JSON.stringify(flagged.brief), JSON.stringify(buildLocalBlogBrief(input({ regulated: true }))));
  const clinic = buildBlogBriefV2(input({ industry: 'Klinikk' }));
  assert.equal(clinic.approval, 'asoldi+client');
  assert.equal(clinic.claimsPolicy.healthClaims, 'authorised-eu-wording-only');
  assert.deepEqual(clinic.claimsPolicy.signOff, ['asoldi', 'client']);
  const record = buildBlogBriefV2(input({ clientRecord: { compliance: { regulated: true } } }));
  assert.equal(record.approval, 'asoldi+client');
  assert.equal(buildBlogBriefV2(input({ industry: 'Bakeri' })).approval, 'auto');
  const fromSales = buildBlogBriefV2(input({
    salesClient: { businessName: 'Eksempel Tannklinikk', industry: 'Tannlegeklinikk' },
  }));
  assert.equal(fromSales.approval, 'asoldi+client');
});

test('GET /api/hub/local-blog-brief still returns the version 1 brief alone', () => {
  const source = readFileSync(join(root, 'server.js'), 'utf8');
  const start = source.indexOf("app.get('/api/hub/local-blog-brief'");
  assert.ok(start > 0);
  const body = source.slice(start, source.indexOf('\napp.', start + 10));
  assert.match(body, /return res\.json\(buildLocalBlogBrief\(\{ site, profile, salesClient \}\)\);/);
  assert.doesNotMatch(body, /buildBlogBriefV2/);
});
