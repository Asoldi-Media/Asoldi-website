import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CalendarClock, CheckCircle2, ChevronDown, ExternalLink, FileText, Loader2, MessageSquare, Pencil } from 'lucide-react';
import {
  API,
  developmentAuthHeaders,
  type DeveloperOwnerOption,
  type DevelopmentItem,
} from '../Admin/shared';
import { MakerRunTools } from './MakerRunTools';
import { DeveloperGoalTimeline } from './DeveloperGoalTimeline';
import { DeveloperRequestThread } from './DeveloperRequestThread';
import { DeveloperWorkshopSummary } from './DeveloperWorkshopSummary';
import { DeveloperProgressBlock } from './DeveloperProgressBlock';
import { ClientNotesFeed, clientFeedMessages } from '../Admin/sections/ClientNotesFeed';
import { DeveloperLanguageLockPopup } from './DeveloperLanguageLockPopup';
import { DeveloperPagesPopup } from './DeveloperPagesPopup';
import { DeveloperSeoPanel } from './DeveloperSeoPanel';
import { DeveloperAuthImage, DeveloperClientBrief, DeveloperMediaLibrary, type BriefMediaFile, type MaterialDot } from './DeveloperClientBrief';
import { DeveloperClientIdentityLine, type KundekortDraft } from './DeveloperKundedata';
import { enqueueMakerQueue, ensureLocalMaker, fetchMakerRunStatus, findMakerRunBySalesClientId, saveMakerRunDomain } from './makerQueue';
import { createSalesMakerRun } from './MakerRunTools';
import { summarizeMaterialDots } from '../../../lib/client-material-dots.js';
import { devProgressHeadline, devProgressView, devThreadPlacement } from '../../../lib/dev-progress-view.js';
import { WEBSITE_TIERS } from '../../../lib/website-tiers.js';
import {
  DEVELOPER_PROGRESS_CHIPS,
  developerProgressChips,
  developerCardTimeline,
  developerMediaLibraryView,
  makerLibraryFilesFromRun,
  developerSummaryView,
  primaryDeveloperDocument,
  makerCustomEditUrl,
  makerCustomPreviewPath,
  developerChipVisual,
  chipLiveProgress,
  draftPhaseView,
  makerHandoffFromLiveRun,
  makerHandoffNeedsPersist,
  makerHandoffSignature,
  makerLatestPreviewPath,
  makerStepPreviewPath,
  mergeDeveloperPipelineStatus,
  pipelineStatusFromMakerRun,
  resolveDeveloperProgressClick,
  resolveLatestMakerPreviewStep,
  scoreMakerRunProgress,
} from '../../../lib/developer-card.js';
import { fetchLocalMakerBlob, fetchLocalMakerJson, makerBrowserUnreachableMessage } from '../../../lib/maker-browser-client.js';
import { LOCAL_EDITOR_ORIGIN, editorMakerOrigin, makerUnreachableIsLocal } from '../../../lib/maker-editor-origin.js';
import {
  buildMakerRunUrl,
  normalizeMakerDashboardDraftUrl,
  resolveOpenInMakerUrl,
} from '../sales/websiteMaker';
import { applyDeveloperGoalToggle, DEVELOPER_PREVIEW_GOAL_KEYS, DEVELOPER_WIN_GOAL_KEYS } from '../../../lib/developer-goals.js';
import { developerOwnerDisplayName, sameDeveloperOwner } from '../../../lib/developer-assignment.js';

const CARD_SELECTED = 'border-[#FF5B00] ring-2 ring-[#FF5B00]/25';

const DEVELOPMENT_STEPS: { key: keyof DevelopmentItem['development']; label: string }[] = [
  { key: 'hostingerEnvironmentSetup', label: 'Hostinger environment sat opp' },
  { key: 'githubRepoPushed', label: 'GitHub repo pushed' },
  { key: 'v1Ferdig', label: 'Få tilbakemelding' },
  { key: 'nettsideFerdig', label: 'Nettside ferdig' },
];

type MediaFile = {
  fileName: string;
  source?: string;
  url?: string;
  mime?: string;
  bytes?: number;
  field?: string;
  index?: number;
  bundleId?: string;
};

type QueueItemLike = {
  runId?: unknown;
  target?: unknown;
  status?: unknown;
};

type Props = {
  item: DevelopmentItem;
  kind: 'preview' | 'deployment' | 'developer';
  busyKey: string | null;
  selected: boolean;
  websiteMakerBaseUrl: string;
  queueItems?: QueueItemLike[];
  requestLabel?: string;
  onToggleSelected: () => void;
  onCardClick: (event: React.MouseEvent<HTMLElement>) => void;
  onToggleStep: (item: DevelopmentItem, key: keyof DevelopmentItem['development']) => void;
  onReload: () => Promise<void> | void;
  onClientUpdated?: (client: Record<string, unknown> | null | undefined) => void;
  onPreviewGoalReady?: () => void;
  onError: (message: string) => void;
  onNotice?: (message: string) => void;
  canWork?: boolean;
  isAdmin?: boolean;
  viewerAccountKey?: string;
  developers?: DeveloperOwnerOption[];
  assignBusy?: boolean;
  onAssign?: (developerOwnerId: string) => void;
  /** Own assign section, only on the Tildel utvikler tab. */
  showAssign?: boolean;
  onAcceptHandoff?: () => void;
  compact?: boolean;
  peeked?: boolean;
  onPeek?: () => void;
  /** focus = full card on the focus board, with requests and notes in a right-hand feed. */
  layout?: 'card' | 'focus';
  pager?: React.ReactNode;
  unreadRequests?: number;
};

function tierLabelFor(tierId: string) {
  const id = String(tierId || '').trim();
  if (!id) return '';
  const tier = (WEBSITE_TIERS as { id: string; shortName?: string; name?: string }[]).find((entry) => entry.id === id);
  return tier ? String(tier.shortName || tier.name || '') : '';
}

function chipClass(kind: 'grey' | 'disabled' | 'ready' | 'idle') {
  if (kind === 'grey' || kind === 'disabled') {
    return 'px-2 py-1 rounded-md text-[11px] border bg-black/20 border-white/10 text-gray-500 cursor-not-allowed';
  }
  if (kind === 'ready') {
    return 'px-2 py-1 rounded-md text-[11px] border bg-green-900/40 border-green-600/40 text-green-300 hover:border-[#FF5B00]/40';
  }
  return 'px-2 py-1 rounded-md text-[11px] border bg-white/10 border-white/10 text-white hover:bg-white/15';
}

