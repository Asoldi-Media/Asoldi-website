import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Loader2, Mail, Paperclip, Phone, UserRound } from 'lucide-react';
import { MeetingScriptAside, type ScriptLine } from '../../../components/MeetingScriptAside';
import { API, authHeaders, salesAuthHeaders, type SalesClient } from '../shared';
import { RequestThreadPanel } from '../../developer/DeveloperRequestThread';
import { hasMessageThread, hasUnread, lastThreadMessages, unreadCountLabel } from '../../../../lib/admin-comms.js';
import { useClientThread } from './useClientThread';
import { formatActionFormatLabel, SALES_ACTION_TIMEZONE } from '../../../../lib/sales-next-actions.js';
import { getWorkshopAction, workshopInvitesClient } from '../../../../lib/workshop-action-shared.js';
import { getAdminNextAction } from '../../../../lib/workshop-booking.js';
import { workshopGoalHeld } from '../../../../lib/workshop-goal-timeline.js';
import { WorkshopIterationLog } from './WorkshopIterationLog';
import { WorkshopMaterials } from './WorkshopMaterials';
import { WorkshopGuideLineReview } from './WorkshopGuideLineReview';
import {
  guideCountsText,
  guideNeeded,
  refreshesAfterNote,
  toSections,
  toStaffBox,
  useWorkshopGuide,
  type WorkshopGuide,
} from './useWorkshopGuide';

export type WorkshopStep = 1 | 2 | 3;
type NoteKind = 'workshop' | 'iteration';

type Props = {
  client: SalesClient;
  step: WorkshopStep;
  onStep: (step: WorkshopStep) => void;
  onClose: () => void;
  onClient: (client: SalesClient) => void;
  /** Opens the mail desk for this client with the given template. */
  onDeskEmail?: (template: string) => void;
  /** Unread messages for this client, from the request list the page already has. */
  unread?: number;
  /** The messages were asked for: the server marks them read, so the count can clear. */
  onThreadOpened?: (clientId: string) => void;
  /** The messages were read: the request list can be refreshed. */
  onThreadLoaded?: (clientId: string) => void;
};

const STEPS: { step: WorkshopStep; label: string }[] = [
  { step: 1, label: 'Kundekort' },
  { step: 2, label: 'Workshopnotater' },
  { step: 3, label: 'Etter workshop' },
];

const CARD = 'rounded-2xl border border-white/10 bg-[#2a2a2a] p-3 sm:p-4';
const CHIP = 'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 text-white text-xs hover:bg-white/15 disabled:opacity-50';

function formatWhen(value = '') {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('nb-NO', { timeZone: SALES_ACTION_TIMEZONE });
}

function StepBar({
  step,
  onStep,
  done,
}: {
  step: WorkshopStep;
  onStep: (step: WorkshopStep) => void;
  done: Partial<Record<WorkshopStep, boolean>>;
}) {
  return (
    <>
      <div className="flex sm:hidden items-center gap-1.5">
        {STEPS.map((item) => (
          <button
            key={item.step}
            type="button"
            onClick={() => onStep(item.step)}
            aria-label={item.label}
            aria-current={item.step === step ? 'step' : undefined}
            className="flex-1 py-2"
          >
            <span
              className={`block h-1 rounded-full ${
                item.step === step ? 'bg-[#FF5B00]' : done[item.step] ? 'bg-emerald-400' : 'bg-[#E6E9EF]'
              }`}
            />
          </button>
        ))}
      </div>
      <div className="hidden sm:grid grid-cols-3 gap-2">
        {STEPS.map((item) => {
          const label = (
            <span className="inline-flex items-center justify-center gap-1">
              {done[item.step] ? <Check size={14} aria-label="Ferdig" /> : null}
              {item.step} · {item.label}
            </span>
          );
          return item.step === step ? (
            <span key={item.step} aria-current="step" className="rounded-xl bg-[#FF5B00] text-white px-3 py-3 text-sm font-semibold text-center leading-tight">
              {label}
            </span>
          ) : (
            <button
              key={item.step}
              type="button"
              onClick={() => onStep(item.step)}
              className={`rounded-xl border-2 bg-white px-3 py-3 text-sm font-semibold text-center hover:border-[#FF5B00] hover:text-[#FF5B00] leading-tight ${
                done[item.step] ? 'border-emerald-300 text-emerald-700' : 'border-[#E6E9EF] text-[#111827]'
              }`}
            >
              {label}
            </button>
          );
        })}
      </div>
    </>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-[10px] font-semibold uppercase tracking-wide text-gray-400">{label}</dt>
      <dd className="mt-0.5 text-sm text-gray-100 break-words">{children}</dd>
    </div>
  );
}

