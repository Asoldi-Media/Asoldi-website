// Shared delivery vocabulary: service ids, tier service matrix, job kinds, blocking and
// warning codes, delivery stages, gate line ids, email kinds, automation modes and settings keys.
//
// The hub and the Maker import this one file (the Maker through its vendored lib/suite copy),
// so the two sides can never drift. It is pure: no imports, no I/O.
//
// APPEND-ONLY. Never rename or remove an id; stored data, other repos and contracts refer to
// them. Add new ids at the end of a list and bump VOCAB_VERSION.
//
// Owner decisions applied here (2026-10-23):
// - Blog on every tier: `blog` is part of every tier, and `site` implies `blog` for custom plans.
//   Auto-written posts (CMS feature `blog.autoPosts`; older name `blog.localPosts`) belong to the
//   `seo` service (tier 2+).
// - The backlink network is a service of its own (`backlinks`), on by default for tier 2+.
// - Cancellation stops hub services. There is no standalone mode: no id in this file
//   may describe one, and `thirdpartyhost` never means a CMS that runs without the hub.
// - No owner approval queues: automation modes are `shadow` (internal pre-release stage:
//   computed and recorded, never sent) and `auto` (runs, with runtime guards that pause a kind).
// - Soft budgets never block. Only a runaway (more than 5x expected) or a detected loop stops work.

// 1: batch 0 (delivery vocabulary). 2: tier service matrix, site plan contract, Maker events (service vocabulary, site plan, Maker events).
// 3: automatic posts named blog.autoPosts, blog.localPosts read as an alias (feature tree).
// 4: no id added, renamed or removed; the comments were reworded.
// 5: settings keys for the legal texts switch and the SEO job gating, DataForSEO ledger and record pull switches.
// 6: settings keys for the delivery loop, gate, brief, privacy, media and signing switches; brief and signing are release-gated.
// 7: settings keys for the visit statistics retention, plan change, cancellation, booking link, intake steps, transcript keywords,
// CMS fleet monitor and wake ping, and site rekey switches.
// 8: settings keys for the change request and iteration (project document, processing, Cursor prompt) switches.
// 9: settings keys for the developer board view, developer report, client purge and legal clause switches.
// 10: settings keys for the client approval, fleet rollout, e-mail health and admin, one-time purchase, change quote and inbox contract accept switches.
// 11: settings keys for the publish request and payments-live switches.
// 12: settings keys for the automatic continue switch (delivery.autoContinue); it is release-gated.
// 13: settings keys for the automatic blog queue switch.
export const VOCAB_VERSION = 13;

function freezeList(list) {
  return Object.freeze(list.map((item) => (item && typeof item === 'object' ? Object.freeze({ ...item }) : item)));
}

// ---------------------------------------------------------------- services

export const SERVICE_CATALOG = freezeList([
  { id: 'site', legacyFlags: ['users'], sellable: true },
  { id: 'changes', legacyFlags: [], sellable: true },
  { id: 'seo', legacyFlags: ['analytics'], sellable: true },
  { id: 'social', legacyFlags: ['socialSync'], sellable: true },
  { id: 'email', legacyFlags: ['emailMarketing'], sellable: true },
  { id: 'blog', legacyFlags: ['blog'], sellable: true },
  { id: 'ecom', legacyFlags: ['ecommerce', 'general'], sellable: true },
  { id: 'dashboard', legacyFlags: ['analytics'], sellable: true },
  { id: 'multilingual', legacyFlags: [], sellable: true },
  { id: 'unlimited', legacyFlags: [], sellable: true },
  { id: 'catalog', legacyFlags: ['ecommerce'], sellable: false },
  { id: 'booking', legacyFlags: [], sellable: false },
  { id: 'backlinks', legacyFlags: [], sellable: true },
]);

export const SERVICE_IDS = Object.freeze(SERVICE_CATALOG.map((service) => service.id));

export const SERVICE_ALIASES = Object.freeze({
  shop: 'ecom',
  ecommerce: 'ecom',
  nettbutikk: 'ecom',
  katalog: 'catalog',
  timebestilling: 'booking',
  epost: 'email',
  'e-post': 'email',
  blogg: 'blog',
  backlink: 'backlinks',
  linknetwork: 'backlinks',
  lenkenettverk: 'backlinks',
});

// A service listed on the left always brings the services on the right.
export const IMPLIED_SERVICES = Object.freeze({
  site: Object.freeze(['blog']),
});

// One-time add-ons. `thirdpartyhost` is SEO and change work for a site hosted elsewhere;
// it never turns on a standalone CMS mode.
export const ONE_TIME_ADDON_CATALOG = freezeList([
  { id: 'pos' },
  { id: 'thirdpartyhost' },
]);

