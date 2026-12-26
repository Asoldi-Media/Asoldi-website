// Automation settings store: <dataDir>/automation-settings.json, version 2.
//
// Owner decision 2026-10-23: no approval queues. Every switch is either `shadow` (internal
// pre-release stage: the system computes and records what it would do and sends nothing) or
// `auto` (runs, with runtime guards that pause it on errors, bounces, complaints or anomalies).
// A release-gated switch may only be set to `auto` after the pre-release suite has recorded a pass
// for it (recordReleasePass). Legacy kinds that already ran automatically are not gated.
//
// Defaults reproduce today's behaviour: the legacy pre-workshop autosend stays, workshop reminders
// stay off unless WORKSHOP_DESK_EMAIL_AUTOSEND=1, nothing new sends and nothing is auto-queued.
// Settings are edited from Superadmin and never live in Hostinger env.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mailboxPolicy } from '../lib/inbox-bot/mailbox-config.js';
import { getPersistentDataDir, writeDataJson } from './storage-path.js';
import {
  BACKFILL_MODES,
  CANCELLATION_GRACE_DAYS,
  EMAIL_KINDS,
  EMAIL_KIND_IDS,
  MAKER_EVENT_MODES,
  RELEASE_GATED_SWITCHES,
  TIER_IDS,
  normalizeAutomationMode,
} from '../packages/suite/core/delivery/vocab.js';

export const AUTOMATION_SETTINGS_VERSION = 2;
export const AUTOMATION_SETTINGS_FILE = 'automation-settings.json';
export const AUTOMATION_AUDIT_MAX = 50;
export const AUTOMATION_CACHE_MS = 10_000;

// Mailboxes the hub may read. Only these may appear in inbox.mailboxes.
export const INBOX_MAILBOX_ALLOWLIST = Object.freeze(['alexander@asoldi.com', 'damian@asoldi.com']);

// release suite
// The delivery spine switches. Each reaches 'auto' for a client only when the client is a pilot
// and the pre-release suite has recorded a pass for the switch (lib/spine-mode.js).
export const SPINE_SWITCHES = Object.freeze(['signing', 'delivery.loop', 'brief', 'gate', 'privacy.purge']);
// Spine switches whose 'auto' needs at least one client in pilotClientIds.
export const PILOT_ONLY_SWITCHES = Object.freeze(['signing', 'delivery.loop', 'brief', 'privacy.purge', 'delivery.autoContinue']);
// end release suite

// Switch paths a runtime guard (or a person) can pause.
export const PAUSABLE_SWITCHES = Object.freeze([
  ...EMAIL_KIND_IDS.map((kind) => `emails.${kind}`),
  'publish.staging',
  'publish.production',
  // release suite
  ...SPINE_SWITCHES,
  // end release suite
  'delivery.autoContinue',
]);

// Env values that still override a setting. GET reports them as overriddenBy:'env'.
export const ENV_OVERRIDES = Object.freeze([
  {
    path: 'emails.workshopReminders',
    env: 'WORKSHOP_DESK_EMAIL_AUTOSEND',
    applies: (value) => String(value ?? '') === '1',
    effect: { enabled: true, mode: 'auto' },
  },
]);

const KIND_EXTRA_DEFAULTS = {
  preWorkshop: { lines: 'legacy' },
  postWorkshop: { delayMinutes: 120 },
  dataReminder: { afterDays: 4, max: 2 },
  nurture: { cadenceDays: [90, 180, 365] },
};

const KIND_BASE_DEFAULTS = {
  // Legacy autosend on contract signing, as today.
  preWorkshop: { enabled: true, mode: 'auto' },
  // Off unless the env override or Superadmin turns it on, as today.
  workshopReminders: { enabled: false, mode: 'auto' },
  dataReminder: { enabled: false, mode: 'shadow' },
  nurture: { enabled: false, mode: 'shadow' },
  // A terms-update notice is only ever sent by a person; the kind stays off until it is turned on.
  termsUpdate: { enabled: false, mode: 'shadow' },
  // Accepted and quote notices for a change request stay off until a person turns the kind on.
  changeRequestAccepted: { enabled: false, mode: 'shadow' },
  changeRequestNeedsQuote: { enabled: false, mode: 'shadow' },
};

