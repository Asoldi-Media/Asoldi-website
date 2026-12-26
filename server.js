// Must stay first: decides hub safe mode and installs the egress guard before any other module loads.
import './lib/safe-mode-boot.js';
// The hub LLM facade (lib/llm): registered for the AI call sites; the legacy profile changes no request.
import './lib/llm/boot.js';
import express from 'express';
import { createHmac, randomBytes, randomUUID } from 'crypto';
import { createServer } from 'http';
import { spawn, spawnSync } from 'child_process';
import fs from 'fs/promises';
import { fileURLToPath } from 'url';
import { homedir } from 'os';
import { dirname, join } from 'path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import AdmZip from 'adm-zip';
import multer from 'multer';
import * as store from './data/store.js';
import {
  deleteHubMedia,
  getHubMediaItem,
  hubMediaDir,
  isAllowedMediaName,
  listHubMedia,
  mediaMimeForName,
  pickUploadTarget,
  readMediaMaxBytes,
  registerHubMediaUpload,
  renameHubMedia,
  resolveMediaPath,
  sanitizeMediaFileName,
  sanitizeMediaFolder,
  updateHubMediaMeta,
} from './lib/hub-media-library.js';
import * as hub from './data/hub.js';
import { registerShopPaymentsRoutes, registerShopPaymentsWebhook } from './lib/shop-payments-routes.js';
import { registerCmsSsoRoutes } from './lib/cms-sso.js';
import { createHeartbeatLimits, heartbeatMarksSeen, registerSiteCredentialRoutes, siteCredentialState } from './lib/site-credentials.js';
import { registerDeliveryRoutes } from './lib/routes/delivery-routes.js';
import { registerCmsFeatureRoutes } from './lib/routes/cms-feature-routes.js';
import { registerOptionalRoutes } from './lib/routes/optional-routes.js';
import { applyLinkNetworkSiteConfig, startLinkNetworkLoop } from './lib/seo-ops/link-network.js';
import { createHealthDigestNotifier, startLiveAuditLoop } from './lib/seo-ops/live-audit-loop.js';
import { noteCmsEmailHeartbeat } from './lib/email-alerts.js';
import { startEmailAccountSyncLoop } from './lib/email-account-sync.js';
import { startEmailHealthLoop } from './lib/email-health.js';
import { startEmailLogPruneLoop } from './lib/email-log.js';
import { startTrafficRetentionLoop } from './lib/analytics-traffic-retention.js';
import { websitePlanForNewSite } from './lib/cms-entitlements.js';
import { runDeliverySchemaStartupSnapshot } from './lib/delivery-snapshots.js';
import { chosenWebsiteTier, makerSitePlanPayload, websiteTierIdForClient } from './lib/site-plan.js';
import {
  contractSigningSettled,
  endedSitePlanForMaker,
  markAdminPlanEdit,
  markContractSigned,
  recordSigningShadow,
  signFromStripeCheckout,
  signingModeForClient,
  signingTierForOffer,
  siteForGotClient,
} from './lib/contract-signing.js';
import { goLiveCallbackV2 } from './lib/golive-callback.js';
import { isMakerDeliveryEvent, makerEventsRecording, makerRunFetchWithMaterials, recordMakerDeliveryEvent } from './lib/maker-events-hub.js';
import { runDeliveryBackfillAtBoot } from './lib/delivery-backfill.js';
import { myphonerMatchCandidates, myphonerSyncSkipReason, testClientIdSet } from './lib/test-clients.js';
import * as employees from './data/employees.js';
import * as sales from './data/sales.js';
import { SALES_CONTACT_CORRECTIONS } from './data/sales-contact-corrections.js';
import * as clientPortal from './data/client-portal.js';
import * as clientBusinesses from './data/client-businesses.js';
import {
  isAllowedClientUploadName,
  readClientMedia,
  saveClientUploadBuffer,
  listClientUploadFiles,
  deleteClientUploadFile,
  stripClientUploadFromBank,
  clientMediaMime as clientUploadMime,
} from './lib/client-media-store.js';
import * as adminDevRequests from './lib/admin-dev-requests.js';
import {
  DOMAIN_HELP_BUY,
  DOMAIN_HELP_OWNED,
  normalizeDomainInput,
  normalizeDomainSetup,
} from './lib/domain-setup.js';
import {
  isAcceptedQueueTarget,
  resolveMakerQueueRunRequests,
  step2SubstepOrderForQueueRequest,
  summarizeMakerRunForQueue,
} from './lib/maker-queue.js';
import {
  getAssistantState,
  getJobForUser,
  handleAssistantChat,
  importProductFiles,
  categorizeClientUpload,
} from './lib/ai-assistant/service.js';
import { googleMapsApiKey, searchPublicGoogleProfiles } from './lib/google-places-search.js';
import {
  listSerpApiKeys,
  runWithSerpApiFailover,
  serpApiErrorMeansNoCredits,
  serpApiKeyLabel,
} from './lib/serpapi-keys.js';
import { applyMakerBundleToPortal } from './lib/maker-bundle-sync.js';
import { recordPlanSummaryFromPush, seoPushResponseFields, seoRecordForProfile } from './lib/seo-ops/record.js';
import * as offers from './data/offers.js';
import * as resetTokens from './data/reset-tokens.js';
import { getPersistentDataDir, pruneAllDataBackups } from './data/storage-path.js';
import {
  beginLogin,
  checkWithFreshSecret,
  createPasswordConfirmer,
  createStaffMediaGate,
  createHubSecretHolder,
  isHubAdminPayload,
  readOrCreateDiskSecret,
  safeEqual,
  secretRefreshMs,
} from './lib/auth-hardening.js';
import { createHubLoginLimiter } from './lib/login-limits.js';
import { publicClientAddress, useClientAddressSettingsFrom } from './lib/client-address.js';
import { isTokenAccepted, runTokenPolicyBootMigrations, stampTokenVersion } from './lib/token-policy.js';
import { noteSecurityEvent } from './lib/security-counters.js';
import { registerSecurityAdminRoutes } from './lib/security-admin-routes.js';
import { createMakerAuth } from './lib/maker-auth.js';
import { registerMakerHostRoutes } from './lib/routes/maker-host-routes.js';
import { startDeliveryLoop } from './lib/delivery-loop.js';
import { decorateBoardItems, runLegacyDevelopmentWrites } from './lib/development-board.js';
import { notePendingIteration } from './lib/iteration-processing.js';
import { startCmsFleetMonitor, startCmsWakePing } from './lib/cms-fleet-monitor.js';
import { noteMakerAuthAlert } from './lib/delivery-alerts.js';
import { noteDeveloperHandoffAccepted } from './lib/delivery-jobs.js';
import { readBuildInfo } from './lib/build-info.js';
import { applyPersistentProductionEnv } from './lib/persistent-env.js';
import { assertSafeModeAllows, hubListenHost, isSafeModeActive, isSafeModeError, runBackgroundJobs, safeModeAllows } from './lib/safe-mode.js';
import { registerSafeModeRoutes } from './lib/safe-mode-routes.js';
import { registerAiAdminRoutes } from './lib/llm/routes.js';
import { applyRunAiSpendCallback } from './lib/llm/spend-callback.js';
import { aiTaskConfigured, aiUnavailableMessage } from './lib/llm-hooks.js';
import { safeModeMakerCallbackUrl, safeModeMakerPreviewPushUrl } from './lib/safe-mode-maker-urls.js';
import { applyProxyKeepAlive, describeProxyTimeouts, proxyHttpServerOptions } from './lib/http-server-timeouts.js';
import {
  cookieHeaderBytes,
  cookieNamesToDrop,
  expireCookieLines,
  httpRequestSummary,
  noteHttpRequest,
  parseCookiePairs,
} from './lib/http-request-log.js';
import * as salesPreview from './lib/sales-preview-import.js';
import {
  fillExportZipWithMakerAssets,
  findPreviewFileByBasename,
  ensureSharedPreviewStyles,
  looksLikeAssetFileName,
} from './lib/preview-bundle-assets.js';
import * as emailLib from './lib/email.js';
import {
  REFERRAL_INBOX_EMAIL,
  buildReferralLeadEmail,
  normalizeReferralLead,
} from './lib/client-referral.js';
import {
  buildPasswordResetEmail,
  canIssuePasswordReset,
  passwordResetPathForRole,
} from './lib/password-reset.js';
import * as clientForms from './lib/client-forms.js';
import { registerOwnerRoutingRoutes, resolveFormRouting } from './lib/owner-recipients.js';
import { asoldiMarketingSendBlock, isAsoldiServiceTemplate, registerAsoldiUnsubscribeRoutes, withAsoldiMarketingUnsubscribe } from './lib/asoldi-unsubscribe.js';
import * as employeeWordPress from './lib/employee-wordpress.js';
import * as employeeLuca from './lib/employee-luca.js';
import * as employeeMyPhoner from './lib/employee-myphoner.js';
import * as myphonerApi from './lib/myphoner-api.js';
import * as myphonerIntegration from './data/myphoner-integration.js';
import * as myphonerSsuWins from './lib/myphoner-ssu-wins.js';
import {
  buildSalesEmailPreviewPage,
  getSalesEmailPreviewClient,
  getSalesWorkshopPreviewClient,
  normalizeSalesReminderKind,
  htmlToPlainText,
  salesEmailMergeMap,
  buildSalesCalendarInvite,
} from './lib/sales-email.js';
import { appendActionNote, assignmentStampForOwnerChange, clientIsSalesWin, confirmationSendGaps, confirmationShouldSendOnChange, decorateNextActions, isRecordedSalesAction, meetingIsVoided, meetingTimeHasPassed, myphonerMeetingTimeAllowed, normalizeSecondaryInterest, osloWeekRange, resolveMeetingAtOnMyphonerMerge, resolveMeetingModeOnMyphonerMerge, sameMeetingInstant } from './lib/sales-next-actions.js';
import { parseWorkshopTimeHeuristic } from './lib/workshop-time-parse.js';
import { isPlaceholderMeetingId, meetingHasOfferTalk, normalizeOfferMeetingIds, offerAutoFillDecision, seedOfferMeetingIds, selectOfferMeetingId } from './lib/offer-meetings.js';
import { normalizeStoredWebsiteEmail, resolveWebsiteEmail } from './lib/sales-website-email.js';
import { extractBookingFromLead, salesBookingFacts } from './lib/sales-booking-facts.js';
import {
  baardFarkasPatchEntries,
  planBaardFarkasReassign,
} from './lib/sales-baard-farkas-assign.js';
import {
  generalSalesOwnerKeys,
  isGeneralSalesOwnerKey,
  MYPHONER_ADMIN_OWNER_KEY,
  resolveMyphonerSalesOwnerId as pickMyphonerSalesOwnerId,
} from './lib/myphoner-sales-owner.js';
import { calendarDurationForMode } from './lib/sales-meeting-duration.js';
import {
  calendarOwnerIdForSync,
  calendarRecordIsOnBlockedMailbox,
  findStaffProfileForAccountKey,
  isBlockedCalendarAccountKey,
  isBlockedCalendarGoogleEmail,
  isUnacceptableMeetingHostEmail,
  staffMailboxFromProfile,
  salesClientNeedsCalendarMove,
  overlaySalesInboxMeetOnEvents,
  overlaySalesMeetingsOnEvents,
  preserveEmailedMeetOnSync,
  salesConfirmedMeetLink,
  salesInboxMeetLink,
  salesMeetHostIsVerified,
  salesMeetJoinUrl,
  salesMeetingIsInProgress,
  salesClientNeedsOwnerMeetBackfill,
  sanitizeMyphonerDefaultOwnerKey,
  shouldSyncSalesMeetingCalendar,
} from './lib/sales-calendar-owner.js';
import {
  buildDirectProffUrlFromOrgNumber,
  extractOrganizationNumberFromLead,
  extractOrganizationNumberFromText,
  fillProffUrlFromOrgNumber,
  mergeKeptSalesDetailLinks,
  organizationNumberFromProffUrl,
  promoteGoogleBusinessFromOtherLinks,
  filterCustomOtherLinks,
  looksLikeEmailLink,
  websiteUrlFromDomain,
} from './lib/sales-client-links.js';
import { isUpcomingSalesClient, searchGoogle, serpPayloadToResults } from './lib/sales-link-discovery.js';
import { applyInfokortResult, isInfokortAgentConfigured, runInfokortAgent } from './lib/infokort-agent.js';
import { normalizeExtraFacts } from './lib/sales-kundekort.js';
import {
  buildContractOnlyEmailForClient,
  buildOfferEmailForClient,
  composeEmailForClient,
  deleteEmailTemplate,
  getEmailDraft,
  getEmailTemplateById,
  importEmailTemplate,
  isDataInnsamlingEmailTemplate,
  isThankYouEmailTemplate,
  isWorkshopEmailTemplate,
  listEmailTemplates,
  shouldMarkSalesReminderSent,
  mergeFieldsMeta,
  saveEmailDraft,
  saveEmailTemplate,
} from './lib/email-templates-store.js';
import * as salesOffers from './data/sales-offers.js';
import {
  applyOfferProducts,
  ensureOfferContractCta,
  ensureWorkshopSentence,
  escapeHtml as escapeOfferHtml,
  fillOfferSlots,
  findOfferPlaceholders,
  offerLetterSlotsFilled,
  offerSendContentMode,
  offerSlotIsOpen,
  productsWithTier,
  replaceOfferDelivery,
  refreshOfferShell,
  syncOfferDeliveryLines,
  resolveOfferIdentityTags,
  workshopStartSentence,
  summarizeOfferProducts,
} from './lib/offer-email.js';
import { buildOfferFromMeetingQuote, quoteBuiltIsCustom } from './lib/offer-from-quote.js';
import { clientWithOfferParty, offerMissingFields, offerReadinessMessage } from './lib/offer-readiness.js';
import { buildContractPdf, contractFileName, contractInputsForOffer, offerContractIsAvailable } from './lib/offer-contract-pdf.js';
import { normalizeContractLanguage } from './lib/offer-contract-copy.js';
import { dueDateDay, isCustomWebsiteOffer, normalizeDueDate, offerDeliveryPhraseNb, projectStartFromQuote, resolveWebsiteDue, weekendDueDateMessage, weeksForDeveloperBoard, workDaysForDeveloperBoard } from './lib/website-due.js';
import { contractHtmlForOffer } from './lib/offer-contract-html.js';
import { extractOfferLetterBody } from './lib/offer-letter-html.js';
import { isDeepseekConfigured } from './lib/deepseek.js';
import { clientIntentSourceHash, fillOfferFromTranscript, meetingContextIsTooThin, reflectContractFromEmail, summarizeClientIntent } from './lib/offer-ai.js';
import { clientOwnedMeetLinks, emptyFirefliesLiveJoinStamp, firefliesMeetLinksDiffer, matchMeetingToClients, normalizeFirefliesMeetLink } from './lib/fireflies-client-match.js';
import { createFirefliesLinker, setFirefliesLinkerProvider } from './lib/fireflies-linking.js';
import { privacyOnLinked, privacyOnUnlinked } from './lib/privacy-link-hooks.js';
import { firefliesRankSettings } from './lib/privacy-settings.js';
import { slotOwnerAmongClients } from './lib/fireflies-slots.js';
import { firefliesNotetakerAllowedForOrganizer, refreshFirefliesKeyOwnerEmail } from './lib/fireflies-key-owner.js';
import {
  bookedLiveSlots,
  currentSessionKeyForSlot,
  ensureLivePlaceholders,
  findLiveSessionForSlot,
  liveJoinTitleForClient,
  liveRecordingsRevision,
  noteFirefliesBotJoined,
  noteLivePlaceholderCreated,
  placeholderRecordingPatch,
  presentLiveRecordings,
  readLiveSessionStore,
  recordingForLiveSession,
  requestManualLiveJoin,
  runFirefliesLiveJoinTick,
  setLiveSessionDeclined,
  shouldCreateLivePlaceholder,
  upsertLiveSessionsForClient,
} from './lib/fireflies-live-sessions.js';
import { liveJoinStatusPayload, maybeAlertFirefliesLiveJoin, runFirefliesLobbyAlerts } from './lib/fireflies-live-alerts.js';
import { automationScopeForClient, getAutomationSettings as getAutomationSettingsForBoard } from './data/automation-settings.js';
import { describeFirefliesMedia, firefliesMediaFilePath, saveFirefliesMediaForMeeting } from './lib/fireflies-media.js';
import { runFirefliesPullFollowUp } from './lib/fireflies-pull-followup.js';
import {
  firefliesFetchDue,
  storeFetchedFirefliesMeeting,
  storedMeetingIsEmptyFinal,
  storedMeetingIsFinal,
  storedMeetingIsPartial,
} from './lib/fireflies-webhook.js';
import { firefliesStoreSource } from './lib/fireflies-store.js';
import {
  clientMeetingRefIsStale,
  createKeyedBackoff,
  firefliesIngestStatus,
  hydrateFirefliesTranscript,
  ingestFirefliesTranscriptList,
  isTryLaterError,
  maybeAlertFirefliesIngest,
  planFirefliesHydration,
  runFirefliesHydration,
  runFirefliesIngestTick,
} from './lib/fireflies-ingest.js';
import { missingRecordingRows, recordingDecision, runFirefliesRecordingWatchdog } from './lib/fireflies-recording-watchdog.js';
import { firefliesReport, inboxBotReport, readAiLedgerRows } from './lib/ops-reports.js';
import { readOpsEvents } from './lib/ops-events.js';
import { CUSTOM_TIER_ID, WEBSITE_TIERS, formatKr, resolveTier, tierById, toClientWebsitePlan } from './lib/website-tiers.js';
import { buildSalesSender, normalizeAsoldiFromEmail } from './lib/sales-sender.js';
import {
  authorizeFathomWebhook,
  isFathomWebhookConfigured,
  notifyFathomRecording,
} from './lib/fathom-webhook.js';
import {
  authorizeFirefliesWebhook,
  addFirefliesToLiveMeeting,
  fetchRecentFirefliesTranscripts,
  isFirefliesWebhookConfigured,
  buildFirefliesMeetingRecord,
  fetchFirefliesTranscript,
  firefliesGraphqlIdsFromPaste,
  findStoredFirefliesMeetingForMeetLink,
  listStoredFirefliesMeetings,
  listStoredFirefliesMeetingsForMeetLink,
  storedMeetingsNeedingHydration,
  meetingRefForClient,
  rankMeetingsByTitle,
  storeFirefliesMeeting,
  storedMeetingHasTalk,
  notifyFirefliesRecording,
  readFirefliesWebhookConfig,
  readStoredFirefliesMeeting,
  readStoredFirefliesMeetingMap,
  refreshFirefliesMeeting,
  updateStoredFirefliesMeeting,
} from './lib/fireflies-webhook.js';
import {
  eventFromPayload,
  fetchActiveFirefliesMeetings,
  fetchFirefliesKeyOwnerEmail,
  fetchFirefliesTranscriptPresence,
  isFirefliesBotJoinedEvent,
  meetingIdFromPayload,
  resolveFirefliesApiKey,
} from './lib/fireflies-webhook.js';
import { clientWebsitePlans } from './lib/website-tiers.js';
import { renderSalesEmailDocument } from './lib/sales-email-layout.js';
import {
  DEVELOPMENT_KEYS,
  buildDevelopmentItems,
  buildPreviewItems,
  buildSsuBoardItems,
  findLinkedSalesClient,
  parseDevelopmentItemId,
  siteMatchesSalesClient,
} from './lib/development-phase.js';
import { clientRecordingUrl, prepareRecordingStream } from './lib/sales-recording-stream.js';
import {
  PUBLIC_SALES_ORIGIN,
  buildLaptopPreviewEntry,
  buildMakerExportUrl,
  buildPreviewBundleUploadUrl,
  buildPublicSalesPreviewContractUrl,
  buildPublicSalesPreviewUrl,
  buildSalesPreviewPath,
  clientNeedsPublicPreviewSnapshot,
  applySalesPreviewSecurityHeaders,
  injectPreviewBaseHref,
  injectPreviewRobotsMeta,
  freezeRevolutionSliderHtml,
  injectSalesPreviewContractWidget,
  renderSalesPreviewSigningEmbed,
  isAllowedPreviewBridgeExportUrl,
  isPreviewCrawler,
  isPreviewProtectedPath,
  isAllowedPreviewBundleUploadUrl,
  isPrivateMakerUrl,
  lanAsoldiOriginFromMakerUrl,
  rewritePreviewAssetPaths,
  toPublicSalesPreviewUrl,
} from './lib/laptop-preview.js';
import { allowPreviewAcceptAttempt, ensurePreviewSigner, presentPreviewContract, previewSignAgreementsOk } from './lib/sales-preview-contract.js';
import {
  embedSrcFromRequest,
  isPreviewContractSlug,
  listSalesPreviewPagesCached,
  previewBaseFromRequestPath,
  previewPathAllowsSigningWithoutSite,
  previewWantsEmbed,
  renderSalesPreviewChrome,
  routeFromPreviewRelativePath,
} from './lib/sales-preview-pages.js';
import {
  buildEventSummary,
  createGoogleCalendarAuthUrl,
  deleteMeetingEvent,
  addGuestsToEvent,
  removeGuestsFromEvent,
  exchangeGoogleCalendarCode,
  firefliesNotetakerEmail,
  getGoogleCalendarStatus,
  isRealGoogleMeetLink,
  listConnectedAsoldiCalendarSources,
  meetCohostEmails,
  loadSalesCalendarWeek,
  prepareSalesCalendarEmbed,
  SALES_WEEK_CALENDAR_DISABLED,
  findConnectedCalendarAccountKeysByGoogleEmail,
  calendarIdForAccount,
  calendarKeysShareMailbox,
  calendarMailboxesMatch,
  resolveCalendarSyncAccountKey,
  resolveSalesCalendarPreviewAccountKey,
  resolveSalesCalendarWeekSources,
  shareGoogleCalendarToken,
  shouldForceCalendarRecreate,
  upsertMeetingEvent,
  upsertRecordedSalesActionEvent,
  upsertSalesReminderEvent,
  queryWorkshopFreeBusy,
  rememberCalendarAccountEmail,
  setCalendarAccountEmailLookup,
  addStaffGuestToEvent,
  meetHostReadiness,
} from './lib/google-calendar.js';
import { loadWorkshopNeedsDocument, patchWorkshopNeedLine, openNeedLines } from './lib/workshop-needs.js';
import { registerInternalProfileRoutes } from './lib/internal-profile/routes.js';
import { handleWorkshopGuideRequest } from './lib/workshop-guide/http.js';
import {
  backfillInboxReplies,
  fingerprintPdfBuffer,
  peekInboxMailbox,
  pendingContractCount,
  presentInboxBotStatus,
  presentInboxForClient,
  replayStagedElements,
  resolveInboxContractPath,
  tickInboxBot,
} from './lib/inbox-bot/index.js';
import { inboxStoreRevision, listInboxItems } from './lib/inbox-bot/store.js';
import {
  backfillRecognizedSignedContracts,
  linkSalesClientPortalFromAcceptance,
  markClientSoldFromSignedContract,
  runSignedContractBackfillOnce,
  storePreviewAcceptedContract,
} from './lib/sales-signed-contract.js';
import { flattenMakerUploadsForLibrary, makerProgressPatchFromHandoff, normalizeDeveloperQa } from './lib/developer-card.js';
import {
  ADMIN_DEVELOPER_OWNER_ID,
  adminDeveloperOption,
  canonicalDeveloperOwnerId,
  canAcceptDeveloperHandoff,
  canUploadDeveloperHandoff,
  canToggleDeveloperGoals,
  canWorkDevelopmentClient,
  developmentItemVisible,
  emptyDeveloperHandoff,
  planDeveloperReassign,
} from './lib/developer-assignment.js';
import { deleteDevHandoff, devHandoffZipPath, ensureDevHandoffDir } from './lib/dev-handoff-store.js';
import { DEVELOPER_PREVIEW_GOAL_KEYS, DEVELOPER_WIN_GOAL_KEYS, applyDeveloperGoalToggle } from './lib/developer-goals.js';
import { LOCAL_EDITOR_ORIGIN } from './lib/maker-editor-origin.js';
import {
  DAMIAN_WORKSHOP_CALENDAR_EMAIL,
  WORKSHOP_DURATION_MINUTES,
  buildWorkshopSyntheticMeetingClient,
  getWorkshopAction,
  normalizeWorkshopAction,
  syncWorkshopCalendar,
  tryBuildSalesWorkshopEmail,
  workshopEmailShouldSend,
  workshopInviteHostOk,
  workshopIsConfirmed,
  maybeSyncWorkshopGoalActionCalendars,
  pickDamianCalendarAccountKey,
  resolveDamianWorkshopAccountKey,
} from './lib/workshop-action.js';
import { ensureMeetRoomOpen, meetRoomAccessStatus, setMeetRoomAccess } from './lib/google-meet-access.js';
import { sendPreWorkshopAfterContractSigned } from './lib/workshop-prep-send.js';
import { gateMailLinesFor } from './lib/delivery-gate.js';
import {
  adminBoardViewerIsDamianMailbox,
  isAdminBoardCalendarQuery,
  resolveAdminBoardCalendarAccountKey,
} from './lib/workshop-booking.js';
import {
  getWorkshopRecord,
  mergeWorkshopRecord,
  normalizeIterationMeeting,
  ITERATION_DEFAULT_NAME,
} from './lib/workshop-record.js';
import { applyWorkshopGoalActionOp } from './lib/workshop-goal-timeline.js';
import {
  rejectActionAfterDueDate,
} from './lib/workshop-desk-actions.js';
import {
  stampWorkshopDeskEmail,
  workshopDeskEmailAutosendEnabled,
  workshopDeskEmailIsDue,
  workshopDeskEmailKindAutosends,
  workshopDeskEmailStampKey,
  workshopReminderClients,
  workshopReminderScheduleAt,
} from './lib/workshop-desk-emails.js';
import {
  generateWorkshopSummaryWithDeepSeek,
} from './lib/workshop-summary.js';
import {
  enqueueDeepgramJob,
  isDeepgramConfigured,
  mimeFromRecordingName,
  transcribePrerecordedBuffer,
} from './lib/deepgram-transcribe.js';
import {
  generateBookerPreviewSummaryWithDeepSeek,
  shouldEnqueueBookerPreview,
} from './lib/booker-preview-document.js';
import {
  applyWorkshopTranscriptToRecord,
} from './lib/workshop-project-document.js';
import { afterWorkshopTranscript } from './lib/workshop-after.js';
import {
  ITERATION_DURATION_MINUTES,
  buildIterationSyntheticMeetingClient,
  iterationEmailShouldSend,
  iterationInvitesClient,
  syncIterationCalendar,
  tryBuildSalesIterationEmail,
} from './lib/workshop-iteration.js';
import {
  appendWorkshopDeskNote,
  markIterationLogDone,
  readWorkshopNoteFile,
} from './lib/workshop-notes.js';
import {
  meetingIdForPurpose,
  meetingTranscriptPending,
  presentClientMeetings,
  storedTalkOf,
} from './lib/workshop-meetings.js';
import { requestWorkshopInvoice } from './lib/workshop-invoice.js';
import { renderGoogleCalendarOAuthResultHtml } from './lib/google-calendar-oauth-ui.js';
import {
  createClientGoogleAuthUrl,
  exchangeClientGoogleCode,
  getClientGoogleStatus,
  isClientGoogleConfigured,
  resolveClientGoogleRedirectUri,
} from './lib/client-google-auth.js';
import { mountClientAnalyticsRoutes } from './lib/client-analytics-http.js';
import { startMapsRankingLoop } from './lib/maps-ranking-scheduler.js';
import { blogQueuePublicConfig, startBlogQueueLoop } from './lib/seo-ops/blog-scheduler.js';
import {
  analyticsAccessFor,
  buildAnalyticsDashboard,
  findHubSiteForProfile,
  findProfileForSiteKey,
} from './lib/client-analytics-service.js';
import { analyticsGoalsFromBank } from './lib/analytics-insights.js';
import { buildLocalBlogBrief, LOCAL_BLOG_ENV, salesClientForSite } from './lib/local-blog-brief.js';
import {
  getStripe,
  isStripeConfigured,
  getPublishableKey,
  getWebhookSecret,
  getStripeCurrency,
  priceIdForPlan,
} from './lib/stripe.js';
import dotenv from 'dotenv';

dotenv.config();
applyPersistentProductionEnv();
// Forward compatibility: snapshot the delivery stores once per schema bump, before any code below writes to them.
try {
  runDeliverySchemaStartupSnapshot();
} catch (error) {
  console.error('[delivery] startup snapshot failed (will retry next boot):', error?.message || error);
}
// The delivery backfill runs at boot only when migrations.deliveryBackfill is dry-run or apply.
try {
  runDeliveryBackfillAtBoot();
} catch (error) {
  console.error('[delivery] backfill at boot failed:', error?.message || error);
}
console.log(`[mail] transport=${emailLib.resolveMailTransport()}`);

process.on('unhandledRejection', (reason) => {
  console.error('[process] unhandledRejection', reason);
});
process.on('uncaughtException', (error) => {
  console.error('[process] uncaughtException', error);
});

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const app = express();
// hcdn turns a 304 into ERR_HTTP2_PROTOCOL_ERROR. Refresh sends If-None-Match.
app.set('etag', false);

app.use((req, res, next) => {
  const started = Date.now();
  const cookie = req.headers.cookie || '';
  const dropped = cookieNamesToDrop(cookie);
  if (dropped.length) res.setHeader('Clear-Site-Data', '"cookies"');
  for (const name of dropped) {
    for (const line of expireCookieLines(name, req.hostname)) {
      if (line) res.append('Set-Cookie', line);
    }
  }
  res.on('finish', () => {
    noteHttpRequest({
      method: req.method,
      path: req.path,
      status: res.statusCode,
      ms: Date.now() - started,
      cookieBytes: cookieHeaderBytes(cookie),
      cookies: parseCookiePairs(cookie).map((pair) => ({ name: pair.name, bytes: pair.pairBytes })),
      dropped,
    });
  });
  next();
});
const PORT = process.env.PORT || 3000;
const distPath = join(__dirname, 'dist');
const publicPath = join(__dirname, 'public');
// Env wins unless it is a known default or shorter than 16; otherwise a random secret kept in <dataDir>/secrets/.
// Admin → Security can rotate the disk secret while the hub runs. Every hub process re-reads the
// file within a second, so tokens signed with the old secret stop everywhere. Signers (sign-ins,
// OAuth starts: hubSigningSecret) re-read it first, so no process signs with a replaced secret,
// and a verifier whose signature does not match re-reads it once (signatureMatchesHubSecret), so
// a token another process signed right after a rotation is accepted at once. Both re-reads are
// limited to ten a second per process.
const ADMIN_SECRET_HOLDER = createHubSecretHolder({
  envValue: process.env.ADMIN_SECRET,
  dataDir: getPersistentDataDir(),
  name: 'admin-secret',
  refreshMs: secretRefreshMs(),
});
const ADMIN_SECRET_SOURCE = { source: ADMIN_SECRET_HOLDER.source, envRejected: ADMIN_SECRET_HOLDER.envRejected };
/** The secret to sign a new token or OAuth state with (re-read from the file first). */
function hubSigningSecret() {
  return ADMIN_SECRET_HOLDER.get({ fresh: true });
}
/** sign(secret) → the expected signature; compared in constant time with the given one. */
function signatureMatchesHubSecret(given, sign) {
  return checkWithFreshSecret(ADMIN_SECRET_HOLDER, (secret) => safeEqual(sign(secret), given));
}
// One-time boot migrations (a reset of admin and staff sessions; see data/security-settings.js).
runTokenPolicyBootMigrations();
const loginLimiter = createHubLoginLimiter({ dataDir: getPersistentDataDir() });
// The address-keyed limits on public routes (forms, analytics, heartbeats, enrollment, CMS sign-in
// redeem) count each client with the same trusted-hop setting as the sign-in limits.
useClientAddressSettingsFrom(getPersistentDataDir());

function signToken(payload) {
  const data = JSON.stringify(stampTokenVersion(payload));
  const sig = createHmac('sha256', hubSigningSecret()).update(data).digest('hex');
  return Buffer.from(JSON.stringify({ data, sig })).toString('base64url');
}

function verifyToken(token) {
  try {
    const raw = JSON.parse(Buffer.from(token, 'base64url').toString());
    if (typeof raw?.sig !== 'string' || !raw.sig) return null;
    const data = String(raw.data);
    if (!signatureMatchesHubSecret(raw.sig, (secret) => createHmac('sha256', secret).update(data).digest('hex'))) return null;
    const payload = JSON.parse(raw.data);
    // Age (security-settings.json, default 30 days) plus revokedBefore and per-user tokenVersion.
    if (!isTokenAccepted(payload)) return null;
    return payload;
  } catch {
    return null;
  }
}

async function ensureAdminExists() {
  const admin = await store.getAdmin();
  if (admin) return;
  const username = process.env.ADMIN_USERNAME || 'asoldi.com';
  let password = String(process.env.ADMIN_PASSWORD || '').trim();
  if (!password) {
    // First boot without ADMIN_PASSWORD: random password, readable only on the server disk.
    password = readOrCreateDiskSecret(getPersistentDataDir(), 'initial-admin-password', 18);
    console.log('Admin created with a generated password in <dataDir>/secrets/initial-admin-password. Change it after first login.');
  }
  await store.setAdminCredentials(username, password);
}

// --- API (must be before static)
// Stripe webhook needs the raw, unparsed body to verify the signature, so it is
// registered before the global JSON body parser below.
app.post('/api/webhooks/stripe', express.raw({ type: 'application/json' }), handleStripeWebhook);
registerShopPaymentsWebhook(app);
app.post(
  '/api/webhooks/fathom',
  express.raw({ type: 'application/json', limit: '8mb' }),
  handleFathomWebhook
);
app.get('/api/webhooks/fathom', (_req, res) => {
  const configured = isFathomWebhookConfigured();
  res.status(configured ? 200 : 503).json({ ok: configured, service: 'fathom' });
});
app.post(
  '/api/webhooks/fireflies',
  express.raw({ type: 'application/json', limit: '8mb' }),
  handleFirefliesWebhook
);
// The running build: dist/build-info.json from the Vite build, else the git checkout; never the env.
const BUILD_INFO = readBuildInfo({ distDir: distPath, repoRoot: __dirname });
console.log(`[build] commit ${BUILD_INFO.commit ? BUILD_INFO.commit.slice(0, 12) : 'unknown'} (${BUILD_INFO.source})`);
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    uptime: Math.round(process.uptime()),
    safeMode: isSafeModeActive(),
    build: BUILD_INFO,
    http: httpRequestSummary(),
  });
});
app.post('/api/diag/browser', express.json({ limit: '32kb' }), (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  noteHttpRequest({
    method: 'BROWSER',
    path: String(body.path || '').slice(0, 180),
    status: 204,
    ms: 0,
    cookieBytes: Number(body.cookieBytes) || 0,
    cookies: Array.isArray(body.cookies) ? body.cookies.slice(0, 24) : [],
    dropped: [],
  });
  res.status(204).end();
});
app.get('/api/webhooks/fireflies', (_req, res) => {
  const configured = isFirefliesWebhookConfigured();
  const apiKey = Boolean(readFirefliesWebhookConfig().apiKey);
  res.status(configured ? 200 : 503).json({ ok: configured, service: 'fireflies', apiKey });
});

app.use(express.json({ limit: '2mb' }));

app.use((req, res, next) => {
  if (!isPreviewProtectedPath(req.path)) return next();
  applySalesPreviewSecurityHeaders(res);
  if (isPreviewCrawler(req.get('user-agent'))) {
    return res.status(403).type('text/plain').send('Preview is not available to crawlers.');
  }
  next();
});

// Rate limit forgot-password (5 per IP per 15 min)
const forgotPasswordAttempts = new Map();
function rateLimitForgotPassword(ip) {
  const now = Date.now();
  const window = 15 * 60 * 1000;
  const entries = forgotPasswordAttempts.get(ip) || [];
  const recent = entries.filter((t) => now - t < window);
  if (recent.length >= 5) return false;
  recent.push(now);
  forgotPasswordAttempts.set(ip, recent);
  return true;
}

app.post('/api/admin/login', async (req, res) => {
  const { username, password } = req.body || {};
  // Text only: anything else would make the password check throw and leave the request unanswered.
  if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
    return res.status(400).json({ message: 'Username and password required' });
  }
  const attempt = beginLogin(loginLimiter, req, res, `admin:${username}`);
  if (!attempt) return;
  const valid = await store.verifyAdmin(username, password);
  if (!valid) {
    attempt.fail();
    return res.status(401).json({ message: 'Invalid credentials' });
  }
  attempt.succeed();
  const token = signToken({ role: 'admin', username, at: Date.now() });
  res.json({ token });
});

function adminAuth(req, res, next) {
  const auth = req.headers.authorization;
  const token = auth && auth.startsWith('Bearer ') ? auth.slice(7) : null;
  const payload = token ? verifyToken(token) : null;
  if (!payload || payload.role !== 'admin') {
    return res.status(401).json({ message: 'Unauthorized' });
  }
  req.admin = payload;
  next();
}

const SALES_IMPORTS_ROOT = join(getPersistentDataDir(), 'sales-site-imports');
const SALES_REMINDER_POLL_MS = Number(process.env.SALES_REMINDER_POLL_MS || 60_000);
const SALES_EMAIL_AUTOSEND_ENABLED = String(process.env.SALES_EMAIL_AUTOSEND ?? '1') !== '0';
const DEFAULT_MAKER_LOCAL_URL = String(process.env.WEBSITE_MAKER_LOCAL_URL || 'http://192.168.68.92:3000').trim() || 'http://192.168.68.92:3000';
const CLOUDFLARED_WINDOWS_CANDIDATES = [
  'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
  'C:\\Program Files\\cloudflared\\cloudflared.exe',
];
const LOCAL_RECORDING_EXTENSIONS = new Set(['.wav', '.mp3', '.m4a', '.ogg', '.flac']);
let salesReminderLoopRunning = false;
let salesReminderInterval = null;
let workshopDeskEmailInterval = null;
let firefliesJoinInterval = null;
let firefliesLiveJoinKick = null;
let makerTunnelProcess = null;
let makerTunnelUrl = '';
let makerTunnelTargetUrl = '';
let makerTunnelStartedAt = '';
const SALES_MEETING_GEOCODE_MIN_INTERVAL_MS = Number(process.env.SALES_MEETING_GEOCODE_MIN_INTERVAL_MS || 1100);
const SALES_MEETING_GEOCODE_MAX_PER_REQUEST = Math.max(
  0,
  Number(process.env.SALES_MEETING_GEOCODE_MAX_PER_REQUEST || 0)
);
const SALES_MEETING_GEOCODE_NEGATIVE_TTL_MS = Number(
  process.env.SALES_MEETING_GEOCODE_NEGATIVE_TTL_MS || 24 * 60 * 60 * 1000
);
const SALES_GEOCODE_CACHE_PATH = join(getPersistentDataDir(), 'sales-meeting-geocode-cache.json');
const salesMeetingGeocodeCache = new Map();
let salesMeetingGeocodeCacheLoaded = false;
let salesMeetingGeocodePersistTimer = null;
let salesMeetingGeocodeLastRequestAt = 0;
let salesGeocodeWarmupRunning = false;
let salesGeocodeWarmupInterval = null;
const salesAddressBackfillTried = new Set();
const CLIENT_SOCIAL_DEV_MODE = String(process.env.CLIENT_SOCIAL_DEV_MODE || '1') !== '0';
const MYPHONER_WEBHOOK_SECRET = String(process.env.MYPHONER_WEBHOOK_SECRET || '').trim();
const MYPHONER_WEBHOOK_REPLAY_WINDOW_MS = Number(process.env.MYPHONER_WEBHOOK_REPLAY_WINDOW_MS || 120_000);
const MYPHONER_WEBHOOK_RECONCILE_ENABLED = String(process.env.MYPHONER_WEBHOOK_RECONCILE_ENABLED || '1') !== '0';
const MYPHONER_WEBHOOK_RECONCILE_MS = Number(process.env.MYPHONER_WEBHOOK_RECONCILE_MS || 10 * 60 * 1000);
const MYPHONER_DEFAULT_SALES_OWNER_KEY = sanitizeMyphonerDefaultOwnerKey(
  process.env.MYPHONER_DEFAULT_SALES_OWNER_KEY,
  MYPHONER_ADMIN_OWNER_KEY
);
const MYPHONER_AUTO_LINK_ENRICH_ENABLED = String(process.env.MYPHONER_AUTO_LINK_ENRICH || '1') !== '0';
const MYPHONER_AUTO_LINK_ENRICH_TIMEOUT_MS = Number(process.env.MYPHONER_AUTO_LINK_ENRICH_TIMEOUT_MS || 6000);
const MYPHONER_AUTO_LINK_SEARCH_CACHE_MS = Number(process.env.MYPHONER_AUTO_LINK_SEARCH_CACHE_MS || 6 * 60 * 60 * 1000);
const SERPAPI_ENGINE = sanitizeText(process.env.SERPAPI_ENGINE || 'google') || 'google';
// site:-queries regularly take >10s on SerpAPI; a short timeout silently drops the best results.
const SERPAPI_TIMEOUT_MS = Number(process.env.SERPAPI_TIMEOUT_MS || 15000);
// Default to Norwegian Google results for local business profile discovery.
const SERPAPI_HL = sanitizeText(process.env.SERPAPI_HL || 'no') || 'no';
const SERPAPI_GL = sanitizeText(process.env.SERPAPI_GL || 'no') || 'no';
const SERPAPI_MIN_INTERVAL_MS = Number(process.env.SERPAPI_MIN_INTERVAL_MS || 900);
const SERPAPI_RETRY_LIMIT = Number(process.env.SERPAPI_RETRY_LIMIT || 3);
const SERPAPI_RETRY_BACKOFF_MS = Number(process.env.SERPAPI_RETRY_BACKOFF_MS || 1200);
const SOCIAL_BRAVE_FALLBACK_ENABLED = String(process.env.SOCIAL_BRAVE_FALLBACK_ENABLED || '0') !== '0';
const SOCIAL_BRAVE_TIMEOUT_MS = Number(process.env.SOCIAL_BRAVE_TIMEOUT_MS || 3500);
const SOCIAL_BRAVE_MIN_INTERVAL_MS = Number(process.env.SOCIAL_BRAVE_MIN_INTERVAL_MS || 250);
const SOCIAL_BRAVE_MAX_LINKS = Number(process.env.SOCIAL_BRAVE_MAX_LINKS || 80);
// Stricter defaults: prefer empty over wrong Instagram/Facebook profiles.
// The effective min score also scales down for short business names (see selectBestSearchCandidate).
const MYPHONER_SOCIAL_CONFIDENCE_MIN_SCORE = Number(process.env.MYPHONER_SOCIAL_CONFIDENCE_MIN_SCORE || 4);
const MYPHONER_SOCIAL_CONFIDENCE_MIN_MARGIN = Number(process.env.MYPHONER_SOCIAL_CONFIDENCE_MIN_MARGIN || 2);
const MYPHONER_SOCIAL_CONFIDENCE_MIN_TOKEN_MATCHES = Number(process.env.MYPHONER_SOCIAL_CONFIDENCE_MIN_TOKEN_MATCHES || 2);
// Inventing handles from business names caused widespread wrong IG/FB links.
const MYPHONER_SOCIAL_FORCE_FILL_ENABLED = String(process.env.MYPHONER_SOCIAL_FORCE_FILL || '0') === '1';
const MYPHONER_LEAD_CATALOG_MAX_PAGES = Math.max(1, Number(process.env.MYPHONER_LEAD_CATALOG_MAX_PAGES || 25));
const MYPHONER_RECORDING_RETRY_MAX_ATTEMPTS = Math.max(3, Number(process.env.MYPHONER_RECORDING_RETRY_MAX_ATTEMPTS || 12));
const MYPHONER_RECORDING_RETRY_DELAYS_MS = String(process.env.MYPHONER_RECORDING_RETRY_DELAYS_MS || '15000,30000,60000,120000,300000,600000')
  .split(',')
  .map((entry) => Number(String(entry || '').trim()))
  .filter((entry) => Number.isFinite(entry) && entry >= 5_000);
const MYPHONER_RECORDING_DOWNLOAD_ENABLED = String(process.env.MYPHONER_RECORDING_DOWNLOAD_ENABLED || '1') !== '0';
const MYPHONER_RECORDING_PENDING_BATCH = Math.max(1, Number(process.env.MYPHONER_RECORDING_PENDING_BATCH || 20));
const SALES_LINK_BACKFILL_ENABLED = String(process.env.SALES_LINK_BACKFILL_ENABLED || '1') !== '0';
const SALES_LINK_BACKFILL_VERSION = sanitizeText(process.env.SALES_LINK_BACKFILL_VERSION || 'social-links-v7-proff-from-orgnr');
const SALES_LINK_BACKFILL_LIMIT = Number(process.env.SALES_LINK_BACKFILL_LIMIT || 0);
const SALES_MEETING_TIMEZONE = sanitizeText(process.env.GOOGLE_CALENDAR_TIMEZONE || 'Europe/Oslo') || 'Europe/Oslo';
const MYPHONER_RECORDINGS_DIR = path.join(getPersistentDataDir(), 'myphoner-recordings');
const MYPHONER_AUDIO_DIR = path.join(getPersistentDataDir(), 'myphoner-audio');
try {
  mkdirSync(MYPHONER_RECORDINGS_DIR, { recursive: true });
  mkdirSync(MYPHONER_AUDIO_DIR, { recursive: true });
} catch {
  // Directory is created again during startup / download paths.
}

function extraMyphonerAudioDirs() {
  const dirs = [];
  const seen = new Set([path.resolve(MYPHONER_AUDIO_DIR)]);
  const add = (dirPath) => {
    const resolved = path.resolve(dirPath);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    dirs.push(resolved);
  };
  add(path.join(homedir(), '.asoldi-website-data', 'myphoner-audio'));
  add(path.join(process.cwd(), '.asoldi-website-data', 'myphoner-audio'));
  add(path.join(process.cwd(), 'public', 'myphoner-audio'));
  const home = String(homedir() || '').replace(/\\/g, '/');
  const match = home.match(/^(\/home\/[^/]+)\/domains\//);
  if (match) add(path.join(match[1], '.asoldi-website-data', 'myphoner-audio'));
  return dirs;
}

function localRecordingSearchDirs() {
  return [
    MYPHONER_AUDIO_DIR,
    path.join(distPath, 'myphoner-audio'),
    path.join(__dirname, 'public', 'myphoner-audio'),
    path.join(__dirname, 'data', 'myphoner-audio'),
    ...extraMyphonerAudioDirs(),
  ];
}
let myphonerWebhookReconcileInterval = null;
let myphonerWebhookReconcileRunning = false;
let myphonerRecordingRetryRunning = false;
let myphonerRecordingRetryInterval = null;
const MYPHONER_RECORDING_RETRY_TICK_MS = Math.max(
  15_000,
  Number(process.env.MYPHONER_RECORDING_RETRY_TICK_MS || 30_000)
);
const pendingSalesLinkEnrichment = new Set();
const salesSearchCache = new Map();
let serpApiMissingKeyWarned = false;
let serpApiLastRequestAt = 0;
let serpApiRateLimitWarningAt = 0;
let braveSearchLastRequestAt = 0;
let salesLinkBackfillRunning = false;

// Derived from the shared tier catalog (lib/website-tiers.js) — same data as the client portal and /pricing.
const CLIENT_WEBSITE_PLANS = clientWebsitePlans();

function findWebsitePlan(planId) {
  return CLIENT_WEBSITE_PLANS.find((entry) => entry.id === sanitizeText(planId)) || null;
}

function sanitizeText(value = '') {
  return String(value ?? '').trim();
}

function nowIso() {
  return new Date().toISOString();
}

function defaultCheckoutLegalAcknowledgement(planId = '', planName = '') {
  return {
    termsAccepted: false,
    privacyAccepted: false,
    bindingAccepted: false,
    bindingMonths: 6,
    planId: sanitizeText(planId),
    planName: sanitizeText(planName),
    acceptedAt: '',
  };
}

function sanitizeCheckoutLegalAcknowledgement(input = {}, fallback = {}) {
  const base = {
    ...defaultCheckoutLegalAcknowledgement(),
    ...(fallback && typeof fallback === 'object' ? fallback : {}),
  };
  const source = input && typeof input === 'object' ? input : {};
  const bindingMonths = Number.parseInt(String(source.bindingMonths ?? base.bindingMonths ?? 0), 10);
  return {
    termsAccepted: parseBoolean(source.termsAccepted, Boolean(base.termsAccepted)),
    privacyAccepted: parseBoolean(source.privacyAccepted, Boolean(base.privacyAccepted)),
    bindingAccepted: parseBoolean(source.bindingAccepted, Boolean(base.bindingAccepted)),
    bindingMonths: Number.isFinite(bindingMonths) && bindingMonths > 0 ? bindingMonths : 0,
    planId: sanitizeText(source.planId || base.planId),
    planName: sanitizeText(source.planName || base.planName),
    acceptedAt: sanitizeText(source.acceptedAt || base.acceptedAt),
  };
}

function hasAcceptedCheckoutLegalAcknowledgement(legal, expectedPlanId = '') {
  const normalized = sanitizeCheckoutLegalAcknowledgement(legal);
  if (!normalized.termsAccepted || !normalized.privacyAccepted || !normalized.bindingAccepted) return false;
  if (normalized.bindingMonths < 6) return false;
  if (!normalized.acceptedAt) return false;
  const targetPlanId = sanitizeText(expectedPlanId);
  if (targetPlanId && sanitizeText(normalized.planId) !== targetPlanId) return false;
  return true;
}

function checkoutLegalConsentMessage() {
  return 'Du må godkjenne vilkår, personvern og 6 måneders bindingstid før checkout.';
}

function resolveRequestBaseUrl(req) {
  const fromEnv = normalizeHttpBaseUrl(process.env.APP_URL || '');
  if (fromEnv) return fromEnv;
  const forwardedProtoRaw = sanitizeText(req.headers['x-forwarded-proto'] || '');
  const forwardedProto = sanitizeText(forwardedProtoRaw.split(',')[0]).toLowerCase();
  const fallbackProto = sanitizeText(req.protocol || '').toLowerCase();
  const protocol = forwardedProto === 'https' || forwardedProto === 'http'
    ? forwardedProto
    : (fallbackProto === 'https' || fallbackProto === 'http' ? fallbackProto : 'https');
  const forwardedHostRaw = sanitizeText(req.headers['x-forwarded-host'] || '');
  const fallbackHostRaw = sanitizeText(req.get('host') || '');
  const host = sanitizeText((forwardedHostRaw || fallbackHostRaw).split(',')[0]);
  if (!host) return '';
  return normalizeHttpBaseUrl(`${protocol}://${host}`);
}

function normalizeStripeCurrency(value = '') {
  return sanitizeText(value).toLowerCase() || getStripeCurrency();
}

function parsePlanAmount(value = '') {
  const digits = String(value || '').replace(/[^\d]/g, '');
  const parsed = Number.parseInt(digits, 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

function withDeadline(promise, timeoutMs, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function unixToIso(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return '';
  return new Date(numeric * 1000).toISOString();
}

function planIdForStripePriceId(priceId = '') {
  const normalizedPriceId = sanitizeText(priceId);
  if (!normalizedPriceId) return '';
  for (const plan of CLIENT_WEBSITE_PLANS) {
    if (sanitizeText(priceIdForPlan(plan.id)) === normalizedPriceId) {
      return plan.id;
    }
  }
  return '';
}

function mapStripeInvoiceRecord(invoice = {}) {
  const amountPaid = Number(invoice.amount_paid || 0) / 100;
  const amountDue = Number(invoice.amount_due || 0) / 100;
  return {
    id: sanitizeText(invoice.id),
    number: sanitizeText(invoice.number),
    status: sanitizeText(invoice.status),
    paid: Boolean(invoice.paid),
    amountPaid: Number.isFinite(amountPaid) ? amountPaid : 0,
    amountDue: Number.isFinite(amountDue) ? amountDue : 0,
    currency: normalizeStripeCurrency(invoice.currency || ''),
    createdAt: unixToIso(invoice.created),
    dueAt: unixToIso(invoice.due_date),
    paidAt: unixToIso(invoice.status_transitions?.paid_at),
    hostedInvoiceUrl: sanitizeText(invoice.hosted_invoice_url),
    invoicePdf: sanitizeText(invoice.invoice_pdf),
  };
}

async function buildClientBillingOverview(profile = {}) {
  const payment = profile?.payment && typeof profile.payment === 'object' ? profile.payment : {};
  const selectedPlan = findWebsitePlan(payment.planId || profile?.websiteBuilder?.selectedPlanId);
  const summary = {
    status: sanitizeText(payment.status) || 'none',
    method: sanitizeText(payment.method),
    planId: sanitizeText(payment.planId || selectedPlan?.id || profile?.websiteBuilder?.selectedPlanId),
    planName: sanitizeText(payment.planName || selectedPlan?.name || profile?.websiteBuilder?.selectedPlanName),
    amount: Number(payment.amount) || parsePlanAmount(selectedPlan?.price || profile?.websiteBuilder?.selectedPlanPrice || ''),
    currency: normalizeStripeCurrency(payment.currency || ''),
    stripeCustomerId: sanitizeText(payment.stripeCustomerId),
    stripeSubscriptionId: sanitizeText(payment.stripeSubscriptionId),
    paidAt: sanitizeText(payment.paidAt),
    updatedAt: sanitizeText(payment.updatedAt),
    cancelAtPeriodEnd: parseBoolean(payment.cancelAtPeriodEnd, false),
    currentPeriodEnd: sanitizeText(payment.currentPeriodEnd),
    cancelAt: sanitizeText(payment.cancelAt),
    canceledAt: sanitizeText(payment.canceledAt),
  };

  let subscription = null;
  let invoices = [];
  let stripePortalAvailable = false;
  const warnings = [];

  if (isStripeConfigured()) {
    stripePortalAvailable = Boolean(summary.stripeCustomerId);
    try {
      const stripe = getStripe();
      if (summary.stripeCustomerId) {
        const invoiceList = await withDeadline(
          stripe.invoices.list({
            customer: summary.stripeCustomerId,
            limit: 30,
          }),
          8000,
          'Stripe-fakturaer svarte ikke i tide.'
        );
        invoices = Array.isArray(invoiceList?.data) ? invoiceList.data.map(mapStripeInvoiceRecord) : [];
      }
      if (summary.stripeSubscriptionId) {
        const stripeSub = await withDeadline(
          stripe.subscriptions.retrieve(summary.stripeSubscriptionId, {
            expand: ['items.data.price'],
          }),
          8000,
          'Stripe-abonnementet svarte ikke i tide.'
        );
        const priceId = sanitizeText(stripeSub?.items?.data?.[0]?.price?.id);
        const inferredPlanId = planIdForStripePriceId(priceId) || summary.planId;
        const inferredPlan = findWebsitePlan(inferredPlanId);
        subscription = {
          id: sanitizeText(stripeSub.id),
          status: sanitizeText(stripeSub.status),
          planId: inferredPlanId,
          planName: sanitizeText(inferredPlan?.name || summary.planName),
          priceId,
          cancelAtPeriodEnd: Boolean(stripeSub.cancel_at_period_end),
          currentPeriodEnd: unixToIso(stripeSub.current_period_end),
          cancelAt: unixToIso(stripeSub.cancel_at),
          canceledAt: unixToIso(stripeSub.canceled_at),
        };
        summary.status = subscription.status || summary.status;
        summary.planId = subscription.planId || summary.planId;
        summary.planName = subscription.planName || summary.planName;
        summary.cancelAtPeriodEnd = subscription.cancelAtPeriodEnd;
        summary.currentPeriodEnd = subscription.currentPeriodEnd;
        summary.cancelAt = subscription.cancelAt;
        summary.canceledAt = subscription.canceledAt || summary.canceledAt;
      }
    } catch (error) {
      warnings.push(sanitizeText(error?.message || 'Kunne ikke hente Stripe faktureringsdata.'));
    }
  }

  if (!invoices.length && payment.invoiceRequest && typeof payment.invoiceRequest === 'object') {
    const invoiceRequest = payment.invoiceRequest;
    invoices = [{
      id: 'invoice-request',
      number: 'Fakturaforespørsel',
      status: 'invoice_requested',
      paid: false,
      amountPaid: 0,
      amountDue: Number(summary.amount || 0),
      currency: summary.currency || getStripeCurrency(),
      createdAt: sanitizeText(invoiceRequest.requestedAt || summary.updatedAt),
      dueAt: '',
      paidAt: '',
      hostedInvoiceUrl: '',
      invoicePdf: '',
    }];
  }

  return {
    summary,
    subscription,
    invoices,
    stripePortalAvailable,
    warnings,
    availablePlans: CLIENT_WEBSITE_PLANS.map((plan) => ({
      id: plan.id,
      name: plan.name,
      price: plan.price,
      description: plan.description,
      isCurrent: plan.id === summary.planId,
      stripePriceConfigured: Boolean(sanitizeText(priceIdForPlan(plan.id))),
    })),
  };
}

function normalizePromotionCodeInput(value = '') {
  return sanitizeText(value).toUpperCase().replace(/\s+/g, '');
}

function normalizePromotionCodeLookupKey(value = '') {
  return normalizePromotionCodeInput(value).replace(/[^A-Z0-9]/g, '');
}

async function collectStripePromotionCodeCandidates(stripe, inputCode = '') {
  const rawCode = sanitizeText(inputCode);
  const normalizedCode = normalizePromotionCodeInput(rawCode);
  const lookupKey = normalizePromotionCodeLookupKey(rawCode);
  const seen = new Set();
  const candidates = [];

  const addCandidate = (promotionCode) => {
    const id = sanitizeText(promotionCode?.id);
    if (!id || seen.has(id)) return;
    seen.add(id);
    candidates.push(promotionCode);
  };

  const maybePromoId = /^promo_/i.test(rawCode) ? `promo_${rawCode.slice(6)}` : '';
  if (maybePromoId) {
    try {
      const direct = await stripe.promotionCodes.retrieve(maybePromoId, { expand: ['coupon'] });
      if (direct) addCandidate(direct);
    } catch {
      // Fall back to code-based lookup.
    }
  }

  async function addByCode(codeValue = '') {
    const nextCode = sanitizeText(codeValue);
    if (!nextCode) return;
    const list = await stripe.promotionCodes.list({
      code: nextCode,
      active: true,
      limit: 20,
      expand: ['data.coupon'],
    });
    const rows = Array.isArray(list?.data) ? list.data : [];
    for (const row of rows) addCandidate(row);
  }

  await addByCode(rawCode);
  if (normalizedCode && normalizedCode !== rawCode) {
    await addByCode(normalizedCode);
  }

  // Stripe's code filter can miss variants in some account/API-version setups.
  // Fallback to a bounded active-code scan and match by normalized comparison key.
  if (!candidates.length && lookupKey) {
    let startingAfter = '';
    for (let page = 0; page < 5; page += 1) {
      const batch = await stripe.promotionCodes.list({
        active: true,
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
        expand: ['data.coupon'],
      });
      const rows = Array.isArray(batch?.data) ? batch.data : [];
      for (const row of rows) {
        const rowCodeKey = normalizePromotionCodeLookupKey(row?.code || '');
        if (rowCodeKey && rowCodeKey === lookupKey) addCandidate(row);
      }
      if (candidates.length || !batch?.has_more || !rows.length) break;
      startingAfter = sanitizeText(rows[rows.length - 1]?.id);
      if (!startingAfter) break;
    }
  }

  return candidates;
}

function extractAllowedPlanIdsFromMetadata(metadata = {}) {
  const source = metadata && typeof metadata === 'object' ? metadata : {};
  const raw =
    sanitizeText(source.allowedPlanIds) ||
    sanitizeText(source.allowed_plan_ids) ||
    sanitizeText(source.planIds) ||
    sanitizeText(source.plan_ids);
  if (!raw) return new Set();
  return new Set(
    raw
      .split(/[,;|\s]+/)
      .map((entry) => sanitizeText(entry))
      .filter(Boolean)
  );
}

function isPromotionCodeAllowedForPlan(promotionCode, planId = '') {
  const targetPlanId = sanitizeText(planId);
  if (!targetPlanId) return true;
  const promoSet = extractAllowedPlanIdsFromMetadata(promotionCode?.metadata || {});
  if (promoSet.size && !promoSet.has(targetPlanId)) return false;
  const couponSet = extractAllowedPlanIdsFromMetadata(promotionCode?.coupon?.metadata || {});
  if (couponSet.size && !couponSet.has(targetPlanId)) return false;
  return true;
}

function computePromotionDiscountPreviewAmount({ coupon, amount = 0, currency = '' } = {}) {
  const safeAmount = Math.max(0, Math.round(Number(amount) || 0));
  if (!coupon || safeAmount <= 0) return 0;
  const percentOff = Number(coupon.percent_off || 0);
  if (Number.isFinite(percentOff) && percentOff > 0) {
    return Math.min(safeAmount, Math.round((safeAmount * percentOff) / 100));
  }
  const amountOffMinor = Number(coupon.amount_off || 0);
  if (!Number.isFinite(amountOffMinor) || amountOffMinor <= 0) return 0;
  const couponCurrency = normalizeStripeCurrency(coupon.currency || '');
  const targetCurrency = normalizeStripeCurrency(currency || '');
  if (couponCurrency && targetCurrency && couponCurrency !== targetCurrency) return 0;
  const amountOff = Math.max(0, Math.round(amountOffMinor / 100));
  return Math.min(safeAmount, amountOff);
}

async function resolveStripePromotionCodeForCheckout({
  code = '',
  planId = '',
  planName = '',
  amount = 0,
  currency = '',
  stripeCustomerId = '',
} = {}) {
  const normalizedCode = normalizePromotionCodeInput(code);
  if (!normalizedCode) {
    throw makeHttpError(400, 'Oppgi en rabattkode.');
  }
  if (!isStripeConfigured()) {
    throw makeHttpError(503, 'Rabattkode kan ikke valideres akkurat nå. Kortbetaling er ikke konfigurert.');
  }
  const stripe = getStripe();
  const candidates = await collectStripePromotionCodeCandidates(stripe, code);
  if (!candidates.length) {
    throw makeHttpError(404, 'Ugyldig rabattkode.');
  }

  const nowUnix = Math.floor(Date.now() / 1000);
  const normalizedPlanId = sanitizeText(planId);
  const normalizedCurrency = normalizeStripeCurrency(currency || '');
  const normalizedStripeCustomerId = sanitizeText(stripeCustomerId);
  const amountMinor = Math.max(0, Math.round(Number(amount || 0) * 100));
  let rejectionMessage = '';

  for (const promotionCode of candidates) {
    if (promotionCode?.active === false) {
      rejectionMessage = 'Rabattkoden er ikke aktiv.';
      continue;
    }
    const coupon = promotionCode?.coupon;
    if (!coupon || coupon.valid === false) {
      rejectionMessage = 'Rabattkoden er utløpt eller deaktivert.';
      continue;
    }
    if (promotionCode?.expires_at && Number(promotionCode.expires_at) <= nowUnix) {
      rejectionMessage = 'Rabattkoden er utløpt.';
      continue;
    }
    const restrictedCustomerId = sanitizeText(promotionCode?.customer);
    if (restrictedCustomerId && restrictedCustomerId !== normalizedStripeCustomerId) {
      rejectionMessage = 'Rabattkoden er knyttet til en annen kundeprofil.';
      continue;
    }
    if (!isPromotionCodeAllowedForPlan(promotionCode, normalizedPlanId)) {
      rejectionMessage = 'Rabattkoden gjelder ikke valgt plan.';
      continue;
    }

    const restrictions = promotionCode?.restrictions || {};
    const minimumAmount = Number(restrictions.minimum_amount || 0);
    const minimumAmountCurrency = normalizeStripeCurrency(restrictions.minimum_amount_currency || '');
    if (minimumAmount > 0) {
      if (minimumAmountCurrency && normalizedCurrency && minimumAmountCurrency !== normalizedCurrency) {
        rejectionMessage = 'Rabattkoden bruker en annen valuta enn valgt plan.';
        continue;
      }
      if (amountMinor < minimumAmount) {
        rejectionMessage = 'Rabattkoden krever høyere ordrebeløp.';
        continue;
      }
    }

    const discountAmount = computePromotionDiscountPreviewAmount({
      coupon,
      amount,
      currency: normalizedCurrency,
    });
    const percentOff = Number(coupon.percent_off || 0);
    const amountOffMinor = Number(coupon.amount_off || 0);
    const amountOff = Number.isFinite(amountOffMinor) && amountOffMinor > 0
      ? Math.max(0, Math.round(amountOffMinor / 100))
      : 0;
    const label = percentOff > 0
      ? `${Math.round(percentOff)}% rabatt`
      : amountOff > 0
        ? `${amountOff},- rabatt`
        : sanitizeText(coupon.name) || 'Rabattkode';

    return {
      code: normalizePromotionCodeInput(promotionCode?.code || normalizedCode),
      promotionCodeId: sanitizeText(promotionCode?.id),
      couponId: sanitizeText(coupon.id),
      label,
      percentOff: percentOff > 0 ? percentOff : 0,
      amountOff,
      currency: normalizedCurrency,
      discountAmount,
      totalAmount: Math.max(0, Math.round(Number(amount || 0) - discountAmount)),
      planId: normalizedPlanId,
      planName: sanitizeText(planName),
      appliedAt: nowIso(),
    };
  }

  throw makeHttpError(400, rejectionMessage || 'Rabattkoden kan ikke brukes på valgt plan.');
}

function mapStripeCheckoutSessionError(error, planName = '') {
  const code = sanitizeText(error?.code).toLowerCase();
  const type = sanitizeText(error?.type || error?.rawType).toLowerCase();
  const message = sanitizeText(error?.message);
  const safePlanName = sanitizeText(planName) || 'valgt plan';

  if (code === 'resource_missing' && /price/i.test(message)) {
    return {
      status: 503,
      code: 'stripe-price-missing',
      message: `Stripe-pris for ${safePlanName} finnes ikke. Oppdater prisoppsettet i Stripe.`,
    };
  }
  if (code === 'resource_missing' && /customer/i.test(message)) {
    return {
      status: 409,
      code: 'stripe-customer-missing',
      message: 'Tidligere betalingsprofil ble ikke funnet hos Stripe. Oppdater siden og prøv igjen.',
    };
  }
  if (type === 'stripeauthenticationerror' || code === 'authentication_error') {
    return {
      status: 503,
      code: 'stripe-auth-error',
      message: 'Stripe-autentisering feilet. Sjekk STRIPE_SECRET_KEY og prøv igjen.',
    };
  }
  if (
    type === 'stripeinvalidrequesterror' &&
    (/return_url/i.test(message) || /https/i.test(message))
  ) {
    return {
      status: 503,
      code: 'stripe-return-url-invalid',
      message: 'Betalingsretur-URL er ugyldig. Sett APP_URL til riktig https-domene.',
    };
  }
  if (type === 'stripeinvalidrequesterror' && /ui_mode/i.test(message)) {
    return {
      status: 503,
      code: 'stripe-ui-mode-invalid',
      message: 'Stripe checkout-oppsettet er utdatert. Kontakt support og prøv igjen om et øyeblikk.',
    };
  }
  if (
    type === 'stripeinvalidrequesterror' &&
    (/recurring/i.test(message) || /one_time/i.test(message) || /mode/i.test(message))
  ) {
    return {
      status: 503,
      code: 'stripe-price-mode-mismatch',
      message: `Stripe-pris for ${safePlanName} må være en aktiv månedlig abonnementspris.`,
    };
  }
  if (type === 'stripeinvalidrequesterror' || code === 'parameter_missing' || code === 'parameter_invalid_empty') {
    return {
      status: 400,
      code: 'stripe-invalid-request',
      message: 'Betalingsforespørselen mangler nødvendig data. Velg plan på nytt og prøv igjen.',
    };
  }
  return {
    status: 500,
    code: 'stripe-session-create-failed',
    message: 'Kunne ikke starte betaling. Prøv igjen eller velg faktura.',
  };
}

function shouldRetryWithoutStripeCustomer(error) {
  const code = sanitizeText(error?.code).toLowerCase();
  const type = sanitizeText(error?.type || error?.rawType).toLowerCase();
  const message = sanitizeText(error?.message).toLowerCase();
  if (code === 'resource_missing' && /customer/.test(message)) return true;
  if (type === 'stripeinvalidrequesterror' && /customer/.test(message) && /no such/.test(message)) return true;
  return false;
}

function resolveClientCheckoutPlan(profile = {}) {
  const builder = profile?.websiteBuilder && typeof profile.websiteBuilder === 'object'
    ? profile.websiteBuilder
    : {};
  const type = sanitizeText(builder.selectedPlanType) || 'standard';
  if (type === 'custom') {
    const custom = profile?.customWebsitePlan && typeof profile.customWebsitePlan === 'object'
      ? profile.customWebsitePlan
      : {};
    const planId = sanitizeText(builder.selectedPlanId || custom.id || 'custom-website-plan');
    const planName = sanitizeText(custom.title || custom.name || builder.selectedPlanName) || 'Din nettside plan';
    const monthly = typeof custom.monthlyPrice === 'number'
      ? custom.monthlyPrice
      : parsePlanAmount(custom.monthlyPrice || builder.selectedPlanPrice || '');
    return {
      type,
      planId,
      planName,
      amount: Number.isFinite(Number(monthly)) ? Number(monthly) : 0,
    };
  }

  const selectedPlan = findWebsitePlan(builder.selectedPlanId);
  if (!selectedPlan) {
    throw makeHttpError(400, 'Ingen gyldig plan valgt. Velg plan først.');
  }
  return {
    type,
    planId: selectedPlan.id,
    planName: selectedPlan.name,
    amount: parsePlanAmount(selectedPlan.price),
  };
}

function normalizeMeetingPlaceKey(value = '') {
  return sanitizeText(value).toLowerCase().replace(/\s+/g, ' ');
}

function waitMs(ms = 0) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function persistSalesGeocodeCache() {
  try {
    const places = {};
    for (const [key, value] of salesMeetingGeocodeCache.entries()) {
      if (!key) continue;
      places[key] = value;
    }
    writeFileSync(SALES_GEOCODE_CACHE_PATH, JSON.stringify({ places }, null, 2), 'utf8');
  } catch {
    // Cache persistence is best-effort; map pins still work from memory.
  }
}

function schedulePersistSalesGeocodeCache() {
  if (salesMeetingGeocodePersistTimer) return;
  salesMeetingGeocodePersistTimer = setTimeout(() => {
    salesMeetingGeocodePersistTimer = null;
    persistSalesGeocodeCache();
  }, 400);
}

function ensureSalesGeocodeCacheLoaded() {
  if (salesMeetingGeocodeCacheLoaded) return;
  salesMeetingGeocodeCacheLoaded = true;
  if (!existsSync(SALES_GEOCODE_CACHE_PATH)) return;
  try {
    const parsed = JSON.parse(readFileSync(SALES_GEOCODE_CACHE_PATH, 'utf8'));
    const places = parsed?.places && typeof parsed.places === 'object' ? parsed.places : parsed;
    if (!places || typeof places !== 'object') return;
    for (const [key, value] of Object.entries(places)) {
      const cacheKey = normalizeMeetingPlaceKey(key);
      if (!cacheKey) continue;
      if (value && value.failed) {
        salesMeetingGeocodeCache.set(cacheKey, {
          failed: true,
          updatedAt: sanitizeText(value.updatedAt) || nowIso(),
        });
        continue;
      }
      const latitude = Number(value?.latitude);
      const longitude = Number(value?.longitude);
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) continue;
      salesMeetingGeocodeCache.set(cacheKey, {
        latitude,
        longitude,
        displayName: sanitizeText(value?.displayName) || cacheKey,
        updatedAt: sanitizeText(value?.updatedAt) || nowIso(),
      });
    }
  } catch {
    // Ignore a corrupt cache file and rebuild from Nominatim.
  }
}

function readCachedGeocode(cacheKey = '') {
  ensureSalesGeocodeCacheLoaded();
  const key = normalizeMeetingPlaceKey(cacheKey);
  if (!key || !salesMeetingGeocodeCache.has(key)) return { status: 'miss' };
  const entry = salesMeetingGeocodeCache.get(key);
  if (entry?.failed) {
    const failedAt = Date.parse(String(entry.updatedAt || ''));
    const age = Number.isFinite(failedAt) ? Date.now() - failedAt : Number.POSITIVE_INFINITY;
    if (age < SALES_MEETING_GEOCODE_NEGATIVE_TTL_MS) return { status: 'failed' };
    salesMeetingGeocodeCache.delete(key);
    return { status: 'miss' };
  }
  const latitude = Number(entry?.latitude);
  const longitude = Number(entry?.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    salesMeetingGeocodeCache.delete(key);
    return { status: 'miss' };
  }
  return { status: 'ok', value: entry };
}

function storeCachedGeocode(cacheKey = '', value) {
  const key = normalizeMeetingPlaceKey(cacheKey);
  if (!key) return;
  salesMeetingGeocodeCache.set(key, value);
  schedulePersistSalesGeocodeCache();
}

function compactMapLocationText(value = '') {
  const raw = sanitizeText(value).replace(/\uFFFD/g, '');
  if (!raw) return '';
  const lowered = raw.toLowerCase();
  if (
    lowered === 'online' ||
    lowered === 'google meet' ||
    lowered === 'zoom' ||
    lowered === 'teams' ||
    lowered === 'meet' ||
    lowered === 'n/a' ||
    lowered === 'na' ||
    lowered === 'none' ||
    lowered === 'null' ||
    lowered === 'unknown' ||
    lowered === 'not found'
  ) {
    return '';
  }
  if (/^(https?:\/\/)?(meet\.google|zoom\.us|teams\.microsoft)/i.test(raw)) return '';
  return raw;
}

function resolveSalesClientMapQuery(client = {}) {
  const address = compactMapLocationText(client?.meetingPlace);
  if (address) {
    return { query: address, label: address, source: 'address' };
  }
  const name = sanitizeText(client?.businessName);
  if (!name) return null;
  return { query: `${name}, Norge`, label: name, source: 'businessName' };
}

async function fetchJsonWithTimeout(url, { headers = {}, timeoutMs = 6000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1000, Number(timeoutMs) || 6000));
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    if (!response.ok) return null;
    return await response.json().catch(() => null);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function coordsFromPayload(latitude, longitude, displayName, query) {
  const lat = Number(latitude);
  const lon = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return {
    latitude: lat,
    longitude: lon,
    displayName: sanitizeText(displayName) || sanitizeText(query),
    updatedAt: nowIso(),
  };
}

async function geocodeViaKartverket(query = '') {
  const q = sanitizeText(query);
  if (!q) return null;
  const params = new URLSearchParams({
    sok: q,
    fuzzy: 'true',
    treffPerSide: '1',
  });
  const payload = await fetchJsonWithTimeout(`https://ws.geonorge.no/adresser/v1/sok?${params.toString()}`, {
    timeoutMs: 5000,
    headers: { Accept: 'application/json' },
  });
  const first = Array.isArray(payload?.adresser) ? payload.adresser[0] : null;
  const point = first?.representasjonspunkt || {};
  const label = [sanitizeText(first?.adressetekst), sanitizeText(first?.postnummer), sanitizeText(first?.poststed)]
    .filter(Boolean)
    .join(', ');
  return coordsFromPayload(point.lat, point.lon, label, q);
}

async function geocodeViaNominatim(query = '', { countrycodes = '' } = {}) {
  const q = sanitizeText(query);
  if (!q) return null;
  const minInterval = Math.max(0, SALES_MEETING_GEOCODE_MIN_INTERVAL_MS);
  const elapsedSinceLast = Date.now() - salesMeetingGeocodeLastRequestAt;
  if (elapsedSinceLast < minInterval) {
    await waitMs(minInterval - elapsedSinceLast);
  }
  salesMeetingGeocodeLastRequestAt = Date.now();
  const params = new URLSearchParams({
    q,
    format: 'jsonv2',
    limit: '1',
    addressdetails: '0',
  });
  if (countrycodes) params.set('countrycodes', countrycodes);
  const payload = await fetchJsonWithTimeout(`https://nominatim.openstreetmap.org/search?${params.toString()}`, {
    timeoutMs: 6000,
    headers: {
      Accept: 'application/json',
      'Accept-Language': 'nb',
      'User-Agent': 'AsoldiSalesMap/1.0 (+https://asoldi.com)',
    },
  });
  const first = Array.isArray(payload) ? payload[0] : null;
  return coordsFromPayload(first?.lat, first?.lon, first?.display_name, q);
}

async function geocodeViaPhoton(query = '') {
  const q = sanitizeText(query);
  if (!q) return null;
  const params = new URLSearchParams({
    q,
    limit: '1',
    lang: 'en',
  });
  const payload = await fetchJsonWithTimeout(`https://photon.komoot.io/api/?${params.toString()}`, {
    timeoutMs: 6000,
    headers: { Accept: 'application/json' },
  });
  const first = Array.isArray(payload?.features) ? payload.features[0] : null;
  const coords = Array.isArray(first?.geometry?.coordinates) ? first.geometry.coordinates : [];
  const lon = coords[0];
  const lat = coords[1];
  const props = first?.properties && typeof first.properties === 'object' ? first.properties : {};
  const label = [props.name, props.street, props.postcode, props.city, props.country].filter(Boolean).join(', ');
  return coordsFromPayload(lat, lon, label, q);
}

async function geocodeMeetingPlace(place = '', { allowNetwork = true } = {}) {
  const meetingPlace = sanitizeText(place);
  if (!meetingPlace) return null;
  const cacheKey = normalizeMeetingPlaceKey(meetingPlace);
  const cached = readCachedGeocode(cacheKey);
  if (cached.status === 'ok') return cached.value;
  if (cached.status === 'failed') return null;
  if (!allowNetwork) return undefined;

  const attempts = [];
  if (/\d/.test(meetingPlace)) {
    attempts.push(() => geocodeViaKartverket(meetingPlace));
  }
  attempts.push(() => geocodeViaNominatim(meetingPlace, { countrycodes: 'no' }));
  attempts.push(() => geocodeViaNominatim(`${meetingPlace}, Norge`, { countrycodes: 'no' }));
  attempts.push(() => geocodeViaPhoton(meetingPlace));
  let networkFailed = false;
  for (const attempt of attempts) {
    try {
      const geocoded = await attempt();
      if (geocoded) {
        storeCachedGeocode(cacheKey, geocoded);
        return geocoded;
      }
    } catch {
      networkFailed = true;
    }
  }
  if (networkFailed) return undefined;
  storeCachedGeocode(cacheKey, { failed: true, updatedAt: nowIso() });
  return null;
}

function collectUniqueSalesMapPlaces(clients = []) {
  const uniquePlaces = new Map();
  for (const client of Array.isArray(clients) ? clients : []) {
    const resolved = resolveSalesClientMapQuery(client);
    if (!resolved?.query) continue;
    const key = normalizeMeetingPlaceKey(resolved.query);
    if (!key || uniquePlaces.has(key)) continue;
    uniquePlaces.set(key, resolved.query);
  }
  return uniquePlaces;
}

async function backfillOneMissingSalesAddress() {
  const clients = sales.getSalesClients();
  const target = clients.find((client) => {
    const id = sanitizeText(client?.id);
    if (!id || salesAddressBackfillTried.has(id)) return false;
    if (compactMapLocationText(client?.meetingPlace)) return false;
    return Boolean(sanitizeText(client?.businessName));
  });
  if (!target) return false;
  salesAddressBackfillTried.add(sanitizeText(target.id));
  try {
    const orgnr = extractOrganizationNumberFromClientRecord(target);
    let entity = orgnr ? await lookupBrregEntityByOrganizationNumber(orgnr) : null;
    if (!compactMapLocationText(entity?.address)) {
      const candidates = await searchBrregBusinesses(target.businessName).catch(() => []);
      entity = selectBrregCandidateByBusinessName(candidates, target.businessName, '') || entity;
    }
    const address = compactMapLocationText(entity?.address);
    if (!address) return true;
    sales.updateSalesClient(target.id, { meetingPlace: address });
    return true;
  } catch {
    return true;
  }
}

async function warmSalesGeocodeCache() {
  if (salesGeocodeWarmupRunning) return;
  salesGeocodeWarmupRunning = true;
  try {
    const uniquePlaces = collectUniqueSalesMapPlaces(sales.getSalesClients());
    let geocodedOne = false;
    for (const [key, place] of uniquePlaces.entries()) {
      if (readCachedGeocode(key).status !== 'miss') continue;
      await geocodeMeetingPlace(place, { allowNetwork: true });
      geocodedOne = true;
      break;
    }
    if (!geocodedOne) await backfillOneMissingSalesAddress();
  } catch {
    // Background geocoding should never take down the server.
  } finally {
    salesGeocodeWarmupRunning = false;
  }
}

function startSalesGeocodeWarmupLoop() {
  if (salesGeocodeWarmupInterval) return;
  ensureSalesGeocodeCacheLoaded();
  void warmSalesGeocodeCache();
  salesGeocodeWarmupInterval = setInterval(() => {
    void warmSalesGeocodeCache();
  }, 60_000);
}

function healStaleLocalMakerPort(value = '') {
  const raw = String(value || '').trim();
  if (!raw) return '';
  // Maker always listens on :3000 locally. Remap any legacy :4000 origin so
  // Sales create-run / import never tries the dead port again.
  return raw.replace(
    /^(https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)):4000(?=$|[/?#])/i,
    '$1:3000'
  );
}

function normalizeHttpBaseUrl(value = '') {
  const raw = sanitizeText(healStaleLocalMakerPort(value));
  if (!raw) return '';
  const withProtocol = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(raw) ? raw : `https://${raw}`;
  try {
    const parsed = new URL(withProtocol);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    const cleanPath = String(parsed.pathname || '').replace(/\/+$/, '');
    const originAndPath = `${parsed.protocol}//${parsed.host}${cleanPath}`;
    return healStaleLocalMakerPort(originAndPath);
  } catch {
    return '';
  }
}

function normalizeHttpOrigin(value = '') {
  const normalized = normalizeHttpBaseUrl(value);
  if (!normalized) return '';
  try {
    const parsed = new URL(normalized);
    return healStaleLocalMakerPort(`${parsed.protocol}//${parsed.host}`);
  } catch {
    return '';
  }
}

function resolveCloudflaredBinary() {
  const envPath = sanitizeText(process.env.CLOUDFLARED_BIN);
  if (envPath && existsSync(envPath)) return envPath;

  const candidates = new Set(CLOUDFLARED_WINDOWS_CANDIDATES);
  const programFilesX86 = sanitizeText(process.env['ProgramFiles(x86)']);
  const programFiles = sanitizeText(process.env.ProgramFiles);
  const localAppData = sanitizeText(process.env.LOCALAPPDATA);
  const userProfile = sanitizeText(process.env.USERPROFILE);
  if (programFilesX86) candidates.add(`${programFilesX86}\\cloudflared\\cloudflared.exe`);
  if (programFiles) candidates.add(`${programFiles}\\cloudflared\\cloudflared.exe`);
  if (programFiles) candidates.add(`${programFiles}\\Cloudflare\\Cloudflared\\cloudflared.exe`);
  if (localAppData) candidates.add(`${localAppData}\\Programs\\cloudflared\\cloudflared.exe`);
  candidates.add('C:\\ProgramData\\chocolatey\\bin\\cloudflared.exe');
  if (userProfile) candidates.add(`${userProfile}\\scoop\\shims\\cloudflared.exe`);
  if (userProfile) candidates.add(`${userProfile}\\.cloudflared\\cloudflared.exe`);

  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }

  if (process.platform === 'win32') {
    try {
      const probe = spawnSync('where.exe', ['cloudflared'], {
        encoding: 'utf8',
        windowsHide: true,
      });
      const hits = String(probe.stdout || '')
        .split(/\r?\n/)
        .map((entry) => entry.trim())
        .filter(Boolean);
      for (const hit of hits) {
        if (existsSync(hit)) return hit;
      }
    } catch {
      // Ignore detection failures and continue to generic probe.
    }
  } else {
    try {
      const probe = spawnSync('which', ['cloudflared'], {
        encoding: 'utf8',
      });
      const hit = String(probe.stdout || '').split(/\r?\n/).map((entry) => entry.trim()).find(Boolean);
      if (hit && existsSync(hit)) return hit;
    } catch {
      // Ignore detection failures and continue to generic probe.
    }
  }

  try {
    const probe = spawnSync('cloudflared', ['--version'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (probe.status === 0) return 'cloudflared';
  } catch {
    // No-op
  }
  return '';
}

async function stopMakerTunnelProcess() {
  const child = makerTunnelProcess;
  if (!child || child.killed) {
    makerTunnelProcess = null;
    return;
  }
  await new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const timeout = setTimeout(done, 4000);
    child.once('exit', () => {
      clearTimeout(timeout);
      done();
    });
    try {
      if (process.platform === 'win32' && child.pid) {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        killer.once('error', () => done());
      } else {
        child.kill('SIGTERM');
      }
    } catch {
      done();
    }
  });
  makerTunnelProcess = null;
}

async function restartMakerTunnel(targetUrl = DEFAULT_MAKER_LOCAL_URL) {
  assertSafeModeAllows('publicTunnel', 'cloudflared tunnel');
  const normalizedTarget = normalizeHttpBaseUrl(targetUrl) || DEFAULT_MAKER_LOCAL_URL;
  await stopMakerTunnelProcess();

  const binary = resolveCloudflaredBinary();
  if (!binary) {
    throw new Error(
      'cloudflared was not found on this backend host. Install cloudflared, or set CLOUDFLARED_BIN to the executable path. If you are using a hosted backend, start this from your local backend to create a local tunnel.'
    );
  }
  return await new Promise((resolve, reject) => {
    const child = spawn(binary, ['tunnel', '--url', normalizedTarget], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    makerTunnelProcess = child;
    let settled = false;
    let outputBuffer = '';

    const finishSuccess = (url) => {
      if (settled) return;
      settled = true;
      makerTunnelUrl = url;
      globalThis.__asoldiMakerTunnelUrl = url;
      makerTunnelTargetUrl = normalizedTarget;
      makerTunnelStartedAt = new Date().toISOString();
      resolve({
        url,
        targetUrl: normalizedTarget,
        startedAt: makerTunnelStartedAt,
      });
    };

    const finishError = (message) => {
      if (settled) return;
      settled = true;
      if (makerTunnelProcess === child) makerTunnelProcess = null;
      try {
        if (!child.killed) child.kill();
      } catch {
        // Ignore cleanup errors.
      }
      reject(new Error(message));
    };

    const onData = (chunk) => {
      const text = String(chunk || '');
      if (!text) return;
      outputBuffer = `${outputBuffer}${text}`;
      if (outputBuffer.length > 12_000) outputBuffer = outputBuffer.slice(-12_000);
      const matches = outputBuffer.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/ig);
      if (matches?.length) finishSuccess(matches[matches.length - 1]);
    };

    const timeout = setTimeout(() => {
      finishError('Timed out waiting for cloudflared to provide a tunnel URL.');
    }, 25_000);

    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.once('error', (error) => {
      clearTimeout(timeout);
      if (error?.code === 'ENOENT') {
        finishError(
          `Failed to start cloudflared: executable not found (${binary}). Install cloudflared or set CLOUDFLARED_BIN.`
        );
        return;
      }
      finishError(`Failed to start cloudflared: ${error.message}`);
    });
    child.once('exit', (code) => {
      clearTimeout(timeout);
      if (!settled) {
        finishError(`cloudflared exited before creating a tunnel URL (exit code ${code ?? 'unknown'}).`);
      } else if (makerTunnelProcess === child) {
        makerTunnelProcess = null;
      }
    });
  });
}

function normalizeMeetingMode(value) {
  const raw = sanitizeText(value).toLowerCase();
  if (
    raw === 'in-person' ||
    raw === 'in_person' ||
    raw === 'inperson' ||
    raw === 'physical' ||
    raw === 'fysisk' ||
    raw === 'irl'
  ) {
    return 'in-person';
  }
  return 'online';
}

function parseBoolean(value, fallback = false) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const raw = value.toLowerCase().trim();
    if (raw === 'true' || raw === '1' || raw === 'yes' || raw === 'on') return true;
    if (raw === 'false' || raw === '0' || raw === 'no' || raw === 'off') return false;
  }
  if (typeof value === 'number') return value !== 0;
  return fallback;
}

function sanitizeSegment(value = '', fallback = 'site') {
  const cleaned = sanitizeText(value)
    .toLowerCase()
    .replace(/[^\w.-]+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '');
  return cleaned || fallback;
}

function isValidIsoDate(value) {
  const ms = new Date(value).getTime();
  return Number.isFinite(ms);
}

function normalizeEmail(value = '') {
  return sanitizeText(value).toLowerCase();
}

function isValidEmail(value = '') {
  const email = normalizeEmail(value);
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function isSyntheticMyphonerFallbackEmail(value = '') {
  const email = normalizeEmail(value);
  return /^lead-\d+@no-email\.asoldi$/.test(email);
}

function isMissingEmailPlaceholder(value = '') {
  const email = normalizeEmail(value);
  return ['', 'not found', 'n/a', 'na', 'none', 'unknown'].includes(email);
}

function isLikelyTestEmail(value = '') {
  const email = normalizeEmail(value);
  if (!email) return false;
  if (isSyntheticMyphonerFallbackEmail(email)) return true;
  if (/(?:^|@)(?:example\.com|example\.org|example\.net|test\.com|mailinator\.com)$/i.test(email)) return true;
  const [localPart = ''] = email.split('@');
  return /(?:^|[-_.])(test|demo|sample|fake|qa|no-?reply|noreply)(?:[-_.]|\d|$)/i.test(localPart);
}

function hasPreferredEmailContext(text = '') {
  return /\b(?:bruk\s+denne|use\s+this|primary|preferred|hoved|main)\b/i.test(String(text || ''));
}

function hasBlockedEmailContext(text = '') {
  return /\b(?:ikke\s+bruk|ikke\s+denne|do\s+not\s+use|don't\s+use|not\s+use)\b/i.test(String(text || ''));
}

function extractEmailCandidatesFromText(text = '') {
  const raw = String(text || '').replace(/\uFFFD/g, ' ');
  if (!raw) return [];
  const emailRegex = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
  const seen = new Set();
  const candidates = [];
  for (const match of raw.matchAll(emailRegex)) {
    const candidate = normalizeEmail(match[0] || '');
    if (!candidate || !isValidEmail(candidate) || seen.has(candidate)) continue;
    const index = Number(match.index || 0);
    const windowStart = Math.max(0, index - 80);
    const windowEnd = Math.min(raw.length, index + candidate.length + 80);
    const context = raw.slice(windowStart, windowEnd);
    candidates.push({
      email: candidate,
      preferred: hasPreferredEmailContext(context),
      blocked: hasBlockedEmailContext(context),
    });
    seen.add(candidate);
  }
  return candidates;
}

function pickBestEmailFromText(text = '') {
  const candidates = extractEmailCandidatesFromText(text);
  if (!candidates.length) return '';
  const preferred = candidates.find((entry) => entry.preferred && !entry.blocked && !isLikelyTestEmail(entry.email));
  if (preferred) return preferred.email;
  const firstGood = candidates.find((entry) => !entry.blocked && !isLikelyTestEmail(entry.email));
  if (firstGood) return firstGood.email;
  return '';
}

function normalizePhoneCandidate(value = '') {
  const raw = sanitizeText(value);
  if (!raw) return '';
  const compact = raw.replace(/[^\d+]/g, '');
  if (!compact) return '';
  const normalized = compact.startsWith('00') ? `+${compact.slice(2)}` : compact;
  const digitsOnly = normalized.replace(/\D/g, '');
  if (digitsOnly.length < 8 || digitsOnly.length > 15) return '';
  return normalized;
}

function extractPhoneCandidatesFromText(text = '') {
  const raw = String(text || '').replace(/\uFFFD/g, ' ');
  if (!raw) return [];
  const fragments = [];
  const regex = /(?:\+?\d[\d\s()./-]{6,}\d)/g;
  for (const match of raw.matchAll(regex)) {
    const candidate = sanitizeText(match[0]);
    if (!candidate) continue;
    const split = candidate.includes('/') ? candidate.split('/').map((entry) => sanitizeText(entry)) : [candidate];
    for (const part of split) {
      if (!part) continue;
      if (/^\d{1,2}[./-]\d{1,2}[./-]\d{2,4}$/.test(part)) continue;
      if (/\d{1,2}[:.]\d{2}/.test(part)) continue;
      const normalized = normalizePhoneCandidate(part);
      if (normalized) fragments.push(normalized);
    }
  }
  return [...new Set(fragments)];
}

function pickBestPhoneFromText(text = '') {
  const candidates = extractPhoneCandidatesFromText(text);
  return candidates[0] || '';
}

function extractRecordingDestinationPhoneFromBuffer(buffer) {
  if (!buffer || typeof buffer.length !== 'number' || buffer.length <= 0) return '';
  const metadataText = buffer.toString('latin1');
  if (!metadataText) return '';
  const compactText = metadataText.replace(/[^\x20-\x7E]+/g, ' ');
  const explicitMatch = compactText.match(/(?:Recording|Destination|Phone|To)\s*[:#-]?\s*(\+?\d[\d\s()./-]{6,}\d)/i);
  if (explicitMatch?.[1]) {
    const normalized = normalizePhoneCandidate(explicitMatch[1]);
    if (normalized) return normalized;
  }
  return '';
}

async function listLocalRecordingFiles() {
  const recordingDirs = localRecordingSearchDirs();
  const filesByName = new Map();
  for (const dirPath of recordingDirs) {
    let entries = [];
    try {
      entries = await fs.readdir(dirPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const fileName = sanitizeText(entry.name);
      const ext = path.extname(fileName).toLowerCase();
      if (!fileName || !LOCAL_RECORDING_EXTENSIONS.has(ext)) continue;
      if (filesByName.has(fileName)) continue;
      const fullPath = path.join(dirPath, fileName);
      try {
        const stats = await fs.stat(fullPath);
        filesByName.set(fileName, {
          fileName,
          fullPath,
          mtimeMs: Number(stats.mtimeMs || 0),
        });
      } catch {
        // Ignore unreadable files and continue with the rest.
      }
    }
  }
  return [...filesByName.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
}

async function syncLocalMyphonerRecordings({
  baseUrl = '',
  persist = true,
  fillMissingOnly = false,
} = {}) {
  const normalizedBaseUrl = normalizeHttpBaseUrl(baseUrl);
  if (!normalizedBaseUrl) {
    throw new Error('Cannot sync recordings without a valid base URL.');
  }
  const files = await listLocalRecordingFiles();
  const filesWithoutPhone = [];
  const unmatchedByPhone = [];
  const matchedCandidates = [];
  for (const file of files) {
    let fileBuffer = null;
    try {
      fileBuffer = await fs.readFile(file.fullPath);
    } catch {
      filesWithoutPhone.push({ fileName: file.fileName, reason: 'read-failed' });
      continue;
    }
    const destinationPhone = extractRecordingDestinationPhoneFromBuffer(fileBuffer);
    if (!destinationPhone) {
      filesWithoutPhone.push({ fileName: file.fileName, reason: 'missing-phone-metadata' });
      continue;
    }
    const matchedClient = findSalesClientByPhone(destinationPhone);
    if (!matchedClient) {
      unmatchedByPhone.push({ fileName: file.fileName, destinationPhone });
      continue;
    }
    matchedCandidates.push({
      ...file,
      destinationPhone,
      clientId: matchedClient.id,
      businessName: sanitizeText(matchedClient.businessName),
    });
  }

  const selectedByClient = new Map();
  for (const candidate of matchedCandidates) {
    const previous = selectedByClient.get(candidate.clientId);
    if (!previous || candidate.mtimeMs > previous.mtimeMs) {
      selectedByClient.set(candidate.clientId, candidate);
    }
  }

  const applied = [];
  let skippedExistingRecording = 0;
  for (const candidate of selectedByClient.values()) {
    const recordingUrl = `${normalizedBaseUrl}/myphoner-audio/${encodeURIComponent(candidate.fileName)}`;
    if (persist) {
      const currentClient = sales.getSalesClientById(candidate.clientId);
      const existingRecordingUrl = sanitizeText(currentClient?.myphoner?.latestRecordingUrl);
      if (fillMissingOnly && existingRecordingUrl) {
        skippedExistingRecording += 1;
        continue;
      }
      sales.updateSalesClient(candidate.clientId, {
        myphoner: {
          latestRecordingUrl: recordingUrl,
          latestCallId: sanitizeText(candidate.fileName.replace(/\.[^.]+$/, '')),
          latestCallDestinationNumber: candidate.destinationPhone,
          latestRecordingSyncReason: 'local-recording-backfill',
          lastRecordingWebhookAt: nowIso(),
          latestEventAt: nowIso(),
        },
      });
    }
    applied.push({
      clientId: candidate.clientId,
      businessName: candidate.businessName,
      fileName: candidate.fileName,
      destinationPhone: candidate.destinationPhone,
      recordingUrl,
    });
  }

  return {
    summary: {
      filesFound: files.length,
      filesWithPhoneMetadata: matchedCandidates.length + unmatchedByPhone.length,
      matchedFiles: matchedCandidates.length,
      clientsSelected: selectedByClient.size,
      clientsUpdated: persist ? applied.length : 0,
      filesWithoutPhoneMetadata: filesWithoutPhone.length,
      unmatchedByPhone: unmatchedByPhone.length,
      ignoredOlderMatches: matchedCandidates.length - selectedByClient.size,
      skippedExistingRecording,
    },
    applied,
    filesWithoutPhone,
    unmatchedByPhone,
  };
}

function resolveLeadCommentText(source = {}, leadDataMap = new Map(), extra = []) {
  const extras = Array.isArray(extra) ? extra : [extra];
  const fragments = [
    ...extras,
    source?.last_event?.comment,
    source?.last_action_or_note?.comment,
    source?.comment,
    pickLeadDataValue(leadDataMap, ['winner_comment']),
    pickLeadDataValue(leadDataMap, ['comment']),
    pickLeadDataValue(leadDataMap, ['notes']),
    pickLeadDataValue(leadDataMap, ['note']),
    pickLeadDataValue(leadDataMap, ['description']),
  ]
    .map((entry) => sanitizeMyphonerFieldValue(entry))
    .filter(Boolean);
  return [...new Set(fragments)].join('\n');
}

function pickMyphonerLeadEmail(source = {}, leadDataMap = new Map(), commentText = '') {
  const structuredEmail = normalizeEmail(
    pickLeadDataValue(leadDataMap, ['email', 'e_mail', 'mail', 'epost', 'business_email', 'email_address'])
  );
  const fromComments = pickBestEmailFromText(commentText);
  if (fromComments) return fromComments;
  if (!structuredEmail) return '';
  if (!isValidEmail(structuredEmail) || isMissingEmailPlaceholder(structuredEmail) || isLikelyTestEmail(structuredEmail)) return '';
  return structuredEmail;
}

function pickMyphonerLeadPhone(source = {}, leadDataMap = new Map(), commentText = '') {
  const structuredPhone = normalizePhoneCandidate(
    pickLeadDataValue(leadDataMap, [
      'mobile_phone',
      'phone',
      'business_phone',
      'phone_number',
      'work_office_phone',
      'telephone',
      'telefon',
    ])
  );
  if (structuredPhone) return structuredPhone;
  const fromComments = pickBestPhoneFromText(commentText);
  if (fromComments) return fromComments;
  return '';
}

function passwordValid(value = '') {
  return String(value || '').length >= 8;
}

function clientTokenFromRequest(req) {
  const auth = req.headers.authorization;
  const bearer = auth && auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const fallbackHeader = sanitizeText(req.headers['x-client-token']);
  const queryToken = sanitizeText(req.query?.token);
  return bearer || fallbackHeader || queryToken || '';
}

function normalizeSalesDetailLinks(value = {}, fallback = {}) {
  const base = fallback && typeof fallback === 'object' ? fallback : {};
  const input = value && typeof value === 'object' ? value : {};
  const rawProffUrl = sanitizeText(input.proffUrl ?? base.proffUrl);
  const canonicalProffUrl = canonicalizeProffCompanyUrl(rawProffUrl);
  const next = {
    instagramUrl: sanitizeText(input.instagramUrl ?? base.instagramUrl),
    facebookUrl: sanitizeText(input.facebookUrl ?? base.facebookUrl),
    proffUrl: canonicalProffUrl || rawProffUrl,
    otherLinks: sanitizeText(input.otherLinks ?? base.otherLinks),
    googleBusinessProfile: sanitizeText(input.googleBusinessProfile ?? base.googleBusinessProfile),
  };
  next.otherLinks = filterCustomOtherLinks(next.otherLinks, next);
  return next;
}

function buildSalesRelevantLinks(details = {}) {
  const links = [];
  const pushUnique = (value) => {
    const next = sanitizeText(value);
    if (!next || links.includes(next)) return;
    links.push(next);
  };
  pushUnique(details.instagramUrl);
  pushUnique(details.facebookUrl);
  pushUnique(details.proffUrl);
  const other = sanitizeText(details.otherLinks);
  if (other) {
    other
      .split(/\r?\n|,/)
      .map((entry) => entry.trim())
      .filter((entry) => !looksLikeEmailLink(entry))
      .forEach(pushUnique);
  }
  return links.join('\n');
}

function buildSalesQuickFillLinks(details = {}, websiteDomain = '') {
  return {
    instagramProfile: sanitizeText(details.instagramUrl),
    facebookProfile: sanitizeText(details.facebookUrl),
    proffLink: sanitizeText(details.proffUrl),
    googleBusinessProfile: sanitizeText(details.googleBusinessProfile),
    // Existing-site URL mirrors the client card's website domain, not other links
    // (those used to turn a contact email into https://name@gmail.com/).
    customLink: websiteUrlFromDomain(websiteDomain),
  };
}

/** meetingGuests from a card save: the body list when given (known guests keep their stamps), else the stored one. */
function buildMeetingGuestsInput(source, existing) {
  const stored = Array.isArray(existing?.meetingGuests) ? existing.meetingGuests : [];
  if (!Array.isArray(source?.meetingGuests)) return stored;
  const own = {
    contactEmail: sanitizeText(source.contactEmail ?? existing?.contactEmail),
    clientEmail: normalizeEmail(source.clientEmail ?? existing?.clientEmail),
    websiteEmail: sanitizeText(source.websiteEmail ?? existing?.websiteEmail),
  };
  const stamp = new Date().toISOString();
  return sales.normalizeMeetingGuests(source.meetingGuests, own).map((guest) => {
    const known = stored.find((entry) => entry.email === guest.email);
    return known
      ? { ...known, name: guest.name || known.name }
      : { ...guest, addedBy: 'rep', addedAt: stamp, invitedAt: '' };
  });
}

function buildSalesInput(body = {}, { existing = null, requireCore = false, lockMeetingSchedule = false } = {}) {
  const source = body && typeof body === 'object' ? body : {};
  const keepSchedule = Boolean(lockMeetingSchedule && existing);
  const mode = keepSchedule
    ? normalizeMeetingMode(existing.meetingMode)
    : normalizeMeetingMode(source.meetingMode ?? existing?.meetingMode ?? 'online');
  const agreedTime = keepSchedule
    ? Boolean(existing.agreedTime)
    : parseBoolean(source.agreedTime, existing?.agreedTime ?? false);
  const meetingAt = keepSchedule
    ? (agreedTime ? sanitizeText(existing.meetingAt) : '')
    : (agreedTime ? sanitizeText(source.meetingAt ?? existing?.meetingAt) : '');
  const meetingPlaceRaw = sanitizeText(source.meetingPlace ?? existing?.meetingPlace);

  const product = (() => {
    const requested = sanitizeText(source.product ?? existing?.product);
    if (requested) return sales.normalizeSalesProduct(requested);
    return sales.normalizeSalesProduct(existing?.product || 'asoldi');
  })();
  const details = promoteGoogleBusinessFromOtherLinks(
    normalizeSalesDetailLinks(source.details, existing?.details),
    classifySalesLink
  );
  // Kontraktdata fallback: the proff.no link carries the org number, so a client saved
  // without an explicit org nr still gets it (the Sales UI also pre-fills it live).
  const orgFromProff = extractProffOrganizationNumberFromUrl(details.proffUrl);
  const orgNumber = orgFromProff || sales.sanitizeOrgNumber(source.orgNumber || existing?.orgNumber);
  details.proffUrl = fillProffUrlFromOrgNumber(details.proffUrl, orgNumber, {
    shouldResolve: shouldResolveProffUrl,
    buildDirect: buildDirectProffLookupUrlFromOrganizationNumber,
  });
  const payload = {
    businessName: sanitizeText(source.businessName ?? existing?.businessName),
    contactPerson: sanitizeText(source.contactPerson ?? existing?.contactPerson),
    contactEmail: sanitizeText(source.contactEmail ?? existing?.contactEmail),
    clientEmail: normalizeEmail(source.clientEmail ?? existing?.clientEmail),
    websiteEmail: normalizeStoredWebsiteEmail(
      source.websiteEmail ?? existing?.websiteEmail,
      sanitizeText(source.contactEmail ?? existing?.contactEmail)
    ),
    contactPhone: sanitizeText(source.contactPhone ?? existing?.contactPhone),
    meetingPlace: meetingPlaceRaw,
    meetingGuests: buildMeetingGuestsInput(source, existing),
    orgNumber,
    businessAddress: sanitizeText(source.businessAddress ?? existing?.businessAddress),
    industry: sanitizeText(source.industry ?? existing?.industry),
    meetingMode: mode,
    agreedTime,
    meetingAt,
    product,
    websiteDomain:
      product === 'ssu' ? '' : sanitizeSalesWebsiteDomain(source.websiteDomain ?? existing?.websiteDomain),
    details,
  };
  if (Object.prototype.hasOwnProperty.call(source, 'notes')) {
    payload.notes = sales.sanitizeSalesNotes(source.notes);
  } else {
    payload.notes = sales.sanitizeSalesNotes(existing?.notes);
  }

  if (requireCore) {
    if (!payload.businessName) throw new Error('Business name is required.');
    if (!payload.contactPerson) throw new Error('Contact person is required.');
  }
  if (payload.agreedTime && !payload.meetingAt) {
    throw new Error('Meeting date/time is required when agreed time is enabled.');
  }
  if (payload.agreedTime && payload.meetingAt && !isValidIsoDate(payload.meetingAt)) {
    throw new Error('Meeting date/time must be a valid ISO date.');
  }
  return payload;
}

function normalizeBusinessNameForMatch(value = '') {
  const normalized = String(value || '')
    .replace(/[æÆ]/g, 'ae')
    .replace(/[øØ]/g, 'o')
    .replace(/[åÅ]/g, 'a')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '');
  return normalizeLooseKey(normalized);
}

function resolveCorrectionMeetingAt(value = '') {
  const raw = sanitizeText(value);
  if (!raw) return '';
  const parsedIso = myphonerApi.parseMyPhonerDateToIso(raw);
  if (parsedIso) return parsedIso;
  return parseMyphonerMeetingAtFromFreeText(raw);
}

function shouldOverrideEmail(currentValue = '', nextValue = '', force = false) {
  const current = normalizeEmail(currentValue);
  const next = normalizeEmail(nextValue);
  if (!next || !isValidEmail(next) || isLikelyTestEmail(next)) return false;
  if (force) return current !== next;
  if (!current) return true;
  if (!isValidEmail(current)) return true;
  if (isMissingEmailPlaceholder(current)) return true;
  if (isLikelyTestEmail(current)) return true;
  return false;
}

function correctionMatchesClient(correction = {}, client = {}) {
  const names = [correction.businessName, ...(Array.isArray(correction.aliases) ? correction.aliases : [])]
    .map((entry) => normalizeBusinessNameForMatch(entry))
    .filter(Boolean);
  if (!names.length) return false;
  const businessName = normalizeBusinessNameForMatch(client.businessName);
  if (!businessName) return false;
  return names.some((name) => businessName === name || businessName.includes(name) || name.includes(businessName));
}

function normalizeCorrectionTargetStatus(value = '') {
  const normalized = sanitizeText(value).toLowerCase();
  if (normalized === 'secondary' || normalized === 'not-sold' || normalized === 'active') return normalized;
  return '';
}

function applyConfiguredSalesContactCorrections({ createMissing = true } = {}) {
  if (!Array.isArray(SALES_CONTACT_CORRECTIONS) || !SALES_CONTACT_CORRECTIONS.length) {
    return { scanned: 0, matched: 0, updated: 0, created: 0, unmatched: [] };
  }
  const clients = sales.getSalesClients();
  const unmatched = [];
  let matched = 0;
  let updated = 0;
  let created = 0;

  for (const correction of SALES_CONTACT_CORRECTIONS) {
    const correctionPhone = normalizePhoneCandidate(correction.contactPhone);
    const correctionPhoneDigits = normalizePhoneDigits(correctionPhone);
    let existing = clients.find((client) => correctionMatchesClient(correction, client));
    if (!existing && correctionPhoneDigits) {
      existing = clients.find((client) => {
        const currentDigits = normalizePhoneDigits(client.contactPhone);
        if (!currentDigits) return false;
        return (
          currentDigits === correctionPhoneDigits ||
          currentDigits.endsWith(correctionPhoneDigits) ||
          correctionPhoneDigits.endsWith(currentDigits)
        );
      });
    }
    const correctionEmail = normalizeEmail(correction.contactEmail);
    const correctionPerson = sanitizeText(correction.contactPerson);
    const correctionPlace = sanitizeText(correction.meetingPlace);
    const correctionNotes = sanitizeText(correction.notes);
    const correctionTargetStatus = normalizeCorrectionTargetStatus(correction.targetStatus || correction.status);
    const correctionStatusReason = sanitizeText(correction.statusReason || correction.notes);
    const correctionMeetingAt = resolveCorrectionMeetingAt(correction.meetingAtHint || correction.meetingAt || '');
    const correctionMode = correction.meetingMode ? normalizeMeetingMode(correction.meetingMode) : '';
    const shouldCreate = parseBoolean(correction.createIfMissing, false);

    if (!existing) {
      unmatched.push(sanitizeText(correction.businessName));
      if (!createMissing || !shouldCreate) continue;
      const createdClient = sales.createSalesClient({
        ownerId: sanitizeText(MYPHONER_DEFAULT_SALES_OWNER_KEY),
        businessName: sanitizeText(correction.businessName),
        contactPerson: correctionPerson || sanitizeText(correction.businessName),
        contactEmail: isValidEmail(correctionEmail) && !isLikelyTestEmail(correctionEmail) ? correctionEmail : '',
        contactPhone: correctionPhone,
        meetingMode: correctionMode || 'online',
        meetingPlace: correctionPlace,
        agreedTime: Boolean(correctionMeetingAt),
        meetingAt: correctionMeetingAt,
        myphoner: {
          winnerComment: correctionNotes,
        },
      });
      let createdRecord = createdClient;
      if (correctionTargetStatus && correctionTargetStatus !== 'active' && createdRecord.status !== correctionTargetStatus) {
        const moved = sales.setSalesStatus(createdRecord.id, correctionTargetStatus, {
          reason: correctionStatusReason,
        });
        if (moved) createdRecord = moved;
      }
      clients.push(createdRecord);
      created += 1;
      continue;
    }

    matched += 1;
    const patch = {};
    if (correctionPerson && (parseBoolean(correction.forceContactPerson, false) || !sanitizeText(existing.contactPerson))) {
      patch.contactPerson = correctionPerson;
    }
    if (correctionPhone && (parseBoolean(correction.forcePhone, false) || !sanitizeText(existing.contactPhone))) {
      patch.contactPhone = correctionPhone;
    }
    if (correctionPlace && (parseBoolean(correction.forceMeetingPlace, false) || !sanitizeText(existing.meetingPlace))) {
      patch.meetingPlace = correctionPlace;
    }
    if (
      correctionMode
      && parseBoolean(correction.forceMeetingMode, false)
      && correctionMode !== normalizeMeetingMode(existing.meetingMode)
    ) {
      patch.meetingMode = correctionMode;
    }
    if (
      correctionMeetingAt &&
      (parseBoolean(correction.forceMeetingAt, false) || !sanitizeText(existing.meetingAt))
    ) {
      patch.meetingAt = correctionMeetingAt;
      patch.agreedTime = true;
    }
    if (shouldOverrideEmail(existing.contactEmail, correctionEmail, parseBoolean(correction.forceEmail, false))) {
      patch.contactEmail = correctionEmail;
    }
    if (correctionNotes) {
      const currentComment = sanitizeText(existing.myphoner?.winnerComment);
      if (!currentComment.toLowerCase().includes(correctionNotes.toLowerCase())) {
        patch.myphoner = {
          ...(patch.myphoner || {}),
          winnerComment: currentComment ? `${currentComment}\n\n${correctionNotes}` : correctionNotes,
        };
      }
    }

    let next = existing;
    let changed = false;
    if (Object.keys(patch).length) {
      const saved = sales.updateSalesClient(existing.id, patch);
      if (saved) {
        next = saved;
        changed = true;
      }
    }
    if (changed) {
      const index = clients.findIndex((client) => client.id === existing.id);
      if (index !== -1) clients[index] = next;
      updated += 1;
    }
  }

  return {
    scanned: SALES_CONTACT_CORRECTIONS.length,
    matched,
    updated,
    created,
    unmatched: [...new Set(unmatched.filter(Boolean))],
  };
}

function cleanupBlockedSalesWebsiteDomains() {
  const clients = sales.getSalesClients();
  let cleaned = 0;
  for (const client of clients) {
    const current = sanitizeText(client.websiteDomain);
    if (!current || !isBlockedSalesWebsiteDomain(current)) continue;
    const updated = sales.updateSalesClient(client.id, { websiteDomain: '' });
    if (updated) cleaned += 1;
  }
  return {
    scanned: clients.length,
    cleaned,
  };
}

function buildSalesEmailAudit(clients = []) {
  const rows = (Array.isArray(clients) ? clients : []).map((client) => {
    const email = normalizeEmail(client.contactEmail);
    const hasEmail = Boolean(email);
    const valid = hasEmail && isValidEmail(email);
    const testLike = valid && isLikelyTestEmail(email);
    return {
      id: sanitizeText(client.id),
      businessName: sanitizeText(client.businessName),
      contactPerson: sanitizeText(client.contactPerson),
      contactPhone: sanitizeText(client.contactPhone),
      email,
      hasEmail,
      valid,
      testLike,
    };
  });

  return {
    totals: {
      total: rows.length,
      withAnyEmail: rows.filter((row) => row.hasEmail).length,
      valid: rows.filter((row) => row.valid).length,
      validNonTest: rows.filter((row) => row.valid && !row.testLike).length,
      missing: rows.filter((row) => !row.hasEmail).length,
      invalid: rows.filter((row) => row.hasEmail && !row.valid).length,
      flaggedTest: rows.filter((row) => row.valid && row.testLike).length,
    },
    missing: rows
      .filter((row) => !row.hasEmail)
      .map((row) => ({
        id: row.id,
        businessName: row.businessName,
        contactPerson: row.contactPerson,
        contactPhone: row.contactPhone,
      })),
    invalid: rows
      .filter((row) => row.hasEmail && !row.valid)
      .map((row) => ({
        id: row.id,
        businessName: row.businessName,
        email: row.email,
      })),
    flaggedTest: rows
      .filter((row) => row.valid && row.testLike)
      .map((row) => ({
        id: row.id,
        businessName: row.businessName,
        email: row.email,
      })),
  };
}

function formatBrregAddress(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const lines = Array.isArray(source.adresse) ? source.adresse.map((entry) => sanitizeText(entry)).filter(Boolean) : [];
  const postNumber = sanitizeText(source.postnummer);
  const postPlace = sanitizeText(source.poststed);
  const postal = [postNumber, postPlace].filter(Boolean).join(' ');
  const parts = [...lines];
  if (postal) parts.push(postal);
  return parts.join(', ');
}

function mapBrregEntity(entity = {}) {
  const source = entity && typeof entity === 'object' ? entity : {};
  return {
    organizationNumber: sanitizeText(source.organisasjonsnummer),
    name: sanitizeText(source.navn),
    address: formatBrregAddress(source.forretningsadresse || source.postadresse || {}),
  };
}

function selectBrregCandidateByBusinessName(candidates = [], businessName = '', locationHint = '') {
  const list = Array.isArray(candidates)
    ? candidates.filter((entry) => sanitizeText(entry?.organizationNumber) && sanitizeText(entry?.name))
    : [];
  if (!list.length) return null;
  const normalizedBusinessName = normalizeSearchText(businessName);
  if (!normalizedBusinessName) return null;

  const exact = list.filter((entry) => normalizeSearchText(entry.name) === normalizedBusinessName);
  if (exact.length === 1) return exact[0];

  const loose = list.filter((entry) => {
    const normalizedCandidate = normalizeSearchText(entry.name);
    if (!normalizedCandidate) return false;
    return (
      normalizedCandidate.includes(normalizedBusinessName) ||
      normalizedBusinessName.includes(normalizedCandidate)
    );
  });
  if (loose.length === 1) return loose[0];

  const cityToken =
    normalizeSearchText(locationHint)
      .split(' ')
      .map((entry) => sanitizeText(entry))
      .find((entry) => entry.length >= 3 && !/^\d+$/.test(entry)) ||
    '';
  if (cityToken) {
    const pool = loose.length ? loose : list;
    const cityMatches = pool.filter((entry) => normalizeSearchText(entry.address).includes(cityToken));
    if (cityMatches.length === 1) return cityMatches[0];
  }

  return null;
}

async function fetchBrregEntities(url, signal) {
  const response = await fetch(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  });
  if (!response.ok) return [];
  const payload = await response.json().catch(() => ({}));
  const list = Array.isArray(payload?._embedded?.enheter) ? payload._embedded.enheter : [];
  return list.map(mapBrregEntity).filter((entry) => entry.name);
}

async function searchBrregBusinesses(queryText = '') {
  const query = sanitizeText(queryText);
  if (query.length < 2) return [];

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7000);
  try {
    const digits = query.replace(/\D+/g, '');
    const requests = [
      fetchBrregEntities(
        `https://data.brreg.no/enhetsregisteret/api/enheter?navn=${encodeURIComponent(query)}&size=10`,
        controller.signal
      ),
    ];
    if (digits.length >= 3) {
      requests.push(
        fetchBrregEntities(
          `https://data.brreg.no/enhetsregisteret/api/enheter?organisasjonsnummer=${encodeURIComponent(digits)}&size=10`,
          controller.signal
        )
      );
    }
    const groups = await Promise.allSettled(requests);
    const merged = [];
    const seen = new Set();
    for (const result of groups) {
      if (result.status !== 'fulfilled') continue;
      for (const entry of result.value) {
        const key = entry.organizationNumber || entry.name.toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        merged.push(entry);
      }
    }
    return merged.slice(0, 15);
  } finally {
    clearTimeout(timeout);
  }
}

function resolveSalesClientArg(clientOrId) {
  if (clientOrId && typeof clientOrId === 'object') return clientOrId;
  const id = sanitizeText(clientOrId);
  if (!id) return null;
  return sales.getSalesClientById(id) || { id };
}

function getSalesPreviewUrl(clientOrId) {
  const client = resolveSalesClientArg(clientOrId);
  if (!client?.id) return '';
  return buildSalesPreviewPath(client.id);
}

function getPublicSalesPreviewUrl(clientOrId) {
  const client = resolveSalesClientArg(clientOrId);
  if (!client?.id) return '';
  return salesPreview.getPublicSalesPreviewUrl(client, { pretty: false }) || buildPublicSalesPreviewUrl(client.id);
}

function rewriteOffersToPublicPreview(clientId) {
  const id = sanitizeText(typeof clientId === 'object' ? clientId?.id : clientId);
  const publicUrl = getPublicSalesPreviewUrl(clientId);
  if (!publicUrl || !id) return 0;
  return offers.updatePreviewUrlForSalesClient(id, publicUrl);
}

function httpStatusFromError(error, fallback = 500) {
  const status = Number(error?.status);
  if (Number.isFinite(status) && status >= 400 && status <= 599) return status;
  if (isSafeModeError(error)) return 423;
  return fallback;
}

function makeHttpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function inferWebsiteMakerBaseUrlFromClient(client = null) {
  const candidates = [
    sanitizeText(client?.makerRun?.dashboardUrl),
    sanitizeText(client?.makerRun?.previewUrl),
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const parsed = new URL(candidate);
      const normalized = normalizeHttpBaseUrl(`${parsed.protocol}//${parsed.host}`);
      if (normalized) return normalized;
    } catch {
      // Ignore malformed URLs saved in historical client records.
    }
  }
  return '';
}

function resolveWebsiteMakerBaseUrl(value = '', client = null) {
  const candidates = [
    value,
    process.env.WEBSITE_MAKER_BASE_URL,
    inferWebsiteMakerBaseUrlFromClient(client),
    DEFAULT_MAKER_LOCAL_URL,
  ];
  for (const candidate of candidates) {
    // Accept pasted deep links (e.g. .../run/<id>) but always resolve the
    // Website Maker base to origin to keep downstream API/link building valid.
    const normalized = normalizeHttpOrigin(candidate);
    if (normalized) return normalized;
  }
  return '';
}

function getWebsiteMakerAuthHeaders() {
  const apiKey = sanitizeText(process.env.WEBSITE_MAKER_API_KEY);
  return apiKey ? { 'x-api-key': apiKey } : {};
}

function parseMakerErrorMessage(payloadBuffer, fallbackMessage) {
  try {
    const maybeJson = JSON.parse(payloadBuffer.toString('utf8'));
    return sanitizeText(maybeJson?.error || maybeJson?.message) || fallbackMessage;
  } catch {
    return fallbackMessage;
  }
}

function normalizeAbsoluteHttpUrl(value = '') {
  const raw = sanitizeText(value);
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function resolveSalesMakerCallbackUrl(req) {
  // Hub safe mode: the Maker calls back to this hub on a local address, never asoldi.com.
  if (!safeModeAllows('prodPublish')) return safeModeMakerCallbackUrl(process.env);
  const explicit = normalizeAbsoluteHttpUrl(process.env.WEBSITE_MAKER_STATUS_CALLBACK_URL || process.env.SALES_MAKER_STATUS_CALLBACK_URL || '');
  if (explicit) return explicit;
  const appBase = normalizeHttpBaseUrl(process.env.APP_URL || `${req.protocol}://${req.get('host')}`);
  if (!appBase) return '';
  return `${appBase}/api/admin/sales/maker-status-callback`;
}

function resolveSalesPreviewPushUrl() {
  // Hub safe mode: never hand the Maker a production push target; previews come back to this hub.
  if (!safeModeAllows('prodPublish')) return safeModeMakerPreviewPushUrl(process.env);
  const explicit = normalizeAbsoluteHttpUrl(process.env.SALES_PREVIEW_PUSH_URL || '');
  if (explicit) return explicit;
  return `${salesPreview.getPublicPreviewOrigin()}/api/admin/sales/maker-preview-push`;
}

// Env wins; otherwise one random token kept in <dataDir>/secrets/ (made on first use). Callbacks never
// run unauthenticated. Admin → Security can rotate the disk token; other hub processes follow within a second.
const MAKER_CALLBACK_TOKEN_HOLDER = createHubSecretHolder({
  envValue: sanitizeText(process.env.WEBSITE_MAKER_STATUS_CALLBACK_TOKEN) || sanitizeText(process.env.SALES_MAKER_STATUS_CALLBACK_TOKEN),
  envRule: 'any',
  lazy: true,
  dataDir: getPersistentDataDir(),
  name: 'maker-callback-token',
  bytes: 32,
  refreshMs: secretRefreshMs(),
});
function getMakerCallbackToken() {
  return MAKER_CALLBACK_TOKEN_HOLDER.get();
}

// Maker → hub requests (lib/maker-auth.js): a per-host token from <dataDir>/maker-hosts.json
// (x-maker-host-token), or the legacy token above (x-sales-callback-token). Never open; refusals
// are counted (also header-less ones: that is what unauthenticated probing looks like).
const makerAuth = createMakerAuth({ legacyHolder: MAKER_CALLBACK_TOKEN_HOLDER, dataDir: getPersistentDataDir(), onAlert: noteMakerAuthAlert });
const { requireMakerHost } = makerAuth;
// The two read routes the Maker handoff and run adoption call: staff sign-in as before, or a Maker host
// token holding the sales-read scope (GET only; every other admin route refuses the token).
const salesOrMakerRead = makerAuth.hostReadOr('sales-read', (req, res, next) => salesAuth(req, res, next), (result) => ({
  accountKey: `maker-host:${result.hostId}`,
  isAdmin: true,
  role: 'admin',
  username: 'maker-host',
  makerHost: true,
}));

function secureStringEqual(left = '', right = '') {
  const a = String(left || '');
  const b = String(right || '');
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function getMyphonerWebhookSecretFromRequest(req) {
  const header =
    sanitizeText(req.headers['x-myphoner-webhook-secret']) ||
    sanitizeText(req.headers['x-webhook-secret']);
  if (header) return header;
  const auth = sanitizeText(req.headers.authorization);
  if (auth.toLowerCase().startsWith('bearer ')) return sanitizeText(auth.slice(7));
  return sanitizeText(req.query?.secret);
}

function isMyphonerWebhookAuthorized(req) {
  if (!MYPHONER_WEBHOOK_SECRET) return false;
  const provided = getMyphonerWebhookSecretFromRequest(req);
  return secureStringEqual(provided, MYPHONER_WEBHOOK_SECRET);
}

function resolveMyphonerWebhookBaseUrl() {
  const raw = sanitizeText(process.env.MYPHONER_WEBHOOK_BASE_URL || process.env.APP_URL);
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    if (!/^https?:$/i.test(parsed.protocol)) return '';
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function buildMyphonerWebhookTargetUrl(kind = 'winner', queryParams = {}) {
  const baseUrl = resolveMyphonerWebhookBaseUrl();
  if (!baseUrl) return '';
  const routeBase = `${baseUrl}/api/integrations/myphoner/webhook/${encodeURIComponent(kind)}`;
  const params = new URLSearchParams();
  if (MYPHONER_WEBHOOK_SECRET) {
    params.set('secret', MYPHONER_WEBHOOK_SECRET);
  }
  for (const [key, value] of Object.entries(queryParams || {})) {
    const normalizedKey = sanitizeText(key);
    const normalizedValue = sanitizeText(value);
    if (!normalizedKey || !normalizedValue) continue;
    params.set(normalizedKey, normalizedValue);
  }
  const queryString = params.toString();
  if (!queryString) return routeBase;
  return `${routeBase}?${queryString}`;
}

function isMyphonerWebhookAlreadyTakenError(response = null) {
  const message = sanitizeText(response?.error || response?.message);
  return /target url has already been taken/i.test(message);
}

function normalizeLooseKey(value = '') {
  return sanitizeText(value).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function normalizePhoneDigits(value = '') {
  return String(value || '').replace(/\D+/g, '');
}

function extractHostFromDomainLikeValue(value = '') {
  const raw = sanitizeText(value);
  if (!raw) return '';
  const withProtocol = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(raw) ? raw : `https://${raw}`;
  try {
    return sanitizeText(new URL(withProtocol).host.toLowerCase().replace(/^www\./, ''));
  } catch {
    return sanitizeText(
      raw
        .toLowerCase()
        .replace(/^https?:\/\//, '')
        .split('/')[0]
        .replace(/^www\./, '')
    );
  }
}

function isBlockedSalesWebsiteDomain(value = '') {
  const host = extractHostFromDomainLikeValue(value);
  if (!host) return false;
  // Deprecated: websiteDomain now mirrors the dedicated Myphoner website-domain field directly.
  return false;
}

function sanitizeSalesWebsiteDomain(value = '') {
  return sanitizeText(value);
}

function splitMultilineValues(value = '') {
  return String(value || '')
    .split(/\r?\n|,/)
    .map((entry) => sanitizeText(entry))
    .filter(Boolean);
}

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

function classifySalesLink(url = '') {
  const normalized = coerceHttpUrl(url);
  if (!normalized) return { kind: 'other', url: '' };
  let host = '';
  let pathName = '';
  let searchParams = new URLSearchParams();
  try {
    const parsed = new URL(normalized);
    host = parsed.host.toLowerCase();
    pathName = parsed.pathname.toLowerCase();
    searchParams = parsed.searchParams;
  } catch {
    return { kind: 'other', url: normalized };
  }
  if (host.includes('instagram.com')) return { kind: 'instagram', url: normalized };
  if (host.includes('facebook.com') || host.includes('fb.com') || host.includes('m.me')) {
    return { kind: 'facebook', url: normalized };
  }
  if (host.includes('proff.no')) return { kind: 'proff', url: normalized };
  const hasGoogleMapsQuerySignal =
    searchParams.has('cid') ||
    searchParams.has('g_mp') ||
    searchParams.has('gmp') ||
    searchParams.has('place_id') ||
    searchParams.has('placeid') ||
    searchParams.has('query_place_id');
  if (
    host.includes('maps.google.') ||
    (host.includes('google') && (pathName.includes('/maps') || pathName.includes('/business') || hasGoogleMapsQuerySignal)) ||
    host.includes('maps.app.goo.gl') ||
    host.includes('g.page') ||
    ((host === 'goo.gl' || host.endsWith('.goo.gl')) && pathName.includes('/maps'))
  ) {
    return { kind: 'googleBusiness', url: normalized };
  }
  return { kind: 'other', url: normalized };
}

function isProffSearchUrl(value = '') {
  const normalized = coerceHttpUrl(value);
  if (!normalized) return false;
  try {
    const parsed = new URL(normalized);
    const host = parsed.host.toLowerCase();
    if (!host.includes('proff.no')) return false;
    const rawPath = String(parsed.pathname || '').replace(/\/+$/, '').toLowerCase();
    let decodedPath = rawPath;
    try {
      decodedPath = decodeURIComponent(rawPath).replace(/\/+$/, '').toLowerCase();
    } catch {
      decodedPath = rawPath;
    }
    return (
      rawPath === '/bransjesok' ||
      rawPath.startsWith('/bransjesok/') ||
      rawPath === '/sok' ||
      rawPath.startsWith('/sok/') ||
      rawPath === '/s%c3%b8k' ||
      rawPath.startsWith('/s%c3%b8k/') ||
      decodedPath === '/søk' ||
      decodedPath.startsWith('/søk/')
    );
  } catch {
    return false;
  }
}

function canonicalizeProffCompanyUrl(value = '') {
  const normalized = coerceHttpUrl(value);
  if (!normalized) return '';
  try {
    const parsed = new URL(normalized);
    const host = parsed.host.toLowerCase();
    if (!host.includes('proff.no')) return '';
    const pathName = parsed.pathname.replace(/\/+$/, '');
    const lowerPath = pathName.toLowerCase();
    if (lowerPath.startsWith('/bransjesok/') || lowerPath === '/bransjesok') return '';
    const profilePrefixes = ['/selskap/', '/organisasjon/', '/nokkeltall/', '/regnskap/', '/roller/'];
    const matchedPrefix = profilePrefixes.find((prefix) => lowerPath.startsWith(prefix));
    if (!matchedPrefix) return '';
    const normalizedPath = pathName.replace(/^\/(organisasjon|nokkeltall|regnskap|roller)\//i, '/selskap/');
    return `https://www.proff.no${normalizedPath}`;
  } catch {
    return '';
  }
}

function isProffOrganizationLookupUrl(value = '') {
  const normalized = coerceHttpUrl(value);
  if (!normalized) return false;
  try {
    const parsed = new URL(normalized);
    const host = parsed.host.toLowerCase();
    if (!host.includes('proff.no')) return false;
    const segments = String(parsed.pathname || '')
      .split('/')
      .map((entry) => sanitizeText(entry))
      .filter(Boolean);
    if (segments.length !== 2) return false;
    const section = sanitizeText(segments[0]).toLowerCase();
    if (section !== 'organisasjon' && section !== 'selskap') return false;
    const identifier = sanitizeText(segments[1]).replace(/\D+/g, '');
    return identifier.length === 9;
  } catch {
    return false;
  }
}

function shouldResolveProffUrl(value = '') {
  const normalized = coerceHttpUrl(value);
  if (!normalized) return true;
  if (isProffSearchUrl(normalized)) return true;
  return !organizationNumberFromProffUrl(normalized);
}

function extractProffOrganizationNumberFromUrl(value = '') {
  return organizationNumberFromProffUrl(value);
}

function isLikelyMissingMyphonerValue(value = '') {
  const raw = sanitizeText(value).toLowerCase();
  if (!raw) return true;
  return [
    'not found',
    'n/a',
    'na',
    'none',
    'null',
    'unknown',
    'ikke funnet',
    'ikke tilgjengelig',
    'ingen',
    '-',
    '--',
  ].includes(raw);
}

function sanitizeMyphonerFieldValue(value = '') {
  const cleaned = sanitizeText(String(value ?? '').replace(/\uFFFD/g, ''));
  if (isLikelyMissingMyphonerValue(cleaned)) return '';
  return cleaned;
}

function normalizeMyphonerWinnerCategory(value = '') {
  const raw = normalizeLooseKey(value);
  if (!raw) return '';
  const onlineTokens = [
    'online',
    'digital',
    'remote',
    'zoom',
    'googlemeet',
    'meet',
    'teams',
    'telefon',
    'phone',
    'call',
    'videomote',
    'webmote',
    'onlinemote',
  ];
  if (onlineTokens.some((token) => raw.includes(token))) return 'online';
  const inPersonTokens = [
    'irl',
    'inperson',
    'inpersonmeeting',
    'physical',
    'fysisk',
    'office',
    'kontor',
    'visit',
    'besok',
    'facetoface',
    'personlig',
  ];
  if (inPersonTokens.some((token) => raw.includes(token))) return 'irl';
  return '';
}

function getUtcOffsetMinutesForTimeZone(timeZone = '', date = new Date()) {
  const zone = sanitizeText(timeZone);
  if (!zone) return 0;
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      timeZoneName: 'shortOffset',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(date);
    const tzPart = sanitizeText(parts.find((part) => part.type === 'timeZoneName')?.value);
    const match = tzPart.match(/GMT([+-]\d{1,2})(?::?(\d{2}))?/i);
    if (!match) return 0;
    const sign = String(match[1] || '').startsWith('-') ? -1 : 1;
    const hours = Math.abs(Number(match[1]));
    const minutes = Number(match[2] || 0);
    if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return 0;
    return sign * (hours * 60 + minutes);
  } catch {
    return 0;
  }
}

function buildIsoForLocalTimeInTimeZone({ year = 0, month = 0, day = 0, hour = 0, minute = 0 } = {}) {
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return '';
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return '';
  const calendarCheck = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  if (
    !Number.isFinite(calendarCheck.getTime()) ||
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day
  ) {
    return '';
  }
  const utcGuessMs = Date.UTC(year, month - 1, day, hour, minute, 0);
  const offsetMinutes = getUtcOffsetMinutesForTimeZone(SALES_MEETING_TIMEZONE, new Date(utcGuessMs));
  const adjusted = new Date(utcGuessMs - offsetMinutes * 60_000);
  if (!Number.isFinite(adjusted.getTime())) return '';
  return adjusted.toISOString();
}

function parseMyphonerMeetingAtNow(nowHint) {
  if (nowHint instanceof Date && Number.isFinite(nowHint.getTime())) return nowHint;
  if (typeof nowHint === 'number' && nowHint > 1970 && nowHint < 3000) return new Date();
  const parsed = new Date(nowHint);
  if (Number.isFinite(parsed.getTime())) return parsed;
  return new Date();
}

function parseMyphonerClockDatePattern(raw, now) {
  const pattern = /(?:^|[\s,;:-])(\d{1,2})[./-](\d{1,2})(?:[./-](\d{2,4}))?(?:\s+|[^\d]{0,12})(\d{1,2})[:.](\d{2})(?!\d)/gim;
  const inferredYear = now.getUTCFullYear();
  for (const match of raw.matchAll(pattern)) {
    const day = Number(match[1]);
    const month = Number(match[2]);
    let year = Number(match[3] || 0);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    if (!Number.isFinite(day) || !Number.isFinite(month) || !Number.isFinite(hour) || !Number.isFinite(minute)) continue;
    if (day < 1 || day > 31 || month < 1 || month > 12 || hour < 0 || hour > 23 || minute < 0 || minute > 59) continue;
    if (year > 0 && year < 100) year += 2000;
    if (!year) year = inferredYear;
    const iso = buildIsoForLocalTimeInTimeZone({ year, month, day, hour, minute });
    if (iso) return iso;
  }
  return '';
}

function parseMyphonerMeetingAtFromFreeText(text = '', nowHint = new Date()) {
  const raw = String(text ?? '').replace(/\uFFFD/g, '').trim();
  if (!raw) return '';
  const now = parseMyphonerMeetingAtNow(nowHint);
  // 1. The "HVOR OG NÅR MØTES:" part is the agreed meeting; it ends at the next form label, and other parts may name a call-back time.
  const marker = raw.match(/HVOR\s+OG\s+N[ÅA]R\s+M[ØO]TES\s*:/i);
  if (marker) {
    let part = raw.slice(marker.index + marker[0].length);
    // A label ends with a colon that no clock or date follows ("KL 16:00", "KL: 16:00" are times; "TLF: 98765432" is a label).
    // Right after the marker only a label that names part of the meeting (TID, DATO, STED ...) belongs to the answer.
    for (const label of part.matchAll(/(?:^|\s)((?:[Hh][Vv][Aa]\s+som\s+er\b[^:\n]{0,80})|[A-ZÆØÅ][A-ZÆØÅ0-9 \-/]{1,40}):(?!\s*\d{1,2}(?:[:.]\d{1,2})?(?!\d))/g)) {
      if (!part.slice(0, label.index).trim() && /^(?:TID|DATO|DAG|KL|KLOKKA|KLOKKEN|STED|ADRESSE|M[ØO]TESTED)$/i.test(label[1].trim())) continue;
      part = part.slice(0, label.index);
      break;
    }
    // A part that says the time is not set, or asks for a call-back, gives only main's date-and-clock reading.
    const unsettled = /\b(?:avtales|ikke\s+avtalt|ikke\s+bestemt|ring(?:e|er|es)?|f[øo]lg(?:e)?\s+opp|kontakt(?:es|e)?|send\w*|sms|e-?post|mail|purr\w*|sjekk\w*|svar\w*|frist|pr[øo]v\w*|igjen|tilbake|call\s*back|callback|follow\s*up)\b/i.test(part);
    const fromPart = (unsettled ? '' : parseWorkshopTimeHeuristic(part, { now })?.dueAt) || parseMyphonerClockDatePattern(part, now);
    return fromPart || '';
  }
  // 2. Without the marker only main's date-and-clock pattern counts (weekday or "i morgen" times are call-backs).
  return parseMyphonerClockDatePattern(raw, now);
}

function flattenMyphonerLeadDataValue(value, depth = 0) {
  if (depth > 5 || value == null || value === false) return [];
  if (typeof value === 'string' || typeof value === 'number') return [value];
  if (typeof value === 'boolean') return [];
  if (Array.isArray(value)) {
    return value.flatMap((entry) => flattenMyphonerLeadDataValue(entry, depth + 1));
  }
  if (typeof value === 'object') {
    if (Object.prototype.hasOwnProperty.call(value, 'value')) {
      return flattenMyphonerLeadDataValue(value.value, depth + 1);
    }
    return Object.values(value).flatMap((entry) => flattenMyphonerLeadDataValue(entry, depth + 1));
  }
  return [];
}

function getLeadDataMap(lead = {}) {
  const source = lead && typeof lead === 'object' ? lead : {};
  const leadData = source.lead_data && typeof source.lead_data === 'object' ? source.lead_data : {};
  const map = new Map();
  const remember = (key, value) => {
    const normalizedKey = normalizeLooseKey(key);
    const cleaned = sanitizeMyphonerFieldValue(value);
    if (!normalizedKey || !cleaned || map.has(normalizedKey)) return;
    map.set(normalizedKey, cleaned);
  };
  for (const [rawKey, rawValue] of Object.entries(leadData)) {
    if (rawValue && typeof rawValue === 'object' && !Array.isArray(rawValue)) {
      const nestedLabel = rawValue.name || rawValue.key || rawValue.label;
      if (nestedLabel && Object.prototype.hasOwnProperty.call(rawValue, 'value')) {
        remember(nestedLabel, rawValue.value);
      }
    }
    const parts = flattenMyphonerLeadDataValue(rawValue)
      .map((entry) => sanitizeMyphonerFieldValue(entry))
      .filter(Boolean);
    if (!parts.length) continue;
    remember(rawKey, parts.join(' '));
  }
  return map;
}

function pickLeadDataValue(leadDataMap, keys = []) {
  if (!(leadDataMap instanceof Map) || !Array.isArray(keys)) return '';
  const normalizedKeys = keys.map((key) => normalizeLooseKey(key)).filter(Boolean);
  for (const key of normalizedKeys) {
    const direct = sanitizeMyphonerFieldValue(leadDataMap.get(key));
    if (direct) return direct;
  }
  for (const [entryKey, value] of leadDataMap.entries()) {
    if (!value) continue;
    if (normalizedKeys.some((target) => entryKey.endsWith(target) || entryKey.includes(target))) {
      return sanitizeMyphonerFieldValue(value);
    }
  }
  return '';
}

function pickLeadDataValueStrict(leadDataMap, keys = []) {
  if (!(leadDataMap instanceof Map) || !Array.isArray(keys)) return '';
  const normalizedKeys = keys.map((key) => normalizeLooseKey(key)).filter(Boolean);
  for (const key of normalizedKeys) {
    const direct = sanitizeMyphonerFieldValue(leadDataMap.get(key));
    if (direct) return direct;
  }
  return '';
}

function pickFirstNonEmpty(values = []) {
  for (const value of values) {
    const next = sanitizeMyphonerFieldValue(value);
    if (next) return next;
  }
  return '';
}

function pickMyphonerWebsiteDomainValue(lead = {}, leadDataMap = new Map()) {
  const source = lead && typeof lead === 'object' ? lead : {};
  const map = leadDataMap instanceof Map ? leadDataMap : getLeadDataMap(source);
  return pickFirstNonEmpty([
    source.website_domain,
    source.websiteDomain,
    source.website,
    pickLeadDataValueStrict(map, [
      'website_domain',
      'website domain',
      'website',
      'nettside',
      'hjemmeside',
      'webside',
    ]),
  ]);
}

function parseMyphonerMeetingAt(lead = {}, leadDataMap = new Map(), bookedAtHint = '') {
  const source = lead && typeof lead === 'object' ? lead : {};
  const candidates = [
    source.scheduled_for,
    source.scheduledFor,
    source.scheduled_at,
    source.scheduledAt,
    pickLeadDataValue(leadDataMap, [
      'scheduled_for',
      'meeting_at',
      'meeting_time',
      'appointment_time',
      'motetid',
      'mote_tid',
      'meeting_datetime',
      'appointment_datetime',
      'meeting_date',
    ]),
  ];
  for (const candidate of candidates) {
    const iso = myphonerApi.parseMyPhonerDateToIso(candidate);
    if (iso) return iso;
  }
  const commentText = resolveLeadCommentText(source, leadDataMap, candidates);
  // Weekday-only or "i morgen" comments are read from the booking moment: the stored booking time, else the newest winner event.
  // Later lead activity is never the anchor; with no booking moment only main's date-and-clock pattern is read.
  const bookedHint = myphonerApi.parseMyPhonerDateToIso(bookedAtHint) || latestMyphonerWinnerAt(source);
  const freeTextIso = bookedHint
    ? parseMyphonerMeetingAtFromFreeText(commentText, new Date(bookedHint))
    : parseMyphonerClockDatePattern(commentText, new Date());
  if (freeTextIso) return freeTextIso;
  return '';
}

function inferMeetingModeFromMyphonerLead(lead = {}, leadDataMap = new Map(), meetingPlace = '', options = {}) {
  const source = lead && typeof lead === 'object' ? lead : {};
  const opts = options && typeof options === 'object' ? options : {};
  const explicitCategory = normalizeMyphonerWinnerCategory(
    pickFirstNonEmpty([
      opts.winnerCategory,
      source.category,
      source.last_event?.category,
      source.last_action_or_note?.category,
      pickLeadDataValue(leadDataMap, ['winner_category', 'meeting_category', 'appointment_category']),
    ])
  );
  if (explicitCategory === 'irl') return 'in-person';
  if (explicitCategory === 'online') return 'online';

  const explicitMode = pickLeadDataValue(leadDataMap, ['meeting_mode', 'mode', 'moteform', 'meetingtype', 'appointment_type']);
  const onlineHints = ['online', 'digital', 'remote', 'zoom', 'google meet', 'meet', 'teams', 'telefon', 'phone', 'call'];
  const inPersonHints = ['irl', 'in person', 'in-person', 'fysisk', 'physical', 'office', 'kontor', 'hos', 'besok', 'visit'];
  const normalizeText = (value = '') => sanitizeText(value).toLowerCase();
  const explicitText = normalizeText(explicitMode);
  if (onlineHints.some((token) => explicitText.includes(token))) return 'online';
  if (inPersonHints.some((token) => explicitText.includes(token))) return 'in-person';

  const corpus = normalizeText([
    source.state,
    source.status,
    source.category,
    source.last_event?.category,
    source.last_action_or_note?.category,
    source.outcome,
    source.primary_identifier,
    source.secondary_identifier,
    source.tertiary_identifier,
    meetingPlace,
    pickLeadDataValue(leadDataMap, ['winner_category']),
  ].join(' '));
  const hasOnline = onlineHints.some((token) => corpus.includes(token));
  const hasInPerson = inPersonHints.some((token) => corpus.includes(token));
  if (hasOnline && !hasInPerson) return 'online';
  if (hasInPerson && !hasOnline) return 'in-person';
  if (meetingPlace) return 'in-person';
  return 'online';
}

function collectUrlCandidatesFromLead(lead = {}, leadDataMap = new Map()) {
  const values = [
    pickLeadDataValue(leadDataMap, ['instagram', 'instagram_url', 'instagram_profile', 'instagram_link']),
    pickLeadDataValue(leadDataMap, ['facebook', 'facebook_url', 'facebook_profile', 'facebook_link']),
    pickLeadDataValue(leadDataMap, ['proff', 'proff_url', 'proff_link', 'proffno']),
    pickLeadDataValue(leadDataMap, [
      'google_business_profile',
      'google_business_url',
      'google_maps',
      'google_maps_url',
      'google_maps_link',
      'google_map_url',
      'maps_url',
      'gbp',
    ]),
    pickLeadDataValue(leadDataMap, ['website', 'url', 'homepage', 'nettside']),
  ];
  for (const value of leadDataMap.values()) {
    if (!value || typeof value !== 'string') continue;
    if (value.includes('http://') || value.includes('https://') || /\.[a-z]{2,}\b/i.test(value)) {
      values.push(...value.split(/\s+/));
    }
  }
  return values
    .map((entry) => sanitizeText(entry))
    .filter(Boolean);
}

function buildSalesDetailsFromMyphonerLead(lead = {}, leadDataMap = new Map()) {
  const classified = {
    instagram: '',
    facebook: '',
    proff: '',
    googleBusiness: '',
    others: [],
  };
  for (const candidate of collectUrlCandidatesFromLead(lead, leadDataMap)) {
    const { kind, url } = classifySalesLink(candidate);
    if (!url) continue;
    if (kind === 'instagram' && !classified.instagram) classified.instagram = url;
    else if (kind === 'instagram') continue;
    else if (kind === 'facebook' && !classified.facebook) classified.facebook = url;
    else if (kind === 'facebook') continue;
    else if (kind === 'proff' && !classified.proff) classified.proff = url;
    else if (kind === 'proff') continue;
    else if (kind === 'googleBusiness' && !classified.googleBusiness) classified.googleBusiness = url;
    else if (kind === 'googleBusiness') continue;
    else if (looksLikeEmailLink(candidate) || looksLikeEmailLink(url)) continue;
    else if (!classified.others.includes(url)) classified.others.push(url);
  }
  return promoteGoogleBusinessFromOtherLinks(
    normalizeSalesDetailLinks({
      instagramUrl: classified.instagram,
      facebookUrl: classified.facebook,
      proffUrl: classified.proff,
      googleBusinessProfile: classified.googleBusiness,
      otherLinks: classified.others.join('\n'),
    }),
    classifySalesLink
  );
}

function normalizeSearchText(value = '') {
  return String(value || '')
    // Transliterate Norwegian letters instead of dropping them ("KVÆRNER" -> "kvaerner", not "kv rner").
    .replace(/[æÆ]/g, 'ae')
    .replace(/[øØ]/g, 'o')
    .replace(/[åÅ]/g, 'a')
    // kafe/cafe/café/kafé are interchangeable spellings ("Bydelskafe" vs "Bydelscafe").
    .replace(/caf(?=e|é)/gi, 'kaf')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function pruneSalesSearchCache(nowMs = Date.now()) {
  for (const [key, cached] of salesSearchCache.entries()) {
    if (!cached || Number(cached.expiresAt || 0) <= nowMs) {
      salesSearchCache.delete(key);
    }
  }
  if (salesSearchCache.size > 200) {
    salesSearchCache.clear();
  }
}

function waitForMs(ms = 0) {
  const delay = Math.max(0, Math.trunc(Number(ms) || 0));
  if (!delay) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, delay);
  });
}

async function searchSerpApi(queryText = '') {
  const query = sanitizeText(queryText);
  if (!query) return [];
  if (!listSerpApiKeys().length) {
    return searchGoogle(query);
  }

  const nowMs = Date.now();
  const cacheKey = `serpapi:${normalizeLooseKey(query)}`;
  pruneSalesSearchCache(nowMs);
  const cached = salesSearchCache.get(cacheKey);
  if (cached && Number(cached.expiresAt || 0) > nowMs && Array.isArray(cached.results)) {
    return cached.results;
  }

  const maxAttempts = Math.max(1, Math.trunc(Number(SERPAPI_RETRY_LIMIT) || 0));
  const failover = await runWithSerpApiFailover(async (apiKey) => {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const now = Date.now();
      const minInterval = Math.max(0, Math.trunc(Number(SERPAPI_MIN_INTERVAL_MS) || 0));
      const waitMs = Math.max(0, minInterval - Math.max(0, now - serpApiLastRequestAt));
      if (waitMs > 0) await waitForMs(waitMs);
      serpApiLastRequestAt = Date.now();

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), Math.max(1000, SERPAPI_TIMEOUT_MS));
      const params = new URLSearchParams({
        engine: SERPAPI_ENGINE,
        q: query,
        api_key: apiKey,
        num: '20',
      });
      if (SERPAPI_HL) params.set('hl', SERPAPI_HL);
      if (SERPAPI_GL) params.set('gl', SERPAPI_GL);

      try {
        const response = await fetch(`https://serpapi.com/search.json?${params.toString()}`, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
          },
          signal: controller.signal,
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) {
          if (serpApiErrorMeansNoCredits(response.status, payload)) {
            console.warn(`[sales] SerpAPI key …${serpApiKeyLabel(apiKey)} is out of searches; continuing the same lookup on the next key.`);
            return { status: 'no-credits' };
          }
          if (response.status === 429) {
            const blockWindowMs = Math.max(30_000, Math.trunc(Number(SERPAPI_RETRY_BACKOFF_MS) || 0) * 10);
            const nowWarn = Date.now();
            if (nowWarn - serpApiRateLimitWarningAt > 60_000) {
              serpApiRateLimitWarningAt = nowWarn;
              console.warn(`[sales] SerpAPI key …${serpApiKeyLabel(apiKey)} throttled (429); continuing the same lookup on the next key.`);
            }
            return { status: 'throttled', retryAfterMs: blockWindowMs };
          }
          if (response.status === 503 || response.status === 502 || response.status === 504) {
            const nowWarn = Date.now();
            if (nowWarn - serpApiRateLimitWarningAt > 60_000) {
              serpApiRateLimitWarningAt = nowWarn;
              console.warn(`[sales] SerpAPI temporary error (${response.status}); retrying with backoff.`);
            }
            if (attempt < maxAttempts) {
              const baseBackoff = Math.max(200, Math.trunc(Number(SERPAPI_RETRY_BACKOFF_MS) || 0));
              await waitForMs(baseBackoff * attempt);
              continue;
            }
          }
          return { status: 'error', error: new Error(`SerpAPI HTTP ${response.status}`) };
        }
        if (serpApiErrorMeansNoCredits(200, payload)) {
          console.warn(`[sales] SerpAPI key …${serpApiKeyLabel(apiKey)} is out of searches; continuing the same lookup on the next key.`);
          return { status: 'no-credits' };
        }
        return { status: 'ok', value: serpPayloadToResults(payload) };
      } catch (error) {
        if (attempt < maxAttempts) {
          const baseBackoff = Math.max(200, Math.trunc(Number(SERPAPI_RETRY_BACKOFF_MS) || 0));
          await waitForMs(baseBackoff * attempt);
          continue;
        }
        return { status: 'error', error };
      } finally {
        clearTimeout(timeout);
      }
    }
    return { status: 'error' };
  });

  if (failover.ok && Array.isArray(failover.value)) {
    salesSearchCache.set(cacheKey, {
      expiresAt: nowMs + Math.max(60_000, MYPHONER_AUTO_LINK_SEARCH_CACHE_MS),
      results: failover.value,
    });
    return failover.value;
  }
  return searchGoogle(query);
}

function decodeHtmlEntities(value = '') {
  return String(value || '')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function normalizeExtractedSearchUrl(value = '') {
  const decoded = decodeHtmlEntities(value);
  const trimmed = sanitizeText(decoded).replace(/[)\],.;]+$/, '');
  return coerceHttpUrl(trimmed);
}

function isBraveSearchHost(url = '') {
  try {
    const parsed = new URL(url);
    const host = parsed.host.toLowerCase();
    return host.endsWith('search.brave.com') || host.endsWith('cdn.search.brave.com') || host.endsWith('imgs.search.brave.com');
  } catch {
    return false;
  }
}

async function searchBraveHtml(queryText = '') {
  const query = sanitizeText(queryText);
  if (!query || !SOCIAL_BRAVE_FALLBACK_ENABLED) return [];

  const cacheKey = `brave:${normalizeLooseKey(query)}`;
  const nowMs = Date.now();
  pruneSalesSearchCache(nowMs);
  const cached = salesSearchCache.get(cacheKey);
  if (cached && Number(cached.expiresAt || 0) > nowMs && Array.isArray(cached.results)) {
    return cached.results;
  }

  const waitMs = Math.max(0, Math.trunc(Number(SOCIAL_BRAVE_MIN_INTERVAL_MS) || 0) - Math.max(0, nowMs - braveSearchLastRequestAt));
  if (waitMs > 0) await waitForMs(waitMs);
  braveSearchLastRequestAt = Date.now();

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Math.max(1000, SOCIAL_BRAVE_TIMEOUT_MS));
  try {
    const targetUrl = `https://search.brave.com/search?q=${encodeURIComponent(query)}&source=web`;
    const response = await fetch(targetUrl, {
      method: 'GET',
      headers: {
        Accept: 'text/html',
        'User-Agent': 'Mozilla/5.0 (compatible; AsoldiBot/1.0; +https://asoldi.com)',
      },
      signal: controller.signal,
    });
    if (!response.ok) return [];
    const html = await response.text().catch(() => '');
    if (!html) return [];

    const rawUrls = [
      ...html.matchAll(/https?:\/\/[^\s"'<>]+/g),
    ].map((match) => normalizeExtractedSearchUrl(match?.[0] || ''));

    const seen = new Set();
    const results = [];
    for (const url of rawUrls) {
      if (!url || seen.has(url) || isBraveSearchHost(url)) continue;
      seen.add(url);
      results.push({
        url,
        title: '',
        snippet: '',
      });
      if (results.length >= Math.max(20, Math.trunc(Number(SOCIAL_BRAVE_MAX_LINKS) || 0))) break;
    }
    salesSearchCache.set(cacheKey, {
      expiresAt: nowMs + Math.max(60_000, MYPHONER_AUTO_LINK_SEARCH_CACHE_MS),
      results,
    });
    return results;
  } catch {
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

function buildDirectProffLookupUrlFromOrganizationNumber(organizationNumber = '') {
  const direct = buildDirectProffUrlFromOrgNumber(organizationNumber);
  return canonicalizeProffCompanyUrl(direct) || direct;
}

async function searchProffInternalByOrganizationNumber(organizationNumber = '') {
  const directUrl = buildDirectProffLookupUrlFromOrganizationNumber(organizationNumber);
  return directUrl ? [directUrl] : [];
}

async function resolveProffCompanyUrlByOrganizationNumber({
  organizationNumber = '',
} = {}) {
  const orgnr = sanitizeText(organizationNumber).replace(/\D+/g, '');
  if (orgnr.length !== 9) {
    return {
      url: '',
      reason: 'missing-orgnr',
    };
  }

  const directCandidates = await searchProffInternalByOrganizationNumber(orgnr);
  if (directCandidates.length) {
    return {
      url: directCandidates[0],
      reason: 'proff-orgnr-direct',
    };
  }
  return {
    url: '',
    reason: 'orgnr-proff-search-empty',
    queryCount: 0,
    rawResultCount: 0,
    uniqueCandidateCount: 0,
    top: null,
    runnerUp: null,
  };
}

function buildBusinessSearchTokens(values = []) {
  const stopWords = new Set([
    'as', 'og', 'the', 'for', 'and', 'med', 'til', 'hos', 'butikk', 'norge',
    // Legal/structural words that rarely appear on social profiles.
    'holding', 'gruppen', 'group', 'invest', 'konsern', 'ans', 'enk',
  ]);
  const tokens = normalizeSearchText((Array.isArray(values) ? values : [values]).join(' '))
    .split(' ')
    .map((entry) => sanitizeText(entry))
    .filter((entry) => entry.length >= 3 && !stopWords.has(entry));
  return [...new Set(tokens)].slice(0, 10);
}

function haystackHasCityToken(haystack = '', cityToken = '') {
  const token = sanitizeText(cityToken);
  if (!token || !haystack) return false;
  // Word-boundary match: short city names like "Ler" must not match inside other words.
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
    const host = parsed.host.toLowerCase();
    if (!host.includes('instagram.com')) return '';
    const segments = parsed.pathname.split('/').map((entry) => sanitizeText(entry)).filter(Boolean);
    const firstSegment = sanitizeText(segments[0]).toLowerCase();
    const blocked = new Set([
      'p', 'reel', 'reels', 'stories', 'explore', 'accounts', 'developer', 'legal', 'about',
      'popular', 'directory', 'web', 'tags',
    ]);
    if (!firstSegment || blocked.has(firstSegment)) return '';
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
    const firstSegment = sanitizeText(segments[0]).toLowerCase();
    if (firstSegment === 'profile.php') {
      const profileId = sanitizeText(parsed.searchParams.get('id'));
      if (!profileId) return '';
      return `https://www.facebook.com/profile.php?id=${encodeURIComponent(profileId)}`;
    }
    const blocked = new Set([
      'share', 'sharer', 'photos', 'photo', 'events', 'groups', 'watch', 'reel', 'reels', 'story.php', 'permalink.php',
      'marketplace', 'search', 'plugins', 'dialog', 'login',
    ]);
    if (blocked.has(firstSegment)) return '';
    if ((firstSegment === 'pages' || firstSegment === 'people') && segments[1]) {
      return `https://www.facebook.com/${segments[0]}/${segments[1]}/`;
    }
    // Modern page URLs: facebook.com/p/<Name>-<numericId>. Canonicalize to the numeric id
    // so all URL variants of the same page merge into one candidate.
    if (firstSegment === 'p') {
      if (!segments[1]) return '';
      const idMatch = sanitizeText(segments[1]).match(/-(\d{5,})$/);
      if (idMatch?.[1]) return `https://www.facebook.com/${idMatch[1]}/`;
      return `https://www.facebook.com/p/${segments[1]}/`;
    }
    return `https://www.facebook.com/${segments[0]}/`;
  } catch {
    return '';
  }
}

function getSearchContextBusinessTokens(context = {}) {
  return (Array.isArray(context.businessTokens) ? context.businessTokens : [])
    .map((entry) => normalizeSearchText(entry))
    .filter(Boolean);
}

function getCandidateSearchHaystack(candidate = {}) {
  return normalizeSearchText(
    `${sanitizeText(candidate.title)} ${sanitizeText(candidate.snippet)} ${sanitizeText(candidate.url)}`
  );
}

function collectMatchedBusinessTokens(haystack = '', businessTokens = []) {
  const matched = [];
  for (const token of Array.isArray(businessTokens) ? businessTokens : []) {
    if (!token || !haystack.includes(token)) continue;
    if (!matched.includes(token)) matched.push(token);
  }
  return matched;
}

function extractSocialProfileIdentifier(url = '') {
  const normalized = coerceHttpUrl(url);
  if (!normalized) return '';
  try {
    const parsed = new URL(normalized);
    const segments = parsed.pathname.split('/').map((entry) => sanitizeText(entry)).filter(Boolean);
    if (!segments.length) return '';
    const first = sanitizeText(segments[0]).toLowerCase();
    if (first === 'profile.php') return '';
    if ((first === 'pages' || first === 'people' || first === 'p') && segments[1]) {
      // Strip the trailing numeric page id from facebook.com/p/<Name>-<id> slugs.
      return normalizeSearchText(sanitizeText(segments[1]).replace(/-\d{5,}$/, '')).replace(/\s+/g, '');
    }
    return normalizeSearchText(segments[0]).replace(/\s+/g, '');
  } catch {
    return '';
  }
}

function normalizeSocialHandleSeed(value = '') {
  return String(value || '')
    .replace(/[æÆ]/g, 'ae')
    .replace(/[øØ]/g, 'o')
    .replace(/[åÅ]/g, 'a')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function sanitizeSocialHandle(value = '') {
  return normalizeSocialHandleSeed(value)
    .replace(/[^a-z0-9._-]+/g, '')
    .replace(/^[_\-.]+|[_\-.]+$/g, '')
    .slice(0, 30);
}

function buildBusinessSocialHandleSeed(value = '') {
  const normalized = normalizeSocialHandleSeed(value)
    .replace(/\b(as|ans|da|enk|holding|restaurant|resturant|avd|kafe|cafe)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const parts = normalized.split(' ').filter(Boolean);
  if (!parts.length) return '';
  return parts.slice(0, 3).join('').slice(0, 30);
}

function inferFallbackSocialLinks({
  businessName = '',
  instagramUrl = '',
  facebookUrl = '',
} = {}) {
  const businessHandle = sanitizeSocialHandle(buildBusinessSocialHandleSeed(businessName));

  const inferred = {
    instagramUrl: '',
    facebookUrl: '',
    sources: {
      instagram: '',
      facebook: '',
    },
  };

  // Only invent from the business name when explicitly enabled. Opposite-platform
  // mirroring is confirmed through the same SerpAPI confidence gate, not by copying the handle.
  if (!sanitizeText(instagramUrl) && businessHandle && MYPHONER_SOCIAL_FORCE_FILL_ENABLED) {
    inferred.instagramUrl = `https://www.instagram.com/${businessHandle}/`;
    inferred.sources.instagram = 'from-business-name';
  }

  if (!sanitizeText(facebookUrl) && businessHandle && MYPHONER_SOCIAL_FORCE_FILL_ENABLED) {
    inferred.facebookUrl = `https://www.facebook.com/${businessHandle}/`;
    inferred.sources.facebook = 'from-business-name';
  }

  return inferred;
}

function compactSocialHandleCompare(value = '') {
  return sanitizeSocialHandle(value).replace(/[._-]+/g, '');
}

function isLikelyInventedSocialProfileUrl(url = '', businessName = '') {
  const handle = compactSocialHandleCompare(extractSocialProfileIdentifier(url));
  if (!handle || handle.length < 4) return false;
  const businessHandle = compactSocialHandleCompare(buildBusinessSocialHandleSeed(businessName));
  if (!businessHandle || businessHandle.length < 4) return false;
  if (handle === businessHandle) return true;
  // Near-identical slug (common force-fill pattern).
  if (handle.startsWith(businessHandle) || businessHandle.startsWith(handle)) {
    const longer = Math.max(handle.length, businessHandle.length);
    const shorter = Math.min(handle.length, businessHandle.length);
    return shorter / longer >= 0.85;
  }
  return false;
}

function shouldRevalidateSocialProfileUrl(url = '', provider = 'instagram', businessName = '') {
  const normalized = sanitizeText(url);
  if (!normalized) return true;
  const canonical =
    sanitizeText(provider).toLowerCase().includes('face')
      ? canonicalizeFacebookProfileUrl(normalized)
      : canonicalizeInstagramProfileUrl(normalized);
  if (!canonical) return true;
  return isLikelyInventedSocialProfileUrl(canonical, businessName);
}

function preferMyphonerSocialUrl(currentUrl = '', leadUrl = '', canonicalize = (value) => value) {
  const leadCanonical = sanitizeText(canonicalize(leadUrl || ''));
  if (leadCanonical) return leadCanonical;
  const currentCanonical = sanitizeText(canonicalize(currentUrl || ''));
  return currentCanonical || sanitizeText(currentUrl || '');
}

function buildOppositeHandleSocialQueries({ provider = 'instagram', oppositeUrl = '', context = {} } = {}) {
  const socialProvider = sanitizeText(provider).toLowerCase().includes('face') ? 'facebook' : 'instagram';
  const siteDomain = socialProvider === 'facebook' ? 'facebook.com' : 'instagram.com';
  const handle = sanitizeSocialHandle(extractSocialProfileIdentifier(oppositeUrl));
  if (!handle) return [];
  const businessName = sanitizeText(context?.businessName || '');
  const cityToken = sanitizeText(context?.cityToken || '');
  const fragments = [
    [`site:${siteDomain}/${handle}`, businessName, cityToken],
    [`"${handle}"`, `site:${siteDomain}`, businessName, cityToken],
  ];
  const querySet = new Set();
  for (const parts of fragments) {
    const query = parts
      .map((entry) => sanitizeText(entry))
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!query || query.length < 4) continue;
    querySet.add(query);
  }
  return [...querySet];
}

async function resolveSocialUrlFromOppositeHandle({
  provider = 'instagram',
  oppositeUrl = '',
  context = {},
} = {}) {
  const handle = sanitizeSocialHandle(extractSocialProfileIdentifier(oppositeUrl));
  if (!handle) {
    return { url: '', reason: 'no-opposite-handle', queryCount: 0, rawResultCount: 0, uniqueCandidateCount: 0 };
  }
  const isFacebook = sanitizeText(provider).toLowerCase().includes('face');
  return resolveBestSearchCandidate({
    queries: buildOppositeHandleSocialQueries({ provider, oppositeUrl, context }),
    context,
    normalizeUrl: isFacebook ? canonicalizeFacebookProfileUrl : canonicalizeInstagramProfileUrl,
    minScore: Math.max(2, MYPHONER_SOCIAL_CONFIDENCE_MIN_SCORE),
    minConfidenceMargin: Math.max(0, MYPHONER_SOCIAL_CONFIDENCE_MIN_MARGIN),
    minBusinessTokenMatches: Math.max(1, MYPHONER_SOCIAL_CONFIDENCE_MIN_TOKEN_MATCHES),
    strictConfidence: true,
    requireIdentifierMatch: !isFacebook,
  });
}


function buildCompactBusinessNameVariants(businessName = '') {
  // Norwegians transliterate æ as both "ae" and "e" in handles (Kværner -> kvaerner/kverner),
  // and å as both "a" and "aa". Generate compact variants covering the common spellings.
  const base = String(businessName || '');
  const spellings = [
    { ae: 'ae', o: 'o', a: 'a' },
    { ae: 'e', o: 'o', a: 'a' },
    { ae: 'ae', o: 'oe', a: 'aa' },
  ];
  const variants = new Set();
  for (const map of spellings) {
    const transliterated = base
      .replace(/[æÆ]/g, map.ae)
      .replace(/[øØ]/g, map.o)
      .replace(/[åÅ]/g, map.a)
      .replace(/caf(?=e|é)/gi, 'kaf')
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
    // Handles may keep or drop connector/legal words ("lisafrisoroghudpleie" keeps "og"),
    // so generate both spellings.
    const raw = transliterated.replace(/[^a-z0-9]+/g, '');
    const stripped = transliterated
      .replace(/\b(as|ans|da|enk|og|for|med)\b/g, ' ')
      .replace(/[^a-z0-9]+/g, '');
    if (raw) variants.add(raw);
    if (stripped) variants.add(stripped);
  }
  return [...variants];
}

function isHandleSegmentPartOfBusiness(segment = '', { nameVariants = [], cityToken = '' } = {}) {
  const value = sanitizeText(segment);
  if (!value) return true;
  if (value === sanitizeText(cityToken)) return true;
  if (['norge', 'no', 'as', 'offisiell', 'official'].includes(value)) return true;
  return nameVariants.some((variant) => variant.includes(value));
}

function hasStrongSocialIdentifierMatch({ url = '', matchedTokens = [], context = {} } = {}) {
  const profileIdentifier = extractSocialProfileIdentifier(url);
  if (!profileIdentifier) return false;
  const compactHandle = profileIdentifier.replace(/[._-]+/g, '');
  if (compactHandle.length < 3) return false;
  const nameVariants = buildCompactBusinessNameVariants(context.businessName || '');
  const cityToken = normalizeSearchText(context.cityToken || '').replace(/\s+/g, '');

  // Full business name inside the handle, or handle is a >=5 char prefix-chunk of the name.
  for (const variant of nameVariants) {
    if (variant.length >= 5 && compactHandle.includes(variant)) return true;
    if (compactHandle.length >= 5 && variant.includes(compactHandle)) return true;
  }

  const tokens = (Array.isArray(matchedTokens) ? matchedTokens : [])
    .map((token) => normalizeSearchText(token).replace(/\s+/g, ''))
    .filter((token) => token.length >= 4);
  if (!tokens.length) return false;
  const matchedInHandle = tokens.filter((token) => compactHandle.includes(token));
  if (!matchedInHandle.length) return false;

  // Structural check: whatever surrounds the matched name-word in the handle must itself
  // belong to the business name or city. This accepts "sirkusbilvask" and "rosto.oslo" but
  // rejects "sirkusshopping", "songlagetvaarenbyneset" and "elena.olkhovska".
  for (const token of matchedInHandle) {
    const index = compactHandle.indexOf(token);
    if (index < 0) continue;
    const prefix = compactHandle.slice(0, index);
    const suffix = compactHandle.slice(index + token.length);
    const prefixOk = isHandleSegmentPartOfBusiness(prefix, { nameVariants, cityToken });
    const suffixOk = isHandleSegmentPartOfBusiness(suffix, { nameVariants, cityToken });
    if (prefixOk && suffixOk) return true;
  }
  return false;
}

function selectBestSearchCandidate(
  results = [],
  {
    context = {},
    normalizeUrl = () => '',
    minScore = 2,
    minConfidenceMargin = 0,
    minBusinessTokenMatches = 1,
    strictConfidence = false,
    requireIdentifierMatch = false,
  } = {}
) {
  const businessTokens = getSearchContextBusinessTokens(context);
  // Compare exact names without legal suffixes ("... AS") and with/without connector words,
  // since pages write "bakeri & pizza" as often as "bakeri og pizza".
  const simplifiedBusinessName = normalizeBusinessNameForSearchQuery(context.businessName || '');
  const exactNameVariants = [
    ...new Set([
      normalizeSearchText(simplifiedBusinessName),
      normalizeSearchText(simplifiedBusinessName.replace(/\b(og|for|med|and)\b/gi, ' ')),
    ]),
  ].filter(Boolean);
  const cityToken = sanitizeText(context.cityToken);
  const scored = (Array.isArray(results) ? results : [])
    .map((entry) => {
      const url = normalizeUrl(entry?.url || '');
      if (!url) return null;
      const haystack = getCandidateSearchHaystack(entry);
      const score = scoreSalesSearchCandidate(entry, context);
      const matchedTokens = collectMatchedBusinessTokens(haystack, businessTokens);
      const tokenMatches = matchedTokens.length;
      const exactBusinessNameMatch = exactNameVariants.some((variant) => haystack.includes(variant));
      const cityMatch = haystackHasCityToken(haystack, cityToken);
      const strongIdentifierMatch = hasStrongSocialIdentifierMatch({
        url,
        matchedTokens,
        context,
      });
      // Google's own ranking is a real relevance signal: reward top-2 placement.
      const position = Number.isFinite(Number(entry?.position)) ? Number(entry.position) : -1;
      const positionBonus = position === 0 ? 2 : position === 1 ? 1 : 0;
      // A vanity handle that does NOT match the business (e.g. a choir page mentioning the
      // cafe) is affirmative evidence against the candidate. Numeric ids stay neutral.
      const profileIdentifier = extractSocialProfileIdentifier(url);
      const handleMismatchPenalty =
        profileIdentifier && !/^\d+$/.test(profileIdentifier) && !strongIdentifierMatch ? 2 : 0;
      const confidencePoints =
        score +
        tokenMatches * 2 +
        (exactBusinessNameMatch ? 2 : 0) +
        (strongIdentifierMatch ? 2 : 0) +
        (cityMatch ? 1 : 0) +
        positionBonus -
        handleMismatchPenalty;
      return {
        url,
        score,
        confidencePoints,
        tokenMatches,
        exactBusinessNameMatch,
        strongIdentifierMatch,
        cityMatch,
        position,
        query: sanitizeText(entry?.query || ''),
      };
    })
    .filter(Boolean);
  // Multiple raw results (page + subpages) often canonicalize to the same profile URL;
  // merge them so a duplicate of the top candidate never counts as a competing runner-up.
  const byCanonicalUrl = new Map();
  for (const candidate of scored) {
    const existing = byCanonicalUrl.get(candidate.url);
    if (!existing || candidate.confidencePoints > existing.confidencePoints) {
      byCanonicalUrl.set(candidate.url, candidate);
    }
  }
  const ranked = [...byCanonicalUrl.values()].sort((a, b) => {
    if (b.confidencePoints !== a.confidencePoints) return b.confidencePoints - a.confidencePoints;
    if (b.score !== a.score) return b.score - a.score;
    return b.tokenMatches - a.tokenMatches;
  });
  if (!ranked.length) {
    return {
      url: '',
      reason: 'no-canonical-candidates',
      top: null,
      runnerUp: null,
      scoredCount: 0,
    };
  }
  const top = ranked[0];
  const runnerUp = ranked[1] || null;
  // Short names can't accumulate a high absolute score (+2 per matched name word),
  // so scale the requirement: 1-word names need 2, 2-word names need 4, capped at minScore.
  const effectiveMinScore = Math.min(
    Math.max(1, Number(minScore) || 1),
    Math.max(2, businessTokens.length * 2)
  );
  if (top.score < effectiveMinScore) {
    return {
      url: '',
      reason: 'score-below-min',
      top,
      runnerUp,
      scoredCount: ranked.length,
    };
  }

  if (strictConfidence) {
    const availableTokens = Math.max(1, businessTokens.length);
    const requiredTokenMatches = Math.max(1, Math.min(minBusinessTokenMatches, availableTokens));
    if (top.tokenMatches < requiredTokenMatches) {
      return {
        url: '',
        reason: 'insufficient-token-matches',
        top,
        runnerUp,
        scoredCount: ranked.length,
      };
    }
    // Instagram business profiles virtually always incorporate the business name in the
    // handle; exact-name mentions in bios/posts of other accounts are not enough there.
    if (requireIdentifierMatch && !top.strongIdentifierMatch) {
      return {
        url: '',
        reason: 'missing-handle-match',
        top,
        runnerUp,
        scoredCount: ranked.length,
      };
    }
    // Token quantity alone is not enough: generic words ("thai", "takeaway") pile up on
    // unrelated pages. Require the handle or the exact business name to match.
    if (!top.strongIdentifierMatch && !top.exactBusinessNameMatch) {
      return {
        url: '',
        reason: 'missing-identifier-signal',
        top,
        runnerUp,
        scoredCount: ranked.length,
      };
    }
    // When location is known, token-only matches need city corroboration.
    // Exact-name or matching-handle results pass without it.
    if (cityToken && !top.cityMatch && !top.strongIdentifierMatch && !top.exactBusinessNameMatch) {
      return {
        url: '',
        reason: 'missing-city-signal',
        top,
        runnerUp,
        scoredCount: ranked.length,
      };
    }
    if (runnerUp && top.confidencePoints - runnerUp.confidencePoints < Math.max(0, Number(minConfidenceMargin || 0))) {
      return {
        url: '',
        reason: 'ambiguous-top-candidates',
        top,
        runnerUp,
        scoredCount: ranked.length,
      };
    }
  } else if (runnerUp && top.score === runnerUp.score && top.score < effectiveMinScore + 2) {
    return {
      url: '',
      reason: 'ambiguous-low-confidence',
      top,
      runnerUp,
      scoredCount: ranked.length,
    };
  }
  return {
    url: top.url,
    reason: 'resolved',
    top,
    runnerUp,
    scoredCount: ranked.length,
  };
}

function selectBestSearchUrl(results = [], options = {}) {
  return selectBestSearchCandidate(results, options).url;
}

function extractMyphonerLocationHint(lead = {}, leadDataMap = new Map()) {
  const source = lead && typeof lead === 'object' ? lead : {};
  return pickFirstNonEmpty([
    pickLeadDataValue(leadDataMap, [
      'city',
      'town',
      'post_place',
      'poststed',
      'municipality',
      'kommune',
      'location',
      'county',
    ]),
    pickLeadDataValue(leadDataMap, ['meeting_place', 'meeting_address', 'address', 'visiting_address']),
    source.secondary_identifier,
  ]);
}

function extractCityTokenFromLocationHint(locationHint = '') {
  const parts = normalizeSearchText(locationHint)
    .split(' ')
    .map((entry) => sanitizeText(entry))
    .filter(Boolean);
  if (!parts.length) return '';
  const streetLike =
    /^(?:.*(?:vegen|veien|gata|gaten|gate|vei|veg|street|road|alleen|alle|plass|plassen)|[a-z]+(?:vn|gt))$/;
  // Norwegian addresses are usually "... <postal> <city>" — prefer the token after postal code.
  for (let index = 0; index < parts.length - 1; index += 1) {
    if (!/^\d{4}$/.test(parts[index])) continue;
    const candidate = parts[index + 1];
    if (candidate && candidate.length >= 3 && !/^\d+$/.test(candidate) && !streetLike.test(candidate)) {
      return candidate;
    }
  }
  // Otherwise take the last non-street, non-numeric token (city/post place).
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const candidate = parts[index];
    if (!candidate || candidate.length < 3 || /^\d+$/.test(candidate) || streetLike.test(candidate)) continue;
    return candidate;
  }
  return '';
}

function buildSalesLinkSearchContext(client = {}, lead = {}, leadDataMap = new Map()) {
  const source = lead && typeof lead === 'object' ? lead : {};
  const businessName = sanitizeText(
    client.businessName ||
      source.primary_identifier ||
      pickLeadDataValue(leadDataMap, ['company_name', 'business_name', 'name']) ||
      pickLeadDataValue(leadDataMap, ['organization_name', 'org_name'])
  );
  const locationHint = sanitizeText(extractMyphonerLocationHint(lead, leadDataMap));
  const cityToken = extractCityTokenFromLocationHint(locationHint);
  const organizationNumber = sanitizeText(extractOrganizationNumberFromLead(lead, leadDataMap));
  const businessTokens = buildBusinessSearchTokens([businessName]);
  return {
    businessName,
    locationHint,
    cityToken,
    organizationNumber,
    businessTokens,
  };
}

function normalizeBusinessNameForSearchQuery(value = '') {
  return sanitizeText(value)
    .replace(/\b(as|ans|da|enk|holding)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildSocialSearchQueries({ provider = 'instagram', context = {} } = {}) {
  const socialProvider = sanitizeText(provider).toLowerCase().includes('face') ? 'facebook' : 'instagram';
  const siteDomain = socialProvider === 'facebook' ? 'facebook.com' : 'instagram.com';
  const businessName = sanitizeText(context?.businessName || '');
  const simplifiedBusinessName = normalizeBusinessNameForSearchQuery(businessName);
  if (!businessName && !simplifiedBusinessName) return [];
  const locationHint = sanitizeText(context?.locationHint || '');
  const cityToken = sanitizeText(context?.cityToken || '');
  const organizationNumber = sanitizeText(context?.organizationNumber || '').replace(/\D+/g, '');
  const fragments = [
    [businessName, socialProvider, cityToken || locationHint, 'Norge'],
    [`"${businessName}"`, `site:${siteDomain}`, cityToken],
    [simplifiedBusinessName, `site:${siteDomain}`, cityToken || 'Norge'],
    [simplifiedBusinessName, socialProvider, cityToken, organizationNumber],
  ];
  const querySet = new Set();
  for (const parts of fragments) {
    const query = parts
      .map((entry) => sanitizeText(entry))
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!query || query.length < 4) continue;
    querySet.add(query);
  }
  return [...querySet].slice(0, 4);
}

async function lookupBrregEntityByOrganizationNumber(orgNumber = '') {
  const digits = sanitizeText(orgNumber).replace(/\D+/g, '');
  if (digits.length !== 9) return null;
  const candidates = await searchBrregBusinesses(digits).catch(() => []);
  const list = Array.isArray(candidates) ? candidates : [];
  return (
    list.find((entry) => sanitizeText(entry.organizationNumber).replace(/\D+/g, '') === digits) ||
    list[0] ||
    null
  );
}

async function resolveBestSearchCandidate({
  queries = [],
  context = {},
  normalizeUrl = () => '',
  minScore = 2,
  minConfidenceMargin = 0,
  minBusinessTokenMatches = 1,
  strictConfidence = false,
  requireIdentifierMatch = false,
} = {}) {
  const list = [...new Set((Array.isArray(queries) ? queries : [queries]).map((entry) => sanitizeText(entry)).filter(Boolean))];
  if (!list.length) {
    return {
      url: '',
      reason: 'no-query',
      queryCount: 0,
      rawResultCount: 0,
      uniqueCandidateCount: 0,
      top: null,
      runnerUp: null,
    };
  }

  // Pool results from ALL queries before selecting, so the correct profile competes even
  // when the first query surfaces a plausible-but-wrong candidate.
  let queryCount = 0;
  let rawResultCount = 0;
  const pooledByUrl = new Map();
  for (const query of list) {
    queryCount += 1;
    const serpResults = await searchSerpApi(query);
    let normalizedResults = Array.isArray(serpResults) ? serpResults : [];
    let provider = 'serpapi';
    if (!normalizedResults.length && SOCIAL_BRAVE_FALLBACK_ENABLED) {
      const braveResults = await searchBraveHtml(query);
      normalizedResults = Array.isArray(braveResults) ? braveResults : [];
      if (normalizedResults.length) provider = 'brave';
    }
    rawResultCount += normalizedResults.length;
    normalizedResults.forEach((entry, index) => {
      const key = coerceHttpUrl(entry?.url || '');
      if (!key) return;
      const existing = pooledByUrl.get(key);
      if (existing) {
        // Keep the best (lowest) ranking position seen across queries.
        if (index < Number(existing.position)) existing.position = index;
        return;
      }
      pooledByUrl.set(key, {
        ...entry,
        query,
        provider,
        url: key,
        position: index,
      });
    });
  }
  const pooledResults = [...pooledByUrl.values()];

  if (!pooledResults.length) {
    return {
      url: '',
      reason: 'no-search-results',
      queryCount,
      rawResultCount,
      uniqueCandidateCount: 0,
      top: null,
      runnerUp: null,
    };
  }

  const selected = selectBestSearchCandidate(pooledResults, {
    context,
    normalizeUrl,
    minScore,
    minConfidenceMargin,
    minBusinessTokenMatches,
    strictConfidence,
    requireIdentifierMatch,
  });
  return {
    url: sanitizeText(selected?.url || ''),
    reason: sanitizeText(selected?.reason || 'unknown'),
    queryCount,
    rawResultCount,
    uniqueCandidateCount: pooledResults.length,
    top: selected?.top || null,
    runnerUp: selected?.runnerUp || null,
  };
}

function persistSalesClientLinkProgress({
  clientId = '',
  nextDetails = {},
  currentDetails = {},
  persist = true,
  orgNumber = '',
} = {}) {
  if (!persist || !sanitizeText(clientId)) return;
  const normalizedNext = promoteGoogleBusinessFromOtherLinks(
    normalizeSalesDetailLinks(nextDetails, currentDetails),
    classifySalesLink
  );
  const patch = {};
  const changed = ['instagramUrl', 'facebookUrl', 'proffUrl', 'googleBusinessProfile'].some(
    (field) => sanitizeText(normalizedNext[field]) !== sanitizeText(currentDetails[field])
  );
  if (changed) patch.details = normalizedNext;
  const nextOrg = sales.sanitizeOrgNumber(orgNumber);
  if (nextOrg) {
    const current = sales.getSalesClientById(clientId);
    if (nextOrg !== sales.sanitizeOrgNumber(current?.orgNumber)) patch.orgNumber = nextOrg;
  }
  if (!Object.keys(patch).length) return;
  sales.updateSalesClient(clientId, patch);
}

async function resolveOrgNumberForSalesClient({ client = {}, lead = {}, leadDataMap = new Map() } = {}) {
  const fromLead = extractOrganizationNumberFromLead(lead, leadDataMap);
  if (fromLead) return fromLead;
  const fromClient = extractOrganizationNumberFromClientRecord(client);
  if (fromClient) return fromClient;
  const name = sanitizeText(client?.businessName || extractMyphonerLeadBusinessName(lead, leadDataMap));
  if (!name) return '';
  const candidates = await searchBrregBusinesses(name).catch(() => []);
  const selected = selectBrregCandidateByBusinessName(
    candidates,
    name,
    sanitizeText(client?.meetingPlace || client?.businessAddress || '')
  );
  return sales.sanitizeOrgNumber(selected?.organizationNumber) || '';
}

function applyOrgNumberAndProffToSalesClient(client, orgNumber) {
  const orgnr = sales.sanitizeOrgNumber(orgNumber);
  if (!client?.id || !orgnr) return client;
  const details = normalizeSalesDetailLinks(client.details || {});
  const proffUrl = fillProffUrlFromOrgNumber(details.proffUrl, orgnr, {
    shouldResolve: shouldResolveProffUrl,
    buildDirect: buildDirectProffLookupUrlFromOrganizationNumber,
  });
  const currentOrg = sales.sanitizeOrgNumber(client.orgNumber);
  if (proffUrl === sanitizeText(details.proffUrl) && currentOrg === orgnr) return client;
  return sales.updateSalesClient(client.id, {
    orgNumber: orgnr,
    details: { ...details, proffUrl },
  }) || client;
}

async function enrichSalesClientLinksFromMyphoner({
  clientId = '',
  lead = {},
  leadDataMap = new Map(),
  persist = true,
} = {}) {
  const targetClientId = sanitizeText(clientId);
  if (!targetClientId) {
    return {
      updated: false,
      wouldUpdate: false,
      changedFields: [],
      resolvedDetails: {},
      resolvedMeetingPlace: '',
      socialDiagnostics: {},
    };
  }
  const source = lead && typeof lead === 'object' ? lead : {};
  const hasLeadPayload = Object.keys(source).length > 0;
  const map = leadDataMap instanceof Map ? leadDataMap : getLeadDataMap(source);
  const currentClient = sales.getSalesClientById(targetClientId);
  if (!currentClient) {
    return {
      updated: false,
      wouldUpdate: false,
      changedFields: [],
      resolvedDetails: {},
      resolvedMeetingPlace: '',
      socialDiagnostics: {},
    };
  }

  const currentDetails = promoteGoogleBusinessFromOtherLinks(
    normalizeSalesDetailLinks(currentClient.details || {}),
    classifySalesLink
  );
  const nextDetails = { ...currentDetails };
  const currentMeetingPlace = sanitizeText(currentClient.meetingPlace);
  const currentBusinessName = sanitizeText(currentClient.businessName);
  const currentWebsiteDomain = sanitizeSalesWebsiteDomain(currentClient.websiteDomain);
  const leadDetails = buildSalesDetailsFromMyphonerLead(source, map);
  const leadMeetingPlace = sanitizeText(extractMyphonerLeadMeetingPlace(source, map));
  const leadBusinessName = sanitizeText(extractMyphonerLeadBusinessName(source, map));
  const leadWebsiteDomain = extractDomainFromMyphonerValue(
    pickMyphonerWebsiteDomainValue(source, map)
  );
  const resolvedBusinessName = sanitizeText(leadBusinessName || currentBusinessName);
  let resolvedWebsiteDomain = hasLeadPayload
    ? sanitizeSalesWebsiteDomain(leadWebsiteDomain)
    : currentWebsiteDomain;
  const resolvedMeetingPlace = currentMeetingPlace || leadMeetingPlace;
  const socialDiagnostics = {};
  const socialBusinessNameHint = sanitizeText(resolvedBusinessName || currentBusinessName);

  // MyPhoner is the source of truth when it already has profile URLs.
  nextDetails.instagramUrl = preferMyphonerSocialUrl(
    nextDetails.instagramUrl,
    leadDetails.instagramUrl,
    canonicalizeInstagramProfileUrl
  );
  nextDetails.facebookUrl = preferMyphonerSocialUrl(
    nextDetails.facebookUrl,
    leadDetails.facebookUrl,
    canonicalizeFacebookProfileUrl
  );
  if (!nextDetails.googleBusinessProfile && leadDetails.googleBusinessProfile) {
    nextDetails.googleBusinessProfile = leadDetails.googleBusinessProfile;
  }
  Object.assign(nextDetails, promoteGoogleBusinessFromOtherLinks(nextDetails, classifySalesLink));

  let searchContext = buildSalesLinkSearchContext(currentClient, source, map);
  const orgNumber = sanitizeText(searchContext.organizationNumber).replace(/\D+/g, '');
  const fallbackClientOrgnr = extractOrganizationNumberFromClientRecord(currentClient);
  const strictProffOrgnr = sanitizeText(orgNumber || fallbackClientOrgnr).replace(/\D+/g, '');
  let resolvedOrgnr = strictProffOrgnr;
  const candidateBusinessName = sanitizeText(searchContext.businessName || currentClient.businessName);
  let brregEntity = null;
  if (!resolvedOrgnr && candidateBusinessName) {
    const brregCandidatesByName = await searchBrregBusinesses(candidateBusinessName).catch(() => []);
    const selectedByName = selectBrregCandidateByBusinessName(
      brregCandidatesByName,
      candidateBusinessName,
      searchContext.locationHint || resolvedMeetingPlace
    );
    if (sanitizeText(selectedByName?.organizationNumber)) {
      resolvedOrgnr = sales.sanitizeOrgNumber(selectedByName.organizationNumber)
        || sanitizeText(selectedByName.organizationNumber).replace(/\D+/g, '');
      brregEntity = selectedByName;
    }
  }
  if (resolvedOrgnr && !sanitizeText(searchContext.organizationNumber)) {
    searchContext = {
      ...searchContext,
      organizationNumber: resolvedOrgnr,
    };
  }
  if (!brregEntity && resolvedOrgnr) {
    brregEntity = await lookupBrregEntityByOrganizationNumber(resolvedOrgnr);
  }
  const enrichedBusinessName = sanitizeText(brregEntity?.name);
  const enrichedLocationHint = sanitizeText(searchContext.locationHint || brregEntity?.address);
  if (enrichedBusinessName || enrichedLocationHint) {
    searchContext = {
      ...searchContext,
      locationHint: enrichedLocationHint || searchContext.locationHint,
      cityToken:
        searchContext.cityToken || extractCityTokenFromLocationHint(enrichedLocationHint),
      businessTokens: buildBusinessSearchTokens([
        searchContext.businessName,
        enrichedBusinessName,
      ]),
    };
  }
  const baseBusinessName = sanitizeText(searchContext.businessName || enrichedBusinessName || currentClient.businessName);
  const socialContext = {
    ...searchContext,
    businessName: baseBusinessName || searchContext.businessName,
  };

  // Proff is orgnr-first: MyPhoner has no proff link, but its orgnr (or Brreg
  // lookup by name) builds a deterministic proff.no/selskap/x/x/x/<orgnr> URL.
  if (!nextDetails.proffUrl && leadDetails.proffUrl) nextDetails.proffUrl = leadDetails.proffUrl;
  const existingProffOrgnr = extractProffOrganizationNumberFromUrl(nextDetails.proffUrl);
  const proffOrgnr = sales.sanitizeOrgNumber(resolvedOrgnr || strictProffOrgnr);
  const shouldRewriteProff = (url = '') =>
    shouldResolveProffUrl(url) || Boolean(
      proffOrgnr &&
      sanitizeText(url) &&
      extractProffOrganizationNumberFromUrl(url) !== proffOrgnr
    );
  nextDetails.proffUrl = fillProffUrlFromOrgNumber(nextDetails.proffUrl, proffOrgnr, {
    shouldResolve: shouldRewriteProff,
    buildDirect: buildDirectProffLookupUrlFromOrganizationNumber,
  });
  persistSalesClientLinkProgress({
    clientId: targetClientId,
    nextDetails,
    currentDetails,
    persist,
    orgNumber: proffOrgnr,
  });
  let proffResolution = {
    url: sanitizeText(nextDetails.proffUrl),
    reason: !proffOrgnr
      ? (sanitizeText(nextDetails.proffUrl) ? 'already-present' : 'missing-orgnr')
      : sanitizeText(existingProffOrgnr) && existingProffOrgnr === proffOrgnr && !shouldResolveProffUrl(nextDetails.proffUrl)
        ? 'already-present'
        : (sanitizeText(nextDetails.proffUrl) ? 'proff-orgnr-direct' : 'missing-orgnr'),
  };
  socialDiagnostics.proff = proffResolution;

  let agentIndustry = sanitizeText(currentClient.industry);
  let agentMeetingPlace = resolvedMeetingPlace;
  let agentOrgNumber = proffOrgnr || sales.sanitizeOrgNumber(currentClient.orgNumber);
  let agentBrief = currentClient.clientBrief || null;
  if (isInfokortAgentConfigured()) {
    try {
      const agent = await runInfokortAgent({
        ...currentClient,
        businessName: socialBusinessNameHint || currentClient.businessName,
        orgNumber: agentOrgNumber,
        meetingPlace: resolvedMeetingPlace,
        websiteDomain: resolvedWebsiteDomain,
        details: nextDetails,
      });
      if (agent?.ok && agent.submission) {
        const sub = agent.submission;
        nextDetails.instagramUrl = sanitizeText(sub.details?.instagramUrl) || sanitizeText(nextDetails.instagramUrl);
        nextDetails.facebookUrl = sanitizeText(sub.details?.facebookUrl) || sanitizeText(nextDetails.facebookUrl);
        nextDetails.googleBusinessProfile = sanitizeText(sub.details?.googleBusinessProfile)
          || sanitizeText(nextDetails.googleBusinessProfile);
        nextDetails.otherLinks = sanitizeText(sub.details?.otherLinks) || sanitizeText(nextDetails.otherLinks);
        if (sanitizeText(sub.details?.proffUrl)) nextDetails.proffUrl = sanitizeText(sub.details.proffUrl);
        resolvedWebsiteDomain = sanitizeSalesWebsiteDomain(sub.websiteDomain) || resolvedWebsiteDomain;
        agentIndustry = sanitizeText(sub.industry) || agentIndustry;
        if (sanitizeText(sub.meetingPlace)) agentMeetingPlace = sanitizeText(sub.meetingPlace);
        const submittedOrg = sales.sanitizeOrgNumber(sub.orgNumber);
        if (submittedOrg && !sales.sanitizeOrgNumber(currentClient.orgNumber)) agentOrgNumber = submittedOrg;
        agentBrief = sub.clientBrief || agentBrief;
        socialDiagnostics.infokort = { rounds: agent.rounds, proof: sub.proof || [] };
      } else {
        socialDiagnostics.infokort = { skipped: sanitizeText(agent?.skipped) || 'no-submit' };
      }
    } catch (error) {
      console.warn(
        '[sales] infokort agent failed for ' + targetClientId + ':',
        sanitizeText(error?.message) || error
      );
      socialDiagnostics.infokort = { error: sanitizeText(error?.message) || 'agent-failed' };
    }
  } else {
    socialDiagnostics.infokort = { skipped: 'not-configured' };
  }
  const normalizedNext = promoteGoogleBusinessFromOtherLinks(
    normalizeSalesDetailLinks(nextDetails, currentDetails),
    classifySalesLink
  );
  const currentOrgNumber = sales.sanitizeOrgNumber(currentClient.orgNumber);
  const changedFields = ['instagramUrl', 'facebookUrl', 'proffUrl', 'googleBusinessProfile'].filter((field) => {
    const previous = sanitizeText(currentDetails[field]);
    const nextValue = sanitizeText(normalizedNext[field]);
    if ((field === 'instagramUrl' || field === 'facebookUrl' || field === 'googleBusinessProfile') && previous !== nextValue) return true;
    if (nextValue && nextValue !== previous) return true;
    if (field === 'proffUrl' && previous && !nextValue && shouldResolveProffUrl(previous)) return true;
    return false;
  });
  if ((agentOrgNumber || proffOrgnr) && (agentOrgNumber || proffOrgnr) !== currentOrgNumber) changedFields.push('orgNumber');
  if (agentMeetingPlace && agentMeetingPlace !== currentMeetingPlace) changedFields.push('meetingPlace');
  if (agentIndustry && agentIndustry !== sanitizeText(currentClient.industry)) changedFields.push('industry');
  if (agentBrief && JSON.stringify(agentBrief) !== JSON.stringify(currentClient.clientBrief || null)) {
    changedFields.push('clientBrief');
  }
  if (resolvedBusinessName && normalizeLooseKey(resolvedBusinessName) !== normalizeLooseKey(currentBusinessName)) {
    changedFields.push('businessName');
  }
  if (resolvedWebsiteDomain !== currentWebsiteDomain) changedFields.push('websiteDomain');
  if (!changedFields.length) {
    return {
      updated: false,
      wouldUpdate: false,
      changedFields: [],
      resolvedDetails: currentDetails,
      resolvedMeetingPlace: currentMeetingPlace,
      resolvedBusinessName: currentBusinessName,
      resolvedWebsiteDomain: currentWebsiteDomain,
      socialDiagnostics,
    };
  }

  if (!persist) {
    return {
      updated: false,
      wouldUpdate: true,
      changedFields,
      clientId: targetClientId,
      resolvedDetails: normalizedNext,
      resolvedMeetingPlace,
      resolvedBusinessName,
      resolvedWebsiteDomain,
      socialDiagnostics,
    };
  }

  const updatePayload = {
    details: normalizedNext,
  };
  if (agentMeetingPlace && agentMeetingPlace !== currentMeetingPlace) {
    updatePayload.meetingPlace = agentMeetingPlace;
    updatePayload.businessAddress = agentMeetingPlace;
  } else if (!currentMeetingPlace && leadMeetingPlace) {
    updatePayload.meetingPlace = leadMeetingPlace;
  }
  if (agentIndustry) updatePayload.industry = agentIndustry;
  if (agentBrief) updatePayload.clientBrief = agentBrief;
  if (resolvedBusinessName && normalizeLooseKey(resolvedBusinessName) !== normalizeLooseKey(currentBusinessName)) {
    updatePayload.businessName = resolvedBusinessName;
  }
  if (resolvedWebsiteDomain !== currentWebsiteDomain) {
    updatePayload.websiteDomain = resolvedWebsiteDomain;
  }
  if (agentOrgNumber && agentOrgNumber !== currentOrgNumber) {
    updatePayload.orgNumber = agentOrgNumber;
  } else if (proffOrgnr && proffOrgnr !== currentOrgNumber) {
    updatePayload.orgNumber = proffOrgnr;
  }
  const updated = sales.updateSalesClient(targetClientId, updatePayload);
  return {
    updated: Boolean(updated),
    wouldUpdate: Boolean(updated),
    changedFields,
    clientId: targetClientId,
    resolvedDetails: normalizedNext,
    resolvedMeetingPlace: sanitizeText(updated?.meetingPlace || resolvedMeetingPlace),
    resolvedBusinessName: sanitizeText(updated?.businessName || resolvedBusinessName),
    resolvedWebsiteDomain: sanitizeText(updated?.websiteDomain || resolvedWebsiteDomain),
    socialDiagnostics,
  };
}

function scheduleSalesClientLinkEnrichment({
  clientId = '',
  lead = {},
  leadDataMap = new Map(),
} = {}) {
  if (!MYPHONER_AUTO_LINK_ENRICH_ENABLED) return;
  const targetClientId = sanitizeText(clientId);
  if (!targetClientId || pendingSalesLinkEnrichment.has(targetClientId)) return;
  pendingSalesLinkEnrichment.add(targetClientId);
  setTimeout(async () => {
    try {
      const result = await enrichSalesClientLinksFromMyphoner({
        clientId: targetClientId,
        lead,
        leadDataMap,
      });
      if (result?.updated && Array.isArray(result.changedFields) && result.changedFields.length) {
        console.log(
          `[sales] auto-enriched links for ${targetClientId}: ${result.changedFields.join(', ')}`
        );
      }
    } catch (error) {
      console.warn(
        `[sales] auto-enrich links failed for ${targetClientId}:`,
        sanitizeText(error?.message) || error
      );
    } finally {
      pendingSalesLinkEnrichment.delete(targetClientId);
    }
  }, 0);
}

function collectMissingSalesLinkFields(details = {}, businessName = '') {
  const normalized = normalizeSalesDetailLinks(details || {});
  const missing = [];
  if (!sanitizeText(normalized.googleBusinessProfile)) missing.push('googleBusinessProfile');
  if (shouldResolveProffUrl(normalized.proffUrl)) missing.push('proffUrl');
  if (
    !sanitizeText(normalized.instagramUrl) ||
    isLikelyInventedSocialProfileUrl(normalized.instagramUrl, businessName)
  ) {
    missing.push('instagramUrl');
  }
  if (
    !sanitizeText(normalized.facebookUrl) ||
    isLikelyInventedSocialProfileUrl(normalized.facebookUrl, businessName)
  ) {
    missing.push('facebookUrl');
  }
  return missing;
}

function collectMissingSalesBackfillFields(client = {}) {
  const source = client && typeof client === 'object' ? client : {};
  const missing = collectMissingSalesLinkFields(source?.details || {}, source?.businessName || '');
  if (!sanitizeText(source?.meetingPlace)) missing.push('meetingPlace');
  return missing;
}

function normalizeMyphonerLeadId(value = '') {
  return sanitizeText(value).replace(/[^\d]/g, '');
}

function extractMyphonerLeadIdsFromText(value = '') {
  const raw = String(value || '');
  if (!raw) return [];
  const ids = [];
  for (const match of raw.matchAll(/\/(?:api\/v2\/)?leads\/(\d+)/gi)) {
    if (match?.[1]) ids.push(normalizeMyphonerLeadId(match[1]));
  }
  for (const match of raw.matchAll(/\blead(?:\s*id)?\s*[:#-]?\s*(\d{6,})\b/gi)) {
    if (match?.[1]) ids.push(normalizeMyphonerLeadId(match[1]));
  }
  return [...new Set(ids.filter(Boolean))];
}

function collectMyphonerLeadIdsFromClient(client = {}) {
  const source = client && typeof client === 'object' ? client : {};
  const leadIds = [
    normalizeMyphonerLeadId(source?.myphoner?.leadId),
    ...(Array.isArray(source?.myphoner?.leadIds) ? source.myphoner.leadIds.map((entry) => normalizeMyphonerLeadId(entry)) : []),
  ]
    .filter(Boolean);

  const leadResourcePath = myphonerApi.parseMyPhonerResourcePath(
    sanitizeText(source?.myphoner?.leadResourceUrl),
    myphonerApi.getMyPhonerConfig()
  );
  if (leadResourcePath) {
    leadIds.push(
      normalizeMyphonerLeadId(myphonerApi.extractMyPhonerIdFromResource(leadResourcePath, 'leads'))
    );
  }

  const freeTextCandidates = [
    source?.details?.otherLinks,
    source?.businessName,
    source?.contactPerson,
    source?.myphoner?.winnerComment,
  ];
  for (const candidate of freeTextCandidates) {
    for (const extracted of extractMyphonerLeadIdsFromText(candidate)) {
      leadIds.push(extracted);
    }
  }
  return [...new Set(leadIds)];
}

function extractOrganizationNumberFromClientRecord(client = {}) {
  const source = client && typeof client === 'object' ? client : {};
  const fromField = sales.sanitizeOrgNumber(source?.orgNumber);
  if (fromField) return fromField;
  const fromProff = organizationNumberFromProffUrl(source?.details?.proffUrl || '');
  if (fromProff) return fromProff;
  const candidates = [
    source?.myphoner?.winnerComment,
    source?.businessName,
    source?.contactPerson,
  ];
  for (const candidate of candidates) {
    const digits = extractOrganizationNumberFromText(candidate, { requireChecksum: true });
    if (digits) return digits;
  }
  return '';
}

function extractGoogleBusinessRawValueFromLeadData(leadDataMap = new Map()) {
  return pickLeadDataValue(leadDataMap, [
    'google_business_profile',
    'google_business_url',
    'google_maps',
    'google_maps_url',
    'google_maps_link',
    'google_map_url',
    'maps_url',
    'gbp',
  ]);
}

function extractMyphonerLeadBusinessName(lead = {}, leadDataMap = new Map()) {
  const source = lead && typeof lead === 'object' ? lead : {};
  return pickFirstNonEmpty([
    source.primary_identifier,
    pickLeadDataValue(leadDataMap, ['company_name', 'business_name', 'company', 'firma', 'foretak', 'brreg_name', 'name']),
    pickLeadDataValue(leadDataMap, ['organization_name', 'org_name']),
  ]);
}

function extractMyphonerLeadContactName(lead = {}, leadDataMap = new Map()) {
  const source = lead && typeof lead === 'object' ? lead : {};
  return pickFirstNonEmpty([
    pickLeadDataValue(leadDataMap, ['contact_person', 'kontaktperson', 'full_name', 'fullname', 'contact_name', 'name']),
    source.secondary_identifier,
  ]);
}

function extractMyphonerLeadMeetingPlace(lead = {}, leadDataMap = new Map()) {
  const source = lead && typeof lead === 'object' ? lead : {};
  const map = leadDataMap instanceof Map ? leadDataMap : getLeadDataMap(source);
  return pickFirstNonEmpty([
    pickLeadDataValue(map, [
      'meeting_place',
      'meeting_address',
      'address',
      'visiting_address',
      'besoksadresse',
      'moteadresse',
      'forretningsadresse',
      'street_address',
      'street',
    ]),
    pickLeadDataValue(map, ['city', 'town', 'post_place', 'poststed', 'municipality', 'kommune']),
  ]);
}

function addLeadCatalogEntry(map, key, entry) {
  const normalizedKey = sanitizeText(key);
  if (!normalizedKey) return;
  const target = map.get(normalizedKey) || [];
  const existing = target.find((candidate) => sanitizeText(candidate?.leadId) === sanitizeText(entry?.leadId));
  if (!existing) target.push(entry);
  map.set(normalizedKey, target);
}

async function buildMyphonerLeadCatalog() {
  const emptyCatalog = {
    byOrgnr: new Map(),
    byBusinessPhone: new Map(),
    byBusiness: new Map(),
    leadById: new Map(),
    listCount: 0,
    leadCount: 0,
    errors: [],
  };
  if (!myphonerApi.isMyPhonerConfigured()) {
    return {
      ...emptyCatalog,
      errors: ['myphoner-not-configured'],
    };
  }

  const listsResponse = await myphonerApi.listMyPhonerLists();
  if (!listsResponse?.success) {
    return {
      ...emptyCatalog,
      errors: [sanitizeText(listsResponse?.error) || 'list-fetch-failed'],
    };
  }

  const lists = Array.isArray(listsResponse?.data) ? listsResponse.data : [];
  const byOrgnr = new Map();
  const byBusinessPhone = new Map();
  const byBusiness = new Map();
  const leadById = new Map();
  const errors = [];

  for (const list of lists) {
    const listId = sanitizeText(list?.id);
    if (!listId) continue;
    const listName = sanitizeText(list?.name);
    let previousPageLeadSignature = '';
    for (let page = 1; page <= MYPHONER_LEAD_CATALOG_MAX_PAGES; page += 1) {
      const pageSize = 100;
      const leadsResponse = await myphonerApi.listMyPhonerLeadsInList(listId, {
        page,
        per_page: pageSize,
      });
      if (!leadsResponse?.success) {
        errors.push(`list:${listId}:page:${page}:${sanitizeText(leadsResponse?.error) || 'lead-list-fetch-failed'}`);
        break;
      }
      const leads = Array.isArray(leadsResponse?.data) ? leadsResponse.data : [];
      if (!leads.length) break;
      const pageLeadSignature = leads
        .map((lead) => sanitizeText(lead?.id || lead?.lead_id || lead?.leadId))
        .filter(Boolean)
        .join(',');
      if (pageLeadSignature && pageLeadSignature === previousPageLeadSignature) break;
      previousPageLeadSignature = pageLeadSignature;
      for (const lead of leads) {
        const leadId = sanitizeText(lead?.id || lead?.lead_id || lead?.leadId);
        if (!leadId || leadById.has(leadId)) continue;
        const leadDataMap = getLeadDataMap(lead);
        const businessName = extractMyphonerLeadBusinessName(lead, leadDataMap);
        const businessKey = normalizeBusinessNameForMatch(businessName);
        const contactPerson = extractMyphonerLeadContactName(lead, leadDataMap);
        const contactKey = normalizeBusinessNameForMatch(contactPerson);
        const commentText = resolveLeadCommentText(lead, leadDataMap);
        const phone = pickMyphonerLeadPhone(lead, leadDataMap, commentText);
        const phoneDigits = normalizePhoneDigits(phone);
        const organizationNumber = extractOrganizationNumberFromLead(lead, leadDataMap);
        const meetingPlace = sanitizeText(extractMyphonerLeadMeetingPlace(lead, leadDataMap));
        const leadResourceUrl = sanitizeText(
          lead?.location || lead?.resource_url || `/api/v2/leads/${encodeURIComponent(leadId)}`
        );
        const entry = {
          leadId,
          leadResourceUrl,
          listId,
          listName,
          businessName: sanitizeText(businessName),
          businessKey,
          contactPerson: sanitizeText(contactPerson),
          contactKey,
          phoneDigits,
          organizationNumber,
          meetingPlace,
        };
        leadById.set(leadId, entry);
        if (organizationNumber) addLeadCatalogEntry(byOrgnr, organizationNumber, entry);
        if (businessKey) addLeadCatalogEntry(byBusiness, businessKey, entry);
        if (businessKey && phoneDigits) addLeadCatalogEntry(byBusinessPhone, `${businessKey}:${phoneDigits}`, entry);
      }
      if (leads.length < pageSize) break;
    }
  }

  return {
    byOrgnr,
    byBusinessPhone,
    byBusiness,
    leadById,
    listCount: lists.length,
    leadCount: leadById.size,
    errors,
  };
}

async function attemptRelinkSalesClientLead({
  client = {},
  dryRun = false,
  leadCatalog = null,
} = {}) {
  const source = client && typeof client === 'object' ? client : {};
  if (!source?.id) return { relinked: false, wouldRelink: false, reason: 'invalid-client' };
  const existingLeadIds = collectMyphonerLeadIdsFromClient(source);
  if (existingLeadIds.length || sanitizeText(source?.myphoner?.leadResourceUrl)) {
    return { relinked: false, wouldRelink: false, reason: 'already-linked' };
  }
  const catalog = leadCatalog && typeof leadCatalog === 'object' ? leadCatalog : null;
  if (!catalog) return { relinked: false, wouldRelink: false, reason: 'catalog-missing' };
  if (!Number(catalog.leadCount || 0)) {
    return { relinked: false, wouldRelink: false, reason: 'lead-catalog-empty' };
  }

  const orgnr = extractOrganizationNumberFromClientRecord(source);
  const businessKey = normalizeBusinessNameForMatch(source?.businessName);
  const phoneDigits = normalizePhoneDigits(source?.contactPhone);
  const contactKey = normalizeBusinessNameForMatch(source?.contactPerson);
  const sortCandidatesByLeadId = (list = []) =>
    [...list].sort((a, b) => Number(sanitizeText(b?.leadId || 0)) - Number(sanitizeText(a?.leadId || 0)));
  const filterCandidatesByContact = (list = []) => {
    if (!contactKey) return [];
    return list.filter((entry) => {
      const candidateContactKey = normalizeBusinessNameForMatch(entry?.contactKey || entry?.contactPerson || '');
      if (!candidateContactKey) return false;
      return (
        candidateContactKey === contactKey ||
        candidateContactKey.includes(contactKey) ||
        contactKey.includes(candidateContactKey)
      );
    });
  };
  const filterCandidatesByPhone = (list = []) => {
    if (!phoneDigits) return [];
    return list.filter((entry) => {
      const candidateDigits = normalizePhoneDigits(entry?.phoneDigits);
      if (!candidateDigits) return false;
      return (
        candidateDigits === phoneDigits ||
        candidateDigits.endsWith(phoneDigits) ||
        phoneDigits.endsWith(candidateDigits)
      );
    });
  };
  const pickDeterministicCandidate = (list = []) => {
    const candidates = Array.isArray(list) ? list.filter(Boolean) : [];
    if (!candidates.length || candidates.length > 5) return null;
    const businessValues = new Set(candidates.map((entry) => sanitizeText(entry?.businessKey)).filter(Boolean));
    const orgValues = new Set(candidates.map((entry) => sanitizeText(entry?.organizationNumber)).filter(Boolean));
    const phoneValues = new Set(candidates.map((entry) => sanitizeText(entry?.phoneDigits)).filter(Boolean));
    if (businessValues.size > 1) return null;
    if (orgValues.size > 1) return null;
    if (phoneValues.size > 1 && !phoneDigits) return null;
    return sortCandidatesByLeadId(candidates)[0] || null;
  };
  let candidate = null;
  let method = '';
  if (orgnr) {
    const orgMatches = catalog.byOrgnr.get(orgnr) || [];
    if (orgMatches.length === 1) {
      candidate = orgMatches[0];
      method = 'orgnr';
    } else if (orgMatches.length > 1) {
      const contactMatches = filterCandidatesByContact(orgMatches);
      if (contactMatches.length === 1) {
        candidate = contactMatches[0];
        method = 'orgnr-contact';
      } else {
        const deterministic = pickDeterministicCandidate(contactMatches.length ? contactMatches : orgMatches);
        if (deterministic) {
          candidate = deterministic;
          method = 'orgnr-duplicate';
        }
      }
    }
  }

  if (!candidate && businessKey && phoneDigits) {
    const key = `${businessKey}:${phoneDigits}`;
    const matches = catalog.byBusinessPhone.get(key) || [];
    if (matches.length === 1) {
      candidate = matches[0];
      method = 'business-phone';
    } else if (matches.length > 1) {
      const contactMatches = filterCandidatesByContact(matches);
      if (contactMatches.length === 1) {
        candidate = contactMatches[0];
        method = 'business-phone-contact';
      } else {
        const deterministic = pickDeterministicCandidate(contactMatches.length ? contactMatches : matches);
        if (deterministic) {
          candidate = deterministic;
          method = 'business-phone-duplicate';
        }
      }
    }
  }

  if (!candidate && businessKey) {
    const businessMatches = catalog.byBusiness.get(businessKey) || [];
    if (businessMatches.length === 1) {
      candidate = businessMatches[0];
      method = 'business';
    } else if (businessMatches.length > 1) {
      const contactMatches = filterCandidatesByContact(businessMatches);
      if (contactMatches.length === 1) {
        candidate = contactMatches[0];
        method = 'business-contact';
      } else {
        const phoneMatches = filterCandidatesByPhone(contactMatches.length ? contactMatches : businessMatches);
        if (phoneMatches.length === 1) {
          candidate = phoneMatches[0];
          method = 'business-phone-fallback';
        } else {
          const deterministic = pickDeterministicCandidate(
            phoneMatches.length ? phoneMatches : contactMatches.length ? contactMatches : businessMatches
          );
          if (deterministic) {
            candidate = deterministic;
            method = 'business-duplicate';
          }
        }
      }
    }
  }

  if (!candidate) {
    return {
      relinked: false,
      wouldRelink: false,
      reason: orgnr ? 'lead-link-ambiguous' : 'missing-lead-link',
    };
  }

  if (dryRun) {
    return {
      relinked: false,
      wouldRelink: true,
      reason: 'would-relink',
      method,
      candidate,
      client: source,
    };
  }

  const nextLeadIds = [...new Set([candidate.leadId, ...existingLeadIds].filter(Boolean))];
  const updated = sales.updateSalesClient(source.id, {
    myphoner: {
      ...(source.myphoner || {}),
      leadId: candidate.leadId,
      leadIds: nextLeadIds,
      listId: sanitizeText(source?.myphoner?.listId) || sanitizeText(candidate.listId),
      listName: sanitizeText(source?.myphoner?.listName) || sanitizeText(candidate.listName),
      leadResourceUrl: sanitizeText(source?.myphoner?.leadResourceUrl) || sanitizeText(candidate.leadResourceUrl),
      latestEventAt: nowIso(),
    },
  });

  return {
    relinked: Boolean(updated),
    wouldRelink: Boolean(updated),
    reason: updated ? 'relinked' : 'relink-failed',
    method,
    candidate,
    client: updated || source,
  };
}

function computeSalesLinksCoverage(clients = []) {
  const list = Array.isArray(clients) ? clients : [];
  const fields = ['googleBusinessProfile', 'proffUrl', 'instagramUrl', 'facebookUrl'];
  const fieldPresence = Object.fromEntries(fields.map((field) => [field, 0]));
  let withAll4 = 0;
  let withAny = 0;
  let withNone = 0;
  for (const client of list) {
    const details = normalizeSalesDetailLinks(client?.details || {});
    let presentCount = 0;
    for (const field of fields) {
      if (sanitizeText(details[field])) {
        fieldPresence[field] += 1;
        presentCount += 1;
      }
    }
    if (presentCount === fields.length) withAll4 += 1;
    if (presentCount > 0) withAny += 1;
    if (presentCount === 0) withNone += 1;
  }
  return {
    totalClients: list.length,
    withAll4,
    withAny,
    withNone,
    fieldPresence,
  };
}

async function fetchMyphonerLeadForSalesClient(client = {}) {
  if (!myphonerApi.isMyPhonerConfigured()) {
    return { lead: null, source: '', error: 'myphoner-not-configured' };
  }
  const source = client && typeof client === 'object' ? client : {};
  const leadIds = collectMyphonerLeadIdsFromClient(source);
  let lastError = '';
  const normalizeLeadFetchError = (response = {}) => {
    const status = Number(response?.status || 0);
    const raw = sanitizeText(response?.error || '');
    if (status === 429) return 'myphoner-rate-limited';
    if (/throttl|too many requests|429/i.test(raw)) return 'myphoner-rate-limited';
    return raw || '';
  };
  for (const leadId of leadIds) {
    const response = await myphonerApi.fetchMyPhonerLeadById(leadId);
    if (response?.success && response?.data && typeof response.data === 'object') {
      return { lead: response.data, source: `lead-id:${leadId}`, error: '' };
    }
    const nextError = normalizeLeadFetchError(response);
    if (nextError) lastError = nextError;
    if (nextError === 'myphoner-rate-limited') {
      return { lead: null, source: '', error: 'myphoner-rate-limited' };
    }
  }
  const leadResourceUrl = sanitizeText(source?.myphoner?.leadResourceUrl);
  if (leadResourceUrl) {
    const response = await myphonerApi.fetchMyPhonerLeadByResource(leadResourceUrl);
    if (response?.success && response?.data && typeof response.data === 'object') {
      return { lead: response.data, source: 'lead-resource', error: '' };
    }
    const nextError = normalizeLeadFetchError(response);
    if (nextError) lastError = nextError;
    if (nextError === 'myphoner-rate-limited') {
      return { lead: null, source: '', error: 'myphoner-rate-limited' };
    }
  }
  return { lead: null, source: '', error: lastError || 'lead-not-found' };
}

async function backfillSalesWebsiteAndBusinessFields({
  clients = [],
  dryRun = false,
  limit = 0,
} = {}) {
  const sourceClients = Array.isArray(clients) ? clients : [];
  const parsedLimit = Number(limit);
  const maxClients = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.max(1, Math.trunc(parsedLimit)) : 0;
  const selectedClients = maxClients ? sourceClients.slice(0, maxClients) : sourceClients;
  const summary = {
    selectedClients: selectedClients.length,
    processedClients: 0,
    updatedClients: 0,
    wouldUpdateClients: 0,
    unchangedClients: 0,
    unresolvedClients: 0,
    reasonCounts: {},
  };
  const changed = [];
  const unresolved = [];

  const registerReason = (reason = '') => {
    const key = sanitizeText(reason);
    if (!key) return;
    summary.reasonCounts[key] = Number(summary.reasonCounts[key] || 0) + 1;
  };

  for (const client of selectedClients) {
    const clientId = sanitizeText(client?.id);
    if (!clientId) continue;
    summary.processedClients += 1;
    const currentWebsiteDomain = sanitizeText(client?.websiteDomain);
    const sanitizedWebsiteDomain = sanitizeSalesWebsiteDomain(currentWebsiteDomain);
    const patch = {};
    const reasons = [];

    if (currentWebsiteDomain !== sanitizedWebsiteDomain) {
      patch.websiteDomain = sanitizedWebsiteDomain;
      reasons.push(sanitizedWebsiteDomain ? 'website-domain-normalized' : 'website-domain-cleared');
    }

    const hasPatch = Object.keys(patch).length > 0;
    if (hasPatch) {
      if (dryRun) {
        summary.wouldUpdateClients += 1;
      } else {
        sales.updateSalesClient(clientId, patch);
        summary.updatedClients += 1;
      }
      changed.push({
        clientId,
        businessName: sanitizeText(client?.businessName),
        changedFields: Object.keys(patch),
        values: patch,
        reasons,
      });
    } else {
      summary.unchangedClients += 1;
    }
    for (const reason of reasons) registerReason(reason);
  }

  return {
    summary,
    changed,
    unresolved,
  };
}

function collectSalesRecordingDiagnostics(clients = []) {
  const sourceClients = Array.isArray(clients) ? clients : [];
  const summary = {
    scannedClients: sourceClients.length,
    missingRecordingClients: 0,
    reasonCounts: {},
  };
  const unresolved = [];
  const registerReason = (reason = '') => {
    const key = sanitizeText(reason);
    if (!key) return;
    summary.reasonCounts[key] = Number(summary.reasonCounts[key] || 0) + 1;
  };

  for (const client of sourceClients) {
    const recordingUrl = sanitizeText(client?.myphoner?.latestRecordingUrl);
    if (recordingUrl) continue;
    summary.missingRecordingClients += 1;
    const leadId = sanitizeText(client?.myphoner?.leadId);
    const syncReason = sanitizeText(client?.myphoner?.latestRecordingSyncReason);
    const lastRecordingWebhookAt = sanitizeText(client?.myphoner?.lastRecordingWebhookAt);
    const reason = syncReason || (leadId ? (lastRecordingWebhookAt ? 'recording-url-missing' : 'recording-webhook-missing') : 'missing-lead-link');
    registerReason(reason);
    unresolved.push({
      clientId: sanitizeText(client?.id),
      businessName: sanitizeText(client?.businessName),
      leadId,
      lastRecordingWebhookAt,
      reason,
    });
  }

  return {
    summary,
    unresolved,
  };
}

async function runSalesDataIntegrityBackfill({
  dryRun = true,
  limit = 0,
  baseUrl = '',
  onlyMissingLinks = true,
} = {}) {
  const allClients = sales.getSalesClients();
  const parsedLimit = Number(limit);
  const maxClients = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.max(1, Math.trunc(parsedLimit)) : 0;
  const selectedClients = maxClients ? allClients.slice(0, maxClients) : allClients;
  const selectedClientIds = new Set(selectedClients.map((client) => sanitizeText(client?.id)).filter(Boolean));

  const websiteAndBusiness = await backfillSalesWebsiteAndBusinessFields({
    clients: selectedClients,
    dryRun,
  });
  const links = await backfillExistingSalesClientLinks({
    clients: selectedClients,
    onlyMissing: Boolean(onlyMissingLinks),
    dryRun,
    repairLeadLinks: true,
  });
  const calendar = await backfillMissingSalesCalendarEvents({
    dryRun,
    limit: maxClients,
  });

  const normalizedBaseUrl = normalizeHttpBaseUrl(baseUrl);
  let recordings = {
    summary: {
      skipped: 'missing-base-url',
    },
    applied: [],
    filesWithoutPhone: [],
    unmatchedByPhone: [],
  };
  if (normalizedBaseUrl) {
    recordings = await syncLocalMyphonerRecordings({
      baseUrl: normalizedBaseUrl,
      persist: !dryRun,
      fillMissingOnly: true,
    });
  }

  const refreshedSelectedClients = sales
    .getSalesClients()
    .filter((client) => selectedClientIds.has(sanitizeText(client?.id)));
  const recordingDiagnostics = collectSalesRecordingDiagnostics(
    dryRun ? selectedClients : refreshedSelectedClients
  );

  return {
    summary: {
      selectedClients: selectedClients.length,
      dryRun: Boolean(dryRun),
      onlyMissingLinks: Boolean(onlyMissingLinks),
      normalizedBaseUrl,
    },
    websiteAndBusiness,
    links,
    calendar,
    recordings,
    recordingDiagnostics,
  };
}

async function backfillExistingSalesClientLinks({
  clients = [],
  onlyMissing = true,
  dryRun = false,
  limit = 0,
  repairLeadLinks = true,
} = {}) {
  const allClients = Array.isArray(clients) ? clients : [];
  const parsedLimit = Number(limit);
  const maxClients = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.max(1, Math.trunc(parsedLimit)) : 0;
  const selectedClients = maxClients ? allClients.slice(0, maxClients) : allClients;
  const selectedClientIds = new Set(selectedClients.map((client) => sanitizeText(client?.id)).filter(Boolean));
  const coverageBefore = computeSalesLinksCoverage(selectedClients);
  const summary = {
    totalClients: allClients.length,
    selectedClients: selectedClients.length,
    onlyMissing: Boolean(onlyMissing),
    dryRun: Boolean(dryRun),
    eligibleClients: 0,
    processedClients: 0,
    skippedNoMissing: 0,
    updatedClients: 0,
    wouldUpdateClients: 0,
    unchangedClients: 0,
    leadFetched: 0,
    leadFetchFailed: 0,
    leadRelinked: 0,
    leadWouldRelink: 0,
    leadRelinkFailed: 0,
    unresolvedClients: 0,
    errors: 0,
    coverageBefore,
    coverageAfter: coverageBefore,
    reasonCounts: {},
  };
  const changed = [];
  const failures = [];
  const unresolved = [];
  let leadCatalog = null;
  let skipLeadFetchDueToRateLimit = false;

  const registerReason = (reason = '') => {
    const key = sanitizeText(reason);
    if (!key) return;
    summary.reasonCounts[key] = Number(summary.reasonCounts[key] || 0) + 1;
  };

  const ensureLeadCatalog = async () => {
    if (leadCatalog) return leadCatalog;
    leadCatalog = await buildMyphonerLeadCatalog();
    return leadCatalog;
  };

  for (const client of selectedClients) {
    const targetClientId = sanitizeText(client?.id);
    if (!targetClientId) continue;
    let workingClient = client;
    const missingFields = collectMissingSalesBackfillFields(client);
    if (onlyMissing && !missingFields.length) {
      summary.skippedNoMissing += 1;
      registerReason('no-missing-fields');
      continue;
    }

    summary.eligibleClients += 1;
    const clientReasons = [];
    let leadResult = skipLeadFetchDueToRateLimit
      ? { lead: null, source: '', error: 'myphoner-rate-limited' }
      : await fetchMyphonerLeadForSalesClient(workingClient);
    if (sanitizeText(leadResult?.error) === 'myphoner-rate-limited') {
      skipLeadFetchDueToRateLimit = true;
      clientReasons.push('myphoner-rate-limited');
    }
    if (!leadResult?.lead && repairLeadLinks && sanitizeText(leadResult?.error) !== 'myphoner-rate-limited') {
      const catalog = await ensureLeadCatalog();
      const relinkResult = await attemptRelinkSalesClientLead({
        client: workingClient,
        dryRun: Boolean(dryRun),
        leadCatalog: catalog,
      });
      if (relinkResult?.relinked) {
        summary.leadRelinked += 1;
        workingClient = relinkResult.client || workingClient;
        clientReasons.push(`lead-relinked:${sanitizeText(relinkResult.method || 'unknown')}`);
      } else if (relinkResult?.wouldRelink) {
        summary.leadWouldRelink += 1;
        clientReasons.push(`would-relink:${sanitizeText(relinkResult.method || 'unknown')}`);
      } else if (sanitizeText(relinkResult?.reason) && relinkResult.reason !== 'already-linked') {
        summary.leadRelinkFailed += 1;
        clientReasons.push(sanitizeText(relinkResult.reason));
      }
      if (relinkResult?.candidate?.leadId) {
        const leadFetchAfterRelink = await myphonerApi.fetchMyPhonerLeadById(relinkResult.candidate.leadId);
        if (leadFetchAfterRelink?.success && leadFetchAfterRelink?.data && typeof leadFetchAfterRelink.data === 'object') {
          leadResult = {
            lead: leadFetchAfterRelink.data,
            source: `lead-id:${sanitizeText(relinkResult.candidate.leadId)}`,
            error: '',
          };
        }
      }
    }

    if (leadResult?.lead) summary.leadFetched += 1;
    else if (leadResult?.error && leadResult.error !== 'myphoner-not-configured') summary.leadFetchFailed += 1;

    if (!leadResult?.lead && leadResult?.error) {
      const normalizedLeadError = sanitizeText(leadResult.error);
      if (normalizedLeadError === 'lead-not-found' || normalizedLeadError === 'missing-lead-link') {
        clientReasons.push('missing-lead-link');
      } else if (normalizedLeadError === 'myphoner-rate-limited') {
        clientReasons.push('myphoner-rate-limited');
      } else {
        clientReasons.push('lead-fetch-failed');
      }
    }

    const leadPayload = leadResult?.lead && typeof leadResult.lead === 'object' ? leadResult.lead : {};
    const map = getLeadDataMap(leadPayload);
    const googleRaw = extractGoogleBusinessRawValueFromLeadData(map);
    const orgnrFromLead = extractOrganizationNumberFromLead(leadPayload, map);
    const orgnrFromClient = extractOrganizationNumberFromClientRecord(workingClient);
    const resolvedOrgnr = sanitizeText(orgnrFromLead || orgnrFromClient);
    try {
      const result = await enrichSalesClientLinksFromMyphoner({
        clientId: targetClientId,
        lead: leadPayload,
        leadDataMap: map,
        persist: !dryRun,
      });
      const compactSocialDiagnostics = {
        instagram: {
          reason: sanitizeText(result?.socialDiagnostics?.instagram?.reason),
          queryCount: Number(result?.socialDiagnostics?.instagram?.queryCount || 0),
          rawResultCount: Number(result?.socialDiagnostics?.instagram?.rawResultCount || 0),
          uniqueCandidateCount: Number(result?.socialDiagnostics?.instagram?.uniqueCandidateCount || 0),
        },
        facebook: {
          reason: sanitizeText(result?.socialDiagnostics?.facebook?.reason),
          queryCount: Number(result?.socialDiagnostics?.facebook?.queryCount || 0),
          rawResultCount: Number(result?.socialDiagnostics?.facebook?.rawResultCount || 0),
          uniqueCandidateCount: Number(result?.socialDiagnostics?.facebook?.uniqueCandidateCount || 0),
        },
      };
      summary.processedClients += 1;
      if (result?.updated) summary.updatedClients += 1;
      else if (result?.wouldUpdate) summary.wouldUpdateClients += 1;
      else summary.unchangedClients += 1;
      if ((result?.updated || result?.wouldUpdate) && Array.isArray(result?.changedFields) && result.changedFields.length) {
        changed.push({
          clientId: targetClientId,
          businessName: sanitizeText(client?.businessName),
          changedFields: result.changedFields,
          missingBefore: missingFields,
          leadSource: sanitizeText(leadResult?.source || ''),
          dryRun: Boolean(dryRun),
          socialDiagnostics: compactSocialDiagnostics,
        });
      }

      const resolvedDetails = normalizeSalesDetailLinks(result?.resolvedDetails || workingClient?.details || {});
      const resolvedMeetingPlace = sanitizeText(result?.resolvedMeetingPlace || workingClient?.meetingPlace);
      const remainingMissing = collectMissingSalesBackfillFields({
        details: resolvedDetails,
        meetingPlace: resolvedMeetingPlace,
        businessName: sanitizeText(result?.resolvedBusinessName || workingClient?.businessName),
      });
      if (remainingMissing.includes('googleBusinessProfile')) {
        if (googleRaw) clientReasons.push('google-url-unparseable');
        else clientReasons.push('missing-google-metadata');
      }
      if (remainingMissing.includes('proffUrl')) {
        if (!resolvedOrgnr) clientReasons.push('missing-orgnr');
        else clientReasons.push('proff-unresolved');
      }
      if (remainingMissing.includes('instagramUrl')) {
        const instagramReason = sanitizeText(compactSocialDiagnostics.instagram.reason);
        if (instagramReason) clientReasons.push(`social-instagram:${instagramReason}`);
      }
      if (remainingMissing.includes('facebookUrl')) {
        const facebookReason = sanitizeText(compactSocialDiagnostics.facebook.reason);
        if (facebookReason) clientReasons.push(`social-facebook:${facebookReason}`);
      }
      if (remainingMissing.includes('instagramUrl') || remainingMissing.includes('facebookUrl')) {
        clientReasons.push('social-low-confidence');
      }
      if (remainingMissing.includes('meetingPlace')) {
        clientReasons.push('missing-meeting-address');
      }

      const uniqueReasons = [...new Set(clientReasons.filter(Boolean))];
      if (remainingMissing.length) {
        summary.unresolvedClients += 1;
        unresolved.push({
          clientId: targetClientId,
          businessName: sanitizeText(workingClient?.businessName),
          missingBefore: missingFields,
          missingAfter: remainingMissing,
          reasons: uniqueReasons,
          leadSource: sanitizeText(leadResult?.source || ''),
          socialDiagnostics: compactSocialDiagnostics,
        });
      }
      for (const reason of uniqueReasons) registerReason(reason);
    } catch (error) {
      summary.errors += 1;
      registerReason('backfill-error');
      failures.push({
        clientId: targetClientId,
        businessName: sanitizeText(workingClient?.businessName),
        message: sanitizeText(error?.message) || 'Unknown backfill error',
      });
    }
  }

  if (!dryRun) {
    const refreshed = sales.getSalesClients().filter((client) => selectedClientIds.has(sanitizeText(client?.id)));
    summary.coverageAfter = computeSalesLinksCoverage(refreshed);
  }
  if (leadCatalog && typeof leadCatalog === 'object') {
    summary.leadCatalog = {
      listCount: Number(leadCatalog.listCount || 0),
      leadCount: Number(leadCatalog.leadCount || 0),
      errors: Array.isArray(leadCatalog.errors) ? leadCatalog.errors : [],
    };
  }

  return {
    summary,
    changed,
    failures,
    unresolved,
  };
}

function extractDomainFromMyphonerValue(value = '') {
  return sanitizeMyphonerFieldValue(value);
}

function getMyphonerLeadId(lead = {}, resourcePath = '') {
  const source = lead && typeof lead === 'object' ? lead : {};
  const direct = sanitizeText(source.id || source.lead_id || source.leadId);
  if (direct) return direct;
  const fromLocation = myphonerApi.extractMyPhonerIdFromResource(
    sanitizeText(source.location || source.resource_url || resourcePath),
    'leads'
  );
  return sanitizeText(fromLocation);
}

function buildSalesInputFromMyphonerLead(lead = {}, resourcePath = '') {
  const source = lead && typeof lead === 'object' ? lead : {};
  const leadDataMap = getLeadDataMap(source);
  const fullName = pickLeadDataValue(leadDataMap, ['contact_person', 'full_name', 'fullname', 'contact_name', 'name']);
  const firstName = pickLeadDataValue(leadDataMap, ['first_name', 'firstname']);
  const lastName = pickLeadDataValue(leadDataMap, ['last_name', 'lastname']);
  const contactPerson = pickFirstNonEmpty([
    pickLeadDataValue(leadDataMap, ['contact_person', 'kontaktperson']),
    fullName,
    `${firstName} ${lastName}`.trim(),
    source.secondary_identifier,
    source.primary_identifier,
  ]);
  const businessName = pickFirstNonEmpty([
    source.primary_identifier,
    pickLeadDataValue(leadDataMap, ['company_name', 'business_name', 'company', 'firma', 'foretak', 'brreg_name', 'name']),
    pickLeadDataValue(leadDataMap, ['organization_name', 'org_name']),
    contactPerson,
    `Myphoner lead ${getMyphonerLeadId(source, resourcePath) || 'unknown'}`,
  ]);
  const meetingPlaceRaw = pickFirstNonEmpty([
    pickLeadDataValue(leadDataMap, ['meeting_place', 'meeting_address', 'address', 'visiting_address', 'besoksadresse', 'moteadresse']),
    pickLeadDataValue(leadDataMap, ['city', 'town', 'post_place', 'poststed']),
  ]);
  const winnerCategory = normalizeMyphonerWinnerCategory(
    pickFirstNonEmpty([
      source.category,
      source.last_event?.category,
      source.last_action_or_note?.category,
      pickLeadDataValue(leadDataMap, ['winner_category', 'meeting_category', 'appointment_category']),
    ])
  );
  const meetingMode = inferMeetingModeFromMyphonerLead(source, leadDataMap, meetingPlaceRaw, {
    winnerCategory,
  });
  const meetingAt = parseMyphonerMeetingAt(source, leadDataMap);
  const commentText = resolveLeadCommentText(source, leadDataMap);
  const contactEmail = pickMyphonerLeadEmail(source, leadDataMap, commentText);
  const contactPhone = pickMyphonerLeadPhone(source, leadDataMap, commentText);
  const websiteDomain = extractDomainFromMyphonerValue(
    pickMyphonerWebsiteDomainValue(source, leadDataMap)
  );
  return buildSalesInput(
    {
      businessName,
      contactPerson: contactPerson || businessName,
      contactEmail,
      contactPhone:
        contactPhone ||
        normalizePhoneCandidate(
          pickFirstNonEmpty([source.tertiary_identifier, source.destination_number])
        ),
      meetingMode,
      meetingPlace: meetingPlaceRaw,
      agreedTime: Boolean(meetingAt),
      meetingAt,
      industry: pickLeadDataValue(leadDataMap, ['industry', 'branche', 'bransje']),
      websiteDomain,
      orgNumber: extractOrganizationNumberFromLead(source, leadDataMap),
      details: buildSalesDetailsFromMyphonerLead(source, leadDataMap),
    },
    { requireCore: false }
  );
}

/** Newest winner event time on a MyPhoner lead ('' when the lead carries none). */
function latestMyphonerWinnerAt(lead = {}) {
  const source = lead && typeof lead === 'object' ? lead : {};
  const events = [...(Array.isArray(source.events) ? source.events : []), source.last_event, source.last_action_or_note];
  let latest = '';
  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    const marks = [event.kind || event.type || event.event || event.action, event.state].map((value) => sanitizeText(value).toLowerCase());
    if (!marks.some((value) => value === 'winner' || value === 'won')) continue;
    const at = myphonerApi.parseMyPhonerDateToIso(event.created_at || event.createdAt);
    if (at && (!latest || Date.parse(at) > Date.parse(latest))) latest = at;
  }
  return latest;
}

/** Card fields after a MyPhoner winner. `winnerAt` (newest winner event) decides whether a voided card may take a time. */
function mergeMyphonerSalesInput(existing = {}, incoming = {}, { winnerAt = '' } = {}) {
  const current = existing && typeof existing === 'object' ? existing : {};
  const next = incoming && typeof incoming === 'object' ? incoming : {};
  const incomingHasMeeting = Boolean(next.meetingAt);
  const meeting = resolveMeetingAtOnMyphonerMerge(
    current,
    incomingHasMeeting ? next.meetingAt : '',
    { winnerAt }
  );
  const mergedMeetingMode = resolveMeetingModeOnMyphonerMerge(current, next.meetingMode);
  const nextEmail = sanitizeText(next.contactEmail);
  const currentEmail = sanitizeText(current.contactEmail);
  const currentEmailIsReal = Boolean(currentEmail)
    && !isSyntheticMyphonerFallbackEmail(currentEmail)
    && !isMissingEmailPlaceholder(currentEmail);
  const mergedEmail = currentEmailIsReal
    ? currentEmail
    : (nextEmail || (isSyntheticMyphonerFallbackEmail(currentEmail) || isMissingEmailPlaceholder(currentEmail) ? '' : currentEmail));
  const keep = (stored, incoming) => sanitizeText(stored) || sanitizeText(incoming);
  const merged = buildSalesInput(
    {
      businessName: keep(current.businessName, next.businessName),
      contactPerson: keep(current.contactPerson, next.contactPerson) || keep(current.businessName, next.businessName),
      contactEmail: mergedEmail,
      contactPhone: keep(current.contactPhone, next.contactPhone),
      industry: keep(current.industry, next.industry),
      websiteDomain: sanitizeSalesWebsiteDomain(keep(current.websiteDomain, next.websiteDomain)),
      orgNumber: keep(current.orgNumber, next.orgNumber),
      details: mergeKeptSalesDetailLinks(next.details || {}, current.details || {}),
      meetingMode: mergedMeetingMode,
      meetingPlace: keep(current.meetingPlace, next.meetingPlace),
      agreedTime: meeting.agreedTime,
      meetingAt: meeting.meetingAt,
    },
    { existing: current, requireCore: false }
  );
  merged.meetingAtSource = meeting.meetingAtSource;
  if (!merged.businessName) merged.businessName = current.businessName || 'Myphoner client';
  if (!merged.contactPerson) merged.contactPerson = current.contactPerson || merged.businessName;
  return merged;
}

function buildMyphonerMetaPatch({
  lead = {},
  resourcePath = '',
  winnerCategory = '',
  winnerComment = '',
  recording = null,
  eventType = 'winner',
} = {}) {
  const source = lead && typeof lead === 'object' ? lead : {};
  const leadId = getMyphonerLeadId(source, resourcePath);
  const listIdRaw =
    source.list_id ??
    source.listId ??
    source.list_location ??
    source.listLocation ??
    '';
  const listId = sanitizeText(
    myphonerApi.extractMyPhonerIdFromResource(String(listIdRaw || ''), 'lists') || listIdRaw
  );
  const timestamp = nowIso();
  const recordingMeta = recording && typeof recording === 'object' ? recording : {};
  const patch = {
    latestEventAt: timestamp,
  };
  if (leadId) patch.leadId = leadId;
  if (listId) patch.listId = listId;
  const listName = sanitizeMyphonerFieldValue(source.list_name || source.listName);
  if (listName) patch.listName = listName;
  const leadResourceUrl = sanitizeText(resourcePath || source.location || source.resource_url);
  if (leadResourceUrl) patch.leadResourceUrl = leadResourceUrl;
  if (eventType === 'winner') {
    const leadDataMap = getLeadDataMap(source);
    const meetingPlaceHint = pickFirstNonEmpty([
      pickLeadDataValue(leadDataMap, ['meeting_place', 'meeting_address', 'address', 'visiting_address', 'besoksadresse', 'moteadresse']),
      pickLeadDataValue(leadDataMap, ['city', 'town', 'post_place', 'poststed']),
    ]);
    const category = normalizeMyphonerWinnerCategory(
      pickFirstNonEmpty([
        winnerCategory,
        source.category,
        source.last_event?.category,
        source.last_action_or_note?.category,
        pickLeadDataValue(leadDataMap, ['winner_category', 'meeting_category', 'appointment_category']),
      ])
    );
    const inferredMeetingMode = inferMeetingModeFromMyphonerLead(source, leadDataMap, meetingPlaceHint, {
      winnerCategory: category,
    });
    patch.winnerCategory = category || (inferredMeetingMode === 'in-person' ? 'irl' : 'online');
    const comment = pickFirstNonEmpty([winnerComment, source.last_event?.comment, source.last_action_or_note?.comment, source.comment]);
    if (comment) patch.winnerComment = comment;
  }
  if (eventType === 'winner') patch.lastWinnerWebhookAt = timestamp;
  if (eventType === 'recording') patch.lastRecordingWebhookAt = timestamp;

  const callId = sanitizeText(recordingMeta.callId);
  if (callId) patch.latestCallId = callId;
  const callStartedAt = sanitizeText(recordingMeta.callStartedAt);
  if (callStartedAt) patch.latestCallStartedAt = callStartedAt;
  if (Number.isFinite(Number(recordingMeta.durationSeconds))) {
    patch.latestCallDurationSeconds = Number(recordingMeta.durationSeconds);
  }
  const callUserEmail = sanitizeText(recordingMeta.userEmail);
  if (callUserEmail) patch.latestCallUserEmail = callUserEmail;
  if (eventType === 'winner') {
    const booking = extractBookingFromLead(source, callUserEmail ? { userEmail: callUserEmail } : null);
    if (booking.bookedByEmail) patch.bookedByEmail = booking.bookedByEmail;
    if (booking.bookedByName) patch.bookedByName = booking.bookedByName;
    patch.bookedAt = booking.bookedAt || timestamp;
    if (!patch.listName && booking.listName) patch.listName = booking.listName;
    if (!patch.listId && booking.listId) patch.listId = booking.listId;
  }
  const destination = sanitizeText(recordingMeta.destinationNumber);
  if (destination) patch.latestCallDestinationNumber = destination;
  const recordingUrl = sanitizeText(recordingMeta.recordingUrl);
  if (recordingUrl) {
    patch.latestRecordingUrl = recordingUrl;
    patch.latestRecordingSyncReason = 'recording-url-synced';
  }
  return patch;
}

function findSalesClientByPhone(phone = '') {
  const targetDigits = normalizePhoneDigits(phone);
  if (!targetDigits) return null;
  const all = myphonerMatchCandidates(sales.getSalesClients());
  return (
    all.find((client) => {
      const currentDigits = normalizePhoneDigits(client.contactPhone);
      if (!currentDigits) return false;
      return currentDigits === targetDigits || currentDigits.endsWith(targetDigits) || targetDigits.endsWith(currentDigits);
    }) || null
  );
}

function findSalesClientForMyphonerLead(lead = {}, resourcePath = '') {
  const source = lead && typeof lead === 'object' ? lead : {};
  const leadDataMap = getLeadDataMap(source);
  const commentText = resolveLeadCommentText(source, leadDataMap);
  const leadId = getMyphonerLeadId(source, resourcePath);
  if (leadId) {
    const byLead = sales.getSalesClientByMyphonerLeadId(leadId);
    if (byLead) return byLead;
    // Do not merge two distinct Myphoner winner leads onto one existing lead-linked sales row.
    // We only allow fallback matching to rows that are not already linked to another lead ID.
    const email = normalizeEmail(pickMyphonerLeadEmail(source, leadDataMap, commentText));
    if (email) {
      const byUnlinkedEmail = myphonerMatchCandidates(sales.getSalesClients()).find((client) => {
        const clientEmail = normalizeEmail(client.contactEmail);
        const linkedLeadId = sanitizeText(client.myphoner?.leadId);
        return clientEmail === email && !linkedLeadId;
      });
      if (byUnlinkedEmail) return byUnlinkedEmail;
    }
    const phone = pickMyphonerLeadPhone(source, leadDataMap, commentText) || normalizePhoneCandidate(source.destination_number);
    if (phone) {
      const targetDigits = normalizePhoneDigits(phone);
      const byUnlinkedPhone = myphonerMatchCandidates(sales.getSalesClients()).find((client) => {
        const linkedLeadId = sanitizeText(client.myphoner?.leadId);
        if (linkedLeadId) return false;
        const currentDigits = normalizePhoneDigits(client.contactPhone);
        if (!currentDigits || !targetDigits) return false;
        return (
          currentDigits === targetDigits ||
          currentDigits.endsWith(targetDigits) ||
          targetDigits.endsWith(currentDigits)
        );
      });
      if (byUnlinkedPhone) return byUnlinkedPhone;

      const incomingBusinessKey = normalizeLooseKey(
        pickFirstNonEmpty([
          source.primary_identifier,
          pickLeadDataValue(leadDataMap, ['company_name', 'business_name', 'company', 'firma', 'foretak', 'brreg_name', 'name']),
        ])
      );
      const incomingContactKey = normalizeLooseKey(
        pickFirstNonEmpty([
          pickLeadDataValue(leadDataMap, ['contact_person', 'kontaktperson', 'full_name', 'name']),
          source.secondary_identifier,
        ])
      );
      const byLinkedDuplicate = myphonerMatchCandidates(sales.getSalesClients()).find((client) => {
        const linkedLeadId = sanitizeText(client.myphoner?.leadId);
        if (!linkedLeadId || linkedLeadId === leadId) return false;
        const currentDigits = normalizePhoneDigits(client.contactPhone);
        if (!currentDigits || !targetDigits) return false;
        const phoneMatches =
          currentDigits === targetDigits ||
          currentDigits.endsWith(targetDigits) ||
          targetDigits.endsWith(currentDigits);
        if (!phoneMatches) return false;
        const businessKey = normalizeLooseKey(client.businessName);
        const contactKey = normalizeLooseKey(client.contactPerson);
        const businessMatches =
          incomingBusinessKey &&
          businessKey &&
          (businessKey === incomingBusinessKey ||
            businessKey.includes(incomingBusinessKey) ||
            incomingBusinessKey.includes(businessKey));
        const contactMatches =
          incomingContactKey &&
          contactKey &&
          (contactKey === incomingContactKey ||
            contactKey.includes(incomingContactKey) ||
            incomingContactKey.includes(contactKey));
        return Boolean(businessMatches || (contactMatches && incomingBusinessKey && !businessKey));
      });
      if (byLinkedDuplicate) return byLinkedDuplicate;
    }
    return null;
  }
  const email = normalizeEmail(pickMyphonerLeadEmail(source, leadDataMap, commentText));
  if (email) {
    const byEmail = myphonerMatchCandidates(sales.getSalesClients()).find((client) => normalizeEmail(client.contactEmail) === email);
    if (byEmail) return byEmail;
  }
  const phone = pickMyphonerLeadPhone(source, leadDataMap, commentText) || normalizePhoneCandidate(source.destination_number);
  return findSalesClientByPhone(phone);
}

async function listSalesUsers() {
  let users = [];
  try {
    users = await store.getAllUsers();
  } catch {
    users = [];
  }
  return Array.isArray(users)
    ? users.filter((user) => sanitizeText(user?.role).toLowerCase() === 'sales' && sanitizeText(user?.id))
    : [];
}

/** MyPhoner holds the client on admin:damian@asoldi.com. A rep already chosen in Sales is kept. */
async function resolveMyphonerSalesOwnerId(_lead = {}, existingOwnerId = '') {
  const salesUsers = await listSalesUsers();
  return pickMyphonerSalesOwnerId({
    existingOwnerId,
    salesUsers,
    defaultOwnerKey: MYPHONER_DEFAULT_SALES_OWNER_KEY,
  });
}

async function ownerIsGeneralSalesBucket(accountKey = '') {
  const key = sanitizeText(accountKey);
  if (!key.startsWith('sales:')) return false;
  const salesUsers = await listSalesUsers();
  return isGeneralSalesOwnerKey(key, {
    salesUsers,
    defaultOwnerKey: MYPHONER_DEFAULT_SALES_OWNER_KEY,
  });
}

async function upsertSalesClientFromMyphonerLead({
  lead = {},
  resourcePath = '',
  winnerCategory = '',
  winnerComment = '',
} = {}) {
  const source = lead && typeof lead === 'object' ? lead : {};
  const leadId = getMyphonerLeadId(source, resourcePath);
  const existing = findSalesClientForMyphonerLead(source, resourcePath);
  if (myphonerSyncSkipReason(existing)) return { client: existing, created: false, warnings: [], skipped: 'test-client' };
  const incomingInput = buildSalesInputFromMyphonerLead(source, resourcePath);
  const leadDataMap = getLeadDataMap(source);
  const winnerCommentText = pickFirstNonEmpty([
    winnerComment,
    source.last_event?.comment,
    source.last_action_or_note?.comment,
    source.comment,
    pickLeadDataValue(leadDataMap, ['winner_comment', 'comment', 'notes', 'note']),
  ]);
  const phoneForRecording =
    pickMyphonerLeadPhone(source, leadDataMap, winnerCommentText) ||
    normalizePhoneCandidate(source.destination_number || source.tertiary_identifier || '');
  const storedRecording =
    (leadId ? myphonerIntegration.getRecordingForLead(leadId) : null) ||
    (phoneForRecording ? myphonerIntegration.getRecordingForPhone(phoneForRecording) : null) ||
    null;
  const resolvedOwnerId = await resolveMyphonerSalesOwnerId(source, existing?.ownerId || '');
  const myphonerPatch = buildMyphonerMetaPatch({
    lead: source,
    resourcePath,
    winnerCategory,
    winnerComment: winnerCommentText,
    recording: storedRecording,
    eventType: 'winner',
  });
  const mergedLeadIds = Array.from(
    new Set(
      [
        myphonerPatch.leadId,
        existing?.myphoner?.leadId,
        ...(Array.isArray(existing?.myphoner?.leadIds) ? existing.myphoner.leadIds : []),
      ]
        .map((entry) => sanitizeText(entry))
        .filter(Boolean)
    )
  );
  let client;
  if (existing) {
    // A replay of the booking the client cancelled must not come back; only a newer winner event may set a time.
    const mergedInput = mergeMyphonerSalesInput(existing, incomingInput, { winnerAt: latestMyphonerWinnerAt(source) });
    const product = sales.resolveSalesProductFromMyphoner({
      listId: myphonerPatch.listId || existing?.myphoner?.listId,
      listName: myphonerPatch.listName || existing?.myphoner?.listName,
    });
    client = sales.updateSalesClient(existing.id, {
      ...mergedInput,
      product,
      ownerId: resolvedOwnerId,
      myphoner: {
        ...(existing.myphoner || {}),
        ...myphonerPatch,
        leadIds: mergedLeadIds,
      },
    });
  } else {
    const product = sales.resolveSalesProductFromMyphoner({
      listId: myphonerPatch.listId,
      listName: myphonerPatch.listName,
    });
    const createPayload = {
      ...incomingInput,
      product,
      ownerId: resolvedOwnerId,
      meetingAtSource: incomingInput.meetingAt ? 'myphoner' : '',
      myphoner: {
        ...myphonerPatch,
        leadIds: mergedLeadIds,
      },
    };
    if (!createPayload.businessName) createPayload.businessName = incomingInput.contactPerson || 'Myphoner client';
    if (!createPayload.contactPerson) createPayload.contactPerson = createPayload.businessName;
    client = sales.createSalesClient(createPayload);
  }
  if (!client) throw makeHttpError(500, 'Failed creating/updating sales client from Myphoner.');
  let calendarWarnings = [];
  let syncedClient = client;
  if (shouldSyncSalesMeetingCalendar({
    ownerId: client?.ownerId || '',
    calendar: client?.calendar || existing?.calendar || {},
  })) {
    const syncResult = await maybeSyncCalendar(client, existing || null, {
      notifyAttendees: false,
      actorAccountKey: '',
      fallbackAccountKeys: await resolveCalendarFallbackAccountKeys(client?.ownerId || '', ''),
    });
    syncedClient = syncResult.client || client;
    calendarWarnings = syncResult.warnings || [];
  }
  const orgnrAtIngest = await resolveOrgNumberForSalesClient({
    client: syncedClient,
    lead: source,
    leadDataMap,
  });
  if (orgnrAtIngest) {
    syncedClient = applyOrgNumberAndProffToSalesClient(syncedClient, orgnrAtIngest) || syncedClient;
  }
  scheduleSalesClientLinkEnrichment({
    clientId: sanitizeText(syncedClient?.id),
    lead: source,
    leadDataMap,
  });
  return {
    client: syncedClient,
    created: !existing,
    warnings: calendarWarnings,
  };
}

async function processMyphonerWinnerFromResource(resourcePath = '', { winnerCategory = '', winnerComment = '' } = {}) {
  const normalizedResource = sanitizeText(resourcePath);
  if (!normalizedResource) throw makeHttpError(410, 'Missing resource URL.');
  if (!normalizedResource.includes('/leads/')) {
    throw makeHttpError(410, 'Winner webhook must point to a lead resource URL.');
  }
  const leadResponse = await myphonerApi.fetchMyPhonerLeadByResource(normalizedResource);
  if (!leadResponse.success) {
    throw makeHttpError(
      leadResponse.status === 404 ? 410 : 502,
      leadResponse.error || 'Failed fetching Myphoner lead.'
    );
  }
  const leadPayload = myphonerApi.unwrapMyPhonerLead(
    leadResponse.data && typeof leadResponse.data === 'object' ? leadResponse.data : {}
  );
  const upserted = await upsertSalesClientFromMyphonerLead({
    lead: leadPayload,
    resourcePath: normalizedResource,
    winnerCategory,
    winnerComment,
  });
  if (upserted.skipped === 'test-client') {
    console.warn(`[myphoner] winner for lead ${getMyphonerLeadId(leadPayload, normalizedResource) || '?'} skipped: linked to test client ${sanitizeText(upserted.client?.id)}`);
    return { ok: true, skipped: 'test-client', clientId: sanitizeText(upserted.client?.id) };
  }
  let client = upserted.client;
  const recordingAttach = await attachCachedOrPendingRecordingToClient(client, {
    syncReason: 'winner-recording-attached',
  });
  if (recordingAttach.client) client = recordingAttach.client;
  // Always schedule a short follow-up in case new_call arrives slightly after winner.
  const followUpCallId = sanitizeText(client?.myphoner?.latestCallId || recordingAttach.callId);
  if (followUpCallId && !sanitizeText(client?.myphoner?.latestRecordingUrl)) {
    myphonerIntegration.enqueuePendingRecording(
      {
        callId: followUpCallId,
        leadId: sanitizeText(client?.myphoner?.leadId),
        destinationNumber: sanitizeText(client?.contactPhone || client?.myphoner?.latestCallDestinationNumber),
        reason: 'winner-followup-awaiting-recording',
      },
      { delayMs: recordingRetryDelayMs(0) }
    );
  }
  let ssuWinsCopy = { skipped: 'not-attempted' };
  try {
    ssuWinsCopy = await myphonerSsuWins.copySsuWinnerToWinsList(leadPayload, {
      assumeWinner: true,
    });
    if (ssuWinsCopy?.created) {
      console.log(
        `[myphoner ssu-wins] copied winner ${sanitizeText(ssuWinsCopy.leadId)} -> ${sanitizeText(ssuWinsCopy.targetLeadId)}`
      );
    } else if (!ssuWinsCopy?.ok) {
      console.error(`[myphoner ssu-wins] copy failed: ${sanitizeText(ssuWinsCopy?.error) || 'unknown error'}`);
    }
  } catch (error) {
    ssuWinsCopy = { ok: false, error: sanitizeText(error?.message) || 'copy-failed' };
    console.error('[myphoner ssu-wins] copy crashed:', error?.message || error);
  }
  return {
    ok: true,
    created: Boolean(upserted.created),
    clientId: sanitizeText(client?.id),
    leadId: sanitizeText(client?.myphoner?.leadId),
    recordingAttached: Boolean(recordingAttach.attached),
    recordingReason: sanitizeText(recordingAttach.reason),
    warnings: upserted.warnings || [],
    ssuWinsCopy,
  };
}

function extractLeadIdFromCallPayload(call = {}) {
  const source = call && typeof call === 'object' ? call : {};
  const direct = sanitizeText(source.lead_id || source.leadId || source?.lead?.id);
  if (direct) return direct;
  const locationCandidates = [
    source.lead_location,
    source.leadLocation,
    source?.lead?.location,
    source.resource_url,
    source.location,
  ];
  for (const candidate of locationCandidates) {
    const resourcePath = myphonerApi.parseMyPhonerResourcePath(candidate, myphonerApi.getMyPhonerConfig());
    const leadId = myphonerApi.extractMyPhonerIdFromResource(resourcePath, 'leads');
    if (leadId) return sanitizeText(leadId);
  }
  return '';
}

function extractRecordingFromCall(call = {}, sourceResourceUrl = '') {
  const source = call && typeof call === 'object' ? call : {};
  const recordings = Array.isArray(source.recordings) ? source.recordings : [];
  const normalized = recordings
    .map((entry) => ({
      recordingUrl: coerceHttpUrl(entry?.url || entry?.recording_url || ''),
      callStartedAt: myphonerApi.parseMyPhonerDateToIso(entry?.started_at || source.started_at),
    }))
    .filter((entry) => entry.recordingUrl);
  const latest = normalized.sort(
    (a, b) => new Date(b.callStartedAt || 0).getTime() - new Date(a.callStartedAt || 0).getTime()
  )[0] || null;
  const destinationNumber = sanitizeText(source.destination_number || source.destinationNumber);
  return {
    recordingUrl: sanitizeText(latest?.recordingUrl),
    callId: sanitizeText(
      source.id ||
        source.call_id ||
        source.callId ||
        myphonerApi.extractMyPhonerIdFromResource(sourceResourceUrl, 'calls') ||
        myphonerApi.extractMyPhonerIdFromResource(source.location || '', 'calls')
    ),
    leadId: extractLeadIdFromCallPayload(source),
    callStartedAt: sanitizeText(latest?.callStartedAt || myphonerApi.parseMyPhonerDateToIso(source.started_at)),
    durationSeconds: Number.isFinite(Number(source.duration)) ? Number(source.duration) : 0,
    userEmail: sanitizeText(source.user_email || source.userEmail),
    destinationNumber,
    destinationDigits: normalizePhoneDigits(destinationNumber),
    sourceResourceUrl: sanitizeText(sourceResourceUrl || source.location || ''),
  };
}

function recordingRetryDelayMs(attempt = 0) {
  const delays = MYPHONER_RECORDING_RETRY_DELAYS_MS.length
    ? MYPHONER_RECORDING_RETRY_DELAYS_MS
    : [15_000, 30_000, 60_000, 120_000, 300_000, 600_000];
  const index = Math.max(0, Math.min(delays.length - 1, Number(attempt) || 0));
  return delays[index];
}

function isLocalOrManagedRecordingUrl(url = '') {
  const raw = sanitizeText(url);
  if (!raw) return false;
  if (raw.includes('/myphoner-audio/') || raw.includes('/myphoner-recordings/')) return true;
  return false;
}

function preferRecordingUrl(primary = '', secondary = '') {
  const first = sanitizeText(primary);
  const second = sanitizeText(secondary);
  if (first && !isLocalOrManagedRecordingUrl(first) && second && isLocalOrManagedRecordingUrl(second)) {
    // Prefer durable local copy once downloaded.
    return second;
  }
  return first || second;
}

async function ensureMyphonerRecordingsDir() {
  await fs.mkdir(MYPHONER_RECORDINGS_DIR, { recursive: true });
  return MYPHONER_RECORDINGS_DIR;
}

function guessRecordingExtension(contentType = '', sourceUrl = '') {
  const type = sanitizeText(contentType).toLowerCase();
  if (type.includes('wav')) return '.wav';
  if (type.includes('mpeg') || type.includes('mp3')) return '.mp3';
  if (type.includes('mp4') || type.includes('m4a')) return '.m4a';
  if (type.includes('ogg')) return '.ogg';
  if (type.includes('flac')) return '.flac';
  try {
    const pathname = new URL(sourceUrl).pathname || '';
    const ext = path.extname(pathname).toLowerCase();
    if (LOCAL_RECORDING_EXTENSIONS.has(ext)) return ext;
  } catch {
    // ignore
  }
  return '.wav';
}

async function downloadMyphonerRecordingToLocal(recordingUrl = '', callId = '') {
  if (!MYPHONER_RECORDING_DOWNLOAD_ENABLED) return '';
  const sourceUrl = coerceHttpUrl(recordingUrl);
  if (!sourceUrl) return '';
  const safeCallId = sanitizeText(callId).replace(/[^a-zA-Z0-9_-]/g, '') || `rec-${Date.now()}`;
  const myphonerConfig = myphonerApi.getMyPhonerConfig();
  const myphonerHost = sanitizeText(myphonerConfig?.subdomain)
    ? `${sanitizeText(myphonerConfig.subdomain).toLowerCase()}.myphoner.com`
    : '';
  let targetHost = '';
  try {
    targetHost = new URL(sourceUrl).host.toLowerCase();
  } catch {
    return '';
  }
  const headers = { Accept: '*/*' };
  if (myphonerHost && targetHost === myphonerHost && myphonerApi.isMyPhonerConfigured(myphonerConfig)) {
    headers.Authorization = `Token "${myphonerConfig.apiKey}"`;
  }
  try {
    const response = await fetch(sourceUrl, { method: 'GET', headers, redirect: 'follow' });
    if (!response.ok) {
      console.warn(`[myphoner recording] download failed ${response.status} for call ${safeCallId}`);
      return '';
    }
    const contentType = sanitizeText(response.headers.get('content-type'));
    const ext = guessRecordingExtension(contentType, sourceUrl);
    const fileName = `${safeCallId}${ext}`;
    await ensureMyphonerRecordingsDir();
    const absolutePath = path.join(MYPHONER_RECORDINGS_DIR, fileName);
    const payload = Buffer.from(await response.arrayBuffer());
    if (!payload.length) return '';
    await fs.writeFile(absolutePath, payload);
    const baseUrl = normalizeHttpBaseUrl(process.env.APP_URL || '');
    if (!baseUrl) return `/myphoner-recordings/${encodeURIComponent(fileName)}`;
    return `${baseUrl}/myphoner-recordings/${encodeURIComponent(fileName)}`;
  } catch (error) {
    console.warn(`[myphoner recording] download error for call ${safeCallId}:`, sanitizeText(error?.message) || error);
    return '';
  }
}

async function enrichRecordingMetaWithLocalCopy(recordingMeta = {}) {
  const meta = recordingMeta && typeof recordingMeta === 'object' ? { ...recordingMeta } : {};
  const sourceUrl = coerceHttpUrl(meta.recordingUrl || meta.localRecordingUrl);
  if (!sourceUrl) return meta;
  if (isLocalOrManagedRecordingUrl(sourceUrl)) {
    meta.localRecordingUrl = sourceUrl;
    meta.recordingUrl = sourceUrl;
    return meta;
  }
  const localUrl = await downloadMyphonerRecordingToLocal(sourceUrl, meta.callId || '');
  if (localUrl) {
    meta.localRecordingUrl = localUrl;
    meta.recordingUrl = localUrl;
  }
  return meta;
}

function findSalesClientForRecordingMeta(recordingMeta = {}, leadId = '') {
  const meta = recordingMeta && typeof recordingMeta === 'object' ? recordingMeta : {};
  const resolvedLeadId = sanitizeText(leadId || meta.leadId);
  if (resolvedLeadId) {
    const byLead = sales.getSalesClientByMyphonerLeadId(resolvedLeadId);
    if (byLead) return byLead;
  }
  const byPhone = findSalesClientByPhone(meta.destinationNumber || meta.destinationDigits || '');
  if (byPhone) return byPhone;
  const callId = sanitizeText(meta.callId);
  if (callId) {
    const byCall = sales.getSalesClients().find((client) => sanitizeText(client?.myphoner?.latestCallId) === callId);
    if (byCall) return byCall;
  }
  return null;
}

function localRecordingFilePath(recordingUrl = '') {
  const raw = sanitizeText(recordingUrl);
  const match = raw.match(/\/(myphoner-recordings|myphoner-audio)\/([^/?#]+)/i);
  if (!match) return '';
  let name = match[2] || '';
  try {
    name = decodeURIComponent(name);
  } catch {
    // keep raw
  }
  name = path.basename(name);
  if (!name || name.includes('..')) return '';
  const dirs = match[1] === 'myphoner-audio'
    ? [MYPHONER_AUDIO_DIR, ...extraMyphonerAudioDirs()]
    : [MYPHONER_RECORDINGS_DIR, MYPHONER_AUDIO_DIR, ...extraMyphonerAudioDirs()];
  for (const dir of dirs) {
    const full = path.join(dir, name);
    if (existsSync(full)) return full;
  }
  return '';
}

function scheduleBookerPreview(client, { force = false } = {}) {
  if (!client?.id) return;
  if (!force && !shouldEnqueueBookerPreview(client, client.myphoner?.latestCallId)) return;
  void enqueueDeepgramJob(() => runBookerPreviewJob(client.id, { force })).catch((error) => {
    console.error('[booker-preview]', sanitizeText(error?.message) || error);
  });
}

async function runBookerPreviewJob(clientId, { force = false } = {}) {
  const client = sales.getSalesClientById(clientId);
  if (!client) return;
  if (!force && !shouldEnqueueBookerPreview(client, client.myphoner?.latestCallId)) return;
  const callId = sanitizeText(client.myphoner?.latestCallId);
  const recordingUrl = sanitizeText(client.myphoner?.latestRecordingUrl);
  const filePath = localRecordingFilePath(recordingUrl);
  const baseDoc = {
    callId,
    recordingUrl,
    transcriptChat: client.previewDocument?.transcriptChat || '',
    summary: client.previewDocument?.summary || '',
  };
  if (!isDeepgramConfigured()) {
    sales.setSalesPreviewDocument(clientId, { ...baseDoc, status: 'needs-key', error: 'DEEPGRAM_API_KEY mangler.' });
    return;
  }
  sales.setSalesPreviewDocument(clientId, { ...baseDoc, status: 'transcribing', error: '' });
  if (!filePath) {
    sales.setSalesPreviewDocument(clientId, { ...baseDoc, status: 'failed', error: 'Fant ikke lydfilen.' });
    return;
  }
  const buffer = await fs.readFile(filePath);
  const result = await transcribePrerecordedBuffer({
    buffer,
    mime: mimeFromRecordingName(filePath),
  });
  if (!result.ok) {
    sales.setSalesPreviewDocument(clientId, {
      ...baseDoc,
      status: result.status || 'failed',
      error: result.error || 'Deepgram-feil.',
    });
    return;
  }
  let summary = 'Fant ikke noe i samtalen om hva som bør med på previewen.';
  const deepgramSource = result.language ? `deepgram:${result.language}` : 'deepgram';
  let source = deepgramSource;
  try {
    const written = await generateBookerPreviewSummaryWithDeepSeek({
      client: sales.getSalesClientById(clientId) || client,
      transcriptChat: result.transcriptChat,
    });
    summary = written.summary;
    source = written.source === 'ai' ? `${deepgramSource}+deepseek` : deepgramSource;
  } catch {
    source = deepgramSource;
  }
  sales.setSalesPreviewDocument(clientId, {
    callId,
    recordingUrl,
    status: 'ready',
    transcriptChat: result.transcriptChat,
    summary,
    source,
    error: '',
  });
}

function scheduleWorkshopProjectDocument(clientId, { force = false } = {}) {
  void applyWorkshopProjectDocumentJob(clientId, { force }).catch((error) => {
    console.error('[workshop-document]', sanitizeText(error?.message) || error);
  });
}

function scheduleAfterWorkshop(client, result) {
  // After the workshop row is saved. The rebuild must not hold the job or the HTTP response.
  setImmediate(() => {
    void afterWorkshopTranscript(client, result).catch((error) => {
      console.warn(`[workshop-after] ${sanitizeText(client?.id)}: ${sanitizeText(error?.code || 'error')}`);
    });
  });
}

async function applyWorkshopProjectDocumentJob(clientId, { force = false } = {}) {
  const client = sales.getSalesClientById(clientId);
  if (!client) return null;
  const { salesMeeting, workshopMeeting } = loadWorkshopSummaryMeetings(client);
  if (!force && !storedMeetingHasTalk(workshopMeeting)) return null;
  const offer = salesOffers.getOfferForClient(client.id);
  const result = await applyWorkshopTranscriptToRecord({
    client,
    salesMeeting,
    workshopMeeting,
    offer: offer || {},
    force,
    generateSummary: generateWorkshopSummaryWithDeepSeek,
  });
  if (!result?.workshop) return result;
  const saved = sales.setSalesWorkshop(client.id, result.workshop);
  scheduleAfterWorkshop(saved || client, result);
  return saved;
}

function applyRecordingMetaToSalesClient(client, recordingMeta = {}, syncReason = 'recording-url-synced') {
  if (!client?.id) return null;
  const meta = recordingMeta && typeof recordingMeta === 'object' ? recordingMeta : {};
  const recordingUrl = preferRecordingUrl(meta.localRecordingUrl, meta.recordingUrl);
  const patch = buildMyphonerMetaPatch({
    lead: { id: meta.leadId || client.myphoner?.leadId, list_name: client?.myphoner?.listName || '' },
    resourcePath: client?.myphoner?.leadResourceUrl || meta.sourceResourceUrl || '',
    recording: {
      ...meta,
      recordingUrl,
    },
    eventType: 'recording',
  });
  const updated = sales.updateSalesClient(client.id, {
    myphoner: {
      ...(client.myphoner || {}),
      ...patch,
      latestRecordingUrl: sanitizeText(recordingUrl || client.myphoner?.latestRecordingUrl),
      latestCallId: sanitizeText(meta.callId || client.myphoner?.latestCallId),
      latestCallStartedAt: sanitizeText(meta.callStartedAt || client.myphoner?.latestCallStartedAt),
      latestCallDurationSeconds: Number.isFinite(Number(meta.durationSeconds))
        ? Number(meta.durationSeconds)
        : Number(client.myphoner?.latestCallDurationSeconds || 0),
      latestCallUserEmail: sanitizeText(meta.userEmail || client.myphoner?.latestCallUserEmail),
      latestCallDestinationNumber: sanitizeText(
        meta.destinationNumber || client.myphoner?.latestCallDestinationNumber
      ),
      latestRecordingSyncReason: sanitizeText(
        recordingUrl ? syncReason || 'recording-url-synced' : syncReason || 'recording-url-missing'
      ),
    },
  });
  if (updated && isLocalOrManagedRecordingUrl(updated.myphoner?.latestRecordingUrl)) {
    scheduleBookerPreview(updated);
  }
  return updated;
}

function cacheRecordingMetaEverywhere(recordingMeta = {}, leadId = '') {
  const meta = {
    ...(recordingMeta && typeof recordingMeta === 'object' ? recordingMeta : {}),
    leadId: sanitizeText(leadId || recordingMeta?.leadId),
    destinationDigits: normalizePhoneDigits(recordingMeta?.destinationDigits || recordingMeta?.destinationNumber),
  };
  return myphonerIntegration.cacheRecordingMeta(meta);
}

function resolveCachedRecordingForClient(client = {}) {
  const leadId = sanitizeText(client?.myphoner?.leadId);
  const callId = sanitizeText(client?.myphoner?.latestCallId);
  const phone = sanitizeText(client?.contactPhone || client?.myphoner?.latestCallDestinationNumber);
  const byLead = leadId ? myphonerIntegration.getRecordingForLead(leadId) : null;
  if (byLead?.recordingUrl || byLead?.localRecordingUrl) return byLead;
  const byCall = callId ? myphonerIntegration.getRecordingForCall(callId) : null;
  if (byCall?.recordingUrl || byCall?.localRecordingUrl) return byCall;
  const byPhone = phone ? myphonerIntegration.getRecordingForPhone(phone) : null;
  if (byPhone?.recordingUrl || byPhone?.localRecordingUrl) return byPhone;
  return byLead || byCall || byPhone || null;
}

async function attachCachedOrPendingRecordingToClient(client = {}, options = {}) {
  const current = client && typeof client === 'object' ? client : null;
  if (!current?.id) return { attached: false, reason: 'missing-client' };
  if (myphonerSyncSkipReason(current)) return { attached: false, reason: 'test-client', client: current };
  if (sanitizeText(current?.myphoner?.latestRecordingUrl) && !options.force) {
    scheduleBookerPreview(current);
    return { attached: false, reason: 'already-has-recording', client: current };
  }
  let cached = resolveCachedRecordingForClient(current);
  if (!(cached?.recordingUrl || cached?.localRecordingUrl)) {
    const callId = sanitizeText(current?.myphoner?.latestCallId || cached?.callId);
    if (callId) {
      myphonerIntegration.enqueuePendingRecording(
        {
          callId,
          leadId: sanitizeText(current?.myphoner?.leadId),
          destinationNumber: sanitizeText(current?.contactPhone || current?.myphoner?.latestCallDestinationNumber),
          reason: 'winner-awaiting-recording-url',
        },
        { delayMs: recordingRetryDelayMs(0), resetAttempts: true }
      );
      return { attached: false, reason: 'queued-pending-call', callId };
    }
    return { attached: false, reason: 'no-cached-recording' };
  }
  cached = await enrichRecordingMetaWithLocalCopy(cached);
  cacheRecordingMetaEverywhere(cached, current?.myphoner?.leadId);
  const updated = applyRecordingMetaToSalesClient(
    current,
    cached,
    options.syncReason || 'winner-recording-attached'
  );
  if (cached.callId) myphonerIntegration.clearPendingRecording(cached.callId);
  return { attached: Boolean(updated?.myphoner?.latestRecordingUrl), client: updated || current, reason: '' };
}

async function ingestMyphonerCallRecording(callPayload = {}, options = {}) {
  const sourceResourceUrl = sanitizeText(options.sourceResourceUrl || callPayload?.location || '');
  let recordingMeta = extractRecordingFromCall(callPayload, sourceResourceUrl);
  const leadId = sanitizeText(options.leadId || recordingMeta.leadId);
  recordingMeta.leadId = leadId;
  if (recordingMeta.recordingUrl) {
    recordingMeta = await enrichRecordingMetaWithLocalCopy(recordingMeta);
  }
  cacheRecordingMetaEverywhere(recordingMeta, leadId);
  if (recordingMeta.callId && !recordingMeta.recordingUrl) {
    myphonerIntegration.enqueuePendingRecording(
      {
        callId: recordingMeta.callId,
        leadId,
        destinationNumber: recordingMeta.destinationNumber,
        sourceResourceUrl,
        reason: options.pendingReason || 'call-without-recording-url',
      },
      { delayMs: recordingRetryDelayMs(0) }
    );
  }
  if (recordingMeta.callId && recordingMeta.recordingUrl) {
    myphonerIntegration.clearPendingRecording(recordingMeta.callId);
  }
  const targetClient = findSalesClientForRecordingMeta(recordingMeta, leadId);
  if (!targetClient) {
    return {
      ok: true,
      updated: false,
      pending: Boolean(recordingMeta.callId && !recordingMeta.recordingUrl),
      leadId,
      callId: recordingMeta.callId,
      reason: recordingMeta.recordingUrl
        ? 'target-client-not-found'
        : options.pendingReason || 'call-without-recording-url',
      recordingUrl: recordingMeta.recordingUrl || '',
    };
  }
  if (myphonerSyncSkipReason(targetClient)) return { ok: true, updated: false, pending: false, leadId, callId: recordingMeta.callId, clientId: sanitizeText(targetClient.id), reason: 'test-client' };
  const syncReason = recordingMeta.recordingUrl
    ? options.syncReason || 'recording-url-synced'
    : options.pendingReason || 'call-without-recording-url';
  const updated = applyRecordingMetaToSalesClient(targetClient, recordingMeta, syncReason);
  return {
    ok: true,
    updated: Boolean(updated),
    pending: Boolean(recordingMeta.callId && !recordingMeta.recordingUrl),
    leadId: leadId || targetClient.myphoner?.leadId || '',
    callId: recordingMeta.callId,
    clientId: sanitizeText(updated?.id || targetClient.id),
    reason: recordingMeta.recordingUrl ? '' : syncReason,
    recordingUrl: recordingMeta.recordingUrl || '',
  };
}

function extractCallResourceFromRecordingPayload(payload = {}) {
  const source = payload && typeof payload === 'object' ? payload : {};
  const candidates = [
    source.call_resource_url,
    source.callResourceUrl,
    source.call_url,
    source.callUrl,
    source.call_location,
    source.callLocation,
    source?.call?.location,
    source?.call?.resource_url,
  ];
  for (const candidate of candidates) {
    const parsed = myphonerApi.parseMyPhonerResourcePath(candidate, myphonerApi.getMyPhonerConfig());
    if (!parsed || !parsed.includes('/calls/')) continue;
    return parsed;
  }
  return '';
}

function extractCallIdFromRecordingPayload(payload = {}) {
  const source = payload && typeof payload === 'object' ? payload : {};
  const direct = sanitizeText(source.call_id || source.callId || source?.call?.id);
  if (direct) return direct;
  const callResourcePath = extractCallResourceFromRecordingPayload(source);
  if (callResourcePath) {
    const fromResource = myphonerApi.extractMyPhonerIdFromResource(callResourcePath, 'calls');
    if (fromResource) return sanitizeText(fromResource);
  }
  return '';
}

function extractCallIdFromAnyPayload(payload = {}, resourcePath = '') {
  const direct = extractCallIdFromRecordingPayload(payload);
  if (direct) return direct;
  const fromResource = myphonerApi.extractMyPhonerIdFromResource(resourcePath, 'calls');
  if (fromResource) return sanitizeText(fromResource);
  const source = payload && typeof payload === 'object' ? payload : {};
  const nestedCandidates = [
    source.resource_url,
    source.resourceUrl,
    source.url,
    source.location,
    source?.call?.id,
    source?.data?.id,
    source?.data?.call_id,
  ];
  for (const candidate of nestedCandidates) {
    const asText = sanitizeText(candidate);
    if (!asText) continue;
    if (/^\d+$/.test(asText) || /^[a-zA-Z0-9_-]{6,}$/.test(asText)) {
      // Prefer explicit call ids only when resource path already indicates calls.
      if (sanitizeText(resourcePath).includes('/calls/')) return asText;
    }
    const parsed = myphonerApi.parseMyPhonerResourcePath(asText, myphonerApi.getMyPhonerConfig());
    const callId = myphonerApi.extractMyPhonerIdFromResource(parsed, 'calls');
    if (callId) return sanitizeText(callId);
  }
  return '';
}

async function processMyphonerRecordingFromResource(resourcePath = '', payload = {}) {
  const normalizedResource = sanitizeText(resourcePath);
  if (!normalizedResource) throw makeHttpError(400, 'Missing resource URL.');
  const webhookPayload = payload && typeof payload === 'object' ? payload : {};
  const webhookEvent = sanitizeText(webhookPayload.event || webhookPayload.event_name || '').toLowerCase();
  let callPayload = null;
  let leadId = '';
  let diagnosticReason = '';

  if (normalizedResource.includes('/calls/')) {
    const callResponse = await myphonerApi.fetchMyPhonerCallByResource(normalizedResource);
    if (!callResponse.success) {
      // Temporary upstream failures should not unsubscribe the webhook (410).
      throw makeHttpError(
        callResponse.status === 404 ? 404 : 502,
        callResponse.error || 'Failed fetching Myphoner call.'
      );
    }
    callPayload = callResponse.data && typeof callResponse.data === 'object' ? callResponse.data : {};
    leadId = extractLeadIdFromCallPayload(callPayload);
    if (!callPayload || typeof callPayload !== 'object') diagnosticReason = 'call-payload-empty';
  } else if (normalizedResource.includes('/leads/')) {
    leadId = myphonerApi.extractMyPhonerIdFromResource(normalizedResource, 'leads');
    const callResourcePath = extractCallResourceFromRecordingPayload(webhookPayload);
    const callId = extractCallIdFromAnyPayload(webhookPayload, normalizedResource);
    if (callResourcePath || callId) {
      const callResponse = callResourcePath
        ? await myphonerApi.fetchMyPhonerCallByResource(callResourcePath)
        : await myphonerApi.fetchMyPhonerCallById(callId);
      if (callResponse.success) {
        callPayload = callResponse.data && typeof callResponse.data === 'object' ? callResponse.data : {};
        if (!leadId) leadId = extractLeadIdFromCallPayload(callPayload);
      } else {
        diagnosticReason = 'call-fetch-failed-from-webhook-payload';
      }
    } else {
      // Official docs describe resource_url as a lead URL. Recover by phone cache /
      // previously seen call ids for this lead, and keep waiting for a call webhook.
      const leadClient = leadId ? sales.getSalesClientByMyphonerLeadId(leadId) : null;
      if (myphonerSyncSkipReason(leadClient)) return { ok: true, updated: false, leadId, clientId: sanitizeText(leadClient.id), reason: 'test-client' };
      const leadPhone =
        sanitizeText(leadClient?.contactPhone) ||
        sanitizeText(leadClient?.myphoner?.latestCallDestinationNumber);
      const cached =
        (leadId ? myphonerIntegration.getRecordingForLead(leadId) : null) ||
        (leadPhone ? myphonerIntegration.getRecordingForPhone(leadPhone) : null) ||
        (leadClient?.myphoner?.latestCallId
          ? myphonerIntegration.getRecordingForCall(leadClient.myphoner.latestCallId)
          : null);
      if (cached?.callId) {
        const callResponse = await myphonerApi.fetchMyPhonerCallById(cached.callId);
        if (callResponse.success) {
          callPayload = callResponse.data && typeof callResponse.data === 'object' ? callResponse.data : {};
        } else {
          diagnosticReason = 'lead-webhook-cached-call-fetch-failed';
        }
      } else if ((cached?.recordingUrl || cached?.localRecordingUrl) && leadClient?.id) {
        const attached = await attachCachedOrPendingRecordingToClient(leadClient, {
          force: true,
          syncReason: 'recording-cache-attached',
        });
        return {
          ok: true,
          updated: Boolean(attached.attached),
          leadId,
          reason: attached.attached ? '' : attached.reason || 'recording-webhook-without-call-reference',
        };
      } else {
        diagnosticReason = 'recording-webhook-without-call-reference';
        if (leadClient?.id) {
          sales.updateSalesClient(leadClient.id, {
            myphoner: {
              ...(leadClient.myphoner || {}),
              lastRecordingWebhookAt: nowIso(),
              latestRecordingSyncReason: diagnosticReason,
            },
          });
        }
        return { ok: true, updated: false, leadId, reason: diagnosticReason, pending: true };
      }
    }
  } else {
    // Unknown resource shape: try treating the last path segment as a call id before giving up.
    const maybeCallId = extractCallIdFromAnyPayload(webhookPayload, normalizedResource);
    if (!maybeCallId) {
      throw makeHttpError(400, 'Unsupported Myphoner recording resource URL.');
    }
    const callResponse = await myphonerApi.fetchMyPhonerCallById(maybeCallId);
    if (!callResponse.success) {
      throw makeHttpError(502, callResponse.error || 'Failed fetching Myphoner call.');
    }
    callPayload = callResponse.data && typeof callResponse.data === 'object' ? callResponse.data : {};
    leadId = extractLeadIdFromCallPayload(callPayload);
  }

  if (!callPayload) {
    return { ok: true, updated: false, leadId, reason: diagnosticReason || 'recording-url-missing', pending: true };
  }

  const result = await ingestMyphonerCallRecording(callPayload, {
    sourceResourceUrl: normalizedResource,
    leadId,
    syncReason: webhookEvent === 'new_call' ? 'new-call-recording-synced' : 'recording-url-synced',
    pendingReason: diagnosticReason || 'call-without-recording-url',
  });
  return result;
}

async function handleMyphonerWebhookEvent(req, res, eventType = 'winner') {
  if (!myphonerApi.isMyPhonerConfigured()) {
    return res.status(503).json({ message: 'Myphoner integration is not configured.' });
  }
  if (!MYPHONER_WEBHOOK_SECRET) {
    return res.status(503).json({ message: 'Myphoner webhook secret is not configured.' });
  }
  if (!isMyphonerWebhookAuthorized(req)) {
    return res.status(401).json({ message: 'Unauthorized webhook request.' });
  }
  const payload = req.body && typeof req.body === 'object' ? req.body : {};
  const rawResource =
    sanitizeText(payload.resource_url) ||
    sanitizeText(payload.resourceUrl) ||
    sanitizeText(payload.url);
  if (!rawResource) {
    return res.status(400).json({ message: 'resource_url is required.' });
  }
  const resourcePath = myphonerApi.parseMyPhonerResourcePath(rawResource, myphonerApi.getMyPhonerConfig());
  if (!resourcePath) {
    return res.status(410).json({ message: 'Invalid resource_url. Remove this webhook subscription.' });
  }
  if (myphonerIntegration.wasRecentlyProcessed(eventType, resourcePath, MYPHONER_WEBHOOK_REPLAY_WINDOW_MS)) {
    return res.json({ ok: true, duplicate: true, eventType, resourcePath });
  }
  try {
    let result = { ok: true };
    if (eventType === 'winner') {
      result = await processMyphonerWinnerFromResource(resourcePath, {
        winnerCategory: sanitizeText(payload.category || payload.winner_category),
        winnerComment: sanitizeText(payload.comment || payload.winner_comment),
      });
    } else if (eventType === 'recording') {
      const eventHint = sanitizeText(req.query?.event || payload.event || '');
      result = await processMyphonerRecordingFromResource(resourcePath, {
        ...payload,
        event: eventHint || payload.event,
      });
    } else {
      throw makeHttpError(400, `Unsupported webhook event type: ${eventType}`);
    }
    // Always ACK so Myphoner keeps the subscription. Pending retries are owned by our worker.
    myphonerIntegration.markProcessedEvent(eventType, resourcePath, nowIso());
    if (eventType === 'recording') {
      console.log(
        `[myphoner webhook recording] resource=${resourcePath} updated=${Boolean(result?.updated)} pending=${Boolean(result?.pending)} reason=${sanitizeText(result?.reason)} callId=${sanitizeText(result?.callId)} leadId=${sanitizeText(result?.leadId)}`
      );
    }
    return res.json({ ok: true, eventType, resourcePath, ...result });
  } catch (error) {
    const status = httpStatusFromError(error, 500);
    // Only permanently invalid winner/resource subscriptions should unsubscribe.
    if (status === 410) {
      return res.status(410).json({
        message: sanitizeText(error?.message) || 'Webhook resource is no longer valid.',
      });
    }
    console.error(`[myphoner webhook ${eventType}]`, error?.message || error);
    return res.status(status >= 400 && status <= 599 ? status : 500).json({
      message: sanitizeText(error?.message) || `Failed processing Myphoner ${eventType} webhook.`,
    });
  }
}

async function reconcileMyphonerWebhooks() {
  if (!MYPHONER_WEBHOOK_RECONCILE_ENABLED) {
    return { ok: false, skipped: 'disabled' };
  }
  if (!myphonerApi.isMyPhonerConfigured()) {
    return { ok: false, skipped: 'myphoner-not-configured' };
  }
  if (!MYPHONER_WEBHOOK_SECRET) {
    return { ok: false, skipped: 'webhook-secret-missing' };
  }
  const winnerTargetBaseUrl = buildMyphonerWebhookTargetUrl('winner');
  const recordingTargetBaseUrl = buildMyphonerWebhookTargetUrl('recording');
  if (!winnerTargetBaseUrl || !recordingTargetBaseUrl) {
    return { ok: false, skipped: 'webhook-base-url-missing' };
  }

  const listResponse = await myphonerApi.listMyPhonerLists();
  if (!listResponse.success) {
    throw makeHttpError(502, listResponse.error || 'Failed loading Myphoner lists.');
  }
  const lists = Array.isArray(listResponse.data) ? listResponse.data : [];
  const listIds = new Set();
  const summary = {
    ok: true,
    checkedLists: lists.length,
    createdListWebhooks: 0,
    reusedListWebhooks: 0,
    removedListWebhooks: 0,
    createdAccountWebhooks: 0,
    reusedAccountWebhooks: 0,
  };

  for (const list of lists) {
    const listId = sanitizeText(list?.id);
    if (!listId) continue;
    // SSU wins is a copy destination, not a winner-intake source.
    if (myphonerSsuWins.isSsuWinsList({ listId, listName: sanitizeText(list?.name) })) {
      continue;
    }
    listIds.add(listId);
    const winnerTargetUrl = buildMyphonerWebhookTargetUrl('winner', { listId });
    const existing = myphonerIntegration.getListWinnerWebhook(listId);
    const targetChanged = sanitizeText(existing?.targetUrl) !== winnerTargetUrl;
    const eventChanged = sanitizeText(existing?.event).toLowerCase() !== 'winner';
    const missingWebhookId = !sanitizeText(existing?.webhookId);
    if (existing && !targetChanged && !eventChanged && !missingWebhookId) {
      summary.reusedListWebhooks += 1;
      continue;
    }
    if (existing?.webhookId && targetChanged) {
      await myphonerApi.deleteMyPhonerWebhook(existing.webhookId);
    }
    const createResponse = await myphonerApi.createMyPhonerListWebhook({
      listId,
      targetUrl: winnerTargetUrl,
      event: 'winner',
    });
    if (!createResponse.success) {
      if (isMyphonerWebhookAlreadyTakenError(createResponse)) {
        myphonerIntegration.setListWinnerWebhook(listId, {
          webhookId: sanitizeText(existing?.webhookId),
          targetUrl: winnerTargetUrl,
          event: 'winner',
          listId,
        });
        summary.reusedListWebhooks += 1;
        continue;
      }
      throw makeHttpError(
        createResponse.status === 404 ? 410 : 502,
        createResponse.error || `Failed registering winner webhook for list ${listId}.`
      );
    }
    myphonerIntegration.setListWinnerWebhook(listId, {
      webhookId: myphonerApi.extractWebhookId(createResponse.data),
      targetUrl: winnerTargetUrl,
      event: 'winner',
      listId,
    });
    summary.createdListWebhooks += 1;
  }

  const knownListMap = myphonerIntegration.getMyPhonerIntegrationState()?.webhooks?.listWinnerByListId || {};
  for (const [knownListId, payload] of Object.entries(knownListMap)) {
    if (listIds.has(knownListId)) continue;
    if (sanitizeText(payload?.webhookId)) {
      await myphonerApi.deleteMyPhonerWebhook(payload.webhookId);
    }
    myphonerIntegration.removeListWinnerWebhook(knownListId);
    summary.removedListWebhooks += 1;
  }

  for (const eventName of ['new_recording', 'new_call']) {
    const recordingTargetUrl = buildMyphonerWebhookTargetUrl('recording', { event: eventName });
    const existing = myphonerIntegration.getAccountWebhook(eventName);
    const targetChanged = sanitizeText(existing?.targetUrl) !== recordingTargetUrl;
    const eventChanged = sanitizeText(existing?.event).toLowerCase() !== eventName;
    const missingWebhookId = !sanitizeText(existing?.webhookId);
    if (existing && !targetChanged && !eventChanged && !missingWebhookId) {
      summary.reusedAccountWebhooks += 1;
      continue;
    }
    if (existing?.webhookId && targetChanged) {
      await myphonerApi.deleteMyPhonerWebhook(existing.webhookId);
    }
    const createResponse = await myphonerApi.createMyPhonerAccountWebhook({
      targetUrl: recordingTargetUrl,
      event: eventName,
    });
    if (!createResponse.success) {
      if (isMyphonerWebhookAlreadyTakenError(createResponse)) {
        myphonerIntegration.setAccountWebhook(eventName, {
          webhookId: sanitizeText(existing?.webhookId),
          targetUrl: recordingTargetUrl,
          event: eventName,
        });
        summary.reusedAccountWebhooks += 1;
        continue;
      }
      throw makeHttpError(
        createResponse.status === 404 ? 410 : 502,
        createResponse.error || `Failed registering account webhook ${eventName}.`
      );
    }
    myphonerIntegration.setAccountWebhook(eventName, {
      webhookId: myphonerApi.extractWebhookId(createResponse.data),
      targetUrl: recordingTargetUrl,
      event: eventName,
    });
    summary.createdAccountWebhooks += 1;
  }

  // Sync webhook IDs from Myphoner so local registry stays accurate even after
  // "target already taken" reuse paths that previously left webhookId empty.
  const remoteHooksResponse = await myphonerApi.listMyPhonerWebhooks();
  if (remoteHooksResponse.success && Array.isArray(remoteHooksResponse.data)) {
    for (const hook of remoteHooksResponse.data) {
      const eventName = sanitizeText(hook?.event).toLowerCase();
      const targetUrl = sanitizeText(hook?.target_url || hook?.targetUrl);
      const webhookId = sanitizeText(hook?.id || hook?.webhook_id);
      if (!eventName || !targetUrl || !webhookId) continue;
      if (eventName === 'new_recording' || eventName === 'new_call') {
        const expected = buildMyphonerWebhookTargetUrl('recording', { event: eventName });
        if (expected && targetUrl === expected) {
          myphonerIntegration.setAccountWebhook(eventName, {
            webhookId,
            targetUrl,
            event: eventName,
          });
        }
      }
    }
    summary.syncedRemoteWebhooks = remoteHooksResponse.data.length;
  }

  return summary;
}

async function processPendingMyphonerRecordings(options = {}) {
  if (myphonerRecordingRetryRunning) {
    return { ok: true, skipped: 'already-running' };
  }
  myphonerRecordingRetryRunning = true;
  const summary = {
    ok: true,
    checked: 0,
    attached: 0,
    pending: 0,
    exhausted: 0,
    failed: 0,
  };
  try {
    const due = myphonerIntegration.listDuePendingRecordings(
      Number(options.limit) || MYPHONER_RECORDING_PENDING_BATCH
    );
    for (const entry of due) {
      summary.checked += 1;
      const callId = sanitizeText(entry?.callId);
      if (!callId) continue;
      const attempts = Number(entry?.attempts || 0);
      if (attempts >= MYPHONER_RECORDING_RETRY_MAX_ATTEMPTS) {
        myphonerIntegration.clearPendingRecording(callId);
        summary.exhausted += 1;
        const client = findSalesClientForRecordingMeta(
          {
            callId,
            leadId: entry.leadId,
            destinationNumber: entry.destinationNumber,
          },
          entry.leadId
        );
        if (client?.id && !client.myphoner?.latestRecordingUrl) {
          sales.updateSalesClient(client.id, {
            myphoner: {
              ...(client.myphoner || {}),
              latestCallId: callId || client.myphoner?.latestCallId,
              latestRecordingSyncReason: 'recording-retry-exhausted',
            },
          });
        }
        continue;
      }
      const callResponse = await myphonerApi.fetchMyPhonerCallById(callId);
      if (!callResponse.success) {
        myphonerIntegration.bumpPendingRecordingAttempt(callId, {
          delayMs: recordingRetryDelayMs(attempts + 1),
          reason: 'pending-call-fetch-failed',
        });
        summary.failed += 1;
        summary.pending += 1;
        continue;
      }
      const result = await ingestMyphonerCallRecording(callResponse.data || {}, {
        sourceResourceUrl: sanitizeText(entry.sourceResourceUrl || `/api/v2/calls/${callId}`),
        leadId: sanitizeText(entry.leadId),
        syncReason: 'pending-recording-retry-synced',
        pendingReason: 'call-without-recording-url',
      });
      if (result.recordingUrl) {
        summary.attached += 1;
      } else {
        myphonerIntegration.bumpPendingRecordingAttempt(callId, {
          delayMs: recordingRetryDelayMs(attempts + 1),
          reason: result.reason || 'call-without-recording-url',
        });
        summary.pending += 1;
      }
    }
    return summary;
  } finally {
    myphonerRecordingRetryRunning = false;
  }
}

async function runMyphonerWebhookReconcileTick() {
  if (myphonerWebhookReconcileRunning) return;
  myphonerWebhookReconcileRunning = true;
  try {
    const result = await reconcileMyphonerWebhooks();
    if (!result?.ok && result?.skipped) {
      console.log(`[myphoner] webhook reconcile skipped: ${result.skipped}`);
    } else if (result?.ok) {
      console.log(
        `[myphoner] webhook reconcile complete: lists=${result.checkedLists}, created=${result.createdListWebhooks}, reused=${result.reusedListWebhooks}, removed=${result.removedListWebhooks}, accountCreated=${result.createdAccountWebhooks}, accountReused=${result.reusedAccountWebhooks}`
      );
    }
    const pendingResult = await processPendingMyphonerRecordings();
    if (pendingResult?.ok && Number(pendingResult.checked || 0) > 0) {
      console.log(
        `[myphoner] pending recording retry: checked=${pendingResult.checked}, attached=${pendingResult.attached}, pending=${pendingResult.pending}, exhausted=${pendingResult.exhausted}, failed=${pendingResult.failed}`
      );
    }
    if (myphonerSsuWins.isSsuWinsSyncEnabled()) {
      const ssuWinsResult = await myphonerSsuWins.maybeBackfillSsuWinners();
      if (ssuWinsResult?.created || Number(ssuWinsResult?.failed || 0) > 0) {
        console.log(
          `[myphoner ssu-wins] catch-up: created=${Number(ssuWinsResult.created || 0)}, skipped=${Number(ssuWinsResult.skipped || 0)}, failed=${Number(ssuWinsResult.failed || 0)}, winners=${Number(ssuWinsResult.winners || 0)}`
        );
      }
    }
  } catch (error) {
    console.error('[myphoner] webhook reconcile failed:', error?.message || error);
  } finally {
    myphonerWebhookReconcileRunning = false;
  }
}

function startMyphonerWebhookReconcileLoop() {
  if (!MYPHONER_WEBHOOK_RECONCILE_ENABLED) return;
  if (myphonerWebhookReconcileInterval) return;
  void runMyphonerWebhookReconcileTick();
  myphonerWebhookReconcileInterval = setInterval(() => {
    void runMyphonerWebhookReconcileTick();
  }, Math.max(60_000, MYPHONER_WEBHOOK_RECONCILE_MS));
}

async function runMyphonerRecordingRetryTick() {
  try {
    const pendingResult = await processPendingMyphonerRecordings();
    if (pendingResult?.ok && Number(pendingResult.checked || 0) > 0) {
      console.log(
        `[myphoner] recording retry tick: checked=${pendingResult.checked}, attached=${pendingResult.attached}, pending=${pendingResult.pending}, exhausted=${pendingResult.exhausted}, failed=${pendingResult.failed}`
      );
    }
  } catch (error) {
    console.error('[myphoner] recording retry tick failed:', error?.message || error);
  }
}

function startMyphonerRecordingRetryLoop() {
  if (!myphonerApi.isMyPhonerConfigured()) return;
  if (myphonerRecordingRetryInterval) return;
  void runMyphonerRecordingRetryTick();
  myphonerRecordingRetryInterval = setInterval(() => {
    void runMyphonerRecordingRetryTick();
  }, MYPHONER_RECORDING_RETRY_TICK_MS);
}

function extractMakerRunIdFromPath(pathOrUrl = '') {
  const raw = sanitizeText(pathOrUrl);
  if (!raw) return '';
  try {
    const parsed = /^https?:\/\//i.test(raw) ? new URL(raw) : new URL(raw, 'https://asoldi.local');
    const draftId = sanitizeText(parsed.searchParams.get('draftRunId'));
    if (draftId) return draftId;
    const path = String(parsed.pathname || '');
    const preview = path.match(
      /^\/preview\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})(?:\/|$)/i
    );
    if (preview) return preview[1];
    const runPage = path.match(
      /^\/run\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})(?:\/|$)/i
    );
    if (runPage) return runPage[1];
  } catch {
    return '';
  }
  return '';
}

function pinMakerHandoffPathToRunId(pathOrUrl = '', runId = '') {
  const raw = sanitizeText(pathOrUrl);
  const id = sanitizeText(runId);
  if (!raw || !id) return '';
  const extracted = extractMakerRunIdFromPath(raw);
  if (extracted && extracted.toLowerCase() !== id.toLowerCase()) return '';
  return raw;
}

function joinMakerUrl(baseUrl = '', pathOrUrl = '') {
  const raw = sanitizeText(pathOrUrl);
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) {
    // Keep path/query from absolute Maker handoff URLs, but re-base onto the
    // active Website Maker origin when one is provided (tunnel/port rotation).
    try {
      const parsed = new URL(raw);
      const suffix = `${parsed.pathname || ''}${parsed.search || ''}${parsed.hash || ''}`;
      const base = normalizeHttpBaseUrl(baseUrl);
      if (base && suffix && suffix !== '/') return `${base}${suffix.startsWith('/') ? suffix : `/${suffix}`}`;
      if (suffix && suffix !== '/') return `${parsed.protocol}//${parsed.host}${suffix}`;
    } catch {
      // Fall through to origin normalization.
    }
    return normalizeHttpBaseUrl(raw);
  }
  const base = normalizeHttpBaseUrl(baseUrl);
  if (!base) return '';
  const withSlash = raw.startsWith('/') ? raw : `/${raw}`;
  return `${base}${withSlash}`;
}

function normalizeMakerDashboardPath(pathOrUrl = '') {
  const raw = sanitizeText(pathOrUrl);
  if (!raw) return '';

  const toPath = (parsedUrl) => {
    parsedUrl.searchParams.delete('__chunk_retry');
    return `${parsedUrl.pathname || ''}${parsedUrl.search || ''}${parsedUrl.hash || ''}` || '';
  };

  try {
    const parsedAbsolute = new URL(raw);
    return toPath(parsedAbsolute);
  } catch {
    try {
      const parsedRelative = new URL(raw, 'https://asoldi.local');
      return toPath(parsedRelative);
    } catch {
      return raw.startsWith('/') ? raw : `/${raw}`;
    }
  }
}

function parseHandoffNeedsIntake(handoff = {}, dashboardPath = '') {
  const payload = handoff && typeof handoff === 'object' ? handoff : {};
  if (typeof payload.needsIntakeSetup === 'boolean') return payload.needsIntakeSetup;
  const rawNeed = payload.needsIntakeSetup;
  if (rawNeed === true || rawNeed === 1 || /^true|1|yes$/i.test(String(rawNeed || '').trim())) return true;
  if (rawNeed === false || rawNeed === 0 || /^false|0|no$/i.test(String(rawNeed || '').trim())) return false;

  const status = sanitizeText(payload.intakeStatus).toLowerCase();
  if (status === 'configured') return false;
  if (status === 'pending') return true;

  const path = sanitizeText(dashboardPath);
  if (/\/run-v2(?:\?|$)/i.test(path) && /[?&]draftRunId=/i.test(path)) return true;
  if (/^\/run\//i.test(path)) return false;
  // Unknown: prefer intake for Sales drafts until Maker reports configured.
  return true;
}

function buildMakerRunLinks(websiteMakerBaseUrl, runId, handoff = {}) {
  const encodedRunId = encodeURIComponent(runId);
  const fallbackIntakePath = `/run-v2?draftRunId=${encodedRunId}`;
  const intakePath =
    pinMakerHandoffPathToRunId(sanitizeText(handoff.intakePath), runId) || fallbackIntakePath;
  const handoffDashboardPath = pinMakerHandoffPathToRunId(
    normalizeMakerDashboardPath(handoff.dashboardPath),
    runId
  );
  const wantsIntake = parseHandoffNeedsIntake(handoff, handoffDashboardPath);
  const fallbackDashboardPath = wantsIntake ? intakePath : `/run/${encodedRunId}`;
  const fallbackPreviewPath = `/preview/${encodedRunId}/step/3/view?route=/`;
  const dashboardPath = handoffDashboardPath || fallbackDashboardPath;
  const previewViewPath =
    pinMakerHandoffPathToRunId(sanitizeText(handoff.previewViewPath || handoff.previewPath), runId);
  const exportPath = pinMakerHandoffPathToRunId(sanitizeText(handoff.exportPath), runId);
  const links = {
    dashboardUrl: joinMakerUrl(websiteMakerBaseUrl, dashboardPath || fallbackDashboardPath),
    previewUrl: joinMakerUrl(websiteMakerBaseUrl, previewViewPath || fallbackPreviewPath),
    intakeStatus: wantsIntake ? 'pending' : sanitizeText(handoff.intakeStatus) || 'configured',
  };
  const latestReadyStep = sanitizeText(handoff.latestReadyStep);
  const latestStepStatus = sanitizeText(handoff.latestStepStatus);
  const resolvedExportPath = joinMakerUrl(websiteMakerBaseUrl, exportPath);
  if (latestReadyStep) links.latestReadyStep = latestReadyStep;
  if (latestStepStatus) links.latestStepStatus = latestStepStatus;
  if (resolvedExportPath) links.exportPath = resolvedExportPath;
  if (latestReadyStep || latestStepStatus || resolvedExportPath || links.intakeStatus) {
    links.statusUpdatedAt = new Date().toISOString();
  }
  return links;
}

function resolveSalesClientPreviewUrl(salesClientId = '') {
  const clientId = sanitizeText(salesClientId);
  if (!clientId) return '';
  const client = sales.getSalesClientById(clientId);
  return (
    sanitizeText(client?.websiteImport?.publicUrl) ||
    getPublicSalesPreviewUrl(client) ||
    sanitizeText(client?.websiteImport?.previewUrl)
  );
}

function hydrateOfferPreviewFromSalesImport(offer, { persist = false } = {}) {
  const source = offer && typeof offer === 'object' ? offer : null;
  if (!source) return null;
  const currentPreview = sanitizeText(source.previewUrl);
  const linkedPreview =
    resolveSalesClientPreviewUrl(source.salesClientId) ||
    toPublicSalesPreviewUrl(currentPreview, source.salesClientId);
  if (!linkedPreview) return source;
  if (linkedPreview === currentPreview) return source;
  if (persist && source.id) {
    const patched = offers.updateOffer(source.id, { previewUrl: linkedPreview });
    if (patched) return patched;
  }
  return {
    ...source,
    previewUrl: linkedPreview,
  };
}

async function fetchMakerRunRecord({ websiteMakerBaseUrl, runId }) {
  const targetRunId = sanitizeText(runId);
  if (!targetRunId) {
    throw makeHttpError(400, 'Run ID is required.');
  }
  const response = await fetch(
    `${websiteMakerBaseUrl}/api/runs/${encodeURIComponent(targetRunId)}`,
    { method: 'GET', headers: getWebsiteMakerAuthHeaders() }
  );
  const payloadBuffer = Buffer.from(await response.arrayBuffer());
  if (!response.ok) {
    const fallback = `Website Maker run lookup failed (${response.status})`;
    throw makeHttpError(
      response.status === 404 ? 404 : 502,
      parseMakerErrorMessage(payloadBuffer, fallback)
    );
  }
  try {
    return JSON.parse(payloadBuffer.toString('utf8'));
  } catch {
    throw makeHttpError(502, 'Website Maker returned an invalid run response.');
  }
}

async function applyImportedWebsiteZip(client, zipBuffer, {
  sourceRunId = '',
  sourceStep = '',
  sourceBaseUrl = '',
  siteFolder = '',
  markPublic = false,
} = {}) {
  const targetClient = client && typeof client === 'object' ? client : null;
  if (!targetClient?.id) {
    throw makeHttpError(404, 'Sales client not found.');
  }
  let zip;
  try {
    zip = new AdmZip(zipBuffer);
    const entries = zip.getEntries();
    if (!entries.length) {
      throw makeHttpError(502, 'Website preview ZIP was empty.');
    }
    for (const entry of entries) {
      if (path.isAbsolute(entry.entryName) || entry.entryName.split(/[\\/]/).includes('..')) {
        throw makeHttpError(502, 'Website preview ZIP contains unsafe file paths.');
      }
    }
  } catch (error) {
    if (error?.status) throw error;
    throw makeHttpError(502, 'Website preview is not a valid ZIP archive.');
  }

  const resolvedSiteFolder = sanitizeSegment(siteFolder || targetClient.businessName || 'site', 'site');
  let siteRoot;
  try {
    ({ siteRoot } = await salesPreview.materializePreviewZip(zipBuffer, {
      importsRoot: SALES_IMPORTS_ROOT,
      clientId: targetClient.id,
      siteFolder: resolvedSiteFolder,
    }));
  } catch (error) {
    throw error?.status ? error : makeHttpError(502, error.message);
  }

  const now = new Date().toISOString();
  const alreadyPublicHost = Boolean(
    String(process.env.APP_URL || '').match(/asoldi\.com/i)
  );
  const publishedNow = Boolean(markPublic || alreadyPublicHost);
  const previewSlug =
    sanitizeText(targetClient.websiteImport?.previewSlug) ||
    salesPreview.allocatePreviewSlug(targetClient, sales.getSalesClients());
  const previewPath = `/sales-preview/${encodeURIComponent(targetClient.id)}/`;
  const publicUrl = `${salesPreview.getPublicPreviewOrigin()}${previewPath}`;
  const updatedClient = sales.setSalesWebsiteImport(targetClient.id, {
    importedAt: now,
    publishedAt: publishedNow ? now : sanitizeText(targetClient.websiteImport?.publishedAt),
    sourceRunId: sanitizeText(sourceRunId) || sanitizeText(targetClient.makerRun?.runId),
    sourceStep: sanitizeText(sourceStep) || 'latest',
    sourceBaseUrl: sanitizeText(sourceBaseUrl) || publicUrl || getPublicSalesPreviewUrl(targetClient),
    siteFolder: path.basename(siteRoot),
    importRoot: siteRoot,
    previewUrl: previewPath,
    previewSlug,
    publicUrl,
    publicPreviewPublishedAt: publishedNow
      ? now
      : sanitizeText(targetClient.websiteImport?.publicPreviewPublishedAt),
  });
  if (!updatedClient) {
    throw makeHttpError(404, 'Sales client not found.');
  }
  rewriteOffersToPublicPreview(targetClient.id);
  return updatedClient;
}

async function loginToProdAdmin() {
  assertSafeModeAllows('prodPublish', 'loginToProdAdmin');
  const prodBase = resolveProdAdminBaseUrl();
  if (!prodBase) {
    return { prodBase: '', token: '' };
  }
  const username = sanitizeText(process.env.PROD_ADMIN_USERNAME || process.env.ADMIN_USERNAME) || 'asoldi.com';
  const password = sanitizeText(process.env.PROD_ADMIN_PASSWORD || process.env.ADMIN_PASSWORD);
  if (!password) {
    throw makeHttpError(503, 'Set PROD_ADMIN_PASSWORD (asoldi.com/admin password) to publish a public preview.');
  }
  const loginRes = await fetch(`${prodBase}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const loginBody = await loginRes.json().catch(() => ({}));
  if (!loginRes.ok || !loginBody.token) {
    throw makeHttpError(502, loginBody.message || 'Failed logging into asoldi.com/admin.');
  }
  return { prodBase, token: loginBody.token };
}

async function publishPreviewBundleToProd(client) {
  const targetClient = client && typeof client === 'object' ? client : null;
  if (!targetClient?.id) {
    throw makeHttpError(404, 'Sales client not found.');
  }
  const importDir = join(SALES_IMPORTS_ROOT, targetClient.id);
  if (!existsSync(importDir)) {
    throw makeHttpError(400, 'No public website snapshot yet. Finish a Maker step, or click Update public website now on the run.');
  }

  const publicPreviewUrl = getPublicSalesPreviewUrl(targetClient.id);
  const prodBase = resolveProdAdminBaseUrl();
  if (!prodBase) {
    const updated = sales.setSalesWebsiteImport(targetClient.id, {
      ...targetClient.websiteImport,
      previewUrl: getSalesPreviewUrl(targetClient.id),
      publicPreviewPublishedAt: new Date().toISOString(),
    });
    rewriteOffersToPublicPreview(targetClient.id);
    return {
      ok: true,
      alreadyProduction: true,
      publicPreviewUrl,
      client: updated || targetClient,
    };
  }

  const zip = new AdmZip();
  zip.addLocalFolder(importDir);
  const payloadBuffer = zip.toBuffer();
  if (!payloadBuffer?.length) {
    throw makeHttpError(502, 'Could not zip the synced website snapshot.');
  }

  const auth = await loginToProdAdmin();
  const publishRes = await fetch(
    `${auth.prodBase}/api/admin/sales/${encodeURIComponent(targetClient.id)}/receive-preview-bundle`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${auth.token}`,
        'Content-Type': 'application/zip',
        'X-Source-Run-Id': sanitizeText(targetClient.websiteImport?.sourceRunId || targetClient.makerRun?.runId),
        'X-Source-Step': sanitizeText(targetClient.websiteImport?.sourceStep || 'latest'),
        'X-Site-Folder': sanitizeText(targetClient.websiteImport?.siteFolder || targetClient.businessName || 'site'),
      },
      body: payloadBuffer,
    }
  );
  const publishBody = await publishRes.json().catch(() => ({}));
  if (publishRes.status === 404) {
    throw makeHttpError(
      409,
      publishBody.message === 'Sales client not found.'
        ? 'This client id is not on asoldi.com. Refresh LAN from production, then retry.'
        : 'asoldi.com does not have the public-preview publish endpoint yet. Deploy this Asoldi-website change to production first, then retry.'
    );
  }
  if (!publishRes.ok) {
    throw makeHttpError(
      publishRes.status >= 400 && publishRes.status <= 599 ? publishRes.status : 502,
      publishBody.message || `asoldi.com rejected the public preview (${publishRes.status}).`
    );
  }

  const updated = sales.setSalesWebsiteImport(targetClient.id, {
    publicPreviewPublishedAt: new Date().toISOString(),
    previewUrl: getSalesPreviewUrl(targetClient.id),
  });
  rewriteOffersToPublicPreview(targetClient.id);
  return {
    ok: true,
    alreadyProduction: false,
    publicPreviewUrl,
    client: updated || targetClient,
  };
}

// --- Office auto-publisher -------------------------------------------------
// Website Maker now pushes a client site to asoldi.com after each finished
// step. This optional LAN loop is only a safety net for snapshots that never
// landed. It is off by default and never re-uploads every client.
const LAN_PREVIEW_AUTOPUBLISH_ENABLED = String(process.env.LAN_PREVIEW_AUTOPUBLISH || '0') !== '0';
const LAN_PREVIEW_AUTOPUBLISH_MS = Math.max(
  60_000,
  Number(process.env.LAN_PREVIEW_AUTOPUBLISH_MS || 30 * 60_000)
);
let lanPreviewAutoPublishRunning = false;
let lanPreviewLastSummary = '';

async function isLocalMakerReachable(makerBase) {
  try {
    await fetch(makerBase, { method: 'GET', signal: AbortSignal.timeout(6_000) });
    return true;
  } catch {
    return false;
  }
}

function isDockerInternalHost(value = '') {
  try {
    return /\.docker\.internal$/i.test(new URL(value).hostname);
  } catch {
    return false;
  }
}

// Docker-for-Windows containers usually cannot reach the host's own LAN IP
// (hairpin NAT), so probe several ways to reach Website Maker and use the
// first one that answers.
async function resolveReachableMakerBase() {
  const candidates = [
    sanitizeText(process.env.LAN_PREVIEW_MAKER_URL),
    resolveWebsiteMakerBaseUrl('', null),
    sanitizeText(process.env.WEBSITE_MAKER_LOCAL_URL),
    'http://host.docker.internal:3000',
    'http://gateway.docker.internal:3000',
    'http://172.17.0.1:3000',
    'http://localhost:3000',
  ];
  const tried = [];
  const seen = new Set();
  for (const candidate of candidates) {
    const origin = normalizeHttpBaseUrl(candidate);
    if (!origin || seen.has(origin)) continue;
    seen.add(origin);
    // Never let the auto-publisher "export" from a public site by accident.
    if (!isPrivateMakerUrl(origin) && !isDockerInternalHost(origin)) continue;
    tried.push(origin);
    if (await isLocalMakerReachable(origin)) {
      return { makerBase: origin, tried };
    }
  }
  return { makerBase: '', tried };
}

/**
 * Website Maker's export ZIP sometimes references hashed assets/... files
 * without packing them. Fetch those from Maker's /asset?id= preview routes
 * and refuse to publish if CSS/JS are still missing.
 */
async function ensureExportBundleHasAssets({ makerBase, runId, exportStep, zipBuffer }) {
  return fillExportZipWithMakerAssets({
    makerBase,
    runId,
    exportStep,
    zipBuffer,
    headers: getWebsiteMakerAuthHeaders(),
  });
}

async function publishOneMakerRunToProd({ prodBase, token, makerBase, clientId, runId, businessName }) {
  const exportUrl = buildMakerExportUrl({
    makerBaseUrl: makerBase,
    runId,
    step: 'latest',
    siteFolder: businessName || 'site',
    clientId,
    // persist=1 asks Maker for the full static bundle (assets included),
    // matching the manual "download Hostinger ZIP" flow.
    persist: true,
  });
  if (!exportUrl) throw new Error('Could not build Maker export URL.');
  const exportRes = await fetch(exportUrl, {
    headers: getWebsiteMakerAuthHeaders(),
    signal: AbortSignal.timeout(180_000),
  });
  const zipBuffer = Buffer.from(await exportRes.arrayBuffer());
  if (!exportRes.ok) {
    throw new Error(parseMakerErrorMessage(zipBuffer, `Maker export failed (${exportRes.status})`));
  }
  const exportStep = sanitizeText(exportRes.headers.get('x-export-step')) || 'latest';
  const bundle = await ensureExportBundleHasAssets({ makerBase, runId, exportStep, zipBuffer });
  const uploadRes = await fetch(
    `${prodBase}/api/admin/sales/${encodeURIComponent(clientId)}/receive-preview-bundle`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/zip',
        'X-Source-Run-Id': runId,
        'X-Source-Step': exportStep,
        'X-Site-Folder': sanitizeText(businessName) || 'site',
      },
      body: bundle.buffer,
      signal: AbortSignal.timeout(300_000),
    }
  );
  const uploadBody = await uploadRes.json().catch(() => ({}));
  if (!uploadRes.ok) {
    throw new Error(uploadBody.message || `asoldi.com rejected the preview (${uploadRes.status})`);
  }
  const publicUrl = uploadBody.publicPreviewUrl || getPublicSalesPreviewUrl(clientId);
  return `${publicUrl}${bundle.added ? ` (+${bundle.added} assets, ${bundle.note})` : bundle.note ? ` (${bundle.note})` : ''}`;
}

async function runLanPreviewAutoPublishOnce({ fullRefresh = false } = {}) {
  const prodBase = resolveProdAdminBaseUrl();
  if (!prodBase) return { skipped: 'production-host' };
  const { makerBase, tried } = await resolveReachableMakerBase();
  if (!makerBase) return { skipped: `maker-unreachable: tried ${tried.join(', ')}` };

  const auth = await loginToProdAdmin();
  const authHeaders = { Authorization: `Bearer ${auth.token}` };

  const targets = new Map();
  const backfillRes = await fetch(`${prodBase}/api/admin/sales/preview-backfill`, {
    headers: authHeaders,
    signal: AbortSignal.timeout(30_000),
  });
  const backfill = await backfillRes.json().catch(() => ({}));
  if (!backfillRes.ok) {
    throw new Error(backfill.message || `preview-backfill failed (${backfillRes.status})`);
  }
  for (const entry of Array.isArray(backfill.clients) ? backfill.clients : []) {
    const id = sanitizeText(entry?.id);
    const runId = sanitizeText(entry?.runId);
    if (id && runId) targets.set(id, { clientId: id, runId, businessName: sanitizeText(entry?.businessName) });
  }

  const published = [];
  const failed = [];
  for (const target of targets.values()) {
    try {
      const url = await publishOneMakerRunToProd({
        prodBase,
        token: auth.token,
        makerBase,
        ...target,
      });
      published.push(`${target.clientId} -> ${url}`);
    } catch (error) {
      failed.push(`${target.clientId}: ${sanitizeText(error?.message) || 'failed'}`);
    }
  }
  return { published, failed, total: targets.size, refreshAll: false };
}

function startLanPreviewAutoPublishLoop() {
  if (!LAN_PREVIEW_AUTOPUBLISH_ENABLED) return;
  const tick = async () => {
    if (lanPreviewAutoPublishRunning) return;
    lanPreviewAutoPublishRunning = true;
    try {
      const summary = await runLanPreviewAutoPublishOnce();
      const line = summary.skipped
        ? `skipped (${summary.skipped})`
        : `published ${summary.published.length}/${summary.total}${summary.failed.length ? `, failed: ${summary.failed.join(' | ')}` : ''}`;
      if (line !== lanPreviewLastSummary || summary.published?.length || summary.failed?.length) {
        console.log(`[lan-preview] ${line}`);
        lanPreviewLastSummary = line;
      }
    } catch (error) {
      console.error('[lan-preview] cycle failed:', sanitizeText(error?.message) || error);
    } finally {
      lanPreviewAutoPublishRunning = false;
    }
  };
  setTimeout(tick, 15_000);
  setInterval(tick, LAN_PREVIEW_AUTOPUBLISH_MS);
}

async function syncSalesClientFromMakerRun({
  client,
  runId = '',
  step = 'latest',
  siteFolder = '',
  baseUrl = '',
  websiteMakerBaseUrl = '',
  publicHost = false,
} = {}) {
  const targetClient = client && typeof client === 'object' ? client : null;
  if (!targetClient?.id) {
    throw makeHttpError(404, 'Sales client not found.');
  }

  const resolvedRunId = sanitizeText(runId) || sanitizeText(targetClient.makerRun?.runId);
  if (!resolvedRunId) {
    throw makeHttpError(400, 'No Website Maker run is linked yet. Create or link a run first.');
  }

  const resolvedSiteFolder = sanitizeSegment(siteFolder || targetClient.businessName || 'site', 'site');
  const requestedStep = sanitizeText(step || 'latest') || 'latest';
  const sourceBaseUrl = sanitizeText(baseUrl) || getPublicSalesPreviewUrl(targetClient);
  const makerBaseUrl = resolveWebsiteMakerBaseUrl(websiteMakerBaseUrl, targetClient);
  if (!makerBaseUrl) {
    throw makeHttpError(400, 'Website Maker URL is invalid. Use a valid host or URL (for example https://example.com).');
  }

  const exportUrl =
    buildMakerExportUrl({
      makerBaseUrl,
      runId: resolvedRunId,
      step: requestedStep,
      siteFolder: resolvedSiteFolder,
      clientId: targetClient.id,
      persist: true,
    }) ||
    `${makerBaseUrl}/api/runs/${encodeURIComponent(resolvedRunId)}/export?step=${encodeURIComponent(requestedStep)}&baseUrl=${encodeURIComponent(sourceBaseUrl)}&siteFolder=${encodeURIComponent(resolvedSiteFolder)}&persist=1`;

  // Hostinger cannot fetch office-LAN Maker. Return a browser handoff so Sales
  // can pull the ZIP on home Wi-Fi and POST it to asoldi.com.
  if (isPrivateMakerUrl(makerBaseUrl) && publicHost) {
    return {
      browserExportHandoff: true,
      runId: resolvedRunId,
      sourceStep: requestedStep,
      websiteMakerBaseUrl: makerBaseUrl,
      exportUrl,
      uploadUrl: buildPreviewBundleUploadUrl(targetClient.id, PUBLIC_SALES_ORIGIN),
      lanBridgeOrigin: lanAsoldiOriginFromMakerUrl(makerBaseUrl),
      headers: {
        'X-Source-Run-Id': resolvedRunId,
        'X-Source-Step': requestedStep,
        'X-Site-Folder': resolvedSiteFolder,
      },
      publicPreviewUrl: getPublicSalesPreviewUrl(targetClient),
      siteFolder: resolvedSiteFolder,
      client: targetClient,
    };
  }

  const response = await fetch(exportUrl, {
    method: 'GET',
    headers: getWebsiteMakerAuthHeaders(),
  });
  const payloadBuffer = Buffer.from(await response.arrayBuffer());
  if (!response.ok) {
    const fallback = `Website export failed (${response.status})`;
    throw makeHttpError(
      response.status === 404 ? 404 : 502,
      parseMakerErrorMessage(payloadBuffer, fallback)
    );
  }

  const exportStep = sanitizeText(response.headers.get('x-export-step')) || requestedStep;
  const filled = await ensureExportBundleHasAssets({
    makerBase: makerBaseUrl,
    runId: resolvedRunId,
    exportStep,
    zipBuffer: payloadBuffer,
  });
  const payloadToImport = filled?.buffer?.length ? filled.buffer : payloadBuffer;

  const makerRunCreatedAt = sanitizeText(targetClient.makerRun?.createdAt) || new Date().toISOString();
  const makerRunIndustry = sanitizeText(targetClient.industry) || sanitizeText(targetClient.makerRun?.industry);
  const existingRunId = sanitizeText(targetClient.makerRun?.runId);
  const existingDashboardUrl = sanitizeText(targetClient.makerRun?.dashboardUrl);
  const existingPreviewUrl = sanitizeText(targetClient.makerRun?.previewUrl);
  if (
    existingRunId !== resolvedRunId ||
    !existingDashboardUrl ||
    !existingPreviewUrl
  ) {
    sales.setSalesMakerRun(targetClient.id, {
      runId: resolvedRunId,
      ...buildMakerRunLinks(makerBaseUrl, resolvedRunId),
      industry: makerRunIndustry,
      createdAt: makerRunCreatedAt,
    });
  }

  const updatedClient = await applyImportedWebsiteZip(targetClient, payloadToImport, {
    sourceRunId: resolvedRunId,
    sourceStep: exportStep,
    sourceBaseUrl,
    siteFolder: resolvedSiteFolder,
    markPublic: !resolveProdAdminBaseUrl(),
  });

  return {
    runId: resolvedRunId,
    sourceStep: exportStep,
    sourceExportUrl: exportUrl,
    websiteMakerBaseUrl: makerBaseUrl,
    publicUrl: getPublicSalesPreviewUrl(updatedClient),
    zipBuffer: payloadToImport,
    client: updatedClient,
  };
}

function getMeetingMinutes(client) {
  return client?.meetingMode === 'in-person' ? 60 : 30;
}

// Stateless OAuth state. Signed with the token signing secret (same value across every
// worker process) so the callback can validate a state issued by any process
// and it survives app restarts — unlike an in-memory store, which breaks under
// Passenger/PM2 multi-process or idle-restart hosting.
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

function signOAuthState(purpose, payload = {}) {
  const body = Buffer.from(
    JSON.stringify({
      p: String(purpose || ''),
      d: payload && typeof payload === 'object' ? payload : {},
      t: Date.now(),
      n: randomBytes(8).toString('hex'),
    })
  ).toString('base64url');
  const sig = createHmac('sha256', hubSigningSecret()).update(`${purpose}.${body}`).digest('base64url');
  return `${body}.${sig}`;
}

// Returns the payload object on success, or null when invalid/expired/tampered.
function verifyOAuthState(purpose, state, maxAgeMs = OAUTH_STATE_TTL_MS) {
  const raw = sanitizeText(state);
  const dot = raw.lastIndexOf('.');
  if (dot <= 0) return null;
  const body = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  if (!signatureMatchesHubSecret(sig, (secret) => createHmac('sha256', secret).update(`${purpose}.${body}`).digest('base64url'))) return null;
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || parsed.p !== String(purpose || '')) return null;
  if (!Number.isFinite(parsed.t) || Date.now() - parsed.t > maxAgeMs) return null;
  return parsed.d && typeof parsed.d === 'object' ? parsed.d : {};
}

function buildOAuthState(accountKey = '') {
  return signOAuthState('sales-calendar', { accountKey: sanitizeText(accountKey) });
}

// Returns the associated accountKey string on success, or null when invalid/expired.
function consumeOAuthState(state) {
  const data = verifyOAuthState('sales-calendar', state);
  if (!data) return null;
  return sanitizeText(data.accountKey) || '';
}

// Sales area is accessible to the single admin account and to users with the `sales` role.
// Each principal gets a stable accountKey used to scope their own Google Calendar tokens.
function developmentAuth(req, res, next) {
  const auth = req.headers.authorization;
  const token = auth && auth.startsWith('Bearer ') ? auth.slice(7) : null;
  const payload = token ? verifyToken(token) : null;
  const role = sanitizeText(payload?.role).toLowerCase();
  if (!payload || (role !== 'admin' && role !== 'developer')) {
    return res.status(401).json({ message: 'Unauthorized' });
  }
  const username = sanitizeText(payload.username);
  const userId = sanitizeText(payload.userId);
  req.developmentUser = {
    role,
    isAdmin: role === 'admin',
    userId,
    username,
    accountKey: role === 'admin' ? ADMIN_DEVELOPER_OWNER_ID : (userId ? `developer:${userId}` : ''),
  };
  next();
}

function assertDevelopmentVisible(req, res, client) {
  if (!client || !developmentItemVisible(req.developmentUser, client)) {
    res.status(404).json({ message: 'Development client not found.' });
    return false;
  }
  return true;
}

function assertDevelopmentWork(req, res, client) {
  if (!assertDevelopmentVisible(req, res, client)) return false;
  if (!canWorkDevelopmentClient(req.developmentUser, client)) {
    res.status(403).json({ message: 'This project is assigned to another developer.' });
    return false;
  }
  return true;
}

function salesClientForMakerRun(runId = '') {
  const id = sanitizeText(runId);
  if (!id) return null;
  return sales.getSalesClients().find((entry) => sanitizeText(entry?.makerRun?.runId) === id) || null;
}

async function developmentAuthorLabel(req) {
  const user = req.developmentUser || {};
  if (user.userId) {
    const row = await store.getUserById(user.userId);
    const name = sanitizeText(row?.name);
    if (name) return name;
    const username = sanitizeText(row?.username);
    if (username) return username;
  }
  return sanitizeText(user.username) || (user.role === 'admin' ? 'Admin' : 'Utvikler');
}

async function resolveStaffPrincipalFromToken(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const tokenRole = sanitizeText(payload.role).toLowerCase();
  if (tokenRole === 'admin') {
    return {
      accountKey: `admin:${payload.username || 'admin'}`,
      isAdmin: true,
      role: 'admin',
      username: payload.username || 'admin',
    };
  }

  const tokenUserId = sanitizeText(payload.userId);
  const tokenUsername = sanitizeText(payload.username);
  let user = tokenUserId ? await store.getUserById(tokenUserId) : null;
  if (!user && tokenUsername) user = await store.getUserByUsername(tokenUsername);
  const liveRole = sanitizeText(user?.role || payload.role).toLowerCase();
  const userId = sanitizeText(user?.id) || tokenUserId;
  const username = sanitizeText(user?.username) || tokenUsername;
  if (!userId || (liveRole !== 'sales' && liveRole !== 'developer')) return null;
  return {
    accountKey: `${liveRole}:${userId}`,
    isAdmin: false,
    role: liveRole,
    userId,
    username,
  };
}

function salesUserOwnerKeys(salesUser = {}) {
  const keys = new Set();
  const accountKey = sanitizeText(salesUser.accountKey);
  const userId = sanitizeText(salesUser.userId);
  const username = sanitizeText(salesUser.username);
  if (accountKey) keys.add(accountKey);
  if (userId) keys.add(`sales:${userId}`);
  if (username) keys.add(`sales:${username}`);
  return keys;
}

async function salesAuth(req, res, next) {
  try {
    const auth = req.headers.authorization;
    const token = auth && auth.startsWith('Bearer ') ? auth.slice(7) : null;
    const payload = token ? verifyToken(token) : null;
    const salesUser = await resolveStaffPrincipalFromToken(payload);
    if (!salesUser || (salesUser.role !== 'admin' && salesUser.role !== 'sales')) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    req.salesUser = salesUser;
    next();
  } catch {
    return res.status(401).json({ message: 'Unauthorized' });
  }
}

function canAccessSalesClient(req, client) {
  if (!client) return false;
  if (req.salesUser?.isAdmin) return true;
  if (req.developmentUser) return true;
  const ownerId = sanitizeText(client.ownerId);
  if (!ownerId) return false;
  return salesUserOwnerKeys(req.salesUser).has(ownerId);
}

/** Is Fireflies in each booked online meeting (lib/fireflies-live-sessions.js). A bad record never fails the card. */
function liveRecordingsForClient(client) {
  try {
    return presentLiveRecordings(client, {
      store: readLiveSessionStore(),
      liveJoinEnabled: safeModeAllows('firefliesLiveJoin'),
      apiKeyPresent: Boolean(resolveFirefliesApiKey().apiKey),
    });
  } catch (error) {
    console.warn(`[fireflies] liveRecordings id=${sanitizeText(client?.id)} failed: ${sanitizeText(error?.message) || error}`);
    return [];
  }
}

function jsonSalesClient(client, storedMap = null) {
  if (!client) return client;
  const inbox = salesInboxMeetLink(client);
  const calendar = inbox
    ? {
      ...(client.calendar || {}),
      meetLink: inbox,
      confirmedMeetLink: client.calendar?.confirmedMeetLink || inbox,
    }
    : client.calendar;
  return {
    ...client,
    calendar,
    meetings: presentClientMeetings(client, storedMap),
    inboxBot: presentInboxForClient(client.id),
    liveRecordings: liveRecordingsForClient(client),
  };
}

async function listDeveloperOwnerOptions(developmentUser = {}) {
  const options = [];
  const seen = new Set();
  const add = (accountKey = '', username = '', name = '') => {
    const key = sanitizeText(accountKey);
    if (!key || seen.has(key)) return;
    seen.add(key);
    options.push({
      accountKey: key,
      username: sanitizeText(username),
      name: sanitizeText(name) || sanitizeText(username),
    });
  };
  const adminOption = adminDeveloperOption();
  add(adminOption.accountKey, adminOption.username, adminOption.name);
  try {
    const users = await store.getAllUsers();
    for (const user of Array.isArray(users) ? users : []) {
      if (sanitizeText(user?.role).toLowerCase() !== 'developer') continue;
      const userId = sanitizeText(user?.id);
      if (!userId) continue;
      add(`developer:${userId}`, user?.username, user?.name);
    }
  } catch {
    // Keep the admin option even if the user list cannot be read.
  }
  return options;
}

async function resolveAssignableDeveloperOwnerId(ownerId = '', developmentUser = {}) {
  const key = canonicalDeveloperOwnerId(ownerId);
  if (!key) return '';
  const options = await listDeveloperOwnerOptions(developmentUser);
  return options.some((entry) => entry.accountKey === key) ? key : '';
}

let salesOwnerOptionsCache = { at: 0, rows: null };
const SALES_OWNER_OPTIONS_TTL_MS = 15_000;

async function listSalesOwnerOptions(salesUser = {}) {
  const options = [];
  const seen = new Set();
  const add = (accountKey = '', username = '', name = '') => {
    const key = sanitizeText(accountKey);
    if (!key || seen.has(key)) return;
    seen.add(key);
    options.push({
      accountKey: key,
      username: sanitizeText(username),
      name: sanitizeText(name),
    });
  };

  if (salesUser?.isAdmin && salesUser.accountKey) {
    add(salesUser.accountKey, salesUser.username, 'Admin');
  }

  const now = Date.now();
  if (!Array.isArray(salesOwnerOptionsCache.rows) || now - salesOwnerOptionsCache.at > SALES_OWNER_OPTIONS_TTL_MS) {
    try {
      const users = await store.getAllUsers();
      const rows = [];
      for (const user of Array.isArray(users) ? users : []) {
        if (sanitizeText(user?.role).toLowerCase() !== 'sales') continue;
        const userId = sanitizeText(user?.id);
        if (!userId) continue;
        rows.push({
          accountKey: `sales:${userId}`,
          username: sanitizeText(user?.username),
          name: sanitizeText(user?.name),
        });
      }
      salesOwnerOptionsCache = { at: now, rows };
    } catch {
      if (!Array.isArray(salesOwnerOptionsCache.rows)) salesOwnerOptionsCache.rows = [];
    }
  }
  for (const row of salesOwnerOptionsCache.rows || []) {
    add(row.accountKey, row.username, row.name);
  }
  return options;
}

async function resolveAssignableSalesOwnerId(ownerId = '', salesUser = {}) {
  const key = sanitizeText(ownerId);
  if (!key) return '';
  const options = await listSalesOwnerOptions(salesUser);
  return options.some((entry) => entry.accountKey === key) ? key : '';
}

async function salesOrDevelopmentAuth(req, res, next) {
  try {
    const auth = req.headers.authorization;
    const token = auth && auth.startsWith('Bearer ') ? auth.slice(7) : null;
    const payload = token ? verifyToken(token) : null;
    const principal = await resolveStaffPrincipalFromToken(payload);
    if (!principal || (principal.role !== 'admin' && principal.role !== 'sales' && principal.role !== 'developer')) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    req.salesUser = principal;
    if (principal.role === 'admin') {
      req.developmentUser = {
        role: 'admin',
        isAdmin: true,
        userId: principal.userId,
        username: principal.username,
        accountKey: ADMIN_DEVELOPER_OWNER_ID,
      };
    } else if (principal.role === 'developer') {
      req.developmentUser = {
        role: 'developer',
        isAdmin: false,
        userId: principal.userId,
        username: principal.username,
        accountKey: principal.accountKey,
      };
    }
    next();
  } catch {
    return res.status(401).json({ message: 'Unauthorized' });
  }
}

async function accountKeyToEmail(accountKey = '') {
  const key = sanitizeText(accountKey);
  if (!key) return '';
  if (key.startsWith('admin:')) {
    const fromKey = normalizeEmail(key.slice('admin:'.length));
    if (fromKey.endsWith('@asoldi.com') && !isUnacceptableMeetingHostEmail(fromKey)) return fromKey;
    try {
      return staffMailboxFromProfile(await store.getAdmin()) || fromKey;
    } catch {
      return fromKey;
    }
  }
  if (key.startsWith('sales:') || key.startsWith('developer:')) {
    try {
      const slice = key.includes(':') ? key.slice(key.indexOf(':') + 1) : '';
      const user = (await store.getUserById(slice))
        || (await store.getUserByUsername(slice))
        || findStaffProfileForAccountKey(key, await store.getAllUsers());
      return staffMailboxFromProfile(user);
    } catch {
      return '';
    }
  }
  return '';
}

setCalendarAccountEmailLookup(accountKeyToEmail);

/** Admin + sales account keys that belong to the same email inbox. */
async function resolveSiblingCalendarAccountKeys(accountKey = '') {
  const key = sanitizeText(accountKey);
  if (!key) return [];
  const email = await accountKeyToEmail(key);
  if (!email) return [];

  const keys = new Set();
  keys.add(`admin:${email}`);
  try {
    const admin = await store.getAdmin();
    if (admin?.username && normalizeEmail(admin.username) === email) {
      keys.add(`admin:${sanitizeText(admin.username)}`);
    }
  } catch {
    // Ignore admin lookup failures; still share with other known keys.
  }

  try {
    const users = await store.getAllUsers();
    for (const user of Array.isArray(users) ? users : []) {
      if (staffMailboxFromProfile(user) !== email) continue;
      const userId = sanitizeText(user?.id);
      const username = sanitizeText(user?.username);
      if (userId) {
        keys.add(`sales:${userId}`);
        keys.add(`developer:${userId}`);
      }
      if (username) keys.add(`sales:${username}`);
    }
  } catch {
    // Ignore user lookup failures.
  }

  keys.delete(key);
  return [...keys];
}

async function ensureSharedCalendarTokens(accountKey = '') {
  const key = sanitizeText(accountKey);
  if (!key) return getGoogleCalendarStatus(key);
  const mailbox = await accountKeyToEmail(key);
  if (mailbox) rememberCalendarAccountEmail(key, mailbox);
  let status = getGoogleCalendarStatus(key);
  if (!status.connected) {
    const donors = new Set(await resolveSiblingCalendarAccountKeys(key));
    const email = await accountKeyToEmail(key);
    for (const donor of findConnectedCalendarAccountKeysByGoogleEmail(email)) donors.add(donor);
    for (const donor of donors) {
      if (donor === key) continue;
      const donorStatus = getGoogleCalendarStatus(donor);
      if (!donorStatus.connected) continue;
      if (isBlockedCalendarGoogleEmail(donorStatus.googleEmail) || isBlockedCalendarAccountKey(donor)) continue;
      shareGoogleCalendarToken(donor, [key]);
      status = getGoogleCalendarStatus(key);
      if (status.connected) break;
    }
  }
  if (status.connected && !isBlockedCalendarGoogleEmail(status.googleEmail) && !isBlockedCalendarAccountKey(key)) {
    const siblings = await resolveSiblingCalendarAccountKeys(key);
    if (siblings.length) shareGoogleCalendarToken(key, siblings);
  }
  return getGoogleCalendarStatus(key);
}

function presentCalendarStatus(status = {}, salesUser = {}) {
  return {
    ...status,
    loginRole: sanitizeText(salesUser.role),
    loginUsername: sanitizeText(salesUser.username),
    loginAccountKey: sanitizeText(salesUser.accountKey),
  };
}

function salesUserFromAccountKey(accountKey = '') {
  const key = sanitizeText(accountKey);
  if (key.startsWith('admin:')) {
    return {
      accountKey: key,
      role: 'admin',
      isAdmin: true,
      username: key.slice('admin:'.length),
    };
  }
  if (key.startsWith('sales:')) {
    return {
      accountKey: key,
      role: 'sales',
      isAdmin: false,
      userId: key.slice('sales:'.length),
    };
  }
  return { accountKey: key, role: 'sales', isAdmin: false };
}

async function resolveSalesSenderForAccount(salesUser = {}) {
  const accountKey = sanitizeText(salesUser.accountKey);
  const profile = store.linkedSenderProfile({
    role: salesUser.role,
    userId: salesUser.userId,
    username: salesUser.username || (String(accountKey).startsWith('admin:') ? String(accountKey).slice('admin:'.length) : ''),
  });
  const calendarStatus = getGoogleCalendarStatus(accountKey);
  return buildSalesSender({
    ...profile,
    googleName: calendarStatus.googleName,
    googleEmail: calendarStatus.googleEmail,
  });
}

async function preferredCalendarAccountKeysForOwner(ownerId = '') {
  const syncOwner = calendarOwnerIdForSync(ownerId);
  const email = await accountKeyToEmail(syncOwner);
  if (!email || isBlockedCalendarGoogleEmail(email)) return [];
  const connected = findConnectedCalendarAccountKeysByGoogleEmail(email)
    .filter((key) => !isBlockedCalendarAccountKey(key));
  if (email === DAMIAN_WORKSHOP_CALENDAR_EMAIL) {
    const picked = pickDamianCalendarAccountKey(connected);
    return picked ? [picked, ...connected.filter((key) => key !== picked)] : connected;
  }
  return connected;
}

async function resolveCalendarFallbackAccountKeys(ownerId = '', actorAccountKey = '') {
  const keys = new Set();
  const owner = calendarOwnerIdForSync(ownerId);
  const actor = sanitizeText(actorAccountKey);
  if (actor && !isBlockedCalendarAccountKey(actor)) keys.add(actor);
  if (owner) {
    for (const sibling of await resolveSiblingCalendarAccountKeys(owner)) {
      if (!isBlockedCalendarAccountKey(sibling)) keys.add(sibling);
    }
  }
  if (actor && !isBlockedCalendarAccountKey(actor)) {
    for (const sibling of await resolveSiblingCalendarAccountKeys(actor)) {
      if (!isBlockedCalendarAccountKey(sibling)) keys.add(sibling);
    }
  }
  for (const preferred of await preferredCalendarAccountKeysForOwner(owner)) {
    if (!isBlockedCalendarAccountKey(preferred)) keys.add(preferred);
  }
  keys.delete(owner);
  return [...keys].filter((key) => !isBlockedCalendarAccountKey(key));
}

function buildClientGoogleOAuthState() {
  return signOAuthState('client-login', {});
}

function consumeClientGoogleOAuthState(state) {
  return verifyOAuthState('client-login', state) !== null;
}

function sendClientOAuthSuccessPage(res, { token, redirectPath }) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html lang="no"><head><meta charset="utf-8"><title>Logger inn…</title></head>
<body><p>Logger inn…</p><script>
  try {
    localStorage.setItem('clientToken', ${JSON.stringify(token)});
    window.dispatchEvent(new Event('client-auth-changed'));
  } catch (e) {}
  window.location.replace(${JSON.stringify(redirectPath)});
</script></body></html>`);
}

function sendClientOAuthErrorPage(res, message) {
  const loginPath = '/login/kunde';
  res.status(400).setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html lang="no"><head><meta charset="utf-8"><title>Innlogging feilet</title></head>
<body>
  <h2>Google-innlogging feilet</h2>
  <p>${String(message || 'Ukjent feil').replace(/[<>&"]/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[ch] || ch))}</p>
  <p><a href="${loginPath}">Tilbake til innlogging</a></p>
</body></html>`);
}

async function finalizeClientGoogleSignIn(googleProfile) {
  const email = normalizeEmail(googleProfile.email);
  if (!isValidEmail(email)) {
    throw new Error('Google returnerte en ugyldig e-postadresse.');
  }

  let user = await store.getUserByUsername(email);
  if (!user) {
    const tempPassword = randomBytes(24).toString('base64url');
    const created = await store.createUser(email, tempPassword, 'client');
    if (!created.ok) {
      throw new Error(created.error || 'Kunne ikke opprette konto.');
    }
    user = await store.getUserById(created.user.id);
  } else if (user.role !== 'client') {
    throw new Error('E-posten er registrert for en annen brukertype.');
  }

  clientPortal.ensureClientProfileForUser(user);
  if (googleProfile.name) {
    clientPortal.upsertClientProfile(user.id, {
      email,
      name: googleProfile.name,
    });
  }
  const session = clientPortal.presentClientSession(user);
  const token = signToken({ role: 'client', userId: user.id, at: Date.now(), provider: 'google' });
  const redirectPath = session?.profile?.onboardingCompleted ? '/kunde/hjem' : '/kunde/onboarding';
  return { token, redirectPath, ...session };
}

const CALENDAR_SYNC_RETRY_MS = 5 * 60 * 1000;
const calendarSyncRetry = { at: 0, running: false };

/**
 * A booked meeting whose Google sync failed (a withdrawn login, Google down) is synced again, at most every
 * 5 minutes and right after a reconnect, until it lands: a move then reaches the calendar and the client.
 */
async function retryFailedCalendarSyncs({ force = false, nowMs = Date.now() } = {}) {
  if (calendarSyncRetry.running || (!force && nowMs - calendarSyncRetry.at < CALENDAR_SYNC_RETRY_MS)) return { retried: 0, landed: 0 };
  calendarSyncRetry.running = true;
  calendarSyncRetry.at = nowMs;
  let retried = 0;
  let landed = 0;
  try {
    const due = sales.getSalesClients()
      .filter((client) => sanitizeText(client?.calendar?.syncFailedAt) && client.agreedTime && Date.parse(client.meetingAt) > nowMs)
      .slice(0, 10);
    for (const client of due) {
      retried += 1;
      try {
        const result = await maybeSyncCalendar(client, client, {
          notifyAttendees: client.calendar.syncNotify === true,
          actorAccountKey: sanitizeText(client.ownerId),
        });
        if (!sanitizeText(result?.client?.calendar?.syncFailedAt)) landed += 1;
      } catch (error) {
        console.warn(`[calendar] sync retry id=${sanitizeText(client.id)} failed: ${sanitizeText(error?.message)}`);
      }
    }
  } finally {
    calendarSyncRetry.running = false;
  }
  if (retried) console.log(`[calendar] sync retry landed=${landed}/${retried}`);
  return { retried, landed };
}

/** Attendees a sync must take off the live event: the contact the card no longer has and removed guests. */
function droppedMeetingAttendees(previousClient, nextClient) {
  const drop = new Set();
  const nextContact = sanitizeText(nextClient?.contactEmail).toLowerCase();
  // The previous card is not always at hand (a retried sync runs as (client, client)), so the contact the hub
  // actually invited is remembered on the calendar record as well.
  for (const known of [
    previousClient?.contactEmail,
    previousClient?.calendar?.invitedContactEmail,
    nextClient?.calendar?.invitedContactEmail,
  ]) {
    const email = sanitizeText(known).toLowerCase();
    if (email && email !== nextContact) drop.add(email);
  }
  const kept = new Set((nextClient?.meetingGuests || []).map((guest) => guest.email));
  for (const guest of previousClient?.meetingGuests || []) {
    if (!kept.has(guest.email)) drop.add(guest.email);
  }
  return [...drop];
}

/**
 * Guests added to or removed from a card whose invite already went out: patch the live Google event so only
 * those people are mailed (`notify: false` skips the mail). Without an event (or before the invite) nothing
 * happens, since the first invite is built from the card. { invited, warning }.
 */
async function syncSalesMeetingGuests(client, { added = [], removed = [], notify = true } = {}) {
  const none = { invited: false, warning: '' };
  const calendar = client?.calendar || {};
  const eventId = sanitizeText(calendar.eventId);
  if (!client?.agreedTime || !client?.meetingAt || !eventId) return none;
  if (!sanitizeText(calendar.guestInvitedAt) && !sanitizeText(client?.reminders?.thankYouSentAt)) return none;
  if (!added.length && !removed.length) return none;
  if (!shouldSyncSalesMeetingCalendar({ ownerId: client.ownerId || '', calendar })) {
    return { invited: false, warning: 'Gjesteendringen ble lagret, men kalenderen ble ikke oppdatert (møtet synkroniseres ikke for denne eieren).' };
  }
  try {
    const actorAccountKey = '';
    const fallbackAccountKeys = (await resolveCalendarFallbackAccountKeys(client.ownerId || '', actorAccountKey))
      .filter((key) => !isBlockedCalendarAccountKey(key));
    const preferredAccountKeys = await preferredCalendarAccountKeysForOwner(client.ownerId || '');
    const previousAccountKey = sanitizeText(calendar.accountKey);
    for (const key of [client.ownerId, previousAccountKey, ...preferredAccountKeys, ...fallbackAccountKeys]) {
      const candidate = sanitizeText(key);
      if (candidate && !isBlockedCalendarAccountKey(candidate)) await ensureSharedCalendarTokens(candidate);
    }
    const accountKey = resolveCalendarSyncAccountKey({
      ownerId: calendarOwnerIdForSync(client.ownerId || ''),
      actorAccountKey,
      fallbackAccountKeys,
      previousAccountKey: isBlockedCalendarAccountKey(previousAccountKey) ? '' : previousAccountKey,
      preferredAccountKeys,
      ownerMailbox: (await accountKeyToEmail(calendarOwnerIdForSync(client.ownerId || ''))).toLowerCase(),
    });
    const status = getGoogleCalendarStatus(accountKey);
    if (
      isBlockedCalendarAccountKey(accountKey)
      || isBlockedCalendarGoogleEmail(status.googleEmail)
      || isUnacceptableMeetingHostEmail(status.googleEmail)
    ) {
      return { invited: false, warning: 'Gjesteendringen ble lagret, men kalenderen ble ikke oppdatert (ingen gyldig kalenderkonto).' };
    }
    if (!status.configured || !status.connected) {
      return { invited: false, warning: 'Gjesteendringen ble lagret, men Google Kalender er ikke koblet til.' };
    }
    const calendarOptions = {
      ...(sanitizeText(calendar.calendarId) ? { calendarId: sanitizeText(calendar.calendarId) } : {}),
      notify,
    };
    let invited = false;
    if (added.length) {
      const guests = (client.meetingGuests || []).filter((guest) => added.includes(guest.email));
      const result = await addGuestsToEvent(eventId, accountKey, guests, calendarOptions);
      if (result.reason === 'cancelled') {
        return { invited: false, warning: 'Gjesteendringen ble lagret, men kalenderhendelsen er avlyst.' };
      }
      invited = result.added.length > 0 && !result.safeMode;
      if (!result.safeMode) sales.markSalesMeetingGuestsInvited(client.id, added, new Date().toISOString());
    }
    if (removed.length) await removeGuestsFromEvent(eventId, accountKey, removed, calendarOptions);
    return { invited, warning: '' };
  } catch (error) {
    return { invited: false, warning: `Gjesteendringen ble lagret, men kalenderen ble ikke oppdatert: ${sanitizeText(error?.message)}` };
  }
}

async function maybeSyncCalendar(client, previousClient = null, options = {}) {
  const requireMeetLink = Boolean(options?.requireMeetLink);
  const actorAccountKey = sanitizeText(options?.actorAccountKey);
  const forceGuestInvite = Boolean(options?.forceGuestInvite);
  const forceOwnerMeet = Boolean(options?.forceOwnerMeet);
  const warnings = [];
  let nextClient = client;
  let calendarInviteSent = false;

  if (!shouldSyncSalesMeetingCalendar({
    ownerId: nextClient?.ownerId || '',
    calendar: nextClient?.calendar || previousClient?.calendar || {},
  })) {
    return { client: nextClient, warnings, calendarInviteSent };
  }

  const previousAccountKey = sanitizeText(
    previousClient?.calendar?.accountKey || nextClient?.calendar?.accountKey
  );
  const movingOffBlocked = calendarRecordIsOnBlockedMailbox(
    previousClient?.calendar || nextClient?.calendar || {}
  );
  // Moving an event off Gmail must never email the client or bump confirmation mail.
  const notifyAttendees = movingOffBlocked ? false : Boolean(options?.notifyAttendees);
  const fallbackAccountKeys = Array.isArray(options?.fallbackAccountKeys)
    ? options.fallbackAccountKeys.filter((key) => !isBlockedCalendarAccountKey(key))
    : await resolveCalendarFallbackAccountKeys(nextClient?.ownerId || '', actorAccountKey);
  const preferredAccountKeys = await preferredCalendarAccountKeysForOwner(nextClient?.ownerId || '');
  const ownerEmail = (await accountKeyToEmail(calendarOwnerIdForSync(nextClient?.ownerId || ''))).toLowerCase();

  // Copy tokens onto the current owner/actor even if that key is not connected yet
  // (OAuth may live under a sibling sales:/admin: key for the same Google inbox).
  for (const key of [actorAccountKey, nextClient?.ownerId, previousAccountKey, ...preferredAccountKeys, ...fallbackAccountKeys]) {
    const candidate = sanitizeText(key);
    if (!candidate || isBlockedCalendarAccountKey(candidate)) continue;
    await ensureSharedCalendarTokens(candidate);
  }

  const accountKey = resolveCalendarSyncAccountKey({
    ownerId: calendarOwnerIdForSync(nextClient?.ownerId || ''),
    actorAccountKey,
    fallbackAccountKeys,
    previousAccountKey: isBlockedCalendarAccountKey(previousAccountKey) ? '' : previousAccountKey,
    preferredAccountKeys,
    ownerMailbox: ownerEmail,
  });
  const syncCalendarStatus = getGoogleCalendarStatus(accountKey);
  if (isBlockedCalendarAccountKey(accountKey) || isBlockedCalendarGoogleEmail(syncCalendarStatus.googleEmail)) {
    warnings.push('Refusing to write this meeting onto the personal Gmail calendar.');
    return { client: nextClient, warnings, calendarInviteSent };
  }
  if (isUnacceptableMeetingHostEmail(syncCalendarStatus.googleEmail)) {
    warnings.push('Refusing to host this meeting on a shared mailbox. Connect the sales rep’s own Google Calendar.');
    return { client: nextClient, warnings, calendarInviteSent };
  }
  const deleteAccountKey = previousAccountKey || accountKey;
  const storedCalendarId = sanitizeText(
    previousClient?.calendar?.calendarId || nextClient?.calendar?.calendarId
  );
  const configuredCalendarId = calendarIdForAccount(accountKey);
  const targetCalendarId = isUnacceptableMeetingHostEmail(configuredCalendarId) ? 'primary' : configuredCalendarId;
  const isOnline = normalizeMeetingMode(nextClient?.meetingMode) === 'online';
  const deleteEvent = (eventId, key = deleteAccountKey) =>
    deleteMeetingEvent(eventId, key, storedCalendarId ? { calendarId: storedCalendarId } : {});

  if (!nextClient.agreedTime || !nextClient.meetingAt) {
    if (nextClient.calendar?.eventId) {
      try {
        await deleteEvent(nextClient.calendar.eventId);
      } catch (error) {
        warnings.push(`Calendar cleanup failed: ${error.message}`);
      }
    }
    const cleared = sales.clearSalesMeetingScheduling(nextClient.id);
    return { client: cleared || nextClient, warnings, calendarInviteSent };
  }

  if (sales.shouldRescheduleSalesReminders(previousClient, nextClient)) {
    const rescheduled = sales.rescheduleSalesReminders(nextClient.id);
    nextClient = rescheduled || nextClient;
  }

  const calendarStatus = getGoogleCalendarStatus(accountKey);
  if (calendarStatus.configured && calendarStatus.connected) {
    const tokenEmail = sanitizeText(calendarStatus.googleEmail).toLowerCase();
    const expectedOwnerEmail = ownerEmail && !isUnacceptableMeetingHostEmail(ownerEmail)
      ? ownerEmail
      : tokenEmail;
    if (expectedOwnerEmail && tokenEmail && tokenEmail !== expectedOwnerEmail) {
      warnings.push(
        `This meeting must be hosted by ${expectedOwnerEmail}. The connected Google account is ${tokenEmail}.`
      );
      return { client: nextClient, warnings, calendarInviteSent };
    }
    try {
      const currentEventId = sanitizeText(previousClient?.calendar?.eventId || nextClient?.calendar?.eventId);
      const guestAlreadyInvited = Boolean(sanitizeText(nextClient?.calendar?.guestInvitedAt));
      const firefliesAlreadyInvited = Boolean(sanitizeText(nextClient?.calendar?.firefliesInvitedAt));
      let eventIdForUpsert = currentEventId;
      const hasRealMeet = isRealGoogleMeetLink(nextClient?.calendar?.meetLink);
      // Recreate only when an online event exists but has no real Meet link.
      // Never delete just to notify — that cancels the invite and Gmail never
      // shows a calendar card on the branded Resend mail.
      if (
        isOnline
        && currentEventId
        && requireMeetLink
        && !hasRealMeet
      ) {
        try {
          await deleteEvent(currentEventId);
          eventIdForUpsert = '';
        } catch (deleteError) {
          warnings.push(`Calendar pre-invite cleanup failed: ${deleteError.message}`);
        }
      }
      // If the event lived on a different connected account or calendar id
      // (e.g. shared admin calendar vs sales primary), recreate instead of
      // updating an event the current token cannot see.
      // admin:asoldi.com and sales:<id> often share Alexander's mailbox — deleting
      // there wipes the sales calendar and a failed insert leaves it empty.
      const sameMailbox = calendarMailboxesMatch(
        previousClient?.calendar?.googleEmail || getGoogleCalendarStatus(previousAccountKey).googleEmail,
        syncCalendarStatus.googleEmail
      ) || calendarKeysShareMailbox(previousAccountKey, accountKey);
      const calendarIdChanged = Boolean(storedCalendarId)
        && storedCalendarId !== targetCalendarId
        && !(storedCalendarId === 'primary' && targetCalendarId === 'primary');
      if (
        eventIdForUpsert &&
        !sameMailbox &&
        (
          (previousAccountKey && previousAccountKey !== accountKey)
          || calendarIdChanged
        )
      ) {
        try {
          await deleteEvent(eventIdForUpsert, previousAccountKey || accountKey);
        } catch {
          // Best-effort cleanup; insert will still create a fresh event.
        }
        eventIdForUpsert = '';
      }
      const meetingModeChanged = Boolean(previousClient)
        && normalizeMeetingMode(previousClient?.meetingMode) !== normalizeMeetingMode(nextClient?.meetingMode);
      const forceRecreate = shouldForceCalendarRecreate(
        previousClient?.meetingAt,
        nextClient?.meetingAt,
        eventIdForUpsert
      ) || (meetingModeChanged && Boolean(eventIdForUpsert));
      if (forceRecreate) {
        console.log(
          `[calendar] recreate id=${sanitizeText(nextClient?.id)} event=${eventIdForUpsert} from=${sanitizeText(previousClient?.meetingAt)} to=${sanitizeText(nextClient?.meetingAt)} mode=${sanitizeText(previousClient?.meetingMode)}->${sanitizeText(nextClient?.meetingMode)}`
        );
      }
      const upsertCalendarId = eventIdForUpsert
        ? ((storedCalendarId && !isUnacceptableMeetingHostEmail(storedCalendarId)) ? storedCalendarId : targetCalendarId)
        : targetCalendarId;
      const previousMeetLink = sanitizeText(previousClient?.calendar?.meetLink || nextClient?.calendar?.meetLink);
      // fred@ makes the organizer's own Fireflies join, so he only goes on events the hub's Fireflies key
      // owner hosts. On other reps' events the hub's live join is the one recorder.
      const firefliesWanted = firefliesNotetakerAllowedForOrganizer(syncCalendarStatus.googleEmail);
      const calendarMeta = await upsertMeetingEvent(
        nextClient,
        eventIdForUpsert,
        accountKey,
        {
          calendarId: upsertCalendarId,
          sendUpdates: notifyAttendees ? 'all' : 'none',
          includeAttendees: notifyAttendees || guestAlreadyInvited || (
            forceOwnerMeet && Boolean(sanitizeText(nextClient?.reminders?.thankYouSentAt))
          ),
          forceGuestInvite: notifyAttendees && (forceGuestInvite || !guestAlreadyInvited || !eventIdForUpsert || forceRecreate),
          // Fred only when the confirmation invite is actually sent. Silent
          // MyPhoner/unassigned creates must not save him without emailing him.
          // Silent moves keep him on the new event without emailing the client.
          addFireflies: isOnline && firefliesWanted && !Boolean(nextClient?.progression?.meetingHeld) && (notifyAttendees || firefliesAlreadyInvited),
          keepFireflies: firefliesWanted && firefliesAlreadyInvited,
          forceRecreate,
          // The old contact and removed guests leave the event; anyone else on it is kept.
          dropAttendeeEmails: droppedMeetingAttendees(previousClient, nextClient),
          forceOwnerMeet,
          expectedOwnerEmail,
          verifiedHostEmail: sanitizeText(nextClient?.calendar?.meetHostVerifiedEmail),
          // A moved meeting keeps the room the client was e-mailed: live join treats the new time as a new
          // session, so the bot is sent into the same room again (no fresh room, no second invite).
          lockedMeetLink: salesInboxMeetLink(nextClient),
          preserveForeignMeet: sameCalendarInstant(previousClient?.meetingAt, nextClient?.meetingAt)
            && preserveEmailedMeetOnSync({
              forceOwnerMeet,
              meetingAt: nextClient?.meetingAt,
              durationMinutes: calendarDurationForMode(nextClient?.meetingMode),
            }),
        }
      );
      if (calendarMeta.foreignMeetKept) {
        warnings.push(
          'This Meet room is still hosted by another Google account. It stays up through this meeting so nobody is dropped. The next sync after the meeting puts the sales rep in charge.'
        );
      }
      if (notifyAttendees || calendarMeta.replacedForeignMeet) {
        const previousSequence = Number(nextClient?.calendar?.inviteSequence) || 0;
        calendarMeta.inviteSequence = previousSequence + 1;
        calendarMeta.guestInvitedAt = new Date().toISOString();
        if (calendarMeta.firefliesInvited) {
          calendarMeta.firefliesInvitedAt = calendarMeta.guestInvitedAt;
        }
      } else if (sanitizeText(calendarMeta.eventId) !== currentEventId) {
        calendarMeta.guestInvitedAt = guestAlreadyInvited ? sanitizeText(nextClient?.calendar?.guestInvitedAt) : '';
        calendarMeta.inviteSequence = guestAlreadyInvited ? (Number(nextClient?.calendar?.inviteSequence) || 0) : 0;
        calendarMeta.firefliesInvitedAt = firefliesAlreadyInvited
          ? sanitizeText(nextClient?.calendar?.firefliesInvitedAt)
          : '';
        calendarMeta.firefliesLiveJoinedAt = sanitizeText(nextClient?.calendar?.firefliesLiveJoinedAt);
        calendarMeta.firefliesLiveJoinAttemptAt = sanitizeText(nextClient?.calendar?.firefliesLiveJoinAttemptAt);
        calendarMeta.firefliesLiveJoinError = sanitizeText(nextClient?.calendar?.firefliesLiveJoinError);
        calendarMeta.firefliesLiveJoinedMeetLink = sanitizeText(nextClient?.calendar?.firefliesLiveJoinedMeetLink);
      }
      let nextMeetLink = sanitizeText(calendarMeta.meetLink);
      const lockedMeet = salesInboxMeetLink(nextClient) || salesConfirmedMeetLink(nextClient?.calendar);
      if (
        calendarMeta.foreignMeetKept
        && isRealGoogleMeetLink(lockedMeet)
        && firefliesMeetLinksDiffer(lockedMeet, nextMeetLink)
      ) {
        calendarMeta.meetLink = lockedMeet;
        nextMeetLink = lockedMeet;
      } else if (
        isRealGoogleMeetLink(nextMeetLink)
        && (calendarMeta.replacedForeignMeet || firefliesMeetLinksDiffer(lockedMeet, nextMeetLink))
      ) {
        // A room Google just put on this event (minted, or replacing a foreign one) is the client's room,
        // whether or not the host could be verified, so the bot and the e-mail follow it. (A sync that throws
        // after Google already recreated the event never gets here.)
        calendarMeta.confirmedMeetLink = nextMeetLink;
      }
      const meetLinkChanged = firefliesMeetLinksDiffer(previousMeetLink, nextMeetLink);
      const startChanged = Boolean(previousClient) && !sameCalendarInstant(previousClient?.meetingAt, nextClient?.meetingAt);
      Object.assign(calendarMeta, {
        firefliesLiveJoinedAt: sanitizeText(nextClient?.calendar?.firefliesLiveJoinedAt),
        firefliesLiveJoinAttemptAt: sanitizeText(nextClient?.calendar?.firefliesLiveJoinAttemptAt),
        firefliesLiveJoinError: sanitizeText(nextClient?.calendar?.firefliesLiveJoinError),
        firefliesLiveJoinedMeetLink: sanitizeText(nextClient?.calendar?.firefliesLiveJoinedMeetLink),
        confirmedMeetLink: isRealGoogleMeetLink(calendarMeta.confirmedMeetLink)
          ? calendarMeta.confirmedMeetLink
          : sanitizeText(nextClient?.calendar?.confirmedMeetLink),
      });
      // The stamps only say when Fireflies last accepted a dispatch for this room and time.
      if (
        !nextClient?.progression?.meetingHeld
        && (meetLinkChanged || calendarMeta.replacedForeignMeet || startChanged)
      ) {
        Object.assign(calendarMeta, emptyFirefliesLiveJoinStamp());
      }
      if (sameMailbox && isSalesRepAccountKey(nextClient?.ownerId)) {
        calendarMeta.accountKey = sanitizeText(nextClient.ownerId);
      }
      Object.assign(calendarMeta, { syncFailedAt: '', syncError: '', syncNotify: false });
      calendarMeta.invitedContactEmail = sanitizeText(nextClient?.contactEmail).toLowerCase();
      const foreignAttendees = Array.isArray(calendarMeta.foreignAttendees) ? calendarMeta.foreignAttendees : [];
      delete calendarMeta.foreignAttendees;
      const withCalendar = sales.setSalesCalendar(nextClient.id, calendarMeta);
      if (withCalendar) nextClient = withCalendar;
      // A guest the client forwarded the invite to is kept on the card from now on, so a later move re-invites them.
      if (foreignAttendees.length) {
        const kept = sales.addSalesMeetingGuests(nextClient.id, foreignAttendees, { addedBy: 'calendar' });
        const onEvent = sales.markSalesMeetingGuestsInvited(
          nextClient.id,
          kept?.added || [],
          sanitizeText(calendarMeta.syncedAt) || new Date().toISOString()
        );
        if (onEvent) nextClient = onEvent;
      }
      if (notifyAttendees || calendarMeta.replacedForeignMeet) {
        const invited = sales.markSalesMeetingGuestsInvited(nextClient.id, null, sanitizeText(calendarMeta.guestInvitedAt));
        if (invited) nextClient = invited;
      }
      // The live-join loop sends the bot; a new room or time only has to reach it.
      if (isOnline) kickFirefliesLiveJoins(nextClient);
      calendarInviteSent = notifyAttendees || Boolean(calendarMeta.replacedForeignMeet);
      const organizerEmail = sanitizeText(getGoogleCalendarStatus(accountKey).googleEmail);
      console.log(
        `[calendar] upsert id=${sanitizeText(nextClient?.id)} event=${sanitizeText(nextClient?.calendar?.eventId)} meet=${sanitizeText(nextClient?.calendar?.meetLink)} sendUpdates=${notifyAttendees ? 'all' : 'none'} notify=${notifyAttendees} fireflies=${calendarMeta.firefliesInvited ? 'invited' : (sanitizeText(nextClient?.calendar?.firefliesInvitedAt) ? 'kept' : 'skipped')} organizer=${organizerEmail || accountKey}`
      );
      if (
        sanitizeText(nextClient?.ownerId) &&
        accountKey !== sanitizeText(nextClient.ownerId)
      ) {
        warnings.push(
          `Synced to your connected Google Calendar (${accountKey}) because the client owner calendar (${nextClient.ownerId}) is not connected.`
        );
      }
      if (requireMeetLink && isOnline && !isRealGoogleMeetLink(nextClient?.calendar?.meetLink)) {
        warnings.push('Google Calendar sync ran but did not return a real Google Meet link.');
      }
      if (notifyAttendees && isOnline && firefliesWanted && firefliesNotetakerEmail() && !calendarMeta.firefliesInvited) {
        warnings.push(
          'Google did not keep fred@fireflies.ai on the event. Fireflies is still sent into the Meet when the meeting starts.'
        );
      }
    } catch (error) {
      warnings.push(`Calendar sync failed: ${error.message}`);
      // The old event was already deleted and the new one not written: the guests only it listed (a colleague the
      // client forwarded the invite to) are kept on the card, so the retry invites them again.
      if (Array.isArray(error?.foreignAttendees) && error.foreignAttendees.length) {
        try {
          const kept = sales.addSalesMeetingGuests(nextClient.id, error.foreignAttendees, { addedBy: 'calendar' });
          if (kept?.client) nextClient = kept.client;
        } catch {
          // The sync failure below is what a rep sees.
        }
      }
      const failed = sales.setSalesCalendar(nextClient.id, {
        syncFailedAt: new Date().toISOString(),
        syncError: sanitizeText(error?.message),
        syncNotify: notifyAttendees || nextClient?.calendar?.syncNotify === true,
      });
      if (failed) nextClient = failed;
    }
  } else if (calendarStatus.configured && !calendarStatus.connected) {
    warnings.push('Google Calendar is not connected for this salesperson yet. Connect it from the Sales page.');
  } else if (!calendarStatus.configured) {
    warnings.push('Google Calendar is not configured on the server.');
  }

  return { client: nextClient, warnings, calendarInviteSent };
}

async function maybeSyncNextActionCalendars(previousClient, nextClient, { actorAccountKey = '' } = {}) {
  const warnings = [];
  let client = nextClient;
  const previousActions = Array.isArray(previousClient?.nextActions) ? previousClient.nextActions : [];
  const nextActions = Array.isArray(nextClient?.nextActions) ? nextClient.nextActions : [];
  const needsCalendar = previousActions.some((action) => sanitizeText(action?.calendarEventId))
    || nextActions.some((action) => (
      Boolean(action?.addToCalendar)
      && !sanitizeText(action?.doneAt)
      && sanitizeText(action?.dueAt)
    ));
  if (!needsCalendar) return { client, warnings };
  if (!shouldSyncSalesMeetingCalendar({
    ownerId: nextClient?.ownerId || '',
    calendar: nextClient?.calendar || previousClient?.calendar || {},
  })) {
    return { client, warnings };
  }
  const previousAccountKey = sanitizeText(previousClient?.calendar?.accountKey || nextClient?.calendar?.accountKey);
  const fallbackAccountKeys = await resolveCalendarFallbackAccountKeys(nextClient?.ownerId || '', actorAccountKey);
  const preferredAccountKeys = await preferredCalendarAccountKeysForOwner(nextClient?.ownerId || '');
  const accountKey = resolveCalendarSyncAccountKey({
    ownerId: calendarOwnerIdForSync(nextClient?.ownerId || ''),
    actorAccountKey,
    fallbackAccountKeys,
    previousAccountKey: isBlockedCalendarAccountKey(previousAccountKey) ? '' : previousAccountKey,
    preferredAccountKeys,
    ownerMailbox: await accountKeyToEmail(calendarOwnerIdForSync(nextClient?.ownerId || '')),
  });
  if (isBlockedCalendarAccountKey(accountKey) || isBlockedCalendarGoogleEmail(getGoogleCalendarStatus(accountKey).googleEmail)) {
    return { client, warnings };
  }
  const calendarStatus = getGoogleCalendarStatus(accountKey);
  if (!calendarStatus.configured || !calendarStatus.connected) {
    return { client, warnings };
  }

  const nextById = new Map(nextActions.map((action) => [sanitizeText(action.id), action]));
  const previousActionById = new Map(previousActions.map((action) => [sanitizeText(action.id), action]));
  const patched = nextActions.map((action) => ({ ...action }));
  const patchedById = new Map(patched.map((action) => [sanitizeText(action.id), action]));

  // "Møtet booket" at the agreed meeting time is already on the calendar as the meeting
  // event itself — don't add a second reminder event on top of it.
  const meetingEventMs = sanitizeText(nextClient?.calendar?.eventId) && nextClient?.agreedTime
    ? new Date(nextClient?.meetingAt || '').getTime()
    : NaN;
  const duplicatesMeetingEvent = (action) => (
    sanitizeText(action?.presetKey) === 'meetingBooked'
    && Number.isFinite(meetingEventMs)
    && Math.abs(new Date(action?.dueAt || '').getTime() - meetingEventMs) < 60 * 1000
  );
  const shouldSyncAction = (action) => (
    Boolean(action?.addToCalendar)
    && !sanitizeText(action?.doneAt)
    && sanitizeText(action?.presetKey) !== 'meeting'
    && sanitizeText(action?.dueAt)
    && !duplicatesMeetingEvent(action)
  );

  for (const previous of previousActions) {
    const id = sanitizeText(previous.id);
    const current = patchedById.get(id);
    const eventId = sanitizeText(previous.calendarEventId || current?.calendarEventId);
    if (!eventId) continue;
    if (current && shouldSyncAction(current)) continue;
    try {
      await deleteMeetingEvent(eventId, accountKey);
    } catch (error) {
      warnings.push(`Could not remove calendar reminder: ${error.message}`);
    }
    if (current) current.calendarEventId = '';
  }

  for (const action of patched) {
    if (!shouldSyncAction(action)) continue;
    try {
      if (isRecordedSalesAction(action, { includeDone: false })) {
        // A moved Møte keeps its room; the live-join loop treats the new time as a new session.
        const previousMeet = sanitizeText(action.meetLink);
        const previousAction = previousActionById.get(sanitizeText(action.id)) || {};
        const meta = await upsertRecordedSalesActionEvent(client, action, action.calendarEventId, accountKey);
        action.calendarEventId = sanitizeText(meta.eventId);
        action.meetLink = sanitizeText(meta.meetLink) || previousMeet;
        if (meta.firefliesInvited) {
          action.firefliesInvitedAt = sanitizeText(action.firefliesInvitedAt) || new Date().toISOString();
        }
        if (firefliesMeetLinksDiffer(previousMeet, action.meetLink) || !sameCalendarInstant(previousAction.dueAt, action.dueAt)) {
          Object.assign(action, emptyFirefliesLiveJoinStamp());
        }
      } else {
        const meta = await upsertSalesReminderEvent(client, action, action.calendarEventId, accountKey);
        action.calendarEventId = sanitizeText(meta.eventId);
      }
    } catch (error) {
      warnings.push(`Could not sync calendar reminder (${sanitizeText(action.name) || 'handling'}): ${error.message}`);
    }
  }

  // A patch keeps the event id, so a new Meet link or stamp is a change too (it used to be dropped).
  const syncedFields = [
    'calendarEventId',
    'meetLink',
    'firefliesInvitedAt',
    'firefliesLiveJoinedAt',
    'firefliesLiveJoinAttemptAt',
    'firefliesLiveJoinError',
    'firefliesLiveJoinedMeetLink',
  ];
  const changed = patched.some((action) => {
    const before = nextById.get(sanitizeText(action.id));
    return syncedFields.some((field) => sanitizeText(before?.[field]) !== sanitizeText(action[field]));
  });
  if (changed) {
    const updated = sales.updateSalesClient(client.id, { nextActions: patched });
    if (updated) client = updated;
  }
  return { client, warnings };
}

let blockedCalendarMoveRunning = false;

/** Move future Asoldi meetings off personal Gmail. Never emails the client. */
async function migrateFutureMeetingsOffBlockedCalendar() {
  if (blockedCalendarMoveRunning) return { skipped: true, reason: 'in-flight' };
  blockedCalendarMoveRunning = true;
  const summary = {
    scanned: 0,
    moved: 0,
    skipped: 0,
    failed: 0,
    warnings: [],
  };
  try {
    const now = Date.now();
    const clients = sales.getSalesClients();
    summary.scanned = clients.length;
    for (const client of clients) {
      if (!salesClientNeedsCalendarMove(client, now)) {
        summary.skipped += 1;
        continue;
      }
      try {
        const syncResult = await maybeSyncCalendar(client, client, {
          notifyAttendees: false,
          actorAccountKey: calendarOwnerIdForSync(client.ownerId || ''),
        });
        const next = syncResult.client || client;
        const stillBlocked = calendarRecordIsOnBlockedMailbox(next?.calendar || {});
        if (stillBlocked) {
          summary.failed += 1;
          summary.warnings.push(`Could not move ${sanitizeText(client.businessName) || client.id} off Gmail.`);
        } else {
          summary.moved += 1;
        }
        for (const warning of syncResult.warnings || []) summary.warnings.push(warning);
      } catch (error) {
        summary.failed += 1;
        summary.warnings.push(
          `Move failed for ${sanitizeText(client.businessName) || client.id}: ${sanitizeText(error?.message) || error}`
        );
      }
    }
    if (summary.moved || summary.failed) {
      console.log(
        `[calendar] gmail-move future=${summary.moved} failed=${summary.failed} scanned=${summary.scanned}`
      );
    }
    return summary;
  } finally {
    blockedCalendarMoveRunning = false;
  }
}

function salesMeetingInCalendarRepairWindow(client, nowMs = Date.now()) {
  const startMs = Date.parse(client?.meetingAt || '');
  if (!Number.isFinite(startMs)) return false;
  return startMs >= nowMs - 12 * 60 * 60 * 1000
    && startMs <= nowMs + 21 * 24 * 60 * 60 * 1000;
}

async function backfillMissingSalesCalendarEvents({
  dryRun = true,
  limit = 0,
  actorAccountKey = '',
  productFilter = '',
  notifyAttendees = false,
  repairUpcoming = false,
  sendMissingConfirmations = false,
  repairOwnerMeet = false,
  clientIds = [],
  maxActions = 0,
} = {}) {
  const allClients = sales.getSalesClients();
  const productScoped = productFilter
    ? allClients.filter((client) => sales.normalizeSalesProduct(client.product) === productFilter)
    : allClients;
  const wantedIds = new Set(
    (Array.isArray(clientIds) ? clientIds : []).map((id) => sanitizeText(id)).filter(Boolean)
  );
  const actionCap = Number(maxActions) > 0 ? Math.max(1, Math.trunc(Number(maxActions))) : 0;
  const scopedClients = Number(limit) > 0
    ? productScoped.slice(0, Math.max(1, Math.trunc(Number(limit))))
    : productScoped;
  const summary = {
    scanned: scopedClients.length,
    scheduled: 0,
    missingEvent: 0,
    updated: 0,
    wouldUpdate: 0,
    unresolved: 0,
    warnings: 0,
    warningReasons: {},
    skippedHasEvent: 0,
    skippedNoSchedule: 0,
    skippedPast: 0,
    skippedUnassigned: 0,
    skippedCap: 0,
    repaired: 0,
    wouldRepair: 0,
    repairedOwnerMeet: 0,
    wouldRepairOwnerMeet: 0,
    mailed: 0,
    wouldMail: 0,
    alreadyConfirmed: 0,
  };
  const details = [];
  const registerWarningReason = (warning = '') => {
    const key = sanitizeText(warning);
    if (!key) return;
    summary.warningReasons[key] = Number(summary.warningReasons[key] || 0) + 1;
  };

  let acted = 0;
  for (const client of scopedClients) {
    if (wantedIds.size && !wantedIds.has(sanitizeText(client?.id))) continue;
    const hasSchedule = Boolean(client?.agreedTime && client?.meetingAt);
    if (!hasSchedule) {
      summary.skippedNoSchedule += 1;
      continue;
    }
    summary.scheduled += 1;
    const assigned = isSalesRepAccountKey(client?.ownerId);
    if (!assigned) {
      summary.skippedUnassigned += 1;
      continue;
    }
    const hasEvent = Boolean(sanitizeText(client?.calendar?.eventId));
    const thankYouSent = Boolean(sanitizeText(client?.reminders?.thankYouSentAt));
    const inWindow = salesMeetingInCalendarRepairWindow(client);
    const hostKey = sanitizeText(client?.calendar?.accountKey);
    const staleHostKey = Boolean(hostKey && hostKey !== sanitizeText(client?.ownerId));
    // A meeting that already happened never gets a new event (and so no Google invitation to the client).
    const needsCreate = !hasEvent && !meetingTimeHasPassed(client);
    const needsRepair = repairUpcoming && hasEvent && inWindow && staleHostKey;
    const needsMail = sendMissingConfirmations && !thankYouSent && !meetingTimeHasPassed(client);
    const needsOwnerMeet = repairOwnerMeet && salesClientNeedsOwnerMeetBackfill(client);
    if (!needsCreate && !needsRepair && !needsMail && !needsOwnerMeet) {
      if (hasEvent) summary.skippedHasEvent += 1;
      else if (meetingTimeHasPassed(client)) summary.skippedPast += 1;
      if (thankYouSent) summary.alreadyConfirmed += 1;
      continue;
    }
    if (actionCap && acted >= actionCap) {
      summary.skippedCap += 1;
      continue;
    }
    acted += 1;
    if (thankYouSent) summary.alreadyConfirmed += 1;
    if (needsCreate) summary.missingEvent += 1;
    if (dryRun) {
      if (needsCreate) summary.wouldUpdate += 1;
      if (needsRepair) summary.wouldRepair += 1;
      if (needsMail) summary.wouldMail += 1;
      if (needsOwnerMeet) summary.wouldRepairOwnerMeet += 1;
      details.push({
        clientId: sanitizeText(client?.id),
        businessName: sanitizeText(client?.businessName),
        meetingAt: sanitizeText(client?.meetingAt),
        status: needsOwnerMeet
          ? 'would-repair-owner-meet'
          : needsMail
            ? 'would-confirm'
            : needsRepair
              ? 'would-repair'
              : 'would-sync',
        thankYouSent,
        meetLink: sanitizeText(client?.calendar?.meetLink),
        meetHostVerifiedEmail: sanitizeText(client?.calendar?.meetHostVerifiedEmail),
      });
      continue;
    }

    let live = client;
    const warnings = [];
    let mailed = null;
    if (needsOwnerMeet) {
      mailed = await sendSalesThankYou(live, {
        force: true,
        actorAccountKey: live.ownerId || actorAccountKey,
        salesUser: salesUserFromAccountKey(live.ownerId || actorAccountKey),
      });
    } else if (needsMail) {
      mailed = await autoSendThankYouFromOwner(live, { existing: live, ownerJustAssigned: true });
    }
    if (mailed) {
      live = mailed.client || live;
      if (mailed.sent) summary.mailed += 1;
      if (Array.isArray(mailed.warnings)) warnings.push(...mailed.warnings);
      if (mailed.reason && !mailed.sent) warnings.push(mailed.reason);
    }
    const alreadySyncedByMail = Boolean(mailed?.sent && sanitizeText(live?.calendar?.eventId));
    if ((needsCreate || needsRepair || needsOwnerMeet) && !alreadySyncedByMail) {
      const syncResult = await maybeSyncCalendar(live, client, {
        notifyAttendees: needsOwnerMeet || (thankYouSent ? false : Boolean(notifyAttendees)),
        actorAccountKey,
        fallbackAccountKeys: await resolveCalendarFallbackAccountKeys(client?.ownerId || '', actorAccountKey),
        forceOwnerMeet: needsOwnerMeet,
        requireMeetLink: needsOwnerMeet,
      });
      live = syncResult.client || live;
      if (Array.isArray(syncResult.warnings)) warnings.push(...syncResult.warnings);
    }
    summary.warnings += warnings.length;
    for (const warning of warnings) registerWarningReason(warning);
    const hasSyncedEvent = Boolean(sanitizeText(live?.calendar?.eventId));
    const hostVerified = Boolean(sanitizeText(live?.calendar?.meetHostVerifiedEmail));
    if (hasSyncedEvent && needsRepair) summary.repaired += 1;
    else if (hasSyncedEvent && needsCreate) summary.updated += 1;
    else if (needsCreate || needsRepair) summary.unresolved += 1;
    if (needsOwnerMeet && hostVerified) summary.repairedOwnerMeet += 1;
    else if (needsOwnerMeet) summary.unresolved += 1;
    details.push({
      clientId: sanitizeText(client?.id),
      businessName: sanitizeText(client?.businessName),
      meetingAt: sanitizeText(client?.meetingAt),
      status: needsOwnerMeet
        ? (hostVerified ? 'repaired-owner-meet' : (mailed?.reason || 'unresolved'))
        : mailed?.sent
          ? 'confirmed'
          : hasSyncedEvent
            ? (needsRepair ? 'repaired' : 'synced')
            : (mailed?.reason || 'unresolved'),
      thankYouSent: Boolean(sanitizeText(live?.reminders?.thankYouSentAt)),
      meetLink: sanitizeText(live?.calendar?.meetLink),
      meetHostVerifiedEmail: sanitizeText(live?.calendar?.meetHostVerifiedEmail),
      warnings,
    });
  }

  return {
    summary,
    details,
  };
}

async function syncCalendarInviteForThankYou(client, { actorAccountKey = '', requireMeetLink = false } = {}) {
  // Always email Google guests on a confirmation send. Skipping here does a
  // silent events.update (sendUpdates=none) that cancels the invite we just queued.
  // Confirmation mints the Meet on the assigned rep and uses that same URL in
  // the mail. Do not keep a leftover room from another account.
  const syncResult = await maybeSyncCalendar(client, client, {
    notifyAttendees: true,
    forceGuestInvite: true,
    requireMeetLink,
    actorAccountKey,
    forceOwnerMeet: true,
  });
  const nextClient = syncResult.client || client;
  const warnings = Array.isArray(syncResult.warnings) ? [...syncResult.warnings] : [];
  const calendarStatus = getGoogleCalendarStatus(
    nextClient?.calendar?.accountKey || actorAccountKey
  );
  const organizer = sanitizeText(calendarStatus.googleEmail).toLowerCase();
  const guest = sanitizeText(nextClient?.contactEmail).toLowerCase();
  const selfInvite = Boolean(organizer && guest && organizer === guest);
  if (selfInvite) {
    warnings.push(
      'Google does not email a separate calendar invitation to the same Gmail that owns the calendar. The confirmation mail still includes a calendar invite the client can accept.'
    );
  }
  return {
    client: nextClient,
    warnings,
    calendarInviteSent: Boolean(syncResult.calendarInviteSent),
    calendarConnected: Boolean(calendarStatus.connected && sanitizeText(nextClient?.calendar?.eventId)),
    selfInvite,
  };
}

function isSalesRepAccountKey(accountKey = '') {
  return sanitizeText(accountKey).startsWith('sales:');
}

function sameCalendarInstant(left = '', right = '') {
  const a = new Date(left || '').getTime();
  const b = new Date(right || '').getTime();
  if (!Number.isFinite(a) && !Number.isFinite(b)) return true;
  return a === b;
}

function thankYouSendActor(client, fallbackUser = null) {
  if (isSalesRepAccountKey(client?.ownerId)) {
    return {
      actorAccountKey: client.ownerId,
      salesUser: salesUserFromAccountKey(client.ownerId),
    };
  }
  return {
    actorAccountKey: fallbackUser?.accountKey || '',
    salesUser: fallbackUser || null,
  };
}

function applyRecipientEmail(client, to = '') {
  const recipient = sanitizeText(to) || sanitizeText(client?.contactEmail);
  if (!recipient) return { client, recipient: '' };
  if (sanitizeText(client?.contactEmail) === recipient) return { client, recipient };
  const updated = sales.updateSalesClient(client.id, { contactEmail: recipient });
  return { client: updated || { ...client, contactEmail: recipient }, recipient };
}

/**
 * Every card save after the confirmation went out: make sure the live-join loop knows the booking. It no
 * longer re-syncs the event to put fred@ on it (that re-sent the client's invite, and recording does not
 * depend on fred@), and it never sends the bot itself.
 */
function noteConfirmedBookingForLiveJoin(client) {
  if (normalizeMeetingMode(client?.meetingMode) === 'online') kickFirefliesLiveJoins(client);
  return { client, warnings: [] };
}

/** Confirmation goes out only after a sales rep owns the client, and it is sent as that rep. */
async function autoSendThankYouFromOwner(client, { existing = null, ownerJustAssigned = false } = {}) {
  if (!SALES_EMAIL_AUTOSEND_ENABLED) return { sent: false, reason: 'manual-only', client };
  if (!isSalesRepAccountKey(client?.ownerId)) return { sent: false, reason: 'owner-not-assigned', client };
  // damian@asoldi.com is the old MyPhoner catch-all. Only an explicit assign sends from it.
  if (!ownerJustAssigned && await ownerIsGeneralSalesBucket(client.ownerId)) {
    return { sent: false, reason: 'general-owner', client };
  }
  const gaps = confirmationSendGaps(client);
  if (gaps.length) return { sent: false, reason: 'missing-fields', client, gaps };
  const timeChanged = Boolean(
    existing
    && existing.agreedTime
    && client?.agreedTime
    && !sameMeetingInstant(existing.meetingAt, client.meetingAt)
  );
  const modeChanged = Boolean(
    existing
    && normalizeMeetingMode(existing.meetingMode) !== normalizeMeetingMode(client?.meetingMode)
  );
  const meetingInviteChanged = timeChanged || modeChanged;
  // Past meetings: assign without mailing. Confirmation goes out when the rep
  // later sets a time that is still in the future.
  if (meetingTimeHasPassed(client)) return { sent: false, reason: 'meeting-passed', client };
  if (client?.reminders?.thankYouSentAt && !meetingInviteChanged) {
    const healed = noteConfirmedBookingForLiveJoin(client);
    return {
      sent: false,
      reason: 'already-sent',
      client: healed.client || client,
      warnings: healed.warnings || [],
    };
  }
  const becameReady = confirmationShouldSendOnChange(existing, client, { ownerJustAssigned });
  if (existing && !becameReady && !meetingInviteChanged) return { sent: false, reason: 'unchanged', client };
  return sendSalesThankYou(client, {
    force: Boolean(client?.reminders?.thankYouSentAt) && meetingInviteChanged,
    actorAccountKey: client.ownerId,
    salesUser: salesUserFromAccountKey(client.ownerId),
  });
}

async function sendSalesThankYou(client, { force = false, actorAccountKey = '', salesUser = null, to = '' } = {}) {
  const applied = applyRecipientEmail(client, to);
  client = applied.client;
  const recipient = applied.recipient;
  const gaps = confirmationSendGaps({ ...client, contactEmail: recipient });
  if (gaps.length) return { sent: false, reason: 'missing-fields', gaps, client };
  if (!client?.agreedTime || !client?.meetingAt) return { sent: false, reason: 'meeting-not-scheduled', client };
  if (!recipient) return { sent: false, reason: 'missing-email', client };
  if (!force && client?.reminders?.thankYouSentAt) return { sent: false, reason: 'already-sent' };
  if (!emailLib.canSendEmail()) return { sent: false, reason: 'smtp-not-configured' };

  const isOnline = normalizeMeetingMode(client?.meetingMode) === 'online';
  const syncResult = await syncCalendarInviteForThankYou(client, {
    actorAccountKey,
    requireMeetLink: isOnline,
  });
  client = syncResult.client || client;
  if (isOnline && !isRealGoogleMeetLink(client?.calendar?.meetLink)) {
    return { sent: false, reason: 'missing-meet-link', client, warnings: syncResult.warnings || [] };
  }

  const sender = await resolveSalesSenderForAccount(
    salesUser || salesUserFromAccountKey(actorAccountKey || client?.ownerId || client?.calendar?.accountKey)
  );
  const meetLink = salesInboxMeetLink(client) || sanitizeText(client?.calendar?.meetLink);
  const clientForMail = {
    ...client,
    calendar: { ...(client.calendar || {}), meetLink, confirmedMeetLink: meetLink },
  };
  const composed = composeEmailForClient(clientForMail, 'thank-you', null, {
    sender,
    attachInvite: true,
  }).message;
  const hostedCount = (String(composed.html || '').match(/\/email\/sales\//g) || []).length;
  console.log(
    `[mail] thank-you to=${recipient} from=${composed.from} subject=${composed.subject} hostedImages=${hostedCount} ics=${composed.icalEvent ? 'yes' : 'no'} meet=${meetLink} invite=${syncResult.calendarInviteSent ? 'yes' : 'no'}`
  );
  await emailLib.sendEmail({
    to: recipient,
    from: composed.from,
    replyTo: composed.replyTo,
    bcc: salesEmailCopyBcc(recipient),
    subject: composed.subject,
    text: composed.text,
    html: composed.html,
    attachments: composed.attachments,
    icalEvent: composed.icalEvent,
  });
  const updated = sales.markSalesReminderSent(client.id, 'thankYou');
  client = updated || client;
  if (isRealGoogleMeetLink(meetLink)) {
    const stamped = sales.setSalesCalendar(client.id, { meetLink, confirmedMeetLink: meetLink });
    if (stamped) client = stamped;
  }
  // The live-join loop sends Fireflies at the start (and checks it got in); the mail only books the room.
  if (isOnline) kickFirefliesLiveJoins(client);
  const warnings = [...(syncResult.warnings || [])];
  await sendDueRemindersForClient(client);
  client = sales.getSalesClientById(client.id) || client;
  return {
    sent: true,
    client,
    channel: 'email',
    meetLink,
    from: composed.from,
    copyTo: salesEmailCopyBcc(recipient),
    warnings,
  };
}

async function sendSalesReminderNow(client, kind = '24h', { salesUser = null, actorAccountKey = '', to = '' } = {}) {
  const applied = applyRecipientEmail(client, to);
  client = applied.client;
  const recipient = applied.recipient;
  const gaps = confirmationSendGaps({ ...client, contactEmail: recipient });
  if (gaps.length) return { sent: false, reason: 'missing-fields', gaps, client };
  if (!client?.agreedTime || !client?.meetingAt) return { sent: false, reason: 'meeting-not-scheduled', client };
  // A meeting reminder never goes to a Tilbud / Venter signering / Solgt card or an archived one.
  if (sales.salesMeetingStageBlockedReason(client)) return { sent: false, reason: 'not-meeting-stage', client };
  if (meetingTimeHasPassed(client)) return { sent: false, reason: 'reminder-meeting-passed', client };
  if (!recipient) return { sent: false, reason: 'missing-email', client };
  if (!emailLib.canSendEmail()) return { sent: false, reason: 'smtp-not-configured' };
  const reminderKind = normalizeSalesReminderKind(kind);
  const templateKey = reminderKind === '1h'
    ? 'reminder-1h'
    : reminderKind === '3d'
      ? 'reminder-3d'
      : 'reminder-24h';
  const sender = await resolveSalesSenderForAccount(
    salesUser || salesUserFromAccountKey(actorAccountKey || client?.ownerId || client?.calendar?.accountKey)
  );
  const composed = composeEmailForClient(client, templateKey, null, {
    sender,
    attachInvite: false,
  }).message;
  const meetLink = salesInboxMeetLink(client) || sanitizeText(client?.calendar?.meetLink);
  await emailLib.sendEmail({
    to: recipient,
    from: composed.from,
    replyTo: composed.replyTo,
    bcc: salesEmailCopyBcc(recipient),
    subject: composed.subject,
    text: composed.text,
    html: composed.html,
    attachments: composed.attachments,
    icalEvent: composed.icalEvent,
  });
  const updated = sales.markSalesReminderSent(client.id, reminderKind);
  return {
    sent: true,
    client: updated || client,
    kind: reminderKind,
    meetLink,
    copyTo: salesEmailCopyBcc(recipient),
  };
}

function resolveSalesCopyRecipients() {
  const configured = sanitizeText(process.env.SALES_EMAIL_COPY_TO || process.env.SMTP_BCC);
  const defaults = ['daracha777@gmail.com'];
  const merged = `${configured},${defaults.join(',')}`
    .split(',')
    .map((value) => sanitizeText(value).toLowerCase())
    .filter(Boolean);
  return [...new Set(merged)];
}

function salesEmailCopyBcc(clientEmail = '') {
  const client = sanitizeText(clientEmail).toLowerCase();
  return resolveSalesCopyRecipients()
    .filter((email) => email !== client)
    .join(', ');
}

function salesEmailFailureMessage(reason = '') {
  if (reason === 'meeting-not-scheduled') return 'Meeting date/time must be set before sending this email.';
  if (reason === 'not-meeting-stage') {
    return 'Kunden er forbi møtet (Tilbud, Venter signering, Solgt) eller ikke aktiv. Påminnelsen ble ikke sendt.';
  }
  if (reason === 'reminder-meeting-passed') return 'Møtetiden har passert. Påminnelsen ble ikke sendt.';
  if (reason === 'missing-email') return 'Client contact email is missing.';
  if (reason === 'smtp-not-configured') {
    return 'Email sending is not configured. Set RESEND_API_KEY on the server.';
  }
  if (reason === 'already-sent') return 'Email was already sent.';
  if (reason === 'missing-fields') {
    return 'Fill contact name, business name, meeting date, meeting type, and a valid email first.';
  }
  if (reason === 'missing-meet-link') {
    return 'Online meeting has no real Google Meet link yet. Connect Google Calendar on Sales, then send again.';
  }
  if (reason === 'meet-host') {
    return 'The Meet room is not hosted by the sales rep who owns this client. Connect that rep’s Google Calendar and send again. The email was not sent.';
  }
  return 'Could not send email.';
}

function formatSmtpSendError(error) {
  const raw = String(error?.message || error || '').trim();
  const lower = raw.toLowerCase();
  if (lower.includes('535') || lower.includes('authentication failed') || lower.includes('invalid login')) {
    return (
      'SMTP login failed (535). Check production SMTP_USER/SMTP_PASS for contact@asoldi.com '
      + '(no extra quotes/spaces), then restart the app. '
      + (raw ? `Details: ${raw}` : '')
    ).trim();
  }
  if (lower.includes('disabled by user from hpanel')) {
    return (
      'Hostinger disabled mailbox SMTP again. That mailbox is only for human mail in Roundcube/Outlook. '
      + 'App mail (welcome, reminders, password reset) must go through Resend, not smtp.hostinger.com. '
      + 'Add RESEND_API_KEY after verifying asoldi.com in Resend. '
      + (raw ? `Details: ${raw}` : '')
    ).trim();
  }
  if (lower.includes('resend')) {
    return raw || 'Resend could not send this email.';
  }
  return raw || 'Failed sending welcome email.';
}

async function sendDueRemindersForClient(client, { nowMs = Date.now(), generalOwners = null } = {}) {
  if (!SALES_EMAIL_AUTOSEND_ENABLED) return;
  if (!client) return;
  // The loop walks one snapshot and awaits a mail per card: decide on the stored card (the bot may have voided it since).
  let current = sales.getSalesClientById(client.id);
  if (!current) return;
  if (!isSalesRepAccountKey(current.ownerId)) return;
  if (generalOwners?.has(sanitizeText(current.ownerId))) return;
  // Backstop: not confirmed, no future meeting, past the meeting stage, not active, or skipped/no-show for this time.
  if (sales.salesReminderBlockedReason(current, nowMs)) return;

  // A stamp keyed to an older meeting time would fire "om 1 time" days early: re-key from the real meetingAt first.
  // A 24h mail that already went out stays counted when the new time is inside 24 hours (no second "om 24 timer").
  if (sales.salesReminderStampsStale(current)) {
    current = sales.rescheduleSalesReminders(current.id, nowMs, { keepSent24h: true }) || current;
  }
  const due = (atIso, sentAt) => sales.salesReminderIsDue(atIso, sentAt, { nowMs, meetingAt: current.meetingAt });
  if (due(current.reminders?.reminder3dAt, current.reminders?.reminder3dSentAt)) {
    await sendSalesReminderNow(current, '3d', { actorAccountKey: current.ownerId });
    current = sales.getSalesClientById(current.id) || current;
  }
  if (due(current.reminders?.reminder24hAt, current.reminders?.reminder24hSentAt) || sales.salesReminderCatchUpIsDue('24h', current, nowMs)) {
    await sendSalesReminderNow(current, '24h', { actorAccountKey: current.ownerId });
    current = sales.getSalesClientById(current.id) || current;
  }
  if (due(current.reminders?.reminder1hAt, current.reminders?.reminder1hSentAt) || sales.salesReminderCatchUpIsDue('1h', current, nowMs)) {
    await sendSalesReminderNow(current, '1h', { actorAccountKey: current.ownerId });
  }
}

async function sendDueSalesReminders() {
  if (!SALES_EMAIL_AUTOSEND_ENABLED) return;
  if (salesReminderLoopRunning) return;
  if (!emailLib.canSendEmail()) return;
  salesReminderLoopRunning = true;
  try {
    const nowMs = Date.now();
    const salesUsers = await listSalesUsers();
    const generalOwners = generalSalesOwnerKeys({
      salesUsers,
      defaultOwnerKey: MYPHONER_DEFAULT_SALES_OWNER_KEY,
    });
    for (const client of sales.getSalesClients()) {
      await sendDueRemindersForClient(client, { nowMs, generalOwners });
    }
  } catch (error) {
    console.error('Sales reminder loop failed:', error);
  } finally {
    salesReminderLoopRunning = false;
  }
}

function firefliesLiveJoinTitle(client) {
  return liveJoinTitleForClient(client);
}

/**
 * Request handlers only record the booking and kick the live-join loop: one engine tick decides and sends,
 * under one account-wide limiter (lib/fireflies-live-sessions.js). Nothing here calls Fireflies.
 */
function kickFirefliesLiveJoins(client = null) {
  if (!safeModeAllows('firefliesLiveJoin')) return;
  if (client?.id) {
    try {
      upsertLiveSessionsForClient(client);
    } catch (error) {
      console.warn(`[fireflies] live-join upsert id=${sanitizeText(client.id)} failed: ${sanitizeText(error?.message) || error}`);
    }
  }
  if (firefliesLiveJoinKick) return;
  firefliesLiveJoinKick = setTimeout(() => {
    firefliesLiveJoinKick = null;
    sendDueFirefliesLiveJoins().catch((error) => console.error('[fireflies] live-join tick failed', error));
  }, 1500);
  firefliesLiveJoinKick.unref?.();
}

/**
 * Legacy stamps on the slot (calendar, workshopAction, iterationMeeting, nextActions[i]). They now mean
 * "the last dispatch Fireflies accepted", not "in the meeting". Written on fresh data, and only while the
 * slot still books this session, so a moved meeting is not stamped with the old one's dispatch.
 */
function writeLiveJoinStamps(slot, session, attempt) {
  const client = sales.getSalesClientById(slot.clientId);
  if (!client || currentSessionKeyForSlot(client, slot) !== session.key) return null;
  const stamp = attempt.ok
    ? {
      firefliesLiveJoinedAt: attempt.at,
      firefliesLiveJoinAttemptAt: attempt.at,
      firefliesLiveJoinError: '',
      firefliesLiveJoinedMeetLink: session.meetLink,
    }
    : {
      firefliesLiveJoinAttemptAt: attempt.at,
      firefliesLiveJoinError: sanitizeText(attempt.message) || 'Fireflies did not accept the live join.',
    };
  if (slot.kind === 'sales') return sales.setSalesCalendar(client.id, stamp);
  if (slot.kind === 'workshop') {
    const action = getWorkshopAction(client);
    return action ? sales.setSalesWorkshopAction(client.id, { ...action, ...stamp }) : null;
  }
  if (slot.kind === 'iteration') {
    const record = getWorkshopRecord(client);
    return sales.setSalesWorkshop(client.id, mergeWorkshopRecord(record, {
      iterationMeeting: { ...record.iterationMeeting, ...stamp },
    }));
  }
  const actions = decorateNextActions(client);
  if (!actions.some((action) => action.id === slot.actionId)) return null;
  return sales.updateSalesClient(client.id, {
    nextActions: actions.map((action) => (action.id === slot.actionId ? { ...action, ...stamp } : action)),
  });
}

/**
 * The client.meetings placeholder ('live:...', sales.liveJoinMeetingId) of one slot, once Fireflies accepted a
 * dispatch. Created once per session, then only patched: intake drops it when the real transcript is linked
 * and it must not come back. Never created without an accepted dispatch; liveJoinedAt is that dispatch's time.
 * Intake's missing/empty and a rep's declined keep their word (placeholderRecordingPatch); `reopen` is a rep's
 * accepted "send again".
 */
function recordLiveJoinMeeting(slot, session, { reopen = false } = {}) {
  const client = sales.getSalesClientById(slot.clientId);
  if (!client) return null;
  const existing = (client.meetings || []).find((row) => sanitizeText(row.meetingId) === slot.stubMeetingId);
  if (existing) {
    return sales.patchSalesClientMeeting(client.id, slot.stubMeetingId, {
      recording: placeholderRecordingPatch(existing, session, { reopen }),
      slotKey: slot.slotKey,
      ...(sanitizeText(existing.liveJoinedAt) || !session.dispatchedAt ? {} : { liveJoinedAt: session.dispatchedAt }),
    });
  }
  if (!shouldCreateLivePlaceholder(session, slot, client)) return null;
  return writeLivePlaceholder({ slot, session, client, recording: recordingForLiveSession(session), liveJoinedAt: session.dispatchedAt });
}

/**
 * Write one slot's placeholder row and remember it on the session, so it is never written twice. Only an
 * accepted send passes liveJoinedAt; a row for a meeting the bot never got into (or a rep's mark on a slot
 * with no row yet) has none. `session` may be null for a slot the engine has not seen.
 */
function writeLivePlaceholder({ slot, session = null, client, recording, liveJoinedAt = '' }) {
  if (!slot?.stubMeetingId || !client?.id) return null;
  const startAt = session?.startAt || slot.startAt;
  const created = sales.linkMeetingToSalesClient(client.id, {
    meetingId: slot.stubMeetingId,
    title: session?.title || slot.title || firefliesLiveJoinTitle(client),
    when: formatOfferMeetingWhen(startAt),
    startedAt: startAt,
    meetLink: session?.meetLink || slot.meetLink,
    hasTranscript: false,
    liveJoinedAt: sanitizeText(liveJoinedAt),
    source: 'live-join',
    linkedBy: 'live-join',
    forSalesMeeting: slot.kind === 'sales',
    purpose: slot.purpose,
    slotKey: slot.slotKey,
    recording,
  });
  const sessionKey = session?.key || sanitizeText(recording?.sessionKey);
  if (created && sessionKey) noteLivePlaceholderCreated(sessionKey, slot.stubMeetingId);
  return created;
}

/**
 * A session that ended without the row an accepted send writes (never sent, never let in, or a bot the hub
 * did not send) gets its placeholder, on fresh data, so the watchdog can follow it to 'missing'.
 */
function writeUnsentLivePlaceholder({ session, slot, recording }) {
  const client = sales.getSalesClientById(slot.clientId);
  if (!client || (client.meetings || []).some((row) => sanitizeText(row.meetingId) === slot.stubMeetingId)) return null;
  return writeLivePlaceholder({ slot, session, client, recording });
}

/** After every addToLiveMeeting attempt: the legacy stamps, and the placeholder once a dispatch was accepted. */
function recordLiveJoinDispatch({ session, attempt }) {
  if (!session || !attempt) return;
  console.log(
    `[fireflies] live-join ${attempt.kind} ${attempt.ok ? 'sent' : 'not sent'} session=${session.key}${attempt.ok ? '' : ` ${attempt.message}`}`
  );
  for (const slot of session.slots) {
    try {
      writeLiveJoinStamps(slot, session, attempt);
      if (attempt.ok) recordLiveJoinMeeting(slot, session, { reopen: attempt.kind === 'manual' });
    } catch (error) {
      console.warn(`[fireflies] live-join stamps id=${slot.clientId} failed: ${sanitizeText(error?.message) || error}`);
    }
  }
}

/** A state or sighting change: placeholders that exist follow it (none is created here). */
function syncLiveJoinPlaceholders({ session }) {
  if (!session) return;
  for (const slot of session.slots) {
    try {
      const client = sales.getSalesClientById(slot.clientId);
      const row = (client?.meetings || []).find((item) => sanitizeText(item.meetingId) === slot.stubMeetingId);
      if (!row) continue;
      sales.patchSalesClientMeeting(client.id, slot.stubMeetingId, { recording: placeholderRecordingPatch(row, session) });
    } catch (error) {
      console.warn(`[fireflies] live-join placeholder id=${slot.clientId} failed: ${sanitizeText(error?.message) || error}`);
    }
  }
}

/**
 * The Google login that hosts a session's room: the sales calendar's (a Møte uses the same mailbox), or
 * Damian's for workshop and iteration Møter. The first slot that names one wins.
 */
function liveSessionMeetHost(session) {
  for (const slot of session?.slots || []) {
    if (slot.kind === 'workshop' || slot.kind === 'iteration') {
      return { accountKey: resolveDamianWorkshopAccountKey(), ownerEmail: DAMIAN_WORKSHOP_CALENDAR_EMAIL };
    }
    const calendar = sales.getSalesClientById(slot.clientId)?.calendar || {};
    const ownerEmail = sanitizeText(
      (slot.kind === 'sales' ? calendar.meetHostVerifiedEmail : '') || calendar.organizerEmail || calendar.googleEmail,
    ).toLowerCase();
    const accountKey = sanitizeText(calendar.accountKey);
    if (ownerEmail || accountKey) return { accountKey, ownerEmail };
  }
  return { accountKey: '', ownerEmail: '' };
}

/**
 * From T-30 the engine prepares the room: staff and Fred as co-hosts, client still knocks
 * (lib/google-meet-access.js; inert until the host has granted the Meet settings/members scopes).
 * Asked again each tick until it is prepared: the opener caches its own refusals and errors.
 */
async function openLiveSessionMeetRoom(session) {
  const host = liveSessionMeetHost(session);
  return ensureMeetRoomOpen({
    meetLink: session.meetLink,
    accountKey: host.accountKey,
    ownerEmail: host.ownerEmail,
    memberEmails: meetCohostEmails({
      organizerEmail: host.ownerEmail,
    }),
    maxAgeMs: 15 * 60 * 1000,
  });
}

/**
 * The live join's notetaker window on the room's host login: OPEN around the start so the notetaker walks
 * in, TRUSTED again once it is in (or at T+30, also on the first tick after a restart). `untilMs` only keeps
 * the ordinary room check (ensureMeetRoomOpen) from locking the room while the window is meant to be open.
 */
async function setLiveSessionMeetAccess(session, accessType) {
  const host = liveSessionMeetHost(session);
  const startMs = Date.parse(session.startAt);
  return setMeetRoomAccess({
    meetLink: session.meetLink,
    accountKey: host.accountKey,
    ownerEmail: host.ownerEmail,
    accessType,
    untilMs: Number.isFinite(startMs) ? startMs + 35 * 60 * 1000 : Date.now() + 40 * 60 * 1000,
  });
}

/** Fireflies shows two notetakers on one booked meeting: tell the Fireflies owner at once (once per meeting). */
async function notifyDuplicateLiveBots(session) {
  if (!emailLib.canSendEmail()) return;
  const startMs = Date.parse(session.startAt);
  const when = Number.isFinite(startMs)
    ? new Date(startMs).toLocaleString('nb-NO', { timeZone: 'Europe/Oslo', weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })
    : '';
  const title = sanitizeText(session.title) || 'møtet';
  await emailLib.sendEmail({
    to: sanitizeText(process.env.FIREFLIES_ALERT_EMAIL) || 'damian@asoldi.com',
    subject: `To notetakere i ${title}`,
    text: [
      `Fireflies viser to notetakere i ${title}${when ? ` (${when})` : ''}: ${session.meetLink}`,
      'Hubben sender bare én. Den andre kommer fra en Fireflies-, Fathom- eller annen notetaker-konto som blir med fra kalenderen på egen hånd.',
      '',
      'Nå: fjern den ekstra notetakeren fra møtet i Meet (Personer → ⋮ → Fjern). Den fra Asoldi heter «Fireflies.ai Notetaker Damian».',
      'Så: slå av automatisk deltakelse i kontoen den kom fra, eller koble kalenderen fra den.',
    ].join('\n'),
    bcc: false,
  });
}

/** Optional FIREFLIES_LIVE_JOIN_ONE_BOT=1: the Fireflies plan runs one bot at a time (default off). */
function firefliesLiveJoinOneBot() {
  return parseBoolean(process.env.FIREFLIES_LIVE_JOIN_ONE_BOT, false);
}

function firefliesLiveJoinDeps() {
  const apiKey = () => resolveFirefliesApiKey().apiKey;
  return {
    listClients: () => sales.getSalesClients(),
    getClient: (id) => sales.getSalesClientById(id),
    oneBot: firefliesLiveJoinOneBot(),
    apiKey,
    fetchActiveMeetings: () => fetchActiveFirefliesMeetings({ apiKey: apiKey() }),
    addToLive: ({ meetingLink, title, durationMinutes }) => addFirefliesToLiveMeeting({
      meetingLink,
      title,
      durationMinutes,
      apiKey: apiKey(),
    }),
    refreshKeyOwner: () => refreshFirefliesKeyOwnerEmail({
      fetchOwnerEmail: () => fetchFirefliesKeyOwnerEmail({ apiKey: apiKey() }),
    }),
    onDispatch: recordLiveJoinDispatch,
    onSessionChange: syncLiveJoinPlaceholders,
    openMeetRoom: openLiveSessionMeetRoom,
    setMeetAccess: setLiveSessionMeetAccess,
    onDuplicateBots: notifyDuplicateLiveBots,
    log: console,
  };
}

/**
 * One live-join engine tick (the 60 s loop and the request kicks): sessions from bookings, one look at who is
 * in which room, sends where due. A mutex, a 2-minute watchdog and per-session error handling live in the lib.
 * After it, outside the mutex so a slow mailer never holds up a send: the placeholders of sessions that ended
 * without a bot, the rep's lobby alert, and the owner's health alert (lib/fireflies-live-alerts.js).
 */
async function sendDueFirefliesLiveJoins() {
  const summary = await runFirefliesLiveJoinTick(firefliesLiveJoinDeps());
  if (summary?.skipped) return summary;
  const clients = sales.getSalesClients();
  try {
    ensureLivePlaceholders({ clients, writePlaceholder: writeUnsentLivePlaceholder });
  } catch (error) {
    console.warn(`[fireflies] live-join placeholders failed: ${sanitizeText(error?.message) || error}`);
  }
  try {
    await runFirefliesLobbyAlerts({
      clients,
      enabled: firefliesLobbyAlertEnabled(),
      recipientsFor: firefliesLobbyRecipientsFor(),
      // Only someone in the meeting can let the bot in: the room's host too (Damian for workshops and iterations).
      meetHostFor: (session) => liveSessionMeetHost(session).ownerEmail,
      mayAlert: firefliesAlertAllowedFor,
      sendEmail: (message) => emailLib.sendEmail(message),
    });
  } catch (error) {
    console.warn(`[fireflies] lobby alerts failed: ${sanitizeText(error?.message) || error}`);
  }
  await maybeAlertFirefliesLiveJoinHealth(clients);
  return summary;
}

/** Optional FIREFLIES_LOBBY_ALERT=0 turns the rep's "slipp inn Fireflies" e-mail off (default on). */
function firefliesLobbyAlertEnabled() {
  return parseBoolean(process.env.FIREFLIES_LOBBY_ALERT, true);
}

/** A test client gets no Fireflies alert e-mail unless it is an automation pilot. */
function firefliesAlertAllowedFor(client) {
  try {
    return automationScopeForClient(client).included;
  } catch {
    return client?.isTest !== true;
  }
}

/** The owning rep's e-mail ('' when the client has no rep, or none resolves). */
async function firefliesRepEmailFor(client, owners) {
  const ownerId = sanitizeText(client?.ownerId);
  if (!ownerId) return '';
  return sanitizeText(owners[ownerId]) || sanitizeText(await accountKeyToEmail(ownerId));
}

/**
 * Lobby alert recipients: the owning rep; the team address only when the rep is set but has no e-mail; no rep
 * address when the client has no rep. The room's host is added by the lib (meetHostFor), once per address.
 * The owner map is read once per run.
 */
function firefliesLobbyRecipientsFor() {
  let owners = null;
  return async (client) => {
    if (!sanitizeText(client?.ownerId)) return [];
    owners = owners || await salesOwnerEmailMap();
    return [(await firefliesRepEmailFor(client, owners)) || readFirefliesWebhookConfig().notifyEmail];
  };
}

/** The owner's live-join health alert; run from this loop and from the ingest tick, so a dead loop is seen. */
async function maybeAlertFirefliesLiveJoinHealth(clients = sales.getSalesClients()) {
  try {
    await maybeAlertFirefliesLiveJoin({
      clients,
      apiKeyPresent: Boolean(resolveFirefliesApiKey().apiKey),
      liveJoinEnabled: safeModeAllows('firefliesLiveJoin'),
      sendEmail: (message) => emailLib.sendEmail(message),
    });
  } catch (error) {
    console.warn(`[fireflies] live-join health alert failed: ${sanitizeText(error?.message) || error}`);
  }
}

/**
 * Fireflies' meeting.bot_joined webhook: one cheap read finds the meeting's room, and the sessions on that
 * room are marked as recording. Never throws (a body of `null` or a malformed replay included), so the
 * webhook still answers.
 */
async function noteFirefliesBotJoinedWebhook(payload = {}) {
  if (!payload || typeof payload !== 'object') return;
  let meetingId = '';
  try {
    if (!isFirefliesBotJoinedEvent(eventFromPayload(payload))) return;
    meetingId = meetingIdFromPayload(payload);
    const apiKey = resolveFirefliesApiKey().apiKey;
    if (!meetingId || !apiKey) return;
    const changed = await noteFirefliesBotJoined({
      meetingId,
      fetchPresence: (id) => fetchFirefliesTranscriptPresence(id, { apiKey }),
    });
    for (const session of changed) syncLiveJoinPlaceholders({ session });
    console.log(`[fireflies] bot joined id=${meetingId} sessions=${changed.map((session) => session.key).join(',') || '-'}`);
  } catch (error) {
    console.warn(`[fireflies] bot joined id=${meetingId || '-'} lookup failed: ${sanitizeText(error?.message) || error}`);
  }
}

function startSalesReminderLoop() {
  if (!SALES_EMAIL_AUTOSEND_ENABLED) return;
  if (salesReminderInterval) return;
  salesReminderInterval = setInterval(() => {
    sendDueSalesReminders().catch((error) => console.error('Sales reminder tick failed:', error));
    retryFailedCalendarSyncs().catch((error) => console.error('[calendar] sync retry tick failed', error));
  }, SALES_REMINDER_POLL_MS);
}

function startWorkshopDeskEmailLoop() {
  if (workshopDeskEmailInterval) return;
  workshopDeskEmailInterval = setInterval(() => {
    sendDueWorkshopDeskEmails().catch((error) => console.error('Workshop desk email tick failed:', error));
  }, SALES_REMINDER_POLL_MS);
}

function startFirefliesLiveJoinLoop() {
  if (firefliesJoinInterval) return;
  firefliesJoinInterval = setInterval(() => {
    sendDueFirefliesLiveJoins().catch((error) => console.error('[fireflies] live-join tick failed', error));
  }, SALES_REMINDER_POLL_MS);
}

let inboxBotInterval = null;
// One lock for the inbox: '' (free), 'tick' (the minute loop) or 'backfill' (the admin route).
// Neither starts while the other runs, so the same mail is never answered twice.
let inboxBotBusy = '';

/** Kill switch: the inbox bot loop runs unless INBOX_BOT_ENABLED is 0, false or off. */
function inboxBotLoopEnabled(value = process.env.INBOX_BOT_ENABLED) {
  return !['0', 'false', 'off'].includes(String(value ?? '').trim().toLowerCase());
}

/** A mail to the client bounced: one plain note to the card's rep (Damian when nobody owns the card). */
async function notifyRepOfInboxBounce(client, { address = '', summary = '' } = {}) {
  if (!emailLib.canSendEmail()) return;
  const to = sanitizeText(await accountKeyToEmail(sanitizeText(client?.ownerId))) || 'damian@asoldi.com';
  const name = sanitizeText(client?.businessName) || 'kunden';
  await emailLib.sendEmail({
    to,
    subject: `E-post kom ikke fram – ${name}`,
    text: `${summary || `E-post til ${address} kom ikke fram.`}\n\nKunden får ikke bekreftelser, påminnelser eller møtelenken før adressen er rettet på kortet for ${name}.`,
    bcc: false,
  });
}

const FOREIGN_NOTETAKER_STEPS = {
  Fireflies: 'Logg inn på app.fireflies.ai med den e-posten, gå til Settings → Auto-join og slå det av (eller koble fra kalenderen under Integrations).',
  Fathom: 'Logg inn på fathom.video med den e-posten, gå til Settings → Calendar og slå av at Fathom blir med i møter (eller koble fra kalenderen).',
};

/** A rep's own Fireflies/Fathom is still on their calendar: tell the Fireflies owner once a day. */
async function notifyOwnerOfForeignNotetaker({ tool = '', mailbox = '' } = {}) {
  if (!emailLib.canSendEmail()) return;
  const to = sanitizeText(process.env.FIREFLIES_ALERT_EMAIL) || 'damian@asoldi.com';
  await emailLib.sendEmail({
    to,
    subject: `${mailbox} har sin egen ${tool} i møtene`,
    text: [
      `${mailbox} har fortsatt sin egen ${tool} koblet til kalenderen. Den blir med i møtene ved siden av Fireflies fra hubben.`,
      'Da banker to notetakere på, selgeren slipper inn sin egen, og opptaket havner i en konto hubben ikke kan lese. Kortet får da «ingen opptak».',
      '',
      `Slik slås den av: ${FOREIGN_NOTETAKER_STEPS[tool] || 'slå av at den blir med i møter.'}`,
      'Hubben sender selv Fireflies inn i alle bookede møter.',
    ].join('\n'),
    bcc: false,
  });
}

/** The daily site health digest goes to the owner's alert address. Only the live mode of the digest switch calls it. */
// It throws while mail is not set up, so the loop keeps the digest and sends it on a later pass.
const notifyOwnerOfSeoHealth = createHealthDigestNotifier({
  canSend: () => emailLib.canSendEmail(),
  send: (mail) => emailLib.sendEmail(mail),
  to: () => sanitizeText(process.env.FIREFLIES_ALERT_EMAIL) || 'damian@asoldi.com',
  clean: sanitizeText,
});

function startInboxBotLoop() {
  if (inboxBotInterval) return;
  if (!inboxBotLoopEnabled()) {
    console.log('[inbox-bot] loop off (INBOX_BOT_ENABLED)');
    return;
  }
  inboxBotInterval = setInterval(() => {
    if (inboxBotBusy) return;
    inboxBotBusy = 'tick';
    // A bot move or void runs the same chain as a rep in the sales panel.
    tickInboxBot({ moveMeeting: moveSalesMeetingFromInbox, voidMeeting: voidSalesMeetingFromInbox, addMeetingGuests: addSalesMeetingGuestsFromInbox, notifyRep: notifyRepOfInboxBounce, notifyOwner: notifyOwnerOfForeignNotetaker })
      .catch((error) => console.error('[inbox-bot] tick failed', error))
      .finally(() => {
        inboxBotBusy = '';
      });
  }, SALES_REMINDER_POLL_MS);
}

app.get('/api/admin/users', adminAuth, async (_req, res) => {
  const users = await store.getAllUsers();
  res.json(users.map((u) => store.toPublicUser(u)));
});

// Faktura requests from the client checkout are stored in client portal profiles.
// Expose active requests so Admin can process them even before Luca is connected.
app.get('/api/admin/client-payment-requests', adminAuth, async (_req, res) => {
  const users = await store.getAllUsers();
  const userMap = new Map(users.map((entry) => [entry.id, entry]));
  const requests = clientPortal
    .listClientProfiles()
    .filter((profile) => sanitizeText(profile?.payment?.status) === 'invoice_requested')
    .map((profile) => {
      const user = userMap.get(profile.userId);
      const invoiceRequest = profile?.payment?.invoiceRequest && typeof profile.payment.invoiceRequest === 'object'
        ? profile.payment.invoiceRequest
        : {};
      return {
        userId: sanitizeText(profile.userId),
        email: sanitizeText(profile.email || user?.username).toLowerCase(),
        clientName: sanitizeText(profile.name),
        businessName: sanitizeText(invoiceRequest.businessName || profile.businessName),
        planName: sanitizeText(profile?.payment?.planName || profile?.websiteBuilder?.selectedPlanName),
        paymentStatus: sanitizeText(profile?.payment?.status),
        paymentMethod: sanitizeText(profile?.payment?.method),
        requestedAt: sanitizeText(invoiceRequest.requestedAt || profile?.payment?.updatedAt),
        updatedAt: sanitizeText(profile?.payment?.updatedAt),
        invoiceRequest: {
          orgNumber: sanitizeText(invoiceRequest.orgNumber),
          businessName: sanitizeText(invoiceRequest.businessName || profile.businessName),
          invoiceEmail: sanitizeText(invoiceRequest.invoiceEmail || profile.email).toLowerCase(),
          requestedAt: sanitizeText(invoiceRequest.requestedAt || profile?.payment?.updatedAt),
        },
      };
    })
    .sort((a, b) => new Date(b.requestedAt || 0).getTime() - new Date(a.requestedAt || 0).getTime());
  res.json({ requests });
});

app.post('/api/admin/client-payment-requests/:userId/mark-handled', adminAuth, async (req, res) => {
  const userId = sanitizeText(req.params.userId);
  if (!userId) {
    return res.status(400).json({ message: 'Missing userId.' });
  }
  const profile = clientPortal.getClientProfileByUserId(userId);
  if (!profile) {
    return res.status(404).json({ message: 'Client profile not found.' });
  }
  const currentStatus = sanitizeText(profile?.payment?.status);
  if (currentStatus !== 'invoice_requested') {
    return res.status(400).json({ message: 'No pending faktura request for this client.' });
  }
  const updated = clientPortal.setClientPayment(userId, {
    status: 'processing',
    method: 'faktura',
  });
  return res.json({
    ok: true,
    userId,
    paymentStatus: sanitizeText(updated?.payment?.status) || 'processing',
  });
});

const PHONE_REQUIRED_MESSAGE = 'Sales reps must have a phone number — it is printed in every offer and confirmation e-mail they send.';

/** A phone that was sent but does not normalize to anything usable (e.g. "abc" or 3 digits). */
function phoneIsInvalid(phone) {
  return phone !== undefined && String(phone).trim() !== '' && !store.normalizePhone(phone);
}

app.post('/api/admin/users', adminAuth, async (req, res) => {
  const { username, password, role, name, fromEmail, phone } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ message: 'Username and password required' });
  }
  if (fromEmail && !normalizeAsoldiFromEmail(fromEmail)) {
    return res.status(400).json({ message: 'Send-from must be an @asoldi.com address, for example alexander@asoldi.com.' });
  }
  if (phoneIsInvalid(phone)) {
    return res.status(400).json({ message: 'Phone number must be a valid number, for example +47 400 00 000.' });
  }
  if (role === 'sales' && !store.normalizePhone(phone)) {
    return res.status(400).json({ message: PHONE_REQUIRED_MESSAGE });
  }
  const result = await store.createUser(username, password, role || 'none', {
    name,
    fromEmail: normalizeAsoldiFromEmail(fromEmail),
    phone,
  });
  if (!result.ok) {
    return res.status(400).json({ message: result.error });
  }
  res.status(201).json(result.user);
});

app.put('/api/admin/users/:id', adminAuth, async (req, res) => {
  const { id } = req.params;
  const { username, password, role, employeeProduct, name, fromEmail, phone } = req.body || {};
  const existing = await store.getUserById(id);
  if (!existing) return res.status(404).json({ message: 'User not found' });
  if (phoneIsInvalid(phone)) {
    return res.status(400).json({ message: 'Phone number must be a valid number, for example +47 400 00 000.' });
  }
  // Sales reps are required to have a number: block clearing it, and block the role change without one.
  const nextPhone = phone === undefined ? store.normalizePhone(existing.phone) : store.normalizePhone(phone);
  const nextRole = role !== undefined ? role : existing.role;
  if (nextRole === 'sales' && !nextPhone) {
    return res.status(400).json({ message: PHONE_REQUIRED_MESSAGE });
  }
  if (username !== undefined) {
    const result = await store.updateUserUsername(id, username);
    if (!result.ok) return res.status(400).json({ message: result.error });
  }
  if (name !== undefined || fromEmail !== undefined || phone !== undefined) {
    if (fromEmail && !normalizeAsoldiFromEmail(fromEmail)) {
      return res.status(400).json({ message: 'Send-from must be an @asoldi.com address, for example alexander@asoldi.com.' });
    }
    const result = await store.updateUserProfile(id, {
      name,
      fromEmail: fromEmail === undefined ? undefined : normalizeAsoldiFromEmail(fromEmail),
      phone,
    });
    if (!result.ok) return res.status(400).json({ message: result.error });
  }
  if (password !== undefined && password !== '') {
    const result = await store.updateUserPassword(id, password);
    if (!result.ok) return res.status(400).json({ message: result.error });
  }
  if (role !== undefined && ['employee', 'client', 'sales', 'developer', 'none'].includes(role)) {
    const result = await store.updateUserRole(id, role);
    if (!result.ok) return res.status(400).json({ message: result.error });
  }
  if (employeeProduct !== undefined && ['asoldi', 'ssu'].includes(employeeProduct)) {
    const result = await store.updateUserEmployeeProduct(id, employeeProduct);
    if (!result.ok) return res.status(400).json({ message: result.error });
  }
  const user = await store.getUserById(id);
  res.json({ ok: true, user: user ? store.toPublicUser(user) : undefined });
});

app.delete('/api/admin/users/:id', adminAuth, async (req, res) => {
  const result = await store.deleteUser(req.params.id);
  if (!result.ok) return res.status(404).json({ message: result.error });
  res.json({ ok: true });
});

// Admin's own sender profile (printed as {{signerName}} / {{signerEmail}} / {{signerPhone}} when admin sends).
app.get('/api/admin/me/sender', adminAuth, async (_req, res) => {
  res.json({ sender: await store.getAdminSender() });
});

app.put('/api/admin/me/sender', adminAuth, async (req, res) => {
  const { name, fromEmail, phone } = req.body || {};
  if (fromEmail && !normalizeAsoldiFromEmail(fromEmail)) {
    return res.status(400).json({ message: 'Send-from must be an @asoldi.com address.' });
  }
  if (phoneIsInvalid(phone)) {
    return res.status(400).json({ message: 'Phone number must be a valid number, for example +47 400 00 000.' });
  }
  if (phone !== undefined && !store.normalizePhone(phone)) {
    return res.status(400).json({ message: 'Admin must have a phone number — it is printed in offers and confirmations you send.' });
  }
  const sender = await store.updateAdminSender({
    name,
    fromEmail: fromEmail === undefined ? undefined : normalizeAsoldiFromEmail(fromEmail),
    phone,
  });
  res.json({ ok: true, sender });
});

// --- Media library (asoldi.com). Files live in <data dir>/media, served at /media/<name>.
const HUB_MEDIA_DIR = hubMediaDir();
const PUBLIC_MEDIA_DIR = join(publicPath, 'media');
const hubMediaUpload = multer({
  storage: multer.diskStorage({
    destination: (req, _file, cb) => {
      const folder = sanitizeMediaFolder(req.query.folder || req.body?.folder || '');
      const dir = folder ? join(HUB_MEDIA_DIR, folder) : HUB_MEDIA_DIR;
      try {
        mkdirSync(dir, { recursive: true });
        cb(null, dir);
      } catch (error) {
        cb(error);
      }
    },
    filename: (req, file, cb) => {
      const safe = sanitizeMediaFileName(file.originalname);
      if (!isAllowedMediaName(safe)) {
        return cb(new Error(`File type not allowed: ${file.originalname}`));
      }
      const folder = sanitizeMediaFolder(req.query.folder || req.body?.folder || '');
      const dir = folder ? join(HUB_MEDIA_DIR, folder) : HUB_MEDIA_DIR;
      const override = String(req.query.override || '') === '1';
      cb(null, pickUploadTarget(dir, safe, { override }));
    },
  }),
  limits: { fileSize: readMediaMaxBytes(), files: 20 },
  // Browsers send raw UTF-8 in `filename=`; busboy's default is latin1, which turns "Ø" into "Ã˜".
  defParamCharset: 'utf8',
  fileFilter: (_req, file, cb) => {
    if (!isAllowedMediaName(sanitizeMediaFileName(file.originalname))) {
      return cb(new Error(`File type not allowed: ${file.originalname}`));
    }
    cb(null, true);
  },
});

function hubMediaListOptions() {
  return { publicMediaDir: PUBLIC_MEDIA_DIR };
}

app.get('/api/admin/media', adminAuth, (_req, res) => {
  res.json({
    items: listHubMedia(hubMediaListOptions()),
    maxBytes: readMediaMaxBytes(),
    dir: HUB_MEDIA_DIR,
  });
});

app.post('/api/admin/media', adminAuth, (req, res) => {
  hubMediaUpload.array('files', 20)(req, res, (error) => {
    if (error) {
      const tooBig = error && error.code === 'LIMIT_FILE_SIZE';
      return res.status(tooBig ? 413 : 400).json({
        message: tooBig
          ? `File is larger than ${Math.round(readMediaMaxBytes() / 1024 / 1024)} MB (HUB_MEDIA_MAX_MB).`
          : error.message || 'Upload failed',
      });
    }
    const files = Array.isArray(req.files) ? req.files : [];
    if (!files.length) return res.status(400).json({ message: 'No files uploaded' });
    const folder = sanitizeMediaFolder(req.query.folder || req.body?.folder || '');
    const tags = req.body?.tags || '';
    const uploaded = [];
    for (const file of files) {
      const name = folder ? `${folder}/${file.filename}` : file.filename;
      registerHubMediaUpload({ name, uploadedBy: req.admin?.username || 'admin', alt: req.body?.alt || '', tags: String(tags).split(',') });
      const item = getHubMediaItem(name, hubMediaListOptions());
      if (item) uploaded.push(item);
    }
    res.status(201).json({ items: uploaded });
  });
});

app.patch('/api/admin/media/*', adminAuth, (req, res) => {
  const name = decodeURIComponent(String(req.params[0] || ''));
  if (!resolveMediaPath(HUB_MEDIA_DIR, name)) return res.status(400).json({ message: 'Invalid name' });
  const current = getHubMediaItem(name, hubMediaListOptions());
  if (!current) return res.status(404).json({ message: 'Not found' });
  const { alt, tags, rename } = req.body || {};
  let finalName = name;
  if (rename && String(rename).trim() && String(rename).trim() !== current.name.split('/').pop()) {
    if (current.source === 'git') {
      return res.status(409).json({ message: 'This file only exists in Git. Upload it here first, then rename.' });
    }
    const result = renameHubMedia(name, String(rename).trim());
    if (!result.ok) {
      const messages = {
        exists: 'A file with that name already exists.',
        'bad-name': 'Invalid file name (keep the same extension).',
        'not-found': 'File not found on disk.',
      };
      return res.status(400).json({ message: messages[result.reason] || 'Rename failed' });
    }
    finalName = result.name;
  }
  if (alt !== undefined || tags !== undefined) updateHubMediaMeta(finalName, { alt, tags });
  res.json({ item: getHubMediaItem(finalName, hubMediaListOptions()) });
});

app.delete('/api/admin/media/*', adminAuth, (req, res) => {
  const name = decodeURIComponent(String(req.params[0] || ''));
  const result = deleteHubMedia(name);
  if (!result.ok) {
    if (result.reason === 'git-only') {
      return res.status(409).json({
        message: 'This file is only tracked in Git (public/media). Remove it from the repository to delete it.',
      });
    }
    return res.status(400).json({ message: 'Could not delete file' });
  }
  res.json({ ok: true });
});

app.post('/api/admin/change-password', adminAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (typeof currentPassword !== 'string' || typeof newPassword !== 'string' || !currentPassword || !newPassword) {
    return res.status(400).json({ message: 'Current and new password required' });
  }
  // A wrong current password counts toward the same login limits as an admin sign-in.
  const attempt = beginLogin(loginLimiter, req, res, `admin:${sanitizeText(req.admin?.username)}`);
  if (!attempt) return;
  const valid = await store.verifyAdmin(req.admin.username, currentPassword);
  if (!valid) {
    attempt.fail();
    return res.status(401).json({ message: 'Current password is wrong' });
  }
  attempt.succeed();
  const admin = await store.getAdmin();
  if (!admin) return res.status(500).json({ message: 'Admin not found' });
  // Logs the admin out on every device (data/store.js); this browser gets a fresh token.
  await store.setAdminCredentials(admin.username, newPassword);
  res.json({ ok: true, token: signToken({ role: 'admin', username: admin.username, at: Date.now() }) });
});

// The Maker sends this token as x-sales-callback-token on status callbacks and preview pushes.
app.get('/api/admin/system/maker-callback-token', adminAuth, (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ token: getMakerCallbackToken() });
});

/**
 * Re-checks the signed-in admin's password before a sensitive action (secret rotation, the
 * trusted proxy hops of the login limits). Wrong
 * passwords count toward the normal login limit for that admin; the right one clears the
 * admin's failures, like a sign-in. Only the hub admin (admin.json) may confirm: any other admin
 * token gets 403 without a password check. On false the response is sent.
 */
const confirmAdminPassword = createPasswordConfirmer({
  limiter: loginLimiter,
  accountFor: (req) => `admin:${sanitizeText(req.admin?.username)}`,
  verifyPassword: (req, password) => store.verifyAdmin(sanitizeText(req.admin?.username), password),
  canConfirm: async (req) => isHubAdminPayload(req.admin, await store.getAdmin()),
});

// Security status, Fireflies webhook secret (disk), token revocation, client "log out everywhere",
// and rotation of the token signing secret and the Maker callback token.
registerSecurityAdminRoutes(app, {
  adminAuth,
  clientAuth,
  signToken,
  adminSecret: ADMIN_SECRET_SOURCE,
  adminSecretHolder: ADMIN_SECRET_HOLDER,
  makerCallbackTokenHolder: MAKER_CALLBACK_TOKEN_HOLDER,
  confirmAdminPassword,
  loginLimiter,
});

// Maker hosts: per-host tokens (Superadmin → System safety) and the host heartbeat.
registerMakerHostRoutes(app, { adminAuth, makerAuth, getDataDir: getPersistentDataDir });

app.get('/api/admin/employees/overview', adminAuth, async (_req, res) => {
  const users = await store.getAllUsers();
  employees.ensureWorkersForUsers(users);
  const workers = employees.getWorkers();
  const wpStatus = await employeeWordPress.testWordPressConnection().catch(() => false);
  const lucaStatus = await employeeLuca.testLucaConnection().catch(() => ({ connected: false, error: 'Unavailable' }));
  const myphonerStatus = await employeeMyPhoner.testMyPhonerConnection().catch(() => ({ connected: false, error: 'Unavailable' }));
  res.json({
    success: true,
    stats: employees.getDashboardStats(),
    workers,
    workersNeedingAttention: employees.getWorkersNeedingAttention(),
    topPerformers: employees.getTopPerformers(),
    syncState: employees.getSyncState(),
    integrations: {
      wordpress: { connected: !!wpStatus },
      luca: lucaStatus,
      myphoner: myphonerStatus,
    },
  });
});

app.get('/api/admin/employees/workers', adminAuth, async (_req, res) => {
  const users = await store.getAllUsers();
  employees.ensureWorkersForUsers(users);
  res.json({ success: true, workers: employees.getWorkers() });
});

app.post('/api/admin/employees/workers', adminAuth, (req, res) => {
  const { name, email, role, status, startDate, hourlyRate, commissionPerMeeting } = req.body || {};
  if (!name || !email) {
    return res.status(400).json({ success: false, message: 'Name and email are required' });
  }
  const existing = employees.getWorkerByEmail(email);
  if (existing) {
    return res.status(400).json({ success: false, message: 'Worker already exists' });
  }
  const worker = employees.createWorker({
    name,
    email,
    role: role || 'caller',
    status: status || 'active',
    startDate: startDate || new Date().toISOString().slice(0, 10),
    paymentInfo: {
      hourlyRate: Number(hourlyRate || 0),
      commissionPerMeeting: Number(commissionPerMeeting || 0),
    },
  });
  res.status(201).json({ success: true, worker });
});

app.get('/api/admin/employees/workers/:id', adminAuth, (req, res) => {
  const worker = employees.getWorkerById(req.params.id);
  if (!worker) return res.status(404).json({ success: false, message: 'Worker not found' });
  res.json({ success: true, worker });
});

app.put('/api/admin/employees/workers/:id', adminAuth, (req, res) => {
  const worker = employees.updateWorker(req.params.id, req.body || {});
  if (!worker) return res.status(404).json({ success: false, message: 'Worker not found' });
  res.json({ success: true, worker });
});

app.delete('/api/admin/employees/workers/:id', adminAuth, (req, res) => {
  const ok = employees.deleteWorker(req.params.id);
  if (!ok) return res.status(404).json({ success: false, message: 'Worker not found' });
  res.json({ success: true });
});

app.patch('/api/admin/employees/workers/:id/checklist', adminAuth, (req, res) => {
  const { key, value } = req.body || {};
  const worker = employees.updateChecklistItem(req.params.id, key, value);
  if (!worker) return res.status(400).json({ success: false, message: 'Checklist update failed' });
  res.json({ success: true, worker });
});

app.post('/api/admin/employees/workers/:id/notes', adminAuth, (req, res) => {
  const { content } = req.body || {};
  if (!content || !String(content).trim()) {
    return res.status(400).json({ success: false, message: 'Note content required' });
  }
  const worker = employees.addNote(req.params.id, String(content).trim(), req.admin?.username || 'admin');
  if (!worker) return res.status(404).json({ success: false, message: 'Worker not found' });
  res.json({ success: true, worker, note: worker.notes[worker.notes.length - 1] });
});

app.patch('/api/admin/employees/workers/:id/payment', adminAuth, (req, res) => {
  const worker = employees.updatePaymentInfo(req.params.id, req.body || {});
  if (!worker) return res.status(404).json({ success: false, message: 'Worker not found' });
  res.json({ success: true, worker });
});

app.get('/api/admin/employees/payments', adminAuth, (_req, res) => {
  const workers = employees.getWorkers();
  res.json({
    success: true,
    workers,
    stats: employees.getDashboardStats(),
    totalOwed: workers.reduce((sum, worker) => sum + Number(worker.paymentInfo?.totalOwed || 0), 0),
  });
});

app.get('/api/admin/employees/reports', adminAuth, (_req, res) => {
  const workers = employees.getWorkers();
  const activeWorkers = workers.filter((worker) => worker.status === 'active');
  const averages = {
    calls: activeWorkers.length ? Math.round(activeWorkers.reduce((sum, worker) => sum + Number(worker.myphonerStats?.totalCalls || 0), 0) / activeWorkers.length) : 0,
    meetings: activeWorkers.length ? Math.round(activeWorkers.reduce((sum, worker) => sum + Number(worker.myphonerStats?.meetingsBooked || 0), 0) / activeWorkers.length) : 0,
    hours: activeWorkers.length ? Number((activeWorkers.reduce((sum, worker) => sum + Number(worker.myphonerStats?.hoursCalled || 0), 0) / activeWorkers.length).toFixed(1)) : 0,
    conversion: activeWorkers.length ? Number((activeWorkers.reduce((sum, worker) => sum + Number(worker.myphonerStats?.conversionRate || 0), 0) / activeWorkers.length).toFixed(1)) : 0,
  };
  res.json({
    success: true,
    stats: employees.getDashboardStats(),
    workers,
    topPerformers: employees.getTopPerformers(3),
    averages,
  });
});

app.get('/api/admin/employees/income', adminAuth, async (_req, res) => {
  const connection = await employeeLuca.testLucaConnection();
  if (!connection.connected) {
    return res.json({ success: false, connected: false, error: connection.error || 'Luca not connected', invoices: [], summary: null });
  }
  const result = await employeeLuca.getIncomeSummary();
  if (!result.success) {
    return res.status(500).json({ success: false, connected: true, error: result.error || 'Failed to fetch income' });
  }
  employees.markSync('luca', { invoices: result.invoices?.length || 0 });
  res.json({ success: true, connected: true, invoices: result.invoices, summary: result.summary });
});

app.get('/api/admin/employees/clients', adminAuth, async (_req, res) => {
  const result = await employeeLuca.getCustomersWithRevenue();
  if (!result.success) {
    return res.status(500).json({ success: false, error: result.error || 'Failed to fetch clients', customers: [] });
  }
  res.json({ success: true, customers: result.customers });
});

app.post('/api/admin/employees/sync/wordpress', adminAuth, async (_req, res) => {
  const result = await employeeWordPress.syncWordPressEmployees();
  if (!result.success) {
    return res.status(500).json({ success: false, error: result.error || 'Failed to sync WordPress employees' });
  }
  let added = 0;
  let updated = 0;
  for (const employee of result.employees) {
    const existing = employees.getWorkerByEmail(employee.email);
    employees.upsertWorkerByEmail(employee);
    if (existing) updated += 1;
    else added += 1;
  }
  employees.markSync('wordpress', { total: result.employees.length, added, updated });
  res.json({ success: true, total: result.employees.length, added, updated, workers: employees.getWorkers() });
});

app.post('/api/admin/employees/sync/myphoner', adminAuth, async (req, res) => {
  const interval = String(req.query.interval || 'month');
  const workers = employees.getWorkers();
  const result = await employeeMyPhoner.syncStatsForWorkers(workers, interval);
  if (!result.success) {
    return res.status(500).json({ success: false, error: result.error || 'Failed to sync MyPhoner stats' });
  }
  const syncedWorkers = result.results.map((entry) => employees.updateMyphonerStats(entry.workerId, entry.stats)).filter(Boolean);
  employees.markSync('myphoner', { interval, synced: syncedWorkers.length });
  res.json({ success: true, interval, synced: syncedWorkers.length, workers: employees.getWorkers(), results: result.results });
});

app.post('/api/admin/integrations/myphoner/reconcile', adminAuth, async (_req, res) => {
  try {
    const result = await reconcileMyphonerWebhooks();
    if (!result?.ok && result?.skipped) {
      return res.status(400).json({ ok: false, message: `Reconcile skipped: ${result.skipped}` });
    }
    return res.json({ ok: true, result });
  } catch (error) {
    return res.status(httpStatusFromError(error, 500)).json({
      ok: false,
      message: sanitizeText(error?.message) || 'Failed to reconcile Myphoner webhooks.',
    });
  }
});

async function backfillMyphonerWinnersFromLists({
  listIds = [],
  dryRun = true,
  missingOnly = true,
} = {}) {
  if (!myphonerApi.isMyPhonerConfigured()) {
    return { ok: false, skipped: 'myphoner-not-configured' };
  }
  const ids = [...new Set((Array.isArray(listIds) ? listIds : []).map((id) => sanitizeText(id)).filter(Boolean))];
  const summary = {
    ok: true,
    dryRun: Boolean(dryRun),
    missingOnly: Boolean(missingOnly),
    scanned: 0,
    winners: 0,
    alreadyInSales: 0,
    missing: 0,
    created: 0,
    updated: 0,
    failed: 0,
    lists: [],
  };

  for (const listId of ids) {
    const listRow = {
      listId,
      listName: '',
      scanned: 0,
      winners: 0,
      alreadyInSales: 0,
      missing: 0,
      created: 0,
      updated: 0,
      failed: 0,
      missingLeads: [],
      errors: [],
    };
    const listInfo = await myphonerApi.getMyPhonerList(listId);
    const listPayload = listInfo?.data?.list && typeof listInfo.data.list === 'object'
      ? listInfo.data.list
      : (listInfo?.data && typeof listInfo.data === 'object' ? listInfo.data : {});
    listRow.listName = sanitizeText(listPayload.name || listPayload.title || listPayload.list_name);
    const listedResponse = await myphonerApi.listAllMyPhonerLeadsInList(
      listId,
      { per_page: 100, order: 'last_updated_first' },
      { maxPages: 80, pageDelayMs: 0 }
    );
    if (!listedResponse.success) {
      listRow.errors.push(sanitizeText(listedResponse.error) || 'list-fetch-failed');
      summary.lists.push(listRow);
      continue;
    }
    const listed = Array.isArray(listedResponse.data) ? listedResponse.data : [];
    listRow.scanned = listed.length;
    summary.scanned += listed.length;

    for (const lead of listed) {
      if (!myphonerSsuWins.isWinnerLead(lead)) continue;
      const leadId = myphonerSsuWins.getLeadId(lead);
      if (!leadId) continue;
      listRow.winners += 1;
      summary.winners += 1;
      const existing = sales.getSalesClientByMyphonerLeadId(leadId);
      if (existing) {
        listRow.alreadyInSales += 1;
        summary.alreadyInSales += 1;
        if (missingOnly) continue;
      } else {
        listRow.missing += 1;
        summary.missing += 1;
        if (listRow.missingLeads.length < 80) {
          listRow.missingLeads.push({
            leadId,
            businessName: extractMyphonerLeadBusinessName(lead, getLeadDataMap(lead)),
          });
        }
      }
      if (dryRun) continue;
      try {
        const result = await processMyphonerWinnerFromResource(`/api/v2/leads/${leadId}`);
        if (result?.created) {
          listRow.created += 1;
          summary.created += 1;
        } else {
          listRow.updated += 1;
          summary.updated += 1;
        }
      } catch (error) {
        listRow.failed += 1;
        summary.failed += 1;
        listRow.errors.push(`${leadId}:${sanitizeText(error?.message) || 'upsert-failed'}`);
      }
    }
    summary.lists.push(listRow);
  }
  return summary;
}

const myphonerWinnerBackfillJobs = new Map();

app.post('/api/admin/integrations/myphoner/backfill-winners', adminAuth, async (req, res) => {
  const listIds = Array.isArray(req.body?.listIds)
    ? req.body.listIds
    : String(req.body?.listIds || '')
      .split(',')
      .map((id) => sanitizeText(id))
      .filter(Boolean);
  const dryRun = parseBoolean(req.body?.dryRun, true);
  const missingOnly = parseBoolean(req.body?.missingOnly, true);
  const jobId = randomBytes(8).toString('hex');
  myphonerWinnerBackfillJobs.set(jobId, {
    status: 'running',
    startedAt: nowIso(),
    dryRun,
    listIds,
  });
  setImmediate(() => {
    backfillMyphonerWinnersFromLists({ listIds, dryRun, missingOnly })
      .then((result) => {
        myphonerWinnerBackfillJobs.set(jobId, {
          status: result?.skipped ? 'skipped' : 'done',
          startedAt: myphonerWinnerBackfillJobs.get(jobId)?.startedAt,
          finishedAt: nowIso(),
          result,
        });
      })
      .catch((error) => {
        myphonerWinnerBackfillJobs.set(jobId, {
          status: 'failed',
          startedAt: myphonerWinnerBackfillJobs.get(jobId)?.startedAt,
          finishedAt: nowIso(),
          error: sanitizeText(error?.message) || 'Failed to backfill Myphoner winners into Sales.',
        });
      });
  });
  return res.json({ ok: true, jobId, status: 'running', dryRun, listIds });
});

app.get('/api/admin/integrations/myphoner/backfill-winners/:jobId', adminAuth, (req, res) => {
  const job = myphonerWinnerBackfillJobs.get(sanitizeText(req.params.jobId));
  if (!job) return res.status(404).json({ ok: false, message: 'Backfill job not found.' });
  return res.json({ ok: true, jobId: sanitizeText(req.params.jobId), ...job });
});

app.post('/api/admin/integrations/myphoner/ssu-wins-backfill', adminAuth, async (req, res) => {
  try {
    const force = parseBoolean(req.body?.force, true);
    const result = await myphonerSsuWins.backfillSsuWinnersToWinsList({ force });
    if (!result?.ok && result?.error) {
      return res.status(502).json({ ok: false, message: result.error, result });
    }
    return res.json({ ok: true, result });
  } catch (error) {
    return res.status(httpStatusFromError(error, 500)).json({
      ok: false,
      message: sanitizeText(error?.message) || 'Failed to backfill SSU winners into SSU wins.',
    });
  }
});

app.post('/api/admin/integrations/myphoner/attach-recording', adminAuth, (req, res) => {
  const clientId = sanitizeText(req.body?.clientId);
  const leadId = sanitizeText(req.body?.leadId);
  const inputUrl = sanitizeText(req.body?.recordingUrl || req.body?.url);
  if (!clientId && !leadId) {
    return res.status(400).json({ ok: false, message: 'clientId or leadId is required.' });
  }
  if (!inputUrl) {
    return res.status(400).json({ ok: false, message: 'recordingUrl is required.' });
  }
  const baseUrl = normalizeHttpBaseUrl(process.env.APP_URL || `${req.protocol}://${req.get('host')}`);
  const recordingUrl = inputUrl.startsWith('/') ? `${baseUrl}${inputUrl}` : inputUrl;
  if (!/^https?:\/\//i.test(recordingUrl)) {
    return res.status(400).json({ ok: false, message: 'recordingUrl must be an absolute http(s) URL or root-relative path.' });
  }

  const existing = clientId
    ? sales.getSalesClientById(clientId)
    : sales.getSalesClientByMyphonerLeadId(leadId);
  if (!existing) {
    return res.status(404).json({ ok: false, message: 'Sales client not found for provided clientId/leadId.' });
  }

  const callDurationSeconds = Number(req.body?.callDurationSeconds);
  const updated = sales.updateSalesClient(existing.id, {
    myphoner: {
      latestRecordingUrl: recordingUrl,
      latestCallId: sanitizeText(req.body?.callId || existing?.myphoner?.latestCallId),
      latestCallStartedAt: sanitizeText(req.body?.callStartedAt || existing?.myphoner?.latestCallStartedAt),
      latestCallUserEmail: sanitizeText(req.body?.callUserEmail || existing?.myphoner?.latestCallUserEmail),
      latestCallDestinationNumber: sanitizeText(
        req.body?.callDestinationNumber || req.body?.destinationNumber || existing?.myphoner?.latestCallDestinationNumber
      ),
      latestCallDurationSeconds: Number.isFinite(callDurationSeconds)
        ? callDurationSeconds
        : Number(existing?.myphoner?.latestCallDurationSeconds || 0),
      latestRecordingSyncReason: 'manual-recording-attach',
      lastRecordingWebhookAt: nowIso(),
      latestEventAt: nowIso(),
    },
  });
  if (!updated) {
    return res.status(404).json({ ok: false, message: 'Sales client not found.' });
  }
  return res.json({ ok: true, client: updated });
});

app.post('/api/admin/sales/sync-local-recordings', adminAuth, async (req, res) => {
  try {
    const baseUrl = normalizeHttpBaseUrl(process.env.APP_URL || `${req.protocol}://${req.get('host')}`);
    if (!baseUrl) {
      return res.status(400).json({ ok: false, message: 'APP_URL (or request host) must be a valid http(s) URL.' });
    }
    const dryRun = Boolean(req.body?.dryRun);
    const fillMissingOnly = parseBoolean(req.body?.fillMissingOnly, false);
    const result = await syncLocalMyphonerRecordings({
      baseUrl,
      persist: !dryRun,
      fillMissingOnly,
    });
    return res.json({
      ok: true,
      dryRun,
      fillMissingOnly,
      ...result,
    });
  } catch (error) {
    return res.status(httpStatusFromError(error, 500)).json({
      ok: false,
      message: sanitizeText(error?.message) || 'Failed syncing local recordings.',
    });
  }
});

app.post('/api/admin/integrations/myphoner/retry-recordings', adminAuth, async (req, res) => {
  try {
    const enqueueMissing = parseBoolean(req.body?.enqueueMissing, true);
    const summary = {
      ok: true,
      enqueued: 0,
      skippedHasRecording: 0,
      skippedNoCallId: 0,
      skippedTestClient: 0,
      attachedFromCache: 0,
      pendingRetry: null,
    };
    if (enqueueMissing) {
      for (const client of sales.getSalesClients()) {
        if (myphonerSyncSkipReason(client)) {
          summary.skippedTestClient += 1;
          continue;
        }
        if (sanitizeText(client?.myphoner?.latestRecordingUrl)) {
          summary.skippedHasRecording += 1;
          continue;
        }
        const cachedAttach = await attachCachedOrPendingRecordingToClient(client, {
          syncReason: 'admin-retry-cache-attached',
        });
        if (cachedAttach.attached) {
          summary.attachedFromCache += 1;
          continue;
        }
        const callId = sanitizeText(client?.myphoner?.latestCallId || cachedAttach.callId);
        if (!callId) {
          summary.skippedNoCallId += 1;
          continue;
        }
        myphonerIntegration.enqueuePendingRecording(
          {
            callId,
            leadId: sanitizeText(client?.myphoner?.leadId),
            destinationNumber: sanitizeText(client?.contactPhone || client?.myphoner?.latestCallDestinationNumber),
            reason: 'admin-retry-enqueued',
          },
          { delayMs: 1_000, resetAttempts: true }
        );
        summary.enqueued += 1;
      }
    }
    summary.pendingRetry = await processPendingMyphonerRecordings({
      limit: Math.max(MYPHONER_RECORDING_PENDING_BATCH, Number(req.body?.limit) || 50),
    });
    return res.json(summary);
  } catch (error) {
    return res.status(httpStatusFromError(error, 500)).json({
      ok: false,
      message: sanitizeText(error?.message) || 'Failed retrying Myphoner recordings.',
    });
  }
});

app.post('/api/integrations/myphoner/webhook/winner', async (req, res) => {
  return handleMyphonerWebhookEvent(req, res, 'winner');
});

app.post('/api/integrations/myphoner/webhook/recording', async (req, res) => {
  return handleMyphonerWebhookEvent(req, res, 'recording');
});

app.post('/api/admin/employees/sync/luca', adminAuth, async (_req, res) => {
  const connection = await employeeLuca.testLucaConnection();
  if (!connection.connected) {
    return res.status(500).json({ success: false, error: connection.error || 'Luca not connected' });
  }
  const income = await employeeLuca.getIncomeSummary();
  const customers = await employeeLuca.getCustomersWithRevenue();
  employees.markSync('luca', {
    invoices: income.invoices?.length || 0,
    customers: customers.customers?.length || 0,
  });
  res.json({
    success: income.success && customers.success,
    income: income.success ? { invoices: income.invoices, summary: income.summary } : null,
    customers: customers.success ? customers.customers : [],
    error: income.error || customers.error || '',
  });
});

app.post('/api/auth/login', async (req, res) => {
  const { username, password } = req.body || {};
  // Text only: anything else would make the password check throw and leave the request unanswered.
  if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
    return res.status(400).json({ message: 'Username and password required' });
  }
  const attempt = beginLogin(loginLimiter, req, res, `staff:${username}`);
  if (!attempt) return;
  const result = await store.verifyStaff(username, password);
  if (!result.ok) {
    attempt.fail();
    return res.status(401).json({ message: 'Invalid username or password' });
  }
  attempt.succeed();
  const token = signToken({ role: result.user.role, userId: result.user.id, username: result.user.username, at: Date.now() });
  res.json({
    token,
    user: {
      id: result.user.id,
      username: result.user.username,
      role: result.user.role,
      employeeProduct: result.user.employeeProduct,
    },
  });
});

app.get('/api/client/auth/google/status', (req, res) => {
  res.json(getClientGoogleStatus(req));
});

// Which social login providers are actually configured + implemented (drives the UI buttons).
// Facebook stays false until a real Facebook OAuth flow is implemented (no dummy in production).
app.get('/api/client/auth/providers', (req, res) => {
  res.json({
    google: isClientGoogleConfigured(),
    facebook: false,
  });
});

app.get('/api/client/auth/google', (req, res) => {
  try {
    if (!isClientGoogleConfigured()) {
      return res.status(503).json({ message: 'Google login er ikke konfigurert enda.' });
    }
    const redirectUri = resolveClientGoogleRedirectUri(req);
    const state = buildClientGoogleOAuthState();
    const authUrl = createClientGoogleAuthUrl(state, redirectUri);
    return res.redirect(authUrl);
  } catch (error) {
    return res.status(500).json({ message: error.message || 'Failed to start Google login.' });
  }
});

app.get('/api/client/auth/google/callback', async (req, res) => {
  const code = sanitizeText(req.query.code);
  const state = sanitizeText(req.query.state);
  const oauthError = sanitizeText(req.query.error);

  if (oauthError) {
    return sendClientOAuthErrorPage(res, oauthError === 'access_denied'
      ? 'Du avbrøt Google-innloggingen.'
      : `Google returnerte feil: ${oauthError}`);
  }
  if (!consumeClientGoogleOAuthState(state)) {
    return sendClientOAuthErrorPage(res, 'Ugyldig eller utløpt OAuth-tilstand. Prøv igjen.');
  }
  if (!code) {
    return sendClientOAuthErrorPage(res, 'Mangler autorisasjonskode fra Google.');
  }

  try {
    const redirectUri = resolveClientGoogleRedirectUri(req);
    const googleProfile = await exchangeClientGoogleCode(code, redirectUri);
    const session = await finalizeClientGoogleSignIn(googleProfile);
    return sendClientOAuthSuccessPage(res, session);
  } catch (error) {
    return sendClientOAuthErrorPage(res, error.message || 'Google-innlogging feilet.');
  }
});

app.post('/api/client/auth/email-status', async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  if (!isValidEmail(email)) {
    return res.status(400).json({ message: 'Skriv inn en gyldig e-postadresse.' });
  }
  const user = await store.getUserByUsername(email);
  if (!user) {
    return res.json({
      exists: false,
      role: null,
      suggestedFlow: 'signup',
    });
  }
  if (user.role !== 'client') {
    return res.status(409).json({
      exists: true,
      role: user.role,
      message: 'Denne e-posten er registrert for en annen brukertype.',
    });
  }
  clientPortal.ensureClientProfileForUser(user);
  return res.json({
    exists: true,
    role: 'client',
    suggestedFlow: 'login',
  });
});

app.post('/api/client/auth/signup', async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const password = String(req.body?.password || '');
  if (!isValidEmail(email)) {
    return res.status(400).json({ message: 'Skriv inn en gyldig e-postadresse.' });
  }
  if (!passwordValid(password)) {
    return res.status(400).json({ message: 'Passord må være minst 8 tegn.' });
  }

  const existing = await store.getUserByUsername(email);
  if (existing) {
    if (existing.role === 'client') {
      return res.status(409).json({ message: 'Kontoen finnes allerede. Logg inn i stedet.' });
    }
    return res.status(409).json({ message: 'E-posten er allerede registrert for en annen brukertype.' });
  }

  const created = await store.createUser(email, password, 'client');
  if (!created.ok) {
    return res.status(400).json({ message: created.error || 'Kunne ikke opprette konto.' });
  }
  const user = await store.getUserById(created.user.id);
  const token = signToken({ role: 'client', userId: created.user.id, at: Date.now() });
  res.status(201).json({
    token,
    ...clientPortal.presentClientSession(user),
  });
});

app.post('/api/client/auth/social-signin', async (req, res) => {
  const provider = sanitizeText(req.body?.provider || '').toLowerCase();
  const email = normalizeEmail(req.body?.email);
  const name = sanitizeText(req.body?.name);
  if (!['google', 'facebook'].includes(provider)) {
    return res.status(400).json({ message: 'Ugyldig leverandør.' });
  }
  if (!isValidEmail(email)) {
    return res.status(400).json({ message: 'Skriv inn en gyldig e-postadresse.' });
  }
  if (provider === 'google' && isClientGoogleConfigured()) {
    return res.status(400).json({
      message: 'Bruk Google-knappen for omdirigert innlogging.',
      authUrl: '/api/client/auth/google',
    });
  }
  if (!CLIENT_SOCIAL_DEV_MODE) {
    return res.status(503).json({
      message: `${provider === 'google' ? 'Google' : 'Facebook'} login er ikke konfigurert enda.`,
    });
  }

  let user = await store.getUserByUsername(email);
  if (!user) {
    const tempPassword = randomBytes(24).toString('base64url');
    const created = await store.createUser(email, tempPassword, 'client');
    if (!created.ok) {
      return res.status(400).json({ message: created.error || 'Kunne ikke opprette konto.' });
    }
    user = await store.getUserById(created.user.id);
  } else if (user.role !== 'client') {
    return res.status(409).json({ message: 'E-posten er registrert for en annen brukertype.' });
  }

  clientPortal.ensureClientProfileForUser(user);
  if (name) {
    clientPortal.upsertClientProfile(user.id, { email, name });
  }
  const token = signToken({ role: 'client', userId: user.id, at: Date.now(), provider });
  res.json({
    token,
    provider,
    ...clientPortal.presentClientSession(user),
  });
});

app.post('/api/client/auth/login', async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const password = String(req.body?.password || '');
  if (!isValidEmail(email) || !password) {
    return res.status(400).json({ message: 'E-post og passord er påkrevd.' });
  }
  const attempt = beginLogin(loginLimiter, req, res, `client:${email}`);
  if (!attempt) return;
  const result = await store.verifyClient(email, password);
  if (!result.ok) {
    attempt.fail();
    return res.status(401).json({ message: 'Ugyldig e-post eller passord.' });
  }
  attempt.succeed();
  const user = await store.getUserById(result.user.id);
  const token = signToken({ role: 'client', userId: result.user.id, at: Date.now() });
  res.json({
    token,
    ...clientPortal.presentClientSession(user),
  });
});

app.post('/api/client/auth/forgot-password', async (req, res) => {
  return handleForgotPasswordRequest(req, res, {
    identity: normalizeEmail(req.body?.email),
    requireEmail: true,
  });
});

app.post('/api/client/auth/reset-password', async (req, res) => {
  const { token, newPassword } = req.body || {};
  if (!token || !newPassword) {
    return res.status(400).json({ message: 'Token og nytt passord kreves.' });
  }
  if (!passwordValid(newPassword)) {
    return res.status(400).json({ message: 'Passord må være minst 8 tegn.' });
  }
  const entry = resetTokens.consumeResetToken(token);
  if (!entry) {
    return res.status(400).json({ message: 'Lenken er ugyldig eller utløpt.' });
  }
  const user = await store.getUserById(entry.userId);
  if (!user || user.role !== 'client') {
    return res.status(403).json({ message: 'Denne tilbakestillingslenken tilhører ikke en klientkonto.' });
  }
  const result = await store.updateUserPassword(entry.userId, newPassword);
  if (!result.ok) {
    return res.status(500).json({ message: 'Kunne ikke oppdatere passord.' });
  }
  return res.json({ ok: true, message: 'Passordet er oppdatert. Logg inn på nytt.' });
});

function clientAuth(req, res, next) {
  const token = clientTokenFromRequest(req);
  const payload = token ? verifyToken(token) : null;
  if (!payload || payload.role !== 'client') {
    return res.status(401).json({ message: 'Unauthorized' });
  }
  req.client = payload;
  return next();
}

function clientOfferLookup(user) {
  const session = clientPortal.presentClientSession(user);
  return {
    userId: user.id,
    email: user.username,
    businessId: session?.activeBusinessId || session?.profile?.businessId || '',
    membershipBusinessIds: (session?.businesses || []).map((row) => row.id),
  };
}

function stampOfferBusiness(offer, user) {
  if (!offer) return null;
  const lookup = clientOfferLookup(user);
  if (offer.businessId && offer.targetUserId) return offer;
  return offers.updateOffer(offer.id, {
    businessId: offer.businessId || lookup.businessId,
    targetUserId: offer.targetUserId || user.id,
    targetEmail: offer.targetEmail || normalizeEmail(user.username),
  }) || offer;
}

async function loadClientUser(req, res) {
  const user = await store.getUserById(req.client.userId);
  if (!user || user.role !== 'client') {
    res.status(401).json({ message: 'Unauthorized' });
    return null;
  }
  return user;
}

mountClientAnalyticsRoutes(app, { clientAuth, loadClientUser, clientPortal });

app.get('/api/client/auth/me', clientAuth, async (req, res) => {
  const user = await loadClientUser(req, res);
  if (!user) return;
  return res.json(clientPortal.presentClientSession(user));
});

app.get('/api/client/businesses', clientAuth, async (req, res) => {
  const user = await loadClientUser(req, res);
  if (!user) return;
  return res.json(clientPortal.presentClientSession(user));
});

app.post('/api/client/businesses', clientAuth, async (req, res) => {
  const user = await loadClientUser(req, res);
  if (!user) return;
  const profile = clientPortal.createBusinessForUser(user, { name: sanitizeText(req.body?.name) });
  if (!profile) return res.status(400).json({ message: 'Kunne ikke opprette bedriften.' });
  return res.status(201).json(clientPortal.presentClientSession(user));
});

app.post('/api/client/businesses/switch', clientAuth, async (req, res) => {
  const user = await loadClientUser(req, res);
  if (!user) return;
  const businessId = sanitizeText(req.body?.businessId);
  const switched = clientPortal.switchBusinessForUser(user.id, businessId);
  if (!switched) return res.status(403).json({ message: 'Du har ikke tilgang til denne bedriften.' });
  return res.json(clientPortal.presentClientSession(user));
});

app.get('/api/client/businesses/:businessId/members', clientAuth, async (req, res) => {
  const user = await loadClientUser(req, res);
  if (!user) return;
  const access = clientPortal.requireBusinessAccess(user.id, req.params.businessId);
  if (!access.ok) return res.status(access.status).json({ message: access.message });
  return res.json({
    members: clientBusinesses.getMembershipsForBusiness(req.params.businessId).map(clientBusinesses.publicMembership),
  });
});

app.post('/api/client/businesses/:businessId/members', clientAuth, async (req, res) => {
  const user = await loadClientUser(req, res);
  if (!user) return;
  const access = clientPortal.requireBusinessAccess(user.id, req.params.businessId, { manage: true });
  if (!access.ok) return res.status(access.status).json({ message: access.message });
  const email = normalizeEmail(req.body?.email);
  if (!isValidEmail(email)) return res.status(400).json({ message: 'Skriv inn en gyldig e-postadresse.' });
  const existingUser = await findClientUserByEmail(email);
  const invited = clientBusinesses.inviteMember({
    businessId: req.params.businessId,
    email,
    role: sanitizeText(req.body?.role || 'collaborator'),
    invitedBy: user.id,
    userId: existingUser?.id || '',
  });
  if (!invited.ok) return res.status(invited.status || 400).json({ message: invited.message });
  return res.status(invited.alreadyPending ? 200 : 201).json({
    membership: clientBusinesses.publicMembership(invited.membership),
    alreadyPending: Boolean(invited.alreadyPending),
    members: clientBusinesses.getMembershipsForBusiness(req.params.businessId).map(clientBusinesses.publicMembership),
  });
});

app.post('/api/client/businesses/:businessId/members/:membershipId/revoke', clientAuth, async (req, res) => {
  const user = await loadClientUser(req, res);
  if (!user) return;
  const access = clientPortal.requireBusinessAccess(user.id, req.params.businessId, { manage: true });
  if (!access.ok) return res.status(access.status).json({ message: access.message });
  const revoked = clientBusinesses.revokeMembership({
    businessId: req.params.businessId,
    membershipId: req.params.membershipId,
    actorUserId: user.id,
  });
  if (!revoked.ok) return res.status(revoked.status || 400).json({ message: revoked.message });
  return res.json({
    ok: true,
    members: clientBusinesses.getMembershipsForBusiness(req.params.businessId).map(clientBusinesses.publicMembership),
  });
});

app.post('/api/client/businesses/:businessId/leave', clientAuth, async (req, res) => {
  const user = await loadClientUser(req, res);
  if (!user) return;
  const left = clientBusinesses.leaveBusiness({ businessId: req.params.businessId, userId: user.id });
  if (!left.ok) return res.status(left.status || 400).json({ message: left.message });
  const remaining = clientPortal.listBusinessesForUser(user.id);
  if (remaining[0]?.id) clientBusinesses.setActiveBusinessId(user.id, remaining[0].id);
  return res.json(clientPortal.presentClientSession(user));
});

app.post('/api/client/businesses/:businessId/transfer', clientAuth, async (req, res) => {
  const user = await loadClientUser(req, res);
  if (!user) return;
  const access = clientPortal.requireBusinessAccess(user.id, req.params.businessId, { transfer: true });
  if (!access.ok) return res.status(access.status).json({ message: access.message });
  const toUserId = sanitizeText(req.body?.userId);
  const transferred = clientBusinesses.transferOwnership({
    businessId: req.params.businessId,
    toUserId,
    actorUserId: user.id,
  });
  if (!transferred.ok) return res.status(transferred.status || 400).json({ message: transferred.message });
  const nextOwner = await store.getUserById(toUserId);
  clientPortal.setBusinessOwner(req.params.businessId, toUserId, nextOwner?.username || '');
  return res.json({
    ok: true,
    ...clientPortal.presentClientSession(user),
    members: clientBusinesses.getMembershipsForBusiness(req.params.businessId).map(clientBusinesses.publicMembership),
  });
});

app.post('/api/client/account/change-email', clientAuth, async (req, res) => {
  const user = await loadClientUser(req, res);
  if (!user) return;
  const nextEmail = normalizeEmail(req.body?.email);
  const password = String(req.body?.password || '');
  if (!isValidEmail(nextEmail)) return res.status(400).json({ message: 'Skriv inn en gyldig e-postadresse.' });
  if (!password) return res.status(400).json({ message: 'Bekreft med passordet ditt.' });
  const verified = await store.verifyClient(user.username, password);
  if (!verified.ok) return res.status(401).json({ message: 'Feil passord.' });
  if (nextEmail === normalizeEmail(user.username)) {
    return res.json(clientPortal.presentClientSession(user));
  }
  const updated = await store.updateUserUsername(user.id, nextEmail);
  if (!updated.ok) {
    return res.status(409).json({ message: 'E-posten er allerede i bruk.' });
  }
  clientPortal.updateOwnedLoginEmails(user.id, nextEmail);
  const refreshed = await store.getUserById(user.id);
  return res.json({
    ok: true,
    ...clientPortal.presentClientSession(refreshed),
  });
});

app.get('/api/client/profile', clientAuth, async (req, res) => {
  const user = await store.getUserById(req.client.userId);
  if (!user || user.role !== 'client') return res.status(401).json({ message: 'Unauthorized' });
  const profile = clientPortal.ensureClientProfileForUser(user);
  return res.json({ profile });
});

app.put('/api/client/profile', clientAuth, async (req, res) => {
  const user = await store.getUserById(req.client.userId);
  if (!user || user.role !== 'client') return res.status(401).json({ message: 'Unauthorized' });
  const body = req.body || {};
  const current = clientPortal.ensureClientProfileForUser(user);
  const clientDataBank = clientPortal.applyIntakeSourcesToBank(
    current?.clientDataBank || {},
    body.sources && typeof body.sources === 'object' ? body.sources : {},
    {
      name: body.name,
      title: body.position,
      position: body.position,
      phone: body.phone || body.companyPhone,
      email: body.email || body.companyEmail,
    },
  );
  const profile = clientPortal.upsertClientProfile(user.id, {
    name: sanitizeText(body.name),
    businessName: sanitizeText(body.businessName),
    businessOrgNumber: sanitizeText(body.businessOrgNumber || body.organizationNumber),
    position: sanitizeText(body.position),
    discoveryChannel: sanitizeText(body.discoveryChannel),
    onboardingCompleted: parseBoolean(body.onboardingCompleted, true),
    clientDataBank,
  });
  return res.json({ profile });
});

app.post('/api/client/referrals', clientAuth, async (req, res) => {
  const user = await store.getUserById(req.client.userId);
  if (!user || user.role !== 'client') return res.status(401).json({ message: 'Unauthorized' });
  const parsed = normalizeReferralLead(req.body || {});
  if (!parsed.ok) return res.status(400).json({ message: parsed.message });
  if (!emailLib.canSendEmail()) {
    return res.status(503).json({ message: 'E-post er ikke konfigurert.' });
  }
  const profile = clientPortal.ensureClientProfileForUser(user);
  const email = buildReferralLeadEmail({
    referrer: {
      name: profile?.name,
      email: profile?.email || user.username,
      businessName: profile?.businessName,
      businessOrgNumber: profile?.businessOrgNumber,
      userId: profile?.userId || user.id,
    },
    lead: parsed.lead,
  });
  const inbox = sanitizeText(process.env.REFERRAL_INBOX_EMAIL) || REFERRAL_INBOX_EMAIL;
  try {
    await emailLib.sendEmail({
      to: inbox,
      subject: email.subject,
      text: email.text,
      html: email.html,
      replyTo: parsed.lead.email,
    });
  } catch (error) {
    console.error('Referral lead email error:', error);
    return res.status(500).json({ message: 'Kunne ikke sende vervingen. Prøv igjen.' });
  }
  return res.json({ ok: true });
});

app.get('/api/client/settings', clientAuth, async (req, res) => {
  const user = await loadClientUser(req, res);
  if (!user) return;
  const session = clientPortal.presentClientSession(user);
  return res.json({
    ...session,
    clientDataBank: session.profile?.clientDataBank || null,
    members: clientBusinesses.getMembershipsForBusiness(session.activeBusinessId).map(clientBusinesses.publicMembership),
  });
});

app.put('/api/client/settings/client-data', clientAuth, async (req, res) => {
  const user = await store.getUserById(req.client.userId);
  if (!user || user.role !== 'client') return res.status(401).json({ message: 'Unauthorized' });
  const payload = req.body?.clientDataBank && typeof req.body.clientDataBank === 'object'
    ? req.body.clientDataBank
    : (req.body && typeof req.body === 'object' ? req.body : {});
  let profile = clientPortal.setClientDataBank(user.id, payload);
  const bank = profile?.clientDataBank && typeof profile.clientDataBank === 'object' ? profile.clientDataBank : {};
  profile = clientPortal.upsertClientProfile(user.id, {
    businessName: sanitizeText(
      bank?.generalInfo?.companyName
      || bank?.businessCard?.companyName
      || profile?.businessName
    ),
    businessOrgNumber: sanitizeText(bank?.brandIdentity?.orgNumber || profile?.businessOrgNumber),
    clientDataBank: bank,
  }, { syncPortalState: false });
  return res.json({ profile, clientDataBank: profile?.clientDataBank || null });
});

app.post('/api/client/domain-help', clientAuth, async (req, res) => {
  const user = await store.getUserById(req.client.userId);
  if (!user || user.role !== 'client') return res.status(401).json({ message: 'Unauthorized' });
  const profile = clientPortal.ensureClientProfileForUser(user)
    || clientPortal.getClientProfileByUserId(user.id);
  const bank = profile?.clientDataBank && typeof profile.clientDataBank === 'object'
    ? profile.clientDataBank
    : {};
  const kind = sanitizeText(req.body?.kind);
  const domain = normalizeDomainInput(
    req.body?.domain
    || bank.domainSetup?.domain
    || bank.websiteCreatorQuestions?.websiteDomain
  );
  try {
    const thread = adminDevRequests.addClientDomainHelp({
      portalUserId: user.id,
      salesClientId: bank.makerLink?.salesClientId,
      email: user.username || profile?.email || bank.generalInfo?.companyEmail,
      authorLabel: bank.businessCard?.companyName || profile?.businessName || 'Kunde',
      kind,
      domain,
      businessName: bank.businessCard?.companyName || profile?.businessName,
    });
    const nextBank = {
      ...bank,
      websiteCreatorQuestions: {
        ...(bank.websiteCreatorQuestions || {}),
        websiteDomain: domain || bank.websiteCreatorQuestions?.websiteDomain || '',
      },
      domainSetup: normalizeDomainSetup({
        ...(bank.domainSetup || {}),
        domain,
        ownership: kind === DOMAIN_HELP_OWNED ? 'owned' : 'buy',
        status: 'help-requested',
        helpBuy: kind === DOMAIN_HELP_BUY,
        helpNameservers: kind === DOMAIN_HELP_OWNED,
        requestKind: kind,
        requestSentAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    };
    const saved = clientPortal.setClientDataBank(user.id, nextBank);
    return res.json({
      ok: true,
      thread,
      clientDataBank: saved?.clientDataBank || nextBank,
    });
  } catch (error) {
    return res.status(httpStatusFromError(error, 400)).json({
      message: error.message || 'Kunne ikke sende domeneforespørselen.',
    });
  }
});

const clientAssistantUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 32 * 1024 * 1024, files: 20 },
});

function clientMediaMime(fileName = '') {
  const ext = String(fileName || '').toLowerCase().split('.').pop();
  const map = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    svg: 'image/svg+xml',
    avif: 'image/avif',
    ico: 'image/x-icon',
    bmp: 'image/bmp',
    pdf: 'application/pdf',
  };
  return map[ext] || 'application/octet-stream';
}

app.get('/api/client/ai-assistant/state', clientAuth, async (req, res) => {
  const user = await store.getUserById(req.client.userId);
  if (!user || user.role !== 'client') return res.status(401).json({ message: 'Unauthorized' });
  clientPortal.ensureClientProfileForUser(user);
  return res.json(await getAssistantState(user.id));
});

app.post('/api/client/ai-assistant/chat', clientAuth, (req, res) => {
  clientAssistantUpload.array('files', 20)(req, res, async (error) => {
    if (error) {
      return res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({
        message: error.code === 'LIMIT_FILE_SIZE'
          ? 'Filen er for stor (maks 32 MB).'
          : (error.message || 'Opplasting feilet.'),
      });
    }
    const user = await store.getUserById(req.client.userId);
    if (!user || user.role !== 'client') return res.status(401).json({ message: 'Unauthorized' });
    clientPortal.ensureClientProfileForUser(user);
    let messages = [];
    try {
      messages = JSON.parse(req.body?.messages || '[]');
    } catch {
      messages = [];
    }
    const files = (Array.isArray(req.files) ? req.files : []).map((file) => ({
      originalName: file.originalname,
      name: file.originalname,
      mimeType: file.mimetype,
      buffer: file.buffer,
    }));
    try {
      const result = await handleAssistantChat(user.id, {
        text: sanitizeText(req.body?.text),
        messages,
        files,
        focusStep: sanitizeText(req.body?.focusStep),
      });
      return res.json(result);
    } catch (err) {
      return res.status(err.status || 500).json({ message: err.message || 'AI-assistenten feilet.' });
    }
  });
});

app.get('/api/client/ai-assistant/products/jobs/:jobId', clientAuth, async (req, res) => {
  const user = await store.getUserById(req.client.userId);
  if (!user || user.role !== 'client') return res.status(401).json({ message: 'Unauthorized' });
  const job = getJobForUser(req.params.jobId, user.id);
  if (!job) return res.status(404).json({ message: 'Fant ikke jobben.' });
  return res.json(job);
});

app.post('/api/client/ai-assistant/products/import', clientAuth, (req, res) => {
  clientAssistantUpload.array('files', 20)(req, res, async (error) => {
    if (error) {
      return res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({
        message: error.message || 'Opplasting feilet.',
      });
    }
    const user = await store.getUserById(req.client.userId);
    if (!user || user.role !== 'client') return res.status(401).json({ message: 'Unauthorized' });
    const files = (Array.isArray(req.files) ? req.files : []).map((file) => ({
      originalName: file.originalname,
      name: file.originalname,
      mimeType: file.mimetype,
      buffer: file.buffer,
    }));
    try {
      const result = await importProductFiles(user.id, {
        files,
        text: sanitizeText(req.body?.text),
      });
      return res.json(result);
    } catch (err) {
      return res.status(err.status || 500).json({ message: err.message || 'Import feilet.' });
    }
  });
});

app.post('/api/client/media', clientAuth, (req, res) => {
  clientAssistantUpload.single('file')(req, res, async (error) => {
    if (error) {
      return res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({
        message: error.message || 'Opplasting feilet.',
      });
    }
    const user = await store.getUserById(req.client.userId);
    if (!user || user.role !== 'client') return res.status(401).json({ message: 'Unauthorized' });
    const file = req.file;
    if (!file) return res.status(400).json({ message: 'Mangler fil.' });
    if (!isAllowedClientUploadName(file.originalname)) {
      return res.status(400).json({ message: 'Filtypen er ikke tillatt.' });
    }
    try {
      const saved = await saveClientUploadBuffer(user.id, {
        buffer: file.buffer,
        originalName: file.originalname,
      });
      if (req.query?.categorize !== '1') return res.status(201).json(saved);
      const categorized = await categorizeClientUpload(user.id, {
        url: saved.url,
        buffer: file.buffer,
        originalName: file.originalname,
        mimeType: file.mimetype,
      }).catch(() => null);
      return res.status(201).json({ ...saved, ...(categorized || {}) });
    } catch (err) {
      return res.status(err.status || 500).json({ message: err.message || 'Kunne ikke lagre filen.' });
    }
  });
});

app.get('/client-media/:userId/:fileName', clientAuth, async (req, res) => {
  if (req.client.userId !== req.params.userId) {
    return res.status(403).json({ message: 'Forbidden' });
  }
  const stored = readClientMedia(req.params.userId, decodeURIComponent(req.params.fileName));
  if (!stored) return res.status(404).json({ message: 'Fant ikke filen.' });
  res.setHeader('Content-Type', clientMediaMime(stored.fileName));
  res.setHeader('Cache-Control', 'private, max-age=86400');
  return res.send(stored.buffer);
});

app.post('/api/internal/maker/client-bundle', requireMakerHost('client-bundle'), async (req, res) => {
  // The SEO plan summary is kept before the portal sync, so it needs no portal user ({} without one).
  const seo = seoPushResponseFields(await recordPlanSummaryFromPush(sanitizeText(req.body?.salesClientId), req.body?.bundle?.keywordPlanSummary, { sales }));
  const result = applyMakerBundleToPortal({
    portalUserId: sanitizeText(req.body?.portalUserId),
    salesClientId: sanitizeText(req.body?.salesClientId),
    businessId: sanitizeText(req.body?.businessId),
    email: sanitizeText(req.body?.email),
    bundle: req.body?.bundle && typeof req.body.bundle === 'object' ? req.body.bundle : {},
    runId: sanitizeText(req.body?.runId),
    publicPreviewUrl: sanitizeText(req.body?.publicPreviewUrl),
    tunnelUrl: sanitizeText(req.body?.tunnelUrl),
  });
  if (!result.ok) return res.status(result.status || 400).json({ message: result.message, ...seo });
  return res.json({ ...result, ...seo });
});

app.get('/api/client/billing/overview', clientAuth, async (req, res) => {
  const user = await store.getUserById(req.client.userId);
  if (!user || user.role !== 'client') return res.status(401).json({ message: 'Unauthorized' });
  const profile = clientPortal.ensureClientProfileForUser(user);
  const billing = await buildClientBillingOverview(profile);
  return res.json({ billing });
});

app.post('/api/client/billing/portal-session', clientAuth, async (req, res) => {
  if (!isStripeConfigured()) {
    return res.status(503).json({ message: 'Stripe er ikke konfigurert for fakturaportalen ennå.' });
  }
  const user = await store.getUserById(req.client.userId);
  if (!user || user.role !== 'client') return res.status(401).json({ message: 'Unauthorized' });
  const profile = clientPortal.ensureClientProfileForUser(user);
  const customerId = sanitizeText(profile?.payment?.stripeCustomerId);
  if (!customerId) {
    return res.status(400).json({ message: 'Ingen Stripe-kunde koblet til kontoen enda.' });
  }
  try {
    const stripe = getStripe();
    const baseUrl = resolveRequestBaseUrl(req) || normalizeHttpBaseUrl(process.env.APP_URL || '');
    const returnUrl = `${(baseUrl || 'https://asoldi.com').replace(/\/$/, '')}/kunde/innstillinger/fakturering`;
    const session = await stripe.billingPortal.sessions.create({
      customer: customerId,
      return_url: returnUrl,
    });
    return res.json({ url: sanitizeText(session.url) });
  } catch (error) {
    return res.status(500).json({ message: error?.message || 'Kunne ikke åpne Stripe fakturaportal.' });
  }
});

app.post('/api/client/billing/upgrade-subscription', clientAuth, async (req, res) => {
  const user = await store.getUserById(req.client.userId);
  if (!user || user.role !== 'client') return res.status(401).json({ message: 'Unauthorized' });
  const planId = sanitizeText(req.body?.planId);
  const targetPlan = findWebsitePlan(planId);
  if (!targetPlan) {
    return res.status(400).json({ message: 'Ugyldig abonnementsnivå.' });
  }

  const selectedProfile = clientPortal.setClientSelectedWebsitePlan(user.id, {
    id: targetPlan.id,
    name: targetPlan.name,
    price: targetPlan.price,
    type: 'standard',
  });
  const subscriptionId = sanitizeText(selectedProfile?.payment?.stripeSubscriptionId);
  const stripePriceId = sanitizeText(priceIdForPlan(targetPlan.id));

  if (!isStripeConfigured() || !subscriptionId || !stripePriceId) {
    const refreshed = clientPortal.setClientPayment(user.id, {
      planId: targetPlan.id,
      planName: targetPlan.name,
      amount: parsePlanAmount(targetPlan.price),
      currency: getStripeCurrency(),
    });
    return res.json({
      ok: true,
      mode: 'checkout',
      redirect: '/kunde/tjenester/nettside/checkout',
      message: 'Planen er oppdatert. Fullfør oppgraderingen i checkout.',
      profile: refreshed,
    });
  }

  try {
    const stripe = getStripe();
    const existing = await stripe.subscriptions.retrieve(subscriptionId, {
      expand: ['items.data.price'],
    });
    const itemId = sanitizeText(existing?.items?.data?.[0]?.id);
    if (!itemId) {
      return res.status(409).json({ message: 'Fant ingen aktiv abonnementslinje å oppgradere.' });
    }
    const updated = await stripe.subscriptions.update(subscriptionId, {
      cancel_at_period_end: false,
      proration_behavior: 'create_prorations',
      items: [{ id: itemId, price: stripePriceId }],
    });
    clientPortal.setClientPayment(user.id, {
      status: sanitizeText(updated.status) || 'active',
      method: 'card',
      planId: targetPlan.id,
      planName: targetPlan.name,
      amount: parsePlanAmount(targetPlan.price),
      currency: getStripeCurrency(),
      stripeSubscriptionId: sanitizeText(updated.id),
      stripeCustomerId: sanitizeText(updated.customer),
      cancelAtPeriodEnd: Boolean(updated.cancel_at_period_end),
      currentPeriodEnd: unixToIso(updated.current_period_end),
      cancelAt: unixToIso(updated.cancel_at),
      canceledAt: unixToIso(updated.canceled_at),
    });
    const profile = clientPortal.ensureClientProfileForUser(user);
    const billing = await buildClientBillingOverview(profile);
    return res.json({
      ok: true,
      mode: 'stripe',
      message: 'Abonnementet er oppgradert.',
      billing,
    });
  } catch (error) {
    return res.status(502).json({ message: error?.message || 'Kunne ikke oppgradere abonnementet via Stripe.' });
  }
});

app.post('/api/client/billing/cancel-subscription', clientAuth, async (req, res) => {
  const user = await store.getUserById(req.client.userId);
  if (!user || user.role !== 'client') return res.status(401).json({ message: 'Unauthorized' });
  const immediate = parseBoolean(req.body?.immediate, false);
  const profile = clientPortal.ensureClientProfileForUser(user);
  const subscriptionId = sanitizeText(profile?.payment?.stripeSubscriptionId);

  if (!subscriptionId || !isStripeConfigured()) {
    clientPortal.setClientPayment(user.id, {
      status: 'canceled',
      cancelAtPeriodEnd: false,
      canceledAt: nowIso(),
    });
    const refreshed = clientPortal.ensureClientProfileForUser(user);
    const billing = await buildClientBillingOverview(refreshed);
    return res.json({
      ok: true,
      message: 'Abonnementet er avsluttet lokalt.',
      billing,
    });
  }

  try {
    const stripe = getStripe();
    const updated = immediate
      ? await stripe.subscriptions.cancel(subscriptionId)
      : await stripe.subscriptions.update(subscriptionId, { cancel_at_period_end: true });
    clientPortal.setClientPayment(user.id, {
      status: immediate ? 'canceled' : (sanitizeText(updated.status) || 'active'),
      cancelAtPeriodEnd: immediate ? false : Boolean(updated.cancel_at_period_end),
      currentPeriodEnd: unixToIso(updated.current_period_end),
      cancelAt: unixToIso(updated.cancel_at),
      canceledAt: immediate ? nowIso() : unixToIso(updated.canceled_at),
    });
    const refreshed = clientPortal.ensureClientProfileForUser(user);
    const billing = await buildClientBillingOverview(refreshed);
    return res.json({
      ok: true,
      message: immediate
        ? 'Abonnementet er avsluttet umiddelbart.'
        : 'Abonnementet avsluttes ved periodens slutt.',
      billing,
    });
  } catch (error) {
    return res.status(502).json({ message: error?.message || 'Kunne ikke avslutte abonnementet.' });
  }
});

app.post('/api/client/billing/resume-subscription', clientAuth, async (req, res) => {
  if (!isStripeConfigured()) {
    return res.status(503).json({ message: 'Stripe er ikke konfigurert for gjenopptak.' });
  }
  const user = await store.getUserById(req.client.userId);
  if (!user || user.role !== 'client') return res.status(401).json({ message: 'Unauthorized' });
  const profile = clientPortal.ensureClientProfileForUser(user);
  const subscriptionId = sanitizeText(profile?.payment?.stripeSubscriptionId);
  if (!subscriptionId) {
    return res.status(400).json({ message: 'Fant ikke et aktivt Stripe-abonnement.' });
  }
  try {
    const updated = await getStripe().subscriptions.update(subscriptionId, {
      cancel_at_period_end: false,
    });
    clientPortal.setClientPayment(user.id, {
      status: sanitizeText(updated.status) || 'active',
      cancelAtPeriodEnd: false,
      currentPeriodEnd: unixToIso(updated.current_period_end),
      cancelAt: '',
      canceledAt: '',
    });
    const refreshed = clientPortal.ensureClientProfileForUser(user);
    const billing = await buildClientBillingOverview(refreshed);
    return res.json({
      ok: true,
      message: 'Abonnementet fortsetter som normalt.',
      billing,
    });
  } catch (error) {
    return res.status(502).json({ message: error?.message || 'Kunne ikke gjenoppta abonnementet.' });
  }
});

app.post('/api/client/account/delete', clientAuth, async (req, res) => {
  const user = await store.getUserById(req.client.userId);
  if (!user || user.role !== 'client') return res.status(401).json({ message: 'Unauthorized' });
  const confirmText = sanitizeText(req.body?.confirmText).toUpperCase();
  if (confirmText !== 'SLETT') {
    return res.status(400).json({ message: 'Skriv "SLETT" for å bekrefte.' });
  }

  const profile = clientPortal.ensureClientProfileForUser(user);
  const subscriptionId = sanitizeText(profile?.payment?.stripeSubscriptionId);
  if (subscriptionId && isStripeConfigured()) {
    try {
      await getStripe().subscriptions.cancel(subscriptionId);
    } catch (error) {
      return res.status(502).json({
        message: error?.message || 'Kunne ikke avslutte aktivt Stripe-abonnement før kontoavslutning.',
      });
    }
  }

  clientPortal.setClientPayment(user.id, {
    status: 'canceled',
    cancelAtPeriodEnd: false,
    canceledAt: nowIso(),
  });
  const deactivated = await store.deactivateUserKeepingData(user.id, 'client-self-delete');
  if (!deactivated.ok) {
    return res.status(500).json({ message: deactivated.error || 'Kunne ikke deaktivere kontoen.' });
  }
  return res.json({
    ok: true,
    message: 'Kontoen er deaktivert. Data beholdes for historikk og etterlevelse.',
  });
});

// Sales/admin lookup used by the client card "Hent fra Brønnøysund" (org nr + registered address for contracts).
app.get('/api/admin/sales/brreg-search', salesAuth, async (req, res) => {
  const query = sanitizeText(req.query?.q);
  if (query.length < 2) return res.json({ results: [] });
  try {
    const results = await searchBrregBusinesses(query);
    return res.json({ results });
  } catch (error) {
    return res.status(502).json({ message: error.message || 'Oppslag mot Brønnøysund feilet.' });
  }
});

app.get('/api/client/brreg-search', clientAuth, async (req, res) => {
  const user = await store.getUserById(req.client.userId);
  if (!user || user.role !== 'client') return res.status(401).json({ message: 'Unauthorized' });
  const query = sanitizeText(req.query?.q);
  if (query.length < 2) return res.json({ results: [] });
  try {
    const results = await searchBrregBusinesses(query);
    return res.json({ results });
  } catch (error) {
    return res.status(502).json({ message: error.message || 'Failed searching BRREG.' });
  }
});

app.get('/api/client/places-config', clientAuth, async (req, res) => {
  const user = await store.getUserById(req.client.userId);
  if (!user || user.role !== 'client') return res.status(401).json({ message: 'Unauthorized' });
  const apiKey = sanitizeText(
    process.env.GOOGLE_MAPS_API_KEY
    || process.env.GOOGLE_PLACES_API_KEY
    || process.env.VITE_GOOGLE_MAPS_API_KEY
  );
  return res.json({
    autocomplete: Boolean(apiKey),
    apiKey,
  });
});

app.get('/api/client/places-search', clientAuth, async (req, res) => {
  const user = await store.getUserById(req.client.userId);
  if (!user || user.role !== 'client') return res.status(401).json({ message: 'Unauthorized' });
  const query = sanitizeText(req.query?.q);
  if (query.length < 2) return res.json({ results: [] });
  if (!googleMapsApiKey() && !listSerpApiKeys().length) {
    return res.status(503).json({
      results: [],
      message: 'Søk i Google-profiler er ikke satt opp. Lim inn Maps-lenken i stedet.',
    });
  }
  try {
    const results = await searchPublicGoogleProfiles(query);
    return res.json({ results });
  } catch (error) {
    return res.status(502).json({
      results: [],
      message: error.message || 'Kunne ikke søke i Google-profiler.',
    });
  }
});

app.get('/api/client/dashboard', clientAuth, async (req, res) => {
  const user = await store.getUserById(req.client.userId);
  if (!user || user.role !== 'client') return res.status(401).json({ message: 'Unauthorized' });
  const profile = clientPortal.ensureClientProfileForUser(user);
  const dashboard = clientPortal.getClientDashboardData(profile);
  try {
    const hubSite = findHubSiteForProfile(profile);
    const access = analyticsAccessFor(profile, hubSite);
    if (access.allowed) {
      const stats = await buildAnalyticsDashboard({ profile, hubSite, range: '30d' });
      dashboard.analyticsAllowed = true;
      dashboard.analyticsLevel = access.level;
      dashboard.performance = {
        uniqueViews: stats.traffic?.uniqueVisitors || 0,
        bounceRate: stats.traffic?.bounceRate || 0,
        bounceDeltaPct: 0,
        purchases: 0,
        clicks: stats.gbp?.insights?.websiteClicks || stats.traffic?.visits || 0,
        visits: stats.traffic?.visits || 0,
        monthLabel: '30 dager',
      };
    } else {
      dashboard.analyticsAllowed = false;
      dashboard.analyticsLevel = access.level;
    }
  } catch {
    // Keep the placeholder cards if analytics is not ready.
  }
  return res.json({
    profile,
    dashboard,
  });
});

app.get('/api/client/plans/website', clientAuth, async (req, res) => {
  const user = await store.getUserById(req.client.userId);
  if (!user || user.role !== 'client') return res.status(401).json({ message: 'Unauthorized' });
  const profile = clientPortal.ensureClientProfileForUser(user);
  const customPlan = profile?.customWebsitePlan
    ? {
        ...profile.customWebsitePlan,
        monthlyPrice: typeof profile.customWebsitePlan.monthlyPrice === 'number'
          ? `${profile.customWebsitePlan.monthlyPrice},-/mnd`
          : sanitizeText(profile.customWebsitePlan.monthlyPrice) || 'Etter avtale',
      }
    : null;
  return res.json({
    customPlan,
    plans: CLIENT_WEBSITE_PLANS,
  });
});

app.post('/api/client/plans/website/select', clientAuth, async (req, res) => {
  const user = await store.getUserById(req.client.userId);
  if (!user || user.role !== 'client') return res.status(401).json({ message: 'Unauthorized' });

  const planId = sanitizeText(req.body?.planId);
  const type = sanitizeText(req.body?.type || 'standard');
  const legalPayload = req.body?.legalAcknowledgement;
  const hasExplicitLegalPayload = Boolean(legalPayload && typeof legalPayload === 'object');

  let selectedPlan = null;
  if (type === 'custom') {
    const profile = clientPortal.ensureClientProfileForUser(user);
    const customPrice = profile?.customWebsitePlan?.monthlyPrice;
    selectedPlan = {
      id: 'custom-website-plan',
      name: profile.customWebsitePlan?.title || 'Din nettside plan',
      price: typeof customPrice === 'number' ? `${customPrice},-/mnd` : sanitizeText(customPrice) || 'Etter avtale',
      type: 'custom',
    };
  } else {
    const found = CLIENT_WEBSITE_PLANS.find((entry) => entry.id === planId);
    if (!found) return res.status(400).json({ message: 'Ugyldig planvalg.' });
    selectedPlan = {
      id: found.id,
      name: found.name,
      price: found.price,
      type: 'standard',
    };
  }

  const legalAcknowledgement = hasExplicitLegalPayload
    ? sanitizeCheckoutLegalAcknowledgement(
      legalPayload,
      defaultCheckoutLegalAcknowledgement(selectedPlan.id, selectedPlan.name)
    )
    : defaultCheckoutLegalAcknowledgement(selectedPlan.id, selectedPlan.name);
  const profile = clientPortal.setClientSelectedWebsitePlan(user.id, {
    ...selectedPlan,
    legalAcknowledgement,
  });
  return res.json({ profile, selectedPlan });
});

// --- Stripe card checkout (embedded) -------------------------------------

// Public-safe config the client portal needs to mount embedded Checkout.
app.get('/api/client/checkout/config', clientAuth, (req, res) => {
  const publishableKey = getPublishableKey();
  return res.json({
    configured: isStripeConfigured() && Boolean(publishableKey),
    publishableKey,
    currency: getStripeCurrency(),
  });
});

app.get('/api/client/checkout/promotion-code', clientAuth, async (req, res) => {
  const user = await store.getUserById(req.client.userId);
  if (!user || user.role !== 'client') return res.status(401).json({ message: 'Unauthorized' });

  const profile = clientPortal.ensureClientProfileForUser(user);
  let plan;
  try {
    plan = resolveClientCheckoutPlan(profile);
  } catch (error) {
    return res.status(httpStatusFromError(error, 400)).json({ message: error.message || 'Ingen gyldig plan valgt.' });
  }

  const stored = profile?.websiteBuilder?.appliedPromotionCode;
  const storedCode = normalizePromotionCodeInput(stored?.code || '');
  if (!storedCode || !sanitizeText(stored?.promotionCodeId)) {
    return res.json({
      promotionCode: null,
      amount: plan.amount,
      totalAmount: plan.amount,
    });
  }
  if (sanitizeText(stored?.planId) && sanitizeText(stored.planId) !== sanitizeText(plan.planId)) {
    clientPortal.setClientAppliedPromotionCode(user.id, null);
    return res.json({
      promotionCode: null,
      amount: plan.amount,
      totalAmount: plan.amount,
    });
  }

  try {
    const resolved = await resolveStripePromotionCodeForCheckout({
      code: storedCode,
      planId: plan.planId,
      planName: plan.planName,
      amount: plan.amount,
      currency: getStripeCurrency(),
      stripeCustomerId: sanitizeText(profile?.payment?.stripeCustomerId),
    });
    clientPortal.setClientAppliedPromotionCode(user.id, resolved);
    return res.json({
      promotionCode: resolved,
      amount: plan.amount,
      totalAmount: resolved.totalAmount,
    });
  } catch (error) {
    clientPortal.setClientAppliedPromotionCode(user.id, null);
    return res.json({
      promotionCode: null,
      amount: plan.amount,
      totalAmount: plan.amount,
      warning: error.message || 'Rabattkoden er ikke lenger gyldig.',
    });
  }
});

app.post('/api/client/checkout/promotion-code', clientAuth, async (req, res) => {
  const user = await store.getUserById(req.client.userId);
  if (!user || user.role !== 'client') return res.status(401).json({ message: 'Unauthorized' });

  const profile = clientPortal.ensureClientProfileForUser(user);
  let plan;
  try {
    plan = resolveClientCheckoutPlan(profile);
  } catch (error) {
    return res.status(httpStatusFromError(error, 400)).json({ message: error.message || 'Ingen gyldig plan valgt.' });
  }

  try {
    const resolved = await resolveStripePromotionCodeForCheckout({
      code: req.body?.code,
      planId: plan.planId,
      planName: plan.planName,
      amount: plan.amount,
      currency: getStripeCurrency(),
      stripeCustomerId: sanitizeText(profile?.payment?.stripeCustomerId),
    });
    clientPortal.setClientAppliedPromotionCode(user.id, resolved);
    return res.json({
      promotionCode: resolved,
      amount: plan.amount,
      totalAmount: resolved.totalAmount,
    });
  } catch (error) {
    return res
      .status(httpStatusFromError(error, 400))
      .json({ message: error.message || 'Kunne ikke validere rabattkoden.' });
  }
});

app.delete('/api/client/checkout/promotion-code', clientAuth, async (req, res) => {
  const user = await store.getUserById(req.client.userId);
  if (!user || user.role !== 'client') return res.status(401).json({ message: 'Unauthorized' });
  clientPortal.setClientAppliedPromotionCode(user.id, null);
  return res.json({ ok: true });
});

// Resolves the client's saved plan to a Stripe subscription line item and
// creates an embedded Checkout Session. Standard tiers use a configured Price
// id; the rep-set offer/custom tier uses its own price id when present, else an
// inline recurring price built from its monthly amount.
app.post('/api/client/checkout/create-session', clientAuth, async (req, res) => {
  if (!isStripeConfigured()) {
    return res.status(503).json({ message: 'Kortbetaling er ikke konfigurert enda.' });
  }
  const user = await store.getUserById(req.client.userId);
  if (!user || user.role !== 'client') return res.status(401).json({ message: 'Unauthorized' });
  const profile = clientPortal.ensureClientProfileForUser(user);
  const builder = profile.websiteBuilder || {};
  const type = sanitizeText(builder.selectedPlanType) || 'standard';

  let lineItem = null;
  let planName = '';
  let amount = 0;
  let selectedPlanId = sanitizeText(builder.selectedPlanId);

  if (type === 'custom') {
    const custom = profile.customWebsitePlan || {};
    planName = sanitizeText(custom.title || custom.name) || 'Din nettside plan';
    if (!selectedPlanId) selectedPlanId = 'custom-website-plan';
    const monthly = typeof custom.monthlyPrice === 'number'
      ? custom.monthlyPrice
      : Number.parseInt(String(custom.monthlyPrice ?? '').replace(/[^\d]/g, ''), 10);
    if (Number.isFinite(monthly) && monthly > 0) {
      amount = monthly;
    }
    const priceId = sanitizeText(custom.stripePriceId);
    if (priceId) {
      lineItem = { price: priceId, quantity: 1 };
    } else {
      if (!Number.isFinite(amount) || amount <= 0) {
        return res.status(400).json({
          message: 'Denne planen har ikke en fast pris. Velg faktura, eller kontakt oss for et tilbud.',
          code: 'no-fixed-price',
        });
      }
      lineItem = {
        price_data: {
          currency: getStripeCurrency(),
          unit_amount: Math.round(amount * 100),
          recurring: { interval: 'month' },
          product_data: { name: planName },
        },
        quantity: 1,
      };
    }
  } else {
    const found = findWebsitePlan(builder.selectedPlanId);
    if (!found) return res.status(400).json({ message: 'Ingen gyldig plan valgt. Velg plan først.' });
    planName = found.name;
    selectedPlanId = found.id;
    const priceId = priceIdForPlan(found.id);
    if (!priceId) {
      return res.status(503).json({ message: `Mangler Stripe-pris for ${found.name}. Sett STRIPE_PRICE_* i miljøet.` });
    }
    amount = parsePlanAmount(found.price);
    lineItem = { price: priceId, quantity: 1 };
  }

  const legalAcknowledgement = sanitizeCheckoutLegalAcknowledgement(
    builder.legalAcknowledgement,
    defaultCheckoutLegalAcknowledgement(selectedPlanId, planName)
  );
  if (!hasAcceptedCheckoutLegalAcknowledgement(legalAcknowledgement, selectedPlanId)) {
    return res.status(400).json({
      message: checkoutLegalConsentMessage(),
      code: 'legal-consent-required',
    });
  }

  const appUrl = resolveRequestBaseUrl(req);
  if (!appUrl) {
    return res.status(503).json({
      message: 'APP_URL mangler eller er ugyldig. Sett APP_URL til riktig https-domene.',
      code: 'app-url-missing',
    });
  }
  const isLiveStripeKey = /^sk_live_/i.test(String(process.env.STRIPE_SECRET_KEY || '').trim());
  if (isLiveStripeKey && !/^https:\/\//i.test(appUrl)) {
    return res.status(503).json({
      message: 'APP_URL må bruke https i produksjon før kortbetaling kan starte.',
      code: 'app-url-https-required',
    });
  }
  try {
    const stripe = getStripe();
    const storedPromotion = builder.appliedPromotionCode && typeof builder.appliedPromotionCode === 'object'
      ? builder.appliedPromotionCode
      : null;
    let appliedPromotion = null;
    const storedPromotionCode = normalizePromotionCodeInput(storedPromotion?.code || '');
    const storedPromotionPlanId = sanitizeText(storedPromotion?.planId || selectedPlanId);
    if (storedPromotionCode && storedPromotionPlanId === selectedPlanId) {
      try {
        appliedPromotion = await resolveStripePromotionCodeForCheckout({
          code: storedPromotionCode,
          planId: selectedPlanId,
          planName,
          amount,
          currency: getStripeCurrency(),
          stripeCustomerId: sanitizeText(profile?.payment?.stripeCustomerId),
        });
        clientPortal.setClientAppliedPromotionCode(user.id, appliedPromotion);
      } catch (error) {
        clientPortal.setClientAppliedPromotionCode(user.id, null);
        return res
          .status(httpStatusFromError(error, 400))
          .json({ message: error.message || 'Rabattkoden er ikke lenger gyldig.', code: 'promotion-code-invalid' });
      }
    }

    const sessionParams = {
      mode: 'subscription',
      ui_mode: 'embedded_page',
      line_items: [lineItem],
      // Shows Stripe's "Add promotion code" field in the embedded checkout so a
      // coupon/promotion code (e.g. a 50%-off first-time code) is applied and
      // enforced by Stripe on the actual charge.
      allow_promotion_codes: true,
      client_reference_id: user.id,
      return_url: `${appUrl}/kunde/tjenester/nettside/checkout?session_id={CHECKOUT_SESSION_ID}`,
      metadata: {
        userId: String(user.id),
        planId: selectedPlanId,
        planName,
        planType: type,
        amount: String(amount || ''),
        legalTermsAccepted: legalAcknowledgement.termsAccepted ? '1' : '0',
        legalPrivacyAccepted: legalAcknowledgement.privacyAccepted ? '1' : '0',
        legalBindingAccepted: legalAcknowledgement.bindingAccepted ? '1' : '0',
        legalBindingMonths: String(legalAcknowledgement.bindingMonths || ''),
        legalAcceptedAt: legalAcknowledgement.acceptedAt,
      },
      subscription_data: {
        metadata: {
          userId: String(user.id),
          planType: type,
          planId: selectedPlanId,
          legalBindingMonths: String(legalAcknowledgement.bindingMonths || ''),
          legalAcceptedAt: legalAcknowledgement.acceptedAt,
        },
      },
    };
    if (appliedPromotion?.promotionCodeId) {
      sessionParams.discounts = [{ promotion_code: appliedPromotion.promotionCodeId }];
      sessionParams.metadata.promotionCode = appliedPromotion.code;
      sessionParams.metadata.promotionCodeId = appliedPromotion.promotionCodeId;
      sessionParams.metadata.discountAmount = String(appliedPromotion.discountAmount || 0);
      sessionParams.subscription_data.metadata.promotionCodeId = appliedPromotion.promotionCodeId;
    }
    const existingCustomer = sanitizeText(profile.payment?.stripeCustomerId);
    const normalizedCustomerEmail = normalizeEmail(profile.email || user.username);
    if (existingCustomer) {
      sessionParams.customer = existingCustomer;
    } else {
      if (normalizedCustomerEmail) sessionParams.customer_email = normalizedCustomerEmail;
    }
    let session;
    try {
      session = await stripe.checkout.sessions.create(sessionParams);
    } catch (error) {
      if (sessionParams.customer && shouldRetryWithoutStripeCustomer(error)) {
        const staleCustomer = sanitizeText(sessionParams.customer);
        delete sessionParams.customer;
        if (normalizedCustomerEmail) sessionParams.customer_email = normalizedCustomerEmail;
        clientPortal.setClientPayment(user.id, { stripeCustomerId: '' });
        console.warn('[stripe][create-session] stale customer id retry', {
          userId: sanitizeText(user?.id),
          staleCustomer,
          planId: selectedPlanId,
        });
        session = await stripe.checkout.sessions.create(sessionParams);
      } else {
        throw error;
      }
    }
    clientPortal.setClientPayment(user.id, {
      status: 'processing',
      method: 'card',
      planId: selectedPlanId,
      planName,
      amount,
      currency: getStripeCurrency(),
      stripeSessionId: session.id,
    });
    return res.json({ clientSecret: session.client_secret });
  } catch (error) {
    const mapped = mapStripeCheckoutSessionError(error, planName);
    console.error('[stripe][create-session] failed', {
      userId: sanitizeText(user?.id),
      planId: selectedPlanId,
      planName,
      appUrl,
      stripeType: sanitizeText(error?.type || error?.rawType),
      stripeCode: sanitizeText(error?.code),
      message: sanitizeText(error?.message || String(error || '')),
    });
    return res.status(mapped.status).json({ message: mapped.message, code: mapped.code });
  }
});

// Lets the return page show the right status after embedded Checkout completes.
app.get('/api/client/checkout/session-status', clientAuth, async (req, res) => {
  if (!isStripeConfigured()) return res.status(503).json({ message: 'Stripe ikke konfigurert.' });
  const sessionId = sanitizeText(req.query.session_id);
  if (!sessionId) return res.status(400).json({ message: 'Mangler session_id.' });
  try {
    const session = await getStripe().checkout.sessions.retrieve(sessionId);
    const ref = sanitizeText(session.client_reference_id);
    if (ref && ref !== sanitizeText(req.client.userId)) {
      return res.status(403).json({ message: 'Forbidden' });
    }
    return res.json({ status: session.status, paymentStatus: session.payment_status });
  } catch (error) {
    console.error('Stripe session-status error:', error?.message || error);
    return res.status(500).json({ message: 'Kunne ikke hente status.' });
  }
});

// Faktura (EHF) path: capture the business org details, mark the request, and
// notify Asoldi to issue the e-invoice. Full PEPPOL/EHF automation comes later.
app.post('/api/client/checkout/request-faktura', clientAuth, async (req, res) => {
  const user = await store.getUserById(req.client.userId);
  if (!user || user.role !== 'client') return res.status(401).json({ message: 'Unauthorized' });
  const profile = clientPortal.ensureClientProfileForUser(user);
  const orgNumber = sanitizeText(req.body?.orgNumber).replace(/\s+/g, '');
  if (!/^\d{9}$/.test(orgNumber)) {
    return res.status(400).json({ message: 'Oppgi et gyldig organisasjonsnummer (9 siffer).' });
  }
  const businessName = sanitizeText(req.body?.businessName) || sanitizeText(profile.businessName);
  const invoiceEmail = normalizeEmail(req.body?.invoiceEmail || profile.email || user.username);
  const builder = profile.websiteBuilder || {};
  const selectedPlanId = sanitizeText(builder.selectedPlanId);
  const planName = builder.selectedPlanType === 'custom'
    ? (sanitizeText(profile.customWebsitePlan?.title) || 'Din nettside plan')
    : (findWebsitePlan(builder.selectedPlanId)?.name || sanitizeText(builder.selectedPlanName));
  const legalAcknowledgement = sanitizeCheckoutLegalAcknowledgement(
    builder.legalAcknowledgement,
    defaultCheckoutLegalAcknowledgement(selectedPlanId, planName)
  );
  if (!hasAcceptedCheckoutLegalAcknowledgement(legalAcknowledgement, selectedPlanId)) {
    return res.status(400).json({
      message: checkoutLegalConsentMessage(),
      code: 'legal-consent-required',
    });
  }

  clientPortal.setClientPayment(user.id, {
    status: 'invoice_requested',
    method: 'faktura',
    planId: selectedPlanId,
    planName,
    invoiceRequest: { orgNumber, businessName, invoiceEmail, requestedAt: new Date().toISOString() },
  });

  if (emailLib.canSendEmail()) {
    try {
      await emailLib.sendEmail({
        to: process.env.SALES_NOTIFY_EMAIL || process.env.SMTP_USER || 'contact@asoldi.com',
        subject: `[Asoldi] EHF-faktura forespurt: ${businessName || invoiceEmail}`,
        text: [
          'En kunde har bedt om faktura (EHF).',
          '',
          `Bedrift: ${businessName || '—'}`,
          `Org.nr: ${orgNumber}`,
          `Faktura-e-post: ${invoiceEmail || '—'}`,
          `Plan: ${planName || '—'}`,
          `Konto: ${user.username} (userId ${user.id})`,
        ].join('\n'),
      });
    } catch (error) {
      console.error('Faktura notify email failed:', error?.message || error);
    }
  }

  return res.json({ ok: true });
});

async function handleFirefliesWebhook(req, res) {
  const rawBody = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body || '');
  const auth = authorizeFirefliesWebhook({
    headers: req.headers,
    query: req.query,
    rawBody,
  });
  if (!auth.ok) {
    const message = auth.reason === 'not-configured'
      ? 'Fireflies webhook is not configured.'
      : 'Unauthorized';
    return res.status(auth.status).json({ ok: false, message });
  }

  let payload = {};
  try {
    payload = rawBody ? JSON.parse(rawBody) : {};
  } catch {
    return res.status(400).json({ ok: false, message: 'Invalid JSON' });
  }
  // meeting.bot_joined: the live-join loop learns the bot is in the room (the notify path below ignores it).
  await noteFirefliesBotJoinedWebhook(payload);

  try {
    const result = await notifyFirefliesRecording(payload, readFirefliesWebhookConfig(), firefliesClientDeps());
    console.log(
      `[fireflies] webhook via=${auth.via} sent=${result.sent} reason=${result.reason || ''} id=${result.meetingId || ''} to=${result.to || ''} client=${result.match?.clientId || '-'} (${result.match?.confidence || 'unmatched'})`
    );
    if (result.meetingId && result.reason !== 'ignored-event') {
      if (result.reason !== 'already-notified') {
        // Copy video/audio/transcript to the data dir in the background so the signed URLs can expire safely.
        void persistFirefliesMediaInBackground(result.meetingId);
      }
      try {
        ensureFirefliesMeetLinkBackfill({ force: true });
      } catch (error) {
        console.warn(`[fireflies] meet-link backfill ${sanitizeText(error?.message) || error}`);
      }
    }
    return res.json({ ok: true, ...result });
  } catch (error) {
    console.error('[fireflies] webhook failed', sanitizeText(error?.message) || error);
    return res.status(500).json({ ok: false, message: 'Failed to process Fireflies recording.' });
  }
}

/** Owner account key -> that rep's e-mail (the missing-recording alert goes to the owning rep). */
async function salesOwnerEmailMap() {
  const map = {};
  try {
    const admin = await store.getAdmin();
    const adminKey = admin?.username ? `admin:${admin.username}` : '';
    for (const email of [admin?.fromEmail, admin?.email]) {
      if (adminKey && sanitizeText(email)) map[adminKey] = sanitizeText(email).toLowerCase();
    }
  } catch {
    // ignore
  }
  try {
    const users = await store.getAllUsers();
    for (const user of Array.isArray(users) ? users : []) {
      if (!user?.id) continue;
      // Staff usernames are e-mail addresses; fromEmail is the sender override if set.
      const email = staffMailboxFromProfile(user);
      if (!email) continue;
      // Owner keys follow salesUserOwnerKeys(): sales:<userId> / sales:<username>.
      map[`sales:${user.id}`] = email;
      if (user.username) map[`sales:${user.username}`] = email;
    }
  } catch {
    // ignore
  }
  for (const key of Object.keys(map)) {
    const google = getGoogleCalendarStatus(key);
    if (sanitizeText(google?.googleEmail)) map[key] = sanitizeText(google.googleEmail).toLowerCase();
  }
  return map;
}

/** The record with the stored pin and exclusions, which a fresh Fireflies copy does not carry. */
function withStoredMatchFacts(record = {}) {
  const stored = readStoredFirefliesMeeting(record?.meetingId);
  if (!stored) return record;
  return {
    ...record,
    pin: record.pin ?? stored.pin ?? null,
    excludedClientIds: record.excludedClientIds ?? stored.excludedClientIds ?? [],
  };
}

/**
 * Which client a recording belongs to (lib/fireflies-client-match.js matchMeetingToClients): a person's
 * link first, then the client whose booked Meet room it was recorded in; a room two clients share goes
 * to the one whose booked slot it started in. Clients it was excluded from never get it.
 */
function matchRecordingToClients(record, clients = sales.getSalesClients()) {
  return matchMeetingToClients(withStoredMatchFacts(record), clients, { slotOwner: slotOwnerAmongClients });
}

/** meetingId → the client whose card holds it: client.meetings is the one record of who has a recording. */
function firefliesHolderMap(clients = sales.getSalesClients()) {
  const map = new Map();
  for (const client of clients) {
    for (const row of client.meetings || []) {
      const id = sanitizeText(row.meetingId);
      if (id && !isPlaceholderMeetingId(id) && !map.has(id)) map.set(id, sanitizeText(client.id));
    }
  }
  return map;
}

let firefliesLinkerInstance = null;

/**
 * The one place Fireflies recordings go on and off client cards (lib/fireflies-linking.js): the person,
 * slot, offer-lock and stored-match rules, wired to the sales file and the open offer.
 */
function firefliesLinker() {
  if (!firefliesLinkerInstance) {
    firefliesLinkerInstance = createFirefliesLinker({
      sales,
      stripFromOffer: (clientId, meetingId) => stripMeetingFromClientOffer(clientId, meetingId),
      onWorkshopRecording: (clientId) => scheduleWorkshopProjectDocument(clientId),
      onIterationRecording: (clientId, meetingId) => notePendingIteration({ clientId, meetingId, sales }),
      // Transcript archive and link audit; each writes nothing while its switch is off.
      onLinked: (clientId, meetingId, info) => privacyOnLinked(clientId, meetingId, info),
      onUnlinked: (clientId, meetingId) => privacyOnUnlinked(clientId, meetingId),
    });
  }
  return firefliesLinkerInstance;
}
setFirefliesLinkerProvider(firefliesLinker);

/**
 * Put a Fireflies recording on a client card. Every link path goes through here (webhook, pull,
 * Tilbud paste, calendar session, admin, backfill, watchdog). Returns the client as it is now
 * (unchanged when an automatic link is refused), or null when it does not exist.
 */
function linkFirefliesMeeting(clientId, ref) {
  return firefliesLinker().link(clientId, ref);
}

/** Take a recording off a client card, with its slots, offer and lock. */
function unlinkFirefliesMeetingFromClient(clientId, meetingId) {
  return firefliesLinker().unlink(clientId, meetingId);
}

function firefliesClientDeps() {
  return {
    matchClients: async (record) => matchRecordingToClients(record),
    linkMeeting: async (clientId, ref) => linkFirefliesMeeting(clientId, ref),
  };
}

const firefliesMediaInFlight = new Set();

/**
 * Copy one meeting's video, audio and text to the data dir as its media plan says
 * (lib/fireflies-media.js): a retry fetches fresh signed URLs first, savedAt only when a file
 * is on disk, and the text files once more when the final summary is in.
 */
async function persistFirefliesMediaInBackground(meetingId) {
  const id = sanitizeText(meetingId);
  if (!id || firefliesMediaInFlight.has(id)) return;
  firefliesMediaInFlight.add(id);
  try {
    const result = await saveFirefliesMediaForMeeting(id, {
      readRecord: readStoredFirefliesMeeting,
      refetchRecord: async (meeting) => {
        const fetched = await hydrateFirefliesTranscript(meeting, { apiKey: readFirefliesWebhookConfig().apiKey });
        if (fetched.outcome !== 'fetched') throw fetched.error || new Error('Fireflies gave no transcript.');
        return fetched.record;
      },
      updateMedia: (meeting, media) => updateStoredFirefliesMeeting(meeting, { media }),
      isFinal: (record) => storedMeetingIsFinal(record),
    });
    const media = result.media || {};
    if (!['done', 'waiting', 'no-url', 'empty', 'missing', 'not-a-recording', 'live'].includes(result.status)) {
      console.log(`[fireflies] media id=${id} ${result.status} video=${media.video?.bytes || media.video?.skipped || '-'} audio=${media.audio?.bytes || media.audio?.skipped || '-'}`);
    }
  } catch (error) {
    console.error('[fireflies] media download failed', id, sanitizeText(error?.message) || error);
  } finally {
    firefliesMediaInFlight.delete(id);
  }
}

async function handleFathomWebhook(req, res) {
  const rawBody = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body || '');
  const auth = authorizeFathomWebhook({
    headers: req.headers,
    query: req.query,
    rawBody,
  });
  if (!auth.ok) {
    const message = auth.reason === 'not-configured'
      ? 'Fathom webhook is not configured.'
      : 'Unauthorized';
    return res.status(auth.status).json({ ok: false, message });
  }

  let payload = {};
  try {
    payload = rawBody ? JSON.parse(rawBody) : {};
  } catch {
    return res.status(400).json({ ok: false, message: 'Invalid JSON' });
  }

  try {
    const result = await notifyFathomRecording(payload);
    console.log(
      `[fathom] webhook via=${auth.via} sent=${result.sent} reason=${result.reason || ''} id=${result.recordingId || ''} to=${result.to || ''}`
    );
    return res.json({ ok: true, ...result });
  } catch (error) {
    console.error('[fathom] webhook failed', sanitizeText(error?.message) || error);
    return res.status(500).json({ ok: false, message: 'Failed to email Fathom recording.' });
  }
}

// Verifies the Stripe webhook signature and reconciles subscription state onto
// the client's profile. Registered with a raw body parser before express.json().
async function handleStripeWebhook(req, res) {
  const secret = getWebhookSecret();
  if (!isStripeConfigured() || !secret) {
    return res.status(503).send('Stripe webhook not configured');
  }
  const signature = req.headers['stripe-signature'];
  let event;
  try {
    event = getStripe().webhooks.constructEvent(req.body, signature, secret);
  } catch (error) {
    console.error('Stripe webhook signature verification failed:', error?.message || error);
    return res.status(400).send(`Webhook Error: ${error?.message || 'invalid signature'}`);
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object || {};
        const userId = sanitizeText(session.client_reference_id || session.metadata?.userId);
        if (userId) {
          clientPortal.setClientPayment(userId, {
            status: 'active',
            method: 'card',
            planId: sanitizeText(session.metadata?.planId),
            planName: sanitizeText(session.metadata?.planName),
            amount: Number(session.amount_total ? session.amount_total / 100 : session.metadata?.amount || 0) || 0,
            currency: sanitizeText(session.currency) || getStripeCurrency(),
            stripeCustomerId: sanitizeText(session.customer),
            stripeSubscriptionId: sanitizeText(session.subscription),
            stripeSessionId: sanitizeText(session.id),
            paidAt: new Date().toISOString(),
          });
        }
        // Signing switch: a checkout for an accepted offer signs; any other leaves a next action.
        await signFromStripeCheckout(session).catch((error) => {
          console.error('[signing] stripe checkout', sanitizeText(error?.message) || error);
        });
        break;
      }
      case 'invoice.payment_failed': {
        const invoice = event.data.object || {};
        const profile = clientPortal.getClientProfileByStripeCustomerId(sanitizeText(invoice.customer));
        if (profile) clientPortal.setClientPayment(profile.userId, { status: 'past_due' });
        // Cancellation switch: the delivery state notes the failed payment (nothing while it is off).
        await import('./lib/delivery-lifecycle.js')
          .then((lifecycle) => lifecycle.onPaymentFailed(invoice))
          .catch((error) => console.error('[lifecycle] payment failed', sanitizeText(error?.message) || error));
        break;
      }
      case 'customer.subscription.deleted': {
        const sub = event.data.object || {};
        const profile = clientPortal.getClientProfileByStripeCustomerId(sanitizeText(sub.customer));
        if (profile) {
          clientPortal.setClientPayment(profile.userId, {
            status: 'canceled',
            cancelAtPeriodEnd: false,
            canceledAt: nowIso(),
          });
        }
        // Cancellation switch: the delivery state notes the cancellation (nothing while it is off).
        await import('./lib/delivery-lifecycle.js')
          .then((lifecycle) => lifecycle.onSubscriptionEnded(sub))
          .catch((error) => console.error('[lifecycle] subscription ended', sanitizeText(error?.message) || error));
        break;
      }
      case 'invoice.paid': {
        // Cancellation switch: a paid invoice ends a failed-payment state (nothing while it is off).
        await import('./lib/delivery-lifecycle.js')
          .then((lifecycle) => lifecycle.onPaymentRecovered(event.data.object || {}))
          .catch((error) => console.error('[lifecycle] payment recovered', sanitizeText(error?.message) || error));
        break;
      }
      default:
        break;
    }
  } catch (error) {
    console.error('Stripe webhook handler error:', error?.message || error);
  }

  return res.json({ received: true });
}

/** Live contract for /kunde/tilbud: same article as the sales PDF, rebuilt from current code. */
function portalContractHtml(offer) {
  const stored = offer?.contractHtml || '';
  if (!offer?.salesOfferId || !offer?.salesClientId) return stored;
  const salesOffer = salesOffers.getSalesOfferById(offer.salesOfferId);
  const salesClient = sales.getSalesClientById(offer.salesClientId);
  if (!salesOffer || !salesClient || !offerContractIsAvailable(salesOffer)) return stored;
  try {
    const view = clientWithOfferParty(salesClient, salesOffer, { to: offer.targetEmail });
    return contractHtmlForOffer(salesOffer, view) || stored;
  } catch {
    return stored;
  }
}

function presentPortalAlternatives(offer) {
  if (!offer?.salesOfferId) return [];
  const salesOffer = salesOffers.getSalesOfferById(offer.salesOfferId);
  if (!salesOffers.offerHasDualAlternatives(salesOffer)) return [];
  const alts = salesOffers.normalizeOfferAlternatives(salesOffer.alternatives, salesOffer);
  return alts.map((alt, index) => {
    const product = alt.products[0] || {};
    const unit = alt.billing === 'once' ? 'engang' : '/mnd';
    const price = Number(product.priceExMva) > 0
      ? `${formatKr(product.priceExMva)} eks. mva ${unit}`
      : '';
    return {
      index,
      label: `Tilbud ${index + 1}`,
      name: product.name || `Tilbud ${index + 1}`,
      price,
    };
  });
}

function presentClientOffer(offer) {
  if (!offer) return null;
  const plan = findWebsitePlan(offer.planId);
  const acceptance = offer.acceptance || null;
  const alternatives = presentPortalAlternatives(offer);
  return {
    id: offer.id,
    code: offer.code,
    planId: offer.planId,
    planName: offer.planName || plan?.name || '',
    price: offer.price || plan?.price || '',
    note: offer.note || '',
    previewUrl: offer.previewUrl || '',
    letterHtml: extractOfferLetterBody(offer.letterHtml || ''),
    contractHtml: portalContractHtml(offer),
    accepted: Boolean(acceptance?.acceptedAt),
    acceptedAt: acceptance?.acceptedAt || '',
    alternatives,
    chosenOfferIndex: acceptance?.chosenOfferIndex === 0 || acceptance?.chosenOfferIndex === 1
      ? acceptance.chosenOfferIndex
      : null,
  };
}

function applyOfferPlanToUser(userId, offer) {
  const plan = findWebsitePlan(offer?.planId);
  if (!plan || !userId) return;
  const profile = clientPortal.getClientProfile(userId);
  if (profile?.payment?.status === 'active') return;
  if (profile?.websiteBuilder?.selectedPlanId === plan.id) return;
  clientPortal.setClientSelectedWebsitePlan(userId, {
    id: plan.id,
    name: plan.name,
    price: plan.price,
    type: 'standard',
  });
}

app.get('/api/client/offer', clientAuth, async (req, res) => {
  const user = await store.getUserById(req.client.userId);
  if (!user || user.role !== 'client') return res.status(401).json({ message: 'Unauthorized' });
  let offer = offers.getActiveOfferForUser(clientOfferLookup(user));
  if (!offer) return res.json({ offer: null });
  offer = stampOfferBusiness(hydrateOfferPreviewFromSalesImport(offer, { persist: true }), user);
  applyOfferPlanToUser(user.id, offer);
  return res.json({ offer: presentClientOffer(offer) });
});

async function acceptPortalOfferForUser(offer, user, req, { signingSource = 'portal-accept' } = {}) {
  const salesOffer = offer.salesOfferId ? salesOffers.getSalesOfferById(offer.salesOfferId) : null;
  const dual = salesOffers.offerHasDualAlternatives(salesOffer);
  const choice = salesOffers.parseChosenOfferIndex(req.body?.chosenOfferIndex, dual ? 2 : 1);
  if (!choice.ok) return { error: { status: 400, message: choice.error } };
  let working = offer;
  if (dual && salesOffer) {
    const flattened = salesOffers.flattenOfferToChosen(salesOffer, choice.index);
    if (!flattened) return { error: { status: 400, message: choice.error } };
    salesOffers.updateSalesOffer(salesOffer.id, flattened, { actor: 'client', action: 'chosen-offer' });
    const salesClient = offer.salesClientId ? sales.getSalesClientById(offer.salesClientId) : null;
    const tier = signingTierForOffer(salesClient || {}, { ...salesOffer, ...flattened }, choice.index);
    const plan = tier ? toClientWebsitePlan(tier) : null;
    if (plan) {
      working = offers.updateOffer(offer.id, {
        planId: plan.id,
        planName: plan.name,
        price: plan.price,
      }) || offer;
      applyOfferPlanToUser(user.id, { ...working, planId: plan.id });
    }
  }
  const screen = req.body?.screen && typeof req.body.screen === 'object' ? req.body.screen : {};
  const saved = offers.recordOfferAcceptance(working.id, {
    userId: user.id,
    email: user.username,
    ip: req.ip || req.socket?.remoteAddress || '',
    userAgent: sanitizeText(req.get('user-agent')),
    language: req.body?.language,
    timezone: req.body?.timezone,
    platform: req.body?.platform,
    screen: { width: screen.width, height: screen.height },
    chosenOfferIndex: choice.index,
  });
  if (working.salesClientId) {
    const salesClient = sales.getSalesClientById(working.salesClientId);
    if (salesClient) {
      markClientSoldFromSignedContract(salesClient.id, { fastTrack: true }, {
        source: signingSource,
        offerId: salesOffer?.id || '',
        alternativeIndex: choice.index,
        actor: 'client',
      });
      await contractSigningSettled(salesClient.id);
      linkSalesClientPortalFromAcceptance(sales.getSalesClientById(salesClient.id) || salesClient, {
        userId: user?.id || saved?.acceptance?.userId || '',
        email: user?.username || saved?.acceptance?.email || '',
        acceptedAt: saved?.acceptance?.acceptedAt || '',
      });
      try {
        await storePreviewAcceptedContract(sales.getSalesClientById(salesClient.id) || salesClient, {
          email: user?.username || saved?.acceptance?.email || '',
          acceptedAt: saved?.acceptance?.acceptedAt || '',
        });
      } catch (error) {
        console.error('[signed-contract] preview PDF store failed', salesClient.id, error?.message || error);
      }
    }
  }
  return { offer: saved || working };
}

app.post('/api/client/offer/accept', clientAuth, async (req, res) => {
  const user = await store.getUserById(req.client.userId);
  if (!user || user.role !== 'client') return res.status(401).json({ message: 'Unauthorized' });
  const offer = stampOfferBusiness(offers.getActiveOfferForUser(clientOfferLookup(user)), user);
  if (!offer) return res.status(404).json({ message: 'Fant ingen tilbud på denne kontoen.' });
  const result = await acceptPortalOfferForUser(offer, user, req);
  if (result.error) return res.status(result.error.status).json({ message: result.error.message });
  return res.json({ offer: presentClientOffer(result.offer) });
});

app.post('/api/client/website/existing-code', clientAuth, async (req, res) => {
  const user = await store.getUserById(req.client.userId);
  if (!user || user.role !== 'client') return res.status(401).json({ message: 'Unauthorized' });
  const code = offers.normalizeCode(req.body?.code);
  if (code.length !== 4) {
    return res.status(400).json({ message: 'Koden må være 2 bokstaver og 2 tall (f.eks. AB12).' });
  }
  const offer = offers.getOfferByCode(code);
  if (!offer) {
    return res.status(404).json({ message: 'Fant ingen tilbud med denne koden. Sjekk at koden er riktig.' });
  }
  const claimed = offers.claimOffer(offer.id, {
    userId: user.id,
    email: user.username,
    businessId: clientOfferLookup(user).businessId,
  });
  clientPortal.setClientExistingWebsiteCode(user.id, code);
  const plan = findWebsitePlan(offer.planId);
  if (plan) {
    clientPortal.setClientSelectedWebsitePlan(user.id, {
      id: plan.id,
      name: plan.name,
      price: plan.price,
      type: 'standard',
    });
  }
  const profile = clientPortal.ensureClientProfileForUser(user);
  return res.json({
    profile,
    code,
    offer: claimed || offer,
    redirect: '/kunde/tjenester/nettside/planer',
  });
});

function issueResetTokenForUser(user, req, resetPath) {
  const token = randomBytes(32).toString('base64url');
  resetTokens.saveResetToken(token, user.id, user.username);
  const baseUrl = process.env.APP_URL || `${req.protocol}://${req.get('host')}`;
  const resetUrl = `${baseUrl.replace(/\/$/, '')}${resetPath}?token=${token}`;
  return { token, resetUrl };
}

async function sendForgotPasswordForUser(user, req) {
  const resetPath = passwordResetPathForRole(user?.role);
  if (!resetPath) return { sent: false, reason: 'unsupported-role' };
  const { resetUrl } = issueResetTokenForUser(user, req, resetPath);
  const mail = buildPasswordResetEmail({ role: user.role, resetUrl });
  await emailLib.sendEmail({
    to: user.username,
    subject: mail.subject,
    text: mail.text,
    html: mail.html,
  });
  return { sent: true, resetUrl };
}

async function handleForgotPasswordRequest(req, res, { identity, requireEmail = false } = {}) {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  if (!rateLimitForgotPassword(ip)) {
    return res.status(429).json({ message: 'For mange forespørsler. Prøv igjen om 15 minutter.' });
  }
  const lookup = String(identity || '').trim();
  if (!lookup) {
    return res.status(400).json({ message: requireEmail ? 'Skriv inn en gyldig e-postadresse.' : 'E-post kreves' });
  }
  if (requireEmail && !isValidEmail(lookup)) {
    return res.status(400).json({ message: 'Skriv inn en gyldig e-postadresse.' });
  }
  const user = await store.getUserByUsername(lookup);
  const generic = { ok: true, message: 'Hvis e-posten finnes, sender vi en lenke for tilbakestilling.' };
  if (!user || !canIssuePasswordReset(user.role)) {
    return res.json(generic);
  }
  if (!emailLib.canSendEmail()) {
    return res.status(503).json({ message: 'E-post er ikke konfigurert. Kontakt administrator.' });
  }
  try {
    await sendForgotPasswordForUser(user, req);
  } catch (error) {
    console.error('Forgot password email error:', error?.message || error);
    return res.status(500).json({ message: 'Kunne ikke sende e-post. Prøv igjen senere.' });
  }
  return res.json(generic);
}

app.post('/api/client-auth/check-email', async (req, res) => {
  const email = sanitizeText(req.body?.email || '').toLowerCase();
  if (!email) return res.status(400).json({ message: 'E-post er påkrevd.' });
  const user = await store.getUserByUsername(email);
  if (!user || user.role !== 'client') {
    return res.json({
      exists: false,
      authMethods: ['google', 'facebook', 'direct'],
      directEnabled: true,
    });
  }
  return res.json({
    exists: true,
    authMethods: ['google', 'facebook', 'direct'],
    directEnabled: true,
  });
});

app.post('/api/client-auth/register', async (req, res) => {
  const email = sanitizeText(req.body?.email || '').toLowerCase();
  const password = String(req.body?.password || '');
  if (!email) return res.status(400).json({ message: 'E-post er påkrevd.' });
  if (!password || password.length < 8) {
    return res.status(400).json({ message: 'Passord må være minst 8 tegn.' });
  }
  const existing = await store.getUserByUsername(email);
  if (existing) {
    if (existing.role !== 'client') {
      return res.status(400).json({ message: 'Denne e-posten er allerede registrert med en annen rolle.' });
    }
    return res.status(409).json({ message: 'Konto finnes allerede. Logg inn i stedet.' });
  }
  const created = await store.createUser(email, password, 'client');
  if (!created.ok) {
    return res.status(400).json({ message: created.error || 'Kunne ikke opprette konto.' });
  }
  const token = signToken({ role: 'client', userId: created.user.id, at: Date.now() });
  clientPortal.upsertClientProfile(created.user.id, {
    userId: created.user.id,
    email,
    onboardingComplete: false,
  });
  res.status(201).json({
    token,
    user: {
      id: created.user.id,
      email,
      role: 'client',
    },
  });
});

app.post('/api/client-auth/login', async (req, res) => {
  const email = sanitizeText(req.body?.email || '').toLowerCase();
  const password = String(req.body?.password || '');
  if (!email || !password) {
    return res.status(400).json({ message: 'E-post og passord er påkrevd.' });
  }
  const attempt = beginLogin(loginLimiter, req, res, `client:${email}`);
  if (!attempt) return;
  const result = await store.verifyClient(email, password);
  if (!result.ok) {
    attempt.fail();
    return res.status(401).json({ message: 'Ugyldig e-post eller passord.' });
  }
  attempt.succeed();
  const token = signToken({ role: 'client', userId: result.user.id, at: Date.now() });
  const profile = clientPortal.getClientProfile(result.user.id) || clientPortal.upsertClientProfile(result.user.id, {
    userId: result.user.id,
    email,
    onboardingComplete: false,
  });
  res.json({
    token,
    user: {
      id: result.user.id,
      email,
      role: 'client',
      onboardingComplete: Boolean(profile.onboardingComplete),
    },
  });
});

app.post('/api/client-auth/forgot-password', async (req, res) => {
  return handleForgotPasswordRequest(req, res, {
    identity: normalizeEmail(req.body?.email),
    requireEmail: true,
  });
});

app.post('/api/client-auth/reset-password', async (req, res) => {
  const token = sanitizeText(req.body?.token || '');
  const newPassword = String(req.body?.newPassword || '');
  if (!token || !newPassword) {
    return res.status(400).json({ message: 'Token og nytt passord er påkrevd.' });
  }
  if (newPassword.length < 8) {
    return res.status(400).json({ message: 'Passord må være minst 8 tegn.' });
  }
  const entry = resetTokens.consumeResetToken(token);
  if (!entry) {
    return res.status(400).json({ message: 'Lenken er ugyldig eller utløpt.' });
  }
  const user = await store.getUserById(entry.userId);
  if (!user || user.role !== 'client') {
    return res.status(400).json({ message: 'Lenken tilhører ikke en kundekonto.' });
  }
  const result = await store.updateUserPassword(entry.userId, newPassword);
  if (!result.ok) {
    return res.status(500).json({ message: 'Kunne ikke oppdatere passord.' });
  }
  return res.json({ ok: true, message: 'Passordet er oppdatert. Du kan nå logge inn.' });
});

app.post('/api/auth/forgot-password', async (req, res) => {
  const identity = normalizeEmail(req.body?.email || req.body?.username || '');
  return handleForgotPasswordRequest(req, res, { identity });
});

app.post('/api/auth/reset-password', async (req, res) => {
  const { token, newPassword } = req.body || {};
  if (!token || !newPassword) {
    return res.status(400).json({ message: 'Token og nytt passord kreves' });
  }
  if (newPassword.length < 8) {
    return res.status(400).json({ message: 'Passordet må være minst 8 tegn' });
  }
  const entry = resetTokens.consumeResetToken(token);
  if (!entry) {
    return res.status(400).json({ message: 'Lenken er ugyldig eller utløpt. Be om en ny.' });
  }
  const result = await store.updateUserPassword(entry.userId, newPassword);
  if (!result.ok) {
    return res.status(500).json({ message: 'Kunne ikke oppdatere passord.' });
  }
  res.json({ ok: true, message: 'Passordet er tilbakestilt. Du kan nå logge inn.' });
});

function employeeAuth(req, res, next) {
  const auth = req.headers.authorization;
  const token = auth && auth.startsWith('Bearer ') ? auth.slice(7) : null;
  const payload = token ? verifyToken(token) : null;
  if (!payload || payload.role !== 'employee') {
    return res.status(401).json({ message: 'Unauthorized' });
  }
  req.employee = payload;
  next();
}

function clientAuthV2(req, res, next) {
  const auth = req.headers.authorization;
  const token = auth && auth.startsWith('Bearer ') ? auth.slice(7) : null;
  const payload = token ? verifyToken(token) : null;
  if (!payload || payload.role !== 'client') {
    return res.status(401).json({ message: 'Unauthorized' });
  }
  req.clientUser = payload;
  next();
}

app.get('/api/auth/me', async (req, res) => {
  const auth = req.headers.authorization;
  const token = auth && auth.startsWith('Bearer ') ? auth.slice(7) : null;
  const payload = token ? verifyToken(token) : null;
  const tokenRole = sanitizeText(payload?.role).toLowerCase();
  if (!payload || !['employee', 'sales', 'developer'].includes(tokenRole)) {
    return res.status(401).json({ message: 'Unauthorized' });
  }
  let user = payload.userId ? await store.getUserById(payload.userId) : null;
  if (!user && payload.username) user = await store.getUserByUsername(payload.username);
  if (!user) return res.status(401).json({ message: 'User not found' });
  const liveRole = sanitizeText(user.role).toLowerCase();
  if (!['employee', 'sales', 'developer'].includes(liveRole)) {
    return res.status(403).json({ message: 'Access denied. Staff role required.' });
  }
  const publicUser = store.toPublicUser(user);
  res.json({
    user: {
      id: user.id,
      username: user.username,
      name: publicUser.name,
      fromEmail: publicUser.fromEmail,
      role: liveRole,
      employeeProduct: liveRole === 'employee' ? publicUser.employeeProduct : undefined,
    },
  });
});

app.get('/api/client-auth/me', clientAuthV2, async (req, res) => {
  const user = await store.getUserById(req.clientUser.userId);
  if (!user) return res.status(401).json({ message: 'User not found' });
  if (user.role !== 'client') {
    return res.status(403).json({ message: 'Access denied. Client role required.' });
  }
  const profile = clientPortal.getClientProfile(user.id) || clientPortal.upsertClientProfile(user.id, {
    userId: user.id,
    email: user.username,
    onboardingComplete: false,
  });
  res.json({
    user: {
      id: user.id,
      email: user.username,
      role: user.role,
      onboardingComplete: Boolean(profile.onboardingComplete),
    },
    profile,
  });
});

app.get('/api/client-auth/profile', clientAuthV2, async (req, res) => {
  const user = await store.getUserById(req.clientUser.userId);
  if (!user || user.role !== 'client') return res.status(401).json({ message: 'User not found' });
  const profile = clientPortal.getClientProfile(user.id) || clientPortal.upsertClientProfile(user.id, {
    userId: user.id,
    email: user.username,
    onboardingComplete: false,
  });
  res.json({ profile });
});

app.put('/api/client-auth/profile', clientAuthV2, async (req, res) => {
  const user = await store.getUserById(req.clientUser.userId);
  if (!user || user.role !== 'client') return res.status(401).json({ message: 'User not found' });
  const fullName = sanitizeText(req.body?.fullName || '');
  const businessName = sanitizeText(req.body?.businessName || '');
  const businessOrgNumber = sanitizeText(req.body?.businessOrgNumber || req.body?.organizationNumber || '');
  const position = sanitizeText(req.body?.position || '');
  const source = sanitizeText(req.body?.source || '');
  const onboardingComplete = parseBoolean(req.body?.onboardingComplete, false);

  const profile = clientPortal.upsertClientProfile(user.id, {
    userId: user.id,
    email: user.username,
    fullName,
    businessName,
    businessOrgNumber,
    position,
    source,
    onboardingComplete,
  });
  res.json({ profile });
});

app.get('/api/client-portal/state', clientAuthV2, async (req, res) => {
  const state = clientPortal.getClientPortalState(req.clientUser.userId);
  res.json({ state });
});

app.patch('/api/client-portal/state', clientAuthV2, async (req, res) => {
  const patch = req.body && typeof req.body === 'object' ? req.body : {};
  const state = clientPortal.updateClientPortalState(req.clientUser.userId, patch);
  res.json({ state });
});

registerShopPaymentsRoutes(app, { adminAuth });
registerCmsSsoRoutes(app, { adminAuth, getSiteById: hub.getSiteById, getAllSites: hub.getAllSites });
registerSiteCredentialRoutes(app, { adminAuth, getSiteByKey: hub.getSiteByKey, getSiteById: hub.getSiteById, getAllSites: hub.getAllSites, setTrustedCmsVersion: (id, packageVersion) => hub.updateSite(id, { cms: { packageVersion } }).ok });
registerSafeModeRoutes(app, { adminAuth });
registerDeliveryRoutes(app, { adminAuth, sales, hub, salesOffers });
// Feature tree and cms-spec. Dark until Superadmin switches it on (cms-feature-settings.json).
const cmsFeatures = registerCmsFeatureRoutes(app, {
  adminAuth,
  hub,
  sales,
  makerAuth: requireMakerHost('jobs', { message: 'Unauthorized' }),
});
registerAiAdminRoutes(app, { adminAuth, sales });
// No await here, or anywhere else at the top level of this file or of a module it imports: the
// host loads server.js with require(), which refuses a module graph with a top-level await
// (scripts/server-require-load.test.mjs). Every optional route is registered before this call
// returns, so the routes below it and the page fallback keep their place.
const optionalRoutes = registerOptionalRoutes(app, { adminAuth, makerAuth, salesAuth, developmentAuth, salesOrDevelopmentAuth, clientAuth, sales, hub, salesOffers, salesClients: () => sales.getSalesClientsReadOnly(), getDataDir: getPersistentDataDir, boardItems: (caller) => { const parts = developmentBoardPartsFor(caller); return [...parts.developmentItems, ...parts.previewItems]; } });
// The start-up work the optional route modules returned (loading a store, a registry) used to be
// awaited before the rest of this file ran. Now the file runs to the end and listens at once, and
// the requests that arrive before that work has finished wait for it, as do the background jobs.
// Once it has finished, app.handle is Express's own again. A failure stops the hub, as before.
const expressHandle = app.handle;
const optionalRoutesStarted = optionalRoutes.ready.then(() => {
  app.handle = expressHandle;
}, (error) => {
  console.error('[boot] an optional route module could not start:', error);
  process.exit(1);
});
app.handle = (req, res, next) => {
  optionalRoutesStarted.then(() => expressHandle.call(app, req, res, next));
};

// --- Hub API (public: site config for client CMS)
// The site key is public, so a key lookup gets the public fields only. The client admin contact and
// a pending admin password go to a call with the site's valid credential (lib/site-credentials.js).
app.get('/api/hub/site-config', (req, res) => {
  const siteKey = sanitizeText(req.get('x-site-key') || req.query.site_key);
  const domain = req.query.domain;
  function withGoals(config, key) {
    const { profile } = findProfileForSiteKey(key);
    return { ...config, analyticsGoals: analyticsGoalsFromBank(profile?.clientDataBank, { seoRecord: seoRecordForProfile(profile) }) };
  }
  if (siteKey) {
    const site = hub.getSiteByKey(siteKey);
    if (!site) return res.status(404).json({ message: 'Site not found' });
    const credential = siteCredentialState(req, site, { res });
    const config = hub.getSiteConfig(siteKey, false, { includeAdmin: credential === 'valid', withFeatures: cmsFeatures.siteConfigFeatures });
    if (!config) return res.status(404).json({ message: 'Site not found' });
    res.set('Cache-Control', 'no-store');
    return res.json({ ...withGoals(applyLinkNetworkSiteConfig(config, site), siteKey), blogQueue: blogQueuePublicConfig(site) });
  }
  if (domain) {
    const config = hub.getSiteConfig(domain, true, { withFeatures: cmsFeatures.siteConfigFeatures });
    if (!config) return res.status(404).json({ message: 'Site not found' });
    const site = hub.getSiteByDomain(domain);
    return res.json({ ...withGoals(applyLinkNetworkSiteConfig(config, site), site?.site_key), blogQueue: blogQueuePublicConfig(site) });
  }
  return res.status(400).json({ message: 'Provide site_key or domain' });
});

// Liveness from any caller with the site key of a site that has never enrolled (30 a minute per
// site and address). The version, admin address, name and the pending admin flag are acted on only
// for a heartbeat with the site's valid credential; otherwise they are kept in cms.unverified and
// shown, never used. An enrolled site is marked as seen only by heartbeats with its credential.
const heartbeatLimits = createHeartbeatLimits();
app.post('/api/hub/heartbeat', (req, res) => {
  const siteKey = sanitizeText(req.get('x-site-key') || req.body?.site_key || req.query?.site_key);
  const site = siteKey ? hub.getSiteByKey(siteKey) : null;
  const credential = site ? siteCredentialState(req, site, { res }) : 'not-enrolled';
  if (site) {
    const gate = heartbeatLimits.take({ siteId: site.id, address: publicClientAddress(req), credentialValid: credential === 'valid' });
    if (!gate.ok) {
      res.set('Retry-After', String(gate.retryAfterSec));
      return res.status(429).json({ message: 'Too many requests.' });
    }
  }
  const result = hub.recordHeartbeat(siteKey, {
    packageVersion: sanitizeText(req.body?.packageVersion).slice(0, 40),
    adminUrl: sanitizeText(req.body?.adminUrl).slice(0, 300),
    name: sanitizeText(req.body?.name).slice(0, 120),
    adminApplied: req.body?.adminApplied === true || req.body?.adminApplied === 'true',
    report: req.body,
  }, { verified: credential === 'valid', marksSeen: heartbeatMarksSeen(credential) });
  // The CMS email block is stored only with that site's emailKey. A missing or wrong key leaves it unread.
  if (result.ok && site) noteCmsEmailHeartbeat(req, site);
  if (!result.ok) {
    const status = result.error === 'Site not found' ? 404 : 400;
    return res.status(status).json({ message: result.error });
  }
  return res.json({
    ok: true,
    verified: result.verified === true,
    lastSeenAt: result.site.cms?.lastSeenAt || '',
    packageVersion: result.site.cms?.packageVersion || '',
  });
});

function localBlogBearer(req) {
  const header = String(req.get('authorization') || '');
  const match = header.match(/^Bearer\s+(\S+)/i);
  return match ? match[1].trim() : '';
}

// Client CMS reads only its own service brief. The token is not the site key.
app.get('/api/hub/local-blog-brief', (req, res) => {
  const token = localBlogBearer(req);
  const siteKey = sanitizeText(req.get('x-site-key') || req.query.site_key);
  const site = hub.findSiteByLocalBlogToken(token);
  if (!site || !siteKey || site.site_key !== siteKey) {
    return res.status(401).json({ message: 'Unauthorized' });
  }
  const salesClient = salesClientForSite(site, sales.getSalesClients());
  let profile = salesClient?.portalUserId
    ? clientPortal.getClientProfileByUserId(salesClient.portalUserId)
    : null;
  if (!profile) profile = findProfileForSiteKey(site.site_key).profile;
  return res.json(buildLocalBlogBrief({ site, profile, salesClient }));
});

app.post('/api/hub/sites/:id/local-blog-token', adminAuth, (req, res) => {
  const result = hub.issueLocalBlogToken(req.params.id);
  if (!result.ok) return res.status(404).json({ message: result.error });
  return res.json({
    token: result.token,
    issuedAt: result.site.localBlog?.issuedAt || '',
    site: result.site,
    env: LOCAL_BLOG_ENV,
  });
});

// --- CMS config (for client CMS on this server: lookup by env CMS_SITE_KEY or by Host)
app.get('/api/cms/config', (req, res) => {
  const siteKey = process.env.CMS_SITE_KEY;
  if (siteKey) {
    // An open route: the site key comes from the environment, not from the caller, so no admin data.
    const config = hub.getSiteConfig(siteKey, false, { withFeatures: cmsFeatures.siteConfigFeatures, includeAdmin: false });
    if (config) return res.json(config);
  }
  const host = (req.get('host') || '').split(':')[0];
  const config = hub.getSiteConfig(host, true, { withFeatures: cmsFeatures.siteConfigFeatures });
  if (config) return res.json(config);
  res.json({
    features: { users: true, analytics: false, ecommerce: false, blog: false, socialSync: false, emailMarketing: false, general: false },
    name: 'Site',
    id: null,
    ecommerceCatalogType: null,
    websitePlan: null,
    desiredCmsVersion: null,
    analyticsLevel: 'none',
  });
});

// --- Super-admin: hub sites CRUD (admin only)
app.get('/api/hub/sites', adminAuth, (_req, res) => {
  hub.reconcileDeliveryPhases(sales.getSalesClients());
  res.json(hub.getAllSites());
});

app.post('/api/hub/sites', adminAuth, (req, res) => {
  const { name, domain, site_key, websitePlan, ecommerceCatalogType, githubRepo, features } = req.body || {};
  const site = hub.createSite({
    name: name || 'New site',
    domain: domain || '',
    site_key,
    websitePlan,
    ecommerceCatalogType,
    githubRepo,
    features,
  });
  res.status(201).json(site);
});

app.put('/api/hub/sites/:id', adminAuth, (req, res) => {
  const before = hub.getSiteById(req.params.id);
  const result = hub.updateSite(req.params.id, req.body || {});
  if (!result.ok) return res.status(404).json({ message: result.error });
  // Signing switch, auto: a websitePlan change here makes the site's plan an admin choice.
  res.json(markAdminPlanEdit(before, result.site, { by: req.admin?.username || 'superadmin' }) || result.site);
});

app.get('/api/hub/sites/:id/website-due', adminAuth, (req, res) => {
  const site = hub.getSiteById(req.params.id);
  if (!site) return res.status(404).json({ message: 'Site not found.' });
  const client = findLinkedSalesClient(site, sales.getSalesClients());
  res.json(websiteDueViewForTarget({ client, site }));
});

app.patch('/api/hub/sites/:id/website-due', adminAuth, (req, res) => {
  if (typeof req.body?.dueDate !== 'string') return res.status(400).json({ message: 'Mangler dato.' });
  const dueDate = normalizeDueDate(req.body.dueDate);
  if (String(req.body.dueDate).trim() && !dueDate) return res.status(400).json({ message: 'Ugyldig dato.' });
  const weekendMessage = weekendDueDateMessage(dueDate);
  if (weekendMessage) return res.status(400).json({ message: weekendMessage });
  const site = hub.getSiteById(req.params.id);
  if (!site) return res.status(404).json({ message: 'Site not found.' });
  const saved = persistWebsiteDue({
    siteId: site.id,
    dueDate,
    actor: offerActor(req),
  });
  if (!saved.site && !saved.client) return res.status(404).json({ message: 'Site not found.' });
  res.json(websiteDueViewForTarget(saved));
});

// A new CMS password must have 8+ characters and not be a known default (400 with a Norwegian message).
app.put('/api/hub/sites/:id/client-admin', adminAuth, async (req, res) => {
  const result = await hub.updateClientAdmin(req.params.id, req.body || {});
  if (!result.ok) return res.status(result.status || 404).json({ message: result.error });
  res.json(result.site);
});

app.delete('/api/hub/sites/:id', adminAuth, (req, res) => {
  const result = hub.deleteSite(req.params.id);
  if (!result.ok) return res.status(404).json({ message: result.error });
  res.json({ ok: true });
});

async function resolveImportedSiteRoot(importDir, preferredSiteFolder) {
  return salesPreview.resolveImportedSiteRoot(importDir, preferredSiteFolder);
}

// --- Sales workflow (admin + sales role). Each principal scopes to their own calendar/clients.
app.get('/api/admin/sales/session', salesAuth, (req, res) => {
  res.json({
    ok: true,
    role: req.salesUser.role,
    isAdmin: Boolean(req.salesUser.isAdmin),
    accountKey: req.salesUser.accountKey,
  });
});

app.get('/api/admin/sales/google/status', salesAuth, async (req, res) => {
  res.json(presentCalendarStatus(
    await ensureSharedCalendarTokens(req.salesUser.accountKey),
    req.salesUser
  ));
});

app.get('/api/admin/sales/google/events', salesAuth, async (req, res) => {
  try {
    const weekOffset = Math.max(-8, Math.min(16, Number(req.query?.weekOffset) || 0));
    const week = osloWeekRange(Date.now(), weekOffset);
    const timeMin = sanitizeText(req.query?.timeMin) || week.timeMin;
    const timeMax = sanitizeText(req.query?.timeMax) || week.timeMax;
    const minMs = Date.parse(timeMin);
    const maxMs = Date.parse(timeMax);
    if (!Number.isFinite(minMs) || !Number.isFinite(maxMs) || maxMs <= minMs) {
      return res.status(400).json({ message: 'Ugyldig kalenderperiode.' });
    }
    if (maxMs - minMs > 21 * 24 * 60 * 60 * 1000) {
      return res.status(400).json({ message: 'Kalenderperioden er for lang.' });
    }

    let sources = [];
    let viewingOwn = false;
    let workshopCalendar = false;
    let emptyMessage = '';
    let ownerFilter = '';

    if (isAdminBoardCalendarQuery(req.query)) {
      workshopCalendar = true;
      const keys = findConnectedCalendarAccountKeysByGoogleEmail(DAMIAN_WORKSHOP_CALENDAR_EMAIL);
      const accountKey = resolveAdminBoardCalendarAccountKey({
        connectedKeys: keys,
        viewerAccountKey: req.salesUser.accountKey,
      });
      const viewerIsDamian = adminBoardViewerIsDamianMailbox({
        accountKey: req.salesUser.accountKey,
        username: req.salesUser.username,
      });
      viewingOwn = viewerIsDamian;
      emptyMessage = 'damian@asoldi.com er ikke koblet til Google Calendar. Koble den kontoen for å se ukekalenderen. Innlogget selgers kalender brukes ikke her.';
      if (!accountKey) {
        return res.json({
          connected: false,
          accountKey: '',
          googleEmail: DAMIAN_WORKSHOP_CALENDAR_EMAIL,
          googleEmails: [],
          events: [],
          days: week.days,
          weekOffset,
          timeMin,
          timeMax,
          workshopCalendar: true,
          isOwnCalendar: viewerIsDamian,
          warnings: [],
          message: emptyMessage,
        });
      }
      await ensureSharedCalendarTokens(accountKey);
      sources = [{ accountKey, googleEmail: DAMIAN_WORKSHOP_CALENDAR_EMAIL }];
    } else {
      const requestedOwner = sanitizeText(req.query?.ownerId);
      ownerFilter = requestedOwner;
      if (
        req.salesUser.isAdmin
        && requestedOwner
        && requestedOwner !== 'unassigned'
      ) {
        const allowed = await resolveAssignableSalesOwnerId(requestedOwner, req.salesUser);
        if (!allowed) {
          return res.status(400).json({ message: 'Ugyldig selger for kalender.' });
        }
      }
      sources = resolveSalesCalendarWeekSources({
        actorAccountKey: req.salesUser.accountKey,
        isAdmin: Boolean(req.salesUser.isAdmin),
        ownerId: requestedOwner,
        connectedSources: listConnectedAsoldiCalendarSources(),
      });
      for (const source of sources) {
        await ensureSharedCalendarTokens(source.accountKey);
      }
      viewingOwn = sources.length === 1
        && sources[0]?.accountKey === sanitizeText(req.salesUser.accountKey);
      const combinedTeam = Boolean(req.salesUser.isAdmin)
        && (!requestedOwner || requestedOwner === 'unassigned');
      emptyMessage = combinedTeam
        ? 'Ingen selger har koblet Google Calendar ennå. Hver selger kobler sin egen Google-konto i profilen.'
        : viewingOwn
          ? 'Koble Google Calendar for å se møter og handlinger her. Bruk Koble Google Calendar i profilen.'
          : 'Denne selgeren har ikke koblet Google Calendar ennå.';
    }

    let listed;
    try {
      listed = await withDeadline(
        loadSalesCalendarWeek({ sources, timeMin, timeMax }),
        7000,
        'calendar-events-timeout'
      );
    } catch {
      listed = {
        connected: false,
        events: [],
        warnings: ['Kunne ikke hente kalenderen akkurat nå.'],
      };
    }
    if (!workshopCalendar) {
      if (!req.salesUser.isAdmin) ownerFilter = sanitizeText(req.salesUser.accountKey);
      const clients = sales.getSalesClients();
      listed.events = overlaySalesMeetingsOnEvents(
        overlaySalesInboxMeetOnEvents(listed.events || [], clients),
        clients,
        { timeMin, timeMax, ownerId: ownerFilter }
      );
      if ((listed.events || []).length) listed.connected = true;
    }
    const timeoutWarning = (listed.warnings || []).find((row) => /lang tid/i.test(row)) || '';
    return res.json({
      ...listed,
      days: week.days,
      weekOffset,
      timeMin,
      timeMax,
      workshopCalendar,
      isOwnCalendar: viewingOwn,
      message: listed.connected ? timeoutWarning : emptyMessage,
    });
  } catch (error) {
    return res.json({
      connected: false,
      events: [],
      warnings: ['Kunne ikke hente kalenderen akkurat nå.'],
      message: error.message || 'Failed to load calendar events.',
    });
  }
});

app.get('/api/admin/sales/google/embed', salesAuth, async (req, res) => {
  try {
    // Local token file only. prepareSalesCalendarEmbed builds the iframe URL
    // from the stored Google email. Do not list events, free-busy, ACLs, or
    // patch visibility here — those Google calls hung Node and surfaced as
    // ERR_HTTP2_PROTOCOL_ERROR on Admin and Sales.
    if (isAdminBoardCalendarQuery(req.query)) {
      const keys = findConnectedCalendarAccountKeysByGoogleEmail(DAMIAN_WORKSHOP_CALENDAR_EMAIL);
      const accountKey = resolveAdminBoardCalendarAccountKey({
        connectedKeys: keys,
        viewerAccountKey: req.salesUser.accountKey,
      });
      const viewerIsDamian = adminBoardViewerIsDamianMailbox({
        accountKey: req.salesUser.accountKey,
        username: req.salesUser.username,
      });
      if (!accountKey) {
        return res.json({
          connected: false,
          accountKey: '',
          googleEmail: DAMIAN_WORKSHOP_CALENDAR_EMAIL,
          embedUrl: '',
          shareWarning: '',
          workshopCalendar: true,
          isOwnCalendar: viewerIsDamian,
          message: 'damian@asoldi.com er ikke koblet til Google Calendar. Koble den kontoen for å se ukekalenderen. Innlogget selgers kalender brukes ikke her.',
        });
      }
      const status = await ensureSharedCalendarTokens(accountKey);
      if (!status.connected) {
        return res.json({
          connected: false,
          accountKey,
          googleEmail: status.googleEmail || DAMIAN_WORKSHOP_CALENDAR_EMAIL,
          embedUrl: '',
          shareWarning: '',
          workshopCalendar: true,
          isOwnCalendar: viewerIsDamian,
          message: 'damian@asoldi.com er ikke koblet til Google Calendar. Koble den kontoen for å se ukekalenderen. Innlogget selgers kalender brukes ikke her.',
        });
      }
      const embed = await prepareSalesCalendarEmbed(accountKey);
      return res.json({
        ...embed,
        connected: true,
        accountKey,
        workshopCalendar: true,
        isOwnCalendar: viewerIsDamian,
        message: '',
      });
    }
    const requestedOwner = sanitizeText(req.query?.ownerId);
    const accountKey = resolveSalesCalendarPreviewAccountKey({
      actorAccountKey: req.salesUser.accountKey,
      isAdmin: Boolean(req.salesUser.isAdmin),
      ownerId: requestedOwner,
    });
    if (
      req.salesUser.isAdmin
      && requestedOwner
      && requestedOwner !== 'unassigned'
      && accountKey === requestedOwner
    ) {
      const allowed = await resolveAssignableSalesOwnerId(requestedOwner, req.salesUser);
      if (!allowed) {
        return res.status(400).json({ message: 'Ugyldig selger for kalender.' });
      }
    }
    const status = await ensureSharedCalendarTokens(accountKey);
    const viewingOwn = accountKey === sanitizeText(req.salesUser.accountKey);
    if (!status.connected) {
      return res.json({
        connected: false,
        accountKey,
        googleEmail: status.googleEmail,
        googleName: status.googleName,
        embedUrl: '',
        shareWarning: '',
        message: viewingOwn
          ? 'Koble Google Calendar for å se ukekalenderen her. Meeting bookers ser fortsatt bare opptatt.'
          : 'Denne selgeren har ikke koblet Google Calendar ennå.',
      });
    }
    const embed = await prepareSalesCalendarEmbed(accountKey);
    return res.json({
      ...embed,
      connected: true,
      accountKey,
      message: viewingOwn ? '' : '',
    });
  } catch (error) {
    return res.status(500).json({ message: error.message || 'Failed to load calendar embed.' });
  }
});

app.get('/api/admin/sales/google/workshop-availability', salesAuth, async (req, res) => {
  try {
    const weekOffset = Math.max(-8, Math.min(16, Number(req.query?.weekOffset) || 0));
    const week = osloWeekRange(Date.now(), weekOffset);
    if (SALES_WEEK_CALENDAR_DISABLED) {
      return res.json({
        connected: false,
        googleEmail: DAMIAN_WORKSHOP_CALENDAR_EMAIL,
        accountKey: '',
        days: week.days,
        timeMin: week.timeMin,
        timeMax: week.timeMax,
        busy: [],
        message: 'Kalenderen er slått av midlertidig.',
      });
    }
    const keys = findConnectedCalendarAccountKeysByGoogleEmail(DAMIAN_WORKSHOP_CALENDAR_EMAIL);
    if (!keys.length) {
      return res.json({
        connected: false,
        googleEmail: DAMIAN_WORKSHOP_CALENDAR_EMAIL,
        accountKey: '',
        days: week.days,
        timeMin: week.timeMin,
        timeMax: week.timeMax,
        busy: [],
        message: 'damian@asoldi.com er ikke koblet til Google Calendar. Koble den kontoen for å se ledig tid. Selgerens kalender brukes ikke her.',
      });
    }
    const accountKey = keys[0];
    await ensureSharedCalendarTokens(accountKey);
    const listed = await withDeadline(
      queryWorkshopFreeBusy(accountKey, {
        timeMin: week.timeMin,
        timeMax: week.timeMax,
      }),
      7000,
      'calendar-freebusy-timeout'
    );
    return res.json({
      connected: true,
      accountKey,
      googleEmail: listed.googleEmail || DAMIAN_WORKSHOP_CALENDAR_EMAIL,
      days: week.days,
      timeMin: week.timeMin,
      timeMax: week.timeMax,
      busy: listed.busy,
      message: '',
    });
  } catch (error) {
    return res.status(500).json({ message: error.message || 'Failed to load workshop availability.' });
  }
});

app.get('/api/admin/sales/google/auth-url', salesAuth, (req, res) => {
  try {
    const state = buildOAuthState(req.salesUser.accountKey);
    const authUrl = createGoogleCalendarAuthUrl(state);
    res.json({ authUrl, state });
  } catch (error) {
    res.status(500).json({ message: error.message || 'Failed to create Google auth URL.' });
  }
});

app.get('/api/admin/sales/google/oauth/callback', async (req, res) => {
  const code = sanitizeText(req.query.code);
  const state = sanitizeText(req.query.state);
  const accountKey = consumeOAuthState(state);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (accountKey === null) {
    return res.status(400).send(renderGoogleCalendarOAuthResultHtml({
      ok: false,
      error: 'Invalid or expired OAuth state.',
    }));
  }
  try {
    const siblings = await resolveSiblingCalendarAccountKeys(accountKey);
    const status = await exchangeGoogleCalendarCode(code, accountKey, siblings);
    const mailbox = sanitizeText(status?.googleEmail).toLowerCase();
    if (mailbox.endsWith('@asoldi.com')) {
      rememberCalendarAccountEmail(accountKey, mailbox);
      const mailboxSiblings = await resolveSiblingCalendarAccountKeys(`admin:${mailbox}`);
      if (mailboxSiblings.length) shareGoogleCalendarToken(`admin:${mailbox}`, mailboxSiblings);
    }
    // Meetings whose sync failed while the login was gone go out now.
    void retryFailedCalendarSyncs({ force: true }).catch(() => {});
    return res.send(renderGoogleCalendarOAuthResultHtml({
      ok: true,
      googleEmail: sanitizeText(status?.googleEmail),
      googleName: sanitizeText(status?.googleName),
      tokenUpdatedAt: sanitizeText(status?.tokenUpdatedAt),
    }));
  } catch (error) {
    return res.status(500).send(renderGoogleCalendarOAuthResultHtml({
      ok: false,
      error: String(error.message || error || 'Google Calendar connection failed.'),
    }));
  }
});

app.post('/api/admin/sales/maker-tunnel/start', salesAuth, async (req, res) => {
  const targetUrl = sanitizeText(req.body?.targetUrl || req.body?.websiteMakerLocalUrl || DEFAULT_MAKER_LOCAL_URL);
  try {
    const tunnel = await restartMakerTunnel(targetUrl);
    res.json({
      ok: true,
      tunnelUrl: tunnel.url,
      websiteMakerBaseUrl: tunnel.url,
      targetUrl: tunnel.targetUrl,
      startedAt: tunnel.startedAt,
    });
  } catch (error) {
    res.status(httpStatusFromError(error, 500)).json({ message: error.message || 'Failed to start Website Maker tunnel.' });
  }
});

app.get('/api/admin/sales/maker-tunnel/status', salesAuth, (_req, res) => {
  res.json({
    ok: true,
    running: Boolean(makerTunnelProcess && !makerTunnelProcess.killed),
    tunnelUrl: makerTunnelUrl,
    websiteMakerBaseUrl: makerTunnelUrl,
    targetUrl: makerTunnelTargetUrl,
    startedAt: makerTunnelStartedAt,
  });
});

// GET does nothing but check the callback token: 401 without a valid one, { ok: true } with it.
// The post-deploy check reads the 401 (scripts/post-deploy-check.mjs); after a token rotation the
// Maker or the operator can check a pasted token this way. Before this route the GET was answered
// by GET /api/admin/sales/:id (staff login, so 401 without one and 404 with one).
app.get('/api/admin/sales/maker-status-callback', requireMakerHost('callback'), (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  return res.json({ ok: true });
});

app.post('/api/admin/sales/maker-status-callback', requireMakerHost('callback'), async (req, res) => {
  const event = sanitizeText(req.body?.event) || 'run.step.updated';
  if (event === 'run.dev.updated') {
    // Developer-agent progress is reported through the dev-report routes; it never reaches the client sync or the preview push.
    res.setHeader('Cache-Control', 'no-store');
    return res.status(202).json({ ok: true, ignored: true });
  }
  if (event === 'run.client-bundle.updated' && req.body?.bundle) {
    // The same portal write as /api/internal/maker/client-bundle: a host token needs that scope too.
    if (!makerAuth.hostScopeAllows(req, res, 'client-bundle')) return;
    const seo = seoPushResponseFields(await recordPlanSummaryFromPush(sanitizeText(req.body?.salesClientId), req.body.bundle?.keywordPlanSummary, { sales }));
    const result = applyMakerBundleToPortal({
      portalUserId: sanitizeText(req.body?.portalUserId),
      salesClientId: sanitizeText(req.body?.salesClientId),
      businessId: sanitizeText(req.body?.businessId),
      email: sanitizeText(req.body?.email),
      bundle: req.body.bundle,
      runId: sanitizeText(req.body?.runId),
      publicPreviewUrl: sanitizeText(req.body?.publicPreviewUrl),
      tunnelUrl: sanitizeText(req.body?.tunnelUrl),
    });
    if (!result.ok) return res.status(result.status || 400).json({ message: result.message, ...seo });
    return res.json({ ...result, ...seo });
  }
  const runId = sanitizeText(req.body?.runId);
  const salesClientId = sanitizeText(req.body?.salesClientId);
  const callbackStatus = sanitizeText(req.body?.status);
  const handoff = req.body?.handoff && typeof req.body.handoff === 'object' ? req.body.handoff : {};
  const fields = req.body?.fields && typeof req.body.fields === 'object' ? req.body.fields : {};

  let client = salesClientId ? sales.getSalesClientById(salesClientId) : null;
  if (!client && runId) {
    client = sales.getSalesClients().find((entry) => sanitizeText(entry?.makerRun?.runId) === runId) || null;
  }
  if (!client) {
    return res.status(404).json({ message: 'No matching sales client for callback.' });
  }

  const nextRunId = runId || sanitizeText(client.makerRun?.runId);
  if (!nextRunId) {
    return res.status(400).json({ message: 'runId is required.' });
  }

  const linkedRunId = sanitizeText(client.makerRun?.runId);
  // A Maker run can carry the wrong salesClientId (reused workspace, test on
  // another business). Never retarget this client's linked run / copy / name
  // from a callback whose runId is not the one Sales already has open.
  if (linkedRunId && linkedRunId !== nextRunId) {
    return res.json({
      ok: true,
      ignored: true,
      reason: 'callback-run-does-not-match-linked-run',
      linkedRunId,
      callbackRunId: nextRunId,
    });
  }

  // LLM facade: the Maker's AI spend for this run (makerRun.aiSpend; GET /api/admin/ai/spend adds it up).
  if (event === 'run.ai.spend') {
    const spend = applyRunAiSpendCallback({ sales, client, runId: nextRunId, body: req.body });
    return res.status(spend.status).json(spend.body);
  }

  // Maker delivery events are stored on makerRun while development.makerEvents is 'record'.
  // With the switch off they take the step-status path below, as before.
  if (isMakerDeliveryEvent(event) && makerEventsRecording()) {
    return res.json(recordMakerDeliveryEvent({ event, body: req.body || {}, client, sales, runId: nextRunId }));
  }

  // Maker → Sales field sync (links + core parameters edited in Website Maker).
  if (event === 'run.fields.updated') {
    const links = fields.quickFillLinks && typeof fields.quickFillLinks === 'object' ? fields.quickFillLinks : {};
    const detailsPatch = normalizeSalesDetailLinks(
      {
        instagramUrl: sanitizeText(links.instagramProfile ?? fields.instagramUrl),
        facebookUrl: sanitizeText(links.facebookProfile ?? fields.facebookUrl),
        proffUrl: sanitizeText(links.proffLink ?? fields.proffUrl),
        googleBusinessProfile: sanitizeText(
          links.googleBusinessProfile ?? fields.googleBusinessProfile ?? client.details?.googleBusinessProfile
        ),
        otherLinks: sanitizeText(client.details?.otherLinks),
      },
      client.details || {}
    );
    const clientPatch = {
      details: detailsPatch,
    };
    if (Object.prototype.hasOwnProperty.call(fields, 'businessName')) {
      clientPatch.businessName = sanitizeText(fields.businessName) || client.businessName;
    }
    if (Object.prototype.hasOwnProperty.call(fields, 'industry')) {
      const nextIndustry = sanitizeText(fields.industry);
      if (nextIndustry) clientPatch.industry = nextIndustry;
    }
    if (Object.prototype.hasOwnProperty.call(fields, 'phone')) {
      clientPatch.contactPhone = sanitizeText(fields.phone);
    }
    if (Object.prototype.hasOwnProperty.call(fields, 'email')) {
      // Maker draft email is the public website address, not the sales contact.
      clientPatch.websiteEmail = normalizeStoredWebsiteEmail(
        fields.email,
        client.contactEmail
      );
    }
    if (Object.prototype.hasOwnProperty.call(fields, 'address')) {
      const nextAddress = sanitizeText(fields.address);
      if (nextAddress || Object.prototype.hasOwnProperty.call(fields, 'address')) {
        clientPatch.meetingPlace = nextAddress;
      }
    }
    if (Object.prototype.hasOwnProperty.call(fields, 'websiteDomain')) {
      const mirrored = websiteUrlFromDomain(fields.websiteDomain);
      clientPatch.websiteDomain = mirrored ? new URL(mirrored).hostname.replace(/^www\./, '') : '';
    }
    const updatedClient = sales.updateSalesClient(client.id, clientPatch);
    const makerPatch = {
      runId: nextRunId,
      industry: sanitizeText(updatedClient?.industry || client.industry),
      createdAt: sanitizeText(client.makerRun?.createdAt) || new Date().toISOString(),
      statusUpdatedAt: new Date().toISOString(),
      fieldsSyncedAt: new Date().toISOString(),
    };
    if (sanitizeText(fields.templateSetId)) {
      makerPatch.templateSetId = sanitizeText(fields.templateSetId);
    }
    if (sanitizeText(fields.quickFillCompletedAt)) {
      makerPatch.quickFillCompletedAt = sanitizeText(fields.quickFillCompletedAt);
    }
    if (sanitizeText(fields.mediaGatherCompletedAt)) {
      makerPatch.mediaGatherCompletedAt = sanitizeText(fields.mediaGatherCompletedAt);
    }
    const updated = sales.setSalesMakerRun(client.id, makerPatch);
    return res.json({ ok: true, event, client: updated, fieldsApplied: true });
  }

  if (event === 'run.golive.updated') {
    const domain = sanitizeSalesWebsiteDomain(req.body?.domain || req.body?.hubSite?.domain || client.websiteDomain);
    const siteKey = sanitizeText(req.body?.siteKey || req.body?.hubSite?.site_key);
    const liveUrl = sanitizeText(req.body?.liveUrl);
    const githubRepo = sanitizeText(req.body?.githubRepo || req.body?.hubSite?.githubRepo);
    const goLiveStatus = sanitizeText(req.body?.status).toLowerCase();
    const hubName = sanitizeText(req.body?.hubSite?.name || client.businessName);
    // Signing switch: a schema-2 callback (status only) for a client the switch covers.
    const goLiveV2 = goLiveCallbackV2(req.body || {}, client);
    let site = goLiveV2 ? await goLiveV2.linkSite({ siteKey, domain, githubRepo, name: hubName }) : null;
    if (!goLiveV2 && goLiveStatus === 'ready' && (siteKey || domain)) {
      site = hub.createSite({
        name: hubName || domain || 'New client',
        domain,
        site_key: siteKey,
        githubRepo,
        deliveryPhase: 'development',
      });
      if (site?.id) {
        const patched = hub.updateSite(site.id, {
          githubRepo,
          deliveryPhase: site.development?.nettsideFerdig ? 'client' : 'development',
        });
        if (patched.ok) site = patched.site;
      }
    }
    const clientPatch = {};
    if (domain) clientPatch.websiteDomain = domain;
    if ((goLiveV2 || goLiveStatus === 'ready') && site) {
      clientPatch.hubSite = {
        siteKey: site.site_key,
        domain: site.domain,
        id: site.id,
        createdAt: site.createdAt,
        liveUrl: liveUrl || (site.domain ? `https://${site.domain}` : ''),
        githubRepo: site.cms?.githubRepo || githubRepo,
      };
    }
    const updatedClient = Object.keys(clientPatch).length
      ? sales.updateSalesClient(client.id, clientPatch)
      : client;
    const makerBaseUrl = resolveWebsiteMakerBaseUrl('', updatedClient || client);
    const linked = buildMakerRunLinks(makerBaseUrl, nextRunId, handoff);
    const patch = {
      runId: nextRunId,
      industry: sanitizeText(updatedClient?.industry || client.industry),
      createdAt: sanitizeText(client.makerRun?.createdAt) || new Date().toISOString(),
      statusUpdatedAt: new Date().toISOString(),
    };
    if (sanitizeText(linked.dashboardUrl)) patch.dashboardUrl = linked.dashboardUrl;
    if (sanitizeText(linked.previewUrl)) patch.previewUrl = linked.previewUrl;
    if (sanitizeText(linked.exportPath)) patch.exportPath = linked.exportPath;
    if (sanitizeText(linked.latestReadyStep)) patch.latestReadyStep = linked.latestReadyStep;
    if (sanitizeText(linked.latestStepStatus)) patch.latestStepStatus = linked.latestStepStatus;
    else if (callbackStatus) patch.latestStepStatus = callbackStatus;
    if (sanitizeText(linked.intakeStatus)) patch.intakeStatus = linked.intakeStatus;
    const updated = sales.setSalesMakerRun((updatedClient || client).id, patch);
    if (goLiveV2) {
      const recorded = goLiveV2.record(updated);
      return res.json({ ok: true, event, client: recorded, site, live: goLiveStatus === 'ready', goLive: recorded?.makerRun?.goLive || null });
    }
    return res.json({ ok: true, event, client: updated, site, live: goLiveStatus === 'ready' });
  }

  const makerBaseUrl = resolveWebsiteMakerBaseUrl('', client);
  const linked = buildMakerRunLinks(makerBaseUrl, nextRunId, handoff);
  const patch = {
    runId: nextRunId,
    industry: sanitizeText(client.industry || client.makerRun?.industry),
    createdAt: sanitizeText(client.makerRun?.createdAt) || new Date().toISOString(),
    statusUpdatedAt: new Date().toISOString(),
  };
  if (sanitizeText(linked.dashboardUrl)) patch.dashboardUrl = linked.dashboardUrl;
  if (sanitizeText(linked.previewUrl)) patch.previewUrl = linked.previewUrl;
  if (sanitizeText(linked.exportPath)) patch.exportPath = linked.exportPath;
  if (sanitizeText(linked.latestReadyStep)) patch.latestReadyStep = linked.latestReadyStep;
  if (sanitizeText(linked.latestStepStatus)) patch.latestStepStatus = linked.latestStepStatus;
  else if (callbackStatus) patch.latestStepStatus = callbackStatus;
  if (sanitizeText(linked.intakeStatus)) patch.intakeStatus = linked.intakeStatus;
  Object.assign(patch, makerProgressPatchFromHandoff(handoff));

  // This branch answers an authenticated Maker callback, so it may carry the developer agent's step tokens.
  const updated = sales.setSalesMakerRun(client.id, patch, { devSteps: true });
  if (sanitizeText(patch.latestReadyStep) && resolveProdAdminBaseUrl()) {
    void syncSalesClientFromMakerRun({
      client: updated || client,
      runId: nextRunId,
      step: 'latest',
      siteFolder: (updated || client).businessName || 'site',
    })
      .then((syncResult) => maybePushImportedPreviewToProduction(syncResult))
      .catch((error) => {
        console.warn('[sales-preview] callback publish failed:', sanitizeText(error?.message) || error);
      });
  }
  return res.json({ ok: true, event, client: updated });
});

app.get('/api/admin/sales/laptop-previews', salesAuth, (req, res) => {
  const all = sales.getSalesClients();
  const owned = req.salesUser.isAdmin
    ? all
    : all.filter((client) => canAccessSalesClient(req, client));
  const items = owned
    .filter((client) => !sales.isSsuSalesProduct(client.product))
    .map((client) => buildLaptopPreviewEntry(client))
    .filter(Boolean)
    .sort((a, b) => String(a.businessName || '').localeCompare(String(b.businessName || ''), 'nb'));
  res.json({
    ok: true,
    publicOrigin: PUBLIC_SALES_ORIGIN,
    boardUrl: `${PUBLIC_SALES_ORIGIN}/previews`,
    items,
  });
});

app.get('/api/admin/sales/preview-backfill', salesAuth, (req, res) => {
  const all = sales.getSalesClients();
  const owned = req.salesUser.isAdmin
    ? all
    : all.filter((client) => canAccessSalesClient(req, client));
  const clients = owned
    .filter((client) => clientNeedsPublicPreviewSnapshot(client))
    .map((client) => ({
      id: client.id,
      businessName: sanitizeText(client.businessName) || 'Unnamed business',
      runId: sanitizeText(client.makerRun?.runId),
      makerPreviewUrl: sanitizeText(client.makerRun?.previewUrl),
      publicPreviewUrl: getPublicSalesPreviewUrl(client.id),
    }));
  res.json({
    ok: true,
    count: clients.length,
    clients,
  });
});

// Debug: list the files stored for a client's public preview snapshot.
app.get('/api/admin/sales/:id/preview-files', salesOrMakerRead, async (req, res) => {
  const client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });
  const base = join(SALES_IMPORTS_ROOT, client.id);
  const files = [];
  async function walk(dir, prefix) {
    if (files.length >= 800) return;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (files.length >= 800) return;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(join(dir, entry.name), rel);
      } else {
        const stats = await fs.stat(join(dir, entry.name)).catch(() => null);
        files.push({ path: rel, size: stats?.size || 0 });
      }
    }
  }
  await walk(base, '');
  res.json({
    ok: true,
    importRoot: sanitizeText(client.websiteImport?.importRoot),
    count: files.length,
    files,
  });
});

app.post('/api/admin/sales/preview-send-emails', salesAuth, async (req, res) => {
  if (!req.salesUser?.isAdmin) {
    return res.status(403).json({ message: 'Only admin can send preview emails.' });
  }
  if (!emailLib.canSendEmail()) {
    return res.status(400).json({ message: salesEmailFailureMessage('smtp-not-configured') });
  }
  const to = sanitizeText(req.body?.to || 'daracha777@gmail.com').toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    return res.status(400).json({ message: 'A valid preview recipient is required.' });
  }
  const sender = await resolveSalesSenderForAccount(req.salesUser);
  const requested = Array.isArray(req.body?.variants) ? req.body.variants : null;
  const allVariants = [
    { kind: 'thank-you', mode: 'online' },
    { kind: 'thank-you', mode: 'in-person' },
    { kind: 'reminder-3d', mode: 'online' },
    { kind: 'reminder-3d', mode: 'in-person' },
    { kind: 'reminder-24h', mode: 'online' },
    { kind: 'reminder-24h', mode: 'in-person' },
    { kind: 'reminder-1h', mode: 'online' },
    { kind: 'reminder-1h', mode: 'in-person' },
    { kind: 'workshop', mode: 'online' },
    { kind: 'workshop-sms-ring', mode: 'online' },
  ];
  const variants = requested
    ? allVariants.filter((variant) => requested.some((item) => {
      const kind = sanitizeText(typeof item === 'string' ? item : item?.kind);
      const mode = sanitizeText(typeof item === 'string' ? '' : item?.mode);
      return kind === variant.kind && (!mode || mode === variant.mode);
    }))
    : allVariants;
  if (!variants.length) {
    return res.status(400).json({ message: 'No preview variants selected.' });
  }
  const sent = [];
  try {
    for (const variant of variants) {
      const isWorkshop = variant.kind === 'workshop' || variant.kind === 'workshop-sms-ring';
      const client = isWorkshop
        ? getSalesWorkshopPreviewClient({
          contactEmail: to,
          contactPerson: 'Damian',
          businessName: 'Asoldi',
          format: variant.kind === 'workshop-sms-ring' ? 'sms-ring' : 'mote',
        })
        : getSalesEmailPreviewClient({
          meetingMode: variant.mode,
          contactEmail: to,
          contactPerson: 'Damian',
          businessName: 'Asoldi',
        });
      const composed = composeEmailForClient(client, variant.kind, null, {
        sender,
        attachInvite: false,
      }).message;
      const subject = `[Forhåndsvisning] ${composed.subject}`;
      await emailLib.sendEmail({
        to,
        from: composed.from,
        replyTo: composed.replyTo,
        subject,
        text: composed.text,
        html: composed.html,
        attachments: composed.attachments,
      });
      sent.push({ kind: variant.kind, mode: variant.mode, subject });
    }
    return res.json({ ok: true, to, sent });
  } catch (error) {
    return res.status(500).json({
      message: formatSmtpSendError(error),
      sent,
    });
  }
});

let salesListCache = { key: '', rows: null };

/**
 * Sales, offers, inbox-bot and live-join revisions: a new inbox item or a recording state shows without waiting
 * for another sales write. liveRecordings also move with the clock near a meeting.
 */
function salesListCacheKey() {
  return `${sales.salesDataRevision()}:${salesOffers.offersDataRevision()}:${inboxStoreRevision()}:${liveRecordingsRevision()}`;
}

function cachedSalesListRows() {
  const key = salesListCacheKey();
  if (salesListCache.key === key && Array.isArray(salesListCache.rows)) return salesListCache.rows;
  const offersByClient = salesOffers.latestOffersByClient();
  const storedMap = readStoredFirefliesMeetingMap();
  const rows = sales.getSalesClients().map((client) => {
    const offer = offersByClient.get(sanitizeText(client.id)) || null;
    return { ...jsonSalesClient(client, storedMap), offerStatus: offer ? offer.status : '' };
  });
  salesListCache = {
    key: salesListCacheKey(),
    rows,
  };
  return rows;
}

app.post('/api/admin/sales/refresh-upcoming-links', salesAuth, async (req, res) => {
  if (!req.salesUser?.isAdmin) {
    return res.status(403).json({ message: 'Only admin can refresh sales links.' });
  }
  const requestedIds = new Set(
    (Array.isArray(req.body?.clientIds) ? req.body.clientIds : [])
      .map((entry) => sanitizeText(entry))
      .filter(Boolean)
  );
  const targets = sales.getSalesClients().filter((client) => {
    if (requestedIds.size && !requestedIds.has(sanitizeText(client.id))) return false;
    return isUpcomingSalesClient(client);
  }).slice(0, requestedIds.size ? 32 : 5);
  const results = [];
  const fillOne = async (client) => {
    try {
      const agent = await runInfokortAgent(client);
      const updated = agent?.ok && agent.submission
        ? applyInfokortResult(client.id, agent.submission, { current: client })
        : client;
      return {
        id: client.id,
        businessName: client.businessName,
        instagramUrl: sanitizeText(updated?.details?.instagramUrl),
        facebookUrl: sanitizeText(updated?.details?.facebookUrl),
        websiteDomain: sanitizeText(updated?.websiteDomain),
        googleBusinessProfile: sanitizeText(updated?.details?.googleBusinessProfile),
        industry: sanitizeText(updated?.industry),
        brief: sanitizeText(updated?.clientBrief?.short),
        reasons: {
          infokort: agent?.ok ? `rounds-${agent.rounds}` : sanitizeText(agent?.skipped) || 'no-submit',
        },
      };
    } catch (error) {
      return {
        id: client.id,
        businessName: client.businessName,
        error: sanitizeText(error?.message) || 'link refresh failed',
      };
    }
  };
  for (let i = 0; i < targets.length; i += 4) {
    results.push(...await Promise.all(targets.slice(i, i + 4).map(fillOne)));
  }
  res.json({ ok: true, count: results.length, results });
});

app.get('/api/admin/sales', salesOrMakerRead, async (req, res) => {
  const all = cachedSalesListRows();
  const productFilter = sanitizeText(req.query?.product).toLowerCase();
  if (req.makerHostRead) {
    // A Maker host reads the client rows only: no calendar, sender or owner list.
    const rows = productFilter === 'asoldi' || productFilter === 'ssu'
      ? all.filter((client) => sales.normalizeSalesProduct(client.product) === productFilter)
      : all;
    return res.json({ clients: rows, isAdmin: false });
  }
  const owned = req.salesUser.isAdmin
    ? all
    : all.filter((client) => canAccessSalesClient(req, client));
  const filtered =
    productFilter === 'asoldi' || productFilter === 'ssu'
      ? owned.filter((client) => sales.normalizeSalesProduct(client.product) === productFilter)
      : owned;
  const clients = filtered;
  const calendar = presentCalendarStatus(
    await ensureSharedCalendarTokens(req.salesUser.accountKey),
    req.salesUser
  );
  const sender = await resolveSalesSenderForAccount(req.salesUser);
  const payload = {
    clients,
    calendar,
    sender,
    isAdmin: Boolean(req.salesUser.isAdmin),
    products: {
      asoldi: owned.filter((client) => sales.normalizeSalesProduct(client.product) === 'asoldi').length,
      ssu: owned.filter((client) => sales.normalizeSalesProduct(client.product) === 'ssu').length,
    },
  };
  if (req.salesUser.isAdmin) {
    payload.owners = await listSalesOwnerOptions(req.salesUser);
    payload.inboxPendingContracts = pendingContractCount();
  }
  res.json(payload);
});

app.get('/api/admin/sales/client-search', salesAuth, async (req, res) => {
  const query = sanitizeText(req.query?.q).toLowerCase();
  const allUsers = await store.getAllUsers();
  const clientUsers = allUsers.filter((entry) => entry.role === 'client');
  const queryTerms = query
    .split(/\s+/)
    .map((term) => term.trim())
    .filter(Boolean);
  const results = clientUsers
    .map((entry) => {
      const profile = clientPortal.getClientProfile(entry.id);
      return {
        userId: entry.id,
        email: sanitizeText(entry.username).toLowerCase(),
        name: sanitizeText(profile?.name),
        businessName: sanitizeText(profile?.businessName),
        createdAt: entry.createdAt,
      };
    })
    .sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime())
    .filter((entry) => {
      if (!queryTerms.length) return true;
      const haystack = `${entry.email} ${entry.name.toLowerCase()} ${entry.businessName.toLowerCase()}`;
      return queryTerms.every((term) => haystack.includes(term));
    })
    .slice(0, 25);
  res.json({ users: results });
});

app.get('/api/admin/sales/offers', salesAuth, (req, res) => {
  const all = offers.listOffers();
  const visible = req.salesUser.isAdmin
    ? all
    : all.filter((entry) => salesUserOwnerKeys(req.salesUser).has(sanitizeText(entry.ownerId)));
  const list = visible.map((entry) => hydrateOfferPreviewFromSalesImport(entry, { persist: true }));
  res.json({ offers: list });
});

app.post('/api/admin/sales/backfill-products', salesAuth, (req, res) => {
  if (!req.salesUser?.isAdmin) {
    return res.status(403).json({ message: 'Only admin can backfill sales products.' });
  }
  const forceFromList = parseBoolean(req.body?.forceFromList, true);
  const summary = sales.backfillSalesClientProducts({ forceFromList });
  return res.json({ ok: true, ...summary });
});

app.post('/api/admin/sales/backfill-booking-facts', salesAuth, async (req, res) => {
  if (!req.salesUser?.isAdmin) {
    return res.status(403).json({ message: 'Only admin can backfill booking facts.' });
  }
  const summary = await backfillSalesBookingFacts({ force: parseBoolean(req.body?.force, false) });
  return res.json({ ok: true, ...summary });
});

app.post('/api/admin/sales/reassign-baard-farkas', salesAuth, async (req, res) => {
  if (!req.salesUser?.isAdmin) {
    return res.status(403).json({ message: 'Only admin can reassign these sales clients.' });
  }
  const dryRun = parseBoolean(req.body?.dryRun, true);
  try {
    const users = await store.getAllUsers();
    const plan = planBaardFarkasReassign(sales.getSalesClients(), users);
    if (plan.error) return res.status(400).json({ ok: false, message: plan.error });
    let applied = { total: 0, updated: 0 };
    if (!dryRun) {
      applied = sales.applySilentOwnerPatches(baardFarkasPatchEntries(plan));
    }
    return res.json({
      ok: true,
      dryRun,
      cutoffYmd: plan.cutoffYmd,
      alexander: plan.alexander,
      damianOwnerKey: plan.damianOwnerKey,
      toAlexander: plan.toAlexander.length,
      toDamian: plan.toDamian.length,
      updated: dryRun ? 0 : applied.updated,
      movedToAlexander: plan.toAlexander,
      movedToDamian: plan.toDamian,
    });
  } catch (error) {
    return res.status(500).json({
      ok: false,
      message: sanitizeText(error?.message) || 'Failed reassigning Bård leads.',
    });
  }
});

app.get('/api/admin/sales/email-audit', salesAuth, (req, res) => {
  const all = sales.getSalesClients();
  const visible = req.salesUser.isAdmin
    ? all
    : all.filter((client) => canAccessSalesClient(req, client));
  res.json(buildSalesEmailAudit(visible));
});

app.post('/api/admin/sales/apply-contact-corrections', salesAuth, (req, res) => {
  if (!req.salesUser?.isAdmin) {
    return res.status(403).json({ message: 'Only admin can apply bundled contact corrections.' });
  }
  const createMissing = parseBoolean(req.body?.createMissing, true);
  const summary = applyConfiguredSalesContactCorrections({ createMissing });
  return res.json({
    ok: true,
    ...summary,
  });
});

app.post('/api/admin/sales/backfill-links', salesAuth, async (req, res) => {
  if (!req.salesUser?.isAdmin) {
    return res.status(403).json({ message: 'Only admin can run sales link backfill.' });
  }
  try {
    const dryRun = parseBoolean(req.body?.dryRun, false);
    const onlyMissing = parseBoolean(req.body?.onlyMissing, true);
    const repairLeadLinks = parseBoolean(req.body?.repairLeadLinks, true);
    const requestedLimit = Number(req.body?.limit ?? SALES_LINK_BACKFILL_LIMIT);
    const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
      ? Math.max(1, Math.min(2000, Math.trunc(requestedLimit)))
      : 0;
    const requestedIds = Array.isArray(req.body?.clientIds)
      ? req.body.clientIds.map((entry) => sanitizeText(entry)).filter(Boolean)
      : [];

    const allClients = sales.getSalesClients();
    const selectedClients = requestedIds.length
      ? allClients.filter((client) => requestedIds.includes(sanitizeText(client.id)))
      : allClients;
    const result = await backfillExistingSalesClientLinks({
      clients: selectedClients,
      onlyMissing,
      dryRun,
      limit,
      repairLeadLinks,
    });

    return res.json({
      ok: true,
      dryRun,
      onlyMissing,
      repairLeadLinks,
      limit,
      requestedClientIds: requestedIds.length,
      ...result,
    });
  } catch (error) {
    return res.status(httpStatusFromError(error, 500)).json({
      ok: false,
      message: sanitizeText(error?.message) || 'Failed backfilling sales links.',
    });
  }
});

app.post('/api/admin/sales/backfill-calendar', salesAuth, async (req, res) => {
  if (!req.salesUser?.isAdmin) {
    return res.status(403).json({ message: 'Only admin can run sales calendar backfill.' });
  }
  try {
    const dryRun = parseBoolean(req.body?.dryRun, true);
    const requestedLimit = Number(req.body?.limit ?? 0);
    const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
      ? Math.max(1, Math.min(5000, Math.trunc(requestedLimit)))
      : 0;
    const productFilter = sanitizeText(req.body?.product).toLowerCase();
    const actorAccountKey = sanitizeText(req.salesUser.accountKey);
    const notifyAttendees = parseBoolean(req.body?.notifyAttendees, false);
    const repairUpcoming = parseBoolean(req.body?.repairUpcoming, true);
    const sendMissingConfirmations = parseBoolean(req.body?.sendMissingConfirmations, true);
    const repairOwnerMeet = parseBoolean(req.body?.repairOwnerMeet, true);
    const requestedMaxActions = Number(req.body?.maxActions ?? 0);
    const maxActions = Number.isFinite(requestedMaxActions) && requestedMaxActions > 0
      ? Math.max(1, Math.min(40, Math.trunc(requestedMaxActions)))
      : 0;
    const clientIds = Array.isArray(req.body?.clientIds)
      ? req.body.clientIds.map((id) => sanitizeText(id)).filter(Boolean).slice(0, 80)
      : [];
    const result = await backfillMissingSalesCalendarEvents({
      dryRun,
      limit,
      actorAccountKey,
      productFilter: productFilter === 'asoldi' || productFilter === 'ssu' ? productFilter : '',
      notifyAttendees,
      repairUpcoming,
      sendMissingConfirmations,
      repairOwnerMeet,
      clientIds,
      maxActions,
    });
    return res.json({
      ok: true,
      dryRun,
      limit,
      productFilter: productFilter || null,
      actorAccountKey,
      ...result,
    });
  } catch (error) {
    return res.status(httpStatusFromError(error, 500)).json({
      ok: false,
      message: sanitizeText(error?.message) || 'Failed backfilling sales calendar events.',
    });
  }
});

app.post('/api/admin/sales/backfill-meet-host', salesAuth, async (req, res) => {
  if (!req.salesUser?.isAdmin) {
    return res.status(403).json({ message: 'Only admin can run Meet host backfill.' });
  }
  try {
    const dryRun = parseBoolean(req.body?.dryRun, true);
    const actorAccountKey = sanitizeText(req.salesUser.accountKey);
    const requestedMaxActions = Number(req.body?.maxActions ?? 0);
    const maxActions = Number.isFinite(requestedMaxActions) && requestedMaxActions > 0
      ? Math.max(1, Math.min(40, Math.trunc(requestedMaxActions)))
      : 0;
    const clientIds = Array.isArray(req.body?.clientIds)
      ? req.body.clientIds.map((id) => sanitizeText(id)).filter(Boolean).slice(0, 80)
      : [];
    const result = await backfillMissingSalesCalendarEvents({
      dryRun,
      actorAccountKey,
      repairUpcoming: false,
      sendMissingConfirmations: false,
      repairOwnerMeet: true,
      clientIds,
      maxActions,
    });
    return res.json({
      ok: true,
      dryRun,
      actorAccountKey,
      ...result,
    });
  } catch (error) {
    return res.status(httpStatusFromError(error, 500)).json({
      ok: false,
      message: sanitizeText(error?.message) || 'Failed backfilling owner-hosted Meets.',
    });
  }
});

app.post('/api/admin/sales/backfill-meeting-times', salesAuth, async (req, res) => {
  if (!req.salesUser?.isAdmin) {
    return res.status(403).json({ message: 'Only admin can run meeting-time backfill.' });
  }
  try {
    const dryRun = parseBoolean(req.body?.dryRun, true);
    const sendConfirmations = parseBoolean(req.body?.sendConfirmations, !dryRun);
    const sms = dryRun
      ? { scanned: sales.getSalesClients().length, updated: 0, dryRun: true }
      : sales.backfillSmsRemindersToMeeting();
    const named = dryRun
      ? sales.previewNamedMeetingTimeBackfills()
      : sales.applyNamedMeetingTimeBackfills();
    const confirmations = [];
    if (!dryRun) {
      for (const row of named.details || []) {
        if (row.status === 'unmatched' || !row.clientId) continue;
        let client = sales.getSalesClientById(row.clientId);
        if (!client) continue;
        const previous = {
          ...client,
          meetingAt: row.fromMeetingAt,
          agreedTime: Boolean(row.fromMeetingAt),
        };
        const syncResult = await maybeSyncCalendar(client, previous, {
          notifyAttendees: true,
          actorAccountKey: client.ownerId || req.salesUser.accountKey,
        });
        client = syncResult.client || client;
        const thankYou = sendConfirmations
          ? await sendSalesThankYou(client, {
              force: true,
              actorAccountKey: client.ownerId || req.salesUser.accountKey,
              salesUser: salesUserFromAccountKey(client.ownerId) || req.salesUser,
            })
          : { sent: false, reason: 'skipped', client };
        if (thankYou?.client) client = thankYou.client;
        console.log(
          `[mail] backfill thank-you id=${sanitizeText(client.id)} name=${sanitizeText(client.businessName)} sent=${Boolean(thankYou?.sent)} reason=${sanitizeText(thankYou?.reason)} from=${sanitizeText(thankYou?.from)} to=${sanitizeText(client.contactEmail)} meetingAt=${sanitizeText(client.meetingAt)}`
        );
        confirmations.push({
          clientId: client.id,
          businessName: client.businessName,
          meetingAt: client.meetingAt,
          calendarEventId: client.calendar?.eventId || '',
          thankYouSent: Boolean(thankYou?.sent),
          thankYouReason: thankYou?.reason || '',
          warnings: [...(syncResult.warnings || []), ...(thankYou?.warnings || [])],
        });
      }
    }
    return res.json({
      ok: true,
      dryRun,
      sendConfirmations: Boolean(sendConfirmations && !dryRun),
      sms,
      named,
      confirmations,
    });
  } catch (error) {
    return res.status(httpStatusFromError(error, 500)).json({
      ok: false,
      message: sanitizeText(error?.message) || 'Failed backfilling meeting times.',
    });
  }
});

app.post('/api/admin/sales/backfill-integrity', salesAuth, async (req, res) => {
  if (!req.salesUser?.isAdmin) {
    return res.status(403).json({ message: 'Only admin can run sales integrity backfill.' });
  }
  try {
    const dryRun = parseBoolean(req.body?.dryRun, true);
    const onlyMissingLinks = parseBoolean(req.body?.onlyMissingLinks, true);
    const requestedLimit = Number(req.body?.limit ?? 0);
    const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
      ? Math.max(1, Math.min(5000, Math.trunc(requestedLimit)))
      : 0;
    const effectiveBaseUrl =
      sanitizeText(req.body?.baseUrl) ||
      sanitizeText(process.env.PUBLIC_API_BASE_URL) ||
      resolveRequestBaseUrl(req) ||
      '';
    const result = await runSalesDataIntegrityBackfill({
      dryRun,
      limit,
      baseUrl: effectiveBaseUrl,
      onlyMissingLinks,
    });
    return res.json({
      ok: true,
      dryRun,
      limit,
      onlyMissingLinks,
      ...result,
    });
  } catch (error) {
    return res.status(httpStatusFromError(error, 500)).json({
      ok: false,
      message: sanitizeText(error?.message) || 'Failed running sales integrity backfill.',
    });
  }
});

app.get('/api/admin/sales/meeting-map', salesAuth, async (req, res) => {
  const all = sales.getSalesClients();
  const visible = req.salesUser.isAdmin
    ? all
    : all.filter((client) => canAccessSalesClient(req, client));

  const productFilter = sales.normalizeSalesProduct(req.query?.product, { allowEmpty: true });
  const scoped = productFilter
    ? visible.filter((client) => sales.normalizeSalesProduct(client.product) === productFilter)
    : visible;

  const uniquePlaces = collectUniqueSalesMapPlaces(scoped);
  const geocodedByKey = new Map();
  const pendingKeys = [];
  for (const [key, place] of uniquePlaces.entries()) {
    const cached = await geocodeMeetingPlace(place, { allowNetwork: false });
    if (cached && Number.isFinite(Number(cached.latitude)) && Number.isFinite(Number(cached.longitude))) {
      geocodedByKey.set(key, cached);
      continue;
    }
    if (cached === null) {
      geocodedByKey.set(key, null);
      continue;
    }
    pendingKeys.push(key);
  }

  let networkLookups = 0;
  for (const key of pendingKeys) {
    if (networkLookups >= SALES_MEETING_GEOCODE_MAX_PER_REQUEST) break;
    const place = uniquePlaces.get(key);
    const geocoded = await geocodeMeetingPlace(place, { allowNetwork: true });
    networkLookups += 1;
    if (geocoded && Number.isFinite(Number(geocoded.latitude)) && Number.isFinite(Number(geocoded.longitude))) {
      geocodedByKey.set(key, geocoded);
    } else if (geocoded === null) {
      geocodedByKey.set(key, null);
    }
  }

  let unresolvedCount = 0;
  let pendingCount = 0;
  let missingAddressCount = 0;
  const pins = [];
  for (const client of scoped) {
    const resolved = resolveSalesClientMapQuery(client);
    if (!resolved?.query) {
      unresolvedCount += 1;
      missingAddressCount += 1;
      continue;
    }
    if (resolved.source === 'businessName') missingAddressCount += 1;
    const key = normalizeMeetingPlaceKey(resolved.query);
    const geocoded = geocodedByKey.get(key);
    if (!geocoded) {
      if (geocoded === null) unresolvedCount += 1;
      else pendingCount += 1;
      continue;
    }
    pins.push({
      clientId: client.id,
      businessName: sanitizeText(client.businessName),
      contactPerson: sanitizeText(client.contactPerson),
      meetingPlace: resolved.label,
      locationSource: resolved.source,
      meetingAt: sanitizeText(client.meetingAt),
      meetingMode: normalizeMeetingMode(client.meetingMode),
      status: sanitizeText(client.status) || 'active',
      latitude: geocoded.latitude,
      longitude: geocoded.longitude,
    });
  }

  const now = Date.now();
  const timestampFor = (value = '') => {
    const time = Date.parse(String(value || ''));
    return Number.isFinite(time) ? time : null;
  };
  pins.sort((a, b) => {
    const timeA = timestampFor(a.meetingAt);
    const timeB = timestampFor(b.meetingAt);
    if (timeA === null && timeB === null) return a.businessName.localeCompare(b.businessName, 'nb-NO');
    if (timeA === null) return -1;
    if (timeB === null) return 1;
    const aPast = timeA < now;
    const bPast = timeB < now;
    if (aPast !== bPast) return aPast ? 1 : -1;
    return aPast ? timeB - timeA : timeA - timeB;
  });

  void warmSalesGeocodeCache();

  res.json({
    pins,
    unresolvedCount,
    pendingCount,
    totalCandidates: scoped.length,
    missingAddressCount,
  });
});

app.get('/api/admin/sales/:id', salesAuth, (req, res) => {
  let client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });
  client = clientAfterFirefliesBackfill(client);
  res.json({ client: jsonSalesClient(client) });
});

async function workshopNeedsMakerFetch(client) {
  // Maker events: the live Maker run first; a fresh materials snapshot of the linked run stands in only
  // when that fetch fails (and only while development.makerEvents is 'record').
  return makerRunFetchWithMaterials(client, async (runId) => {
    const websiteMakerBaseUrl = resolveWebsiteMakerBaseUrl('', client);
    if (!websiteMakerBaseUrl) return { failed: true };
    try {
      const run = await fetchMakerRunRecord({ websiteMakerBaseUrl, runId });
      return { run };
    } catch {
      return { failed: true };
    }
  });
}

async function loadDeskNeedLines(client, templateKey = '') {
  if (!isDataInnsamlingEmailTemplate(templateKey)) return [];
  // With the gate on and emails.preWorkshop.lines 'gate', the gate's grouped lines; else null.
  const gateLines = await gateMailLinesFor(client).catch(() => null);
  if (gateLines) return gateLines;
  try {
    const document = await loadWorkshopNeedsDocument(client, {
      fetchMakerRun: await workshopNeedsMakerFetch(client),
    });
    return openNeedLines(document);
  } catch {
    return [];
  }
}

app.get('/api/admin/sales/:id/workshop-needs', salesAuth, async (req, res) => {
  if (!req.salesUser?.isAdmin) {
    return res.status(403).json({ message: 'Only admin can open the workshop need-list.' });
  }
  const client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  try {
    const document = await loadWorkshopNeedsDocument(client, {
      fetchMakerRun: await workshopNeedsMakerFetch(client),
    });
    res.json(document);
  } catch (error) {
    res.status(error.status || 500).json({ message: error.message || 'Failed to load workshop needs.' });
  }
});

app.patch('/api/admin/sales/:id/workshop-needs', salesAuth, async (req, res) => {
  if (!req.salesUser?.isAdmin) {
    return res.status(403).json({ message: 'Only admin can edit the workshop need-list.' });
  }
  const client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  try {
    patchWorkshopNeedLine(client.id, {
      lineId: req.body?.lineId,
      checked: req.body?.checked,
      wording: req.body?.wording,
    });
    const document = await loadWorkshopNeedsDocument(client, {
      fetchMakerRun: await workshopNeedsMakerFetch(client),
    });
    res.json(document);
  } catch (error) {
    res.status(error.status || 500).json({ message: error.message || 'Failed to update workshop needs.' });
  }
});

registerInternalProfileRoutes(app, { salesAuth, sales, getDataDir: getPersistentDataDir });
app.get('/api/admin/sales/:id/workshop-guide', salesAuth, (req, res) => {
  handleWorkshopGuideRequest(req, res);
});

function recordingContentTypeForPath(filePath = '') {
  const ext = String(path.extname(filePath || '')).toLowerCase();
  if (ext === '.wav') return 'audio/wav';
  if (ext === '.mp3') return 'audio/mpeg';
  if (ext === '.m4a') return 'audio/mp4';
  if (ext === '.ogg') return 'audio/ogg';
  if (ext === '.flac') return 'audio/flac';
  return 'application/octet-stream';
}

async function resolveLocalRecordingAsset(targetPathname = '') {
  let decoded = '';
  try {
    decoded = decodeURIComponent(String(targetPathname || ''));
  } catch {
    return '';
  }
  const stripped = decoded.replace(/^[/\\]+/, '');
  if (!stripped) return '';
  const normalized = path.normalize(stripped);
  if (!normalized || normalized.startsWith('..') || normalized.includes(`..${path.sep}`)) {
    return '';
  }

  const roots = [
    path.resolve(MYPHONER_AUDIO_DIR),
    path.resolve(MYPHONER_RECORDINGS_DIR),
    path.resolve(distPath),
    path.resolve(__dirname, 'public'),
    path.resolve(getPersistentDataDir()),
    ...extraMyphonerAudioDirs(),
  ];

  // Allow /myphoner-recordings/<file> to resolve from the persistent recordings dir.
  if (normalized.replace(/\\/g, '/').startsWith('myphoner-recordings/')) {
    roots.unshift(path.resolve(getPersistentDataDir()));
  }

  for (const root of roots) {
    const candidate = path.resolve(root, normalized);
    if (!candidate.startsWith(root)) continue;
    try {
      const stats = await fs.stat(candidate);
      if (stats.isFile()) return candidate;
    } catch {
      // Keep trying other roots.
    }
  }

  const baseName = path.basename(normalized);
  if (baseName && LOCAL_RECORDING_EXTENSIONS.has(path.extname(baseName).toLowerCase())) {
    for (const dir of [MYPHONER_AUDIO_DIR, MYPHONER_RECORDINGS_DIR, ...extraMyphonerAudioDirs()]) {
      const managed = path.resolve(dir, baseName);
      if (!managed.startsWith(path.resolve(dir))) continue;
      try {
        const stats = await fs.stat(managed);
        if (stats.isFile()) return managed;
      } catch {
        // ignore
      }
    }
  }
  return '';
}

function recordingUrlForStream(rawUrl = '', req) {
  const raw = sanitizeText(rawUrl);
  if (!raw) return '';
  const absolute = normalizeAbsoluteHttpUrl(raw);
  if (absolute) return absolute;
  if (/^\/(myphoner-audio|myphoner-recordings)\//i.test(raw)) {
    const appBase = normalizeHttpBaseUrl(process.env.APP_URL || `${req.protocol}://${req.get('host')}`);
    return appBase ? `${appBase}${raw}` : '';
  }
  return raw;
}

async function streamClientRecording(req, res, client) {
  const myphonerConfig = myphonerApi.getMyPhonerConfig();
  const myphonerHost = sanitizeText(myphonerConfig?.subdomain)
    ? `${sanitizeText(myphonerConfig.subdomain).toLowerCase()}.myphoner.com`
    : '';
  const appBase = normalizeHttpBaseUrl(process.env.APP_URL || `${req.protocol}://${req.get('host')}`);
  let appHost = '';
  try {
    if (appBase) appHost = new URL(appBase).host.toLowerCase();
  } catch {
    appHost = '';
  }
  const prepared = prepareRecordingStream({
    rawUrl: recordingUrlForStream(clientRecordingUrl(client), req),
    myphonerHost,
    appHost,
    requestHost: sanitizeText(req.get('host')).toLowerCase(),
  });
  if (!prepared.ok) {
    const payload = { message: prepared.message };
    if (prepared.status === 404) {
      payload.reason = sanitizeText(client?.myphoner?.latestRecordingSyncReason || '');
    }
    return res.status(prepared.status).json(payload);
  }

  const { recordingUrl, target, isMyphonerHost } = prepared;
  const localAssetPath = await resolveLocalRecordingAsset(target.pathname);
  if (localAssetPath) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', recordingContentTypeForPath(localAssetPath));
    return res.sendFile(localAssetPath);
  }

  const headers = { Accept: '*/*' };
  if (isMyphonerHost) {
    if (!myphonerApi.isMyPhonerConfigured(myphonerConfig)) {
      return res.status(503).json({ message: 'Myphoner integration is not configured.' });
    }
    headers.Authorization = `Token "${myphonerConfig.apiKey}"`;
  }

  try {
    const upstream = await fetch(recordingUrl, {
      method: 'GET',
      headers,
      redirect: 'follow',
    });
    if (!upstream.ok) {
      const body = await upstream.text().catch(() => '');
      return res.status(upstream.status).json({
        message: sanitizeText(body) || `Failed fetching recording (${upstream.status}).`,
      });
    }

    const contentType = sanitizeText(upstream.headers.get('content-type')) || 'audio/mpeg';
    const contentLengthRaw = upstream.headers.get('content-length');
    const contentLength = Number(contentLengthRaw);
    const payload = Buffer.from(await upstream.arrayBuffer());
    const payloadHead = payload.subarray(0, 256).toString('utf8');
    if (/text\/html/i.test(contentType) || /^\s*<(!DOCTYPE|html|head|body)\b/i.test(payloadHead)) {
      return res.status(404).json({
        message: 'Recording file is missing on the server.',
      });
    }
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', contentType);
    if (Number.isFinite(contentLength) && contentLength > 0) {
      res.setHeader('Content-Length', String(contentLength));
    }
    return res.send(payload);
  } catch (error) {
    return res.status(502).json({
      message: sanitizeText(error?.message) || 'Failed streaming recording.',
    });
  }
}

// Streams the latest synced call recording through this backend so the Sales UI
// can play audio inline without relying on direct third-party CORS/browser auth.
app.get('/api/admin/sales/:id/recording', salesAuth, async (req, res) => {
  const client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });
  return streamClientRecording(req, res, client);
});

async function deleteSalesClientWithCleanup(existing, actorAccountKey = '') {
  if (existing?.calendar?.eventId) {
    try {
      const deleteKey =
        sanitizeText(existing.calendar?.accountKey) ||
        resolveCalendarSyncAccountKey({
          ownerId: existing.ownerId || '',
          actorAccountKey,
          previousAccountKey: existing.calendar?.accountKey || '',
        });
      await deleteMeetingEvent(existing.calendar.eventId, deleteKey, existing.calendar?.calendarId
        ? { calendarId: existing.calendar.calendarId }
        : {});
    } catch {
      // Ignore remote cleanup failures; deletion in local sales store still proceeds.
    }
  }
  if (existing?.websiteImport?.importRoot) {
    const importBase = join(SALES_IMPORTS_ROOT, existing.id);
    await fs.rm(importBase, { recursive: true, force: true }).catch(() => {});
  }
  return sales.deleteSalesClient(existing.id);
}

app.post('/api/admin/sales/bulk', salesAuth, async (req, res) => {
  const action = sanitizeText(req.body?.action).toLowerCase();
  const allowed = new Set(['assign', 'delete', 'not-sold', 'secondary', 'restore', 'send-welcome', 'send-reminder']);
  if (!allowed.has(action)) {
    return res.status(400).json({ message: 'Unknown bulk action.' });
  }
  const clientIds = [...new Set(
    (Array.isArray(req.body?.clientIds) ? req.body.clientIds : [])
      .map((id) => sanitizeText(id))
      .filter(Boolean)
  )];
  if (!clientIds.length) return res.status(400).json({ message: 'Select at least one client.' });
  if (clientIds.length > 200) return res.status(400).json({ message: 'Select at most 200 clients at a time.' });
  if (action === 'assign' && !req.salesUser?.isAdmin) {
    return res.status(403).json({ message: 'Only admin can assign sales clients.' });
  }

  let ownerId = '';
  if (action === 'assign') {
    ownerId = await resolveAssignableSalesOwnerId(req.body?.ownerId, req.salesUser);
    if (!ownerId) {
      return res.status(400).json({ message: 'Choose a sales rep to send the clients to.' });
    }
  }

  const reason = sanitizeText(req.body?.reason);
  const secondaryInterest = normalizeSecondaryInterest(req.body?.interest || req.body?.secondaryInterest);
  if (action === 'secondary' && !secondaryInterest) {
    return res.status(400).json({ message: 'Velg Redesign, Consulting eller et sekundært produkt.' });
  }
  const reminderKind = normalizeSalesReminderKind(req.body?.kind || req.body?.reminderKind || '24h');
  const summary = {
    action,
    attempted: clientIds.length,
    updated: 0,
    deleted: 0,
    skipped: 0,
    failed: 0,
    errors: [],
  };

  for (const id of clientIds) {
    const existing = sales.getSalesClientById(id);
    if (!existing || !canAccessSalesClient(req, existing)) {
      summary.skipped += 1;
      continue;
    }
    try {
      if (action === 'assign') {
        const assigned = sales.updateSalesClient(id, {
          ownerId,
          ...assignmentStampForOwnerChange(existing.ownerId, ownerId),
        });
        if (!assigned) throw new Error('Failed assigning owner.');
        const synced = await maybeSyncCalendar(assigned, existing, {
          notifyAttendees: false,
          actorAccountKey: assigned.ownerId,
        });
        await autoSendThankYouFromOwner(synced.client || assigned, {
          existing,
          ownerJustAssigned: true,
        });
        summary.updated += 1;
      } else if (action === 'delete') {
        const ok = await deleteSalesClientWithCleanup(existing, req.salesUser.accountKey);
        if (!ok) throw new Error('Failed deleting client.');
        summary.deleted += 1;
      } else if (action === 'not-sold') {
        if (!sales.setSalesStatus(id, 'not-sold', { reason })) throw new Error('Failed marking not sold.');
        summary.updated += 1;
      } else if (action === 'secondary') {
        if (!sales.setSalesStatus(id, 'secondary', { reason, interest: secondaryInterest })) throw new Error('Failed moving to secondary.');
        summary.updated += 1;
      } else if (action === 'restore') {
        if (!sales.setSalesStatus(id, 'active', {})) throw new Error('Failed restoring client.');
        summary.updated += 1;
      } else if (action === 'send-welcome') {
        const actor = thankYouSendActor(existing, req.salesUser);
        const sentResult = await sendSalesThankYou(existing, {
          force: true,
          actorAccountKey: actor.actorAccountKey,
          salesUser: actor.salesUser,
        });
        if (sentResult?.sent) summary.updated += 1;
        else summary.skipped += 1;
      } else if (action === 'send-reminder') {
        const actor = thankYouSendActor(existing, req.salesUser);
        const sentResult = await sendSalesReminderNow(existing, reminderKind, {
          salesUser: actor.salesUser,
          actorAccountKey: actor.actorAccountKey,
        });
        if (sentResult?.sent) summary.updated += 1;
        else summary.skipped += 1;
      }
    } catch (error) {
      summary.failed += 1;
      summary.errors.push({ id, message: sanitizeText(error?.message) || 'failed' });
    }
  }

  return res.json({ ok: true, ...summary });
});

app.post('/api/admin/sales/:id/owner', salesAuth, async (req, res) => {
  if (!req.salesUser?.isAdmin) {
    return res.status(403).json({ message: 'Only admin can assign sales clients.' });
  }
  const existing = sales.getSalesClientById(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Sales client not found.' });
  const ownerId = await resolveAssignableSalesOwnerId(req.body?.ownerId, req.salesUser);
  if (!ownerId) {
    return res.status(400).json({ message: 'Choose a Sales user or keep the client on admin.' });
  }
  const client = sales.updateSalesClient(req.params.id, {
    ownerId,
    ...assignmentStampForOwnerChange(existing.ownerId, ownerId),
  });
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  let next = client;
  const warnings = [];
  let thankYou = { sent: false, reason: '', gaps: confirmationSendGaps(client) };
  try {
    const syncResult = await maybeSyncCalendar(client, existing, {
      notifyAttendees: false,
      actorAccountKey: client.ownerId,
    });
    next = syncResult.client || client;
    warnings.push(...(syncResult.warnings || []));
    thankYou = await autoSendThankYouFromOwner(next, {
      existing,
      ownerJustAssigned: true,
    });
    if (thankYou?.client) next = thankYou.client;
    warnings.push(...(thankYou?.warnings || []));
  } catch (error) {
    console.error('[sales] owner follow-up failed', error?.message || error);
  }
  res.json({
    client: next,
    thankYouSent: Boolean(thankYou?.sent),
    thankYouReason: thankYou?.reason || '',
    confirmationGaps: thankYou?.gaps || confirmationSendGaps(next),
    from: thankYou?.from || '',
    warnings,
  });
});

app.post('/api/admin/sales', salesAuth, async (req, res) => {
  try {
    const payload = buildSalesInput(req.body || {}, { requireCore: true });
    payload.ownerId = req.salesUser.accountKey;
    let client = sales.createSalesClient(payload);
    const syncResult = await maybeSyncCalendar(client, null, {
      notifyAttendees: false,
      actorAccountKey: req.salesUser.accountKey,
    });
    client = syncResult.client || client;

    const thankYou = await autoSendThankYouFromOwner(client);
    if (thankYou?.client) client = thankYou.client;
    scheduleSalesClientLinkEnrichment({ clientId: sanitizeText(client?.id) });

    res.status(201).json({
      client,
      warnings: syncResult.warnings || [],
      thankYouSent: Boolean(thankYou?.sent),
      autoEmailEnabled: SALES_EMAIL_AUTOSEND_ENABLED,
    });
  } catch (error) {
    res.status(400).json({ message: error.message || 'Failed to create sales client.' });
  }
});

app.put('/api/admin/sales/:id', salesAuth, async (req, res) => {
  try {
    const existing = sales.getSalesClientById(req.params.id);
    if (!existing) return res.status(404).json({ message: 'Sales client not found.' });
    if (!canAccessSalesClient(req, existing)) return res.status(403).json({ message: 'Not your sales client.' });

    const payload = buildSalesInput(req.body || {}, { existing, lockMeetingSchedule: true });
    let client = sales.updateSalesClient(req.params.id, payload);
    if (!client) return res.status(404).json({ message: 'Sales client not found.' });

    const meetingChanged =
      existing.agreedTime !== client.agreedTime ||
      !sameCalendarInstant(existing.meetingAt, client.meetingAt) ||
      existing.meetingMode !== client.meetingMode ||
      existing.contactEmail !== client.contactEmail;
    const ownerKey = sanitizeText(client.ownerId);
    if (salesUserOwnerKeys(req.salesUser).has(ownerKey)) {
      await ensureSharedCalendarTokens(req.salesUser.accountKey);
      if (getGoogleCalendarStatus(req.salesUser.accountKey).connected) {
        shareGoogleCalendarToken(req.salesUser.accountKey, [ownerKey]);
      }
    }
    // Stepping through the client card re-saves unchanged meeting details. Don't
    // move the event or warn about the owner calendar unless the booking changed.
    const syncResult = meetingChanged || !sanitizeText(existing?.calendar?.eventId)
      ? await maybeSyncCalendar(client, existing, {
          notifyAttendees: Boolean(existing?.reminders?.thankYouSentAt) && meetingChanged,
          actorAccountKey: req.salesUser.accountKey,
        })
      : { client, warnings: [], calendarInviteSent: false };
    client = syncResult.client || client;
    // A changed guest list never re-runs the whole sync: only the difference reaches the live event.
    if (!meetingChanged) {
      const before = new Set((existing.meetingGuests || []).map((guest) => guest.email));
      const after = new Set((client.meetingGuests || []).map((guest) => guest.email));
      const added = [...after].filter((email) => !before.has(email));
      const removed = [...before].filter((email) => !after.has(email));
      const guestSync = await syncSalesMeetingGuests(client, { added, removed });
      if (guestSync.warning) syncResult.warnings = [...(syncResult.warnings || []), guestSync.warning];
      client = sales.getSalesClientById(client.id) || client;
    }

    const thankYou = await autoSendThankYouFromOwner(client, { existing });
    if (thankYou?.client) client = thankYou.client;

    res.json({
      client,
      warnings: syncResult.warnings || [],
      thankYouSent: Boolean(thankYou?.sent),
      calendarInviteSent: Boolean(syncResult.calendarInviteSent),
      meetingChanged,
      autoEmailEnabled: SALES_EMAIL_AUTOSEND_ENABLED,
    });
  } catch (error) {
    res.status(400).json({ message: error.message || 'Failed to update sales client.' });
  }
});

app.delete('/api/admin/sales/:id', salesAuth, async (req, res) => {
  const existing = sales.getSalesClientById(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, existing)) return res.status(403).json({ message: 'Not your sales client.' });

  const ok = await deleteSalesClientWithCleanup(existing, req.salesUser.accountKey);
  if (!ok) return res.status(404).json({ message: 'Sales client not found.' });
  res.json({ ok: true });
});

app.get('/api/admin/sales/:id/website-due', salesAuth, (req, res) => {
  if (!requireOfferAdmin(req, res)) return;
  const client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Client not found.' });
  const site = client.hubSite?.id ? hub.getSiteById(client.hubSite.id) : null;
  res.json(websiteDueViewForTarget({ client, site }));
});

app.patch('/api/admin/sales/:id/website-due', salesAuth, (req, res) => {
  if (!requireOfferAdmin(req, res)) return;
  if (typeof req.body?.dueDate !== 'string') return res.status(400).json({ message: 'Mangler dato.' });
  const dueDate = normalizeDueDate(req.body.dueDate);
  if (String(req.body.dueDate).trim() && !dueDate) return res.status(400).json({ message: 'Ugyldig dato.' });
  const weekendMessage = weekendDueDateMessage(dueDate);
  if (weekendMessage) return res.status(400).json({ message: weekendMessage });
  const existing = sales.getSalesClientById(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Client not found.' });
  const saved = persistWebsiteDue({
    salesClientId: existing.id,
    dueDate,
    actor: offerActor(req),
  });
  if (!saved.client) return res.status(404).json({ message: 'Client not found.' });
  res.json(websiteDueViewForTarget(saved));
});

app.patch('/api/admin/sales/:id/progression', salesAuth, async (req, res) => {
  const key = sanitizeText(req.body?.key);
  const value = parseBoolean(req.body?.value, false);
  const fastTrack = parseBoolean(req.body?.fastTrack, false);
  if (!key) return res.status(400).json({ message: 'Progression key is required.' });
  const existing = sales.getSalesClientById(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, existing)) return res.status(403).json({ message: 'Not your sales client.' });
  // Signing switch: in auto, ticking Kontrakt signs through the signer (the same state as every path).
  const signingMode = key === 'contractSigned' && value === true ? signingModeForClient(existing) : 'off';
  if (signingMode === 'auto') {
    try {
      const signed = await markContractSigned(existing.id, {
        source: 'progression',
        actor: offerActor(req),
        sender: await resolveSalesSenderForAccount(req.salesUser),
        fastTrack,
        alternativeIndex: req.body?.chosenOfferIndex,
      });
      if (signed.needsChoice) {
        return res.status(409).json({ message: 'Tilbudet har to alternativer. Velg hvilket kunden signerte.', needsChoice: true, offerId: signed.offerId || '', alternatives: signed.alternatives || [], client: existing });
      }
      if (!signed.ok) {
        return res.status(signed.status || 400).json({ message: signed.reason === 'busy' ? 'Signeringen pågår allerede. Prøv igjen om litt.' : 'Kunne ikke signere kontrakten.' });
      }
      return res.json({ client: signed.client, warnings: signed.warnings || [] });
    } catch (error) {
      return res.status(400).json({ message: sanitizeText(error?.message) || 'Failed updating progression.' });
    }
  }
  try {
    const previousSigned = Boolean(existing.progression?.contractSigned);
    if (signingMode === 'shadow') {
      await recordSigningShadow(existing.id, { source: 'progression', actor: offerActor(req), alternativeIndex: req.body?.chosenOfferIndex });
    }
    const updated = sales.setSalesProgress(req.params.id, key, value, { fastTrack });
    if (!updated) return res.status(404).json({ message: 'Sales client not found.' });
    let client = updated;
    const warnings = [];
    if (key === 'contractSigned' && value === true) {
      try {
        const sender = await resolveSalesSenderForAccount(req.salesUser);
        const mailed = await sendPreWorkshopAfterContractSigned(client, { previousSigned, sender });
        if (mailed?.client) client = mailed.client;
        if (mailed?.warning) warnings.push(mailed.warning);
        if (Array.isArray(mailed?.warnings)) warnings.push(...mailed.warnings.filter(Boolean));
      } catch (error) {
        warnings.push(`Workshop-e-post etter kontrakt feilet: ${error.message}`);
      }
    }
    res.json({ client, warnings });
  } catch (error) {
    const message = sanitizeText(error?.message) || 'Failed updating progression.';
    res.status(400).json({ message });
  }
});

app.patch('/api/admin/sales/:id/next-actions', salesAuth, async (req, res) => {
  const existing = sales.getSalesClientById(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, existing)) return res.status(403).json({ message: 'Not your sales client.' });
  try {
    const result = await applySalesNextActionWithSync(existing, req.body || {}, {
      actorAccountKey: req.salesUser.accountKey,
    });
    if (!result) return res.status(404).json({ message: 'Sales client not found.' });
    // A booked Møte (or a moved one) reaches the live-join loop now instead of on its next minute.
    kickFirefliesLiveJoins(result.client);
    res.json(result);
  } catch (error) {
    const message = sanitizeText(error?.message) || 'Failed updating next action.';
    res.status(400).json({ message });
  }
});

/**
 * One next-action write plus the meeting chain a rep's "Endre møtetid" runs: calendar sync (notify the client
 * when a rep owns the card), the branded confirmation, then the rep's task events. Null when the card is gone.
 * Throws on an invalid patch (the route turns that into a 400).
 */
async function applySalesNextActionWithSync(existing, patch = {}, { actorAccountKey = '' } = {}) {
  const updated = sales.setSalesNextAction(existing.id, patch || {});
  if (!updated) return null;
  let client = updated;
  const timeChanged = !sameCalendarInstant(existing.meetingAt, client.meetingAt)
    || existing.agreedTime !== client.agreedTime;
  const modeChanged = normalizeMeetingMode(existing.meetingMode) !== normalizeMeetingMode(client.meetingMode);
  const meetingChanged = timeChanged || modeChanged;
  const warnings = [];
  let thankYouSent = false;
  if (meetingChanged) {
    const assigned = isSalesRepAccountKey(client.ownerId);
    const syncResult = await maybeSyncCalendar(client, existing, {
      notifyAttendees: assigned,
      forceGuestInvite: assigned,
      actorAccountKey,
    });
    client = syncResult.client || client;
    warnings.push(...(syncResult.warnings || []));
    if (assigned) {
      const thankYou = await autoSendThankYouFromOwner(client, { existing });
      if (thankYou?.client) client = thankYou.client;
      thankYouSent = Boolean(thankYou?.sent);
      warnings.push(...(thankYou?.warnings || []));
    }
  }
  const reminderSync = await maybeSyncNextActionCalendars(existing, client, { actorAccountKey });
  client = reminderSync.client || client;
  warnings.push(...(reminderSync.warnings || []));
  return { client, warnings, thankYouSent, meetingChanged };
}

/** Fresh card for a hook result; never throws. */
function inboxHookClient(id = '') {
  try {
    return id ? sales.getSalesClientById(id) : null;
  } catch {
    return null;
  }
}

/**
 * Inbox bot hook: the client gave a new date and time. Same chain as a rep moving the open Møte row, as the
 * card's rep. The bot's note goes on the row. ok:false only when the card did not move; a later step that
 * failed after the move comes back as `warning`. Never throws.
 */
/**
 * Inbox bot hook: people the client asked to have on the meeting. Saves them on the card (addedBy 'bot'),
 * then puts them on the live Google event when the invite already went out. Never throws; a Google failure
 * after the card was saved is ok:true with a warning.
 * `deferCalendar`: the same mail moves the meeting, whose new invite carries the guest, so the old event is left alone.
 * `catchUp`: the meeting did not move after all; the guests already on the card get onto the live event now.
 */
async function addSalesMeetingGuestsFromInbox(client, guests = [], { note = '', deferCalendar = false, catchUp = false } = {}) {
  const id = sanitizeText(client?.id);
  const fail = (error, current = null) => ({
    ok: false, client: current, added: [], already: [], rejected: [], invited: false, error, warning: '',
  });
  try {
    const existing = inboxHookClient(id);
    if (!existing) return fail('client-not-found');
    if (sales.salesMeetingStageBlockedReason(existing)) return fail('not-meeting-stage', existing);
    const result = sales.addSalesMeetingGuests(id, guests, { addedBy: 'bot' });
    if (!result) return fail('client-not-found');
    let invited = false;
    let warning = '';
    const toInvite = catchUp ? [...result.added, ...result.already] : result.added;
    if (toInvite.length && !deferCalendar) {
      const sync = await syncSalesMeetingGuests(result.client, { added: toInvite });
      invited = sync.invited;
      warning = sync.warning;
      if (sanitizeText(note)) console.log(`[inbox-bot] guests added client=${id} n=${result.added.length} note=${sanitizeText(note).slice(0, 120)}`);
    }
    return {
      ok: true,
      client: inboxHookClient(id) || result.client,
      added: result.added,
      already: result.already,
      rejected: result.rejected,
      invited,
      error: '',
      warning,
    };
  } catch (error) {
    const message = sanitizeText(error?.message) || 'guests-failed';
    console.warn(`[inbox-bot] add guests failed client=${id}: ${message}`);
    return fail(message, inboxHookClient(id));
  }
}

async function moveSalesMeetingFromInbox(client, dueAt, { note = '' } = {}) {
  const id = sanitizeText(client?.id);
  const target = dueAt instanceof Date ? dueAt.toISOString() : dueAt;
  let existing = null;
  try {
    existing = inboxHookClient(id);
    if (!existing) return { ok: false, client: null, confirmationSent: false, error: 'client-not-found' };
    if (sales.salesMeetingStageBlockedReason(existing)) {
      return { ok: false, client: existing, confirmationSent: false, error: 'not-meeting-stage' };
    }
    const row = (existing.nextActions || []).find((action) => action?.presetKey === 'meeting' && !action.doneAt);
    if (!row) return { ok: false, client: existing, confirmationSent: false, error: 'no-meeting-row' };
    const patch = { op: 'update', id: row.id, dueAt: target };
    if (sanitizeText(note)) patch.note = appendActionNote(row.note, note);
    const result = await applySalesNextActionWithSync(existing, patch, { actorAccountKey: existing.ownerId });
    if (!result) return { ok: false, client: null, confirmationSent: false, error: 'client-not-found' };
    return { ok: true, client: inboxMovedClient(id, result.client), confirmationSent: Boolean(result.thankYouSent), error: '' };
  } catch (error) {
    const message = sanitizeText(error?.message) || 'move-failed';
    const fresh = inboxHookClient(id);
    // The row write comes first: when the calendar sync or the confirmation mail threw after it, the card already moved.
    if (existing && inboxMeetingIsAt(fresh, target)) {
      console.warn(`[inbox-bot] meeting moved, a later step failed client=${id}: ${message}`);
      const sentAt = sanitizeText(fresh.reminders?.thankYouSentAt);
      const confirmationSent = Boolean(sentAt) && sentAt !== sanitizeText(existing.reminders?.thankYouSentAt);
      return { ok: true, client: inboxMovedClient(id, fresh), confirmationSent, error: '', warning: message };
    }
    console.warn(`[inbox-bot] move meeting failed client=${id}: ${message}`);
    return { ok: false, client: fresh, confirmationSent: false, error: message };
  }
}

/** Card after a bot move with no stamps left from the old time (unassigned cards skip the calendar sync that re-keys). */
function inboxMovedClient(id = '', fallback = null) {
  const fresh = inboxHookClient(id) || fallback;
  if (!fresh || !sales.salesReminderStampsStale(fresh)) return fresh;
  try {
    return sales.rescheduleSalesReminders(id, Date.now(), { keepSent24h: true }) || fresh;
  } catch {
    return fresh; // the reminder loop re-keys stale stamps before it sends
  }
}

/** True when the card's open Møte row, or its agreed meetingAt, already holds this time. */
function inboxMeetingIsAt(client, dueAt = '') {
  if (!client || !Number.isFinite(Date.parse(dueAt))) return false;
  const row = (client.nextActions || []).find((action) => action?.presetKey === 'meeting' && !action.doneAt);
  if (row && sameCalendarInstant(row.dueAt, dueAt)) return true;
  return Boolean(client.agreedTime) && sameCalendarInstant(client.meetingAt, dueAt);
}

/** Best-effort delete of the card's Google meeting event. 'all' also removes the client's calendar copy. */
async function deleteSalesMeetingEventForVoid(client, { notifyClient = true } = {}) {
  const eventId = sanitizeText(client?.calendar?.eventId);
  if (!eventId) return false;
  const calendarId = sanitizeText(client?.calendar?.calendarId);
  const accountKey = sanitizeText(client?.calendar?.accountKey) || calendarOwnerIdForSync(client?.ownerId || '');
  // An event on the blocked personal mailbox is removed silently, like maybeSyncCalendar does.
  const notify = notifyClient && !calendarRecordIsOnBlockedMailbox(client?.calendar || {});
  try {
    await ensureSharedCalendarTokens(accountKey);
    await deleteMeetingEvent(eventId, accountKey, {
      ...(calendarId ? { calendarId } : {}),
      sendUpdates: notify ? 'all' : 'none',
    });
    return true;
  } catch (error) {
    console.warn(`[inbox-bot] meeting event delete failed client=${client?.id || ''}: ${sanitizeText(error?.message) || error}`);
    return false;
  }
}

/**
 * Inbox bot hook: the client can't attend and gave no new time. Removes the Google event, then voids the
 * meeting time on the card (no reminder can name it), then drops the rep's task events for closed rows.
 * Never throws.
 */
async function voidSalesMeetingFromInbox(client, { note = '', notifyClient = true, declined = false } = {}) {
  const id = sanitizeText(client?.id);
  try {
    const existing = inboxHookClient(id);
    if (!existing) return { ok: false, client: null, error: 'client-not-found' };
    if (sales.salesMeetingStageBlockedReason(existing)) return { ok: false, client: existing, error: 'not-meeting-stage' };
    await deleteSalesMeetingEventForVoid(existing, { notifyClient });
    const voided = sales.voidSalesMeetingTime(id, { note, declined });
    if (!voided) return { ok: false, client: null, error: 'client-not-found' };
    try {
      await maybeSyncNextActionCalendars(existing, voided, { actorAccountKey: existing.ownerId });
    } catch (error) {
      console.warn(`[inbox-bot] task calendar sync after void failed client=${id}: ${sanitizeText(error?.message) || error}`);
    }
    return { ok: true, client: inboxHookClient(id) || voided, error: '' };
  } catch (error) {
    console.warn(`[inbox-bot] void meeting failed client=${id}: ${sanitizeText(error?.message) || error}`);
    return { ok: false, client: inboxHookClient(id), error: sanitizeText(error?.message) || 'void-failed' };
  }
}

app.post('/api/admin/sales/:id/playbook', salesAuth, (req, res) => {
  const existing = sales.getSalesClientById(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, existing)) return res.status(403).json({ message: 'Not your sales client.' });
  try {
    const updated = sales.setSalesPlaybookStep(req.params.id, sanitizeText(req.body?.step), req.body?.done !== false);
    res.json({ client: jsonSalesClient(updated) });
  } catch (error) {
    res.status(400).json({ message: sanitizeText(error?.message) || 'Kunne ikke lagre steget.' });
  }
});

app.patch('/api/admin/sales/:id/client-email', salesAuth, (req, res) => {
  const existing = sales.getSalesClientById(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, existing)) return res.status(403).json({ message: 'Not your sales client.' });
  const clientEmail = normalizeEmail(req.body?.clientEmail);
  if (clientEmail && !isValidEmail(clientEmail)) {
    return res.status(400).json({ message: 'Klient-e-post må være en gyldig e-postadresse.' });
  }
  const updated = sales.updateSalesClient(req.params.id, { clientEmail });
  res.json({ client: updated });
});

app.patch('/api/admin/sales/:id/meeting-guests', salesAuth, async (req, res) => {
  const existing = sales.getSalesClientById(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, existing)) return res.status(403).json({ message: 'Not your sales client.' });
  const add = Array.isArray(req.body?.add) ? req.body.add : [];
  const remove = Array.isArray(req.body?.remove) ? req.body.remove : [];
  if (!add.length && !remove.length) return res.status(400).json({ message: 'Ingen gjester å legge til eller fjerne.' });
  if (add.length > 10 || remove.length > 10) return res.status(400).json({ message: 'For mange gjester i én forespørsel.' });
  try {
    const guests = add.map((entry) => ({
      email: normalizeEmail(typeof entry === 'string' ? entry : entry?.email),
      name: sanitizeText(typeof entry === 'string' ? '' : entry?.name),
    }));
    const added = [];
    const already = [];
    const rejected = [];
    const removed = [];
    if (guests.length) {
      const result = sales.addSalesMeetingGuests(existing.id, guests, { addedBy: 'rep' });
      if (!result) return res.status(404).json({ message: 'Sales client not found.' });
      added.push(...result.added);
      already.push(...result.already);
      rejected.push(...result.rejected);
    }
    for (const raw of remove) {
      const result = sales.removeSalesMeetingGuest(existing.id, normalizeEmail(raw));
      if (result?.removed) removed.push(normalizeEmail(raw));
    }
    let client = sales.getSalesClientById(existing.id);
    const notify = req.body?.notify !== false;
    const sync = await syncSalesMeetingGuests(client, { added, removed, notify });
    client = sales.getSalesClientById(existing.id) || client;
    res.json({
      client: jsonSalesClient(client),
      added,
      already,
      rejected,
      removed,
      invited: sync.invited,
      warnings: sync.warning ? [sync.warning] : [],
    });
  } catch (error) {
    res.status(400).json({ message: sanitizeText(error?.message) || 'Kunne ikke lagre gjestene.' });
  }
});

app.post('/api/admin/sales/:id/connect-portal', salesAuth, async (req, res) => {
  const existing = sales.getSalesClientById(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, existing)) return res.status(403).json({ message: 'Not your sales client.' });
  const clientEmail = normalizeEmail(existing.clientEmail);
  if (!isValidEmail(clientEmail)) {
    return res.status(400).json({ message: 'Sett klient-e-post først. Det er e-posten kunden bruker på asoldi.com.' });
  }
  const user = await findClientUserByEmail(clientEmail);
  if (!user) {
    return res.status(404).json({ message: 'Fant ingen kundekonto med denne e-posten. Kunden må opprette kontoen først.' });
  }
  const salesOffer = salesOffers.getOfferForClient(existing.id);
  const tier = signingTierForOffer(existing, salesOffer);
  if (!tier) {
    return res.status(400).json({ message: 'Velg en tier i møtenotatene eller i tilbudet før du kobler.' });
  }
  const plan = toClientWebsitePlan(tier);
  const previewUrl = getPublicSalesPreviewUrl(existing) || '';
  const session = clientPortal.presentClientSession(user);
  const businessId = session?.activeBusinessId || session?.profile?.businessId || user.id;
  clientPortal.setClientSelectedWebsitePlan(user.id, {
    id: plan.id,
    name: plan.name,
    price: plan.price,
    type: 'standard',
  });
  clientPortal.upsertClientProfile(user.id, {
    websiteBuilder: { salesClientId: existing.id, previewUrl },
  }, { businessId });
  const portalOffer = offers.findPortalOfferForSales({
    salesOfferId: salesOffer?.id,
    salesClientId: existing.id,
  });
  if (portalOffer) {
    offers.updateOffer(portalOffer.id, {
      targetUserId: user.id,
      targetEmail: clientEmail,
      businessId,
      planId: plan.id,
      planName: plan.name,
      price: plan.price,
      previewUrl: previewUrl || portalOffer.previewUrl,
    });
  }
  const updated = sales.updateSalesClient(existing.id, {
    portalUserId: user.id,
    portalBusinessId: businessId,
    portalConnectedAt: new Date().toISOString(),
    portalTierId: tier.id,
  });
  try {
    await replayStagedElements(updated);
  } catch (error) {
    console.error('[inbox-bot] replay after connect failed', error?.message || error);
  }
  res.json({
    client: { ...updated, inboxBot: presentInboxForClient(updated.id) },
    user: { id: user.id, email: clientEmail },
    businessId,
    tier: { id: tier.id, name: plan.name },
  });
});

app.get('/api/admin/sales/:id/inbox-contracts/:fileName', salesAuth, (req, res) => {
  const existing = sales.getSalesClientById(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, existing)) return res.status(403).json({ message: 'Not your sales client.' });
  const filePath = resolveInboxContractPath(existing.id, req.params.fileName);
  if (!filePath) return res.status(404).json({ message: 'Kontrakten ble ikke funnet.' });
  res.type('pdf');
  return res.sendFile(filePath, { etag: false, lastModified: false });
});

function reportWindow(req) {
  const days = Math.min(90, Math.max(1, Number(req.query?.days) || 7));
  const nowMs = Date.now();
  return { days, nowMs, sinceMs: nowMs - days * 86400000 };
}

// The numbers to judge the inbox bot by (lib/ops-reports.js): outcomes, answer times, failures, AI cost, review list.
app.get('/api/admin/inbox-bot/report', adminAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const { days, nowMs, sinceMs } = reportWindow(req);
  res.json(inboxBotReport({
    days,
    nowMs,
    items: listInboxItems(),
    events: readOpsEvents({ system: 'inbox', sinceMs, untilMs: nowMs }),
    clients: sales.getSalesClients(),
    ledgerRows: readAiLedgerRows({ sinceMs }),
  }));
});

// The numbers to judge the Fireflies live join by: recorded rate, time to bot in, sends, the room window, co-hosts.
app.get('/api/admin/fireflies/report', adminAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const { days, nowMs, sinceMs } = reportWindow(req);
  const clients = sales.getSalesClients();
  res.json(firefliesReport({
    days,
    nowMs,
    clients,
    sessions: readLiveSessionStore().sessions,
    events: readOpsEvents({ system: 'fireflies', sinceMs, untilMs: nowMs }),
    missingRows: missingRecordingRows(clients, { nowMs, days }).rows,
  }));
});

app.get('/api/admin/inbox-bot/status', adminAuth, async (_req, res) => {
  try {
    const payload = await presentInboxBotStatus();
    res.json(payload);
  } catch (error) {
    console.error('[inbox-bot] status failed', error?.message || error);
    res.status(500).json({ message: 'Kunne ikke sjekke innboksen.' });
  }
});

app.get('/api/admin/inbox-bot/peek', adminAuth, async (req, res) => {
  const mailbox = String(req.query.mailbox || 'alexander@asoldi.com').trim().toLowerCase();
  try {
    const payload = await peekInboxMailbox(mailbox);
    if (payload.reason === 'mailbox-not-allowed') {
      return res.status(400).json({ message: 'Mailbox is not allowed.', ...payload });
    }
    res.json(payload);
  } catch (error) {
    console.error('[inbox-bot] peek failed', error?.message || error);
    res.status(500).json({ message: 'Kunne ikke lese innboksen.' });
  }
});

app.post('/api/admin/sales/signed-contract-backfill', adminAuth, async (req, res) => {
  const apply = Boolean(req.body?.apply);
  if (apply && String(req.body?.confirm || '') !== 'backfill-once') {
    return res.status(400).json({ message: 'Confirm backfill-once to apply.' });
  }
  try {
    const payload = await backfillRecognizedSignedContracts({ apply });
    res.json(payload);
  } catch (error) {
    console.error('[signed-contract] backfill failed', error?.message || error);
    res.status(500).json({ message: 'Kunne ikke kjøre signert-kontrakt-backfill.' });
  }
});

app.post('/api/admin/inbox-bot/backfill', adminAuth, async (req, res) => {
  const apply = Boolean(req.body?.apply);
  if (apply && String(req.body?.confirm || '') !== 'backfill-once') {
    return res.status(400).json({ message: 'Confirm backfill-once to send.' });
  }
  if (inboxBotBusy) {
    const message = inboxBotBusy === 'tick'
      ? 'Innboksen leses akkurat nå. Prøv igjen om et minutt.'
      : 'En innboks-backfill kjører allerede. Vent til den er ferdig.';
    return res.status(409).json({ message, busy: inboxBotBusy });
  }
  inboxBotBusy = 'backfill';
  try {
    const payload = await backfillInboxReplies({
      mailbox: String(req.body?.mailbox || 'alexander@asoldi.com').trim().toLowerCase(),
      days: Number(req.body?.days) || 14,
      maxResults: Math.min(40, Number(req.body?.maxResults) || 24),
      apply,
      moveMeeting: moveSalesMeetingFromInbox,
      voidMeeting: voidSalesMeetingFromInbox,
      addMeetingGuests: addSalesMeetingGuestsFromInbox,
    });
    if (payload.reason === 'mailbox-not-allowed') {
      return res.status(400).json({ message: 'Mailbox is not allowed.', ...payload });
    }
    res.json(payload);
  } catch (error) {
    console.error('[inbox-bot] backfill failed', error?.message || error);
    res.status(500).json({ message: 'Kunne ikke kjøre innboks-backfill.' });
  } finally {
    inboxBotBusy = '';
  }
});


app.post('/api/admin/sales/:id/change-client-login', salesAuth, async (req, res) => {
  if (!req.salesUser?.isAdmin) {
    return res.status(403).json({ message: 'Bare admin kan bytte innloggings-e-post.' });
  }
  const existing = sales.getSalesClientById(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Sales client not found.' });
  const nextEmail = normalizeEmail(req.body?.email);
  if (!isValidEmail(nextEmail)) return res.status(400).json({ message: 'Skriv inn en gyldig e-postadresse.' });
  const user = existing.portalUserId
    ? await store.getUserById(existing.portalUserId)
    : await findClientUserByEmail(existing.clientEmail);
  if (!user || user.role !== 'client') {
    return res.status(404).json({ message: 'Fant ingen kundekonto å oppdatere.' });
  }
  const updatedUser = await store.updateUserUsername(user.id, nextEmail);
  if (!updatedUser.ok) return res.status(409).json({ message: 'E-posten er allerede i bruk.' });
  if (req.body?.password) {
    const nextPassword = String(req.body.password);
    if (!passwordValid(nextPassword)) {
      return res.status(400).json({ message: 'Passord må være minst 8 tegn.' });
    }
    await store.updateUserPassword(user.id, nextPassword);
  }
  clientPortal.updateOwnedLoginEmails(user.id, nextEmail);
  const client = sales.updateSalesClient(existing.id, { clientEmail: nextEmail });
  return res.json({
    ok: true,
    client,
    user: { id: user.id, email: nextEmail },
  });
});

app.post('/api/admin/sales/:id/reassign-portal', salesAuth, async (req, res) => {
  if (!req.salesUser?.isAdmin) {
    return res.status(403).json({ message: 'Bare admin kan flytte eierskap.' });
  }
  const existing = sales.getSalesClientById(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Sales client not found.' });
  const nextEmail = normalizeEmail(req.body?.email);
  if (!isValidEmail(nextEmail)) return res.status(400).json({ message: 'Skriv inn e-posten til den nye eieren.' });
  const nextUser = await findClientUserByEmail(nextEmail);
  if (!nextUser) {
    return res.status(404).json({ message: 'Ny eier må ha opprettet kundekonto først.' });
  }
  const previousProfile = existing.portalUserId
    ? clientPortal.getClientProfileByBusinessId(existing.portalBusinessId)
      || clientPortal.getClientProfileByUserId(existing.portalUserId)
    : null;
  const targetBusinessId = sanitizeText(
    existing.portalBusinessId || req.body?.businessId || previousProfile?.businessId
  );
  if (!targetBusinessId) {
    return res.status(400).json({ message: 'Mangler bedrift å flytte. Koble portalen først.' });
  }
  const moved = clientBusinesses.staffReassignOwner({
    businessId: targetBusinessId,
    toUserId: nextUser.id,
    email: nextEmail,
  });
  if (!moved.ok) return res.status(moved.status || 400).json({ message: moved.message });
  clientPortal.setBusinessOwner(targetBusinessId, nextUser.id, nextEmail);
  const client = sales.updateSalesClient(existing.id, {
    portalUserId: nextUser.id,
    portalBusinessId: targetBusinessId,
    clientEmail: nextEmail,
    portalConnectedAt: new Date().toISOString(),
  });
  return res.json({
    ok: true,
    client,
    businessId: targetBusinessId,
    user: { id: nextUser.id, email: nextEmail },
  });
});

app.patch('/api/admin/sales/:id/notes', salesAuth, (req, res) => {
  const existing = sales.getSalesClientById(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, existing)) return res.status(403).json({ message: 'Not your sales client.' });
  const append = sanitizeText(req.body?.append);
  const hasNotes = Object.prototype.hasOwnProperty.call(req.body || {}, 'notes');
  const hasQuote = req.body?.meetingQuote && typeof req.body.meetingQuote === 'object';
  if (!append && !hasNotes && !hasQuote) {
    return res.status(400).json({ message: 'Notes are required.' });
  }
  const updated = append
    ? sales.appendSalesNote(req.params.id, append)
    : sales.setSalesNotes(
      req.params.id,
      hasNotes ? req.body?.notes : undefined,
      hasQuote ? req.body.meetingQuote : undefined,
    );
  if (!updated) return res.status(404).json({ message: 'Sales client not found.' });
  res.json({ client: updated });
});

async function sendWorkshopBookingEmail(client, action, salesUser) {
  const recipient = sanitizeText(client?.contactEmail);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
    return { sent: false, warning: 'Workshop-e-post ble ikke sendt: kunden mangler e-post.' };
  }
  if (!emailLib.canSendEmail()) {
    return { sent: false, warning: 'Workshop-e-post ble ikke sendt: e-post er ikke konfigurert.' };
  }
  const sender = await resolveSalesSenderForAccount(salesUser);
  const calendar = { meetLink: action.meetLink, eventId: action.calendarEventId };
  const built = await tryBuildSalesWorkshopEmail(client, calendar, {
    sender,
    workshop: {
      format: action.format,
      dueAt: action.dueAt,
      meetLink: action.meetLink,
    },
  });
  if (!built) {
    return { sent: false, warning: '' };
  }
  const synthetic = buildWorkshopSyntheticMeetingClient(client, action);
  const invite = buildSalesCalendarInvite(synthetic, calendar, {
    organizerEmail: DAMIAN_WORKSHOP_CALENDAR_EMAIL,
    organizerName: 'Damian',
    durationMinutes: WORKSHOP_DURATION_MINUTES,
    summary: `Asoldi · ${sanitizeText(action.name) || 'Workshop'} · ${sanitizeText(client.businessName) || 'kunde'}`,
  });
  await emailLib.sendEmail({
    to: recipient,
    from: built.from,
    replyTo: built.replyTo,
    bcc: salesEmailCopyBcc(recipient),
    subject: built.subject,
    text: built.text,
    html: built.html,
    attachments: built.attachments,
    icalEvent: invite || undefined,
  });
  return { sent: true };
}

async function sendWorkshopDeskEmailNow(client, kind = '', { salesUser = null, needLines = [] } = {}) {
  const recipient = sanitizeText(client?.contactEmail);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
    return { sent: false, reason: 'missing-email', client };
  }
  if (!emailLib.canSendEmail()) {
    return { sent: false, reason: 'smtp-not-configured', client };
  }
  const sender = await resolveSalesSenderForAccount(salesUser);
  const composed = composeEmailForClient(client, kind, null, {
    sender,
    attachInvite: false,
    needLines,
  }).message;
  await emailLib.sendEmail({
    to: recipient,
    from: composed.from,
    replyTo: composed.replyTo,
    bcc: salesEmailCopyBcc(recipient),
    subject: composed.subject,
    text: composed.text,
    html: composed.html,
    attachments: composed.attachments,
    icalEvent: composed.icalEvent,
  });
  const stampKey = workshopDeskEmailStampKey(kind) || 'data1SentAt';
  const record = getWorkshopRecord(client);
  const updated = sales.setSalesWorkshop(client.id, mergeWorkshopRecord(record, stampWorkshopDeskEmail(record, stampKey)));
  return { sent: true, client: updated || client, kind };
}

async function sendDueWorkshopDeskEmails() {
  if (!workshopDeskEmailAutosendEnabled()) return;
  if (!emailLib.canSendEmail()) return;
  const nowMs = Date.now();
  for (const client of workshopReminderClients(sales.getSalesClients())) {
    const action = getWorkshopAction(client);
    const record = getWorkshopRecord(client);
    try {
      if (action?.dueAt && workshopDeskEmailKindAutosends('workshop-reminder-3d') && workshopDeskEmailIsDue(workshopReminderScheduleAt('3d', action.dueAt), record.deskEmails?.reminder3dSentAt, nowMs)) {
        await sendWorkshopDeskEmailNow(client, 'workshop-reminder-3d');
      }
      const live = sales.getSalesClientById(client.id) || client;
      const liveAction = getWorkshopAction(live);
      const liveRecord = getWorkshopRecord(live);
      if (liveAction?.dueAt && workshopDeskEmailKindAutosends('workshop-reminder-24h') && workshopDeskEmailIsDue(workshopReminderScheduleAt('24h', liveAction.dueAt), liveRecord.deskEmails?.reminder24hSentAt, nowMs)) {
        await sendWorkshopDeskEmailNow(live, 'workshop-reminder-24h');
      }
    } catch (error) {
      console.error('Workshop desk email failed:', client.id, error);
    }
  }
}

async function sendIterationMeetingEmail(client, meeting, salesUser) {
  const { sendIterationMeetingMail } = await import('./lib/meeting-booking.js');
  return sendIterationMeetingMail(client, meeting, {
    resolveSender: () => resolveSalesSenderForAccount(salesUser),
    bcc: (to) => salesEmailCopyBcc(to),
  });
}

app.patch('/api/admin/sales/:id/workshop-action', salesAuth, async (req, res) => {
  const existing = sales.getSalesClientById(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, existing)) return res.status(403).json({ message: 'Not your sales client.' });
  const previous = normalizeWorkshopAction(existing.workshopAction || {});
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const confirmSend = Boolean(body.confirmSend);
  if (confirmSend && !requireOfferAdmin(req, res)) return;
  const drafted = normalizeWorkshopAction({
    ...previous,
    name: Object.prototype.hasOwnProperty.call(body, 'name') ? body.name : previous.name,
    format: Object.prototype.hasOwnProperty.call(body, 'format') ? body.format : previous.format,
    dueAt: Object.prototype.hasOwnProperty.call(body, 'dueAt') ? body.dueAt : previous.dueAt,
    addToCalendar: Object.prototype.hasOwnProperty.call(body, 'addToCalendar')
      ? body.addToCalendar
      : previous.addToCalendar,
    calendarEventId: previous.calendarEventId,
    meetLink: previous.meetLink,
    accountKey: previous.accountKey,
    firefliesInvitedAt: previous.firefliesInvitedAt,
    firefliesMeetingId: previous.firefliesMeetingId,
    firefliesLiveJoinedAt: previous.firefliesLiveJoinedAt,
    firefliesLiveJoinAttemptAt: previous.firefliesLiveJoinAttemptAt,
    firefliesLiveJoinError: previous.firefliesLiveJoinError,
    firefliesLiveJoinedMeetLink: previous.firefliesLiveJoinedMeetLink,
    id: previous.id,
    confirmationSentAt: previous.confirmationSentAt,
    status: 'draft',
  });
  const fieldsChanged = drafted.dueAt !== previous.dueAt
    || drafted.format !== previous.format
    || Boolean(drafted.addToCalendar) !== Boolean(previous.addToCalendar);
  const next = normalizeWorkshopAction({
    ...drafted,
    status: confirmSend
      ? 'confirmed'
      : (workshopIsConfirmed(previous) && !fieldsChanged ? 'confirmed' : 'draft'),
    confirmationSentAt: previous.confirmationSentAt,
  });
  const late = rejectActionAfterDueDate(next.dueAt, existing);
  if (late) return res.status(400).json({ message: late });
  try {
    let action = next;
    const warnings = [];
    const record = getWorkshopRecord(existing);
    const extras = Array.isArray(body.goalActions)
      ? { workshop: mergeWorkshopRecord(record, { goalActions: body.goalActions }) }
      : {};
    if (confirmSend) {
      const sync = await syncWorkshopCalendar({
        client: existing,
        previousAction: previous,
        nextAction: next,
      });
      warnings.push(...(sync.warnings || []));
      if (sync.error) {
        action = normalizeWorkshopAction({
          ...sync.action,
          status: 'draft',
          confirmationSentAt: previous.confirmationSentAt,
        });
        const updated = sales.setSalesWorkshopAction(existing.id, action, extras);
        return res.status(409).json({
          message: sync.error,
          warnings,
          client: jsonSalesClient(updated || existing),
          emailSent: false,
        });
      }
      action = normalizeWorkshopAction({
        ...sync.action,
        status: 'confirmed',
        confirmationSentAt: next.confirmationSentAt,
      });
    }
    const updated = sales.setSalesWorkshopAction(existing.id, action, extras);
    const client = updated || existing;
    // The live-join loop sends Fireflies at the workshop start, mail or not.
    kickFirefliesLiveJoins(client);
    let emailSent = false;
    if (workshopEmailShouldSend(previous, action, { confirmSend })) {
      const hostOk = workshopInviteHostOk({
        googleEmail: DAMIAN_WORKSHOP_CALENDAR_EMAIL,
        organizerEmail: DAMIAN_WORKSHOP_CALENDAR_EMAIL,
        meetLink: action.meetLink,
        firefliesInvited: Boolean(action.firefliesInvitedAt),
      });
      if (!hostOk) {
        const drafted = sales.setSalesWorkshopAction(client.id, {
          ...action,
          status: 'draft',
          confirmationSentAt: previous.confirmationSentAt,
        }, extras);
        return res.status(409).json({
          message: 'Google Meet ble ikke opprettet med damian@asoldi.com som eier. E-posten ble ikke sendt.',
          warnings,
          client: jsonSalesClient(drafted || client),
          emailSent: false,
        });
      }
      try {
        const mailed = await sendWorkshopBookingEmail(client, action, req.salesUser);
        emailSent = Boolean(mailed.sent);
        if (mailed.warning) warnings.push(mailed.warning);
        if (emailSent && !action.confirmationSentAt) {
          const stamped = sales.setSalesWorkshopAction(client.id, {
            ...action,
            confirmationSentAt: new Date().toISOString(),
            status: 'confirmed',
          });
          return res.json({
            client: jsonSalesClient(stamped || client),
            warnings,
            emailSent,
          });
        }
      } catch (error) {
        warnings.push(`Workshop-e-post feilet: ${error.message}`);
      }
    }
    return res.json({ client: jsonSalesClient(client), warnings, emailSent });
  } catch (error) {
    const message = sanitizeText(error?.message) || 'Failed updating workshop action.';
    return res.status(400).json({ message });
  }
});

app.patch('/api/admin/sales/:id/workshop/goal-actions', salesAuth, async (req, res) => {
  if (!requireOfferAdmin(req, res)) return;
  const existing = sales.getSalesClientById(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, existing)) return res.status(403).json({ message: 'Not your sales client.' });
  const record = getWorkshopRecord(existing);
  const applied = applyWorkshopGoalActionOp(record, req.body || {});
  if (applied.error) return res.status(400).json({ message: applied.error });
  const dueAt = sanitizeText(req.body?.dueAt);
  const late = dueAt ? rejectActionAfterDueDate(dueAt, existing) : '';
  if (late) return res.status(400).json({ message: late });
  try {
    const sync = await maybeSyncWorkshopGoalActionCalendars(existing, record, {
      ...record,
      goalActions: applied.goalActions,
    });
    const updated = sales.setSalesWorkshop(existing.id, mergeWorkshopRecord(record, {
      goalActions: sync.goalActions,
    }));
    return res.json({ client: jsonSalesClient(updated), warnings: sync.warnings || [] });
  } catch (error) {
    return res.status(httpStatusFromError(error, 400)).json({
      message: sanitizeText(error?.message) || 'Kunne ikke lagre handlingen.',
    });
  }
});

const workshopNoteUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 32 * 1024 * 1024, files: 20 },
});

function workshopAuthorLabel(req) {
  return sanitizeText(req.salesUser?.name || req.salesUser?.username || req.salesUser?.accountKey || offerActor(req));
}

function loadWorkshopSummaryMeetings(client) {
  const salesId = meetingIdForPurpose(client, 'sales');
  const workshopId = meetingIdForPurpose(client, 'workshop');
  return {
    salesMeeting: salesId ? (readStoredFirefliesMeeting(salesId) || {}) : {},
    workshopMeeting: workshopId ? (readStoredFirefliesMeeting(workshopId) || {}) : {},
  };
}

app.post('/api/admin/sales/:id/workshop/summary', salesAuth, async (req, res) => {
  if (!requireOfferAdmin(req, res)) return;
  if (!req.body?.confirm) {
    return res.status(400).json({ message: 'Bekreft først før sammendraget genereres.' });
  }
  const existing = sales.getSalesClientById(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Sales client not found.' });
  const record = getWorkshopRecord(existing);
  const offer = salesOffers.getOfferForClient(existing.id);
  const { salesMeeting, workshopMeeting } = loadWorkshopSummaryMeetings(existing);
  try {
    const result = await applyWorkshopTranscriptToRecord({
      client: existing,
      salesMeeting,
      workshopMeeting,
      offer: offer || {},
      force: true,
      generateSummary: generateWorkshopSummaryWithDeepSeek,
    });
    const updated = result?.workshop
      ? sales.setSalesWorkshop(existing.id, result.workshop)
      : existing;
    if (result?.workshop) scheduleAfterWorkshop(updated || existing, result);
    return res.json({
      client: jsonSalesClient(updated),
      summary: updated?.workshop?.summary || record.summary,
      projectDocument: updated?.workshop?.projectDocument || null,
    });
  } catch (error) {
    return res.status(httpStatusFromError(error, 502)).json({
      message: sanitizeText(error?.message) || 'Kunne ikke lage workshop-sammendraget.',
    });
  }
});

app.patch('/api/admin/sales/:id/workshop/informasjon', salesAuth, (req, res) => {
  if (!requireOfferAdmin(req, res)) return;
  const existing = sales.getSalesClientById(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Sales client not found.' });
  const record = getWorkshopRecord(existing);
  const on = Boolean(req.body?.informasjon);
  const updated = sales.setSalesWorkshop(existing.id, mergeWorkshopRecord(record, {
    informasjonAt: on ? (record.informasjonAt || new Date().toISOString()) : '',
  }));
  return res.json({ client: jsonSalesClient(updated) });
});

app.post('/api/admin/sales/:id/workshop/desk-email', salesAuth, async (req, res) => {
  if (!requireOfferAdmin(req, res)) return;
  const existing = sales.getSalesClientById(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Sales client not found.' });
  const kind = sanitizeText(req.body?.kind).toLowerCase();
  const allowed = new Set([
    'workshop-reminder-3d',
    'workshop-reminder-24h',
    'data-innsamling-1',
    'data-innsamling-2',
  ]);
  if (!allowed.has(kind)) return res.status(400).json({ message: 'Ukjent e-postmal.' });
  try {
    const needLines = await loadDeskNeedLines(existing, kind);
    const mailed = await sendWorkshopDeskEmailNow(existing, kind, {
      salesUser: req.salesUser,
      needLines,
    });
    if (!mailed.sent) {
      return res.status(400).json({
        message: salesEmailFailureMessage(mailed.reason),
        client: jsonSalesClient(existing),
      });
    }
    return res.json({ client: jsonSalesClient(mailed.client), sent: true, kind });
  } catch (error) {
    return res.status(httpStatusFromError(error, 400)).json({
      message: sanitizeText(error?.message) || 'Kunne ikke sende e-posten.',
    });
  }
});

app.patch('/api/admin/sales/:id/workshop/iterated', salesAuth, (req, res) => {
  if (!requireOfferAdmin(req, res)) return;
  const existing = sales.getSalesClientById(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Sales client not found.' });
  const record = getWorkshopRecord(existing);
  const iterated = Boolean(req.body?.iterated);
  const updated = sales.setSalesWorkshop(existing.id, mergeWorkshopRecord(record, {
    iteratedAt: iterated ? (record.iteratedAt || new Date().toISOString()) : '',
  }));
  return res.json({ client: jsonSalesClient(updated) });
});

app.post('/api/admin/sales/:id/workshop/notes', salesAuth, (req, res) => {
  if (!requireOfferAdmin(req, res)) return;
  workshopNoteUpload.array('files', 20)(req, res, (error) => {
    if (error) {
      return res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({
        message: error.code === 'LIMIT_FILE_SIZE'
          ? 'Filen er for stor (maks 32 MB).'
          : (error.message || 'Opplasting feilet.'),
      });
    }
    const existing = sales.getSalesClientById(req.params.id);
    if (!existing) return res.status(404).json({ message: 'Sales client not found.' });
    try {
      const workshop = appendWorkshopDeskNote({
        client: existing,
        kind: req.body?.kind === 'iteration' ? 'iteration' : 'workshop',
        text: req.body?.text,
        files: (Array.isArray(req.files) ? req.files : []).map((file) => ({
          originalName: file.originalname,
          mime: file.mimetype,
          buffer: file.buffer,
          bytes: file.size,
        })),
        by: workshopAuthorLabel(req),
      });
      const updated = sales.setSalesWorkshop(existing.id, workshop);
      return res.json({ client: jsonSalesClient(updated) });
    } catch (err) {
      return res.status(httpStatusFromError(err, 400)).json({
        message: err.message || 'Kunne ikke lagre notatet.',
      });
    }
  });
});

app.get('/api/admin/sales/:id/workshop/notes/:noteId/files/:fileId', salesAuth, (req, res) => {
  const existing = sales.getSalesClientById(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, existing)) return res.status(403).json({ message: 'Not your sales client.' });
  try {
    const stored = readWorkshopNoteFile(req.params.id, req.params.noteId, req.params.fileId);
    const mime = stored.mime || 'application/octet-stream';
    const inline = String(mime).startsWith('image/');
    res.setHeader('Content-Type', mime);
    res.setHeader(
      'Content-Disposition',
      `${inline ? 'inline' : 'attachment'}; filename="${String(stored.originalName || 'fil').replace(/"/g, '')}"`
    );
    return res.send(stored.buffer);
  } catch (error) {
    return res.status(httpStatusFromError(error, 404)).json({ message: error.message || 'Fant ikke filen.' });
  }
});

app.patch('/api/admin/sales/:id/workshop/iteration-log/:entryId', salesAuth, (req, res) => {
  const existing = sales.getSalesClientById(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, existing)) return res.status(403).json({ message: 'Not your sales client.' });
  try {
    const workshop = markIterationLogDone(existing, req.params.entryId, {
      done: req.body?.done !== false,
      by: workshopAuthorLabel(req),
    });
    const updated = sales.setSalesWorkshop(existing.id, workshop);
    return res.json({ client: jsonSalesClient(updated) });
  } catch (error) {
    return res.status(httpStatusFromError(error, 400)).json({ message: error.message || 'Kunne ikke oppdatere loggen.' });
  }
});

app.post('/api/admin/sales/:id/workshop/iteration-meeting', salesAuth, async (req, res) => {
  if (!requireOfferAdmin(req, res)) return;
  const existing = sales.getSalesClientById(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Sales client not found.' });
  try {
    const { bookIterationMeeting } = await import('./lib/meeting-booking.js');
    const result = await bookIterationMeeting(existing, req.body, {
      sendMail: (client, meeting) => sendIterationMeetingEmail(client, meeting, req.salesUser),
    });
    if (result.kick) kickFirefliesLiveJoins(result.payload.client);
    const payload = { ...result.payload };
    if (Object.prototype.hasOwnProperty.call(result.payload, 'client')) payload.client = jsonSalesClient(result.payload.client);
    if (result.status === 200) return res.json(payload);
    return res.status(result.status).json(payload);
  } catch (error) {
    return res.status(httpStatusFromError(error, 400)).json({
      message: sanitizeText(error?.message) || 'Kunne ikke sende iterasjonsmøtet.',
    });
  }
});

app.post('/api/admin/sales/:id/workshop/invoice-request', salesAuth, (req, res) => {
  if (!requireOfferAdmin(req, res)) return;
  const existing = sales.getSalesClientById(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Sales client not found.' });
  try {
    const result = requestWorkshopInvoice(existing);
    return res.json({ ok: true, invoiceRequest: result.invoiceRequest, client: jsonSalesClient(existing) });
  } catch (error) {
    return res.status(httpStatusFromError(error, 400)).json({ message: error.message || 'Kunne ikke sende fakturaforespørsel.' });
  }
});

app.patch('/api/admin/sales/:id/details', salesAuth, (req, res) => {
  const existing = sales.getSalesClientById(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, existing)) return res.status(403).json({ message: 'Not your sales client.' });
  if (!Object.prototype.hasOwnProperty.call(req.body || {}, 'editEmailBeforeSend')) {
    return res.status(400).json({ message: 'editEmailBeforeSend is required.' });
  }
  const updated = sales.updateSalesClient(req.params.id, {
    details: {
      editEmailBeforeSend: parseBoolean(req.body?.editEmailBeforeSend, false),
    },
  });
  if (!updated) return res.status(404).json({ message: 'Sales client not found.' });
  res.json({ client: updated });
});

app.post('/api/admin/sales/:id/not-sold', salesAuth, (req, res) => {
  const existing = sales.getSalesClientById(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, existing)) return res.status(403).json({ message: 'Not your sales client.' });
  const reason = sanitizeText(req.body?.reason);
  const updated = sales.setSalesStatus(req.params.id, 'not-sold', {
    reason,
    archivedAt: new Date().toISOString(),
  });
  if (!updated) return res.status(404).json({ message: 'Sales client not found.' });
  res.json({ client: updated });
});

app.post('/api/admin/sales/:id/secondary', salesAuth, (req, res) => {
  const existing = sales.getSalesClientById(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, existing)) return res.status(403).json({ message: 'Not your sales client.' });
  const interest = normalizeSecondaryInterest(req.body?.interest || req.body?.secondaryInterest);
  if (!interest) {
    return res.status(400).json({ message: 'Velg Redesign, Consulting eller et sekundært produkt.' });
  }
  const reason = sanitizeText(req.body?.reason);
  const updated = sales.setSalesStatus(req.params.id, 'secondary', {
    reason,
    interest,
    archivedAt: new Date().toISOString(),
  });
  if (!updated) return res.status(404).json({ message: 'Sales client not found.' });
  res.json({ client: updated });
});

app.post('/api/admin/sales/:id/restore', salesAuth, (req, res) => {
  const existing = sales.getSalesClientById(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, existing)) return res.status(403).json({ message: 'Not your sales client.' });
  const updated = sales.setSalesStatus(req.params.id, 'active');
  if (!updated) return res.status(404).json({ message: 'Sales client not found.' });
  res.json({ client: updated });
});

app.get('/api/admin/sales/:id/email-preview', salesAuth, (req, res) => {
  const client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });
  const origin = publicRequestOrigin(req);
  const kind = sanitizeText(req.query?.kind) === 'reminder' ? 'reminder' : 'thank-you';
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.type('html').send(buildSalesEmailPreviewPage(kind, {
    client,
    calendar: client.calendar || {},
    assetBase: `${origin}/email/sales`,
    siteUrl: origin,
    reminderKind: sanitizeText(req.query?.reminderKind) === '1h' ? '1h' : '24h',
    view: sanitizeText(req.query?.view),
  }));
});

app.get('/api/admin/email-templates', salesAuth, (_req, res) => {
  res.json({
    templates: listEmailTemplates(),
    mergeFields: mergeFieldsMeta(),
  });
});

app.post('/api/admin/email-templates', salesAuth, (req, res) => {
  const result = saveEmailTemplate(req.body || {});
  if (!result.ok) return res.status(400).json({ message: result.error });
  res.status(201).json({ template: result.template });
});

app.put('/api/admin/email-templates/:id', salesAuth, (req, res) => {
  const existing = getEmailTemplateById(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Template not found' });
  const result = saveEmailTemplate({ ...existing, ...(req.body || {}), id: existing.id });
  if (!result.ok) return res.status(400).json({ message: result.error });
  res.json({ template: result.template });
});

app.delete('/api/admin/email-templates/:id', salesAuth, (req, res) => {
  const result = deleteEmailTemplate(req.params.id);
  if (!result.ok) return res.status(404).json({ message: result.error });
  res.json({ ok: true });
});

app.post('/api/admin/email-templates/import', salesAuth, (req, res) => {
  const result = importEmailTemplate(req.body || {});
  if (!result.ok) return res.status(400).json({ message: result.error });
  res.status(201).json({ template: result.template });
});

app.post('/api/admin/email-drafts', salesAuth, (req, res) => {
  const draft = saveEmailDraft(req.body || {});
  const origin = publicRequestOrigin(req);
  res.json({
    draft,
    previewPc: `${origin}/email/preview/draft/${encodeURIComponent(draft.id)}?view=pc`,
    previewPhone: `${origin}/email/preview/draft/${encodeURIComponent(draft.id)}?view=phone`,
  });
});

app.get('/api/admin/sales/:id/compose-email', salesAuth, async (req, res) => {
  const client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });
  const templateKey = sanitizeText(req.query?.template) || 'thank-you';
  const sender = await resolveSalesSenderForAccount(req.salesUser);
  const needLines = await loadDeskNeedLines(client, templateKey);
  const composed = composeEmailForClient(client, templateKey, null, { sender, needLines });
  res.json({
    client: {
      id: client.id,
      businessName: client.businessName,
      contactPerson: client.contactPerson,
      contactEmail: client.contactEmail,
      meetingAt: client.meetingAt,
    },
    template: composed.template,
    merged: composed.merged,
    mergeFields: composed.mergeFields,
    sender,
  });
});

app.post('/api/admin/sales/:id/send-composed-email', salesAuth, async (req, res) => {
  try {
    let client = sales.getSalesClientById(req.params.id);
    if (!client) return res.status(404).json({ message: 'Sales client not found.' });
    if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });
    if (!emailLib.canSendEmail()) {
      return res.status(400).json({ message: salesEmailFailureMessage('smtp-not-configured') });
    }
    const templateKey = sanitizeText(req.body?.templateKey || req.body?.markAs) || 'thank-you';
    const service = isAsoldiServiceTemplate(templateKey, getEmailTemplateById(templateKey));
    const unsubscribed = asoldiMarketingSendBlock({
      to: sanitizeText(req.body?.to) || client.contactEmail,
      clientId: client.id,
      service,
    });
    if (unsubscribed) return res.status(409).json(unsubscribed);
    const isOnline = normalizeMeetingMode(client?.meetingMode) === 'online';
    const isWorkshop = isWorkshopEmailTemplate(templateKey);
    const isThankYou = isThankYouEmailTemplate(templateKey);
    const deskStampKey = workshopDeskEmailStampKey(templateKey);
    let calendarWarnings = [];
    if (isThankYou) {
      const syncResult = await syncCalendarInviteForThankYou(client, {
        actorAccountKey: thankYouSendActor(client, req.salesUser).actorAccountKey,
        requireMeetLink: isOnline,
      });
      client = syncResult.client || client;
      calendarWarnings = Array.isArray(syncResult.warnings) ? syncResult.warnings : [];
    }
    const applied = applyRecipientEmail(client, sanitizeText(req.body?.to));
    client = applied.client;
    const to = applied.recipient || sanitizeText(req.body?.to) || client.contactEmail;
    if (!to) return res.status(400).json({ message: salesEmailFailureMessage('missing-email') });
    const sender = await resolveSalesSenderForAccount(
      thankYouSendActor(client, req.salesUser).salesUser || req.salesUser
    );
    const needLines = await loadDeskNeedLines(client, templateKey);
    const composed = withAsoldiMarketingUnsubscribe(composeEmailForClient(client, templateKey, {
      html: req.body?.html,
      subject: req.body?.subject,
      preheader: req.body?.preheader,
    }, {
      sender,
      attachInvite: isThankYou,
      needLines,
    }).message, { clientId: client.id, service });
    const subject = composed.subject;
    await emailLib.sendEmail({
      to,
      from: composed.from,
      replyTo: composed.replyTo,
      bcc: salesEmailCopyBcc(to),
      subject,
      text: composed.text || htmlToPlainText(composed.html),
      html: composed.html,
      headers: composed.headers,
      attachments: composed.attachments,
      icalEvent: composed.icalEvent,
    });
    const markAs = sanitizeText(req.body?.markAs || req.body?.templateKey || templateKey).toLowerCase();
    const reminderKey = markAs.includes('1h')
      ? '1h'
      : (markAs.includes('3d') || markAs.includes('72h'))
        ? '3d'
        : markAs.includes('reminder') || markAs === '24h'
          ? '24h'
          : 'thankYou';
    let updated = client;
    if (deskStampKey) {
      const record = getWorkshopRecord(client);
      updated = sales.setSalesWorkshop(client.id, mergeWorkshopRecord(record, stampWorkshopDeskEmail(record, deskStampKey))) || client;
    } else if (shouldMarkSalesReminderSent(templateKey)) {
      updated = sales.markSalesReminderSent(client.id, reminderKey) || client;
    }
    const skipSalesMeet = isWorkshop || Boolean(deskStampKey);
    return res.json({
      ok: true,
      sent: true,
      meetLink: skipSalesMeet ? '' : (salesInboxMeetLink(client) || client?.calendar?.meetLink || ''),
      copyTo: salesEmailCopyBcc(to),
      client: updated || client,
      warnings: calendarWarnings,
      calendarInvite: skipSalesMeet ? false : Boolean(client?.calendar?.eventId),
    });
  } catch (error) {
    return res.status(500).json({ message: formatSmtpSendError(error) });
  }
});

/* ------------------------------------------------------------------ Offers (tilbud) */

function offerActor(req) {
  return sanitizeText(req.salesUser?.accountKey) || 'unknown';
}

function compactTiers() {
  return WEBSITE_TIERS.map((tier) => ({
    id: tier.id,
    name: tier.name,
    shortName: tier.shortName,
    offerName: tier.offerName,
    monthlyExMva: tier.monthlyExMva,
    pages: tier.pages,
    deliveryWeeks: tier.deliveryWeeks,
    includes: tier.includes,
  }));
}

function compactOfferClient(client = {}) {
  return {
    id: client.id,
    ownerId: client.ownerId || '',
    businessName: client.businessName || '',
    contactPerson: client.contactPerson || '',
    contactEmail: client.contactEmail || '',
    websiteEmail: client.websiteEmail || '',
    clientEmail: client.clientEmail || '',
    contactPhone: client.contactPhone || '',
    orgNumber: client.orgNumber || '',
    businessAddress: client.businessAddress || '',
    meetingPlace: client.meetingPlace || '',
    industry: client.industry || '',
    websiteDomain: client.websiteDomain || '',
    hasSalesNotes: Boolean(String(client.notes || '').trim()),
    hasProductNotes: Boolean(sanitizeText(client?.details?.meetingQuote?.productNotes)),
    workshopStartDate: sanitizeText(client?.details?.meetingQuote?.startDate),
    meetingQuote: client?.details?.meetingQuote || null,
    meetingAt: client.meetingAt || '',
    // The rows as the card presents them (purpose, slotKey, duplicateOf, partial, emptyFinal, pendingTranscript,
    // sentenceCount), recordings only (Møtedata and its count): a live-join placeholder has nothing to open.
    meetings: presentClientMeetings(client, null, { media: false }).filter((row) => !row.placeholder),
  };
}

function presentOffer(offer) {
  if (!offer) return null;
  const portal = offers.findPortalOfferForSales({
    salesOfferId: offer.id,
    salesClientId: offer.salesClientId,
  });
  return {
    ...offer,
    websiteCode: portal?.code || '',
    needsVerification: salesOffers.offerNeedsVerification(offer),
    canSend: salesOffers.offerCanBeSentBySales(offer),
    contractAvailable: offerContractIsAvailable(offer),
    previewCurrent: salesOffers.offerPreviewIsCurrent(offer),
    placeholders: findOfferPlaceholders(offer.email?.html),
  };
}

/**
 * Stored drafts keep the shell they were created with. Non-sent offers are brought up to the current
 * template (no envelope icon, left-aligned heading) on read so the fix shows up without a "Nytt tilbud".
 */
function refreshStoredOfferShell(offer, req, client = null) {
  if (!offer || salesOffers.offerContentIsLocked(offer)) return offer;
  let html = ensureOfferContractCta(
    refreshOfferShell(offer.email?.html || ''),
    buildPublicSalesPreviewContractUrl(client?.id)
  );
  const products = Array.isArray(offer.products) ? offer.products : [];
  const start = projectStartFromQuote(client?.details?.meetingQuote || {});
  if (products.length || offer.tierId) {
    html = syncOfferDeliveryLines(html, products, {
      tierId: offer.tierId || '',
      dueDate: offer.dueDate || '',
      alternatives: offer.alternatives,
      ...start,
    });
  }
  if (html === (offer.email?.html || '')) return offer;
  return salesOffers.updateSalesOffer(offer.id, { email: { html } }, { actor: offerActor(req), action: '' }) || offer;
}

function offerReadiness(client, offer = null, { to = '' } = {}) {
  const view = offer ? clientWithOfferParty(client, offer, { to }) : client;
  const missing = offerMissingFields(view);
  return { ready: missing.length === 0, missing, message: offerReadinessMessage(missing) };
}

/** Persist Til and the contract-block edits. Content stays locked after verification; the recipient still updates. */
function persistOfferDraft(offer, client, body, req, { content = true } = {}) {
  if (!offer || offer.status === 'sent') return offer;
  const patch = content && offer.status !== 'verified' && offer.status !== 'review-requested'
    ? offerPatchFromBody(body || {}, offer)
    : {};
  if (typeof (body || {}).contractLanguage === 'string') {
    patch.contractLanguage = normalizeContractLanguage(body.contractLanguage);
  }
  const recipient = offerRecipientPatch(body || {}, client);
  if (recipient) patch.party = { ...(patch.party || {}), ...recipient };
  if (!Object.keys(patch).length) return offer;
  const previewed = salesOffers.offerPreviewIsCurrent(offer);
  const updated = salesOffers.updateSalesOffer(offer.id, patch, { actor: offerActor(req), action: '' }) || offer;
  if (salesOffers.offerPreviewIsCurrent(updated)) return updated;
  // Same letter they already approved (only Til / empty party bookkeeping). Keep the approval.
  if (previewed && salesOffers.offerContentHash(offer, { includeParty: false }) === salesOffers.offerContentHash(updated, { includeParty: false })) {
    return salesOffers.markOfferPreviewed(updated.id, { actor: offerActor(req) }) || updated;
  }
  return updated;
}

/**
 * Fireflies recording of this client's booked sales meeting: the offer lock while it names a real
 * recording on the card, else the best sales recording (sales.pickLockedOfferMeetingId), else the first
 * row (a placeholder shows the meeting's recording state).
 */
function salesMeetingRef(client) {
  const meetings = Array.isArray(client?.meetings) ? client.meetings : [];
  const locked = sanitizeText(client?.lockedOfferMeetingId);
  const lockedRow = locked && !isPlaceholderMeetingId(locked) ? meetings.find((item) => item?.meetingId === locked) : null;
  if (lockedRow) return lockedRow;
  const picked = sales.pickLockedOfferMeetingId(client, { talkOf: storedTalkOf() });
  return meetings.find((item) => item?.meetingId === picked) || meetings[0] || null;
}

function formatOfferMeetingWhen(value = '') {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return sanitizeText(value);
  return new Date(ms).toLocaleString('nb-NO', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Oslo' });
}

/**
 * The offer page shows the booked sales meeting's placeholder only once Fireflies accepted a dispatch for it
 * (the live-join loop normally writes it right then; this only repairs a write that never happened). It never
 * invents a "Fireflies is in the meeting" row for a meeting the bot was not sent to, never brings back one
 * intake dropped, and never moves a placeholder off the room the bot was sent into.
 */
function ensureOfferMeetingHistory(client) {
  if (!client?.id) return client;
  if (normalizeMeetingMode(client.meetingMode) !== 'online') return client;
  const found = findLiveSessionForSlot(client, { kind: 'sales' });
  if (!found?.session?.dispatchedAt) return client;
  if ((client.meetings || []).some((row) => sanitizeText(row.meetingId) === found.slot.stubMeetingId)) return client;
  return recordLiveJoinMeeting(found.slot, found.session) || client;
}

function stripMeetingFromClientOffer(clientId, meetingId) {
  const offer = salesOffers.getOfferForClient(clientId);
  if (!offer || salesOffers.offerContentIsLocked(offer)) return;
  const currentIds = normalizeOfferMeetingIds(offer.meetingIds, offer.meetingId);
  const ids = currentIds.filter((id) => id !== sanitizeText(meetingId));
  if (ids.length === currentIds.length && sanitizeText(offer.meetingId) !== sanitizeText(meetingId)) return;
  salesOffers.updateSalesOffer(offer.id, {
    meetingIds: ids,
    meetingId: ids[0] || '',
  }, { actor: 'system', action: '' });
}

let firefliesMeetLinkBackfillSkipped = '';

/**
 * Rehome stored recordings onto the client whose booked Meet room they were recorded in and bring
 * every card and stored match in line (lib/fireflies-linking.js backfill). A store with no records
 * while cards hold recordings is not read as proof: the run is skipped, and said once, not every run.
 * `archiveLost`: the archive was gone (with no backup) when the ingest tick began.
 */
function applyFirefliesMeetLinkBackfill({ archiveLost = false } = {}) {
  const plan = firefliesLinker().backfill({ archiveLost });
  const skipped = sanitizeText(plan.skipped);
  if (skipped !== firefliesMeetLinkBackfillSkipped) {
    if (skipped) {
      console.warn(`[fireflies] meet-link backfill skipped (${skipped}): the archive holds no meetings while cards hold recordings.`);
    } else if (firefliesMeetLinkBackfillSkipped) {
      console.log('[fireflies] meet-link backfill runs again: the archive holds meetings.');
    }
    firefliesMeetLinkBackfillSkipped = skipped;
  }
  return plan;
}

let firefliesMeetLinkBackfillAt = 0;
let firefliesMeetLinkBackfillSummary = { scanned: 0, linked: 0, detached: 0 };

function ensureFirefliesMeetLinkBackfill({ force = false, archiveLost = false } = {}) {
  const now = Date.now();
  if (!force && now - firefliesMeetLinkBackfillAt < 15_000) return firefliesMeetLinkBackfillSummary;
  // An archive that does not parse (and has no readable backup) reads as empty: the backfill would
  // take that as proof and unlink every recording. The store has already raised the alarm.
  if (firefliesStoreSource('meetings') === 'unreadable') return firefliesMeetLinkBackfillSummary;
  firefliesMeetLinkBackfillAt = now;
  const plan = applyFirefliesMeetLinkBackfill({ archiveLost });
  firefliesMeetLinkBackfillSummary = {
    scanned: plan.scanned,
    linked: plan.linked,
    detached: plan.detached,
    ...(plan.skipped ? { skipped: plan.skipped } : {}),
    // The ingest tick's health: an empty archive while cards hold recordings tells the owner once.
    health: { archiveEmpty: sanitizeText(plan.skipped) === 'empty-store' },
  };
  if (plan.linked || plan.detached || plan.patched || plan.dropped || plan.slotsMoved || plan.locksMoved) {
    console.log(`[fireflies] meet-link backfill scanned=${plan.scanned} linked=${plan.linked} detached=${plan.detached} retagged=${plan.patched || 0} placeholders-covered=${plan.dropped || 0} slots-to-primary=${plan.slotsMoved || 0} offer-locks=${plan.locksMoved || 0}`);
  }
  return firefliesMeetLinkBackfillSummary;
}

function clientAfterFirefliesBackfill(client, { force = false } = {}) {
  ensureFirefliesMeetLinkBackfill({ force });
  return sales.getSalesClientById(client?.id) || client;
}

function dropUnknownOfferMeetings(offer, client) {
  if (!offer || salesOffers.offerContentIsLocked(offer)) return offer;
  const known = new Set((Array.isArray(client?.meetings) ? client.meetings : []).map((row) => sanitizeText(row.meetingId)));
  const currentIds = normalizeOfferMeetingIds(offer.meetingIds, offer.meetingId);
  const ids = currentIds.filter((id) => known.has(id));
  if (ids.length === currentIds.length && sanitizeText(offer.meetingId) === (ids[0] || '')) return offer;
  return salesOffers.updateSalesOffer(offer.id, {
    meetingIds: ids,
    meetingId: ids[0] || '',
  }, { actor: 'system', action: '' }) || { ...offer, meetingIds: ids, meetingId: ids[0] || '' };
}

/** The newest transcripts every tick, plus the paged date-window scan when due (lib/fireflies-ingest.js). */
async function ingestRecentFirefliesMeetLinks() {
  return ingestFirefliesTranscriptList({ apiKey: readFirefliesWebhookConfig().apiKey });
}

function firefliesClientMeetingRows() {
  const rows = [];
  for (const client of sales.getSalesClients()) {
    for (const row of client.meetings || []) rows.push({ clientId: client.id, row });
  }
  return rows;
}

/**
 * Link a fetched transcript to the client whose Meet it was (or that already holds it), but
 * only when that card does not show it yet or shows less (a summary that arrived later).
 */
function linkFetchedFirefliesTranscript(record) {
  const id = sanitizeText(record?.meetingId);
  if (!id) return null;
  const match = matchRecordingToClients(record);
  const holder = sales.findSalesClientByMeetingId(id);
  const ownerId = sanitizeText(match.best?.clientId) || sanitizeText(holder?.id);
  if (!ownerId) return null;
  const owner = sanitizeText(holder?.id) === ownerId ? holder : sales.getSalesClientById(ownerId);
  const ref = (owner?.meetings || []).find((row) => sanitizeText(row.meetingId) === id);
  // Live captions only refresh a card that already holds them (a pasted live link): a new link
  // would drop the placeholder while the bot is still recording.
  if (!ref && storedMeetingIsPartial(record)) return null;
  if (ref && !clientMeetingRefIsStale(ref, record)) return owner;
  return linkStoredTranscriptToClient(record, {
    clientId: ownerId,
    linkedBy: match.best ? 'meet-link' : '',
    reasons: match.best?.reasons || [],
  });
}

/** Full fetches for stored rows that are not final and for card ids with no stored copy. */
async function hydrateRecentStoredTranscripts({ max = 8 } = {}) {
  const config = readFirefliesWebhookConfig();
  if (!config.apiKey) return null;
  const plan = planFirefliesHydration({
    storedRows: listStoredFirefliesMeetings({ includeStubs: true }),
    clientRows: firefliesClientMeetingRows(),
    readStored: readStoredFirefliesMeeting,
    max,
  });
  return runFirefliesHydration(plan.fetch, {
    hydrate: (id) => hydrateFirefliesTranscript(id, { apiKey: config.apiKey }),
    onFetched: (record) => linkFetchedFirefliesTranscript(record),
  });
}

/** Cards that show less than the final stored copy are relinked. Nothing is fetched here. */
function hydratePendingClientTranscripts({ max = 10 } = {}) {
  const plan = planFirefliesHydration({
    clientRows: firefliesClientMeetingRows(),
    readStored: readStoredFirefliesMeeting,
    max: 0,
    maxRelinks: max,
  });
  let relinked = 0;
  for (const { clientId, meetingId } of plan.relink) {
    try {
      const row = (sales.getSalesClientById(clientId)?.meetings || []).find((item) => sanitizeText(item.meetingId) === meetingId);
      linkStoredTranscriptToClient(readStoredFirefliesMeeting(meetingId), {
        clientId,
        linkedBy: row?.linkedBy,
        reasons: row?.reasons?.length ? row.reasons : ['Transkriptet lå allerede i Fireflies-arkivet'],
      });
      relinked += 1;
    } catch (error) {
      console.warn(`[fireflies] relink id=${meetingId} client=${clientId} ${sanitizeText(error?.message) || error}`);
    }
  }
  return { relinked };
}

/**
 * Placeholders whose meeting is over: link the transcript that turned up, or mark the meeting
 * missing (or empty) and tell the team and the rep once (lib/fireflies-recording-watchdog.js).
 * Without a Fireflies key it still reports the meetings no bot was ever sent to.
 */
async function runFirefliesWatchdogStep() {
  const config = readFirefliesWebhookConfig();
  let owners = null;
  return runFirefliesRecordingWatchdog({
    getClients: () => sales.getSalesClients(),
    apiKey: config.apiKey,
    linkTranscript: (clientId, record, placeholder) => linkStoredTranscriptToClient(record, {
      clientId,
      // Found on the booked room, or by the id of the bot the hub sent in.
      linkedBy: normalizeFirefliesMeetLink(record.meetingLink) === normalizeFirefliesMeetLink(placeholder?.meetLink) ? 'meet-link' : 'live-join',
      reasons: ['Fireflies-opptaket av det bookede møtet'],
    }),
    patchPlaceholder: (clientId, meetingId, recording) => sales.patchSalesClientMeeting(clientId, meetingId, { recording }),
    recipientsFor: async (client) => {
      owners = owners || await salesOwnerEmailMap();
      return [config.notifyEmail, await firefliesRepEmailFor(client, owners)];
    },
    mayAlert: firefliesAlertAllowedFor,
    sendEmail: (message) => emailLib.sendEmail(message),
  });
}

let firefliesIngestAt = 0;
let firefliesIngestInFlight = null;
let firefliesIngestInterval = null;

function scheduleFirefliesTranscriptIngest({ force = false } = {}) {
  // Hub safe mode: ingest pulls real transcripts and drives offer AI, so it is opt-in (firefliesIngest).
  if (!safeModeAllows('firefliesIngest')) return null;
  const now = Date.now();
  if (firefliesIngestInFlight) return firefliesIngestInFlight;
  if (!force && now - firefliesIngestAt < 20_000) return null;
  firefliesIngestAt = now;
  firefliesIngestInFlight = (async () => {
    try {
      // Gone (with no backup) before the list step writes its first page: lost, not refilled, so the
      // backfill holds off and the owner hears it (archive-empty).
      const archiveLost = firefliesStoreSource('meetings') === 'missing';
      // Each step runs on its own, so one failing step or one odd client record never stops the rest.
      await runFirefliesIngestTick([
        ['list', () => ingestRecentFirefliesMeetLinks()],
        ['hydrate', () => hydrateRecentStoredTranscripts({ max: 8 })],
        ['backfill', () => ensureFirefliesMeetLinkBackfill({ force: true, archiveLost })],
        ['relink', () => hydratePendingClientTranscripts()],
        // Webhook-only steps (notify e-mail, media copy) for meetings the pull ingest brought in.
        // The follow-up picks meetings that are ready to send, from the copy the ingest just stored.
        ['follow-up', () => runFirefliesPullFollowUp({
          notify: (payload) => notifyFirefliesRecording(payload, readFirefliesWebhookConfig(), { ...firefliesClientDeps(), useStored: true, deferUntilFinal: false }),
          persistMedia: persistFirefliesMediaInBackground,
        })],
        ['watchdog', () => runFirefliesWatchdogStep()],
      ]);
      await maybeAlertFirefliesIngest({ sendEmail: (message) => emailLib.sendEmail(message) });
      // The ingest loop also watches the live-join loop: a dead one has nobody else to tell.
      await maybeAlertFirefliesLiveJoinHealth();
    } catch (error) {
      console.warn(`[fireflies] transcript ingest ${sanitizeText(error?.message) || error}`);
    } finally {
      firefliesIngestInFlight = null;
    }
  })();
  return firefliesIngestInFlight;
}

function startFirefliesTranscriptIngestLoop() {
  if (firefliesIngestInterval) return;
  firefliesIngestInterval = setInterval(() => {
    void scheduleFirefliesTranscriptIngest();
  }, SALES_REMINDER_POLL_MS);
}

let offerLetterFillInFlight = null;
let offerLetterFillInterval = null;

/** Contract letters fill on their own loop: a slow DeepSeek call never holds up the transcript pull. */
function scheduleOfferLetterFills() {
  // Same switch as the ingest: the fill runs DeepSeek on real transcripts.
  if (!safeModeAllows('firefliesIngest')) return null;
  if (offerLetterFillInFlight) return offerLetterFillInFlight;
  offerLetterFillInFlight = fillPendingContractLetters()
    .catch((error) => console.warn(`[offer] contract-letter fills ${sanitizeText(error?.message) || error}`))
    .finally(() => {
      offerLetterFillInFlight = null;
    });
  return offerLetterFillInFlight;
}

function startOfferLetterFillLoop() {
  if (offerLetterFillInterval) return;
  offerLetterFillInterval = setInterval(() => {
    void scheduleOfferLetterFills();
  }, SALES_REMINDER_POLL_MS);
}

/**
 * Transcripts already stored for this client's booked Meet, so Bytt opptak can list them. Live captions
 * wait for the finished copy, and a recording excluded from or pinned away from this client stays away.
 */
function linkCalendarSessionTranscripts(client) {
  if (!client?.id) return client;
  let current = client;
  const all = sales.getSalesClients();
  for (const meetLink of clientOwnedMeetLinks(current)) {
    const stored = listStoredFirefliesMeetingsForMeetLink(meetLink);
    for (const row of stored) {
      if (!row?.meetingId || storedMeetingIsPartial(row)) continue;
      const match = matchRecordingToClients(row, all);
      if (match.best?.clientId !== sanitizeText(current.id)) continue;
      const already = (current.meetings || []).some((item) => sanitizeText(item.meetingId) === sanitizeText(row.meetingId));
      if (already) continue;
      linkFirefliesMeeting(current.id, meetingRefForClient({ ...row, meetLink: row.meetingLink || meetLink }, {
        clientId: current.id,
        linkedBy: 'meet-link',
        confidence: 'high',
        reasons: ['Google Meet-lenken matcher kundens møte'],
      }, { linkedBy: 'meet-link' }));
      current = sales.getSalesClientById(current.id) || current;
    }
  }
  return current;
}

function loadStoredOrClientMeeting(client, meetingId) {
  const id = sanitizeText(meetingId);
  if (!id) return null;
  const stored = readStoredFirefliesMeeting(id);
  const compact = (client.meetings || []).find((row) => row.meetingId === id) || null;
  if (!stored && !compact) return null;
  return {
    ...(compact || {}),
    ...(stored || {}),
    meetingId: id,
    transcript: sanitizeText(stored?.transcript) || sanitizeText(compact?.transcript),
    summary: sanitizeText(stored?.summary) || sanitizeText(compact?.summary),
    hasTranscript: Boolean(sanitizeText(stored?.transcript) || compact?.hasTranscript),
    title: sanitizeText(stored?.title) || sanitizeText(compact?.title),
    when: sanitizeText(stored?.when) || sanitizeText(compact?.when),
    meetLink: sanitizeText(stored?.meetingLink || stored?.meetLink) || sanitizeText(compact?.meetLink),
    transcriptUrl: sanitizeText(stored?.transcriptUrl) || sanitizeText(compact?.transcriptUrl),
    purpose: sanitizeText(compact?.purpose) || sanitizeText(stored?.purpose),
  };
}

/**
 * Link a stored transcript to one client. Returns the client, or null when there is nothing to link
 * or the link was refused (excluded from this client, pinned or linked by a person elsewhere).
 */
function linkStoredTranscriptToClient(record, { clientId = '', linkedBy = '', reasons = [] } = {}) {
  const id = sanitizeText(record?.meetingId);
  const targetId = sanitizeText(clientId);
  if (!id || !targetId) return null;
  const client = sales.getSalesClientById(targetId);
  const existing = (client?.meetings || []).find((row) => sanitizeText(row.meetingId) === id);
  const ref = meetingRefForClient({
    ...record,
    meetLink: record.meetingLink || record.meetLink || existing?.meetLink,
  }, {
    clientId: targetId,
    businessName: client?.businessName,
    confidence: sanitizeText(existing?.confidence) || 'high',
    reasons: reasons.length ? reasons : (existing?.reasons || ['Fireflies-transkriptet er hentet']),
    linkedBy: sanitizeText(linkedBy) || existing?.linkedBy || 'meet-link',
  }, { linkedBy: sanitizeText(linkedBy) || existing?.linkedBy || 'meet-link' });
  const linked = firefliesLinker().tryLink(targetId, ref);
  return linked.refused ? null : linked.client;
}

function syncClientTranscriptFlagsFromStore(client) {
  if (!client?.id) return client;
  let current = client;
  for (const row of current.meetings || []) {
    const id = sanitizeText(row.meetingId);
    if (!id || isPlaceholderMeetingId(id) || row.hasTranscript) continue;
    const stored = readStoredFirefliesMeeting(id);
    if (!storedMeetingHasTalk(stored)) continue;
    current = linkStoredTranscriptToClient(stored, {
      clientId: current.id,
      linkedBy: row.linkedBy,
      reasons: row.reasons || ['Transkriptet lå allerede i Fireflies-arkivet'],
    }) || current;
  }
  return sales.getSalesClientById(client.id) || current;
}

function refreshOfferClientMeetings(client, { force = false } = {}) {
  if (!client?.id) return client;
  let current = ensureOfferMeetingHistory(client);
  current = clientAfterFirefliesBackfill(current, { force });
  current = linkCalendarSessionTranscripts(current);
  return syncClientTranscriptFlagsFromStore(current);
}

/**
 * Fetch one transcript now (a rep pasted it, or opened Fyll ut) unless the stored copy is
 * final, and link it to its client. A copy that is not final yet is linked and fetched again
 * by the ingest until it is.
 */
async function persistFetchedFirefliesTranscript(meetingId) {
  const id = sanitizeText(meetingId);
  const config = readFirefliesWebhookConfig();
  if (!id || isPlaceholderMeetingId(id) || !config.apiKey) return readStoredFirefliesMeeting(id);
  const stored = readStoredFirefliesMeeting(id);
  try {
    if (storedMeetingIsFinal(stored)) {
      linkFetchedFirefliesTranscript(stored);
      return stored;
    }
    const result = await hydrateFirefliesTranscript(id, { apiKey: config.apiKey });
    if (result.outcome !== 'fetched') {
      console.warn(`[fireflies] hydrate id=${id} ${result.outcome}: ${sanitizeText(result.error?.message) || result.error}`);
      return stored;
    }
    linkFetchedFirefliesTranscript(result.record);
    return result.record;
  } catch (error) {
    console.warn(`[fireflies] hydrate id=${id} ${sanitizeText(error?.message) || error}`);
    return stored;
  }
}

async function hydrateOfferMeetings(client, offer) {
  if (!client?.id) return client;
  const ids = [
    ...selectedOfferMeetingIds(client, offer),
    ...(Array.isArray(client.meetings) ? client.meetings.map((row) => row.meetingId) : []),
  ];
  const seen = new Set();
  let fetched = 0;
  for (const rawId of ids) {
    const id = sanitizeText(rawId);
    if (!id || seen.has(id) || isPlaceholderMeetingId(id)) continue;
    seen.add(id);
    const stored = readStoredFirefliesMeeting(id);
    // A rep is waiting (Fyll ut): what is not final is fetched now, but not ids whose last fetch
    // failed and are still in their pause, nor ones Fireflies was given up on.
    if (stored && !firefliesFetchDue(stored, { onDemand: true })) continue;
    if (fetched >= 4) break;
    await persistFetchedFirefliesTranscript(id);
    fetched += 1;
  }
  return sales.getSalesClientById(client.id) || client;
}

function selectedOfferMeetingIds(client, offer) {
  const ids = Array.isArray(offer?.meetingIds) ? offer.meetingIds.map((id) => sanitizeText(id)).filter(Boolean) : [];
  if (ids.length) return [...new Set(ids)];
  if (sanitizeText(offer?.meetingId)) return [sanitizeText(offer.meetingId)];
  return seedOfferMeetingIds(offer || {}, client);
}

function meetingsForOffer(client, offer) {
  return selectedOfferMeetingIds(client, offer)
    .map((id) => loadStoredOrClientMeeting(client, id))
    .filter(Boolean);
}

function primaryMeetingForOffer(client, offer) {
  const selected = meetingsForOffer(client, offer);
  return selected.find((row) => meetingHasOfferTalk(row)) || selected[0] || meetingForOffer(client, offer);
}

function meetingForOffer(client, offer) {
  const selected = meetingsForOffer(client, offer);
  if (selected[0]) return selected[0];
  if (sanitizeText(offer?.meetingSource) === 'manual' && sanitizeText(offer?.meetingId)) {
    const chosen = loadStoredOrClientMeeting(client, offer.meetingId);
    if (chosen) return chosen;
  }
  // The lock counts while it names a recording on this card: one that left (moved before these rules)
  // is another client's now, and the stored copy alone would hand this offer that client's transcript.
  const lock = sanitizeText(client?.lockedOfferMeetingId);
  const lockOnCard = Boolean(lock) && !isPlaceholderMeetingId(lock)
    && (client?.meetings || []).some((row) => sanitizeText(row.meetingId) === lock);
  if (client?.progression?.meetingHeld && lockOnCard) {
    const locked = loadStoredOrClientMeeting(client, lock);
    if (locked) return locked;
  }
  const ref = salesMeetingRef(client);
  if (ref?.meetingId) return readStoredFirefliesMeeting(ref.meetingId) || { ...ref, transcript: '' };
  const byLink = findStoredFirefliesMeetingForMeetLink(client?.calendar?.meetLink);
  if (byLink?.meetingId) {
    const match = matchRecordingToClients(byLink);
    if (match.best?.clientId === sanitizeText(client?.id)) {
      try {
        linkFirefliesMeeting(client.id, meetingRefForClient(byLink, byLink.match || {
          clientId: client.id,
          linkedBy: 'meet-link',
        }, { linkedBy: 'meet-link' }));
      } catch {
        // Display still works if the persist fails.
      }
      return byLink;
    }
  }
  return (client.meetings || [])[0] || null;
}

function syncOfferMeetingSelection(offer, client) {
  if (!offer) return offer;
  const ids = seedOfferMeetingIds(offer, client);
  const current = Array.isArray(offer.meetingIds) ? offer.meetingIds.map((id) => sanitizeText(id)).filter(Boolean) : [];
  const same = ids.length === current.length && ids.every((id, index) => id === current[index]);
  if (same && sanitizeText(offer.meetingId) === (ids[0] || '')) return offer;
  return salesOffers.updateSalesOffer(offer.id, {
    meetingIds: ids,
    meetingId: ids[0] || '',
  }, { actor: 'system', action: '' }) || { ...offer, meetingIds: ids, meetingId: ids[0] || '' };
}

/** Is the transcript of this offer meeting still on its way? Never true forever (lib/workshop-meetings.js). */
function offerMeetingPending(meeting = {}, { nowMs = Date.now() } = {}) {
  const stored = isPlaceholderMeetingId(meeting.meetingId) ? null : readStoredFirefliesMeeting(meeting.meetingId);
  return meetingTranscriptPending(meeting, { stored, nowMs });
}

/**
 * The offer page's meeting. The recording state comes from the row's own `recording` (a live-join
 * placeholder), never from the calendar's live-join stamps: liveJoined only while the bot is in the room,
 * no Fireflies link for a placeholder, and pendingTranscript never true forever (offerMeetingPending).
 */
function presentMeetingForOffer(meeting, offer, client = null) {
  if (!meeting) {
    const fallback = presentClientMeetings(client || {}, null, { media: false })[0];
    return fallback ? presentMeetingForOffer(fallback, offer, client) : null;
  }
  const placeholder = isPlaceholderMeetingId(meeting.meetingId);
  const recording = placeholder && meeting.recording && typeof meeting.recording === 'object' ? meeting.recording : null;
  const recordingState = sanitizeText(recording?.state);
  const view = sanitizeText(meeting.transcriptUrl);
  const hasTranscript = !placeholder && Boolean(sanitizeText(meeting.transcript) || meeting.hasTranscript);
  const hasSummary = !placeholder && Boolean(sanitizeText(meeting.summary));
  const stored = placeholder || hasTranscript || hasSummary ? null : readStoredFirefliesMeeting(meeting.meetingId);
  return {
    meetingId: meeting.meetingId || '',
    title: meeting.title || firefliesLiveJoinTitle(client) || 'Fireflies-møte',
    when: meeting.when || formatOfferMeetingWhen(meeting.startedAt || client?.meetingAt),
    durationMinutes: meeting.durationMinutes === '' || meeting.durationMinutes == null ? '' : Number(meeting.durationMinutes),
    hasTranscript,
    hasSummary,
    tooThin: meetingContextIsTooThin(meeting, { notes: offerProductNotes(client) }),
    pendingTranscript: !hasTranscript && !hasSummary && offerMeetingPending(meeting),
    // Fireflies finished this recording and nothing was said: "tomt opptak", not "on its way".
    emptyFinal: Boolean(stored) && storedMeetingIsEmptyFinal(stored),
    liveJoined: recordingState === 'recording',
    manual: sanitizeText(offer?.meetingSource) === 'manual',
    firefliesUrl: !placeholder && /^https:\/\/app\.fireflies\.ai\/view\//i.test(view) ? view : '',
    placeholder,
    recordingState,
    recordingMessage: sanitizeText(recording?.message),
  };
}

/**
 * The recordings the rep can pick for the offer (Bytt opptak): the card's rows as presentClientMeetings
 * shows them (a covered placeholder hidden), with purpose, duplicateOf and the placeholder's recording state.
 */
function presentOfferMeetings(client, offer) {
  const selectedIds = new Set(selectedOfferMeetingIds(client, offer));
  return presentClientMeetings(client || {}, null, { media: false }).map((row) => {
    const recording = row.placeholder && row.recording && typeof row.recording === 'object' ? row.recording : null;
    const recordingState = sanitizeText(recording?.state);
    return {
      meetingId: row.meetingId,
      title: row.title || 'Fireflies-møte',
      when: row.when || formatOfferMeetingWhen(row.startedAt),
      durationMinutes: row.durationMinutes === '' || row.durationMinutes == null ? '' : Number(row.durationMinutes),
      hasTranscript: Boolean(row.hasTranscript),
      purpose: sanitizeText(row.purpose),
      liveJoined: recordingState === 'recording',
      selected: selectedIds.has(sanitizeText(row.meetingId)),
      placeholder: Boolean(row.placeholder),
      recordingState,
      recordingMessage: sanitizeText(recording?.message),
      duplicateOf: sanitizeText(row.duplicateOf),
      // A real recording with no text: Fireflies finished it with nothing said, or it is still on its way.
      emptyFinal: Boolean(row.emptyFinal),
      pendingTranscript: Boolean(row.pendingTranscript),
    };
  }).sort((a, b) => Number(b.hasTranscript) - Number(a.hasTranscript));
}

async function offerIdentityValues(client, req) {
  const sender = await resolveSalesSenderForAccount(req.salesUser);
  return salesEmailMergeMap(client, client?.calendar || {}, sender);
}

function withResolvedOfferIdentity(email = {}, values = {}) {
  return {
    ...email,
    subject: resolveOfferIdentityTags(email.subject || '', values, { escape: false }),
    html: resolveOfferIdentityTags(email.html || '', values),
  };
}

function alternativeFingerprint(built) {
  const alts = Array.isArray(built?.alternatives) && built.alternatives.length
    ? built.alternatives
    : (built ? [{ products: built.products, billing: built.billing, oneTimeFees: built.oneTimeFees, tierId: built.tierId }] : []);
  return JSON.stringify(alts.map((alt) => ({
    tierId: sanitizeText(alt?.tierId),
    billing: alt?.billing === 'once' ? 'once' : 'month',
    fees: (Array.isArray(alt?.oneTimeFees) ? alt.oneTimeFees : []).map((fee) => `${sanitizeText(fee?.name)}:${Number(fee?.price) || 0}`),
    products: (Array.isArray(alt?.products) ? alt.products : []).map((item) => ({
      pages: Number(item?.pages) || 0,
      price: Number(item?.priceExMva) || 0,
      note: sanitizeText(item?.note),
      includes: (Array.isArray(item?.includes) ? item.includes : []).map((line) => sanitizeText(line)),
    })),
  })));
}

function quoteMatchesOffer(offer, built, sentence) {
  if (!offer || !built) return false;
  if (sanitizeText(offer.tierId) !== sanitizeText(built.tierId)) return false;
  if (alternativeFingerprint(offer) !== alternativeFingerprint(built)) return false;
  const html = offer.email?.html || '';
  if (!html.includes(sentence)) return false;
  const dual = Array.isArray(built.alternatives) && built.alternatives.length >= 2;
  if (dual && !/data-offer-or="1"|>(eller)</i.test(html)) return false;
  if (!dual && /data-offer-or="1"/.test(html)) return false;
  const once = built.billing === 'once';
  if (once && !html.includes('data-billing="once"')) return false;
  if (!once && html.includes('data-billing="once"') && !dual) return false;
  return true;
}

function applyMeetingQuoteToOffer(offer, client, { forceProducts = false } = {}) {
  if (!offer || salesOffers.offerContentIsLocked(offer)) return offer;
  if (forceProducts && offer.products?.length) return offer;
  if (!forceProducts && (offer.status !== 'draft' || salesOffers.offerPreviewIsCurrent(offer))) return offer;
  const built = buildOfferFromMeetingQuote(client?.details?.meetingQuote);
  if (!built) return offer;
  const sentence = workshopStartSentence(client?.details?.meetingQuote?.startDate);
  if (quoteMatchesOffer(offer, built, sentence)) return offer;
  const html = applyOfferProducts(
    ensureWorkshopSentence(offer.email?.html || '', sentence),
    built.products,
    {
      mvaIncluded: Boolean(offer.mvaIncluded),
      billing: built.billing,
      oneTimeFees: built.oneTimeFees,
      alternatives: built.alternatives,
      tierId: built.tierId,
      dueDate: offer.dueDate || '',
      ...projectStartFromQuote(client?.details?.meetingQuote || {}),
    },
  );
  const custom = quoteBuiltIsCustom(built);
  return salesOffers.updateSalesOffer(offer.id, {
    tierId: built.tierId,
    products: built.products,
    alternatives: built.alternatives,
    reviewRequested: custom ? true : (salesOffers.offerNeedsVerification({ ...offer, reviewRequested: false }) ? false : offer.reviewRequested),
    email: { html },
  }, { actor: 'meeting-quote', action: '', quotePlans: built }) || offer;
}

async function ensureOfferDraft(client, req) {
  const existing = salesOffers.getOfferForClient(client.id);
  if (existing) {
    if (salesOffers.offerContentIsLocked(existing) || salesOffers.offerPreviewIsCurrent(existing)) return existing;
    const refreshed = refreshStoredOfferShell(existing, req, client);
    const values = await offerIdentityValues(client, req);
    const email = withResolvedOfferIdentity(refreshed?.email || {}, values);
    const withIdentity = email.subject === (refreshed?.email?.subject || '') && email.html === (refreshed?.email?.html || '')
      ? refreshed
      : (salesOffers.updateSalesOffer(refreshed.id, { email }, { actor: offerActor(req), action: '' }) || refreshed);
    return applyMeetingQuoteToOffer(withIdentity, client);
  }
  const sender = await resolveSalesSenderForAccount(req.salesUser);
  const built = buildOfferFromMeetingQuote(client?.details?.meetingQuote);
  const sentence = workshopStartSentence(client?.details?.meetingQuote?.startDate);
  const email = withResolvedOfferIdentity(
    buildOfferEmailForClient(client, {
      products: built?.products || [],
      alternatives: built?.alternatives || [],
      billing: built?.billing || 'month',
      oneTimeFees: built?.oneTimeFees || [],
      nuances: { workshop: sentence },
      tierId: built?.tierId || '',
    }, { sender }),
    salesEmailMergeMap(client, client?.calendar || {}, sender)
  );
  return salesOffers.createSalesOffer({
    salesClientId: client.id,
    ownerId: sanitizeText(client.ownerId) || sanitizeText(req.salesUser?.accountKey),
    email: { subject: email.subject, preheader: email.preheader, html: email.html },
    products: built?.products || [],
    alternatives: built?.alternatives || [],
    tierId: built?.tierId || '',
    reviewRequested: quoteBuiltIsCustom(built),
    meetingId: salesMeetingRef(client)?.meetingId || '',
  }, { actor: offerActor(req) });
}

function offerPatchFromBody(body = {}, current = {}) {
  const patch = {};
  const email = {};
  if (typeof body.subject === 'string') email.subject = body.subject;
  if (typeof body.preheader === 'string') email.preheader = body.preheader;
  if (typeof body.html === 'string') email.html = body.html;
  if (Object.keys(email).length) patch.email = email;
  if (typeof body.meetingId === 'string') patch.meetingId = body.meetingId;
  if (typeof body.reviewRequested === 'boolean') patch.reviewRequested = body.reviewRequested;

  const mvaChanged = typeof body.mvaIncluded === 'boolean' && body.mvaIncluded !== Boolean(current.mvaIncluded);
  const mvaIncluded = mvaChanged ? body.mvaIncluded : Boolean(current.mvaIncluded);
  if (mvaChanged) patch.mvaIncluded = mvaIncluded;

  let products = Array.isArray(body.products) ? salesOffers.normalizeOfferProducts(body.products, { strict: true }) : null;
  const tierChanged = typeof body.tierId === 'string' && sanitizeText(body.tierId) !== sanitizeText(current.tierId);
  if (tierChanged) {
    const tierId = salesOffers.normalizeOfferTierId(body.tierId) || (sanitizeText(body.tierId) === '' ? '' : current.tierId);
    patch.tierId = tierId;
    products = productsWithTier(products || current.products || [], tierId);
    // Skreddersydd always goes via admin. Coming back to a standard tier resets the flag so the rep decides
    // again (the checkbox in the composer) instead of inheriting "review" from the custom pick.
    if (tierId === CUSTOM_TIER_ID) patch.reviewRequested = true;
    else if (current.tierId === CUSTOM_TIER_ID && typeof body.reviewRequested !== 'boolean') patch.reviewRequested = false;
  }
  if (current.tierId === CUSTOM_TIER_ID && !tierChanged) patch.reviewRequested = true;
  if (typeof body.dueDate === 'string') patch.dueDate = normalizeDueDate(body.dueDate);
  const dueDate = Object.prototype.hasOwnProperty.call(patch, 'dueDate') ? patch.dueDate : normalizeDueDate(current.dueDate);
  if (products || mvaChanged || Object.prototype.hasOwnProperty.call(patch, 'dueDate')) {
    const list = products || current.products || [];
    if (products) patch.products = products;
    const html = typeof email.html === 'string' ? email.html : current.email?.html || '';
    const tierId = patch.tierId || current.tierId || '';
    const alternatives = salesOffers.offerHasDualAlternatives(current)
      ? salesOffers.normalizeOfferAlternatives(current.alternatives, current)
      : [];
    patch.email = {
      ...(patch.email || {}),
      html: applyOfferProducts(html, list, {
        mvaIncluded,
        dueDate,
        tierId,
        alternatives,
      }),
    };
  }
  if (body.party && typeof body.party === 'object') patch.party = body.party;
  if (typeof body.contractLanguage === 'string') patch.contractLanguage = normalizeContractLanguage(body.contractLanguage);
  return patch;
}

/** Til is the website email on the client card. Offer saves do not keep a separate recipient. */
function offerRecipientPatch(body = {}) {
  if (typeof body.to !== 'string') return null;
  return { contactEmail: '' };
}

async function notifyOfferReviewRequested(offer, client, req) {
  const config = readFirefliesWebhookConfig();
  const origin = publicRequestOrigin(req);
  const sender = await resolveSalesSenderForAccount(req.salesUser);
  const link = `${origin}/admin?tab=offers&offer=${encodeURIComponent(offer.id)}`;
  const text = [
    `Se gjennom tilbud: ${client.businessName}`,
    `Selger: ${sender.fullName || sender.name || offerActor(req)}`,
    `Pakke: ${offer.tierId === CUSTOM_TIER_ID ? 'Skreddersydd' : tierById(offer.tierId)?.name || 'ikke valgt'}`,
    '',
    summarizeOfferProducts(offer.products, { mvaIncluded: offer.mvaIncluded }),
    '',
    `Åpne i admin: ${link}`,
  ].join('\n');
  if (!emailLib.canSendEmail()) return { sent: false, reason: 'smtp-not-configured' };
  await emailLib.sendEmail({
    to: config.notifyEmail,
    subject: `Se gjennom tilbud — ${client.businessName}`,
    text,
    html: `<pre style="font-family:Arial,Helvetica,sans-serif;white-space:pre-wrap;line-height:1.5;">${escapeOfferHtml(text)}</pre><p><a href="${escapeOfferHtml(link)}" style="display:inline-block;background:#FF5B00;color:#fff;text-decoration:none;padding:10px 16px;border-radius:8px;font-weight:700;">Åpne tilbudet</a></p>`,
  });
  return { sent: true, to: config.notifyEmail };
}

async function notifyOfferVerified(offer, client, req) {
  const origin = publicRequestOrigin(req);
  const owners = await salesOwnerEmailMap();
  const to = owners[sanitizeText(offer.ownerId)]
    || (await accountKeyToEmail(offer.ownerId))
    || readFirefliesWebhookConfig().notifyEmail;
  const link = `${origin}/sales?flow=${encodeURIComponent(client.id)}&step=3`;
  const text = [
    `Verifisert tilbud klart: ${client.businessName}`,
    offer.adminNote ? `Melding fra admin: ${offer.adminNote}` : '',
    '',
    summarizeOfferProducts(offer.products, { mvaIncluded: offer.mvaIncluded }),
    '',
    `Åpne og send tilbudet: ${link}`,
  ].filter((line, index, all) => line !== '' || all[index - 1] !== '').join('\n');
  if (!emailLib.canSendEmail()) return { sent: false, reason: 'smtp-not-configured' };
  await emailLib.sendEmail({
    to,
    subject: `Verifisert tilbud — ${client.businessName}`,
    text,
    html: `<pre style="font-family:Arial,Helvetica,sans-serif;white-space:pre-wrap;line-height:1.5;">${escapeOfferHtml(text)}</pre>`,
  });
  return { sent: true, to };
}

async function offerContractBuffer(offer, client, { to = '' } = {}) {
  const inputs = contractInputsForOffer(offer, client);
  if (!offerContractIsAvailable(offer)) {
    throw new Error(offer.tierId === CUSTOM_TIER_ID
      ? 'Kontrakten for skreddersydd tilbud lages av admin (Speil e-post i kontrakt) før verifisering.'
      : 'Velg en nettside-tier før kontrakten kan lages.');
  }
  const view = clientWithOfferParty(client, offer, { to });
  const buffer = await buildContractPdf({ client: view, ...inputs });
  const fileName = contractFileName({ client: view, tierId: inputs.summary && inputs.preferSummary && offer.tierId === CUSTOM_TIER_ID ? CUSTOM_TIER_ID : offer.tierId });
  return { buffer, fileName };
}

function offerProductNotes(client) {
  return sanitizeText(client?.details?.meetingQuote?.productNotes);
}

async function persistClientIntent(offer, client, { force = false, actor = '' } = {}) {
  if (!offer || offer.status === 'sent') return offer;
  if (!force && offer.status !== 'review-requested' && offer.status !== 'verified') return offer;
  const meetings = meetingsForOffer(client, offer);
  const meeting = primaryMeetingForOffer(client, offer);
  const quote = client?.details?.meetingQuote || {};
  const notes = offerProductNotes(client);
  const sourceHash = clientIntentSourceHash({ meeting: meeting || {}, meetings, quote, products: offer.products, notes });
  if (!force && offer.clientIntent?.sourceHash === sourceHash && offer.clientIntent?.headline) return offer;
  const briefing = await summarizeClientIntent({
    client,
    meeting: meeting || {},
    meetings,
    quote,
    products: offer.products,
    notes,
  });
  return salesOffers.updateSalesOffer(offer.id, {
    clientIntent: { ...briefing, sourceHash, generatedAt: new Date().toISOString() },
  }, { actor, action: '' }) || offer;
}

function clientForOfferFill(client) {
  return { ...client, notes: offerProductNotes(client) };
}

function workshopSentenceForClient(client) {
  return workshopStartSentence(sanitizeText(client?.details?.meetingQuote?.startDate));
}

function offerContextBlocker(client, meeting, meetings = []) {
  const notes = offerProductNotes(client);
  const list = Array.isArray(meetings) && meetings.length ? meetings : (meeting ? [meeting] : []);
  const hasTalk = list.some((row) => sanitizeText(row?.transcript) || sanitizeText(row?.summary));
  if (!hasTalk && notes.length < 15) return 'Ingen møtedata eller produktnotater å fylle tilbudet med.';
  if (meetingContextIsTooThin(meeting || list[0] || {}, { notes, meetings: list })) {
    return 'Opptaket har under 10 linjer, og produktnotatene er for korte til å fylle tilbudet.';
  }
  return '';
}

function stampOfferLetterFilled(clientId, offer) {
  const client = sales.getSalesClientById(clientId);
  if (!client || client.offerLetterFilledAt) return client;
  if (!offerLetterSlotsFilled(offer?.email?.html)) return client;
  return sales.updateSalesClient(clientId, { offerLetterFilledAt: new Date().toISOString() }) || client;
}

function loadedMeetingsForOfferFill(client, offer) {
  const selected = meetingsForOffer(client, offer);
  const extra = (Array.isArray(client?.meetings) ? client.meetings : [])
    .map((row) => loadStoredOrClientMeeting(client, row.meetingId))
    .filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const row of [...selected, ...extra]) {
    const id = sanitizeText(row?.meetingId);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(row);
  }
  return out;
}

async function maybeFillContractLetter(client, req) {
  if (!client?.id) return null;
  const offer = salesOffers.getOfferForClient(client.id);
  if (!salesOffers.offerLetterCanFill(offer)) return offer;
  try {
    return await fillOpenOfferSlotsFromSalesMeeting(offer, client, req);
  } catch (error) {
    console.warn(`[offer] contract-letter fill ${sanitizeText(error?.message) || error}`);
    return offer;
  }
}

// Per client: a fill that changes nothing waits longer each time, until the client's
// recordings or the offer change.
const offerLetterFillBackoff = createKeyedBackoff();

function offerLetterFillFingerprint(client, offer) {
  const meetings = (client?.meetings || [])
    .map((row) => `${sanitizeText(row.meetingId)}:${row.hasTranscript ? 1 : 0}:${sanitizeText(row.summary).length}`)
    .join('|');
  return `${meetings}#${sanitizeText(offer?.updatedAt)}`;
}

async function fillPendingContractLetters() {
  const req = { salesUser: { accountKey: 'fireflies' } };
  const pending = [];
  const now = Date.now();
  for (const client of sales.getSalesClients()) {
    if (client.offerLetterApprovedAt) continue;
    const offer = salesOffers.getOfferForClient(client.id);
    if (!salesOffers.offerLetterCanFill(offer)) continue;
    if (offerLetterSlotsFilled(offer?.email?.html)) {
      stampOfferLetterFilled(client.id, offer);
      continue;
    }
    // Live captions of a meeting still under way are no basis for the letter: wait for the real transcript.
    if ((client.meetings || []).some((row) => storedMeetingIsPartial(readStoredFirefliesMeeting(row.meetingId)))) continue;
    const fingerprint = offerLetterFillFingerprint(client, offer);
    if (!offerLetterFillBackoff.due(client.id, fingerprint, now)) continue;
    pending.push({ client, offer, fingerprint, sent: offer.status === 'sent' });
  }
  pending.sort((a, b) => Number(b.sent) - Number(a.sent));
  for (const row of pending.slice(0, 4)) {
    try {
      const after = await maybeFillContractLetter(row.client, req);
      if (sanitizeText(after?.email?.html) !== sanitizeText(row.offer?.email?.html)) offerLetterFillBackoff.clear(row.client.id);
      else offerLetterFillBackoff.idle(row.client.id, row.fingerprint, Date.now());
    } catch (error) {
      console.warn(`[offer] contract-letter fill client=${row.client.id} ${sanitizeText(error?.message) || error}`);
    }
  }
}

/** Fill empty letter slots when the selected Fireflies meeting (or product notes) can support it. */
async function autoFillOfferIfReady(offer, client, req) {
  if (!offer || !salesOffers.offerLetterCanFill(offer)) return offer;
  try {
    return await fillOpenOfferSlotsFromSalesMeeting(offer, client, req);
  } catch (error) {
    console.warn(`[offer] autofill ${sanitizeText(error?.message) || error}`);
    return offer;
  }
}

function offerSendToEmail(client, requested = '') {
  return normalizeEmail(requested)
    || normalizeEmail(resolveWebsiteEmail(client))
    || normalizeEmail(client?.contactEmail)
    || normalizeEmail(client?.clientEmail);
}

async function portalAccountForClient(client, requested = '') {
  const preferred = offerSendToEmail(client, requested);
  const seen = new Set();
  for (const raw of [preferred, client?.clientEmail, client?.websiteEmail, client?.contactEmail]) {
    const email = normalizeEmail(raw);
    if (!isValidEmail(email) || seen.has(email)) continue;
    seen.add(email);
    let user = null;
    try {
      user = await findClientUserByEmail(email);
    } catch {
      user = null;
    }
    if (user) return { email, found: true, userId: user.id, user };
  }
  return { email: preferred, found: false, userId: '', user: null };
}

/** Writes the meeting transcript and sales notes into still-empty offer slots. */
async function fillOpenOfferSlotsFromSalesMeeting(offer, client, req) {
  if (!offer || !salesOffers.offerLetterCanFill(offer)) return offer;
  const html = offer.email?.html || '';
  const open = ['need', 'project', 'terms', 'benefits'].some((slot) => offerSlotIsOpen(html, slot));
  if (!open) {
    stampOfferLetterFilled(client.id, offer);
    return offer;
  }
  const loaded = loadedMeetingsForOfferFill(client, offer);
  const decision = offerAutoFillDecision({
    offer,
    meetings: loaded,
    selectedIds: selectedOfferMeetingIds(client, offer),
    // Noise under 10 lines with no product notes leaves the slots open, as Fyll ut refuses it.
    tooThin: (list) => Boolean(offerContextBlocker(client, list[0], list)),
  });
  if (decision.action !== 'fill') return offer;
  const meetings = decision.meetings;
  const meeting = meetings[0] || primaryMeetingForOffer(client, offer);
  if (!aiTaskConfigured('offer.fill-from-transcript', isDeepseekConfigured)) return offer;
  const nuances = await fillOfferFromTranscript({
    client: clientForOfferFill(client),
    meeting: meeting || {},
    meetings,
    products: offer.products,
    tierId: offer.tierId,
    quote: client?.details?.meetingQuote || {},
  });
  const filled = refreshOfferShell(fillOfferSlots(html, {
    ...nuances,
    workshop: workshopSentenceForClient(client),
  }, { onlyOpen: true }));
  if (filled === html) return offer;
  const meetingIds = meetings.map((row) => sanitizeText(row?.meetingId)).filter(Boolean);
  const updated = salesOffers.updateSalesOffer(offer.id, {
    email: { html: filled },
    meetingIds: meetingIds.length ? meetingIds : selectedOfferMeetingIds(client, offer),
    meetingId: meetingIds[0] || sanitizeText(meeting?.meetingId),
  }, { actor: offerActor(req), action: 'ai-filled', note: sanitizeText(meeting?.title) }) || offer;
  stampOfferLetterFilled(client.id, updated);
  return updated;
}

/** The exact message the client receives (merge fields resolved, hosted assets), used for preview and send. */
async function composeOfferMessage(offer, client, req, { to = '' } = {}) {
  const sender = await resolveSalesSenderForAccount(req.salesUser);
  const view = clientWithOfferParty(client, offer, { to });
  const composed = composeEmailForClient(view, 'offer', {
    html: ensureOfferContractCta(refreshOfferShell(offer.email.html), buildPublicSalesPreviewContractUrl(client.id)),
    subject: offer.email.subject,
    preheader: offer.email.preheader,
  }, { sender, attachInvite: false, offer: { products: offer.products, mvaIncluded: offer.mvaIncluded } }).message;
  return { sender, composed };
}

/** Why a rep cannot send this offer right now ('' when they can). Mirrors the composer's disabled hints. */
function offerSendBlocker(offer, { ignoreReviewGate = false, contractOnly = false } = {}) {
  if (!offer.products.length) return 'Velg en nettside-tier (eller få tilbudet verifisert) før du sender.';
  if (!ignoreReviewGate && !salesOffers.offerCanBeSentBySales(offer)) {
    return offer.status === 'review-requested'
      ? 'Tilbudet venter på gjennomgang hos admin.'
      : 'Dette tilbudet må kjøres via admin først (skreddersydd eller merket for gjennomgang).';
  }
  if (contractOnly) return '';
  const placeholders = findOfferPlaceholders(offer.email.html);
  if (placeholders.length) {
    return `E-posten har ${placeholders.length} felt fra malen som ikke er fylt ut: ${placeholders.slice(0, 3).map((label) => `«${label}»`).join(', ')}${placeholders.length > 3 ? ' …' : ''}. Fyll ut eller slett dem før du sender, eller velg Signer nå for å sende avtalen under møtet.`;
  }
  return '';
}

/** In-meeting send: short cover + contract. The stored letter (transcript slots) is not what the client receives. */
async function composeContractOnlyMessage(offer, client, req, { to = '' } = {}) {
  const sender = await resolveSalesSenderForAccount(req.salesUser);
  const view = clientWithOfferParty(client, offer, { to });
  const built = buildContractOnlyEmailForClient(view, {
    sender,
    attached: false,
    contractUrl: buildPublicSalesPreviewContractUrl(client.id),
  });
  const composed = composeEmailForClient(view, 'offer', {
    html: built.html,
    subject: built.subject,
    preheader: built.preheader,
  }, { sender, attachInvite: false, offer: { products: offer.products, mvaIncluded: offer.mvaIncluded } }).message;
  return { sender, composed };
}

function sendPdf(res, buffer, fileName, { download = false } = {}) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(fileName)}`);
  res.send(buffer);
}

// --- Sales side: one offer per client --------------------------------------------------------

app.get('/api/admin/sales/:id/offer', salesAuth, async (req, res) => {
  let client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });
  void scheduleFirefliesTranscriptIngest();
  client = refreshOfferClientMeetings(client, { force: true });
  let offer = await ensureOfferDraft(client, req);
  offer = dropUnknownOfferMeetings(offer, client);
  client = sales.getSalesClientById(client.id) || client;
  offer = dropUnknownOfferMeetings(salesOffers.getOfferForClient(client.id) || offer, client);
  offer = syncOfferMeetingSelection(offer, client);
  if (salesOffers.offerLetterCanFill(offer)) {
    offer = await autoFillOfferIfReady(offer, client, req);
    client = stampOfferLetterFilled(client.id, offer) || client;
  }
  const sender = await resolveSalesSenderForAccount(req.salesUser);
  const meeting = primaryMeetingForOffer(client, offer);
  const portalAccount = await portalAccountForClient(client);
  res.json({
    offer: presentOffer(offer),
    client: compactOfferClient(client),
    readiness: offerReadiness(client, offer),
    tiers: compactTiers(),
    mergeFields: mergeFieldsMeta(),
    sender,
    deepseek: aiTaskConfigured('offer.fill-from-transcript', isDeepseekConfigured),
    meeting: presentMeetingForOffer(meeting, offer, client),
    meetings: presentOfferMeetings(client, offer),
    canSendEmail: emailLib.canSendEmail(),
    portalAccount: { email: portalAccount.email, found: portalAccount.found },
  });
});

app.get('/api/admin/sales/:id/offer/meeting', salesAuth, async (req, res) => {
  let client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });
  void scheduleFirefliesTranscriptIngest();
  client = refreshOfferClientMeetings(client);
  let offer = salesOffers.getOfferForClient(client.id);
  offer = dropUnknownOfferMeetings(offer, client);
  client = sales.getSalesClientById(client.id) || client;
  offer = dropUnknownOfferMeetings(salesOffers.getOfferForClient(client.id) || offer, client);
  offer = syncOfferMeetingSelection(offer, client);
  const meeting = primaryMeetingForOffer(client, offer);
  return res.json({
    meeting: presentMeetingForOffer(meeting, offer, client),
    meetings: presentOfferMeetings(client, offer),
  });
});

app.put('/api/admin/sales/:id/offer', salesAuth, async (req, res) => {
  const client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });
  const current = await ensureOfferDraft(client, req);
  if (current.status === 'sent') {
    return res.status(409).json({ message: 'Tilbudet er allerede sendt. Start et nytt tilbud for å endre.', offer: presentOffer(current) });
  }
  if (salesOffers.offerContentIsLocked(current) && !req.salesUser?.isAdmin) {
    const updated = persistOfferDraft(current, client, req.body, req, { content: false });
    return res.json({ offer: presentOffer(updated), readiness: offerReadiness(client, updated) });
  }
  const updated = persistOfferDraft(current, client, req.body, req);
  res.json({ offer: presentOffer(updated), readiness: offerReadiness(client, updated) });
});

app.post('/api/admin/sales/:id/offer/new', salesAuth, async (req, res) => {
  const client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });
  const current = salesOffers.getOfferForClient(client.id);
  if (current && current.status !== 'sent') return res.json({ offer: presentOffer(current), copied: false });
  const sender = await resolveSalesSenderForAccount(req.salesUser);
  const values = salesEmailMergeMap(client, client?.calendar || {}, sender);
  const previous = current?.status === 'sent' ? current : null;
  const built = buildOfferFromMeetingQuote(client?.details?.meetingQuote);
  const email = withResolvedOfferIdentity(
    previous?.email?.html
      ? previous.email
      : buildOfferEmailForClient(client, {
        products: built?.products || [],
        alternatives: built?.alternatives || [],
        billing: built?.billing || 'month',
        oneTimeFees: built?.oneTimeFees || [],
        nuances: { workshop: workshopStartSentence(client?.details?.meetingQuote?.startDate) },
        tierId: built?.tierId || '',
      }, { sender }),
    values
  );
  const created = salesOffers.createSalesOffer({
    salesClientId: client.id,
    ownerId: sanitizeText(client.ownerId) || sanitizeText(req.salesUser?.accountKey),
    email: { subject: email.subject, preheader: email.preheader, html: email.html },
    products: previous?.products?.length ? previous.products : (built?.products || []),
    alternatives: previous?.alternatives?.length >= 2 ? previous.alternatives : (built?.alternatives || []),
    tierId: previous?.tierId || built?.tierId || '',
    mvaIncluded: Boolean(previous?.mvaIncluded),
    party: previous?.party || {},
    reviewRequested: previous ? Boolean(previous.reviewRequested) : quoteBuiltIsCustom(built),
    meetingIds: previous?.meetingIds?.length
      ? previous.meetingIds
      : seedOfferMeetingIds({ status: 'draft', meetingId: previous?.meetingId || '' }, client),
    meetingId: previous?.meetingId || '',
    meetingSource: previous?.meetingSource || '',
    contract: previous?.contract?.summary
      ? { summary: previous.contract.summary, generatedAt: previous.contract.generatedAt || '' }
      : {},
  }, { actor: offerActor(req) });
  const synced = applyMeetingQuoteToOffer(created, client);
  const copied = Boolean(previous?.email?.html);
  const filled = copied ? synced : await autoFillOfferIfReady(synced, client, req);
  res.status(201).json({ offer: presentOffer(filled), copied });
});

app.post('/api/admin/sales/:id/offer/fill', salesAuth, async (req, res) => {
  let client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });
  if (!aiTaskConfigured('offer.fill-from-transcript', isDeepseekConfigured)) return res.status(503).json({ message: aiUnavailableMessage('offer.fill-from-transcript', 'DeepSeek er ikke konfigurert (DEEPSEEK_API_KEY mangler).') });
  let current = await ensureOfferDraft(client, req);
  if (!salesOffers.offerLetterCanFill(current)) {
    return res.status(409).json({ message: 'Tilbudet er låst. Innholdet kan ikke skrives om fra transkriptet.' });
  }
  client = clientAfterFirefliesBackfill(client);
  current = dropUnknownOfferMeetings(current, client);
  client = await hydrateOfferMeetings(client, current);
  client = sales.getSalesClientById(client.id) || client;
  current = dropUnknownOfferMeetings(salesOffers.getOfferForClient(client.id) || current, client);
  current = syncOfferMeetingSelection(current, client);
  const fromProfile = Boolean(req.body?.fromProfile);
  const meetings = fromProfile ? [] : meetingsForOffer(client, current);
  const meeting = fromProfile ? null : primaryMeetingForOffer(client, current);
  if (!fromProfile) {
    const contextBlocker = offerContextBlocker(client, meeting, meetings);
    if (contextBlocker) return res.status(400).json({ message: contextBlocker });
  }
  try {
    const force = Boolean(req.body?.force);
    const html = typeof req.body?.html === 'string' && !force ? req.body.html : current.email.html;
    const nuances = await fillOfferFromTranscript({
      client: clientForOfferFill(client),
      meeting: meeting || {},
      meetings,
      products: current.products,
      tierId: current.tierId,
      quote: client?.details?.meetingQuote || {},
      source: fromProfile ? 'profile' : 'transcript',
    });
    const filled = refreshOfferShell(fillOfferSlots(html, {
      ...nuances,
      workshop: workshopSentenceForClient(client),
    }, { onlyOpen: !force }));
    const meetingIds = selectedOfferMeetingIds(client, current);
    const updated = salesOffers.updateSalesOffer(current.id, {
      email: { html: filled },
      meetingIds,
      meetingId: meetingIds[0] || sanitizeText(meeting?.meetingId),
    }, { actor: offerActor(req), action: 'ai-filled', note: fromProfile ? 'kundekort' : sanitizeText(meeting?.title) });
    stampOfferLetterFilled(client.id, updated);
    res.json({ offer: presentOffer(updated), nuances });
  } catch (error) {
    const status = Number(error?.status) >= 400 ? Number(error.status) : 502;
    res.status(status).json({ message: sanitizeText(error?.message) || 'AI-utfylling feilet.' });
  }
});

app.post('/api/admin/sales/:id/offer/use-meeting', salesAuth, async (req, res) => {
  // Reassigned below after each link, to read the fresh client.
  let client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });
  const current = await ensureOfferDraft(client, req);
  if (salesOffers.offerContentIsLocked(current)) {
    return res.status(409).json({ message: 'Tilbudet er låst. Møtegrunnlaget kan ikke byttes.' });
  }
  if (req.body?.clear) {
    const ids = seedOfferMeetingIds({ ...current, meetingIds: [], meetingId: '', status: 'draft' }, client);
    const updated = salesOffers.updateSalesOffer(current.id, {
      meetingIds: ids,
      meetingId: ids[0] || '',
      meetingSource: '',
    }, { actor: offerActor(req), action: 'meeting-auto', note: '' });
    const meeting = primaryMeetingForOffer(client, updated);
    return res.json({
      offer: presentOffer(updated),
      meeting: presentMeetingForOffer(meeting, updated, client),
      meetings: presentOfferMeetings(client, updated),
    });
  }
  const meetingId = sanitizeText(req.body?.meetingId);
  const pasted = sanitizeText(req.body?.title || req.body?.query || '');
  if (Array.isArray(req.body?.meetingIds) && !pasted) {
    const known = new Set((client.meetings || []).map((row) => sanitizeText(row.meetingId)));
    const nextIds = normalizeOfferMeetingIds(req.body.meetingIds).filter((id) => known.has(id));
    const updated = salesOffers.updateSalesOffer(current.id, {
      meetingIds: nextIds,
      meetingId: nextIds[0] || '',
      meetingSource: 'manual',
    }, { actor: offerActor(req), action: 'meeting-picked', note: 'Valgte opptak' });
    const meeting = primaryMeetingForOffer(client, updated);
    return res.json({
      offer: presentOffer(updated),
      meeting: presentMeetingForOffer(meeting, updated, client),
      meetings: presentOfferMeetings(client, updated),
    });
  }
  let record = meetingId ? readStoredFirefliesMeeting(meetingId) : null;
  if (!record && meetingId) {
    record = (client.meetings || []).find((row) => row.meetingId === meetingId) || null;
  }
  if (!record) {
    // A rep's title search only sees recordings on no card or on this one.
    const holders = req.salesUser?.isAdmin ? null : firefliesHolderMap();
    const stored = listStoredFirefliesMeetings({}).filter((row) => {
      const holder = holders?.get(sanitizeText(row.meetingId));
      return !holder || holder === sanitizeText(client.id);
    });
    let matches = rankMeetingsByTitle(stored, pasted);
    let askedToWait = false;
    if (!matches.length) {
      const config = readFirefliesWebhookConfig();
      for (const id of firefliesGraphqlIdsFromPaste(pasted)) {
        const known = readStoredFirefliesMeeting(id);
        if (storedMeetingHasTalk(known)) {
          matches = [known];
          break;
        }
        if (!config.apiKey) continue;
        try {
          const transcript = await fetchFirefliesTranscript(id, { apiKey: config.apiKey });
          const built = buildFirefliesMeetingRecord({ meeting_id: transcript?.id || id }, transcript);
          if (built?.meetingId) {
            // A live or still-processing copy is linked now and fetched again until it is final.
            matches = [storeFetchedFirefliesMeeting(built) || built];
            break;
          }
        } catch (error) {
          // A rate limit or a timeout says nothing about the link; anything else: try the next id form.
          if (isTryLaterError(error)) askedToWait = true;
        }
      }
    }
    if (!matches.length && askedToWait) {
      return res.status(503).json({ message: 'Fireflies ber oss vente litt. Prøv igjen om et minutt.' });
    }
    if (!matches.length) {
      return res.status(404).json({ message: 'Fant ikke møtet i Fireflies. Sjekk navnet eller lenken, eller vent til opptaket er sendt inn.' });
    }
    if (matches.length > 1 && !meetingId) {
      return res.json({
        matches: matches.slice(0, 6).map((row) => ({
          meetingId: row.meetingId,
          title: row.title || '',
          when: row.when || '',
        })),
      });
    }
    record = matches[0];
  }
  if (!record) return res.status(404).json({ message: 'Fant ikke møtet.' });
  if (!isPlaceholderMeetingId(record.meetingId || meetingId) && !storedMeetingHasTalk(record)) {
    const hydrated = await persistFetchedFirefliesTranscript(record.meetingId || meetingId);
    if (hydrated) record = hydrated;
    client = sales.getSalesClientById(client.id) || client;
  }
  const alreadyOnClient = (client.meetings || []).some(
    (row) => sanitizeText(row.meetingId) === sanitizeText(record.meetingId || meetingId)
  );
  if (!alreadyOnClient) {
    const holder = sales.findSalesClientByMeetingId(sanitizeText(record.meetingId || meetingId));
    if (holder && holder.id !== client.id && !req.salesUser?.isAdmin) {
      return res.status(409).json({
        message: `Dette opptaket er allerede koblet til ${sanitizeText(holder.businessName) || 'en annen kunde'}. Be en admin om å flytte det hvis det hører til denne kunden.`,
      });
    }
    const ownerId = sanitizeText(matchMeetingToClients(withStoredMatchFacts(record), sales.getSalesClients(), {
      slotOwner: slotOwnerAmongClients,
      people: false,
    }).best?.clientId);
    if (ownerId && ownerId !== sanitizeText(client.id)) {
      const owner = sales.getSalesClientById(ownerId);
      return res.status(409).json({
        message: owner?.businessName
          ? `Dette opptaket tilhører Meet-rommet til ${owner.businessName}.`
          : 'Dette opptaket tilhører en annen kundes Meet.',
      });
    }
    linkFirefliesMeeting(client.id, meetingRefForClient(record, {
      clientId: client.id,
      businessName: client.businessName,
      confidence: 'manual',
      score: 100,
      reasons: ['Valgt på tilbudet'],
      linkedBy: 'manual',
    }, { linkedBy: 'manual' }));
    client = sales.getSalesClientById(client.id) || client;
  } else if (storedMeetingHasTalk(record)) {
    linkStoredTranscriptToClient(record, {
      clientId: client.id,
      linkedBy: 'manual',
      reasons: ['Valgt på tilbudet'],
    });
    client = sales.getSalesClientById(client.id) || client;
  }
  const nextIds = req.body?.replace
    ? [record.meetingId]
    : selectOfferMeetingId(selectedOfferMeetingIds(client, current), record.meetingId);
  const picked = salesOffers.updateSalesOffer(current.id, {
    meetingIds: nextIds,
    meetingId: nextIds[0] || '',
    meetingSource: 'manual',
  }, { actor: offerActor(req), action: 'meeting-picked', note: sanitizeText(record.title) });
  const fresh = sales.getSalesClientById(client.id) || client;
  const meeting = primaryMeetingForOffer(fresh, picked);
  res.json({
    offer: presentOffer(picked),
    meeting: presentMeetingForOffer(meeting, picked, fresh),
    meetings: presentOfferMeetings(fresh, picked),
  });
});

app.post('/api/admin/sales/:id/offer/request-review', salesAuth, async (req, res) => {
  const client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });
  const current = await ensureOfferDraft(client, req);
  if (current.status === 'sent') return res.status(409).json({ message: 'Tilbudet er allerede sendt.' });
  const drafted = persistOfferDraft(current, client, req.body, req);
  const readiness = offerReadiness(client, drafted, { to: req.body?.to });
  if (!readiness.ready) return res.status(400).json({ message: readiness.message, readiness });
  const updated = salesOffers.requestOfferReview(drafted.id, { actor: offerActor(req), note: sanitizeText(req.body?.note) });
  let withIntent = updated;
  try {
    withIntent = await persistClientIntent(updated, client, { force: true, actor: offerActor(req) });
  } catch {
    withIntent = updated;
  }
  let notification = { sent: false };
  try {
    notification = await notifyOfferReviewRequested(updated, client, req);
  } catch (error) {
    notification = { sent: false, reason: sanitizeText(error?.message) };
  }
  res.json({ offer: presentOffer(withIntent), notification });
});

app.get('/api/admin/sales/:id/offer/contract.pdf', salesAuth, async (req, res) => {
  const client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });
  const offer = await ensureOfferDraft(client, req);
  try {
    const { buffer, fileName } = await offerContractBuffer(offer, client);
    sendPdf(res, buffer, fileName, { download: sanitizeText(req.query?.download) === '1' });
  } catch (error) {
    res.status(400).json({ message: sanitizeText(error?.message) || 'Kunne ikke lage kontrakt.' });
  }
});

/**
 * Full preview of what the client will receive: latest edits saved, merge fields resolved with the real
 * client + rep values, plus the checks that still block sending. Does not mark the preview as approved.
 */
app.post('/api/admin/sales/:id/offer/preview', salesAuth, async (req, res) => {
  const client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });
  let offer = await ensureOfferDraft(client, req);
  offer = persistOfferDraft(offer, client, req.body, req);
  const to = sanitizeText(req.body?.to) || offer.party?.contactEmail || client.contactEmail;
  try {
    offer = await fillOpenOfferSlotsFromSalesMeeting(offer, client, req);
    const view = clientWithOfferParty(client, offer, { to });
    const { sender, composed } = await composeOfferMessage(offer, client, req, { to });
    const contractAvailable = offerContractIsAvailable(offer);
    const contractName = contractAvailable
      ? contractFileName({ client: view, tierId: offer.tierId === CUSTOM_TIER_ID || offer.products.some((item) => item.kind !== 'tier') ? CUSTOM_TIER_ID : offer.tierId })
      : '';
    const readiness = offerReadiness(client, offer, { to });
    res.json({
      offer: presentOffer(offer),
      preview: {
        to,
        from: composed.from,
        replyTo: composed.replyTo,
        subject: composed.subject,
        html: composed.html,
        contractFileName: contractName,
        contractAvailable,
        sender: { name: sender.fullName || sender.name, email: sender.fromEmail, phone: sender.phone || '' },
      },
      placeholders: findOfferPlaceholders(offer.email.html),
      readiness,
      blocker: readiness.ready ? offerSendBlocker(offer, { ignoreReviewGate: true }) : readiness.message,
    });
  } catch (error) {
    res.status(400).json({ message: sanitizeText(error?.message) || 'Kunne ikke lage forhåndsvisning.' });
  }
});

/** The rep confirmed the preview looks right: remember the content fingerprint so send can require it. */
app.post('/api/admin/sales/:id/offer/approve-preview', salesAuth, async (req, res) => {
  const client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });
  const offer = await ensureOfferDraft(client, req);
  if (offer.status === 'sent') return res.status(409).json({ message: 'Tilbudet er allerede sendt.', offer: presentOffer(offer) });
  const updated = salesOffers.markOfferPreviewed(offer.id, { actor: offerActor(req) });
  res.json({ offer: presentOffer(updated) });
});

async function findClientUserByEmail(email) {
  const target = normalizeEmail(email);
  if (!isValidEmail(target)) return null;
  const user = await store.getUserByUsername(target);
  if (!user || user.role !== 'client') return null;
  return user;
}

function publishSalesOfferToPortal({ salesClient, offer, letterHtml, contractHtml, user, email }) {
  const tier = signingTierForOffer(salesClient, offer);
  const plan = tier ? toClientWebsitePlan(tier) : null;
  const previewUrl = getPublicSalesPreviewUrl(salesClient) || '';
  const portalOffer = offers.upsertPortalOffer({
    ownerId: salesClient.ownerId || '',
    salesClientId: salesClient.id,
    salesOfferId: offer.id,
    planId: plan?.id || offer.tierId || 'tier-1-standard',
    planName: plan?.name || '',
    price: plan?.price || '',
    note: '',
    businessName: salesClient.businessName || '',
    previewUrl,
    targetUserId: user?.id || '',
    targetEmail: normalizeEmail(email),
    businessId: sanitizeText(salesClient.portalBusinessId),
    letterHtml,
    contractHtml,
  });
  if (user && plan) {
    clientPortal.setClientSelectedWebsitePlan(user.id, {
      id: plan.id,
      name: plan.name,
      price: plan.price,
      type: 'standard',
    });
    clientPortal.upsertClientProfile(user.id, {
      websiteBuilder: { salesClientId: salesClient.id, previewUrl },
    });
  }
  return portalOffer;
}

async function attachWebsiteCodeToSentOffer(salesClient, offer, { letterHtml = '', to = '' } = {}) {
  const view = clientWithOfferParty(salesClient, offer, { to });
  let contractHtml = '';
  try {
    contractHtml = contractHtmlForOffer(offer, view) || '';
  } catch {
    contractHtml = '';
  }
  const account = await portalAccountForClient(salesClient, to);
  return publishSalesOfferToPortal({
    salesClient,
    offer,
    letterHtml,
    contractHtml,
    user: account.user,
    email: account.email,
  });
}

function markOfferSentProgress(client, extra = {}) {
  try {
    return sales.markOfferSentOnDelivery(client.id, '', extra);
  } catch (error) {
    console.error('[sales] tilbud send did not check Tilbud', client?.id, error);
    return sales.getSalesClientById(client.id);
  }
}

app.post('/api/admin/sales/:id/offer/send', salesAuth, async (req, res) => {
  const client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });

  let offer = await ensureOfferDraft(client, req);
  const resend = Boolean(req.body?.resend);
  if (offer.status === 'sent' && !resend) {
    return res.status(409).json({ message: 'Tilbudet er allerede sendt.', offer: presentOffer(offer) });
  }
  if (resend && offer.status !== 'sent') {
    return res.status(400).json({ message: 'Tilbudet er ikke sendt ennå.', offer: presentOffer(offer) });
  }
  const sendEmail = true;
  const sendPortal = !resend;
  const channels = sendPortal ? ['email', 'portal'] : ['email'];
  if (!emailLib.canSendEmail()) {
    return res.status(400).json({ message: salesEmailFailureMessage('smtp-not-configured') });
  }

  const contentMode = resend
    ? (offer.sentContent === 'contract' ? 'contract' : 'full')
    : offerSendContentMode(req.body?.content);
  const contractOnly = contentMode === 'contract';
  const to = resend
    ? (normalizeEmail(offer.sentTo) || offerSendToEmail(client, req.body?.to))
    : offerSendToEmail(client, req.body?.to);
  if (!resend) {
    const readiness = offerReadiness(client, offer, { to });
    if (!readiness.ready) return res.status(400).json({ message: readiness.message, readiness });
    offer = persistOfferDraft(offer, client, req.body, req, { content: false });
    if (!contractOnly) offer = await autoFillOfferIfReady(offer, client, req);
    const blocker = offerSendBlocker(offer, { contractOnly });
    if (blocker) {
      const waiting = offer.status === 'review-requested' || (salesOffers.offerNeedsVerification(offer) && offer.status !== 'verified');
      return res.status(waiting ? 409 : 400).json({ message: blocker, offer: presentOffer(offer) });
    }
  }
  if (!to || !isValidEmail(to)) return res.status(400).json({ message: salesEmailFailureMessage('missing-email') });
  const delivery = sendEmail && sendPortal ? 'both' : (sendPortal ? 'portal' : 'email');
  try {
    const { composed } = contractOnly
      ? await composeContractOnlyMessage(offer, client, req, { to })
      : await composeOfferMessage(offer, client, req, { to });
    if (sendPortal) {
      const view = clientWithOfferParty(client, offer, { to });
      const contractHtml = contractHtmlForOffer(offer, view);
      if (!contractHtml) return res.status(400).json({ message: 'Velg en tier før tilbudet kan legges på asoldi.com.' });
    }
    let contractFileName = '';
    if (sendEmail) {
      const packed = await offerContractBuffer(offer, client, { to });
      contractFileName = packed.fileName;
      if (!resend) sales.recordSentContractFingerprint(client.id, fingerprintPdfBuffer(packed.buffer, packed.fileName));
      await emailLib.sendEmail({
        to,
        from: composed.from,
        replyTo: composed.replyTo,
        bcc: salesEmailCopyBcc(to),
        subject: composed.subject,
        text: composed.text || htmlToPlainText(composed.html),
        html: composed.html,
        attachments: Array.isArray(composed.attachments) ? composed.attachments : [],
      });
    }
    const sent = resend
      ? (salesOffers.markSalesOfferResent(offer.id, { actor: offerActor(req), to }) || offer)
      : salesOffers.markSalesOfferSent(offer.id, { actor: offerActor(req), to, delivery, sentContent: contentMode });
    const portalOffer = resend ? null : await attachWebsiteCodeToSentOffer(client, sent, { letterHtml: composed.html, to });
    const presented = presentOffer(sent);
    const account = await portalAccountForClient(client, to);
    const progressed = resend ? client : markOfferSentProgress(client, {
      sentContent: contentMode,
      letterFilled: offerLetterSlotsFilled(offer.email?.html),
    });
    return res.json({
      ok: true,
      resent: resend,
      offer: presented,
      client: jsonSalesClient(progressed || sales.getSalesClientById(client.id)),
      channels,
      content: contentMode,
      delivery: resend ? 'email' : delivery,
      copyTo: sendEmail ? salesEmailCopyBcc(to) : '',
      contractFileName,
      websiteCode: portalOffer?.code || presented.websiteCode || '',
      accountFound: account.found,
      portalEmail: account.email,
    });
  } catch (error) {
    const portalOnly = sendPortal && !sendEmail;
    res.status(500).json({ message: portalOnly ? (sanitizeText(error?.message) || 'Kunne ikke legge tilbudet på asoldi.com.') : formatSmtpSendError(error) });
  }
});

app.post('/api/admin/sales/:id/offer/approve-letter', salesAuth, async (req, res) => {
  const client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });
  let offer = salesOffers.getOfferForClient(client.id);
  if (!offer || offer.status !== 'sent' || offer.sentContent !== 'contract') {
    return res.status(409).json({ message: 'Ingen Signer nå-sending å godkjenne.' });
  }
  if (offer.letterApprovedAt) {
    return res.json({ ok: true, offer: presentOffer(offer), client: jsonSalesClient(client) });
  }
  if (!emailLib.canSendEmail()) {
    return res.status(400).json({ message: salesEmailFailureMessage('smtp-not-configured') });
  }
  try {
    offer = await fillOpenOfferSlotsFromSalesMeeting(offer, client, req) || offer;
    stampOfferLetterFilled(client.id, offer);
    if (!offerLetterSlotsFilled(offer.email?.html)) {
      return res.status(409).json({ message: 'E-posten er ikke skrevet ferdig ennå. Vent på transkriptet.' });
    }
    const to = normalizeEmail(offer.sentTo) || offerSendToEmail(client);
    if (!to || !isValidEmail(to)) return res.status(400).json({ message: salesEmailFailureMessage('missing-email') });
    const { composed } = await composeOfferMessage(offer, client, req, { to });
    await emailLib.sendEmail({
      to,
      from: composed.from,
      replyTo: composed.replyTo,
      bcc: salesEmailCopyBcc(to),
      subject: composed.subject,
      text: composed.text || htmlToPlainText(composed.html),
      html: composed.html,
      attachments: Array.isArray(composed.attachments) ? composed.attachments : [],
    });
    await attachWebsiteCodeToSentOffer(client, offer, { letterHtml: composed.html, to });
    const approved = salesOffers.markSalesOfferLetterApproved(offer.id, { actor: offerActor(req) }) || offer;
    const progressed = sales.markOfferLetterApprovedOnClient(client.id) || sales.getSalesClientById(client.id);
    return res.json({
      ok: true,
      offer: presentOffer(approved),
      client: jsonSalesClient(progressed),
    });
  } catch (error) {
    res.status(500).json({ message: formatSmtpSendError(error) });
  }
});

// --- Admin side: review queue -------------------------------------------------------------------

function requireOfferAdmin(req, res) {
  if (req.salesUser?.isAdmin) return true;
  res.status(403).json({ message: 'Admin only.' });
  return false;
}

async function offerListRow(offer, ownerNames) {
  const client = sales.getSalesClientById(offer.salesClientId);
  return {
    ...presentOffer(offer),
    email: { subject: offer.email.subject, preheader: offer.email.preheader, html: '' },
    client: client ? compactOfferClient(client) : null,
    ownerName: ownerNames[sanitizeText(offer.ownerId)] || offer.ownerId || '',
  };
}

async function salesOwnerNameMap(req) {
  const map = {};
  try {
    for (const option of await listSalesOwnerOptions(req.salesUser)) {
      map[option.accountKey] = option.name || option.username || option.accountKey;
    }
  } catch {
    // ignore
  }
  return map;
}

app.get('/api/admin/offers', salesAuth, async (req, res) => {
  if (!requireOfferAdmin(req, res)) return;
  const status = sanitizeText(req.query?.status);
  const ownerNames = await salesOwnerNameMap(req);
  const offers = salesOffers.listSalesOffers({ status });
  const rows = [];
  for (const offer of offers) rows.push(await offerListRow(offer, ownerNames));
  res.json({
    offers: rows,
    counts: salesOffers.countOffersByStatus({ excludeSalesClientIds: testClientIdSet(sales.getSalesClients()) }),
    // Unmatched means on no client's card.
    unmatchedMeetings: listStoredFirefliesMeetings({ unmatchedOnly: true, holders: firefliesHolderMap() }).length,
  });
});

app.get('/api/admin/offers/contract-template/:tierId.pdf', salesAuth, async (req, res) => {
  const tier = tierById(req.params.tierId);
  if (!tier) return res.status(404).json({ message: 'Unknown tier.' });
  const buffer = await buildContractPdf({ tierId: tier.id, blank: true });
  sendPdf(res, buffer, contractFileName({ tierId: tier.id, blank: true }), { download: sanitizeText(req.query?.download) === '1' });
});

app.get('/api/admin/offers/:id', salesAuth, async (req, res) => {
  if (!requireOfferAdmin(req, res)) return;
  const stored = salesOffers.getSalesOfferById(req.params.id);
  if (!stored) return res.status(404).json({ message: 'Offer not found.' });
  const client = sales.getSalesClientById(stored.salesClientId);
  let offer = refreshStoredOfferShell(stored, req, client);
  if (client && !offer.products?.length && !salesOffers.offerContentIsLocked(offer)) {
    offer = applyMeetingQuoteToOffer(offer, client, { forceProducts: true });
  }
  if (client && offer.status !== 'sent') {
    try {
      offer = await persistClientIntent(offer, client, { actor: offerActor(req) });
    } catch {
      // Keep the offer even if the briefing model fails; the fallback card still renders notes/plan.
    }
  }
  const ownerNames = await salesOwnerNameMap(req);
  // The card's recordings (no placeholders, copies marked), each with what is on disk.
  const compact = client ? compactOfferClient(client) : null;
  const meetings = (compact?.meetings || []).map((ref) => ({ ...ref, media: describeFirefliesMedia(ref.meetingId) }));
  res.json({
    offer: presentOffer(offer),
    client: compact,
    readiness: client ? offerReadiness(client, offer) : { ready: false, missing: [], message: 'Kunden finnes ikke lenger.' },
    ownerName: ownerNames[sanitizeText(offer.ownerId)] || offer.ownerId || '',
    tiers: compactTiers(),
    mergeFields: mergeFieldsMeta(),
    meetings,
    deepseek: aiTaskConfigured('offer.reflect-contract', isDeepseekConfigured),
  });
});

app.post('/api/admin/offers/:id/client-intent', salesAuth, async (req, res) => {
  if (!requireOfferAdmin(req, res)) return;
  const current = salesOffers.getSalesOfferById(req.params.id);
  if (!current) return res.status(404).json({ message: 'Offer not found.' });
  const client = sales.getSalesClientById(current.salesClientId);
  if (!client) return res.status(404).json({ message: 'Kunden finnes ikke lenger.' });
  const updated = await persistClientIntent(current, client, { force: true, actor: offerActor(req) });
  res.json({ offer: presentOffer(updated) });
});

app.put('/api/admin/offers/:id', salesAuth, async (req, res) => {
  if (!requireOfferAdmin(req, res)) return;
  const current = salesOffers.getSalesOfferById(req.params.id);
  if (!current) return res.status(404).json({ message: 'Offer not found.' });
  if (current.status === 'sent') return res.status(409).json({ message: 'Tilbudet er allerede sendt.' });
  const patch = offerPatchFromBody(req.body || {}, current);
  if (typeof req.body?.adminNote === 'string') patch.adminNote = req.body.adminNote;
  // Content changed after verification → back to review so the rep can't send stale content.
  const contentChanged = Boolean(patch.email || patch.products || patch.tierId !== undefined || patch.mvaIncluded !== undefined);
  if (current.status === 'verified' && contentChanged) {
    patch.status = 'review-requested';
    patch.verifiedAt = '';
    patch.verifiedBy = '';
  }
  const updated = salesOffers.updateSalesOffer(current.id, patch, { actor: offerActor(req), action: contentChanged ? 'admin-edited' : '' });
  if (updated?.salesClientId && Object.prototype.hasOwnProperty.call(patch, 'dueDate')) {
    sales.setClientWebsiteDue(updated.salesClientId, updated.dueDate);
    const linked = sales.getSalesClientById(updated.salesClientId);
    if (linked?.hubSite?.id) {
      hub.updateSite(linked.hubSite.id, { websiteDueOverride: updated.dueDate });
    }
  }
  res.json({ offer: presentOffer(updated) });
});

app.post('/api/admin/offers/:id/reflect-contract', salesAuth, async (req, res) => {
  if (!requireOfferAdmin(req, res)) return;
  const current = salesOffers.getSalesOfferById(req.params.id);
  if (!current) return res.status(404).json({ message: 'Offer not found.' });
  if (!aiTaskConfigured('offer.reflect-contract', isDeepseekConfigured)) return res.status(503).json({ message: aiUnavailableMessage('offer.reflect-contract', 'DeepSeek er ikke konfigurert (DEEPSEEK_API_KEY mangler).') });
  const patched = salesOffers.updateSalesOffer(current.id, offerPatchFromBody(req.body || {}, current), { actor: offerActor(req), action: '' });
  if (!patched.products.length) return res.status(400).json({ message: 'Legg til minst ett produkt (tier eller skreddersydd) før kontrakten kan speiles.' });
  try {
    const summary = await reflectContractFromEmail({ emailHtml: patched.email.html, products: patched.products, client: { id: patched.salesClientId } });
    const updated = salesOffers.updateSalesOffer(patched.id, {
      contract: { summary, generatedAt: new Date().toISOString() },
    }, { actor: offerActor(req), action: 'contract-reflected' });
    res.json({ offer: presentOffer(updated), summary });
  } catch (error) {
    const status = Number(error?.status) >= 400 ? Number(error.status) : 502;
    res.status(status).json({ message: sanitizeText(error?.message) || 'Kunne ikke speile e-posten i kontrakten.' });
  }
});

app.put('/api/admin/offers/:id/contract', salesAuth, async (req, res) => {
  if (!requireOfferAdmin(req, res)) return;
  const current = salesOffers.getSalesOfferById(req.params.id);
  if (!current) return res.status(404).json({ message: 'Offer not found.' });
  if (current.status === 'sent') return res.status(409).json({ message: 'Tilbudet er allerede sendt.' });
  const summary = salesOffers.normalizeContractSummary(req.body?.summary);
  if (!summary) return res.status(400).json({ message: 'Ugyldig kontraktsammendrag.' });
  const updated = salesOffers.updateSalesOffer(current.id, {
    contract: { summary, generatedAt: new Date().toISOString() },
  }, { actor: offerActor(req), action: 'contract-edited' });
  res.json({ offer: presentOffer(updated) });
});

app.post('/api/admin/offers/:id/verify', salesAuth, async (req, res) => {
  if (!requireOfferAdmin(req, res)) return;
  const current = salesOffers.getSalesOfferById(req.params.id);
  if (!current) return res.status(404).json({ message: 'Offer not found.' });
  if (current.status === 'sent') return res.status(409).json({ message: 'Tilbudet er allerede sendt.' });
  const client = sales.getSalesClientById(current.salesClientId);
  if (!client) return res.status(404).json({ message: 'Kunden finnes ikke lenger.' });
  const patched = salesOffers.updateSalesOffer(current.id, offerPatchFromBody(req.body || {}, current), { actor: offerActor(req), action: '' });
  if (!patched.products.length) return res.status(400).json({ message: 'Tilbudet har ingen produkter enda.' });
  if (!offerContractIsAvailable(patched)) {
    return res.status(400).json({ message: 'Speil e-posten i kontrakten (eller velg en tier) før du verifiserer.' });
  }
  const updated = salesOffers.verifySalesOffer(patched.id, { actor: offerActor(req), adminNote: sanitizeText(req.body?.adminNote ?? patched.adminNote) });
  let notification = { sent: false };
  try {
    notification = await notifyOfferVerified(updated, client, req);
  } catch (error) {
    notification = { sent: false, reason: sanitizeText(error?.message) };
  }
  res.json({ offer: presentOffer(updated), notification });
});

app.post('/api/admin/offers/:id/reopen', salesAuth, async (req, res) => {
  if (!requireOfferAdmin(req, res)) return;
  const current = salesOffers.getSalesOfferById(req.params.id);
  if (!current) return res.status(404).json({ message: 'Offer not found.' });
  if (current.status === 'sent') return res.status(409).json({ message: 'Tilbudet er allerede sendt.' });
  const updated = salesOffers.reopenSalesOffer(current.id, {
    actor: offerActor(req),
    note: sanitizeText(req.body?.note),
    toDraft: Boolean(req.body?.toDraft),
  });
  res.json({ offer: presentOffer(updated) });
});

app.get('/api/admin/offers/:id/contract.pdf', salesAuth, async (req, res) => {
  if (!requireOfferAdmin(req, res)) return;
  const offer = salesOffers.getSalesOfferById(req.params.id);
  if (!offer) return res.status(404).json({ message: 'Offer not found.' });
  const client = sales.getSalesClientById(offer.salesClientId) || {};
  try {
    const { buffer, fileName } = await offerContractBuffer(offer, client);
    sendPdf(res, buffer, fileName, { download: sanitizeText(req.query?.download) === '1' });
  } catch (error) {
    res.status(400).json({ message: sanitizeText(error?.message) || 'Kunne ikke lage kontrakt.' });
  }
});

// --- Fireflies meetings: list / link / media ----------------------------------------------------

function meetingListRow(record = {}) {
  const { transcript, candidates, ...rest } = record;
  return {
    ...rest,
    hasTranscript: Boolean(sanitizeText(transcript)),
    candidates: Array.isArray(candidates) ? candidates.slice(0, 5) : [],
    mediaOnDisk: describeFirefliesMedia(record.meetingId),
  };
}

/** A rep sees a recording that is on the card of a client they can open (the card, not the stored match, decides). */
function canViewMeeting(req, record) {
  if (req.salesUser?.isAdmin) return true;
  const holder = sales.findSalesClientByMeetingId(sanitizeText(record?.meetingId));
  return Boolean(holder) && canAccessSalesClient(req, holder);
}

app.get('/api/admin/fireflies/meetings', salesAuth, (req, res) => {
  if (!requireOfferAdmin(req, res)) return;
  const unmatchedOnly = sanitizeText(req.query?.unmatched) === '1';
  const clientId = sanitizeText(req.query?.clientId);
  res.json({ meetings: listStoredFirefliesMeetings({ unmatchedOnly, clientId, holders: firefliesHolderMap() }).map(meetingListRow) });
});

// Pull-ingest health for the admin pages (lib/fireflies-ingest.js firefliesIngestStatus).
app.get('/api/admin/fireflies/ingest-status', salesAuth, (req, res) => {
  if (!requireOfferAdmin(req, res)) return;
  res.setHeader('Cache-Control', 'no-store');
  res.json(firefliesIngestStatus());
});

// Live-join health for the admin pages (lib/fireflies-live-alerts.js liveJoinStatusPayload).
app.get('/api/admin/fireflies/live-join-status', salesAuth, (req, res) => {
  if (!requireOfferAdmin(req, res)) return;
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    ...liveJoinStatusPayload({
      clients: sales.getSalesClients(),
      apiKeyPresent: Boolean(resolveFirefliesApiKey().apiKey),
      liveJoinEnabled: safeModeAllows('firefliesLiveJoin'),
      lobbyAlertsEnabled: firefliesLobbyAlertEnabled(),
    }),
    // Can each host's own Google login open its rooms (window) and make rooms with co-hosts?
    meetHosts: meetHostReadiness(),
  });
});

/**
 * Every booked online meeting ahead, checked now instead of at T-30: the host's own login sets its room to
 * knock-only, the same change the notetaker's open window needs. Meetings within 15 minutes are skipped so a
 * window that is open now is never closed.
 */
app.post('/api/admin/fireflies/rooms/check', adminAuth, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const nowMs = Date.now();
  const rows = [];
  for (const client of sales.getSalesClients()) {
    for (const slot of bookedLiveSlots(client, nowMs, { anyTime: true })) {
      const startMs = Date.parse(slot.startAt);
      if (!(startMs > nowMs + 15 * 60 * 1000) || rows.length >= 80) continue;
      const host = liveSessionMeetHost({ slots: [slot] });
      const result = await setMeetRoomAccess({ meetLink: slot.meetLink, accountKey: host.accountKey, ownerEmail: host.ownerEmail, accessType: 'TRUSTED' });
      const stored = meetRoomAccessStatus(slot.meetLink) || {};
      rows.push({
        clientId: client.id,
        businessName: sanitizeText(client.businessName),
        isTest: client.isTest === true,
        kind: slot.kind,
        startAt: slot.startAt,
        meetLink: slot.meetLink,
        host: host.ownerEmail,
        ok: Boolean(result.ok),
        reason: sanitizeText(result.reason),
        message: sanitizeText(result.message).slice(0, 240),
        createdByHub: stored.createdByHub === true,
      });
    }
  }
  res.json({ checked: rows.length, failed: rows.filter((row) => !row.ok).length, rows });
});

// Booked online meetings with no recording (lib/fireflies-recording-watchdog.js missingRecordingRows):
// every client for an admin, a rep's own clients otherwise.
app.get('/api/admin/fireflies/missing-recordings', salesAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(missingRecordingRows(sales.getSalesClients(), { canAccess: (client) => canAccessSalesClient(req, client) }));
});

// "Marker uten opptak" ({ meetingId | slotKey, state: 'declined' }) and its undo (state: 'open'). A slot key
// of a booked slot with no placeholder yet gets one in 'declined'; either way the engine stops (or resumes)
// sending, and the watchdog stops (or resumes) looking (lib/fireflies-recording-watchdog.js recordingDecision).
app.post('/api/admin/sales/:id/fireflies/recording', salesAuth, (req, res) => {
  const client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });
  const decision = recordingDecision({
    client,
    meetingId: req.body?.meetingId,
    slotKey: req.body?.slotKey,
    state: req.body?.state,
    by: workshopAuthorLabel(req),
  });
  if (decision.error === 'bad-state') return res.status(400).json({ message: 'Bare «uten opptak» eller «åpne igjen» kan settes her.' });
  if (decision.error === 'has-recording') return res.status(409).json({ message: 'Møtet har allerede et Fireflies-opptak.' });
  if (decision.error) return res.status(404).json({ message: 'Fant ikke et møte som venter på opptak.' });
  let written = true;
  if (decision.create) written = Boolean(writeLivePlaceholder({ ...decision.create, client }));
  else if (decision.recording) written = Boolean(sales.patchSalesClientMeeting(client.id, decision.meetingId, { recording: decision.recording }));
  // The client or the row went away meanwhile: the engine is left as it was.
  if (!written) return res.status(404).json({ message: 'Fant ikke et møte som venter på opptak.' });
  const updated = sales.getSalesClientById(client.id) || client;
  try {
    // The booking is recorded first, so the session exists to be marked.
    kickFirefliesLiveJoins(updated);
    setLiveSessionDeclined(decision.sessionKey, decision.declined);
  } catch (error) {
    // The row is written; a declined row also stops the engine, which reads it before every send.
    console.warn(`[fireflies] recording mark id=${sanitizeText(client.id)} session not updated: ${sanitizeText(error?.message) || error}`);
  }
  const meeting = (updated.meetings || []).find((item) => item.meetingId === decision.meetingId) || null;
  res.json({ meetingId: decision.meetingId, recording: meeting?.recording || null, client: jsonSalesClient(updated) });
});

app.get('/api/admin/fireflies/meetings/:meetingId', salesAuth, (req, res) => {
  const record = readStoredFirefliesMeeting(req.params.meetingId);
  if (!record) return res.status(404).json({ message: 'Meeting not found.' });
  if (!canViewMeeting(req, record)) return res.status(403).json({ message: 'Not your meeting.' });
  res.json({ meeting: { ...meetingListRow(record), transcript: record.transcript || '' } });
});

app.post('/api/admin/fireflies/meetings/:meetingId/link', salesAuth, (req, res) => {
  if (!requireOfferAdmin(req, res)) return;
  const record = readStoredFirefliesMeeting(req.params.meetingId);
  if (!record) return res.status(404).json({ message: 'Meeting not found.' });
  const client = sales.getSalesClientById(sanitizeText(req.body?.clientId));
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  const match = { clientId: client.id, businessName: client.businessName, confidence: 'manual', score: 100, reasons: ['Koblet manuelt av admin'], linkedBy: offerActor(req) };
  // A person's link: it moves the recording, pins it here and stays put on later automatic passes.
  linkFirefliesMeeting(client.id, meetingRefForClient(record, match, { linkedBy: offerActor(req) }));
  const updated = readStoredFirefliesMeeting(record.meetingId) || record;
  res.json({ meeting: meetingListRow(updated), client: compactOfferClient(sales.getSalesClientById(client.id)) });
});

app.post('/api/admin/fireflies/meetings/:meetingId/unlink', salesAuth, (req, res) => {
  if (!requireOfferAdmin(req, res)) return;
  const record = readStoredFirefliesMeeting(req.params.meetingId);
  if (!record) return res.status(404).json({ message: 'Meeting not found.' });
  // Taken off by a person: no automatic pass puts it back on that client (a person can link it again).
  const updated = firefliesLinker().unlinkFromHolder(record.meetingId) || record;
  res.json({ meeting: meetingListRow(updated) });
});

// "Ikke denne kunden": take a recording off one client and keep every automatic pass from putting it back.
app.post('/api/admin/fireflies/meetings/:meetingId/exclude', salesAuth, (req, res) => {
  const meetingId = sanitizeText(req.params.meetingId);
  if (!meetingId || isPlaceholderMeetingId(meetingId)) {
    return res.status(400).json({ message: 'Et booket møte uten opptak kan ikke tas bort her. Marker det som uten opptak.' });
  }
  const client = sales.getSalesClientById(sanitizeText(req.body?.clientId));
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });
  const result = firefliesLinker().exclude(client.id, meetingId);
  if (result.status === 404) return res.status(404).json({ message: 'Meeting not found.' });
  if (!result.ok) {
    return res.status(503).json({ message: 'Opptaket ble tatt av kunden, men det ble ikke lagret at det ikke hører til. Prøv igjen.' });
  }
  res.json({ ok: true, client: jsonSalesClient(result.client || client) });
});

// A person says what one recording on the card is: sales | workshop | iteration | booker, or '' to go back to automatic.
// demo (a manual pick only, with no booked slot) is offered with the candidate ranker.
app.post('/api/admin/sales/:id/meetings/:meetingId/purpose', salesAuth, (req, res) => {
  const client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });
  const purpose = sanitizeText(req.body?.purpose).toLowerCase();
  const demoAllowed = purpose === 'demo' && firefliesRankSettings().rankerEnabled;
  if (!demoAllowed && !['', 'sales', 'workshop', 'iteration', 'booker'].includes(purpose)) {
    return res.status(400).json({ message: 'Velg salgsmøte, workshop, iterasjon, booker eller automatisk.' });
  }
  const meetingId = sanitizeText(req.params.meetingId);
  if (isPlaceholderMeetingId(meetingId)) {
    return res.status(400).json({ message: 'Et booket møte uten opptak har formålet fra bookingen.' });
  }
  if (!(client.meetings || []).some((row) => sanitizeText(row.meetingId) === meetingId)) {
    return res.status(404).json({ message: 'Fant ikke opptaket på kunden.' });
  }
  const updated = firefliesLinker().setPurpose(client.id, meetingId, purpose, {
    by: workshopAuthorLabel(req),
    actor: offerActor(req),
  });
  res.json({ client: jsonSalesClient(updated || client) });
});

app.post('/api/admin/fireflies/meetings/:meetingId/refresh', salesAuth, async (req, res) => {
  if (!requireOfferAdmin(req, res)) return;
  const refreshId = sanitizeText(req.params.meetingId);
  if (/^booker-/.test(refreshId) || sanitizeText(readStoredFirefliesMeeting(refreshId)?.purpose) === 'booker') {
    return res.status(409).json({ message: 'En bookersamtale ligger ikke hos Fireflies og kan ikke oppdateres.', code: 'booker-no-refresh' });
  }
  try {
    const updated = await refreshFirefliesMeeting(req.params.meetingId);
    void persistFirefliesMediaInBackground(updated.meetingId);
    // The card that holds it gets the fresh copy (the card, not the stored match, says who has it).
    const holder = sales.findSalesClientByMeetingId(updated.meetingId);
    const held = (holder?.meetings || []).find((row) => sanitizeText(row.meetingId) === sanitizeText(updated.meetingId));
    if (holder) {
      linkFirefliesMeeting(holder.id, meetingRefForClient(updated, held || updated.match || {}, {
        linkedBy: held?.linkedBy || updated.match?.linkedBy || 'auto',
      }));
    }
    res.json({ meeting: meetingListRow(readStoredFirefliesMeeting(updated.meetingId) || updated) });
  } catch (error) {
    res.status(502).json({ message: sanitizeText(error?.message) || 'Kunne ikke oppdatere fra Fireflies.' });
  }
});

// <video>/<audio> tags cannot send Authorization headers, so this one route also accepts ?token=.
app.get('/api/admin/fireflies/meetings/:meetingId/media/:kind', (req, res, next) => {
  if (!req.headers.authorization && sanitizeText(req.query?.token)) {
    req.headers.authorization = `Bearer ${sanitizeText(req.query.token)}`;
  }
  salesAuth(req, res, next);
}, (req, res) => {
  const record = readStoredFirefliesMeeting(req.params.meetingId);
  if (!record) return res.status(404).json({ message: 'Meeting not found.' });
  if (!canViewMeeting(req, record)) return res.status(403).json({ message: 'Not your meeting.' });
  const kind = ['video', 'audio', 'transcript'].includes(req.params.kind) ? req.params.kind : 'video';
  const filePath = firefliesMediaFilePath(record.meetingId, kind);
  if (!filePath) return res.status(404).json({ message: 'Filen er ikke lastet ned (enda).' });
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Content-Type', kind === 'video' ? 'video/mp4' : kind === 'audio' ? 'audio/mpeg' : 'text/plain; charset=utf-8');
  if (kind === 'transcript') res.setHeader('Content-Disposition', `inline; filename="fireflies-transcript-${encodeURIComponent(record.meetingId)}.txt"`);
  return res.sendFile(filePath);
});

app.post('/api/admin/sales/:id/open-meet', salesAuth, async (req, res) => {
  try {
    let client = sales.getSalesClientById(req.params.id);
    if (!client) return res.status(404).json({ message: 'Sales client not found.' });
    if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });
    if (normalizeMeetingMode(client.meetingMode) !== 'online') {
      return res.status(400).json({ message: 'This meeting is not online.' });
    }
    const actor = thankYouSendActor(client, req.salesUser);
    const previousLink = salesInboxMeetLink(client)
      || salesConfirmedMeetLink(client?.calendar)
      || sanitizeText(client?.calendar?.meetLink);
    const syncResult = await maybeSyncCalendar(client, client, {
      notifyAttendees: false,
      requireMeetLink: true,
      actorAccountKey: actor.actorAccountKey,
    });
    client = syncResult.client || client;
    const meetLink = salesInboxMeetLink(client)
      || salesConfirmedMeetLink(client?.calendar)
      || sanitizeText(client?.calendar?.meetLink);
    const warnings = Array.isArray(syncResult.warnings) ? syncResult.warnings : [];
    if (!isRealGoogleMeetLink(meetLink)) {
      return res.status(409).json({
        message: warnings.join(' ') || 'Google Calendar did not return a Meet link on the sales rep’s account.',
        client,
        warnings,
      });
    }
    const hostEmail = sanitizeText(
      client?.calendar?.meetHostVerifiedEmail
      || client?.calendar?.googleEmail
      || client?.calendar?.organizerEmail,
    );
    const expectedHost = sanitizeText(
      client?.calendar?.googleEmail || client?.calendar?.organizerEmail,
    ).toLowerCase();
    const meetingLive = salesMeetingIsInProgress(
      client?.meetingAt,
      calendarDurationForMode(client?.meetingMode),
    );
    if (
      !meetingLive
      && !salesMeetHostIsVerified(expectedHost, hostEmail)
      && !isRealGoogleMeetLink(previousLink)
    ) {
      return res.status(409).json({
        message: warnings.join(' ') || 'This Meet is not hosted by the sales rep who owns the client. It was not opened.',
        client,
        warnings,
      });
    }
    const replaced = Boolean(previousLink) && firefliesMeetLinksDiffer(previousLink, meetLink);
    const clientNotified = replaced && Boolean(syncResult.calendarInviteSent);
    return res.json({
      ok: true,
      meetLink,
      openUrl: salesMeetJoinUrl(meetLink, hostEmail) || meetLink,
      hostEmail,
      replaced,
      clientNotified,
      client,
      warnings,
    });
  } catch (error) {
    return res.status(500).json({ message: sanitizeText(error?.message) || 'Could not open the meeting.' });
  }
});

/**
 * "Send Fireflies again" for one booked slot ({ slotKey } from client.liveRecordings). Queued for the next
 * live-join tick and sent through the account-wide limiter; answers with the slot's recording state.
 */
app.post('/api/admin/sales/:id/fireflies/live-join', salesAuth, (req, res) => {
  const existing = sales.getSalesClientById(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, existing)) return res.status(403).json({ message: 'Not your sales client.' });
  const slotKey = sanitizeText(req.body?.slotKey);
  if (!slotKey) return res.status(400).json({ message: 'Mangler slotKey.' });
  try {
    const result = requestManualLiveJoin({
      client: existing,
      slotKey,
      liveJoinEnabled: safeModeAllows('firefliesLiveJoin'),
      apiKeyPresent: Boolean(resolveFirefliesApiKey().apiKey),
    });
    if (result.queued) kickFirefliesLiveJoins();
    const status = result.queued ? 200 : ({ 'not-found': 404, 'safe-mode': 423 }[result.reason] || 409);
    return res.status(status).json({
      ok: result.queued,
      queued: result.queued,
      reason: result.reason,
      message: result.message,
      recording: result.recording,
      nextAllowedAt: result.nextAllowedAt,
      client: jsonSalesClient(sales.getSalesClientById(existing.id) || existing),
    });
  } catch (error) {
    return res.status(500).json({ message: sanitizeText(error?.message) || 'Kunne ikke sende Fireflies inn.' });
  }
});

app.post('/api/admin/sales/:id/send-welcome-email', salesAuth, async (req, res) => {
  try {
    let client = sales.getSalesClientById(req.params.id);
    if (!client) return res.status(404).json({ message: 'Sales client not found.' });
    if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });
    console.log(`[mail] welcome request id=${client.id} to=${client.contactEmail || ''} transport=${emailLib.resolveMailTransport()}`);

    const actor = thankYouSendActor(client, req.salesUser);
    const sentResult = await sendSalesThankYou(client, {
      force: true,
      actorAccountKey: actor.actorAccountKey,
      salesUser: actor.salesUser,
      to: sanitizeText(req.body?.to),
    });
    client = sentResult.client || client;
    if (!sentResult.sent) {
      console.warn(`[mail] welcome not sent reason=${sentResult.reason || ''} id=${client.id}`);
      return res.status(400).json({
        message: salesEmailFailureMessage(sentResult.reason),
        reason: sentResult.reason || '',
        confirmationGaps: sentResult.gaps || confirmationSendGaps(client),
        client,
        warnings: sentResult.warnings || [],
      });
    }
    return res.json({
      ok: true,
      sent: true,
      channel: sentResult.channel || 'email',
      meetLink: sentResult.meetLink || client?.calendar?.meetLink || '',
      copyTo: sentResult.copyTo || '',
      from: sentResult.from || '',
      client,
      warnings: sentResult.warnings || [],
      calendarInvite: Boolean(client?.calendar?.eventId),
    });
  } catch (error) {
    console.error('[mail] welcome failed', sanitizeText(error?.message) || error);
    return res.status(500).json({ message: formatSmtpSendError(error) });
  }
});

app.post('/api/admin/sales/:id/send-reminder', salesAuth, async (req, res) => {
  try {
    let client = sales.getSalesClientById(req.params.id);
    if (!client) return res.status(404).json({ message: 'Sales client not found.' });
    if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });

    const requestedKind = sanitizeText(req.body?.kind || '24h');
    const reminderKind = normalizeSalesReminderKind(requestedKind);
    const syncWarnings = [];
    const actor = thankYouSendActor(client, req.salesUser);
    const sentResult = await sendSalesReminderNow(client, reminderKind, {
      salesUser: actor.salesUser,
      actorAccountKey: actor.actorAccountKey,
      to: sanitizeText(req.body?.to),
    });
    client = sentResult.client || client;
    if (!sentResult.sent) {
      return res.status(400).json({
        message: salesEmailFailureMessage(sentResult.reason),
        reason: sentResult.reason || '',
        client,
        warnings: syncWarnings,
      });
    }
    return res.json({
      ok: true,
      sent: true,
      kind: reminderKind,
      meetLink: sentResult.meetLink || client?.calendar?.meetLink || '',
      copyTo: sentResult.copyTo || '',
      client,
      warnings: syncWarnings,
    });
  } catch (error) {
    return res.status(500).json({ message: formatSmtpSendError(error) });
  }
});

app.post('/api/admin/sales/:id/import-website', salesAuth, async (req, res) => {
  const client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });
  try {
    const syncResult = await syncSalesClientFromMakerRun({
      client,
      runId: req.body?.runId,
      step: req.body?.step || 'latest',
      siteFolder: req.body?.siteFolder || client.businessName || 'site',
      baseUrl: req.body?.baseUrl,
      websiteMakerBaseUrl: req.body?.websiteMakerBaseUrl,
      publicHost: requestIsPublicInternetHost(req),
    });
    if (syncResult?.browserExportHandoff) {
      return res.json({
        ok: true,
        ...syncResult,
      });
    }
    const published = await maybePushImportedPreviewToProduction(syncResult);
    let publishWarning = published.error || '';
    let publishedToProd = Boolean(published.ok) || Boolean(published.skipped);
    let publicClient = syncResult.client;
    let publicUrl = published.publicUrl || syncResult.publicUrl || getPublicSalesPreviewUrl(syncResult.client);
    if (!published.ok && !published.skipped) {
      try {
        const fromDir = await publishPreviewBundleToProd(syncResult.client);
        publishedToProd = Boolean(fromDir?.ok);
        publicClient = fromDir?.client || publicClient;
        publicUrl = fromDir?.publicPreviewUrl || publicUrl;
        publishWarning = '';
      } catch (publishError) {
        publishWarning =
          publishError.message ||
          publishWarning ||
          'Synced locally, but the public asoldi.com preview could not be updated.';
      }
    }
    res.json({
      ok: true,
      client: publicClient,
      runId: syncResult.runId,
      sourceStep: syncResult.sourceStep,
      sourceExportUrl: syncResult.sourceExportUrl,
      publicUrl,
      publicPreviewUrl: publicUrl,
      publishedToProd,
      publishWarning,
      warning: publishWarning,
    });
  } catch (error) {
    res.status(httpStatusFromError(error, 500)).json({ message: error.message || 'Failed importing website bundle.' });
  }
});

app.get('/api/admin/sales/:id/maker-export', salesAuth, async (req, res) => {
  const client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });

  const runId = sanitizeText(req.query?.runId || client.makerRun?.runId);
  if (!runId) {
    return res.status(400).json({ message: 'Link or create a Website Maker run before downloading export ZIP.' });
  }

  const websiteMakerBaseUrl = resolveWebsiteMakerBaseUrl(req.query?.websiteMakerBaseUrl, client);
  if (!websiteMakerBaseUrl) {
    return res.status(400).json({ message: 'Website Maker URL is invalid. Use a valid host or URL (for example https://example.com).' });
  }

  const step = sanitizeText(req.query?.step || 'latest') || 'latest';
  const siteFolder = sanitizeSegment(req.query?.siteFolder || client.businessName || 'site', 'site');
  const baseUrl = sanitizeText(req.query?.baseUrl) || getPublicSalesPreviewUrl(client.id);
  const exportUrl = `${websiteMakerBaseUrl}/api/runs/${encodeURIComponent(runId)}/export?step=${encodeURIComponent(step)}&baseUrl=${encodeURIComponent(baseUrl)}&siteFolder=${encodeURIComponent(siteFolder)}&persist=1`;

  try {
    const response = await fetch(exportUrl, {
      method: 'GET',
      headers: getWebsiteMakerAuthHeaders(),
    });
    const payloadBuffer = Buffer.from(await response.arrayBuffer());
    if (!response.ok) {
      const fallback = `Website export failed (${response.status})`;
      return res
        .status(response.status === 404 ? 404 : 502)
        .json({ message: parseMakerErrorMessage(payloadBuffer, fallback) });
    }

    const disposition = sanitizeText(response.headers.get('content-disposition'));
    const matchedName = disposition.match(/filename=\"?([^\";]+)\"?/i);
    const fileName = sanitizeText(matchedName?.[1]) || `${siteFolder}-hostinger.zip`;
    const exportedStep = sanitizeText(response.headers.get('x-export-step')) || step;

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Export-Step', exportedStep);
    res.setHeader('X-Export-Run-Id', runId);
    return res.send(payloadBuffer);
  } catch (error) {
    return res.status(httpStatusFromError(error, 502)).json({ message: error.message || 'Failed downloading export ZIP from Website Maker.' });
  }
});

app.post('/api/admin/sales/:id/link-maker-run', salesOrDevelopmentAuth, async (req, res) => {
  const client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });

  const runId = sanitizeText(req.body?.runId);
  if (!runId) {
    return res.status(400).json({ message: 'Run ID is required.' });
  }

  const websiteMakerBaseUrl = resolveWebsiteMakerBaseUrl(req.body?.websiteMakerBaseUrl, client);
  if (!websiteMakerBaseUrl) {
    return res.status(400).json({ message: 'Website Maker URL is invalid. Use a valid host or URL (for example https://example.com).' });
  }

  try {
    const run = await fetchMakerRunRecord({ websiteMakerBaseUrl, runId });
    const answers = run?.answers && typeof run.answers === 'object' ? run.answers : {};
    const runHandoff = run?.salesHandoff && typeof run.salesHandoff === 'object' ? run.salesHandoff : {};
    const mergedIndustry =
      sanitizeText(client.industry) ||
      sanitizeText(client.makerRun?.industry) ||
      sanitizeText(answers?.industry);
    const updated = sales.setSalesMakerRun(client.id, {
      runId,
      ...buildMakerRunLinks(websiteMakerBaseUrl, runId, runHandoff),
      ...makerProgressPatchFromHandoff(runHandoff),
      industry: mergedIndustry,
      createdAt: sanitizeText(client.makerRun?.createdAt) || new Date().toISOString(),
    });
    if (!updated) return res.status(404).json({ message: 'Sales client not found.' });
    res.json({
      ok: true,
      client: updated,
      run: {
        id: sanitizeText(run?.id) || runId,
        intakeStatus: sanitizeText(run?.metadata?.intakeStatus),
        handoff: runHandoff,
      },
    });
  } catch (error) {
    res.status(httpStatusFromError(error, 502)).json({ message: error.message || 'Failed linking run from Website Maker.' });
  }
});

function requestIsPublicInternetHost(req) {
  // Hub safe mode: a local hub is never "asoldi.com", whatever APP_URL says, so no browser
  // handoff carries production push, callback or upload URLs.
  if (!safeModeAllows('prodPublish')) return false;
  const host = String(req.get('host') || '').split(':')[0];
  let appHost = '';
  try {
    appHost = new URL(String(process.env.APP_URL || '').trim()).hostname;
  } catch {
    appHost = '';
  }
  return /(^|\.)asoldi\.com$/i.test(host) || /(^|\.)asoldi\.com$/i.test(appHost);
}

function setPreviewBundleCorsHeaders(req, res) {
  const origin = sanitizeText(req.get('origin'));
  res.setHeader('Access-Control-Allow-Origin', origin || '*');
  res.setHeader('Vary', 'Origin');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Authorization, Content-Type, X-Source-Run-Id, X-Source-Step, X-Site-Folder'
  );
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Max-Age', '86400');
}

async function publishPreviewBridgeJob(job = {}) {
  assertSafeModeAllows('prodPublish', 'publishPreviewBridgeJob');
  const exportUrl = sanitizeText(job.exportUrl);
  const uploadUrl = sanitizeText(job.uploadUrl);
  const token = sanitizeText(job.token);
  if (!isAllowedPreviewBridgeExportUrl(exportUrl)) {
    throw makeHttpError(400, 'Export URL must be an office-LAN Website Maker /api/runs/:id/export link.');
  }
  if (!isAllowedPreviewBundleUploadUrl(uploadUrl)) {
    throw makeHttpError(400, 'Upload URL must be asoldi.com receive-preview-bundle.');
  }
  if (!token) {
    throw makeHttpError(400, 'Missing sales token for publishing the preview.');
  }
  const extraHeaders = job.headers && typeof job.headers === 'object' ? job.headers : {};
  const exportRes = await fetch(exportUrl, {
    method: 'GET',
    headers: getWebsiteMakerAuthHeaders(),
  });
  const zipBuffer = Buffer.from(await exportRes.arrayBuffer());
  if (!exportRes.ok) {
    throw makeHttpError(
      exportRes.status === 404 ? 404 : 502,
      parseMakerErrorMessage(zipBuffer, `Website export failed (${exportRes.status})`)
    );
  }
  const uploadRes = await fetch(uploadUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/zip',
      'X-Source-Run-Id': sanitizeText(extraHeaders['X-Source-Run-Id'] || extraHeaders['x-source-run-id']),
      'X-Source-Step': sanitizeText(extraHeaders['X-Source-Step'] || extraHeaders['x-source-step']) || 'latest',
      'X-Site-Folder': sanitizeText(extraHeaders['X-Site-Folder'] || extraHeaders['x-site-folder']) || 'site',
    },
    body: zipBuffer,
  });
  const uploadBody = await uploadRes.json().catch(() => ({}));
  if (!uploadRes.ok) {
    throw makeHttpError(
      uploadRes.status >= 400 && uploadRes.status <= 599 ? uploadRes.status : 502,
      uploadBody.message || `asoldi.com rejected the public preview (${uploadRes.status}).`
    );
  }
  return {
    ok: true,
    publicPreviewUrl: sanitizeText(uploadBody.publicPreviewUrl),
    clientId: sanitizeText(job.clientId),
  };
}

function resolveProdAdminBaseUrl() {
  const prod = normalizeHttpBaseUrl(process.env.PROD_ADMIN_URL || 'https://asoldi.com');
  const self = normalizeHttpBaseUrl(process.env.APP_URL || '');
  if (!prod) return '';
  // Hub safe mode: a local hub is never production, even with APP_URL=https://asoldi.com.
  if (self && !isSafeModeActive() && prod.replace(/\/$/, '') === self.replace(/\/$/, '')) return '';
  return prod;
}

async function loginProdAdmin(prodBase = '') {
  assertSafeModeAllows('prodPublish', 'loginProdAdmin');
  const base = sanitizeText(prodBase) || resolveProdAdminBaseUrl();
  if (!base) {
    throw makeHttpError(400, 'This instance is already production (or PROD_ADMIN_URL is unset).');
  }
  const username = sanitizeText(process.env.PROD_ADMIN_USERNAME || process.env.ADMIN_USERNAME) || 'asoldi.com';
  const password = sanitizeText(process.env.PROD_ADMIN_PASSWORD || process.env.ADMIN_PASSWORD);
  if (!password) {
    throw makeHttpError(503, 'Set PROD_ADMIN_PASSWORD (asoldi.com/admin password) to publish a preview to asoldi.com.');
  }
  const loginRes = await fetch(`${base}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const loginBody = await loginRes.json().catch(() => ({}));
  if (!loginRes.ok || !loginBody.token) {
    throw makeHttpError(502, loginBody.message || 'Failed logging into asoldi.com/admin.');
  }
  return { prodBase: base, token: loginBody.token };
}

async function pushPreviewZipToProduction({
  client,
  zipBuffer,
  runId = '',
  step = 'latest',
  siteFolder = '',
} = {}) {
  const target = client && typeof client === 'object' ? client : null;
  if (!target?.id) throw makeHttpError(404, 'Sales client not found.');
  const { prodBase, token } = await loginProdAdmin();
  const response = await fetch(`${prodBase}/api/admin/sales/${encodeURIComponent(target.id)}/import-website-push`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/zip',
      'x-run-id': sanitizeText(runId || target.makerRun?.runId),
      'x-export-step': sanitizeText(step || target.websiteImport?.sourceStep || 'latest') || 'latest',
      'x-site-folder': sanitizeText(siteFolder || target.businessName || 'site') || 'site',
    },
    body: zipBuffer,
  });
  const payload = await response.json().catch(() => ({}));
  if (response.status === 404) {
    throw makeHttpError(
      409,
      payload.message === 'Sales client not found.'
        ? 'This client id is not on asoldi.com. Refresh LAN from production, then retry.'
        : 'asoldi.com does not have the preview ingest endpoint yet. Deploy this Asoldi-website change to production first, then retry.'
    );
  }
  if (!response.ok) {
    throw makeHttpError(
      response.status >= 400 && response.status <= 599 ? response.status : 502,
      payload.message || `asoldi.com rejected the preview upload (${response.status}).`
    );
  }
  return payload;
}

async function maybePushImportedPreviewToProduction(syncResult) {
  if (!resolveProdAdminBaseUrl()) return { skipped: true, reason: 'already-production' };
  const zipBuffer = syncResult?.zipBuffer;
  if (!syncResult?.client?.id || !zipBuffer?.length) {
    return { skipped: true, reason: 'missing-export' };
  }
  try {
    const published = await pushPreviewZipToProduction({
      client: syncResult.client,
      zipBuffer,
      runId: syncResult.runId,
      step: syncResult.sourceStep,
      siteFolder: syncResult.client?.businessName || 'site',
    });
    return { skipped: false, ok: true, publicUrl: published.publicUrl || published.publicPreviewUrl || syncResult.publicUrl };
  } catch (error) {
    try {
      const fromDir = await publishPreviewBundleToProd(syncResult.client);
      return {
        skipped: false,
        ok: true,
        publicUrl: fromDir.publicPreviewUrl || syncResult.publicUrl,
      };
    } catch {
      return { skipped: false, ok: false, error: error?.message || 'Failed publishing preview to asoldi.com.' };
    }
  }
}

function readRequestZipBuffer(req) {
  const body = req.body;
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (typeof body === 'string' && body) return Buffer.from(body, 'binary');
  return null;
}

async function ingestPreviewZipFromRequest(req, client) {
  const zipBuffer = readRequestZipBuffer(req);
  if (!zipBuffer?.length) {
    throw makeHttpError(400, 'Website preview ZIP body is required (Content-Type: application/zip).');
  }
  const updated = await applyImportedWebsiteZip(client, zipBuffer, {
    sourceRunId: sanitizeText(req.headers['x-run-id'] || req.headers['x-source-run-id'] || req.query?.runId),
    sourceStep: sanitizeText(req.headers['x-export-step'] || req.headers['x-source-step'] || req.query?.step || 'latest') || 'latest',
    sourceBaseUrl: getPublicSalesPreviewUrl(client),
    siteFolder: sanitizeText(req.headers['x-site-folder'] || req.query?.siteFolder || client.businessName || 'site'),
    markPublic: true,
  });
  return {
    client: updated,
    publicUrl: getPublicSalesPreviewUrl(updated),
    prettyPath: salesPreview.getSalesPreviewPath(updated.id, updated.websiteImport?.previewSlug),
    sourceStep: sanitizeText(updated.websiteImport?.sourceStep) || 'latest',
  };
}

app.post('/api/admin/sales/:id/set-maker-run', salesAuth, async (req, res) => {
  const client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });
  if (sales.isSsuSalesProduct(client.product)) {
    return res.status(400).json({ message: 'SSU clients do not use Website Maker runs.' });
  }
  if (parseBoolean(req.body?.clear, false)) {
    let updated = sales.replaceSalesMakerRun(client.id, {});
    if (!updated) return res.status(404).json({ message: 'Sales client not found.' });
    if (parseBoolean(req.body?.clearPreview, true)) {
      updated = sales.replaceSalesWebsiteImport(client.id, {}) || updated;
    }
    return res.json({
      ok: true,
      cleared: true,
      client: updated,
      lanOnlyPreview: false,
    });
  }
  const makerPatch = req.body?.makerRun && typeof req.body.makerRun === 'object' ? req.body.makerRun : req.body || {};
  const runId = sanitizeText(makerPatch.runId);
  if (!runId) {
    return res.status(400).json({ message: 'makerRun.runId is required.' });
  }
  let updated = sales.setSalesMakerRun(client.id, makerPatch);
  if (req.body?.websiteImport && typeof req.body.websiteImport === 'object') {
    updated = sales.replaceSalesWebsiteImport(client.id, req.body.websiteImport) || updated;
  }
  if (!updated) return res.status(404).json({ message: 'Sales client not found.' });
  const previewUrl = sanitizeText(updated.makerRun?.previewUrl);
  const dashboardUrl = sanitizeText(updated.makerRun?.dashboardUrl);
  res.json({
    ok: true,
    client: updated,
    lanOnlyPreview: isPrivateMakerUrl(previewUrl) || isPrivateMakerUrl(dashboardUrl),
  });
});

app.post('/api/admin/sales/:id/publish-maker-run-to-prod', salesAuth, async (req, res) => {
  const client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });
  const runId = sanitizeText(client.makerRun?.runId);
  if (!runId) {
    return res.status(400).json({ message: 'No Website Maker run is linked on this LAN client yet.' });
  }
  const prodBase = resolveProdAdminBaseUrl();
  if (!prodBase) {
    return res.status(400).json({
      message: 'This instance is already production. Open the client run in Website Maker and click Update public website now.',
    });
  }
  try {
    const syncResult = await syncSalesClientFromMakerRun({
      client,
      runId,
      step: req.body?.step || 'latest',
      siteFolder: req.body?.siteFolder || client.businessName || 'site',
      websiteMakerBaseUrl: req.body?.websiteMakerBaseUrl,
    });
    const published = await maybePushImportedPreviewToProduction(syncResult);
    if (!published.ok) {
      return res.status(502).json({
        message: published.error || 'Exported the site locally, but failed uploading it to asoldi.com.',
        publicUrl: syncResult.publicUrl,
      });
    }
    const { token } = await loginProdAdmin(prodBase);
    const makerRunPatch = {
      ...(client.makerRun || {}),
      ...(syncResult.client?.makerRun || {}),
      runId,
      previewUrl: published.publicUrl || getPublicSalesPreviewUrl(syncResult.client),
    };
    await fetch(`${prodBase}/api/admin/sales/${encodeURIComponent(client.id)}/set-maker-run`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ makerRun: makerRunPatch }),
    }).catch(() => null);
    const previewUrl = sanitizeText(makerRunPatch.previewUrl);
    const dashboardUrl = sanitizeText(makerRunPatch.dashboardUrl);
    const lanOnlyPreview = isPrivateMakerUrl(previewUrl) || isPrivateMakerUrl(dashboardUrl);
    const publicUrl = published.publicUrl || syncResult.publicUrl || getPublicSalesPreviewUrl(syncResult.client);
    return res.json({
      ok: true,
      prodBase,
      runId,
      lanOnlyPreview,
      publicUrl,
      publicPreviewUrl: publicUrl,
      sourceStep: syncResult.sourceStep,
      warning: lanOnlyPreview
        ? 'Maker dashboard/preview links are still on the office LAN. The client checkout preview uses asoldi.com/sales-preview.'
        : '',
      client: syncResult.client,
    });
  } catch (error) {
    return res.status(httpStatusFromError(error, 502)).json({
      message: error.message || 'Failed publishing website preview to asoldi.com.',
    });
  }
});

// Refresh stored Maker dashboard/preview links from live Website Maker state so
// "Open in maker" resumes draft vs run correctly after the operator closes the tab.
app.post('/api/admin/sales/:id/refresh-maker-handoff', salesOrDevelopmentAuth, async (req, res) => {
  const client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });

  const runId = sanitizeText(req.body?.runId || client.makerRun?.runId);
  if (!runId) {
    return res.status(400).json({ message: 'No Website Maker run is linked to this sales client.' });
  }

  const websiteMakerBaseUrl = resolveWebsiteMakerBaseUrl(req.body?.websiteMakerBaseUrl, client);
  if (!websiteMakerBaseUrl) {
    return res.status(400).json({ message: 'Website Maker URL is invalid. Use a valid host or URL (for example https://example.com).' });
  }

  try {
    const run = await fetchMakerRunRecord({ websiteMakerBaseUrl, runId });
    const runHandoff = run?.salesHandoff && typeof run.salesHandoff === 'object' ? run.salesHandoff : {};
    const makerLinks = buildMakerRunLinks(websiteMakerBaseUrl, runId, runHandoff);
    const updated = sales.setSalesMakerRun(client.id, {
      runId,
      ...makerLinks,
      ...makerProgressPatchFromHandoff(runHandoff),
      industry:
        sanitizeText(client.industry) ||
        sanitizeText(client.makerRun?.industry) ||
        sanitizeText(run?.answers?.industry),
      createdAt: sanitizeText(client.makerRun?.createdAt) || new Date().toISOString(),
    });
    if (!updated) return res.status(404).json({ message: 'Sales client not found.' });
    return res.json({
      ok: true,
      client: updated,
      websiteMakerBaseUrl,
      dashboardUrl: sanitizeText(makerLinks.dashboardUrl),
      previewUrl: sanitizeText(makerLinks.previewUrl),
      intakeStatus: sanitizeText(makerLinks.intakeStatus),
      handoff: runHandoff,
    });
  } catch (error) {
    return res
      .status(httpStatusFromError(error, 502))
      .json({ message: error.message || 'Failed refreshing Website Maker handoff.' });
  }
});

// Auto-create a run in the Website Maker (server-to-server) pre-filled with the
// client's business name + industry, then store the runId + maker links so the
// rep can "Open in maker" and "Preview" without manual export/import.
app.post('/api/admin/sales/:id/create-maker-run', salesOrDevelopmentAuth, async (req, res) => {
  const client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });
  const forceNewRun = parseBoolean(req.body?.forceNewRun, false);

  // Prefer the URL the operator typed in the Sales UI.
  // Only fall back to the Docker Maker host when no URL is configured.
  // normalizeHttpOrigin remaps legacy local :4000 → :3000.
  const thisComputerBase = normalizeHttpOrigin(LOCAL_EDITOR_ORIGIN);
  const requestedBase = parseBoolean(req.body?.makerOnThisComputer, false)
    ? thisComputerBase
    : normalizeHttpOrigin(req.body?.websiteMakerBaseUrl || '');
  const envBase = normalizeHttpOrigin(process.env.WEBSITE_MAKER_BASE_URL || '');
  const localBase = normalizeHttpOrigin(DEFAULT_MAKER_LOCAL_URL);
  const isLocalBase = (value = '') => /localhost|127\.0\.0\.1|0\.0\.0\.0/i.test(String(value || ''));
  const shouldAllowLocalFallback =
    (!requestedBase || isLocalBase(requestedBase)) && (!envBase || isLocalBase(envBase));
  const baseCandidates = [requestedBase, envBase, shouldAllowLocalFallback ? localBase : '']
    .filter((candidate, index, all) => candidate && all.indexOf(candidate) === index);
  if (!baseCandidates.length) {
    return res.status(503).json({ message: 'Website Maker is not configured (set the Website Maker URL or WEBSITE_MAKER_BASE_URL).' });
  }
  const apiKey = sanitizeText(process.env.WEBSITE_MAKER_API_KEY);

  try {
    const salesDetails = normalizeSalesDetailLinks(client.details || {});
    const relevantLinks = buildSalesRelevantLinks(salesDetails);
    const quickFillLinks = buildSalesQuickFillLinks(salesDetails, client.websiteDomain);
    const clientMeetingPlace = sanitizeText(client.meetingPlace);
    const clientContactPerson = sanitizeText(client.contactPerson);
    const clientPhone = sanitizeText(client.contactPhone);
    const salesOwnerContact = sanitizeText(
      req.body?.salesContact ||
      process.env.SALES_CONTACT_EMAIL ||
      process.env.BOOKING_INBOX_EMAIL ||
      'kontakt@asoldi.com'
    );
    const clientContactEmail = sanitizeText(client.contactEmail);
    const websiteEmail = resolveWebsiteEmail(client);
    const extraContext = [
      clientContactPerson ? `Primary contact person: ${clientContactPerson}` : '',
      clientPhone ? `Primary contact phone: ${clientPhone}` : '',
    ]
      .filter(Boolean)
      .join('\n');
    const answersPatch = {
      businessName: client.businessName || '',
      industry: client.industry || '',
      email: websiteEmail,
      phone: clientPhone,
      address: clientMeetingPlace,
      googleBusinessProfile: salesDetails.googleBusinessProfile || '',
      relevantLinks,
      extraContext,
      websiteDomain: sanitizeSalesWebsiteDomain(client.websiteDomain),
    };
    const previousRunId = sanitizeText(client.makerRun?.runId);
    const existingRunId = forceNewRun ? '' : previousRunId;
    const salesCallbackUrl = resolveSalesMakerCallbackUrl(req);
    const salesCallbackToken = getMakerCallbackToken();
    const requestBody = {
      existingRunId,
      templateSetId: sanitizeText(client.makerRun?.templateSetId),
      businessName: client.businessName || 'Untitled client run',
      industry: client.industry || '',
      source: 'sales',
      salesContact: salesOwnerContact,
      salesContactEmail: clientContactEmail,
      salesAddress: clientMeetingPlace,
      salesClientId: client.id,
      salesOwnerId: req.salesUser?.accountKey || '',
      salesOrderId: sanitizeText(req.body?.salesOrderId || ''),
      salesCallbackUrl,
      salesCallbackToken,
      salesPreviewPushUrl: resolveSalesPreviewPushUrl(),
      skipSalesAddressEnrichment: true,
      answers: answersPatch,
      productionDomain: sanitizeSalesWebsiteDomain(client.websiteDomain),
      quickFillLinks,
    };
    // Site plan: a plan in force travels with the run (contract site-plan/1, read by the Maker).
    const sitePlanPayload = makerSitePlanPayload(client.sitePlan);
    if (sitePlanPayload) requestBody.sitePlan = sitePlanPayload;
    // Signing switch, auto: a void or ended plan goes out with its status.
    const endedPlanPayload = sitePlanPayload ? null : endedSitePlanForMaker(client);
    if (endedPlanPayload) requestBody.sitePlan = endedPlanPayload;

    const browserCreated = req.body?.browserCreated && typeof req.body.browserCreated === 'object' ? req.body.browserCreated : null;
    const browserCreatedRunId = sanitizeText(browserCreated?.runId);
    if (browserCreatedRunId) {
      const base = requestedBase
        || (requestIsPublicInternetHost(req) ? thisComputerBase : '')
        || envBase
        || localBase;
      if (!base) {
        return res.status(400).json({ message: 'Website Maker URL is missing.' });
      }
      const runHandoff = browserCreated.handoff && typeof browserCreated.handoff === 'object' ? browserCreated.handoff : {};
      const makerLinks = buildMakerRunLinks(base, browserCreatedRunId, runHandoff);
      const updated = sales.setSalesMakerRun(client.id, {
        runId: browserCreatedRunId,
        ...makerLinks,
        ...makerProgressPatchFromHandoff(runHandoff),
        industry: client.industry || '',
        createdAt:
          forceNewRun || !sanitizeText(client.makerRun?.createdAt)
            ? new Date().toISOString()
            : sanitizeText(client.makerRun?.createdAt),
      });
      return res.json({
        ok: true,
        client: updated,
        websiteMakerBaseUrl: base,
        alreadyExists: Boolean(previousRunId),
        replacedRunId: forceNewRun ? previousRunId : '',
        replacedRunDeleted: false,
        handoff: runHandoff,
      });
    }

    // asoldi.com cannot fetch Maker, and Hostinger WAF 403s a body with 127.0.0.1.
    // The browser creates the run; do not require that address in the request.
    if (requestIsPublicInternetHost(req) && (!requestedBase || isPrivateMakerUrl(requestedBase))) {
      return res.json({
        ok: true,
        browserHandoff: true,
        websiteMakerBaseUrl: thisComputerBase,
        requestBody,
      });
    }

    let base = '';
    let runId = '';
    let makerPayload = {};
    let lastMakerError = '';
    for (const candidateBase of baseCandidates) {
      try {
        const response = await fetch(`${candidateBase}/api/runs/v2`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(apiKey ? { 'x-api-key': apiKey } : {}),
          },
          body: JSON.stringify(requestBody),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          lastMakerError = data.error || data.message || `Website Maker error (${response.status}).`;
          continue;
        }
        const candidateRunId = sanitizeText(data.runId || existingRunId);
        if (!candidateRunId) {
          lastMakerError = 'Website Maker did not return a runId.';
          continue;
        }
        base = candidateBase;
        runId = candidateRunId;
        makerPayload = data && typeof data === 'object' ? data : {};
        break;
      } catch (error) {
        const raw = String(error?.message || 'Failed reaching the Website Maker.');
        if (/ENOTFOUND|getaddrinfo|Could not resolve|EAI_AGAIN/i.test(raw) || /ENOTFOUND|getaddrinfo/i.test(String(error?.cause || ''))) {
          lastMakerError =
            `Website Maker host could not be resolved (${candidateBase}). ` +
            'Check the Website Maker URL in the Sales field.';
        } else if (/ECONNREFUSED|ETIMEDOUT|fetch failed/i.test(raw)) {
          lastMakerError =
            `Website Maker is unreachable at ${candidateBase} (${raw}). Confirm Maker is running at that URL.`;
        } else {
          lastMakerError = raw;
        }
      }
    }
    if (!base || !runId) {
      if (requestIsPublicInternetHost(req)) {
        return res.json({
          ok: true,
          browserHandoff: true,
          websiteMakerBaseUrl: thisComputerBase,
          requestBody,
        });
      }
      return res.status(502).json({
        message: lastMakerError || 'Failed reaching the Website Maker.',
        triedBases: baseCandidates,
      });
    }

    let runHandoff = makerPayload?.handoff && typeof makerPayload.handoff === 'object' ? makerPayload.handoff : {};
    try {
      const freshRun = await fetchMakerRunRecord({ websiteMakerBaseUrl: base, runId });
      if (freshRun?.salesHandoff && typeof freshRun.salesHandoff === 'object') {
        runHandoff = freshRun.salesHandoff;
      }
    } catch {
      // Keep the lightweight handoff from /api/runs/v2 if detailed lookup fails.
    }
    const replacedRunId = forceNewRun ? previousRunId : '';
    let replacedRunDeleted = false;
    if (replacedRunId && replacedRunId !== runId) {
      try {
        const deleteRes = await fetch(
          `${base}/api/runs/${encodeURIComponent(replacedRunId)}?replacedBy=${encodeURIComponent(runId)}`,
          {
          method: 'DELETE',
          headers: {
            ...(apiKey ? { 'x-api-key': apiKey } : {}),
          },
        });
        replacedRunDeleted = deleteRes.ok;
      } catch {
        replacedRunDeleted = false;
      }
    }

    const makerLinks = buildMakerRunLinks(base, runId, runHandoff);
    const updated = sales.setSalesMakerRun(client.id, {
      runId,
      ...makerLinks,
      ...makerProgressPatchFromHandoff(runHandoff),
      industry: client.industry || '',
      createdAt:
        forceNewRun || !sanitizeText(client.makerRun?.createdAt)
          ? new Date().toISOString()
          : sanitizeText(client.makerRun?.createdAt),
    });

    res.json({
      ok: true,
      client: updated,
      websiteMakerBaseUrl: base,
      alreadyExists: Boolean(previousRunId),
      replacedRunId,
      replacedRunDeleted,
      handoff: {
        ...runHandoff,
        dashboardPath: makerLinks.dashboardUrl ? normalizeMakerDashboardPath(makerLinks.dashboardUrl) : runHandoff?.dashboardPath,
        intakeStatus: makerLinks.intakeStatus || runHandoff?.intakeStatus || '',
      },
    });
  } catch (error) {
    res.status(502).json({ message: error.message || 'Failed reaching the Website Maker.' });
  }
});

app.options('/api/admin/sales/:id/receive-preview-bundle', (req, res) => {
  setPreviewBundleCorsHeaders(req, res);
  return res.status(204).end();
});

app.post(
  '/api/admin/sales/:id/receive-preview-bundle',
  (req, res, next) => {
    setPreviewBundleCorsHeaders(req, res);
    next();
  },
  express.raw({ type: ['application/zip', 'application/octet-stream'], limit: '300mb' }),
  salesAuth,
  async (req, res) => {
    const client = sales.getSalesClientById(req.params.id);
    if (!client) return res.status(404).json({ message: 'Sales client not found.' });
    if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });
    if (sales.isSsuSalesProduct(client.product)) {
      return res.status(400).json({ message: 'SSU clients do not use website previews.' });
    }
    const zipBuffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || []);
    if (!zipBuffer.length) {
      return res.status(400).json({ message: 'Missing website preview ZIP body.' });
    }
    try {
      const updated = await applyImportedWebsiteZip(client, zipBuffer, {
        sourceRunId: sanitizeText(req.get('x-source-run-id')),
        sourceStep: sanitizeText(req.get('x-source-step')) || 'latest',
        sourceBaseUrl: getPublicSalesPreviewUrl(client.id),
        siteFolder: sanitizeText(req.get('x-site-folder')) || client.businessName || 'site',
        markPublic: true,
      });
      return res.json({
        ok: true,
        client: updated,
        publicPreviewUrl: getPublicSalesPreviewUrl(updated),
        publicUrl: getPublicSalesPreviewUrl(updated),
      });
    } catch (error) {
      return res.status(httpStatusFromError(error, 502)).json({
        message: error.message || 'Failed storing public website preview.',
      });
    }
  }
);

app.post('/api/preview-bridge/publish', async (req, res) => {
  if (requestIsPublicInternetHost(req)) {
    return res.status(404).json({ message: 'Not found' });
  }
  const payload = req.body && typeof req.body === 'object' ? req.body : {};
  const jobs = Array.isArray(payload.jobs) && payload.jobs.length ? payload.jobs : [payload];
  const results = [];
  for (const job of jobs) {
    try {
      results.push(await publishPreviewBridgeJob(job));
    } catch (error) {
      results.push({
        ok: false,
        clientId: sanitizeText(job?.clientId),
        error: error.message || 'Failed publishing preview through the office bridge.',
      });
    }
  }
  const failed = results.filter((entry) => !entry.ok);
  return res.status(failed.length === results.length ? 502 : 200).json({
    ok: failed.length === 0,
    results,
  });
});

app.post('/api/admin/sales/:id/publish-preview-to-prod', salesAuth, async (req, res) => {
  const client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });
  if (sales.isSsuSalesProduct(client.product)) {
    return res.status(400).json({ message: 'SSU clients do not use website previews.' });
  }
  try {
    const published = await publishPreviewBundleToProd(client);
    return res.json({
      ok: true,
      ...published,
    });
  } catch (error) {
    return res.status(httpStatusFromError(error, 502)).json({
      message: error.message || 'Failed publishing public preview to asoldi.com.',
    });
  }
});

app.post('/api/admin/sales/:id/import-website-upload', salesAuth, (req, res) => {
  return res.status(410).json({
    message: 'Manual ZIP upload from the browser is deprecated. Open the client run in Website Maker and click Update public website now.',
  });
});

const salesPreviewZipParser = express.raw({
  type: ['application/zip', 'application/octet-stream', 'application/x-zip-compressed'],
  limit: '150mb',
});

app.post('/api/admin/sales/:id/import-website-push', salesPreviewZipParser, salesAuth, async (req, res) => {
  const client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });
  if (sales.isSsuSalesProduct(client.product)) {
    return res.status(400).json({ message: 'SSU clients do not use Website Maker previews.' });
  }
  try {
    const ingested = await ingestPreviewZipFromRequest(req, client);
    return res.json({
      ok: true,
      client: ingested.client,
      publicUrl: ingested.publicUrl,
      prettyPath: ingested.prettyPath,
      sourceStep: ingested.sourceStep,
    });
  } catch (error) {
    return res.status(httpStatusFromError(error, 500)).json({
      message: error.message || 'Failed storing website preview.',
    });
  }
});

// Host token with the preview-push scope, the legacy callback token, or the Maker API key (env).
const requireMakerPreviewPush = requireMakerHost('preview-push', { allowApiKey: true, message: 'Unauthorized preview push.' });
app.post('/api/admin/sales/maker-preview-push', salesPreviewZipParser, requireMakerPreviewPush, async (req, res) => {
  const salesClientId = sanitizeText(req.headers['x-sales-client-id'] || req.query?.salesClientId);
  const runId = sanitizeText(req.headers['x-run-id'] || req.query?.runId);
  let client = salesClientId ? sales.getSalesClientById(salesClientId) : null;
  if (!client && runId) {
    client = sales.getSalesClients().find((entry) => sanitizeText(entry?.makerRun?.runId) === runId) || null;
  }
  if (!client) {
    return res.status(404).json({ message: 'No matching sales client for preview push.' });
  }
  if (sales.isSsuSalesProduct(client.product)) {
    return res.status(400).json({ message: 'SSU clients do not use Website Maker previews.' });
  }
  try {
    const ingested = await ingestPreviewZipFromRequest(req, client);
    if (runId) {
      sales.setSalesMakerRun(client.id, {
        runId,
        latestReadyStep: sanitizeText(req.headers['x-export-step'] || ingested.sourceStep),
        statusUpdatedAt: new Date().toISOString(),
      });
    }
    return res.json({
      ok: true,
      client: sales.getSalesClientById(client.id) || ingested.client,
      publicUrl: ingested.publicUrl,
      prettyPath: ingested.prettyPath,
      sourceStep: ingested.sourceStep,
    });
  } catch (error) {
    return res.status(httpStatusFromError(error, 500)).json({
      message: error.message || 'Failed storing website preview from Maker.',
    });
  }
});

app.post('/api/admin/sales/publish-all-previews-to-prod', salesAuth, async (req, res) => {
  if (!req.salesUser?.isAdmin) {
    return res.status(403).json({ message: 'Only admin can publish all website previews.' });
  }
  const requestedIds = Array.isArray(req.body?.clientIds)
    ? req.body.clientIds.map((entry) => sanitizeText(entry)).filter(Boolean)
    : [];
  const all = sales.getSalesClients().filter((entry) => !sales.isSsuSalesProduct(entry.product) && sanitizeText(entry?.makerRun?.runId));
  const selected = requestedIds.length ? all.filter((entry) => requestedIds.includes(entry.id)) : all;
  const results = [];
  for (const client of selected) {
    try {
      const syncResult = await syncSalesClientFromMakerRun({
        client,
        runId: client.makerRun.runId,
        step: 'latest',
        siteFolder: client.businessName || 'site',
        websiteMakerBaseUrl: req.body?.websiteMakerBaseUrl,
      });
      const published = await maybePushImportedPreviewToProduction(syncResult);
      results.push({
        id: client.id,
        businessName: client.businessName,
        ok: true,
        runId: syncResult.runId,
        sourceStep: syncResult.sourceStep,
        publicUrl: published.publicUrl || syncResult.publicUrl,
        publishedToProd: Boolean(published.ok) || published.skipped,
        error: published.error || '',
      });
    } catch (error) {
      results.push({
        id: client.id,
        businessName: client.businessName,
        ok: false,
        runId: sanitizeText(client.makerRun?.runId),
        error: error.message || 'Failed exporting this client.',
      });
    }
  }
  return res.json({
    ok: true,
    count: results.length,
    published: results.filter((entry) => entry.ok).length,
    failed: results.filter((entry) => !entry.ok).length,
    results,
  });
});

app.post('/api/admin/sales/:id/got-client', salesAuth, async (req, res) => {
  const client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!canAccessSalesClient(req, client)) return res.status(403).json({ message: 'Not your sales client.' });
  if (sales.isSsuSalesProduct(client.product)) {
    return res.status(400).json({
      message: 'SSU leads are not website clients. Mark contract signed to keep them in sales.',
    });
  }

  // Signing switch. auto: the signer signs and makes the one hub site from the plan; a plan in the body
  // counts only for a superadmin. The site comes from siteForGotClient, never from the lookup below,
  // which takes any site with this key or domain, also another client's.
  const signingMode = signingModeForClient(client);
  if (signingMode === 'auto') {
    const signed = await (async () => markContractSigned(client.id, {
      source: 'got-client',
      actor: offerActor(req),
      sender: await resolveSalesSenderForAccount(req.salesUser),
      superadminTierId: req.salesUser?.isAdmin ? sanitizeText(req.body?.websitePlan) : '',
      alternativeIndex: req.body?.chosenOfferIndex,
      fastTrack: true,
    }))().catch((error) => ({ ok: false, status: 400, reason: sanitizeText(error?.message) }));
    if (signed.needsChoice) {
      return res.status(409).json({ message: 'Tilbudet har to alternativer. Velg hvilket kunden signerte.', needsChoice: true, offerId: signed.offerId || '', alternatives: signed.alternatives || [] });
    }
    if (!signed.ok) return res.status(signed.status || 400).json({ message: signed.reason === 'busy' ? 'Signeringen pågår allerede. Prøv igjen om litt.' : 'Kunne ikke signere kontrakten.' });
    const body = req.salesUser?.isAdmin ? req.body || {} : {};
    const placed = await siteForGotClient(client.id, signed, {
      create: (latest) => hub.createSite({
        name: latest.businessName || 'New client',
        domain: latest.websiteDomain || '',
        site_key: latest.hubSite?.siteKey || '',
        websitePlan: websitePlanForNewSite(latest, body.websitePlan),
        ecommerceCatalogType: body.ecommerceCatalogType,
        githubRepo: body.githubRepo,
        features: body.features,
        deliveryPhase: 'development',
      }),
    }).catch(() => ({ site: null, owner: '', reason: 'error' }));
    if (placed.reason === 'busy') return res.status(409).json({ message: 'Signeringen pågår allerede. Prøv igjen om litt.' });
    if (placed.owner) {
      // The site found by key, link or domain is another client's: signed, but no site is linked here.
      return res.status(409).json({
        message: 'Kontrakten er signert, men nettstedet med dette domenet eller denne koblingen tilhører en annen kunde. Sjekk koblingen før kunden flyttes til utvikling.',
        code: 'site-owned-elsewhere',
        client: sales.getSalesClientById(client.id),
      });
    }
    if (!placed.site?.id) return res.status(500).json({ message: 'Kunne ikke opprette nettstedet i hubben.' });
    hub.updateSite(placed.site.id, { deliveryPhase: 'development' });
    return res.json({
      ok: true,
      phase: 'development',
      site: hub.getAllSites().find((entry) => entry.id === placed.site.id) || placed.site,
      client: sales.getSalesClientById(client.id),
      movedClient: client,
      warnings: signed.warnings || [],
    });
  } else if (signingMode === 'shadow') {
    await recordSigningShadow(client.id, {
      source: 'got-client',
      actor: offerActor(req),
      superadminTierId: req.salesUser?.isAdmin ? sanitizeText(req.body?.websitePlan) : '',
    });
  }

  const existing =
    (client.hubSite?.siteKey && hub.getSiteByKey(client.hubSite.siteKey)) ||
    (client.websiteDomain && hub.getSiteByDomain(client.websiteDomain)) ||
    null;
  const site =
    existing ||
    hub.createSite({
      name: client.businessName || 'New client',
      domain: client.websiteDomain || '',
      site_key: client.hubSite?.siteKey || '',
      websitePlan: websitePlanForNewSite(client, req.body?.websitePlan),
      ecommerceCatalogType: req.body?.ecommerceCatalogType,
      githubRepo: req.body?.githubRepo,
      features: req.body?.features,
      deliveryPhase: 'development',
    });
  if (site?.id) {
    hub.updateSite(site.id, { deliveryPhase: 'development' });
  }

  sales.updateSalesClient(client.id, {
    progression: {
      contractSigned: true,
    },
    hubSite: {
      siteKey: site.site_key,
      domain: site.domain,
      id: site.id,
      createdAt: site.createdAt,
    },
  });

  res.json({
    ok: true,
    phase: 'development',
    site: hub.getAllSites().find((entry) => entry.id === site.id) || site,
    client: sales.getSalesClientById(client.id),
    movedClient: client,
  });
});

function clientsWithWebsiteDue(clients = []) {
  const offers = salesOffers.latestOffersByClient();
  return clients.map((client) => {
    const offer = offers.get(client.id) || null;
    const tierId = websiteTierIdForClient(client, offer);
    const products = offer?.products || [];
    const dueOverride = offer?.dueDate || client.websiteDueOverride || '';
    const custom = isCustomWebsiteOffer({ tierId, products });
    const workDays = workDaysForDeveloperBoard({ tierId, products, dueOverride });
    const weeks = weeksForDeveloperBoard({ tierId, products, dueOverride });
    return {
      ...client,
      websiteDueOverride: dueOverride,
      websiteDeliveryWeeks: custom ? weeks : (weeks || client.websiteDeliveryWeeks || 0),
      websiteDeliveryWorkDays: workDays,
      offerTierId: tierId,
      offerCustom: custom,
    };
  });
}

function persistWebsiteDue({ salesClientId = '', siteId = '', dueDate = '', actor = 'admin' } = {}) {
  let client = salesClientId ? sales.getSalesClientById(salesClientId) : null;
  let site = siteId ? hub.getSiteById(siteId) : null;
  if (!client && site) client = findLinkedSalesClient(site, sales.getSalesClients());
  if (!site && client?.hubSite?.id) site = hub.getSiteById(client.hubSite.id);

  if (client) {
    sales.setClientWebsiteDue(client.id, dueDate);
    const offer = salesOffers.getOfferForClient(client.id);
    if (offer) {
      const patch = { dueDate };
      if (offer.status !== 'sent') {
        patch.email = {
          html: replaceOfferDelivery(offer.email?.html || '', offer.products, { dueDate, tierId: offer.tierId }),
        };
        if (offer.status === 'verified') {
          patch.status = 'review-requested';
          patch.verifiedAt = '';
          patch.verifiedBy = '';
        }
      }
      salesOffers.updateSalesOffer(offer.id, patch, {
        actor,
        action: 'due-date',
        note: dueDate || 'cleared',
      });
    }
    client = sales.getSalesClientById(client.id);
  }
  if (site) {
    hub.updateSite(site.id, { websiteDueOverride: dueDate });
    site = hub.getSiteById(site.id);
  }
  return { client, site };
}

function websiteDueView(client) {
  const offer = salesOffers.getOfferForClient(client.id);
  const tierId = websiteTierIdForClient(client, offer);
  const products = offer?.products || [];
  const dueOverride = offer?.dueDate || client.websiteDueOverride || '';
  const weeks = weeksForDeveloperBoard({ tierId, products, dueOverride });
  const start = projectStartFromQuote(client.details?.meetingQuote || {});
  const due = resolveWebsiteDue({
    contractSigned: client.progression?.contractSigned,
    contractSignedAt: client.contractSignedAt,
    dueOverride,
    weeks,
    ...start,
  });
  return {
    dueDate: normalizeDueDate(dueOverride),
    effectiveDate: dueDateDay(due.dueAt),
    override: Boolean(due.override),
    weeks,
    phrase: offerDeliveryPhraseNb({ tierId, products, dueDate: dueOverride, ...start }),
    contractSigned: Boolean(client.progression?.contractSigned),
    contractSignedAt: client.contractSignedAt || '',
    started: due.started,
    label: due.label,
  };
}

function websiteDueViewForTarget({ client = null, site = null } = {}) {
  if (client) {
    const merged = {
      ...client,
      websiteDueOverride: client.websiteDueOverride || site?.websiteDueOverride || '',
    };
    return websiteDueView(clientsWithWebsiteDue([merged])[0]);
  }
  const dueOverride = normalizeDueDate(site?.websiteDueOverride);
  const due = resolveWebsiteDue({ dueOverride });
  return {
    dueDate: dueOverride,
    effectiveDate: dueDateDay(due.dueAt),
    override: Boolean(due.override),
    weeks: 0,
    phrase: due.label,
    contractSigned: false,
    contractSignedAt: '',
    started: due.started,
    label: due.label,
  };
}

// One sales read per call: clientsById is the same read, for the board decoration.
function listDeveloperBoardParts() {
  const { clients, byId } = sales.getSalesClientsWithIndex();
  const salesClients = clientsWithWebsiteDue(clients);
  const sites = hub.getAllSites();
  return {
    developmentItems: buildDevelopmentItems(salesClients, sites),
    previewItems: buildPreviewItems(salesClients, sites),
    ssuItems: buildSsuBoardItems(salesClients, sites),
    clientsById: byId,
  };
}

function listDeveloperBoard() {
  const parts = listDeveloperBoardParts();
  return [...parts.developmentItems, ...parts.previewItems];
}

function developmentBoardPayload(extra = {}) {
  const { developmentItems, previewItems } = listDeveloperBoardParts();
  return {
    items: [...developmentItems, ...previewItems],
    developmentItems,
    deploymentItems: developmentItems,
    previewItems,
    ...extra,
  };
}

function resolveDevelopmentTarget(itemId) {
  const parsed = parseDevelopmentItemId(itemId);
  const salesClients = sales.getSalesClients();
  const sites = hub.getAllSites();
  if (parsed.kind === 'sales') {
    const client = sales.getSalesClientById(parsed.id);
    if (!client) return null;
    const site = sites.find((entry) => siteMatchesSalesClient(entry, client)) || null;
    return { client, site };
  }
  if (parsed.kind === 'site') {
    const site = sites.find((entry) => String(entry.id) === parsed.id) || null;
    if (!site) return null;
    return { client: findLinkedSalesClient(site, salesClients), site };
  }
  return null;
}

// The board GET only reads. The phase reconcile and the developer-owner writes it used to do on every call
// run from the delivery loop tick (lib/development-board.js runLegacyDevelopmentWrites).
function developmentBoardPartsFor(caller) {
  const parts = listDeveloperBoardParts();
  const visible = (rows) => (Array.isArray(rows) ? rows : []).filter((item) => developmentItemVisible(caller, item));
  const developmentItems = visible(parts.developmentItems);
  const previewItems = visible(parts.previewItems);
  const ssuItems = visible(parts.ssuItems);
  decorateBoardItems([...developmentItems, ...previewItems], { clientsById: parts.clientsById, dataDir: getPersistentDataDir() });
  return { developmentItems, previewItems, ssuItems };
}

function developmentBoardV2Enabled() {
  try {
    return getAutomationSettingsForBoard().development?.boardV2 === true;
  } catch {
    return false;
  }
}

app.get('/api/admin/development', developmentAuth, async (req, res) => {
  const caller = req.developmentUser || {};
  const developerOptions = await listDeveloperOwnerOptions(caller);
  const developers = caller.isAdmin ? developerOptions : [];
  const { developmentItems, previewItems, ssuItems } = developmentBoardPartsFor(caller);
  res.json({
    items: [...developmentItems, ...previewItems],
    developmentItems,
    deploymentItems: developmentItems,
    previewItems,
    ssuItems,
    productCounts: {
      asoldi: developmentItems.length + previewItems.length,
      ssu: ssuItems.length,
    },
    viewer: {
      isAdmin: Boolean(caller.isAdmin),
      accountKey: sanitizeText(caller.accountKey),
      username: sanitizeText(caller.username),
    },
    developers,
    settings: { devBoardV2: developmentBoardV2Enabled() },
  });
});

app.post('/api/admin/development/:id/assign', developmentAuth, async (req, res) => {
  if (!req.developmentUser?.isAdmin) {
    return res.status(403).json({ message: 'Only admin can assign a developer.' });
  }
  const target = resolveDevelopmentTarget(req.params.id);
  if (!target?.client) return res.status(404).json({ message: 'Development client not found.' });
  const nextOwnerId = await resolveAssignableDeveloperOwnerId(req.body?.developerOwnerId, req.developmentUser);
  if (!nextOwnerId) return res.status(400).json({ message: 'Choose a developer.' });
  const plan = planDeveloperReassign({
    client: target.client,
    nextOwnerId,
    now: new Date().toISOString(),
  });
  if (!plan.changed) {
    return res.json({
      ok: true,
      client: target.client,
      item: listDeveloperBoard().find((entry) => entry.salesClientId === target.client.id) || null,
    });
  }
  if (plan.developerHandoff?.status === 'waiting-upload') {
    deleteDevHandoff(target.client.id);
  }
  const updated = sales.updateSalesClient(target.client.id, {
    developerOwnerId: plan.developerOwnerId,
    developerHandoff: plan.developerHandoff || emptyDeveloperHandoff(),
  });
  if (!updated) return res.status(404).json({ message: 'Sales client not found.' });
  return res.json({
    ok: true,
    client: updated,
    item: listDeveloperBoard().find((entry) => entry.salesClientId === updated.id) || null,
  });
});

const devHandoffUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      try {
        cb(null, ensureDevHandoffDir());
      } catch (error) {
        cb(error);
      }
    },
    filename: (req, _file, cb) => {
      try {
        const target = resolveDevelopmentTarget(req.params.id);
        const salesId = sanitizeText(target?.client?.id);
        if (!salesId) {
          cb(new Error('Development client not found.'));
          return;
        }
        cb(null, `${salesId}.zip`);
      } catch (error) {
        cb(error);
      }
    },
  }),
  limits: { fileSize: 250 * 1024 * 1024 },
});

app.post('/api/admin/development/:id/handoff', developmentAuth, (req, res) => {
  devHandoffUpload.single('file')(req, res, (error) => {
    if (error) return res.status(400).json({ message: error.message || 'Upload failed.' });
    const target = resolveDevelopmentTarget(req.params.id);
    if (!assertDevelopmentVisible(req, res, target?.client)) return;
    if (!canUploadDeveloperHandoff(req.developmentUser, target.client)) {
      return res.status(403).json({ message: 'This project is not waiting for your computer.' });
    }
    if (!req.file) return res.status(400).json({ message: 'Upload the project zip.' });
    const handoff = {
      ...(target.client.developerHandoff || emptyDeveloperHandoff()),
      status: 'ready',
      uploadedAt: new Date().toISOString(),
      fileName: sanitizeText(req.file.filename),
    };
    const updated = sales.updateSalesClient(target.client.id, { developerHandoff: handoff });
    return res.json({ ok: true, client: updated });
  });
});

app.get('/api/admin/development/:id/handoff', developmentAuth, (req, res) => {
  const target = resolveDevelopmentTarget(req.params.id);
  if (!assertDevelopmentVisible(req, res, target?.client)) return;
  if (!canAcceptDeveloperHandoff(req.developmentUser, target.client)) {
    return res.status(403).json({ message: 'This project is not ready to accept.' });
  }
  const file = devHandoffZipPath(target.client.id);
  if (!existsSync(file)) return res.status(404).json({ message: 'Project file is missing.' });
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${sanitizeText(target.client.businessName) || 'project'}.zip"`);
  return res.sendFile(file);
});

app.post('/api/admin/development/:id/handoff/accepted', developmentAuth, (req, res) => {
  const target = resolveDevelopmentTarget(req.params.id);
  if (!assertDevelopmentVisible(req, res, target?.client)) return;
  if (!canAcceptDeveloperHandoff(req.developmentUser, target.client)) {
    return res.status(403).json({ message: 'This project is not ready to accept.' });
  }
  noteDeveloperHandoffAccepted(target.client);
  deleteDevHandoff(target.client.id);
  const updated = sales.updateSalesClient(target.client.id, { developerHandoff: emptyDeveloperHandoff() });
  return res.json({ ok: true, client: updated });
});

app.patch('/api/admin/development/:id/kundekort', developmentAuth, (req, res) => {
  const target = resolveDevelopmentTarget(req.params.id);
  if (!target?.client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!assertDevelopmentVisible(req, res, target.client)) return;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const current = target.client;
  const details = current.details && typeof current.details === 'object' ? current.details : {};
  const links = body.details && typeof body.details === 'object' ? body.details : body;
  const textField = (value, max) => sanitizeText(value).slice(0, max);
  const patch = {
    businessName: textField(body.businessName ?? current.businessName, 180),
    contactPerson: textField(body.contactPerson ?? current.contactPerson, 180),
    contactEmail: textField(body.contactEmail ?? current.contactEmail, 180),
    websiteEmail: textField(body.websiteEmail ?? current.websiteEmail, 180),
    contactPhone: textField(body.contactPhone ?? current.contactPhone, 80),
    industry: textField(body.industry ?? current.industry, 180),
    websiteDomain: textField(body.websiteDomain ?? current.websiteDomain, 180),
    orgNumber: textField(body.orgNumber ?? current.orgNumber, 32),
    meetingPlace: textField(body.meetingPlace ?? current.meetingPlace, 300),
    notes: textField(body.notes ?? current.notes, 8000),
    details: {
      instagramUrl: textField(links.instagramUrl ?? details.instagramUrl, 400),
      facebookUrl: textField(links.facebookUrl ?? details.facebookUrl, 400),
      proffUrl: textField(links.proffUrl ?? details.proffUrl, 400),
      googleBusinessProfile: textField(links.googleBusinessProfile ?? details.googleBusinessProfile, 400),
      otherLinks: textField(links.otherLinks ?? details.otherLinks, 4000),
      extraFacts: normalizeExtraFacts(links.extraFacts ?? details.extraFacts),
    },
  };
  if (!patch.businessName || !patch.contactPerson) {
    return res.status(400).json({ message: 'Bedrift og kontaktperson må stå.' });
  }
  if (body.clientBrief && typeof body.clientBrief === 'object') {
    const previous = current.clientBrief && typeof current.clientBrief === 'object' ? current.clientBrief : {};
    patch.clientBrief = {
      short: textField(body.clientBrief.short ?? previous.short, 400),
      full: textField(body.clientBrief.full ?? previous.full, 8000),
      generatedAt: sanitizeText(previous.generatedAt) || new Date().toISOString(),
      source: 'developer',
    };
  }
  const updated = sales.updateSalesClient(current.id, patch);
  if (!updated) return res.status(404).json({ message: 'Sales client not found.' });
  return res.json({
    ok: true,
    client: updated,
    item: listDeveloperBoard().find((entry) => entry.salesClientId === updated.id) || null,
  });
});

app.patch('/api/admin/development/:id', developmentAuth, (req, res) => {
  const key = sanitizeText(req.body?.key);
  const value = parseBoolean(req.body?.value, false);
  if (!DEVELOPMENT_KEYS.includes(key)) {
    return res.status(400).json({ message: 'Development step is required.' });
  }
  const target = resolveDevelopmentTarget(req.params.id);
  if (!target) return res.status(404).json({ message: 'Development client not found.' });
  if (!assertDevelopmentWork(req, res, target.client)) return;

  let client = target.client;
  let site = target.site;
  if (client) {
    const updated = sales.setSalesDevelopment(client.id, key, value);
    if (!updated) return res.status(404).json({ message: 'Sales client not found.' });
    client = updated;
  }

  const nextDevelopment = {
    ...(site?.development || {}),
    ...(client?.development || {}),
    [key]: value,
  };
  const nextPhase = nextDevelopment.nettsideFerdig ? 'client' : 'development';

  if (site?.id) {
    const patched = hub.updateSite(site.id, {
      development: nextDevelopment,
      deliveryPhase: nextPhase,
    });
    if (patched.ok) site = patched.site;
  } else if (nextPhase === 'client' && client) {
    site = hub.createSite({
      name: client.businessName || 'New client',
      domain: client.websiteDomain || '',
      site_key: client.hubSite?.siteKey || '',
      deliveryPhase: 'client',
      development: nextDevelopment,
    });
    sales.updateSalesClient(client.id, {
      hubSite: {
        siteKey: site.site_key,
        domain: site.domain,
        id: site.id,
        createdAt: site.createdAt,
      },
    });
    client = sales.getSalesClientById(client.id);
  }

  res.json(developmentBoardPayload({
    ok: true,
    item: listDeveloperBoard().find((entry) => (
      (client && entry.salesClientId === client.id) || (site && entry.siteId === site.id)
    )) || null,
    movedToClients: Boolean(nextDevelopment.nettsideFerdig),
  }));
});

app.patch('/api/admin/development/:id/goals', developmentAuth, (req, res) => {
  const key = sanitizeText(req.body?.key);
  const target = resolveDevelopmentTarget(req.params.id);
  if (!target?.client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!assertDevelopmentVisible(req, res, target.client)) return;
  if (!canToggleDeveloperGoals(req.developmentUser, target.client)) {
    return res.status(403).json({ message: 'This project is assigned to another developer.' });
  }
  const goalKeys = clientIsSalesWin(target.client) ? DEVELOPER_WIN_GOAL_KEYS : DEVELOPER_PREVIEW_GOAL_KEYS;
  const applied = applyDeveloperGoalToggle(target.client.developerGoals, key, goalKeys);
  if (applied.error) return res.status(400).json({ message: applied.error });
  const updated = sales.setSalesDeveloperGoals(target.client.id, applied.goals);
  if (!updated) return res.status(404).json({ message: 'Sales client not found.' });
  res.json(developmentBoardPayload({
    ok: true,
    client: updated,
    item: listDeveloperBoard().find((entry) => entry.salesClientId === updated.id) || null,
  }));
});

app.post('/api/admin/development/:id/bundle', developmentAuth, (req, res) => {
  const target = resolveDevelopmentTarget(req.params.id);
  if (!target?.client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!assertDevelopmentWork(req, res, target.client)) return;
  const clientBundleId = sanitizeText(req.body?.clientBundleId);
  if (!clientBundleId) return res.status(400).json({ message: 'clientBundleId is required.' });
  const updated = sales.setSalesMakerRun(target.client.id, { clientBundleId });
  if (!updated) return res.status(404).json({ message: 'Sales client not found.' });
  return res.json({ ok: true, client: updated });
});

app.post('/api/admin/development/:id/sync-maker-run', developmentAuth, (req, res) => {
  const target = resolveDevelopmentTarget(req.params.id);
  if (!target?.client) return res.status(404).json({ message: 'Sales client not found.' });
  if (!assertDevelopmentVisible(req, res, target.client)) return;
  const runId = sanitizeText(req.body?.runId);
  if (!runId) return res.status(400).json({ message: 'Run ID is required.' });
  const patch = makerProgressPatchFromHandoff(req.body?.handoff || {});
  const updated = sales.setSalesMakerRun(target.client.id, {
    ...(target.client.makerRun || {}),
    runId,
    ...patch,
    statusUpdatedAt: new Date().toISOString(),
  });
  if (!updated) return res.status(404).json({ message: 'Sales client not found.' });
  res.json({
    ok: true,
    client: updated,
  });
});

function makerUnreachableMessage(error, base) {
  const raw = String(error?.message || 'Failed reaching the Website Maker.');
  if (/ENOTFOUND|getaddrinfo|Could not resolve|EAI_AGAIN/i.test(raw) || /ENOTFOUND|getaddrinfo/i.test(String(error?.cause || ''))) {
    return `Website Maker host could not be resolved (${base}). Check the Website Maker URL.`;
  }
  if (/ECONNREFUSED|ETIMEDOUT|fetch failed/i.test(raw)) {
    return `Website Maker is unreachable at ${base} (${raw}). Confirm Maker is running at that URL.`;
  }
  return raw;
}

function developmentMakerUnreachableMessage(error, base = LOCAL_EDITOR_ORIGIN) {
  const raw = String(error?.message || 'Failed reaching the Website Maker.');
  if (/ECONNREFUSED|ETIMEDOUT|fetch failed|ENOTFOUND|getaddrinfo/i.test(raw) || /ENOTFOUND|getaddrinfo/i.test(String(error?.cause || ''))) {
    return `Website Maker is unreachable at ${base}. Start Docker Maker on port 3000.`;
  }
  return raw;
}

function resolveDevelopmentMakerBase() {
  return LOCAL_EDITOR_ORIGIN;
}

function developmentMakerPublicHostBlocked(req, res, extra = {}) {
  if (!(isPrivateMakerUrl(LOCAL_EDITOR_ORIGIN) && requestIsPublicInternetHost(req))) return false;
  res.status(502).json({
    message: `Website Maker is unreachable at ${LOCAL_EDITOR_ORIGIN} from this host. Use local /developer and start Docker Maker on port 3000.`,
    ...extra,
  });
  return true;
}

async function fetchMakerJson(base, pathname, { method = 'GET', body } = {}) {
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers: {
      ...getWebsiteMakerAuthHeaders(),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const payloadBuffer = Buffer.from(await response.arrayBuffer());
  let data = {};
  try {
    data = JSON.parse(payloadBuffer.toString('utf8'));
  } catch {
    data = {};
  }
  if (!response.ok) {
    throw makeHttpError(
      response.status === 401 || response.status === 404 ? response.status : 502,
      parseMakerErrorMessage(payloadBuffer, data.error || data.message || `Website Maker error (${response.status}).`)
    );
  }
  return data;
}

function resolveMakerDevRoot() {
  const candidates = [
    sanitizeText(process.env.WEBSITE_MAKER_DEV_ROOT),
    path.resolve(dirname(fileURLToPath(import.meta.url)), '..', 'website-maker'),
    path.resolve(process.cwd(), '..', 'website-maker'),
    path.resolve(process.cwd(), 'website-maker'),
  ].filter(Boolean);
  for (const root of candidates) {
    if (
      existsSync(path.join(root, 'docker-compose.yml')) &&
      existsSync(path.join(root, 'docker-compose.dev.yml'))
    ) {
      return root;
    }
  }
  return '';
}

const MAKER_DEV_ROOT = resolveMakerDevRoot();
let makerEnsureJob = null;

async function localMakerAnswers() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const response = await fetch('http://127.0.0.1:3000/api/health', { signal: controller.signal });
    if (!response.ok) return false;
    const data = await response.json().catch(() => ({}));
    return data?.ok === true || response.status < 500;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function startLocalMakerDocker() {
  if (!MAKER_DEV_ROOT) {
    return Promise.reject(new Error(
      'Denne Asoldi-prosessen kan ikke starte Docker Maker (website-maker-mappen finnes ikke her). På utvikler-PC-en: make dev-up i website-maker, og åpne http://127.0.0.1:3000 — ikke localhost:3000.'
    ));
  }
  const composeFile = path.join(MAKER_DEV_ROOT, 'docker-compose.yml');
  const devFile = path.join(MAKER_DEV_ROOT, 'docker-compose.dev.yml');
  if (!existsSync(composeFile) || !existsSync(devFile)) {
    return Promise.reject(new Error(
      'Denne Asoldi-prosessen kan ikke starte Docker Maker (website-maker-mappen finnes ikke her). På utvikler-PC-en: make dev-up i website-maker, og åpne http://127.0.0.1:3000 — ikke localhost:3000.'
    ));
  }
  return new Promise((resolve, reject) => {
    const child = spawn('docker', [
      'compose',
      '-f', 'docker-compose.yml',
      '-f', 'docker-compose.dev.yml',
      'up',
      '-d',
    ], {
      cwd: MAKER_DEV_ROOT,
      windowsHide: true,
    });
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk || '');
      if (stderr.length > 2000) stderr = stderr.slice(-2000);
    });
    child.on('error', (error) => reject(error));
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `docker compose avsluttet med kode ${code}.`));
    });
  });
}

async function ensureLocalMakerProcess() {
  if (await localMakerAnswers()) return { ok: true, alreadyRunning: true };
  if (!makerEnsureJob) {
    makerEnsureJob = (async () => {
      await startLocalMakerDocker();
      const deadline = Date.now() + 90000;
      while (Date.now() < deadline) {
        if (await localMakerAnswers()) return { ok: true, started: true };
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
      throw new Error('Website Creator startet, men svarer ikke på port 3000 ennå.');
    })().finally(() => {
      makerEnsureJob = null;
    });
  }
  return makerEnsureJob;
}

app.post('/api/admin/development/maker/ensure', developmentAuth, async (req, res) => {
  try {
    const result = await ensureLocalMakerProcess();
    res.json(result);
  } catch (error) {
    res.status(502).json({
      ok: false,
      message: sanitizeText(error?.message) || 'Website Creator kunne ikke startes.',
    });
  }
});

app.get('/api/admin/development/maker-queue', developmentAuth, async (req, res) => {
  const base = resolveDevelopmentMakerBase();
  if (developmentMakerPublicHostBlocked(req, res)) return;
  try {
    const data = await fetchMakerJson(base, '/api/pipeline-queue');
    return res.json(data);
  } catch (error) {
    return res.status(httpStatusFromError(error, 502)).json({
      message: error.status ? error.message : developmentMakerUnreachableMessage(error, base),
    });
  }
});

app.post('/api/admin/development/maker-queue', developmentAuth, async (req, res) => {
  const base = resolveDevelopmentMakerBase();
  const untilTarget = sanitizeText(req.body?.untilTarget);
  const target = sanitizeText(req.body?.target || untilTarget);
  const queueOrder = { step2SubstepOrder: step2SubstepOrderForQueueRequest(req.body || {}, (id) => sales.getSalesClientById(id)) };
  if (!isAcceptedQueueTarget(target, queueOrder) && !isAcceptedQueueTarget(untilTarget, queueOrder)) {
    return res.status(400).json({ message: 'Unknown pipeline queue target.' });
  }
  const salesClientIds = Array.isArray(req.body?.salesClientIds) ? req.body.salesClientIds : [];
  const runIds = Array.isArray(req.body?.runIds) ? req.body.runIds : [];
  const { linked, failures } = resolveMakerQueueRunRequests({
    getClientById: (id) => sales.getSalesClientById(id),
    salesClientIds,
    runIds,
  });
  if (!linked.length) {
    return res.status(400).json({
      message: failures[0]?.error || 'No Website Maker run is linked.',
      failures,
    });
  }
  const blocked = linked.some((entry) => {
    const client = entry.salesClientId ? sales.getSalesClientById(entry.salesClientId) : salesClientForMakerRun(entry.runId);
    return !canWorkDevelopmentClient(req.developmentUser, client || {});
  });
  if (blocked) {
    return res.status(403).json({ message: 'This project is assigned to another developer.', failures });
  }
  if (developmentMakerPublicHostBlocked(req, res, { failures })) return;
  try {
    const data = await fetchMakerJson(base, '/api/pipeline-queue', {
      method: 'POST',
      body: {
        ...(untilTarget ? { untilTarget } : { target }),
        runIds: linked.map((entry) => entry.runId),
        salesClientIds: linked.map((entry) => entry.salesClientId),
      },
    });
    return res.json({ ok: true, ...data, failures });
  } catch (error) {
    return res.status(httpStatusFromError(error, 502)).json({
      message: error.status ? error.message : developmentMakerUnreachableMessage(error, base),
      failures,
    });
  }
});

app.delete('/api/admin/development/maker-queue', developmentAuth, async (req, res) => {
  const base = resolveDevelopmentMakerBase();
  const itemId = sanitizeText(req.query?.itemId || req.body?.itemId);
  if (!itemId) return res.status(400).json({ message: 'itemId is required.' });
  if (developmentMakerPublicHostBlocked(req, res)) return;
  try {
    const data = await fetchMakerJson(base, `/api/pipeline-queue?itemId=${encodeURIComponent(itemId)}`, {
      method: 'DELETE',
    });
    return res.json(data);
  } catch (error) {
    return res.status(httpStatusFromError(error, 502)).json({
      message: error.status ? error.message : developmentMakerUnreachableMessage(error, base),
    });
  }
});

app.get('/api/admin/development/maker-run/:runId', developmentAuth, async (req, res) => {
  const base = resolveDevelopmentMakerBase();
  const runId = sanitizeText(req.params.runId);
  if (!runId) return res.status(400).json({ message: 'Run ID is required.' });
  if (developmentMakerPublicHostBlocked(req, res)) return;
  try {
    const run = await fetchMakerRunRecord({ websiteMakerBaseUrl: base, runId });
    return res.json({ run, ...summarizeMakerRunForQueue({ ...run, id: runId }) });
  } catch (error) {
    return res.status(httpStatusFromError(error, 502)).json({
      message: error.status ? error.message : developmentMakerUnreachableMessage(error, base),
    });
  }
});

app.post('/api/admin/development/maker-run/:runId/domain', developmentAuth, async (req, res) => {
  const base = resolveDevelopmentMakerBase();
  const runId = sanitizeText(req.params.runId);
  const websiteDomain = sanitizeText(req.body?.websiteDomain);
  const salesClientId = sanitizeText(req.body?.salesClientId);
  if (!runId) return res.status(400).json({ message: 'Run ID is required.' });
  const makerSaved = parseBoolean(req.body?.makerSaved, false);
  const domainClient = salesClientId
    ? sales.getSalesClientById(salesClientId)
    : salesClientForMakerRun(runId);
  if (!assertDevelopmentWork(req, res, domainClient)) return;
  if (!makerSaved && developmentMakerPublicHostBlocked(req, res)) return;
  try {
    let run = null;
    if (!makerSaved) {
      await fetchMakerJson(base, `/api/runs/${encodeURIComponent(runId)}/save-intake`, {
        method: 'POST',
        body: { answers: { websiteDomain } },
      });
      run = await fetchMakerRunRecord({ websiteMakerBaseUrl: base, runId });
    }
    const runHandoff = run?.salesHandoff && typeof run.salesHandoff === 'object' ? run.salesHandoff : {};
    const summary = summarizeMakerRunForQueue(
      run
        ? { ...run, id: runId }
        : { id: runId, answers: { websiteDomain }, metadata: { productionDomain: websiteDomain } }
    );
    if (!run) {
      run = { id: runId, answers: { websiteDomain }, metadata: { productionDomain: websiteDomain } };
    }
    let client = salesClientId ? sales.getSalesClientById(salesClientId) : null;
    if (!client) {
      client = sales.getSalesClients().find((entry) => sanitizeText(entry?.makerRun?.runId) === runId) || null;
    }
    if (client) {
      client = sales.setSalesMakerRun(client.id, {
        ...(client.makerRun || {}),
        runId,
        ...makerProgressPatchFromHandoff({
          ...runHandoff,
          productionDomain: summary.websiteDomain,
          websiteDomain: summary.websiteDomain,
        }),
      });
    }
    return res.json({ ok: true, run, client, ...summary });
  } catch (error) {
    return res.status(httpStatusFromError(error, 502)).json({
      message: error.status ? error.message : developmentMakerUnreachableMessage(error, base),
    });
  }
});

app.all('/api/admin/development/maker-language/:runId', developmentAuth, async (req, res) => {
  const method = String(req.method || 'GET').toUpperCase();
  if (!['GET', 'POST', 'DELETE'].includes(method)) {
    return res.status(405).json({ message: 'Method not allowed.' });
  }
  const base = resolveDevelopmentMakerBase();
  const runId = sanitizeText(req.params.runId);
  if (!runId) return res.status(400).json({ message: 'Run ID is required.' });
  const languageClient = salesClientForMakerRun(runId);
  if (method === 'GET') {
    if (!assertDevelopmentVisible(req, res, languageClient)) return;
  } else if (!assertDevelopmentWork(req, res, languageClient)) return;
  if (developmentMakerPublicHostBlocked(req, res)) return;
  try {
    const data = await fetchMakerJson(base, `/api/runs/${encodeURIComponent(runId)}/language`, {
      method,
      ...(method === 'GET' ? {} : { body: req.body && typeof req.body === 'object' ? req.body : {} }),
    });
    return res.json(data);
  } catch (error) {
    return res.status(httpStatusFromError(error, 502)).json({
      message: error.status ? error.message : developmentMakerUnreachableMessage(error, base),
    });
  }
});

app.get('/api/admin/development/:id/workshop-needs', developmentAuth, async (req, res) => {
  const target = resolveDevelopmentTarget(req.params.id);
  if (!target?.client) return res.status(404).json({ message: 'Development client not found.' });
  if (!assertDevelopmentVisible(req, res, target.client)) return;
  const base = resolveDevelopmentMakerBase();
  try {
    const document = await loadWorkshopNeedsDocument(target.client, {
      fetchMakerRun: async (runId) => {
        if (!base) return { failed: true };
        if (isPrivateMakerUrl(base) && requestIsPublicInternetHost(req)) return { failed: true };
        try {
          const run = await fetchMakerRunRecord({ websiteMakerBaseUrl: base, runId });
          return { run };
        } catch {
          return { failed: true };
        }
      },
      listMail: async () => ({ skipped: true, reason: 'developer-read', messages: [] }),
    });
    return res.json(document);
  } catch (error) {
    return res.status(error.status || 500).json({ message: error.message || 'Failed to load workshop needs.' });
  }
});

app.get('/api/admin/development/:id/recording', developmentAuth, async (req, res) => {
  const target = resolveDevelopmentTarget(req.params.id);
  if (!target?.client) return res.status(404).json({ message: 'Development client not found.' });
  if (!assertDevelopmentVisible(req, res, target.client)) return;
  return streamClientRecording(req, res, target.client);
});

app.post('/api/admin/development/:id/booker-preview', developmentAuth, (req, res) => {
  const target = resolveDevelopmentTarget(req.params.id);
  if (!target?.client) return res.status(404).json({ message: 'Development client not found.' });
  if (!assertDevelopmentWork(req, res, target.client)) return;
  const recordingUrl = sanitizeText(target.client.myphoner?.latestRecordingUrl);
  if (!recordingUrl) return res.status(409).json({ message: 'Ingen booker-opptak.' });
  const force = Boolean(req.body?.force);
  const queued = force || shouldEnqueueBookerPreview(target.client, target.client.myphoner?.latestCallId);
  if (queued) scheduleBookerPreview(target.client, { force });
  return res.json({
    ok: true,
    businessName: sanitizeText(target.client.businessName),
    queued,
    status: sanitizeText(target.client.previewDocument?.status) || (queued ? 'queued' : ''),
  });
});

app.patch('/api/admin/development/:id/project-todos', developmentAuth, (req, res) => {
  const target = resolveDevelopmentTarget(req.params.id);
  if (!target?.client) return res.status(404).json({ message: 'Development client not found.' });
  if (!assertDevelopmentWork(req, res, target.client)) return;
  const incoming = req.body && typeof req.body === 'object' ? req.body : {};
  const todoId = sanitizeText(incoming.todoId);
  if (!todoId) return res.status(400).json({ message: 'Mangler oppgave.' });
  const updated = sales.setSalesProjectTodoDone(target.client.id, todoId, Boolean(incoming.done));
  if (!updated) return res.status(404).json({ message: 'Sales client not found.' });
  return res.json({ ok: true, client: updated, projectDocument: updated.workshop?.projectDocument || null });
});

app.patch('/api/admin/development/:id/developer-qa', developmentAuth, (req, res) => {
  const target = resolveDevelopmentTarget(req.params.id);
  if (!target?.client) return res.status(404).json({ message: 'Development client not found.' });
  if (!assertDevelopmentWork(req, res, target.client)) return;
  const current = normalizeDeveloperQa(target.client.developerQa);
  const incoming = req.body && typeof req.body === 'object' ? req.body : {};
  const next = normalizeDeveloperQa({
    textOk: Object.prototype.hasOwnProperty.call(incoming, 'textOk') ? incoming.textOk : current.textOk,
    mediaOk: Object.prototype.hasOwnProperty.call(incoming, 'mediaOk') ? incoming.mediaOk : current.mediaOk,
    responsiveOk: Object.prototype.hasOwnProperty.call(incoming, 'responsiveOk') ? incoming.responsiveOk : current.responsiveOk,
  });
  const updated = sales.setSalesDeveloperQa(target.client.id, next);
  if (!updated) return res.status(404).json({ message: 'Sales client not found.' });
  return res.json({ ok: true, client: updated, developerQa: updated.developerQa });
});

app.get('/api/admin/development/:id/media', developmentAuth, async (req, res) => {
  const target = resolveDevelopmentTarget(req.params.id);
  if (!target?.client) return res.status(404).json({ message: 'Development client not found.' });
  if (!assertDevelopmentVisible(req, res, target.client)) return;
  const fromClient = listClientUploadFiles(target.client.portalUserId).map((file) => ({
    ...file,
    source: 'client',
    url: `/api/admin/development/${encodeURIComponent(req.params.id)}/media/client/${encodeURIComponent(file.fileName)}`,
  }));
  const runId = sanitizeText(target.client.makerRun?.runId);
  const base = resolveDevelopmentMakerBase();
  let fromMaker = [];
  let makerError = '';
  if (!runId) {
    makerError = 'No Website Maker run is linked.';
  } else if (!base) {
    makerError = 'Website Maker URL is invalid. Use a valid host or URL (for example https://example.com).';
  } else if (isPrivateMakerUrl(base) && requestIsPublicInternetHost(req)) {
    makerError = `Website Maker is unreachable at ${base} from this host. Use local /developer and start Docker Maker on port 3000.`;
  } else {
    try {
      const run = await fetchMakerRunRecord({ websiteMakerBaseUrl: base, runId });
      const runFiles = flattenMakerUploadsForLibrary(run?.uploads, 'run').map((file) => ({
        ...file,
        url: `/api/admin/development/${encodeURIComponent(req.params.id)}/media/maker?source=run&field=${encodeURIComponent(file.field)}&index=${file.index}&websiteMakerBaseUrl=${encodeURIComponent(base)}`,
      }));
      const bundleId = sanitizeText(run?.metadata?.clientBundleId);
      let bundleFiles = [];
      if (bundleId) {
        const bundle = await fetchMakerJson(base, `/api/client-bundles/${encodeURIComponent(bundleId)}/uploads`);
        bundleFiles = flattenMakerUploadsForLibrary(bundle?.uploads, 'bundle', { bundleId }).map((file) => ({
          ...file,
          url: `/api/admin/development/${encodeURIComponent(req.params.id)}/media/maker?source=bundle&bundleId=${encodeURIComponent(bundleId)}&field=${encodeURIComponent(file.field)}&index=${file.index}&websiteMakerBaseUrl=${encodeURIComponent(base)}`,
        }));
      }
      fromMaker = [...runFiles, ...bundleFiles];
    } catch (error) {
      makerError = error.status ? error.message : makerUnreachableMessage(error, base);
      fromMaker = [];
    }
  }
  return res.json({ fromClient, fromMaker, makerError });
});

app.delete('/api/admin/development/:id/media/client/:fileName', developmentAuth, (req, res) => {
  const target = resolveDevelopmentTarget(req.params.id);
  if (!target?.client) return res.status(404).json({ message: 'Development client not found.' });
  if (!assertDevelopmentWork(req, res, target.client)) return;
  const portalUserId = sanitizeText(target.client.portalUserId);
  const fileName = decodeURIComponent(req.params.fileName || '');
  if (!portalUserId || !deleteClientUploadFile(portalUserId, fileName)) {
    return res.status(404).json({ message: 'Fant ikke filen.' });
  }
  const profile = clientPortal.getClientProfileByUserId(portalUserId);
  const bank = profile?.clientDataBank;
  if (bank && typeof bank === 'object') {
    clientPortal.upsertClientProfile(portalUserId, {
      clientDataBank: stripClientUploadFromBank(bank, fileName),
    }, { syncPortalState: false });
  }
  return res.json({ ok: true });
});

app.delete('/api/admin/development/:id/media/maker', developmentAuth, async (req, res) => {
  const target = resolveDevelopmentTarget(req.params.id);
  if (!target?.client) return res.status(404).json({ message: 'Development client not found.' });
  if (!assertDevelopmentWork(req, res, target.client)) return;
  const base = resolveDevelopmentMakerBase();
  const source = sanitizeText(req.body?.source) === 'bundle' ? 'bundle' : 'run';
  const field = sanitizeText(req.body?.field);
  const index = Number(req.body?.index);
  const runId = sanitizeText(target.client.makerRun?.runId);
  const bundleId = sanitizeText(req.body?.bundleId);
  if (!base) {
    return res.status(400).json({ message: 'Website Maker URL is invalid. Use a valid host or URL (for example https://example.com).' });
  }
  if (!field || !Number.isInteger(index) || index < 0) {
    return res.status(400).json({ message: 'field and index are required.' });
  }
  if (source === 'bundle' && !bundleId) {
    return res.status(400).json({ message: 'bundleId is required.' });
  }
  if (source === 'run' && !runId) {
    return res.status(400).json({ message: 'No Website Maker run is linked.' });
  }
  if (isPrivateMakerUrl(base) && requestIsPublicInternetHost(req)) {
    return res.status(502).json({
      message: `Website Maker is unreachable at ${base} from this host. Use local /developer and start Docker Maker on port 3000.`,
    });
  }
  const pathname = source === 'bundle'
    ? `/api/client-bundles/${encodeURIComponent(bundleId)}/uploads`
    : `/api/runs/${encodeURIComponent(runId)}/uploads`;
  try {
    const data = await fetchMakerJson(base, pathname, { method: 'DELETE', body: { field, index } });
    return res.json({ ok: true, uploads: data.uploads || {} });
  } catch (error) {
    return res.status(httpStatusFromError(error, 502)).json({
      message: error.status ? error.message : makerUnreachableMessage(error, base),
    });
  }
});

app.get('/api/admin/development/:id/media/client/:fileName', developmentAuth, (req, res) => {
  const target = resolveDevelopmentTarget(req.params.id);
  if (!target?.client) return res.status(404).json({ message: 'Development client not found.' });
  if (!assertDevelopmentVisible(req, res, target.client)) return;
  const portalUserId = sanitizeText(target.client.portalUserId);
  if (!portalUserId) return res.status(404).json({ message: 'Fant ikke filen.' });
  const stored = readClientMedia(portalUserId, decodeURIComponent(req.params.fileName || ''));
  if (!stored) return res.status(404).json({ message: 'Fant ikke filen.' });
  const mime = clientUploadMime(stored.fileName);
  res.setHeader('Content-Type', mime);
  res.setHeader(
    'Content-Disposition',
    `${String(mime).startsWith('image/') ? 'inline' : 'attachment'}; filename="${String(stored.fileName || 'fil').replace(/"/g, '')}"`
  );
  res.setHeader('Cache-Control', 'private, max-age=3600');
  return res.send(stored.buffer);
});

app.get('/api/admin/development/:id/media/maker', developmentAuth, async (req, res) => {
  const target = resolveDevelopmentTarget(req.params.id);
  if (!target?.client) return res.status(404).json({ message: 'Development client not found.' });
  if (!assertDevelopmentVisible(req, res, target.client)) return;
  const base = resolveDevelopmentMakerBase();
  const source = sanitizeText(req.query?.source) === 'bundle' ? 'bundle' : 'run';
  const field = sanitizeText(req.query?.field);
  const index = Number(req.query?.index);
  const runId = sanitizeText(target.client.makerRun?.runId);
  const bundleId = sanitizeText(req.query?.bundleId);
  if (!base) {
    return res.status(400).json({ message: 'Website Maker URL is invalid. Use a valid host or URL (for example https://example.com).' });
  }
  if (!field || !Number.isInteger(index) || index < 0) {
    return res.status(400).json({ message: 'field and index are required.' });
  }
  if (isPrivateMakerUrl(base) && requestIsPublicInternetHost(req)) {
    return res.status(502).json({
      message: `Website Maker is unreachable at ${base} from this host. Use local /developer and start Docker Maker on port 3000.`,
    });
  }
  const pathname = source === 'bundle'
    ? `/preview/client-bundles/${encodeURIComponent(bundleId)}/upload?field=${encodeURIComponent(field)}&index=${index}`
    : `/preview/${encodeURIComponent(runId)}/upload?field=${encodeURIComponent(field)}&index=${index}`;
  try {
    const response = await fetch(`${base}${pathname}`, {
      method: 'GET',
      headers: getWebsiteMakerAuthHeaders(),
    });
    if (!response.ok) {
      return res.status(response.status === 404 ? 404 : 502).json({
        message: makerUnreachableMessage({ message: `Website Maker media failed (${response.status})` }, base),
      });
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    const contentType = response.headers.get('content-type') || 'application/octet-stream';
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    return res.send(buffer);
  } catch (error) {
    return res.status(httpStatusFromError(error, 502)).json({
      message: error.status ? error.message : makerUnreachableMessage(error, base),
    });
  }
});

const devRequestUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 32 * 1024 * 1024, files: 20 },
});

app.get('/api/admin/dev-requests', developmentAuth, (req, res) => {
  try {
    const unreadKey = req.developmentUser?.role === 'developer' ? 'unreadForDeveloper' : 'unreadForAdmin';
    return res.json({ threads: adminDevRequests.listThreads({ unreadKey }) });
  } catch (error) {
    return res.status(httpStatusFromError(error, 400)).json({ message: error.message || 'Kunne ikke laste forespørsler.' });
  }
});

app.get('/api/admin/dev-requests/:salesClientId/files/:fileId', developmentAuth, (req, res) => {
  try {
    const stored = adminDevRequests.readStagingFile(req.params.salesClientId, req.params.fileId);
    const mime = stored.file.mime || 'application/octet-stream';
    const inline = String(mime).startsWith('image/');
    res.setHeader('Content-Type', mime);
    res.setHeader(
      'Content-Disposition',
      `${inline ? 'inline' : 'attachment'}; filename="${String(stored.file.originalName || 'fil').replace(/"/g, '')}"`
    );
    return res.send(stored.buffer);
  } catch (error) {
    return res.status(httpStatusFromError(error, 404)).json({ message: error.message || 'Fant ikke filen.' });
  }
});

app.post('/api/admin/dev-requests/:salesClientId/messages', developmentAuth, (req, res) => {
  devRequestUpload.array('files', 20)(req, res, async (error) => {
    if (error) {
      return res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({
        message: error.code === 'LIMIT_FILE_SIZE'
          ? 'Filen er for stor (maks 32 MB).'
          : (error.message || 'Opplasting feilet.'),
      });
    }
    try {
      const result = adminDevRequests.addMessage({
        salesClientId: req.params.salesClientId,
        authorRole: req.developmentUser?.role === 'admin' ? 'admin' : 'developer',
        authorLabel: await developmentAuthorLabel(req),
        text: req.body?.text,
        files: (Array.isArray(req.files) ? req.files : []).map((file) => ({
          originalName: file.originalname,
          mime: file.mimetype,
          buffer: file.buffer,
        })),
      });
      return res.json(result);
    } catch (err) {
      return res.status(httpStatusFromError(err, 400)).json({ message: err.message || 'Kunne ikke sende meldingen.' });
    }
  });
});

app.post('/api/admin/dev-requests/:salesClientId/files/:fileId/commit', developmentAuth, async (req, res) => {
  try {
    const result = await adminDevRequests.commitFile({
      salesClientId: req.params.salesClientId,
      fileId: req.params.fileId,
      destination: req.body?.destination,
      websiteMakerBaseUrl: req.body?.websiteMakerBaseUrl,
      publicHost: requestIsPublicInternetHost(req),
    });
    return res.json(result);
  } catch (error) {
    return res.status(httpStatusFromError(error, 400)).json({ message: error.message || 'Kunne ikke legge inn filen.' });
  }
});

app.post('/api/admin/dev-requests/:salesClientId/files/:fileId/commit-complete', developmentAuth, (req, res) => {
  try {
    const result = adminDevRequests.completeCommit({
      salesClientId: req.params.salesClientId,
      fileId: req.params.fileId,
      destination: req.body?.destination,
      field: req.body?.field,
      url: req.body?.url,
    });
    return res.json(result);
  } catch (error) {
    return res.status(httpStatusFromError(error, 400)).json({ message: error.message || 'Kunne ikke bekrefte innlegging.' });
  }
});

app.get('/api/admin/dev-requests/:salesClientId', developmentAuth, (req, res) => {
  try {
    const thread = adminDevRequests.getThread(req.params.salesClientId, {
      readerRole: req.developmentUser?.role === 'admin' ? 'admin' : 'developer',
    });
    return res.json(thread);
  } catch (error) {
    return res.status(httpStatusFromError(error, 404)).json({ message: error.message || 'Kunne ikke laste tråden.' });
  }
});

// --- Sales: website offers (tier recommendation + nettsidekode) given to clients.
app.post('/api/admin/sales/offers', salesAuth, async (req, res) => {
  const body = req.body || {};
  const plan = findWebsitePlan(body.planId);
  if (!plan) return res.status(400).json({ message: 'Velg en gyldig nettsideplan (Tier 1, 2 eller 3).' });

  let previewUrl = sanitizeText(body.previewUrl);
  let businessName = sanitizeText(body.businessName);
  const salesClientId = sanitizeText(body.salesClientId);
  let resolvedTargetUserId = sanitizeText(body.targetUserId);
  let resolvedTargetEmail = sanitizeText(body.targetEmail).toLowerCase();
  if (salesClientId) {
    let salesClient = sales.getSalesClientById(salesClientId);
    if (salesClient && !canAccessSalesClient(req, salesClient)) {
      return res.status(403).json({ message: 'Not your sales client.' });
    }
    if (salesClient) {
      if (!businessName) businessName = sanitizeText(salesClient.businessName);
      const existingImportedPreviewUrl = resolveSalesClientPreviewUrl(salesClient.id);
      const linkedRunId = sanitizeText(body.runId || salesClient.makerRun?.runId);
      const shouldTryRefreshFromMaker = !previewUrl && Boolean(linkedRunId);
      if (shouldTryRefreshFromMaker) {
        try {
          const syncResult = await syncSalesClientFromMakerRun({
            client: salesClient,
            runId: linkedRunId,
            websiteMakerBaseUrl: body.websiteMakerBaseUrl,
            siteFolder: body.siteFolder || salesClient.businessName || 'site',
            step: body.step || 'latest',
            baseUrl: body.baseUrl,
            publicHost: requestIsPublicInternetHost(req),
          });
          if (syncResult?.browserExportHandoff) {
            if (!existingImportedPreviewUrl) {
              return res.status(400).json({
                message:
                  'Ingen offentlig forhåndsvisning funnet ennå. Åpne Website Maker-kjøringen og klikk Update public website now.',
              });
            }
            previewUrl = existingImportedPreviewUrl;
          } else {
            await maybePushImportedPreviewToProduction(syncResult);
            salesClient = sales.getSalesClientById(salesClient.id) || syncResult.client;
            previewUrl =
              sanitizeText(syncResult.publicUrl) ||
              resolveSalesClientPreviewUrl(salesClient.id) ||
              sanitizeText(salesClient.websiteImport?.publicUrl);
            try {
              const published = await publishPreviewBundleToProd(salesClient);
              salesClient = published?.client || salesClient;
              previewUrl = published?.publicPreviewUrl || previewUrl;
            } catch {
              // Keep the synced snapshot even if asoldi.com publish fails; URL rewrite still happens below.
            }
          }
        } catch (error) {
          if (!existingImportedPreviewUrl) {
            return res.status(httpStatusFromError(error, 400)).json({
              message:
                error.message ||
                'Kunne ikke synkronisere nettside-forhåndsvisning fra Website Maker.',
            });
          }
          previewUrl = existingImportedPreviewUrl;
        }
      }
      if (!previewUrl) {
        previewUrl = existingImportedPreviewUrl;
      }
      if (!previewUrl) {
        return res.status(400).json({
          message:
            'Ingen offentlig forhåndsvisning funnet ennå. Åpne Website Maker-kjøringen og klikk Update public website now.',
        });
      }
      previewUrl = getPublicSalesPreviewUrl(salesClient) || toPublicSalesPreviewUrl(previewUrl, salesClient.id);

      // If sales doesn't explicitly pick a client user, default to the sales
      // contact email so the offer appears automatically when that account logs in.
      if (!resolvedTargetUserId && !resolvedTargetEmail) {
        resolvedTargetEmail = sanitizeText(salesClient.contactEmail).toLowerCase();
      }
    }
  }

  if (!resolvedTargetUserId && resolvedTargetEmail) {
    const allUsers = await store.getAllUsers();
    const matchedClientUser = allUsers.find(
      (entry) =>
        entry.role === 'client' &&
        sanitizeText(entry.username).toLowerCase() === resolvedTargetEmail
    );
    if (matchedClientUser) {
      resolvedTargetUserId = sanitizeText(matchedClientUser.id);
    }
  }

  const salesClientForOffer = salesClientId ? sales.getSalesClientById(salesClientId) : null;
  const offer = offers.createOffer({
    ownerId: req.salesUser.accountKey,
    salesClientId,
    planId: plan.id,
    planName: plan.name,
    price: plan.price,
    note: sanitizeText(body.note),
    businessName,
    previewUrl,
    targetUserId: resolvedTargetUserId,
    targetEmail: resolvedTargetEmail,
    businessId: sanitizeText(salesClientForOffer?.portalBusinessId || body.businessId),
  });
  res.status(201).json({ offer });
});

app.delete('/api/admin/sales/offers/:id', salesAuth, (req, res) => {
  const offer = offers.getOfferById(req.params.id);
  if (!offer) return res.status(404).json({ message: 'Offer not found.' });
  if (!req.salesUser.isAdmin && offer.ownerId !== req.salesUser.accountKey) {
    return res.status(403).json({ message: 'Not your offer.' });
  }
  const ok = offers.deleteOffer(offer.id);
  if (!ok) return res.status(404).json({ message: 'Offer not found.' });
  res.json({ ok: true });
});

registerOwnerRoutingRoutes(app, { adminAuth, getSiteById: hub.getSiteById, getSalesClients: sales.getSalesClients });

app.options('/api/client-forms/:siteKey', (req, res) => {
  clientForms.setClientFormCors(req, res);
  return res.status(204).end();
});

app.post(
  '/api/client-forms/:siteKey',
  express.urlencoded({ extended: true }),
  async (req, res) => {
    clientForms.setClientFormCors(req, res);
    const siteKey = sanitizeText(req.params.siteKey);
    const site = hub.getSiteByKey(siteKey);
    if (!site) {
      return res.status(404).json({ ok: false, message: 'Unknown site.' });
    }
    try {
      clientForms.assertClientFormAllowed(req, { siteId: site.id, credentialValid: siteCredentialState(req, site) === 'valid' });
    } catch (error) {
      if (error.retryAfterSec) res.set('Retry-After', String(error.retryAfterSec));
      return res.status(error.status || 429).json({ ok: false, message: error.message });
    }
    if (clientForms.looksLikeBot(req.body || {})) {
      return res.json({ ok: true });
    }
    if (!emailLib.canSendEmail()) {
      return res.status(503).json({ ok: false, message: 'Email is not configured.' });
    }
    const fields = clientForms.extractFormFields(req.body || {});
    if (!Object.keys(fields).length) {
      return res.status(400).json({ ok: false, message: 'The form was empty.' });
    }
    try {
      clientForms.assertClientFormSize(fields);
    } catch (error) {
      return res.status(error.status || 413).json({ ok: false, message: error.message });
    }
    const pageUrl = sanitizeText(req.get('referer'));
    const routing = resolveFormRouting(site, { getSalesClients: sales.getSalesClients });
    try {
      await emailLib.sendEmail(clientForms.buildClientFormMail({ site, fields, pageUrl, routing }));
    } catch (error) {
      console.error('Client form email error:', error);
      return res.status(500).json({ ok: false, message: 'Could not send the message.' });
    }
    if (clientForms.wantsJsonResponse(req)) {
      return res.json({ ok: true });
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(clientForms.thankYouHtml({ name: site.name || site.domain, redirectUrl: pageUrl }));
  }
);

// --- Booking (skip Calendly: send inquiry email to configured inbox)
app.post('/api/booking', async (req, res) => {
  const { name, email, phone, company, service, message } = req.body || {};
  if (!name || !email) {
    return res.status(400).json({ message: 'Navn og e-post kreves' });
  }
  if (!emailLib.canSendEmail()) {
    return res.status(503).json({ message: 'E-post er ikke konfigurert.' });
  }
  const when = new Date().toLocaleString('nb-NO', { dateStyle: 'full', timeStyle: 'short' });
  const body = `Ny henvendelse fra nettsiden (brukeren valgte å hoppe over Calendly-booking).

Hvem:
- Navn: ${name}
- E-post: ${email}
- Telefon: ${phone || 'Ikke oppgitt'}
- Bedrift: ${company || 'Ikke oppgitt'}

Når: ${when}
Hvor: Nettsiden (booking-siden, skip Calendly)
Tjeneste: ${service || 'Ikke oppgitt'}

Melding:
${message || '(Ingen melding)'}`;
  const bookingInbox = sanitizeText(process.env.BOOKING_INBOX_EMAIL || process.env.SALES_CONTACT_EMAIL) || 'kontakt@asoldi.com';
  const bookingReplyTo = sanitizeText(process.env.BOOKING_REPLY_TO || process.env.SMTP_REPLY_TO) || 'daracha777@gmail.com';
  try {
    await emailLib.sendEmail({
      to: bookingInbox,
      subject: `[Asoldi] Ny henvendelse: ${name} – ${company || 'Ingen bedrift'}`,
      text: body,
      html: `<pre style="font-family:sans-serif;white-space:pre-wrap;">${body.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</pre>`,
      replyTo: bookingReplyTo,
    });
  } catch (err) {
    console.error('Booking email error:', err);
    return res.status(500).json({ message: 'Kunne ikke sende henvendelsen. Prøv igjen.' });
  }
  res.json({ ok: true });
});

function refusePreviewCrawler(req, res) {
  if (!isPreviewCrawler(req.get('user-agent'))) return false;
  applySalesPreviewSecurityHeaders(res);
  res.status(403).type('text/plain').send('Preview is not available to crawlers.');
  return true;
}

function sendSalesPreviewSigningShell(req, res, client) {
  applySalesPreviewSecurityHeaders(res);
  const title = sanitizeText(client.businessName) || 'Kontrakt';
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (previewWantsEmbed(req)) {
    res.send(renderSalesPreviewSigningEmbed({ title, clientId: client.id }));
    return;
  }
  const previewBase = previewBaseFromRequestPath(req.path, client.id);
  res.send(
    renderSalesPreviewChrome({
      previewBase,
      pages: [{ route: '/', label: 'Hjem' }],
      currentRoute: '/',
      iframeSrc: embedSrcFromRequest(req),
      title,
    })
  );
}

async function sendSalesPreviewFile(req, res, relativePath = '') {
  if (refusePreviewCrawler(req, res)) return;
  applySalesPreviewSecurityHeaders(res);
  const client = salesPreview.findSalesClientForPreviewParam(req.params.id, sales);
  if (!client) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(404).send(
      'Preview not available. This sales client has a Maker run, but the website files are not on asoldi.com yet. Open the client run in Website Maker and click Update public website now.'
    );
  }
  if (salesPreview.shouldRedirectPreviewToSlash(req.path, relativePath)) {
    const suffix = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    return res.redirect(302, `${req.path}/${suffix}`);
  }

  const storedRoot = sanitizeText(client.websiteImport?.importRoot);
  const resolvedStored = storedRoot ? path.resolve(storedRoot) : '';
  const root =
    (resolvedStored && existsSync(path.join(resolvedStored, 'index.html')) && resolvedStored) ||
    (await salesPreview.resolveSalesPreviewRoot(client, SALES_IMPORTS_ROOT));
  if (!root) {
    if (previewPathAllowsSigningWithoutSite(relativePath, req)) {
      sendSalesPreviewSigningShell(req, res, client);
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.status(404).send(
      'Preview not available. This sales client has a Maker run, but the website files are not on asoldi.com yet. Open the client run in Website Maker and click Update public website now.'
    );
  }

  // Maker export ZIPs sometimes keep shared folders (assets/) beside the site
  // folder instead of inside it, so also serve from the whole import dir.
  const importBase = path.resolve(join(SALES_IMPORTS_ROOT, client.id));
  const roots = [root];
  if (root !== importBase && existsSync(importBase) && root.startsWith(importBase)) roots.push(importBase);
  const asked = sanitizeText(relativePath).replace(/^[/\\]+/, '').split(/[?#]/)[0];
  const cleaned = isPreviewContractSlug(asked.replace(/\\/g, '/')) ? 'index.html' : asked;
  const normalized = path.normalize(cleaned || 'index.html');
  const requestedAbs = path.resolve(root, normalized);
  const rootWithSep = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  const importBaseWithSep = importBase.endsWith(path.sep) ? importBase : `${importBase}${path.sep}`;
  if (
    requestedAbs !== root &&
    !requestedAbs.startsWith(rootWithSep) &&
    requestedAbs !== importBase &&
    !requestedAbs.startsWith(importBaseWithSep)
  ) {
    return res.status(403).send('Forbidden');
  }

  async function sendIfFile(filePath) {
    try {
      const stats = await fs.stat(filePath);
      if (!stats.isFile()) return false;
      applySalesPreviewSecurityHeaders(res);
      const ext = path.extname(filePath).toLowerCase();
      const looksHtml = ext === '.html' || ext === '.htm' || !ext;
      if (looksHtml) {
        const sendChrome = async () => {
          const previewBase = previewBaseFromRequestPath(req.path, client.id);
          const pages = await listSalesPreviewPagesCached(root, {
            clientId: client.id,
            extraPrefixes: [previewBase],
          });
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.send(
            renderSalesPreviewChrome({
              previewBase,
              pages,
              currentRoute: routeFromPreviewRelativePath(cleaned),
              iframeSrc: embedSrcFromRequest(req),
              title: sanitizeText(client.businessName) || 'Forhåndsvisning',
            })
          );
        };
        if ((ext === '.html' || ext === '.htm') && !previewWantsEmbed(req)) {
          await sendChrome();
          return true;
        }
        const raw = await fs.readFile(filePath);
        const text = raw.toString('utf8');
        if (ext === '.html' || ext === '.htm' || /^\s*</.test(text)) {
          if (!previewWantsEmbed(req)) {
            await sendChrome();
            return true;
          }
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.send(
            injectSalesPreviewContractWidget(
              freezeRevolutionSliderHtml(
                injectPreviewRobotsMeta(
                  ensureSharedPreviewStyles(rewritePreviewAssetPaths(injectPreviewBaseHref(text, client.id), client.id), roots)
                )
              ),
              client.id
            )
          );
          return true;
        }
      }
      if (ext === '.css') {
        const raw = await fs.readFile(filePath);
        res.setHeader('Content-Type', 'text/css; charset=utf-8');
        res.send(rewritePreviewAssetPaths(raw.toString('utf8'), client.id));
        return true;
      }
      res.sendFile(filePath);
      return true;
    } catch {
      return false;
    }
  }

  for (const candidateRoot of roots) {
    const absolute = path.resolve(candidateRoot, normalized);
    if (!absolute.startsWith(candidateRoot)) continue;
    if (await sendIfFile(absolute)) return;
    if (!path.extname(normalized) && (await sendIfFile(path.join(absolute, 'index.html')))) return;
  }
  if (!path.extname(normalized) && await sendIfFile(path.join(root, 'index.html'))) return;
  const wantedName = path.basename(normalized);
  if (wantedName && wantedName !== 'index.html' && path.extname(wantedName)) {
    const found = await findPreviewFileByBasename(roots, wantedName);
    if (found && (await sendIfFile(found))) return;
  }
  const assetId = sanitizeText(req.query?.id).split(/[?#]/)[0];
  const askedForMakerAsset = /(^|[\\/])asset$/i.test(String(cleaned || '').replace(/\\/g, '/'));
  if (assetId && askedForMakerAsset && looksLikeAssetFileName(assetId)) {
    for (const candidateRoot of roots) {
      const direct = path.resolve(candidateRoot, 'assets', assetId);
      if (await sendIfFile(direct)) return;
    }
    const foundAsset = await findPreviewFileByBasename(roots, assetId);
    if (foundAsset && (await sendIfFile(foundAsset))) return;
  }
  res.setHeader('Cache-Control', 'no-store');
  return res.status(404).send('Preview file not found');
}

app.get('/live-preview/:id', (req, res) => {
  if (refusePreviewCrawler(req, res)) return;
  applySalesPreviewSecurityHeaders(res);
  const client = sales.getSalesClientById(req.params.id);
  if (!client) return res.status(404).send('Sales client not found.');
  if (sales.isSsuSalesProduct(client.product)) {
    return res.status(404).send('SSU clients do not have website previews.');
  }
  const hasSnapshot =
    sanitizeText(client.websiteImport?.importRoot) || sanitizeText(client.websiteImport?.previewUrl);
  if (!hasSnapshot) {
    return res.status(404).send('No public website preview yet. Open the client run in Website Maker and click Update public website now.');
  }
  res.setHeader('Cache-Control', 'no-store');
  return res.redirect(302, getSalesPreviewUrl(client.id));
});

function salesPreviewContractPayload(client) {
  const offer = offers.getActiveOfferForSalesClient(client?.id);
  const presented = offer ? presentClientOffer(offer) : null;
  return presentPreviewContract({
    offer,
    name: sanitizeText(client?.contactPerson),
    email: sanitizeText(offer?.targetEmail) || offerSendToEmail(client),
    contractHtml: presented?.contractHtml || '',
    alternatives: presented?.alternatives || [],
  });
}

app.get('/api/public/sales-preview/:id/contract', (req, res) => {
  if (refusePreviewCrawler(req, res)) return;
  applySalesPreviewSecurityHeaders(res);
  const client = salesPreview.findSalesClientForPreviewParam(req.params.id, sales);
  if (!client) return res.status(404).json({ status: 'idle', message: 'Fant ikke kunden.' });
  return res.json(salesPreviewContractPayload(client));
});

app.get('/api/public/sales-preview/:id/contract.pdf', async (req, res) => {
  if (refusePreviewCrawler(req, res)) return;
  applySalesPreviewSecurityHeaders(res);
  const client = salesPreview.findSalesClientForPreviewParam(req.params.id, sales);
  if (!client) return res.status(404).json({ message: 'Fant ikke kunden.' });
  const portal = offers.getActiveOfferForSalesClient(client.id);
  const offer = portal?.salesOfferId
    ? salesOffers.getSalesOfferById(portal.salesOfferId)
    : salesOffers.getOfferForClient(client.id);
  if (!offer || offer.status !== 'sent') {
    return res.status(404).json({ message: 'Ingen kontrakt er sendt ennå.' });
  }
  try {
    const { buffer, fileName } = await offerContractBuffer(offer, client);
    sendPdf(res, buffer, fileName, { download: true });
  } catch (error) {
    res.status(400).json({ message: sanitizeText(error?.message) || 'Kunne ikke lage kontrakt.' });
  }
});

app.post('/api/public/sales-preview/:id/contract/accept', async (req, res) => {
  if (refusePreviewCrawler(req, res)) return;
  applySalesPreviewSecurityHeaders(res);
  const client = salesPreview.findSalesClientForPreviewParam(req.params.id, sales);
  if (!client) return res.status(404).json({ message: 'Fant ikke kunden.' });
  const limitKey = `${req.ip || req.socket?.remoteAddress || 'ip'}|${client.id}`;
  if (!allowPreviewAcceptAttempt(limitKey)) {
    return res.status(429).json({ message: 'For mange forsøk. Vent litt og prøv igjen.' });
  }
  const offer = offers.getActiveOfferForSalesClient(client.id);
  if (!offer) return res.status(404).json({ message: 'Ingen kontrakt er sendt ennå.' });
  if (offer.acceptance?.acceptedAt) {
    return res.json(salesPreviewContractPayload(client));
  }
  if (req.body?.accepted !== true) {
    return res.status(400).json({ message: 'Du må akseptere avtalen.' });
  }
  if (!previewSignAgreementsOk(req.body)) {
    return res.status(400).json({ message: 'Du må godkjenne vilkår og 6 måneders bindingstid.' });
  }
  const requestedEmail = sanitizeText(req.body?.email);
  const fallbackEmail = sanitizeText(offer.targetEmail) || offerSendToEmail(client);
  if (requestedEmail && !isValidEmail(requestedEmail)) {
    return res.status(400).json({ message: 'Skriv inn en gyldig e-post.' });
  }
  const email = requestedEmail ? normalizeEmail(requestedEmail) : fallbackEmail;
  if (!isValidEmail(email)) {
    return res.status(400).json({ message: 'Mangler gyldig e-post.' });
  }
  const modeRaw = sanitizeText(req.body?.mode).toLowerCase();
  const mode = modeRaw === 'login' || modeRaw === 'signup' ? modeRaw : '';
  const name = sanitizeText(req.body?.name) || (mode === 'login' ? '' : sanitizeText(client.contactPerson));
  const signed = await ensurePreviewSigner({
    email,
    password: req.body?.password,
    name,
    mode,
  });
  if (!signed.ok) return res.status(signed.status).json({ message: signed.message });
  const stamped = stampOfferBusiness(offer, signed.user);
  const result = await acceptPortalOfferForUser(stamped, signed.user, req, { signingSource: 'preview-accept' });
  if (result.error) return res.status(result.error.status).json({ message: result.error.message });
  return res.json(salesPreviewContractPayload(client));
});

app.get('/api/public/previews', (req, res) => {
  if (refusePreviewCrawler(req, res)) return;
  applySalesPreviewSecurityHeaders(res);
  return res.status(404).json({ ok: false });
});

app.get(['/sales-preview', '/sales-preview/'], (req, res) => {
  if (refusePreviewCrawler(req, res)) return;
  applySalesPreviewSecurityHeaders(res);
  return res.status(404).send('Not found');
});

app.get('/sales-preview/:id', async (req, res) => {
  await sendSalesPreviewFile(req, res, '');
});

app.get('/sales-preview/:id/*', async (req, res) => {
  await sendSalesPreviewFile(req, res, req.params[0] || '');
});

function publicRequestOrigin(req) {
  const forwarded = sanitizeText(req.headers['x-forwarded-proto']);
  const proto = forwarded || req.protocol || 'https';
  const host = sanitizeText(req.get('host'));
  if (host) return `${proto}://${host}`;
  return 'https://asoldi.com';
}

registerAsoldiUnsubscribeRoutes(app, { getSalesClientById: sales.getSalesClientById });

app.get('/email/preview/sales-thank-you', (req, res) => {
  const origin = publicRequestOrigin(req);
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.type('html').send(buildSalesEmailPreviewPage('thank-you', {
    assetBase: `${origin}/email/sales`,
    siteUrl: origin,
    view: sanitizeText(req.query?.view),
    meetingMode: sanitizeText(req.query?.mode),
    previewBasePath: '/email/preview/sales-thank-you',
  }));
});

app.get('/email/preview/sales-reminder', (req, res) => {
  const origin = publicRequestOrigin(req);
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.type('html').send(buildSalesEmailPreviewPage('reminder', {
    assetBase: `${origin}/email/sales`,
    siteUrl: origin,
    view: sanitizeText(req.query?.view),
    meetingMode: sanitizeText(req.query?.mode),
    previewBasePath: '/email/preview/sales-reminder',
    reminderKind: sanitizeText(req.query?.kind),
  }));
});

app.get('/email/preview/draft/:id', (req, res) => {
  const draft = getEmailDraft(req.params.id);
  if (!draft) return res.status(404).send('Forhåndsvisningen er utløpt. Åpne editoren og vis igjen.');
  const view = sanitizeText(req.query?.view).toLowerCase();
  const frame = view === 'phone' || view === 'mobile' ? 'mobile' : 'desktop';
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.type('html').send(renderSalesEmailDocument({
    title: draft.subject || 'Forhåndsvisning',
    html: draft.html || '',
    note: `${frame === 'mobile' ? 'Telefon' : 'PC'}-forhåndsvisning · ${draft.to || ''} · ${draft.subject || ''}`,
    frame,
  }));
});


// --- Static and SPA
// Sales call recordings are personal data and some file names are sequential call ids:
// only signed-in staff may fetch them. The sales UI streams them through the
// authenticated /api/admin/*/recording routes.
const staffMediaGate = createStaffMediaGate(verifyToken);
app.use('/myphoner-recordings', staffMediaGate);
app.use('/myphoner-audio', staffMediaGate);

app.get('/myphoner-audio/:file', async (req, res, next) => {
  const fileName = path.basename(String(req.params.file || ''));
  if (!fileName || !LOCAL_RECORDING_EXTENSIONS.has(path.extname(fileName).toLowerCase())) {
    return next();
  }
  const localAssetPath =
    (await resolveLocalRecordingAsset(`myphoner-audio/${fileName}`)) ||
    (await resolveLocalRecordingAsset(fileName));
  if (!localAssetPath) {
    return res.status(404).type('text/plain').send('Not found');
  }
  res.setHeader('Content-Type', recordingContentTypeForPath(localAssetPath));
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return res.sendFile(localAssetPath);
});

app.use((req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  if (req.path.match(/\.(tsx?|jsx)$/)) return res.status(404).send('Not found');
  next();
});

app.use(
  '/myphoner-recordings',
  express.static(MYPHONER_RECORDINGS_DIR, {
    fallthrough: true,
    setHeaders: (res, filePath) => {
      res.setHeader('Content-Type', recordingContentTypeForPath(filePath));
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.setHeader('X-Content-Type-Options', 'nosniff');
    },
  })
);

app.use(
  '/myphoner-audio',
  express.static(MYPHONER_AUDIO_DIR, {
    fallthrough: true,
    setHeaders: (res, filePath) => {
      res.setHeader('Content-Type', recordingContentTypeForPath(filePath));
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.setHeader('X-Content-Type-Options', 'nosniff');
    },
  })
);
for (const extraAudioDir of extraMyphonerAudioDirs()) {
  app.use(
    '/myphoner-audio',
    express.static(extraAudioDir, {
      fallthrough: true,
      setHeaders: (res, filePath) => {
        res.setHeader('Content-Type', recordingContentTypeForPath(filePath));
        res.setHeader('Cache-Control', 'private, max-age=3600');
        res.setHeader('X-Content-Type-Options', 'nosniff');
      },
    })
  );
}

// Media library on the persistent disk wins over the Git copy in public/media,
// so a GitHub deploy that no longer ships the mp4/wav files changes nothing
// for visitors. X-Media-Source lets the migration script verify the switch.
app.use(
  '/media',
  express.static(HUB_MEDIA_DIR, {
    fallthrough: true,
    dotfiles: 'ignore',
    setHeaders: (res, filePath) => {
      res.setHeader('Content-Type', mediaMimeForName(filePath));
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Media-Source', 'disk');
    },
  })
);

app.get('/asoldi-contract-signature.png', (req, res) => {
  const file = join(__dirname, 'assets', 'asoldi-contract-signature.png');
  if (!existsSync(file)) return res.status(404).type('text/plain').send('Not found');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return res.type('png').sendFile(file);
});

app.use(express.static(distPath, {
  etag: false,
  lastModified: false,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.js')) res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    if (filePath.endsWith('.css')) res.setHeader('Content-Type', 'text/css; charset=utf-8');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (filePath.endsWith(`${path.sep}index.html`)) {
      res.setHeader('Cache-Control', 'no-store');
    } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    } else {
      res.setHeader('Cache-Control', 'no-cache');
    }
  }
}));

app.use(express.static(publicPath, {
  etag: false,
  lastModified: false,
  setHeaders: (res, filePath) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-cache');
    if (String(filePath).startsWith(PUBLIC_MEDIA_DIR)) res.setHeader('X-Media-Source', 'git');
  }
}));

app.get('*', (req, res) => {
  if (LOCAL_RECORDING_EXTENSIONS.has(path.extname(String(req.path || '')).toLowerCase())) {
    return res.status(404).type('text/plain').send('Not found');
  }
  // Preview pages sometimes reference root-absolute URLs that JavaScript
  // builds at runtime (so the HTML rewrite cannot catch them). When such a
  // request comes from a /sales-preview/ page, send it back into that
  // client's snapshot instead of the asoldi.com SPA.
  const referer = String(req.get('referer') || '');
  const refererMatch = referer.match(/\/sales-preview\/([^/?#]+)\//);
  if (refererMatch && !req.path.startsWith('/sales-preview/') && !req.path.startsWith('/api/')) {
    let clientId = '';
    try {
      clientId = decodeURIComponent(refererMatch[1]);
    } catch {
      clientId = refererMatch[1];
    }
    const client = salesPreview.findSalesClientForPreviewParam(clientId, sales);
    const importRoot = sanitizeText(client?.websiteImport?.importRoot);
    if (importRoot) {
      const cleaned = req.path.replace(/^\/+/, '');
      const normalized = path.normalize(cleaned || 'index.html');
      const fileExists = [path.resolve(importRoot), path.resolve(join(SALES_IMPORTS_ROOT, client.id))].some(
        (root) => {
          const requestedAbs = path.resolve(root, normalized);
          return requestedAbs.startsWith(root) && existsSync(requestedAbs);
        }
      );
      const isNavigation = !path.extname(cleaned);
      if (fileExists || isNavigation) {
        const search = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
        return res.redirect(302, `/sales-preview/${encodeURIComponent(clientId)}${req.path}${search}`);
      }
    }
  }
  const indexPath = join(distPath, 'index.html');
  if (!existsSync(indexPath)) return res.status(500).send('index.html not found');
  res.setHeader('Cache-Control', 'no-store');
  return res.sendFile(indexPath, { etag: false, lastModified: false });
});

function ensureHubDefaultSite() {
  const sites = hub.getAllSites();
  if (sites.length > 0) return;
  hub.createSite({ name: 'Mong Sushi', domain: 'mongsushi.no' });
  console.log('Hub: seeded default site Mong Sushi (mongsushi.no). Copy its site key and set CMS_SITE_KEY on the client.');
}

async function runStartupSalesRecordingBackfill() {
  const baseUrl =
    normalizeHttpBaseUrl(process.env.APP_URL || '') ||
    normalizeHttpBaseUrl(`http://127.0.0.1:${PORT}`);
  if (!baseUrl) {
    console.log('[sales] startup recording backfill skipped: no valid base URL');
    return;
  }
  try {
    const result = await syncLocalMyphonerRecordings({
      baseUrl,
      persist: true,
      fillMissingOnly: true,
    });
    const summary = result?.summary || {};
    console.log(
      `[sales] startup recording backfill: files=${Number(summary.filesFound || 0)}, updated=${Number(summary.clientsUpdated || 0)}, skippedExisting=${Number(summary.skippedExistingRecording || 0)}, unmatched=${Number(summary.unmatchedByPhone || 0)}`
    );
  } catch (error) {
    console.error('[sales] startup recording backfill failed:', sanitizeText(error?.message) || error);
  }
}

let salesBookingBackfillRunning = false;

async function backfillSalesBookingFacts({ force = false } = {}) {
  if (salesBookingBackfillRunning) return { skipped: 'running' };
  salesBookingBackfillRunning = true;
  const summary = { scanned: 0, updated: 0, fetched: 0, failed: 0, stillMissing: 0 };
  try {
    const users = await store.getAllUsers().catch(() => []);
    const nameByEmail = new Map();
    for (const user of users) {
      const email = normalizeEmail(user?.username || user?.email || user?.fromEmail);
      const name = sanitizeText(user?.name);
      if (email && name && !nameByEmail.has(email)) nameByEmail.set(email, name);
    }
    const patches = [];
    for (const client of sales.getSalesClients()) {
      summary.scanned += 1;
      const existingFacts = salesBookingFacts(client);
      // A voided meeting (client cancelled, no new time) is not a missing time: MyPhoner's old booking never comes back.
      const voided = meetingIsVoided(client);
      if (!force && existingFacts.booker && existingFacts.bookedAt && existingFacts.listName && (existingFacts.meetingFor || voided)) {
        continue;
      }
      const my = client.myphoner || {};
      let bookedByEmail = sanitizeText(my.bookedByEmail) || sanitizeText(my.latestCallUserEmail);
      let bookedByName = sanitizeText(my.bookedByName);
      let bookedAt = sanitizeText(my.bookedAt);
      let listName = sanitizeText(my.listName);
      let listId = sanitizeText(my.listId);
      let meetingAt = sanitizeText(client.meetingAt);
      // Relative comment times are read from the earliest booking moment the card knows; a later anchor could only move them later.
      const anchorMs = [my.bookedAt, client.createdAt].map((value) => Date.parse(sanitizeText(value))).filter(Number.isFinite);
      const commentAnchor = anchorMs.length ? new Date(Math.min(...anchorMs)).toISOString() : '';
      if (!meetingAt && !voided) {
        meetingAt = sanitizeText(commentAnchor
          ? parseMyphonerMeetingAtFromFreeText(my.winnerComment, commentAnchor)
          : parseMyphonerClockDatePattern(String(my.winnerComment || ''), new Date()));
        // A comment time that has passed is no answer: the lead may still hold a later booking.
        if (meetingAt && Date.parse(meetingAt) <= Date.now()) meetingAt = '';
      }
      const leadId = sanitizeText(my.leadId);
      const missing = () => !(bookedByEmail || bookedByName) || !bookedAt || !listName || (!meetingAt && !voided);
      let fetchFailed = false;
      if (leadId && missing() && myphonerApi.isMyPhonerConfigured()) {
        summary.fetched += 1;
        const leadRes = await myphonerApi.fetchMyPhonerLeadById(leadId);
        if (!leadRes.success) {
          fetchFailed = true;
          summary.failed += 1;
        } else {
          let lead = myphonerApi.unwrapMyPhonerLead(leadRes.data);
          let extracted = extractBookingFromLead(lead);
          if (!(extracted.bookedByEmail || extracted.bookedByName)) {
            const eventsRes = await myphonerApi.fetchMyPhonerLeadEvents(leadId);
            const eventRows = Array.isArray(eventsRes?.data)
              ? eventsRes.data
              : Array.isArray(eventsRes?.data?.events)
                ? eventsRes.data.events
                : [];
            if (eventsRes?.success && eventRows.length) {
              lead = { ...lead, events: eventRows };
              extracted = extractBookingFromLead(lead);
            }
          }
          if (!bookedByEmail) bookedByEmail = sanitizeText(extracted.bookedByEmail);
          if (!bookedByName) bookedByName = sanitizeText(extracted.bookedByName);
          if (!bookedAt) bookedAt = sanitizeText(extracted.bookedAt);
          if (!listName && extracted.listName) listName = sanitizeText(extracted.listName);
          if (!listId && extracted.listId) listId = sanitizeText(extracted.listId);
          if (!meetingAt && !voided) meetingAt = sanitizeText(parseMyphonerMeetingAt(lead, getLeadDataMap(lead), commentAnchor));
          if (!(bookedByEmail || bookedByName) && sanitizeText(my.latestCallId)) {
            const callRes = await myphonerApi.fetchMyPhonerCallById(my.latestCallId);
            if (callRes.success) {
              const fromCall = extractBookingFromLead(lead, callRes.data);
              if (fromCall.bookedByEmail) bookedByEmail = sanitizeText(fromCall.bookedByEmail);
              if (fromCall.bookedByName) bookedByName = sanitizeText(fromCall.bookedByName);
            }
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 120));
      }
      if (fetchFailed) continue;
      if (!bookedByName && bookedByEmail) bookedByName = nameByEmail.get(bookedByEmail.toLowerCase()) || '';
      if (!bookedAt && leadId) bookedAt = sanitizeText(client.createdAt);
      if (missing()) summary.stillMissing += 1;
      const myphonerPatch = {};
      if (bookedByEmail && bookedByEmail !== sanitizeText(my.bookedByEmail)) myphonerPatch.bookedByEmail = bookedByEmail;
      if (bookedByName && bookedByName !== sanitizeText(my.bookedByName)) myphonerPatch.bookedByName = bookedByName;
      if (bookedAt && bookedAt !== sanitizeText(my.bookedAt)) myphonerPatch.bookedAt = bookedAt;
      if (listName && listName !== sanitizeText(my.listName)) myphonerPatch.listName = listName;
      if (listId && listId !== sanitizeText(my.listId)) myphonerPatch.listId = listId;
      const patch = { salesMigrations: { bookingFactsV1: true, bookingFactsV2: true } };
      if (Object.keys(myphonerPatch).length) patch.myphoner = myphonerPatch;
      if (
        !sanitizeText(client.meetingAt)
        && !voided
        && meetingAt
        && !(Date.parse(meetingAt) <= Date.now())
        && myphonerMeetingTimeAllowed(client, meetingAt, { winnerAt: bookedAt || my.lastWinnerWebhookAt })
      ) {
        patch.meetingAt = meetingAt;
        patch.agreedTime = true;
        if (!sanitizeText(client.meetingAtSource)) patch.meetingAtSource = 'myphoner';
      }
      patches.push({ id: client.id, patch });
    }
    summary.updated = sales.patchSalesClientsById(patches).updated;
    console.log(
      `[sales booking] backfill scanned=${summary.scanned} updated=${summary.updated} fetched=${summary.fetched} failed=${summary.failed} stillMissing=${summary.stillMissing}`
    );
    return summary;
  } finally {
    salesBookingBackfillRunning = false;
  }
}

async function runStartupSsuWinsBackfill() {
  if (!MYPHONER_WEBHOOK_RECONCILE_ENABLED) {
    console.log('[myphoner ssu-wins] startup backfill skipped: webhook reconcile disabled');
    return;
  }
  if (!myphonerSsuWins.isSsuWinsSyncEnabled()) {
    console.log('[myphoner ssu-wins] startup backfill skipped: disabled');
    return;
  }
  try {
    const result = await myphonerSsuWins.maybeBackfillSsuWinners({ force: true });
    if (result?.skipped) {
      console.log(`[myphoner ssu-wins] startup backfill skipped: ${result.skipped}`);
      return;
    }
    console.log(
      `[myphoner ssu-wins] startup backfill: scanned=${Number(result?.scanned || 0)}, winners=${Number(result?.winners || 0)}, created=${Number(result?.created || 0)}, skipped=${Number(result?.skipped || 0)}, failed=${Number(result?.failed || 0)}`
    );
  } catch (error) {
    console.error('[myphoner ssu-wins] startup backfill failed:', sanitizeText(error?.message) || error);
  }
}

async function runStartupSalesLinkBackfill() {
  if (!SALES_LINK_BACKFILL_ENABLED) return;
  if (salesLinkBackfillRunning) return;
  const version = sanitizeText(SALES_LINK_BACKFILL_VERSION);
  if (!version) return;

  const existingBackfillState = myphonerIntegration.getSalesLinksBackfillState();
  if (sanitizeText(existingBackfillState?.version) === version) {
    console.log(`[sales] startup links backfill skipped: already completed version=${version}`);
    return;
  }

  salesLinkBackfillRunning = true;
  try {
    const allClients = sales.getSalesClients();
    const result = await backfillExistingSalesClientLinks({
      clients: allClients,
      onlyMissing: true,
      dryRun: false,
      limit: Number.isFinite(SALES_LINK_BACKFILL_LIMIT) && SALES_LINK_BACKFILL_LIMIT > 0
        ? SALES_LINK_BACKFILL_LIMIT
        : 0,
    });
    myphonerIntegration.setSalesLinksBackfillState({
      version,
      completedAt: nowIso(),
    });
    const summary = result?.summary || {};
    console.log(
      `[sales] startup links backfill completed: version=${version}, selected=${Number(summary.selectedClients || 0)}, eligible=${Number(summary.eligibleClients || 0)}, processed=${Number(summary.processedClients || 0)}, updated=${Number(summary.updatedClients || 0)}, unchanged=${Number(summary.unchangedClients || 0)}, leadFetchFailed=${Number(summary.leadFetchFailed || 0)}, errors=${Number(summary.errors || 0)}`
    );
  } catch (error) {
    console.error('[sales] startup links backfill failed:', sanitizeText(error?.message) || error);
  } finally {
    salesLinkBackfillRunning = false;
  }
}

async function ensureData() {
  try {
    const pruned = pruneAllDataBackups();
    if (pruned.removed) {
      console.log(
        `[data] pruned ${pruned.removed} old JSON snapshots from ${pruned.backupDir} (kept ${pruned.kept} per ${pruned.sources} files)`
      );
    }
  } catch (error) {
    console.warn('[data] backup prune failed:', error?.message || error);
  }
  await ensureAdminExists();
  const allUsers = await store.getAllUsers();
  employees.ensureWorkersForUsers(allUsers);
  for (const user of Array.isArray(allUsers) ? allUsers : []) {
    const email = normalizeEmail(user?.username);
    if (!email) continue;
    const userId = sanitizeText(user?.id);
    const username = sanitizeText(user?.username);
    if (userId) {
      rememberCalendarAccountEmail(`sales:${userId}`, email);
      rememberCalendarAccountEmail(`developer:${userId}`, email);
    }
    if (username) rememberCalendarAccountEmail(`sales:${username}`, email);
  }
  ensureHubDefaultSite();
  const delivery = hub.reconcileDeliveryPhases(sales.getSalesClients());
  if (delivery.changed) {
    console.log(`[hub] reconciled delivery phases: moved=${delivery.changed}, development=${delivery.development}`);
  }
  await fs.mkdir(SALES_IMPORTS_ROOT, { recursive: true }).catch(() => {});
  const correctionSummary = applyConfiguredSalesContactCorrections({ createMissing: true });
  if (correctionSummary.updated || correctionSummary.created) {
    console.log(
      `[sales] applied bundled contact corrections: updated=${correctionSummary.updated}, created=${correctionSummary.created}, matched=${correctionSummary.matched}`
    );
  }
  try {
    const ownerSeed = sales.seedExistingDeveloperOwnersToAdmin();
    if (ownerSeed?.seeded) {
      console.log(`[developer] assigned existing clients to Admin: ${ownerSeed.assignedCount}`);
    }
  } catch (error) {
    console.warn('[developer] owner seed failed:', error?.message || error);
  }
  await ensureMyphonerRecordingsDir().catch(() => {});
}

async function runStartupOwnerMeetHostBackfill() {
  const result = await backfillMissingSalesCalendarEvents({
    dryRun: false,
    repairUpcoming: false,
    sendMissingConfirmations: false,
    repairOwnerMeet: true,
    maxActions: 40,
  });
  const summary = result?.summary || {};
  console.log(
    `[sales] owner-meet backfill scanned=${Number(summary.scanned || 0)} repaired=${Number(summary.repairedOwnerMeet || 0)} mailed=${Number(summary.mailed || 0)} unresolved=${Number(summary.unresolved || 0)}`
  );
}

/**
 * Meetings booked before the staff-guest rule: Damian goes on each upcoming online sales event another rep
 * hosts, silently (sendUpdates none), so he joins without knocking. Idempotent; the room and link stay.
 */
async function runStartupStaffGuestBackfill(nowMs = Date.now()) {
  let added = 0;
  let checked = 0;
  for (const client of sales.getSalesClients()) {
    const eventId = sanitizeText(client?.calendar?.eventId);
    const accountKey = sanitizeText(client?.calendar?.accountKey);
    if (!eventId || !accountKey || !client.agreedTime || normalizeMeetingMode(client.meetingMode) !== 'online') continue;
    if (!(Date.parse(client.meetingAt) > nowMs)) continue;
    checked += 1;
    try {
      const result = await addStaffGuestToEvent(eventId, accountKey, { calendarId: sanitizeText(client.calendar.calendarId) });
      if (result.added) added += 1;
    } catch (error) {
      console.warn(`[sales] staff guest not added client=${client.id}: ${sanitizeText(error?.message) || error}`);
    }
  }
  console.log(`[sales] staff-guest backfill checked=${checked} added=${added}`);
}

// Every loop and startup backfill by name. lib/safe-mode.js BACKGROUND_JOBS decides which
// run while hub safe mode is on (all run on asoldi.com). A new job needs an entry there.
function startBackgroundJobs() {
  runBackgroundJobs({
    salesReminders: () => {
      startSalesReminderLoop();
      sendDueSalesReminders().catch((error) => console.error('Initial sales reminder run failed:', error));
    },
    workshopDeskEmails: () => {
      startWorkshopDeskEmailLoop();
      sendDueWorkshopDeskEmails().catch((error) => console.error('Initial workshop desk email run failed:', error));
    },
    firefliesLiveJoin: () => {
      startFirefliesLiveJoinLoop();
      sendDueFirefliesLiveJoins().catch((error) => console.error('[fireflies] initial live-join failed:', error));
    },
    inboxBot: () => startInboxBotLoop(),
    delivery: () => startDeliveryLoop({
      sales,
      hub,
      listDeveloperOwnerOptions: () => listDeveloperOwnerOptions({ isAdmin: true }),
      legacyDevelopmentWrites: ({ settings } = {}) => runLegacyDevelopmentWrites({ sales, hub, listDeveloperOwnerOptions: () => listDeveloperOwnerOptions({ isAdmin: true }), settings }),
    }),
    emailLogPrune: () => startEmailLogPruneLoop(),
    emailAccountSync: () => startEmailAccountSyncLoop(),
    emailHealth: () => startEmailHealthLoop(),
    analyticsTrafficRetention: () => startTrafficRetentionLoop(),
    cmsEnforcement: () => startCmsFleetMonitor({ hub }),
    cmsWakePing: () => startCmsWakePing({ hub }),
    signedContractBackfill: () => runSignedContractBackfillOnce().catch((error) => {
      console.error('[signed-contract] startup backfill failed', sanitizeText(error?.message) || error);
    }),
    ownerMeetHostBackfill: () => runStartupOwnerMeetHostBackfill().catch((error) => {
      console.error('[sales] owner-meet startup backfill failed', sanitizeText(error?.message) || error);
    }),
    staffGuestBackfill: () => runStartupStaffGuestBackfill().catch((error) => {
      console.error('[sales] staff-guest startup backfill failed', sanitizeText(error?.message) || error);
    }),
    myphonerWebhookReconcile: () => startMyphonerWebhookReconcileLoop(),
    myphonerRecordingRetry: () => startMyphonerRecordingRetryLoop(),
    salesGeocodeWarmup: () => startSalesGeocodeWarmupLoop(),
    lanPreviewAutoPublish: () => startLanPreviewAutoPublishLoop(),
    mapsRanking: () => startMapsRankingLoop(),
    blogQueue: () => startBlogQueueLoop(),
    linkNetwork: () => startLinkNetworkLoop(),
    liveAudit: () => startLiveAuditLoop({ notifyOwner: notifyOwnerOfSeoHealth }),
    salesRecordingBackfill: () => runStartupSalesRecordingBackfill().catch((error) => {
      console.error('[sales] startup recording backfill crashed:', sanitizeText(error?.message) || error);
    }),
    salesLinkBackfill: () => runStartupSalesLinkBackfill().catch((error) => {
      console.error('[sales] startup links backfill crashed:', sanitizeText(error?.message) || error);
    }),
    ssuWinsBackfill: () => runStartupSsuWinsBackfill().catch((error) => {
      console.error('[myphoner ssu-wins] startup backfill crashed:', sanitizeText(error?.message) || error);
    }),
    salesBookingFactsBackfill: () => backfillSalesBookingFacts().catch((error) => {
      console.error('[sales booking] startup backfill crashed:', sanitizeText(error?.message) || error);
    }),
    firefliesMeetLinkBackfill: () => setImmediate(() => {
      try {
        const summary = ensureFirefliesMeetLinkBackfill({ force: true });
        console.log(`[fireflies] startup meet-link backfill scanned=${summary.scanned} linked=${summary.linked} detached=${summary.detached}`);
      } catch (error) {
        console.error('[fireflies] startup meet-link backfill failed:', sanitizeText(error?.message) || error);
      }
    }),
    nyAssignmentBackfill: () => setImmediate(() => {
      try {
        const ny = sales.applyNyAssignmentBackfillOnce();
        if (!ny?.skipped) {
          console.log(`[sales] ny assignment backfill updated=${Number(ny?.updated || 0)}`);
        }
      } catch (error) {
        console.error('[sales] ny assignment backfill failed:', sanitizeText(error?.message) || error);
      }
    }),
    // Last, so its first run comes after the two local backfills above (as before).
    firefliesIngest: () => {
      startFirefliesTranscriptIngestLoop();
      startOfferLetterFillLoop();
      setImmediate(() => void scheduleFirefliesTranscriptIngest({ force: true }));
    },
  });
}

const server = createServer(proxyHttpServerOptions(), app);
applyProxyKeepAlive(server);
server.on('error', (error) => {
  console.error('[http] server error', error);
});
server.listen(PORT, hubListenHost(), () => {
  console.log(`Server running on port ${PORT}`);
  console.log(describeProxyTimeouts(server));
  console.log(`[audio] persistent=${MYPHONER_AUDIO_DIR} extra=${extraMyphonerAudioDirs().join('|') || '(none)'}`);
  setImmediate(() => {
    optionalRoutesStarted.then(() => ensureData()).then(() => {
      startBackgroundJobs();
    }).catch((err) => {
      console.error('Failed to init admin:', err);
    });
  });
});