export const ONE_TIME_ADDON_IDS = Object.freeze(ONE_TIME_ADDON_CATALOG.map((addon) => addon.id));

export const TIER_IDS = Object.freeze(['tier-1-standard', 'tier-2-seo', 'tier-3-ecommerce', 'custom']);

export const TIER_SERVICES = Object.freeze({
  'tier-1-standard': Object.freeze(['site', 'changes', 'blog']),
  'tier-2-seo': Object.freeze(['site', 'changes', 'blog', 'seo', 'social', 'email', 'backlinks']),
  'tier-3-ecommerce': Object.freeze([
    'site', 'changes', 'blog', 'seo', 'social', 'email', 'backlinks', 'ecom', 'dashboard', 'multilingual',
  ]),
  custom: Object.freeze([]),
});

export const CHANGES_PER_MONTH = 4;

// Feature keys (CMS feature registry names) that each service must entitle. The CMS bundles may
// entitle more, never less, with one exception: `blog.autoPosts` (automatic posts) belongs to the
// `seo` service only. The client-written blog is `blog` and `blog.posts` on every tier.
// Version 2: the CMS registry (website-cms server/feature-tree.json) names automatic posts
// `blog.autoPosts`. Version 1 used the older name `blog.localPosts`, which stays a read alias, and
// mapped `blog.posts` onto `blog`; `blog.posts` is a registry key of its own now.
export const SERVICE_FEATURE_ANCHORS = Object.freeze({
  blog: Object.freeze(['blog']),
  seo: Object.freeze(['blog.autoPosts']),
  backlinks: Object.freeze(['seo.linkNetwork']),
});

// Feature keys only the listed services may entitle (no other service's bundle may carry them).
// Look keys up with exclusiveServicesFor(), which also reads the alias names.
export const SERVICE_EXCLUSIVE_FEATURES = Object.freeze({
  'blog.autoPosts': Object.freeze(['seo']),
});

// Older or alternative names that resolve to a CMS registry key. They are read, never written; the
// registry's own `aliases` table has the same rows (the hub's cms-feature-tree test checks this).
export const FEATURE_KEY_ALIASES = Object.freeze({
  'blog.localPosts': 'blog.autoPosts',
  'seo.backlinkNetwork': 'seo.linkNetwork',
  'seo.meta': 'seo.contentHead',
});

/** A feature key with its alias names resolved to the CMS registry key. */
export function canonicalFeatureKey(value) {
  const raw = String(value ?? '').trim();
  return FEATURE_KEY_ALIASES[raw] || raw;
}

/** The services that alone may entitle a feature key (alias names are read too); [] when any may. */
export function exclusiveServicesFor(featureKey) {
  const list = SERVICE_EXCLUSIVE_FEATURES[canonicalFeatureKey(featureKey)];
  return list ? [...list] : [];
}

export const LEGACY_FEATURE_FLAGS = Object.freeze([
  'users', 'analytics', 'ecommerce', 'blog', 'socialSync', 'emailMarketing', 'general',
]);

export function canonicalServiceId(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw) return '';
  if (SERVICE_IDS.includes(raw)) return raw;
  return SERVICE_ALIASES[raw] || '';
}

export function isServiceId(value) {
  return SERVICE_IDS.includes(String(value ?? ''));
}

/** Known service ids, aliases resolved, de-duplicated, in catalog order. Unknown ids are dropped. */
export function normalizeServices(list) {
  const input = Array.isArray(list) ? list : [];
  const wanted = new Set();
  for (const entry of input) {
    const id = canonicalServiceId(entry);
    if (id) wanted.add(id);
  }
  return SERVICE_IDS.filter((id) => wanted.has(id));
}

/** The entries of `list` that are neither a service id nor an alias. */
export function unknownServices(list) {
  const input = Array.isArray(list) ? list : [];
  return input.map((entry) => String(entry ?? '').trim()).filter((entry) => entry && !canonicalServiceId(entry));
}

/** normalizeServices plus every implied service (site brings blog). */
export function expandServices(list) {
  const base = normalizeServices(list);
  const wanted = new Set(base);
  for (const id of base) {
    for (const implied of IMPLIED_SERVICES[id] || []) wanted.add(implied);
  }
  return SERVICE_IDS.filter((id) => wanted.has(id));
}

export function servicesForTier(tierId) {
  const list = TIER_SERVICES[String(tierId ?? '')];
  return list ? [...list] : [];
}

