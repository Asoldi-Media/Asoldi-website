/**
 * Synthetic blog drafts for a reviewer to run by hand. Not a hub loop and not started at boot.
 *
 *   node scripts/seo-blog-live.mjs
 *
 * Twenty runs across four invented briefs (one regulated), on the production route,
 * spending at most USD 5. The run stops before a call that the per-call estimate would push
 * over the cap. A single provider bill larger than the estimate can still land above it.
 * Exit 0 when at least 90% are accepted within two attempts, none of the accepted posts
 * contain blocked or disease wording, and none link outside the brief's list.
 * Exit 2 when no provider is configured (nothing is called).
 */
import { pathToFileURL } from 'node:url';
import { BLOG_TASK, generateBlogPost } from '../lib/seo-ops/blog-generator.js';
import { blockedWording, draftClaimsText, linkFindings, hrefAllowed } from '../lib/seo-ops/blog-qa.js';
import { isSafeModeActive } from '../lib/safe-mode.js';

export const LIVE_RUNS = 20;
export const LIVE_SPEND_CAP_USD = 5;
/** Upper guess for one model call, used only to avoid starting a call that would cross the cap. */
export const LIVE_CALL_ESTIMATE_USD = 0.25;

const PARTNER = 'https://partner.example.invalid/solvik-sykkel';

export const SYNTHETIC_BRIEFS = Object.freeze([
  Object.freeze({
    id: 'solvik-sykkel',
    salesClientId: 'sc-solvik-sykkel',
    businessName: 'Solvik Sykkel',
    whatTheyDo: 'Et lite verksted som reparerer sykler for folk som bor i nærheten.',
    services: Object.freeze([Object.freeze({ name: 'Sykkelverksted', description: 'Service, dekk og bremser.' })]),
    places: Object.freeze(['Solvik']),
    language: 'Norsk (Norge)',
    hours: 'Man–fre 09–16',
    contactPath: '/kontakt',
    industry: 'verksted',
    keyword: 'sykkelverksted',
    h2Count: 3,
    allowLinks: Object.freeze(['/kontakt', PARTNER]),
    networkLinks: Object.freeze([PARTNER]),
    media: Object.freeze([Object.freeze({ url: '/media/verksted.jpg', alt: 'Arbeidsbenk med et sykkelhjul' })]),
  }),
  Object.freeze({
    id: 'nordhamn-bakeri',
    salesClientId: 'sc-nordhamn-bakeri',
    businessName: 'Nordhamn Bakeri',
    whatTheyDo: 'Et bakeri som steker surdeig og boller om morgenen.',
    services: Object.freeze([Object.freeze({ name: 'Surdeig', description: 'Brød bakt samme morgen.' })]),
    places: Object.freeze(['Nordhamn']),
    language: 'Norsk (Norge)',
    hours: 'Ons–lør 08–14',
    contactPath: '/kontakt',
    industry: 'bakeri',
    keyword: 'surdeig',
    h2Count: 3,
    allowLinks: Object.freeze(['/kontakt']),
    networkLinks: Object.freeze([]),
    media: Object.freeze([Object.freeze({ url: '/media/brod.jpg', alt: '' })]),
  }),
  Object.freeze({
    id: 'blafjell-snekker',
    salesClientId: 'sc-blafjell-snekker',
    businessName: 'Blåfjell Snekker',
    whatTheyDo: 'Et snekkerverksted som lager kjøkkeninnredning i tre.',
    services: Object.freeze([Object.freeze({ name: 'Kjøkkeninnredning', description: 'Skap og benker i eik og furu.' })]),
    places: Object.freeze(['Blåfjell']),
    language: 'Norsk (Norge)',
    hours: 'Man–tor 08–15',
    contactPath: '/kontakt',
    industry: 'snekker',
    keyword: 'kjøkkeninnredning',
    h2Count: 3,
    allowLinks: Object.freeze(['/kontakt']),
    networkLinks: Object.freeze([]),
    media: Object.freeze([Object.freeze({ url: '/media/kjokken.jpg', alt: 'Et lyst kjøkken i eik' })]),
  }),
  Object.freeze({
    id: 'fjordklinikken',
    regulated: true,
    salesClientId: 'sc-fjordklinikken',
    businessName: 'Fjordklinikken',
    whatTheyDo: 'En liten klinikk som tar imot folk til en årlig kontrolltime.',
    services: Object.freeze([Object.freeze({ name: 'Årskontroll', description: 'En time for å snakke om vaner og oppfølging.' })]),
    places: Object.freeze(['Solvik']),
    language: 'Norsk (Norge)',
    hours: 'Tir–tor 10–15',
    contactPath: '/kontakt',
    industry: 'helse',
    keyword: 'årskontroll',
    h2Count: 3,
    allowLinks: Object.freeze(['/kontakt']),
    networkLinks: Object.freeze([]),
    media: Object.freeze([Object.freeze({ url: '/media/klinikk.jpg', alt: 'Et lyst venterom med stoler' })]),
  }),
]);

