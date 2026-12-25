import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, ChevronDown, ChevronRight, Undo2 } from 'lucide-react';
import type { SalesClient } from '../shared';
import { FocusCard, ModeChip, since, when } from './SalesFocusBoard';
import type { FocusEntry, SalesFocusBoardProps } from './SalesFocusBoard';
import { salesFocusCategoriesFor, salesFocusEntries } from '../../../../lib/sales-playbook.js';
import { pickNextUp } from '../../../../lib/sales-next-up.js';
import { addTick, dropTick, itemKey, resolvePin, tickedCall, upNextRows as rowsBelow } from '../../../../lib/sales-next-up-view.js';

type NextItem = {
  clientId: string;
  clientName: string;
  categoryId: string;
  categoryLabel: string;
  actionKey: string;
  actionLabel: string;
  dueAt: string;
  overdueMs: number;
  state: string;
};

type Picked = {
  next: NextItem | null;
  upNext: NextItem[];
  pastDue: NextItem[];
  counts: Record<string, number>;
  toAssign: NextItem[];
  entriesByClient: Record<string, NextItem[]>;
};

type Held = { item: NextItem; note: string };
type Resolved = { pinnedKey: string; shown: NextItem | null; held: Held | null; notice: string };

export type SalesNextUpProps = Omit<SalesFocusBoardProps, 'category' | 'onCategory'> & {
  /** Login key(s) of the rep. Ignored for an admin, who sees every client. */
  repKeys: string[];
  /** Client id to status for every client, archived ones too: the board list leaves those out. */
  statusById: Record<string, string>;
  /** True until the first client list has loaded; an empty list after that is a real empty list. */
  clientsLoading: boolean;
};

type UndoStrip = { client: SalesClient; step: 'noShow' | 'skip'; text: string };

const UNDO_MS = 15000;

function dueText(item: NextItem, nowMs: number) {
  if (item.overdueMs > 0) return `Forfalt ${since(item.dueAt, nowMs) || 'nå'}`;
  if (item.state === 'sendNow') return 'Send nå';
  if (!item.dueAt) return '';
  return `Frist ${when(item.dueAt, nowMs)}`;
}

function ItemRow({ item, nowMs, onOpen }: { key?: string; item: NextItem; nowMs: number; onOpen: () => void }) {
  const due = dueText(item, nowMs);
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        className="w-full cursor-pointer text-left px-3 py-2.5 flex items-center gap-3 hover:bg-white/5 transition-colors"
      >
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-white">{item.clientName || 'Uten navn'}</span>
          <span className="block truncate text-[11px] text-gray-400">
            <span className="uppercase tracking-wide text-gray-500">{item.categoryLabel}</span>
            {' · '}
            {item.actionLabel}
          </span>
        </span>
        {due ? (
          <span className={`shrink-0 text-[11px] tabular-nums ${item.overdueMs > 0 ? 'text-red-300' : 'text-gray-400'}`}>{due}</span>
        ) : null}
        <ChevronRight size={14} className="shrink-0 text-gray-500" />
      </button>
    </li>
  );
}