export function normalizeOneTimeAddOns(list) {
  const input = Array.isArray(list) ? list : [];
  const wanted = new Set(input.map((entry) => String(entry ?? '').trim().toLowerCase()));
  return ONE_TIME_ADDON_IDS.filter((id) => wanted.has(id));
}

/** The 7 legacy CMS flags a set of services turns on. `users` is always on. */
export function legacyFlagsForServices(list) {
  const flags = Object.fromEntries(LEGACY_FEATURE_FLAGS.map((flag) => [flag, flag === 'users']));
  for (const id of expandServices(list)) {
    const service = SERVICE_CATALOG.find((entry) => entry.id === id);
    for (const flag of service?.legacyFlags || []) flags[flag] = true;
  }
  return flags;
}

// ---------------------------------------------------------------- jobs and codes

export const JOB_KINDS = Object.freeze([
  'preview',
  'continue',
  'iteration',
  'change_request',
  'dev_accept',
  'materials_sync',
  'publish',
  'seo.refresh',
  'seo.maintenance',
  'cms-fleet',
  'purge',
]);

export function isJobKind(kind) {
  return JOB_KINDS.includes(String(kind ?? ''));
}

/** Throws for a kind outside JOB_KINDS. enqueueJob and registerJobHandler call this first. */
export function assertJobKind(kind) {
  if (isJobKind(kind)) return String(kind);
  const error = new Error(`Unknown delivery job kind: ${JSON.stringify(kind)}. Allowed: ${JOB_KINDS.join(', ')}`);
  error.code = 'unknown-job-kind';
  throw error;
}

// A job stops with one blocking code. `step-failed` is parametric: `step-failed:<target>`.
export const BLOCKING_CODES = Object.freeze([
  'needs-language',
  'needs-pages',
  'needs-template',
  'needs-confirm',
  'needs-brief-identity',
  'needs-approval',
  'needs-payment-setup',
  'dns-not-switched',
  'run-not-on-host',
  'no-handler',
  'maker-offline',
  'step-failed',
  'dev-agent-failed',
  'budget-runaway',
  'loop-detected',
]);

export const PARAMETRIC_CODES = Object.freeze(['step-failed']);

// Warnings never block. A soft budget reaching 100 % is a warning: work continues.
export const WARNING_CODES = Object.freeze([
  'dev-skipped',
  'seo-deferred-no-domain',
  'cms-review-pending',
  'plan-changed-rerun',
  'budget-soft-limit',
]);

const CODE_PARAM_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** `step-failed:3` -> `step-failed`; plain codes are returned unchanged. */
export function codeBase(code) {
  const raw = String(code ?? '').trim();
  const index = raw.indexOf(':');
  return index === -1 ? raw : raw.slice(0, index);
}

function codeIn(list, code) {
  const raw = String(code ?? '').trim();
  const base = codeBase(raw);
  if (!list.includes(base)) return false;
  if (base === raw) return !PARAMETRIC_CODES.includes(base);
  return PARAMETRIC_CODES.includes(base) && CODE_PARAM_RE.test(raw.slice(base.length + 1));
}

export function isBlockingCode(code) {
  return codeIn(BLOCKING_CODES, code);
}

export function isWarningCode(code) {
  return codeIn(WARNING_CODES, code);
}

// ---------------------------------------------------------------- stages

// Delivery stages in lifecycle order. The stage is always derived (delivery state deriveStage).
export const STAGES = Object.freeze([
  'lead',
  'sales_meeting',
  'offer_sent',
  'signed',
  'gathering',
  'workshop_held',
  'gate',
  'developing',
  'dev_review',
  'client_preview',
  'iterating',
  'approved',
  'publishing',
  'live',
  'maintenance',
  'handed_over',
]);

// Overlays are shown on top of the underlying stage.
export const STAGE_OVERLAYS = Object.freeze(['paused', 'cancelled']);

export const STAGE_LABELS_NB = Object.freeze({
  lead: 'Lead',
  sales_meeting: 'Salgsmøte',
  offer_sent: 'Tilbud sendt',
  signed: 'Signert',
  gathering: 'Innsamling',
  workshop_held: 'Workshop holdt',
  gate: 'Klar for utvikling?',
  developing: 'Utvikles',
  dev_review: 'Utviklerkontroll',
  client_preview: 'Kundens forhåndsvisning',
  iterating: 'Iterasjon',
  approved: 'Godkjent av kunden',
  publishing: 'Publiseres',
  live: 'Live',
  maintenance: 'Vedlikehold',
  handed_over: 'Overlevert',
  paused: 'Pauset',
  cancelled: 'Avsluttet',
});

export function isStage(value) {
  return STAGES.includes(String(value ?? ''));
}