export function defaultAutomationSettings() {
  const emails = {};
  for (const kind of EMAIL_KINDS) {
    emails[kind.id] = {
      ...(KIND_BASE_DEFAULTS[kind.id] || { enabled: true, mode: 'shadow' }),
      ...structuredClone(KIND_EXTRA_DEFAULTS[kind.id] || {}),
      paused: null,
    };
  }
  return {
    version: AUTOMATION_SETTINGS_VERSION,
    pilotClientIds: [],
    emails,
    sender: { scheduling: 'owner-rep', service: { accountKey: 'damian', replyTo: 'alexander@asoldi.com' } },
    // Today the inbox bot reads alexander@ only. Inbox bot adds damian@ behind the known-contact prefilter.
    inbox: {
      mailboxes: ['alexander@asoldi.com'],
      autoActions: { 'alexander@asoldi.com': true },
      autoReply: { 'alexander@asoldi.com': true },
      prefilter: 'known-contacts',
      internalDomains: ['asoldi.com'],
      internalSenders: ['ansatte@asoldi.com'],
      // Staff accept of a signed contract mailed to the inbox. Off: the accept route answers
      // 404 disabled and the button stays hidden. One click signs a live client, so it stays off.
      contractAccept: false,
    },
    fireflies: {
      // Ranked client candidates for recordings no booked Meet room owns. It never links.
      candidateRanker: { enabled: false, candidateMinScore: 40 },
      autoLink: { enabled: false, requireExactAttendeeEmail: true, slotWindowMinutes: 30 },
    },
    development: {
      autoQueue: false,
      directivesForAutoDev: 'accepted+must',
      defaultHostId: '',
      requireConfirmForCustom: true,
      previewJobs: false,
      seoJobs: false,
      // Shows the delivery board view on the developer page.
      boardV2: false,
      // Maker delivery events are recorded on makerRun only when set to 'record'.
      makerEvents: 'off',
    },
    // 'dry-run' writes the backfill report at boot, 'apply' also applies it (idempotent).
    migrations: { deliveryBackfill: 'off' },
    publish: {
      staging: { mode: 'shadow', tiers: ['tier-3-ecommerce'], paused: null },
      production: { mode: 'shadow', paused: null },
      // --- publish request
      // Staff publish request (publish.request) and the owner's per-client choice to leave payment
      // test mode (payments.live, below). Off or paused: those routes answer 404 disabled and nothing
      // is written. shadow: the publish answer names the job it would queue. auto: one publish job is
      // queued. A paused switch counts as off.
      request: { enabled: false, mode: 'shadow', paused: null },
    },
    payments: {
      live: { enabled: false, mode: 'shadow', paused: null },
    },
    // --- end publish request
    changeRequests: {
      enforce: 'track',
      slaWorkDays: 10,
      countAt: 'accepted',
      // --- change requests
      // Intake, the quota and the staff routes for a change a client asks for.
      // Off: those routes answer 404 disabled and nothing is written. A paused switch counts as off.
      enabled: false,
      mode: 'shadow',
      paused: null,
      // --- end change requests
    },
    // --- dev reports and purge
    // devReport: the developer-agent report routes the Maker calls and the capability the heartbeat lists.
    // purgeJobs: the admin route that erases one client's stored reports and thumbnails (report first, then delete).
    // Off: those routes answer 404 disabled and nothing is written. A paused switch counts as off.
    devReport: { enabled: false, mode: 'shadow', paused: null },
    purgeJobs: { enabled: false, mode: 'shadow', paused: null },
    // --- end dev reports and purge
    // --- client approval
    // The client's sign-off on the preview it saw: the client approve route, the developer routes for
    // accepting a session, marking the preview ready and recording a spoken approval, the preview push
    // record and the go-live hook. Off: those routes answer 404 disabled, nothing is written and the
    // delivery state is derived as before. shadow: approvals are kept as evidence and the routes answer,
    // but the delivery state does not move. auto: the delivery state follows. A paused switch counts as off.
    clientApproval: { enabled: false, mode: 'shadow', paused: null },
    // --- end client approval
    pricing: { oneTimeMultiplier: 9, oneTimeMinExMva: 0, oneTimeMonths: 6 },
    lifecycle: {
      paymentGraceDays: 14,
      cancellationGraceDays: CANCELLATION_GRACE_DAYS,
      // --- lifecycle
      // planChange: a plan change after signing (an accepted upgrade offer, a superadmin edit, an accepted
      // Stripe conflict) goes through markPlanChanged. cancellation: a Stripe cancellation, a failed payment
      // and un-signing (markContractUnsigned) change the delivery state. Off: today's paths, unchanged.
      // shadow: today's paths plus a record of what would change. auto: pilot clients only.
      planChange: { enabled: false, mode: 'shadow', paused: null },
      cancellation: { enabled: false, mode: 'shadow', paused: null },
      // --- end lifecycle
    },
    // --- cancel export
    // clientExport: the client portal route that builds the export zip of the site, the CMS data and the
    // media, and the download link (valid once, for 7 days). Off: the export routes answer 404 disabled
    // and nothing is written. A paused switch counts as off. The cancellation stops and the three
    // notices run under lifecycle.cancellation, not here.
    clientExport: { enabled: false, mode: 'shadow', paused: null },
    // --- end cancel export
    promotion: { auto: true },
    guards: { errorRatePct: 20, bounceRatePct: 5, complaintsMax: 1, volumeSpikeFactor: 3, windowHours: 24, minSample: 5 },
    retention: {
      leadMonths: 12,
      afterContractMonths: 12,
      briefOldVersionsDays: 90,
      changeRequestsMonths: 24,
      nurtureProofYears: 3,
      inboxSkipLogDays: 30,
      // --- visit statistics retention
      // Off: nothing runs and nothing is written. shadow: count day files older than 26 months
      // and store a report, delete nothing. auto: delete those files (report only while safe mode is on).
      // A paused switch ({reason}) counts as off.
      analyticsTraffic: { enabled: false, mode: 'shadow', paused: null },
      // --- end visit statistics retention
    },
    // privacy
    // privacy.archive: a copy of each linked transcript under transcript-archive/ (off: nothing written).
    // privacy.purge: the daily retention step and the erase route; shadow only reports what would go.
    // media.signedUrls: the media manifest and its signed download route.
    // media.rightsConfirm: the per-upload rights checkbox in the client portal.
    privacy: {
      archive: { enabled: false },
      purge: { enabled: false, mode: 'shadow' },
    },
    media: {
      signedUrls: { enabled: false },
      rightsConfirm: { enabled: false },
    },
    // end privacy
    storage: { budgetFiles: 20000, budgetMb: 2048 },
    alerts: { to: 'ansatte@asoldi.com', hostOfflineHours: 2, jobBlockedHours: 24, digestAt: '08:00' },
    // ---- legal texts
    // The clause catalog (lib/legal) renders the legal pages, contract lines, offer letters and
    // sales copy, stamps DPA versions and offers DPA signing only while catalogTexts is enabled.
    // Off: today's static texts, no stamps, and the legal routes answer 404.
    legal: { catalogTexts: { enabled: false } },
    // ---- end legal texts
    // seo
    // jobGating: off = the old gates decide automatic posts and Maps ranking; shadow = the old gates
    // still decide and every site where the feature-key gate would decide differently is logged; auto =
    // the feature-key gate decides, and only after a release pass whose evidence names the reviewed
    // output of scripts/seo-gating-diff.mjs. dfsLedger: DataForSEO spend is also booked into the monthly seo-ops
    // ledger, which alerts at a cap and never stops a call. recordPull: the Maker may read a client's
    // SEO record. A paused switch ({reason}) counts as off.
    // --- keyword jobs
    // development.seoJobs and seo.jobGating also gate keyword research jobs (lib/seo-ops/job-producer.js).
    // No new switch: both already exist and default off. Off (seoJobs false, or jobGating disabled or
    // paused): the producer returns immediately and does not read its state file. On: a delivery tick
    // may queue seo.refresh and seo.maintenance. mode is not a third gate for those jobs.
    // --- end keyword jobs
    // blogQueue: the automatic post queue (lib/seo-ops/blog-scheduler.js). Off, or a paused switch:
    // a tick reads no site and writes nothing. Shadow decides and writes nothing. Auto writes for
    // sites on the blog-scheduler allow list. A paused switch ({reason}) counts as off.
    seo: {
      jobGating: { enabled: false, mode: 'shadow', paused: null },
      dfsLedger: { enabled: false, paused: null },
      recordPull: { enabled: false, paused: null },
      blogQueue: { enabled: false, mode: 'shadow', paused: null },
      // linkNetwork: partner links between client sites. Off: the partner route answers 404 and
      // site-config has no linkNetwork field. Shadow: the assignment is stored and not served.
      // Auto: a site on the blog-scheduler allow-list is told to ask for its links.
      linkNetwork: { enabled: false, mode: 'shadow', paused: null },
      // liveAudit: the monthly audit of live sites (lib/seo-ops/live-audit.js, wired in
      // lib/seo-ops/live-audit-loop.js). Off or paused: the tick and the staff routes do
      // nothing and the routes answer 404. Shadow audits and stores the result. Nothing is sent.
      liveAudit: { enabled: false, mode: 'shadow', paused: null },
      // healthDigest: the daily SEO health probe and owner digest (lib/seo-ops/health.js). Off or
      // paused: the tick does nothing. Shadow probes and stores the result and sends no mail. Auto
      // sends the digest, at most once per Oslo day.
      healthDigest: { enabled: false, mode: 'shadow', paused: null },
      // reportBuilder: the rank report preview for staff (lib/seo-ops/report-builder.js, served by
      // lib/routes/seo-report-routes.js). Off or paused: the route answers 404. On: it builds the
      // block and the text from the stored ranks and returns them. Nothing is sent or stored.
      reportBuilder: { enabled: false, mode: 'shadow', paused: null },
      // indexNow: tell the search engines about a site's public pages after a publish
      // (lib/seo-ops/indexnow-send.js, served by lib/routes/seo-indexnow-routes.js). Off or paused: the
      // route answers 404. Shadow records what would be sent and sends nothing. Live sends one request
      // carrying the site key to a fixed list of search hosts. Safe mode never sends.
      indexNow: { enabled: false, mode: 'shadow', paused: null },
      // aiVisibility: the assistant-answer check preview for staff (lib/seo-ops/ai-visibility.js, served
      // by lib/routes/seo-ai-visibility-routes.js). Off or paused: the route answers 404. On, in shadow
      // (the only mode this switch takes): it lists the checks a monthly cycle would make for one site
      // and returns them. No question is asked, nothing is sent or stored.
      aiVisibility: { enabled: false, mode: 'shadow', paused: null },
      // localePlans: the language variant and hreflang preview for staff (lib/seo-ops/locales.js,
      // served by lib/routes/seo-locales-routes.js). Off or paused: the route answers 404. On: it
      // shapes the stored locale input and returns it. Nothing is fetched, sent or stored.
      localePlans: { enabled: false, mode: 'shadow', paused: null },
      // napAudit: the name, address and phone check for staff (lib/seo-ops/nap-audit.js, served by
      // lib/routes/seo-nap-routes.js). Off or paused: the route answers 404. On: staff trigger one
      // read of a site's home page and get the comparison back. Nothing is stored or sent, and no
      // loop runs it.
      napAudit: { enabled: false, mode: 'shadow', paused: null },
      // pageSpeed: the page speed measurement of one site, started by staff (lib/seo-ops/pagespeed.js, served
      // by lib/routes/seo-pagespeed-routes.js). Off or paused: both routes answer 404 and nothing is
      // fetched. On: a staff call measures the site's pages and stores the result. No loop starts it.
      pageSpeed: { enabled: false, mode: 'shadow', paused: null },
    },
    // delivery loop: the 60 s delivery tick and the Maker job queue. Off by default; 'shadow'
    // records what the tick would do, 'auto' acts for pilot clients only (lib/spine-mode.js).
    delivery: {
      loop: { enabled: false, mode: 'shadow', paused: null },
      // autoContinue (lib/delivery-auto-continue.js): once a client has signed, its delivery gate says devComplete
      // and its workshop is processed, the loop asks for one 'continue' job (includeDev) so the Maker carries the
      // run from the preview on to the production build. Needs delivery.loop on too. Off: nothing is read.
      // shadow: one delivery-audit record of what it would request, no job. auto: pilot clients only, after a
      // release pass (lib/spine-mode.js); the job is then requested through the same path as the manual one.
      autoContinue: { enabled: false, mode: 'shadow', paused: null },
    },
    // gate: the delivery gate (lib/delivery-gate.js). Off by default; 'shadow' computes the requirement
    // lines and shows them to developers, and the mails that would use them are recorded, never sent.
    gate: { enabled: false, mode: 'shadow', paused: null },
    // brief: the delivery brief (lib/delivery-brief). Off: nothing is built. Shadow: briefs are built and
    // stored for admins. Auto: pilot clients' briefs are also served to the Maker.
    brief: { enabled: false, mode: 'shadow' },
    // Written only by recordReleasePass (the pre-release suite), never by PUT.
    releases: {},
    // --- signing
    // One signer for every signing path (lib/contract-signing.js). Off: today's paths, unchanged.
    // shadow: today's paths plus a record of what the signer would write. auto: the signer runs for
    // pilot clients only (lib/spine-mode.js); every other client stays in shadow.
    signing: { enabled: false, mode: 'shadow', paused: null },
    // --- end signing
    // --- booking
    // selfLink: signed links that let a client book its own workshop or iteration slot
    // (lib/client-booking.js). Off: no link in any mail and the public booking routes answer 404.
    // shadow: a record where a mail would have carried a link. auto: pilot clients only get the link.
    booking: { selfLink: { enabled: false, mode: 'shadow', paused: null } },
    // --- end booking
    // --- intake
    // intake.tierSteps: the client assistant also asks what the signed plan needs (shop terms for a shop,
    // keywords and the service area for SEO, bookable services for booking). Off: today's six steps.
    // Shadow: the extra steps are worked out and noted in the delivery audit; the client sees nothing new.
    // Auto: pilot clients get the steps (lib/spine-mode.js); every other client stays in shadow.
    // intake.transcriptKeywords: keyword talk in meeting transcripts becomes SEO keyword proposals, never
    // approved automatically. Off: nothing runs. Shadow: the delivery loop notes what it would propose,
    // with no model call and no SEO record write. Auto: pilot clients get the proposals.
    intake: {
      tierSteps: { enabled: false, mode: 'shadow', paused: null },
      transcriptKeywords: { enabled: false, mode: 'shadow', paused: null },
    },
    // --- end intake
    // --- cms fleet monitor
    // cmsFleet.monitor: the daily review of the client CMS sites (lib/cms-fleet-monitor.js). Off: nothing
    // runs and nothing is written. shadow: proposals and the digest are worked out and stored, no mail.
    // auto: the digest is also mailed to alerts.to (the safe-mode outbox while safe mode is on).
    // cmsFleet.autoApplyFlip: with the monitor in auto and safe mode off, a proposal nobody dismissed for
    // 3 days is applied (featureEnforcement 'on').
    // cmsFleet.wakePing: the hourly GET /api/cms/health on every CMS site (5 s timeout).
    // cmsFleet.health: a short history of that ping for each live site. Off: the ping stores exactly
    // what it stores today, and the health routes answer 404. On (enabled, and not paused — the same
    // rule as the ping): each result is also kept for 30 days. The history runs only while the ping
    // is on. mode is stored with the switch and does not change the job.
    // A paused switch ({reason}) counts as off.
    cmsFleet: {
      monitor: { enabled: false, mode: 'shadow', paused: null },
      autoApplyFlip: false,
      wakePing: { enabled: false, paused: null },
      health: { enabled: false, mode: 'shadow', paused: null },
    },
    // --- end cms fleet monitor
    // --- cms fleet rollout
    // cmsFleetRollout: the staged rollout card (routes GET /api/admin/cms-fleet/rollout and POST .../record).
    // Off: both answer 404 disabled and nothing is written. shadow: the card shows the Maker's rollout job,
    // read only. auto: the card also shows the Start, Resume, Rollback and Stop controls (the Maker runs them).
    // A paused switch ({reason}) counts as off.
    cmsFleetRollout: { enabled: false, mode: 'shadow', paused: null },
    // --- end cms fleet rollout
    // --- site rekey
    // siteRekey: the staff route POST /api/admin/sites/rekey (lib/routes/site-rekey-routes.js) that gives a
    // site the key its published site carries, keeping the old key as an alias for 90 days. Off: the route
    // answers 404 disabled and nothing is written. A paused switch ({reason}) counts as off.
    siteRekey: { enabled: false, paused: null },
    // --- end site rekey
    // --- iteration
    // projectDocument: the workshop project prompt (tier, services, offer products, offer letter, map instead
    // of a hard transcript cut). processing: an iteration recording becomes keep/change items, change
    // requests and, when a must item is open, an iteration job. cursorPrompt: the developer prompt route.
    // Off: today's answers. shadow: processing writes one delivery-audit row and nothing else.
    // auto: pilot clients only, after a release pass (lib/spine-mode.js). A paused switch ({reason}) counts as off.
    iteration: {
      projectDocument: { enabled: false, mode: 'shadow', paused: null },
      processing: { enabled: false, mode: 'shadow', paused: null },
      cursorPrompt: { enabled: false, mode: 'shadow', paused: null },
    },
    // --- end iteration
    // --- legal clauses
    // legalClauses: the site-authenticated route GET /api/hub/legal/clauses (lib/routes/legal-clause-routes.js)
    // that gives a client CMS the clauses in which Asoldi appears as processor, for the privacy page the CMS
    // generates. Off: the route answers 404 disabled before any credential check, and a CMS treats that like
    // offline. In shadow mode the answer is marked shadow and a CMS shows it in the admin preview only. A paused
    // switch ({reason}) counts as off.
    legalClauses: { enabled: false, mode: 'shadow', paused: null },
    // --- end legal clauses
    // --- regulated reviews
    // claimsCheck: POST /api/hub/claims/check (lib/routes/claims-check-routes.js), the lexicon check a client CMS
    // asks before it publishes a regulated product or post. googleReviews: GET /api/hub/google/reviews
    // (lib/routes/google-reviews-routes.js), the live Google rating and reviews for the CMS Google tab; the review
    // text is passed through and never stored. Off: the route answers 404 disabled before any credential check.
    // A paused switch ({reason}) counts as off. In shadow mode the answer is marked shadow.
    claimsCheck: { enabled: false, mode: 'shadow', paused: null },
    googleReviews: { enabled: false, mode: 'shadow', paused: null },
    // --- end regulated reviews
    // --- one-time purchase
    // oneTimePurchase: the price rule for paying once (the numbers stay under pricing).
    // Off: every offer, contract and change request stays as it is today. A paused switch counts as off.
    oneTimePurchase: { enabled: false, mode: 'shadow', paused: null },
    // --- end one-time purchase
  };
}

