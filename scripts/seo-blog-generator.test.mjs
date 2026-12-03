// Blog drafts (lib/seo-ops/blog-generator.js): at most two regenerations, ledger purpose blog,
// Claude in production, and the synthetic live run. No live model is called.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLlmCore } from '../packages/suite/core/llm/index.js';
import { ASOLDI_LLM_TASKS, asoldiLlmConfig } from '../packages/suite/harness/asoldi/llm.js';
import { createRouter } from '../packages/suite/core/llm/route.js';
import { BLOG_PURPOSE, BLOG_TASK, MAX_REGENERATIONS, generateBlogPost } from '../lib/seo-ops/blog-generator.js';
import { countWords } from '../lib/seo-ops/blog-qa.js';
import { MINHASH_VALUES, minhash, textOfPost } from '../lib/seo-ops/blog-similarity.js';
import { SYNTHETIC_BRIEFS, livePlan, runBlogLive, summarizeBlogRun } from './seo-blog-live.mjs';

const legacyRoute = (task, ctx, spec) => (spec.kind === 'tools' || spec.vision ? 'claude:claude-haiku-5-5' : 'deepseek:deepseek-chat');
const NOW = new Date('2026-10-24T00:00:00Z');
const cleanExtract = async () => ({ claims: [] });

function goodHtml(keyword = 'sykkelverksted') {
  const lead = `${keyword} er arbeidet dette innlegget handler om.`;
  let html = `<p>${lead}</p>`;
  const filler = Array.from({ length: 680 }, () => 'ord').join(' ');
  html += `<h2>Del 1</h2><p>Avsnitt ${filler}</p><h2>Del 2</h2><p>Avsnitt</p><h2>Del 3</h2><p>Avsnitt</p>`;
  return html;
}

function goodDraft(keyword = 'sykkelverksted') {
  return { title: `${keyword} for hverdagen`, html: goodHtml(keyword) };
}

const baseBrief = {
  keyword: 'sykkelverksted',
  h2Count: 3,
  places: ['Solvik'],
  allowLinks: ['/kontakt'],
  networkLinks: [],
  contactPath: '/kontakt',
  industry: 'verksted',
  language: 'Norsk (Norge)',
  businessName: 'Solvik Sykkel',
  synthetic: true,
  profile: 'prod',
  salesClientId: 'sc-solvik-sykkel',
  media: [{ url: '/media/verksted.jpg', alt: 'Arbeidsbenk med et sykkelhjul' }],
};

function stubLlm(handler) {
  const calls = [];
  const ledger = { rows: [], append(row) { this.rows.push(row); } };
  const llm = {
    async json(request) {
      calls.push(request);
      return handler(request, calls);
    },
  };
  return { llm, calls, ledger };
}

test('the production route for seo.blog-generate never resolves to DeepSeek', () => {
  const spec = ASOLDI_LLM_TASKS.tasks[BLOG_TASK];
  assert.equal(spec.kind, 'json');
  assert.equal(spec.dataClass, 'business');
  assert.equal(spec.family, 'copy');
  assert.equal(spec.effort, 'medium');
  assert.deepEqual(spec.repo, ['hub']);
  assert.equal(MAX_REGENERATIONS, 2);
  const router = createRouter({ ...asoldiLlmConfig(), legacyRoute, now: NOW });
  for (const ctx of [{}, { synthetic: true }, { redacted: true }, { tier: 2 }]) {
    const route = router.resolveRoute(BLOG_TASK, { profile: 'prod', ...ctx });
    assert.equal(route.route, 'claude:claude-haiku-5-5:medium', JSON.stringify(ctx));
    assert.equal(route.chain.some((entry) => entry.provider === 'deepseek'), false);
  }
  const legacy = router.resolveRoute(BLOG_TASK, { profile: 'legacy' });
  assert.equal(legacy.chain.some((entry) => entry.provider === 'deepseek'), false);
  assert.equal(legacy.primary.provider, 'claude');
});

test('a kept draft is signed, carries a library image with alt text, and is booked with purpose blog', async () => {
  const built = goodDraft();
  assert.ok(countWords(built.html) >= 600 && countWords(built.html) <= 1300);
  const { llm, calls, ledger } = stubLlm(() => ({ data: built, provider: 'claude', model: 'claude-haiku-5-5', usd: 0.01 }));
  const result = await generateBlogPost({ brief: baseBrief, llm, ledger, extract: cleanExtract });
  assert.equal(result.ok, true);
  assert.equal(result.attempts, 1);
  assert.equal(result.regenerations, 0);
  assert.equal(calls[0].task, BLOG_TASK);
  assert.equal(calls[0].ctx.step, BLOG_PURPOSE);
  assert.equal(calls[0].ctx.synthetic, true);
  assert.deepEqual(result.post.featuredImage, { url: '/media/verksted.jpg', alt: 'Arbeidsbenk med et sykkelhjul' });
  assert.equal(result.post.minhash.length, MINHASH_VALUES);
  assert.deepEqual(result.post.minhash, minhash(textOfPost(result.post)));
  assert.equal(ledger.rows.length, 1);
  assert.equal(ledger.rows[0].task, BLOG_TASK);
  assert.equal(ledger.rows[0].purpose, 'blog');
  assert.equal(ledger.rows[0].salesClientId, 'sc-solvik-sykkel');
});