export function isStageOverlay(value) {
  return STAGE_OVERLAYS.includes(String(value ?? ''));
}

// After cancellation, these hub services stop at the end of the paid period plus the grace
// period. The published site keeps running until hosting stops; there is no standalone mode.
export const CANCELLATION_EFFECTS = Object.freeze([
  'cms-updates',
  'auto-posts',
  'backlink-network',
  'hub-email',
  'change-requests',
]);

export const CANCELLATION_GRACE_DAYS = 30;

// ---------------------------------------------------------------- gate lines

export const GATE_COLUMNS = Object.freeze(['dev', 'ready']);
export const GATE_LINE_LEVELS = Object.freeze(['required', 'optional']);
export const GATE_LINE_STATUSES = Object.freeze(['have', 'missing', 'waived', 'declined']);
export const GATE_LINE_ORIGINS = Object.freeze(['service', 'page-kind', 'info']);

// Lines a sold service asks for. `services` lists the service ids that bring the line.
export const GATE_SERVICE_LINES = freezeList([
  { id: 'workshop', services: ['site'] },
  { id: 'logo', services: ['site'] },
  { id: 'business-what', services: ['site'] },
  { id: 'contact', services: ['site'] },
  { id: 'hero-media', services: ['site'] },
  { id: 'opening-hours', services: ['site'] },
  { id: 'domain', services: ['site'] },
  { id: 'client-approval', services: ['site'] },
  { id: 'keywords', services: ['seo'] },
  { id: 'service-area', services: ['seo'] },
  { id: 'google-business', services: ['seo'] },
  { id: 'products', services: ['ecom'] },
  { id: 'seller', services: ['ecom'] },
  { id: 'shipping', services: ['ecom'] },
  { id: 'returns', services: ['ecom'] },
  { id: 'payment', services: ['ecom'] },
  { id: 'catalog-items', services: ['catalog'] },
  { id: 'booking-services', services: ['booking'] },
  { id: 'languages', services: ['multilingual'] },
]);

// Lines a page in the run's page plan asks for, on any tier. `pageKinds` are taxonomy v2 kinds.
export const GATE_PAGE_KIND_LINES = freezeList([
  { id: 'menu-items', pageKinds: ['menu'] },
  { id: 'project-images', pageKinds: ['portfolio', 'projects'] },
  { id: 'staff', pageKinds: ['team'] },
  { id: 'price-list', pageKinds: ['pricing'] },
  { id: 'booking-services', pageKinds: ['booking'] },
  { id: 'blog-topics', pageKinds: ['blog-index'] },
  { id: 'services-list', pageKinds: ['services', 'service-detail'] },
]);

// Developer-only lines. They never block and are never sent to the client.
export const GATE_INFO_LINES = Object.freeze(['step1Qa', 'needs-hard', 'dpa-missing', 'plan-changed-rerun']);

export const GATE_LINE_IDS = Object.freeze([
  ...new Set([
    ...GATE_SERVICE_LINES.map((line) => line.id),
    ...GATE_PAGE_KIND_LINES.map((line) => line.id),
  ]),
]);

export function isGateLineId(value) {
  return GATE_LINE_IDS.includes(String(value ?? ''));
}

// ---------------------------------------------------------------- emails and automation

// `sender`: `scheduling` mails ask the client for a time or for material and go out from the
// client's rep (replies reach a mailbox the inbox bot reads); `service` mails go out from the
// service sender. `legacy` kinds already sent automatically before this vocabulary existed.
export const EMAIL_KINDS = freezeList([
  { id: 'preWorkshop', sender: 'scheduling', legacy: true },
  { id: 'workshopReminders', sender: 'scheduling', legacy: true },
  { id: 'postWorkshop', sender: 'scheduling', legacy: false },
  { id: 'dataReminder', sender: 'scheduling', legacy: false },
  { id: 'previewReady', sender: 'scheduling', legacy: false },
  { id: 'stagingReady', sender: 'service', legacy: false },
  { id: 'siteLive', sender: 'service', legacy: false },
  { id: 'changeRequestAck', sender: 'service', legacy: false },
  { id: 'changeRequestDone', sender: 'service', legacy: false },
  // --- change request mails
  { id: 'changeRequestAccepted', sender: 'service', legacy: false },
  { id: 'changeRequestNeedsQuote', sender: 'service', legacy: false },
  // --- end change request mails
  { id: 'nurture', sender: 'scheduling', legacy: false },
  { id: 'dpaSigning', sender: 'service', legacy: false },
  { id: 'termsUpdate', sender: 'service', legacy: false },
]);

export const EMAIL_KIND_IDS = Object.freeze(EMAIL_KINDS.map((kind) => kind.id));