function ClientSummaryStep({ client }: { client: SalesClient }) {
  const nextAction = getAdminNextAction(client);
  const phone = String(client.contactPhone || '').replace(/[^\d+]/g, '');
  const signedAt = String(client.contractSignedAt || '').trim();
  const formatLabel = nextAction ? formatActionFormatLabel(nextAction.format) : '';
  return (
    <div className="mx-auto w-full max-w-3xl space-y-3">
      <section className={CARD}>
        <h2 className="text-lg font-semibold text-white break-words">{client.businessName || 'Uten navn'}</h2>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-300">
          {client.contactPerson ? (
            <span className="inline-flex items-center gap-1"><UserRound size={12} />{client.contactPerson}</span>
          ) : null}
          {client.contactPhone ? (
            <a href={`tel:${phone}`} className="inline-flex items-center gap-1 hover:text-white"><Phone size={12} />{client.contactPhone}</a>
          ) : null}
          {client.contactEmail ? (
            <a href={`mailto:${client.contactEmail}`} className="inline-flex items-center gap-1 hover:text-white min-w-0 truncate">
              <Mail size={12} />{client.contactEmail}
            </a>
          ) : null}
        </div>
        <div className="mt-3 text-sm text-gray-100">
          <span className="text-[10px] font-semibold uppercase tracking-wide text-gray-400">Neste handling </span>
          {nextAction?.name ? (
            <span>
              {nextAction.name}
              {formatLabel ? ` · ${formatLabel}` : ''}
              {nextAction.dueAt ? ` · ${formatWhen(nextAction.dueAt)}` : ''}
            </span>
          ) : (
            <span className="text-red-400">sett neste handling</span>
          )}
        </div>
      </section>
      <section className={CARD}>
        <h3 className="mb-2 text-[10px] font-semibold uppercase tracking-wide text-gray-400">Kontaktfakta</h3>
        <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Fact label="Kontaktperson">{client.contactPerson || '—'}</Fact>
          <Fact label="Telefon">{client.contactPhone || '—'}</Fact>
          <Fact label="E-post">{client.contactEmail || '—'}</Fact>
          <Fact label="Nettside-e-post">{client.websiteEmail || '—'}</Fact>
          <Fact label="Domene">{client.websiteDomain || '—'}</Fact>
          <Fact label="Bransje">{client.industry || '—'}</Fact>
          <Fact label="Sted">{client.meetingPlace || '—'}</Fact>
          <Fact label="Organisasjonsnummer">{client.orgNumber || '—'}</Fact>
          <Fact label="Adresse">{client.businessAddress || '—'}</Fact>
          <Fact label="Kontrakt signert">{signedAt ? formatWhen(signedAt) : 'Ikke signert'}</Fact>
        </dl>
        {client.notes ? (
          <div className="mt-3 rounded-lg border border-white/10 bg-black/20 p-2 text-xs text-gray-300 whitespace-pre-wrap break-words">
            {client.notes}
          </div>
        ) : null}
      </section>
    </div>
  );
}