// ---------------------------------------------------------------- helpers

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function atMostTwoDecimals(number) {
  const scaled = number * 100;
  return Math.abs(scaled - Math.round(scaled)) < 1e-6;
}

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function getPath(obj, path) {
  return path.split('.').reduce((node, key) => (isPlainObject(node) ? node[key] : undefined), obj);
}

function setPath(obj, path, value) {
  const keys = path.split('.');
  let node = obj;
  for (const key of keys.slice(0, -1)) {
    if (!isPlainObject(node[key])) node[key] = {};
    node = node[key];
  }
  node[keys[keys.length - 1]] = value;
}

function isLeafObjectPath(path) {
  return LEAF_OBJECT_PATHS.some((re) => re.test(path));
}

function isReplaceObjectPath(path) {
  return REPLACE_OBJECT_PATHS.some((re) => re.test(path));
}

/**
 * Deep merge: plain objects merge, everything else (arrays included) replaces. `releases` and every
 * `paused` object replace as a whole. The per-mailbox maps (`inbox.autoActions`, `inbox.autoReply`)
 * merge per mailbox; alignMailboxMaps then keeps exactly the listed mailboxes.
 */
function deepMerge(base, patch, prefix = '') {
  if (!isPlainObject(base) || !isPlainObject(patch)) return clone(patch);
  const out = clone(base);
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const path = prefix ? `${prefix}.${key}` : key;
    out[key] = isPlainObject(value) && isPlainObject(out[key]) && !isReplaceObjectPath(path)
      ? deepMerge(out[key], value, path)
      : clone(value);
  }
  return out;
}

export const INBOX_MAILBOX_MAP_KEYS = Object.freeze(['autoActions', 'autoReply']);

/**
 * Gives each per-mailbox map exactly one entry per listed mailbox (in place). A mailbox the map
 * does not mention keeps its previous value, or `false` (off) when it is new; entries of mailboxes
 * that are no longer listed are dropped. Entries in `sent` (what a patch sent explicitly) are kept
 * even when the mailbox is not listed, so validation reports them as typos instead of dropping them.
 */
function alignMailboxMaps(settings, sent = {}) {
  const inbox = settings?.inbox;
  if (!isPlainObject(inbox) || !Array.isArray(inbox.mailboxes)) return settings;
  const listed = inbox.mailboxes.map((entry) => String(entry || '').trim().toLowerCase()).filter(Boolean);
  for (const mapKey of INBOX_MAILBOX_MAP_KEYS) {
    const map = inbox[mapKey];
    if (!isPlainObject(map)) continue;
    const explicit = isPlainObject(sent?.[mapKey]) ? sent[mapKey] : {};
    const next = {};
    for (const mailbox of listed) next[mailbox] = Object.prototype.hasOwnProperty.call(map, mailbox) ? map[mailbox] : false;
    for (const [mailbox, flag] of Object.entries(map)) {
      if (!Object.prototype.hasOwnProperty.call(next, mailbox) && Object.prototype.hasOwnProperty.call(explicit, mailbox)) next[mailbox] = flag;
    }
    inbox[mapKey] = next;
  }
  return settings;
}

function leafPaths(obj, prefix = '') {
  const out = [];
  for (const [key, value] of Object.entries(obj || {})) {
    const path = prefix ? `${prefix}.${key}` : key;
    // `releases`, `paused` and the per-mailbox maps are leaves: their keys are data, not schema.
    if (isPlainObject(value) && !isLeafObjectPath(path)) out.push(...leafPaths(value, path));
    else out.push(path);
  }
  return out;
}

const LEAF_OBJECT_PATHS = [/^releases$/, /\.paused$/, /^inbox\.autoActions$/, /^inbox\.autoReply$/];
const REPLACE_OBJECT_PATHS = [/^releases$/, /\.paused$/];

/** Partner-link switch paths stored with the hub settings. */
export const LINK_NETWORK_SETTING_PATHS = Object.freeze([
  'seo.linkNetwork.enabled',
  'seo.linkNetwork.mode',
]);

/** Live audit and health digest switch paths stored with the hub settings. */
export const LIVE_AUDIT_SETTING_PATHS = Object.freeze([
  'seo.liveAudit.enabled',
  'seo.liveAudit.mode',
  'seo.healthDigest.enabled',
  'seo.healthDigest.mode',
]);

/** Rank report preview switch paths stored with the hub settings. */
export const REPORT_SETTING_PATHS = Object.freeze([
  'seo.reportBuilder.enabled',
  'seo.reportBuilder.mode',
]);

/** Search index ping switch paths stored with the hub settings. */
export const INDEXNOW_SETTING_PATHS = Object.freeze([
  'seo.indexNow.enabled',
  'seo.indexNow.mode',
]);

/** Assistant-answer check preview switch paths stored with the hub settings. */
export const AI_VISIBILITY_SETTING_PATHS = Object.freeze([
  'seo.aiVisibility.enabled',
  'seo.aiVisibility.mode',
]);

/** Language variant preview switch paths stored with the hub settings. */
export const LOCALE_SETTING_PATHS = Object.freeze([
  'seo.localePlans.enabled',
  'seo.localePlans.mode',
]);

/** Name, address and phone check switch paths stored with the hub settings. */
export const NAP_SETTING_PATHS = Object.freeze([
  'seo.napAudit.enabled',
  'seo.napAudit.mode',
]);