test('a library file without alt text does not become the featured image', async () => {
  const { llm, ledger } = stubLlm(() => ({ data: goodDraft(), provider: 'claude', model: 'claude-haiku-5-5', usd: 0 }));
  const media = [
    { url: '/media/a.jpg', alt: '   ' },
    { url: 'javascript:alert(1)', alt: 'ikke en adresse' },
    { url: '/media/dok.pdf', alt: 'Et dokument', kind: 'file' },
    { url: '/media/benk.jpg', alt: 'En benk' },
  ];
  const result = await generateBlogPost({ brief: { ...baseBrief, media }, llm, ledger, extract: cleanExtract, media });
  assert.deepEqual(result.post.featuredImage, { url: '/media/benk.jpg', alt: 'En benk' });
  const none = await generateBlogPost({
    brief: { ...baseBrief, media: [{ url: '/media/a.jpg' }] },
    llm,
    ledger,
    extract: cleanExtract,
  });
  assert.equal(none.post.featuredImage, null);
});

test('a rejected draft is regenerated at most twice and the next prompt carries the reason', async () => {
  const { llm, calls, ledger } = stubLlm((request, seen) => {
    if (seen.length < 3) return { data: { title: 'Uten', html: '<p>Kort.</p>' }, provider: 'claude', model: 'claude-haiku-5-5', usd: 0.01 };
    return { data: goodDraft(), provider: 'claude', model: 'claude-haiku-5-5', usd: 0.02 };
  });
  const result = await generateBlogPost({ brief: baseBrief, llm, ledger, extract: cleanExtract });
  assert.equal(calls.length, 3);
  assert.equal(result.ok, true);
  assert.equal(result.attempts, 3);
  assert.equal(result.regenerations, 2);
  const second = JSON.parse(calls[1].user);
  const third = JSON.parse(calls[2].user);
  assert.ok(second.rejected.includes('keyword-title'));
  assert.ok(third.rejected.includes('keyword-title'));
  assert.equal(ledger.rows.length, 3);
  assert.ok(ledger.rows.every((row) => row.purpose === 'blog' && row.task === BLOG_TASK));
});

test('a model error is a reason and still stops after two regenerations', async () => {
  const { llm, calls, ledger } = stubLlm(() => {
    const error = new Error('overloaded');
    error.code = 'overloaded';
    throw error;
  });
  const result = await generateBlogPost({ brief: baseBrief, llm, ledger, extract: cleanExtract });
  assert.equal(calls.length, 3);
  assert.equal(result.ok, false);
  assert.equal(result.regenerations, 2);
  assert.deepEqual(result.reasons, ['overloaded', 'overloaded', 'overloaded']);
  assert.equal(ledger.rows.length, 3);
  assert.ok(ledger.rows.every((row) => row.purpose === 'blog' && row.status === 'error'));
});

test('the claims extractor is called with purpose blog, and its failure rejects the draft', async () => {
  const { llm, calls, ledger } = stubLlm((request) => {
    if (request.task === 'seo.claims-extract') {
      return { data: { claims: [] }, text: '{"claims":[]}', provider: 'claude', model: 'claude-haiku-5-5', usd: 0.001 };
    }
    return { data: goodDraft(), provider: 'claude', model: 'claude-haiku-5-5', usd: 0.01 };
  });
  const kept = await generateBlogPost({ brief: baseBrief, llm, ledger });
  assert.equal(kept.ok, true);
  assert.ok(calls.some((call) => call.task === 'seo.claims-extract' && call.ctx.step === 'blog'));
  assert.ok(ledger.rows.some((row) => row.task === 'seo.claims-extract' && row.purpose === 'blog'));
  const failing = stubLlm(() => {
    const error = new Error('no provider');
    error.code = 'llm_unavailable';
    throw error;
  });
  const rejected = await generateBlogPost({ brief: baseBrief, llm: failing.llm, ledger: failing.ledger });
  assert.equal(rejected.ok, false);
  assert.ok(rejected.reasons.every((reason) => reason === 'llm_unavailable' || reason === 'extractor-error'));
});

test('the spend cap stops a later call without going over when the estimate holds', async () => {
  let calls = 0;
  const llm = {
    async json() {
      calls += 1;
      return { data: goodDraft(), provider: 'claude', model: 'claude-haiku-5-5', usd: 0.4 };
    },
  };
  let spent = 0;
  const result = await generateBlogPost({
    brief: baseBrief,
    llm,
    extract: cleanExtract,
    canSpend: () => spent + 0.4 <= 0.5,
    noteSpend: (usd) => { spent += usd; },
  });
  assert.equal(calls, 1);
  assert.equal(result.ok, true);
  const second = await generateBlogPost({
    brief: baseBrief,
    llm,
    extract: cleanExtract,
    canSpend: () => spent + 0.4 <= 0.5,
    noteSpend: (usd) => { spent += usd; },
  });
  assert.equal(second.reason, 'spend-cap');
  assert.equal(calls, 1);
  assert.ok(spent <= 0.5);
});