export function isEmailKind(value) {
  return EMAIL_KIND_IDS.includes(String(value ?? ''));
}

// Stored modes. `shadow` computes and records what would happen and sends nothing; it is the
// internal pre-release stage. `auto` runs, guarded. There is no approval queue.
export const AUTOMATION_MODES = Object.freeze(['shadow', 'auto']);

// Effective state of a switch after enabled, runtime-guard pauses and env overrides.
export const EFFECTIVE_MODES = Object.freeze(['off', 'shadow', 'paused', 'auto']);

// Older plan text and callers may still say approve or manual; both mean shadow.
export const MODE_ALIASES = Object.freeze({ approve: 'shadow', manual: 'shadow' });

export function normalizeAutomationMode(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (AUTOMATION_MODES.includes(raw)) return raw;
  return MODE_ALIASES[raw] || '';
}

// Stable names for automation settings paths (dotted paths in automation-settings.json).
// Per-email-kind fields live at `emails.<kind>.<field>` (see emailSettingsPath).
export const SETTINGS_KEYS = Object.freeze({
  pilotClientIds: 'pilotClientIds',
  preWorkshopLines: 'emails.preWorkshop.lines',
  postWorkshopDelayMinutes: 'emails.postWorkshop.delayMinutes',
  dataReminderAfterDays: 'emails.dataReminder.afterDays',
  dataReminderMax: 'emails.dataReminder.max',
  nurtureCadenceDays: 'emails.nurture.cadenceDays',
  senderScheduling: 'sender.scheduling',
  senderServiceAccountKey: 'sender.service.accountKey',
  senderServiceReplyTo: 'sender.service.replyTo',
  inboxMailboxes: 'inbox.mailboxes',
  inboxAutoActions: 'inbox.autoActions',
  inboxAutoReply: 'inbox.autoReply',
  inboxPrefilter: 'inbox.prefilter',
  inboxInternalDomains: 'inbox.internalDomains',
  inboxInternalSenders: 'inbox.internalSenders',
  firefliesCandidateRanker: 'fireflies.candidateRanker.enabled',
  firefliesCandidateMinScore: 'fireflies.candidateRanker.candidateMinScore',
  firefliesAutoLink: 'fireflies.autoLink.enabled',
  firefliesRequireExactAttendeeEmail: 'fireflies.autoLink.requireExactAttendeeEmail',
  firefliesSlotWindowMinutes: 'fireflies.autoLink.slotWindowMinutes',
  autoQueue: 'development.autoQueue',
  directivesForAutoDev: 'development.directivesForAutoDev',
  defaultHostId: 'development.defaultHostId',
  requireConfirmForCustom: 'development.requireConfirmForCustom',
  previewJobs: 'development.previewJobs',
  seoJobs: 'development.seoJobs',
  boardV2: 'development.boardV2',
  publishStagingMode: 'publish.staging.mode',
  publishStagingTiers: 'publish.staging.tiers',
  publishProductionMode: 'publish.production.mode',
  // --- publish request and payments live
  publishRequestEnabled: 'publish.request.enabled',
  publishRequestMode: 'publish.request.mode',
  publishRequestPaused: 'publish.request.paused',
  paymentsLiveEnabled: 'payments.live.enabled',
  paymentsLiveMode: 'payments.live.mode',
  paymentsLivePaused: 'payments.live.paused',
  // --- end publish request and payments live
  changeRequestsEnforce: 'changeRequests.enforce',
  changeRequestsSlaWorkDays: 'changeRequests.slaWorkDays',
  changeRequestsCountAt: 'changeRequests.countAt',
  oneTimeMultiplier: 'pricing.oneTimeMultiplier',
  oneTimeMinExMva: 'pricing.oneTimeMinExMva',
  oneTimeMonths: 'pricing.oneTimeMonths',
  paymentGraceDays: 'lifecycle.paymentGraceDays',
  cancellationGraceDays: 'lifecycle.cancellationGraceDays',
  promotionAuto: 'promotion.auto',
  guardErrorRatePct: 'guards.errorRatePct',
  guardBounceRatePct: 'guards.bounceRatePct',
  guardComplaintsMax: 'guards.complaintsMax',
  guardVolumeSpikeFactor: 'guards.volumeSpikeFactor',
  guardWindowHours: 'guards.windowHours',
  guardMinSample: 'guards.minSample',
  retentionLeadMonths: 'retention.leadMonths',
  retentionAfterContractMonths: 'retention.afterContractMonths',
  retentionBriefOldVersionsDays: 'retention.briefOldVersionsDays',
  retentionChangeRequestsMonths: 'retention.changeRequestsMonths',
  retentionNurtureProofYears: 'retention.nurtureProofYears',
  retentionInboxSkipLogDays: 'retention.inboxSkipLogDays',
  // --- visit statistics retention
  retentionAnalyticsTraffic: 'retention.analyticsTraffic.enabled',
  retentionAnalyticsTrafficMode: 'retention.analyticsTraffic.mode',
  retentionAnalyticsTrafficPaused: 'retention.analyticsTraffic.paused',
  // --- end visit statistics retention
  storageBudgetFiles: 'storage.budgetFiles',
  storageBudgetMb: 'storage.budgetMb',
  alertsTo: 'alerts.to',
  alertsHostOfflineHours: 'alerts.hostOfflineHours',
  alertsJobBlockedHours: 'alerts.jobBlockedHours',
  alertsDigestAt: 'alerts.digestAt',
  // v2
  makerEvents: 'development.makerEvents',
  deliveryBackfill: 'migrations.deliveryBackfill',
  // ---- legal texts
  legalCatalogTexts: 'legal.catalogTexts.enabled',
  // ---- end legal texts
  // seo
  seoJobGating: 'seo.jobGating.enabled',
  seoJobGatingMode: 'seo.jobGating.mode',
  seoDfsLedger: 'seo.dfsLedger.enabled',
  seoRecordPull: 'seo.recordPull.enabled',
  // delivery loop
  deliveryLoopEnabled: 'delivery.loop.enabled',
  deliveryLoopMode: 'delivery.loop.mode',
  deliveryLoopPaused: 'delivery.loop.paused',
  deliveryAutoContinueEnabled: 'delivery.autoContinue.enabled',
  deliveryAutoContinueMode: 'delivery.autoContinue.mode',
  deliveryAutoContinuePaused: 'delivery.autoContinue.paused',
  // gate: the delivery gate switch (off by default; shadow only for now)
  gateEnabled: 'gate.enabled',
  gateMode: 'gate.mode',
  // brief
  briefEnabled: 'brief.enabled',
  briefMode: 'brief.mode',
  // privacy
  privacyArchive: 'privacy.archive.enabled',
  privacyPurge: 'privacy.purge.enabled',
  privacyPurgeMode: 'privacy.purge.mode',
  mediaSignedUrls: 'media.signedUrls.enabled',
  mediaRightsConfirm: 'media.rightsConfirm.enabled',
  // end privacy
  // --- signing
  signingEnabled: 'signing.enabled',
  signingMode: 'signing.mode',
  signingPaused: 'signing.paused',
  // --- end signing
  // --- lifecycle
  lifecyclePlanChangeEnabled: 'lifecycle.planChange.enabled',
  lifecyclePlanChangeMode: 'lifecycle.planChange.mode',
  lifecyclePlanChangePaused: 'lifecycle.planChange.paused',
  lifecycleCancellationEnabled: 'lifecycle.cancellation.enabled',
  lifecycleCancellationMode: 'lifecycle.cancellation.mode',
  lifecycleCancellationPaused: 'lifecycle.cancellation.paused',
  // --- end lifecycle
  // --- booking
  bookingSelfLinkEnabled: 'booking.selfLink.enabled',
  bookingSelfLinkMode: 'booking.selfLink.mode',
  bookingSelfLinkPaused: 'booking.selfLink.paused',
  // --- end booking
  // --- intake
  intakeTierStepsEnabled: 'intake.tierSteps.enabled',
  intakeTierStepsMode: 'intake.tierSteps.mode',
  intakeTierStepsPaused: 'intake.tierSteps.paused',
  intakeTranscriptKeywordsEnabled: 'intake.transcriptKeywords.enabled',
  intakeTranscriptKeywordsMode: 'intake.transcriptKeywords.mode',
  intakeTranscriptKeywordsPaused: 'intake.transcriptKeywords.paused',
  // --- end intake
  // --- cms fleet monitor
  cmsFleetMonitor: 'cmsFleet.monitor.enabled',
  cmsFleetMonitorMode: 'cmsFleet.monitor.mode',
  cmsFleetMonitorPaused: 'cmsFleet.monitor.paused',
  cmsFleetAutoApplyFlip: 'cmsFleet.autoApplyFlip',
  cmsFleetWakePing: 'cmsFleet.wakePing.enabled',
  cmsFleetWakePingPaused: 'cmsFleet.wakePing.paused',
  cmsFleetHealth: 'cmsFleet.health.enabled',
  cmsFleetHealthMode: 'cmsFleet.health.mode',
  cmsFleetHealthPaused: 'cmsFleet.health.paused',
  // --- end cms fleet monitor
  // --- cms fleet rollout
  cmsFleetRollout: 'cmsFleetRollout.enabled',
  cmsFleetRolloutMode: 'cmsFleetRollout.mode',
  cmsFleetRolloutPaused: 'cmsFleetRollout.paused',
  // --- end cms fleet rollout
  // --- site rekey
  siteRekey: 'siteRekey.enabled',
  siteRekeyPaused: 'siteRekey.paused',
  // --- end site rekey
  // --- change requests
  changeRequestsEnabled: 'changeRequests.enabled',
  changeRequestsMode: 'changeRequests.mode',
  changeRequestsPaused: 'changeRequests.paused',
  // --- end change requests
  // --- cancel export
  clientExportEnabled: 'clientExport.enabled',
  clientExportMode: 'clientExport.mode',
  clientExportPaused: 'clientExport.paused',
  // --- end cancel export
  // --- iteration
  iterationProjectDocumentEnabled: 'iteration.projectDocument.enabled',
  iterationProjectDocumentMode: 'iteration.projectDocument.mode',
  iterationProjectDocumentPaused: 'iteration.projectDocument.paused',
  iterationProcessingEnabled: 'iteration.processing.enabled',
  iterationProcessingMode: 'iteration.processing.mode',
  iterationProcessingPaused: 'iteration.processing.paused',
  iterationCursorPromptEnabled: 'iteration.cursorPrompt.enabled',
  iterationCursorPromptMode: 'iteration.cursorPrompt.mode',
  iterationCursorPromptPaused: 'iteration.cursorPrompt.paused',
  // --- end iteration
  // --- legal clauses
  legalClauses: 'legalClauses.enabled',
  legalClausesMode: 'legalClauses.mode',
  legalClausesPaused: 'legalClauses.paused',
  // --- end legal clauses
  // --- regulated reviews
  claimsCheck: 'claimsCheck.enabled',
  claimsCheckMode: 'claimsCheck.mode',
  claimsCheckPaused: 'claimsCheck.paused',
  googleReviews: 'googleReviews.enabled',
  googleReviewsMode: 'googleReviews.mode',
  googleReviewsPaused: 'googleReviews.paused',
  // --- end regulated reviews
  // --- one-time purchase
  oneTimePurchase: 'oneTimePurchase.enabled',
  oneTimePurchaseMode: 'oneTimePurchase.mode',
  oneTimePurchasePaused: 'oneTimePurchase.paused',
  // --- end one-time purchase
  // --- dev reports and purge
  devReport: 'devReport.enabled',
  devReportMode: 'devReport.mode',
  devReportPaused: 'devReport.paused',
  purgeJobs: 'purgeJobs.enabled',
  purgeJobsMode: 'purgeJobs.mode',
  purgeJobsPaused: 'purgeJobs.paused',
  // --- end dev reports and purge
  // --- client approval
  clientApproval: 'clientApproval.enabled',
  clientApprovalMode: 'clientApproval.mode',
  clientApprovalPaused: 'clientApproval.paused',
  // --- end client approval
  // --- inbox contract accept
  inboxContractAccept: 'inbox.contractAccept',
  // --- end inbox contract accept
  // --- blog queue
  seoBlogQueue: 'seo.blogQueue.enabled',
  seoBlogQueueMode: 'seo.blogQueue.mode',
  // --- end blog queue
});