/** Page speed run switch paths stored with the hub settings. */
export const PAGESPEED_SETTING_PATHS = Object.freeze([
  'seo.pageSpeed.enabled',
  'seo.pageSpeed.mode',
]);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i;
const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9-]+\.)+[a-z]{2,}$/i;

function stableJson(value) {
  return JSON.stringify(value);
}

// ---------------------------------------------------------------- validation

const ENUMS = {
  'emails.preWorkshop.lines': ['legacy', 'gate'],
  'sender.scheduling': ['owner-rep', 'service'],
  'inbox.prefilter': ['known-contacts'],
  'development.directivesForAutoDev': ['accepted+must', 'accepted', 'none'],
  'changeRequests.enforce': ['track', 'enforce'],
  'changeRequests.countAt': ['accepted'],
  // --- change requests
  'changeRequests.mode': ['shadow', 'auto'],
  // --- end change requests
  // --- dev reports and purge
  'devReport.mode': ['shadow', 'auto'],
  'purgeJobs.mode': ['shadow', 'auto'],
  // --- end dev reports and purge
  // --- client approval
  'clientApproval.mode': ['shadow', 'auto'],
  // --- end client approval
  'development.makerEvents': [...MAKER_EVENT_MODES],
  'migrations.deliveryBackfill': [...BACKFILL_MODES],
  // seo
  'seo.jobGating.mode': ['shadow', 'auto'],
  'seo.blogQueue.mode': ['shadow', 'auto'],
  'seo.linkNetwork.mode': ['shadow', 'auto'],
  'seo.liveAudit.mode': ['shadow', 'auto'],
  'seo.healthDigest.mode': ['shadow', 'auto'],
  'seo.reportBuilder.mode': ['shadow', 'auto'],
  'seo.indexNow.mode': ['shadow', 'live'],
  // Shadow only: a mode that asks the assistants questions does not exist in this build.
  'seo.aiVisibility.mode': ['shadow'],
  'seo.localePlans.mode': ['shadow', 'auto'],
  'seo.napAudit.mode': ['shadow', 'auto'],
  'seo.pageSpeed.mode': ['shadow', 'auto'],
  // delivery loop
  'delivery.loop.mode': ['shadow', 'auto'],
  'delivery.autoContinue.mode': ['shadow', 'auto'],
  // gate: 'auto' is not offered yet; the gate runs in shadow only.
  'gate.mode': ['shadow'],
  // brief
  'brief.mode': ['shadow', 'auto'],
  // privacy
  'privacy.purge.mode': ['shadow', 'auto'],
  // end privacy
  // --- signing
  'signing.mode': ['shadow', 'auto'],
  // --- end signing
  // --- lifecycle
  'lifecycle.planChange.mode': ['shadow', 'auto'],
  'lifecycle.cancellation.mode': ['shadow', 'auto'],
  // --- end lifecycle
  // --- booking
  'booking.selfLink.mode': ['shadow', 'auto'],
  // --- end booking
  // --- iteration
  'iteration.projectDocument.mode': ['shadow', 'auto'],
  'iteration.processing.mode': ['shadow', 'auto'],
  'iteration.cursorPrompt.mode': ['shadow', 'auto'],
  // --- end iteration
  // --- intake
  'intake.tierSteps.mode': ['shadow', 'auto'],
  'intake.transcriptKeywords.mode': ['shadow', 'auto'],
  // --- end intake
  // --- cms fleet monitor
  'cmsFleet.monitor.mode': ['shadow', 'auto'],
  'cmsFleet.health.mode': ['shadow', 'auto'],
  // --- end cms fleet monitor
  // --- cms fleet rollout
  'cmsFleetRollout.mode': ['shadow', 'auto'],
  // --- end cms fleet rollout
  // --- legal clauses
  'legalClauses.mode': ['shadow', 'auto'],
  // --- end legal clauses
  // --- regulated reviews
  'claimsCheck.mode': ['shadow', 'auto'],
  'googleReviews.mode': ['shadow', 'auto'],
  // --- end regulated reviews
  // --- one-time purchase
  'oneTimePurchase.mode': ['shadow', 'auto'],
  // --- end one-time purchase
  // --- visit statistics retention
  'retention.analyticsTraffic.mode': ['shadow', 'auto'],
  // --- end visit statistics retention
  // --- cancel export
  'clientExport.mode': ['shadow', 'auto'],
  // --- end cancel export
};

const RANGES = {
  'emails.postWorkshop.delayMinutes': [0, 10080],
  'emails.dataReminder.afterDays': [1, 60],
  'emails.dataReminder.max': [0, 10],
  'fireflies.candidateRanker.candidateMinScore': [0, 100],
  'fireflies.autoLink.slotWindowMinutes': [0, 240],
  'changeRequests.slaWorkDays': [1, 60],
  'pricing.oneTimeMultiplier': [1, 36],
  'pricing.oneTimeMinExMva': [0, 1_000_000],
  'pricing.oneTimeMonths': [1, 24],
  'lifecycle.paymentGraceDays': [0, 90],
  'lifecycle.cancellationGraceDays': [0, 365],
  'guards.errorRatePct': [1, 100],
  'guards.bounceRatePct': [1, 100],
  'guards.complaintsMax': [0, 100],
  'guards.volumeSpikeFactor': [1.5, 100],
  'guards.windowHours': [1, 720],
  'guards.minSample': [1, 1000],
  'retention.leadMonths': [1, 120],
  'retention.afterContractMonths': [1, 120],
  'retention.briefOldVersionsDays': [7, 3650],
  'retention.changeRequestsMonths': [1, 120],
  'retention.nurtureProofYears': [1, 10],
  'retention.inboxSkipLogDays': [1, 365],
  'storage.budgetFiles': [1000, 1_000_000],
  'storage.budgetMb': [64, 1_000_000],
  'alerts.hostOfflineHours': [1, 168],
  'alerts.jobBlockedHours': [1, 720],
};

const BOOLEANS = new Set([
  'fireflies.candidateRanker.enabled',
  'fireflies.autoLink.enabled',
  'fireflies.autoLink.requireExactAttendeeEmail',
  'development.autoQueue',
  'development.requireConfirmForCustom',
  'development.previewJobs',
  'development.seoJobs',
  'development.boardV2',
  'promotion.auto',
  // ---- legal texts
  'legal.catalogTexts.enabled',
  // ---- end legal texts
  // seo
  'seo.jobGating.enabled',
  'seo.dfsLedger.enabled',
  'seo.recordPull.enabled',
  'seo.blogQueue.enabled',
  'seo.linkNetwork.enabled',
  'seo.liveAudit.enabled',
  'seo.healthDigest.enabled',
  'seo.reportBuilder.enabled',
  'seo.indexNow.enabled',
  'seo.aiVisibility.enabled',
  'seo.localePlans.enabled',
  'seo.napAudit.enabled',
  'seo.pageSpeed.enabled',
  // delivery loop
  'delivery.loop.enabled',
  'delivery.autoContinue.enabled',
  // gate
  'gate.enabled',
  // brief
  'brief.enabled',
  // privacy
  'privacy.archive.enabled',
  'privacy.purge.enabled',
  'media.signedUrls.enabled',
  'media.rightsConfirm.enabled',
  // end privacy
  // --- signing
  'signing.enabled',
  // --- end signing
  // --- lifecycle
  'lifecycle.planChange.enabled',
  'lifecycle.cancellation.enabled',
  // --- end lifecycle
  // --- booking
  'booking.selfLink.enabled',
  // --- end booking
  // --- iteration
  'iteration.projectDocument.enabled',
  'iteration.processing.enabled',
  'iteration.cursorPrompt.enabled',
  // --- end iteration
  // --- intake
  'intake.tierSteps.enabled',
  'intake.transcriptKeywords.enabled',
  // --- end intake
  // --- cms fleet monitor
  'cmsFleet.monitor.enabled',
  'cmsFleet.autoApplyFlip',
  'cmsFleet.wakePing.enabled',
  'cmsFleet.health.enabled',
  // --- end cms fleet monitor
  // --- cms fleet rollout
  'cmsFleetRollout.enabled',
  // --- end cms fleet rollout
  // --- legal clauses
  'legalClauses.enabled',
  // --- end legal clauses
  // --- regulated reviews
  'claimsCheck.enabled',
  'googleReviews.enabled',
  // --- end regulated reviews
  // --- one-time purchase
  'oneTimePurchase.enabled',
  // --- end one-time purchase
  // --- site rekey
  'siteRekey.enabled',
  // --- end site rekey
  // --- change requests
  'changeRequests.enabled',
  // --- end change requests
  // --- dev reports and purge
  'devReport.enabled',
  'purgeJobs.enabled',
  // --- end dev reports and purge
  // --- client approval
  'clientApproval.enabled',
  // --- end client approval
  // --- visit statistics retention
  'retention.analyticsTraffic.enabled',
  // --- end visit statistics retention
  // --- cancel export
  'clientExport.enabled',
  // --- end cancel export
  // --- inbox contract accept
  'inbox.contractAccept',
  // --- end inbox contract accept
]);

function knownPaths() {
  return new Set(leafPaths(defaultAutomationSettings()));
}

function releasePassed(settings, switchId) {
  return Boolean(settings?.releases?.[switchId]?.passedAt);
}

// release suite
/**
 * The release id a switch path needs before it runs in auto, or '' when the path is not
 * release-gated (the legacy email kinds). The pre-workshop mail with the gate's lines has a
 * release of its own.
 */
