export const API = '/api';

export function getToken() {
  return localStorage.getItem('adminToken') || localStorage.getItem('superAdminToken');
}

// Sales workspace (role=sales) authenticates with the staff token; the admin panel uses the admin token.
export function getSalesToken() {
  const admin = localStorage.getItem('adminToken') || localStorage.getItem('superAdminToken');
  const employee = localStorage.getItem('employeeToken');
  if (typeof window !== 'undefined' && window.location.pathname.startsWith('/sales')) {
    return employee || admin;
  }
  return admin || employee;
}

export function salesAuthHeaders() {
  const token = getSalesToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export function getDevelopmentToken() {
  return getToken() || localStorage.getItem('employeeToken');
}

export function developmentAuthHeaders() {
  const token = getDevelopmentToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export function setToken(token: string) {
  localStorage.setItem('adminToken', token);
  localStorage.setItem('superAdminToken', token);
}

export function clearToken() {
  localStorage.removeItem('adminToken');
  localStorage.removeItem('superAdminToken');
}

export function authHeaders() {
  const token = getToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export type Tab = 'clients' | 'pages' | 'media' | 'users' | 'analytics' | 'ecommerce' | 'employees' | 'blog' | 'social' | 'email' | 'offers' | 'system';

export type MediaItem = {
  name: string;
  url: string;
  size: number;
  kind: 'image' | 'video' | 'audio' | 'document' | 'other';
  mime: string;
  alt: string;
  tags: string[];
  uploadedBy: string;
  createdAt: string;
  source: 'disk' | 'git' | 'both';
};

export type Features = {
  users?: boolean;
  analytics?: boolean;
  ecommerce?: boolean;
  blog?: boolean;
  socialSync?: boolean;
  emailMarketing?: boolean;
  general?: boolean;
};
export type WebsitePlanId = 'tier-1-standard' | 'tier-2-seo' | 'tier-3-ecommerce' | 'custom';
export type EcommerceCatalogType = 'menu' | 'tiers' | 'normal';
export type DeliveryPhase = 'development' | 'client';
export type SalesDevelopment = {
  hostingerEnvironmentSetup: boolean;
  githubRepoPushed: boolean;
  v1Ferdig: boolean;
  nettsideFerdig: boolean;
};
export type UserRole = 'employee' | 'client' | 'sales' | 'developer' | 'none';
export type EmployeeProduct = 'asoldi' | 'ssu';
export type EmployeeRoleOption = 'none' | 'client' | 'sales' | 'developer' | 'employee-asoldi' | 'employee-ssu';

export type AdminUser = {
  id: string;
  username: string;
  createdAt: string;
  role: UserRole;
  employeeProduct?: EmployeeProduct;
  name?: string;
  fromEmail?: string;
  /** E.164-ish ("+4792331098"). Required for sales reps — printed in every e-mail they send. */
  phone?: string;
};

export type ClientPaymentRequest = {
  userId: string;
  email: string;
  clientName: string;
  businessName: string;
  planName: string;
  paymentStatus: string;
  paymentMethod: string;
  requestedAt: string;
  updatedAt: string;
  invoiceRequest: {
    orgNumber: string;
    businessName: string;
    invoiceEmail: string;
    requestedAt: string;
  };
};

export function toEmployeeRoleOption(user: AdminUser): EmployeeRoleOption {
  if (user.role === 'client') return 'client';
  if (user.role === 'sales') return 'sales';
  if (user.role === 'developer') return 'developer';
  if (user.role === 'employee') {
    return user.employeeProduct === 'ssu' ? 'employee-ssu' : 'employee-asoldi';
  }
  return 'none';
}

export function fromEmployeeRoleOption(option: EmployeeRoleOption): {
  role: UserRole;
  employeeProduct?: EmployeeProduct;
} {
  switch (option) {
    case 'client':
      return { role: 'client' };
    case 'sales':
      return { role: 'sales' };
    case 'developer':
      return { role: 'developer' };
    case 'employee-asoldi':
      return { role: 'employee', employeeProduct: 'asoldi' };
    case 'employee-ssu':
      return { role: 'employee', employeeProduct: 'ssu' };
    default:
      return { role: 'none' };
  }
}
export type SiteCmsMeta = {
  githubRepo?: string;
  lastSeenAt?: string;
  packageVersion?: string;
  adminUrl?: string;
  desiredPackageVersion?: string;
  /** Last heartbeat that carried the site's valid credential. */
  lastVerifiedAt?: string;
  /** What the last heartbeat without a valid credential reported: shown, never used. */
  unverified?: { packageVersion?: string; adminUrl?: string; name?: string; at?: string };
};

export type Site = {
  id: string;
  site_key: string;
  domain: string;
  name: string;
  features: Features;
  websitePlan?: WebsitePlanId;
  ecommerceCatalogType?: EcommerceCatalogType | null;
  cms?: SiteCmsMeta;
  localBlog?: {
    tokenSet?: boolean;
    issuedAt?: string;
  };
  clientAdmin?: {
    name?: string;
    email?: string;
    username?: string;
    avatarUrl?: string;
    createdAt?: string;
    updatedAt?: string;
    passwordSet?: boolean;
  };
  createdAt: string;
  deliveryPhase?: DeliveryPhase;
  development?: SalesDevelopment;
  websiteDueOverride?: string;
  /** Test-client flag: test site, left out of reports and social proof. */
  isTest?: boolean;
};

export type ManageClientsView = 'clients' | 'development' | 'sales' | 'admin';

export type SalesGoalKey = 'meetingHeld' | 'offerSent' | 'contractSigned' | 'paymentReceived';

export type SalesNextActionPreset = 'meeting' | 'meetingBooked' | 'findMeetingTime' | 'sms24h' | 'sms1h' | 'call2h' | 'sendOffer' | 'checkIn' | 'upsell' | 'oppgrader' | 'oppfolging' | 'oppfolging1mnd' | 'contractCheckup' | 'signatureFollowUp' | 'checkup3mnd' | 'custom';

export type SalesActionFormat = 'email' | 'sms' | 'ring' | 'mote' | 'sms-ring';

export type WorkshopActionFormat = 'sms' | 'ring' | 'sms-ring' | 'mote';

export type WorkshopAction = {
  id?: string;
  name: string;
  format: WorkshopActionFormat;
  dueAt: string;
  addToCalendar: boolean;
  status?: 'draft' | 'confirmed';
  confirmationSentAt?: string;
  calendarEventId: string;
  meetLink: string;
  accountKey?: string;
  firefliesInvitedAt?: string;
  firefliesMeetingId?: string;
  firefliesLiveJoinedAt?: string;
  firefliesLiveJoinAttemptAt?: string;
  firefliesLiveJoinError?: string;
};

export type WorkshopSummary = {
  intro: string;
  voice: string;
  whatTheyWant: string;
  functionality: string;
  generatedAt: string;
  source: 'ai' | 'fallback';
  fromNotesOnly: boolean;
  language: 'nb';
};

export type WorkshopNoteFile = {
  id: string;
  originalName: string;
  mime: string;
  bytes: number;
};

export type WorkshopNote = {
  id: string;
  kind: 'workshop' | 'iteration';
  at: string;
  by: string;
  text: string;
  files: WorkshopNoteFile[];
};

export type WorkshopIterationLogEntry = {
  id: string;
  at: string;
  by: string;
  text: string;
  files: WorkshopNoteFile[];
  doneAt: string;
  doneBy: string;
};

export type WorkshopIterationMeeting = {
  dueAt: string;
  format: WorkshopActionFormat;
  addToCalendar: boolean;
  calendarEventId: string;
  meetLink: string;
  sentAt: string;
  firefliesMeetingId?: string;
  accountKey?: string;
  firefliesInvitedAt?: string;
  firefliesLiveJoinedAt?: string;
  firefliesLiveJoinAttemptAt?: string;
  firefliesLiveJoinError?: string;
  confirmationSentAt?: string;
};

export type WorkshopHeardFact = {
  id: string;
  title: string;
  detail: string;
  source: string;
  quote: string;
  at: string;
};

export type WorkshopGoalAction = {
  id: string;
  name: string;
  note?: string;
  format: WorkshopActionFormat;
  dueAt: string;
  addToCalendar: boolean;
  goalKey?: 'haWorkshop' | 'informasjon' | 'iterated';
  presetKey?: string;
  doneAt?: string;
  calendarEventId?: string;
};

export type WorkshopDeskEmails = {
  reminder3dSentAt?: string;
  reminder24hSentAt?: string;
  data1SentAt?: string;
  data2SentAt?: string;
};

export type WorkshopProjectTodo = {
  id: string;
  category: string;
  title: string;
  detail: string;
  done: boolean;
};

export type WorkshopProjectDocument = {
  meetingId: string;
  goalExplanation: string;
  clientDocumentation: string;
  todos: WorkshopProjectTodo[];
  generatedAt: string;
  source: 'ai' | 'fallback';
};

export type WorkshopTranscriptEval = {
  meetingId: string;
  valid: boolean;
  reason: string;
  durationMinutes: number;
  sentenceCount: number;
  evaluatedAt: string;
  source: 'ai' | 'hard-gate';
};

export type PreviewDocument = {
  callId: string;
  recordingUrl: string;
  status: 'transcribing' | 'ready' | 'needs-key' | 'failed' | string;
  transcriptChat: string;
  summary: string;
  generatedAt: string;
  source: string;
  error?: string;
};

export type WorkshopRecord = {
  heldAt: string;
  informasjonAt?: string;
  iteratedAt: string;
  summary: WorkshopSummary | null;
  summaryHistory: WorkshopSummary[];
  notes: WorkshopNote[];
  iterationLog: WorkshopIterationLogEntry[];
  iterationMeeting: WorkshopIterationMeeting;
  heardFacts: WorkshopHeardFact[];
  goalActions?: WorkshopGoalAction[];
  deskEmails?: WorkshopDeskEmails;
  projectDocument?: WorkshopProjectDocument | null;
  transcriptEval?: WorkshopTranscriptEval | null;
};

export type DeveloperGoalKey = 'readyForPreview' | 'readyForDeployment' | 'iterationDone' | 'publish';

export type DeveloperGoals = {
  readyForPreview: boolean;
  readyForDeployment: boolean;
  iterationDone: boolean;
  publish: boolean;
};

export type DeveloperQa = {
  textOk: boolean;
  mediaOk: boolean;
  responsiveOk: boolean;
};

export type SalesNextAction = {
  id: string;
  goalKey: SalesGoalKey | 'afterSale';
  presetKey: SalesNextActionPreset;
  name: string;
  note: string;
  format: SalesActionFormat;
  dueAt: string;
  doneAt: string;
    createdAt: string;
    relativeToMeetingHours: number | null;
    sticky?: boolean;
    stickyAnchorId?: string;
    stickyOffsetMs?: number | null;
    sortIndex?: number | null;
    addToCalendar: boolean;
  calendarEventId: string;
  meetLink?: string;
  firefliesMeetingId?: string;
  firefliesInvitedAt?: string;
  firefliesLiveJoinedAt?: string;
  firefliesLiveJoinAttemptAt?: string;
  firefliesLiveJoinError?: string;
  completedByGoal?: boolean;
};

export type SalesProgression = {
  meetingHeld: boolean;
  step0AgreeMeetingTime: boolean;
  offerSent: boolean;
  checkIn1: boolean;
  checkIn2: boolean;
  contractSigned: boolean;
  paymentReceived: boolean;
  domainConnected: boolean;
  live: boolean;
};

export type DevelopmentItem = {
  id: string;
  salesClientId: string;
  siteId: string;
  businessName: string;
  contactPerson: string;
  contactEmail: string;
  contactPhone: string;
  meetingPlace: string;
  industry?: string;
  kundekort?: {
    product: 'asoldi' | 'ssu';
    productLabel: string;
    businessName: string;
    contactPerson: string;
    contactEmail: string;
    websiteEmail: string;
    contactPhone: string;
    industry: string;
    websiteDomain: string;
    orgNumber: string;
    meetingPlace: string;
    businessAddress: string;
    instagramUrl: string;
    facebookUrl: string;
    proffUrl: string;
    googleBusinessProfile: string;
    otherLinks: string[];
    notes: string;
  };
  clientBrief?: {
    short: string;
    full: string;
    generatedAt: string;
    source: string;
    ready: boolean;
  };
  product?: 'asoldi' | 'ssu';
  createdAt?: string;
  websiteDomain: string;
  notes: string;
  /** Agreed meeting time (ISO) when the sales client has one. */
  meetingAt?: string;
  /** Active next action from the sales card, shown on the compact developer card. */
  nextActionAt?: string;
  nextActionName?: string;
  nextActionFormat?: string;
  nextActionAddToCalendar?: boolean;
  salesGoalFilled?: number;
  contractSigned?: boolean;
  /** Time used for ranking: website due date after the contract is signed. */
  rankAt?: string;
  websiteDue?: {
    started: boolean;
    dueAt: string;
    weeks: number;
    override: boolean;
    label: string;
  };
  workshop?: WorkshopRecord | null;
  workshopHeldAt?: string;
  workshopSummary?: WorkshopSummary | null;
  iterationLog?: WorkshopIterationLogEntry[];
  iterationMeeting?: WorkshopIterationMeeting | null;
  hasIterationMeeting?: boolean;
  iterationTranscript?: string;
  previewDocument?: PreviewDocument | null;
  /** MyPhoner booker wav, else previewDocument.recordingUrl. Played in Kundedata. */
  latestRecordingUrl?: string;
  developerQa?: DeveloperQa;
  developerGoals?: DeveloperGoals;
  offerTierId?: string;
  offerCustom?: boolean;
  portalUserId?: string;
  makerRun: SalesMakerRunMeta | null;
  developerOwnerId?: string;
  developerHandoff?: DeveloperHandoff | null;
  publicPreviewUrl?: string;
  websiteImport: SalesWebsiteImportMeta | null;
  hubSite?: SalesClient['hubSite'] | null;
  siteKey: string;
  development: SalesDevelopment;
};

export type SalesReminders = {
  thankYouSentAt: string;
  reminder3dAt?: string;
  reminder3dSentAt?: string;
  reminder24hAt: string;
  reminder24hSentAt: string;
  reminder1hAt: string;
  reminder1hSentAt: string;
  skipDueToShortNotice: boolean;
};

export type SalesSender = {
  name: string;
  fullName: string;
  fromEmail: string;
  from: string;
  replyTo: string;
  /** Formatted for display ("+47 923 31 098"); '' when the rep has no number yet. */
  phone?: string;
};

export type SalesCalendarMeta = {
  eventId: string;
  htmlLink: string;
  meetLink: string;
  confirmedMeetLink?: string;
  calendarId: string;
  accountKey: string;
  googleEmail?: string;
  syncedAt: string;
  guestInvitedAt?: string;
  firefliesInvitedAt?: string;
  firefliesLiveJoinedAt?: string;
  firefliesLiveJoinAttemptAt?: string;
  firefliesLiveJoinError?: string;
  inviteSequence?: number;
};

export type SalesWebsiteImportMeta = {
  importedAt: string;
  publishedAt?: string;
  sourceRunId: string;
  sourceStep: string;
  sourceBaseUrl: string;
  siteFolder: string;
  importRoot: string;
  previewUrl: string;
  previewSlug?: string;
  publicUrl?: string;
  publicPreviewPublishedAt?: string;
};

export type SalesMakerRunMeta = {
  runId: string;
  dashboardUrl: string;
  previewUrl: string;
  latestReadyStep: string;
  latestStepStatus: string;
  intakeStatus?: string;
  exportPath: string;
  statusUpdatedAt: string;
  fieldsSyncedAt?: string;
  industry: string;
  createdAt: string;
  templateSetId?: string;
  steps?: Record<string, string>;
  step2Substeps?: Record<string, string>;
  language?: { confirmed: boolean; code: string };
  cms?: string;
  customSite?: { exists: boolean; previewPath: string };
  productionDomain?: string;
  websiteDomain?: string;
  clientBundleId?: string;
  quickFillCompletedAt?: string;
  mediaGatherCompletedAt?: string;
};

export type DeveloperHandoff = {
  status: '' | 'waiting-upload' | 'ready';
  fromOwnerId: string;
  toOwnerId: string;
  runId: string;
  requestedAt: string;
  uploadedAt: string;
  fileName: string;
};

export type DeveloperOwnerOption = {
  accountKey: string;
  username: string;
  name: string;
};

export type SalesArchiveMeta = {
  archivedAt: string;
  reason: string;
};

export type SalesClientDetails = {
  instagramUrl: string;
  facebookUrl: string;
  proffUrl: string;
  otherLinks: string;
  googleBusinessProfile: string;
  emailCustomNeed: string;
  editEmailBeforeSend?: boolean;
  meetingQuote?: {
    tierId: string;
    customMode: boolean;
    oneTime: boolean;
    pages: number;
    selected: string[];
    oneTimeAddOns: string[];
    customSections: string;
    startDate: string;
    productNotes?: string;
    productGoal: string;
    identity: string;
    altQuote?: {
      tierId: string;
      customMode: boolean;
      oneTime: boolean;
      pages: number;
      selected: string[];
      oneTimeAddOns: string[];
    } | null;
    activeOfferIndex?: 0 | 1;
  };
};

export type SalesMyphonerMeta = {
  leadId: string;
  leadIds: string[];
  listId: string;
  listName: string;
  leadResourceUrl: string;
  winnerCategory: string;
  winnerComment: string;
  lastWinnerWebhookAt: string;
  lastRecordingWebhookAt: string;
  latestEventAt: string;
  latestCallId: string;
  latestCallStartedAt: string;
  latestCallDurationSeconds: number;
  latestCallUserEmail: string;
  bookedByEmail?: string;
  bookedByName?: string;
  bookedAt?: string;
  latestCallDestinationNumber: string;
  latestRecordingUrl: string;
  latestRecordingSyncReason: string;
};

export type SalesProduct = 'asoldi' | 'ssu';

/** lib/fireflies-recording-state.js RECORDING_STATES: what happened to one booked meeting's recording. */
export type FirefliesRecordingState =
  | 'scheduled'
  | 'dispatched'
  | 'recording'
  | 'ended'
  | 'not-admitted'
  | 'missing'
  | 'empty'
  | 'declined';

/** `recording` on a live: placeholder row (null on ordinary transcript rows). */
export type SalesMeetingRecording = {
  state: FirefliesRecordingState;
  message?: string;
  attempts?: number;
  dispatchedAt?: string;
  verifiedAt?: string;
  lastSeenAt?: string;
  endedAt?: string;
  missingAt?: string;
  alertedAt?: string;
  checkedAt?: string;
  ffMeetingId?: string;
  sessionKey?: string;
};

/** client.liveRecordings: one booked online slot from 30 minutes before start to 2 hours after its end. */
export type SalesLiveRecording = {
  slotKey: string;
  kind: 'sales' | 'workshop' | 'iteration' | 'action';
  startAt: string;
  meetLink: string;
  state: FirefliesRecordingState;
  attempts: number;
  lastAttemptAt: string;
  verifiedAt: string;
  message: string;
  nextAttemptAt: string;
  canResend: boolean;
  sessionKey: string;
  title: string;
  lastSeenAt: string;
  hasTranscript: boolean;
};

export type SalesClientMeeting = {
  meetingId: string;
  title: string;
  when: string;
  startedAt: string;
  durationMinutes: number | '';
  meetLink?: string;
  transcriptUrl: string;
  videoUrl: string;
  confidence: 'high' | 'medium' | 'low' | 'manual';
  score: number;
  reasons: string[];
  summary: string;
  actionItems: string[];
  hasTranscript: boolean;
  liveJoinedAt?: string;
  source?: string;
  linkedAt: string;
  linkedBy: string;
  forSalesMeeting?: boolean;
  purpose?: 'sales' | 'workshop' | 'iteration' | 'demo' | '';
  hasVideo?: boolean;
  /** Booked slot the row belongs to: sales:<ms>, workshop:<ms>, iteration:<ms> or action:<id>. */
  slotKey?: string;
  recording?: SalesMeetingRecording | null;
  /** A live: row that stands in for a booked meeting until its real recording arrives. */
  placeholder?: boolean;
  /** Set on a shorter or empty copy of another recording of the same meeting (that one's meetingId). */
  duplicateOf?: string;
  /** The stored copy is Fireflies' live captions (the meeting is on, or the finished copy has not come yet). */
  partial?: boolean;
  /** Fireflies finished this recording and nothing was said ("tomt opptak"). */
  emptyFinal?: boolean;
  /** The transcript is still on its way (never true for ever: false once Fireflies is done or gave up). */
  pendingTranscript?: boolean;
  /** Sentences in the stored copy ('' when nobody counted). */
  sentenceCount?: number | '';
};

export type OfferProduct = {
  id: string;
  kind: 'tier' | 'custom';
  tierId: string;
  name: string;
  pages: number;
  includes: string[];
  note: string;
  priceExMva: number;
  deliveryWeeks: number;
  deliveryWorkDays?: number;
};

export type OfferAlternative = {
  products: OfferProduct[];
  billing: 'once' | 'month';
  oneTimeFees: { name: string; price: number }[];
  tierId: string;
};

export type OfferContractSummary = {
  title: string;
  products: OfferProduct[];
  monthlyExMva: number;
  deliveryWeeks: number;
  deliveryWorkDays?: number;
  extraTerms: string[];
  scopeSummary: string;
};

export type SalesOfferStatus = 'draft' | 'review-requested' | 'verified' | 'sent';

export type SalesOffer = {
  id: string;
  salesClientId: string;
  ownerId: string;
  createdBy: string;
  status: SalesOfferStatus;
  reviewRequested: boolean;
  tierId: string;
  /** Rep absorbed the VAT: listed prices are what the client pays incl. 25 % MVA (default false = MVA on top). */
  mvaIncluded: boolean;
  email: { subject: string; preheader: string; html: string };
  /** Empty fields fall back to the client card. contactEmail is the Til override. */
  party?: {
    businessName: string;
    orgNumber: string;
    address: string;
    contactPerson: string;
    contactEmail: string;
  };
  products: OfferProduct[];
  /** Alternative packages (Tilbud 1 / Tilbud 2). Length 1 or 2. products/tierId stay Tilbud 1. */
  alternatives?: OfferAlternative[];
  /** Set after the client picks Tilbud 1 or 2 on the portal. */
  chosenOfferIndex?: 0 | 1 | null;
  contract: { summary: OfferContractSummary | null; generatedAt: string; pdfPath: string };
  meetingId: string;
  meetingIds?: string[];
  meetingSource?: '' | 'manual';
  adminNote: string;
  clientIntent?: {
    headline: string;
    wants: string[];
    plan: string;
    notes: string;
    goal: string;
    identity: string;
    customSections: string;
    uncertainties: string[];
    source: 'ai' | 'fallback';
    sourceHash: string;
    generatedAt: string;
  } | null;
  history: { at: string; by: string; action: string; note: string }[];
  reviewRequestedAt: string;
  verifiedAt: string;
  verifiedBy: string;
  previewHash: string;
  previewedAt: string;
  sentAt: string;
  sentTo: string;
  sentBy: string;
  /** `contract` = sent during the meeting without the transcript letter. `full` = the offer e-mail. */
  sentContent?: '' | 'full' | 'contract';
  /** Preview/PDF language. Missing values are Norwegian. */
  contractLanguage?: 'nb' | 'en';
  letterApprovedAt?: string;
  delivery?: 'email' | 'portal' | 'both';
  websiteCode?: string;
  createdAt: string;
  updatedAt: string;
  /** Server-side presentation flags (presentOffer). */
  needsVerification?: boolean;
  canSend?: boolean;
  contractAvailable?: boolean;
  /** The rep approved a full preview of exactly the current content. */
  previewCurrent?: boolean;
  /** Template placeholders still left in the email (must be filled or deleted before sending). */
  placeholders?: string[];
};

/** A person besides the contact who gets the meeting invite. */
export type MeetingGuest = {
  email: string;
  name: string;
  addedBy: 'rep' | 'bot' | 'calendar';
  addedAt: string;
  invitedAt: string;
};

export type SalesClient = {
  id: string;
  /** Test-client flag: test client, left out of reports, Myphoner sync and social proof. */
  isTest?: boolean;
  product: SalesProduct;
  businessName: string;
  contactPerson: string;
  contactEmail: string;
  contactEmailError?: { message: string; at?: string; to?: string } | null;
  /** Account email on asoldi.com. Separate from the contact email used for meeting mail. */
  clientEmail?: string;
  /** Extra people on the calendar invite (the contact is not in this list). */
  meetingGuests?: MeetingGuest[];
  portalUserId?: string;
  portalBusinessId?: string;
  portalConnectedAt?: string;
  portalTierId?: string;
  /** Public website email. Empty means use contactEmail until the Maker draft adds another. */
  websiteEmail?: string;
  contactPhone: string;
  meetingPlace: string;
  /** 9-digit Norwegian org number (contract parties block). */
  orgNumber?: string;
  /** Registered business address for the contract; falls back to meetingPlace in the UI. */
  businessAddress?: string;
  /** Status of the client's current offer (joined server-side from sales-offers). */
  offerStatus?: SalesOfferStatus | '';
  industry: string;
  meetingMode: 'online' | 'in-person';
  meetingDurationMinutes: number;
  agreedTime: boolean;
  meetingAt: string;
  /** `sales` = written on the meeting action step; MyPhoner must not overwrite it. */
  meetingAtSource?: '' | 'sales' | 'myphoner';
  websiteDomain: string;
  notes: string;
  details: SalesClientDetails;
  /** Later AI identity text. Short on the developer card, full in Prosjektdokument. */
  clientBrief?: {
    short: string;
    full: string;
    generatedAt: string;
    source: string;
  } | null;
  /**
   * Checklist steps without a next-action row. readUpAt = "Les deg opp på kunden" done.
   * missed* = Møtte ikke opp / Skip for the meeting at missedMeetingAt; missedCalledAt = Ring for ny møtetid done.
   */
  salesPlaybook?: {
    readUpAt: string;
    missedKind?: '' | 'noShow' | 'skipped' | 'auto';
    missedAt?: string;
    missedMeetingAt?: string;
    missedCalledAt?: string;
    /** Last meeting time the client cancelled; declined* when that cancel was a declined calendar invite. */
    cancelledMeetingAt?: string;
    cancelledAt?: string;
    declinedMeetingAt?: string;
    declinedAt?: string;
  };
  myphoner: SalesMyphonerMeta;
  progression: SalesProgression;
  salesMigrations?: { meetingHeldOrphansV1?: boolean };
  nextActions: SalesNextAction[];
  /** Booked workshop clock. Not the offer startDate and not client.workshop. */
  workshopAction?: WorkshopAction | null;
  /** Held workshop, notes, developer summary, iteration. Not the booking. */
  workshop?: WorkshopRecord | null;
  previewDocument?: PreviewDocument | null;
  developerQa?: DeveloperQa;
  developerGoals?: DeveloperGoals;
  development?: SalesDevelopment;
  reminders: SalesReminders;
  calendar: SalesCalendarMeta;
  /** Fireflies meetings linked to this client (auto-matched or linked by admin). */
  meetings?: SalesClientMeeting[];
  /** Is Fireflies in each booked online meeting right now (lib/fireflies-live-sessions.js presentLiveRecordings). */
  liveRecordings?: SalesLiveRecording[];
  lockedOfferMeetingId?: string;
  websiteImport: SalesWebsiteImportMeta;
  makerRun: SalesMakerRunMeta;
  hubSite?: {
    siteKey: string;
    domain: string;
    id: string;
    createdAt: string;
    liveUrl?: string;
  };
  contractSignedAt?: string;
  /** When the contract PDF was sent. Checkup is due 24h after this, once Kontrakt is checked. */
  contractSentAt?: string;
  /** `contract` = Signer nå (letter still in Tilbud). `full` = whole offer already mailed. */
  offerSentContent?: '' | 'full' | 'contract';
  offerLetterApprovedAt?: string;
  offerLetterFilledAt?: string;
  inboxBot?: {
    /** Staff may accept a signed contract from the inbox only while this is true. */
    contractAccept?: boolean;
    pendingContracts: number;
    stagedElements: number;
    signed?: {
      fileName: string;
      receivedAt: string;
      summary: string;
      status: string;
      signedVerdict?: string;
    } | null;
    contracts: {
      id: string;
      fileName: string;
      receivedAt: string;
      summary: string;
      from: string;
      subject: string;
      status: string;
      signedVerdict?: string;
      signedScore?: number;
      signedReasons?: string[];
    }[];
    elements?: {
      id: string;
      receivedAt: string;
      summary: string;
      from: string;
      subject: string;
      status: string;
      buckets: string[];
    }[];
    /** Client mails from the last week the bot left for a rep to answer. */
    needsHuman?: number;
    /** Bot handling of the client's mails, newest first (max 8). */
    activity?: {
      id: string;
      /** Write row (`sales_book`, `sales_cancel`, `silent`, …) or the categorized mail kind. */
      kind: string;
      /** `applied` | `logged` | `needs_human` | `skipped` | `unmatched`. */
      status: string;
      intent?: string;
      /** e.g. `stage:offer`, `stage:signature`, `stage:won`, `stage:off`, `question:contract`, `unclear`. */
      reason?: string;
      stage?: string;
      summary?: string;
      subject?: string;
      receivedAt?: string;
      /** True for the bot's decision on a client mail, a decline or a bounce (shown in the card log). */
      cardLog?: boolean;
      /** The client's new words (trimmed). */
      text?: string;
      /** What the bot sent the client, and when. */
      replyText?: string;
      repliedAt?: string;
    }[];
    /** Newest bounce in the last 14 days: a mail to this address did not arrive. */
    bounce?: { address: string; receivedAt: string } | null;
  };
  websiteDueOverride?: string;
  websiteDeliveryWeeks?: number;
  status: 'active' | 'not-sold' | 'secondary';
  /** Saved when a rep marks Secondary: redesign, consulting, video, email, or social. */
  secondaryInterest?: string;
  ownerId?: string;
  /** Set when admin assigns the card to a sales: owner. "Ny" shows for 24 hours. */
  assignedToRepAt?: string;
  archive: SalesArchiveMeta;
  createdAt: string;
  updatedAt: string;
};

export const DEFAULT_FEATURES: Features = {
  users: true,
  analytics: false,
  ecommerce: false,
  blog: false,
  socialSync: false,
  emailMarketing: false,
  general: false,
};

export const WEBSITE_PLAN_OPTIONS: { id: WebsitePlanId; name: string }[] = [
  { id: 'tier-1-standard', name: 'Tier 1: Standard' },
  { id: 'tier-2-seo', name: 'Tier 2: SEO' },
  { id: 'tier-3-ecommerce', name: 'Tier 3: Nettbutikk' },
  { id: 'custom', name: 'Custom' },
];

export const CATALOG_TYPE_OPTIONS: { id: EcommerceCatalogType; name: string }[] = [
  { id: 'menu', name: 'Menu (groups, allergens)' },
  { id: 'tiers', name: 'Tiers (plans, bullets, CTA)' },
  { id: 'normal', name: 'Normal products (categories, subtitle)' },
];

export function featuresFromPlan(planId: WebsitePlanId): Features {
  switch (planId) {
    case 'tier-2-seo':
      return { users: true, analytics: true, ecommerce: false, blog: true, socialSync: true, emailMarketing: true, general: false };
    case 'tier-3-ecommerce':
      return { users: true, analytics: true, ecommerce: true, blog: true, socialSync: true, emailMarketing: true, general: true };
    case 'custom':
      return { ...DEFAULT_FEATURES };
    case 'tier-1-standard':
    default:
      return { ...DEFAULT_FEATURES };
  }
}

export const SITE_PAGES = [
  { path: '/', label: 'Home' },
  { path: '/pricing', label: 'Pricing' },
  { path: '/about', label: 'About' },
  { path: '/booking', label: 'Booking' },
  { path: '/clients', label: 'Clients' },
  { path: '/services/web-development', label: 'Web Development' },
  { path: '/services/social-media', label: 'Social Media Marketing' },
  { path: '/services/email-marketing', label: 'Email Marketing' },
  { path: '/services/photo-video', label: 'Photo & Video' },
  { path: '/1000kr', label: '1000kr' },
  { path: '/bli-ansatt', label: 'Bli ansatt' },
  { path: '/login', label: 'Login' },
  { path: '/møte-booker', label: 'Møte booker' },
];

export type EmployeeChecklist = {
  contractSent: boolean;
  contractSigned: boolean;
  oneWeekMeeting: boolean;
  monthlyReview: boolean;
  systemAccessGranted: boolean;
  personalDetailsReceived: boolean;
};

export type EmployeeNote = {
  id: string;
  content: string;
  createdAt: string;
  createdBy: string;
};

export type EmployeeStats = {
  totalCalls: number;
  meetingsBooked: number;
  hoursCalled: number;
  conversionRate: number;
  lastSyncDate: string;
};

export type EmployeePayment = {
  hourlyRate: number;
  commissionPerMeeting: number;
  totalOwed: number;
  lastPaymentDate: string;
  nextPayday: string;
  paymentMethod: 'bank' | 'other';
  bankAccount: string;
};

export type EmployeeWorker = {
  id: string;
  name: string;
  email: string;
  role: 'caller' | 'admin' | 'other';
  status: 'active' | 'inactive' | 'onboarding';
  startDate: string;
  avatarUrl?: string;
  contractUrl?: string;
  wordpressId?: number | null;
  wordpressCreatedAt?: string;
  checklist: EmployeeChecklist;
  myphonerStats: EmployeeStats;
  paymentInfo: EmployeePayment;
  notes: EmployeeNote[];
  createdAt: string;
  updatedAt: string;
};

export type EmployeeDashboardStats = {
  totalWorkers: number;
  activeWorkers: number;
  totalMeetingsThisMonth: number;
  totalHoursThisMonth: number;
  totalOwedThisMonth: number;
  daysUntilPayday: number;
  isOverdue: boolean;
  pendingOnboarding: number;
};