export const EMAIL_SETTINGS_FIELDS = Object.freeze(['enabled', 'mode', 'paused']);

export function emailSettingsPath(kind, field) {
  return `emails.${kind}.${field}`;
}

// Switches that may only run in `auto` once the pre-release suite (golden, safe-mode outbox
// snapshots, canary) has passed for them. Legacy kinds are exempt: they already ran.
export const RELEASE_GATED_SWITCHES = Object.freeze([
  ...EMAIL_KINDS.filter((kind) => !kind.legacy).map((kind) => `emails.${kind.id}`),
  'emails.preWorkshop.gate',
  'development.autoQueue',
  'publish.staging',
  'publish.production',
  // brief
  'brief',
  // --- signing
  'signing',
  // --- end signing
  // --- seo
  'seo.jobGating',
  // --- end seo
  // --- lifecycle
  'lifecycle.planChange',
  'lifecycle.cancellation',
  // --- end lifecycle
  // --- booking
  'booking.selfLink',
  // --- end booking
  // --- iteration
  'iteration.projectDocument',
  'iteration.processing',
  'iteration.cursorPrompt',
  // --- end iteration
  // release suite: the other delivery spine switches
  'delivery.loop',
  'delivery.autoContinue',
  'gate',
  'privacy.purge',
  // end release suite
]);