export function releaseIdForSwitch(switchPath, settings) {
  const path = String(switchPath || '');
  if (path === 'emails.preWorkshop' && settings?.emails?.preWorkshop?.lines === 'gate') return 'emails.preWorkshop.gate';
  return RELEASE_GATED_SWITCHES.includes(path) ? path : '';
}

/** True when the switch path needs no release, or the pre-release suite has recorded one. */
export function releasePassedFor(switchPath, settings) {
  const id = releaseIdForSwitch(switchPath, settings);
  return !id || releasePassed(settings, id);
}
// end release suite

/** seo.jobGating counts a pass only when its evidence names the reviewed gating diff. */
function jobGatingReleasePassed(settings) {
  const pass = settings?.releases?.['seo.jobGating'];
  return Boolean(pass?.passedAt) && String(pass?.evidence || '').trim().length > 0;
}

/** Every release-gated switch that `settings` sets to auto without a recorded pass. */
export function unreleasedAutoSwitches(settings) {
  const out = [];
  for (const switchId of RELEASE_GATED_SWITCHES) {
    if (switchId === 'emails.preWorkshop.gate') {
      const pre = settings?.emails?.preWorkshop || {};
      if (pre.lines === 'gate' && pre.mode === 'auto' && pre.enabled !== false && !releasePassed(settings, switchId)) out.push(switchId);
      continue;
    }
    if (switchId === 'development.autoQueue') {
      if (settings?.development?.autoQueue === true && !releasePassed(settings, switchId)) out.push(switchId);
      continue;
    }
    if (switchId === 'seo.jobGating') {
      const gating = getPath(settings, switchId);
      if (isPlainObject(gating) && gating.mode === 'auto' && gating.enabled !== false && !jobGatingReleasePassed(settings)) out.push(switchId);
      continue;
    }
    const node = getPath(settings, switchId);
    if (!isPlainObject(node)) continue;
    if (node.mode === 'auto' && node.enabled !== false && !releasePassed(settings, switchId)) out.push(switchId);
  }
  return out;
}

function normalizePaused(value, { by = '', now = new Date() } = {}) {
  if (value === null || value === undefined || value === false) return null;
  if (!isPlainObject(value)) return undefined;
  const reason = String(value.reason ?? '').trim().slice(0, 300);
  if (!reason) return undefined;
  return {
    at: String(value.at || now.toISOString()),
    reason,
    by: String(value.by || by || '').slice(0, 120),
  };
}

// --- lifecycle
/**
 * A pilot switch node ({ enabled, mode, paused }) at `path`: shadow or auto (old names normalized), a pause
 * needs a reason, and auto needs listed pilot clients. Used by the lifecycle and booking switches.
 */
function validatePilotSwitch(value, path, { fail, by, now }) {
  const node = getPath(value, path);
  if (!isPlainObject(node)) {
    fail(path, `Missing ${path} settings.`);
    return;
  }
  const mode = normalizeAutomationMode(node.mode);
  if (mode) node.mode = mode;
  const paused = normalizePaused(node.paused, { by, now });
  if (paused === undefined) fail(`${path}.paused`, 'Must be null or {reason}.');
  else node.paused = paused;
  const pilotList = Array.isArray(value.pilotClientIds) ? value.pilotClientIds : [];
  if (node.enabled === true && node.mode === 'auto' && !pilotList.length) {
    fail(`${path}.mode`, `${path} runs in auto only for listed pilot clients. Add pilotClientIds first, or keep it in shadow.`);
  }
}
// --- end lifecycle

/**
 * A pilot lookup from a sales module, built from ONE read of the sales store: id => true when a card
 * has that id. Null when the module has no index, or the store holds no client (a damaged store reads
 * as empty, so every id would look unknown), or when the index call throws: no check runs then. Null
 * without reading the store when `pilots` is given and empty (nothing to check). Build it once per
 * request, not per id.
 */
export function salesClientLookup(sales, { pilots = null } = {}) {
  if (Array.isArray(pilots) && pilots.length === 0) return null;
  if (typeof sales?.getSalesClientsWithIndex !== 'function') return null;
  try {
    const { byId } = sales.getSalesClientsWithIndex();
    if (!(byId instanceof Map) || byId.size === 0) return null;
    return (id) => byId.has(String(id));
  } catch {
    return null;
  }
}

/** Pilot entries that name no sales client. Empty without a lookup; a lookup that throws counts the id as known. */
export function unknownPilotIds(pilots, knownClient) {
  if (typeof knownClient !== 'function' || !Array.isArray(pilots)) return [];
  return pilots.filter((id) => {
    try {
      return !knownClient(id);
    } catch {
      return false;
    }
  });
}

/**
 * Merges `patch` into `current` (or the defaults) and validates the whole result.
 * Returns { ok, errors: [{path, message}], value }.
 *
 * knownClient(id) is optional. With it, a pilotClientIds entry that is new in this write and names no
 * sales client is refused (code 'pilot-unknown'); entries already stored stay allowed.
 */
