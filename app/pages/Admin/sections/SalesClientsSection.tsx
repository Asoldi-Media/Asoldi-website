import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  ArchiveX,
  Calendar,
  ChevronDown,
  Copy,
  ExternalLink,
  FileText,
  Filter,
  Gift,
  Layers,
  Loader2,
  LogOut,
  Mail,
  MapPin,
  MonitorSmartphone,
  Pencil,
  Phone,
  Plus,
  ShieldCheck,
  Search,
  SkipForward,
  Tag,
  Trash2,
  Undo2,
  UserRound,
  Users,
  UserX,
  Volume2,
  X,
} from 'lucide-react';
import { API, salesAuthHeaders, type SalesClient, type SalesGoalKey, type SalesProduct } from '../shared';
import { matchesClientSearchQuery, normalizeClientSearchText } from '../clientSearch';
import { MeetingNotesModal } from '../../sales/MeetingNotesModal';
import { SalesOfferComposer } from '../../sales/SalesOfferComposer';
import { SalesFlowSteps } from '../../sales/SalesFlowSteps';
import { SalesScriptsDock } from '../../sales/SalesScriptsDock';
import { offerMissingFields, offerReadinessMessage } from '../../../../lib/offer-readiness.js';
import { SalesGoalTimeline } from './SalesGoalTimeline';
import { MeetingGuestsEditor } from './MeetingGuestsEditor';
import { InboxPills, SignedContractPill } from './InboxBotPanel';
import { SalesFocusBoard, type SalesFocusCategoryId } from './SalesFocusBoard';
import { SalesNextUp } from './SalesNextUp';
import { statusMapFor } from '../../../../lib/sales-next-up-view.js';
import { ClientSalesLog } from './ClientSalesLog';
import { SalesCalendarWeek } from './SalesCalendarWeek';
import { BookerRecordingPlayer } from '../../developer/DeveloperKundedata';
import { WorkshopIterationLog } from './WorkshopIterationLog';
import {
  clientIsSalesWin,
  classifySalesPipelineState,
  countSalesPipelineStates,
  formatActionFormatLabel,
  getActiveNextAction,
  getCalendarNextAction,
  getClientNextActionMs,
  salesGoalFilledCount,
  groupSalesClientsByNextAction,
  confirmationSendGaps,
  clientNeedsConfirmationSend,
  clientIsNewlyAssigned,
  clientMeetingAtIso,
  SALES_PIPELINE_STATES,
  SECONDARY_INTEREST_STATES,
  normalizeSecondaryInterest,
  secondaryInterestLabel,
  clientMatchesMeetingModeFilter,
  clientNextActionInDateRange,
  SALES_ACTION_TIMEZONE,
} from '../../../../lib/sales-next-actions.js';
import { salesBookingFacts } from '../../../../lib/sales-booking-facts.js';
import {
  clientHasProductNotes,
  defaultSalesFocusCategory,
  groupSalesFocusQueues,
  normalizeSalesFocusCategory,
  salesFocusCategoriesFor,
  salesFocusEntries,
  salesMissedMeeting,
} from '../../../../lib/sales-playbook.js';
import { calendarDurationForMode } from '../../../../lib/sales-meeting-duration.js';
import { GOOGLE_CALENDAR_OAUTH_EVENT } from '../../../../lib/google-calendar-oauth-ui.js';
import { expireFatCookies } from '../../../lib/expire-fat-cookies';
import {
  clientHasPublicPreviewSnapshot,
  getPublicClientContractUrl,
  getPublicClientPreviewUrl,
  useWebsiteMakerBaseUrl,
} from '../../sales/websiteMaker';
import type { MeetingQuoteState } from '../../sales/websitePricing';
import { WEBSITE_TIERS, formatMonthlyPrice } from '../../../../lib/website-tiers.js';
import { TestFlagToggle } from './TestFlagToggle';
import { SalesPlanCard } from './SalesPlanCard';
import { FirefliesKnockStrip, useKnockTitle } from './FirefliesKnockStrip';
import { FirefliesLiveChip, FirefliesLiveStatus } from './FirefliesLiveStatus';
import { RecordingChip } from './MeetingRecordingControls';
import { MissingRecordingsPanel } from './MissingRecordingsPanel';
import {
  freshClientIsStale,
  knockingMeetings,
  liveRecordingsOf,
  mergeFreshClient,
  salesRecordingSummary,
} from './firefliesRecording';
import { useLiveRecordingRefresh } from './useLiveRecordingRefresh';
import type { MissingRecordingRow } from '../../sales/emailApi';
import 'leaflet/dist/leaflet.css';

type WebsiteOffer = {
  id: string;
  code: string;
  salesClientId: string;
  planId: string;
  planName: string;
  price: string;
  note: string;
  businessName: string;
  previewUrl: string;
  targetUserId: string;
  targetEmail: string;
  claimed: boolean;
  claimedAt: string;
  createdAt: string;
};

type ClientUserResult = {
  userId: string;
  email: string;
  name: string;
  businessName: string;
};

const OFFER_TIERS = WEBSITE_TIERS.map((tier) => ({
  id: tier.id,
  name: tier.name,
  price: formatMonthlyPrice(tier.monthlyExMva),
}));
const SALES_MAP_DEFAULT_CENTER: [number, number] = [63.4305, 10.3951];
const SALES_MAP_DEFAULT_ZOOM = 5;
const SALES_COMPACT_PREVIEW = 6;
const SALES_CARD_SELECTED = 'sales-client-card-selected border-[#FF5B00] ring-2 ring-[#FF5B00]/25';
const SALES_LIST_CACHE_KEY = 'asoldi-sales-list-v1';
const SALES_BUCKETS_STORAGE_KEY = 'asoldi-sales-timeline-collapsed-v2';
const SECONDARY_INTEREST_PRIMARY = SECONDARY_INTEREST_STATES.filter((state) => state.group === 'primary');
const SECONDARY_INTEREST_MORE = SECONDARY_INTEREST_STATES.filter((state) => state.group === 'secondary');
const DEFAULT_SALES_BUCKETS_COLLAPSED: Record<string, boolean> = {
  awaitingRep: true,
  recentPastDue: true,
  upcoming: true,
  pastDue: true,
  noNextAction: true,
  archived: true,
  wins: true,
};

type SalesHeaderPanel = 'filter' | 'calendar' | 'map' | null;

type SalesListCache = {
  clients: SalesClient[];
  products: { asoldi: number; ssu: number };
};

function readSalesListCache(): SalesListCache | null {
  try {
    const parsed = JSON.parse(sessionStorage.getItem(SALES_LIST_CACHE_KEY) || '');
    if (!Array.isArray(parsed?.clients) || !parsed.clients.length) return null;
    return {
      clients: parsed.clients as SalesClient[],
      products: {
        asoldi: Number(parsed.products?.asoldi) || 0,
        ssu: Number(parsed.products?.ssu) || 0,
      },
    };
  } catch {
    return null;
  }
}

function writeSalesListCache(clients: SalesClient[], products: { asoldi: number; ssu: number }) {
  try {
    sessionStorage.setItem(SALES_LIST_CACHE_KEY, JSON.stringify({ clients, products, at: Date.now() }));
  } catch {
    // Ignore quota / private-mode failures.
  }
}

function salesIsMobileViewport() {
  return typeof window !== 'undefined' && window.matchMedia('(max-width: 767px)').matches;
}

type CalendarStatus = {
  configured: boolean;
  connected: boolean;
  calendarId: string;
  redirectUri: string;
  tokenUpdatedAt: string;
  accountKey?: string;
  googleEmail?: string;
  googleName?: string;
  loginRole?: string;
  loginUsername?: string;
  loginAccountKey?: string;
  /** The login granted meetings.space.settings, so the hub can open its Meet rooms (missing on older hubs). */
  meetSettingsScope?: boolean;
};

const MEET_SCOPE_PROMPT = 'Koble til Google på nytt og huk av for Google Meet-tilgang, så kan huben åpne møterommene for Fireflies.';

/** Connected, but without the Meet permission: the hub cannot open rooms, so Fireflies may wait in the lobby. */
function calendarNeedsMeetScope(status: CalendarStatus | null) {
  return Boolean(status?.connected) && status?.meetSettingsScope === false;
}

function calendarChipLabel(status: CalendarStatus | null) {
  if (!status?.connected) return 'Kalender';
  const email = String(status.googleEmail || '').trim();
  if (!email) return 'Kalender';
  return email.split('@')[0] || 'Kalender';
}

type CalendarConnectSnapshot = {
  connected: boolean;
  tokenUpdatedAt: string;
  googleEmail: string;
};

type GoogleCalendarOAuthMessage = {
  type: string;
  connected?: boolean;
  googleEmail?: string;
  googleName?: string;
  tokenUpdatedAt?: string;
  error?: string;
};

const GOOGLE_CALENDAR_CONNECT_POLL_MS = 1200;
const GOOGLE_CALENDAR_CONNECT_MAX_MS = 120_000;

function isGoogleCalendarOAuthMessage(data: unknown): data is GoogleCalendarOAuthMessage {
  return Boolean(data && typeof data === 'object' && (data as { type?: string }).type === GOOGLE_CALENDAR_OAUTH_EVENT);
}

function calendarStatusLooksUpdated(snapshot: CalendarConnectSnapshot, next: CalendarStatus | null | undefined) {
  if (!next?.connected) return false;
  if (!snapshot.connected) return true;
  return String(next.tokenUpdatedAt || '') !== snapshot.tokenUpdatedAt
    || String(next.googleEmail || '') !== snapshot.googleEmail;
}

type SalesOwnerOption = {
  accountKey: string;
  username: string;
  name: string;
};

type MeetingMapPin = {
  clientId: string;
  businessName: string;
  contactPerson: string;
  meetingPlace: string;
  locationSource?: 'address' | 'businessName';
  meetingAt: string;
  meetingMode?: 'online' | 'in-person';
  status?: 'active' | 'not-sold' | 'secondary';
  latitude: number;
  longitude: number;
};

type Props = {
  onLogout?: () => void;
  showScriptsDock?: boolean;
  /** When false the section is hidden but kept mounted. Retry a failed load when it becomes true. */
  active?: boolean;
};

type SalesFormState = {
  product: SalesProduct;
  businessName: string;
  contactPerson: string;
  contactEmail: string;
  websiteEmail: string;
  contactPhone: string;
  meetingPlace: string;
  orgNumber: string;
  businessAddress: string;
  industry: string;
  meetingMode: 'online' | 'in-person';
  websiteDomain: string;
  notes: string;
  instagramUrl: string;
  facebookUrl: string;
  proffUrl: string;
  otherLinks: string;
  googleBusinessProfile: string;
  extraFacts: Array<{ id: string; label: string; value: string }>;
};

const INITIAL_FORM: SalesFormState = {
  product: 'asoldi',
  businessName: '',
  contactPerson: '',
  contactEmail: '',
  websiteEmail: '',
  contactPhone: '',
  meetingPlace: '',
  orgNumber: '',
  businessAddress: '',
  industry: '',
  meetingMode: 'online',
  websiteDomain: '',
  notes: '',
  instagramUrl: '',
  facebookUrl: '',
  proffUrl: '',
  otherLinks: '',
  googleBusinessProfile: '',
  extraFacts: [],
};

function clientCardSnapshot(form: SalesFormState, websiteEmailTouched: boolean) {
  return JSON.stringify({
    product: form.product,
    businessName: form.businessName.trim(),
    contactPerson: form.contactPerson.trim(),
    contactEmail: form.contactEmail.trim(),
    websiteEmail: websiteEmailTouched ? form.websiteEmail.trim() : '',
    contactPhone: form.contactPhone.trim(),
    meetingPlace: form.meetingPlace.trim(),
    orgNumber: form.orgNumber.trim(),
    businessAddress: form.businessAddress.trim(),
    industry: form.industry.trim(),
    meetingMode: form.meetingMode,
    websiteDomain: form.product === 'ssu' ? '' : form.websiteDomain.trim(),
    notes: form.notes.trim(),
    instagramUrl: form.instagramUrl.trim(),
    facebookUrl: form.facebookUrl.trim(),
    proffUrl: form.proffUrl.trim(),
    otherLinks: form.otherLinks.trim(),
    googleBusinessProfile: form.googleBusinessProfile.trim(),
    extraFacts: form.extraFacts,
  });
}

function normalizeSalesProduct(value: unknown): SalesProduct {
  return String(value || '').trim().toLowerCase() === 'ssu' ? 'ssu' : 'asoldi';
}

function isSsuClient(client: Pick<SalesClient, 'product'> | null | undefined) {
  return normalizeSalesProduct(client?.product) === 'ssu';
}

function promptSkipMeetingNote() {
  const written = window.prompt('Skriv i Notater hvorfor møtet hoppes over.', '');
  if (written == null) return null;
  const line = written.trim();
  if (!line) {
    window.alert('Skriv noe i Notater før du hopper over.');
    return null;
  }
  return line;
}

function parseDetails(details: Record<string, unknown> | undefined) {
  const safe = details && typeof details === 'object' ? details : {};
  return {
    instagramUrl: String(safe.instagramUrl || ''),
    facebookUrl: String(safe.facebookUrl || ''),
    proffUrl: String(safe.proffUrl || ''),
    otherLinks: String(safe.otherLinks || ''),
    googleBusinessProfile: String(safe.googleBusinessProfile || ''),
  };
}

// proff.no company URLs carry the 9-digit org number as a path segment
// (`/selskap/<slug>/<sted>/<bransje>/<orgnr>` or `/organisasjon/<orgnr>`), so the
// Kontraktdata block can be pre-filled straight from the link the rep already pasted.
function proffUrlFromOrgNumber(orgNumber = '') {
  const digits = String(orgNumber || '').replace(/\D+/g, '');
  return digits.length === 9 ? `https://www.proff.no/selskap/x/x/x/${digits}` : '';
}

function extractOrgNumberFromProffUrl(value = '') {
  const raw = String(value || '').trim();
  if (!raw) return '';
  let parsed: URL;
  try {
    parsed = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return '';
  }
  if (!parsed.host.toLowerCase().includes('proff.no')) return '';
  const segments = parsed.pathname
    .split('/')
    .map((entry) => entry.trim())
    .filter(Boolean);
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    if (/^\d{9}$/.test(segments[i])) return segments[i];
  }
  const queryOrg = String(
    parsed.searchParams.get('orgnr')
    || parsed.searchParams.get('organisasjonsnummer')
    || parsed.searchParams.get('q')
    || ''
  ).replace(/\D+/g, '');
  return queryOrg.length === 9 ? queryOrg : '';
}

function salesMeetLink(client: {
  meetingMode?: string;
  calendar?: {
    meetLink?: string;
    confirmedMeetLink?: string;
    organizerEmail?: string;
    googleEmail?: string;
  } | null;
}) {
  if (client?.meetingMode !== 'online') return '';
  const link = String(client?.calendar?.confirmedMeetLink || client?.calendar?.meetLink || '').trim();
  if (!/^https:\/\/meet\.google\.com\/[a-z0-9]{3}-[a-z0-9]{4}-[a-z0-9]{3}/i.test(link)
    && !/^https:\/\/meet\.google\.com\/[a-z0-9-]{10,}/i.test(link)) return '';
  return link;
}

function durationForMode(mode: 'online' | 'in-person') {
  return calendarDurationForMode(mode);
}

function SalesGoalProgressIcon({ filled }: { filled: number }) {
  const count = Math.max(0, Math.min(3, filled));
  return (
    <span
      className="inline-flex h-[1em] w-[1.1em] flex-col justify-center gap-px shrink-0 self-center text-sm"
      title={`${count} av 3`}
      aria-label={`${count} av 3 mål`}
    >
      {[2, 1, 0].map((level) => {
        const on = count > level;
        return (
          <span
            key={level}
            className={`block min-h-0 flex-1 rounded-full ${
              on ? 'bg-[#FF5B00]' : 'bg-neutral-500'
            }`}
          />
        );
      })}
    </span>
  );
}

function formatWhen(value = '') {
  if (!value) return 'Not agreed yet';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('nb-NO');
}