function NoteBox({
  kind,
  client,
  text,
  files,
  onText,
  onFiles,
}: {
  kind: NoteKind;
  client: SalesClient;
  text: string;
  files: File[];
  onText: (value: string) => void;
  onFiles: (files: File[]) => void;
}) {
  const saved = kind === 'workshop'
    ? (Array.isArray(client.workshop?.notes) ? client.workshop.notes : [])
    : [];
  return (
    <section className={CARD} data-note-box={kind}>
      <h3 className="text-sm font-semibold text-white">
        {kind === 'workshop' ? 'Notat fra workshop' : 'Notat etter workshop'}
      </h3>
      <textarea
        value={text}
        onChange={(event) => onText(event.target.value)}
        rows={4}
        aria-label={kind === 'workshop' ? 'Workshop-notat' : 'Iterasjonsnotat'}
        placeholder={kind === 'workshop' ? 'Workshop-notat. Dette overskriver ikke forrige notat.' : 'Iterasjonsnotat. Sendes ikke som møte.'}
        className="mt-2 w-full rounded-lg bg-[#161616] border border-white/10 text-white text-sm px-2.5 py-2"
      />
      <label className="mt-2 inline-flex items-center gap-1.5 text-[11px] text-gray-300">
        <Paperclip size={12} />
        <input
          type="file"
          multiple
          onChange={(event) => onFiles(Array.from(event.target.files || []))}
          className="text-[11px] text-gray-400 max-w-full"
        />
        {files.length ? <span>{files.length} fil{files.length === 1 ? '' : 'er'}</span> : null}
      </label>
      {saved.length ? (
        <div className="mt-3 max-h-40 overflow-y-auto space-y-1">
          {saved.map((note) => (
            <div key={note.id} className="rounded-md border border-white/10 bg-black/20 px-2 py-1 text-[11px] text-gray-300">
              <div className="whitespace-pre-wrap break-words">{note.text || '(fil)'}</div>
              <div className="text-[10px] text-gray-500">{formatWhen(note.at)}</div>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}

function WorkshopNotesStep({
  client,
  text,
  files,
  onText,
  onFiles,
  guide,
  loading,
  error,
  refreshKey,
  onReviewed,
}: {
  client: SalesClient;
  text: string;
  files: File[];
  onText: (value: string) => void;
  onFiles: (files: File[]) => void;
  guide: WorkshopGuide | null;
  loading: boolean;
  error: string;
  refreshKey: number;
  onReviewed: () => void | Promise<void>;
}) {
  return (
    <div className="grid gap-3 lg:h-full lg:grid-cols-[minmax(0,1fr)_minmax(0,28rem)]">
      <div className="min-w-0 space-y-3 lg:overflow-y-auto lg:pr-1">
        <WorkshopMaterials clientId={client.id} refreshKey={refreshKey} />
        <NoteBox kind="workshop" client={client} text={text} files={files} onText={onText} onFiles={onFiles} />
      </div>
      <div className="min-w-0 flex flex-col overflow-hidden rounded-2xl bg-[#F8F9FB] lg:h-full" data-guide-aside>
        {error ? (
          <p className="m-3 rounded-lg border border-red-300 bg-red-50 px-2.5 py-1.5 text-[11px] text-red-700">{error}</p>
        ) : null}
        {guide ? (
          <MeetingScriptAside
            title="Spørsmål til workshop"
            header={guideCountsText(guide.counts)}
            sections={toSections(guide)}
            staffBox={toStaffBox(guide)}
            lineFooter={(line: ScriptLine) => (
              <WorkshopGuideLineReview clientId={client.id} line={line} onSaved={onReviewed} />
            )}
          />
        ) : (
          <div className="flex items-center gap-2 p-4 text-sm text-[#6B7280]">
            {loading ? <Loader2 size={14} className="animate-spin" /> : null}
            Henter spørsmål…
          </div>
        )}
      </div>
    </div>
  );
}

function formatMessageWhen(value = '') {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('nb-NO', {
    timeZone: SALES_ACTION_TIMEZONE,
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/**
 * The last three messages between developer and sales, read-only, for the iteration
 * meeting. Reading a thread as admin marks it read, so nothing is read until the person
 * asks. SSU clients have no thread.
 */
function MeetingMessages({
  client,
  unread,
  onThreadOpened,
  onThreadLoaded,
}: {
  client: SalesClient;
  unread: number;
  onThreadOpened?: (clientId: string) => void;
  onThreadLoaded?: (clientId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [asked, setAsked] = useState(false);
  const available = hasMessageThread(client);
  const { messages, loading, error } = useClientThread(
    client.id,
    available && asked && !open,
    () => onThreadLoaded?.(client.id),
  );
  if (!available) return null;
  const recent = lastThreadMessages(messages);

  function ask() {
    onThreadOpened?.(client.id);
    setAsked(true);
  }
  function togglePanel() {
    if (!open) onThreadOpened?.(client.id);
    setOpen((value) => !value);
  }

  return (
    <section className={CARD} data-step-messages>
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-white">Meldinger</h3>
        <button
          type="button"
          onClick={togglePanel}
          aria-expanded={open}
          data-open-messages-link
          className="text-xs text-[#FF5B00] hover:underline"
        >
          {open ? 'Skjul meldinger' : 'Åpne meldinger'}
        </button>
      </div>
      {open ? (
        <div className="mt-2">
          <RequestThreadPanel
            salesClientId={client.id}
            makerRunId={String(client.makerRun?.runId || '')}
            authHeaders={authHeaders()}
            allowCommit={false}
            heading=""
            onLoaded={() => onThreadLoaded?.(client.id)}
          />
        </div>
      ) : !asked ? (
        <div className="mt-2">
          <button
            type="button"
            onClick={ask}
            data-show-latest-messages
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 text-white text-xs hover:bg-white/15"
          >
            Vis siste meldinger
            {hasUnread(unread) ? (
              <span className="px-1.5 rounded-full text-[10px] tabular-nums bg-[#FF5B00] text-white" data-thread-unread={unread}>
                {unreadCountLabel(unread)}
              </span>
            ) : null}
          </button>
        </div>
      ) : (
        <div className="mt-2 space-y-1.5">
          {loading && recent.length === 0 ? (
            <p className="flex items-center gap-2 text-[11px] text-gray-400">
              <Loader2 size={12} className="animate-spin" />
              Henter meldinger…
            </p>
          ) : null}
          {error && recent.length === 0 ? <p className="text-[11px] text-red-300" role="alert">{error}</p> : null}
          {!loading && !error && recent.length === 0 ? (
            <p className="text-[11px] text-gray-500">Ingen meldinger ennå.</p>
          ) : null}
          {recent.map((message) => (
            <div key={message.id} className="rounded-md border border-white/10 bg-black/20 px-2 py-1.5" data-step-message>
              <div className="flex items-center justify-between gap-2 text-[11px] text-gray-400">
                <span className="min-w-0 truncate text-gray-200">
                  {message.sender}
                  {message.role ? <span className="text-gray-500"> · {message.role}</span> : null}
                </span>
                <span className="shrink-0">{formatMessageWhen(message.at)}</span>
              </div>
              {message.text ? (
                <p className="mt-0.5 text-xs text-gray-200 whitespace-pre-wrap break-words">{message.text}</p>
              ) : null}
              {message.fileCount ? (
                <p className="mt-0.5 text-[11px] text-gray-500">
                  {message.fileCount} vedlegg
                </p>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function AfterWorkshopStep({
  client,
  onClient,
  onDeskEmail,
  unread,
  onThreadOpened,
  onThreadLoaded,
  text,
  files,
  onText,
  onFiles,
}: {
  client: SalesClient;
  onClient: (client: SalesClient) => void;
  onDeskEmail?: (template: string) => void;
  unread: number;
  onThreadOpened?: (clientId: string) => void;
  onThreadLoaded?: (clientId: string) => void;
  text: string;
  files: File[];
  onText: (value: string) => void;
  onFiles: (files: File[]) => void;
}) {
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const action = getWorkshopAction(client);
  const held = workshopGoalHeld(client);
  const summary = client.workshop?.summary;
  const iteration = client.workshop?.iterationMeeting;
  const showWorkshopMail = workshopInvitesClient(action);
  const showIterationMail = held && iteration?.format === 'mote' && Boolean(iteration?.dueAt);

  async function post(key: string, path: string, body: Record<string, unknown>, fallback: string) {
    setBusy(key);
    setError('');
    try {
      const response = await fetch(`${API}/admin/sales/${encodeURIComponent(client.id)}${path}`, {
        method: 'POST',
        headers: { ...salesAuthHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await response.json().catch(() => ({} as { message?: string; client?: SalesClient }));
      if (!response.ok) throw new Error(String((data as { message?: string }).message || fallback));
      if ((data as { client?: SalesClient }).client) onClient((data as { client: SalesClient }).client);
    } catch (err) {
      setError(err instanceof Error ? err.message : fallback);
    } finally {
      setBusy('');
    }
  }

  function makeSummary() {
    const ok = window.confirm(
      summary
        ? 'Lage et nytt utviklersammendrag? Forrige tekst beholdes i historikken.'
        : 'Lage utviklersammendrag nå? Dette er det eneste tidspunktet sammendraget genereres.',
    );
    if (!ok) return;
    void post('summary', '/workshop/summary', { confirm: true }, 'Kunne ikke lage sammendraget.');
  }

  return (
    <div className="mx-auto w-full max-w-3xl space-y-3">
      <section className={CARD}>
        <h3 className="text-sm font-semibold text-white">Iterasjon</h3>
        <div className="mt-2">
          <WorkshopIterationLog client={client} canMarkDone onClient={onClient} />
        </div>
      </section>
      <MeetingMessages client={client} unread={unread} onThreadOpened={onThreadOpened} onThreadLoaded={onThreadLoaded} />
      <NoteBox kind="iteration" client={client} text={text} files={files} onText={onText} onFiles={onFiles} />
      <section className={CARD}>
        <h3 className="text-sm font-semibold text-white">Sammendrag og handlinger</h3>
        {held && summary ? (
          <div className="mt-2 rounded-lg border border-white/10 bg-black/20 p-2 space-y-1.5 text-[11px] text-gray-300">
            <div className="text-gray-400">Utviklersammendrag</div>
            <div><span className="text-gray-500">Intro. </span>{summary.intro}</div>
            <div><span className="text-gray-500">Voice. </span>{summary.voice}</div>
            <div><span className="text-gray-500">What they want. </span>{summary.whatTheyWant}</div>
            <div><span className="text-gray-500">Functionality. </span>{summary.functionality}</div>
          </div>
        ) : null}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button type="button" disabled={busy === 'summary'} onClick={makeSummary} className={CHIP}>
            {busy === 'summary' ? <Loader2 size={13} className="animate-spin" /> : null}
            {summary ? 'Lag nytt utviklersammendrag' : 'Lag utviklersammendrag'}
          </button>
          <button
            type="button"
            disabled={busy === 'invoice'}
            onClick={() => void post('invoice', '/workshop/invoice-request', {}, 'Kunne ikke sende fakturaforespørsel.')}
            className={CHIP}
          >
            {busy === 'invoice' ? <Loader2 size={13} className="animate-spin" /> : null}
            Send faktura
          </button>
          {showWorkshopMail && onDeskEmail ? (
            <button type="button" onClick={() => onDeskEmail('workshop')} className={CHIP}>
              <Mail size={13} />
              Workshop-e-post
            </button>
          ) : null}
          {showIterationMail && onDeskEmail ? (
            <button type="button" onClick={() => onDeskEmail('iteration')} className={CHIP}>
              <Mail size={13} />
              Iterasjonsmøte-e-post
            </button>
          ) : null}
        </div>
        {error ? <p className="mt-2 text-[11px] text-red-300" role="alert">{error}</p> : null}
      </section>
    </div>
  );
}

/** Full-screen steps for one admin client: Kundekort, Workshopnotater, Etter workshop. */
export function WorkshopStepsPage({
  client,
  step,
  onStep,
  onClose,
  onClient,
  onDeskEmail,
  unread = 0,
  onThreadOpened,
  onThreadLoaded,
}: Props) {
  const [drafts, setDrafts] = useState<Record<NoteKind, string>>({ workshop: '', iteration: '' });
  const [files, setFiles] = useState<Record<NoteKind, File[]>>({ workshop: [], iteration: [] });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const closeRef = useRef<() => void>(() => {});
  const { guide, loading: guideLoading, error: guideError, load: loadGuide } = useWorkshopGuide(client.id, guideNeeded(step));
  const [refreshKey, setRefreshKey] = useState(0);
  // The needs list and the guide both depend on what was just saved, so both are read again.
  const refreshGuide = useCallback(async () => {
    setRefreshKey((value) => value + 1);
    await loadGuide();
  }, [loadGuide]);

  const kind: NoteKind | null = step === 2 ? 'workshop' : step === 3 ? 'iteration' : null;
  const dirty = (key: NoteKind) => Boolean(drafts[key].trim() || files[key].length);
  const anyDirty = dirty('workshop') || dirty('iteration');
  const currentDirty = kind ? dirty(kind) : false;

  async function save() {
    if (!kind || !dirty(kind)) return;
    setSaving(true);
    setError('');
    try {
      const form = new FormData();
      form.append('kind', kind);
      form.append('text', drafts[kind]);
      files[kind].forEach((file) => form.append('files', file));
      const response = await fetch(`${API}/admin/sales/${encodeURIComponent(client.id)}/workshop/notes`, {
        method: 'POST',
        headers: salesAuthHeaders(),
        body: form,
      });
      const data = await response.json().catch(() => ({} as { message?: string; client?: SalesClient }));
      if (!response.ok) throw new Error(String((data as { message?: string }).message || 'Kunne ikke lagre notatet.'));
      if ((data as { client?: SalesClient }).client) onClient((data as { client: SalesClient }).client);
      setDrafts((prev) => ({ ...prev, [kind]: '' }));
      setFiles((prev) => ({ ...prev, [kind]: [] }));
      if (refreshesAfterNote(step)) void refreshGuide();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Kunne ikke lagre notatet.');
    } finally {
      setSaving(false);
    }
  }

  function requestClose() {
    if (anyDirty && !window.confirm('Du har et notat som ikke er lagret. Lukke likevel?')) return;
    onClose();
  }
  closeRef.current = requestClose;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeRef.current();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const done: Partial<Record<WorkshopStep, boolean>> = {
    1: Boolean(client.contactPerson && (client.contactEmail || client.contactPhone)),
    2: workshopGoalHeld(client),
    3: Boolean(client.workshop?.summary),
  };
  const next = STEPS.find((item) => item.step === step + 1);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Steg"
      data-workshop-steps-page
      className="fixed inset-0 z-[100] flex flex-col bg-[#1a1a1a]"
    >
      <div className="shrink-0 border-b border-[#E6E9EF] bg-white text-[#111827]">
        <div className="px-3 sm:px-5 pt-2 sm:pt-3 flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="font-semibold truncate text-sm sm:text-base">{client.businessName || 'Kunde'}</div>
            <div className="hidden sm:block text-xs text-[#6B7280]">Kundekort, workshopnotater og etter workshop</div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={saving || !currentDirty}
              onClick={() => void save()}
              className={`px-3 py-2 rounded-lg text-sm font-medium ${
                currentDirty ? 'bg-[#FF5B00] text-white' : 'bg-[#F3F4F6] text-[#9CA3AF] cursor-default'
              }`}
            >
              {saving ? 'Lagrer…' : 'Lagre'}
            </button>
            <button type="button" onClick={requestClose} className="px-3 py-2 rounded-lg bg-[#F3F4F6] text-sm text-[#111827]">
              Lukk
            </button>
          </div>
        </div>
        {error ? <p className="px-3 sm:px-5 pt-2 text-xs text-red-600" role="alert">{error}</p> : null}
        <div className="px-3 sm:px-5 py-0 sm:py-3">
          <StepBar step={step} onStep={onStep} done={done} />
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto p-3 sm:p-5 lg:overflow-hidden">
        {step === 1 ? (
          <div className="lg:h-full lg:overflow-y-auto"><ClientSummaryStep client={client} /></div>
        ) : null}
        {step === 2 ? (
          <WorkshopNotesStep
            client={client}
            text={drafts.workshop}
            files={files.workshop}
            onText={(value) => setDrafts((prev) => ({ ...prev, workshop: value }))}
            onFiles={(next) => setFiles((prev) => ({ ...prev, workshop: next }))}
            guide={guide}
            loading={guideLoading}
            error={guideError}
            refreshKey={refreshKey}
            onReviewed={refreshGuide}
          />
        ) : null}
        {step === 3 ? (
          <div className="lg:h-full lg:overflow-y-auto">
            <AfterWorkshopStep
              client={client}
              onClient={onClient}
              onDeskEmail={onDeskEmail}
              unread={unread}
              onThreadOpened={onThreadOpened}
              onThreadLoaded={onThreadLoaded}
              text={drafts.iteration}
              files={files.iteration}
              onText={(value) => setDrafts((prev) => ({ ...prev, iteration: value }))}
              onFiles={(next) => setFiles((prev) => ({ ...prev, iteration: next }))}
            />
          </div>
        ) : null}
      </div>

      <div className="shrink-0 border-t border-[#E6E9EF] bg-white px-3 sm:px-5 py-2.5 flex items-center justify-between gap-2">
        <button type="button" onClick={requestClose} className="px-3 py-2 rounded-lg bg-[#F3F4F6] text-sm text-[#111827]">
          Lukk
        </button>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={step === 1}
            onClick={() => onStep((step - 1) as WorkshopStep)}
            className="px-3 py-2 rounded-lg bg-[#F3F4F6] text-sm text-[#111827] disabled:opacity-40"
          >
            Forrige
          </button>
          <button
            type="button"
            disabled={step === 3}
            onClick={() => onStep((step + 1) as WorkshopStep)}
            className="px-3 py-2 rounded-lg bg-[#FF5B00] text-sm font-medium text-white disabled:opacity-40"
          >
            Neste{next ? <span className="hidden sm:inline"> · {next.label}</span> : null}
          </button>
        </div>
      </div>
    </div>
  );
}

export default WorkshopStepsPage;