test('the core ledger records a blog call with purpose blog on Claude', async () => {
  const rows = [];
  const core = createLlmCore({
    ...asoldiLlmConfig(),
    providers: {
      claude: async () => ({
        servedModel: 'claude-haiku-5-5',
        text: JSON.stringify(goodDraft()),
        stopReason: 'end_turn',
        usage: { inputTokens: 20, outputTokens: 20 },
      }),
    },
    ledger: { append: (row) => rows.push(row) },
    legacyRoute,
    repo: 'hub',
    unknownTasks: 'warn',
    now: NOW,
  });
  const out = await core.json({
    task: BLOG_TASK,
    system: 'Write.',
    user: 'Synthetic brief.',
    ctx: { step: 'blog', profile: 'prod', synthetic: true, salesClientId: 'sc-solvik-sykkel' },
  });
  assert.equal(out.provider, 'claude');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].purpose, 'blog');
  assert.equal(rows[0].task, BLOG_TASK);
  assert.equal(rows[0].provider, 'claude');
});

test('two drafts at once keep their own ledger rows', async () => {
  const make = () => stubLlm(() => ({ data: goodDraft(), provider: 'claude', model: 'claude-haiku-5-5', usd: 0.01 }));
  const a = make();
  const b = make();
  const [left, right] = await Promise.all([
    generateBlogPost({ brief: baseBrief, llm: a.llm, ledger: a.ledger, extract: cleanExtract }),
    generateBlogPost({ brief: { ...baseBrief, salesClientId: 'sc-other' }, llm: b.llm, ledger: b.ledger, extract: cleanExtract }),
  ]);
  assert.equal(left.ok && right.ok, true);
  assert.equal(a.ledger.rows[0].salesClientId, 'sc-solvik-sykkel');
  assert.equal(b.ledger.rows[0].salesClientId, 'sc-other');
});

test('the synthetic live plan is four invented briefs, one regulated, and stays inside the cap', async () => {
  assert.equal(SYNTHETIC_BRIEFS.length, 4);
  assert.equal(SYNTHETIC_BRIEFS.filter((brief) => brief.regulated).length, 1);
  assert.equal(livePlan(SYNTHETIC_BRIEFS, 20).length, 20);
  for (const brief of SYNTHETIC_BRIEFS) {
    assert.equal(brief.synthetic, true);
    assert.equal(JSON.stringify(brief).includes('@'), false);
    assert.equal(JSON.stringify(brief).includes('example.invalid') || brief.networkLinks.length === 0, true);
  }
  const llm = {
    async json(request) {
      const keyword = JSON.parse(request.user).keyword;
      return { data: goodDraft(keyword), provider: 'claude', model: 'claude-haiku-5-5', usd: 0.01 };
    },
  };
  const report = await runBlogLive({ llm, extract: cleanExtract, runs: 20, capUsd: 5, estimateUsd: 0.25 });
  assert.equal(report.ok, true);
  assert.equal(report.acceptedWithinTwo, 20);
  assert.equal(report.blockedAccepted, 0);
  assert.equal(report.outsideLinks, 0);
  assert.ok(report.costUsd <= 5);
  assert.equal(report.rows.find((row) => row.brief.id === 'nordhamn-bakeri').post.featuredImage, null);
  assert.ok(report.rows.find((row) => row.brief.id === 'solvik-sykkel').post.featuredImage.alt);
  const planted = summarizeBlogRun([
    { ok: true, attempts: 1, post: { title: 'Årskontroll', html: '<p>Dette kurerer demens.</p>' }, brief: SYNTHETIC_BRIEFS[3] },
  ], { runs: 1, capUsd: 5, costUsd: 0.01 });
  assert.equal(planted.blockedAccepted, 1);
  assert.equal(planted.ok, false);
  const outside = summarizeBlogRun([
    { ok: true, attempts: 1, post: { title: 'T', html: '<p><a href="https://other.example.invalid/x">x</a></p>' }, brief: SYNTHETIC_BRIEFS[0] },
  ], { runs: 1, capUsd: 5, costUsd: 0.01 });
  assert.equal(outside.outsideLinks, 1);
  let calls = 0;
  const costly = {
    async json() {
      calls += 1;
      return { data: goodDraft(), provider: 'claude', model: 'claude-haiku-5-5', usd: 0.4 };
    },
  };
  const capped = await runBlogLive({ llm: costly, extract: cleanExtract, runs: 6, capUsd: 1, estimateUsd: 0.4 });
  assert.equal(calls, 2);
  assert.ok(capped.costUsd <= 1);
  assert.equal(capped.overCap, false);
});

test('importing the live script does not require a data dir', () => {
  const dir = mkdtempSync(join(tmpdir(), 'asoldi-blog-live-'));
  rmSync(dir, { recursive: true, force: true });
  assert.equal(typeof runBlogLive, 'function');
});