export function validateAutomationSettings(patch, { current = null, by = '', now = new Date(), knownClient = null } = {}) {
  const errors = [];
  const fail = (path, message) => errors.push({ path, message });
  const base = current ? deepMerge(defaultAutomationSettings(), current) : defaultAutomationSettings();
  if (!isPlainObject(patch)) {
    return { ok: false, errors: [{ path: '', message: 'Settings must be a JSON object.' }], value: base };
  }
  const input = clone(patch);
  delete input.audit;
  delete input.version;

  if (Object.prototype.hasOwnProperty.call(input, 'releases')) {
    if (stableJson(input.releases) !== stableJson(base.releases)) {
      fail('releases', 'Release passes are recorded by the pre-release suite, not by a settings edit.');
    }
    delete input.releases;
  }

  // Unknown keys in the patch are typos; keys a later batch already stored are kept.
  const known = knownPaths();
  const existing = new Set(leafPaths(base));
  for (const path of leafPaths(input)) {
    if (known.has(path) || existing.has(path)) continue;
    if (/^emails\.[^.]+\.paused$/.test(path) || /^publish\.(staging|production)\.paused$/.test(path)) continue;
    // release suite: a guard or a person may pause any spine switch
    if (SPINE_SWITCHES.some((id) => path === `${id}.paused`)) continue;
    fail(path, 'Unknown setting.');
  }

  const value = deepMerge(base, input);
  value.version = AUTOMATION_SETTINGS_VERSION;

  // One entry per listed mailbox: a partial map keeps the other mailboxes' values, a removed
  // mailbox's entries go with it, a new mailbox starts off. Entries the patch sends itself are
  // validated as sent.
  alignMailboxMaps(value, isPlainObject(input.inbox) ? input.inbox : {});

  // Modes: shadow or auto (approve and manual are old names for shadow).
  for (const kind of EMAIL_KIND_IDS) {
    const node = value.emails?.[kind];
    if (!isPlainObject(node)) {
      fail(`emails.${kind}`, 'Missing email kind settings.');
      continue;
    }
    if (typeof node.enabled !== 'boolean') fail(`emails.${kind}.enabled`, 'Must be true or false.');
    const mode = normalizeAutomationMode(node.mode);
    if (!mode) fail(`emails.${kind}.mode`, 'Must be shadow or auto.');
    else node.mode = mode;
    const paused = normalizePaused(node.paused, { by, now });
    if (paused === undefined) fail(`emails.${kind}.paused`, 'Must be null or {reason}.');
    else node.paused = paused;
  }
  for (const target of ['staging', 'production']) {
    const node = value.publish?.[target];
    if (!isPlainObject(node)) {
      fail(`publish.${target}`, 'Missing publish settings.');
      continue;
    }
    const mode = normalizeAutomationMode(node.mode);
    if (!mode) fail(`publish.${target}.mode`, 'Must be shadow or auto.');
    else node.mode = mode;
    const paused = normalizePaused(node.paused, { by, now });
    if (paused === undefined) fail(`publish.${target}.paused`, 'Must be null or {reason}.');
    else node.paused = paused;
  }
  // seo
  for (const name of ['jobGating', 'dfsLedger', 'recordPull', 'blogQueue']) {
    const node = value.seo?.[name];
    if (!isPlainObject(node)) continue;
    const paused = normalizePaused(node.paused, { by, now });
    if (paused === undefined) fail(`seo.${name}.paused`, 'Must be null or {reason}.');
    else node.paused = paused;
  }
  // gate: shadow (old names approve and manual) or a refused auto; a pause needs a reason.
  if (isPlainObject(value.gate)) {
    const gateMode = normalizeAutomationMode(value.gate.mode);
    if (gateMode) value.gate.mode = gateMode;
    const gatePaused = normalizePaused(value.gate.paused, { by, now });
    if (gatePaused === undefined) fail('gate.paused', 'Must be null or {reason}.');
    else value.gate.paused = gatePaused;
  }
  // --- signing
  if (isPlainObject(value.signing)) {
    const mode = normalizeAutomationMode(value.signing.mode);
    if (mode) value.signing.mode = mode;
    const paused = normalizePaused(value.signing.paused, { by, now });
    if (paused === undefined) fail('signing.paused', 'Must be null or {reason}.');
    else value.signing.paused = paused;
    const pilotList = Array.isArray(value.pilotClientIds) ? value.pilotClientIds : [];
    if (value.signing.enabled === true && value.signing.mode === 'auto' && !pilotList.length) {
      fail('signing.mode', 'signing runs in auto only for listed pilot clients. Add pilotClientIds first, or keep it in shadow.');
    }
  } else {
    fail('signing', 'Missing signing settings.');
  }
  // --- end signing
  // --- lifecycle
  validatePilotSwitch(value, 'lifecycle.planChange', { fail, by, now });
  validatePilotSwitch(value, 'lifecycle.cancellation', { fail, by, now });
  // --- end lifecycle
  // --- booking
  validatePilotSwitch(value, 'booking.selfLink', { fail, by, now });
  // --- end booking
  validatePilotSwitch(value, 'delivery.autoContinue', { fail, by, now });
  // --- iteration
  validatePilotSwitch(value, 'iteration.projectDocument', { fail, by, now });
  validatePilotSwitch(value, 'iteration.processing', { fail, by, now });
  validatePilotSwitch(value, 'iteration.cursorPrompt', { fail, by, now });
  // --- end iteration
  // --- intake: 'auto' reaches pilot clients only, so it needs a pilot list; a pause needs a reason.
  for (const name of ['tierSteps', 'transcriptKeywords']) {
    const node = value.intake?.[name];
    if (!isPlainObject(node)) continue;
    const mode = normalizeAutomationMode(node.mode);
    if (mode) node.mode = mode;
    const paused = normalizePaused(node.paused, { by, now });
    if (paused === undefined) fail(`intake.${name}.paused`, 'Must be null or {reason}.');
    else node.paused = paused;
    if (node.enabled === true && node.mode === 'auto' && !(Array.isArray(value.pilotClientIds) && value.pilotClientIds.length)) {
      fail(`intake.${name}.mode`, `intake.${name} runs in auto only for listed pilot clients. Add pilotClientIds first, or keep it in shadow.`);
    }
  }
  // --- end intake
  // --- cms fleet monitor
  for (const name of ['monitor', 'wakePing', 'health']) {
    const node = value.cmsFleet?.[name];
    if (!isPlainObject(node)) continue;
    const paused = normalizePaused(node.paused, { by, now });
    if (paused === undefined) fail(`cmsFleet.${name}.paused`, 'Must be null or {reason}.');
    else node.paused = paused;
  }
  // --- end cms fleet monitor
  // --- cms fleet rollout
  if (isPlainObject(value.cmsFleetRollout)) {
    const mode = normalizeAutomationMode(value.cmsFleetRollout.mode);
    if (mode) value.cmsFleetRollout.mode = mode;
    const paused = normalizePaused(value.cmsFleetRollout.paused, { by, now });
    if (paused === undefined) fail('cmsFleetRollout.paused', 'Must be null or {reason}.');
    else value.cmsFleetRollout.paused = paused;
  }
  // --- end cms fleet rollout
  // --- site rekey
  if (isPlainObject(value.siteRekey)) {
    const paused = normalizePaused(value.siteRekey.paused, { by, now });
    if (paused === undefined) fail('siteRekey.paused', 'Must be null or {reason}.');
    else value.siteRekey.paused = paused;
  }
  // --- end site rekey
  // --- change requests
  if (isPlainObject(value.changeRequests)) {
    const mode = normalizeAutomationMode(value.changeRequests.mode);
    if (mode) value.changeRequests.mode = mode;
    const paused = normalizePaused(value.changeRequests.paused, { by, now });
    if (paused === undefined) fail('changeRequests.paused', 'Must be null or {reason}.');
    else value.changeRequests.paused = paused;
  }
  // --- end change requests
  // --- cancel export
  if (isPlainObject(value.clientExport)) {
    const mode = normalizeAutomationMode(value.clientExport.mode);
    if (mode) value.clientExport.mode = mode;
    const paused = normalizePaused(value.clientExport.paused, { by, now });
    if (paused === undefined) fail('clientExport.paused', 'Must be null or {reason}.');
    else value.clientExport.paused = paused;
  }
  // --- end cancel export
  // --- dev reports and purge
  for (const key of ['devReport', 'purgeJobs']) {
    if (!isPlainObject(value[key])) continue;
    const mode = normalizeAutomationMode(value[key].mode);
    if (mode) value[key].mode = mode;
    const paused = normalizePaused(value[key].paused, { by, now });
    if (paused === undefined) fail(key + '.paused', 'Must be null or {reason}.');
    else value[key].paused = paused;
  }
  // --- end dev reports and purge
  // --- client approval
  if (isPlainObject(value.clientApproval)) {
    const mode = normalizeAutomationMode(value.clientApproval.mode);
    if (mode) value.clientApproval.mode = mode;
    const paused = normalizePaused(value.clientApproval.paused, { by, now });
    if (paused === undefined) fail('clientApproval.paused', 'Must be null or {reason}.');
    else value.clientApproval.paused = paused;
  }
  // --- end client approval
  // --- link network
  if (isPlainObject(value.seo?.linkNetwork)) {
    const mode = normalizeAutomationMode(value.seo.linkNetwork.mode);
    if (mode) value.seo.linkNetwork.mode = mode;
    const paused = normalizePaused(value.seo.linkNetwork.paused, { by, now });
    if (paused === undefined) fail('seo.linkNetwork.paused', 'Must be null or {reason}.');
    else value.seo.linkNetwork.paused = paused;
  }
  // --- end link network
  // --- live audit, health digest and the staff previews
  for (const name of ['liveAudit', 'healthDigest', 'reportBuilder', 'aiVisibility', 'localePlans', 'napAudit', 'pageSpeed']) {
    const node = value.seo?.[name];
    if (!isPlainObject(node)) continue;
    const mode = normalizeAutomationMode(node.mode);
    if (mode) node.mode = mode;
    const paused = normalizePaused(node.paused, { by, now });
    if (paused === undefined) fail(`seo.${name}.paused`, 'Must be null or {reason}.');
    else node.paused = paused;
  }
  // --- end live audit, health digest and the staff previews
  // --- search index ping: shadow or live, so the shared mode names do not apply
  if (isPlainObject(value.seo?.indexNow)) {
    const paused = normalizePaused(value.seo.indexNow.paused, { by, now });
    if (paused === undefined) fail('seo.indexNow.paused', 'Must be null or {reason}.');
    else value.seo.indexNow.paused = paused;
  }
  // --- end search index ping
  // --- legal clauses
  if (isPlainObject(value.legalClauses)) {
    const paused = normalizePaused(value.legalClauses.paused, { by, now });
    if (paused === undefined) fail('legalClauses.paused', 'Must be null or {reason}.');
    else value.legalClauses.paused = paused;
  }
  // --- end legal clauses
  // --- regulated reviews
  for (const key of ['claimsCheck', 'googleReviews']) {
    if (!isPlainObject(value[key])) continue;
    const paused = normalizePaused(value[key].paused, { by, now });
    if (paused === undefined) fail(key + '.paused', 'Must be null or {reason}.');
    else value[key].paused = paused;
  }
  // --- end regulated reviews
  // --- one-time purchase
  if (isPlainObject(value.oneTimePurchase)) {
    const paused = normalizePaused(value.oneTimePurchase.paused, { by, now });
    if (paused === undefined) fail('oneTimePurchase.paused', 'Must be null or {reason}.');
    else value.oneTimePurchase.paused = paused;
  }
  // --- end one-time purchase
  // --- visit statistics retention
  if (isPlainObject(value.retention?.analyticsTraffic)) {
    const paused = normalizePaused(value.retention.analyticsTraffic.paused, { by, now });
    if (paused === undefined) fail('retention.analyticsTraffic.paused', 'Must be null or {reason}.');
    else value.retention.analyticsTraffic.paused = paused;
  }
  // --- end visit statistics retention
  // --- legal texts need visit statistics retention
  if (value.legal?.catalogTexts?.enabled === true && base.legal?.catalogTexts?.enabled !== true) {
    const traffic = value.retention?.analyticsTraffic;
    const retentionOn = traffic?.enabled === true && traffic?.mode === 'auto' && traffic?.paused === null;
    if (!retentionOn) {
      fail('legal.catalogTexts.enabled', 'The legal texts say that visit statistics are deleted after 26 months, so legal.catalogTexts can be switched on only while retention.analyticsTraffic is enabled in auto and not paused. Each client CMS must also run its own deletion rule; the hub cannot check that, so confirm it before switching on.');
    }
  }
  // --- end legal texts need visit statistics retention
  const tiers = value.publish?.staging?.tiers;
  if (!Array.isArray(tiers) || tiers.some((tier) => !TIER_IDS.includes(tier))) {
    fail('publish.staging.tiers', `Must list tier ids (${TIER_IDS.join(', ')}).`);
  }
  // --- publish request
  for (const path of ['publish.request', 'payments.live']) {
    const node = getPath(value, path);
    if (!isPlainObject(node)) {
      fail(path, `Missing ${path} settings.`);
      continue;
    }
    if (typeof node.enabled !== 'boolean') fail(`${path}.enabled`, 'Must be true or false.');
    const mode = normalizeAutomationMode(node.mode);
    if (!mode) fail(`${path}.mode`, 'Must be shadow or auto.');
    else node.mode = mode;
    const paused = normalizePaused(node.paused, { by, now });
    if (paused === undefined) fail(`${path}.paused`, 'Must be null or {reason}.');
    else node.paused = paused;
  }
  // --- end publish request

  for (const [path, allowed] of Object.entries(ENUMS)) {
    if (!allowed.includes(getPath(value, path))) fail(path, `Must be one of: ${allowed.join(', ')}.`);
  }
  for (const [path, [min, max]] of Object.entries(RANGES)) {
    const number = getPath(value, path);
    if (typeof number !== 'number' || !Number.isFinite(number) || number < min || number > max) {
      fail(path, `Must be a number from ${min} to ${max}.`);
    }
  }
  // An øre is one hundredth of a krone, so the one-time minimum can use two decimals and no more.
  const minExMva = getPath(value, 'pricing.oneTimeMinExMva');
  if (typeof minExMva === 'number' && Number.isFinite(minExMva) && !atMostTwoDecimals(minExMva)) {
    fail('pricing.oneTimeMinExMva', 'At most 2 decimals.');
  }
  for (const path of BOOLEANS) {
    if (typeof getPath(value, path) !== 'boolean') fail(path, 'Must be true or false.');
  }

  const cadence = value.emails?.nurture?.cadenceDays;
  if (
    !Array.isArray(cadence)
    || cadence.length < 1
    || cadence.length > 6
    || cadence.some((day, index) => !Number.isInteger(day) || day < 1 || day > 1095 || (index > 0 && day <= cadence[index - 1]))
  ) {
    fail('emails.nurture.cadenceDays', 'Must be 1-6 rising whole days from 1 to 1095.');
  }

  // Pilots.
  const pilots = value.pilotClientIds;
  if (
    !Array.isArray(pilots)
    || pilots.length > 100
    || pilots.some((id) => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(id))
    || new Set(pilots).size !== pilots.length
  ) {
    fail('pilotClientIds', 'Must be up to 100 distinct client ids.');
  } else if (typeof knownClient === 'function') {
    const stored = new Set(Array.isArray(base.pilotClientIds) ? base.pilotClientIds : []);
    const unknown = unknownPilotIds(pilots.filter((id) => !stored.has(id)), knownClient);
    if (unknown.length) {
      errors.push({
        path: 'pilotClientIds',
        code: 'pilot-unknown',
        entries: unknown,
        message: `Unknown pilot id${unknown.length === 1 ? '' : 's'}: ${unknown.join(', ')}. Pilot ids must be the sales card id.`,
      });
    }
  }

  // Inbox and senders.
  const inbox = value.inbox || {};
  const mailboxes = Array.isArray(inbox.mailboxes) ? inbox.mailboxes.map((entry) => String(entry || '').trim().toLowerCase()) : null;
  if (!mailboxes || !mailboxes.length || new Set(mailboxes).size !== mailboxes.length) {
    fail('inbox.mailboxes', 'Must list at least one mailbox, without duplicates.');
  } else {
    for (const mailbox of mailboxes) {
      if (!INBOX_MAILBOX_ALLOWLIST.includes(mailbox)) {
        fail('inbox.mailboxes', `${mailbox} is not an allowed mailbox (${INBOX_MAILBOX_ALLOWLIST.join(', ')}).`);
      }
    }
    inbox.mailboxes = mailboxes;
  }
  for (const mapKey of ['autoActions', 'autoReply']) {
    const map = inbox[mapKey];
    if (!isPlainObject(map)) {
      fail(`inbox.${mapKey}`, 'Must map mailboxes to true or false.');
      continue;
    }
    for (const [mailbox, flag] of Object.entries(map)) {
      if (!(mailboxes || []).includes(mailbox)) fail(`inbox.${mapKey}`, `${mailbox} is not in inbox.mailboxes.`);
      if (typeof flag !== 'boolean') fail(`inbox.${mapKey}`, `${mailbox} must be true or false.`);
      // The mailbox policy decides: damian@ files mail only, so it never replies and never writes the calendar.
      const policy = mailboxPolicy(mailbox);
      if (policy && flag === true && mapKey === 'autoReply' && !policy.autoReplyAllowed) fail(`inbox.${mapKey}`, `${mailbox} may not reply (classify and file only).`);
    }
  }
  if (!Array.isArray(inbox.internalDomains) || inbox.internalDomains.some((domain) => !DOMAIN_RE.test(String(domain)))) {
    fail('inbox.internalDomains', 'Must list domain names.');
  }
  if (!Array.isArray(inbox.internalSenders) || inbox.internalSenders.some((email) => !EMAIL_RE.test(String(email)))) {
    fail('inbox.internalSenders', 'Must list email addresses.');
  }
  const service = value.sender?.service || {};
  if (typeof service.accountKey !== 'string' || !/^[a-z0-9._:-]{1,64}$/i.test(service.accountKey)) {
    fail('sender.service.accountKey', 'Must be an account key.');
  }
  const replyTo = String(service.replyTo || '').trim().toLowerCase();
  if (!(mailboxes || []).includes(replyTo)) fail('sender.service.replyTo', 'Must be one of inbox.mailboxes.');
  else service.replyTo = replyTo;

  const hostId = value.development?.defaultHostId;
  if (typeof hostId !== 'string' || !/^[A-Za-z0-9_-]{0,64}$/.test(hostId)) {
    fail('development.defaultHostId', 'Must be empty or a Maker host id.');
  }
  // delivery loop: 'auto' acts only for pilot clients, so it needs a pilot list.
  const loop = value.delivery?.loop;
  if (isPlainObject(loop)) {
    const paused = normalizePaused(loop.paused, { by, now });
    if (paused === undefined) fail('delivery.loop.paused', 'Must be null or {reason}.');
    else loop.paused = paused;
    if (loop.enabled === true && loop.mode === 'auto' && !(Array.isArray(value.pilotClientIds) && value.pilotClientIds.length)) {
      fail('delivery.loop.mode', 'delivery.loop can run in auto only with at least one client in pilotClientIds. Keep it in shadow.');
    }
  }
  if (!EMAIL_RE.test(String(value.alerts?.to || ''))) fail('alerts.to', 'Must be an email address.');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(value.alerts?.digestAt || ''))) fail('alerts.digestAt', 'Must be HH:MM.');

  // brief: auto serves briefs to the Maker, which only pilot clients may get; refuse it without pilots.
  if (value.brief?.enabled === true && value.brief?.mode === 'auto' && Array.isArray(pilots) && !pilots.length) {
    fail('brief.mode', 'brief can run in auto only for pilot clients: list them in pilotClientIds first, or keep it in shadow.');
  }
  // release suite: the retention purge deletes data, so its auto also waits for a pilot list; a
  // pause on brief or privacy.purge needs a reason like every other pause.
  if (value.privacy?.purge?.enabled === true && value.privacy?.purge?.mode === 'auto' && Array.isArray(pilots) && !pilots.length) {
    fail('privacy.purge.mode', 'privacy.purge can run in auto only with at least one client in pilotClientIds. Keep it in shadow.');
  }
  for (const id of ['brief', 'privacy.purge']) {
    const node = getPath(value, id);
    if (!isPlainObject(node) || !Object.prototype.hasOwnProperty.call(node, 'paused')) continue;
    const paused = normalizePaused(node.paused, { by, now });
    if (paused === undefined) fail(`${id}.paused`, 'Must be null or {reason}.');
    else node.paused = paused;
  }
  // end release suite

  // No owner approval queue: a gated switch reaches auto only after the pre-release suite passed.
  for (const switchId of unreleasedAutoSwitches(value)) {
    fail(switchId, `${switchId} cannot run in auto before the pre-release suite has passed for it. Keep it in shadow.`);
  }

  return { ok: errors.length === 0, errors, value };
}