// ---------------------------------------------------------------- tier matrix and site plan (v2)

// The tier service matrix as one versioned, frozen table: services, the monthly change allowance
// and the page cap per tier. Prices and copy stay with the hub's tier list; ids and services
// live here so hub and Maker read the same matrix.
export const TIER_MATRIX_VERSION = 1;

export const TIER_MATRIX = Object.freeze({
  'tier-1-standard': Object.freeze({ tierNumber: 1, services: TIER_SERVICES['tier-1-standard'], changesPerMonth: CHANGES_PER_MONTH, pages: 5 }),
  'tier-2-seo': Object.freeze({ tierNumber: 2, services: TIER_SERVICES['tier-2-seo'], changesPerMonth: CHANGES_PER_MONTH, pages: 7 }),
  'tier-3-ecommerce': Object.freeze({ tierNumber: 3, services: TIER_SERVICES['tier-3-ecommerce'], changesPerMonth: CHANGES_PER_MONTH, pages: 10 }),
  custom: Object.freeze({ tierNumber: 0, services: TIER_SERVICES.custom, changesPerMonth: CHANGES_PER_MONTH, pages: 5 }),
});

export function isTierId(value) {
  return TIER_IDS.includes(String(value ?? ''));
}

export function changesPerMonthForTier(tierId) {
  return TIER_MATRIX[String(tierId ?? '')]?.changesPerMonth ?? CHANGES_PER_MONTH;
}