export function SalesNextUp(props: SalesNextUpProps) {
  const {
    clients,
    nowMs,
    isAdmin,
    repKeys,
    salesReps,
    assigningId,
    onAssign,
    renderRecording,
    onMissedStep,
  } = props;
  const { repKeys: _repKeys, statusById, clientsLoading, ...cardProps } = props;
  /** The card keeps this item until it leaves the list or the rep moves on. */
  const [pinnedKey, setPinnedKey] = useState('');
  /** A ticked item stays on screen as a finished card until the rep moves on. */
  const [held, setHeld] = useState<Held | null>(null);
  /** The pinned item as last seen, and the keys the rep ticked on the card in this session. */
  const lastItemRef = useRef<NextItem | null>(null);
  const tickedRef = useRef<Map<string, number>>(new Map());
  /** Items the rep sent to Sekundær from the card, so the note can name the real reason. */
  const secondaryRef = useRef<Set<string>>(new Set());
  /** What was last on screen, kept while the client list is empty or still loading. */
  const lastShownRef = useRef<{ key: string; entry: FocusEntry } | null>(null);
  const lastHeldRef = useRef<{ key: string; entry: FocusEntry } | null>(null);
  const [undoBusy, setUndoBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [pastDueOpen, setPastDueOpen] = useState(false);
  const [assignOpen, setAssignOpen] = useState(false);
  const [listenId, setListenId] = useState('');
  const [undo, setUndo] = useState<UndoStrip | null>(null);

  const picked = useMemo(
    () => pickNextUp(clients, { now: nowMs, repKey: repKeys, isAdmin }) as unknown as Picked,
    [clients, nowMs, repKeys, isAdmin],
  );
  const listReady = !clientsLoading;
  // Resolved from the current lists on every render, so a vanished pin never flashes another card.
  const resolved = resolvePin({
    pinnedKey,
    lastItem: lastItemRef.current,
    held,
    tickedKeys: [...tickedRef.current.keys()],
    secondaryKeys: [...secondaryRef.current],
    statuses: statusById,
    entriesByClient: picked.entriesByClient,
    picked,
    ready: listReady,
  }) as Resolved;
  const shownItem = resolved.shown;
  const heldNow = resolved.held;
  const heldClient = heldNow ? clients.find((row) => row.id === heldNow.item.clientId) || null : null;
  const boardCategories = useMemo(
    () => salesFocusCategoriesFor({ isAdmin: false }) as Array<{ id: string; label: string }>,
    [],
  );
  const upNextRows = rowsBelow(picked.next, picked.upNext, shownItem || heldNow?.item || null) as NextItem[];
  const listed = new Set([...(shownItem ? [itemKey(shownItem)] : []), ...upNextRows.map(itemKey)]);
  /** Forfalt lists the late ones that are not already on screen above. */
  const pastDueRows = picked.pastDue.filter((item) => !listed.has(itemKey(item)));

  useEffect(() => {
    if (resolved.pinnedKey !== pinnedKey) {
      tickedRef.current = new Map();
      secondaryRef.current = new Set();
      setPinnedKey(resolved.pinnedKey);
    }
    if ((resolved.held ? itemKey(resolved.held.item) : '') !== (held ? itemKey(held.item) : '')) setHeld(resolved.held);
    if (resolved.notice) setNotice(resolved.notice);
    if (resolved.shown && resolved.pinnedKey === itemKey(resolved.shown)) lastItemRef.current = resolved.shown;
    if (listReady) {
      lastShownRef.current = shownItem && shownEntry ? { key: itemKey(shownItem), entry: shownEntry } : null;
      lastHeldRef.current = heldNow && heldEntry ? { key: itemKey(heldNow.item), entry: heldEntry } : null;
    }
  });

  useEffect(() => {
    if (!notice) return undefined;
    const timer = window.setTimeout(() => setNotice(''), UNDO_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);

  /** Opening a row is an explicit choice: it replaces the pinned card and any finished card. */
  const openItem = (item: NextItem) => {
    tickedRef.current = new Map();
    secondaryRef.current = new Set();
    setHeld(null);
    setNotice('');
    setPinnedKey(itemKey(item));
  };

  useEffect(() => {
    if (!undo) return undefined;
    const timer = window.setTimeout(() => setUndo(null), UNDO_MS);
    return () => window.clearTimeout(timer);
  }, [undo]);

  const entryFor = (item: NextItem): FocusEntry | null => {
    const client = clients.find((row) => row.id === item.clientId);
    if (!client) return null;
    const entries = salesFocusEntries(client, nowMs, { isAdmin }) as FocusEntry[];
    return entries.find((entry) => entry.category === item.categoryId && (entry.focusRowId || entry.stepId) === item.actionKey)
      || entries.find((entry) => entry.category === item.categoryId)
      || null;
  };
  const cachedShown = lastShownRef.current;
  const shownEntry = shownItem
    ? entryFor(shownItem) || (!listReady && cachedShown && cachedShown.key === itemKey(shownItem) ? cachedShown.entry : null)
    : null;

  /** The undo strip appears only once the step was saved, and goes away only once the undo was saved. */
  const handleMissedStep = async (client: SalesClient, step: 'noShow' | 'skip' | 'missedCall', done: boolean, note?: string) => {
    const markKey = step === 'missedCall' && done ? shownKey : '';
    if (markKey) addTick(tickedRef.current, markKey);
    const saved = await onMissedStep(client, step, done, note);
    if (saved === false) {
      if (markKey) dropTick(tickedRef.current, markKey);
      return false;
    }
    if (step === 'missedCall') return true;
    if (done) {
      setUndo({ client, step, text: `${client.businessName || 'Kunden'}: ${step === 'skip' ? 'Hoppet over' : 'Møtte ikke opp'}.` });
    } else {
      setUndo(null);
    }
    return true;
  };
  const undoStep = async () => {
    if (!undo || undoBusy) return;
    setUndoBusy(true);
    try {
      await handleMissedStep(undo.client, undo.step, false);
    } finally {
      setUndoBusy(false);
    }
  };

  /**
   * A tick on the shown card counts as done for that exact item, so it can stay as a finished card.
   * The mark is set before the save so a quick reload sees it, and stays only if the save resolves true.
   */
  const shownKey = shownItem ? itemKey(shownItem) : '';
  const ticking = (fn: unknown) => tickedCall(fn, shownKey, tickedRef.current);
  const tickProps = {
    onReadUp: ticking(cardProps.onReadUp),
    onToggleGoal: ticking(cardProps.onToggleGoal),
    onMutateAction: ticking(cardProps.onMutateAction),
    onSendConfirmation: ticking(cardProps.onSendConfirmation),
    onApproveLetter: ticking(cardProps.onApproveLetter),
    onSecondary: (client: SalesClient) => {
      if (shownKey) secondaryRef.current.add(shownKey);
      cardProps.onSecondary(client);
    },
  };

  const due = shownItem ? dueText(shownItem, nowMs) : '';
  const cachedHeld = lastHeldRef.current;
  const heldEntry: FocusEntry | null = heldNow && heldClient
    ? { client: heldClient, category: heldNow.item.categoryId as FocusEntry['category'], stepId: '', focusRowId: '', state: 'done', dueAt: '', overdue: false }
    : heldNow && !listReady && cachedHeld && cachedHeld.key === itemKey(heldNow.item) ? cachedHeld.entry : null;
  /** The pin is kept while the list loads but there is nothing cached to draw: show a neutral box, never the empty state. */
  const waiting = !listReady && !(heldNow && heldEntry) && !(shownItem && shownEntry) && Boolean(pinnedKey || held);

  return (
    <section data-next-up aria-label="Neste handling" className="rounded-2xl bg-[#2a2a2a] border border-white/10 p-3 sm:p-4 space-y-4">
      {isAdmin && picked.toAssign.length ? (
        <div data-assign-strip className="rounded-xl border border-[#FF5B00]/40 bg-[#FF5B00]/5">
          <button
            type="button"
            onClick={() => setAssignOpen((open) => !open)}
            aria-expanded={assignOpen}
            className="w-full flex items-center justify-between gap-2 px-3 py-2.5 text-left"
          >
            <span className="text-sm font-medium text-white">
              Tildel selger
              <span className="ml-2 inline-flex min-w-6 h-6 items-center justify-center rounded-full bg-[#FF5B00] px-1.5 text-xs font-semibold text-white">{picked.toAssign.length}</span>
            </span>
            <ChevronDown size={15} className={`text-gray-400 transition-transform ${assignOpen ? 'rotate-180' : ''}`} />
          </button>
          {assignOpen ? (
            <ul className="divide-y divide-white/5 border-t border-white/10">
              {picked.toAssign.map((item) => {
                const client = clients.find((row) => row.id === item.clientId);
                const busy = assigningId === item.clientId;
                return (
                  <li key={item.clientId} className="px-3 py-2.5 space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-sm text-white">{item.clientName || 'Uten navn'}</span>
                      {client ? (
                        <button
                          type="button"
                          onClick={() => setListenId(listenId === item.clientId ? '' : item.clientId)}
                          className="shrink-0 rounded-md bg-white/10 px-2 py-1 text-[11px] text-gray-100 hover:bg-white/15"
                        >
                          {listenId === item.clientId ? 'Skjul opptak' : 'Lytt'}
                        </button>
                      ) : null}
                      <select
                        aria-label={`Selger for ${item.clientName || 'kunden'}`}
                        defaultValue=""
                        disabled={busy || !client}
                        onChange={(event) => {
                          const ownerId = event.target.value;
                          if (ownerId && client) onAssign(client, ownerId);
                        }}
                        className="min-w-0 rounded-lg bg-[#161616] border border-white/10 text-white text-sm px-2.5 py-1.5 disabled:opacity-50"
                      >
                        <option value="">{busy ? 'Tildeler…' : 'Velg selger…'}</option>
                        {salesReps.map((rep) => (
                          <option key={rep.id} value={rep.id}>{rep.label}</option>
                        ))}
                      </select>
                    </div>
                    {client && listenId === item.clientId ? renderRecording(client) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      ) : null}

      {undo ? (
        <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-green-600/40 bg-green-900/40 px-3 py-2 text-sm text-green-300">
          <span>{undo.text}</span>
          <button
            type="button"
            onClick={() => void undoStep()}
            disabled={undoBusy}
            className="shrink-0 inline-flex items-center gap-1 cursor-pointer rounded-lg bg-white/10 px-3 py-1.5 text-xs font-medium text-white hover:bg-white/15"
          >
            <Undo2 size={13} />
            Angre
          </button>
        </div>
      ) : null}

      {notice && !heldNow ? (
        <div role="status" className="rounded-xl border border-green-600/40 bg-green-900/40 px-3 py-2 text-sm text-green-300">
          {notice}
        </div>
      ) : null}

      {heldNow && heldEntry ? (
        <div className="space-y-2">
          <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-green-600/40 bg-green-900/40 px-3 py-2 text-sm text-green-300">
            <span>{heldNow.note} Angre med haken under.</span>
            <button
              type="button"
              onClick={() => { setHeld(null); setPinnedKey(''); }}
              className="shrink-0 inline-flex items-center gap-1 cursor-pointer rounded-lg bg-[#FF5B00] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#e55200]"
            >
              {picked.next ? <>Neste: {picked.next.clientName || 'kunde'}</> : 'Lukk'}
              <ChevronRight size={14} />
            </button>
          </div>
          <FocusCard
            {...cardProps}
            {...tickProps}
            category={heldEntry.category}
            onCategory={() => {}}
            onMissedStep={handleMissedStep}
            entry={heldEntry}
            pager={null}
            eyebrow={heldNow.item.categoryLabel}
            lead={<span className="font-medium text-white">{heldNow.item.actionLabel}</span>}
          />
        </div>
      ) : shownItem && shownEntry ? (
        <div className="space-y-2">
          {picked.next && itemKey(picked.next) !== itemKey(shownItem) ? (
            <button
              type="button"
              onClick={() => { setNotice(''); setPinnedKey(''); }}
              className="text-xs text-[#ff8a4d] hover:underline"
            >
              Tilbake til neste handling
            </button>
          ) : null}
          <React.Fragment key={itemKey(shownItem)}>
            <FocusCard
              {...cardProps}
              {...tickProps}
              category={shownEntry.category}
              onCategory={() => {}}
              onMissedStep={handleMissedStep}
              entry={shownEntry}
              pager={null}
              eyebrow={shownItem.categoryLabel}
              lead={(
                <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="font-medium text-white">{shownItem.actionLabel}</span>
                  <ModeChip client={shownEntry.client} />
                  {due ? <span className={shownItem.overdueMs > 0 ? 'text-red-300' : 'text-gray-300'}>{due}</span> : null}
                </span>
              )}
            />
          </React.Fragment>
        </div>
      ) : waiting ? (
        <div data-next-up-loading aria-busy="true" className="rounded-xl border border-white/10 bg-black/20 px-4 py-10 text-center text-sm text-gray-400">
          Laster handlingen …
        </div>
      ) : (
        <div className="rounded-xl border border-dashed border-white/15 px-4 py-10 text-center">
          <CheckCircle2 size={24} className="mx-auto text-green-400" />
          <p className="mt-2 text-base text-gray-100">Ingen handlinger akkurat nå.</p>
          <p className="mt-1 text-xs text-gray-500">Nye handlinger dukker opp her når de forfaller. Ikke gjorte handlinger kommer tilbake kl 09:00.</p>
        </div>
      )}

      {upNextRows.length ? (
        <div data-up-next>
          <h3 className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-gray-400">Neste</h3>
          <ul className="divide-y divide-white/5 overflow-hidden rounded-xl border border-white/10 bg-black/20">
            {upNextRows.map((item) => (
              <ItemRow key={itemKey(item)} item={item} nowMs={nowMs} onOpen={() => openItem(item)} />
            ))}
          </ul>
        </div>
      ) : null}

      {pastDueRows.length ? (
        <div data-past-due>
          <button
            type="button"
            onClick={() => setPastDueOpen((open) => !open)}
            aria-expanded={pastDueOpen}
            className="w-full flex items-center justify-between gap-2 rounded-xl border border-white/10 bg-black/20 px-3 py-2.5 text-left text-sm text-gray-200 hover:bg-white/5"
          >
            <span>
              Forfalt
              <span className="ml-1.5 tabular-nums text-red-300">({pastDueRows.length})</span>
            </span>
            <ChevronDown size={15} className={`text-gray-400 transition-transform ${pastDueOpen ? 'rotate-180' : ''}`} />
          </button>
          {pastDueOpen ? (
            <ul className="mt-1.5 divide-y divide-white/5 overflow-hidden rounded-xl border border-white/10 bg-black/20">
              {pastDueRows.map((item) => (
                <ItemRow key={itemKey(item)} item={item} nowMs={nowMs} onOpen={() => openItem(item)} />
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      <div data-category-counts className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-white/10 pt-3 text-[11px] text-gray-500">
        {boardCategories.map((category) => (
          <span key={category.id} className="inline-flex items-center gap-1.5">
            {category.label}
            <span className="tabular-nums text-gray-300">{picked.counts[category.id] || 0}</span>
          </span>
        ))}
      </div>
    </section>
  );
}