// ---------------------------------------------------------------- store

let cache = { at: 0, path: '', value: null };

function settingsPath(dataDir) {
  return join(dataDir || getPersistentDataDir(), AUTOMATION_SETTINGS_FILE);
}

export function invalidateAutomationSettingsCache() {
  cache = { at: 0, path: '', value: null };
}

function readStoredFile(file) {
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** The stored file merged over the defaults, plus its audit list. Unknown stored keys are kept. */
export function readAutomationSettingsFile({ dataDir } = {}) {
  const stored = readStoredFile(settingsPath(dataDir));
  const audit = Array.isArray(stored?.audit) ? stored.audit.slice(-AUTOMATION_AUDIT_MAX) : [];
  const body = stored ? { ...stored } : {};
  delete body.audit;
  const settings = alignMailboxMaps(deepMerge(defaultAutomationSettings(), body));
  settings.version = AUTOMATION_SETTINGS_VERSION;
  return { settings, audit, stored: Boolean(stored) };
}

/** Settings with a 10 s cache. */
export function getAutomationSettings({ dataDir, nowMs = Date.now(), fresh = false } = {}) {
  const file = settingsPath(dataDir);
  if (!fresh && cache.value && cache.path === file && nowMs - cache.at < AUTOMATION_CACHE_MS) return cache.value;
  const { settings } = readAutomationSettingsFile({ dataDir });
  cache = { at: nowMs, path: file, value: settings };
  return settings;
}

function diffSettings(before, after) {
  const changes = [];
  const paths = new Set([...leafPaths(before), ...leafPaths(after)]);
  for (const path of [...paths].sort()) {
    const from = getPath(before, path);
    const to = getPath(after, path);
    if (stableJson(from) !== stableJson(to)) changes.push({ path, from: clone(from) ?? null, to: clone(to) ?? null });
  }
  return changes;
}

function writeSettings({ dataDir, settings, audit }) {
  writeDataJson(settingsPath(dataDir), { ...settings, audit: audit.slice(-AUTOMATION_AUDIT_MAX) });
  invalidateAutomationSettingsCache();
}

/**
 * Validates and stores a (partial) settings patch. Writes only when something changed and adds one
 * audit entry {at, by, source, reason, changes}. Returns { ok, errors?, settings, changes }.
 */
export function saveAutomationSettings(patch, { dataDir, by = '', reason = '', source = 'superadmin', now = new Date(), knownClient = null } = {}) {
  const { settings: current, audit } = readAutomationSettingsFile({ dataDir });
  const result = validateAutomationSettings(patch, { current, by, now, knownClient });
  if (!result.ok) return { ok: false, errors: result.errors, settings: current, changes: [] };
  const changes = diffSettings(current, result.value);
  if (!changes.length) return { ok: true, settings: current, changes };
  audit.push({ at: now.toISOString(), by: String(by || '').slice(0, 120), source, reason: String(reason || '').slice(0, 300), changes });
  writeSettings({ dataDir, settings: result.value, audit });
  return { ok: true, settings: result.value, changes };
}

function writeSystemChange({ dataDir, now, by, source, reason, mutate }) {
  const { settings: current, audit } = readAutomationSettingsFile({ dataDir });
  const next = clone(current);
  mutate(next);
  const changes = diffSettings(current, next);
  if (!changes.length) return { ok: true, settings: current, changes };
  audit.push({ at: now.toISOString(), by, source, reason, changes });
  writeSettings({ dataDir, settings: next, audit });
  return { ok: true, settings: next, changes };
}

/** Runtime guard: pause a switch (email kind or publish target) and record why. */
export function pauseAutomationSwitch(switchPath, { reason, by = 'guard', dataDir, now = new Date() } = {}) {
  if (!PAUSABLE_SWITCHES.includes(switchPath)) return { ok: false, error: `Not a pausable switch: ${switchPath}` };
  const text = String(reason || '').trim().slice(0, 300);
  if (!text) return { ok: false, error: 'A pause needs a reason.' };
  return writeSystemChange({
    dataDir, now, by, source: 'guard', reason: text,
    mutate: (next) => setPath(next, `${switchPath}.paused`, { at: now.toISOString(), reason: text, by }),
  });
}

export function resumeAutomationSwitch(switchPath, { by = '', reason = '', dataDir, now = new Date() } = {}) {
  if (!PAUSABLE_SWITCHES.includes(switchPath)) return { ok: false, error: `Not a pausable switch: ${switchPath}` };
  return writeSystemChange({
    dataDir, now, by, source: 'resume', reason,
    mutate: (next) => setPath(next, `${switchPath}.paused`, null),
  });
}

/**
 * The pre-release suite (golden, safe-mode outbox snapshots, canary) records a pass for a gated
 * switch. With promotion.auto on, the switch is promoted to auto in the same write.
 */
export function recordReleasePass(switchId, { suite = '', evidence = '', by = 'release-suite', dataDir, now = new Date() } = {}) {
  if (!RELEASE_GATED_SWITCHES.includes(switchId)) return { ok: false, error: `Not a release-gated switch: ${switchId}` };
  const suiteName = String(suite || '').trim().slice(0, 120);
  if (!suiteName) return { ok: false, error: 'A release pass names the suite that passed.' };
  if (switchId === 'seo.jobGating' && !String(evidence || '').trim()) {
    return { ok: false, error: 'seo.jobGating needs evidence naming the reviewed output of scripts/seo-gating-diff.mjs.' };
  }
  let promotion = 'off';
  const result = writeSystemChange({
    dataDir, now, by, source: 'release', reason: `pre-release suite passed: ${suiteName}`,
    mutate: (next) => {
      next.releases = { ...(next.releases || {}) };
      next.releases[switchId] = { passedAt: now.toISOString(), suite: suiteName, evidence: String(evidence || '').slice(0, 500), by };
      if (next.promotion?.auto !== true) return;
      // release suite: promote only to settings that validate (a pilot-only switch without pilots,
      // or a mode the switch does not offer yet, keeps its mode and only records the pass).
      const candidate = clone(next);
      promoteReleased(candidate, switchId);
      const pilots = Array.isArray(next.pilotClientIds) ? next.pilotClientIds : [];
      if ((PILOT_ONLY_SWITCHES.includes(switchId) && !pilots.length) || !validateAutomationSettings({}, { current: candidate, by, now }).ok) {
        promotion = 'refused';
        return;
      }
      promoteReleased(next, switchId);
      promotion = 'promoted';
    },
  });
  return { ...result, promotion };
}

function promoteReleased(next, switchId) {
  if (switchId === 'emails.preWorkshop.gate') {
    next.emails.preWorkshop.lines = 'gate';
    next.emails.preWorkshop.mode = 'auto';
  } else if (switchId === 'development.autoQueue') {
    next.development.autoQueue = true;
  } else {
    const node = getPath(next, switchId);
    if (isPlainObject(node)) node.mode = 'auto';
  }
}

// ---------------------------------------------------------------- effective state

function envOverrideFor(path, env) {
  return ENV_OVERRIDES.find((entry) => entry.path === path && entry.applies(env?.[entry.env])) || null;
}

/** off | shadow | paused | auto for one switch node, after env overrides. */
export function effectiveSwitchMode(switchPath, { settings, env = process.env } = {}) {
  const resolved = settings || getAutomationSettings();
  const override = envOverrideFor(switchPath, env);
  const node = { ...(getPath(resolved, switchPath) || {}), ...(override?.effect || {}) };
  if (node.enabled === false) return 'off';
  if (node.paused) return 'paused';
  return normalizeAutomationMode(node.mode) || 'shadow';
}

export function effectiveEmailMode(kind, options = {}) {
  return effectiveSwitchMode(`emails.${kind}`, options);
}

/**
 * How automation treats one client. Test clients take part only when listed as pilots. With a
 * non-empty pilot list, everyone else runs in shadow (computed, nothing sent or queued).
 */
export function automationScopeForClient(client, { settings } = {}) {
  const resolved = settings || getAutomationSettings();
  const id = String(client?.id || '');
  const pilots = Array.isArray(resolved.pilotClientIds) ? resolved.pilotClientIds : [];
  const pilot = Boolean(id) && pilots.includes(id);
  if (client?.isTest === true && !pilot) return { included: false, live: false, pilot, reason: 'test-client-not-pilot' };
  if (pilots.length && !pilot) return { included: true, live: false, pilot, reason: 'not-a-pilot' };
  return { included: true, live: true, pilot, reason: '' };
}

/** Effective mode of an automation switch for one client (legacy kinds ignore the pilot list). */
export function effectiveModeForClient(switchPath, client, options = {}) {
  const settings = options.settings || getAutomationSettings();
  const mode = effectiveSwitchMode(switchPath, { ...options, settings });
  if (mode !== 'auto') return mode;
  const scope = automationScopeForClient(client, { settings });
  if (!scope.included) return 'off';
  const kind = switchPath.startsWith('emails.') ? EMAIL_KINDS.find((entry) => `emails.${entry.id}` === switchPath) : null;
  if (kind?.legacy) return mode;
  return scope.live ? 'auto' : 'shadow';
}

// --- legal texts need visit statistics retention
const LEGAL_RETENTION_WARNING = 'The legal texts are on and say that visit statistics are deleted after 26 months, but retention.analyticsTraffic is not running in auto. Switch the deletion back on, or switch legal.catalogTexts off.';

/**
 * Warnings for a saved settings object: the legal texts need visit-statistics deletion, and (with a
 * knownClient lookup) stored pilot ids that name no sales client keep every pilot switch in shadow.
 */
export function automationSettingsWarnings(settings, { knownClient = null } = {}) {
  const warnings = [];
  if (settings?.legal?.catalogTexts?.enabled === true) {
    const traffic = settings.retention?.analyticsTraffic;
    const running = traffic?.enabled === true && traffic?.mode === 'auto' && !traffic?.paused;
    if (!running) warnings.push({ path: 'legal.catalogTexts.enabled', message: LEGAL_RETENTION_WARNING });
  }
  const unknown = unknownPilotIds(settings?.pilotClientIds, knownClient);
  if (unknown.length) {
    warnings.push({
      path: 'pilotClientIds',
      code: 'pilot-unknown',
      count: unknown.length,
      entries: unknown,
      message: `${unknown.length} pilot id${unknown.length === 1 ? ' names' : 's name'} no sales client (${unknown.join(', ')}), so no pilot switch runs in auto for ${unknown.length === 1 ? 'it' : 'them'}. Pilot ids must be the sales card id.`,
    });
  }
  return warnings;
}
// --- end legal texts need visit statistics retention

/** Superadmin view: settings, defaults, effective modes, env overrides and the audit list. */
export function automationSettingsView({ dataDir, env = process.env, knownClient = null } = {}) {
  const { settings, audit, stored } = readAutomationSettingsFile({ dataDir });
  const effective = { emails: {}, publish: {}, development: { autoQueue: settings.development.autoQueue === true } };
  for (const kind of EMAIL_KIND_IDS) {
    const override = envOverrideFor(`emails.${kind}`, env);
    effective.emails[kind] = {
      mode: effectiveSwitchMode(`emails.${kind}`, { settings, env }),
      ...(override ? { overriddenBy: 'env', env: override.env } : {}),
    };
  }
  for (const target of ['staging', 'production']) {
    effective.publish[target] = { mode: effectiveSwitchMode(`publish.${target}`, { settings, env }) };
  }
  const warnings = automationSettingsWarnings(settings, { knownClient });
  return {
    settings,
    stored,
    defaults: defaultAutomationSettings(),
    effective,
    envOverrides: ENV_OVERRIDES.filter((entry) => entry.applies(env?.[entry.env])).map((entry) => ({ path: entry.path, env: entry.env, overriddenBy: 'env' })),
    releaseGated: [...RELEASE_GATED_SWITCHES],
    pausable: [...PAUSABLE_SWITCHES],
    mailboxAllowlist: [...INBOX_MAILBOX_ALLOWLIST],
    audit,
    ...(warnings.length ? { warnings } : {}),
  };
}