export function DeveloperClientCard({
  item,
  kind,
  busyKey,
  selected,
  websiteMakerBaseUrl,
  queueItems = [],
  requestLabel = '',
  onToggleSelected,
  onCardClick,
  onToggleStep,
  onReload,
  onClientUpdated,
  onPreviewGoalReady,
  onError,
  onNotice,
  canWork = false,
  isAdmin = false,
  viewerAccountKey = '',
  developers = [],
  assignBusy = false,
  onAssign,
  showAssign = false,
  onAcceptHandoff,
  compact = false,
  peeked = false,
  onPeek,
  layout = 'card',
  pager = null,
  unreadRequests = 0,
}: Props) {
  const isFocus = layout === 'focus';
  const isDevelopmentList = kind === 'deployment';
  const goalKeys = isDevelopmentList ? DEVELOPER_WIN_GOAL_KEYS : DEVELOPER_PREVIEW_GOAL_KEYS;
  const contact = [item.contactPerson, item.contactPhone, item.contactEmail].filter(Boolean).join(' · ');
  const salesClientId = String(item.salesClientId || '').trim();
  const makerRunId = String(item.makerRun?.runId || '').trim();
  const timeline = developerCardTimeline(item, kind);
  const summary = developerSummaryView(item.workshop);
  const [dots, setDots] = useState<MaterialDot[]>([]);
  const [domainCard, setDomainCard] = useState<{ hostname: string; statusLabel: string; present: boolean }>({
    hostname: '',
    statusLabel: '',
    present: false,
  });
  const [briefOpen, setBriefOpen] = useState(false);
  const [briefMode, setBriefMode] = useState<'preview' | 'project'>('project');
  const documentButtons = primaryDeveloperDocument(Boolean(item.contractSigned));
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [mediaReload, setMediaReload] = useState(0);
  const [deletingMedia, setDeletingMedia] = useState('');
  const [copyingMedia, setCopyingMedia] = useState('');
  const [downloadingMedia, setDownloadingMedia] = useState('');
  const [uploadingMedia, setUploadingMedia] = useState(false);
  const [uploadField, setUploadField] = useState('mainMedia');
  const [makerLiveError, setMakerLiveError] = useState('');
  const [media, setMedia] = useState<{ fromClient: MediaFile[]; fromMaker: MediaFile[]; makerError: string }>({
    fromClient: [],
    fromMaker: [],
    makerError: '',
  });
  const [enqueueBusy, setEnqueueBusy] = useState('');
  const [openingMaker, setOpeningMaker] = useState(false);
  const [liveStatus, setLiveStatus] = useState<Record<string, unknown> | null>(null);
  const liveRunId = String(liveStatus?.runId || makerRunId).trim();
  const [chipMenu, setChipMenu] = useState('');
  const [threadOpen, setThreadOpen] = useState(false);
  // The request thread is mounted once per layout: always on development-list cards, or behind the button on other cards. Focus layout shows it in the notes feed.
  const threadPlacement = devThreadPlacement({ isFocus, isDevelopmentList, threadOpen });
  const notesFeedRef = useRef<HTMLDivElement | null>(null);
  const [langOpen, setLangOpen] = useState(false);
  const [pagesOpen, setPagesOpen] = useState(false);
  const [domainDraft, setDomainDraft] = useState('');
  const [savingDomain, setSavingDomain] = useState(false);
  const [goalBusy, setGoalBusy] = useState('');
  const [assignOwnerId, setAssignOwnerId] = useState('');
  useEffect(() => {
    const match = (developers || []).find((owner) => sameDeveloperOwner(owner.accountKey, item.developerOwnerId));
    setAssignOwnerId(match?.accountKey || '');
  }, [item.developerOwnerId, developers]);
  const [bundleBusy, setBundleBusy] = useState('');
  const lastSyncedHandoffRef = useRef('');
  const makerRunRef = useRef(item.makerRun);
  const onClientUpdatedRef = useRef(onClientUpdated);
  makerRunRef.current = item.makerRun;
  onClientUpdatedRef.current = onClientUpdated;

  useEffect(() => {
    if (!briefOpen) return undefined;
    void onReload();
    return undefined;
  }, [briefOpen, onReload]);

  useEffect(() => {
    lastSyncedHandoffRef.current = '';
  }, [item.id, makerRunId]);

  const persistedStatus = useMemo(
    () => pipelineStatusFromMakerRun(item.makerRun || {}),
    [item.makerRun]
  );
  // DEVELOPER_PROGRESS_CHIPS, plus a chip per extra Step 2 substep this run's Maker reports.
  const progressChips = useMemo(
    () => developerProgressChips(item.makerRun || {}),
    [item.makerRun]
  );
  const status = mergeDeveloperPipelineStatus(persistedStatus, liveStatus);
  // Build state for the header and the progress block: the live run when Maker answered, else the saved run record.
  const progressSource = liveStatus?.run && typeof liveStatus.run === 'object' ? liveStatus.run : item.makerRun;
  const progressView = useMemo(() => devProgressView(progressSource, item.makerRun), [progressSource, item.makerRun]);
  const draft = draftPhaseView({
    makerRun: item.makerRun || {},
    liveRun: (liveStatus?.run && typeof liveStatus.run === 'object' ? liveStatus.run : null) as Record<string, unknown> | null,
  });
  const chipStatus = { ...status, draftInjected: draft.injected };
  const languageCode = String(
    (liveStatus?.finalizedLanguage && typeof liveStatus.finalizedLanguage === 'object'
      ? (liveStatus.finalizedLanguage as { code?: string }).code
      : '')
    || item.makerRun?.language?.code
    || ''
  ).trim();
  const ownQueueSignature = useMemo(() => (
    queueItems
      .filter((row) => String(row.runId || '').trim() === makerRunId)
      .map((row) => `${String(row.target || '')}:${String(row.status || '')}`)
      .join('|')
  ), [queueItems, makerRunId]);

  useEffect(() => {
    if (!salesClientId) return;
    const url = new URL(
      `${API}/admin/development/${encodeURIComponent(item.id)}/workshop-needs`,
      window.location.origin
    );
    url.searchParams.set('websiteMakerBaseUrl', websiteMakerBaseUrl);
    void fetch(`${url.pathname}${url.search}`, { headers: developmentAuthHeaders() })
      .then(async (response) => {
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.message || 'Kunne ikke laste materialer.');
        setDots(Array.isArray(data.dots) ? data.dots : []);
        const card = data.domainCard && typeof data.domainCard === 'object' ? data.domainCard : {};
        setDomainCard({
          hostname: String(card.hostname || '').trim(),
          statusLabel: String(card.statusLabel || '').trim(),
          present: Boolean(card.present),
        });
      })
      .catch(() => {
        setDots([]);
      });
  }, [item.id, salesClientId, websiteMakerBaseUrl]);

  useEffect(() => {
    if (!salesClientId) return;
    const url = new URL(
      `${API}/admin/development/${encodeURIComponent(item.id)}/media`,
      window.location.origin
    );
    url.searchParams.set('websiteMakerBaseUrl', websiteMakerBaseUrl);
    void fetch(`${url.pathname}${url.search}`, { headers: developmentAuthHeaders() })
      .then(async (response) => {
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          setMedia((prev) => developerMediaLibraryView({
            fromClient: Array.isArray(data.fromClient) ? data.fromClient : prev.fromClient,
            fromMaker: [],
            makerError: '',
          }));
          return;
        }
        setMedia(developerMediaLibraryView({
          fromClient: data.fromClient,
          fromMaker: [],
          makerError: '',
        }));
      })
      .catch(() => {
        setMedia((prev) => developerMediaLibraryView({
          fromClient: prev.fromClient,
          fromMaker: [],
          makerError: '',
        }));
      });
  }, [item.id, salesClientId, websiteMakerBaseUrl, makerRunId, mediaReload]);

  useEffect(() => {
    let cancelled = false;
    async function persistLiveRun(runId: string, data: Record<string, unknown>) {
      setLiveStatus(data);
      const handoff = makerHandoffFromLiveRun(data.run || {});
      const signature = makerHandoffSignature(runId, handoff);
      if (lastSyncedHandoffRef.current === signature) return;
      if (!makerHandoffNeedsPersist(makerRunRef.current || {}, runId, handoff)) {
        lastSyncedHandoffRef.current = signature;
        return;
      }
      try {
        const response = await fetch(`${API}/admin/development/${encodeURIComponent(item.id)}/sync-maker-run`, {
          method: 'POST',
          headers: { ...developmentAuthHeaders(), 'Content-Type': 'application/json' },
          body: JSON.stringify({ runId, handoff }),
        });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) return;
        lastSyncedHandoffRef.current = signature;
        if (!cancelled && body.client && onClientUpdatedRef.current) {
          onClientUpdatedRef.current(body.client);
        }
      } catch {
        // Chips already show the live Maker run; sales persist retries on the next sync.
      }
    }
    async function syncMakerRun() {
      const found = salesClientId
        ? await findMakerRunBySalesClientId(salesClientId, item.businessName).catch(() => null)
        : null;
      const foundId = String(found?.runId || '').trim();
      const foundScore = Number(found?.progressScore) || 0;
      const linkedScore = scoreMakerRunProgress(makerRunRef.current || {});
      let runId = makerRunId;
      if (foundId) {
        if (!runId) runId = foundId;
        else if (foundId !== runId && foundScore > linkedScore) runId = foundId;
      }
      if (!runId || !websiteMakerBaseUrl) {
        if (!cancelled) {
          setLiveStatus(null);
          setMakerLiveError(salesClientId ? 'Ingen Website Maker-kjøring er knyttet.' : '');
        }
        return;
      }
      try {
        const data = await fetchMakerRunStatus(websiteMakerBaseUrl, runId, developmentAuthHeaders());
        if (cancelled) return;
        setMakerLiveError('');
        await persistLiveRun(runId, data as Record<string, unknown>);
      } catch (error) {
        if (foundId && foundId !== runId) {
          try {
            const data = await fetchMakerRunStatus(websiteMakerBaseUrl, foundId, developmentAuthHeaders());
            if (cancelled) return;
            setMakerLiveError('');
            await persistLiveRun(foundId, data as Record<string, unknown>);
            return;
          } catch (second) {
            if (!cancelled) {
              setMakerLiveError(second instanceof Error ? second.message : makerBrowserUnreachableMessage());
            }
            return;
          }
        }
        if (!cancelled) {
          setMakerLiveError(error instanceof Error ? error.message : makerBrowserUnreachableMessage());
        }
      }
    }
    void syncMakerRun();
    function onVisible() {
      if (document.visibilityState === 'visible') void syncMakerRun();
    }
    function onLanguage() {
      void syncMakerRun();
    }
    const queueBusy = ownQueueSignature.includes(':running') || ownQueueSignature.includes(':queued');
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void syncMakerRun();
    }, queueBusy ? 2000 : 8000);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('asoldi-maker-language', onLanguage);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('asoldi-maker-language', onLanguage);
    };
  }, [makerRunId, salesClientId, websiteMakerBaseUrl, item.id, item.businessName, ownQueueSignature]);

  const editorBase = editorMakerOrigin(websiteMakerBaseUrl) || LOCAL_EDITOR_ORIGIN;
  const customEditUrl = makerCustomEditUrl(editorBase, liveRunId);
  const customPreviewPath = makerCustomPreviewPath(liveRunId, item.makerRun?.customSite || null);
  const customPreviewUrl = customPreviewPath
    ? `${editorBase}${customPreviewPath}`
    : '';
  const latestPreviewStep = resolveLatestMakerPreviewStep(status);
  const makerPreviewHref = liveRunId && latestPreviewStep
    ? `${editorBase}${makerLatestPreviewPath(liveRunId, latestPreviewStep)}`
    : '';
  const makerDashboardUrl = resolveOpenInMakerUrl({
    baseUrl: editorBase,
    runId: liveRunId,
    storedDashboardUrl: normalizeMakerDashboardDraftUrl(String(item.makerRun?.dashboardUrl || '').trim()),
    intakeStatus: String(item.makerRun?.intakeStatus || ''),
    latestReadyStep: String(item.makerRun?.latestReadyStep || ''),
  });
  const makerHostname = String(
    liveStatus?.websiteDomain
    || item.makerRun?.productionDomain
    || item.makerRun?.websiteDomain
    || ''
  ).trim();
  const domainView = domainCard.present
    ? domainCard
    : { hostname: makerHostname, statusLabel: '', present: Boolean(makerHostname) };

  useEffect(() => {
    setDomainDraft(domainView.hostname || makerHostname);
  }, [domainView.hostname, makerHostname]);

  const dotSummary = summarizeMaterialDots(dots);
  const workshopHeld = summary.ready || Boolean(item.workshopHeldAt);
  const headline = devProgressHeadline({
    view: progressView,
    workshopHeld,
    hasRun: Boolean(liveRunId),
    unread: unreadRequests,
  });
  const tierLabel = tierLabelFor(item.offerTierId || '');
  const shortDescription = (summary.ready ? summary.intro : item.notes || '').replace(/\s+/g, ' ').trim();
  const liveUploads = liveStatus?.run && typeof liveStatus.run === 'object'
    ? (liveStatus.run as { uploads?: Record<string, unknown> }).uploads
    : {};
  const fromMaker = liveRunId ? makerLibraryFilesFromRun(liveRunId, liveUploads) : [];
  const libraryMakerError = makerLiveError;
  const libraryFiles: BriefMediaFile[] = [
    ...media.fromClient.map((file) => ({ ...file, source: file.source || 'client' })),
    ...fromMaker,
  ];
  const imageFiles = libraryFiles.filter((file) => (
    String(file.mime || '').startsWith('image/')
    || /\.(png|jpe?g|webp|gif|svg|avif)$/i.test(file.fileName || '')
  ));
  const previewImages = imageFiles.slice(0, 6);
  const hiddenImages = Math.max(0, imageFiles.length - previewImages.length);
  const iterationMessages = [
    ...(item.iterationTranscript
      ? [{
          id: 'iteration-transcript',
          at: item.workshopHeldAt || item.rankAt || '',
          authorLabel: 'Transkript',
          text: item.iterationTranscript,
        }]
      : []),
    ...(item.iterationLog || []).map((entry) => ({
      id: `iteration-${entry.id}`,
      at: entry.at || '',
      authorLabel: entry.doneAt ? 'Iterasjon, ferdig' : 'Iterasjon',
      text: entry.text || '',
    })),
  ];
  const feedMessages = useMemo(() => {
    if (!isFocus) return [];
    const workshop = item.workshop || null;
    const iterationLog = workshop?.iterationLog?.length ? workshop.iterationLog : item.iterationLog || [];
    return clientFeedMessages(
      { ...item, workshop: workshop ? { ...workshop, iterationLog } : { iterationLog } } as unknown as Record<string, unknown>,
      item.iterationTranscript ? { text: item.iterationTranscript, at: item.workshopHeldAt || item.rankAt || '' } : undefined,
    );
  }, [isFocus, item]);

  function chipQueueState(target: string) {
    const rows = queueItems.filter((entry) => (
      String(entry.runId || '') === liveRunId && String(entry.target || '') === target
    ));
    if (rows.some((entry) => entry.status === 'running')) return 'running';
    if (rows.some((entry) => entry.status === 'queued')) return 'queued';
    return '';
  }

  function openBrief(mode: 'preview' | 'project') {
    setBriefMode(mode);
    setBriefOpen(true);
  }

  async function patchTodo(todoId: string, done: boolean) {
    try {
      const response = await fetch(`${API}/admin/development/${encodeURIComponent(item.id)}/project-todos`, {
        method: 'PATCH',
        headers: { ...developmentAuthHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ todoId, done }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.message || 'Kunne ikke lagre oppgaven.');
      if (data.client && onClientUpdated) onClientUpdated(data.client as Record<string, unknown>);
    } catch (error) {
      onError(error instanceof Error ? error.message : 'Kunne ikke lagre oppgaven.');
    }
  }

  async function openInMaker() {
    if (!liveRunId) {
      onError('No Website Maker run is linked to this client yet.');
      return;
    }
    const fallbackUrl = makerDashboardUrl || buildMakerRunUrl(editorBase, liveRunId, 'dashboard');
    if (!fallbackUrl) {
      onError('Could not resolve Website Maker URL for this client.');
      return;
    }
    window.open(fallbackUrl, '_blank');
    setOpeningMaker(true);
    try {
      const data = await fetch(`${API}/admin/sales/${encodeURIComponent(salesClientId)}/refresh-maker-handoff`, {
        method: 'POST',
        headers: { ...developmentAuthHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ websiteMakerBaseUrl: editorBase, runId: liveRunId }),
      }).then(async (response) => {
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.message || 'Opened Maker, but the stored link could not be refreshed.');
        return payload;
      });
      if (data?.client && onClientUpdated) onClientUpdated(data.client as Record<string, unknown>);
      else await onReload();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Opened Maker, but the stored link could not be refreshed.';
      if (!makerUnreachableIsLocal(message)) onError(message);
    } finally {
      setOpeningMaker(false);
    }
  }

  async function openDraftPhase() {
    setChipMenu('');
    onError('');
    if (liveRunId) {
      const url = buildMakerRunUrl(editorBase, liveRunId, draft.injected ? 'dashboard' : 'intake');
      if (!url) {
        onError('Kunne ikke åpne Website Creator.');
        return;
      }
      window.open(url, '_blank');
      return;
    }
    setEnqueueBusy('draft');
    try {
      const created = await createSalesMakerRun({
        salesClientId,
        businessName: item.businessName,
        websiteMakerBaseUrl: editorBase,
        authHeaders: developmentAuthHeaders(),
      });
      const runId = created.runId;
      if (created.client && onClientUpdated) onClientUpdated(created.client);
      else await onReload();
      if (!runId) {
        onError('Website Creator åpnet ikke et kjøringsutkast.');
        return;
      }
      const url = buildMakerRunUrl(editorBase, runId, draft.injected ? 'dashboard' : 'intake');
      if (url) window.open(url, '_blank');
    } catch (error) {
      onError(error instanceof Error ? error.message : 'Kunne ikke åpne Website Creator.');
    } finally {
      setEnqueueBusy('');
    }
  }

  async function enqueueTarget(chip: (typeof DEVELOPER_PROGRESS_CHIPS)[number], mode: 'until' | 'rerun') {
    if (!chipStatus.draftInjected) {
      onError('Fullfør draftfasen først. Velg mal og kundedata, og injiser i klientkjøringen.');
      return;
    }
    setEnqueueBusy(chip.id);
    setChipMenu('');
    onError('');
    try {
      await ensureLocalMaker();
      if (!liveRunId) {
        onError('No Website Maker run is linked to this client yet.');
        return;
      }
      const data = await enqueueMakerQueue({
        websiteMakerBaseUrl,
        salesClientIds: [salesClientId],
        runIds: [liveRunId],
        ...(mode === 'until' ? { untilTarget: chip.target } : { target: chip.target }),
      }) as { skipped?: { error?: string }[]; added?: unknown[] };
      const skipped = (Array.isArray(data.skipped) ? data.skipped : [])
        .map((entry) => String(entry.error || '').trim())
        .filter(Boolean);
      if (Array.isArray(data.added) && data.added.length) {
        onNotice?.(`Køet ${chip.label}.`);
      }
      if (skipped.length) onError(skipped[0]);
      if (!skipped.length && !(Array.isArray(data.added) && data.added.length)) {
        onNotice?.(`${chip.label} er allerede klar.`);
      }
    } catch (error) {
      onError(error instanceof Error ? error.message : 'Kunne ikke legge i kø.');
    } finally {
      setEnqueueBusy('');
    }
  }

  async function onProgressClick(chipId: string) {
    const chip = progressChips.find((row) => row.id === chipId);
    if (!chip) return;
    const resolved = resolveDeveloperProgressClick(chip, chipStatus);
    if (resolved.type === 'draft') {
      await openDraftPhase();
      return;
    }
    if (!resolved.enqueue && resolved.type !== 'language' && resolved.type !== 'ready') {
      if (resolved.reason) onError(resolved.reason);
      return;
    }
    if (!liveRunId) {
      onError('No Website Maker run is linked to this client yet.');
      return;
    }
    if (resolved.type === 'language') {
      setLangOpen(true);
      return;
    }
    if (resolved.type === 'pages') {
      setPagesOpen(true);
      return;
    }
    if (resolved.type === 'ready') {
      setChipMenu((current) => (current === chip.id ? '' : chip.id));
      return;
    }
    await enqueueTarget(chip, 'until');
  }

  async function openStepPreview(target: string) {
    const path = makerStepPreviewPath(liveRunId, target);
    if (!path) return;
    setChipMenu('');
    try {
      await ensureLocalMaker();
    } catch (error) {
      onError(error instanceof Error ? error.message : 'Kunne ikke starte Website Creator.');
      return;
    }
    window.open(`${editorBase}${path}`, '_blank');
  }

  async function toggleGoal(key: string) {
    const applied = applyDeveloperGoalToggle(item.developerGoals, key, goalKeys);
    if (applied.error) {
      onError(applied.error);
      return;
    }
    setGoalBusy(key);
    onError('');
    if (salesClientId && onClientUpdated) {
      onClientUpdated({ id: salesClientId, developerGoals: applied.goals });
    }
    if (applied.goals?.readyForPreview) onPreviewGoalReady?.();
    try {
      const response = await fetch(`${API}/admin/development/${encodeURIComponent(item.id)}/goals`, {
        method: 'PATCH',
        headers: { ...developmentAuthHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ key }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.message || 'Kunne ikke oppdatere målet.');
      if (data.client && onClientUpdated) onClientUpdated(data.client);
      await onReload();
    } catch (error) {
      await onReload();
      onError(error instanceof Error ? error.message : 'Kunne ikke oppdatere målet.');
    } finally {
      setGoalBusy('');
    }
  }

  async function saveDomain() {
    if (!liveRunId) {
      onError('No Website Maker run is linked to this client yet.');
      return;
    }
    setSavingDomain(true);
    onError('');
    try {
      const data = await saveMakerRunDomain({
        runId: liveRunId,
        websiteDomain: domainDraft,
        salesClientId,
        authHeaders: developmentAuthHeaders(),
      }) as { client?: Record<string, unknown>; hasDomain?: boolean; websiteDomain?: string };
      if (data?.client && onClientUpdated) onClientUpdated(data.client);
      setLiveStatus((prev) => ({ ...(prev || {}), hasDomain: Boolean(data.hasDomain), websiteDomain: data.websiteDomain }));
      onNotice?.(data.hasDomain ? 'Domene lagret på Maker-runet.' : 'Domene fjernet fra Maker-runet.');
    } catch (error) {
      onError(error instanceof Error ? error.message : 'Kunne ikke lagre domenet.');
    } finally {
      setSavingDomain(false);
    }
  }

  async function downloadBundle() {
    const bundleId = String(item.makerRun?.clientBundleId || '').trim();
    if (!bundleId) {
      onError('Ingen kundepakke er knyttet til dette prosjektet på denne maskinen.');
      return;
    }
    setBundleBusy('download');
    onError('');
    try {
      const response = await fetch(`${LOCAL_EDITOR_ORIGIN}/api/client-bundles/${encodeURIComponent(bundleId)}/export`);
      if (!response.ok) throw new Error('Website Creator fant ikke kundepakken.');
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `${item.businessName || 'client'}-bundle.zip`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (error) {
      onError(error instanceof Error ? error.message : 'Kunne ikke laste ned kundepakken.');
    } finally {
      setBundleBusy('');
    }
  }

  async function importBundle(file: File) {
    setBundleBusy('import');
    onError('');
    try {
      const form = new FormData();
      form.append('file', file);
      const response = await fetch(`${LOCAL_EDITOR_ORIGIN}/api/client-bundles/import`, { method: 'POST', body: form });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || data.message || 'Kunne ikke importere kundepakken.');
      const bundleId = String(data.client?.id || '').trim();
      if (!bundleId) throw new Error('Importen manglet en kundepakke.');
      if (liveRunId) {
        await fetch(`${LOCAL_EDITOR_ORIGIN}/api/runs/${encodeURIComponent(liveRunId)}/save-intake`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ clientBundleId: bundleId }),
        });
      }
      const synced = await fetch(`${API}/admin/development/${encodeURIComponent(item.id)}/bundle`, {
        method: 'POST',
        headers: { ...developmentAuthHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientBundleId: bundleId }),
      });
      if (!synced.ok) {
        const body = await synced.json().catch(() => ({}));
        throw new Error(body.message || 'Pakken ble importert, men ikke knyttet til kunden.');
      }
      onNotice?.('Kundepakken er importert.');
      await onReload();
    } catch (error) {
      onError(error instanceof Error ? error.message : 'Kunne ikke importere kundepakken.');
    } finally {
      setBundleBusy('');
    }
  }

  function mediaKey(file: BriefMediaFile) {
    return `${file.source}-${file.field || ''}-${file.index ?? ''}-${file.fileName}`;
  }

  async function refreshLiveUploads() {
    if (!liveRunId) return;
    const data = await fetchMakerRunStatus(websiteMakerBaseUrl, liveRunId, developmentAuthHeaders());
    setLiveStatus(data as Record<string, unknown>);
    setMakerLiveError('');
  }

  async function readLibraryBlob(file: BriefMediaFile) {
    if (file.viaLocalMaker) {
      return fetchLocalMakerBlob(String(file.url || ''), { allowPublicOrigin: true });
    }
    const response = await fetch(String(file.url || ''), { headers: developmentAuthHeaders() });
    if (!response.ok) throw new Error('Kunne ikke hente filen.');
    return {
      blob: await response.blob(),
      fileName: file.fileName,
      contentType: response.headers.get('content-type') || '',
    };
  }

  async function deleteMedia(file: BriefMediaFile) {
    if (!canWork) return;
    if (!window.confirm(`Slette ${file.fileName || 'filen'}?`)) return;
    const key = mediaKey(file);
    setDeletingMedia(key);
    onError('');
    try {
      if (file.viaLocalMaker || file.source === 'run' || file.source === 'bundle') {
        if (!liveRunId) throw new Error('Ingen Website Maker-kjøring er knyttet.');
        await fetchLocalMakerJson(`/api/runs/${encodeURIComponent(liveRunId)}/uploads`, {
          method: 'DELETE',
          allowPublicOrigin: true,
          body: { field: file.field, index: file.index },
        });
        await refreshLiveUploads();
        return;
      }
      const response = await fetch(String(file.url || ''), { method: 'DELETE', headers: developmentAuthHeaders() });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.message || 'Kunne ikke slette filen.');
      setMediaReload((value) => value + 1);
    } catch (error) {
      onError(error instanceof Error ? error.message : 'Kunne ikke slette filen.');
    } finally {
      setDeletingMedia('');
    }
  }

  async function uploadMakerMedia(fileList: FileList) {
    if (!canWork || !liveRunId) {
      onError(liveRunId ? 'Du kan ikke laste opp her.' : 'Ingen Website Maker-kjøring er knyttet.');
      return;
    }
    setUploadingMedia(true);
    onError('');
    try {
      const form = new FormData();
      Array.from(fileList).forEach((file) => form.append(uploadField || 'mainMedia', file));
      await fetchLocalMakerJson(`/api/runs/${encodeURIComponent(liveRunId)}/uploads`, {
        method: 'POST',
        allowPublicOrigin: true,
        formData: form,
      });
      await refreshLiveUploads();
    } catch (error) {
      onError(error instanceof Error ? error.message : 'Kunne ikke laste opp filen.');
    } finally {
      setUploadingMedia(false);
    }
  }

  async function downloadMedia(file: BriefMediaFile) {
    const key = mediaKey(file);
    setDownloadingMedia(key);
    onError('');
    try {
      const { blob, fileName } = await readLibraryBlob(file);
      const href = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = href;
      link.download = fileName || file.fileName || 'fil';
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(href);
    } catch (error) {
      onError(error instanceof Error ? error.message : 'Kunne ikke laste ned filen.');
    } finally {
      setDownloadingMedia('');
    }
  }

  async function copyMedia(file: BriefMediaFile) {
    const key = mediaKey(file);
    setCopyingMedia(key);
    onError('');
    try {
      const { blob } = await readLibraryBlob(file);
      if (blob.type.startsWith('image/') && navigator.clipboard?.write) {
        await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })]);
      } else if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(file.fileName || '');
      }
    } catch (error) {
      onError(error instanceof Error ? error.message : 'Kunne ikke kopiere filen.');
    } finally {
      setCopyingMedia('');
    }
  }

  function chipVisual(chip: (typeof DEVELOPER_PROGRESS_CHIPS)[number], resolved: ReturnType<typeof resolveDeveloperProgressClick>) {
    return developerChipVisual(chip, chipStatus, resolved);
  }

  function renderProgressChips() {
    const liveRun = liveStatus?.run && typeof liveStatus.run === 'object' ? liveStatus.run : null;
    return (
      <div className="flex flex-wrap gap-1.5">
        {progressChips.map((chip) => {
          const resolved = resolveDeveloperProgressClick(chip, chipStatus);
          const visual = chipVisual(chip, resolved);
          const queueState = chip.target ? chipQueueState(chip.target) : '';
          const live = chipLiveProgress(chip, liveRun);
          const starting = enqueueBusy === chip.id;
          const active = starting || queueState === 'running' || queueState === 'queued' || live.running;
          const clickable = canWork && (resolved.type === 'enqueue' || resolved.type === 'enqueue-until' || resolved.type === 'language' || resolved.type === 'ready' || resolved.type === 'draft');
          const visualClass = visual === 'ready' ? 'ready' : (clickable ? visual : 'grey');
          const pageCatalog = Array.isArray((liveStatus?.run as { metadata?: { pageCatalog?: unknown[] } } | undefined)?.metadata?.pageCatalog)
            ? ((liveStatus?.run as { metadata?: { pageCatalog?: unknown[] } }).metadata?.pageCatalog || [])
            : [];
          const includedCount = Array.isArray((liveStatus?.run as { metadata?: { includedPageRoutes?: unknown[] } } | undefined)?.metadata?.includedPageRoutes)
            ? ((liveStatus?.run as { metadata?: { includedPageRoutes?: unknown[] } }).metadata?.includedPageRoutes || []).length
            : 0;
          const label = chip.id === 'lang' && languageCode
            ? `Lang ${languageCode}`
            : chip.id === 'pages'
              ? (includedCount ? `Sider ${includedCount}` : pageCatalog.length ? `Sider ${pageCatalog.length}` : chip.label)
              : chip.label;
          const title = starting
            ? 'Starter Website Creator…'
            : queueState === 'running' || live.running
              ? 'Kjører'
              : queueState === 'queued'
                ? 'I kø'
                : (resolved.reason || chip.label);
          return (
            <div key={chip.id} className="relative group">
              <button
                type="button"
                disabled={!clickable || starting}
                title={chip.id === 'draft' ? 'Åpne Website Creator' : title}
                onClick={() => void onProgressClick(chip.id)}
                className={`${chipClass(visualClass)} relative overflow-hidden`}
              >
                {active ? (
                  <span className="pointer-events-none absolute inset-x-0 bottom-0 h-1 bg-black/20">
                    <span
                      className={`absolute inset-y-0 left-0 bg-[#FF5B00] ${live.pct == null ? 'asoldi-chip-slide w-1/3' : ''}`}
                      style={live.pct == null ? undefined : { width: `${live.pct}%` }}
                    />
                  </span>
                ) : null}
                {active ? <Loader2 size={11} className="inline mr-1 animate-spin" /> : null}
                {label}
              </button>
              {chip.id === 'draft' ? (
                <div className="hidden group-hover:block absolute z-30 mt-1 min-w-[210px] rounded-lg border border-white/10 bg-[#1a1a1a] p-2 shadow-lg">
                  <p className="mb-1.5 text-[11px] text-gray-400">Draftfase</p>
                  <p className="flex items-center gap-2 text-[11px] text-white">
                    <span className={`h-2 w-2 rounded-full ${draft.templateLocked ? 'bg-green-500' : 'bg-red-500'}`} />
                    Mal låst
                  </p>
                  <p className="mt-1 flex items-center gap-2 text-[11px] text-white">
                    <span className={`h-2 w-2 rounded-full ${draft.clientDataReady ? 'bg-green-500' : 'bg-red-500'}`} />
                    Quick Fill og media
                  </p>
                </div>
              ) : null}
              {chipMenu === chip.id && resolved.type === 'ready' ? (
                <div className="absolute z-20 mt-1 min-w-[120px] rounded-lg border border-white/10 bg-[#1a1a1a] p-1 shadow-lg">
                  <button
                    type="button"
                    onClick={() => void openStepPreview(chip.target)}
                    className="block w-full text-left px-2 py-1 rounded text-[11px] text-white hover:bg-white/10"
                  >
                    Preview
                  </button>
                  <button
                    type="button"
                    onClick={() => void enqueueTarget(chip, 'rerun')}
                    className="block w-full text-left px-2 py-1 rounded text-[11px] text-white hover:bg-white/10"
                  >
                    Run
                  </button>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    );
  }

  const showCompact = compact && !peeked && !isFocus;
  const showFoldDueDate = Boolean(
    item.contractSigned
    && String(item.developerOwnerId || '').trim()
    && String(item.websiteDue?.dueAt || '').trim()
  );
  const dueLabel = String(item.websiteDue?.label || '').trim();
  const dueOverdue = showFoldDueDate && timeline.tone === 'overdue';

  const card = (
    <div
      onClick={isFocus ? undefined : onCardClick}
      className={`flex flex-col min-w-0 ${
        isFocus
          ? 'gap-3 border-0 bg-transparent p-0'
          : `rounded-2xl border bg-[#2a2a2a] cursor-pointer ${showCompact ? 'p-2.5 gap-1' : 'p-3 sm:p-4 gap-3'}`
      } ${
        selected ? `${isFocus ? '' : 'hover:bg-[#323232] '}${CARD_SELECTED}` : `${isFocus ? '' : 'border-white/10 hover:bg-[#323232]'}`
      }`}
    >
      <div className={isFocus ? 'min-w-0 rounded-xl border border-white/10 bg-black/20 p-3 space-y-3' : 'min-w-0'}>
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="checkbox"
            checked={selected}
            onChange={onToggleSelected}
            onClick={(event) => event.stopPropagation()}
            aria-label={`Select ${item.businessName || 'client'}`}
            className="h-4 w-4 shrink-0 accent-[#FF5B00] cursor-pointer"
          />
          <h3 className={`text-white font-semibold truncate min-w-0 flex-1 ${isFocus ? 'text-lg sm:text-xl' : 'text-sm sm:text-base'}`}>{item.businessName}</h3>
          {tierLabel ? (
            <span className="shrink-0 px-1.5 py-px rounded border border-white/15 text-[11px] text-gray-300" data-card-tier>
              {tierLabel}
            </span>
          ) : null}
          {!showCompact && isAdmin && item.developerOwnerId ? (
            <span className="shrink-0 px-2 py-0.5 rounded text-[11px] border border-white/10 text-gray-300">
              {developerOwnerDisplayName(item.developerOwnerId, developers)}
            </span>
          ) : null}
          {!showCompact && requestLabel ? (
            <span className="shrink-0 px-2 py-0.5 rounded text-[11px] border bg-amber-900/30 border-amber-700/30 text-amber-300">
              {requestLabel}
            </span>
          ) : null}
          {pager ? <div className="ml-auto shrink-0">{pager}</div> : null}
        </div>
        <p className="mt-1 text-[10px] font-semibold uppercase tracking-wide text-gray-400" data-card-category>
          {headline.category}
        </p>
        <p
          className={`text-xs ${headline.tone === 'error' ? 'text-red-300' : headline.tone === 'done' ? 'text-green-300' : 'text-gray-200'}`}
          data-card-next-action
        >
          {headline.action}
        </p>
        {showFoldDueDate && dueLabel ? (
          <p className={`text-left text-xs ${showCompact ? 'mt-1' : 'mt-1.5'} ${dueOverdue ? 'text-red-300' : 'text-gray-300'}`}>
            {dueLabel}
          </p>
        ) : null}
        {showCompact ? (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onPeek?.();
            }}
            className="mt-0.5 mx-auto p-0.5 rounded text-gray-400 hover:text-white block"
            title="Vis mer på dette kortet"
            aria-label="Vis mer på dette kortet"
          >
            <ChevronDown size={14} />
          </button>
        ) : null}

      {showCompact ? null : (
      <>
        {contact ? <p className="text-xs text-gray-400 truncate">{contact}</p> : null}
        {shortDescription ? (
          <p className="text-xs text-gray-400 line-clamp-2">{shortDescription}</p>
        ) : null}
        {timeline.label && !showFoldDueDate ? (
          <p className={`text-xs flex items-center gap-1.5 ${
            timeline.tone === 'overdue' ? 'text-red-300' : timeline.tone === 'live' ? 'text-sky-300' : 'text-gray-400'
          }`}
          >
            <CalendarClock size={12} />
            {timeline.label}
          </p>
        ) : null}
        {salesClientId ? (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              openBrief(documentButtons.primary);
            }}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 text-white text-xs hover:bg-white/15"
          >
            <FileText size={13} />
            {documentButtons.primaryLabel}
          </button>
        ) : null}
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-[11px] border ${
              domainView.present
                ? 'bg-green-900/40 border-green-600/40 text-green-300'
                : 'bg-black/20 border-white/10 text-gray-400'
            }`}
          >
            {domainView.present ? domainView.hostname : 'Ingen domene'}
            {domainView.present && domainView.statusLabel ? ` · ${domainView.statusLabel}` : ''}
          </span>
          <span
            className={`inline-flex items-center px-2 py-0.5 rounded text-[11px] border ${
              workshopHeld
                ? 'bg-green-900/40 border-green-600/40 text-green-300'
                : 'bg-red-900/30 border-red-700/40 text-red-300'
            }`}
          >
            {workshopHeld ? 'Workshop holdt' : 'Workshop ikke holdt'}
          </span>
          <DeveloperClientIdentityLine
            source={{
              industry: item.industry,
              clientBrief: item.clientBrief,
              kundekort: item.kundekort,
            }}
          />
        </div>
        {salesClientId ? (
          <div className="flex flex-wrap items-end gap-3" onClick={(event) => event.stopPropagation()}>
            <button
              type="button"
              onClick={() => openBrief(documentButtons.primary)}
              className="text-left"
            >
              <span className="block text-[11px] uppercase tracking-wide text-gray-500">Datapunkter</span>
              <span className="text-sm text-white tabular-nums">
                {dotSummary.total ? (
                  <>
                    <span className="text-green-300">{dotSummary.filled}</span>
                    /{dotSummary.total}
                  </>
                ) : '–'}
              </span>
            </button>
            <button
              type="button"
              onClick={() => openBrief(documentButtons.primary)}
              className="text-left"
            >
              <span className="block text-[11px] uppercase tracking-wide text-gray-500">Mediefiler</span>
              <span className="text-sm text-white tabular-nums">{libraryFiles.length}</span>
              {libraryMakerError ? (
                <span className="block text-[10px] text-amber-200 max-w-[220px]">{libraryMakerError}</span>
              ) : null}
            </button>
            <div className="flex items-center gap-1.5">
              {previewImages.map((file) => (
                <button
                  key={`${file.source}-${file.field || ''}-${file.fileName}`}
                  type="button"
                  onClick={() => openBrief(documentButtons.primary)}
                  className="h-10 w-10 rounded-md overflow-hidden border border-white/10"
                >
                  <DeveloperAuthImage
                    url={file.url}
                    authHeaders={developmentAuthHeaders()}
                    viaLocalMaker={Boolean(file.viaLocalMaker)}
                    alt={file.fileName}
                    className="h-full w-full object-cover"
                  />
                </button>
              ))}
              {hiddenImages > 0 ? (
                <button
                  type="button"
                  onClick={() => setLibraryOpen(true)}
                  className="text-xs text-gray-300 underline-offset-2 hover:underline"
                >
                  +{hiddenImages}
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
      </>
      )}
      </div>
      {showCompact ? null : (
      <>
      {showAssign && isAdmin ? (
        <div className="rounded-xl border border-[#FF5B00]/50 bg-[#FF5B00]/5 p-3 space-y-3" onClick={(event) => event.stopPropagation()}>
          <div className="text-[10px] font-semibold uppercase tracking-wide text-[#ff8a4d]">Tildel utvikler</div>
          <select
            aria-label="Utvikler"
            value={assignOwnerId}
            disabled={assignBusy}
            onChange={(event) => {
              const ownerId = event.target.value;
              setAssignOwnerId(ownerId);
              if (ownerId) onAssign?.(ownerId);
            }}
            className="w-full rounded-lg bg-[#161616] border border-white/10 text-white text-sm px-2.5 py-2 disabled:opacity-50"
          >
            <option value="">{assignBusy ? 'Tildeler…' : 'Velg utvikler…'}</option>
            {(developers || []).map((owner) => (
              <option key={owner.accountKey} value={owner.accountKey}>
                {owner.name || owner.username}
              </option>
            ))}
          </select>
        </div>
      ) : null}
      <div className={isFocus ? 'rounded-xl border border-white/10 bg-black/20 p-3 space-y-3' : 'min-w-0 space-y-3'}>

      {isDevelopmentList && (
        <div className="flex flex-wrap gap-1.5">
          {DEVELOPMENT_STEPS.map((step) => {
            const done = Boolean(item.development?.[step.key]);
            return (
              <button
                key={step.key}
                type="button"
                disabled={!canWork || busyKey === `${item.id}:${step.key}`}
                onClick={() => { if (canWork) onToggleStep(item, step.key); }}
                className={`px-2 py-1 rounded-md text-[11px] border transition-colors hover:border-[#FF5B00]/40 disabled:opacity-60 ${
                  done
                    ? 'bg-green-900/40 border-green-600/40 text-green-300'
                    : 'bg-black/20 border-white/10 text-gray-400'
                }`}
              >
                {done ? <CheckCircle2 size={11} className="inline mr-1" /> : null}
                {step.label}
              </button>
            );
          })}
        </div>
      )}

      {salesClientId ? (
        <>
          <DeveloperWorkshopSummary salesClientId={salesClientId} />
          <DeveloperProgressBlock view={progressView} />
          <DeveloperGoalTimeline
            goals={item.developerGoals}
            goalKeys={goalKeys}
            busyKey={goalBusy ? `goals:${item.id}:${goalBusy}` : null}
            itemId={item.id}
            onToggle={(key) => void toggleGoal(key)}
          />
          <div
            className="rounded-xl bg-black/20 border border-white/10 p-4 min-h-[112px] space-y-3"
            onClick={(event) => event.stopPropagation()}
          >
            <span className="text-[11px] uppercase tracking-wide text-gray-500">Make website</span>
            <p className="text-[11px] font-semibold text-gray-300" data-local-maker-label>Egendefinert utvikling (lokal Maker)</p>
            <p className="text-[11px] text-gray-400">Importer nytt eller velg eksisterende template</p>
            {!canWork && item.developerHandoff?.status === 'waiting-upload' && sameDeveloperOwner(item.developerHandoff.fromOwnerId, viewerAccountKey) && (
              <p className="text-[11px] text-amber-200">Website Creator på denne maskinen sender prosjektet til den nye utvikleren.</p>
            )}
            {!canWork && item.developerHandoff?.status === 'waiting-upload' && sameDeveloperOwner(item.developerOwnerId, viewerAccountKey) && (
              <p className="text-[11px] text-amber-200">Venter på at forrige datamaskin sender prosjektet.</p>
            )}
            {!canWork && item.developerHandoff?.status === 'ready' && sameDeveloperOwner(item.developerOwnerId, viewerAccountKey) && (
              <button
                type="button"
                disabled={assignBusy}
                onClick={() => onAcceptHandoff?.()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#FF5B00] text-white text-xs hover:bg-[#e55200] disabled:opacity-50"
              >
                {assignBusy ? <Loader2 size={13} className="animate-spin" /> : null}
                Ta imot prosjektet
              </button>
            )}
            {!canWork && item.developerOwnerId && !sameDeveloperOwner(item.developerOwnerId, viewerAccountKey) && item.developerHandoff?.status !== 'waiting-upload' && (
              <p className="text-[11px] text-gray-400">En annen utvikler jobber med denne kunden.</p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              {canWork && (
              <MakerRunTools
                salesClientId={salesClientId}
                client={{ id: salesClientId, makerRun: item.makerRun, websiteImport: item.websiteImport }}
                websiteMakerBaseUrl={websiteMakerBaseUrl}
                authHeaders={developmentAuthHeaders()}
                onReload={onReload}
                onClientUpdated={onClientUpdated}
                onError={onError}
                onNotice={onNotice}
                allowCreate
                allowLink={false}
                variant="create"
                businessName={item.businessName}
              />
              )}
              <button
                type="button"
                onClick={() => void openInMaker()}
                disabled={!canWork || !liveRunId || openingMaker}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs disabled:opacity-50 ${
                  liveRunId
                    ? 'bg-[#FF5B00] text-white hover:bg-[#e55200]'
                    : 'bg-white/10 text-white hover:bg-white/15'
                }`}
              >
                {openingMaker ? <Loader2 size={13} className="animate-spin" /> : <ExternalLink size={13} />}
                Open in maker
              </button>
              <button
                type="button"
                onClick={() => makerPreviewHref && window.open(makerPreviewHref, '_blank')}
                disabled={!canWork || !liveRunId || !makerPreviewHref}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 text-white text-xs hover:bg-white/15 disabled:opacity-50"
              >
                <ExternalLink size={13} />
                Maker preview
              </button>
              {item.publicPreviewUrl ? (
                <button
                  type="button"
                  onClick={() => window.open(item.publicPreviewUrl, '_blank')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 text-white text-xs hover:bg-white/15"
                >
                  <ExternalLink size={13} />
                  Live preview
                </button>
              ) : null}
              {(canWork || isAdmin) && (
                <button
                  type="button"
                  disabled={bundleBusy === 'download'}
                  onClick={() => void downloadBundle()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 text-white text-xs hover:bg-white/15 disabled:opacity-50"
                >
                  {bundleBusy === 'download' ? <Loader2 size={13} className="animate-spin" /> : null}
                  Last ned kundepakke
                </button>
              )}
              {canWork && (
                <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 text-white text-xs hover:bg-white/15 cursor-pointer">
                  {bundleBusy === 'import' ? <Loader2 size={13} className="animate-spin" /> : null}
                  Importer kundepakke
                  <input
                    type="file"
                    accept=".zip,application/zip"
                    className="hidden"
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      event.target.value = '';
                      if (file) void importBundle(file);
                    }}
                  />
                </label>
              )}
            </div>
            {renderProgressChips()}
            {isDevelopmentList && (
              <>
                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    value={domainDraft}
                    onChange={(event) => setDomainDraft(event.target.value)}
                    placeholder="nettsted.no"
                    className="flex-1 px-3 py-2 rounded-lg bg-[#1a1a1a] border border-white/10 text-white text-sm"
                  />
                  <button
                    type="button"
                    onClick={() => void saveDomain()}
                    disabled={!canWork || !liveRunId || savingDomain}
                    className="px-3 py-2 rounded-lg bg-white/10 text-white text-xs hover:bg-white/15 disabled:opacity-50"
                  >
                    {savingDomain ? <Loader2 size={13} className="inline animate-spin" /> : null}
                    Lagre domene
                  </button>
                </div>
                <p className="text-[11px] text-gray-500">Steg 5 SEO er av til et domene er lagret på runet.</p>
              </>
            )}
          </div>
          {threadPlacement.showButton ? (
            <div className="flex flex-wrap items-center gap-2" onClick={(event) => event.stopPropagation()}>
              <button
                type="button"
                onClick={() => {
                  if (threadPlacement.buttonAction === 'scroll') notesFeedRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
                  else setThreadOpen((value) => !value);
                }}
                aria-expanded={threadPlacement.buttonAction === 'toggle' ? threadOpen : undefined}
                data-open-thread
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 text-white text-xs hover:bg-white/15"
              >
                <MessageSquare size={13} />
                Meldinger
                <span
                  data-thread-unread={unreadRequests > 0 ? unreadRequests : undefined}
                  className={`px-1.5 rounded-full text-[10px] tabular-nums ${unreadRequests > 0 ? 'bg-[#FF5B00] text-white' : 'bg-black/30 text-gray-400'}`}
                >
                  {unreadRequests > 0 ? `${unreadRequests} uleste` : '0'}
                </span>
              </button>
            </div>
          ) : null}
          {threadPlacement.mountInCard ? (
            <div onClick={(event) => event.stopPropagation()}>
              <DeveloperRequestThread
                salesClientId={salesClientId}
                makerRunId={liveRunId}
                websiteMakerBaseUrl={websiteMakerBaseUrl}
                authHeaders={developmentAuthHeaders()}
                extraMessages={iterationMessages}
              />
            </div>
          ) : null}
        </>
      ) : (
        <p className="text-xs text-gray-500">No sales client linked — maker tools need a sales client.</p>
      )}
      </div>
      {salesClientId ? (
        <details className="rounded-xl border border-white/10 bg-black/20 p-3 text-sm text-gray-200" onClick={(event) => event.stopPropagation()}>
          <summary className="cursor-pointer text-[10px] font-semibold uppercase tracking-wide text-gray-400">Details & tools</summary>
          <div className="mt-3">
            <button
              type="button"
              onClick={() => openBrief(documentButtons.secondary)}
              className="mb-3 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 text-white text-xs hover:bg-white/15"
            >
              <FileText size={13} />
              {documentButtons.secondaryLabel}
            </button>
            <MakerRunTools
              salesClientId={salesClientId}
              client={{ id: salesClientId, makerRun: item.makerRun, websiteImport: item.websiteImport }}
              websiteMakerBaseUrl={websiteMakerBaseUrl}
              authHeaders={developmentAuthHeaders()}
              onReload={onReload}
              onClientUpdated={onClientUpdated}
              onError={onError}
              onNotice={onNotice}
              allowCreate={canWork && Boolean(liveRunId)}
              allowLink={canWork}
              variant="tools"
              businessName={item.businessName}
              canContinueProduction={isAdmin}
            />
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                disabled={!canWork || !liveRunId || !customEditUrl}
                onClick={() => customEditUrl && window.open(customEditUrl, '_blank')}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 text-white text-xs hover:bg-white/15 disabled:opacity-50"
              >
                <Pencil size={13} />
                Custom edit
              </button>
              {customPreviewUrl ? (
                <button
                  type="button"
                  onClick={() => window.open(customPreviewUrl, '_blank')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 text-white text-xs hover:bg-white/15"
                >
                  <ExternalLink size={13} />
                  Custom site
                </button>
              ) : null}
            </div>
          </div>
        </details>
      ) : null}
      {compact && peeked ? (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onPeek?.();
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
      <DeveloperClientBrief
        open={briefOpen}
        onClose={() => setBriefOpen(false)}
        mode={briefMode}
        summary={summary}
        previewDocument={item.previewDocument || null}
        projectDocument={item.workshop?.projectDocument || null}
        onToggleTodo={(todoId, done) => void patchTodo(todoId, done)}
        files={libraryFiles}
        authHeaders={developmentAuthHeaders()}
        dots={dots}
        makerError={libraryMakerError}
        onOpenLibrary={() => setLibraryOpen(true)}
        itemId={item.id}
        latestRecordingUrl={item.latestRecordingUrl || ''}
        onSaveKundekort={async (draft: KundekortDraft) => {
          const response = await fetch(`${API}/admin/development/${encodeURIComponent(item.id)}/kundekort`, {
            method: 'PATCH',
            headers: { ...developmentAuthHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify({
              ...draft,
              details: {
                instagramUrl: draft.instagramUrl,
                facebookUrl: draft.facebookUrl,
                proffUrl: draft.proffUrl,
                googleBusinessProfile: draft.googleBusinessProfile,
                otherLinks: draft.otherLinks,
                extraFacts: draft.extraFacts,
              },
              clientBrief: {
                full: draft.brief,
                short: draft.brief.split('\n').map((line) => line.trim()).find(Boolean)?.slice(0, 400) || '',
              },
            }),
          });
          const data = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(data.message || 'Kunne ikke lagre kundedata.');
          if (data.client && onClientUpdated) onClientUpdated(data.client as Record<string, unknown>);
        }}
        kundekortSource={{
          ...item,
          clientBrief: item.clientBrief,
          kundekort: item.kundekort,
          notes: item.notes,
          industry: item.industry,
        }}
      />
      <DeveloperMediaLibrary
        open={libraryOpen}
        onClose={() => setLibraryOpen(false)}
        files={libraryFiles}
        authHeaders={developmentAuthHeaders()}
        deletingKey={deletingMedia}
        copyingKey={copyingMedia}
        downloadingKey={downloadingMedia}
        uploading={uploadingMedia}
        canUpload={canWork && Boolean(liveRunId)}
        makerError={libraryMakerError}
        uploadField={uploadField}
        onUploadFieldChange={setUploadField}
        onUpload={(fileList) => void uploadMakerMedia(fileList)}
        onDelete={(file) => void deleteMedia(file)}
        onDownload={(file) => void downloadMedia(file)}
        onCopy={(file) => void copyMedia(file)}
      />
      {langOpen && liveRunId ? (
        <DeveloperLanguageLockPopup
          runId={liveRunId}
          websiteMakerBaseUrl={websiteMakerBaseUrl}
          businessName={item.businessName}
          authHeaders={developmentAuthHeaders()}
          onClose={() => setLangOpen(false)}
          onChanged={() => {
            window.dispatchEvent(new CustomEvent('asoldi-maker-language', { detail: { runId: liveRunId } }));
          }}
        />
      ) : null}
      {pagesOpen && liveRunId ? (
        <DeveloperPagesPopup
          runId={liveRunId}
          businessName={item.businessName}
          pages={Array.isArray((liveStatus?.run as { metadata?: { pageCatalog?: unknown[] } } | undefined)?.metadata?.pageCatalog)
            ? ((liveStatus?.run as { metadata?: { pageCatalog?: Array<{ routePath?: string; sourceRoutePath?: string; pageTitle?: string; pageType?: string }> } }).metadata?.pageCatalog || [])
            : []}
          includedPageRoutes={Array.isArray((liveStatus?.run as { metadata?: { includedPageRoutes?: string[] | null } } | undefined)?.metadata?.includedPageRoutes)
            ? (liveStatus?.run as { metadata?: { includedPageRoutes?: string[] | null } }).metadata?.includedPageRoutes || null
            : null}
          onClose={() => setPagesOpen(false)}
        />
      ) : null}
    </div>
  );

  if (!isFocus) return card;
  return (
    <div className="grid gap-3 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
      {card}
      <div className="min-w-0 space-y-3">
        {salesClientId ? <DeveloperSeoPanel salesClientId={salesClientId} authHeaders={developmentAuthHeaders()} canEdit={canWork || isAdmin} /> : null}
        {salesClientId ? (
          <div ref={notesFeedRef} data-notes-feed>
            <ClientNotesFeed
              salesClientId={salesClientId}
              authHeaders={developmentAuthHeaders()}
              messages={feedMessages}
              unread={unreadRequests}
              makerRunId={liveRunId}
              websiteMakerBaseUrl={websiteMakerBaseUrl}
              allowCommit
            />
          </div>
        ) : (
          <p className="text-xs text-gray-500">Ingen salgskunde koblet — forespørsler trenger en salgskunde.</p>
        )}
      </div>
    </div>
  );
}