function formatNextActionWhen(value = '') {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('nb-NO', {
    timeZone: SALES_ACTION_TIMEZONE,
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

function formatBookingWhen(value = '') {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('nb-NO', {
    timeZone: 'Europe/Oslo',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

function formatDateTime(value = '') {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('nb-NO');
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/i;

function normalizeEmail(value = '') {
  return String(value || '').trim().toLowerCase();
}

function isTestLikeEmail(value = '') {
  const email = normalizeEmail(value);
  if (!email) return false;
  if (/(?:^|@)(?:example\.com|example\.org|example\.net|test\.com|mailinator\.com)$/i.test(email)) return true;
  const [localPart = ''] = email.split('@');
  return /(?:^|[-_.])(test|demo|sample|fake|qa|no-?reply|noreply)(?:[-_.]|\d|$)/i.test(localPart);
}

function buildRecordingProxyUrl(clientId = '') {
  const id = String(clientId || '').trim();
  if (!id) return '';
  return `${API}/admin/sales/${encodeURIComponent(id)}/recording`;
}

function pinStyleFor(pin: MeetingMapPin) {
  if (pin.status === 'not-sold') {
    return { color: '#9ca3af', fillColor: '#6b7280' };
  }
  if (pin.status === 'secondary') {
    return { color: '#c084fc', fillColor: '#a855f7' };
  }
  if (pin.meetingMode === 'online') {
    return { color: '#60a5fa', fillColor: '#3b82f6' };
  }
  return { color: '#ff7a2f', fillColor: '#FF5B00' };
}

function offsetOverlappingPin(lat: number, lng: number, indexAtCell: number): [number, number] {
  if (indexAtCell <= 0) return [lat, lng];
  const angle = indexAtCell * 2.399;
  const radius = 0.00018 * Math.ceil(indexAtCell / 6);
  return [lat + Math.cos(angle) * radius, lng + Math.sin(angle) * radius];
}

function escapeHtml(value = '') {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function salesStepBlockedReason(client: SalesClient, key: SalesGoalKey, fastTrack = false) {
  if (key === 'offerSent' && !client.progression?.meetingHeld) return 'Marker møtet hatt først';
  if (key === 'contractSigned') {
    if (fastTrack) return '';
    if (!client.progression?.meetingHeld) return 'Marker møtet hatt først';
    if (!client.progression?.offerSent) return 'Marker sendt tilbud først';
  }
  if (key === 'paymentReceived' && !client.progression?.contractSigned) return 'Marker kontrakt signert først';
  return '';
}

function isValidClientEmail(value = '') {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || '').trim());
}

export function SalesClientsSection({ onLogout, showScriptsDock = false, active = true }: Props) {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const flowClientId = searchParams.get('flow') || '';
  const flowStepNumber = Number(searchParams.get('step') || '1');
  const flowStep: 1 | 2 | 3 = flowStepNumber === 2 || flowStepNumber === 3 ? flowStepNumber : 1;
  const focusCategory = searchParams.get('kategori') || '';
  const cachedList = readSalesListCache();
  const [clients, setClients] = useState<SalesClient[]>(() => cachedList?.clients || []);
  const [productCounts, setProductCounts] = useState<{ asoldi: number; ssu: number }>(() => (
    cachedList?.products || { asoldi: 0, ssu: 0 }
  ));
  const [productBracket, setProductBracket] = useState<SalesProduct>('asoldi');
  const [calendarStatus, setCalendarStatus] = useState<CalendarStatus | null>(null);
  const [calendarConnecting, setCalendarConnecting] = useState(false);
  const [isSalesAdmin, setIsSalesAdmin] = useState(false);
  const [salesOwners, setSalesOwners] = useState<SalesOwnerOption[]>([]);
  const [assigningOwnerId, setAssigningOwnerId] = useState<string | null>(null);
  const [selectedClientIds, setSelectedClientIds] = useState<string[]>([]);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkAssignOwnerId, setBulkAssignOwnerId] = useState('');
  const [sendingMailKey, setSendingMailKey] = useState<string | null>(null);
  const [meetOpeningId, setMeetOpeningId] = useState('');
  const [loading, setLoading] = useState(() => !cachedList);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [clientSearchInput, setClientSearchInput] = useState('');
  const [clientSearchQuery, setClientSearchQuery] = useState('');
  const [ownerFilter, setOwnerFilter] = useState('');
  const [pipelineFilter, setPipelineFilter] = useState('');
  const [meetingModeFilter, setMeetingModeFilter] = useState('');
  const [nextActionFromDate, setNextActionFromDate] = useState('');
  const [nextActionToDate, setNextActionToDate] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<SalesFormState>(INITIAL_FORM);
  const [websiteEmailTouched, setWebsiteEmailTouched] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [showMailActionsId, setShowMailActionsId] = useState<string | null>(null);
  const [deletingArchivedId, setDeletingArchivedId] = useState<string | null>(null);
  const [progressBusyKey, setProgressBusyKey] = useState<string | null>(null);
  const [nextActionBusyId, setNextActionBusyId] = useState<string | null>(null);
  const [readUpBusyId, setReadUpBusyId] = useState<string | null>(null);
  const [collapsedBuckets, setCollapsedBuckets] = useState<Record<string, boolean>>(() => {
    try {
      const raw = window.localStorage.getItem(SALES_BUCKETS_STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) as Record<string, boolean> : {};
      return { ...DEFAULT_SALES_BUCKETS_COLLAPSED, ...parsed };
    } catch {
      return { ...DEFAULT_SALES_BUCKETS_COLLAPSED };
    }
  });
  const [headerPanel, setHeaderPanel] = useState<SalesHeaderPanel>(null);
  const [productMenuOpen, setProductMenuOpen] = useState(false);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [peekCardIds, setPeekCardIds] = useState<Record<string, boolean>>({});
  const [mapMounted, setMapMounted] = useState(false);
  const [calendarPanelOpen, setCalendarPanelOpen] = useState(false);
  const [statusBusyId, setStatusBusyId] = useState<string | null>(null);
  const [secondaryPicker, setSecondaryPicker] = useState<{
    clientIds: string[];
    selected: string;
    label: string;
  } | null>(null);
  const { websiteMakerBaseUrl } = useWebsiteMakerBaseUrl();
  const [meetingNowMs, setMeetingNowMs] = useState(() => Date.now());
  const [meetingMapPins, setMeetingMapPins] = useState<MeetingMapPin[]>([]);
  const [meetingMapLoading, setMeetingMapLoading] = useState(false);
  const [meetingMapError, setMeetingMapError] = useState('');
  const [meetingMapUnresolvedCount, setMeetingMapUnresolvedCount] = useState(0);
  const [meetingMapPendingCount, setMeetingMapPendingCount] = useState(0);
  const [meetingMapMissingAddressCount, setMeetingMapMissingAddressCount] = useState(0);
  const [recordingBlobUrlByClient, setRecordingBlobUrlByClient] = useState<Record<string, string>>({});
  const [recordingOpenClientId, setRecordingOpenClientId] = useState<string | null>(null);
  const [recordingLoadingClientId, setRecordingLoadingClientId] = useState<string | null>(null);
  const [recordingErrorByClient, setRecordingErrorByClient] = useState<Record<string, string>>({});
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const [savingNoteId, setSavingNoteId] = useState<string | null>(null);
  const notesFlushRef = useRef<null | (() => Promise<void>)>(null);
  const clientCardBaselineRef = useRef('');
  const salesListGenRef = useRef(0);
  const salesListLoadedRef = useRef(false);
  const clientsLenRef = useRef(0);
  const errorRef = useRef('');
  const ignoreCreateClickUntilRef = useRef(0);
  const [discardPrompt, setDiscardPrompt] = useState(false);
  const [verifiedInboxOpen, setVerifiedInboxOpen] = useState(false);
  const [missingRecordingsKey, setMissingRecordingsKey] = useState(0);
  const [previewMissingToastId, setPreviewMissingToastId] = useState<string | null>(null);
  const meetingMapContainerRef = useRef<HTMLDivElement | null>(null);
  const meetingMapRef = useRef<any>(null);
  const meetingMapMarkerLayerRef = useRef<any>(null);
  const recordingBlobUrlsRef = useRef<Record<string, string>>({});
  const previewMissingTimerRef = useRef<number | null>(null);
  const calendarConnectStopRef = useRef<null | (() => void)>(null);
  const headerShellRef = useRef<HTMLDivElement | null>(null);
  const [headerBarPx, setHeaderBarPx] = useState(64);
  const [showAllClients, setShowAllClients] = useState(false);
  /** Default view shows only the next action; «Alle kunder» opens the full board. A kategori link opens the board. */
  const [salesView, setSalesView] = useState<'next' | 'all'>(() => (focusCategory ? 'all' : 'next'));
  /** null = follow the board category; '' = every client; a category id = that group only. */
  const [listCategoryOverride, setListCategoryOverride] = useState<string | null>(null);
  useEffect(() => {
    const bar = headerShellRef.current?.firstElementChild;
    if (!(bar instanceof HTMLElement)) return undefined;
    const measure = () => setHeaderBarPx(bar.getBoundingClientRect().height || 64);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    return () => observer.disconnect();
  }, []);

  // Website offers (tier + nettsidekode given to a client).
  const [offers, setOffers] = useState<WebsiteOffer[]>([]);
  const [offerOpenId, setOfferOpenId] = useState<string | null>(null);
  const [offerPlanId, setOfferPlanId] = useState('tier-1-standard');
  const [offerNote, setOfferNote] = useState('');
  const [offerSearch, setOfferSearch] = useState('');
  const [offerResults, setOfferResults] = useState<ClientUserResult[]>([]);
  const [offerSelectedUser, setOfferSelectedUser] = useState<ClientUserResult | null>(null);
  const [offerSearching, setOfferSearching] = useState(false);
  const [creatingOffer, setCreatingOffer] = useState(false);
  const [lastCreatedCode, setLastCreatedCode] = useState<string | null>(null);

  const flowClient = clients.find((entry) => entry.id === flowClientId) || null;
  const inClientFlow = Boolean(flowClient && normalizeSalesProduct(flowClient.product) !== 'ssu');
  const clientCardDirty = editingId === flowClientId
    && clientCardSnapshot(form, websiteEmailTouched) !== clientCardBaselineRef.current;
  const contractMissing = inClientFlow
    ? offerMissingFields({
      businessName: form.businessName,
      orgNumber: form.orgNumber,
      meetingPlace: form.meetingPlace,
      businessAddress: form.meetingPlace || form.businessAddress,
      contactPerson: form.contactPerson,
      contactEmail: form.contactEmail,
    })
    : [];
  const normalizedClientSearchQuery = useMemo(
    () => normalizeClientSearchText(clientSearchQuery),
    [clientSearchQuery]
  );
  const productClients = useMemo(
    () => clients.filter((client) => normalizeSalesProduct(client.product) === productBracket),
    [clients, productBracket]
  );
  const productStatusById = useMemo(() => statusMapFor(productClients), [productClients]);
  const isSsuBracket = productBracket === 'ssu';
  const mapOpen = headerPanel === 'map';
  const canSignOut = Boolean(onLogout) && typeof window !== 'undefined' && window.location.pathname.startsWith('/sales');
  const clientMatchesNameSearch = (client: SalesClient) => {
    if (!normalizedClientSearchQuery) return true;
    const haystack = [
      client.businessName,
      client.contactPerson,
      client.contactEmail,
      client.websiteEmail,
      client.contactPhone,
      client.meetingPlace,
      client.industry,
      client.notes,
    ]
      .map((entry) => normalizeClientSearchText(entry))
      .filter(Boolean)
      .join(' ');
    return matchesClientSearchQuery(haystack, normalizedClientSearchQuery);
  };
  const ownerFilterOptions = useMemo(() => {
    const byKey = new Map<string, SalesOwnerOption>();
    for (const owner of salesOwners) {
      if (owner.accountKey) byKey.set(owner.accountKey, owner);
    }
    for (const client of productClients) {
      const key = String(client.ownerId || '').trim();
      if (!key || byKey.has(key)) continue;
      byKey.set(key, { accountKey: key, username: key, name: key });
    }
    return [...byKey.values()].sort((a, b) =>
      (a.name || a.username || a.accountKey).localeCompare(b.name || b.username || b.accountKey, 'nb-NO', { sensitivity: 'base' })
    );
  }, [salesOwners, productClients]);
  const calendarPreviewOwnerId = isSalesAdmin && ownerFilter && ownerFilter !== 'unassigned' ? ownerFilter : '';
  const calendarPreviewOwner = calendarPreviewOwnerId
    ? ownerFilterOptions.find((owner) => owner.accountKey === calendarPreviewOwnerId) || null
    : null;
  const calendarCombined = Boolean(isSalesAdmin) && !calendarPreviewOwnerId;
  const calendarPreviewIsOwn = !calendarPreviewOwnerId
    || calendarPreviewOwnerId === String(calendarStatus?.loginAccountKey || '');
  /** Board without search: used so a search does not jump the selected tab. */
  const focusBoardClientsAll = useMemo(
    () => (isSsuBracket ? [] : productClients.filter((client) => {
      if (client.status === 'not-sold') return false;
      if (!isSalesAdmin) return true;
      if (ownerFilter === 'unassigned') return !String(client.ownerId || '').trim();
      return !ownerFilter || String(client.ownerId || '') === ownerFilter;
    })),
    [productClients, isSsuBracket, isSalesAdmin, ownerFilter]
  );
  const hasActiveFilters = Boolean(
    normalizedClientSearchQuery
    || (isSalesAdmin && ownerFilter)
    || pipelineFilter
    || meetingModeFilter
    || nextActionFromDate
    || nextActionToDate
  );
  /** Tab counts and the open category follow search/status/date, not the selected tab. */
  const focusBoardClients = useMemo(
    () => focusBoardClientsAll.filter((client) => {
      if (!clientMatchesNameSearch(client)) return false;
      if (pipelineFilter && classifySalesPipelineState(client, meetingNowMs) !== pipelineFilter) return false;
      if (!clientMatchesMeetingModeFilter(client, meetingModeFilter)) return false;
      if (!clientNextActionInDateRange(client, nextActionFromDate, nextActionToDate)) return false;
      return true;
    }),
    [focusBoardClientsAll, normalizedClientSearchQuery, pipelineFilter, meetingModeFilter, nextActionFromDate, nextActionToDate, meetingNowMs]
  );
  const focusQueuesAll = useMemo(
    () => groupSalesFocusQueues(focusBoardClientsAll, meetingNowMs, { isAdmin: isSalesAdmin }),
    [focusBoardClientsAll, meetingNowMs, isSalesAdmin]
  );
  const focusQueues = useMemo(
    () => groupSalesFocusQueues(focusBoardClients, meetingNowMs, { isAdmin: isSalesAdmin }),
    [focusBoardClients, meetingNowMs, isSalesAdmin]
  );
  const boardCategories = useMemo(
    () => salesFocusCategoriesFor({ isAdmin: isSalesAdmin }) as Array<{ id: string; label: string }>,
    [isSalesAdmin]
  );
  const activeFocusCategory = (
    normalizeSalesFocusCategory(focusCategory, { isAdmin: isSalesAdmin })
    || defaultSalesFocusCategory(focusQueuesAll, { isAdmin: isSalesAdmin })
    || boardCategories[0]?.id
    || 'confirm'
  ) as SalesFocusCategoryId;
  const effectiveListCategory = listCategoryOverride === null
    ? (hasActiveFilters ? '' : activeFocusCategory)
    : listCategoryOverride;
  const categoryFilterTouched = listCategoryOverride !== null;
  const listPreviewCount = !isSsuBracket && effectiveListCategory
    ? (focusQueues[effectiveListCategory] || []).length
    : (hasActiveFilters ? focusBoardClients.length : productClients.length);
  const clientMatchesFilters = (client: SalesClient) => {
    if (!clientMatchesNameSearch(client)) return false;
    if (isSalesAdmin) {
      if (ownerFilter === 'unassigned' && String(client.ownerId || '').trim()) return false;
      if (ownerFilter && ownerFilter !== 'unassigned' && String(client.ownerId || '') !== ownerFilter) return false;
    }
    if (pipelineFilter && classifySalesPipelineState(client, meetingNowMs) !== pipelineFilter) return false;
    if (!clientMatchesMeetingModeFilter(client, meetingModeFilter)) return false;
    if (!clientNextActionInDateRange(client, nextActionFromDate, nextActionToDate)) return false;
    if (!isSsuBracket && effectiveListCategory) {
      const hits = salesFocusEntries(client, meetingNowMs, { isAdmin: isSalesAdmin });
      if (!hits.some((row) => row.category === effectiveListCategory)) return false;
    }
    return true;
  };
  /** Website: the board covers the screen and the full list opens on demand or when filtering. */
  const allClientsOpen = isSsuBracket || showAllClients || hasActiveFilters;
  const nextUpView = !isSsuBracket && salesView === 'next' && !hasActiveFilters;
  /** Reps only get their own clients from the server; the login key narrows it further when known. */
  const nextUpRepKeys = useMemo(() => {
    const login = String(calendarStatus?.loginAccountKey || '').trim();
    if (login) return [login];
    return Array.from(new Set(productClients.map((client) => String(client.ownerId || '').trim()).filter(Boolean)));
  }, [calendarStatus?.loginAccountKey, productClients]);
  const timelineClients = useMemo(
    () => productClients.filter((client) => (
      client.status !== 'not-sold'
      && !clientIsSalesWin(client)
      && clientMatchesFilters(client)
    )),
    [productClients, normalizedClientSearchQuery, ownerFilter, pipelineFilter, meetingModeFilter, nextActionFromDate, nextActionToDate, meetingNowMs, isSalesAdmin, effectiveListCategory]
  );
  const salesRepOptions = useMemo(
    () => salesOwners.filter((owner) => String(owner.accountKey || '').startsWith('sales:')),
    [salesOwners]
  );
  const awaitingRepClients = useMemo(
    () => (isSalesAdmin ? timelineClients.filter((client) => !String(client.ownerId || '').startsWith('sales:')) : []),
    [timelineClients, isSalesAdmin]
  );
  const assignedTimelineClients = useMemo(
    () => timelineClients.filter((client) => !isSalesAdmin || String(client.ownerId || '').startsWith('sales:')),
    [timelineClients, isSalesAdmin]
  );
  const verifiedInbox = useMemo(
    () => productClients.filter((client) => client.offerStatus === 'verified' && client.status !== 'not-sold'),
    [productClients]
  );
  const emailAudit = useMemo(() => {
    const rows = productClients.map((client) => {
      const email = normalizeEmail(client.contactEmail);
      const hasEmail = Boolean(email);
      const valid = hasEmail && EMAIL_RE.test(email);
      const testLike = valid && isTestLikeEmail(email);
      return { hasEmail, valid, testLike };
    });
    return {
      total: rows.length,
      withAnyEmail: rows.filter((entry) => entry.hasEmail).length,
      valid: rows.filter((entry) => entry.valid).length,
      validNonTest: rows.filter((entry) => entry.valid && !entry.testLike).length,
      missing: rows.filter((entry) => !entry.hasEmail).length,
      invalid: rows.filter((entry) => entry.hasEmail && !entry.valid).length,
      flaggedTest: rows.filter((entry) => entry.testLike).length,
    };
  }, [productClients]);
  const archivedClients = useMemo(
    () => productClients.filter((client) => client.status === 'not-sold' && clientMatchesFilters(client)),
    [productClients, normalizedClientSearchQuery, ownerFilter, pipelineFilter, meetingModeFilter, nextActionFromDate, nextActionToDate, meetingNowMs, isSalesAdmin, effectiveListCategory]
  );
  const winClients = useMemo(
    () => productClients
      .filter((client) => clientIsSalesWin(client) && client.status !== 'not-sold' && clientMatchesFilters(client))
      .sort((a, b) => {
        const aMs = getClientNextActionMs(a);
        const bMs = getClientNextActionMs(b);
        if (aMs == null && bMs == null) {
          return String(a.businessName || '').localeCompare(String(b.businessName || ''), 'nb-NO', { sensitivity: 'base' });
        }
        if (aMs == null) return 1;
        if (bMs == null) return -1;
        return aMs - bMs;
      }),
    [productClients, normalizedClientSearchQuery, ownerFilter, pipelineFilter, meetingModeFilter, nextActionFromDate, nextActionToDate, meetingNowMs, isSalesAdmin, effectiveListCategory]
  );
  const pipelineScopeClients = useMemo(
    () => productClients.filter((client) => {
      if (client.status === 'not-sold') return false;
      if (!clientMatchesNameSearch(client)) return false;
      if (isSalesAdmin) {
        if (ownerFilter === 'unassigned' && String(client.ownerId || '').trim()) return false;
        if (ownerFilter && ownerFilter !== 'unassigned' && String(client.ownerId || '') !== ownerFilter) return false;
      }
      if (!clientMatchesMeetingModeFilter(client, meetingModeFilter)) return false;
      if (!clientNextActionInDateRange(client, nextActionFromDate, nextActionToDate)) return false;
      return true;
    }),
    [productClients, normalizedClientSearchQuery, ownerFilter, meetingModeFilter, nextActionFromDate, nextActionToDate, isSalesAdmin]
  );
  const pipelineCounts = useMemo(
    () => countSalesPipelineStates(pipelineScopeClients, meetingNowMs),
    [pipelineScopeClients, meetingNowMs]
  );
  const activeMeetingGroups = useMemo(
    () => groupSalesClientsByNextAction(assignedTimelineClients, meetingNowMs),
    [assignedTimelineClients, meetingNowMs]
  );
  const orderedTimelineClients = useMemo(
    () => [
      ...awaitingRepClients,
      ...(activeMeetingGroups.recentPastDue || []),
      ...activeMeetingGroups.upcoming,
      ...activeMeetingGroups.pastDue,
      ...activeMeetingGroups.noNextAction,
    ],
    [awaitingRepClients, activeMeetingGroups]
  );
  const timelineRows = useMemo(() => {
    const rows: Array<
      | { kind: 'header'; id: string; title: string; hint: string; count: number; tone: 'assign' | 'recent' | 'upcoming' | 'past' | 'none'; collapsed: boolean }
      | { kind: 'divider'; id: string }
      | { kind: 'client'; client: SalesClient; compact: boolean }
      | { kind: 'more'; id: string; bucketId: string; count: number; collapsed: boolean }
    > = [];
    const pushSection = (
      id: string,
      title: string,
      hint: string,
      clients: SalesClient[],
      tone: 'assign' | 'recent' | 'upcoming' | 'past' | 'none'
    ) => {
      if (!clients.length) return;
      const collapsed = collapsedBuckets[id] !== false;
      if (rows.length) rows.push({ kind: 'divider', id: `after-${rows.length}` });
      rows.push({ kind: 'header', id, title, hint, count: clients.length, tone, collapsed });
      const visible = collapsed ? clients.slice(0, SALES_COMPACT_PREVIEW) : clients;
      for (const client of visible) rows.push({ kind: 'client', client, compact: true });
      if (clients.length > SALES_COMPACT_PREVIEW) {
        rows.push({ kind: 'more', id: `more-${id}`, bucketId: id, count: clients.length, collapsed });
      }
    };
    if (isSalesAdmin) {
      pushSection(
        'awaitingRep',
        'Tildel selger',
        'Bekreftelse sendes først når en selger er valgt, og da fra selgerens e-post.',
        awaitingRepClients,
        'assign'
      );
    }
    pushSection(
      'recentPastDue',
      'Forfalt (siste 48 timer)',
      'Nylig forfalt — vises over listen så du ikke mister dem.',
      activeMeetingGroups.recentPastDue || [],
      'recent'
    );
    pushSection(
      'upcoming',
      'Neste handling',
      'Kommende handlinger, nærmeste først.',
      activeMeetingGroups.upcoming,
      'upcoming'
    );
    pushSection(
      'pastDue',
      'Forfalt',
      'Mer enn 48 timer etter avtalt handling.',
      activeMeetingGroups.pastDue,
      'past'
    );
    pushSection(
      'noNextAction',
      'No agreed meeting date',
      'Ingen neste handling eller avtalt møtetid.',
      activeMeetingGroups.noNextAction,
      'none'
    );
    return rows;
  }, [activeMeetingGroups, awaitingRepClients, collapsedBuckets, isSalesAdmin]);
  const visibleSelectableClients = useMemo(
    () => [...orderedTimelineClients, ...winClients, ...archivedClients],
    [orderedTimelineClients, winClients, archivedClients]
  );
  const visibleSelectableIds = useMemo(
    () => visibleSelectableClients.map((client) => client.id),
    [visibleSelectableClients]
  );
  const selectedCount = selectedClientIds.length;
  const allVisibleSelected = visibleSelectableIds.length > 0
    && visibleSelectableIds.every((id) => selectedClientIds.includes(id));
  const visibleMeetingMapPins = useMemo(() => {
    const allowedIds = new Set(productClients.map((client) => client.id));
    return meetingMapPins.filter((pin) => allowedIds.has(pin.clientId));
  }, [meetingMapPins, productClients]);

  async function openOwnedMeet(client: { id: string }) {
    setMeetOpeningId(client.id);
    setError('');
    try {
      const data = await request(`/admin/sales/${client.id}/open-meet`, { method: 'POST', body: '{}' }) as {
        openUrl?: string;
        meetLink?: string;
        replaced?: boolean;
        clientNotified?: boolean;
        hostEmail?: string;
        client?: { id: string };
      };
      if (data.client?.id) {
        setClients((prev) => prev.map((entry) => (entry.id === data.client?.id ? { ...entry, ...data.client } : entry)));
      }
      const url = String(data.openUrl || data.meetLink || '').trim();
      if (!url) throw new Error('No Meet link');
      window.open(url, '_blank', 'noopener,noreferrer');
      if (data.replaced && data.clientNotified) {
        const host = data.hostEmail ? ` (${data.hostEmail})` : '';
        setNotice(`Nytt Meet-rom${host}. Kunden fikk den oppdaterte kalenderinvitasjonen.`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not open the meeting.');
    } finally {
      setMeetOpeningId('');
    }
  }

  async function request(path: string, init?: RequestInit) {
    expireFatCookies();
    const headers: Record<string, string> = {
      ...salesAuthHeaders(),
      ...(init?.headers as Record<string, string> || {}),
    };
    if (init?.body && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    const response = await fetch(`${API}${path}`, {
      ...init,
      headers,
      cache: 'no-store',
    });
    const data = await response.json().catch(() => ({} as Record<string, unknown>));
    if (!response.ok) {
      const message = String(
        (data as { message?: string; error?: string })?.message
        || (data as { message?: string; error?: string })?.error
        || `Request failed (${response.status})`
      ).trim();
      throw new Error(message || `Request failed (${response.status})`);
    }
    return data;
  }

  async function loadMeetingMap(options?: { quiet?: boolean }) {
    const quiet = Boolean(options?.quiet);
    if (!quiet) setMeetingMapLoading(true);
    setMeetingMapError('');
    try {
      const data = await request(`/admin/sales/meeting-map?product=${encodeURIComponent(productBracket)}`);
      const pins = Array.isArray(data.pins) ? data.pins : [];
      setMeetingMapPins(pins as MeetingMapPin[]);
      setMeetingMapUnresolvedCount(Number.isFinite(Number(data.unresolvedCount)) ? Number(data.unresolvedCount) : 0);
      setMeetingMapPendingCount(Number.isFinite(Number(data.pendingCount)) ? Number(data.pendingCount) : 0);
      setMeetingMapMissingAddressCount(
        Number.isFinite(Number(data.missingAddressCount)) ? Number(data.missingAddressCount) : 0
      );
    } catch (err) {
      setMeetingMapError(err instanceof Error ? err.message : 'Failed loading client map');
      setMeetingMapPins([]);
      setMeetingMapUnresolvedCount(0);
      setMeetingMapPendingCount(0);
      setMeetingMapMissingAddressCount(0);
    } finally {
      if (!quiet) setMeetingMapLoading(false);
    }
  }

  async function loadSales(options: { clearMessages?: boolean; showLoading?: boolean } = {}) {
    const clearMessages = options.clearMessages !== false;
    const showLoading = options.showLoading === true;
    if (showLoading) setLoading(true);
    if (clearMessages) {
      setError('');
      setNotice('');
    }
    const gen = ++salesListGenRef.current;
    let lastErr: unknown = null;
    const backoffMs = [0, 1200, 3500];
    try {
      for (let attempt = 0; attempt < backoffMs.length; attempt += 1) {
        if (backoffMs[attempt]) {
          await new Promise((resolve) => setTimeout(resolve, backoffMs[attempt]));
        }
        try {
          expireFatCookies();
          const data = await request('/admin/sales');
          if (gen !== salesListGenRef.current) return;
          const nextClients = Array.isArray(data.clients) ? data.clients : [];
          if (!nextClients.length && clientsLenRef.current > 0) {
            lastErr = null;
            break;
          }
          setClients(nextClients);
          const nextIds = new Set(nextClients.map((client: SalesClient) => client.id));
          setSelectedClientIds((prev) => prev.filter((id) => nextIds.has(id)));
          const counts = data.products && typeof data.products === 'object'
            ? data.products
            : {
                asoldi: nextClients.filter((client: SalesClient) => normalizeSalesProduct(client.product) === 'asoldi').length,
                ssu: nextClients.filter((client: SalesClient) => normalizeSalesProduct(client.product) === 'ssu').length,
              };
          const nextProducts = {
            asoldi: Number(counts.asoldi) || 0,
            ssu: Number(counts.ssu) || 0,
          };
          setProductCounts(nextProducts);
          writeSalesListCache(nextClients, nextProducts);
          if (data.calendar) setCalendarStatus(data.calendar as CalendarStatus);
          setIsSalesAdmin(Boolean(data.isAdmin) || data?.calendar?.loginRole === 'admin');
          setSalesOwners(Array.isArray(data.owners) ? data.owners : []);
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          if (gen !== salesListGenRef.current) return;
        }
      }
      if (lastErr) {
        const cached = readSalesListCache();
        if (cached?.clients.length && gen === salesListGenRef.current) {
          setClients((prev) => prev.length ? prev : cached.clients);
          setProductCounts((prev) => (prev.asoldi || prev.ssu) ? prev : cached.products);
          setError('');
        } else if (gen === salesListGenRef.current) {
          setError(lastErr instanceof Error ? lastErr.message : 'Failed to load sales clients');
        }
      } else {
        void loadOffers();
      }
    } finally {
      if (showLoading) setLoading(false);
    }
  }

  async function loadOffers() {
    try {
      const data = await request('/admin/sales/offers');
      setOffers(Array.isArray(data.offers) ? data.offers : []);
    } catch {
      // Offers are non-critical for the main list; ignore load errors here.
    }
  }

  async function loadCalendarStatus() {
    try {
      const data = await request('/admin/sales/google/status') as CalendarStatus;
      setCalendarStatus(data);
      return data;
    } catch {
      setCalendarStatus((prev) => prev || {
        configured: true,
        connected: false,
        calendarId: '',
        redirectUri: '',
        tokenUpdatedAt: '',
      });
      return null;
    }
  }

  clientsLenRef.current = clients.length;
  errorRef.current = error;

  useEffect(() => {
    if (!active) return;
    const hasList = clientsLenRef.current > 0;
    const failed = Boolean(errorRef.current);
    if (salesListLoadedRef.current && hasList && !failed) return;
    salesListLoadedRef.current = true;
    void loadSales({ showLoading: !hasList, clearMessages: !hasList });
  }, [active]);

  useEffect(() => {
    if (isSalesAdmin) return undefined;
    if (inClientFlow && flowStep === 3) return undefined;
    const timer = window.setInterval(() => {
      void loadSales({ clearMessages: false, showLoading: false });
    }, 20_000);
    return () => window.clearInterval(timer);
  }, [isSalesAdmin, inClientFlow, flowStep]);

  // A live meeting's card is read again about every 30 s, unless the list poll above already does it, and
  // not while this section sits hidden behind another admin tab.
  useLiveRecordingRefresh({
    clients,
    nowMs: meetingNowMs,
    enabled: active && (isSalesAdmin || (inClientFlow && flowStep === 3)),
    onClient: (fresh) => applyFreshClient(fresh),
    reloadAll: () => loadSales({ clearMessages: false, showLoading: false }),
    generation: () => salesListGenRef.current,
  });
  useKnockTitle(active && knockingMeetings(clients, meetingNowMs).length > 0);

  useEffect(() => {
    const timer = window.setInterval(() => setMeetingNowMs(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  const hasPendingMapGeocodes = meetingMapPendingCount > 0;
  useEffect(() => {
    if (!mapMounted || !hasPendingMapGeocodes) return undefined;
    const timer = window.setInterval(() => {
      void loadMeetingMap({ quiet: true });
    }, 1500);
    return () => window.clearInterval(timer);
  }, [hasPendingMapGeocodes, mapMounted]);

  useEffect(() => {
    setSelectedClientIds([]);
    setBulkAssignOwnerId('');
  }, [productBracket]);

  useEffect(() => {
    if (!mapMounted) return undefined;
    void loadMeetingMap({ quiet: true });
    return undefined;
  }, [productBracket, mapMounted]);

  useEffect(() => {
    recordingBlobUrlsRef.current = recordingBlobUrlByClient;
  }, [recordingBlobUrlByClient]);

  useEffect(() => () => {
    for (const url of Object.values(recordingBlobUrlsRef.current || {}) as string[]) {
      if (!url) continue;
      URL.revokeObjectURL(url);
    }
    if (previewMissingTimerRef.current) window.clearTimeout(previewMissingTimerRef.current);
    calendarConnectStopRef.current?.();
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function syncMeetingMap() {
      if (!meetingMapContainerRef.current || !mapMounted) return;
      const L = await import('leaflet');
      if (cancelled || !meetingMapContainerRef.current) return;

      if (!meetingMapRef.current) {
        const map = L.map(meetingMapContainerRef.current, {
          zoomControl: true,
          // Keep page scrolling natural when cursor is over the map panel.
          scrollWheelZoom: false,
        });
        L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
          attribution: '&copy; OpenStreetMap contributors',
          maxZoom: 19,
        }).addTo(map);
        map.setView(SALES_MAP_DEFAULT_CENTER, SALES_MAP_DEFAULT_ZOOM);
        window.setTimeout(() => {
          try {
            map.invalidateSize();
          } catch {
            // Map may already have been torn down.
          }
        }, 80);
        const mapContainer = map.getContainer?.();
        if (mapContainer) {
          mapContainer.style.position = 'relative';
          mapContainer.style.zIndex = '0';
        }
        const tilePane = map.getPane?.('tilePane');
        const overlayPane = map.getPane?.('overlayPane');
        const markerPane = map.getPane?.('markerPane');
        const popupPane = map.getPane?.('popupPane');
        if (tilePane) tilePane.style.zIndex = '1';
        if (overlayPane) overlayPane.style.zIndex = '2';
        if (markerPane) markerPane.style.zIndex = '3';
        if (popupPane) popupPane.style.zIndex = '4';
        meetingMapRef.current = map;
        meetingMapMarkerLayerRef.current = L.layerGroup().addTo(map);
      }

      const map = meetingMapRef.current;
      if (!map) return;
      const markerLayer = meetingMapMarkerLayerRef.current || L.layerGroup().addTo(map);
      markerLayer.clearLayers();

      if (!visibleMeetingMapPins.length) {
        map.setView(SALES_MAP_DEFAULT_CENTER, SALES_MAP_DEFAULT_ZOOM);
        return;
      }

      const bounds = L.latLngBounds([]);
      const occupancy = new Map<string, number>();
      for (const pin of visibleMeetingMapPins) {
        const lat = Number(pin.latitude);
        const lng = Number(pin.longitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
        const cellKey = `${lat.toFixed(5)},${lng.toFixed(5)}`;
        const overlapIndex = occupancy.get(cellKey) || 0;
        occupancy.set(cellKey, overlapIndex + 1);
        const [markerLat, markerLng] = offsetOverlappingPin(lat, lng, overlapIndex);
        const style = pinStyleFor(pin);
        const marker = L.circleMarker([markerLat, markerLng], {
          radius: 8,
          color: style.color,
          weight: 2,
          fillColor: style.fillColor,
          fillOpacity: 0.85,
        });
        const modeLabel = pin.meetingMode === 'online' ? 'Online' : 'In person';
        const statusLabel = pin.status === 'not-sold' ? 'Not sold' : pin.status === 'secondary' ? 'Secondary' : 'Active';
        const sourceLabel = pin.locationSource === 'businessName' ? 'Mapped from business name' : 'Address';
        const popupHtml = [
          `<div style="min-width:180px;line-height:1.35;font-size:12px;">`,
          `<div style="font-weight:600;margin-bottom:4px;">${escapeHtml(pin.businessName || 'Client')}</div>`,
          pin.contactPerson ? `<div style="margin-bottom:2px;">${escapeHtml(pin.contactPerson)}</div>` : '',
          `<div style="margin-bottom:2px;">${escapeHtml(pin.meetingPlace || '')}</div>`,
          `<div style="margin-bottom:2px;color:#6b7280;">${escapeHtml(modeLabel)} · ${escapeHtml(statusLabel)}</div>`,
          `<div style="margin-bottom:2px;color:#6b7280;">${escapeHtml(sourceLabel)}</div>`,
          pin.meetingAt ? `<div style="color:#6b7280;">${escapeHtml(formatWhen(pin.meetingAt))}</div>` : '',
          '</div>',
        ].join('');
        marker.bindPopup(popupHtml);
        marker.addTo(markerLayer);
        bounds.extend([markerLat, markerLng]);
      }

      if (bounds.isValid()) {
        map.fitBounds(bounds.pad(0.2), { maxZoom: 13 });
      }
    }
    void syncMeetingMap();
    return () => {
      cancelled = true;
    };
  }, [visibleMeetingMapPins, mapMounted]);

  useEffect(() => {
    if (!mapOpen) return undefined;
    const timer = window.setTimeout(() => {
      try {
        meetingMapRef.current?.invalidateSize?.();
      } catch {
        // Map may not be ready yet.
      }
    }, 80);
    return () => window.clearTimeout(timer);
  }, [mapOpen]);

  useEffect(() => {
    if (!productMenuOpen && !accountMenuOpen) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && headerShellRef.current?.contains(target)) return;
      setProductMenuOpen(false);
      setAccountMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [productMenuOpen, accountMenuOpen]);

  useEffect(() => {
    if (!headerPanel) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeHeaderMenus();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [headerPanel]);

  useEffect(
    () => () => {
      if (meetingMapRef.current) {
        meetingMapRef.current.remove();
        meetingMapRef.current = null;
        meetingMapMarkerLayerRef.current = null;
      }
    },
    []
  );

  // Live (debounced) search of registered client accounts while an offer panel
  // is open. Runs with an empty query on open so the rep immediately sees the
  // signed-up clients, then filters as they type.
  useEffect(() => {
    if (!offerOpenId || offerSelectedUser) return;
    let active = true;
    setOfferSearching(true);
    const timer = setTimeout(async () => {
      try {
        const data = await request(`/admin/sales/client-search?q=${encodeURIComponent(offerSearch.trim())}`);
        if (active) setOfferResults(Array.isArray(data.users) ? data.users : []);
      } catch {
        if (active) setOfferResults([]);
      } finally {
        if (active) setOfferSearching(false);
      }
    }, 250);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [offerSearch, offerOpenId, offerSelectedUser]);

  function openOfferPanel(client: SalesClient) {
    setOfferOpenId((prev) => (prev === client.id ? null : client.id));
    setOfferPlanId('tier-1-standard');
    setOfferNote('');
    setOfferSearch('');
    setOfferResults([]);
    setOfferSelectedUser(null);
    setLastCreatedCode(null);
    setError('');
  }

  async function createOffer(client: SalesClient) {
    setCreatingOffer(true);
    setError('');
    try {
      const selectedRunId = String(client.makerRun?.runId || '').trim();
      const data = await request('/admin/sales/offers', {
        method: 'POST',
        body: JSON.stringify({
          planId: offerPlanId,
          note: offerNote,
          salesClientId: client.id,
          runId: selectedRunId,
          websiteMakerBaseUrl,
          targetUserId: offerSelectedUser?.userId || '',
          targetEmail: offerSelectedUser?.email || '',
        }),
      });
      setLastCreatedCode(data.offer?.code || null);
      setOfferNote('');
      await loadSales();
      await loadOffers();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed creating offer');
    } finally {
      setCreatingOffer(false);
    }
  }

  async function deleteOffer(id: string) {
    setError('');
    try {
      await request(`/admin/sales/offers/${id}`, { method: 'DELETE' });
      await loadOffers();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed deleting offer');
    }
  }

  function openCreate() {
    if (Date.now() < ignoreCreateClickUntilRef.current) return;
    setEditingId(null);
    setWebsiteEmailTouched(false);
    setForm({ ...INITIAL_FORM, product: productBracket });
    setShowForm(true);
  }

  function renderClientSalesLog(client: SalesClient) {
    return (
      <ClientSalesLog
        client={client}
        nowMs={meetingNowMs}
        draft={noteDrafts[client.id] || ''}
        saving={savingNoteId === client.id}
        onDraft={(value) => setNoteDrafts((prev) => ({ ...prev, [client.id]: value }))}
        onAdd={() => void addClientNote(client)}
      />
    );
  }

  function applySavedClient(saved: SalesClient) {
    if (!saved?.id) return;
    salesListGenRef.current += 1;
    setClients((prev) => {
      const index = prev.findIndex((entry) => entry.id === saved.id);
      const next = index === -1 ? [saved, ...prev] : prev.map((entry, i) => (i === index ? saved : entry));
      writeSalesListCache(next, productCounts);
      return next;
    });
  }

  /**
   * A client that a Fireflies route or the live refresh sent back. Keeps the fields that route leaves out,
   * and never touches unsaved notes. A rep's own action also wins over a list load already in flight; a
   * background read never wins over a save that landed after it left (older updatedAt).
   */
  function applyFreshClient(fresh: SalesClient, { fromUser = false } = {}) {
    if (!fresh?.id) return;
    if (fromUser) salesListGenRef.current += 1;
    setClients((prev) => {
      const index = prev.findIndex((entry) => entry.id === fresh.id);
      if (index === -1) return prev;
      if (!fromUser && freshClientIsStale(prev[index], fresh)) return prev;
      const next = prev.map((entry, i) => (i === index ? mergeFreshClient(entry, fresh) : entry));
      if (fromUser) writeSalesListCache(next, productCounts);
      return next;
    });
  }

  function applyUserClient(fresh: SalesClient) {
    applyFreshClient(fresh, { fromUser: true });
    // A meeting marked (or unmarked) here may leave or join "Møter uten opptak".
    setMissingRecordingsKey((key) => key + 1);
  }

  /** A client named by a Fireflies alert: its flow at `step` when it opens here, else found in Alle kunder. */
  function openAlertClient(clientId: string, businessName: string, step: 1 | 2 | 3) {
    const client = clients.find((entry) => entry.id === clientId);
    if (client && !isSsuClient(client)) {
      openClientFlow(client, step);
      return;
    }
    // Not openable as a flow here (SSU, or not in this list): show it in Alle kunder instead.
    if (client) setProductBracket(normalizeSalesProduct(client.product));
    setClientSearchInput(businessName || '');
    setClientSearchQuery(normalizeClientSearchText(businessName || ''));
    setShowAllClients(true);
  }

  /** "Åpne kunde" from Møter uten opptak: Tilbud for a sales meeting, Kundekort otherwise. */
  function openMissingRecordingClient(row: MissingRecordingRow) {
    openAlertClient(row.clientId, row.businessName, row.kind === 'sales' ? 3 : 1);
  }

  async function addClientNote(client: SalesClient) {
    const line = String(noteDrafts[client.id] || '').trim();
    if (!line || savingNoteId === client.id) return;
    setSavingNoteId(client.id);
    setError('');
    try {
      const saved = await appendClientNote(client, line);
      if (saved?.id) {
        setNoteDrafts((prev) => {
          if (!Object.prototype.hasOwnProperty.call(prev, client.id)) return prev;
          const next = { ...prev };
          delete next[client.id];
          return next;
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed saving note');
    } finally {
      setSavingNoteId((current) => (current === client.id ? null : current));
    }
  }

  async function saveMeetingNotes(client: SalesClient, payload: { meetingQuote?: MeetingQuoteState }) {
    setSavingNoteId(client.id);
    setError('');
    try {
      const data = await request(`/admin/sales/${client.id}/notes`, {
        method: 'PATCH',
        body: JSON.stringify({
          meetingQuote: payload.meetingQuote,
        }),
      });
      const saved = data?.client as SalesClient | undefined;
      if (saved?.id) {
        setClients((prev) => prev.map((entry) => (entry.id === saved.id ? saved : entry)));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed saving product notes');
      throw err;
    } finally {
      setSavingNoteId((current) => (current === client.id ? null : current));
    }
  }

  async function saveWorkshopAction(client: SalesClient, payload: {
    workshopAction: { name: string; format: 'sms' | 'ring' | 'sms-ring' | 'mote'; dueAt: string; addToCalendar: boolean };
  }) {
    setSavingNoteId(client.id);
    setError('');
    try {
      const data = await request(`/admin/sales/${client.id}/workshop-action`, {
        method: 'PATCH',
        body: JSON.stringify(payload.workshopAction),
      });
      const saved = data?.client as SalesClient | undefined;
      if (saved?.id) {
        setClients((prev) => prev.map((entry) => (entry.id === saved.id ? saved : entry)));
      }
      const warnings = Array.isArray((data as { warnings?: string[] })?.warnings)
        ? (data as { warnings: string[] }).warnings.filter(Boolean)
        : [];
      if (warnings.length) setError(warnings.join(' '));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed saving workshop time');
      throw err;
    } finally {
      setSavingNoteId((current) => (current === client.id ? null : current));
    }
  }

  async function saveClientEmail(client: SalesClient, clientEmail: string) {
    const next = clientEmail.trim().toLowerCase();
    if (next === String(client.clientEmail || '').trim().toLowerCase()) return;
    setError('');
    const data = await request(`/admin/sales/${client.id}/client-email`, {
      method: 'PATCH',
      body: JSON.stringify({ clientEmail: next }),
    });
    const saved = data?.client as SalesClient | undefined;
    if (saved?.id) applySavedClient(saved);
  }

  async function connectPortalUser(client: SalesClient) {
    setError('');
    setNotice('');
    try {
      const data = await request(`/admin/sales/${client.id}/connect-portal`, { method: 'POST', body: '{}' });
      const saved = data?.client as SalesClient | undefined;
      if (saved?.id) applySavedClient(saved);
      const tierName = data?.tier?.name || 'valgt tier';
      setNotice(`Koblet ${data?.user?.email || client.clientEmail} til ${tierName}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Kunne ikke koble kundekontoen');
    }
  }

  // Org. nr lives in the proff.no URL. No link means no fetch; a new link replaces the stored number.
  useEffect(() => {
    if (!showForm) return;
    const orgFromProff = extractOrgNumberFromProffUrl(form.proffUrl);
    if (!orgFromProff) return;
    setForm((prev) => {
      const current = String(prev.orgNumber || '').replace(/\D+/g, '');
      if (current === orgFromProff) return prev;
      return { ...prev, orgNumber: orgFromProff };
    });
  }, [form.proffUrl, showForm]);

  function fillEditForm(client: SalesClient) {
    const details = parseDetails(client.details);
    setEditingId(client.id);
    const touched = Boolean(String(client.websiteEmail || '').trim());
    setWebsiteEmailTouched(touched);
    const nextForm: SalesFormState = {
      product: normalizeSalesProduct(client.product),
      businessName: client.businessName || '',
      contactPerson: client.contactPerson || '',
      contactEmail: client.contactEmail || '',
      websiteEmail: client.websiteEmail || '',
      contactPhone: client.contactPhone || '',
      meetingPlace: client.meetingPlace || '',
      orgNumber: client.orgNumber || extractOrgNumberFromProffUrl(details.proffUrl),
      businessAddress: client.businessAddress || '',
      industry: client.industry || '',
      meetingMode: client.meetingMode === 'in-person' ? 'in-person' : 'online',
      websiteDomain: client.websiteDomain || '',
      notes: client.notes || '',
      instagramUrl: details.instagramUrl,
      facebookUrl: details.facebookUrl,
      proffUrl: details.proffUrl || proffUrlFromOrgNumber(client.orgNumber),
      otherLinks: details.otherLinks,
      googleBusinessProfile: details.googleBusinessProfile,
      extraFacts: Array.isArray(details.extraFacts) ? details.extraFacts : [],
    };
    setForm(nextForm);
    clientCardBaselineRef.current = clientCardSnapshot(nextForm, touched);
  }

  function openEdit(client: SalesClient) {
    fillEditForm(client);
    if (normalizeSalesProduct(client.product) === 'ssu') {
      setShowForm(true);
      return;
    }
    const next = new URLSearchParams(searchParams);
    next.delete('notes');
    next.set('flow', client.id);
    next.set('step', '1');
    setSearchParams(next, { replace: true });
    setShowForm(false);
  }

  function openClientFlow(client: SalesClient, step: 1 | 2 | 3) {
    fillEditForm(client);
    const next = new URLSearchParams(searchParams);
    next.delete('notes');
    next.set('flow', client.id);
    next.set('step', String(step));
    setSearchParams(next, { replace: true });
    setShowForm(false);
  }

  function setFocusCategory(id: SalesFocusCategoryId) {
    const next = new URLSearchParams(searchParams);
    next.set('kategori', id);
    setSearchParams(next, { replace: true });
    if (!showAllClients) setListCategoryOverride(null);
  }

  /** Resolves true only when the step was saved as done. */
  async function setReadUp(client: SalesClient, done: boolean): Promise<boolean> {
    if (Boolean(client.salesPlaybook?.readUpAt) === done) return false;
    const saved = await setPlaybookStep(client, 'readUp', done);
    return saved && done;
  }

  async function appendClientNote(client: SalesClient, line: string) {
    const data = await request(`/admin/sales/${client.id}/notes`, {
      method: 'PATCH',
      body: JSON.stringify({ append: line }),
    });
    const saved = data?.client as SalesClient | undefined;
    if (saved?.id) applySavedClient(saved);
    return saved;
  }

  /** readUp, noShow, skip and missedCall; one busy id per client. Resolves true when the step was saved. */
  async function setPlaybookStep(client: SalesClient, step: 'readUp' | 'noShow' | 'skip' | 'missedCall', done: boolean, note?: string): Promise<boolean> {
    if (readUpBusyId === client.id) return false;
    setReadUpBusyId(client.id);
    setError('');
    try {
      if (done && note?.trim()) await appendClientNote(client, note.trim());
      const data = await request(`/admin/sales/${client.id}/playbook`, {
        method: 'POST',
        body: JSON.stringify({ step, done }),
      });
      const saved = data?.client as SalesClient | undefined;
      if (saved?.id) applySavedClient(saved);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Kunne ikke lagre steget.');
      return false;
    } finally {
      setReadUpBusyId(null);
    }
  }

  function openVerifiedOffer(client: SalesClient) {
    fillEditForm(client);
    const next = new URLSearchParams(searchParams);
    next.delete('notes');
    next.set('flow', client.id);
    next.set('step', '3');
    setSearchParams(next, { replace: true });
    setVerifiedInboxOpen(false);
    setShowForm(false);
  }

  function closeClientFlow() {
    ignoreCreateClickUntilRef.current = Date.now() + 500;
    setDiscardPrompt(false);
    const next = new URLSearchParams(searchParams);
    next.delete('flow');
    next.delete('step');
    next.delete('notes');
    setSearchParams(next, { replace: true });
    setShowForm(false);
    setEditingId(null);
  }

  function requestCloseClientFlow() {
    if (clientCardDirty) {
      setDiscardPrompt(true);
      return;
    }
    closeClientFlow();
  }

  useEffect(() => {
    if (!inClientFlow && !showForm) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      if (inClientFlow) requestCloseClientFlow();
      else setShowForm(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [inClientFlow, showForm, clientCardDirty]);

  async function saveClientCardAndClose() {
    const ok = await saveForm(undefined, { keepOpen: true });
    if (!ok) return;
    closeClientFlow();
  }

  useEffect(() => {
    if (!flowClientId || loading) return;
    if (editingId === flowClientId) return;
    const match = clients.find((entry) => entry.id === flowClientId);
    if (!match || normalizeSalesProduct(match.product) === 'ssu') return;
    fillEditForm(match);
  }, [flowClientId, loading, clients, editingId]);

  async function saveForm(e?: React.FormEvent, options?: { keepOpen?: boolean }) {
    e?.preventDefault();
    if (!form.businessName.trim() || !form.contactPerson.trim()) {
      setError('Business name and contact person are required.');
      return false;
    }
    setSaving(true);
    setError('');
    try {
      const existingClient = editingId ? clients.find((entry) => entry.id === editingId) : null;
      const payload = {
        product: form.product,
        businessName: form.businessName,
        contactPerson: form.contactPerson,
        contactEmail: form.contactEmail,
        websiteEmail: websiteEmailTouched ? form.websiteEmail : '',
        contactPhone: form.contactPhone,
        meetingPlace: form.meetingPlace,
        orgNumber: form.orgNumber,
        businessAddress: form.businessAddress,
        industry: form.industry,
        ...(editingId ? {} : { meetingMode: form.meetingMode }),
        websiteDomain: form.product === 'ssu' ? '' : form.websiteDomain,
        notes: form.notes,
        details: {
          instagramUrl: form.instagramUrl,
          facebookUrl: form.facebookUrl,
          proffUrl: form.proffUrl,
          otherLinks: form.otherLinks,
          googleBusinessProfile: form.googleBusinessProfile,
          extraFacts: form.extraFacts,
          editEmailBeforeSend: Boolean(existingClient?.details?.editEmailBeforeSend),
        },
      };
      const endpoint = editingId ? `/admin/sales/${editingId}` : '/admin/sales';
      const method = editingId ? 'PUT' : 'POST';
      const data = await request(endpoint, {
        method,
        body: JSON.stringify(payload),
      });
      const warnings = (Array.isArray(data.warnings) ? data.warnings.filter(Boolean) : []);
      const saved = (data.client || {}) as SalesClient;
      const meetingUpdated = Boolean(editingId && data.meetingChanged && data.calendarInviteSent);
      const savedId = editingId || saved.id || '';
      if (!options?.keepOpen) {
        setShowForm(false);
        setEditingId(null);
      }
      if (savedId) {
        setNoteDrafts((prev) => {
          if (!Object.prototype.hasOwnProperty.call(prev, savedId)) return prev;
          const next = { ...prev };
          delete next[savedId];
          return next;
        });
      }
      if (saved?.id) applySavedClient(saved);
      else await loadSales({ clearMessages: false, showLoading: false });
      clientCardBaselineRef.current = clientCardSnapshot(form, websiteEmailTouched);
      if (options?.keepOpen) {
        setError(warnings.length ? warnings.join(' | ') : '');
        return true;
      }
      setError(warnings.length ? warnings.join(' | ') : '');
      const googleEmail = calendarStatus?.googleEmail || saved.calendar?.accountKey || '';
      if (saved.calendar?.eventId) {
        setNotice(
          meetingUpdated
            ? `Meeting updated on Google Calendar${googleEmail ? ` (${googleEmail})` : ''}. Open that Google account — not a different Gmail / work inbox.`
            : `Meeting saved to Google Calendar${googleEmail ? ` (${googleEmail})` : ''}. Open that Google account to see it. The client only gets a Google invite when you send confirmation.`
        );
      } else if (saved.agreedTime && saved.meetingAt) {
        setNotice('');
        if (!warnings.length) {
          setError('Saved, but no Google Calendar event was created. Check Connect Google Calendar on this login, then save the client again.');
        }
      } else {
        setNotice('Lagret. Sett møtetiden på møtehandlingen for å opprette Google-kalenderhendelsen.');
      }
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed saving sales client');
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function goFlowStep(step: 1 | 2 | 3) {
    if (!inClientFlow || step === flowStep) return;
    if (flowStep === 1 && clientCardDirty) {
      const ok = await saveForm(undefined, { keepOpen: true });
      if (!ok) return;
    }
    if (flowStep === 2 && notesFlushRef.current) {
      try {
        await notesFlushRef.current();
      } catch {
        return;
      }
    }
    const next = new URLSearchParams(searchParams);
    next.set('flow', flowClientId);
    next.set('step', String(step));
    next.delete('notes');
    setSearchParams(next, { replace: true });
  }

  /** Resolves true only when the goal was saved as reached. */
  async function toggleProgress(client: SalesClient, key: SalesGoalKey, extra?: { fastTrack?: boolean }): Promise<boolean> {
    const fastTrack = Boolean(extra?.fastTrack);
    const nextValue = fastTrack ? true : !client.progression?.[key];
    if (nextValue) {
      const blocked = salesStepBlockedReason(client, key, fastTrack);
      if (blocked) {
        setError(blocked);
        return false;
      }
    }
    if (key === 'contractSigned' && !nextValue && client.progression?.contractSigned) {
      const confirmed = window.confirm('Angre solgt nettside? Kunden tas ut av deployment-utvikling.');
      if (!confirmed) return false;
    }
    if (fastTrack) {
      const confirmed = window.confirm('Hopp til kontrakt signert? Gjenstående mål mellom hoppes over.');
      if (!confirmed) return false;
    }
    setProgressBusyKey(`${client.id}:${key}`);
    setError('');
    try {
      const data = await request(`/admin/sales/${client.id}/progression`, {
        method: 'PATCH',
        body: JSON.stringify({
          key,
          value: nextValue,
          fastTrack,
        }),
      });
      const saved = data?.client as SalesClient | undefined;
      if (saved?.id) applySavedClient(saved);
      else await loadSales({ clearMessages: false, showLoading: false });
      return nextValue;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed updating progression');
      return false;
    } finally {
      setProgressBusyKey(null);
    }
  }

  /** Resolves true only when the letter was sent. */
  async function approveOfferLetter(client: SalesClient): Promise<boolean> {
    setSendingMailKey(`${client.id}:offer-letter`);
    setError('');
    try {
      const data = await request(`/admin/sales/${client.id}/offer/approve-letter`, {
        method: 'POST',
        body: '{}',
      }) as { client?: SalesClient };
      if (data.client?.id) applySavedClient(data.client);
      setNotice(`Tilbudse-post sendt til ${client.contactEmail || 'kunden'}.`);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Kunne ikke sende tilbudse-posten');
      return false;
    } finally {
      setSendingMailKey(null);
    }
  }

  /** Resolves true only when a complete was saved; every other change (undo, edit, delete, reorder) resolves false. */
  async function mutateNextAction(client: SalesClient, body: Record<string, unknown>): Promise<boolean> {
    setNextActionBusyId(client.id);
    setError('');
    try {
      const data = await request(`/admin/sales/${client.id}/next-actions`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      });
      const saved = data?.client as SalesClient | undefined;
      if (saved?.id) applySavedClient(saved);
      else await loadSales({ clearMessages: false, showLoading: false });
      const warnings = (Array.isArray(data?.warnings) ? data.warnings.filter(Boolean) : []);
      if (warnings.length) setError(warnings.join(' | '));
      return body.op === 'complete';
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed updating next action');
      return false;
    } finally {
      setNextActionBusyId(null);
    }
  }

  async function toggleInlineRecording(client: SalesClient) {
    const existingBlobUrl = recordingBlobUrlByClient[client.id];
    if (recordingOpenClientId === client.id) {
      setRecordingOpenClientId(null);
      return;
    }
    if (existingBlobUrl) {
      setRecordingOpenClientId(client.id);
      return;
    }
    setRecordingLoadingClientId(client.id);
    setRecordingErrorByClient((prev) => ({ ...prev, [client.id]: '' }));
    try {
      const response = await fetch(buildRecordingProxyUrl(client.id), {
        method: 'GET',
        headers: salesAuthHeaders(),
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        throw new Error(payload.message || 'Failed loading recording audio.');
      }
      const blob = await response.blob();
      const blobUrl = URL.createObjectURL(blob);
      setRecordingBlobUrlByClient((prev) => ({ ...prev, [client.id]: blobUrl }));
      setRecordingOpenClientId(client.id);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed loading recording audio.';
      setRecordingErrorByClient((prev) => ({ ...prev, [client.id]: message }));
      setRecordingOpenClientId(client.id);
    } finally {
      setRecordingLoadingClientId(null);
    }
  }

  function openSecondaryPicker(clientsToMark: SalesClient[], label = '') {
    const ids = clientsToMark.map((entry) => entry.id).filter(Boolean);
    if (!ids.length) return;
    const shared = ids.length === 1
      ? normalizeSecondaryInterest(clientsToMark[0]?.secondaryInterest)
      : '';
    setSecondaryPicker({
      clientIds: ids,
      selected: shared,
      label: label || (ids.length === 1
        ? (clientsToMark[0]?.businessName || 'kunden')
        : `${ids.length} kunder`),
    });
    setError('');
  }

  async function saveSecondaryPicker() {
    if (!secondaryPicker) return;
    const interest = normalizeSecondaryInterest(secondaryPicker.selected);
    if (!interest) {
      setError('Velg Redesign, Consulting eller et sekundært produkt.');
      return;
    }
    const ids = secondaryPicker.clientIds;
    if (ids.length === 1) {
      setStatusBusyId(`secondary:${ids[0]}`);
    } else {
      setBulkBusy(true);
    }
    setError('');
    try {
      if (ids.length === 1) {
        await request(`/admin/sales/${ids[0]}/secondary`, {
          method: 'POST',
          body: JSON.stringify({ interest }),
        });
      } else {
        const data = await request('/admin/sales/bulk', {
          method: 'POST',
          body: JSON.stringify({
            action: 'secondary',
            clientIds: ids,
            interest,
          }),
        });
        setNotice(formatBulkResult(data as Record<string, unknown>, 'secondary'));
        setSelectedClientIds([]);
      }
      setSecondaryPicker(null);
      await loadSales({ clearMessages: false });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed moving client to Sekundært');
    } finally {
      setStatusBusyId(null);
      setBulkBusy(false);
    }
  }

  async function markNotSold(client: SalesClient) {
    const label = client.businessName || 'this client';
    const reasonInput = window.prompt(`Optional reason for archiving "${label}" as not sold:`, '');
    if (reasonInput === null) return;
    setStatusBusyId(`not-sold:${client.id}`);
    setError('');
    try {
      await request(`/admin/sales/${client.id}/not-sold`, {
        method: 'POST',
        body: JSON.stringify({ reason: reasonInput }),
      });
      await loadSales();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed archiving client as not sold');
    } finally {
      setStatusBusyId(null);
    }
  }

  async function markSecondary(client: SalesClient) {
    openSecondaryPicker([client]);
  }

  async function restoreArchivedClient(client: SalesClient) {
    setStatusBusyId(`restore:${client.id}`);
    setError('');
    try {
      await request(`/admin/sales/${client.id}/restore`, { method: 'POST' });
      await loadSales();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed restoring archived client');
    } finally {
      setStatusBusyId(null);
    }
  }

  async function deleteArchivedClient(client: SalesClient) {
    const label = client.businessName || 'this archived client';
    const ok = window.confirm(`Delete "${label}" permanently? This cannot be undone.`);
    if (!ok) return;
    setDeletingArchivedId(client.id);
    setError('');
    try {
      await request(`/admin/sales/${client.id}`, { method: 'DELETE' });
      await loadSales();
      await loadOffers();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed deleting archived client');
    } finally {
      setDeletingArchivedId(null);
    }
  }

  async function assignClientOwner(client: SalesClient, ownerId: string) {
    if (!isSalesAdmin || ownerId === (client.ownerId || '')) return;
    setAssigningOwnerId(client.id);
    setError('');
    applySavedClient({ ...client, ownerId });
    try {
      const data = await request(`/admin/sales/${client.id}/owner`, {
        method: 'POST',
        body: JSON.stringify({ ownerId }),
      });
      const saved = data?.client as SalesClient | undefined;
      if (saved) applySavedClient(saved);
      const gaps = Array.isArray(data?.confirmationGaps) ? data.confirmationGaps.filter(Boolean) : [];
      const warnings = Array.isArray(data?.warnings) ? data.warnings.filter(Boolean) : [];
      if (gaps.length) setError(`Tildelt, men bekreftelse ble ikke sendt. Mangler ${gaps.join(', ')}.`);
      else if (warnings.length) setError(warnings.join(' | '));
    } catch (err) {
      applySavedClient(client);
      setError(err instanceof Error ? err.message : 'Failed assigning sales owner');
    } finally {
      setAssigningOwnerId(null);
    }
  }

  function salesMailTemplate(client: SalesClient, kind: 'thank-you' | '3d' | '24h' | '1h') {
    const irl = client.meetingMode === 'in-person';
    if (kind === 'thank-you') return irl ? 'thank-you-in-person' : 'thank-you';
    if (kind === '3d') return irl ? 'reminder-3d-in-person' : 'reminder-3d';
    if (kind === '24h') return irl ? 'reminder-24h-in-person' : 'reminder-24h';
    return irl ? 'reminder-1h-in-person' : 'reminder-1h';
  }

  function openMailComposer(client: SalesClient, kind: 'thank-you' | '3d' | '24h' | '1h' = 'thank-you') {
    navigate(`/sales/email?clientId=${encodeURIComponent(client.id)}&template=${encodeURIComponent(salesMailTemplate(client, kind))}`);
  }

  /** Resolves true only when the mail was sent. */
  async function sendClientMail(client: SalesClient, kind: 'thank-you' | '3d' | '24h' | '1h'): Promise<boolean> {
    const to = String(client.contactEmail || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
      setError('Client contact email is missing or invalid. Edit the client or use Rediger først.');
      return false;
    }
    if (kind === 'thank-you' && client.reminders?.thankYouSentAt) {
      if (!window.confirm(`${client.businessName || 'Kunden'} har allerede fått bekreftelse. Send på nytt til ${to}?`)) return false;
    }
    const mailKey = `${client.id}:${kind}`;
    setSendingMailKey(mailKey);
    setError('');
    try {
      const data = kind === 'thank-you'
        ? await request(`/admin/sales/${client.id}/send-welcome-email`, {
            method: 'POST',
            body: JSON.stringify({ to }),
          })
        : await request(`/admin/sales/${client.id}/send-reminder`, {
            method: 'POST',
            body: JSON.stringify({ to, kind }),
          });
      const saved = data?.client as SalesClient | undefined;
      if (saved) applySavedClient(saved);
      else await loadSales({ clearMessages: false, showLoading: false });
      const label = kind === 'thank-you' ? 'Bekreftelse' : kind === '3d' ? 'Påminnelse 3 dager' : kind === '1h' ? 'Påminnelse 1 time' : 'Påminnelse 24 timer';
      setNotice(`${label} sendt til ${to}${data?.from ? ` fra ${data.from}` : ''}.`);
      const warnings = Array.isArray(data?.warnings) ? data.warnings.filter(Boolean) : [];
      if (warnings.length) setError(warnings.join(' | '));
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not send email');
      return false;
    } finally {
      setSendingMailKey(null);
    }
  }

  function ownerLabel(owner: SalesOwnerOption) {
    if (owner.name && owner.username) return `${owner.name} · ${owner.username}`;
    return owner.name || owner.username || owner.accountKey;
  }

  function toggleClientSelected(clientId: string) {
    setSelectedClientIds((prev) => (
      prev.includes(clientId) ? prev.filter((id) => id !== clientId) : [...prev, clientId]
    ));
  }

  function toggleSelectAllVisible() {
    if (allVisibleSelected) {
      const hide = new Set(visibleSelectableIds);
      setSelectedClientIds((prev) => prev.filter((id) => !hide.has(id)));
      return;
    }
    setSelectedClientIds((prev) => [...new Set([...prev, ...visibleSelectableIds])]);
  }

  function handleClientCardClick(event: React.MouseEvent<HTMLElement>, clientId: string) {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    if (target.closest('button, a, input, select, textarea, label, audio, details, summary')) return;
    if (window.getSelection()?.toString()) return;
    toggleClientSelected(clientId);
  }

  function closeHeaderMenus() {
    setHeaderPanel(null);
    setProductMenuOpen(false);
    setAccountMenuOpen(false);
  }

  function toggleHeaderPanel(panel: SalesHeaderPanel) {
    setProductMenuOpen(false);
    setAccountMenuOpen(false);
    setHeaderPanel((current) => {
      const next = current === panel ? null : panel;
      if (next === 'map') setMapMounted(true);
      return next;
    });
  }

  function togglePeekCard(clientId: string) {
    setPeekCardIds((prev) => ({ ...prev, [clientId]: !prev[clientId] }));
  }

  function toggleTimelineBucket(id: string) {
    setCollapsedBuckets((prev) => {
      const next = { ...prev, [id]: !prev[id] };
      try {
        window.localStorage.setItem(SALES_BUCKETS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  }

  function renderCategoryMore(bucketId: string, count: number, className = '') {
    if (count <= SALES_COMPACT_PREVIEW) return null;
    const collapsed = collapsedBuckets[bucketId] !== false;
    return (
      <button
        type="button"
        onClick={() => toggleTimelineBucket(bucketId)}
        className={`inline-flex items-center justify-center gap-1 py-1.5 text-sm text-gray-300 hover:text-white ${className}`}
      >
        <span>{collapsed ? `Vis alle ${count} kunder` : 'Vis færre'}</span>
        <ChevronDown size={16} className={`shrink-0 transition-transform ${collapsed ? '' : 'rotate-180'}`} />
      </button>
    );
  }

  function formatBulkResult(data: Record<string, unknown>, action = '') {
    const updated = Number(data.updated) || 0;
    const deleted = Number(data.deleted) || 0;
    const skipped = Number(data.skipped) || 0;
    const failed = Number(data.failed) || 0;
    if (action === 'send-welcome') {
      const parts = [];
      if (updated) parts.push(`${updated} bekreftelse${updated === 1 ? '' : 'r'} sendt`);
      if (skipped) parts.push(`${skipped} hoppet over`);
      if (failed) parts.push(`${failed} feilet`);
      return parts.length ? `${parts.join(', ')}.` : 'Ingen bekreftelse sendt.';
    }
    const parts = [];
    if (updated) parts.push(`${updated} updated`);
    if (deleted) parts.push(`${deleted} deleted`);
    if (skipped) parts.push(`${skipped} skipped`);
    if (failed) parts.push(`${failed} failed`);
    return parts.length ? `Bulk action: ${parts.join(', ')}.` : 'Bulk action finished.';
  }

  async function runBulkAction(
    action: 'assign' | 'delete' | 'not-sold' | 'secondary' | 'restore' | 'send-welcome',
    extra: { ownerId?: string; reason?: string; clientIds?: string[]; interest?: string } = {},
  ) {
    const clientIds = extra.clientIds?.length ? extra.clientIds : selectedClientIds;
    if (!clientIds.length || bulkBusy) return;
    const count = clientIds.length;
    const payload = { ...extra };
    if (action === 'assign') {
      if (!isSalesAdmin) return;
      const ownerId = payload.ownerId || bulkAssignOwnerId;
      if (!ownerId) {
        setError('Choose a sales rep to send the selected clients to.');
        return;
      }
      payload.ownerId = ownerId;
      if (!window.confirm(`Tildel ${count} valgte kunder til selgeren? Bekreftelse sendes bare hvis møtetiden er frem i tid.`)) return;
    }
    if (action === 'send-welcome') {
      if (!window.confirm(`Send bekreftelse til ${count} kund${count === 1 ? 'e' : 'er'}? Den sendes fra selgeren som er tildelt.`)) return;
    }
    if (action === 'delete' && !window.confirm(`Permanently delete ${count} selected client${count === 1 ? '' : 's'}? This cannot be undone.`)) return;
    if (action === 'not-sold') {
      const reasonInput = window.prompt(`Optional reason for marking ${count} selected client${count === 1 ? '' : 's'} as not sold:`, '');
      if (reasonInput === null) return;
      payload.reason = reasonInput;
    }
    if (action === 'secondary') {
      const picked = productClients.filter((entry) => clientIds.includes(entry.id));
      openSecondaryPicker(picked, `${count} kunder`);
      return;
    }
    setBulkBusy(true);
    setError('');
    setNotice('');
    try {
      const data = await request('/admin/sales/bulk', {
        method: 'POST',
        body: JSON.stringify({
          action,
          clientIds,
          ownerId: payload.ownerId || '',
          reason: payload.reason || '',
        }),
      });
      setNotice(formatBulkResult(data as Record<string, unknown>, action));
      setSelectedClientIds([]);
      setBulkAssignOwnerId('');
      await loadSales({ clearMessages: false });
      if (action === 'delete') await loadOffers();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Bulk action failed');
    } finally {
      setBulkBusy(false);
    }
  }

  async function connectGoogleCalendar() {
    setError('');
    calendarConnectStopRef.current?.();
    try {
      const data = await request('/admin/sales/google/auth-url');
      const popup = window.open(String(data.authUrl || ''), 'asoldi-google-calendar', 'width=560,height=760');
      if (!popup) {
        setError('Popup blocked. Please allow popups and try again.');
        return;
      }
      const snapshot: CalendarConnectSnapshot = {
        connected: Boolean(calendarStatus?.connected),
        tokenUpdatedAt: String(calendarStatus?.tokenUpdatedAt || ''),
        googleEmail: String(calendarStatus?.googleEmail || ''),
      };
      setCalendarConnecting(true);
      setNotice('Finish signing in with Google. This page updates when the calendar is connected.');

      let stopped = false;
      const startedAt = Date.now();
      let channel: BroadcastChannel | null = null;
      let pollTimer = 0;

      const cleanup = () => {
        window.clearInterval(pollTimer);
        window.removeEventListener('message', onMessage);
        window.removeEventListener('storage', onStorage);
        try { channel?.close(); } catch { /* ignore */ }
        calendarConnectStopRef.current = null;
      };

      const stopWaiting = () => {
        if (stopped) return;
        stopped = true;
        cleanup();
        setCalendarConnecting(false);
      };

      const finishConnected = async (hint?: GoogleCalendarOAuthMessage) => {
        if (stopped) return;
        stopped = true;
        cleanup();
        if (hint?.connected) {
          setCalendarStatus((prev) => ({
            configured: prev?.configured !== false,
            calendarId: prev?.calendarId || '',
            redirectUri: prev?.redirectUri || '',
            tokenUpdatedAt: hint.tokenUpdatedAt || prev?.tokenUpdatedAt || '',
            accountKey: prev?.accountKey,
            loginRole: prev?.loginRole,
            loginUsername: prev?.loginUsername,
            loginAccountKey: prev?.loginAccountKey,
            connected: true,
            googleEmail: hint.googleEmail || prev?.googleEmail,
            googleName: hint.googleName || prev?.googleName,
          }));
        }
        const next = await loadCalendarStatus();
        const email = next?.googleEmail || hint?.googleEmail || '';
        setNotice(email ? `Google Calendar connected as ${email}.` : 'Google Calendar connected.');
        setCalendarConnecting(false);
        setCalendarPanelOpen(false);
      };

      const finishFailed = (message = '') => {
        if (stopped) return;
        setError(message || 'Google Calendar connection failed.');
        setNotice('');
        stopWaiting();
      };

      const onPayload = (payload: GoogleCalendarOAuthMessage) => {
        if (payload.connected) void finishConnected(payload);
        else finishFailed(payload.error || '');
      };

      const onMessage = (event: MessageEvent) => {
        if (event.origin !== window.location.origin) return;
        if (!isGoogleCalendarOAuthMessage(event.data)) return;
        onPayload(event.data);
      };

      const onStorage = (event: StorageEvent) => {
        if (event.key !== GOOGLE_CALENDAR_OAUTH_EVENT || !event.newValue) return;
        try {
          const parsed = JSON.parse(event.newValue) as unknown;
          if (isGoogleCalendarOAuthMessage(parsed)) onPayload(parsed);
        } catch {
          // Ignore a leftover or partial storage write.
        }
        try { window.localStorage.removeItem(GOOGLE_CALENDAR_OAUTH_EVENT); } catch { /* ignore */ }
      };

      window.addEventListener('message', onMessage);
      window.addEventListener('storage', onStorage);
      try {
        channel = new BroadcastChannel(GOOGLE_CALENDAR_OAUTH_EVENT);
        channel.onmessage = (event) => {
          if (isGoogleCalendarOAuthMessage(event.data)) onPayload(event.data);
        };
      } catch {
        // BroadcastChannel is unavailable in some embedded browsers.
      }

      pollTimer = window.setInterval(() => {
        void (async () => {
          if (stopped) return;
          if (Date.now() - startedAt > GOOGLE_CALENDAR_CONNECT_MAX_MS) {
            setNotice('');
            stopWaiting();
            return;
          }
          const next = await loadCalendarStatus();
          if (stopped) return;
          if (calendarStatusLooksUpdated(snapshot, next)) {
            const email = next?.googleEmail || '';
            setNotice(email ? `Google Calendar connected as ${email}.` : 'Google Calendar connected.');
            stopWaiting();
            setCalendarPanelOpen(false);
          }
        })();
      }, GOOGLE_CALENDAR_CONNECT_POLL_MS);

      calendarConnectStopRef.current = stopWaiting;
    } catch (err) {
      setCalendarConnecting(false);
      setError(err instanceof Error ? err.message : 'Failed to start Google OAuth');
    }
  }

  function openPublicPreview(client: SalesClient) {
    if (!clientHasPublicPreviewSnapshot(client)) {
      setPreviewMissingToastId(client.id);
      if (previewMissingTimerRef.current) window.clearTimeout(previewMissingTimerRef.current);
      previewMissingTimerRef.current = window.setTimeout(() => {
        setPreviewMissingToastId((current) => (current === client.id ? null : current));
      }, 3000);
      return;
    }
    window.open(getPublicClientPreviewUrl(client), '_blank');
  }

  function openPublicContract(client: SalesClient) {
    const href = getPublicClientContractUrl(client);
    if (!href) return;
    window.open(href, '_blank');
  }

  function copyPublicContract(client: SalesClient) {
    const href = getPublicClientContractUrl(client);
    if (!href) {
      setError('Could not copy contract URL');
      return;
    }
    void navigator.clipboard.writeText(href).then(
      () => setNotice(`Copied ${href}`),
      () => setError('Could not copy contract URL')
    );
  }

  function applyClientNameSearch(e?: React.FormEvent) {
    if (e) e.preventDefault();
    setClientSearchQuery(normalizeClientSearchText(clientSearchInput));
  }

  function clearClientNameSearch() {
    setClientSearchInput('');
    setClientSearchQuery('');
    setOwnerFilter('');
    setPipelineFilter('');
    setMeetingModeFilter('');
    setNextActionFromDate('');
    setNextActionToDate('');
    setListCategoryOverride(null);
  }

  const showCalendarConnect = calendarStatus?.configured !== false;
  const loggedInAs = calendarStatus?.loginUsername || 'this Sales login';

  function renderSalesClientDetails(client: SalesClient) {
    const clientIsSsu = isSsuClient(client);
    const publicPreviewUrl = getPublicClientPreviewUrl(client);
    const publicContractUrl = getPublicClientContractUrl(client);
    const offerSent = Boolean(client.progression?.offerSent);
    const clientOffers = offers.filter((entry) => entry.salesClientId === client.id);
    const showMailActions = showMailActionsId === client.id;
    const booking = salesBookingFacts(client);
    const bookingRows = [
      ['Booket av', booking.booker],
      ['Booket', formatBookingWhen(booking.bookedAt)],
      ['Booket for', formatBookingWhen(booking.meetingFor)],
      ['Liste', booking.listName],
    ];
    const meetLink = salesMeetLink(client);
    const recordingSummary = salesRecordingSummary(client, { nowMs: meetingNowMs, hasMeetLink: Boolean(meetLink) });
    const reminderStamp = (iso?: string) => (iso ? formatWhen(iso) : 'Venter / hoppet over');
    const websiteSold = Boolean(client.progression?.contractSigned);
    const isWin = clientIsSalesWin(client);
    const meetingAt = clientMeetingAtIso(client);
    const missed = salesMissedMeeting(client, meetingNowMs) as {
      kind: 'noShow' | 'skipped' | 'auto';
      label: string;
      undoable: boolean;
    } | null;
    const meetingHeld = Boolean(client.progression?.meetingHeld || client.progression?.offerSent || websiteSold);
    const canMarkMissed = Boolean(meetingAt) && !missed && !meetingHeld;
    const missedBusy = readUpBusyId === client.id;
    const missBlockedTitle = meetingHeld
      ? 'Møtet er allerede markert som holdt.'
      : !meetingAt
        ? 'Sett møtetid først.'
        : missed
          ? `Allerede merket: ${missed.label}`
          : '';
    const interestLabel = secondaryInterestLabel(client.secondaryInterest);
    const detailsBtn = 'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 text-white text-xs hover:bg-white/15 disabled:opacity-50';
    return (
    <div className="space-y-3 pt-2">
      <p className="text-[11px] text-gray-500">
        Lenker, adresse, bransje og opptak ligger på Kundekort (side 1). Dette er booking, e-post og kalender for kunden — samme uansett fane.
      </p>
      <div className="rounded-xl bg-black/20 border border-white/10 p-3 space-y-2">
        <div className="text-[10px] font-semibold uppercase tracking-wide text-gray-400">Handlinger</div>
        {isSalesAdmin ? (
          <label className="flex items-center gap-2 text-[11px] text-gray-400">
            <span className="shrink-0">Selger</span>
            <select
              aria-label="Selger"
              value={
                salesRepOptions.some((owner) => owner.accountKey === (client.ownerId || ''))
                  ? (client.ownerId || '')
                  : ''
              }
              disabled={assigningOwnerId === client.id || !salesRepOptions.length}
              onChange={(event) => void assignClientOwner(client, event.target.value)}
              className="min-w-0 flex-1 rounded-md bg-black/30 border border-white/10 text-gray-200 px-2 py-1 disabled:opacity-50"
            >
              {!salesRepOptions.some((owner) => owner.accountKey === (client.ownerId || '')) && (
                <option value="" disabled>
                  {assigningOwnerId === client.id ? 'Tildeler…' : 'Ikke tildelt'}
                </option>
              )}
              {salesRepOptions.map((owner) => (
                <option key={owner.accountKey} value={owner.accountKey}>
                  {ownerLabel(owner)}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {!salesRepOptions.length && isSalesAdmin ? (
          <p className="text-xs text-gray-400">Ingen selgere å velge. Legg til en selger under Admin først.</p>
        ) : null}
        <div className="flex flex-wrap items-center gap-1.5">
          {!clientIsSsu ? (
            <>
              <div className="relative">
                <button
                  type="button"
                  onClick={() => openPublicPreview(client)}
                  className={detailsBtn}
                  title={clientHasPublicPreviewSnapshot(client) ? 'Åpne nettside-preview i ny fane' : 'Ingen preview publisert ennå'}
                >
                  <ExternalLink size={13} />
                  Åpne preview
                </button>
                {previewMissingToastId === client.id && (
                  <div
                    role="status"
                    className="absolute left-0 bottom-full mb-1 z-20 whitespace-nowrap rounded-md border border-amber-700/40 bg-amber-950/95 px-2.5 py-1.5 text-[11px] text-amber-100 shadow-lg"
                  >
                    Not on asoldi.com yet
                  </div>
                )}
              </div>
              <button
                type="button"
                onClick={() => void navigator.clipboard.writeText(publicPreviewUrl).then(
                  () => setNotice(`Copied ${publicPreviewUrl}`),
                  () => setError('Could not copy preview URL')
                )}
                className={detailsBtn}
                title={publicPreviewUrl}
              >
                <Copy size={13} />
                Kopier preview
              </button>
              {offerSent ? (
                <>
                  <button
                    type="button"
                    onClick={() => openPublicContract(client)}
                    className={detailsBtn}
                    title="Åpne signeringslenken"
                  >
                    <FileText size={13} />
                    Åpne kontraktlenke
                  </button>
                  <button
                    type="button"
                    onClick={() => copyPublicContract(client)}
                    className={detailsBtn}
                    title={publicContractUrl}
                  >
                    <Copy size={13} />
                    Kopier kontraktlenke
                  </button>
                </>
              ) : null}
            </>
          ) : null}
          <button
            type="button"
            onClick={() => void markSecondary(client)}
            disabled={statusBusyId === `secondary:${client.id}` || websiteSold}
            className={`${detailsBtn} ${
              client.status === 'secondary'
                ? 'bg-violet-500/20 border border-violet-400/40 text-violet-100'
                : ''
            }`}
            title={websiteSold ? 'Angre kontrakt signert først hvis dette var et uhell' : 'Velg Redesign, Consulting eller et sekundært produkt'}
          >
            {statusBusyId === `secondary:${client.id}` ? <Loader2 size={13} className="animate-spin" /> : <Layers size={13} />}
            {client.status === 'secondary' && interestLabel ? `Sekundær · ${interestLabel}` : 'Sekundær'}
          </button>
          <button
            type="button"
            onClick={() => void markNotSold(client)}
            disabled={statusBusyId === `not-sold:${client.id}` || websiteSold}
            className={detailsBtn}
            title={websiteSold ? 'Angre kontrakt signert først hvis dette var et uhell' : 'Arkiver kunden som ikke solgt'}
          >
            {statusBusyId === `not-sold:${client.id}` ? <Loader2 size={13} className="animate-spin" /> : <ArchiveX size={13} />}
            Ikke solgt
          </button>
          <button
            type="button"
            onClick={() => void setPlaybookStep(client, 'noShow', true, 'Møtte ikke opp')}
            disabled={missedBusy || !canMarkMissed}
            className={detailsBtn}
            title={canMarkMissed
              ? 'Kunden kom ikke. Skriver «Møtte ikke opp» i Notater og ber om ny møtetid.'
              : missBlockedTitle}
          >
            {missedBusy ? <Loader2 size={13} className="animate-spin" /> : <UserX size={13} />}
            Møtte ikke opp
          </button>
          <button
            type="button"
            onClick={() => {
              const line = promptSkipMeetingNote();
              if (!line) return;
              void setPlaybookStep(client, 'skip', true, line);
            }}
            disabled={missedBusy || !canMarkMissed}
            className={detailsBtn}
            title={canMarkMissed
              ? 'Hopp over møtet. Du skriver grunnen i Notater, også om det allerede står noe der.'
              : missBlockedTitle}
          >
            {missedBusy ? <Loader2 size={13} className="animate-spin" /> : <SkipForward size={13} />}
            Skip
          </button>
          {missed?.undoable ? (
            <button
              type="button"
              onClick={() => void setPlaybookStep(client, missed.kind === 'noShow' ? 'noShow' : 'skip', false)}
              disabled={missedBusy}
              className={detailsBtn}
              title={`Angre «${missed.label}». Kunden går tilbake dit den var.`}
            >
              {missedBusy ? <Loader2 size={13} className="animate-spin" /> : <Undo2 size={13} />}
              Angre {missed.label.toLowerCase()}
            </button>
          ) : null}
          {isWin ? (
            <button
              type="button"
              onClick={() => void toggleProgress(client, 'contractSigned')}
              disabled={progressBusyKey === `${client.id}:contractSigned`}
              className={detailsBtn}
              title="Angre kontrakt signert og send kunden tilbake i handlinglisten"
            >
              Tilbake til salg
            </button>
          ) : null}
        </div>
      </div>
      <div className="rounded-xl bg-black/20 border border-white/10 p-3">
        <div className="text-[10px] font-semibold uppercase tracking-wide text-gray-400 mb-2">Booking</div>
        <ul className="space-y-1 text-xs">
          {bookingRows.map(([label, value]) => (
            <li key={label} className="flex gap-2">
              <span className="text-gray-500 shrink-0">{label}</span>
              {value
                ? <span className="text-gray-200 min-w-0">{value}</span>
                : <span className="text-red-300">Mangler</span>}
            </li>
          ))}
        </ul>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => setShowMailActionsId((current) => (current === client.id ? null : client.id))}
          className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs ${
            showMailActions ? 'bg-[#FF5B00] text-white' : 'bg-white/10 text-white hover:bg-white/15'
          }`}
        >
          <Mail size={13} />
          {showMailActions ? 'Skjul e-posthandlinger' : 'Vis e-posthandlinger'}
        </button>
        <button
          type="button"
          onClick={() => openClientFlow(client, 1)}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 text-white text-xs hover:bg-white/15"
          title="Åpne Kundekort side 1: lenker, adresse, bransje og booker-opptak"
        >
          <FileText size={13} />
          Kundekort
        </button>
        {meetLink ? (
          <button
            type="button"
            onClick={() => void openOwnedMeet(client)}
            disabled={meetOpeningId === client.id}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 text-white text-xs hover:bg-white/15 disabled:opacity-50"
          >
            {meetOpeningId === client.id ? <Loader2 size={13} className="animate-spin" /> : <ExternalLink size={13} />}
            Møtelenke
          </button>
        ) : null}
        {!clientIsSsu && isValidClientEmail(client.clientEmail) && (
          <button
            type="button"
            onClick={() => void connectPortalUser(client)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#FF5B00] text-white text-xs hover:bg-[#e55200]"
            title={client.portalConnectedAt ? 'Koble nettsiden til kundekontoen på nytt' : 'Finn kundekontoen og koble valgt tier'}
          >
            <Users size={13} />
            {client.portalUserId ? 'Koblet' : 'Connect'}
          </button>
        )}
      </div>
      {showMailActions && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl bg-black/20 border border-white/10 p-3">
          {([
            ['thank-you', 'Bekreftelse'],
            ['3d', '3 dager'],
            ['24h', '24 timer'],
            ['1h', '1 time'],
          ] as const).map(([kind, label]) => (
            <button
              key={kind}
              type="button"
              onClick={() => void sendClientMail(client, kind)}
              disabled={Boolean(sendingMailKey)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 text-white text-xs hover:bg-white/15 disabled:opacity-50"
            >
              {sendingMailKey === `${client.id}:${kind}` ? <Loader2 size={13} className="animate-spin" /> : <Mail size={13} />}
              {label}
            </button>
          ))}
          <button
            type="button"
            onClick={() => openMailComposer(client, 'thank-you')}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 text-white text-xs hover:bg-white/15"
            title="Åpne malen, bytt mottaker og send"
          >
            Rediger først
          </button>
        </div>
      )}
      <MeetingGuestsEditor client={client} request={request} onSaved={applySavedClient} onError={setError} />
      <div className="rounded-xl bg-black/20 border border-white/10 p-3 space-y-2">
        <div className="text-[10px] font-semibold uppercase tracking-wide text-gray-400">Kundekonto</div>
        <label className="block text-xs text-gray-400">
          E-post på asoldi.com
          <input
            key={`${client.id}:${client.clientEmail || ''}`}
            type="email"
            defaultValue={client.clientEmail || ''}
            placeholder="Kontoen kunden oppretter på asoldi.com"
            onBlur={(event) => void saveClientEmail(client, event.target.value).catch((err) => {
              setError(err instanceof Error ? err.message : 'Kunne ikke lagre klient-e-post');
            })}
            className="mt-1 w-full rounded-md bg-black/30 border border-white/10 text-white text-xs px-2 py-1.5"
          />
        </label>
        {client.portalConnectedAt ? (
          <p className="text-[11px] text-emerald-300">Koblet {formatWhen(client.portalConnectedAt)}</p>
        ) : (
          <p className="text-[11px] text-gray-500">Ikke koblet til en kundekonto ennå.</p>
        )}
      </div>
      <div className="rounded-xl bg-black/20 border border-white/10 p-3">
        <div className="text-[10px] font-semibold uppercase tracking-wide text-gray-400 mb-2">Kalender & utsendelser</div>
        <ul className="space-y-1 text-xs text-gray-300">
          <li>
            Varighet: {durationForMode(client.meetingMode)} min
            {client.meetingMode === 'online' ? ' i kalenderen (kunden ser 30)' : ''}
          </li>
          {client.calendar?.eventId ? <li>Kalender-event: {client.calendar.eventId}</li> : null}
          {client.calendar?.accountKey ? <li>Kalenderkonto: {client.calendar.accountKey}</li> : null}
          <li className="flex flex-wrap items-center gap-1.5">
            <span>Fireflies:</span>
            {recordingSummary.state ? (
              <RecordingChip
                state={recordingSummary.state}
                hasTranscript={recordingSummary.hasTranscript}
                label={recordingSummary.text}
                tone={recordingSummary.tone}
              />
            ) : (
              <span>{recordingSummary.text}</span>
            )}
            {recordingSummary.detail ? <span className="text-gray-500">{recordingSummary.detail}</span> : null}
          </li>
          <li>
            Bekreftelse: {client.reminders?.thankYouSentAt ? formatWhen(client.reminders.thankYouSentAt) : 'Ikke sendt'}
            {showMailActions && (
              <button
                type="button"
                onClick={() => void sendClientMail(client, 'thank-you')}
                disabled={Boolean(sendingMailKey)}
                className="ml-2 text-[#FF5B00] hover:underline disabled:opacity-50"
              >
                {sendingMailKey === `${client.id}:thank-you`
                  ? 'Sender…'
                  : client.reminders?.thankYouSentAt
                    ? 'Send på nytt'
                    : 'Send nå'}
              </button>
            )}
          </li>
          <li>3 dager: {reminderStamp(client.reminders?.reminder3dSentAt)}</li>
          <li>24 timer: {reminderStamp(client.reminders?.reminder24hSentAt)}</li>
          <li>1 time: {reminderStamp(client.reminders?.reminder1hSentAt)}</li>
          {showMailActions ? (
            <li>
              Send påminnelse:
              <button type="button" onClick={() => void sendClientMail(client, '3d')} disabled={Boolean(sendingMailKey)} className="ml-2 text-[#FF5B00] hover:underline disabled:opacity-50">3 dager</button>
              <button type="button" onClick={() => void sendClientMail(client, '24h')} disabled={Boolean(sendingMailKey)} className="ml-2 text-[#FF5B00] hover:underline disabled:opacity-50">24 timer</button>
              <button type="button" onClick={() => void sendClientMail(client, '1h')} disabled={Boolean(sendingMailKey)} className="ml-2 text-[#FF5B00] hover:underline disabled:opacity-50">1 time</button>
              <button type="button" onClick={() => openMailComposer(client, '24h')} className="ml-2 text-gray-400 hover:underline">Rediger</button>
            </li>
          ) : (
            <li className="text-gray-500">Påminnelser sendes automatisk.</li>
          )}
        </ul>
      </div>
      <details className="rounded-xl bg-black/20 border border-white/10 p-3 text-xs text-gray-200">
        <summary className="cursor-pointer text-[10px] font-semibold uppercase tracking-wide text-gray-400">MyPhoner</summary>
        <ul className="mt-2 space-y-1 text-gray-300">
          <li>Lead ID: {client.myphoner?.leadId || '—'}</li>
          <li>Liste: {client.myphoner?.listName || client.myphoner?.listId || '—'}</li>
          <li>Kategori: {client.myphoner?.winnerCategory || '—'}</li>
          <li>Siste vinner-sync: {client.myphoner?.lastWinnerWebhookAt ? formatWhen(client.myphoner.lastWinnerWebhookAt) : '—'}</li>
          <li>Siste opptak-sync: {client.myphoner?.lastRecordingWebhookAt ? formatWhen(client.myphoner.lastRecordingWebhookAt) : '—'}</li>
          <li>Opptak-status: {client.myphoner?.latestRecordingSyncReason || '—'}</li>
          <li>Call ID: {client.myphoner?.latestCallId || '—'}</li>
          <li>Samtale startet: {client.myphoner?.latestCallStartedAt ? formatWhen(client.myphoner.latestCallStartedAt) : '—'}</li>
        </ul>
        <p className="mt-2 text-[11px] text-gray-500">
          {client.myphoner?.latestRecordingUrl
            ? 'Lytt til opptaket på Kundekort (Les deg opp).'
            : 'Ingen booker-opptak synket ennå.'}
        </p>
      </details>

      {!clientIsSsu && (
      <>
      <div className="rounded-xl bg-black/20 border border-white/10 p-3 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm text-white font-medium">
            <Tag size={14} className="text-[#FF5B00]" />
            Tilbud (nettsidekode)
          </div>
          <button
            type="button"
            onClick={() => openOfferPanel(client)}
            className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-[#FF5B00] text-white text-xs hover:bg-[#e55200]"
          >
            <Gift size={13} />
            {offerOpenId === client.id ? 'Lukk' : 'Gi tilbud'}
          </button>
        </div>

        {clientOffers.length > 0 && (
          <div className="space-y-2">
            {clientOffers.map((offer) => (
              <div
                key={offer.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[#1a1a1a] border border-white/10 px-3 py-2"
              >
                <div className="flex items-center gap-3 text-sm">
                  <span className="px-2 py-1 rounded bg-[#FF5B00]/20 text-[#ff8a4d] font-mono tracking-widest text-base">{offer.code}</span>
                  <span className="text-gray-200">{offer.planName}</span>
                  <span className="text-gray-500">{offer.price}</span>
                </div>
                <div className="flex items-center gap-2 text-xs">
                  <span className="text-gray-400">{offer.targetEmail || 'Ikke tildelt'}</span>
                  <span className={`px-2 py-0.5 rounded ${offer.claimed ? 'bg-green-900/40 text-green-300' : 'bg-amber-900/30 text-amber-300'}`}>
                    {offer.claimed ? 'Innløst' : 'Aktiv'}
                  </span>
                  {offer.previewUrl && (
                    <button
                      type="button"
                      onClick={() => window.open(offer.previewUrl, '_blank')}
                      className="inline-flex items-center gap-1 text-gray-300 hover:text-white"
                    >
                      <ExternalLink size={12} />
                      Forhåndsvis
                    </button>
                  )}
                  <button type="button" onClick={() => void deleteOffer(offer.id)} className="text-gray-400 hover:text-red-400" aria-label="Slett tilbud">
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {offerOpenId === client.id && (
          <div className="rounded-lg bg-[#1a1a1a] border border-white/10 p-4 space-y-4">
            <div>
              <label className="block text-xs text-gray-400 mb-1">Velg tier (anbefalt plan)</label>
              <div className="grid sm:grid-cols-3 gap-2">
                {OFFER_TIERS.map((tier) => (
                  <button
                    key={tier.id}
                    type="button"
                    onClick={() => setOfferPlanId(tier.id)}
                    className={`text-left rounded-lg border px-3 py-2 transition-colors ${
                      offerPlanId === tier.id ? 'border-[#FF5B00] bg-[#FF5B00]/10' : 'border-white/10 bg-black/20 hover:border-white/20'
                    }`}
                  >
                    <div className="text-sm text-white">{tier.name}</div>
                    <div className="text-xs text-gray-400">{tier.price}</div>
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className="block text-xs text-gray-400 mb-1">Søk etter bruker (e-post, navn eller bedrift)</label>
              {offerSelectedUser ? (
                <div className="flex items-center justify-between rounded-lg border border-white/10 bg-black/30 px-3 py-2">
                  <div className="text-sm">
                    <div className="text-white">{offerSelectedUser.name || offerSelectedUser.email}</div>
                    <div className="text-xs text-gray-400">
                      {offerSelectedUser.email}
                      {offerSelectedUser.businessName ? ` · ${offerSelectedUser.businessName}` : ''}
                    </div>
                  </div>
                  <button type="button" onClick={() => setOfferSelectedUser(null)} className="text-gray-400 hover:text-white" aria-label="Fjern valgt bruker">
                    <X size={15} />
                  </button>
                </div>
              ) : (
                <>
                  <div className="relative">
                    <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                    <input
                      value={offerSearch}
                      onChange={(e) => setOfferSearch(e.target.value)}
                      placeholder="Søk på e-post, navn eller bedrift…"
                      className="w-full pl-9 pr-9 py-2 rounded-lg bg-black/30 border border-white/10 text-white text-sm"
                    />
                    {offerSearching && (
                      <Loader2 size={14} className="absolute right-3 top-1/2 -translate-y-1/2 animate-spin text-gray-400" />
                    )}
                  </div>
                  {offerResults.length > 0 ? (
                    <div className="mt-2 max-h-40 overflow-y-auto rounded-lg border border-white/10 divide-y divide-white/5">
                      {offerResults.map((result) => (
                        <button
                          key={result.userId}
                          type="button"
                          onClick={() => {
                            setOfferSelectedUser(result);
                            setOfferResults([]);
                          }}
                          className="w-full text-left px-3 py-2 hover:bg-white/5"
                        >
                          <div className="text-sm text-white">{result.name || result.email}</div>
                          <div className="text-xs text-gray-400">
                            {result.email}
                            {result.businessName ? ` · ${result.businessName}` : ''}
                          </div>
                        </button>
                      ))}
                    </div>
                  ) : !offerSearching ? (
                    <p className="mt-2 text-xs text-gray-500">
                      {offerSearch.trim()
                        ? 'Ingen klientbrukere matcher søket.'
                        : 'Ingen klientbrukere funnet ennå.'}
                    </p>
                  ) : null}
                  <p className="mt-1 text-[11px] text-gray-500">
                    Kun brukere med klient-innlogging vises her. Velg en bruker for å sende tilbudet rett i to-do-listen deres. Uten valgt bruker kan kunden løse inn tilbudet med nettsidekoden.
                  </p>
                </>
              )}
            </div>

            <div>
              <label className="block text-xs text-gray-400 mb-1">Notat (valgfritt)</label>
              <textarea
                rows={2}
                value={offerNote}
                onChange={(e) => setOfferNote(e.target.value)}
                className="w-full px-3 py-2 rounded-lg bg-black/30 border border-white/10 text-white text-sm resize-y"
              />
            </div>

            {client.websiteImport?.previewUrl ? (
              <p className="text-[11px] text-gray-400">Forhåndsvisning av importert nettside legges automatisk ved tilbudet.</p>
            ) : (
              <p className="text-[11px] text-gray-500">Tips: utvikler publiserer preview slik at tilbudet får offentlig forhåndsvisning.</p>
            )}

            {lastCreatedCode && (
              <div className="rounded-lg border border-green-600/40 bg-green-900/20 px-3 py-2 text-sm text-green-200">
                Tilbud opprettet. Nettsidekode:{' '}
                <span className="font-mono tracking-widest text-base text-white">{lastCreatedCode}</span>
              </div>
            )}

            <button
              type="button"
              onClick={() => void createOffer(client)}
              disabled={creatingOffer}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#FF5B00] text-white text-sm hover:bg-[#e55200] disabled:opacity-50"
            >
              {creatingOffer ? <Loader2 size={14} className="animate-spin" /> : <Gift size={14} />}
              Opprett tilbud
            </button>
          </div>
        )}
      </div>
      </>
      )}
    </div>
    );
  }

  function renderSalesClientCard(client: SalesClient, isWin = false, compact = false) {
            const clientIsSsu = isSsuClient(client);
            const publicPreviewUrl = getPublicClientPreviewUrl(client);
            const clientOffers = offers.filter((entry) => entry.salesClientId === client.id);
            const expanded = expandedId === client.id;
            const nextAction = getActiveNextAction(client);
            const nextActionWhen = formatNextActionWhen(nextAction?.dueAt);
            // Important contact point: any action on the calendar, even if a reminder sits above it.
            const calendarAction = getCalendarNextAction(client);
            const goalFilled = salesGoalFilledCount(client);
            const websiteSold = Boolean(client.progression?.contractSigned);
            const clientSelected = selectedClientIds.includes(client.id);
            const confirmationGaps = client.reminders?.thankYouSentAt ? [] : confirmationSendGaps(client);
            const needsConfirmation = clientNeedsConfirmationSend(client);
            const interestLabel = secondaryInterestLabel(client.secondaryInterest);
            const peeked = Boolean(peekCardIds[client.id]);
            const showCompact = compact && !peeked;
            return (
              <React.Fragment key={client.id}>
                <div
                  data-sales-client-card
                  onClick={(event) => handleClientCardClick(event, client.id)}
                  className={`rounded-2xl border flex flex-col cursor-pointer min-w-0 ${
                    showCompact ? 'p-2.5 gap-1' : 'p-3 sm:p-4 gap-2 sm:gap-3'
                  } ${
                    clientSelected
                      ? `bg-[#2a2a2a] hover:bg-[#323232] ${SALES_CARD_SELECTED}`
                      : confirmationGaps.length
                        ? 'bg-[#2a2a2a] hover:bg-[#353535] border-red-500/70 ring-1 ring-red-500/30'
                        : calendarAction
                        ? 'bg-[#2a2a2a] hover:bg-[#353535] border-sky-400/50 ring-1 ring-sky-400/20 shadow-[0_0_0_3px_rgba(56,189,248,0.06)]'
                        : 'bg-[#2a2a2a] hover:bg-[#353535] border-white/10'
                  }`}
                >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 min-w-0 flex-wrap">
                      <input
                        type="checkbox"
                        checked={clientSelected}
                        onChange={() => toggleClientSelected(client.id)}
                        onClick={(event) => event.stopPropagation()}
                        aria-label={`Select ${client.businessName || 'client'}`}
                        className="h-4 w-4 shrink-0 accent-[#FF5B00] cursor-pointer"
                      />
                      <h3 className="text-white font-semibold truncate min-w-0 flex-1 text-sm sm:text-base">{client.businessName || 'Unnamed business'}</h3>
                      {clientIsNewlyAssigned(client) ? (
                        <span className="sales-chip-ny shrink-0 text-[11px] px-2 py-0.5 rounded font-semibold bg-lime-500/15 border border-lime-500/40 text-lime-200">Ny</span>
                      ) : null}
                      {isWin ? (
                        <span className="shrink-0 text-[11px] px-2 py-0.5 rounded bg-emerald-900/40 text-emerald-200 border border-emerald-700/40">Solgt</span>
                      ) : null}
                      {showCompact ? <FirefliesLiveChip client={client} /> : null}
                      <SignedContractPill client={client} className="shrink-0" />
                      <InboxPills client={client} className="shrink-0" />
                      {interestLabel ? (
                        <span className={`shrink-0 px-2 py-0.5 rounded text-[11px] bg-violet-500/15 border border-violet-400/40 text-violet-100 truncate ${showCompact ? 'max-w-[52%]' : 'max-w-[46%]'}`}>
                          {interestLabel}
                        </span>
                      ) : confirmationGaps.length > 0 ? (
                        <span className={`shrink-0 px-2 py-0.5 rounded text-[11px] bg-red-500/15 border border-red-500/40 text-red-200 truncate ${showCompact ? 'max-w-[52%]' : 'max-w-[46%]'}`} title={`Mangler ${confirmationGaps.join(', ')}`}>
                          Bekreftelse stoppet
                        </span>
                      ) : needsConfirmation ? (
                        <span className={`shrink-0 px-2 py-0.5 rounded text-[11px] bg-amber-500/15 border border-amber-500/40 text-amber-200 truncate ${showCompact ? 'max-w-[52%]' : 'max-w-[46%]'}`}>
                          Bekreftelse ikke sendt
                        </span>
                      ) : null}
                    </div>
                    <div className={`flex items-center gap-2 min-w-0 ${showCompact ? 'mt-1' : 'mt-1.5'}`}>
                      <SalesGoalProgressIcon filled={goalFilled} />
                      {nextAction?.name ? (
                        <>
                          <span className="truncate text-sm text-gray-100">{nextAction.name}</span>
                          {formatActionFormatLabel(nextAction.format) ? (
                            <span className="shrink-0 text-sm text-gray-300">{formatActionFormatLabel(nextAction.format)}</span>
                          ) : null}
                          {nextActionWhen ? (
                            <span className="shrink-0 text-sm text-gray-300">{nextActionWhen}</span>
                          ) : null}
                          {nextAction.addToCalendar ? (
                            <span
                              className="sales-chip-calendar shrink-0 px-1.5 py-px rounded border border-sky-400/30 bg-sky-400/10 text-[11px] uppercase tracking-wide font-semibold text-sky-200"
                              title="Ligger på kalenderen"
                            >
                              Kalender
                            </span>
                          ) : null}
                        </>
                      ) : (
                        <span className="text-sm text-red-400">sett neste handling</span>
                      )}
                    </div>
                    {(!showCompact && confirmationGaps.length > 0) && (
                      <div className="mt-2 rounded-lg border border-red-500/40 bg-red-500/10 px-2.5 py-1.5 text-[11px] leading-snug text-red-200">
                        Bekreftelse sendes ikke. Mangler {confirmationGaps.join(', ')}.
                      </div>
                    )}
                    {(client.contactPerson || client.contactPhone || client.contactEmail) ? (
                      <div className={`${showCompact ? 'mt-0.5' : 'mt-1'} flex items-center gap-1.5 text-xs text-gray-400 min-w-0`}>
                        <UserRound size={12} className="shrink-0" />
                        <span className="truncate">{client.contactPerson || 'No contact person'}</span>
                        {client.contactPhone ? (
                          <a
                            href={`tel:${client.contactPhone.replace(/\s+/g, '')}`}
                            onClick={(event) => event.stopPropagation()}
                            className="shrink-0 inline-flex items-center gap-1 hover:text-white"
                          >
                            <span aria-hidden="true">·</span>
                            <Phone size={11} />
                            {client.contactPhone}
                          </a>
                        ) : null}
                        {client.contactEmail ? (
                          <span className="truncate min-w-0">
                            <span aria-hidden="true"> · </span>
                            {client.contactEmail}
                            {client.contactEmailError?.message ? (
                              <span className="ml-1 text-red-400" title={client.contactEmailError.message}>
                                kom ikke fram
                              </span>
                            ) : null}
                          </span>
                        ) : null}
                      </div>
                    ) : null}
                    <div className={`${showCompact ? 'mt-0.5' : 'mt-1'} text-[11px] truncate`}>
                      <span className={`inline-flex items-center px-1.5 py-0.5 rounded font-semibold ${
                        client.meetingMode === 'in-person' ? 'bg-[#FF5B00] text-white' : 'bg-sky-500 text-white'
                      }`}>
                        {client.meetingMode === 'in-person' ? 'IRL' : 'Online'}
                      </span>
                      {client.meetingPlace ? <span className="ml-1.5 text-gray-500">{client.meetingPlace}</span> : ''}
                    </div>
                    {showCompact ? (
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          togglePeekCard(client.id);
                        }}
                        className="mt-0.5 mx-auto p-0.5 rounded text-gray-400 hover:text-white"
                        title="Vis mer på dette kortet"
                        aria-label="Vis mer på dette kortet"
                      >
                        <ChevronDown size={14} />
                      </button>
                    ) : null}
                    {!showCompact && isSalesAdmin && salesRepOptions.length > 0 && (
                      <label className="mt-2 flex items-center gap-2 text-[11px] text-gray-400">
                        <span className="shrink-0">Selger</span>
                        <select
                          value={
                            salesRepOptions.some((owner) => owner.accountKey === (client.ownerId || ''))
                              ? (client.ownerId || '')
                              : ''
                          }
                          disabled={assigningOwnerId === client.id}
                          onChange={(event) => void assignClientOwner(client, event.target.value)}
                          className="min-w-0 flex-1 rounded-md bg-black/30 border border-white/10 text-gray-200 px-2 py-1 disabled:opacity-50"
                        >
                          {!salesRepOptions.some((owner) => owner.accountKey === (client.ownerId || '')) && (
                            <option value="" disabled>
                              Ikke tildelt
                            </option>
                          )}
                          {salesRepOptions.map((owner) => (
                            <option key={owner.accountKey} value={owner.accountKey}>
                              {ownerLabel(owner)}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => openEdit(client)}
                    title="Edit client"
                    aria-label="Edit client"
                    className={`shrink-0 rounded-lg bg-white/10 text-white hover:bg-white/15 ${showCompact ? 'p-1' : 'p-2'}`}
                  >
                    <Pencil size={showCompact ? 12 : 14} />
                  </button>
                </div>

                {showCompact ? null : (
                <>
                <FirefliesLiveStatus client={client} onClient={applyUserClient} />
                <SalesGoalTimeline
                  client={client}
                  progressBusyKey={progressBusyKey}
                  actionBusy={nextActionBusyId === client.id}
                  onMutateAction={(body) => mutateNextAction(client, body)}
                  variant={isWin ? 'win' : 'active'}
                  onClient={applyUserClient}
                  isAdmin={isSalesAdmin}
                />
                {renderClientSalesLog(client)}
                <WorkshopIterationLog
                  client={client}
                  canMarkDone
                  onClient={(saved) => setClients((prev) => prev.map((entry) => (entry.id === saved.id ? saved : entry)))}
                />

                <div className="flex flex-wrap items-center gap-2">
                  {!clientIsSsu && (
                    <div className="relative">
                      <button
                        type="button"
                        onClick={() => openPublicPreview(client)}
                        className="inline-flex items-center gap-1.5 px-3 py-2 sm:py-1.5 min-h-[40px] sm:min-h-0 rounded-lg bg-white/10 text-white text-xs hover:bg-white/15"
                        title={publicPreviewUrl}
                      >
                        <ExternalLink size={13} />
                        Open preview
                      </button>
                      {previewMissingToastId === client.id && (
                        <div
                          role="status"
                          className="absolute left-0 bottom-full mb-1 z-20 whitespace-nowrap rounded-md border border-amber-700/40 bg-amber-950/95 px-2.5 py-1.5 text-[11px] text-amber-100 shadow-lg"
                        >
                          Not on asoldi.com yet
                        </div>
                      )}
                    </div>
                  )}
                  {salesMeetLink(client) && (
                    <button
                      type="button"
                      onClick={() => void openOwnedMeet(client)}
                      disabled={meetOpeningId === client.id}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 text-white text-xs hover:bg-white/15 disabled:opacity-50"
                      title="Sjekker at selgeren som eier kunden er vert, og åpner det rommet. Kunden har samme lenke. Byttes rommet, får kunden en oppdatert invitasjon."
                    >
                      {meetOpeningId === client.id ? <Loader2 size={13} className="animate-spin" /> : <ExternalLink size={13} />}
                      Meet link
                    </button>
                  )}
                  {client.myphoner?.latestRecordingUrl && (
                    <button
                      type="button"
                      onClick={() => void toggleInlineRecording(client)}
                      disabled={recordingLoadingClientId === client.id}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 text-white text-xs hover:bg-white/15 disabled:opacity-50"
                      title="Load and play latest synced call recording inline"
                    >
                      {recordingLoadingClientId === client.id ? <Loader2 size={13} className="animate-spin" /> : <Volume2 size={13} />}
                      {recordingOpenClientId === client.id ? 'Hide audio' : 'Listen here'}
                    </button>
                  )}
                  {!clientIsSsu && isValidClientEmail(client.clientEmail) && (
                    <button
                      type="button"
                      onClick={() => void connectPortalUser(client)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#FF5B00] text-white text-xs hover:bg-[#e55200]"
                      title={client.portalConnectedAt ? 'Koble nettsiden til kundekontoen på nytt' : 'Finn kundekontoen og koble valgt tier'}
                    >
                      <Users size={13} />
                      {client.portalUserId ? 'Koblet' : 'Connect'}
                    </button>
                  )}
                  {!clientIsSsu && clientOffers.length > 0 && (
                    <span className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg bg-[#FF5B00]/15 text-[#ff8a4d] text-[11px]">
                      <Tag size={12} />
                      {clientOffers.length} tilbud
                    </span>
                  )}
                </div>

                {recordingOpenClientId === client.id && (
                  <div className="rounded-xl border border-white/10 bg-black/20 p-3 space-y-2">
                    {recordingBlobUrlByClient[client.id] ? (
                      <>
                        <audio controls preload="metadata" src={recordingBlobUrlByClient[client.id]} className="w-full" />
                        <button
                          type="button"
                          onClick={() => window.open(recordingBlobUrlByClient[client.id] || '', '_blank')}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 text-white text-xs hover:bg-white/15"
                        >
                          <ExternalLink size={12} />
                          Open source URL
                        </button>
                      </>
                    ) : (
                      <div className="text-xs text-amber-300">
                        {recordingErrorByClient[client.id] || 'Could not load audio in-app for this recording.'}
                      </div>
                    )}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void markNotSold(client)}
                    disabled={statusBusyId === `not-sold:${client.id}` || websiteSold}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 text-gray-200 text-xs hover:bg-white/15 disabled:opacity-50"
                    title={websiteSold ? 'Angre kontrakt signert først hvis dette var et uhell' : 'Arkiver som ikke solgt'}
                  >
                    {statusBusyId === `not-sold:${client.id}` ? <Loader2 size={13} className="animate-spin" /> : <ArchiveX size={13} />}
                    Ikke solgt
                  </button>
                  <button
                    type="button"
                    onClick={() => void markSecondary(client)}
                    disabled={statusBusyId === `secondary:${client.id}` || websiteSold}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs hover:bg-white/15 disabled:opacity-50 ${
                      client.status === 'secondary'
                        ? 'bg-violet-500/20 border border-violet-400/40 text-violet-100'
                        : 'bg-white/10 text-gray-200'
                    }`}
                    title="Velg Redesign, Consulting eller et sekundært produkt"
                  >
                    {statusBusyId === `secondary:${client.id}` ? <Loader2 size={13} className="animate-spin" /> : null}
                    {client.status === 'secondary' && interestLabel ? `Secondary · ${interestLabel}` : 'Secondary'}
                  </button>
                  {isWin && (
                    <button
                      type="button"
                      onClick={() => void toggleProgress(client, 'contractSigned')}
                      disabled={progressBusyKey === `${client.id}:contractSigned`}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 text-gray-200 text-xs hover:bg-white/15 disabled:opacity-50"
                      title="Angre kontrakt signert og send kunden tilbake i handlinglisten"
                    >
                      Tilbake til salg
                    </button>
                  )}
                </div>

                <div className="flex items-center justify-between gap-2 mt-auto pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      setExpandedId((prev) => (prev === client.id ? null : client.id));
                      if (expanded) setShowMailActionsId((current) => (current === client.id ? null : current));
                    }}
                    className="text-xs text-[#FF5B00] hover:underline"
                  >
                    {expanded ? 'Hide details' : 'Details & tools'}
                  </button>
                </div>

                {expanded && renderSalesClientDetails(client)}
                {compact && peeked ? (
                  <button
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      togglePeekCard(client.id);
                    }}
                    className="self-center mt-1 p-1 rounded-full bg-white/10 text-gray-300 hover:text-white"
                    title="Vis mindre"
                    aria-label="Vis mindre"
                  >
                    <ChevronDown size={16} className="rotate-180" />
                  </button>
                ) : null}
                </>
                )}
                </div>
              </React.Fragment>
            );
  }

  return (
    <div className="sales-clients-surface min-h-screen bg-[#1a1a1a] text-white">
      <header ref={headerShellRef} className={`sales-sticky-header sticky top-0 z-[90] border-b border-white/10 bg-[#161616] shadow-sm${showForm || inClientFlow ? ' pointer-events-none' : ''}`}>
        <div className="max-w-[1440px] mx-auto px-3 sm:px-5 py-2.5 flex items-center gap-2 sm:gap-3">
          <div className="flex items-center gap-2 sm:gap-3 min-w-0 shrink-0 relative z-[80]">
            <img src="/media/Untitled-1.png" alt="Asoldi" className="h-8 sm:h-9 w-auto shrink-0" />
            <div className="min-w-0 relative">
              <h1 className="text-sm sm:text-base font-semibold leading-tight truncate">Salgsterminal</h1>
              <button
                type="button"
                onClick={() => {
                  setHeaderPanel(null);
                  setAccountMenuOpen(false);
                  setProductMenuOpen((open) => !open);
                }}
                className="mt-0.5 inline-flex items-center gap-1 text-[11px] sm:text-xs text-gray-300 hover:text-white"
                aria-expanded={productMenuOpen}
              >
                <span className="truncate">
                  {isSsuBracket ? 'SSU' : 'Website'} ({isSsuBracket ? productCounts.ssu : productCounts.asoldi})
                </span>
                <ChevronDown size={12} className={`shrink-0 transition-transform ${productMenuOpen ? 'rotate-180' : ''}`} />
              </button>
              {productMenuOpen && (
                <div className="absolute left-0 top-full mt-1 z-[90] min-w-[180px] rounded-xl border border-white/10 bg-[#1f1f1f] shadow-xl overflow-hidden">
                  <button
                    type="button"
                    onClick={() => { setProductBracket('asoldi'); setProductMenuOpen(false); }}
                    className={`w-full text-left px-3 py-2 text-sm ${productBracket === 'asoldi' ? 'bg-[#FF5B00] text-white' : 'text-gray-200 hover:bg-white/10'}`}
                  >
                    Website ({productCounts.asoldi})
                  </button>
                  <button
                    type="button"
                    onClick={() => { setProductBracket('ssu'); setProductMenuOpen(false); }}
                    className={`w-full text-left px-3 py-2 text-sm ${productBracket === 'ssu' ? 'bg-[#FF5B00] text-white' : 'text-gray-200 hover:bg-white/10'}`}
                  >
                    SSU ({productCounts.ssu})
                  </button>
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1 sm:gap-1.5 min-w-0 flex-1 overflow-x-auto">
            <button
              type="button"
              onClick={() => toggleHeaderPanel('filter')}
              className={`inline-flex items-center gap-1.5 px-2.5 py-2 rounded-lg text-xs sm:text-sm ${
                headerPanel === 'filter' ? 'bg-[#FF5B00] text-white' : 'bg-white/10 text-white hover:bg-white/15'
              }`}
              aria-expanded={headerPanel === 'filter'}
            >
              <Filter size={14} />
              <span className="hidden sm:inline">Filter</span>
              {hasActiveFilters || categoryFilterTouched ? <span className="h-1.5 w-1.5 rounded-full bg-white sm:bg-orange-200" /> : null}
              <ChevronDown size={12} className={`hidden sm:block transition-transform ${headerPanel === 'filter' ? 'rotate-180' : ''}`} />
            </button>
            <button
              type="button"
              onClick={() => toggleHeaderPanel('calendar')}
              className={`inline-flex items-center gap-1.5 px-2.5 py-2 rounded-lg text-xs sm:text-sm ${
                headerPanel === 'calendar' ? 'bg-[#FF5B00] text-white' : 'bg-white/10 text-white hover:bg-white/15'
              }`}
              aria-expanded={headerPanel === 'calendar'}
            >
              <Calendar size={14} />
              <span className="hidden sm:inline">Calendar</span>
              <ChevronDown size={12} className={`hidden sm:block transition-transform ${headerPanel === 'calendar' ? 'rotate-180' : ''}`} />
            </button>
            <button
              type="button"
              onClick={() => toggleHeaderPanel('map')}
              className={`inline-flex items-center gap-1.5 px-2.5 py-2 rounded-lg text-xs sm:text-sm ${
                headerPanel === 'map' ? 'bg-[#FF5B00] text-white' : 'bg-white/10 text-white hover:bg-white/15'
              }`}
              aria-expanded={headerPanel === 'map'}
            >
              <MapPin size={14} />
              <span className="hidden sm:inline">Client map</span>
              <span className="sm:hidden">Kart</span>
              <ChevronDown size={12} className={`hidden sm:block transition-transform ${headerPanel === 'map' ? 'rotate-180' : ''}`} />
            </button>
            <a
              href="https://mail.hostinger.com"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 px-2.5 py-2 rounded-lg bg-white/10 text-white text-xs sm:text-sm hover:bg-white/15"
              title="Åpne Hostinger-webmail"
            >
              <Mail size={14} />
              <span className="hidden sm:inline">Mail</span>
            </a>
          </div>

          <div className="ml-auto flex items-center gap-1.5 sm:gap-2 shrink-0">
            {isSalesAdmin && (
              <>
                <Link
                  to="/sales/email/templates"
                  className="hidden sm:inline-flex items-center px-2.5 py-2 rounded-lg bg-white/10 hover:bg-white/15 text-xs sm:text-sm"
                >
                  Maler
                </Link>
                {!isSsuBracket && (
                  <a
                    href="https://asoldi.com/previews"
                    target="_blank"
                    rel="noreferrer"
                    className="hidden md:inline-flex items-center gap-1.5 px-2.5 py-2 rounded-lg bg-white/10 text-white text-xs hover:bg-white/15"
                    title="Open the public asoldi.com preview board"
                  >
                    <MonitorSmartphone size={14} />
                    Public previews
                  </a>
                )}
              </>
            )}
            <button type="button" onClick={openCreate} className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-[#FF5B00] text-white text-sm font-medium hover:bg-[#e55200]">
              <Plus size={16} />
              <span className="hidden sm:inline">Add client</span>
              <span className="sm:hidden">Add</span>
            </button>
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setHeaderPanel(null);
                  setProductMenuOpen(false);
                  setAccountMenuOpen((open) => !open);
                }}
                className={`relative inline-flex items-center justify-center h-10 w-10 rounded-lg ${
                  accountMenuOpen ? 'bg-[#FF5B00] text-white' : 'bg-white/10 text-white hover:bg-white/15'
                }`}
                title={calendarNeedsMeetScope(calendarStatus) ? `Konto · ${MEET_SCOPE_PROMPT}` : 'Konto'}
                aria-expanded={accountMenuOpen}
                aria-label="Konto"
              >
                <UserRound size={16} />
                {calendarNeedsMeetScope(calendarStatus) ? (
                  <span className="absolute top-1.5 right-1.5 h-2 w-2 rounded-full bg-amber-400" aria-hidden="true" />
                ) : null}
              </button>
              {accountMenuOpen && (
                <div className="absolute right-0 top-full mt-1 z-[90] w-72 rounded-xl border border-white/10 bg-[#1f1f1f] shadow-xl p-3">
                  <p className={`text-xs ${calendarStatus?.connected ? 'text-green-300' : 'text-red-300'}`}>
                    {calendarStatus?.connected
                      ? (calendarStatus.googleEmail
                        ? `Kalender koblet som ${calendarStatus.googleEmail}`
                        : 'Kalender koblet')
                      : 'Kalender ikke koblet'}
                  </p>
                  {calendarNeedsMeetScope(calendarStatus) ? (
                    <div className="mt-2 rounded-lg border border-amber-400/40 bg-amber-900/30 px-2.5 py-2 text-[11px] text-amber-200 space-y-1.5">
                      <p>{MEET_SCOPE_PROMPT}</p>
                      <button
                        type="button"
                        onClick={() => { setAccountMenuOpen(false); void connectGoogleCalendar(); }}
                        disabled={calendarConnecting}
                        className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md bg-[#FF5B00] text-white text-[11px] hover:bg-[#e55200] disabled:opacity-50"
                      >
                        {calendarConnecting ? <Loader2 size={11} className="animate-spin" /> : <Calendar size={11} />}
                        Koble til Google på nytt
                      </button>
                    </div>
                  ) : null}
                  <p className="mt-1 text-[11px] text-gray-400">Innlogget som {loggedInAs}</p>
                  {showCalendarConnect && (
                    <button
                      type="button"
                      onClick={() => { setAccountMenuOpen(false); setCalendarPanelOpen(true); }}
                      className="mt-2 w-full inline-flex items-center justify-center gap-2 px-3 py-2 rounded-lg bg-white/10 text-white text-sm hover:bg-white/15"
                    >
                      <Calendar size={14} />
                      {calendarStatus?.connected ? 'Kalenderinnstillinger' : 'Koble Google Calendar'}
                    </button>
                  )}
                  {canSignOut && (
                    <button
                      type="button"
                      onClick={() => onLogout?.()}
                      className="mt-2 w-full inline-flex items-center justify-center gap-2 px-3 py-2 rounded-lg bg-white/10 text-white text-sm hover:bg-white/15"
                    >
                      <LogOut size={14} />
                      Logg ut
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* In the sticky header, so a knock in any of these meetings shows whichever card is in view. */}
        <FirefliesKnockStrip
          clients={clients}
          nowMs={meetingNowMs}
          onOpenClient={(client) => openAlertClient(client.id, client.businessName, 1)}
        />

        {(headerPanel || mapMounted) && (
          <div
            className={headerPanel ? 'fixed inset-x-0 bottom-0 z-[80] flex items-start justify-center px-3 sm:px-6 pb-6 pt-3' : 'hidden'}
            style={{ top: headerBarPx }}
          >
            {headerPanel ? (
              <button
                type="button"
                className="absolute inset-0 bg-black/45"
                aria-label="Lukk"
                onClick={closeHeaderMenus}
              />
            ) : null}
            <div
              role="dialog"
              aria-modal="true"
              aria-label={headerPanel === 'calendar' ? 'Calendar' : headerPanel === 'map' ? 'Client map' : 'Filter'}
              className={`relative z-10 w-full overflow-hidden rounded-2xl border border-white/10 bg-[#1f1f1f] shadow-2xl ${
                headerPanel === 'calendar' || headerPanel === 'map' ? 'max-w-[1100px]' : 'max-w-3xl'
              }`}
            >
            <div className="max-h-[min(80dvh,44rem)] overflow-y-auto overscroll-contain px-3 sm:px-5 py-3">
              {headerPanel && (
              <div className="flex items-center justify-between gap-2 mb-2">
                <p className="text-[11px] text-gray-400">
                  {headerPanel === 'calendar'
                    ? 'Kalenderen ligger over tavla. Lukk med Calendar, utenfor, eller Escape.'
                    : headerPanel === 'map'
                      ? 'Kartet ligger over tavla. Lukk med Client map, utenfor, eller Escape.'
                      : 'Filter ligger over tavla. Lukk med Filter, utenfor, eller Escape.'}
                </p>
                <button type="button" onClick={closeHeaderMenus} className="inline-flex items-center gap-1 text-xs text-gray-300 hover:text-white">
                  <X size={12} /> Lukk
                </button>
              </div>
              )}
              {headerPanel === 'filter' && (
                <form onSubmit={applyClientNameSearch} className="rounded-xl border border-white/10 bg-black/20 p-2.5 sm:p-3 space-y-2.5">
                  <div className="flex flex-col sm:flex-row gap-2">
                    <div className="relative flex-1">
                      <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                      <input
                        value={clientSearchInput}
                        onChange={(e) => setClientSearchInput(e.target.value)}
                        placeholder="Business, contact, or area"
                        className="w-full pl-9 pr-3 py-2 rounded-lg bg-[#1a1a1a] border border-white/10 text-white text-sm"
                      />
                    </div>
                    <div className="flex gap-2">
                      <button
                        type="submit"
                        className="inline-flex flex-1 sm:flex-none items-center justify-center gap-2 px-3 py-2 rounded-lg bg-[#FF5B00] text-white text-sm hover:bg-[#e55200]"
                      >
                        <Search size={14} />
                        Search
                      </button>
                      {(hasActiveFilters || categoryFilterTouched) && (
                        <button
                          type="button"
                          onClick={clearClientNameSearch}
                          className="inline-flex items-center justify-center gap-1 px-3 py-2 rounded-lg bg-white/10 text-white text-sm hover:bg-white/15"
                        >
                          <X size={14} />
                          Clear
                        </button>
                      )}
                    </div>
                  </div>
                  {isSalesAdmin && (
                    <label className="text-[11px] text-gray-400 block">
                      <span className="inline-flex items-center gap-1 mb-1">
                        <Filter size={12} />
                        Sales rep
                      </span>
                      <select
                        value={ownerFilter}
                        onChange={(event) => setOwnerFilter(event.target.value)}
                        className="mt-1 w-full rounded-lg bg-[#1a1a1a] border border-white/10 text-white text-sm px-3 py-2"
                      >
                        <option value="">All owners</option>
                        <option value="unassigned">Unassigned</option>
                        {ownerFilterOptions.map((owner) => (
                          <option key={owner.accountKey} value={owner.accountKey}>
                            {ownerLabel(owner)}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  {!isSsuBracket && (
                    <label className="text-[11px] text-gray-400 block">
                      <span className="block mb-1">Kategori</span>
                      <select
                        value={effectiveListCategory}
                        onChange={(event) => setListCategoryOverride(event.target.value)}
                        className="w-full rounded-lg bg-[#1a1a1a] border border-white/10 text-white text-sm px-3 py-2"
                      >
                        <option value="">Alle kategorier</option>
                        {boardCategories.map((category) => (
                          <option key={category.id} value={category.id}>
                            {category.label} ({(focusQueues[category.id] || []).length})
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-2">
                    <label className="text-[11px] text-gray-400 block">
                      <span className="block mb-1">Status</span>
                      <select
                        value={pipelineFilter}
                        onChange={(event) => setPipelineFilter(event.target.value)}
                        className="w-full rounded-lg bg-[#1a1a1a] border border-white/10 text-white text-sm px-3 py-2"
                      >
                        <option value="">Alle</option>
                        {SALES_PIPELINE_STATES.map((state) => (
                          <option key={state.id} value={state.id}>
                            {state.label} ({pipelineCounts[state.id as keyof typeof pipelineCounts] || 0})
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="text-[11px] text-gray-400 block">
                      <span className="block mb-1">Møteform</span>
                      <select
                        value={meetingModeFilter}
                        onChange={(event) => setMeetingModeFilter(event.target.value)}
                        className="w-full rounded-lg bg-[#1a1a1a] border border-white/10 text-white text-sm px-3 py-2"
                      >
                        <option value="">Alle</option>
                        <option value="online">Online</option>
                        <option value="in-person">IRL</option>
                      </select>
                    </label>
                    <label className="text-[11px] text-gray-400 block">
                      <span className="block mb-1">Neste handling fra</span>
                      <input
                        type="date"
                        value={nextActionFromDate}
                        onChange={(event) => setNextActionFromDate(event.target.value)}
                        className="w-full rounded-lg bg-[#1a1a1a] border border-white/10 text-white text-sm px-3 py-2"
                      />
                    </label>
                    <label className="text-[11px] text-gray-400 block">
                      <span className="block mb-1">Neste handling til</span>
                      <input
                        type="date"
                        value={nextActionToDate}
                        onChange={(event) => setNextActionToDate(event.target.value)}
                        className="w-full rounded-lg bg-[#1a1a1a] border border-white/10 text-white text-sm px-3 py-2"
                      />
                    </label>
                  </div>
                  <div className="flex flex-wrap gap-1.5 text-[11px]">
                    <span className="px-2 py-0.5 rounded border border-white/10 bg-black/30 text-gray-300">Mail {emailAudit.total}</span>
                    <span className="px-2 py-0.5 rounded border border-green-700/30 bg-green-900/20 text-green-300">OK {emailAudit.validNonTest}</span>
                    <span className="px-2 py-0.5 rounded border border-amber-700/30 bg-amber-900/20 text-amber-300">Missing {emailAudit.missing}</span>
                    <span className="px-2 py-0.5 rounded border border-red-700/30 bg-red-900/20 text-red-300">Invalid {emailAudit.invalid}</span>
                    <span className="px-2 py-0.5 rounded border border-purple-700/30 bg-purple-900/20 text-purple-300">Test {emailAudit.flaggedTest}</span>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-white/10">
                    <label className="inline-flex items-center gap-2 text-sm text-gray-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={allVisibleSelected}
                        disabled={!visibleSelectableIds.length || bulkBusy}
                        onChange={toggleSelectAllVisible}
                        className="h-4 w-4 accent-[#FF5B00]"
                      />
                      Select all
                      <span className="text-xs text-gray-400">
                        {selectedCount
                          ? `${selectedCount} selected`
                          : `${visibleSelectableIds.length} visible`}
                      </span>
                    </label>
                    {selectedCount > 0 && (
                      <button
                        type="button"
                        onClick={() => setSelectedClientIds([])}
                        disabled={bulkBusy}
                        className="text-xs text-gray-400 hover:text-white disabled:opacity-50"
                      >
                        Clear
                      </button>
                    )}
                  </div>
                </form>
              )}
              {headerPanel === 'calendar' && (
                <SalesCalendarWeek
                  ownerId={calendarPreviewOwnerId}
                  combined={calendarCombined}
                  ownerLabel={calendarPreviewOwner ? ownerLabel(calendarPreviewOwner) : (calendarCombined ? 'alle selgere' : 'deg')}
                  isOwnCalendar={calendarPreviewIsOwn}
                  refreshKey={String(calendarStatus?.tokenUpdatedAt || '')}
                  onConnect={() => { closeHeaderMenus(); setCalendarPanelOpen(true); }}
                />
              )}
              {mapMounted && (
                <div className={headerPanel === 'map' ? '' : 'hidden'} aria-hidden={headerPanel !== 'map'}>
                  <div className="flex flex-wrap gap-2 text-[11px] text-gray-400">
                    <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-[#FF5B00]" /> In person</span>
                    <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-[#3b82f6]" /> Online</span>
                    <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-[#a855f7]" /> Secondary</span>
                    <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-[#6b7280]" /> Not sold</span>
                    <span className="text-xs px-2 py-1 rounded bg-black/20 border border-white/10 text-gray-300">{visibleMeetingMapPins.length} pins</span>
                  </div>
                  {meetingMapError && (
                    <div className="mt-3 rounded-lg border border-red-500/20 bg-red-500/10 text-red-300 px-3 py-2 text-xs">
                      {meetingMapError}
                    </div>
                  )}
                  <div className="mt-3 h-[280px] sm:h-[420px] rounded-xl border border-white/10 overflow-hidden relative z-0 isolate">
                    <div ref={meetingMapContainerRef} className="h-full w-full relative z-0" />
                    {meetingMapLoading && (
                      <div className="absolute inset-0 bg-black/55 flex items-center justify-center text-gray-200 text-sm">
                        <Loader2 size={16} className="animate-spin mr-2" />
                        Loading map pins…
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
            </div>
          </div>
        )}
      </header>

      <div className="max-w-[1440px] mx-auto px-3 sm:px-6 py-4 space-y-3 sm:space-y-4">
      <MissingRecordingsPanel
        active={active}
        nowMs={meetingNowMs}
        refreshKey={missingRecordingsKey}
        onOpenClient={openMissingRecordingClient}
        onClient={applyUserClient}
      />
      {!isSalesAdmin && verifiedInbox.length > 0 && (
        <div className="relative rounded-2xl border border-sky-400/30 bg-sky-900/30 p-3 sm:p-4">
          <button
            type="button"
            onClick={() => setVerifiedInboxOpen((open) => !open)}
            className="w-full flex items-center justify-between gap-3 text-left"
          >
            <span className="inline-flex items-center gap-2 text-sm font-medium text-sky-100">
              <ShieldCheck size={16} />
              Tilbud verifisert
              <span className="inline-flex min-w-6 h-6 items-center justify-center rounded-full bg-sky-500 text-white text-xs font-semibold px-1.5">
                {verifiedInbox.length}
              </span>
            </span>
            <ChevronDown size={16} className={`text-sky-300 transition-transform ${verifiedInboxOpen ? '' : '-rotate-90'}`} />
          </button>
          {verifiedInboxOpen && (
            <div className="mt-3 rounded-xl border border-white/10 bg-[#1a1a1a] overflow-hidden">
              {verifiedInbox.map((client) => (
                <button
                  key={client.id}
                  type="button"
                  onClick={() => openVerifiedOffer(client)}
                  className="w-full text-left px-3 py-2.5 text-sm text-white hover:bg-white/5 border-b border-white/5 last:border-b-0"
                >
                  {client.businessName || 'Uten navn'}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {(error || notice) && (
        <div className="space-y-2">
          {error && <div className="rounded-xl border border-red-500/20 bg-red-500/10 text-red-300 px-3 py-2.5 sm:px-4 sm:py-3 text-sm shadow-lg shadow-black/30">{error}</div>}
          {notice && <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/10 text-emerald-200 px-3 py-2.5 sm:px-4 sm:py-3 text-sm shadow-lg shadow-black/30">{notice}</div>}
        </div>
      )}

      {!isSsuBracket && !(loading && clients.length === 0) && (
        <div className="flex flex-col gap-3" style={{ minHeight: `calc(100dvh - ${headerBarPx}px - 2rem)` }}>
        <div className="flex justify-center">
          <div role="tablist" aria-label="Visning" className="inline-flex rounded-full bg-white/10 p-0.5 text-sm">
            <button
              type="button"
              role="tab"
              aria-selected={nextUpView}
              disabled={hasActiveFilters}
              title={hasActiveFilters ? 'Søk eller filter er på. Fjern det for å se neste handling.' : undefined}
              onClick={() => setSalesView('next')}
              className={`rounded-full px-4 py-1.5 transition-colors disabled:opacity-50 ${nextUpView ? 'bg-[#FF5B00] text-white' : 'text-gray-300 hover:text-white'}`}
            >
              Neste handling
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={!nextUpView}
              onClick={() => setSalesView('all')}
              className={`rounded-full px-4 py-1.5 transition-colors ${!nextUpView ? 'bg-[#FF5B00] text-white' : 'text-gray-300 hover:text-white'}`}
            >
              Alle kunder
            </button>
          </div>
        </div>
        {nextUpView ? (
        <SalesNextUp
          clients={focusBoardClients}
          statusById={productStatusById}
          clientsLoading={loading}
          nowMs={meetingNowMs}
          isAdmin={isSalesAdmin}
          repKeys={nextUpRepKeys}
          salesReps={salesRepOptions.map((owner) => ({ id: owner.accountKey, label: ownerLabel(owner) }))}
          assigningId={assigningOwnerId}
          progressBusyKey={progressBusyKey}
          actionBusyId={nextActionBusyId}
          sendingMailKey={sendingMailKey}
          meetOpeningId={meetOpeningId}
          readUpBusyId={readUpBusyId}
          statusBusyId={statusBusyId}
          meetLinkFor={salesMeetLink}
          previewAvailable={clientHasPublicPreviewSnapshot}
          onEdit={openEdit}
          onOpenFlow={openClientFlow}
          onReadUp={(client, done) => setReadUp(client, done)}
          onMissedStep={(client, step, done, note) => setPlaybookStep(client, step, done, note)}
          onToggleGoal={(client, key, extra) => toggleProgress(client, key, extra)}
          onMutateAction={mutateNextAction}
          onSendConfirmation={(client) => sendClientMail(client, 'thank-you')}
          onOpenMeet={(client) => void openOwnedMeet(client)}
          onOpenPreview={(client) => {
            if (clientHasPublicPreviewSnapshot(client)) openPublicPreview(client);
            else setNotice(`${client.businessName || 'Kunden'} har ingen preview ennå.`);
          }}
          onOpenContract={(client) => openPublicContract(client)}
          onCopyContract={(client) => copyPublicContract(client)}
          onApproveLetter={(client) => approveOfferLetter(client)}
          onAssign={(client, ownerId) => void assignClientOwner(client, ownerId)}
          onSecondary={(client) => openSecondaryPicker([client])}
          onNotSold={(client) => void markNotSold(client)}
          onClient={applyUserClient}
          renderLiveRecording={(client) => <FirefliesLiveStatus client={client} onClient={applyUserClient} />}
          renderDetails={renderSalesClientDetails}
          renderRecording={(client) => (
            <BookerRecordingPlayer
              latestRecordingUrl={client.myphoner?.latestRecordingUrl || ''}
              authHeaders={salesAuthHeaders()}
              recordingEndpoint={buildRecordingProxyUrl(client.id)}
            />
          )}
          renderNotes={renderClientSalesLog}
        />
        ) : (<>
        <SalesFocusBoard
          clients={focusBoardClients}
          nowMs={meetingNowMs}
          category={focusCategory}
          onCategory={setFocusCategory}
          isAdmin={isSalesAdmin}
          salesReps={salesRepOptions.map((owner) => ({ id: owner.accountKey, label: ownerLabel(owner) }))}
          assigningId={assigningOwnerId}
          progressBusyKey={progressBusyKey}
          actionBusyId={nextActionBusyId}
          sendingMailKey={sendingMailKey}
          meetOpeningId={meetOpeningId}
          readUpBusyId={readUpBusyId}
          statusBusyId={statusBusyId}
          meetLinkFor={salesMeetLink}
          previewAvailable={clientHasPublicPreviewSnapshot}
          onEdit={openEdit}
          onOpenFlow={openClientFlow}
          onReadUp={(client, done) => setReadUp(client, done)}
          onMissedStep={(client, step, done, note) => setPlaybookStep(client, step, done, note)}
          onToggleGoal={(client, key, extra) => toggleProgress(client, key, extra)}
          onMutateAction={mutateNextAction}
          onSendConfirmation={(client) => sendClientMail(client, 'thank-you')}
          onOpenMeet={(client) => void openOwnedMeet(client)}
          onOpenPreview={(client) => {
            if (clientHasPublicPreviewSnapshot(client)) openPublicPreview(client);
            else setNotice(`${client.businessName || 'Kunden'} har ingen preview ennå.`);
          }}
          onOpenContract={(client) => openPublicContract(client)}
          onCopyContract={(client) => copyPublicContract(client)}
          onApproveLetter={(client) => approveOfferLetter(client)}
          onAssign={(client, ownerId) => void assignClientOwner(client, ownerId)}
          onSecondary={(client) => openSecondaryPicker([client])}
          onNotSold={(client) => void markNotSold(client)}
          onClient={applyUserClient}
          renderLiveRecording={(client) => <FirefliesLiveStatus client={client} onClient={applyUserClient} />}
          renderDetails={renderSalesClientDetails}
          renderRecording={(client) => (
            <BookerRecordingPlayer
              latestRecordingUrl={client.myphoner?.latestRecordingUrl || ''}
              authHeaders={salesAuthHeaders()}
              recordingEndpoint={buildRecordingProxyUrl(client.id)}
            />
          )}
          renderNotes={renderClientSalesLog}
        />
        <div className="mt-auto flex justify-center pt-1">
          <button
            type="button"
            onClick={() => {
              if (allClientsOpen) {
                setShowAllClients(false);
                return;
              }
              setShowAllClients(true);
              setListCategoryOverride('');
            }}
            disabled={hasActiveFilters}
            aria-expanded={allClientsOpen}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full bg-white/10 text-sm text-white hover:bg-white/15 disabled:opacity-60"
            title={hasActiveFilters ? 'Listen er åpen fordi søk eller filter er på' : undefined}
          >
            {allClientsOpen ? 'Skjul alle kunder' : `Vis alle kunder (${productClients.length})`}
            <ChevronDown size={15} className={`transition-transform ${allClientsOpen ? 'rotate-180' : ''}`} />
          </button>
        </div>
        </>)}
        </div>
      )}

      {(isSsuBracket || selectedCount > 0) && (
      <div className="rounded-2xl bg-[#2a2a2a] border border-white/10 p-3 sm:p-4 space-y-3">
        {isSsuBracket && (
        <div className="space-y-2">
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2">
            {SALES_PIPELINE_STATES.map((state) => {
              const count = pipelineCounts[state.id as keyof typeof pipelineCounts] || 0;
              const selected = pipelineFilter === state.id;
              return (
                <button
                  key={state.id}
                  type="button"
                  onClick={() => setPipelineFilter(selected ? '' : state.id)}
                  className={`rounded-xl border px-3 py-2.5 text-left transition-colors ${
                    selected
                      ? 'bg-[#FF5B00] border-[#FF5B00] text-white'
                      : 'bg-black/20 border-white/10 text-gray-200 hover:bg-white/10'
                  }`}
                >
                  <span className={`block text-lg font-semibold tabular-nums leading-none ${selected ? 'text-white' : 'text-white'}`}>
                    {count}
                  </span>
                  <span className={`mt-1 block text-[12px] font-medium ${selected ? 'text-white' : 'text-gray-200'}`}>
                    {state.label}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
        )}

        {selectedCount > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            {isSalesAdmin && salesOwners.length > 0 && (
              <div className="inline-flex items-center gap-2 rounded-lg border border-white/10 bg-black/20 px-2 py-1.5 max-w-full">
                <Users size={14} className="text-[#FF5B00] shrink-0" />
                <select
                  value={bulkAssignOwnerId}
                  disabled={bulkBusy}
                  onChange={(event) => setBulkAssignOwnerId(event.target.value)}
                  className="bg-transparent text-xs text-gray-200 outline-none disabled:opacity-50 min-w-0"
                >
                  <option value="">Velg selger…</option>
                  {salesRepOptions.map((owner) => (
                    <option key={owner.accountKey} value={owner.accountKey}>
                      {ownerLabel(owner)}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={bulkBusy || !bulkAssignOwnerId}
                  onClick={() => void runBulkAction('assign', { ownerId: bulkAssignOwnerId })}
                  className="px-2 py-1 rounded-md bg-[#FF5B00] text-white text-xs hover:bg-[#e55200] disabled:opacity-50"
                >
                  Tildel
                </button>
              </div>
            )}
            <button
              type="button"
              disabled={bulkBusy}
              onClick={() => void runBulkAction('delete')}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-red-900/40 text-red-200 text-xs hover:bg-red-900/50 disabled:opacity-50"
            >
              {bulkBusy ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />}
              Delete
            </button>
            <button
              type="button"
              disabled={bulkBusy}
              onClick={() => void runBulkAction('not-sold')}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 text-gray-200 text-xs hover:bg-white/15 disabled:opacity-50"
            >
              <ArchiveX size={13} />
              Not sold
            </button>
            <button
              type="button"
              disabled={bulkBusy}
              onClick={() => void runBulkAction('secondary')}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 text-gray-200 text-xs hover:bg-white/15 disabled:opacity-50"
            >
              Secondary
            </button>
            <button
              type="button"
              disabled={bulkBusy}
              onClick={() => void runBulkAction('restore')}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 text-gray-200 text-xs hover:bg-white/15 disabled:opacity-50"
            >
              <Undo2 size={13} />
              Restore
            </button>
            <button
              type="button"
              disabled={bulkBusy}
              onClick={() => void runBulkAction('send-welcome')}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#FF5B00] text-white text-xs hover:bg-[#e55200] disabled:opacity-50"
            >
              {bulkBusy ? <Loader2 size={13} className="animate-spin" /> : <Mail size={13} />}
              Send bekreftelse
            </button>
          </div>
        )}
      </div>
      )}

      {allClientsOpen && !nextUpView && (<>
      {!isSsuBracket && (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
          <div>
            <h2 className="text-sm font-semibold text-white">Alle kunder</h2>
            <p className="text-[11px] text-gray-400">
              {effectiveListCategory
                ? `${boardCategories.find((category) => category.id === effectiveListCategory)?.label || 'Kategori'} · ${listPreviewCount} kunder. Fjern kategorifilteret i Filter for å se alle.`
                : 'Hele listen. Søk og filtrer med Filter øverst.'}
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              setProductMenuOpen(false);
              setAccountMenuOpen(false);
              setHeaderPanel('filter');
            }}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs ${
              hasActiveFilters ? 'bg-[#FF5B00] text-white' : 'bg-white/10 text-white hover:bg-white/15'
            }`}
          >
            <Search size={13} />
            {hasActiveFilters ? 'Filter er på' : 'Søk og filter'}
          </button>
        </div>
      )}

      {loading && clients.length === 0 ? (
        <div className="min-h-[180px] flex items-center justify-center text-gray-400">
          <Loader2 className="animate-spin mr-2" size={18} /> Loading sales clients…
        </div>
      ) : (
        <div className="space-y-3">
          {isSalesAdmin && (
            <div className="rounded-xl border border-[#FF5B00]/40 bg-[#2a2a2a] p-3">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <div className="text-sm font-semibold text-white">Tildel selger</div>
                  <p className="text-[11px] text-gray-400 mt-0.5">
                    {awaitingRepClients.length} venter
                  </p>
                </div>
                <div className="inline-flex items-center gap-2 rounded-lg border border-white/10 bg-black/20 px-2 py-1.5">
                  <Users size={14} className="text-[#FF5B00]" />
                  <select
                    value={bulkAssignOwnerId}
                    disabled={bulkBusy || !salesRepOptions.length}
                    onChange={(event) => setBulkAssignOwnerId(event.target.value)}
                    className="bg-transparent text-xs text-gray-200 outline-none disabled:opacity-50"
                  >
                    <option value="">Velg selger…</option>
                    {salesRepOptions.map((owner) => (
                      <option key={owner.accountKey} value={owner.accountKey}>
                        {ownerLabel(owner)}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={bulkBusy || !bulkAssignOwnerId || !selectedCount}
                    onClick={() => void runBulkAction('assign', { ownerId: bulkAssignOwnerId })}
                    className="px-2 py-1 rounded-md bg-[#FF5B00] text-white text-xs hover:bg-[#e55200] disabled:opacity-50"
                  >
                    Tildel
                  </button>
                </div>
              </div>
            </div>
          )}
          {pipelineFilter !== 'win' && (
          <>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 items-start">
            {timelineRows.map((row) => {
            if (row.kind === 'divider') {
              return (
                <div
                  key={row.id}
                  className="md:col-span-2 lg:col-span-3 h-px bg-gradient-to-r from-transparent via-neutral-400/70 to-transparent"
                  aria-hidden="true"
                />
              );
            }
            if (row.kind === 'header') {
              const collapsed = row.collapsed;
              const toneClass =
                row.tone === 'assign'
                  ? 'border-orange-300 bg-orange-50 text-orange-950'
                  : row.tone === 'recent'
                  ? 'border-amber-300 bg-amber-50 text-amber-900'
                  : row.tone === 'upcoming'
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                    : row.tone === 'past'
                      ? 'border-red-200 bg-red-50 text-red-800'
                      : 'border-neutral-200 bg-neutral-50 text-neutral-700';
              return (
                <button
                  key={row.id}
                  type="button"
                  onClick={() => toggleTimelineBucket(row.id)}
                  className={`md:col-span-2 lg:col-span-3 rounded-xl border px-3 py-2.5 text-left ${toneClass}`}
                  aria-expanded={!collapsed}
                >
                  <span className="flex items-center justify-between gap-3">
                    <span className="block text-sm font-semibold">{row.title}</span>
                    <span className="inline-flex items-center gap-2 shrink-0">
                      <span className="text-sm font-semibold tabular-nums">{row.count}</span>
                      {row.count > SALES_COMPACT_PREVIEW ? (
                        <span className="text-xs font-medium opacity-80">
                          {collapsed ? 'Vis alle' : 'Vis færre'}
                        </span>
                      ) : null}
                      <ChevronDown size={16} className={`transition-transform ${collapsed ? '' : 'rotate-180'}`} />
                    </span>
                  </span>
                </button>
              );
            }
            if (row.kind === 'more') {
              return (
                <div key={row.id} className="md:col-span-2 lg:col-span-3">
                  {renderCategoryMore(row.bucketId, row.count, 'w-full')}
                </div>
              );
            }
            return renderSalesClientCard(row.client, false, row.compact);
          })}

          {timelineClients.length === 0 && pipelineFilter !== 'win' && (
            <div className="md:col-span-2 lg:col-span-3 rounded-2xl bg-[#2a2a2a] border border-white/10 p-8 text-center text-gray-400">
              {hasActiveFilters
                ? (
                  <>
                    No clients matched these filters
                    {clientSearchQuery ? <> for <strong className="text-white">"{clientSearchQuery}"</strong></> : null}.
                  </>
                )
                : (
                  <>
                    No {isSsuBracket ? 'SSU' : 'website'} sales clients in active/secondary timeline right now. Click <strong className="text-white">Add client</strong> to start.
                  </>
                )}
            </div>
          )}
        </div>
          </>
          )}
        </div>
      )}

      {winClients.length > 0 && (
        <div className="rounded-2xl bg-[#2a2a2a] border border-white/10 p-4 space-y-3">
          <button
            type="button"
            onClick={() => toggleTimelineBucket('wins')}
            className="w-full flex items-center justify-between gap-3 text-left"
          >
            <h3 className="text-white font-semibold">Wins</h3>
            <span className="inline-flex items-center gap-2 shrink-0">
              <span className="text-xs px-2 py-1 rounded bg-emerald-900/30 border border-emerald-700/30 text-emerald-200">
                {winClients.length} solgt
              </span>
              {winClients.length > SALES_COMPACT_PREVIEW ? (
                <span className="text-xs text-gray-300">
                  {collapsedBuckets.wins !== false ? 'Vis alle' : 'Vis færre'}
                </span>
              ) : null}
              <ChevronDown size={16} className={`text-gray-400 transition-transform ${collapsedBuckets.wins !== false ? '' : 'rotate-180'}`} />
            </span>
          </button>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
            {(collapsedBuckets.wins !== false ? winClients.slice(0, SALES_COMPACT_PREVIEW) : winClients).map((client) => (
              renderSalesClientCard(client, true, true)
            ))}
          </div>
          {renderCategoryMore('wins', winClients.length)}
        </div>
      )}

      {archivedClients.length > 0 && (
        <div className="rounded-2xl bg-[#2a2a2a] border border-white/10 p-4 space-y-3 opacity-80">
          <button
            type="button"
            onClick={() => toggleTimelineBucket('archived')}
            className="w-full flex items-center justify-between gap-3 text-left"
          >
            <h3 className="text-white font-semibold">Archived (Not sold)</h3>
            <span className="inline-flex items-center gap-2 shrink-0">
              <span className="text-xs px-2 py-1 rounded bg-black/20 border border-white/10 text-gray-300">
                {archivedClients.length} archived
              </span>
              {archivedClients.length > SALES_COMPACT_PREVIEW ? (
                <span className="text-xs text-gray-300">
                  {collapsedBuckets.archived !== false ? 'Vis alle' : 'Vis færre'}
                </span>
              ) : null}
              <ChevronDown size={16} className={`text-gray-400 transition-transform ${collapsedBuckets.archived !== false ? '' : 'rotate-180'}`} />
            </span>
          </button>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
            {(collapsedBuckets.archived !== false ? archivedClients.slice(0, SALES_COMPACT_PREVIEW) : archivedClients).map((client) => {
              const clientSelected = selectedClientIds.includes(client.id);
              const compactArchived = !peekCardIds[client.id];
              return (
              <div
                key={client.id}
                onClick={(event) => handleClientCardClick(event, client.id)}
                className={`rounded-xl border p-2.5 cursor-pointer ${
                  compactArchived ? '' : 'space-y-2'
                } ${
                  clientSelected
                    ? `bg-[#2a2a2a] hover:bg-[#323232] ${SALES_CARD_SELECTED}`
                    : 'bg-black/20 hover:bg-[#2f2f2f] border-white/10'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 min-w-0">
                      <input
                        type="checkbox"
                        checked={clientSelected}
                        onChange={() => toggleClientSelected(client.id)}
                        onClick={(event) => event.stopPropagation()}
                        aria-label={`Select ${client.businessName || 'archived client'}`}
                        className="h-4 w-4 shrink-0 accent-[#FF5B00] cursor-pointer"
                      />
                      <div className="text-sm font-medium text-white truncate">{client.businessName || 'Unnamed business'}</div>
                    </div>
                    <div className="mt-1 text-xs text-gray-400 truncate">
                      {[client.contactPerson || 'No contact person', client.contactPhone, client.meetingPlace || 'No address']
                        .filter(Boolean)
                        .join(' · ')}
                    </div>
                    {compactArchived ? (
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          togglePeekCard(client.id);
                        }}
                        className="mt-0.5 mx-auto p-0.5 rounded text-gray-400 hover:text-white"
                        title="Vis mer på dette kortet"
                        aria-label="Vis mer på dette kortet"
                      >
                        <ChevronDown size={14} />
                      </button>
                    ) : null}
                  </div>
                  <span className="text-[11px] px-2 py-0.5 rounded bg-red-900/30 text-red-300 border border-red-700/30">
                    Not sold
                  </span>
                </div>
                {!compactArchived && (
                <>
                <div className="text-xs text-gray-400">
                  Archived: {formatDateTime(client.archive?.archivedAt || client.updatedAt)}
                </div>
                {client.archive?.reason ? (
                  <div className="text-xs text-gray-300">
                    Reason: {client.archive.reason}
                  </div>
                ) : (
                  <div className="text-xs text-gray-500">No reason added.</div>
                )}
                {renderClientSalesLog(client)}
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void restoreArchivedClient(client)}
                    disabled={statusBusyId === `restore:${client.id}`}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 text-white text-xs hover:bg-white/15 disabled:opacity-50"
                  >
                    {statusBusyId === `restore:${client.id}` ? <Loader2 size={13} className="animate-spin" /> : <Undo2 size={13} />}
                    Restore to active
                  </button>
                  <button
                    type="button"
                    onClick={() => void deleteArchivedClient(client)}
                    disabled={deletingArchivedId === client.id}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-red-900/30 text-red-200 text-xs hover:bg-red-900/40 disabled:opacity-50"
                  >
                    {deletingArchivedId === client.id ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />}
                    Delete permanently
                  </button>
                </div>
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    togglePeekCard(client.id);
                  }}
                  className="self-center mt-1 p-1 rounded-full bg-white/10 text-gray-300 hover:text-white"
                  title="Vis mindre"
                  aria-label="Vis mindre"
                >
                  <ChevronDown size={16} className="rotate-180 mx-auto" />
                </button>
                </>
                )}
              </div>
              );
            })}
          </div>
          {renderCategoryMore('archived', archivedClients.length)}
        </div>
      )}
      </>)}

      </div>

      {(showForm || inClientFlow) && (
        <div data-sales-client-overlay className={inClientFlow ? 'fixed inset-0 z-[100] flex flex-col bg-[#1a1a1a]' : 'fixed inset-0 z-[100] bg-black/70 flex items-center justify-center p-3 sm:p-4'}>
          {inClientFlow && (
            <div className="shrink-0 border-b border-[#E6E9EF] bg-white text-[#111827]">
              <div className="px-3 sm:px-5 pt-2 sm:pt-3 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-semibold truncate text-sm sm:text-base">{flowClient?.businessName || 'Kunde'}</div>
                  <div className="hidden sm:block text-xs text-[#6B7280]">Kundekort, produktnotater og tilbud</div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={saving || !clientCardDirty}
                    onClick={() => { void saveForm(undefined, { keepOpen: true }); }}
                    className={`px-3 py-2 rounded-lg text-sm font-medium ${
                      clientCardDirty
                        ? 'bg-[#FF5B00] text-white'
                        : 'bg-[#F3F4F6] text-[#9CA3AF] cursor-default'
                    }`}
                  >
                    {saving ? 'Lagrer…' : 'Lagre'}
                  </button>
                  <button
                    type="button"
                    onClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      requestCloseClientFlow();
                    }}
                    className="px-3 py-2 rounded-lg bg-[#F3F4F6] text-sm text-[#111827]"
                  >
                    Lukk
                  </button>
                </div>
              </div>
              {error ? <p className="px-3 sm:px-5 pt-2 text-xs text-red-600">{error}</p> : null}
              <div className="px-3 sm:px-5 py-0 sm:py-3">
                <SalesFlowSteps
                  step={flowStep}
                  onStep={(step) => void goFlowStep(step)}
                  done={flowClient ? {
                    1: Boolean(flowClient.salesPlaybook?.readUpAt),
                    2: clientHasProductNotes(flowClient),
                    3: Boolean(flowClient.progression?.offerSent),
                  } : {}}
                />
              </div>
            </div>
          )}
          {inClientFlow && flowClient && (liveRecordingsOf(flowClient).length > 0
            || knockingMeetings(clients, meetingNowMs).some((item) => item.client.id !== flowClient.id)) ? (
            // The flow covers the list and its cards: this client's meetings, and a knock in any other, show here.
            // No "Åpne kunde" in here: switching clients would drop unsaved edits on this card.
            <div className="shrink-0 border-b border-white/10 bg-[#161616] max-h-[45vh] overflow-y-auto" data-flow-live-recording>
              <FirefliesKnockStrip clients={clients} nowMs={meetingNowMs} excludeClientId={flowClient.id} />
              {liveRecordingsOf(flowClient).length > 0 ? (
                <div className="max-w-3xl mx-auto px-3 sm:px-5 py-2">
                  <FirefliesLiveStatus client={flowClient} onClient={applyUserClient} />
                </div>
              ) : null}
            </div>
          ) : null}
          <div className={inClientFlow
            ? `flex-1 min-h-0 ${flowStep === 2 ? 'overflow-hidden' : 'overflow-auto'}`
            : 'w-full max-w-3xl rounded-2xl bg-[#1f1f1f] border border-white/10 p-4 sm:p-6 max-h-[90vh] overflow-y-auto'}>
            {(!inClientFlow || flowStep === 1) && (
            <div className={inClientFlow ? 'max-w-3xl mx-auto p-3 sm:p-6' : ''}>
            <h3 className="text-lg sm:text-xl font-semibold text-white mb-4">{editingId ? 'Kundekort' : 'Add sales client'}</h3>
            {inClientFlow && flowClient ? (
              <div className="mb-4 rounded-xl border border-white/10 bg-black/20 p-3">
                <BookerRecordingPlayer
                  latestRecordingUrl={flowClient.myphoner?.latestRecordingUrl || ''}
                  authHeaders={salesAuthHeaders()}
                  recordingEndpoint={buildRecordingProxyUrl(flowClient.id)}
                />
              </div>
            ) : null}
            {inClientFlow && contractMissing.length > 0 && (
              <div className="mb-4 rounded-xl border border-amber-400/40 bg-amber-950/40 px-4 py-3 text-sm text-amber-100">
                <div className="font-medium">Kontrakten mangler data</div>
                <div>{offerReadinessMessage(contractMissing)} Legg proff.no-lenke og adresse inn på dette kortet.</div>
              </div>
            )}
            <form onSubmit={(event) => { void saveForm(event, { keepOpen: inClientFlow }); }} className="grid md:grid-cols-2 gap-4">
              <div>
                <label className="block text-sm text-gray-300 mb-1">Product</label>
                <select
                  value={form.product}
                  onChange={(e) =>
                    setForm((prev) => ({
                      ...prev,
                      product: e.target.value === 'ssu' ? 'ssu' : 'asoldi',
                      websiteDomain: e.target.value === 'ssu' ? '' : prev.websiteDomain,
                    }))
                  }
                  className="w-full px-3 sm:px-4 py-2.5 sm:py-3 rounded-lg bg-[#161616] border border-white/10 text-white"
                >
                  <option value="asoldi">Websites (Asoldi)</option>
                  <option value="ssu">SSU</option>
                </select>
              </div>
              <Field label="Business name" value={form.businessName} onChange={(value) => setForm((prev) => ({ ...prev, businessName: value }))} required />
              <Field label="Contact person" value={form.contactPerson} onChange={(value) => setForm((prev) => ({ ...prev, contactPerson: value }))} required />
              <Field
                label="Contact email"
                type="email"
                value={form.contactEmail}
                onChange={(value) => setForm((prev) => ({ ...prev, contactEmail: value }))}
              />
              <Field
                label="Website email"
                type="email"
                value={form.websiteEmail || form.contactEmail}
                hint="This is Til on the offer. It starts as the contact email. Change it here if the offer should go to another address. It is not edited on the offer page."
                onChange={(value) => {
                  const next = value.trim();
                  const contact = form.contactEmail.trim();
                  if (!next || next.toLowerCase() === contact.toLowerCase()) {
                    setWebsiteEmailTouched(false);
                    setForm((prev) => ({ ...prev, websiteEmail: '' }));
                    return;
                  }
                  setWebsiteEmailTouched(true);
                  setForm((prev) => ({ ...prev, websiteEmail: value }));
                }}
              />
              <Field label="Phone number" value={form.contactPhone} onChange={(value) => setForm((prev) => ({ ...prev, contactPhone: value }))} />
              <Field label="Industry" value={form.industry} onChange={(value) => setForm((prev) => ({ ...prev, industry: value }))} />
              {form.product !== 'ssu' && (
                <Field label="Website domain (optional)" value={form.websiteDomain} onChange={(value) => setForm((prev) => ({ ...prev, websiteDomain: value }))} />
              )}
              <Field label="Instagram URL" value={form.instagramUrl} onChange={(value) => setForm((prev) => ({ ...prev, instagramUrl: value }))} />
              <Field label="Facebook URL" value={form.facebookUrl} onChange={(value) => setForm((prev) => ({ ...prev, facebookUrl: value }))} />
              <div>
                <Field label="proff.no URL" value={form.proffUrl} onChange={(value) => setForm((prev) => ({ ...prev, proffUrl: value }))} />
                <p className="mt-1 text-[11px] text-gray-500">
                  Org. nr kommer fra MyPhoner når kunden opprettes, og skrives inn i lenken som proff.no/selskap/x/x/x/orgnr. En ferdig Proff-lenke med ni siffer oppdaterer også feltet{form.orgNumber ? `: ${form.orgNumber}` : ''}.
                </p>
              </div>
              <Field
                label="Google business profile URL"
                value={form.googleBusinessProfile}
                onChange={(value) => setForm((prev) => ({ ...prev, googleBusinessProfile: value }))}
              />

              <Field
                label={form.meetingMode === 'in-person' ? 'Place to meet' : 'Business address (shown on map)'}
                value={form.meetingPlace}
                onChange={(value) => setForm((prev) => ({ ...prev, meetingPlace: value }))}
              />

              <p className="text-[11px] text-gray-500">
                Møtetid og Online/IRL settes på møtehandlingen i målstegene. Adressen her brukes på kartet og til IRL-møter.
              </p>

              <TextArea label="Other links (one per line)" value={form.otherLinks} onChange={(value) => setForm((prev) => ({ ...prev, otherLinks: value }))} />

              <TextArea
                label="Sales notes (Notater on the card — not product notes)"
                value={form.notes}
                onChange={(value) => setForm((prev) => ({ ...prev, notes: value }))}
              />
              <div className="md:col-span-2 space-y-2">
                <div className="text-sm text-gray-300">Ekstra info</div>
                {form.extraFacts.map((fact) => (
                  <div key={fact.id} className="flex gap-2">
                    <input
                      value={fact.label}
                      placeholder="Navn"
                      onChange={(event) => setForm((prev) => ({
                        ...prev,
                        extraFacts: prev.extraFacts.map((row) => (row.id === fact.id ? { ...row, label: event.target.value } : row)),
                      }))}
                      className="w-40 rounded-lg bg-[#161616] border border-white/10 text-white text-sm px-3 py-2"
                    />
                    <input
                      value={fact.value}
                      placeholder="Innhold"
                      onChange={(event) => setForm((prev) => ({
                        ...prev,
                        extraFacts: prev.extraFacts.map((row) => (row.id === fact.id ? { ...row, value: event.target.value } : row)),
                      }))}
                      className="min-w-0 flex-1 rounded-lg bg-[#161616] border border-white/10 text-white text-sm px-3 py-2"
                    />
                  </div>
                ))}
              </div>

              {editingId && <SalesPlanCard clientId={editingId} onClientSaved={applySavedClient} />}
              {editingId && (
                <div className="md:col-span-2 flex flex-wrap items-center gap-2">
                  {isSalesAdmin && (
                    <TestFlagToggle
                      kind="client"
                      id={editingId}
                      initial={clients.find((entry) => entry.id === editingId)?.isTest === true}
                    />
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      const client = clients.find((entry) => entry.id === editingId);
                      if (!client) return;
                      openSecondaryPicker([client]);
                    }}
                    className="px-4 py-2 rounded-lg bg-white/10 text-gray-200 text-sm hover:bg-white/15"
                  >
                    Ikke interessert i nettside
                  </button>
                  {clients.find((entry) => entry.id === editingId)?.status === 'secondary' && (
                    <button
                      type="button"
                      onClick={() => {
                        const client = clients.find((entry) => entry.id === editingId);
                        if (!client) return;
                        void restoreArchivedClient(client);
                      }}
                      className="px-4 py-2 rounded-lg bg-white/10 text-gray-200 text-sm hover:bg-white/15"
                    >
                      Restore active
                    </button>
                  )}
                </div>
              )}

              {!inClientFlow && (
              <div className="md:col-span-2 flex justify-end gap-2 mt-2">
                <button type="button" onClick={() => setShowForm(false)} className="px-4 py-2 rounded-lg bg-white/10 text-white">
                  Cancel
                </button>
                <button type="submit" disabled={saving} className="px-4 py-2 rounded-lg bg-[#FF5B00] text-white disabled:opacity-50">
                  {saving ? 'Saving…' : editingId ? 'Save changes' : 'Create sales client'}
                </button>
              </div>
              )}
            </form>
            </div>
            )}
            {inClientFlow && flowStep === 2 && flowClient && (
              <MeetingNotesModal
                key={flowClient.id}
                embedded
                businessName={flowClient.businessName}
                quote={flowClient.details?.meetingQuote}
                workshopAction={flowClient.workshopAction}
                saving={savingNoteId === flowClient.id}
                onPersist={(payload) => saveMeetingNotes(flowClient, payload)}
                onPersistWorkshop={(payload) => saveWorkshopAction(flowClient, payload)}
                onFlushReady={(flush) => { notesFlushRef.current = flush; }}
                onContinue={() => void goFlowStep(3)}
              />
            )}
            {inClientFlow && flowStep === 3 && flowClient && (
              <SalesOfferComposer
                embedded
                clientId={flowClient.id}
                onSent={applySavedClient}
                liveClient={flowClient}
                onClient={applyUserClient}
              />
            )}
          </div>
          {inClientFlow && (
            <div className="shrink-0 sticky bottom-0 z-10 border-t border-[#E6E9EF] bg-white px-3 sm:px-5 py-3 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    requestCloseClientFlow();
                  }}
                  className="px-4 py-2.5 rounded-lg bg-[#F3F4F6] text-sm font-medium text-[#111827]"
                >
                  Lukk
                </button>
                <button
                  type="button"
                  disabled={saving || flowStep === 1}
                  onClick={() => void goFlowStep((flowStep - 1) as 1 | 2 | 3)}
                  className="px-4 py-2.5 rounded-lg bg-[#F3F4F6] text-sm font-medium text-[#111827] disabled:opacity-40"
                >
                  Forrige
                </button>
              </div>
              <button
                type="button"
                disabled={saving || flowStep === 3}
                onClick={() => void goFlowStep((flowStep + 1) as 1 | 2 | 3)}
                className="px-4 py-2.5 rounded-lg bg-[#FF5B00] text-sm font-medium text-white disabled:opacity-40"
              >
                {saving ? 'Lagrer…' : (
                  <>
                    <span className="sm:hidden">Neste</span>
                    <span className="hidden sm:inline">{flowStep === 1 ? 'Neste · Produktnotater' : flowStep === 2 ? 'Neste · Tilbud' : 'Neste'}</span>
                  </>
                )}
              </button>
            </div>
          )}
        </div>
      )}
      {calendarPanelOpen && (
        <div className="fixed inset-0 z-[80] flex items-end sm:items-center justify-center bg-black/60 p-3 sm:p-4">
          <div className="w-full max-w-md rounded-2xl bg-[#2a2a2a] border border-white/10 p-4 sm:p-5 text-white shadow-xl" role="dialog" aria-modal="true" aria-labelledby="sales-calendar-title">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h3 id="sales-calendar-title" className="text-base font-semibold">Google Calendar</h3>
                <p className={`mt-1 text-xs ${calendarStatus?.connected ? 'text-green-300' : 'text-red-300'}`}>
                  {calendarStatus?.connected
                    ? (calendarStatus.googleEmail
                      ? `Connected as ${calendarStatus.googleEmail}${calendarStatus.googleName ? ` (${calendarStatus.googleName})` : ''}`
                      : 'Connected, but the Google account is unknown. Reconnect and pick the work account.')
                    : calendarStatus?.configured === false
                      ? 'Not configured on the server.'
                      : 'Not connected'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setCalendarPanelOpen(false)}
                className="p-2 rounded-lg bg-white/10 hover:bg-white/15"
                aria-label="Close"
              >
                <X size={16} />
              </button>
            </div>
            {calendarNeedsMeetScope(calendarStatus) ? (
              <p className="mt-3 rounded-lg border border-amber-400/40 bg-amber-900/30 px-3 py-2 text-xs text-amber-200">
                {MEET_SCOPE_PROMPT}
              </p>
            ) : null}
            <p className="mt-3 text-[11px] text-gray-400">
              Logged in as {loggedInAs}. Calendar is a separate Google login for this sales user.
              {calendarStatus?.loginRole === 'admin'
                ? ' You are logged in as admin, so Connect binds the admin’s Google account. Each salesperson must log in at /sales as themselves and connect.'
                : ' Use a personal Gmail, or a Google account created with their @asoldi.com address.'}
            </p>
            {showCalendarConnect && (
              <button
                type="button"
                onClick={() => void connectGoogleCalendar()}
                className="mt-4 w-full inline-flex items-center justify-center gap-2 px-3 py-2.5 rounded-lg bg-[#FF5B00] text-white text-sm hover:bg-[#e55200]"
              >
                {calendarConnecting ? <Loader2 size={14} className="animate-spin" /> : <Calendar size={14} />}
                {calendarConnecting
                  ? 'Waiting for Google…'
                  : calendarStatus?.connected ? 'Reconnect Google Calendar' : 'Connect Google Calendar'}
              </button>
            )}
          </div>
        </div>
      )}
      {secondaryPicker && (
        <div className="fixed inset-0 z-[120] flex items-end sm:items-center justify-center bg-black/60 p-3 sm:p-4">
          <div className="w-full max-w-md rounded-2xl bg-[#2a2a2a] border border-white/10 p-4 sm:p-5 text-white shadow-xl" role="dialog" aria-modal="true" aria-labelledby="sales-secondary-title">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h3 id="sales-secondary-title" className="text-base font-semibold">Secondary</h3>
                <p className="mt-1 text-xs text-gray-400">
                  Velg Redesign, Consulting, eller et sekundært produkt for {secondaryPicker.label}.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSecondaryPicker(null)}
                className="p-2 rounded-lg bg-white/10 hover:bg-white/15"
                aria-label="Close"
              >
                <X size={16} />
              </button>
            </div>
            <div className="mt-4 grid grid-cols-2 gap-2">
              {SECONDARY_INTEREST_PRIMARY.map((option) => {
                const selected = secondaryPicker.selected === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    onClick={() => setSecondaryPicker((prev) => (prev ? { ...prev, selected: option.id } : prev))}
                    className={`rounded-xl border px-3 py-2.5 text-left text-sm font-medium ${
                      selected
                        ? 'bg-[#FF5B00] border-[#FF5B00] text-white'
                        : 'bg-black/20 border-white/10 text-gray-200 hover:bg-white/10'
                    }`}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
            <p className="mt-4 text-[11px] uppercase tracking-wide text-gray-500">Sekundært</p>
            <div className="mt-2 grid grid-cols-1 sm:grid-cols-3 gap-2">
              {SECONDARY_INTEREST_MORE.map((option) => {
                const selected = secondaryPicker.selected === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    onClick={() => setSecondaryPicker((prev) => (prev ? { ...prev, selected: option.id } : prev))}
                    className={`rounded-xl border px-3 py-2.5 text-left text-sm font-medium ${
                      selected
                        ? 'bg-[#FF5B00] border-[#FF5B00] text-white'
                        : 'bg-black/20 border-white/10 text-gray-200 hover:bg-white/10'
                    }`}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
            {error ? <p className="mt-3 text-sm text-red-300">{error}</p> : null}
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setSecondaryPicker(null)}
                className="px-3 py-2 rounded-lg bg-white/10 text-sm text-gray-200 hover:bg-white/15"
              >
                Avbryt
              </button>
              <button
                type="button"
                disabled={!secondaryPicker.selected || bulkBusy || Boolean(statusBusyId)}
                onClick={() => void saveSecondaryPicker()}
                className="px-3 py-2 rounded-lg bg-[#FF5B00] text-sm font-medium text-white hover:bg-[#e55200] disabled:opacity-50"
              >
                {bulkBusy || statusBusyId ? 'Lagrer…' : 'Lagre'}
              </button>
            </div>
          </div>
        </div>
      )}
      {discardPrompt && (
        <div className="fixed inset-0 z-[110] flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-2xl bg-white p-6 text-[#111827] shadow-xl" role="dialog" aria-modal="true" aria-labelledby="unsaved-client-card-title">
            <h3 id="unsaved-client-card-title" className="text-lg font-semibold">Lagre endringer?</h3>
            <p className="mt-2 text-sm text-[#4B5563]">
              Kundekortet har endringer som ikke er lagret. Lagre og lukk, eller lukk uten å lagre.
            </p>
            {error ? <p className="mt-3 text-sm text-red-600">{error}</p> : null}
            <div className="mt-5 flex flex-wrap justify-end gap-2">
              <button type="button" onClick={() => setDiscardPrompt(false)} className="px-3 py-2 rounded-lg bg-[#F3F4F6] text-sm">
                Avbryt
              </button>
              <button type="button" onClick={closeClientFlow} className="px-3 py-2 rounded-lg border border-[#E5E7EB] text-sm">
                Lukk uten å lagre
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void saveClientCardAndClose()}
                className="px-3 py-2 rounded-lg bg-[#FF5B00] text-sm font-medium text-white disabled:opacity-50"
              >
                {saving ? 'Lagrer…' : 'Lagre og lukk'}
              </button>
            </div>
          </div>
        </div>
      )}
      {showScriptsDock && !showForm && !flowClientId ? <SalesScriptsDock /> : null}
    </div>
  );
}

function Field({
  label,
  value,
  onChange,
  type = 'text',
  required = false,
  hint = '',
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: string;
  required?: boolean;
  hint?: string;
}) {
  return (
    <div>
      <label className="block text-sm text-gray-300 mb-1">{label}</label>
      <input
        type={type}
        value={value}
        required={required}
        onChange={(e) => onChange(e.target.value)}
        className="w-full px-3 sm:px-4 py-2.5 sm:py-3 rounded-lg bg-[#161616] border border-white/10 text-white"
      />
      {hint ? <p className="mt-1 text-xs text-gray-500">{hint}</p> : null}
    </div>
  );
}

function TextArea({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="md:col-span-2">
      <label className="block text-sm text-gray-300 mb-1">{label}</label>
      <textarea
        rows={3}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="w-full px-3 sm:px-4 py-2.5 sm:py-3 rounded-lg bg-[#161616] border border-white/10 text-white resize-y"
      />
    </div>
  );
}