/** The 7 legacy CMS flags of a service list (alias of legacyFlagsForServices, the plan's name). */
export function featuresFromServices(list) {
  return legacyFlagsForServices(list);
}

/**
 * The legacy flag table used before plans carried services: the `blog` flag meant automatic,
 * location-based posts, which belong to the `seo` service. Tier 1 therefore keeps `blog:false`
 * here, while featuresFromServices (the plan-based table) turns it on for every tier.
 */
export function legacyTierFlagsForServices(list) {
  const flags = legacyFlagsForServices(list);
  flags.blog = expandServices(list).includes('seo');
  return flags;
}

export const BILLING_KINDS = Object.freeze(['month', 'once']);

export const CATALOG_TYPES = Object.freeze(['menu', 'tiers', 'normal']);

// client.sitePlan (site plan). `active` is the plan in force; `void` follows an un-signing and
// `ended` a cancellation.
export const SITE_PLAN_VERSION = 1;
export const SITE_PLAN_STATUSES = Object.freeze(['active', 'void', 'ended']);
export const SITE_PLAN_SOURCES = Object.freeze([
  'portal-accept',
  'preview-accept',
  'progression',
  'inbox-contract',
  'got-client',
  'stripe-checkout',
  'offer-upgrade',
  'superadmin',
  'backfill',
]);

// Where a resolved plan for a client without a stored sitePlan came from (resolver evidence).
export const SITE_PLAN_EVIDENCE = Object.freeze([
  'stored',
  'portal-accept',
  'offer',
  'hub-plan-source',
  'hub-site',
  'payment',
  'meeting-quote',
]);

// The plan the Maker receives in the create-maker-run body and in the delivery brief.
// A plan counts as known on the Maker side only with `source` and `signedAt`.
export const SITE_PLAN_HANDOFF_SCHEMA = 'site-plan/1';
export const SITE_PLAN_HANDOFF_FIELDS = Object.freeze([
  'schema',
  'status',
  'tierId',
  'services',
  'pages',
  'oneTimeAddOns',
  'billing',
  'catalogType',
  'languages',
  'changesPerMonth',
  'source',
  'offerId',
  'alternativeIndex',
  'signedAt',
  'needsConfirmation',
  'features',
  'planHash',
]);

// ---------------------------------------------------------------- Maker events (v2)

// Events the Maker posts to the hub's status callback for delivery (Maker events). Older hubs ignore them.
export const MAKER_DELIVERY_EVENTS = Object.freeze(['run.materials.updated', 'run.autopilot.updated']);

export function isMakerDeliveryEvent(value) {
  return MAKER_DELIVERY_EVENTS.includes(String(value ?? ''));
}

// How old a materials snapshot may be before the hub stops using it in place of a live run fetch.
export const MATERIALS_SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const MATERIALS_SUMMARY_MAX_BYTES = 2048;

// `off`: nothing runs. `dry-run`: the report is written, nothing else. `apply`: snapshot, apply, report.
export const BACKFILL_MODES = Object.freeze(['off', 'dry-run', 'apply']);
// `off`: the callback treats delivery events as before (step status only). `record`: stored on makerRun.
export const MAKER_EVENT_MODES = Object.freeze(['off', 'record']);