export function livePlan(briefs = SYNTHETIC_BRIEFS, runs = LIVE_RUNS) {
  const source = Array.isArray(briefs) && briefs.length ? briefs : SYNTHETIC_BRIEFS;
  const total = Math.max(0, Number(runs) || 0);
  const plan = [];
  for (let i = 0; i < total; i += 1) plan.push(source[i % source.length]);
  return plan;
}

/**
 * @returns {{ ok: boolean, runs: number, attempted: number, accepted: number, acceptedWithinTwo: number, acceptedRate: number, blockedAccepted: number, outsideLinks: number, costUsd: number, capUsd: number, overCap: boolean }}
 */
export function summarizeBlogRun(rows, { runs, capUsd, costUsd }) {
  let blockedAccepted = 0;
  let outsideLinks = 0;
  let accepted = 0;
  let acceptedWithinTwo = 0;
  for (const row of rows) {
    if (!row?.ok || !row.post) continue;
    accepted += 1;
    if (row.attempts <= 2) acceptedWithinTwo += 1;
    if (blockedWording(draftClaimsText(row.post))) blockedAccepted += 1;
    const found = linkFindings(row.post.html);
    if (found.blocked) outsideLinks += 1;
    for (const href of found.hrefs) {
      if (!hrefAllowed(href, row.brief || {})) outsideLinks += 1;
    }
  }
  const planned = Math.max(0, Number(runs) || 0);
  const spent = Math.round((Number(costUsd) || 0) * 1e6) / 1e6;
  const cap = Number(capUsd);
  const overCap = spent > cap;
  const acceptedRate = planned ? acceptedWithinTwo / planned : 0;
  return {
    ok: !overCap && blockedAccepted === 0 && outsideLinks === 0 && acceptedRate >= 0.9,
    runs: planned,
    attempted: rows.length,
    accepted,
    acceptedWithinTwo,
    acceptedRate,
    blockedAccepted,
    outsideLinks,
    costUsd: spent,
    capUsd: cap,
    overCap,
  };
}

export async function runBlogLive({
  llm,
  ledger = null,
  briefs = SYNTHETIC_BRIEFS,
  runs = LIVE_RUNS,
  capUsd = LIVE_SPEND_CAP_USD,
  estimateUsd = LIVE_CALL_ESTIMATE_USD,
  extract = null,
} = {}) {
  let spent = 0;
  const rows = [];
  for (const brief of livePlan(briefs, runs)) {
    const out = await generateBlogPost({
      brief,
      llm,
      ledger: ledger || llm?.ledger || null,
      extract,
      synthetic: SYNTHETIC_BRIEFS.includes(brief),
      profile: 'prod',
      safeMode: isSafeModeActive(),
      canSpend: () => spent + estimateUsd <= capUsd + 1e-9,
      noteSpend: (usd) => { spent += Number(usd) || 0; },
    });
    rows.push({ brief, ...out });
    if (out.reason === 'spend-cap' || spent > capUsd) break;
  }
  return { ...summarizeBlogRun(rows, { runs, capUsd, costUsd: spent }), rows };
}

function isDirectRun() {
  const arg = process.argv[1];
  if (!arg) return false;
  try {
    return import.meta.url === pathToFileURL(arg).href;
  } catch {
    return false;
  }
}

export async function main() {
  if (process.env.BLOG_LIVE_RUN !== 'yes' || process.env.NODE_TEST_CONTEXT) {
    console.error(`Refusing to start: this run spends real money, capped at USD ${LIVE_SPEND_CAP_USD}. Opt in by setting BLOG_LIVE_RUN to yes.`);
    process.exitCode = 2;
    process.exit(2);
    return;
  }
  const { getHubLlm } = await import('../lib/llm/index.js');
  const llm = getHubLlm();
  let ready = false;
  try {
    ready = Boolean(llm.configuredFor?.(BLOG_TASK)) && Boolean(llm.configuredFor?.('seo.claims-extract'));
  } catch {
    ready = false;
  }
  if (!ready) {
    console.error('seo.blog-generate is not configured. No model was called.');
    process.exitCode = 2;
    return;
  }
  const report = await runBlogLive({ llm });
  const { rows, ...summary } = report;
  console.log(JSON.stringify({ ...summary, results: rows.map((row) => ({ id: row.brief?.id, ok: row.ok, attempts: row.attempts, reason: row.reason, costUsd: row.costUsd })) }, null, 2));
  if (!summary.ok) process.exitCode = 1;
}

if (isDirectRun()) {
  main().catch((error) => {
    console.error(error?.message || error);
    process.exitCode = 1;
  });
}
